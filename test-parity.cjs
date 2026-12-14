'use strict';
// Parity tests for darekato-mirrored features: msg ids, quote replies, reactions,
// minor media-disable, same-tab resume, staged waiting, frequent-next restriction, PWA assets.
const WebSocket = require('ws');
const BASE = process.env.BASE || 'http://localhost:8788';
const WSURL = BASE.replace('http', 'ws');
let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name); } }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function client() {
  const ws = new WebSocket(WSURL);
  const c = { ws, msgs: [], waiters: [] };
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    c.msgs.push(m);
    c.waiters = c.waiters.filter(w => !w(m));
  });
  c.waitFor = (type, timeout = 9000) => new Promise((resolve, reject) => {
    const found = c.msgs.find(m => m.type === type);
    if (found) return resolve(found);
    const t = setTimeout(() => reject(new Error('timeout waiting ' + type + ' got ' + c.msgs.map(m => m.type).join(','))), timeout);
    c.waiters.push((m) => { if (m.type === type) { clearTimeout(t); resolve(m); return true; } return false; });
  });
  c.waitForPred = (pred, label, timeout = 9000) => new Promise((resolve, reject) => {
    const found = c.msgs.find(pred);
    if (found) return resolve(found);
    const t = setTimeout(() => reject(new Error('timeout waiting ' + label)), timeout);
    c.waiters.push((m) => { if (pred(m)) { clearTimeout(t); resolve(m); return true; } return false; });
  });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.open = new Promise(r => ws.on('open', r));
  return c;
}

(async () => {
  // PWA + SEO assets
  const home = await (await fetch(BASE + '/')).text();
  ok('homepage links manifest', home.includes('manifest.webmanifest'));
  ok('homepage has og tags', home.includes('og:title'));
  ok('homepage has textarea input', home.includes('<textarea id="msginput"'));
  ok('homepage has voice button', home.includes('id="voicebtn"'));
  ok('homepage has dark themes', home.includes('d-mint'));
  const man = await (await fetch(BASE + '/manifest.webmanifest')).json();
  ok('manifest valid', man.short_name === 'SomeoneChat' && man.icons.length >= 2);
  const sw = await (await fetch(BASE + '/sw.js')).text();
  ok('service worker served', sw.includes('someonechat-v2'));
  const icon = await fetch(BASE + '/icon-192.png');
  ok('icon served', icon.status === 200);

  // pair with clientIds; matched carries resume data
  const a = client(), b = client();
  await Promise.all([a.open, b.open]);
  await Promise.all([a.waitFor('hello'), b.waitFor('hello')]);
  a.send({ type: 'join', lang: 'zh', adult: true, clientId: 'clientA-0001', profile: { nickname: 'A', age: '25' } });
  b.send({ type: 'join', lang: 'zh', adult: true, clientId: 'clientB-0001', profile: { nickname: 'B', age: '30' } });
  const ma = await a.waitFor('matched'), mb = await b.waitFor('matched');
  ok('matched has roomId+token', !!ma.roomId && !!ma.resumeToken && ma.roomId === mb.roomId);
  ok('media enabled for adults', ma.mediaDisabled === false);

  // msg id + quote reply (server supplies quoted text)
  a.send({ type: 'msg', id: 'msg-aaa1', text: '布丁好吃吗' });
  const rb1 = await b.waitFor('msg');
  ok('msg carries id', rb1.id === 'msg-aaa1');
  b.send({ type: 'msg', id: 'msg-bbb1', text: '好吃！', replyToId: 'msg-aaa1' });
  const ra1 = await a.waitForPred(m => m.type === 'msg' && m.id === 'msg-bbb1', 'reply msg');
  ok('reply quotes original', ra1.replyTo && ra1.replyTo.id === 'msg-aaa1' && ra1.replyTo.text === '布丁好吃吗');
  ok('reply me-flag for recipient', ra1.replyTo.me === true); // a wrote the quoted msg
  b.send({ type: 'msg', id: 'msg-bbb2', text: '伪造引用测试', replyToId: 'no-such-id' });
  const ra2 = await a.waitForPred(m => m.type === 'msg' && m.id === 'msg-bbb2', 'forged reply msg');
  ok('unknown reply id dropped', ra2.replyTo === null);

  // reactions: toggle on/off, mine flags, whitelist
  b.send({ type: 'react', msgId: 'msg-aaa1', emoji: '👍' });
  const reactB = await b.waitForPred(m => m.type === 'react', 'react actor');
  const reactA = await a.waitForPred(m => m.type === 'react', 'react partner');
  ok('react on count1', reactB.count === 1 && reactB.on === true);
  ok('react mine flags', reactB.mine === true && reactA.mine === false);
  b.send({ type: 'react', msgId: 'msg-aaa1', emoji: '👍' });
  const reactOff = await b.waitForPred(m => m.type === 'react' && m.count === 0, 'react off');
  ok('react toggle off', reactOff.on === false);
  b.send({ type: 'react', msgId: 'msg-aaa1', emoji: '❤️' });
  await b.waitForPred(m => m.type === 'react' && m.emoji === '❤️', 'react heart');
  b.send({ type: 'react', msgId: 'msg-aaa1', emoji: '💣' });
  await sleep(400);
  ok('non-whitelist emoji ignored', !b.msgs.some(m => m.type === 'react' && m.emoji === '💣'));

  // same-tab resume: a drops, b is told, a returns with token and gets history
  a.ws.close();
  await b.waitFor('partner_reconnecting');
  ok('partner told reconnecting', true);
  const a2 = client(); await a2.open; await a2.waitFor('hello');
  a2.send({ type: 'resume', clientId: 'clientA-0001', roomId: ma.roomId, resumeToken: 'wrong-token' });
  await a2.waitFor('resume_failed');
  ok('wrong resume token rejected', true);
  a2.send({ type: 'resume', clientId: 'clientA-0001', roomId: ma.roomId, resumeToken: ma.resumeToken });
  const resumed = await a2.waitFor('resumed');
  ok('resumed with partner present', resumed.partnerPresent === true && resumed.partner.nickname === 'B');
  ok('history restored', resumed.history.some(h => h.id === 'msg-aaa1' && h.me === true) && resumed.history.some(h => h.id === 'msg-bbb1' && h.me === false));
  const histA = resumed.history.find(h => h.id === 'msg-aaa1');
  ok('reactions restored in history', histA.reactions['❤️'] === 1);
  await b.waitFor('partner_back');
  ok('partner told back', true);
  a2.send({ type: 'msg', id: 'msg-aaa2', text: '我回来了' });
  const rb2 = await b.waitForPred(m => m.type === 'msg' && m.id === 'msg-aaa2', 'post-resume msg');
  ok('chat works after resume', rb2.text === '我回来了');
  a2.send({ type: 'leave' });
  await b.waitFor('ended');
  ok('leave after resume ends partner', true);
  a2.ws.close(); b.ws.close();
  await sleep(300);

  // minor stated age disables media + server blocks call-req relay
  const m1 = client(), m2 = client();
  await Promise.all([m1.open, m2.open]);
  await Promise.all([m1.waitFor('hello'), m2.waitFor('hello')]);
  m1.send({ type: 'join', lang: 'en', adult: true, clientId: 'clientM-0001', profile: { nickname: 'M', age: '16' } });
  m2.send({ type: 'join', lang: 'en', adult: true, clientId: 'clientM-0002', profile: { nickname: 'N', age: '25' } });
  const mm = await m1.waitFor('matched');
  ok('minor age sets mediaDisabled', mm.mediaDisabled === true);
  m1.send({ type: 'rtc', data: { kind: 'call-req', mode: 'voice' } });
  await sleep(500);
  ok('call-req blocked when media disabled', !m2.msgs.some(m => m.type === 'rtc'));
  m1.send({ type: 'rtc', data: { kind: 'ice', candidate: { candidate: 'x' } } });
  const ice = await m2.waitForPred(m => m.type === 'rtc' && m.data.kind === 'ice', 'ice relay');
  ok('non-call rtc still relayed', !!ice);
  m1.ws.close(); m2.ws.close();
  await sleep(300);

  // staged waiting: stage 2 arrives before cross-lang match
  const s1 = client(), s2 = client();
  await Promise.all([s1.open, s2.open]);
  await Promise.all([s1.waitFor('hello'), s2.waitFor('hello')]);
  s1.send({ type: 'join', lang: 'ja', adult: true, profile: { nickname: 'J' } });
  s2.send({ type: 'join', lang: 'ko', adult: true, profile: { nickname: 'K' } });
  const stage2 = await s1.waitForPred(m => m.type === 'waiting' && m.stage === 2, 'stage2', 30000);
  ok('stage2 waiting sent', !!stage2);
  const sm = await s1.waitFor('matched', 15000);
  ok('cross-lang matched after stage2', sm.crossLang === true);
  s1.ws.close(); s2.ws.close();
  await sleep(300);

  // frequent-next restriction: 15 skips in 10 min pauses matching (per IP)
  const x = client(); await x.open; await x.waitFor('hello');
  x.send({ type: 'join', lang: 'en', adult: true, clientId: 'clientX-0001', profile: { nickname: 'X' } });
  let restricted = null;
  for (let i = 0; i < 16 && !restricted; i++) {
    const p = client(); await p.open; await p.waitFor('hello');
    p.send({ type: 'join', lang: 'en', adult: true, profile: { nickname: 'P' + i } });
    await x.waitForPred(m => m.type === 'matched', 'x matched ' + i, 9000).catch(() => null);
    x.msgs = x.msgs.filter(m => m.type !== 'matched');
    x.send({ type: 'next' });
    restricted = await x.waitForPred(m => m.type === 'warn' && m.code === 'next_restricted', 'restricted', 2500).catch(() => null);
    p.ws.close();
    await sleep(150);
  }
  ok('frequent next restricted', !!restricted && restricted.until > Date.now());
  x.ws.close();

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERROR', e.message); process.exit(1); });
