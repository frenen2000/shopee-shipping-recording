// 在背景執行緒解碼，避免拖慢錄影。
importScripts('../vendor/zxing-reader.js');
const ready = ZXingWASM.prepareZXingModule({
  overrides: { locateFile: (p, prefix) => (p.endsWith('.wasm') ? new URL('../vendor/zxing_reader.wasm', self.location).href : prefix + p) },
  fireImmediately: true,
});
ready.then(() => postMessage({ ready: true }), (e) => postMessage({ fatal: String(e) }));
onmessage = async ({ data }) => {
  try {
    await ready;
    // 不讀 EAN/UPC，商品本身的條碼就不會被當成寄件單
    const found = await ZXingWASM.readBarcodes(data, { formats: ['QRCode', 'Code128'], maxNumberOfSymbols: 6, tryHarder: true });
    postMessage({ codes: found.filter((r) => r.isValid).map((r) => r.text) });
  } catch (e) {
    postMessage({ codes: [], error: String(e) });
  }
};
