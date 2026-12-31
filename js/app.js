import { config } from '../config.js';
import { MODES, Dwell, clipPath, isLabel, normalizeCode, stamp, watermark } from './core.js';
import * as db from './db.js';
import * as od from './graph.js';

const $ = (id) => document.getElementById(id);
const MB = 1024 * 1024;
const MIN_FREE = 400 * MB; // 約 10 分鐘的影片
const LOW_FREE = 1500 * MB;

const video = $('camera');
const view = $('view');
const ctx = view.getContext('2d', { alpha: false });
const dwell = new Dwell(config.dwellMs);

let mode = 'ship';
let stream = null;
let session = null; // 正在錄的那一支
let clips = []; // 最近的影片（含已上傳的紀錄）
let free = Infinity;
let lastFrame = 0;
let wakeLock = null;
let audio = null;
let uploading = null;
let uploadError = '';
let clockWrong = false;
let candidate = null; // 今天已錄過、可手動重錄的單號
let notice = null; // 需要人注意的警告，不會自動消失
let dialogAction = null;

// ---------- 提示音與畫面 ----------

function beep(freq, times = 1, length = 0.14) {
  if (!audio) return;
  audio.resume().catch(() => {});
  for (let i = 0; i < times; i++) {
    const at = audio.currentTime + i * (length + 0.08);
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.5, at);
    gain.gain.exponentialRampToValueAtTime(0.001, at + length);
    osc.connect(gain).connect(audio.destination);
    osc.start(at);
    osc.stop(at + length);
  }
}

function flash() {
  document.body.classList.add('flash');
  setTimeout(() => document.body.classList.remove('flash'), 160);
}

function alarm(text) {
  notice = text;
  beep(330, 4, 0.25);
  render();
}

let hint = '';
function setHint(text) {
  if (hint === text) return;
  hint = text;
  render();
}

const clock = (ms) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

let leaving = false;
function login() {
  if (session) return;
  leaving = true;
  od.login().catch((e) => { leaving = false; alarm(`無法登入：${e.message}`); });
}

const pending = () => clips.filter((c) => c.status !== 'done');

function render() {
  const now = Date.now();
  document.body.dataset.mode = mode;
  document.body.dataset.state = session ? 'recording' : stream ? 'ready' : 'off';
  for (const m of ['ship', 'return']) {
    $(`mode-${m}`).setAttribute('aria-pressed', String(m === mode));
    $(`mode-${m}`).disabled = !!session;
  }

  const waiting = pending().length;
  const q = $('queue');
  q.textContent = waiting ? `還有 ${waiting} 支未上傳${uploading?.progress ? ` ${Math.round(uploading.progress * 100)}%` : ''}` : '已全部上傳';
  q.dataset.level = waiting ? 'busy' : 'ok';

  $('welcome').hidden = !!stream;
  const who = od.account()?.username;
  const whoText = !od.configured() ? '尚未設定 OneDrive，影片只會存在這支手機' : who ? `OneDrive：${who}` : '尚未登入 OneDrive';
  $('account').textContent = $('list-account').textContent = whoText;
  $('login').hidden = !od.configured() || !!who;
  $('list-login').hidden = !od.configured();
  $('list-login').disabled = !!session;
  $('list-login').textContent = who ? '重新登入' : '登入 OneDrive';

  if (session) {
    const elapsed = now - session.clip.startedAt;
    $('headline').textContent = `錄影中 ${clock(elapsed)}　${session.clip.code}`;
    $('hint').textContent = elapsed > config.remindMs ? '已超過 10 分鐘，包好了請按「結束」'
      : hint || (elapsed < 3000 ? '寄件單請再停留一下' : '下一張單放進框內即可換件');
  } else if (stream) {
    $('headline').textContent = `請掃描${MODES[mode]}寄件單`;
    $('hint').textContent = hint || '把寄件單放進框內，停留 1 秒';
  } else {
    $('headline').textContent = '尚未開始';
    $('hint').textContent = '';
  }
  $('manual').hidden = !stream;
  $('manual').disabled = !!session && now - session.clip.startedAt < 1000;
  $('stop').hidden = !session;
  $('original').hidden = session?.clip.mode !== 'return';
  $('original').textContent = session?.clip.original ? `原 ${session.clip.original}` : '原寄件編號';
  $('again').hidden = !candidate;
  $('again').textContent = session ? '換成這張單' : '重錄這張';

  // 警告只顯示最重要的一則
  const needLogin = od.configured() && (!od.account() || uploadError === 'login');
  let text = '', action = null, danger = false;
  if (notice) [text, action, danger] = [notice, ['知道了', () => { notice = null; render(); }], true];
  else if (free < MIN_FREE) [text, danger] = ['手機空間不足，已停止錄新影片。請等影片上傳完成，或清理手機空間。', true];
  else if (clockWrong) [text, danger] = ['手機時間不正確，浮水印會是錯的。請到「設定」開啟自動設定時間。', true];
  else if (!od.configured()) text = '尚未設定 OneDrive，影片只會暫存在手機。';
  else if (needLogin && stream) [text, action] = ['OneDrive 需要重新登入，影片先存在手機。', session ? null : ['登入', login]];
  else if (uploadError && uploadError !== 'login') text = `上傳暫停，會自動重試：${uploadError}`;
  else if (free < LOW_FREE) text = '手機空間快滿了，請確認影片有持續上傳。';
  $('banner').hidden = !text;
  $('banner').classList.toggle('alarm', danger);
  $('banner-text').textContent = text;
  $('banner-action').hidden = !action;
  if (action) {
    $('banner-action').textContent = action[0];
    $('banner-action').onclick = action[1];
  }
}

function renderList() {
  const ul = $('clips');
  ul.replaceChildren(...[...clips].sort((a, b) => b.startedAt - a.startedAt).slice(0, 60).map((c) => {
    const li = document.createElement('li');
    const { date, time } = stamp(c.startedAt);
    const small = document.createElement('small');
    const state = { recording: '錄影中', queued: uploading?.id === c.id ? '上傳中' : '等待上傳', done: '已存到 OneDrive' }[c.status];
    small.textContent = `${MODES[c.mode]}　${date} ${time}　${state}`;
    li.append(c.code, small);
    if (c.interrupted) {
      const bad = document.createElement('small');
      bad.className = 'bad';
      bad.textContent = '錄影曾中斷，不是完整影片';
      li.append(bad);
    }
    return li;
  }));
  if (!clips.length) {
    const li = document.createElement('li');
    li.textContent = '還沒有影片';
    ul.append(li);
  }
}

async function refresh() {
  clips = await db.allClips();
  render();
  if ($('list').open) renderList();
}

// ---------- 相機與合成畫面 ----------

const vertical = () => view.height > view.width;
const scanArea = () => (vertical() ? { x: 0.18, y: 0.05, w: 0.64, h: 0.36 } : { x: 0.6, y: 0.06, w: 0.36, h: 0.64 });

function layout() {
  const box = document.querySelector('main').getBoundingClientRect();
  const scale = Math.min(box.width / view.width, box.height / view.height);
  $('stage').style.width = `${view.width * scale}px`;
  $('stage').style.height = `${view.height * scale}px`;
  const a = scanArea();
  Object.assign($('scanbox').style, { left: `${a.x * 100}%`, top: `${a.y * 100}%`, width: `${a.w * 100}%`, height: `${a.h * 100}%` });
}

function draw() {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw) return;
  // 錄影中轉動手機時尺寸不變，以黑邊補滿，避免影片壞掉
  if (!session && (view.width !== vw || view.height !== vh)) {
    view.width = vw;
    view.height = vh;
    layout();
  }
  const scale = Math.min(view.width / vw, view.height / vh);
  const w = vw * scale, h = vh * scale;
  if (w < view.width || h < view.height) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, view.width, view.height);
  }
  ctx.drawImage(video, (view.width - w) / 2, (view.height - h) / 2, w, h);
  if (session) {
    const size = Math.round(Math.min(view.width, view.height) / 27);
    const pad = Math.round(size * 0.5);
    const lines = watermark(session.clip, Date.now());
    ctx.font = `600 ${size}px -apple-system, "PingFang TC", "Noto Sans TC", sans-serif`;
    const width = Math.max(...lines.map((l) => ctx.measureText(l).width));
    const top = view.height - pad * 3 - size * 2.5;
    ctx.fillStyle = 'rgba(0,0,0,.62)';
    ctx.fillRect(pad, top, width + pad * 2, size * 2.5 + pad * 2);
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'top';
    lines.forEach((l, i) => ctx.fillText(l, pad * 2, top + pad + i * size * 1.3));
  }
  lastFrame = performance.now();
}

let loopId = 0;
function drawLoop() {
  const id = ++loopId;
  const next = () => (video.requestVideoFrameCallback ? video.requestVideoFrameCallback(step) : requestAnimationFrame(step));
  const step = () => {
    if (id !== loopId) return;
    draw();
    next();
  };
  next();
}

let starting = false;
async function openCamera() {
  if (starting) return;
  starting = true;
  try {
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    const s = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } },
    });
    const track = s.getVideoTracks()[0];
    track.onended = () => cameraLost();
    video.srcObject = s;
    await video.play();
    stream = s;
    lastFrame = performance.now();
    drawLoop();
    keepAwake();
  } catch (e) {
    notice = e.name === 'NotAllowedError' ? '沒有相機權限。請到 iPhone「設定」允許這個網站使用相機。' : `相機無法開啟：${e.message}`;
  } finally {
    starting = false;
    render();
    layout();
  }
}

async function keepAwake() {
  if (wakeLock && !wakeLock.released) return;
  wakeLock = await navigator.wakeLock?.request('screen').catch(() => null);
}

function cameraLost() {
  if (session) finish('interrupted');
  if (!document.hidden && !starting) openCamera();
}

// ---------- 錄影 ----------

const mimeType = ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1.42E01F', 'video/mp4', 'video/webm;codecs=vp8', 'video/webm']
  .find((t) => window.MediaRecorder?.isTypeSupported(t));

function start(code) {
  if (!stream || session) return;
  if (free < MIN_FREE) return beep(330, 3);
  const clip = {
    id: `${Date.now()}-${code}`, mode, code, original: '', startedAt: Date.now(),
    type: mimeType, status: 'recording', sizes: [], interrupted: false, uploadUrl: null,
  };
  const output = view.captureStream(30);
  let recorder;
  try {
    recorder = new MediaRecorder(output, { mimeType, videoBitsPerSecond: config.videoBitsPerSecond });
  } catch (e) {
    return alarm(`無法開始錄影：${e.message}`);
  }
  clip.type = recorder.mimeType || mimeType;
  const s = { clip, recorder, output, saved: db.addClip(clip), failed: false, reminded: false };
  // 每 2 秒寫入手機一次，App 意外關閉時最多損失最後幾秒
  recorder.ondataavailable = ({ data }) => {
    if (!data.size) return;
    s.saved = s.saved.then(async () => db.appendChunk(clip.id, await data.arrayBuffer()));
    s.saved.catch(() => {
      if (s.failed) return;
      s.failed = true;
      if (session === s) finish('storage');
    });
  };
  s.stopped = new Promise((ok) => { recorder.onstop = ok; });
  recorder.onerror = () => { if (session === s) finish('interrupted'); };
  try {
    session = s;
    draw(); // 第一格就帶有浮水印
    recorder.start(2000);
  } catch (e) {
    session = null;
    s.saved.then(() => db.removeClip(clip.id)).catch(() => {});
    return alarm(`無法開始錄影：${e.message}`);
  }
  clips.push(clip);
  candidate = null;
  hint = '';
  dwell.reset();
  beep(1320);
  flash();
  render();
}

async function finish(reason) {
  const s = session;
  if (!s) return;
  session = null;
  candidate = null;
  dwell.reset();
  hint = '';
  const bad = reason === 'interrupted' || reason === 'storage';
  if (reason === 'storage') alarm(`手機儲存失敗，${s.clip.code} 沒有錄完整，請清理空間後重錄。`);
  else if (bad) alarm(`${s.clip.code} 錄影中斷，請重錄這一件。`);
  else if (reason === 'timeout') alarm(`${s.clip.code} 已錄滿 20 分鐘，自動存檔。`);
  else beep(880, 2);
  render();
  if (s.recorder.state !== 'inactive') s.recorder.stop();
  // 錄影元件若已損毀可能不會回報停止，最多等 5 秒
  await Promise.race([s.stopped, new Promise((ok) => setTimeout(ok, 5000))]);
  s.output.getTracks().forEach((t) => t.stop());
  await s.saved.catch(() => { s.failed = true; });
  try {
    await seal(s.clip.id, { original: s.clip.original, interrupted: bad || s.failed });
    await refresh();
  } catch {
    alarm(`${s.clip.code} 存檔失敗，請清理手機空間、重新開啟 App，並重錄這一件。`);
  }
  upload();
}

// 錄影結束：有內容就排入上傳，沒內容就移除並警告。
async function seal(id, patch) {
  const clip = (await db.allClips()).find((c) => c.id === id);
  if (!clip) return alarm('有一支影片沒有存成功，請重錄剛才那一件。');
  if (!clip.sizes.length) {
    await db.removeClip(id);
    return alarm(`${clip.code} 沒有錄到畫面，請重錄。`);
  }
  await db.patchClip(id, { ...patch, status: 'queued' });
}

function switchTo(code) {
  if (free < MIN_FREE) return beep(330, 3); // 先不切換，讓目前這件錄完
  if (session) finish('next');
  start(code);
}

// ---------- 掃碼 ----------

const scanCanvas = document.createElement('canvas');
const scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });
let worker = null;
let decoding = false;

function startScanner() {
  if (worker) return;
  worker = new Worker('js/scanner-worker.js');
  worker.onmessage = ({ data }) => {
    if (data.fatal) return scannerFailed();
    if (data.ready) return;
    decoding = false;
    onCodes(data.codes.map(normalizeCode));
  };
  worker.onerror = scannerFailed;
  setInterval(scan, 140);
}

function scannerFailed() {
  notice = '掃碼功能載入失敗。請重新開啟 App，或先用「手動輸入」。';
  render();
}

function scan() {
  if (decoding || !stream || !video.videoWidth || document.hidden || document.querySelector('dialog[open]')) return;
  const vw = video.videoWidth, vh = video.videoHeight;
  const scale = Math.min(view.width / vw, view.height / vh);
  const a = scanArea();
  // 掃描框是畫面座標，換算回相機原始畫面
  const x = Math.max(0, (a.x * view.width - (view.width - vw * scale) / 2) / scale);
  const y = Math.max(0, (a.y * view.height - (view.height - vh * scale) / 2) / scale);
  const w = Math.round(Math.min(vw - x, (a.w * view.width) / scale));
  const h = Math.round(Math.min(vh - y, (a.h * view.height) / scale));
  if (w < 20 || h < 20) return;
  if (scanCanvas.width !== w || scanCanvas.height !== h) [scanCanvas.width, scanCanvas.height] = [w, h];
  scanCtx.drawImage(video, x, y, w, h, 0, 0, w, h);
  const image = scanCtx.getImageData(0, 0, w, h);
  decoding = true;
  worker.postMessage(image, [image.data.buffer]);
}

const recordedToday = (code) => {
  const today = stamp(Date.now()).date;
  return clips.some((c) => c.code === code && c.mode === mode && !c.interrupted && stamp(c.startedAt).date === today);
};

function onCodes(codes) {
  if (!stream || document.hidden) return;
  const now = Date.now();
  const labels = codes.filter((c) => isLabel(c, config.labelPatterns));
  const bar = (p) => { $('progress').style.transform = `scaleX(${p})`; };

  if (session && now - session.clip.startedAt < config.guardMs) {
    dwell.reset();
    return bar(0);
  }
  const r = dwell.update(labels, now);
  if (r.state === 'multiple') {
    bar(0);
    return setHint('框內有兩張不同的單，請只放一張');
  }
  // 正在錄的這張再入鏡不做任何事
  if (session && r.code === session.clip.code) return bar(0);
  bar(r.state === 'held' ? 0 : r.progress);
  if (r.state === 'none') {
    if (!session && codes.length) return setHint('這不是寄件編號，請換一個碼，或手動輸入');
    if (!candidate) setHint('');
    return;
  }
  if (r.state !== 'fire') return;

  // 退貨包裹上可能還貼著原本的出貨單，所以退貨錄影中不自動換件，改由人確認
  if (session?.clip.mode === 'return') {
    candidate = r.code;
    if (r.code === session.clip.original) candidate = null;
    else setHint(`掃到 ${r.code}`);
    return render();
  }
  // 已包好的包裹又入鏡時，不自動重錄，以免切斷目前影片
  if (recordedToday(r.code)) {
    if (session) return;
    candidate = r.code;
    setHint(`${r.code} 今天已錄過`);
    return render();
  }
  switchTo(r.code);
}

// ---------- 上傳 ----------

let retryTimer = 0;
let failures = 0;
async function upload() {
  clearTimeout(retryTimer);
  if (uploading || !od.configured() || !od.account()) return;
  uploading = { id: null, progress: 0 };
  let wait = 0;
  try {
    for (;;) {
      const clip = (await db.allClips()).filter((c) => c.status === 'queued').sort((a, b) => a.startedAt - b.startedAt)[0];
      if (!clip) break;
      uploading = { id: clip.id, progress: 0 };
      await od.uploadClip(clip, (p) => { uploading.progress = p; render(); });
      failures = 0;
      uploadError = '';
      await refresh();
    }
  } catch (e) {
    uploadError = e instanceof od.NeedLogin ? 'login' : navigator.onLine === false ? '目前沒有網路' : e.message;
    wait = Math.max((e.retryAfter ?? 0) * 1000, Math.min(5 * 60_000, 5000 * 2 ** failures++));
  } finally {
    uploading = null;
    await refresh().catch(() => {});
  }
  if (wait) retryTimer = setTimeout(upload, wait);
}

function uploadNow() {
  failures = 0;
  upload();
}

// ---------- 每日維護 ----------

// 以網站伺服器時間核對手機時鐘；對不上就不做刪除。
async function checkClock() {
  try {
    const res = await fetch('config.js', { method: 'HEAD', cache: 'no-store' });
    const server = Date.parse(res.headers.get('Date'));
    if (!server) return false;
    clockWrong = Math.abs(Date.now() - server) > 5 * 60_000;
    return !clockWrong;
  } catch {
    return false;
  }
}

let maintaining = false;
async function maintain() {
  if (maintaining) return;
  maintaining = true;
  try {
    const clockOk = await checkClock();
    const today = stamp(Date.now()).date;
    if (!clockOk || !od.account() || localStorage.lastCleanup === today) return;
    await od.ensureBaseFolders();
    await od.cleanup(Date.now());
    // 手機上的歷史紀錄（不含影片）只留 3 天
    for (const c of clips) if (c.status === 'done' && Date.now() - c.startedAt > 3 * 86_400_000) await db.removeClip(c.id);
    localStorage.lastCleanup = today;
    await refresh();
  } catch (e) {
    console.warn('每日維護未完成，稍後再試', e);
  } finally {
    maintaining = false;
    render();
  }
}

async function checkSpace() {
  const e = await navigator.storage?.estimate?.().catch(() => null);
  if (e?.quota) free = e.quota - e.usage;
}

function tick() {
  if (session) {
    const elapsed = Date.now() - session.clip.startedAt;
    if (elapsed > config.maxMs) finish('timeout');
    else if (elapsed > config.remindMs && !session.reminded) {
      session.reminded = true;
      beep(660, 3, 0.3);
    } else if (performance.now() - lastFrame > 3000) cameraLost(); // 畫面凍結
  } else if (stream && !document.hidden && performance.now() - lastFrame > 5000) {
    openCamera();
  }
  if (!uploading && !uploadError && clips.some((c) => c.status === 'queued')) upload();
  render();
}

// ---------- 輸入視窗 ----------

function ask(label, value, action) {
  dialogAction = action;
  $('entry-label').textContent = label;
  $('entry-code').value = value;
  $('entry-error').textContent = '';
  $('entry').showModal();
  $('entry-code').focus();
}

$('entry').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = normalizeCode($('entry-code').value);
  const error = dialogAction(code);
  if (error) $('entry-error').textContent = error;
  else $('entry').close();
});
$('entry-cancel').onclick = () => $('entry').close();

$('manual').onclick = () => ask(session ? '下一件的寄件編號' : `${MODES[mode]}寄件編號`, '', (code) => {
  if (code.length < 6 || code.length > 30) return '請輸入 6 到 30 個英文或數字';
  if (code === session?.clip.code) return '這一件正在錄影中';
  switchTo(code);
});
$('original').onclick = () => {
  const s = session;
  ask('原本出貨的寄件編號（可留空）', s.clip.original, (code) => {
    if (code && (code.length < 6 || code.length > 30)) return '請輸入 6 到 30 個英文或數字';
    if (session !== s) return '這支影片已經結束，無法再修改';
    s.clip.original = code;
    if (candidate === code) candidate = null;
    db.patchClip(s.clip.id, { original: code }).catch(() => {});
    render();
  });
};
$('again').onclick = () => { if (candidate) switchTo(candidate); };
$('stop').onclick = () => finish('stop');

for (const m of ['ship', 'return']) {
  $(`mode-${m}`).onclick = () => {
    if (session) return;
    mode = m;
    candidate = null;
    hint = '';
    dwell.reset();
    render();
  };
}

$('queue').onclick = () => { renderList(); $('list').showModal(); };
$('list-close').onclick = () => $('list').close();
$('retry').onclick = uploadNow;
$('login').onclick = $('list-login').onclick = login;

$('begin').onclick = async () => {
  audio ??= new (window.AudioContext ?? window.webkitAudioContext)();
  beep(1320);
  if (!mimeType || !view.captureStream) return alarm('這個瀏覽器不支援錄影，請更新 iOS。');
  navigator.storage?.persist?.().catch(() => {});
  await openCamera();
  if (stream) startScanner();
};

// ---------- 系統事件 ----------

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return finish('interrupted');
  if (audio) openCamera();
  uploadNow();
  maintain();
});
window.addEventListener('pagehide', () => finish('interrupted'));
window.addEventListener('online', uploadNow);
new ResizeObserver(layout).observe(document.querySelector('main'));
window.addEventListener('beforeunload', (e) => { if (!leaving && (session || pending().length)) e.preventDefault(); });

async function main() {
  // 上次沒正常結束的錄影：把已寫入手機的部分救回來
  for (const c of await db.allClips()) {
    if (c.status !== 'recording') continue;
    await seal(c.id, { interrupted: true });
    notice = `${c.code} 上次錄影中斷，已保留錄到的部分，請重錄這一件。`;
  }
  await refresh();
  await checkSpace();
  layout();
  setInterval(tick, 500);
  setInterval(checkSpace, 15_000);
  setInterval(maintain, 30 * 60_000);
  try {
    await od.initAuth();
  } catch (e) {
    notice = `OneDrive 登入失敗：${e.message}`;
  }
  render();
  uploadNow();
  maintain();
}

navigator.serviceWorker?.register('sw.js').catch(() => {});
const run = () => main().catch((e) => { notice = `啟動失敗：${e.message}`; render(); });

// 同時開兩個分頁會互相干擾錄影，只允許一個。重新整理時舊頁可能還沒放開，所以多試幾次。
function claim(tries) {
  navigator.locks.request('recorder', { ifAvailable: true }, (lock) => {
    if (lock) {
      $('begin').disabled = false;
      run();
      return new Promise(() => {});
    }
    if (tries) setTimeout(claim, 500, tries - 1);
    else $('account').textContent = '包貨錄影已在另一個分頁開啟，請先關閉它再重新整理。';
  });
}
if (navigator.locks) {
  $('begin').disabled = true;
  claim(8);
} else run();
