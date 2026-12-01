// FindMed β — 組織ごとの在庫・貸出・セット・招待コード
//
// 方針
//  - 組織どうしのデータは混ざらない（組織ごとに別の入れ物を持つ）
//  - 操作は、コピーの上で全部計算してから、すべて成功したときだけ確定する（途中で止まらない）
//  - 操作できるかどうかは、ログイン中の本人の役割から決める（画面からは決めさせない）
//  - 招待コードは本物の値を残さない（SHA-256 のみ保存）。発行したときに一度だけ画面に出す

import { createHash, randomBytes } from 'node:crypto';

export class OpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const DAY = 86_400_000;
export const ROLES = {
  管理者: { canOperate: true, canAdmin: true },
  医師: { canOperate: true, canAdmin: false },
  看護師: { canOperate: true, canAdmin: false },
  閲覧のみ: { canOperate: false, canAdmin: false },
};
const EPOCH = Date.now().toString(36); // 起動ごとに変わる。再起動をまたいだ古い再送を検出する
const LOG_LIMIT = 1000;
const AUDIT_LIMIT = 200;
const INVITE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 0・O・1・I を除いた32文字（256の約数なので偏らない）
const QTY_TYPES = new Set(['use', 'restock', 'lend', 'return', 'kit']);
const ADMIN_TYPES = new Set(['additem', 'addkit']);

const orgs = new Map();
const rnd = (n) => randomBytes(n).toString('hex');
const inDays = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const txt = (v, max) => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s.length >= 1 && s.length <= max ? s : null;
};
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const digest = (s) => createHash('sha256').update(s).digest('hex');

// ---- 組織 ----
export function createOrg(name) {
  const org = {
    id: 'org-' + rnd(8), name, epoch: EPOCH, seq: 0, auditSeq: 0,
    items: new Map(), loans: new Map(), kits: new Map(), invites: new Map(),
    audit: [], eventLog: [], results: new Map(),
  };
  orgs.set(org.id, org);
  return org;
}
export const getOrg = (id) => orgs.get(id) ?? null;
export const dropOrg = (id) => { orgs.delete(id); };

// ---- 招待コード ----
export const normCode = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function makeCode() {
  let raw = '';
  for (const b of randomBytes(16)) raw += INVITE_CHARS[b % 32];
  return raw.replace(/(.{4})(?=.)/g, '$1-'); // XXXX-XXXX-XXXX-XXXX
}

const publicInvite = (i) => ({
  id: i.id, role: i.role, createdAt: i.createdAt, expiresAt: i.expiresAt,
  maxUses: i.maxUses, uses: i.uses, revoked: i.revoked, by: i.by,
});

export function issueInvite(org, { role, days, uses, by }) {
  if (!Object.hasOwn(ROLES, role)) throw new OpError(400, '役割が不正です');
  if (!intIn(days, 1, 30)) throw new OpError(400, '有効期限は1〜30日で指定してください');
  if (!intIn(uses, 1, 50)) throw new OpError(400, '使える人数は1〜50人で指定してください');
  const code = makeCode();
  const inv = {
    id: 'inv-' + rnd(6), digest: digest(normCode(code)), role,
    createdAt: Date.now(), expiresAt: Date.now() + days * DAY,
    maxUses: uses, uses: 0, revoked: false, by,
  };
  org.invites.set(inv.id, inv);
  return { code, invite: publicInvite(inv) };
}

export const listInvites = (org) =>
  [...org.invites.values()].map(publicInvite).sort((a, b) => b.createdAt - a.createdAt);

export function revokeInvite(org, id) {
  const inv = org.invites.get(id);
  if (!inv) throw new OpError(404, '招待が見つかりません');
  inv.revoked = true;
}

// 招待コードを「使う権利」として先に数える（同時に使われても、人数を超えないように）
export function reserveInvite(code) {
  const d = digest(normCode(code));
  for (const org of orgs.values()) {
    for (const inv of org.invites.values()) {
      if (inv.digest !== d) continue;
      if (inv.revoked || Date.now() > inv.expiresAt || inv.uses >= inv.maxUses) return null;
      inv.uses += 1;
      return { org, inv };
    }
  }
  return null;
}

// 参加できなかったときは、数えた分を戻す
export function releaseInvite(inv) {
  inv.uses = Math.max(0, inv.uses - 1);
}

// ---- 操作の計算（コピーの上で行い、全部そろって成功したものだけ確定する） ----
function plan(org, body, who) {
  const touched = new Map();      // 変更する物品（コピー）
  const loanTouched = new Map();  // 変更する貸出（コピー）
  const kitTouched = new Map();   // 追加するセット
  const get = (id) => {
    if (!touched.has(id)) {
      const it = org.items.get(id);
      if (!it) throw new OpError(400, '物品が見つかりません');
      touched.set(id, { ...it });
    }
    return touched.get(id);
  };
  const take = (it, n) => {
    if (it.stock < n) throw new OpError(409, '在庫が足りません');
    it.stock -= n;
  };
  const done = (text) => ({ touched, loanTouched, kitTouched, text });
  const { type, qty } = body;

  switch (type) {
    case 'use': {
      const it = get(body.itemId);
      take(it, qty);
      return done(`${who.name} が ${it.name} を ${qty} 個 使用`);
    }
    case 'restock': {
      const it = get(body.itemId);
      it.stock += qty;
      return done(`${who.name} が ${it.name} を ${qty} 個 補充`);
    }
    case 'lend': {
      const it = get(body.itemId);
      take(it, qty);
      it.lent += qty;
      const borrower = body.borrower.trim();
      const id = 'ln-' + rnd(6);
      loanTouched.set(id, {
        id, itemId: body.itemId, borrower, qty, outstanding: qty, lentAt: inDays(0), dueDate: inDays(7),
      });
      return done(`${who.name} が ${it.name} を ${qty} 個 ${borrower} に貸出`);
    }
    case 'return': {
      const cur = org.loans.get(body.loanId);
      if (!cur) throw new OpError(400, '貸出記録が見つかりません');
      if (cur.outstanding < qty) throw new OpError(409, '返却できる数を超えています');
      loanTouched.set(cur.id, { ...cur, outstanding: cur.outstanding - qty });
      const it = get(cur.itemId);
      it.lent -= qty;
      it.stock += qty;
      return done(`${who.name} が ${it.name} を ${qty} 個 返却（${cur.borrower}）`);
    }
    case 'kit': {
      const kit = org.kits.get(body.kitId);
      if (!kit) throw new OpError(400, 'セットが見つかりません');
      for (const ln of kit.lines) take(get(ln.itemId), ln.n * qty);
      return done(`${who.name} が ${kit.name} を ${qty} セット 使用`);
    }
    case 'additem': {
      const name = txt(body.name, 60);
      const ward = txt(body.ward, 30);
      const location = txt(body.location, 30);
      const lot = txt(body.lot, 30);
      if (!name || !ward || !location || !lot) throw new OpError(400, '名前・部署・場所・ロットを入力してください');
      if (!isDate(body.expiry)) throw new OpError(400, '使用期限は日付（年-月-日）で入力してください');
      if (!intIn(body.stock, 0, 99999) || !intIn(body.minStock, 0, 99999))
        throw new OpError(400, '在庫と最低在庫は0以上の整数で入力してください');
      const id = 'it-' + rnd(6);
      touched.set(id, {
        id, name, ward, location, lot, expiry: body.expiry, stock: body.stock, minStock: body.minStock, lent: 0,
      });
      return done(`${who.name} が ${name} を物品に追加（在庫 ${body.stock}）`);
    }
    case 'addkit': {
      const name = txt(body.name, 40);
      if (!name) throw new OpError(400, 'セット名を入力してください');
      if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 10)
        throw new OpError(400, '材料は1〜10種類で指定してください');
      const seen = new Set();
      const lines = body.lines.map((ln) => {
        if (!ln || typeof ln.itemId !== 'string' || !intIn(ln.n, 1, 999) || !org.items.has(ln.itemId) || seen.has(ln.itemId))
          throw new OpError(400, '材料の指定が正しくありません');
        seen.add(ln.itemId);
        return { itemId: ln.itemId, n: ln.n };
      });
      const id = 'kit-' + rnd(6);
      kitTouched.set(id, { id, name, lines });
      return done(`${who.name} が セット「${name}」を追加`);
    }
    default:
      throw new OpError(400, '操作の種類が不正です');
  }
}

// 確定する。ここまで来たら、もう失敗しない
function commit(org, out) {
  const items = [];
  for (const [id, draft] of out.touched) {
    const prev = org.items.get(id);
    const saved = { ...draft, version: (prev?.version ?? 0) + 1 };
    org.items.set(id, saved);
    items.push(saved);
  }
  const loans = [];
  for (const [id, ln] of out.loanTouched) {
    org.loans.set(id, ln);
    loans.push(ln);
  }
  const kits = [];
  for (const [id, kit] of out.kitTouched) {
    org.kits.set(id, kit);
    kits.push(kit);
  }
  const entry = { id: ++org.auditSeq, at: new Date().toISOString(), text: out.text };
  org.audit.unshift(entry);
  if (org.audit.length > AUDIT_LIMIT) org.audit.length = AUDIT_LIMIT;
  const ev = { seq: ++org.seq, items, loans, kits, audit: entry };
  org.eventLog.push(ev);
  if (org.eventLog.length > LOG_LIMIT) org.eventLog.shift();
  return ev;
}

// 操作を検証して確定する。失敗したら OpError を投げ、何も変えない
export function apply(org, body, who) {
  if (!who.canOperate) throw new OpError(403, '閲覧のみのため操作できません');
  const type = body.type;
  if (ADMIN_TYPES.has(type) && !who.canAdmin) throw new OpError(403, '管理者だけができる操作です');
  if (QTY_TYPES.has(type) && !intIn(body.qty, 1, type === 'kit' ? 10 : 9999))
    throw new OpError(400, '数量が不正です');
  if (type === 'lend' && !(typeof body.borrower === 'string' && body.borrower.trim()
    && body.borrower.trim().length <= 40))
    throw new OpError(400, '借りる人の名前を入力してください');
  return commit(org, plan(org, body, who));
}

// ---- 画面に渡す形（閲覧のみの人には、貸出の相手と履歴を渡さない） ----
export const viewLoan = (ln, canOperate) => (canOperate ? ln : { ...ln, borrower: '非公開' });

export function redact(ev, canOperate) {
  return {
    ...ev,
    loans: ev.loans.map((ln) => viewLoan(ln, canOperate)),
    audit: canOperate ? ev.audit : null,
  };
}

export function snapshot(org, user) {
  return {
    epoch: org.epoch,
    seq: org.seq,
    me: { ...user, orgName: org.name },
    orgName: org.name,
    items: [...org.items.values()],
    loans: [...org.loans.values()].map((ln) => viewLoan(ln, user.canOperate)),
    audit: user.canOperate ? org.audit.slice(0, 50) : [],
    kits: [...org.kits.values()],
  };
}

export const eventsSince = (org, from) => org.eventLog.filter((e) => e.seq > from);

export function canResume(org, epoch, from) {
  const oldest = org.eventLog[0]?.seq ?? org.seq + 1;
  return epoch === org.epoch && Number.isInteger(from) && from <= org.seq && from + 1 >= oldest;
}
