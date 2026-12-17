'use strict';

/* ==========================================================================
   QUEST LIST — 複数端末同期（Supabase）

   このアプリのデータは4つとも「IDを持つレコードの集合」なので、行単位の
   last-write-wins ＋ 墓標で素直に同期できる。ただし2点だけ気をつけている。

   ・消したものは必ず墓標を送る（app.js の dbDelete が自動で残している）。
     墓標が無いと、まだその項目を持っている端末から押し戻されて復活する。
   ・毎朝4時の自動追加は、生成するIDを「テンプレID＋日付」で決め打ちにしてある
     （app.js の processRecurring）。両端末が同じIDを作るので二重に増えない。
     「最後に走らせた日」も端末ローカルではなく meta として同期する。

   外部ライブラリは使わない（PWAをオフラインで完結させるため fetch で直接叩く）。
   ========================================================================== */

const SB_URL = 'https://kafaarlosuvqxxlxpvgg.supabase.co';
const SB_KEY = 'sb_publishable_nSwOQo-YbEtDN_KTjBf80w_D6o0iLoA';

// ログイン状態は6アプリで共通。同じオリジンなので localStorage を共有できる。
// キーを分けていたせいで、アプリの数だけログインが必要になっていた。
const SESSION_KEY    = 'sb_session_v1';
const LEGACY_SESSION_KEY = 'qest_session_v1';
const SYNC_STATE_KEY = 'qest_sync_state_v1';
const ROLLBACK_KEY   = 'qest_rollback_v1';

// サーバー時刻でも「commit の順番」と now() は完全には一致しないので、
// 前回取得位置を少しだけ巻き戻して取りこぼしを防ぐ。重複して取っても害はない。
const PULL_MARGIN_MS = 5000;
const PAGE_SIZE = 1000; // PostgREST の1回あたり上限に合わせる

// 墓標として送った項目の目印
const DELETED_SIG = 'X';

// ========== セッション ==========
function sbLoadSession() {
  try {
    let raw = localStorage.getItem(SESSION_KEY);
    // 旧キー（アプリごとに分かれていた頃のもの）からの引き継ぎ。
    // これがあるので、共通化のためにログインし直す必要はない。
    if (!raw) {
      const old = localStorage.getItem(LEGACY_SESSION_KEY);
      // 引き継いだら古いほうは必ず消す。残すとログアウトした瞬間に古いログイン情報が
      // ここから復活し、何週間も前の更新トークンを使ってサーバーにログインごと無効にされていた
      if (old) { localStorage.setItem(SESSION_KEY, old); localStorage.removeItem(LEGACY_SESSION_KEY); raw = old; }
    }
    return JSON.parse(raw || 'null');
  } catch (e) { return null; }
}
/* アプリごとに分かれていた頃のログイン情報の置き場所。6アプリは同じオリジンで保存先を共有しているので、
   どのアプリの古いキーが残っていても、ログアウトや失効のあとに古いログイン情報が復活してしまう。
   ログインした時もログアウトした時も、全部まとめて消す。 */
const LEGACY_SESSION_KEYS = ['ironlog_session_v1', 'wannyan_session_v1', 'uruoi_session_v1', 'qest_session_v1', 'kaimono_session_v1'];

function sbSaveSession(s) {
  if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
  else localStorage.removeItem(SESSION_KEY);
  LEGACY_SESSION_KEYS.forEach(k => { try { localStorage.removeItem(k); } catch (e) {} });
}
function sbIsLoggedIn() { return !!(sbLoadSession() || {}).refresh_token; }

/* 最後にログインしたメールアドレス。ログイン欄にあらかじめ入れておくためだけのもので、
   パスワードは持たない（パスワードは端末のパスワード保存に任せる）。
   キーは他アプリと共通なので、どれか1つで入れれば他アプリの欄にも入っている。 */
const LAST_EMAIL_KEY = 'sb_last_email';
function lastLoginEmail() {
  return (sbLoadSession() || {}).email || localStorage.getItem(LAST_EMAIL_KEY) || '';
}
function rememberLoginEmail(email) {
  try { localStorage.setItem(LAST_EMAIL_KEY, email); } catch (e) {}
}

function _storeSession(json) {
  if (!json || !json.access_token) return null;
  const prev = sbLoadSession() || {};
  const s = {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    expires_at: Date.now() + (json.expires_in || 3600) * 1000,
    user_id: (json.user && json.user.id) || prev.user_id || null,
    email: (json.user && json.user.email) || prev.email || null,
  };
  sbSaveSession(s);
  return s;
}

async function _authFetch(path, body) {
  const res = await fetch(`${SB_URL}/auth/v1/${path}`, {
    method: 'POST',
    headers: { 'apikey': SB_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    // 「サーバーに断られた」のか「そもそも届かなかった」のかを呼び出し側が区別できるように
    // status を付ける。混同するとオフラインなだけでログイン情報を捨ててしまう。
    const err = new Error(json.error_description || json.msg || json.message || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

async function sbSignUp(email, password) {
  const json = await _authFetch('signup', { email, password });
  if (!json.access_token) return { needsConfirmation: true }; // メール確認が有効な場合
  _storeSession(json);
  return { needsConfirmation: false };
}

async function sbSignIn(email, password) {
  _storeSession(await _authFetch('token?grant_type=password', { email, password }));
}

function sbSignOut() {
  sbSaveSession(null);
  _saveSyncState(null);
}

// 有効なアクセストークンを返す（期限が近ければ更新する）
//
// リフレッシュトークンは1回使うとサーバー側で作り替えられ、古いものはその場で無効になる。
// 同期は複数のテーブルを Promise.all で同時に取りに行くので、何もしないと
// 各リクエストが同時に「期限が切れているから更新しよう」と判断して同じトークンを何度も使い、
// 1本だけ成功して残りは「Invalid Refresh Token: Already Used」で弾かれる。
// それを失効と誤解してログイン情報を消していたため、
// アクセストークンの寿命（1時間）を超えて間を空けるたびにログインし直しになっていた。
// _refreshing で更新は常に1本にまとめ、後続はその結果に相乗りする。
let _refreshing = null;

async function sbAccessToken() {
  const s = sbLoadSession();
  if (!s || !s.refresh_token) return null;
  if (s.access_token && Date.now() < s.expires_at - 60000) return s.access_token;
  if (!_refreshing) {
    _refreshing = _refreshExclusive().finally(() => { _refreshing = null; });
  }
  return _refreshing;
}

/* github.io の6アプリは同じオリジンなので、ログイン情報の保存先（sb_session_v1）を共有している。
   別のタブや別のアプリが同時に同じ更新トークンを使うと、Supabase はそれを「使い回し」とみなし、
   そのログインを丸ごと無効にすることがある（以後どのアプリでも Invalid Refresh Token: Already Used）。
   Web Locks でオリジン全体の更新を1本ずつに並べ、鍵が取れた時点で保存先を読み直す。
   待っている間に誰かが更新を済ませていれば、それをそのまま使う。 */
function _refreshExclusive() {
  const run = async () => {
    const s = sbLoadSession();
    if (!s || !s.refresh_token) throw new Error('ログインしていません');
    if (s.access_token && Date.now() < s.expires_at - 60000) return s.access_token;
    return _sbRefresh(s.refresh_token);
  };
  return (navigator.locks && navigator.locks.request)
    ? navigator.locks.request('sb-token-refresh', run)
    : run();
}

async function _sbRefresh(used) {
  try {
    const json = await _authFetch('token?grant_type=refresh_token', { refresh_token: used });
    return _storeSession(json).access_token;
  } catch (e) {
    // 同じオリジンの別アプリ／別タブが先に更新していた場合、保存先には既に新しいものが入っている。
    // これは失効ではないので、ログイン情報は捨てずに新しいほうで1回だけやり直す。
    const now = sbLoadSession();
    if (now && now.refresh_token && now.refresh_token !== used) {
      if (now.access_token && Date.now() < now.expires_at - 60000) return now.access_token;
      try {
        const json = await _authFetch('token?grant_type=refresh_token', { refresh_token: now.refresh_token });
        return _storeSession(json).access_token;
      } catch (e2) {
        e = e2;   // やり直しも断られたら、下で同じように扱う
      }
    }
    // サーバーがはっきり断ったときだけログインし直し。通信エラー（status 無し）では捨てない。
    // 以前は「やり直し」が断られたときにここを通らず、使えないログイン情報が残ったまま
    // 同期のたびに Invalid Refresh Token: Already Used が出続けていた。
    if (e.status === 400 || e.status === 401) {
      sbSaveSession(null);
      const err = new Error('ログインの有効期限が切れました。もう一度ログインしてください');
      err.status = e.status;
      throw err;
    }
    throw e;
  }
}

// ========== データAPI ==========
async function _rest(path, { method = 'GET', body = null, prefer = null } = {}) {
  const token = await sbAccessToken();
  if (!token) throw new Error('ログインしていません');
  const headers = {
    'apikey': SB_KEY,
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (prefer) headers['Prefer'] = prefer;
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`${res.status} ${t.slice(0, 200)}`);
  }
  if (method === 'GET') return res.json().catch(() => []);
  return null;
}

// 1回のGETには件数上限があるので、全部取れるまでページを送る。
// 履歴は完了するたびに増え続けるので、ここを忘れると古い履歴が静かに欠ける。
async function _restAll(path) {
  const out = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await _rest(`${path}&limit=${PAGE_SIZE}&offset=${offset}`);
    out.push(...page);
    if (page.length < PAGE_SIZE) return out;
  }
}

async function _restUpsert(path, rows) {
  const CHUNK = 500;
  for (let i = 0; i < rows.length; i += CHUNK) {
    await _rest(path, {
      method: 'POST',
      body: rows.slice(i, i + CHUNK),
      prefer: 'resolution=merge-duplicates,return=minimal',
    });
  }
}

// ========== 変更検出 ==========
function _hash(str) {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = ((h1 ^ c) * 16777619) >>> 0;
    h2 = ((h2 + c) * 31 + (h2 << 3)) >>> 0;
  }
  return h1.toString(36) + '-' + h2.toString(36) + '-' + str.length.toString(36);
}

// Postgres の jsonb はキーの並び順を保たない。
// 素の JSON.stringify で比べると、中身が同じでも「変わった」と誤判定して
// 送り直しが起き続けるので、キーを並べ替えてから文字列にする。
function _stable(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(_stable).join(',') + ']';
  return '{' + Object.keys(v).sort()
    .map(k => JSON.stringify(k) + ':' + _stable(v[k])).join(',') + '}';
}
function _sig(v) { return _hash(_stable(v)); }

function _key(store, id) { return `${store}:${id}`; }

function _emptySyncState() {
  return {
    initialized: false,
    lastPulledAt: null,
    // 'store:id' -> サーバーと一致していると分かっている内容のハッシュ（削除なら 'X'）
    items: {},
    metaHash: null,
    lastSyncedAt: null,
  };
}
function _loadSyncState() {
  try {
    const s = JSON.parse(localStorage.getItem(SYNC_STATE_KEY) || 'null');
    return (s && typeof s === 'object') ? Object.assign(_emptySyncState(), s) : _emptySyncState();
  } catch (e) { return _emptySyncState(); }
}
function _saveSyncState(s) {
  if (s) localStorage.setItem(SYNC_STATE_KEY, JSON.stringify(s));
  else localStorage.removeItem(SYNC_STATE_KEY);
}

// ========== 取り込み前の巻き戻し用スナップショット ==========
// クラウドの内容を反映する直前に、この端末のデータを丸ごと控えておく。
async function saveRollback(reason) {
  try {
    const snap = { at: Date.now(), reason, stores: {} };
    let total = 0;
    for (const s of STORES) {
      snap.stores[s] = await dbGetAll(s);
      total += snap.stores[s].length;
    }
    if (!total) return; // 空を控えても意味がない
    snap.meta = await dbGet('meta', 'app');
    localStorage.setItem(ROLLBACK_KEY, JSON.stringify(snap));
  } catch (e) { /* 保険が取れなくても本処理は止めない */ }
}

function rollbackInfo() {
  try {
    const snap = JSON.parse(localStorage.getItem(ROLLBACK_KEY) || 'null');
    if (!snap || !snap.stores) return null;
    return { at: snap.at, count: (snap.stores.quests || []).length };
  } catch (e) { return null; }
}

async function restoreRollback() {
  const snap = JSON.parse(localStorage.getItem(ROLLBACK_KEY) || 'null');
  if (!snap || !snap.stores) { alert('戻せる控えがありません。'); return; }
  const when = new Date(snap.at).toLocaleString('ja-JP');
  if (!confirm(`${when} 時点の内容（クエスト${(snap.stores.quests || []).length}件）に戻します。\n今この端末にあるデータは置き換わります。よろしいですか？`)) return;

  for (const s of STORES) {
    for (const item of await dbGetAll(s)) await dbRawDelete(s, item.id);
    for (const item of snap.stores[s] || []) await dbRawPut(s, item);
  }
  if (snap.meta) await dbRawPut('meta', snap.meta);
  // 送信済みの目印を消して、戻した内容を改めてクラウドへ反映させる
  _saveSyncState(null);
  alert('戻しました。再読み込みします。');
  location.reload();
}

// ========== 同期本体 ==========
let _syncing = false;
let _syncTimer = null;
let _lastSyncError = null;

function scheduleSync(delay = 2500) {
  if (!sbIsLoggedIn()) return;
  clearTimeout(_syncTimer);
  _syncTimer = setTimeout(() => { syncNow().catch(() => {}); }, delay);
}

// app.js の dbPut / dbDelete / dbClear から呼ばれる
window.qestOnLocalChange = function () { scheduleSync(); };

// この端末で初めて同期するときだけ、合流するか置き換えるかを決める。
async function firstSyncSetup(sync) {
  if (sync.initialized) return;

  const n = (await dbGetAll('quests')).length + (await dbGetAll('templates')).length;
  if (n > 0) {
    await saveRollback('初回同期の前');
    const merge = confirm(
      `この端末には ${n}件 のクエスト・テンプレートがあります。\n\n` +
      `［OK］この端末の内容もクラウドに合流させる\n` +
      `［キャンセル］クラウドの内容だけを取り込む\n\n` +
      `どちらを選んでも、今の内容は控えに保存され、あとから戻せます。`
    );
    if (!merge) {
      for (const s of STORES) {
        for (const item of await dbGetAll(s)) await dbRawDelete(s, item.id);
      }
      // 置き換えを選んだので、消した記録（墓標）も引き継がない
      for (const t of await dbGetAll('tombstones')) await dbRawDelete('tombstones', t.id);
      await reloadStateFromDb();
    }
  }
  sync.initialized = true;
  _saveSyncState(sync);
}

async function reloadStateFromDb() {
  state.quests    = await dbGetAll('quests');
  state.templates = await dbGetAll('templates');
  state.recurring = await dbGetAll('recurring');
  state.history   = await dbGetAll('history');
  state.meta      = (await dbGet('meta', 'app')) || { id: 'app', lastRecurring: null };
}

// app.js の init() が IndexedDB を開き終わるのを待つ。
// sync.js の方が先に走ることがあるので、db を直接触る前に必ず通す。
async function _waitForDb() {
  for (let i = 0; i < 100 && !db; i++) await new Promise(r => setTimeout(r, 100));
  if (!db) throw new Error('データベースを開けていません');
}

async function syncNow(opts = {}) {
  if (_syncing) return;
  if (!sbIsLoggedIn()) return;
  if (!navigator.onLine) { _lastSyncError = 'オフライン'; updateSyncUI(); return; }

  _syncing = true;
  updateSyncUI();
  try {
    await _waitForDb();
    const sync = _loadSyncState();
    await firstSyncSetup(sync);
    await _pull(sync);
    await _push(sync);
    sync.lastSyncedAt = Date.now();
    _saveSyncState(sync);
    _lastSyncError = null;
    if (opts.toast) alert('同期しました');
  } catch (e) {
    _lastSyncError = e.message || String(e);
    if (opts.toast) alert('同期に失敗しました：' + _lastSyncError);
  } finally {
    _syncing = false;
    updateSyncUI();
  }
}

// この端末での「今の姿」。サーバーと一致しているかの判定に使う。
// 消してある場合は 'X'、そもそも無い場合は null。
async function _localSig(store, id) {
  const item = await dbGet(store, id);
  if (item) return _sig(item);
  const tomb = await dbGet('tombstones', _key(store, id));
  return tomb ? DELETED_SIG : null;
}

// 項目を変えた（消した）時刻。古い記録には無いので 0
function _editedAt(data) {
  const v = Number(data && data._at);
  return Number.isFinite(v) && v > 0 ? v : 0;
}
async function _localEditedAt(store, id) {
  const item = await dbGet(store, id);
  if (item) return _editedAt(item);
  const tomb = await dbGet('tombstones', _key(store, id));
  return tomb ? (Number(tomb.at) || 0) : 0;
}

// ---- 取得 ----
async function _pull(sync) {
  // 手元が空なのに同期の記録だけ残っている＝ブラウザに保存領域を回収されたなど、
  // 消えるはずのない消え方をした状態。差分だけ取っても戻らないので全件取り直す。
  if (sync.lastPulledAt && Object.keys(sync.items).length) {
    let n = 0;
    for (const s of STORES) n += await dbCount(s);
    if (n === 0) sync.lastPulledAt = null;
  }
  const since = sync.lastPulledAt ? `&updated_at=gt.${encodeURIComponent(sync.lastPulledAt)}` : '';
  const [rows, stateRows] = await Promise.all([
    _restAll(`qest_items?select=store,id,data,deleted,updated_at&order=updated_at.asc,id.asc${since}`),
    _rest('qest_state?select=doc,updated_at&limit=1'),
  ]);
  const remoteDoc = (stateRows && stateRows[0] && stateRows[0].doc) || null;
  if (!rows.length && !remoteDoc) return;

  // これから端末のデータを書き換えるので、直前の状態を控えておく
  await saveRollback('取り込み前');

  let newest = null;
  const bump = ts => { if (ts && (!newest || ts > newest)) newest = ts; };

  for (const row of rows) {
    bump(row.updated_at);
    if (!STORES.includes(row.store)) continue;
    const k = _key(row.store, row.id);

    // この端末にまだ送っていない変更があるなら、そちらを残す。
    // 送信側でサーバーに反映されるので、結局は新しい方に揃う。
    // ただし sig が null（手元に無く、墓標も無い）ときは「消したから無い」のではなく
    // 「理由なく消えている」状態なので、ローカル変更とは見なさずサーバーの内容を取り戻す。
    // ブラウザに保存領域を回収されると、これが無いと二度と復元できなくなる。
    const sig = await _localSig(row.store, row.id);
    if (sig !== null && sync.items[k] !== undefined && sync.items[k] !== sig) {
      // 両方の端末で変えていた。以前は「後から同期した端末」の内容が勝っていたが、
      // 変えた時刻（_at）が両方に付いていれば「後から変えた方」を残す。
      // 付いていない古い記録どうしは、これまでどおりこの端末の変更を残す。
      const remoteAt = _editedAt(row.data);
      const localAt  = await _localEditedAt(row.store, row.id);
      if (!(remoteAt && localAt && remoteAt > localAt)) continue;
    }

    if (row.deleted) {
      await dbRawDelete(row.store, row.id);
      // 手元にも墓標を残す。残さないと次回こちらから押し戻してしまう。
      await dbRawPut('tombstones', {
        id: k, store: row.store, itemId: row.id,
        at: _editedAt(row.data) || Date.parse(row.updated_at) || Date.now(),
      });
      sync.items[k] = DELETED_SIG;
    } else {
      await dbRawPut(row.store, row.data);
      await dbRawDelete('tombstones', k);
      sync.items[k] = _sig(row.data);
    }
  }

  // ---- 端末間で共有する小さな値 ----
  if (remoteDoc) {
    bump(stateRows[0].updated_at);
    const meta = (await dbGet('meta', 'app')) || { id: 'app', lastRecurring: null };
    // 「最後に自動追加を走らせた日」は後の日付が勝つ。
    // last-write-wins にすると、古い日付を持った端末が後から書いたときに
    // 自動追加がもう一度走って二重になる。
    const remoteLast = remoteDoc.lastRecurring || null;
    if (remoteLast && (!meta.lastRecurring || remoteLast > meta.lastRecurring)) {
      meta.lastRecurring = remoteLast;
      await dbRawPut('meta', meta);
    }
  }

  await reloadStateFromDb();
  await _reconcile();

  if (newest) {
    sync.lastPulledAt = new Date(Date.parse(newest) - PULL_MARGIN_MS).toISOString();
  }

  try { renderQuests(); } catch (e) {}
}

// 取り込み後の整合。
// 片方の端末で完了したクエストが、まだ持っている側から押し戻されることがある。
// 「履歴にあるものは、もう手持ちのクエストではない」を常に成り立たせる。
async function _reconcile() {
  const done = new Set(state.history.map(h => h.id));
  const strays = state.quests.filter(q => done.has(q.id));
  if (!strays.length) return;
  state.quests = state.quests.filter(q => !done.has(q.id));
  // dbDelete を通すので墓標も残り、相手の端末にも消えたことが伝わる
  for (const q of strays) await dbDelete('quests', q.id);
}

// ---- 送信 ----
async function _push(sync) {
  const userId = (sbLoadSession() || {}).user_id;
  if (!userId) throw new Error('ユーザーIDが取れません');

  const rows = [];

  // --- 手元にある項目のうち、サーバーと違うもの ---
  for (const store of STORES) {
    for (const item of await dbGetAll(store)) {
      const k = _key(store, item.id);
      const sig = _sig(item);
      if (sync.items[k] === sig) continue;
      rows.push({ user_id: userId, store, id: item.id, data: item, deleted: false });
    }
  }

  // --- 消した項目（墓標をまだ送っていないもの） ---
  for (const t of await dbGetAll('tombstones')) {
    if (!STORES.includes(t.store)) continue;
    if (sync.items[t.id] === DELETED_SIG) continue;
    rows.push({ user_id: userId, store: t.store, id: t.itemId, data: { _at: Number(t.at) || Date.now() }, deleted: true });
  }

  if (rows.length) {
    await _restUpsert('qest_items?on_conflict=user_id,store,id', rows);
    for (const r of rows) {
      sync.items[_key(r.store, r.id)] = r.deleted ? DELETED_SIG : _sig(r.data);
    }
  }

  // --- 端末間で共有する小さな値 ---
  const meta = (await dbGet('meta', 'app')) || { id: 'app', lastRecurring: null };
  const doc = { lastRecurring: meta.lastRecurring || null };
  const h = _sig(doc);
  if (sync.metaHash !== h) {
    await _rest('qest_state?on_conflict=user_id', {
      method: 'POST',
      body: [{ user_id: userId, doc }],
      prefer: 'resolution=merge-duplicates,return=minimal',
    });
    sync.metaHash = h;
  }
}

// ========== 同期のきっかけ ==========
window.addEventListener('online', () => scheduleSync(500));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') scheduleSync(300);
});

// ========== 画面 ==========
const $q = id => document.getElementById(id);

function updateSyncUI() {
  const box = $q('sync-status');
  if (!box) return;
  const s = sbLoadSession();

  $q('sync-login-form').classList.toggle('hidden', !!s);
  $q('sync-logged-in').classList.toggle('hidden', !s);

  const rb = rollbackInfo();
  $q('sync-rollback-btn').classList.toggle('hidden', !rb);
  if (rb) $q('sync-rollback-btn').textContent = `取り込み前（クエスト${rb.count}件）に戻す`;

  const summary = $q('sync-summary');
  box.className = 'form-hint';

  if (!s) {
    box.textContent = 'ログインしていません（この端末だけに保存されます）';
    if (summary) summary.textContent = 'この端末だけに保存されています';
    return;
  }
  if (_syncing) {
    box.textContent = '同期中…';
    if (summary) summary.textContent = '同期中…';
    return;
  }
  if (_lastSyncError) {
    box.textContent = `${s.email}／同期できていません（${_lastSyncError}）`;
    box.className = 'form-hint error';
    if (summary) summary.textContent = '同期できていません';
    return;
  }
  const t = _loadSyncState().lastSyncedAt;
  const when = t ? new Date(t).toLocaleString('ja-JP') : 'まだ';
  box.textContent = `${s.email}／最終同期 ${when}`;
  box.className = 'form-hint ok';
  if (summary) summary.textContent = `${s.email}／最終同期 ${when}`;
}

async function submitSyncLogin(mode) {
  const email = $q('sync-email').value.trim();
  const password = $q('sync-password').value;
  const msg = $q('sync-login-msg');
  if (!email || !password) { msg.textContent = 'メールアドレスとパスワードを入力してください'; return; }
  if (mode === 'signup' && password.length < 8) {
    msg.textContent = 'パスワードは8文字以上にしてください'; return;
  }
  msg.textContent = mode === 'signup' ? '登録中…' : 'ログイン中…';
  try {
    if (mode === 'signup') {
      const r = await sbSignUp(email, password);
      if (r.needsConfirmation) {
        msg.textContent = '確認メールを送りました。リンクを開いてから「ログイン」してください。';
        return;
      }
    } else {
      await sbSignIn(email, password);
    }
    rememberLoginEmail(email);
    msg.textContent = '';
    $q('sync-password').value = '';
    updateSyncUI();
    await syncNow({ toast: true });
  } catch (e) {
    msg.textContent = 'できませんでした：' + (e.message || e);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const on = (id, fn) => { const el = $q(id); if (el) el.addEventListener('click', fn); };
  on('btn-sync', () => { updateSyncUI(); showScreen('screen-sync'); });
  on('btn-sync-back', () => showScreen('screen-settings'));
  // ログインは click ではなく form の submit で受ける。
  // 端末のパスワード保存は submit を合図に「保存しますか？」を出すので、
  // click で処理してしまうと候補として登録されない。
  const form = $q('sync-login-form');
  if (form) form.addEventListener('submit', e => { e.preventDefault(); submitSyncLogin('login'); });
  on('sync-do-signup', () => submitSyncLogin('signup'));
  on('sync-now-btn', () => syncNow({ toast: true }));
  on('sync-rollback-btn', restoreRollback);
  on('sync-logout-btn', () => {
    if (!confirm('ログアウトします。ログインを共有している他のアプリもログアウトになります。\nこの端末のデータはそのまま残ります。よろしいですか？')) return;
    sbSignOut();
    updateSyncUI();
  });

  updateSyncUI();
  scheduleSync(1200);
});

// ========== 新しい版への自動切り替え ==========
// ホーム画面のアプリは開きっぱなしで何日も読み直されないことがあり、新しい版を配っても
// 古い画面のまま同期し続けていた（古い版は他の端末の変更を上書きしてしまう）。
//   - 画面に戻るたびに新しい版が無いか確認する
//   - 新しい版が引き継いだら1回だけ読み直す。ただし入力中（文字の入力欄にカーソルがある、
//     入力画面やダイアログが開いている）の間は、書きかけが消えないよう閉じるまで待つ
(function autoUpdate() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;   // 初めて入るときは読み直さない
  let pending = false;

  function busy() {
    const a = document.activeElement;
    if (a && (a.isContentEditable || /^(TEXTAREA|SELECT)$/.test(a.tagName) ||
        (a.tagName === 'INPUT' && !/^(button|submit|reset|checkbox|radio|range|color|file)$/i.test(a.type)))) return true;
    return [...document.querySelectorAll('dialog[open]')].some(el => {
      if (!el.getClientRects().length) return false;
      const cs = getComputedStyle(el);
      // 透明度は開く動きの途中の値になるので見ない。押せる状態かどうかで判断する
      return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.pointerEvents !== 'none';
    });
  }
  function tryReload() {
    if (busy()) { setTimeout(tryReload, 2000); return; }
    location.reload();
  }
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || pending) return;
    pending = true;
    tryReload();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    navigator.serviceWorker.getRegistration().then(r => r && r.update()).catch(() => {});
  });
})();
