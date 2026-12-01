// FindMed β — サーバー（組織・招待コード・ログイン・在庫）。外部パッケージなし（Node.js 22 以上）
//
// 役割
//  - 組織をつくる（最初の管理者になる）／招待コードで組織に入る
//  - 管理者は招待コードを発行・無効化し、物品と処置セットを追加する
//  - ログインした人の組織の中だけ、在庫の閲覧と操作をできる
//  - 操作を検証して、全部そろって成功したものだけ確定し、同じ組織の画面へすぐ配信する（SSE）
//  - 操作した人は、ログイン中の本人から決める（画面から送られた名前は信用しない）
//
// 注意：保存先はメモリ上（再起動すると全部消える）。患者の情報は扱わない。
//       本番では TLS（HTTPS）の内側で動かし、FINDMED_TLS=1 を設定する。

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TLS, addUser, authenticate, clearedCookie, cookieFor, createSession, endSession,
  logSecurity, sessionAlive, sweepSessions, tokenFrom, useSession,
} from './auth.mjs';
import {
  OpError, ROLES, apply, canResume, createOrg, dropOrg, eventsSince, getOrg, issueInvite, listInvites,
  redact, releaseInvite, reserveInvite, revokeInvite, snapshot,
} from './store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '127.0.0.1';
const HEARTBEAT_MS = Number(process.env.FINDMED_HEARTBEAT_MS) || 15_000;
const MAX_BODY = 4096;
const HOUR = 3_600_000;

// 画面に渡すファイルの一覧。ここにないものは、何であっても渡さない
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
};

// 全部の応答につける守りの設定
const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=(), payment=()',
};

const streams = new Set(); // 接続中の SSE 応答（組織の番号で振り分ける）
const limits = new Map();  // 種類と接続元ごとの回数（組織の作成・参加の試行を抑える）

const randomId = () => randomBytes(8).toString('hex');
const txt = (v, max) => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s.length >= 1 && s.length <= max ? s : null;
};
const frame = (event, n, data, epoch) =>
  `id: ${epoch}.${n}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function underLimit(kind, ip, max, windowMs) {
  const key = `${kind}:${ip}`;
  const now = Date.now();
  let r = limits.get(key);
  if (!r || now >= r.resetAt) {
    r = { n: 0, resetAt: now + windowMs };
    limits.set(key, r);
    if (limits.size > 10_000) limits.delete(limits.keys().next().value);
  }
  r.n += 1;
  return r.n <= max;
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) reject(new Error('too large'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  try {
    const v = JSON.parse(await readBody(req));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// 別のサイトからの送信（CSRF）を断る。JSON以外の送信も断る
function checkCsrf(req, res) {
  const scheme = TLS ? 'https' : 'http';
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  const okOrigin = !origin || origin === `${scheme}://${req.headers.host}`;
  const okSite = !site || site === 'same-origin' || site === 'none';
  if (!okOrigin || !okSite) {
    sendJson(res, 403, { ok: false, error: 'この操作は許可されていません' });
    return false;
  }
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    sendJson(res, 415, { ok: false, error: '送信の形式が正しくありません' });
    return false;
  }
  return true;
}

// 同じ名前の登録を、わかりやすく伝える（登録のときだけ、名前が使われているかを伝える）
const userError = (e) => (e.message === 'taken' ? 'そのユーザー名は使われています。別の名前にしてください' : e.message);

// ---- 配信 ----
function broadcast(org, ev) {
  for (const res of streams) {
    if (res.fmOrg === org.id) res.write(frame('change', ev.seq, redact(ev, res.fmCanOperate), org.epoch));
  }
}

function closeStreams(key) {
  if (!key) return;
  for (const res of streams) if (res.fmKey === key) res.end();
}

function openStream(req, res, url, session) {
  const org = getOrg(session.user.orgId);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.fmKey = session.key;                       // この接続が、どのログインのものか
  res.fmOrg = org.id;                            // どの組織の変更を届けるか
  res.fmCanOperate = session.user.canOperate;    // 見せてよい範囲
  res.socket?.setNoDelay(true);
  res.write(': connected\n\n');

  const raw = req.headers['last-event-id'] ?? url.searchParams.get('since');
  if (raw) {
    const [epoch, n] = raw.split('.');
    const from = Number(n);
    if (canResume(org, epoch, from)) {
      for (const ev of eventsSince(org, from)) {
        res.write(frame('change', ev.seq, redact(ev, res.fmCanOperate), org.epoch));
      }
    } else {
      res.write(frame('resync', org.seq, snapshot(org, session.user), org.epoch));
    }
  }

  streams.add(res);
  const ping = setInterval(() => {
    // 無操作の時間を過ぎた・最長時間を過ぎたら、接続も閉じる
    if (!sessionAlive(session.key)) return res.end();
    res.write(': ping\n\n');
  }, HEARTBEAT_MS);
  res.on('close', () => {
    clearInterval(ping);
    streams.delete(res);
  });
}

// ---- 操作 ----
async function handleOperation(req, res, session) {
  if (!checkCsrf(req, res)) return;
  const body = await readJson(req);
  if (!body) return sendJson(res, 400, { ok: false, error: '送信内容を読み取れませんでした' });
  const opId = body.opId;
  if (typeof opId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(opId))
    return sendJson(res, 400, { ok: false, error: '操作IDが不正です' });

  const org = getOrg(session.user.orgId);
  // 同じ操作IDが来たら前回の結果を返す（再送しても二重に確定しない）
  const key = `${session.user.id}:${opId}`;
  if (org.results.has(key)) {
    const prev = org.results.get(key);
    return sendJson(res, prev.status, { ...prev.body, duplicate: true });
  }

  let out;
  try {
    const ev = apply(org, body, session.user);
    broadcast(org, ev);
    out = { status: 200, body: { ok: true, seq: ev.seq } };
  } catch (e) {
    if (!(e instanceof OpError)) throw e;
    out = { status: e.status, body: { ok: false, error: e.message } };
  }
  // 形式の誤りは結果として残さない（直して同じIDで送り直せる）
  if (out.status !== 400) org.results.set(key, out);
  sendJson(res, out.status, out.body);
}

// ---- 管理者：招待コード ----
async function handleInvites(req, res, session, url) {
  if (!session.user.canAdmin) return sendJson(res, 403, { ok: false, error: '管理者だけができる操作です' });
  const org = getOrg(session.user.orgId);
  if (req.method === 'GET') return sendJson(res, 200, { ok: true, invites: listInvites(org) });
  if (!checkCsrf(req, res)) return;
  const body = await readJson(req);
  if (!body) return sendJson(res, 400, { ok: false, error: '送信内容を読み取れませんでした' });

  try {
    if (url.pathname === '/api/invites/revoke') {
      revokeInvite(org, String(body.id ?? ''));
      logSecurity('invite_revoked', session.user.id);
      return sendJson(res, 200, { ok: true, invites: listInvites(org) });
    }
    const { code, invite } = issueInvite(org, {
      role: body.role, days: body.days, uses: body.uses, by: session.user.name,
    });
    logSecurity('invite_issued', session.user.id);
    // コードはこの1回だけ返す。サーバーには、そのハッシュしか残らない
    return sendJson(res, 200, { ok: true, code, invite });
  } catch (e) {
    if (!(e instanceof OpError)) throw e;
    return sendJson(res, e.status, { ok: false, error: e.message });
  }
}

// ---- ログイン・組織・参加 ----
function finishLogin(req, res, user, org) {
  closeStreams(endSession(tokenFrom(req)));   // 前のログインは捨てて、作り直す（乗っ取りを防ぐ）
  const token = createSession(user.id);
  res.setHeader('Set-Cookie', cookieFor(token));
  sendJson(res, 200, { ok: true, me: { ...user, orgName: org.name } });
}

async function handleLogin(req, res) {
  if (!checkCsrf(req, res)) return;
  const body = await readJson(req);
  if (!body) return sendJson(res, 400, { ok: false, error: '入力内容を読み取れませんでした' });

  const ip = req.socket.remoteAddress ?? 'unknown';
  const r = await authenticate(ip, body.username, body.password);
  if (!r.ok) {
    if (r.reason === 'limited') {
      logSecurity('limited');
      return sendJson(res, 429, { ok: false, error: '試行回数が多すぎます。しばらく待ってから、もう一度お試しください' });
    }
    logSecurity('login_fail');
    // どこが違うのかは伝えない（ユーザー名が合っているかも分からないようにする）
    return sendJson(res, 401, { ok: false, error: 'ユーザー名またはパスワードが違います' });
  }
  logSecurity('login_ok', r.user.id);
  finishLogin(req, res, r.user, getOrg(r.user.orgId));
}

async function handleLogout(req, res) {
  if (!checkCsrf(req, res)) return;
  closeStreams(endSession(tokenFrom(req)));
  logSecurity('logout');
  res.setHeader('Set-Cookie', clearedCookie());
  sendJson(res, 200, { ok: true });
}

// 組織をつくる。作った人が管理者になる
async function handleCreateOrg(req, res) {
  if (!checkCsrf(req, res)) return;
  const body = await readJson(req);
  if (!body) return sendJson(res, 400, { ok: false, error: '入力内容を読み取れませんでした' });
  const ip = req.socket.remoteAddress ?? 'unknown';
  if (!underLimit('org', ip, 5, HOUR)) {
    return sendJson(res, 429, { ok: false, error: '作成の回数が多すぎます。しばらく待ってから、もう一度お試しください' });
  }
  const orgName = txt(body.orgName, 40);
  const name = txt(body.name, 20);
  if (!orgName || !name) return sendJson(res, 400, { ok: false, error: '組織名と、あなたの名前を入力してください' });

  const org = createOrg(orgName);
  try {
    const user = await addUser({
      id: 'u-' + randomId(), username: String(body.username ?? '').trim().toLowerCase(), name,
      role: '管理者', ...ROLES.管理者, orgId: org.id, password: body.password,
    });
    logSecurity('org_created', user.id);
    finishLogin(req, res, user, org);
  } catch (e) {
    dropOrg(org.id); // 途中で失敗したら、組織も作らなかったことにする
    sendJson(res, 400, { ok: false, error: userError(e) });
  }
}

// 招待コードで組織に入る
async function handleJoin(req, res) {
  if (!checkCsrf(req, res)) return;
  const body = await readJson(req);
  if (!body) return sendJson(res, 400, { ok: false, error: '入力内容を読み取れませんでした' });
  const ip = req.socket.remoteAddress ?? 'unknown';
  if (!underLimit('join', ip, 20, 10 * 60 * 1000)) {
    return sendJson(res, 429, { ok: false, error: '試行回数が多すぎます。しばらく待ってから、もう一度お試しください' });
  }
  const name = txt(body.name, 20);
  if (!name) return sendJson(res, 400, { ok: false, error: 'あなたの名前を入力してください' });

  const found = reserveInvite(body.code);
  if (!found) {
    logSecurity('join_fail');
    return sendJson(res, 400, {
      ok: false,
      error: '招待コードが使えません。コードを確かめてください（期限切れ・使い切りのときは、管理者に新しいコードを頼んでください）',
    });
  }
  try {
    const user = await addUser({
      id: 'u-' + randomId(), username: String(body.username ?? '').trim().toLowerCase(), name,
      role: found.inv.role, ...ROLES[found.inv.role], orgId: found.org.id, password: body.password,
    });
    logSecurity('join_ok', user.id);
    finishLogin(req, res, user, found.org);
  } catch (e) {
    releaseInvite(found.inv); // 参加できなかったので、使った数は戻す
    sendJson(res, 400, { ok: false, error: userError(e) });
  }
}

async function serveStatic(res, pathname) {
  const [file, type] = STATIC[pathname];
  const body = await readFile(path.join(here, 'public', file));
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (TLS) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;
  try {
    if (req.method === 'GET' && STATIC[url.pathname]) return await serveStatic(res, url.pathname);
    if (route === 'POST /api/login') return await handleLogin(req, res);
    if (route === 'POST /api/logout') return await handleLogout(req, res);
    if (route === 'POST /api/org') return await handleCreateOrg(req, res);
    if (route === 'POST /api/join') return await handleJoin(req, res);

    if (url.pathname.startsWith('/api/')) {
      const session = useSession(tokenFrom(req));
      if (!session) return sendJson(res, 401, { ok: false, code: 'auth', error: 'ログインが必要です' });
      if (route === 'GET /api/state') return sendJson(res, 200, snapshot(getOrg(session.user.orgId), session.user));
      if (route === 'GET /api/stream') return openStream(req, res, url, session);
      if (route === 'POST /api/operations') return await handleOperation(req, res, session);
      if (route === 'GET /api/invites' || route === 'POST /api/invites' || route === 'POST /api/invites/revoke') {
        return await handleInvites(req, res, session, url);
      }
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    console.error('内部エラー:', e?.name ?? 'Error'); // 詳細はログに出さない
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'サーバー内部エラー' });
    else res.end();
  }
});

setInterval(sweepSessions, 60_000).unref();
server.listen(PORT, HOST, () => {
  console.log(`FindMed β server: http://${HOST}:${PORT}`);
  console.log('まだ組織はありません。ブラウザで「組織をつくる」から始めてください。');
});
