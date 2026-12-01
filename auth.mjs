// FindMed β — 認証：ユーザー登録・ログイン・セッション・試行制限（外部パッケージなし）
//
// 方針（情報を漏らさないことを最優先）
//  - パスワードは scrypt で保存する。平文は保存せず、ログにも出さない
//  - セッションのトークンは Cookie にだけ入れる。サーバーには SHA-256 の値だけ残す
//  - Cookie は HttpOnly・SameSite=Strict。TLS 有効時は Secure と __Host- 接頭辞を付ける
//  - 失敗の理由は外に出さない（ユーザー名が存在するかどうかを伝えない）
//  - 存在しないユーザーでも同じ時間だけ計算する（時間差で存在を推測されないように）
//  - ユーザー名ごと・接続元ごとに試行回数を制限し、一時的にロックする
//  - 操作がない時間が続くと自動ログアウトする。最長時間を過ぎたら必ず再ログインする
//  - 固定のパスワードや、最初から入っている利用者はいない（組織をつくるか、招待コードで入る）

import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };

// 時間の設定。テストだけ短くできるように環境変数で上書きできる（未指定なら下の既定値）
const setting = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
export const IDLE_MS = setting('FINDMED_IDLE_MS', 15 * 60 * 1000);            // 15分の無操作で自動ログアウト
export const ABSOLUTE_MS = setting('FINDMED_ABSOLUTE_MS', 8 * 60 * 60 * 1000); // 最長8時間
export const TLS = process.env.FINDMED_TLS === '1';

const MAX_FAILS = 5;             // ユーザー名ごとの失敗の上限（IP_WINDOW_MS の中で）
const LOCK_MS = 15 * 60 * 1000;  // 上限を超えたら、このあいだそのユーザー名では試せない
const IP_WINDOW_MS = 10 * 60 * 1000;
const IP_MAX = 30;               // 同じ接続元からの試行の上限（IP_WINDOW_MS あたり）
const MAP_LIMIT = 10_000;        // 記録を溜めすぎないための上限

const scryptOpts = (N, r, p) => ({ N, r, p, maxmem: SCRYPT.maxmem });

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.keylen, scryptOpts(SCRYPT.N, SCRYPT.r, SCRYPT.p));
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(password, stored) {
  const [alg, N, r, p, saltB64, keyB64] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(keyB64, 'base64');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length,
    scryptOpts(Number(N), Number(r), Number(p)));
  return key.length === expected.length && timingSafeEqual(key, expected);
}

// 存在しないユーザーの場合にも同じ計算をするための見本（中身は誰も知らない）
const DUMMY_HASH = await hashPassword(randomBytes(24).toString('base64url'));

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const norm = (s) => String(s ?? '').trim().toLowerCase().slice(0, 64);

export function passwordProblem(username, password) {
  if (typeof password !== 'string' || password.length < 12) return '12文字以上にしてください';
  if (password.length > 128) return '128文字以内にしてください';
  if (password.toLowerCase().includes(username)) return 'ユーザー名を含めないでください';
  return null;
}

// ---- ユーザー ----
const users = new Map();     // ユーザー名 -> ユーザー（ハッシュを含む。外へは出さない）
const usersById = new Map();

// 画面に渡してよい範囲。所属する組織の番号と、役割に応じた権限だけ
export const publicUser = (u) => ({
  id: u.id, name: u.name, role: u.role, canOperate: u.canOperate, canAdmin: u.canAdmin, orgId: u.orgId,
});
export const userById = (id) => (usersById.has(id) ? publicUser(usersById.get(id)) : null);
export const usernameTaken = (name) => users.has(norm(name));

// ユーザーを作る。同じ名前が、待っているあいだに取られていないかをもう一度確かめる
export async function addUser({ id, username, name, role, canOperate, canAdmin, orgId, password }) {
  if (!USERNAME_RE.test(username)) throw new Error('ユーザー名は、英小文字・数字・. _ - で3〜32文字にしてください');
  const problem = passwordProblem(username, password);
  if (problem) throw new Error(`パスワード：${problem}`);
  if (users.has(username)) throw new Error('taken');
  const hash = await hashPassword(password);
  if (users.has(username)) throw new Error('taken'); // 待つあいだに、同じ名前が登録されたとき
  const user = { id, username, name, role, canOperate, canAdmin, orgId, hash };
  users.set(username, user);
  usersById.set(id, user);
  return publicUser(user);
}

// ---- 試行の制限 ----
const fails = new Map(); // 正規化したユーザー名 -> { n, since, lockedUntil }
const hits = new Map();  // 接続元 -> { n, resetAt }

function bound(map) {
  if (map.size > MAP_LIMIT) map.delete(map.keys().next().value);
}

function mayTry(ip, name, now) {
  let h = hits.get(ip);
  if (!h || now >= h.resetAt) {
    h = { n: 0, resetAt: now + IP_WINDOW_MS };
    hits.set(ip, h);
    bound(hits);
  }
  h.n += 1;
  if (h.n > IP_MAX) return false;
  const f = fails.get(name);
  return !(f && f.lockedUntil > now);
}

function recordFail(name, now) {
  let f = fails.get(name);
  if (!f || now - f.since > IP_WINDOW_MS) f = { n: 0, since: now, lockedUntil: f?.lockedUntil ?? 0 };
  f.n += 1;
  if (f.n >= MAX_FAILS) {
    f.lockedUntil = now + LOCK_MS;
    f.n = 0;
    f.since = now;
  }
  fails.set(name, f);
  bound(fails);
}

// ログインの確認。結果の理由（limited / invalid）は、外には一般的な言葉でだけ返す
export async function authenticate(ip, rawName, password) {
  const now = Date.now();
  const name = norm(rawName);
  if (!mayTry(ip, name, now)) return { ok: false, reason: 'limited' };
  const pw = typeof password === 'string' && password.length <= 256 ? password : '';
  const u = users.get(name);
  const match = await verifyPassword(pw, u ? u.hash : DUMMY_HASH);
  if (!u || !match) {
    recordFail(name, now);
    return { ok: false, reason: 'invalid' };
  }
  fails.delete(name);
  return { ok: true, user: publicUser(u) };
}

// ---- セッション ----
const sessions = new Map(); // SHA-256(トークン) -> { userId, createdAt, lastSeen }
const digest = (t) => createHash('sha256').update(t).digest('hex');

function alive(rec, now) {
  return now - rec.lastSeen <= IDLE_MS && now - rec.createdAt <= ABSOLUTE_MS;
}

export function createSession(userId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  sessions.set(digest(token), { userId, createdAt: now, lastSeen: now });
  return token;
}

// 操作のあったとき。期限内なら、無操作の時間をリセットして本人の情報を返す
export function useSession(token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 100) return null;
  const key = digest(token);
  const rec = sessions.get(key);
  if (!rec) return null;
  const now = Date.now();
  if (!alive(rec, now)) {
    sessions.delete(key);
    return null;
  }
  rec.lastSeen = now;
  const user = userById(rec.userId);
  return user ? { key, user } : null;
}

// 画面の接続を続けてよいか確かめる。無操作の時間はリセットしない
export function sessionAlive(key) {
  const rec = sessions.get(key);
  if (!rec) return false;
  if (!alive(rec, Date.now())) {
    sessions.delete(key);
    return false;
  }
  return true;
}

// ログアウト。閉じたセッションのキーを返す（その画面の接続を閉じるため）
export function endSession(token) {
  if (typeof token !== 'string') return null;
  const key = digest(token);
  sessions.delete(key);
  return key;
}

export function sweepSessions() {
  const now = Date.now();
  for (const [k, rec] of sessions) if (!alive(rec, now)) sessions.delete(k);
}

// ---- Cookie ----
const COOKIE = TLS ? '__Host-fm' : 'fm';
const secure = TLS ? '; Secure' : '';

export const cookieFor = (token) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ABSOLUTE_MS / 1000)}${secure}`;
export const clearedCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;

export function tokenFrom(req) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return null;
}

// ---- 認証の記録（パスワード・トークン・入力された名前は残さない） ----
const securityLog = [];
export function logSecurity(event, userId = null) {
  securityLog.unshift({ at: new Date().toISOString(), event, userId });
  if (securityLog.length > 500) securityLog.length = 500;
}
