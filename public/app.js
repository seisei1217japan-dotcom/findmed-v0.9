// FindMed β — 画面の動き（入り方・在庫・スキャン・発注・貸出・セット・管理・履歴）
// 注意：この画面は、ログアウト時に画面の中身も消す。カメラはスキャン画面を開いている間だけ使う。
const TABS = [
  ['home', 'ホーム'], ['stock', '在庫'], ['scan', 'スキャン'], ['order', '発注'],
  ['loans', '貸出'], ['kits', 'セット'], ['history', '履歴'], ['admin', '管理'],
];
const tabsFor = () => TABS.filter(([k]) =>
  (k !== 'history' || state.me?.canOperate) && (k !== 'admin' || state.me?.canAdmin));
const DAY = 86_400_000;
const ROLE_NAMES = ['看護師', '医師', '管理者', '閲覧のみ'];
const MODES = { login: 'loginForm', join: 'joinForm', org: 'orgForm' };
const state = {
  me: null, items: new Map(), loans: new Map(), audit: [], kits: [], seq: 0,
  invites: [], lastCode: null,
};
const pending = new Map();  // 未確定の操作（同じ内容なら同じIDで再送する）
const flashSet = new Set();
let tab = 'home';
let wardFilter = '全部';
let mineOnly = false;
let itemQuery = '';          // 在庫の検索語
let itemSort = 'default';    // 在庫の並び順：default / expiry（期限の近い順）/ low（足りない順）
let inFlight = false;
let es = null;
let controlsReady = false;
// スキャン画面の状態
let camStream = null;
let scanTimer = null;
let detector = null;
let lastRaw = '';
let lastAt = 0;
let scanItemId = null;
let scanNotice = '';

class AuthError extends Error {}

const $ = (sel) => document.querySelector(sel);
const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const todayStr = () => new Date().toISOString().slice(0, 10); // サーバーと同じ基準
const daysTo = (d) => Math.round((Date.parse(d) - Date.parse(todayStr())) / DAY);
const overdue = (ln) => ln.outstanding > 0 && ln.dueDate < todayStr();
const activeLoans = () => [...state.loans.values()].filter((l) => l.outstanding > 0);
const validQty = (n, max) => Number.isInteger(n) && n >= 1 && n <= max;
const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
const val = (key) => document.querySelector(`[data-keep="${key}"]`)?.value ?? '';
const myName = () => state.me?.name ?? '';
const canAct = () => !!state.me?.canOperate;
const fmtDate = (ms) => new Date(ms).toLocaleDateString('ja-JP');

// 通信の共通の入口。ログインが切れていたら、ログイン画面に戻す
async function api(url, options = {}) {
  const r = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...options });
  if (r.status === 401) {
    // 初めて開いたとき（まだ一度もログインしていない）は、期限切れの説明を出さない
    showLogin(state.me ? 'ログインの有効期限が切れました。もう一度ログインしてください' : '');
    throw new AuthError();
  }
  return r;
}

const postJson = (url, data) => api(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
});

function setStatus(text, live) {
  const el = $('#status');
  el.textContent = text;
  el.classList.toggle('live', live);
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3000);
}

function setNotice(msg) {
  $('#loginNotice').textContent = msg;
}

// ---- 表示に使う印 ----
function itemTags(it) {
  const tags = [];
  if (it.stock < it.minStock) tags.push(['在庫不足', 'tag']);
  const d = daysTo(it.expiry);
  if (d < 0) tags.push(['期限切れ', 'tag bad']);
  else if (d <= 30) tags.push([`使用期限まであと${d}日`, 'tag']);
  return tags.map(([t, c]) => `<span class="${c}">${h(t)}</span>`).join('');
}

// ---- 画面：ホーム ----
function renderHome() {
  if (state.items.size === 0) {
    return `<section class="card"><div class="name">まだ物品がありません</div>
      <p class="sub">${canAct() && state.me?.canAdmin
        ? '「管理」タブで物品を追加すると、ここに在庫の状況が出ます。'
        : '管理者が物品を追加すると、ここに在庫の状況が出ます。'}</p></section>`;
  }
  const items = [...state.items.values()];
  const low = items.filter((it) => it.stock < it.minStock);
  const soon = items.filter((it) => daysTo(it.expiry) <= 30);
  const late = activeLoans().filter(overdue);
  const mine = activeLoans().filter((l) => l.borrower === myName()).length;
  const alerts = [
    ...low.map((it) => `${it.name}：在庫 ${it.stock}（最低 ${it.minStock}）`),
    ...soon.map((it) => {
      const d = daysTo(it.expiry);
      return d < 0 ? `${it.name}：使用期限切れ（${it.expiry}）` : `${it.name}：使用期限 ${it.expiry}（あと ${d} 日）`;
    }),
    ...late.map((l) => `${state.items.get(l.itemId).name}：${l.borrower} への貸出、返却期限 ${l.dueDate} を過ぎています`),
  ];
  // 今日のまとめ（決まった言い方で、数字から文章を作る。外部のAIは使わない）
  const worst = [...low].sort((a, b) => a.stock / a.minStock - b.stock / b.minStock)[0];
  const summaryText = `在庫不足 ${low.length} 品目、使用期限が近い・切れたもの ${soon.length} 品目、返却期限を過ぎた貸出 ${late.length} 件です。`
    + (worst ? `いちばん足りないのは「${worst.name}」（在庫 ${worst.stock}・最低 ${worst.minStock}）です。` : '在庫の不足はありません。');
  return `
    <p class="card summary-text"><b>今日のまとめ</b>　${h(summaryText)}</p>
    <section class="summary">
      <div class="card"><b>${low.length}</b><small>在庫不足（品目）</small></div>
      <div class="card"><b>${soon.length}</b><small>期限が近い・切れた（品目）</small></div>
      <div class="card"><b>${late.length}</b><small>返却期限超過（件）</small></div>
      ${canAct() ? `<div class="card"><b>${mine}</b><small>あなたが借りている（件）</small></div>` : ''}
    </section>
    <h2 class="sec">今すぐ確認</h2>
    ${alerts.length
      ? `<ul class="plain">${alerts.map((a) => `<li>${h(a)}</li>`).join('')}</ul>`
      : '<p class="empty">確認が必要なものはありません</p>'}`;
}

// ---- 画面：在庫（検索・絞り込み・並び替え） ----
function itemCard(it) {
  const flash = flashSet.has(it.id) ? ' flash' : '';
  const actions = canAct() ? `
      <div class="actions">
        <input type="number" min="1" max="9999" value="1" aria-label="数量" data-keep="qty-${it.id}">
        <button data-act="use" data-id="${it.id}">使用</button>
        <button data-act="restock" data-id="${it.id}">補充</button>
        <input type="text" placeholder="借りる人" aria-label="借りる人" maxlength="40" data-keep="who-${it.id}">
        <button data-act="lend" data-id="${it.id}">貸出</button>
      </div>` : '<p class="sub">閲覧のみのため、操作はできません</p>';
  return `
    <section class="card${flash}">
      <div class="row">
        <div>
          <div class="name">${h(it.name)}</div>
          <div class="sub">${h(it.ward)}・${h(it.location)}・ロット ${h(it.lot)}・使用期限 ${h(it.expiry)}</div>
        </div>
        <div class="tags">${itemTags(it)}</div>
      </div>
      <div class="nums">
        <div class="num"><small>在庫</small><b>${it.stock}</b></div>
        <div class="num"><small>貸出中</small><b>${it.lent}</b></div>
        <div class="num"><small>最低在庫</small><b>${it.minStock}</b></div>
      </div>
      ${actions}
    </section>`;
}

function renderStock() {
  if (state.items.size === 0) {
    return `<section class="card"><div class="name">まだ物品がありません</div>
      <p class="sub">${state.me?.canAdmin ? '「管理」タブから物品を追加できます。' : '管理者が物品を追加すると、ここに並びます。'}</p></section>`;
  }
  const wards = ['全部', ...new Set([...state.items.values()].map((it) => it.ward))];
  const q = itemQuery.trim().toLowerCase();
  const list = [...state.items.values()]
    .filter((it) => wardFilter === '全部' || it.ward === wardFilter)
    .filter((it) => !q || [it.name, it.lot, it.ward, it.location].some((s) => s.toLowerCase().includes(q)));
  if (itemSort === 'expiry') list.sort((a, b) => a.expiry.localeCompare(b.expiry));
  if (itemSort === 'low') list.sort((a, b) => (a.stock - a.minStock) - (b.stock - b.minStock));
  const sorts = [['default', '標準'], ['expiry', '期限の近い順'], ['low', '足りない順']];
  return `
    <input type="search" placeholder="名前・ロット・場所で探す" aria-label="探す" maxlength="40" value="${h(itemQuery)}" data-keep="q">
    <div class="chips">${wards.map((w) =>
      `<button data-act="ward" data-v="${h(w)}" class="${w === wardFilter ? 'on' : ''}">${h(w)}</button>`).join('')}</div>
    <div class="chips">${sorts.map(([k, l]) =>
      `<button data-act="sort" data-v="${k}" class="${k === itemSort ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${list.length ? list.map(itemCard).join('') : '<p class="empty">該当する物品がありません</p>'}`;
}

// ---- 画面：発注の目安（最低在庫の2倍まで戻す数。決めるのは人） ----
function orderLines() {
  return [...state.items.values()]
    .filter((it) => it.stock < it.minStock)
    .map((it) => ({ it, n: it.minStock * 2 - it.stock }));
}

function renderOrder() {
  const lines = orderLines();
  if (!lines.length) return '<p class="empty">今は発注が必要なものはありません</p>';
  return `
    <section class="card">
      <div class="name">発注の目安（${lines.length} 品目）</div>
      <p class="sub">最低在庫の2倍まで戻す数の目安です。実際の数は、発注する人が決めてください。</p>
      <ul class="plain">${lines.map(({ it, n }) => `
        <li><div class="row"><span>${h(it.name)}</span><b>${n} 個</b></div>
          <div class="sub">在庫 ${it.stock}・最低 ${it.minStock}・${h(it.ward)}</div></li>`).join('')}</ul>
      <div class="actions"><button data-act="copyorder" class="primary">発注メモをコピー</button></div>
    </section>`;
}

async function copyOrder() {
  const text = '【発注の目安（FindMed β）】\n' + orderLines()
    .map(({ it, n }) => `・${it.name}：${n} 個（${it.ward}）`).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    toast('発注メモをコピーしました');
  } catch {
    toast('コピーできませんでした。一覧の内容を手で写してください');
  }
}

// ---- 画面：スキャン（QRコードで物品を開く） ----
function renderScan() {
  const it = scanItemId ? state.items.get(scanItemId) : null;
  const supported = 'BarcodeDetector' in window && !!navigator.mediaDevices?.getUserMedia;
  return `
    <section class="card">
      <div class="name">QRコードで物品を開く</div>
      <p class="sub">物品ラベルのQRコードをカメラに向けてください。読み取ると、その物品の画面が出ます。カメラは、この画面を開いている間だけ使います。</p>
      ${camStream
        ? '<video id="cam" playsinline muted></video><div class="actions"><button data-act="camoff">カメラを止める</button></div>'
        : '<div class="actions"><button data-act="cam" class="primary">カメラを起動する</button></div>'}
      ${supported ? '' : '<p class="notice">このブラウザではカメラの読み取りが使えません。下の欄にコードを入力してください。</p>'}
      <div class="actions">
        <input type="text" placeholder="コードを手で入力（例：FM:it-xxxxxx）" aria-label="コードを手で入力" maxlength="64" data-keep="code">
        <button data-act="lookup">確認</button>
      </div>
      ${scanNotice ? `<p class="notice">${h(scanNotice)}</p>` : ''}
    </section>
    ${it ? itemCard(it) : ''}`;
}

// ---- 画面：貸出（返却もここで） ----
function renderLoans() {
  const list = activeLoans().filter((l) => !mineOnly || l.borrower === myName());
  return `
    ${canAct() ? `<div class="chips"><button data-act="mine" class="${mineOnly ? 'on' : ''}">自分の貸出だけ</button></div>` : ''}
    ${list.length ? list.map((l) => `
      <section class="card">
        <div class="row">
          <div>
            <div class="name">${h(state.items.get(l.itemId)?.name ?? '（物品）')}</div>
            <div class="sub">${h(l.borrower)}・貸出日 ${h(l.lentAt)}・返却期限 ${h(l.dueDate)}</div>
          </div>
          <div class="tags">${overdue(l) ? '<span class="tag bad">返却期限超過</span>' : ''}</div>
        </div>
        ${canAct() ? `
        <div class="actions">
          <span class="sub">返す数（残り ${l.outstanding}）</span>
          <input type="number" min="1" max="${l.outstanding}" value="${l.outstanding}" aria-label="返す数" data-keep="rq-${l.id}">
          <button data-act="return" data-id="${l.id}">返却</button>
        </div>` : ''}
      </section>`).join('')
      : '<p class="empty">貸出中のものはありません</p>'}`;
}

// ---- 画面：処置セット ----
function renderKits() {
  if (!state.kits.length) {
    return `<section class="card"><div class="name">セットはまだありません</div>
      <p class="sub">${state.me?.canAdmin ? '「管理」タブで、よく使う材料のセットを作れます。' : '管理者がセットを作ると、ここに並びます。'}</p></section>`;
  }
  return state.kits.map((k) => `
    <section class="card">
      <div class="name">${h(k.name)}</div>
      <div class="sub">${k.lines.map((ln) => `${h(state.items.get(ln.itemId)?.name ?? '（物品）')} ${ln.n} 個`).join('・')}（1セット）</div>
      ${canAct() ? `
      <div class="actions">
        <input type="number" min="1" max="10" value="1" aria-label="セット数" data-keep="kq-${k.id}">
        <button data-act="kit" data-id="${k.id}">セットを使う</button>
      </div>` : ''}
    </section>`).join('');
}

// ---- 画面：管理（招待コード・物品・セット） ----
function inviteStatus(inv) {
  if (inv.revoked) return ['無効', 'tag bad'];
  if (Date.now() > inv.expiresAt) return ['期限切れ', 'tag bad'];
  if (inv.uses >= inv.maxUses) return ['使い切り', 'tag bad'];
  return ['有効', 'tag'];
}

function renderAdmin() {
  const codeBox = state.lastCode ? `
    <section class="card">
      <div class="name">招待コード（この1回だけ表示します）</div>
      <p class="code">${h(state.lastCode.code)}</p>
      <p class="sub">${h(state.lastCode.role)}として参加できます。期限：${h(fmtDate(state.lastCode.expiresAt))}・${state.lastCode.maxUses}人まで。画面を閉じると、もう見られません。</p>
      <div class="actions">
        <button data-act="copycode" class="primary">コードをコピー</button>
        <button data-act="closecode">閉じる</button>
      </div>
    </section>` : '';
  const invRows = state.invites.length ? state.invites.map((inv) => {
    const [label, cls] = inviteStatus(inv);
    const usable = label === '有効';
    return `
      <li>
        <div class="row"><span>${h(inv.role)}</span><span class="tags"><span class="${cls}">${label}</span></span></div>
        <div class="sub">使われた ${inv.uses}／${inv.maxUses} 人・期限 ${h(fmtDate(inv.expiresAt))}・発行 ${h(inv.by)}</div>
        ${usable ? `<div class="actions"><button data-act="revoke" data-id="${h(inv.id)}">無効にする</button></div>` : ''}
      </li>`;
  }).join('') : '<li class="sub">まだ発行していません</li>';
  const itemFields = state.items.size
    ? [...state.items.values()].map((it) =>
      `<label>${h(it.name)}（1セットに）<input type="number" min="0" max="999" value="0" data-keep="kl-${it.id}"></label>`).join('')
    : '<p class="sub">先に物品を追加してください</p>';
  return `
    ${codeBox}
    <section class="card">
      <div class="name">招待コードを発行する</div>
      <p class="sub">コードを入力した人が、この組織に入れます。役割と期限と人数を決めて発行してください。</p>
      <div class="stack">
        <label>役割 <select data-keep="inv-role">${ROLE_NAMES.map((r) => `<option${r === '看護師' ? ' selected' : ''}>${r}</option>`).join('')}</select></label>
        <label>有効期限（日）<input type="number" min="1" max="30" value="7" data-keep="inv-days"></label>
        <label>使える人数 <input type="number" min="1" max="50" value="1" data-keep="inv-uses"></label>
        <div class="actions"><button data-act="invite" class="primary">コードを発行する</button></div>
      </div>
    </section>
    <section class="card">
      <div class="name">発行した招待コード</div>
      <ul class="plain">${invRows}</ul>
    </section>
    <section class="card">
      <div class="name">物品を追加する</div>
      <div class="stack">
        <label>名前 <input type="text" maxlength="60" data-keep="ad-name"></label>
        <label>部署 <input type="text" maxlength="30" data-keep="ad-ward"></label>
        <label>場所（棚など）<input type="text" maxlength="30" data-keep="ad-loc"></label>
        <label>ロット <input type="text" maxlength="30" data-keep="ad-lot"></label>
        <label>使用期限 <input type="date" data-keep="ad-exp"></label>
        <label>在庫 <input type="number" min="0" max="99999" value="0" data-keep="ad-stock"></label>
        <label>最低在庫 <input type="number" min="0" max="99999" value="0" data-keep="ad-min"></label>
        <div class="actions"><button data-act="additem" class="primary">物品を追加する</button></div>
      </div>
    </section>
    <section class="card">
      <div class="name">処置セットを作る</div>
      <p class="sub">1セットに使う材料の数を入れてください（0の物品は入りません）。</p>
      <div class="stack">
        <label>セット名 <input type="text" maxlength="40" data-keep="kit-name"></label>
        ${itemFields}
        <div class="actions"><button data-act="addkit" class="primary">セットを作る</button></div>
      </div>
    </section>`;
}

// ---- 画面：操作履歴（誰が何をしたか） ----
function renderHistory() {
  return state.audit.length
    ? `<ul class="plain">${state.audit.map((e) =>
        `<li><div class="sub">${h(new Date(e.at).toLocaleString('ja-JP'))}</div>${h(e.text)}</li>`).join('')}</ul>`
    : '<p class="empty">まだ操作がありません</p>';
}

const VIEWS = {
  home: renderHome, stock: renderStock, scan: renderScan, order: renderOrder,
  loans: renderLoans, kits: renderKits, history: renderHistory, admin: renderAdmin,
};

function setBusy(v) {
  document.querySelectorAll('button[data-act]').forEach((b) => { b.disabled = v; });
}

// 画面を描き直す。入力中の値は残し、打っていた欄の位置もそのまま戻す
function renderAll() {
  if (!state.me) return;
  const keep = new Map();
  document.querySelectorAll('[data-keep][data-edited]').forEach((el) => keep.set(el.dataset.keep, el.value));
  const ae = document.activeElement;
  const focusKey = ae?.dataset?.keep ?? null;
  const caret = ae && typeof ae.selectionStart === 'number' ? ae.selectionStart : null;

  $('#main').innerHTML = VIEWS[tab]();
  document.querySelectorAll('[data-keep]').forEach((el) => {
    if (keep.has(el.dataset.keep)) {
      el.value = keep.get(el.dataset.keep);
      el.dataset.edited = '1';
    }
  });
  $('#tabs').innerHTML = tabsFor().map(([k, l]) =>
    `<button data-act="tab" data-v="${k}" class="${k === tab ? 'on' : ''}">${l}</button>`).join('');
  setBusy(inFlight);

  // 別の人の操作で描き直されても、打っている途中の欄にフォーカスを戻す
  if (focusKey) {
    const el = document.querySelector(`[data-keep="${CSS.escape(focusKey)}"]`);
    if (el) {
      el.focus();
      try { if (caret !== null) el.setSelectionRange(caret, caret); } catch { /* 数字の欄などは位置を持たない */ }
    }
  }
  if (tab === 'scan') attachCam();
}

// ---- カメラでのQR読み取り ----
function attachCam() {
  const v = document.querySelector('#cam');
  if (v && camStream && v.srcObject !== camStream) {
    v.srcObject = camStream;
    v.play().catch(() => {});
  }
}

// コード（FM:物品ID）から物品を探して、その画面を出す。外から来た文字列なので、形を確かめてから使う
function found(raw) {
  const m = /^FM:([a-z0-9-]{1,40})$/.exec(String(raw).trim());
  const it = m ? state.items.get(m[1]) : null;
  scanItemId = it ? it.id : null;
  scanNotice = it ? '' : 'この物品のコードではありません（FM:物品ID の形式で入力してください）';
  renderAll();
}

async function tick() {
  const v = document.querySelector('#cam');
  if (!v || !detector || v.readyState < 2) return;
  let codes;
  try { codes = await detector.detect(v); } catch { return; }
  const raw = codes[0]?.rawValue;
  if (!raw) return;
  if (raw === lastRaw && Date.now() - lastAt < 3000) return; // 同じコードを連続で拾わない
  lastRaw = raw;
  lastAt = Date.now();
  found(raw);
}

async function startScan() {
  if (camStream) return;
  if (!('BarcodeDetector' in window) || !navigator.mediaDevices?.getUserMedia) {
    scanNotice = 'このブラウザではカメラが使えません。コードを手で入力してください';
    return renderAll();
  }
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
  } catch {
    camStream = null;
    scanNotice = 'カメラを使えませんでした。ブラウザでの許可を確かめてください';
    return renderAll();
  }
  try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = null; }
  scanNotice = '';
  clearInterval(scanTimer);
  scanTimer = setInterval(tick, 300);
  renderAll();
}

// カメラを確実に止める（画面を離れた・隠れた・ログアウトしたとき）
function stopScan() {
  clearInterval(scanTimer);
  scanTimer = null;
  if (camStream) camStream.getTracks().forEach((t) => t.stop());
  camStream = null;
  detector = null;
  lastRaw = '';
  scanItemId = null;
  scanNotice = '';
}

// ---- 操作の送信（確定するまで、画面の数字は変えない） ----
async function send(fields, confirmText, doneText) {
  if (inFlight || !state.me) return false;
  if (!confirm(confirmText)) return false;
  const pk = JSON.stringify(fields);
  const opId = pending.get(pk) ?? newId();
  pending.set(pk, opId);
  inFlight = true;
  setBusy(true);
  let ok = false;
  try {
    const r = await api('/api/operations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fields, opId }),
    });
    const body = await r.json();
    pending.delete(pk);
    ok = !!body.ok;
    toast(body.ok ? doneText : body.error);
  } catch (e) {
    if (e instanceof AuthError) pending.delete(pk);
    else toast('通信できませんでした。まだ確定していません。もう一度押すと同じ操作を送ります。');
  } finally {
    inFlight = false;
    setBusy(false);
  }
  return ok;
}

async function stockAction(act, itemId) {
  const it = state.items.get(itemId);
  const qty = Number(val(`qty-${itemId}`));
  if (!validQty(qty, 9999)) return toast('数量は1〜9999の整数で入力してください');
  const label = { use: '使用', restock: '補充', lend: '貸出' }[act];
  const fields = { type: act, itemId, qty };
  let extra = '';
  if (act === 'lend') {
    fields.borrower = val(`who-${itemId}`).trim();
    if (!fields.borrower) return toast('借りる人の名前を入力してください');
    extra = `\n借りる人：${fields.borrower}`;
  }
  return send(fields, `${it.name} を ${qty} 個「${label}」します。${extra}\n担当：${myName()}`,
    `${label}しました：${it.name} ${qty} 個`);
}

async function returnAction(loanId) {
  const ln = state.loans.get(loanId);
  const qty = Number(val(`rq-${loanId}`));
  if (!validQty(qty, ln.outstanding)) return toast(`返す数は1〜${ln.outstanding}の整数で入力してください`);
  const name = state.items.get(ln.itemId)?.name ?? '物品';
  return send({ type: 'return', loanId, qty }, `${name} を ${qty} 個 返却します（${ln.borrower}）。\n担当：${myName()}`,
    `返却しました：${name} ${qty} 個`);
}

async function kitAction(kitId) {
  const kit = state.kits.find((k) => k.id === kitId);
  const qty = Number(val(`kq-${kitId}`));
  if (!validQty(qty, 10)) return toast('セット数は1〜10の整数で入力してください');
  const lines = kit.lines.map((ln) => `・${state.items.get(ln.itemId)?.name ?? '物品'} ${ln.n * qty} 個`).join('\n');
  return send({ type: 'kit', kitId, qty },
    `${kit.name} を ${qty} セット使います。\n${lines}\n\n1つでも足りないと、何も使われません。\n担当：${myName()}`,
    `${kit.name}（${qty} セット）を使いました`);
}

// ---- 管理者の操作 ----
async function addItemAction() {
  const f = {
    type: 'additem', name: val('ad-name').trim(), ward: val('ad-ward').trim(), location: val('ad-loc').trim(),
    lot: val('ad-lot').trim(), expiry: val('ad-exp'), stock: Number(val('ad-stock')), minStock: Number(val('ad-min')),
  };
  const ok = await send(f, `「${f.name || '（名前なし）'}」を物品に追加します（在庫 ${f.stock}・最低 ${f.minStock}）。\n担当：${myName()}`,
    `物品を追加しました：${f.name}`);
  if (ok) clearFields('ad-');
  return ok;
}

async function addKitAction() {
  const lines = [...state.items.values()]
    .map((it) => ({ itemId: it.id, n: Number(val(`kl-${it.id}`)) }))
    .filter((ln) => ln.n > 0);
  const name = val('kit-name').trim();
  const ok = await send({ type: 'addkit', name, lines },
    `セット「${name || '（名前なし）'}」を作ります（${lines.length} 種類の材料）。\n担当：${myName()}`,
    `セットを作りました：${name}`);
  if (ok) clearFields('kl-', 'kit-name');
  return ok;
}

function clearFields(prefix, ...extra) {
  document.querySelectorAll('[data-keep]').forEach((el) => {
    const k = el.dataset.keep;
    if (k.startsWith(prefix) || extra.includes(k)) {
      el.value = el.type === 'number' ? '0' : '';
      delete el.dataset.edited;
    }
  });
}

async function loadInvites() {
  try {
    const body = await (await api('/api/invites')).json();
    if (body.ok) {
      state.invites = body.invites;
      renderAll();
    }
  } catch (e) {
    if (!(e instanceof AuthError)) toast('招待の一覧を読めませんでした');
  }
}

async function inviteAction() {
  const role = val('inv-role');
  const days = Number(val('inv-days'));
  const uses = Number(val('inv-uses'));
  try {
    const body = await (await postJson('/api/invites', { role, days, uses })).json();
    if (!body.ok) return toast(body.error);
    state.lastCode = { code: body.code, role: body.invite.role, expiresAt: body.invite.expiresAt, maxUses: body.invite.maxUses };
    toast('招待コードを発行しました');
    await loadInvites();
  } catch (e) {
    if (!(e instanceof AuthError)) toast('通信できませんでした');
  }
}

async function revokeAction(id) {
  if (!confirm('この招待コードを無効にします。よろしいですか？')) return;
  try {
    const body = await (await postJson('/api/invites/revoke', { id })).json();
    if (!body.ok) return toast(body.error);
    state.invites = body.invites;
    toast('招待コードを無効にしました');
    renderAll();
  } catch (e) {
    if (!(e instanceof AuthError)) toast('通信できませんでした');
  }
}

async function copyCode() {
  if (!state.lastCode) return;
  try {
    await navigator.clipboard.writeText(state.lastCode.code);
    toast('コードをコピーしました');
  } catch {
    toast('コピーできませんでした。コードを手で写してください');
  }
}

// ---- ボタンの操作（画面を描き直しても効くように、まとめて受ける） ----
document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b || b.disabled) return;
  const { act, id, v } = b.dataset;
  if (act === 'tab') {
    if (tab === 'scan' && v !== 'scan') stopScan(); // スキャン画面を離れたらカメラを止める
    tab = v;
    renderAll();
    if (v === 'admin') loadInvites();
    return;
  }
  if (act === 'ward') { wardFilter = v; return renderAll(); }
  if (act === 'sort') { itemSort = v; return renderAll(); }
  if (act === 'mine') { mineOnly = !mineOnly; return renderAll(); }
  if (act === 'cam') return startScan();
  if (act === 'camoff') { stopScan(); return renderAll(); }
  if (act === 'lookup') return found(val('code'));
  if (act === 'copyorder') return copyOrder();
  if (act === 'return') return returnAction(id);
  if (act === 'kit') return kitAction(id);
  if (act === 'invite') return inviteAction();
  if (act === 'revoke') return revokeAction(id);
  if (act === 'copycode') return copyCode();
  if (act === 'closecode') { state.lastCode = null; return renderAll(); }
  if (act === 'additem') return addItemAction();
  if (act === 'addkit') return addKitAction();
  if (!canAct()) return toast('閲覧のみのため、操作はできません');
  if (act === 'use' || act === 'restock' || act === 'lend') return stockAction(act, id);
});
document.addEventListener('input', (e) => {
  if (e.target.dataset.keep) e.target.dataset.edited = '1';
  if (e.target.dataset.keep === 'q') { itemQuery = e.target.value; renderAll(); } // 打つたびに絞り込む（入力の位置は戻す）
});
document.addEventListener('change', (e) => {
  if (e.target.dataset.keep) e.target.dataset.edited = '1';
});
// 画面が隠れたら、カメラを止める（戻ったときは、もう一度起動する）
document.addEventListener('visibilitychange', () => {
  if (document.hidden && camStream) {
    stopScan();
    if (state.me) renderAll();
  }
});

// ---- サーバーからの状態を反映する ----
function loadSnapshot(s) {
  state.me = s.me;
  state.items = new Map(s.items.map((it) => [it.id, it]));
  state.loans = new Map(s.loans.map((ln) => [ln.id, ln]));
  state.audit = s.audit;
  state.kits = s.kits;
  state.seq = s.seq;
}

function applyChange(ev) {
  for (const it of ev.items) {
    const cur = state.items.get(it.id);
    if (cur && it.version <= cur.version) continue; // 古い版は無視
    state.items.set(it.id, it);
    flashSet.add(it.id);
    setTimeout(() => flashSet.delete(it.id), 1300);
  }
  for (const ln of ev.loans) state.loans.set(ln.id, ln);
  for (const k of ev.kits ?? []) state.kits = state.kits.filter((x) => x.id !== k.id).concat(k);
  // 閲覧のみの人には履歴が届かない（null）
  if (ev.audit && !state.audit.some((e) => e.id === ev.audit.id)) {
    state.audit.unshift(ev.audit);
    state.audit.length = Math.min(state.audit.length, 50);
  }
  state.seq = ev.seq;
  renderAll();
}

// 最初の1回だけ：大きな表示の設定と、ログアウトの準備
function initControls() {
  if (controlsReady) return;
  controlsReady = true;
  const big = $('#big');
  big.checked = localStorage.getItem('findmed.big') === '1';
  document.body.classList.toggle('big', big.checked);
  big.addEventListener('change', () => {
    document.body.classList.toggle('big', big.checked);
    localStorage.setItem('findmed.big', big.checked ? '1' : '0');
  });
  $('#logout').addEventListener('click', logout);
}

function closeStream() {
  if (es) {
    es.close();
    es = null;
  }
}

// 入り方の切り替え（ログイン／招待コードで参加／組織をつくる）
function showMode(mode) {
  for (const [k, id] of Object.entries(MODES)) $('#' + id).hidden = k !== mode;
  document.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  setNotice('');
}
document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => showMode(b.dataset.mode)));

// 3つの入り口の送信。パスワードは送ったらすぐ画面から消す
async function submitAuth(e) {
  e.preventDefault();
  const f = e.target;
  const url = { loginForm: '/api/login', joinForm: '/api/join', orgForm: '/api/org' }[f.id];
  const data = {};
  for (const [k, v] of new FormData(f)) data[k] = k === 'password' ? v : String(v).trim();
  f.password.value = '';
  setNotice('');
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const body = await r.json();
    if (!r.ok) return setNotice(body.error ?? 'できませんでした');
    f.reset();
    start();
  } catch {
    setNotice('通信できませんでした。もう一度お試しください');
  }
}
for (const id of Object.values(MODES)) $('#' + id).addEventListener('submit', submitAuth);

// ログイン画面に戻す。画面の中の情報と、未確定の操作の記録、カメラも消す
function showLogin(message = '') {
  closeStream();
  stopScan();
  state.me = null;
  state.items = new Map();
  state.loans = new Map();
  state.audit = [];
  state.kits = [];
  state.invites = [];
  state.lastCode = null;
  flashSet.clear();
  pending.clear();
  $('#main').innerHTML = '';
  $('#tabs').innerHTML = '';
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#loginForm').password.value = '';
  showMode('login');
  setNotice(message);
  setStatus('ログアウト中', false);
  $('#loginForm').username.focus();
}

function enterApp(s) {
  loadSnapshot(s);
  initControls();
  tab = { 看護師: 'stock', 医師: 'kits' }[s.me.role] ?? 'home';
  $('#whoami').textContent = `${s.orgName}｜${s.me.name}（${s.me.role}）`;
  $('#login').hidden = true;
  $('#app').hidden = false;
  setNotice('');
  renderAll();
  openStream(s);
}

function openStream(s) {
  closeStream();
  es = new EventSource(`/api/stream?since=${encodeURIComponent(`${s.epoch}.${s.seq}`)}`);
  es.onopen = () => setStatus('リアルタイム接続中', true);
  es.onerror = () => {
    // 接続が閉じられた＝ログインが切れた（無操作の時間を過ぎた、または別の場所でログアウトした）
    if (es && es.readyState === EventSource.CLOSED) {
      showLogin('一定時間操作がなかったため、ログアウトしました。もう一度ログインしてください');
      return;
    }
    setStatus('再接続中…（表示が古い可能性があります）', false);
  };
  es.addEventListener('change', (e) => applyChange(JSON.parse(e.data)));
  es.addEventListener('resync', (e) => {
    loadSnapshot(JSON.parse(e.data));
    renderAll();
    toast('最新の状態に取り直しました');
  });
}

async function start() {
  try {
    enterApp(await (await api('/api/state')).json());
  } catch (e) {
    if (e instanceof AuthError) return; // ログイン画面を出した
    setStatus('サーバーに接続できません。再試行中…', false);
    setTimeout(start, 2000);
  }
}

async function logout() {
  try {
    await fetch('/api/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    // 通信できなくても、この画面は閉じる
  }
  showLogin('ログアウトしました');
}

start();
