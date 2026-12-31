// Microsoft 登入、OneDrive 上傳與過期清理。
import { config } from '../config.js';
import { clipPath, deletable, expired } from './core.js';
import * as db from './db.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const SCOPES = ['Files.ReadWrite'];
const PART = 10 * 320 * 1024; // OneDrive 規定分段須為 320 KiB 的倍數

export class NeedLogin extends Error {
  constructor() { super('需要重新登入 OneDrive'); }
}

let client;
export const configured = () => !!(config.clientId && config.tenantId);
export const account = () => client?.getActiveAccount() ?? null;

export async function initAuth() {
  if (!configured()) return;
  const c = new msal.PublicClientApplication({
    auth: {
      clientId: config.clientId,
      authority: `https://login.microsoftonline.com/${config.tenantId}`,
      redirectUri: new URL('./', location.href).href,
    },
    cache: { cacheLocation: 'localStorage' },
  });
  await c.initialize();
  client = c;
  const result = await c.handleRedirectPromise();
  const who = result?.account ?? c.getActiveAccount() ?? c.getAllAccounts()[0];
  if (who) c.setActiveAccount(who);
}

export const login = () => client.loginRedirect({ scopes: SCOPES, loginHint: account()?.username });

async function token(forceRefresh) {
  if (!account()) throw new NeedLogin();
  try {
    const r = await client.acquireTokenSilent({
      scopes: SCOPES,
      account: account(),
      forceRefresh,
      // 不走隱藏 iframe：Safari 會擋第三方 cookie，只會白等逾時
      cacheLookupPolicy: forceRefresh ? msal.CacheLookupPolicy.RefreshToken : msal.CacheLookupPolicy.AccessTokenAndRefreshToken,
    });
    return r.accessToken;
  } catch (e) {
    if (e instanceof msal.InteractionRequiredAuthError) throw new NeedLogin();
    throw e;
  }
}

async function check(res, allow = []) {
  if (res.ok || allow.includes(res.status)) return res;
  const detail = await res.json().catch(() => null);
  const e = new Error(res.status === 507 ? 'OneDrive 容量已滿' : `OneDrive 回應 ${res.status} ${detail?.error?.message ?? ''}`.trim());
  e.status = res.status;
  e.retryAfter = Number(res.headers.get('Retry-After')) || 0;
  throw e;
}

async function graph(url, { method = 'GET', body, allow } = {}) {
  const send = async (force) => fetch(url.startsWith('https:') ? url : GRAPH + url, {
    method,
    headers: { Authorization: `Bearer ${await token(force)}`, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  let res = await send(false);
  if (res.status === 401) res = await send(true);
  if (res.status === 401) throw new NeedLogin();
  return check(res, allow);
}

const at = (parts) => `/me/drive/root:/${parts.map(encodeURIComponent).join('/')}:`;

const ensured = new Set();
async function ensureFolder(parts) {
  for (let i = 1; i <= parts.length; i++) {
    const key = parts.slice(0, i).join('/');
    if (ensured.has(key)) continue;
    const parent = i === 1 ? '/me/drive/root/children' : `${at(parts.slice(0, i - 1))}/children`;
    await graph(parent, {
      method: 'POST',
      body: { name: parts[i - 1], folder: {}, '@microsoft.graph.conflictBehavior': 'fail' },
      allow: [409], // 已存在
    });
    ensured.add(key);
  }
}

export async function ensureBaseFolders() {
  for (const kind of ['出貨', '退貨', '爭議']) await ensureFolder([config.rootFolder, kind]);
}

// 上傳一支影片；中斷後再次呼叫會從 OneDrive 已收到的位置續傳。
export async function uploadClip(clip, onProgress) {
  const total = clip.sizes.reduce((a, b) => a + b, 0);
  const { folder, name } = clipPath(clip, config.rootFolder);
  const path = at([...folder, name]);
  let url = clip.uploadUrl;
  let start = 0;

  if (url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (res.ok) {
      const next = (await res.json()).nextExpectedRanges?.[0];
      if (next) start = Number(next.split('-')[0]);
      else url = null;
    } else if (res.status < 500 && res.status !== 429) {
      url = null; // 上傳工作已過期，或其實已經完成
    } else {
      await check(res);
    }
    if (!url) {
      // 上次可能已傳完、只是沒收到回應
      const res2 = await graph(path, { allow: [404] });
      if (res2.ok && (await res2.json()).size === total) return db.finishUpload(clip.id);
    }
  }
  if (!url) {
    try {
      await ensureFolder(folder);
      const res = await graph(`${path}/createUploadSession`, {
        method: 'POST',
        body: { item: { '@microsoft.graph.conflictBehavior': 'rename' } },
      });
      url = (await res.json()).uploadUrl;
    } catch (e) {
      ensured.clear(); // 資料夾可能被人刪了，下次重建
      throw e;
    }
    start = 0;
    await db.patchClip(clip.id, { uploadUrl: url });
  }

  let item = null;
  while (start < total) {
    const end = Math.min(total, start + PART);
    const res = await check(await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Range': `bytes ${start}-${end - 1}/${total}` },
      body: await db.readBytes(clip, start, end),
      signal: AbortSignal.timeout(180_000),
    }));
    const data = await res.json();
    if (res.status !== 202) item = data;
    start = end;
    onProgress?.(start / total);
  }
  // 大小完全相符才刪手機上的原檔
  if (item?.size !== total) {
    await db.patchClip(clip.id, { uploadUrl: null });
    throw new Error('OneDrive 上的檔案大小不符，將重新上傳');
  }
  await db.finishUpload(clip.id);
}

async function* children(url) {
  while (url) {
    const res = await graph(url, { allow: [404] });
    if (res.status === 404) return;
    const page = await res.json();
    yield* page.value;
    url = page['@odata.nextLink'];
  }
}

// 刪除滿保留天數的出貨影片（會進 OneDrive 資源回收筒）。不碰「退貨」「爭議」。
export async function cleanup(now) {
  const base = [config.rootFolder, '出貨'];
  const folders = [];
  for await (const f of children(`${at(base)}/children?$select=id,name,folder&$top=200`)) {
    if (f.folder?.childCount && expired(f.name, now, config.retentionDays)) folders.push(f);
  }
  let count = 0;
  for (const f of folders) {
    const old = [];
    for await (const v of children(`/me/drive/items/${f.id}/children?$select=id,name,file&$top=200`)) {
      if (v.file && deletable(v.name, now, config.retentionDays)) old.push(v.id);
    }
    for (const id of old) {
      await graph(`/me/drive/items/${id}`, { method: 'DELETE', allow: [404] });
      count++;
    }
  }
  return count;
}
