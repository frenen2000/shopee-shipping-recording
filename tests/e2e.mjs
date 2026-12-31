// 端對端測試：模擬相機＋模擬 OneDrive。需要 Playwright（npm i -D playwright，或全域安裝）。
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import assert from 'node:assert/strict';
import QR from 'qrcode';

const require = createRequire(import.meta.url);
let pw;
try { pw = require('playwright'); } catch { pw = require(join(execSync('npm root -g').toString().trim(), 'playwright')); }

const OUT = 'tests/.tmp';
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.png': 'image/png', '.webmanifest': 'application/json' };
const server = createServer((q, s) => {
  const path = '.' + new URL(q.url, 'http://x').pathname.replace(/\/$/, '/index.html');
  if (!existsSync(path)) return s.writeHead(404).end();
  s.writeHead(200, { 'Content-Type': types[extname(path)] ?? 'text/plain' }).end(readFileSync(path));
}).listen(0);
const URL0 = `http://localhost:${server.address().port}/`;

const A = 'TW111111111111A', B = 'TW222222222222B', C = 'TW333333333333C', D = 'TW444444444444D';
const qr = {};
for (const c of [A, B, C, D]) qr[c] = await QR.toDataURL(c, { width: 300, margin: 3 });

// ---- 模擬 OneDrive ----
const drive = { files: new Map(), sessions: new Map(), deleted: [], down: false, loseFinal: false, puts: 0, old: null };
const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body ?? {}) });
async function onedrive(route) {
  const q = route.request(), m = q.method(), u = decodeURIComponent(q.url());
  if (m === 'OPTIONS') return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*, Authorization, Content-Type, Content-Range', 'Access-Control-Allow-Methods': '*' } });
  if (drive.down) return route.abort('internetdisconnected');
  if (u.includes('sharepoint.com')) {
    assert.ok(!q.headers().authorization, '上傳網址不可帶權杖');
    const s = drive.sessions.get(u);
    if (!s) return json(route, 404);
    if (m === 'GET') return json(route, 200, { nextExpectedRanges: [`${s.data.length}-`] });
    const [, a, b, t] = q.headers()['content-range'].match(/bytes (\d+)-(\d+)\/(\d+)/).map(Number);
    const body = q.postDataBuffer();
    assert.equal(a, s.data.length); assert.equal(body.length, b - a + 1);
    if (b + 1 < t) assert.equal(body.length % (320 * 1024), 0);
    drive.puts++;
    s.data = Buffer.concat([s.data, body]);
    if (s.data.length < t) return json(route, 202, { nextExpectedRanges: [`${s.data.length}-`] });
    drive.files.set(s.path, s.data); drive.sessions.delete(u);
    if (drive.loseFinal) { drive.loseFinal = false; return route.abort('connectionreset'); }
    return json(route, 201, { id: 'x', size: t });
  }
  const up = u.match(/root:\/(.+):\/createUploadSession/);
  if (up) {
    const url = `https://t-my.sharepoint.com/up/${drive.sessions.size}-${Math.random()}`;
    drive.sessions.set(url, { path: up[1], data: Buffer.alloc(0) });
    return json(route, 200, { uploadUrl: url });
  }
  if (m === 'DELETE') { drive.deleted.push(u.split('/').pop()); return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*' } }); }
  if (m === 'POST') return json(route, 409);
  if (u.includes('/出貨:/children')) return json(route, 200, { value: [
    { id: 'old', name: '2026-01-01', folder: { childCount: 3 } }, { id: 'odd', name: '重要', folder: { childCount: 1 } }, { id: 'new', name: '2099-01-01', folder: { childCount: 1 } }] });
  if (u.includes('/items/old/children')) return json(route, 200, { value: [
    { id: 'del1', name: '出貨_20260101-101010_TW1.mp4', file: {} }, { id: 'keep1', name: '備註.docx', file: {} }, { id: 'keep2', name: '退貨_20260101-101010_TW1.mp4', file: {} }] });
  const item = u.match(/root:\/(.+):$/);
  if (item && drive.files.has(item[1])) return json(route, 200, { size: drive.files.get(item[1]).length });
  return json(route, 404);
}

const browser = await pw.chromium.launch();
const context = await browser.newContext({ viewport: { width: 896, height: 414 }, serviceWorkers: 'block' });
await context.route(/graph\.microsoft\.com|sharepoint\.com/, onedrive);
await context.route('**/vendor/msal-browser.min.js', (r) => r.fulfill({ contentType: 'text/javascript', body: `
  const acc = { username: 'packing@example.com' };
  window.msal = { CacheLookupPolicy: {}, InteractionRequiredAuthError: class extends Error {}, PublicClientApplication: class {
    async initialize() {} async handleRedirectPromise() { return null } getActiveAccount() { return acc } getAllAccounts() { return [acc] }
    setActiveAccount() {} async acquireTokenSilent() { return { accessToken: 't' } } } };` }));
await context.route('**/config.js', async (r) => {
  if (r.request().method() === 'HEAD') return r.fulfill({ status: 200, headers: { Date: new Date().toUTCString() } });
  r.fulfill({ contentType: 'text/javascript', body: readFileSync('config.js', 'utf8')
    .replace(/clientId: '.*?'/, "clientId: 'c'").replace(/tenantId: '.*?'/, "tenantId: 't'").replace('guardMs: 10_000', 'guardMs: 4000') });
});
await context.addInitScript((codes) => {
  window.show = [];
  navigator.mediaDevices.getUserMedia = async () => {
    const c = Object.assign(document.createElement('canvas'), { width: 1920, height: 1080 });
    const x = c.getContext('2d');
    const img = Object.fromEntries(Object.entries(codes).map(([k, v]) => [k, Object.assign(new Image(), { src: v })]));
    setInterval(() => {
      x.fillStyle = '#8a7f72'; x.fillRect(0, 0, 1920, 1080);
      x.fillStyle = `hsl(${Date.now() / 20 % 360} 60% 50%)`; x.fillRect(200 + Date.now() / 5 % 500, 500, 160, 160);
      window.show.forEach((k, i) => x.drawImage(img[k], 1180 + i * 320, 200));
    }, 40);
    return c.captureStream(30);
  };
}, qr);

const errors = [];
const watch = (p) => p.on('pageerror', (e) => errors.push(e.message)) && p.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
let page = await context.newPage(); watch(page);
const show = (...codes) => page.evaluate((c) => { window.show = c; }, codes);
const headline = (re, timeout = 8000) => page.waitForFunction((s) => new RegExp(s).test(document.querySelector('#headline').textContent), re, { timeout });
const text = (id) => page.textContent(id);
const sleep = (ms) => page.waitForTimeout(ms);
const uploaded = () => page.waitForFunction(() => document.querySelector('#queue').textContent === '已全部上傳', null, { timeout: 40000 });
const names = () => [...drive.files.keys()].map((k) => k.split('/').pop());
const has = (re) => names().filter((n) => re.test(n));
const step = (s) => console.log('✓', s);

await page.goto(URL0);
await page.waitForSelector('#begin:not([disabled])');
await page.screenshot({ path: `${OUT}/1-welcome.png` });
await page.click('#begin');
await headline('請掃描出貨');
await sleep(800);
assert.deepEqual(drive.deleted, ['del1']); step('每日清理只刪到期的出貨影片');
await page.screenshot({ path: `${OUT}/2-ready.png` });

await show(A, B); await sleep(2000);
assert.match(await text('#headline'), /請掃描/); step('框內兩張單不觸發');
await show(A); await headline(`錄影中.*${A}`); step('停留後自動開始');
await show(B); await sleep(1800);
assert.match(await text('#headline'), new RegExp(A)); step('保護時間內不換件');
await show(A); await sleep(2500);
await page.screenshot({ path: `${OUT}/3-recording.png` });
assert.match(await text('#headline'), new RegExp(A)); step('同一張單再入鏡不換件');
await show(B); await headline(`錄影中.*${B}`); step('掃到下一張自動換件');
await show(A); await sleep(6000);
assert.match(await text('#headline'), new RegExp(B)); step('已包好的包裹入鏡不會切斷影片');
await show(); await page.click('#stop'); await uploaded();
assert.equal(has(new RegExp(`^出貨_\\d{8}-\\d{6}_${A}\\.`)).length, 1);
assert.equal(has(new RegExp(`^出貨_\\d{8}-\\d{6}_${B}\\.`)).length, 1); step('兩支影片都已上傳');
for (const [k, v] of drive.files) writeFileSync(`${OUT}/${k.split('/').pop()}`, v);

await show(A); await page.waitForSelector('#again:not([hidden])'); await page.click('#again'); await headline(`錄影中.*${A}`);
await sleep(1500); await page.click('#stop'); await show(); await uploaded();
assert.equal(has(new RegExp(A)).length, 2); step('重錄保留兩支');

drive.down = true;
await page.click('#mode-return'); await show(C); await headline(`錄影中.*${C}`);
await page.click('#original'); await page.fill('#entry-code', A.toLowerCase()); await page.click('#entry-ok');
await show(D); await sleep(6000);
assert.match(await text('#headline'), new RegExp(C)); assert.ok(await page.isVisible('#again')); step('退貨錄影中掃到別張單不自動切斷');
await page.screenshot({ path: `${OUT}/4-return.png` });
assert.ok(await page.evaluate(() => document.querySelector('#stage').getBoundingClientRect().height <= document.querySelector('main').clientHeight + 1)); step('按鈕變多時預覽不被切掉');
await show(); await page.click('#stop'); await sleep(1500);
assert.match(await text('#queue'), /還有 1 支/); step('斷網時保留在手機');
drive.down = false; drive.loseFinal = true;
await page.evaluate(() => dispatchEvent(new Event('online'))); await uploaded();
assert.equal(has(new RegExp(`^退貨_.*${C}_原${A}\\.`)).length, 1); step('恢復後續傳；最後回應遺失也不會重複上傳');

await page.click('#mode-ship'); await show(D); await headline(`錄影中.*${D}`); await sleep(5000);
await page.close({ runBeforeUnload: false });
page = await context.newPage(); watch(page); await page.goto(URL0);
await page.waitForSelector('#banner:not([hidden])');
assert.match(await text('#banner-text'), /中斷/); await uploaded();
assert.equal(has(new RegExp(`${D}_中斷\\.`)).length, 1); step('App 意外關閉後救回已錄部分並標記中斷');
const left = await page.evaluate(() => new Promise((ok) => { indexedDB.open('shipping-recorder').onsuccess = (e) => {
  e.target.result.transaction('chunks').objectStore('chunks').count().onsuccess = (r) => ok(r.target.result); }; }));
assert.equal(left, 0); step('上傳後手機不留影片');
await page.setViewportSize({ width: 414, height: 896 });
await page.click('#queue'); await page.screenshot({ path: `${OUT}/5-list.png` });

const unexpected = errors.filter((e) => !/net::ERR|Failed to load resource|CORS policy/.test(e));
assert.deepEqual(unexpected, []);

// 真正的 MSAL 元件：確認用到的介面存在、CSP 不會擋住
const plain = await browser.newContext(); const p2 = await plain.newPage(); const bad = [];
p2.on('pageerror', (e) => bad.push(e.message)); p2.on('console', (m) => m.type() === 'error' && bad.push(m.text()));
await p2.goto(URL0); await p2.waitForSelector('#begin:not([disabled])');
const api = await p2.evaluate(async () => {
  const c = new msal.PublicClientApplication({ auth: { clientId: '00000000-0000-0000-0000-000000000001', authority: 'https://login.microsoftonline.com/00000000-0000-0000-0000-000000000002' }, cache: { cacheLocation: 'localStorage' } });
  await c.initialize(); await c.handleRedirectPromise();
  return [msal.CacheLookupPolicy.RefreshToken, msal.CacheLookupPolicy.AccessTokenAndRefreshToken, typeof msal.InteractionRequiredAuthError, c.getAllAccounts().length, typeof c.loginRedirect];
});
assert.ok(api[0] != null && api[1] != null); assert.deepEqual(api.slice(2), ['function', 0, 'function']); step('MSAL 介面相容');
await p2.waitForFunction(() => navigator.serviceWorker.controller); await plain.setOffline(true); server.closeAllConnections();
await p2.reload(); await p2.waitForSelector('#begin:not([disabled])'); step('斷網時仍可開啟 App');
assert.deepEqual(bad.filter((e) => !/net::ERR|Failed to load resource/.test(e)), []);
await browser.close(); server.close();
console.log('全部通過');
