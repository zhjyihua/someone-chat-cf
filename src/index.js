'use strict';
/*
 * SomeoneChat on Cloudflare Workers + Durable Objects.
 * Same wire protocol as the Node version (server.js), so public/index.html is unchanged.
 * One Lobby Durable Object holds the matching queue and all live sockets.
 * Reports and bans persist in Durable Object storage.
 */
const LANGS = ['en', 'ja', 'ko', 'zh'];
const MAX_MSG_LEN = 500;
const MAX_PER_IP = 3;
const REPORT_BAN_THRESHOLD = 3;
const REPORT_BAN_MS = 24 * 60 * 60 * 1000;
const CROSS_LANG_MS = 20000;

const CONTACT_PATTERNS = [
  /1[3-9]\d{9}/,
  /(?:\+?\d[\s-]?){7,}\d/,
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/,
  /https?:\/\//i,
  /www\./i,
  /\b[a-zA-Z0-9-]+\.(com|net|org|io|me|cc|cn|jp|kr|info|xyz|top|site|online)\b/i,
  /(微信|wechat|weixin|vx|v信|qq|扣扣|line|lineid|telegram|tg|whatsapp|instagram|ins|抖音号|小红书号)/i,
];
function containsContact(text) {
  return CONTACT_PATTERNS.some((re) => re.test(text));
}
function sanitizeProfile(p) {
  p = p && typeof p === 'object' ? p : {};
  const nick = String(p.nickname || '').slice(0, 20);
  const age = String(p.age || '').slice(0, 20);
  const genders = ['', 'female', 'male', 'other', 'na'];
  const gender = genders.includes(p.gender) ? p.gender : '';
  return { nickname: nick, age, gender };
}
function send(ws, obj) {
  try { ws.send(JSON.stringify(obj)); } catch (e) { /* socket gone */ }
}

export class Lobby {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  att(ws) {
    return ws.deserializeAttachment() || {};
  }
  setAtt(ws, patch) {
    const a = { ...this.att(ws), ...patch };
    ws.serializeAttachment(a);
    return a;
  }
  sockets() {
    return this.ctx.getWebSockets();
  }
  bySession(sessionId) {
    for (const ws of this.sockets()) {
      if (this.att(ws).sessionId === sessionId) return ws;
    }
    return null;
  }
  broadcastOnline() {
    const n = this.sockets().length;
    for (const ws of this.sockets()) send(ws, { type: 'online', count: n });
  }

  async isBanned(ip) {
    const until = await this.ctx.storage.get('ban:' + ip);
    if (!until) return false;
    if (Date.now() > until) { await this.ctx.storage.delete('ban:' + ip); return false; }
    return true;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/admin/reports') return this.adminReports();
    if (url.pathname === '/admin/ban' && request.method === 'POST') return this.adminBan(request);

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    const ip = request.headers.get('cf-connecting-ip') ||
      (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    if (await this.isBanned(ip)) {
      server.accept();
      send(server, { type: 'banned' });
      server.close(4003, 'banned');
      return new Response(null, { status: 101, webSocket: client });
    }
    let sameIp = 0;
    for (const ws of this.sockets()) if (this.att(ws).ip === ip) sameIp++;
    if (sameIp >= MAX_PER_IP) {
      server.accept();
      send(server, { type: 'too_many' });
      server.close(4004, 'too many connections');
      return new Response(null, { status: 101, webSocket: client });
    }

    const sessionId = crypto.randomUUID();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      sessionId, ip, lang: 'en',
      profile: { nickname: '', age: '', gender: '' },
      state: 'idle', partnerSession: null, roomId: null,
      blocked: [], msgTimes: [], joinedAt: 0,
    });
    send(server, { type: 'hello', sessionId });
    this.broadcastOnline();
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- matching ----------
  pairUp(wsA, wsB, crossLang) {
    const a = this.att(wsA), b = this.att(wsB);
    const roomId = crypto.randomUUID();
    this.setAtt(wsA, { state: 'chatting', partnerSession: b.sessionId, roomId });
    this.setAtt(wsB, { state: 'chatting', partnerSession: a.sessionId, roomId });
    send(wsA, { type: 'matched', partner: b.profile, partnerLang: b.lang, crossLang, initiator: true });
    send(wsB, { type: 'matched', partner: a.profile, partnerLang: a.lang, crossLang, initiator: false });
  }

  tryMatch(ws) {
    const c = this.att(ws);
    for (const other of this.sockets()) {
      if (other === ws) continue;
      const o = this.att(other);
      if (o.state !== 'waiting' || o.lang !== c.lang) continue;
      if (c.blocked.includes(o.sessionId) || o.blocked.includes(c.sessionId)) continue;
      this.pairUp(ws, other, false);
      return true;
    }
    return false;
  }

  async enqueue(ws) {
    this.setAtt(ws, { state: 'waiting', joinedAt: Date.now(), partnerSession: null, roomId: null });
    if (!this.tryMatch(ws)) {
      send(ws, { type: 'waiting' });
      await this.ctx.storage.setAlarm(Date.now() + 1000);
    }
  }

  async alarm() {
    const now = Date.now();
    const waiting = this.sockets()
      .map((ws) => ({ ws, a: this.att(ws) }))
      .filter((x) => x.a.state === 'waiting')
      .sort((x, y) => x.a.joinedAt - y.a.joinedAt);
    const used = new Set();
    for (const { ws, a } of waiting) {
      if (used.has(a.sessionId)) continue;
      if (now - a.joinedAt < CROSS_LANG_MS) continue;
      const partner = waiting.find(({ a: o }) =>
        o.sessionId !== a.sessionId && !used.has(o.sessionId) &&
        !a.blocked.includes(o.sessionId) && !o.blocked.includes(a.sessionId));
      if (!partner) continue;
      used.add(a.sessionId); used.add(partner.a.sessionId);
      this.pairUp(ws, partner.ws, a.lang !== partner.a.lang);
    }
    const stillWaiting = this.sockets().some((ws) => this.att(ws).state === 'waiting');
    if (stillWaiting) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async endRoom(ws, reasonForWs, reasonForPartner) {
    const c = this.att(ws);
    if (!c.partnerSession) return;
    const partner = this.bySession(c.partnerSession);
    const roomId = c.roomId;
    this.setAtt(ws, { state: 'idle', partnerSession: null, roomId: null });
    if (partner) this.setAtt(partner, { state: 'idle', partnerSession: null, roomId: null });
    if (roomId) await this.ctx.storage.delete('hist:' + roomId);
    if (reasonForWs) send(ws, { type: 'ended', reason: reasonForWs });
    if (partner && reasonForPartner) send(partner, { type: 'ended', reason: reasonForPartner });
  }

  async handleReport(ws) {
    const c = this.att(ws);
    if (!c.partnerSession) return;
    const partner = this.bySession(c.partnerSession);
    const p = partner ? this.att(partner) : { sessionId: c.partnerSession, ip: 'unknown' };
    const history = (await this.ctx.storage.get('hist:' + c.roomId)) || [];
    const entry = {
      ts: new Date().toISOString(),
      reporterSession: c.sessionId,
      reportedSession: p.sessionId,
      reporterIp: c.ip,
      reportedIp: p.ip,
      last20: history.slice(-20),
    };
    const reports = (await this.ctx.storage.get('reports')) || [];
    reports.push(entry);
    await this.ctx.storage.put('reports', reports.slice(-100));
    const n = ((await this.ctx.storage.get('rc:' + p.ip)) || 0) + 1;
    await this.ctx.storage.put('rc:' + p.ip, n);
    if (n >= REPORT_BAN_THRESHOLD) {
      await this.ctx.storage.put('ban:' + p.ip, Date.now() + REPORT_BAN_MS);
    }
    await this.endRoom(ws, 'reported', 'partner_left');
    if (partner && (await this.isBanned(p.ip))) {
      send(partner, { type: 'banned' });
      try { partner.close(4003, 'banned'); } catch (e) { /* gone */ }
    }
  }

  // ---------- admin ----------
  async adminReports() {
    const reports = (await this.ctx.storage.get('reports')) || [];
    const banKeys = await this.ctx.storage.list({ prefix: 'ban:' });
    const bans = [...banKeys.entries()].map(([k, until]) => ({ ip: k.slice(4), until: new Date(until).toISOString() }));
    return Response.json({ reports, bans });
  }
  async adminBan(request) {
    let body;
    try { body = await request.json(); } catch (e) { return new Response('bad request', { status: 400 }); }
    const ip = String(body.ip || '');
    if (!ip) return new Response('bad request: ip required', { status: 400 });
    const ms = (parseFloat(body.hours) || 24) * 3600 * 1000;
    const until = Date.now() + ms;
    await this.ctx.storage.put('ban:' + ip, until);
    for (const ws of this.sockets()) {
      if (this.att(ws).ip === ip) {
        send(ws, { type: 'banned' });
        try { ws.close(4003, 'banned'); } catch (e) { /* gone */ }
      }
    }
    return Response.json({ ok: true, ip, until: new Date(until).toISOString() });
  }

  // ---------- socket events ----------
  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    if (!m || typeof m.type !== 'string') return;
    const c = this.att(ws);

    if (m.type === 'join') {
      if (m.adult !== true) { send(ws, { type: 'error', code: 'adult_required' }); return; }
      if (await this.isBanned(c.ip)) { send(ws, { type: 'banned' }); ws.close(4003, 'banned'); return; }
      this.setAtt(ws, {
        lang: LANGS.includes(m.lang) ? m.lang : 'en',
        profile: sanitizeProfile(m.profile),
      });
      if (c.partnerSession) await this.endRoom(ws, null, 'partner_left');
      await this.enqueue(ws);
      return;
    }
    if (m.type === 'msg') {
      if (!c.partnerSession) return;
      const text = String(m.text || '').slice(0, MAX_MSG_LEN);
      if (!text.trim()) return;
      const now = Date.now();
      const times = (c.msgTimes || []).filter((t) => now - t < 1000);
      if (times.length >= 2) { send(ws, { type: 'warn', code: 'rate_limit' }); return; }
      times.push(now);
      this.setAtt(ws, { msgTimes: times });
      if (containsContact(text)) { send(ws, { type: 'warn', code: 'contact_blocked' }); return; }
      const partner = this.bySession(c.partnerSession);
      const hist = (await this.ctx.storage.get('hist:' + c.roomId)) || [];
      hist.push({ from: c.sessionId, text, ts: now });
      await this.ctx.storage.put('hist:' + c.roomId, hist.slice(-40));
      if (partner) send(partner, { type: 'msg', text, ts: now });
      return;
    }
    if (m.type === 'typing') {
      if (!c.partnerSession) return;
      const partner = this.bySession(c.partnerSession);
      if (partner) send(partner, { type: 'typing' });
      return;
    }
    if (m.type === 'rtc') {
      // WebRTC signaling relay: SDP / ICE / call-control messages only.
      // Media and files travel peer-to-peer and never touch this server.
      if (!c.partnerSession) return;
      const partner = this.bySession(c.partnerSession);
      if (!partner) return;
      const data = m.data;
      if (!data || typeof data.kind !== 'string') return;
      const size = JSON.stringify(data).length;
      if (size > 32768) return;
      const now = Date.now();
      const times = (c.rtcTimes || []).filter((t) => now - t < 60000);
      if (times.length >= 120) return;
      times.push(now);
      this.setAtt(ws, { rtcTimes: times });
      send(partner, { type: 'rtc', data });
      return;
    }
    if (m.type === 'next') {
      if (c.partnerSession) await this.endRoom(ws, null, 'partner_left');
      await this.enqueue(ws);
      return;
    }
    if (m.type === 'block') {
      if (c.partnerSession) {
        this.setAtt(ws, { blocked: [...(c.blocked || []), c.partnerSession] });
        await this.endRoom(ws, null, 'partner_left');
      }
      await this.enqueue(ws);
      return;
    }
    if (m.type === 'leave') {
      if (c.partnerSession) await this.endRoom(ws, null, 'partner_left');
      this.setAtt(ws, { state: 'idle' });
      return;
    }
    if (m.type === 'report') { await this.handleReport(ws); return; }
  }

  async webSocketClose(ws) {
    const c = this.att(ws);
    if (c.partnerSession) await this.endRoom(ws, null, 'partner_left');
    this.broadcastOnline();
  }
  async webSocketError(ws) {
    const c = this.att(ws);
    if (c.partnerSession) await this.endRoom(ws, null, 'partner_left');
  }
}

function adminOk(request, env) {
  if (!env.ADMIN_TOKEN) return false;
  const url = new URL(request.url);
  const t = url.searchParams.get('token') || request.headers.get('x-admin-token') || '';
  return t === env.ADMIN_TOKEN;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/healthz') return new Response('ok', { headers: { 'Content-Type': 'text/plain' } });

    if (url.pathname === '/turn-creds') {
      // Short-lived Cloudflare TURN credentials so P2P works through strict NATs.
      // Requires Worker secrets TURN_KEY_ID and TURN_API_TOKEN (set by the operator).
      if (!env.TURN_KEY_ID || !env.TURN_API_TOKEN) {
        return Response.json({ iceServers: [] }, { headers: { 'Cache-Control': 'no-store' } });
      }
      try {
        const r = await fetch(
          'https://rtc.live.cloudflare.com/v1/turn/keys/' + env.TURN_KEY_ID + '/credentials/generate',
          {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + env.TURN_API_TOKEN, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ttl: 3600 }),
          }
        );
        if (!r.ok) return Response.json({ iceServers: [] }, { headers: { 'Cache-Control': 'no-store' } });
        const j = await r.json();
        return Response.json({ iceServers: j.iceServers || [] }, { headers: { 'Cache-Control': 'no-store' } });
      } catch (e) {
        return Response.json({ iceServers: [] }, { headers: { 'Cache-Control': 'no-store' } });
      }
    }

    if (url.pathname === '/admin/reports' || url.pathname === '/admin/ban') {
      if (!env.ADMIN_TOKEN) return new Response('admin disabled', { status: 404 });
      if (!adminOk(request, env)) return new Response('unauthorized', { status: 401 });
      const stub = env.LOBBY.get(env.LOBBY.idFromName('global'));
      return stub.fetch(request);
    }

    if (request.headers.get('Upgrade') === 'websocket') {
      const stub = env.LOBBY.get(env.LOBBY.idFromName('global'));
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};
