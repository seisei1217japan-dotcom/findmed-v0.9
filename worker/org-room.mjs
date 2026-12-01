// FindMed β — 組織ごとの部屋（在庫・貸出・セット・履歴・リアルタイム配信）
//
// 組織ごとに一つ存在する Durable Object。操作は一つずつ順番に確定し、
// 同じ組織の画面へすぐ配信する（SSE）。配信が切れても、番号で取りこぼしを補える。

import { DurableObject } from 'cloudflare:workers';
import {
  OpError, apply, canResume, dumpOrg, eventsSince, newOrg, rememberResult, redact, restoreOrg, snapshot,
} from './store.mjs';

const HEARTBEAT_MS = 15_000;
const enc = new TextEncoder();
const frame = (event, n, data, epoch) =>
  `id: ${epoch}.${n}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const json = (obj, status = 200) => Response.json(obj, { status });

export class OrgRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.org = null;
    this.streams = new Set(); // 接続中の画面（それぞれ、見せてよい範囲と、閉じる時刻を持つ）
    ctx.blockConcurrencyWhile(async () => {
      const raw = ctx.storage.kv.get('org');
      if (raw) this.org = restoreOrg(JSON.parse(raw));
    });
  }

  save() {
    this.ctx.storage.kv.put('org', JSON.stringify(dumpOrg(this.org)));
  }

  async fetch(request) {
    let req;
    try {
      req = await request.json();
    } catch {
      return json({ status: 400, body: { ok: false, error: '送信内容を読み取れませんでした' } });
    }
    try {
      switch (req.action) {
        case 'init':
          if (!this.org) {
            this.org = newOrg(req.id, req.name);
            this.save();
          }
          return json({ ok: true });
        case 'state':
          if (!this.org) return json({ ok: false }, 404);
          return json(snapshot(this.org, req.user));
        case 'op':
          if (!this.org) return json({ status: 404, body: { ok: false, error: '組織が見つかりません' } });
          return json(this.op(req.user, req.body));
        case 'stream':
          if (!this.org) return json({ ok: false }, 404);
          return this.openStream(req);
        case 'close':
          for (const s of [...this.streams]) if (s.key === req.key) this.endStream(s);
          return json({ ok: true });
        default:
          return json({ ok: false }, 400);
      }
    } catch (e) {
      console.error('内部エラー:', e?.name ?? 'Error'); // 詳細はログに出さない
      return json({ status: 500, body: { ok: false, error: 'サーバー内部エラー' } });
    }
  }

  // ---- 操作 ----
  op(user, body) {
    if (!body || typeof body !== 'object') return { status: 400, body: { ok: false, error: '送信内容を読み取れませんでした' } };
    const opId = body.opId;
    if (typeof opId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(opId)) {
      return { status: 400, body: { ok: false, error: '操作IDが不正です' } };
    }
    // 同じ操作IDが来たら前回の結果を返す（再送しても二重に確定しない）
    const key = `${user.id}:${opId}`;
    if (this.org.results.has(key)) {
      const prev = this.org.results.get(key);
      return { status: prev.status, body: { ...prev.body, duplicate: true } };
    }
    let out;
    try {
      const ev = apply(this.org, body, user);
      this.broadcast(ev);
      out = { status: 200, body: { ok: true, seq: ev.seq } };
    } catch (e) {
      if (!(e instanceof OpError)) throw e;
      out = { status: e.status, body: { ok: false, error: e.message } };
    }
    // 形式の誤りは結果として残さない（直して同じIDで送り直せる）
    if (out.status !== 400) rememberResult(this.org, key, out);
    this.save();
    return out;
  }

  // ---- 配信 ----
  send(s, text) {
    try {
      s.ctrl.enqueue(enc.encode(text));
    } catch {
      this.endStream(s);
    }
  }

  broadcast(ev) {
    for (const s of [...this.streams]) {
      this.send(s, frame('change', ev.seq, redact(ev, s.canOperate), this.org.epoch));
    }
  }

  endStream(s) {
    clearInterval(s.timer);
    this.streams.delete(s);
    try {
      s.ctrl.close();
    } catch {
      // すでに閉じている
    }
  }

  openStream({ user, key, deadline, since }) {
    const s = { ctrl: null, key, canOperate: user.canOperate, deadline, timer: null };
    const stream = new ReadableStream({
      start: (c) => { s.ctrl = c; },
      cancel: () => this.endStream(s),
    });
    this.send(s, ': connected\n\n');

    // 途中から再開できるなら、抜けた分だけ送る。できなければ、今の全体を送り直す
    if (since) {
      const [epoch, n] = String(since).split('.');
      const from = Number(n);
      if (canResume(this.org, epoch, from)) {
        for (const ev of eventsSince(this.org, from)) {
          this.send(s, frame('change', ev.seq, redact(ev, s.canOperate), this.org.epoch));
        }
      } else {
        this.send(s, frame('resync', this.org.seq, snapshot(this.org, user), this.org.epoch));
      }
    }

    this.streams.add(s);
    s.timer = setInterval(() => {
      // 無操作・最長の時間を過ぎたら、接続も閉じる（画面は再ログインを求められる）
      if (Date.now() >= s.deadline) return this.endStream(s);
      this.send(s, ': ping\n\n');
    }, HEARTBEAT_MS);

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      },
    });
  }
}
