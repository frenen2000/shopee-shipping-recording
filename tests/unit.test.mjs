import test from 'node:test';
import assert from 'node:assert/strict';
import { Dwell, clipPath, deletable, expired, isLabel, normalizeCode, stamp, watermark } from '../js/core.js';
import { config } from '../config.js';

const at = new Date(2026, 11, 31, 13, 15, 30).getTime();
const clip = { mode: 'ship', code: 'TW123456789012Y', original: '', startedAt: at, type: 'video/mp4', interrupted: false };

test('檔名與資料夾', () => {
  assert.equal(stamp(at).compact, '20261231-131530');
  assert.deepEqual(clipPath(clip, '根'), { folder: ['根', '出貨', '2026-12-31'], name: '出貨_20261231-131530_TW123456789012Y.mp4' });
  assert.equal(clipPath({ ...clip, mode: 'return', original: 'TW9', interrupted: true, type: 'video/webm' }, '根').name,
    '退貨_20261231-131530_TW123456789012Y_原TW9_中斷.webm');
  assert.deepEqual(watermark(clip, at), ['2026-12-31 13:15:30', '出貨  TW123456789012Y']);
});

test('只接受寄件編號，不接受商品條碼或訂單編號', () => {
  assert.ok(isLabel(normalizeCode(' tw123456789012y '), config.labelPatterns));
  for (const c of ['4710088412345', '261231ABCDEFGH', 'TW123', 'HTTPSEXAMPLE']) assert.ok(!isLabel(c, config.labelPatterns));
});

test('滿 35 天才到期', () => {
  const day = (n) => stamp(new Date(2026, 11, 31 - n, 23, 59).getTime()).date;
  assert.equal(expired(day(34), at, 35), false);
  assert.equal(expired(day(35), at, 35), true);
  for (const bad of ['abc', '2026-13-01', '2026-02-31', '']) assert.equal(expired(bad, at, 35), false);
});

test('只刪本系統的出貨影片', () => {
  const ok = ['出貨_20260101-101010_TW1.mp4', '出貨_20260101-101010_TW1_中斷.mp4', '出貨_20260101-101010_TW1 1.mp4'];
  const no = ['退貨_20260101-101010_TW1.mp4', '出貨_20261230-101010_TW1.mp4', '出貨_20260101-101010_TW1.xlsx', '老闆的影片.mp4', '出貨_20260101-101010_TW1_重要.mp4'];
  for (const n of ok) assert.ok(deletable(n, at, 35), n);
  for (const n of no) assert.ok(!deletable(n, at, 35), n);
});

test('停留滿 1 秒觸發一次', () => {
  const d = new Dwell(1000);
  const fires = [];
  for (let t = 1; t < 4000; t += 150) if (d.update(['A'], t).state === 'fire') fires.push(t);
  assert.equal(fires.length, 1);
  assert.ok(fires[0] >= 1000 && fires[0] < 1200);
});

test('一閃而過、中途移開、兩張同框都不觸發', () => {
  const d = new Dwell(1000);
  d.update(['A'], 1);
  for (let t = 150; t < 3000; t += 150) assert.notEqual(d.update([], t).state, 'fire');
  for (let t = 3000; t < 3900; t += 150) d.update(['A'], t);
  assert.notEqual(d.update(['B'], 4000).state, 'fire');
  for (let t = 5000; t < 8000; t += 150) assert.equal(d.update(['A', 'B'], t).state, 'multiple');
});
