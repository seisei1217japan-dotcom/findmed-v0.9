// FindMed β — 組織・招待コード・権限・在庫・守りの自動テスト
// 実行：node test/org-test.mjs
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PW = 'correct-horse-battery';
const CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}(-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}){3}$/;
let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; console.log(`  ✔ ${name}`); }
  else { fail += 1; console.log(`  ✖ ${name}${detail ? `（${detail}）` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];

async function startServer(env = {}) {
  const port = 3900 + Math.floor(Math.random() * 90);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  await new Promise((resolve, reject) => {
    let out = '';
    const t = setTimeout(() => reject(new Error('起動できませんでした')), 10000);
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('FindMed β server')) { clearTimeout(t); resolve(); }
    });
    child.on('exit', () => reject(new Error('サーバーが止まりました')));
  });
  return base;
}

const cookieOf = (r) => {
  const m = /fm=([^;]+)/.exec(r.headers.get('set-cookie') ?? '');
  return m ? `fm=${m[1]}` : null;
};

async function call(base, method, p, { cookie, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body !== undefined || raw !== undefined) {
    h.Origin = base;
    h['Sec-Fetch-Site'] = 'same-origin';
    h['Content-Type'] = raw !== undefined ? 'text/plain' : 'application/json';
  }
  const r = await fetch(base + p, {
    method,
    headers: h,
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const json = await r.json().catch(() => null);
  return { status: r.status, json, cookie: cookieOf(r), headers: r.headers };
}

let seqId = 0;
const opId = () => `op${Date.now().toString(36)}${(seqId += 1)}x`;
const op = (base, cookie, body) => call(base, 'POST', '/api/operations', { cookie, body: { ...body, opId: opId() } });

// 画面の接続（SSE）を読む。次の change を待つ。閉じられたら 'closed'、時間切れなら 'timeout'
async function openSse(base, cookie) {
  const r = await fetch(`${base}/api/stream`, { headers: { Cookie: cookie, Accept: 'text/event-stream' } });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let pendingRead = null;
  const readChunk = () => {
    if (!pendingRead) pendingRead = reader.read();
    return pendingRead;
  };
  async function next(type = 'change', ms = 3000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const m = new RegExp(`event: ${type}\\ndata: (.*)\\n`).exec(buf);
      if (m) {
        buf = buf.slice(buf.indexOf(m[0]) + m[0].length);
        return JSON.parse(m[1]);
      }
      const left = deadline - Date.now();
      if (left <= 0) return 'timeout';
      const res = await Promise.race([readChunk(), sleep(left).then(() => ({ timeout: true }))]);
      if (res.timeout) return 'timeout';
      pendingRead = null;
      if (res.done) return 'closed';
      buf += dec.decode(res.value, { stream: true });
    }
  }
  return { next, close: () => reader.cancel().catch(() => {}) };
}

async function main() {
  const base = await startServer();

  console.log('1. 起動直後は、誰も入れない（固定のアカウントはない）');
  check('在庫は、ログインしないと見られない（401）', (await call(base, 'GET', '/api/state')).status === 401);
  const oldDemo = await call(base, 'POST', '/api/login', { body: { username: 'nurse1', password: 'x'.repeat(14) } });
  const nobody = await call(base, 'POST', '/api/login', { body: { username: 'zz-nobody', password: 'x'.repeat(14) } });
  check('以前の試用アカウントは存在しない（401）', oldDemo.status === 401);
  check('存在しない名前と、違うパスワードの返事は同じ', oldDemo.json?.error === nobody.json?.error && oldDemo.status === nobody.status);

  console.log('2. 組織をつくる（作った人が最初の管理者になる）');
  const weak = await call(base, 'POST', '/api/org', { body: { orgName: '施設A', name: '管理者A', username: 'admin-a', password: 'short' } });
  check('短いパスワードでは作れない（400）', weak.status === 400);
  const orgA = await call(base, 'POST', '/api/org', { body: { orgName: '施設A', name: '管理者A', username: 'admin-a', password: `${PW}-a` } });
  check('組織をつくれる（200・ログインもされる）', orgA.status === 200 && !!orgA.cookie);
  check('作った人は管理者', orgA.json?.me?.canAdmin === true && orgA.json?.me?.role === '管理者');
  const CA = orgA.cookie;
  const sA0 = (await call(base, 'GET', '/api/state', { cookie: CA })).json;
  check('組織は空から始まる（架空の物品はない）', sA0.items.length === 0 && sA0.kits.length === 0);
  const dup = await call(base, 'POST', '/api/org', { body: { orgName: '施設X', name: 'X', username: 'admin-a', password: `${PW}-x` } });
  check('同じユーザー名は使えない', dup.status === 400 && dup.json.error.includes('使われています'));
  const orgB = await call(base, 'POST', '/api/org', { body: { orgName: '施設B', name: '管理者B', username: 'admin-b', password: `${PW}-b` } });
  const CB = orgB.cookie;
  const wrongLogin = await call(base, 'POST', '/api/login', { body: { username: 'admin-a', password: 'wrong-wrong-wrong' } });
  check('間違ったパスワードは401', wrongLogin.status === 401);

  console.log('3. 物品の追加（管理者だけ）');
  const addItem = (cookie, fields) => op(base, cookie, {
    type: 'additem', name: '手袋（M）', ward: '3F 処置室', location: '棚A', lot: 'G-01',
    expiry: '2028-01-01', stock: 10, minStock: 4, ...fields,
  });
  check('使用期限の日付が不正なら追加できない（400）', (await addItem(CA, { expiry: '2026-13-45' })).status === 400);
  check('名前がないと追加できない（400）', (await addItem(CA, { name: '' })).status === 400);
  check('管理者は物品を追加できる', (await addItem(CA, {})).status === 200);
  await addItem(CA, { name: 'ガーゼ', lot: 'K-01', stock: 20, minStock: 5, location: '棚B' });
  await addItem(CA, { name: '注射器 5mL', lot: 'S-01', stock: 3, minStock: 5, location: '棚C', expiry: '2026-12-01' });
  const sA = (await call(base, 'GET', '/api/state', { cookie: CA })).json;
  check('追加した物品が3件見える', sA.items.length === 3);
  const glove = sA.items.find((i) => i.name === '手袋（M）');
  const gauze = sA.items.find((i) => i.name === 'ガーゼ');
  const syringe = sA.items.find((i) => i.name.startsWith('注射器'));
  check('物品の番号は、サーバーが決める（it-で始まる）', sA.items.every((i) => /^it-[0-9a-f]+$/.test(i.id)));

  console.log('4. 招待コード（管理者が発行し、入力した人が組織に入る）');
  const issue = (cookie, body) => call(base, 'POST', '/api/invites', { cookie, body });
  const r1 = await issue(CA, { role: '看護師', days: 7, uses: 1 });
  check('管理者は招待コードを発行できる', r1.status === 200 && r1.json.ok);
  check('コードは4文字×4のかたまりで、紛らわしい文字を使わない', CODE_RE.test(r1.json.code), r1.json.code);
  check('期限・人数・役割が不正なら出せない（400）',
    (await issue(CA, { role: '看護師', days: 0, uses: 1 })).status === 400
    && (await issue(CA, { role: '看護師', days: 7, uses: 99 })).status === 400
    && (await issue(CA, { role: '院長', days: 7, uses: 1 })).status === 400);
  const list = await call(base, 'GET', '/api/invites', { cookie: CA });
  check('発行済みの一覧には、コードそのものが出ない', list.json.invites.length >= 1 && !JSON.stringify(list.json).includes(r1.json.code));
  const codeNurse = r1.json.code;
  const codeViewer = (await issue(CA, { role: '閲覧のみ', days: 7, uses: 1 })).json.code;
  const codeDoctor = (await issue(CA, { role: '医師', days: 7, uses: 2 })).json.code;
  const codeRace = (await issue(CA, { role: '看護師', days: 7, uses: 1 })).json.code;
  const codeTaken = (await issue(CA, { role: '看護師', days: 7, uses: 1 })).json.code;
  const rv = await issue(CA, { role: '看護師', days: 7, uses: 1 });
  const codeRevoke = rv.json.code;

  const join = (code, username, password, name = '看護師テスト') =>
    call(base, 'POST', '/api/join', { body: { code, name, username, password } });
  const j1 = await join(codeNurse.replace(/-/g, '').toLowerCase(), 'nurse-a', `${PW}-n`);
  check('コードを入力して組織に入れる（大文字・ハイフンなしでもよい）',
    j1.status === 200 && j1.json.me.role === '看護師' && j1.json.me.orgName === '施設A', j1.json?.error);
  const CN = j1.cookie;
  check('使い切ったコードは使えない（400）', (await join(codeNurse, 'nurse-b', `${PW}-n2`)).status === 400);
  const j3 = await join('AAAA-BBBB-CCCC-DDDD', 'nobody-x', `${PW}-q`);
  check('存在しないコードは使えない（400・理由は細かく言わない）', j3.status === 400 && !j3.json.error.includes('存在'));
  const j4 = await join(codeTaken, 'nurse-a', `${PW}-t`);
  check('同じユーザー名だと入れず、コードは使ったことにならない', j4.status === 400 && j4.json.error.includes('使われています'));
  check('そのあと、同じコードを別の名前で使える', (await join(codeTaken, 'nurse-c', `${PW}-t`)).status === 200);
  await call(base, 'POST', '/api/invites/revoke', { cookie: CA, body: { id: rv.json.invite.id } });
  check('無効にしたコードは使えない（400）', (await join(codeRevoke, 'nurse-d', `${PW}-r`)).status === 400);
  const j7 = await join(codeViewer, 'viewer-a', `${PW}-v`, '実習生テスト');
  const CV = j7.cookie;
  check('閲覧のみのコードで入ると、役割は閲覧のみ', j7.status === 200 && j7.json.me.role === '閲覧のみ' && j7.json.me.canOperate === false);
  const j8 = await join(codeDoctor, 'doctor-a', `${PW}-d`, '医師テスト');
  const CD = j8.cookie;
  check('医師のコードで入れる（使えるのは2人まで）', j8.status === 200 && j8.json.me.role === '医師');
  const races = await Promise.all([1, 2, 3, 4, 5].map((i) => join(codeRace, `race-${i}`, `${PW}-r${i}`)));
  check('同時に5人が同じ1人分のコードを使っても、入れるのは1人だけ', races.filter((r) => r.status === 200).length === 1);
  check('看護師は招待コードを発行できない（403）', (await issue(CN, { role: '看護師', days: 7, uses: 1 })).status === 403);
  check('看護師は招待の一覧も見られない（403）', (await call(base, 'GET', '/api/invites', { cookie: CN })).status === 403);

  console.log('5. 役割ごとの権限・処置セット');
  const sN = (await call(base, 'GET', '/api/state', { cookie: CN })).json;
  check('看護師は、自分の組織の物品を見られる', sN.items.length === 3 && sN.me.orgName === '施設A');
  check('看護師は物品を追加できない（403）', (await addItem(CN, {})).status === 403);
  check('閲覧のみの人は操作できない（403）', (await op(base, CV, { type: 'use', itemId: glove.id, qty: 1 })).status === 403);
  check('看護師は使用できる', (await op(base, CN, { type: 'use', itemId: glove.id, qty: 2 })).status === 200);
  check('管理者は処置セットを作れる',
    (await op(base, CA, { type: 'addkit', name: '縫合セット', lines: [{ itemId: glove.id, n: 2 }, { itemId: gauze.id, n: 4 }] })).status === 200);
  check('看護師はセットを作れない（403）',
    (await op(base, CN, { type: 'addkit', name: 'x', lines: [{ itemId: glove.id, n: 1 }] })).status === 403);
  check('存在しない物品を材料にしたセットは作れない（400）',
    (await op(base, CA, { type: 'addkit', name: 'y', lines: [{ itemId: 'it-nope', n: 1 }] })).status === 400);
  const kitId = (await call(base, 'GET', '/api/state', { cookie: CN })).json.kits[0].id;
  check('セットを使うと、全部の材料が一度に減る', (await op(base, CN, { type: 'kit', kitId, qty: 1 })).status === 200);
  let st = (await call(base, 'GET', '/api/state', { cookie: CN })).json.items;
  check('手袋 10→8（使用）→6（セット）、ガーゼ 20→16', st.find((i) => i.id === glove.id).stock === 6 && st.find((i) => i.id === gauze.id).stock === 16);
  const kitBig = await op(base, CN, { type: 'kit', kitId, qty: 10 });
  st = (await call(base, 'GET', '/api/state', { cookie: CN })).json.items;
  check('足りないセットは409で、1つも減らない',
    kitBig.status === 409 && st.find((i) => i.id === glove.id).stock === 6 && st.find((i) => i.id === gauze.id).stock === 16);

  console.log('6. 組織どうしは混ざらない');
  const crossUse = await op(base, CB, { type: 'use', itemId: glove.id, qty: 1 });
  check('別の組織の物品は、番号を知っていても操作できない（400）', crossUse.status === 400 && crossUse.json.error.includes('物品が見つかりません'));
  const sB = (await call(base, 'GET', '/api/state', { cookie: CB })).json;
  check('別の組織の画面には、他の組織の物品と名前が出ない',
    sB.items.length === 0 && !JSON.stringify(sB).includes('手袋') && sB.me.orgName === '施設B');
  const invB = (await call(base, 'GET', '/api/invites', { cookie: CB })).json;
  check('別の組織の招待一覧に、他の組織の招待は出ない', !invB.invites.some((i) => i.id === r1.json.invite.id));

  console.log('7. 閲覧のみの人には、貸出の相手と履歴を渡さない（リアルタイムでも）');
  const sseN = await openSse(base, CN);
  const sseV = await openSse(base, CV);
  await sleep(150);
  await op(base, CN, { type: 'lend', itemId: gauze.id, qty: 1, borrower: '佐藤（架空）' });
  const evN = await sseN.next();
  const evV = await sseV.next();
  check('看護師の画面には、貸出の相手の名前と履歴が届く',
    evN.loans?.some((l) => l.borrower === '佐藤（架空）') && evN.audit?.text?.includes('貸出'));
  check('閲覧のみの人の画面には、相手の名前は「非公開」・履歴は届かない',
    evV.loans?.every((l) => l.borrower === '非公開') && evV.audit === null);
  const lnV = (await call(base, 'GET', '/api/state', { cookie: CV })).json;
  check('閲覧のみの人の一覧でも、相手の名前と履歴は見えない',
    lnV.loans.length >= 1 && lnV.loans.every((l) => l.borrower === '非公開') && lnV.audit.length === 0);
  sseN.close();
  sseV.close();

  console.log('8. 同時の操作・再送・不正な入力');
  const burst = await Promise.all(Array.from({ length: 200 }, () => op(base, CN, { type: 'use', itemId: syringe.id, qty: 1 })));
  check('200件を同時に使っても、在庫は3しかないので3件だけ成功する', burst.filter((r) => r.status === 200).length === 3);
  st = (await call(base, 'GET', '/api/state', { cookie: CN })).json.items;
  check('在庫がマイナスにならない（0で止まる）', st.find((i) => i.id === syringe.id).stock === 0);
  const same = `same${Date.now().toString(36)}ab`;
  const first = await call(base, 'POST', '/api/operations', { cookie: CN, body: { type: 'restock', itemId: gauze.id, qty: 1, opId: same } });
  const again = await call(base, 'POST', '/api/operations', { cookie: CN, body: { type: 'restock', itemId: gauze.id, qty: 1, opId: same } });
  check('同じ操作IDの再送は、二重に確定しない', first.status === 200 && again.json?.duplicate === true);
  check('数量が0の送信は確定しない（400）', (await op(base, CN, { type: 'use', itemId: gauze.id, qty: 0 })).status === 400);

  console.log('9. 守り（別サイトからの送信・応答の守り・ロック・ログアウト）');
  const evil = await fetch(`${base}/api/operations`, {
    method: 'POST',
    headers: { Cookie: CN, 'Content-Type': 'application/json', Origin: 'http://evil.example', 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ type: 'use', itemId: gauze.id, qty: 1, opId: opId() }),
  });
  check('別のサイトからの送信は断る（403）', evil.status === 403);
  check('JSON以外の送信は断る（415）', (await call(base, 'POST', '/api/operations', { cookie: CN, raw: 'hello' })).status === 415);
  const login = await call(base, 'POST', '/api/login', { body: { username: 'admin-a', password: `${PW}-a` } });
  const sc = login.headers.get('set-cookie') ?? '';
  check('ログインのCookieは HttpOnly・SameSite=Strict', sc.includes('HttpOnly') && sc.includes('SameSite=Strict'));
  const hs = (await fetch(`${base}/api/state`, { headers: { Cookie: CN } })).headers;
  const csp = hs.get('content-security-policy') ?? '';
  check('CSPは外部スクリプトを禁止し、枠への埋め込みを禁止', csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'"));
  check('カメラは自分のページだけ許可、マイクと位置情報は禁止',
    (hs.get('permissions-policy') ?? '').includes('camera=(self)') && (hs.get('permissions-policy') ?? '').includes('microphone=()'));
  const leaks = await Promise.all(['/store.mjs', '/auth.mjs', '/server.mjs'].map((p) => fetch(base + p)));
  check('サーバーのコードは渡さない（404）', leaks.every((r) => r.status === 404));
  const fails = [];
  for (let i = 0; i < 5; i += 1) fails.push((await call(base, 'POST', '/api/login', { body: { username: 'nurse-a', password: 'wrong-wrong-wrong' } })).status);
  const locked = await call(base, 'POST', '/api/login', { body: { username: 'nurse-a', password: `${PW}-n` } });
  check('間違いが続くと、正しいパスワードでも一時的にロック（429）', fails.every((s) => s === 401) && locked.status === 429);
  const sseL = await openSse(base, CV);
  await sleep(100);
  await call(base, 'POST', '/api/logout', { cookie: CV, body: {} });
  check('ログアウトすると、その人の画面の接続も閉じる', (await sseL.next('change', 2000)) === 'closed');
  check('ログアウト後は、同じ入場証では見られない（401）', (await call(base, 'GET', '/api/state', { cookie: CV })).status === 401);

  console.log('10. 無操作・最長時間の自動ログアウト（短い設定で確かめる）');
  const base2 = await startServer({ FINDMED_IDLE_MS: '1500', FINDMED_ABSOLUTE_MS: '3000', FINDMED_HEARTBEAT_MS: '300' });
  const c1 = (await call(base2, 'POST', '/api/org', { body: { orgName: '短い', name: '管理者C', username: 'admin-c', password: `${PW}-c` } })).cookie;
  check('作ったばかりは使える（200）', (await call(base2, 'GET', '/api/state', { cookie: c1 })).status === 200);
  const sseI = await openSse(base2, c1);
  await sleep(2000);
  check('無操作が続くと、自動でログアウト（401）', (await call(base2, 'GET', '/api/state', { cookie: c1 })).status === 401);
  check('無操作で、画面の接続も閉じる', (await sseI.next('change', 1000)) === 'closed');
  const c2 = (await call(base2, 'POST', '/api/org', { body: { orgName: '長い', name: '管理者D', username: 'admin-d', password: `${PW}-d` } })).cookie;
  const firstOk = await call(base2, 'GET', '/api/state', { cookie: c2 });
  for (let i = 0; i < 7; i += 1) {
    await sleep(500);
    await call(base2, 'GET', '/api/state', { cookie: c2 });
  }
  check('操作を続けていても、最長時間を過ぎると必ず401', firstOk.status === 200 && (await call(base2, 'GET', '/api/state', { cookie: c2 })).status === 401);

  children.forEach((c) => c.kill());
  console.log(`\n結果：${pass} 件成功 ／ ${fail} 件失敗`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.log(`  ✖ 想定外のエラー：${e.message}`);
  children.forEach((c) => c.kill());
  process.exit(1);
});
