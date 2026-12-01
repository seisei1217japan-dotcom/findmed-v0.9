// 実行：node worker/test-store.mjs
// 在庫の計算・パスワードの暗号・招待コードを確かめる（Cloudflare の実行環境は使わない）

import assert from 'node:assert/strict';
import { OpError, ROLES, apply, canResume, dumpOrg, newOrg, redact, restoreOrg, snapshot } from './store.mjs';
import { hashPassword, makeInviteCode, normCode, sha256Hex, verifyPassword } from './crypto.mjs';

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log('ok -', name);
};

const admin = { id: 'u1', name: '管理太郎', role: '管理者', ...ROLES.管理者, orgId: 'org-1' };
const nurse = { id: 'u2', name: '看護花子', role: '看護師', ...ROLES.看護師, orgId: 'org-1' };
const viewer = { id: 'u3', name: '閲覧者', role: '閲覧のみ', ...ROLES.閲覧のみ, orgId: 'org-1' };

const org = newOrg('org-1', 'テスト病院');
apply(org, { type: 'additem', name: 'ガーゼ', ward: '外科', location: '棚A', lot: 'L1', expiry: '2030-01-01', stock: 5, minStock: 2 }, admin);
apply(org, { type: 'additem', name: 'テープ', ward: '外科', location: '棚B', lot: 'L2', expiry: '2030-01-01', stock: 1, minStock: 1 }, admin);
const [gauze, tape] = [...org.items.values()].map((i) => i.id);

await check('閲覧のみの人は操作できない（403）', () => {
  assert.throws(() => apply(org, { type: 'use', itemId: gauze, qty: 1 }, viewer),
    (e) => e instanceof OpError && e.status === 403);
});

await check('看護師は使用でき、在庫が減る', () => {
  apply(org, { type: 'use', itemId: gauze, qty: 2 }, nurse);
  assert.equal(org.items.get(gauze).stock, 3);
});

await check('在庫より多く使うと失敗し、何も変わらない（409）', () => {
  assert.throws(() => apply(org, { type: 'use', itemId: gauze, qty: 9 }, nurse),
    (e) => e instanceof OpError && e.status === 409);
  assert.equal(org.items.get(gauze).stock, 3);
});

await check('看護師は物品を追加できない（403）', () => {
  assert.throws(() => apply(org, { type: 'additem', name: 'x', ward: 'a', location: 'b', lot: 'c', expiry: '2030-01-01', stock: 1, minStock: 1 }, nurse),
    (e) => e.status === 403);
});

await check('セットは材料が全部そろうときだけ使われる（途中で止まらない）', () => {
  apply(org, { type: 'addkit', name: '縫合セット', lines: [{ itemId: gauze, n: 1 }, { itemId: tape, n: 1 }] }, admin);
  const kitId = [...org.kits.keys()][0];
  const before = org.items.get(gauze).stock;
  assert.throws(() => apply(org, { type: 'kit', kitId, qty: 2 }, nurse), (e) => e.status === 409);
  assert.equal(org.items.get(gauze).stock, before, 'テープが足りないので、ガーゼも減らない');
  apply(org, { type: 'kit', kitId, qty: 1 }, nurse);
  assert.equal(org.items.get(gauze).stock, before - 1);
  assert.equal(org.items.get(tape).stock, 0);
});

await check('貸出と返却。閲覧のみの人には、借りた人の名前と履歴を出さない', () => {
  apply(org, { type: 'lend', itemId: gauze, qty: 1, borrower: '○○病院' }, nurse);
  const loan = [...org.loans.values()][0];
  assert.equal(loan.outstanding, 1);
  apply(org, { type: 'return', loanId: loan.id, qty: 1 }, nurse);
  assert.equal(org.loans.get(loan.id).outstanding, 0);

  apply(org, { type: 'lend', itemId: gauze, qty: 1, borrower: '秘密の相手' }, nurse);
  const ev = org.eventLog.at(-1);
  assert.equal(redact(ev, false).loans[0].borrower, '非公開');
  assert.equal(redact(ev, false).audit, null);
  assert.equal(redact(ev, true).loans[0].borrower, '秘密の相手');

  const view = snapshot(org, viewer);
  assert.deepEqual(view.audit, []);
  assert.ok(view.loans.every((l) => l.borrower === '非公開'));
});

await check('再開：同じ版・範囲内なら再開でき、違えば全体を送り直す', () => {
  assert.equal(canResume(org, org.epoch, org.seq - 1), true);
  assert.equal(canResume(org, 'other-epoch', org.seq - 1), false);
  assert.equal(canResume(org, org.epoch, org.seq + 5), false);
});

await check('保存して読み直すと、画面に出る中身が同じになる', () => {
  const back = restoreOrg(JSON.parse(JSON.stringify(dumpOrg(org))));
  assert.equal(JSON.stringify(snapshot(back, admin)), JSON.stringify(snapshot(org, admin)));
});

await check('パスワードは、正しいものだけ通る', async () => {
  const h = await hashPassword('correct horse battery');
  assert.equal(await verifyPassword('correct horse battery', h), true);
  assert.equal(await verifyPassword('wrong password here', h), false);
  assert.equal(await verifyPassword('correct horse battery', 'bogus'), false);
});

await check('招待コードの形と、入力のゆれの取り扱い', async () => {
  const code = makeInviteCode();
  assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}(-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}){3}$/);
  assert.equal(normCode(code.toLowerCase()), code.replace(/-/g, ''));
  assert.equal(normCode(' ab-cd ef '), 'ABCDEF');
  assert.equal((await sha256Hex('x')).length, 64);
});

console.log(`\n${passed} 件すべて通りました`);
