// FindMed β — Cloudflare 版の入口。API の振り分け、守りの設定、Cookie を担当する
//
// 通信の流れ：画面 → Worker（ここ）→ Directory（ログインの確認）→ OrgRoom（組織の在庫）
// 外からは、Directory と OrgRoom を直接呼べない（Worker だけが呼ぶ）。

export { Directory } from './directory.mjs';
export { OrgRoom } from './org-room.mjs';

const MAX_BODY = 4096;
const COOKIE = '__Host-fm';
const ABSOLUTE_S = 8 * 3600;

// 全部の応答につける守りの設定（従来の server.mjs と同じ）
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
  'Strict-Transport-Security': 'max-age=31536000',
};

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

const ipOf = (request) => request.headers.get('cf-connecting-ip') ?? 'unknown';

function tokenFrom(request) {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return null;
}

const cookieFor = (token) => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ABSOLUTE_S}; Secure`;
const clearedCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure`;

// 別のサイトからの送信（CSRF）と、JSON 以外の送信を断る
function guard(request) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  const okOrigin = !origin || origin === new URL(request.url).origin;
  const okSite = !site || site === 'same-origin' || site === 'none';
  if (!okOrigin || !okSite) return json(403, { ok: false, error: 'この操作は許可されていません' });
  if (!(request.headers.get('content-type') ?? '').startsWith('application/json')) {
    return json(415, { ok: false, error: '送信の形式が正しくありません' });
  }
  return null;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// ---- Durable Object への呼び出し ----
const dir = async (env, payload) => {
  const stub = env.DIRECTORY.get(env.DIRECTORY.idFromName('global'));
  const res = await stub.fetch('https://directory.internal/', { method: 'POST', body: JSON.stringify(payload) });
  return res.json();
};
const room = (env, orgId, payload) => {
  const stub = env.ORG.get(env.ORG.idFromName(orgId));
  return stub.fetch('https://room.internal/', { method: 'POST', body: JSON.stringify(payload) });
};

// ログイン・組織づくり・参加（Cookie を付ける）
async function authRoute(request, env, action, pick) {
  const bad = guard(request);
  if (bad) return bad;
  const body = await readJson(request);
  if (!body) return json(400, { ok: false, error: '入力内容を読み取れませんでした' });
  const r = await dir(env, { action, ip: ipOf(request), oldToken: tokenFrom(request), ...pick(body) });
  if (r.closed) await room(env, r.closed.orgId, { action: 'close', key: r.closed.key }); // 前の画面を閉じる
  const res = json(r.status, r.body);
  if (r.token) res.headers.set('Set-Cookie', cookieFor(r.token));
  return res;
}

async function invitesRoute(request, env, url, me, key) {
  if (!me.canAdmin) return json(403, { ok: false, error: '管理者だけができる操作です' });
  if (key === 'GET /api/invites') {
    const r = await dir(env, { action: 'listInvites', orgId: me.orgId });
    return json(r.status, r.body);
  }
  const bad = guard(request);
  if (bad) return bad;
  const body = await readJson(request);
  if (!body) return json(400, { ok: false, error: '送信内容を読み取れませんでした' });
  if (key === 'POST /api/invites') {
    const r = await dir(env, {
      action: 'issueInvite', orgId: me.orgId, role: body.role, days: body.days, uses: body.uses, by: me.name,
    });
    return json(r.status, r.body);
  }
  if (key === 'POST /api/invites/revoke') {
    const r = await dir(env, { action: 'revokeInvite', orgId: me.orgId, id: body.id });
    return json(r.status, r.body);
  }
  return json(404, { ok: false, error: 'not found' });
}

async function route(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) {
    // 画面のファイル（index.html・app.js・app.css）。それ以外は、ファイルがなければ 404
    return env.ASSETS.fetch(request);
  }
  const key = `${request.method} ${url.pathname}`;

  if (key === 'POST /api/login') {
    return authRoute(request, env, 'login', (b) => ({ username: b.username, password: b.password }));
  }
  if (key === 'POST /api/org') {
    return authRoute(request, env, 'createOrg', (b) => ({
      orgName: b.orgName, name: b.name, username: b.username, password: b.password,
    }));
  }
  if (key === 'POST /api/join') {
    return authRoute(request, env, 'join', (b) => ({
      code: b.code, name: b.name, username: b.username, password: b.password,
    }));
  }
  if (key === 'POST /api/logout') {
    const bad = guard(request);
    if (bad) return bad;
    const r = await dir(env, { action: 'logout', token: tokenFrom(request) });
    if (r.closed) await room(env, r.closed.orgId, { action: 'close', key: r.closed.key });
    const res = json(200, { ok: true });
    res.headers.set('Set-Cookie', clearedCookie());
    return res;
  }

  // ここから先は、ログインしている人だけ
  const s = await dir(env, { action: 'session', token: tokenFrom(request) });
  if (s.status !== 200) return json(401, { ok: false, code: 'auth', error: 'ログインが必要です' });
  const { key: sessKey, user, orgName, deadline } = s.body;
  const me = { ...user, orgName };
  const orgId = user.orgId;

  if (key === 'GET /api/state') return room(env, orgId, { action: 'state', user: me });
  if (key === 'GET /api/stream') {
    return room(env, orgId, {
      action: 'stream',
      user: me,
      key: sessKey,
      deadline,
      since: request.headers.get('last-event-id') ?? url.searchParams.get('since'),
    });
  }
  if (key === 'POST /api/operations') {
    const bad = guard(request);
    if (bad) return bad;
    const body = await readJson(request);
    if (!body) return json(400, { ok: false, error: '送信内容を読み取れませんでした' });
    const r = await (await room(env, orgId, { action: 'op', user: me, body })).json();
    return json(r.status, r.body);
  }
  if (url.pathname.startsWith('/api/invites')) return invitesRoute(request, env, url, me, key);
  return json(404, { ok: false, error: 'not found' });
}

export default {
  async fetch(request, env) {
    let res;
    try {
      res = await route(request, env);
    } catch (e) {
      console.error('内部エラー:', e?.name ?? 'Error');
      res = json(500, { ok: false, error: 'サーバー内部エラー' });
    }
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
    return new Response(res.body, { status: res.status, headers });
  },
};
