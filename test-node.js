'use strict';
/* Integration test: spawns server.js, drives ws clients through
 * match / chat / typing / filter / report / next / cross-lang / admin. */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = 3100;
const BASE = `http://localhost:${PORT}`;
const results = [];
function check(name, ok, extra) {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
}
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }
function get(p, headers) {
  return new Promise((resolve, reject) => {
    http.get(BASE + p, { headers: headers || {} }, (res) => { let d = ''; res.on('data', (c) => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d })); }).on('error', reject);
  });
}
function client(name) {
  const ws = new WebSocket(`ws://localhost:${PORT}`);
  const c = { name, ws, inbox: [], waiters: [] };
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    c.inbox.push(m);
    c.waiters = c.waiters.filter((w) => { if (w.pred(m)) { w.resolve(m); return false; } return true; });
  });
  c.waitFor = (pred, timeout = 6000) => new Promise((resolve, reject) => {
    const hit = c.inbox.find(pred);
    if (hit) return resolve(hit);
    const w = { pred, resolve };
    c.waiters.push(w);
    setTimeout(() => reject(new Error(name + ' timeout waiting')), timeout);
  });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.opened = new Promise((r) => ws.on('open', r));
  return c;
}
const isType = (t) => (m) => m.type === t;

async function main() {
  const reportsFile = path.join(__dirname, 'reports.jsonl');
  const before = fs.existsSync(reportsFile) ? fs.readFileSync(reportsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;

  const server = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(PORT), ADMIN_TOKEN: 'testtoken', CROSS_LANG_MS: '2000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => serverLog += d);
  server.stderr.on('data', (d) => serverLog += d);
  await wait(900);

  try {
    const hz = await get('/healthz');
    check('healthz returns ok', hz.status === 200 && hz.body === 'ok');

    const home = await get('/');
    check('homepage serves', home.status === 200 && home.body.includes('SomeoneChat'));

    // --- same-language pair (zh) ---
    const a = client('A-zh'); const b = client('B-zh');
    await Promise.all([a.opened, b.opened]);
    a.send({ type: 'join', adult: true, lang: 'zh', profile: { nickname: '小花', age: '20多岁', gender: 'female' } });
    await a.waitFor(isType('waiting'));
    check('A enters waiting queue', true);
    b.send({ type: 'join', adult: true, lang: 'zh', profile: { nickname: '阿木', age: '', gender: 'male' } });
    const ma = await a.waitFor(isType('matched'));
    const mb = await b.waitFor(isType('matched'));
    check('same-language pair matched', ma.partner.nickname === '阿木' && mb.partner.nickname === '小花' && ma.crossLang === false);

    const online = await a.waitFor((m) => m.type === 'online' && m.count >= 2).catch(() => null);
    check('online count broadcast', !!online, online && ('count=' + online.count));

    a.send({ type: 'msg', text: '你好呀，今天过得怎么样？' });
    const got = await b.waitFor((m) => m.type === 'msg');
    check('message relayed A->B', got.text.includes('你好呀'));

    b.send({ type: 'typing' });
    await a.waitFor(isType('typing'));
    check('typing indicator relayed', true);

    // contact filter
    const bInboxBefore = b.inbox.filter((m) => m.type === 'msg').length;
    a.send({ type: 'msg', text: '加我微信 abc12345 聊' });
    await a.waitFor((m) => m.type === 'warn' && m.code === 'contact_blocked');
    await wait(400);
    const bInboxAfter = b.inbox.filter((m) => m.type === 'msg').length;
    check('contact info blocked + sender warned', bInboxAfter === bInboxBefore);

    // report ends chat + writes report
    b.send({ type: 'report' });
    const endA = await a.waitFor((m) => m.type === 'ended');
    const endB = await b.waitFor((m) => m.type === 'ended');
    check('report ends chat for both', endB.reason === 'reported' && endA.reason === 'partner_left');
    await wait(200);
    const after = fs.readFileSync(reportsFile, 'utf8').trim().split('\n').filter(Boolean).length;
    check('report written to reports.jsonl', after === before + 1);

    const adm = await get('/admin/reports', { 'x-admin-token': 'testtoken' });
    const admJson = JSON.parse(adm.body);
    check('admin reports endpoint', adm.status === 200 && admJson.reports.length >= 1 && admJson.reports[admJson.reports.length - 1].last20.length >= 1);
    const admBad = await get('/admin/reports', { 'x-admin-token': 'wrong' });
    check('admin rejects bad token', admBad.status === 401);
    a.ws.close(); b.ws.close(); await wait(300); // free per-IP slots (max 3/IP)

    // --- next / requeue ---
    const c1 = client('C-zh'); const c2 = client('D-zh'); const c3 = client('E-zh');
    await Promise.all([c1.opened, c2.opened, c3.opened]);
    c1.send({ type: 'join', adult: true, lang: 'zh', profile: { nickname: 'C' } });
    c2.send({ type: 'join', adult: true, lang: 'zh', profile: { nickname: 'D' } });
    await c1.waitFor(isType('matched'));
    check('second pair matched', true);
    c3.send({ type: 'join', adult: true, lang: 'zh', profile: { nickname: 'E' } });
    await c3.waitFor(isType('waiting'));
    c1.send({ type: 'next' });
    const c1m2 = await c1.waitFor((m) => m.type === 'matched' && m.partner.nickname === 'E');
    const c2end = await c2.waitFor((m) => m.type === 'ended' && m.reason === 'partner_left');
    check('next requeues and rematches; old partner notified', !!c1m2 && !!c2end);
    c1.ws.close(); c2.ws.close(); c3.ws.close(); await wait(300);

    // --- cross-language after timeout (CROSS_LANG_MS=2000) ---
    const e1 = client('F-en'); const j1 = client('G-ja');
    await Promise.all([e1.opened, j1.opened]);
    e1.send({ type: 'join', adult: true, lang: 'en', profile: { nickname: 'Emma' } });
    j1.send({ type: 'join', adult: true, lang: 'ja', profile: { nickname: 'はなこ' } });
    const xm = await e1.waitFor((m) => m.type === 'matched', 8000);
    check('cross-language match after wait', xm.crossLang === true && xm.partnerLang === 'ja');

    // --- adult gate ---
    const k1 = client('H-ko');
    await k1.opened;
    k1.send({ type: 'join', adult: false, lang: 'ko', profile: {} });
    const gate = await k1.waitFor((m) => m.type === 'error' && m.code === 'adult_required');
    check('18+ gate enforced server-side', !!gate);

    // --- admin ban ---
    const banRes = await new Promise((resolve) => {
      const req = http.request(BASE + '/admin/ban', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': 'testtoken' } }, (res) => { let d = ''; res.on('data', (c) => d += c); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
      req.end(JSON.stringify({ ip: '203.0.113.99', hours: 24 }));
    });
    check('admin ban endpoint', banRes.status === 200 && JSON.parse(banRes.body).ok === true);

    [a, b, c1, c2, c3, e1, j1, k1].forEach((c) => { try { c.ws.close(); } catch (e) {} });
  } catch (e) {
    check('test run completed without exception', false, e.message);
    console.log('--- server log ---\n' + serverLog);
  } finally {
    server.kill();
  }

  const failed = results.filter((r) => !r[1]).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
main();
