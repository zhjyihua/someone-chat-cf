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
const RESUME_GRACE_MS = 45000; // same-tab refresh / reconnect window (darekato parity)
const NEXT_LIMIT_COUNT = 15; // partner skips inside the window that trigger a restriction
const NEXT_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const NEXT_RESTRICT_MS = 24 * 60 * 60 * 1000; // original site restricts "next" for 24h
const QUICK_REACTIONS = ['👍', '❤️', '🤣', '😮', '😢', '🙏'];
const EXTRA_REACTIONS = ['😊', '😂', '🥰', '😍', '😘', '😎', '🤔', '😴', '😱', '🥳', '😇', '🙃', '😅', '😭', '😡', '🤯', '👏', '🔥', '🎉', '💯', '✨', '🌸', '☕', '🍮', '🍺', '🐱', '🐶', '🌙', '⭐', '💪', '👀', '💡', '🎵', '❓', '❗', '💤', '🍀', '🌈', '⚡', '💖', '👌', '🫶'];
const ALLOWED_REACTIONS = new Set([...QUICK_REACTIONS, ...EXTRA_REACTIONS]);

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
// Original site disables images/calls when a participant's stated age suggests a minor
// (17 or under, or "10代"). We keep our 18+ gate and add the same media disable as a backstop.
function minorLikely(ageText) {
  const s = String(ageText || '').toLowerCase();
  if (!s) return false;
  if (/(10代|10s|teens?|十几岁|十多岁|中学生|高校生|初中|高中|middle school|high school)/.test(s)) return true;
  const m = s.match(/\d{1,3}/);
  if (m) {
    const n = parseInt(m[0], 10);
    if (n > 0 && n <= 17) return true;
  }
  return false;
}
function cleanClientId(v) {
  const s = String(v || '');
  return /^[A-Za-z0-9_-]{8,64}$/.test(s) ? s : '';
}
function cleanMsgId(v) {
  const s = String(v || '');
  return /^[A-Za-z0-9_-]{6,48}$/.test(s) ? s : '';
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
      sessionId, ip, lang: 'en', clientId: '',
      profile: { nickname: '', age: '', gender: '' },
      state: 'idle', partnerSession: null, roomId: null,
      blocked: [], msgTimes: [], joinedAt: 0, stage2Sent: false, mediaDisabled: false,
    });
    send(server, { type: 'hello', sessionId });
    this.broadcastOnline();
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- matching ----------
  async saveSess(att, patch) {
    if (!att.clientId) return;
    const key = 'sess:' + att.clientId;
    const prev = (await this.ctx.storage.get(key)) || {};
    await this.ctx.storage.put(key, { ...prev, ...patch });
  }
  async pairUp(wsA, wsB, crossLang) {
    const a = this.att(wsA), b = this.att(wsB);
    const roomId = crypto.randomUUID();
    const mediaDisabled = minorLikely(a.profile.age) || minorLikely(b.profile.age);
    this.setAtt(wsA, { state: 'chatting', partnerSession: b.sessionId, roomId, mediaDisabled });
    this.setAtt(wsB, { state: 'chatting', partnerSession: a.sessionId, roomId, mediaDisabled });
    const tokenA = crypto.randomUUID(), tokenB = crypto.randomUUID();
    await this.saveSess(a, {
      sessionId: a.sessionId, roomId, partnerSession: b.sessionId, partnerClientId: b.clientId,
      initiator: true, profile: a.profile, lang: a.lang, ip: a.ip, blocked: a.blocked || [],
      resumeToken: tokenA, mediaDisabled, disconnectedAt: 0,
    });
    await this.saveSess(b, {
      sessionId: b.sessionId, roomId, partnerSession: a.sessionId, partnerClientId: a.clientId,
      initiator: false, profile: b.profile, lang: b.lang, ip: b.ip, blocked: b.blocked || [],
      resumeToken: tokenB, mediaDisabled, disconnectedAt: 0,
    });
    send(wsA, { type: 'matched', partner: b.profile, partnerLang: b.lang, crossLang, initiator: true, roomId, resumeToken: tokenA, mediaDisabled });
    send(wsB, { type: 'matched', partner: a.profile, partnerLang: a.lang, crossLang, initiator: false, roomId, resumeToken: tokenB, mediaDisabled });
  }

  async nextRestrictedUntil(ip) {
    const until = await this.ctx.storage.get('nextban:' + ip);
    if (!until) return 0;
    if (Date.now() > until) { await this.ctx.storage.delete('nextban:' + ip); return 0; }
    return until;
  }
  // Returns true when this skip crossed the frequent-switch threshold.
  async noteSkip(ip) {
    const now = Date.now();
    const times = ((await this.ctx.storage.get('nexts:' + ip)) || []).filter((t) => now - t < NEXT_LIMIT_WINDOW_MS);
    times.push(now);
    await this.ctx.storage.put('nexts:' + ip, times);
    if (times.length >= NEXT_LIMIT_COUNT) {
      const until = now + NEXT_RESTRICT_MS;
      await this.ctx.storage.put('nextban:' + ip, until);
      await this.ctx.storage.delete('nexts:' + ip);
      return until;
    }
    return 0;
  }

  async tryMatch(ws) {
    const c = this.att(ws);
    for (const other of this.sockets()) {
      if (other === ws) continue;
      const o = this.att(other);
      if (o.state !== 'waiting' || o.lang !== c.lang) continue;
      if (c.blocked.includes(o.sessionId) || o.blocked.includes(c.sessionId)) continue;
      await this.pairUp(ws, other, false);
      return true;
    }
    return false;
  }

  async enqueue(ws) {
    // Frequent-next restriction blocks only the skip action (checked in the
    // 'next'/'block' handlers), never a fresh join from home — mirroring the
    // original site, where only 「次の相手を探す」 is restricted.
    this.setAtt(ws, { state: 'waiting', joinedAt: Date.now(), partnerSession: null, roomId: null, stage2Sent: false });
    if (!(await this.tryMatch(ws))) {
      send(ws, { type: 'waiting', stage: 1 });
      await this.ctx.storage.setAlarm(Date.now() + 1000);
    }
  }

  async alarm() {
    const now = Date.now();
    // Expire reconnect grace windows: a partner who never came back ends the room.
    const sessEntries = await this.ctx.storage.list({ prefix: 'sess:' });
    let gracePending = false;
    for (const [key, s] of sessEntries) {
      if (!s || !s.disconnectedAt) continue;
      if (now - s.disconnectedAt >= RESUME_GRACE_MS) {
        const partner = this.bySession(s.partnerSession);
        await this.ctx.storage.delete(key);
        if (s.partnerClientId) await this.ctx.storage.delete('sess:' + s.partnerClientId);
        if (s.roomId) await this.ctx.storage.delete('hist:' + s.roomId);
        if (partner) {
          this.setAtt(partner, { state: 'idle', partnerSession: null, roomId: null });
          send(partner, { type: 'ended', reason: 'partner_left' });
        }
      } else {
        gracePending = true;
      }
    }
    const waiting = this.sockets()
      .map((ws) => ({ ws, a: this.att(ws) }))
      .filter((x) => x.a.state === 'waiting')
      .sort((x, y) => x.a.joinedAt - y.a.joinedAt);
    // Staged status: after the same-language window, tell waiters the search widened.
    for (const { ws, a } of waiting) {
      if (now - a.joinedAt >= CROSS_LANG_MS && !a.stage2Sent) {
        this.setAtt(ws, { stage2Sent: true });
        send(ws, { type: 'waiting', stage: 2 });
      }
    }
    const used = new Set();
    for (const { ws, a } of waiting) {
      if (used.has(a.sessionId)) continue;
      if (now - a.joinedAt < CROSS_LANG_MS) continue;
      const partner = waiting.find(({ a: o }) =>
        o.sessionId !== a.sessionId && !used.has(o.sessionId) &&
        !a.blocked.includes(o.sessionId) && !o.blocked.includes(a.sessionId));
      if (!partner) continue;
      used.add(a.sessionId); used.add(partner.a.sessionId);
      await this.pairUp(ws, partner.ws, a.lang !== partner.a.lang);
    }
    const stillWaiting = this.sockets().some((ws) => this.att(ws).state === 'waiting');
    if (stillWaiting || gracePending) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async endRoom(ws, reasonForWs, reasonForPartner) {
    const c = this.att(ws);
    if (!c.partnerSession) return;
    const partner = this.bySession(c.partnerSession);
    const p = partner ? this.att(partner) : null;
    const roomId = c.roomId;
    this.setAtt(ws, { state: 'idle', partnerSession: null, roomId: null, mediaDisabled: false });
    if (partner) this.setAtt(partner, { state: 'idle', partnerSession: null, roomId: null, mediaDisabled: false });
    if (roomId) await this.ctx.storage.delete('hist:' + roomId);
    if (c.clientId) await this.ctx.storage.delete('sess:' + c.clientId);
    if (p && p.clientId) await this.ctx.storage.delete('sess:' + p.clientId);
    if (reasonForWs) send(ws, { type: 'ended', reason: reasonForWs });
    if (partner && reasonForPartner) send(partner, { type: 'ended', reason: reasonForPartner });
  }

  // Same-tab refresh / dropped connection: hold the room for a grace window.
  async holdForResume(ws) {
    const c = this.att(ws);
    if (!c.partnerSession || !c.clientId) {
      if (c.partnerSession) await this.endRoom(ws, null, 'partner_left');
      return;
    }
    await this.saveSess(c, { disconnectedAt: Date.now() });
    const partner = this.bySession(c.partnerSession);
    if (partner) send(partner, { type: 'partner_reconnecting' });
    await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async handleResume(ws, m) {
    const clientId = cleanClientId(m.clientId);
    const roomId = String(m.roomId || '');
    const token = String(m.resumeToken || '');
    if (!clientId || !roomId || !token) { send(ws, { type: 'resume_failed' }); return; }
    const s = await this.ctx.storage.get('sess:' + clientId);
    if (!s || s.roomId !== roomId || s.resumeToken !== token) { send(ws, { type: 'resume_failed' }); return; }
    if (s.disconnectedAt && Date.now() - s.disconnectedAt >= RESUME_GRACE_MS) { send(ws, { type: 'resume_failed' }); return; }
    const partner = this.bySession(s.partnerSession);
    const p = partner ? this.att(partner) : null;
    // Rebind this socket to the held session.
    this.setAtt(ws, {
      sessionId: s.sessionId, clientId, lang: s.lang, profile: s.profile,
      state: 'chatting', partnerSession: s.partnerSession, roomId,
      blocked: s.blocked || [], mediaDisabled: !!s.mediaDisabled,
    });
    await this.saveSess(this.att(ws), { disconnectedAt: 0 });
    const hist = (await this.ctx.storage.get('hist:' + roomId)) || [];
    const history = hist.map((h) => ({
      id: h.id, me: h.from === s.sessionId, text: h.text, ts: h.ts,
      replyTo: h.replyTo ? { id: h.replyTo.id, text: h.replyTo.text, me: h.replyTo.from === s.sessionId } : null,
      reactions: Object.fromEntries(Object.entries(h.reactions || {}).map(([e, who]) => [e, who.length])),
      myReactions: Object.entries(h.reactions || {}).filter(([, who]) => who.includes(s.sessionId)).map(([e]) => e),
    }));
    send(ws, {
      type: 'resumed', roomId, initiator: !!s.initiator, mediaDisabled: !!s.mediaDisabled,
      partner: p ? p.profile : { nickname: '', age: '', gender: '' },
      partnerLang: p ? p.lang : s.lang, partnerPresent: !!partner, history,
    });
    if (partner) send(partner, { type: 'partner_back' });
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
        clientId: cleanClientId(m.clientId),
      });
      if (c.partnerSession) await this.endRoom(ws, null, 'partner_left');
      await this.enqueue(ws);
      return;
    }
    if (m.type === 'resume') { await this.handleResume(ws, m); return; }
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
      let id = cleanMsgId(m.id) || crypto.randomUUID().slice(0, 12);
      if (hist.some((h) => h.id === id)) id = id + '-' + crypto.randomUUID().slice(0, 4);
      // Quote reply: the quoted text comes from server history, never from the client,
      // so a quote cannot be forged.
      let replyTo = null;
      const replyId = cleanMsgId(m.replyToId);
      if (replyId) {
        const orig = hist.find((h) => h.id === replyId);
        if (orig) replyTo = { id: orig.id, text: orig.text.slice(0, 80), from: orig.from };
      }
      hist.push({ id, from: c.sessionId, text, ts: now, replyTo, reactions: {} });
      await this.ctx.storage.put('hist:' + c.roomId, hist.slice(-100));
      if (partner) {
        send(partner, {
          type: 'msg', id, text, ts: now,
          replyTo: replyTo ? { id: replyTo.id, text: replyTo.text, me: replyTo.from === c.partnerSession } : null,
        });
      }
      return;
    }
    if (m.type === 'react') {
      if (!c.partnerSession) return;
      const emoji = String(m.emoji || '');
      if (!ALLOWED_REACTIONS.has(emoji)) return;
      const msgId = cleanMsgId(m.msgId);
      if (!msgId) return;
      const hist = (await this.ctx.storage.get('hist:' + c.roomId)) || [];
      const entry = hist.find((h) => h.id === msgId);
      if (!entry) return;
      entry.reactions = entry.reactions || {};
      const who = entry.reactions[emoji] || [];
      const idx = who.indexOf(c.sessionId);
      let on;
      if (idx >= 0) { who.splice(idx, 1); on = false; } else { who.push(c.sessionId); on = true; }
      if (who.length) entry.reactions[emoji] = who; else delete entry.reactions[emoji];
      await this.ctx.storage.put('hist:' + c.roomId, hist);
      send(ws, { type: 'react', msgId, emoji, on, count: who.length, mine: true });
      const partner = this.bySession(c.partnerSession);
      if (partner) send(partner, { type: 'react', msgId, emoji, on, count: who.length, mine: false });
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
      // Media backstop: no calls at all when a participant's stated age suggests a minor.
      if (c.mediaDisabled && (data.kind === 'call-req' || data.kind === 'call-accept')) return;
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
      const restricted = await this.nextRestrictedUntil(c.ip);
      if (restricted) {
        // Keep the current chat alive; only skipping is restricted.
        send(ws, { type: 'warn', code: 'next_restricted', until: restricted });
        return;
      }
      if (c.partnerSession) {
        await this.endRoom(ws, null, 'partner_left');
        await this.noteSkip(c.ip);
      }
      await this.enqueue(ws);
      return;
    }
    if (m.type === 'block') {
      if (c.partnerSession) {
        this.setAtt(ws, { blocked: [...(c.blocked || []), c.partnerSession] });
        await this.endRoom(ws, null, 'partner_left');
        await this.noteSkip(c.ip);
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
    await this.holdForResume(ws);
    this.broadcastOnline();
  }
  async webSocketError(ws) {
    await this.holdForResume(ws);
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
