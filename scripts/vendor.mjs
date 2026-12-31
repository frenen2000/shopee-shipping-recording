// 把第三方元件複製到 vendor/，讓網頁不依賴任何外部 CDN。
import { copyFileSync, mkdirSync } from 'node:fs';
mkdirSync('vendor', { recursive: true });
for (const [from, to] of [
  ['@azure/msal-browser/lib/msal-browser.min.js', 'msal-browser.min.js'],
  ['zxing-wasm/dist/iife/reader/index.js', 'zxing-reader.js'],
  ['zxing-wasm/dist/reader/zxing_reader.wasm', 'zxing_reader.wasm'],
  ['@azure/msal-browser/LICENSE', 'msal-browser.LICENSE'],
  ['zxing-wasm/LICENSE', 'zxing-wasm.LICENSE'],
]) copyFileSync(`node_modules/${from}`, `vendor/${to}`);
