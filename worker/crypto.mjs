// FindMed β — 暗号まわり（Web Crypto だけを使う。Cloudflare Workers と Node.js 22 の両方で動く）
//
// パスワードは PBKDF2-SHA256 で保存する（平文は保存しない）。
// 無料枠の CPU 時間（1リクエスト 10ms）に収めるため、回数は控えめにしてある。
// 回数を増やすほど強くなるが、ログインの計算が無料枠に収まらなくなるので、デプロイ後に確かめて調整する。

export const PBKDF2_ITER = 50_000;

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function randomHex(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return toHex(a);
}

// セッションのトークン（Cookie にだけ入れる。サーバーには SHA-256 の値だけ残す）
export function randomToken() {
  const a = new Uint8Array(32);
  crypto.getRandomValues(a);
  return toB64(a).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
  return new Uint8Array(bits);
}

// 形式：pbkdf2$回数$ソルト(base64)$ハッシュ(base64)
export async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await pbkdf2(password, salt, PBKDF2_ITER);
  return ['pbkdf2', PBKDF2_ITER, toB64(salt), toB64(key)].join('$');
}

export async function verifyPassword(password, stored) {
  const [alg, iterText, saltB64, keyB64] = String(stored).split('$');
  if (alg !== 'pbkdf2') return false;
  const iterations = Number(iterText);
  if (!Number.isInteger(iterations) || iterations < 1) return false;
  const salt = fromB64(saltB64);
  const expected = fromB64(keyB64);
  const key = await pbkdf2(password, salt, iterations);
  if (key.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < key.length; i += 1) diff |= key[i] ^ expected[i]; // 途中で止めない比べ方
  return diff === 0;
}

// 存在しないユーザーの場合にも、同じだけ計算する（時間の差で、存在を推測されないように）
let dummy = null;
export async function dummyVerify(password) {
  dummy ??= await hashPassword('dummy-' + randomHex(12));
  return verifyPassword(password, dummy);
}

// ---- 招待コード ----
// 0・O・1・I を除いた32文字（256の約数なので、偏りなく選べる）
const INVITE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function makeInviteCode() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  let raw = '';
  for (const b of a) raw += INVITE_CHARS[b % 32];
  return raw.replace(/(.{4})(?=.)/g, '$1-'); // XXXX-XXXX-XXXX-XXXX
}

// 入力のゆれ（小文字・ハイフンの有無・空白）を取り除く
export const normCode = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
