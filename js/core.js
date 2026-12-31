// 純邏輯，不碰瀏覽器 API，方便單元測試。

export const MODES = { ship: '出貨', return: '退貨' };
const DAY = 86_400_000;
const pad = (n) => String(n).padStart(2, '0');

export function stamp(ms) {
  const d = new Date(ms);
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return { date, time, compact: `${date}-${time}`.replace(/[-:]/g, '').replace(/^(\d{8})/, '$1-') };
}

export const normalizeCode = (s) => String(s ?? '').trim().toUpperCase().replace(/[^0-9A-Z]/g, '');

export const isLabel = (code, patterns) => patterns.some((p) => p.test(code));

export function clipPath(clip, root) {
  const { date, compact } = stamp(clip.startedAt);
  const kind = MODES[clip.mode];
  const name = [kind, compact, clip.code, clip.original && `原${clip.original}`, clip.interrupted && '中斷']
    .filter(Boolean).join('_');
  return { folder: [root, kind, date], name: `${name}.${clip.type.includes('mp4') ? 'mp4' : 'webm'}` };
}

export function watermark(clip, now) {
  const { date, time } = stamp(now);
  return [`${date} ${time}`, `${MODES[clip.mode]}  ${clip.code}${clip.original ? `  原 ${clip.original}` : ''}`];
}

// 日期字串 (YYYY-MM-DD 或 YYYYMMDD) 距今是否已滿 days 天，以本地日曆日計算。
export function expired(dateText, now, days) {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(dateText);
  if (!m) return false;
  const then = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const back = new Date(then);
  if (back.getUTCMonth() !== +m[2] - 1 || back.getUTCDate() !== +m[3]) return false;
  const n = new Date(now);
  return Math.round((Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()) - then) / DAY) >= days;
}

// 只有本系統產生的出貨影片才可刪。
export function deletable(name, now, days) {
  const m = /^出貨_(\d{8})-\d{6}_[0-9A-Z]+(?:_原[0-9A-Z]+)?(?:_中斷)?(?: \d+)?\.(?:mp4|webm)$/.exec(name);
  return !!m && expired(m[1], now, days);
}

// 停留確認：同一張單連續在框內滿 dwellMs 才觸發一次；框內有兩張單時不觸發。
export class Dwell {
  constructor(dwellMs, gapMs = 500) {
    this.dwellMs = dwellMs;
    this.gapMs = gapMs;
    this.reset();
  }
  reset() {
    this.code = null;
    this.since = this.last = 0;
    this.fired = false;
  }
  update(codes, now) {
    const unique = [...new Set(codes)];
    if (unique.length > 1) {
      this.reset();
      return { state: 'multiple', progress: 0 };
    }
    if (this.code && now - this.last > this.gapMs) this.reset();
    if (unique.length === 1) {
      if (unique[0] !== this.code) {
        this.reset();
        this.code = unique[0];
        this.since = now;
      }
      this.last = now;
    }
    if (!this.code) return { state: 'none', progress: 0 };
    // 以最後一次真正看到的時間計算，單子已移走時不會繼續累積
    const progress = Math.min(1, (this.last - this.since) / this.dwellMs);
    if (progress === 1 && !this.fired) {
      this.fired = true;
      return { state: 'fire', code: this.code, progress };
    }
    return { state: this.fired ? 'held' : 'dwell', code: this.code, progress };
  }
}
