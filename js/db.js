// 錄影片段先寫入手機的 IndexedDB，確認 OneDrive 收到後才刪除。
const req = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });

let opening;
const open = () => (opening ??= new Promise((ok, no) => {
  const r = indexedDB.open('shipping-recorder', 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('clips', { keyPath: 'id' });
    r.result.createObjectStore('chunks');
  };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => { opening = null; no(r.error); };
}));

async function tx(stores, mode, fn) {
  const db = await open();
  const t = db.transaction(stores, mode);
  const done = new Promise((ok, no) => {
    t.oncomplete = ok;
    t.onabort = t.onerror = () => no(t.error ?? new Error('手機儲存失敗'));
  });
  done.catch(() => {});
  const result = await fn(...stores.map((s) => t.objectStore(s)));
  await done;
  return result;
}

const range = (id) => IDBKeyRange.bound([id, 0], [id, Infinity]);

export const allClips = () => tx(['clips'], 'readonly', (c) => req(c.getAll()));
export const addClip = (clip) => tx(['clips'], 'readwrite', (c) => req(c.add(clip)));

export const patchClip = (id, patch) => tx(['clips'], 'readwrite', async (c) => {
  const clip = await req(c.get(id));
  if (!clip) return null;
  Object.assign(clip, patch);
  await req(c.put(clip));
  return clip;
});

export const appendChunk = (id, buffer) => tx(['clips', 'chunks'], 'readwrite', async (c, k) => {
  const clip = await req(c.get(id));
  await req(k.add(buffer, [id, clip.sizes.length]));
  clip.sizes.push(buffer.byteLength);
  await req(c.put(clip));
});

export const finishUpload = (id) => tx(['clips', 'chunks'], 'readwrite', async (c, k) => {
  const clip = await req(c.get(id));
  Object.assign(clip, { status: 'done', uploadUrl: null, error: null });
  await req(c.put(clip));
  await req(k.delete(range(id)));
});

export const removeClip = (id) => tx(['clips', 'chunks'], 'readwrite', async (c, k) => {
  await req(c.delete(id));
  await req(k.delete(range(id)));
});

// 讀出影片的 [start, end) 位元組，只載入需要的片段，長影片也不會吃光記憶體。
export async function readBytes(clip, start, end) {
  const out = new Uint8Array(end - start);
  let offset = 0;
  for (let i = 0; i < clip.sizes.length && offset < end; i++) {
    const next = offset + clip.sizes[i];
    if (next > start) {
      const buffer = await tx(['chunks'], 'readonly', (k) => req(k.get([clip.id, i])));
      if (!buffer) throw new Error('手機上的影片片段遺失');
      const from = Math.max(start, offset);
      const to = Math.min(end, next);
      out.set(new Uint8Array(buffer, from - offset, to - from), from - start);
    }
    offset = next;
  }
  return out;
}
