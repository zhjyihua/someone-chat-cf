'use strict';
const WebSocket = require('ws');
const BASE = process.env.BASE || 'http://localhost:8787';
const WSURL = BASE.replace('http', 'ws');
// Admin token comes from the environment (locally: the .dev.vars value,
// exported by the test runner) — never hard-code a real token here.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const adminHeaders = { 'x-admin-token': ADMIN_TOKEN };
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
  c.waitFor = (type, timeout = 8000) => new Promise((resolve, reject) => {
    const found = c.msgs.find(m => m.type === type);
    if (found) return resolve(found);
    const t = setTimeout(() => reject(new Error('timeout waiting ' + type + ' got ' + c.msgs.map(m => m.type).join(','))), timeout);
    c.waiters.push((m) => { if (m.type === type) { clearTimeout(t); resolve(m); return true; } return false; });
  });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.open = new Promise(r => ws.on('open', r));
  return c;
}

(async () => {
  // healthz + homepage
  const hz = await (await fetch(BASE + '/healthz')).text();
  ok('healthz', hz === 'ok');
  const home = await (await fetch(BASE + '/')).text();
  ok('homepage has SomeoneChat', home.includes('SomeoneChat'));

  // adult gate
  const g = client(); await g.open; await g.waitFor('hello');
  g.send({ type: 'join', lang: 'en', adult: false, profile: {} });
  const ge = await g.waitFor('error');
  ok('adult gate blocks', ge.code === 'adult_required');
  g.ws.close();

  // same-language match + relay + typing + contact block
  const a = client(), b = client();
  await Promise.all([a.open, b.open]);
  await Promise.all([a.waitFor('hello'), b.waitFor('hello')]);
  a.send({ type: 'join', lang: 'zh', adult: true, profile: { nickname: 'A' } });
  const wa = await a.waitFor('waiting').catch(() => null);
  ok('first waits', !!wa);
  b.send({ type: 'join', lang: 'zh', adult: true, profile: { nickname: 'B' } });
  const ma = await a.waitFor('matched'), mb = await b.waitFor('matched');
  ok('same-lang matched', ma.partner.nickname === 'B' && mb.partner.nickname === 'A' && ma.crossLang === false);
  await sleep(300);
  const onlineMsgs = a.msgs.filter(m => m.type === 'online');
  ok('online count >=2', onlineMsgs.length > 0 && onlineMsgs[onlineMsgs.length - 1].count >= 2);
  a.send({ type: 'msg', text: '你好 hello' });
  const rb = await b.waitFor('msg');
  ok('relay', rb.text === '你好 hello');
  a.send({ type: 'typing' });
  await b.waitFor('typing'); ok('typing relay', true);
  a.send({ type: 'msg', text: '加我微信 abc' });
  const warn = await a.waitFor('warn');
  ok('contact blocked', warn.code === 'contact_blocked');
  await sleep(300);
  ok('contact not relayed', !b.msgs.some(m => m.type === 'msg' && m.text.includes('微信')));

  // report ends both + admin sees it
  a.send({ type: 'report' });
  const ea = await a.waitFor('ended'), eb = await b.waitFor('ended');
  ok('report ends reporter', ea.reason === 'reported');
  ok('report ends partner', eb.reason === 'partner_left');
  const rep = await (await fetch(BASE + '/admin/reports', { headers: adminHeaders })).json();
  ok('admin reports has entry with history', rep.reports.length >= 1 && rep.reports[rep.reports.length - 1].last20.some(m => m.text === '你好 hello'));
  const bad = await fetch(BASE + '/admin/reports', { headers: { 'x-admin-token': 'wrong' } });
  ok('admin bad token 401', bad.status === 401);
  const queryTok = await fetch(BASE + '/admin/reports?token=' + ADMIN_TOKEN);
  ok('admin query token rejected', queryTok.status === 401);
  const repRes = await fetch(BASE + '/admin/reports', { headers: adminHeaders });
  ok('admin response no-store', (repRes.headers.get('cache-control') || '').includes('no-store'));

  // report mutual block: the reported pair must NOT rematch, but either side
  // can still match a third person; next then ends that chat.
  const matchedCount = (c) => c.msgs.filter(m => m.type === 'matched').length;
  const aMatchedBefore = matchedCount(a), bMatchedBefore = matchedCount(b);
  a.send({ type: 'join', lang: 'en', adult: true, profile: { nickname: 'A2' } });
  b.send({ type: 'join', lang: 'en', adult: true, profile: { nickname: 'B2' } });
  await sleep(1500);
  ok('reported pair not rematched', matchedCount(a) === aMatchedBefore && matchedCount(b) === bMatchedBefore);
  const c3 = client(); await c3.open; await c3.waitFor('hello');
  c3.send({ type: 'join', lang: 'en', adult: true, profile: { nickname: 'C3' } });
  let host = null;
  for (let i = 0; i < 40 && !host; i++) {
    if (matchedCount(a) > aMatchedBefore) host = a;
    else if (matchedCount(b) > bMatchedBefore) host = b;
    else await sleep(200);
  }
  ok('third party can match after report block', !!host);
  host.send({ type: 'next' });
  const eb2 = await c3.waitFor('ended');
  ok('next ends partner', eb2.reason === 'partner_left');
  a.ws.close(); b.ws.close(); c3.ws.close();
  await sleep(300);

  // cross-language after 20s
  const c1 = client(), c2 = client();
  await Promise.all([c1.open, c2.open]);
  await Promise.all([c1.waitFor('hello'), c2.waitFor('hello')]);
  c1.send({ type: 'join', lang: 'ja', adult: true, profile: { nickname: 'J' } });
  c2.send({ type: 'join', lang: 'ko', adult: true, profile: { nickname: 'K' } });
  const mc = await c1.waitFor('matched', 30000);
  ok('cross-lang matched', mc.crossLang === true && mc.partnerLang === 'ko');
  c1.ws.close(); c2.ws.close();

  // admin ban blocks reconnect (same IP = localhost)
  // wrangler dev registers clients as ::1
  const banRes = await fetch(BASE + '/admin/ban', { method: 'POST', headers: { ...adminHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ ip: '::1', hours: 1 }) });
  const banJson = await banRes.json();
  ok('admin ban ok', banJson.ok === true);
  const d = client();
  const dm = await d.waitFor('banned', 5000).catch(() => null);
  ok('banned ip rejected', !!dm);
  d.ws.close();

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERROR', e.message); process.exit(1); });
