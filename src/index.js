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
const REPORT_BAN_THRESHOLD = 3; // distinct reporter IPs required (H3)
const REPORT_BAN_MS = 24 * 60 * 60 * 1000;
const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000; // distinct reporters counted within 24h
const REPORT_RATE_MAX = 3; // report actions per connection per minute
const BLOCK_PERSIST_MS = 7 * 24 * 60 * 60 * 1000; // reported/blocked pair exclusion lifetime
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
// Original site disables images/calls when a participant's stated age suggests
// a minor. We mirror that: no separate 18+ checkbox gate — joining only needs
// agreement to the rules, and this age check disables media for the room.
// Err on the side of disabling: adult spellings (25, 20多岁, 20代, 30代, adult)
// must not trigger, minor spellings (17, 17岁, 17歳, 17세, 10代, 十几岁, teen,
// school words, under-18 phrasings, recent birth years) must.
function minorLikely(ageText) {
  let s = String(ageText || '').toLowerCase();
  if (!s.trim()) return false;
  s = s.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  // Explicit under-18 phrasings (all four languages).
  if (/(未满|不满|未満|under\s*18|underage|18\s*未满|18歳未満|18세\s*미만|미성년|未成年|minor)/.test(s)) return true;
  // Teen / school / decade keywords.
  if (/(10\s*代|10\s*대|十代|10s\b|teens?|teenager|十几|十多|十[一二三四五六七]|十岁|中学生|高校生|高中生|初中生|小学生|중학생|고등학생|고교생|초등학생|middle\s*school|high\s*school|elementary|\b(jc|jk)\b|child|kid)/.test(s)) return true;
  // Numbers: a plain age <= 17, or a birth year that makes the person <= 17.
  const nums = s.match(/\d{1,4}/g);
  if (nums) {
    const year = new Date().getFullYear();
    for (const raw of nums) {
      const n = parseInt(raw, 10);
      if (n >= 1900) { const age = year - n; if (age >= 0 && age <= 17) return true; }
      else if (n > 0 && n <= 17) return true;
    }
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
      blocked: [], blockedClients: [], msgTimes: [], reportTimes: [], joinedAt: 0, stage2Sent: false, mediaDisabled: false,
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
      initiator: true, profile: a.profile, lang: a.lang, ip: a.ip, blocked: a.blocked || [], blockedClients: a.blockedClients || [],
      resumeToken: tokenA, mediaDisabled, disconnectedAt: 0,
    });
    await this.saveSess(b, {
      sessionId: b.sessionId, roomId, partnerSession: a.sessionId, partnerClientId: a.clientId,
      initiator: false, profile: b.profile, lang: b.lang, ip: b.ip, blocked: b.blocked || [], blockedClients: b.blockedClients || [],
      resumeToken: tokenB, mediaDisabled, disconnectedAt: 0,
    });
    const turnTicket = mediaDisabled ? '' : await makeTurnTicket(this.env, roomId);
    send(wsA, { type: 'matched', partner: b.profile, partnerLang: b.lang, crossLang, initiator: true, roomId, resumeToken: tokenA, mediaDisabled, turnTicket });
    send(wsB, { type: 'matched', partner: a.profile, partnerLang: a.lang, crossLang, initiator: false, roomId, resumeToken: tokenB, mediaDisabled, turnTicket });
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

  // A pair is excluded when either side blocked/reported the other, by
  // session (same socket) or by clientId (survives reconnects, persisted
  // under blk:<clientId> for BLOCK_PERSIST_MS).
  isBlockedPair(a, b) {
    return (a.blocked || []).includes(b.sessionId) || (b.blocked || []).includes(a.sessionId) ||
      (!!b.clientId && (a.blockedClients || []).includes(b.clientId)) ||
      (!!a.clientId && (b.blockedClients || []).includes(a.clientId));
  }
  async loadBlockedClients(clientId) {
    if (!clientId) return [];
    const rec = await this.ctx.storage.get('blk:' + clientId);
    const now = Date.now();
    return (Array.isArray(rec) ? rec : []).filter((e) => e && e.id && e.exp > now).map((e) => e.id).slice(-100);
  }
  async saveBlockedClients(clientId, ids) {
    if (!clientId) return;
    const exp = Date.now() + BLOCK_PERSIST_MS;
    await this.ctx.storage.put('blk:' + clientId, [...new Set(ids)].slice(-100).map((id) => ({ id, exp })));
  }

  async tryMatch(ws) {
    const c = this.att(ws);
    for (const other of this.sockets()) {
      if (other === ws) continue;
      const o = this.att(other);
      if (o.state !== 'waiting' || o.lang !== c.lang) continue;
      if (this.isBlockedPair(c, o)) continue;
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
        !this.isBlockedPair(a, o));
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
      blocked: s.blocked || [], blockedClients: s.blockedClients || [], mediaDisabled: !!s.mediaDisabled,
    });
    await this.saveSess(this.att(ws), { disconnectedAt: 0 });
    const hist = (await this.ctx.storage.get('hist:' + roomId)) || [];
    const history = hist.map((h) => ({
      id: h.id, me: h.from === s.sessionId, text: h.text, ts: h.ts,
      replyTo: h.replyTo ? { id: h.replyTo.id, text: h.replyTo.text, me: h.replyTo.from === s.sessionId } : null,
      reactions: Object.fromEntries(Object.entries(h.reactions || {}).map(([e, who]) => [e, who.length])),
      myReactions: Object.entries(h.reactions || {}).filter(([, who]) => who.includes(s.sessionId)).map(([e]) => e),
    }));
    const turnTicket = s.mediaDisabled ? '' : await makeTurnTicket(this.env, roomId);
    send(ws, {
      type: 'resumed', roomId, initiator: !!s.initiator, mediaDisabled: !!s.mediaDisabled,
      partner: p ? p.profile : { nickname: '', age: '', gender: '' },
      partnerLang: p ? p.lang : s.lang, partnerPresent: !!partner, history, turnTicket,
    });
    if (partner) send(partner, { type: 'partner_back', turnTicket });
  }

  async handleReport(ws) {
    const c = this.att(ws);
    if (!c.partnerSession) return;
    // Rate-limit the report action itself (per connection, per minute).
    const now = Date.now();
    const rtimes = (c.reportTimes || []).filter((t) => now - t < 60000);
    if (rtimes.length >= REPORT_RATE_MAX) { send(ws, { type: 'warn', code: 'rate_limit' }); return; }
    rtimes.push(now);
    this.setAtt(ws, { reportTimes: rtimes });

    const partner = this.bySession(c.partnerSession);
    const p = partner ? this.att(partner) : null;
    // Resolve the reported side even if its socket already dropped into the
    // resume grace window, via the sess records (real IP + clientId).
    let reportedIp = p ? p.ip : 'unknown';
    let reportedClientId = p ? (p.clientId || '') : '';
    const reportedSession = c.partnerSession;
    if (!p && c.clientId) {
      const mySess = await this.ctx.storage.get('sess:' + c.clientId);
      if (mySess && mySess.partnerClientId) {
        reportedClientId = mySess.partnerClientId;
        const pSess = await this.ctx.storage.get('sess:' + reportedClientId);
        if (pSess && pSess.ip) reportedIp = pSess.ip;
      }
    }
    const history = (await this.ctx.storage.get('hist:' + c.roomId)) || [];
    const entry = {
      ts: new Date().toISOString(),
      reporterSession: c.sessionId,
      reportedSession,
      reporterIp: c.ip,
      reportedIp,
      reporterClientId: c.clientId || '',
      reportedClientId,
      last20: history.slice(-20),
    };
    const reports = (await this.ctx.storage.get('reports')) || [];
    reports.push(entry);
    await this.ctx.storage.put('reports', reports.slice(-100));

    // Mutual exclusion: this pair is never matched together again (session
    // lists for the current sockets + persisted clientId lists), cutting the
    // rematch-and-report-again loop.
    const myBlockedClients = [...new Set([...(c.blockedClients || []), ...(reportedClientId ? [reportedClientId] : [])])].slice(-100);
    this.setAtt(ws, { blocked: [...(c.blocked || []), reportedSession].slice(-100), blockedClients: myBlockedClients });
    await this.saveBlockedClients(c.clientId, myBlockedClients);
    if (partner && p) {
      const pBlockedClients = [...new Set([...(p.blockedClients || []), ...(c.clientId ? [c.clientId] : [])])].slice(-100);
      this.setAtt(partner, { blocked: [...(p.blocked || []), c.sessionId].slice(-100), blockedClients: pBlockedClients });
      await this.saveBlockedClients(p.clientId, pBlockedClients);
    }

    // Ban only when >= REPORT_BAN_THRESHOLD *distinct* reporter IPs reported
    // this IP within REPORT_WINDOW_MS. rc:<ip> stores {reporters:[{ip,ts}]};
    // legacy numeric counters are ignored (they cannot prove distinct
    // reporters). The counter is cleared when a ban triggers, so one fresh
    // report after a ban expires cannot re-ban. ban:<ip> format is unchanged.
    let bannedNow = false;
    if (reportedIp && reportedIp !== 'unknown') {
      const raw = await this.ctx.storage.get('rc:' + reportedIp);
      const reporters = (raw && Array.isArray(raw.reporters) ? raw.reporters : [])
        .filter((r) => r && r.ip && now - r.ts < REPORT_WINDOW_MS);
      const existing = reporters.find((r) => r.ip === c.ip);
      if (existing) existing.ts = now; else reporters.push({ ip: c.ip, ts: now });
      if (reporters.length >= REPORT_BAN_THRESHOLD) {
        await this.ctx.storage.put('ban:' + reportedIp, now + REPORT_BAN_MS);
        await this.ctx.storage.delete('rc:' + reportedIp);
        bannedNow = true;
      } else {
        await this.ctx.storage.put('rc:' + reportedIp, { reporters });
      }
    }
    await this.endRoom(ws, 'reported', 'partner_left');
    if (partner && (bannedNow || (await this.isBanned(reportedIp)))) {
      send(partner, { type: 'banned' });
      try { partner.close(4003, 'banned'); } catch (e) { /* gone */ }
    }
  }

  // ---------- admin ----------
  async adminReports() {
    const reports = (await this.ctx.storage.get('reports')) || [];
    const banKeys = await this.ctx.storage.list({ prefix: 'ban:' });
    const bans = [...banKeys.entries()].map(([k, until]) => ({ ip: k.slice(4), until: new Date(until).toISOString() }));
    return Response.json({ reports, bans }, { headers: { 'Cache-Control': 'no-store' } });
  }
  async adminBan(request) {
    let body;
    try { body = await request.json(); } catch (e) { return new Response('bad request', { status: 400, headers: { 'Cache-Control': 'no-store' } }); }
    const ip = String(body.ip || '');
    if (!ip) return new Response('bad request: ip required', { status: 400, headers: { 'Cache-Control': 'no-store' } });
    const ms = (parseFloat(body.hours) || 24) * 3600 * 1000;
    const until = Date.now() + ms;
    await this.ctx.storage.put('ban:' + ip, until);
    for (const ws of this.sockets()) {
      if (this.att(ws).ip === ip) {
        send(ws, { type: 'banned' });
        try { ws.close(4003, 'banned'); } catch (e) { /* gone */ }
      }
    }
    return Response.json({ ok: true, ip, until: new Date(until).toISOString() }, { headers: { 'Cache-Control': 'no-store' } });
  }

  // ---------- socket events ----------
  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    if (!m || typeof m.type !== 'string') return;
    const c = this.att(ws);

    if (m.type === 'join') {
      // No separate 18+ checkbox gate (original-site style): starting means
      // agreeing to the rules; minor media-disable is enforced per room.
      if (await this.isBanned(c.ip)) { send(ws, { type: 'banned' }); ws.close(4003, 'banned'); return; }
      const joinClientId = cleanClientId(m.clientId);
      this.setAtt(ws, {
        lang: LANGS.includes(m.lang) ? m.lang : 'en',
        profile: sanitizeProfile(m.profile),
        clientId: joinClientId,
        blockedClients: await this.loadBlockedClients(joinClientId),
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
    if (m.type === 'img') {
      // Server-relayed image fallback (used when the P2P data channel is not
      // open). Chunks are relayed in memory only, never stored. Blocked in
      // mediaDisabled rooms exactly like rtc signaling.
      if (c.mediaDisabled) return;
      if (!c.partnerSession) return;
      const partner = this.bySession(c.partnerSession);
      if (!partner) return;
      const { id, name, mime, size, seq, total, data } = m;
      if (typeof id !== 'string' || !id || id.length > 64) return;
      if (typeof mime !== 'string' || !mime.startsWith('image/')) return;
      if (!Number.isInteger(size) || size <= 0 || size > 8 * 1024 * 1024) return;
      if (!Number.isInteger(seq) || !Number.isInteger(total) || total <= 0 || total > 512 || seq < 0 || seq >= total) return;
      if (typeof data !== 'string' || data.length > 70000) return;
      const now = Date.now();
      const times = (c.imgChunkTimes || []).filter((t) => now - t < 60000);
      if (times.length >= 900) return;
      times.push(now);
      const ids = new Set(c.imgIds || []);
      if (!ids.has(id)) {
        if (ids.size >= 100) return;
        ids.add(id);
      }
      this.setAtt(ws, { imgChunkTimes: times, imgIds: [...ids] });
      send(partner, { type: 'img', id, name: String(name || 'image').slice(0, 120), mime, size, seq, total, data });
      return;
    }
    if (m.type === 'image' || m.type === 'file' || m.type === 'media') {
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
      // Minor media-disable, enforced server-side: when either side's stated
      // age suggests a minor, NO rtc signaling is relayed in this room at
      // all — no call-req/call-accept, no SDP/ICE, so no data channel (and
      // therefore no images) can be established either. Text chat (msg)
      // is unaffected.
      if (c.mediaDisabled) return;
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
        const blockPartner = this.bySession(c.partnerSession);
        const bp = blockPartner ? this.att(blockPartner) : null;
        const blockedClients = [...new Set([...(c.blockedClients || []), ...(bp && bp.clientId ? [bp.clientId] : [])])].slice(-100);
        this.setAtt(ws, { blocked: [...(c.blocked || []), c.partnerSession].slice(-100), blockedClients });
        await this.saveBlockedClients(c.clientId, blockedClients);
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

// Admin auth (H4): header-only token (x-admin-token or Authorization: Bearer),
// compared in constant time over SHA-256 digests. Query-string tokens are
// rejected: they leak into logs, browser history and Referer headers.
async function sha256Bytes(s) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}
async function adminOk(request, env) {
  if (!env.ADMIN_TOKEN) return false;
  const auth = request.headers.get('authorization') || '';
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  const t = request.headers.get('x-admin-token') || (bearer ? bearer[1].trim() : '') || '';
  if (!t) return false;
  const [a, b] = await Promise.all([sha256Bytes(t), sha256Bytes(env.ADMIN_TOKEN)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
// Per-IP admin auth failure limiter: >=10 failures within a minute -> 429.
// Kept in isolate memory, so it resets when the isolate restarts and is
// per-isolate rather than global; add a Cloudflare Rate Limiting rule on
// /admin/* as the outer layer.
const adminFailures = new Map(); // ip -> [failure timestamps]
function adminRateLimited(ip) {
  const now = Date.now();
  const arr = (adminFailures.get(ip) || []).filter((t) => now - t < 60000);
  if (arr.length) adminFailures.set(ip, arr); else adminFailures.delete(ip);
  return arr.length >= 10;
}
function noteAdminFailure(ip) {
  const now = Date.now();
  const arr = (adminFailures.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now);
  adminFailures.set(ip, arr);
  if (adminFailures.size > 10000) {
    for (const [k, v] of adminFailures) if (!v.some((t) => now - t < 60000)) adminFailures.delete(k);
  }
}

// ---------- TURN credential tickets (M4 fix) ----------
// /turn-creds must not mint relay credentials for anonymous callers: once
// TURN is enabled an open endpoint becomes a free public relay billed to
// this account. The Lobby issues a short-lived HMAC ticket over the matched
// WebSocket; only a valid ticket can exchange for TURN credentials.
const TURN_TICKET_TTL_MS = 10 * 60 * 1000;
function b64url(bytes) {
  let s = ''; const b = new Uint8Array(bytes);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function turnHmacKey(env) {
  const secret = env.TURN_API_TOKEN || env.METERED_API_KEY || env.ADMIN_TOKEN || 'someonechat-local-dev-turn-key';
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function makeTurnTicket(env, roomId) {
  const payload = roomId + '.' + (Date.now() + TURN_TICKET_TTL_MS);
  const key = await turnHmacKey(env);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return b64url(new TextEncoder().encode(payload)) + '.' + b64url(sig);
}
async function verifyTurnTicket(env, ticket) {
  try {
    if (!ticket || typeof ticket !== 'string' || ticket.length > 512) return false;
    const parts = ticket.split('.'); if (parts.length !== 2) return false;
    const payload = new TextDecoder().decode(b64urlDecode(parts[0]));
    const dot = payload.lastIndexOf('.'); if (dot < 1) return false;
    const exp = Number(payload.slice(dot + 1));
    if (!Number.isFinite(exp) || Date.now() > exp) return false;
    const key = await turnHmacKey(env);
    return await crypto.subtle.verify('HMAC', key, b64urlDecode(parts[1]), new TextEncoder().encode(payload));
  } catch (e) { return false; }
}
const turnHits = new Map(); // ip -> [timestamps], best-effort per-isolate throttle
function turnRateLimited(ip) {
  const now = Date.now();
  const arr = (turnHits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now); turnHits.set(ip, arr);
  if (turnHits.size > 10000) {
    for (const [k, v] of turnHits) if (!v.some((t) => now - t < 60000)) turnHits.delete(k);
  }
  return arr.length > 10;
}
let turnCache = { at: 0, iceServers: [], provider: '' };
const turnixCache = new Map(); // ip -> { at, iceServers }, 60s TTL

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/healthz') return new Response('ok', { headers: { 'Content-Type': 'text/plain' } });

    if (url.pathname === '/turn-creds') {
      // Short-lived TURN credentials so P2P works through strict NATs.
      // Providers, operator-configured via Worker secrets (first match wins):
      //  - Metered Open Relay (free account, 20 GB/mo): METERED_APP (the app
      //    subdomain, e.g. "someonechat") + METERED_API_KEY.
      //  - Turnix (free plan, 10 GB/mo): TURNIX_TOKEN (project API token).
      //    Credentials are minted per request and geo-selected by client IP,
      //    so they are cached per IP briefly, never globally.
      //  - Cloudflare TURN: TURN_KEY_ID + TURN_API_TOKEN.
      // Either way a valid Lobby-issued ticket is required (see makeTurnTicket),
      // so anonymous callers cannot mint relay credentials billed to the operator.
      const noStore = { 'Cache-Control': 'no-store' };
      const meteredApp = typeof env.METERED_APP === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/i.test(env.METERED_APP) ? env.METERED_APP : '';
      const hasMetered = !!(meteredApp && env.METERED_API_KEY);
      const hasTurnix = !!env.TURNIX_TOKEN;
      const hasCfTurn = !!(env.TURN_KEY_ID && env.TURN_API_TOKEN);
      if (!hasMetered && !hasTurnix && !hasCfTurn) {
        return Response.json({ iceServers: [] }, { headers: noStore });
      }
      const ip = request.headers.get('cf-connecting-ip') ||
        (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
      if (turnRateLimited(ip)) return Response.json({ iceServers: [] }, { status: 429, headers: noStore });
      const ticket = url.searchParams.get('t') || request.headers.get('x-turn-ticket') || '';
      if (!(await verifyTurnTicket(env, ticket))) {
        return Response.json({ iceServers: [] }, { status: 401, headers: noStore });
      }
      const provider = hasMetered ? 'metered:' + meteredApp : (hasTurnix ? 'turnix' : 'cloudflare');
      if (provider === 'turnix') {
        const hit = turnixCache.get(ip);
        if (hit && Date.now() - hit.at < 60 * 1000 && hit.iceServers.length) {
          return Response.json({ iceServers: hit.iceServers }, { headers: noStore });
        }
      } else if (Date.now() - turnCache.at < 5 * 60 * 1000 && turnCache.iceServers.length && turnCache.provider === provider) {
        return Response.json({ iceServers: turnCache.iceServers }, { headers: noStore });
      }
      try {
        let iceServers = [];
        if (hasMetered) {
          // Metered returns the iceServers array directly, geo-routed to the
          // nearest relay. The API key stays server-side; clients only ever
          // receive the short-lived TURN username/credential pairs.
          const r = await fetch(
            'https://' + meteredApp + '.metered.live/api/v1/turn/credentials?apiKey=' + encodeURIComponent(env.METERED_API_KEY)
          );
          if (!r.ok) return Response.json({ iceServers: [] }, { headers: noStore });
          const j = await r.json();
          const list = Array.isArray(j) ? j : (j.iceServers || []);
          iceServers = list.filter((s) => s && s.urls);
        } else if (hasTurnix) {
          // Turnix mints per-request credentials and picks the nearest relay
          // from X-TURN-CLIENT-IP; without it the node would be chosen by
          // this Worker's egress location, wrong for the actual caller.
          // ttl must be explicit: Turnix defaults to 30s, which expires
          // before ICE finishes gathering and TURN allocation is rejected.
          // Mint for both free regions so a client that cannot reach one
          // still has the other as a relay candidate.
          const headers = { Authorization: 'Bearer ' + env.TURNIX_TOKEN, 'Content-Type': 'application/json' };
          if (ip && ip !== 'unknown') headers['X-TURN-CLIENT-IP'] = ip;
          const mints = await Promise.all(['us-west', 'eu-central'].map(async (region) => {
            try {
              const r = await fetch('https://turnix.io/api/v1/credentials/ice', {
                method: 'POST', headers, body: JSON.stringify({ ttl: 3600, preferred_region: region }),
              });
              if (!r.ok) return [];
              const j = await r.json();
              const list = Array.isArray(j) ? j : (j.iceServers || []);
              return list.filter((s) => s && s.urls);
            } catch (e) { return []; }
          }));
          const seen = new Set();
          iceServers = mints.flat().filter((s) => {
            const k = JSON.stringify(s.urls);
            if (seen.has(k)) return false;
            seen.add(k); return true;
          });
          if (!iceServers.length) return Response.json({ iceServers: [] }, { headers: noStore });
        } else {
          const r = await fetch(
            'https://rtc.live.cloudflare.com/v1/turn/keys/' + env.TURN_KEY_ID + '/credentials/generate',
            {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + env.TURN_API_TOKEN, 'Content-Type': 'application/json' },
              body: JSON.stringify({ ttl: 600 }),
            }
          );
          if (!r.ok) return Response.json({ iceServers: [] }, { headers: noStore });
          const j = await r.json();
          iceServers = j.iceServers || [];
        }
        if (iceServers.length) {
          if (provider === 'turnix') {
            if (turnixCache.size > 512) turnixCache.clear();
            turnixCache.set(ip, { at: Date.now(), iceServers });
          } else {
            turnCache = { at: Date.now(), iceServers, provider };
          }
        }
        return Response.json({ iceServers }, { headers: noStore });
      } catch (e) {
        return Response.json({ iceServers: [] }, { headers: noStore });
      }
    }

    if (url.pathname === '/admin/reports' || url.pathname === '/admin/ban') {
      const noStore = { 'Cache-Control': 'no-store' };
      if (!env.ADMIN_TOKEN) return new Response('admin disabled', { status: 404, headers: noStore });
      const ip = request.headers.get('cf-connecting-ip') ||
        (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
      if (adminRateLimited(ip)) return new Response('too many attempts', { status: 429, headers: noStore });
      if (!(await adminOk(request, env))) {
        noteAdminFailure(ip);
        return new Response('unauthorized', { status: 401, headers: noStore });
      }
      adminFailures.delete(ip);
      const stub = env.LOBBY.get(env.LOBBY.idFromName('global'));
      const res = await stub.fetch(request);
      const headers = new Headers(res.headers);
      headers.set('Cache-Control', 'no-store');
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }

    if (request.headers.get('Upgrade') === 'websocket') {
      const stub = env.LOBBY.get(env.LOBBY.idFromName('global'));
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};
