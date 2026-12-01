// FindMed β — 全体の管理（ユーザー・ログイン・セッション・組織の一覧・招待コード）
//
// 一つだけ存在する Durable Object。ここでの処理は一つずつ順番に行われるので、
//  - 同時に参加しても、招待コードの使用人数を超えない
//  - 同じユーザー名が二重に登録されない
// 方針：パスワードは保存しない（PBKDF2 のハッシュだけ）。失敗の理由は外に出さない。

import { DurableObject } from 'cloudflare:workers';
import {
  dummyVerify, hashPassword, makeInviteCode, normCode, randomHex, randomToken, sha256Hex, verifyPassword,
} from './crypto.mjs';
import { DAY, ROLES } from './store.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const IDLE_MS = 15 * MIN;       // 無操作の上限
const ABSOLUTE_MS = 8 * HOUR;   // 最長の利用時間
const MAX_FAILS = 5;            // ユーザー名ごとの失敗の上限
const LOCK_MS = 15 * MIN;       // 上限を超えたら、そのユーザー名では一時的に試せない
const IP_WINDOW_MS = 10 * MIN;
const IP_MAX = 30;              // 接続元ごとの試行の上限（IP_WINDOW_MS あたり）
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;

const norm = (s) => String(s ?? '').trim().toLowerCase().slice(0, 64);
const txt = (v, max) => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s.length >= 1 && s.length <= max ? s : null;
};
const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const fail = (status, error) => ({ status, body: { ok: false, error } });
const ok = (body, extra = {}) => ({ status: 200, body: { ok: true, ...body }, ...extra });
const userError = (e) => (e.message === 'taken' ? 'そのユーザー名は使われています。別の名前にしてください' : e.message);

export function passwordProblem(username, password) {
  if (typeof password !== 'string' || password.length < 12) return '12文字以上にしてください';
  if (password.length > 128) return '128文字以内にしてください';
  if (password.toLowerCase().includes(username)) return 'ユーザー名を含めないでください';
  return null;
}

// 画面に渡してよい範囲だけ
const publicUser = (u) => ({
  id: u.id, name: u.name, role: u.role, canOperate: u.canOperate, canAdmin: u.canAdmin, orgId: u.orgId,
});
const publicInvite = (i) => ({
  id: i.id, role: i.role, createdAt: i.createdAt, expiresAt: i.expiresAt,
  maxUses: i.maxUses, uses: i.uses, revoked: i.revoked, by: i.by,
});

export class Directory extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.users = new Map();    // ユーザー名 -> ユーザー（ハッシュを含む。外へは出さない）
    this.usersById = new Map();
    this.orgs = new Map();     // 組織の番号 -> { id, name }
    this.invites = new Map();  // 招待の番号 -> 招待（コードは持たず、そのハッシュだけ）
    this.sessions = new Map(); // トークンの SHA-256 -> { userId, orgId, createdAt, lastSeen }
    this.fails = new Map();    // ユーザー名 -> 失敗の記録
    this.hits = new Map();     // 「種類:接続元」 -> 試行の回数
    ctx.blockConcurrencyWhile(async () => {
      const raw = ctx.storage.kv.get('dir');
      if (raw) this.load(JSON.parse(raw));
    });
  }

  load(d) {
    for (const u of d.users) {
      this.users.set(u.username, u);
      this.usersById.set(u.id, u);
    }
    for (const o of d.orgs) this.orgs.set(o.id, o);
    for (const i of d.invites) this.invites.set(i.id, i);
    for (const [k, v] of d.sessions) this.sessions.set(k, v);
  }

  save() {
    this.ctx.storage.kv.put('dir', JSON.stringify({
      users: [...this.users.values()],
      orgs: [...this.orgs.values()],
      invites: [...this.invites.values()],
      sessions: [...this.sessions.entries()],
    }));
  }

  room(orgId) {
    return this.env.ORG.get(this.env.ORG.idFromName(orgId));
  }

  async fetch(request) {
    let req;
    try {
      req = await request.json();
    } catch {
      return Response.json(fail(400, '送信内容を読み取れませんでした'));
    }
    try {
      return Response.json(await this.dispatch(req));
    } catch (e) {
      console.error('内部エラー:', e?.name ?? 'Error'); // 詳細はログに出さない
      return Response.json(fail(500, 'サーバー内部エラー'));
    }
  }

  async dispatch(req) {
    switch (req.action) {
      case 'login': return this.login(req);
      case 'createOrg': return this.createOrg(req);
      case 'join': return this.join(req);
      case 'session': return this.session(req.token);
      case 'logout': return this.logout(req.token);
      case 'listInvites': return this.listInvites(req.orgId);
      case 'issueInvite': return this.issueInvite(req);
      case 'revokeInvite': return this.revokeInvite(req);
      default: return fail(400, '操作の種類が不正です');
    }
  }

  // ---- 試行の制限 ----
  underLimit(kind, ip, max, windowMs, now) {
    const key = `${kind}:${ip}`;
    let r = this.hits.get(key);
    if (!r || now >= r.resetAt) {
      r = { n: 0, resetAt: now + windowMs };
      this.hits.set(key, r);
      if (this.hits.size > 10_000) this.hits.delete(this.hits.keys().next().value);
    }
    r.n += 1;
    return r.n <= max;
  }

  recordFail(name, now) {
    let f = this.fails.get(name);
    if (!f || now - f.since > IP_WINDOW_MS) f = { n: 0, since: now, lockedUntil: f?.lockedUntil ?? 0 };
    f.n += 1;
    if (f.n >= MAX_FAILS) {
      f.lockedUntil = now + LOCK_MS;
      f.n = 0;
      f.since = now;
    }
    this.fails.set(name, f);
  }

  // ---- ユーザー ----
  async addUser({ id, username, name, role, canOperate, canAdmin, orgId, password }) {
    if (!USERNAME_RE.test(username)) throw new Error('ユーザー名は、英小文字・数字・. _ - で3〜32文字にしてください');
    const problem = passwordProblem(username, password);
    if (problem) throw new Error(`パスワード：${problem}`);
    if (this.users.has(username)) throw new Error('taken');
    const hash = await hashPassword(password);
    if (this.users.has(username)) throw new Error('taken'); // 待つあいだに、同じ名前が登録されたとき
    const user = { id, username, name, role, canOperate, canAdmin, orgId, hash };
    this.users.set(username, user);
    this.usersById.set(id, user);
    this.save();
    return user;
  }

  // ---- ログイン・セッション ----
  async startSession(u, oldToken, now) {
    const closed = await this.endSession(oldToken); // 前のログインは捨てて、作り直す（乗っ取りを防ぐ）
    const token = randomToken();
    this.sessions.set(await sha256Hex(token), { userId: u.id, orgId: u.orgId, createdAt: now, lastSeen: now });
    this.save();
    return {
      status: 200,
      body: { ok: true, me: { ...publicUser(u), orgName: this.orgs.get(u.orgId)?.name ?? '' } },
      token,
      closed,
    };
  }

  async endSession(token) {
    if (typeof token !== 'string' || token.length === 0 || token.length > 100) return null;
    const key = await sha256Hex(token);
    const rec = this.sessions.get(key);
    if (!rec) return null;
    this.sessions.delete(key);
    this.save();
    return { key, orgId: rec.orgId };
  }

  async login({ ip, username, password, oldToken }) {
    const now = Date.now();
    const name = norm(username);
    const locked = (this.fails.get(name)?.lockedUntil ?? 0) > now;
    if (locked || !this.underLimit('login', ip, IP_MAX, IP_WINDOW_MS, now)) {
      return fail(429, '試行回数が多すぎます。しばらく待ってから、もう一度お試しください');
    }
    const pw = typeof password === 'string' && password.length <= 256 ? password : '';
    const u = this.users.get(name);
    let match = false;
    if (u) match = await verifyPassword(pw, u.hash);
    else await dummyVerify(pw); // 存在しない名前でも同じだけ計算する
    if (!u || !match) {
      this.recordFail(name, now);
      return fail(401, 'ユーザー名またはパスワードが違います');
    }
    this.fails.delete(name);
    return this.startSession(u, oldToken, now);
  }

  async createOrg({ ip, orgName, name, username, password, oldToken }) {
    const now = Date.now();
    if (!this.underLimit('org', ip, 5, HOUR, now)) {
      return fail(429, '作成の回数が多すぎます。しばらく待ってから、もう一度お試しください');
    }
    const oName = txt(orgName, 40);
    const nm = txt(name, 20);
    if (!oName || !nm) return fail(400, '組織名と、あなたの名前を入力してください');

    const orgId = 'org-' + randomHex(8);
    await this.room(orgId).fetch('https://room.internal/', {
      method: 'POST', body: JSON.stringify({ action: 'init', id: orgId, name: oName }),
    });
    let user;
    try {
      user = await this.addUser({
        id: 'u-' + randomHex(8), username: String(username ?? '').trim().toLowerCase(), name: nm,
        role: '管理者', ...ROLES.管理者, orgId, password,
      });
    } catch (e) {
      return fail(400, userError(e));
    }
    this.orgs.set(orgId, { id: orgId, name: oName });
    this.save();
    return this.startSession(user, oldToken, now);
  }

  async join({ ip, code, name, username, password, oldToken }) {
    const now = Date.now();
    if (!this.underLimit('join', ip, 20, 10 * MIN, now)) {
      return fail(429, '試行回数が多すぎます。しばらく待ってから、もう一度お試しください');
    }
    const nm = txt(name, 20);
    if (!nm) return fail(400, 'あなたの名前を入力してください');

    const d = await sha256Hex(normCode(code));
    // ここから下は、待たずに一気に行う（同時に使われても、人数を超えないように）
    const inv = [...this.invites.values()].find((i) => i.digest === d);
    if (!inv || inv.revoked || now > inv.expiresAt || inv.uses >= inv.maxUses) {
      return fail(400, '招待コードが使えません。コードを確かめてください（期限切れ・使い切りのときは、管理者に新しいコードを頼んでください）');
    }
    inv.uses += 1;
    let user;
    try {
      user = await this.addUser({
        id: 'u-' + randomHex(8), username: String(username ?? '').trim().toLowerCase(), name: nm,
        role: inv.role, ...ROLES[inv.role], orgId: inv.orgId, password,
      });
    } catch (e) {
      inv.uses -= 1; // 参加できなかったので、使った数は戻す
      return fail(400, userError(e));
    }
    return this.startSession(user, oldToken, now);
  }

  async session(token) {
    if (typeof token !== 'string' || token.length === 0 || token.length > 100) return fail(401, 'ログインが必要です');
    const key = await sha256Hex(token);
    const rec = this.sessions.get(key);
    if (!rec) return fail(401, 'ログインが必要です');
    const now = Date.now();
    if (now - rec.lastSeen > IDLE_MS || now - rec.createdAt > ABSOLUTE_MS) {
      this.sessions.delete(key);
      this.save();
      return fail(401, 'ログインが必要です');
    }
    const u = this.usersById.get(rec.userId);
    if (!u) return fail(401, 'ログインが必要です');
    rec.lastSeen = now;
    return ok({
      key,
      user: publicUser(u),
      orgName: this.orgs.get(u.orgId)?.name ?? '',
      deadline: Math.min(now + IDLE_MS, rec.createdAt + ABSOLUTE_MS), // 画面の接続を閉じる時刻
    });
  }

  async logout(token) {
    const closed = await this.endSession(token);
    return ok({}, { closed });
  }

  // ---- 招待コード（管理者だけが使う。組織の番号で区切る） ----
  listInvites(orgId) {
    const list = [...this.invites.values()]
      .filter((i) => i.orgId === orgId)
      .map(publicInvite)
      .sort((a, b) => b.createdAt - a.createdAt);
    return ok({ invites: list });
  }

  async issueInvite({ orgId, role, days, uses, by }) {
    if (!Object.hasOwn(ROLES, role)) return fail(400, '役割が不正です');
    if (!intIn(days, 1, 30)) return fail(400, '有効期限は1〜30日で指定してください');
    if (!intIn(uses, 1, 50)) return fail(400, '使える人数は1〜50人で指定してください');
    const code = makeInviteCode();
    const now = Date.now();
    const rec = {
      id: 'inv-' + randomHex(6), orgId, digest: await sha256Hex(normCode(code)), role,
      createdAt: now, expiresAt: now + days * DAY, maxUses: uses, uses: 0, revoked: false,
      by: txt(by, 20) ?? '',
    };
    this.invites.set(rec.id, rec);
    this.save();
    // コードはこの1回だけ返す。保存されるのはハッシュだけ
    return ok({ code, invite: publicInvite(rec) });
  }

  revokeInvite({ orgId, id }) {
    const rec = this.invites.get(String(id ?? ''));
    if (!rec || rec.orgId !== orgId) return fail(404, '招待が見つかりません');
    rec.revoked = true;
    this.save();
    return this.listInvites(orgId);
  }
}
