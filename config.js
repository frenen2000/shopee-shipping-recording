// 唯一需要填的設定。這兩個 ID 不是密碼，可以公開。取得方式見 README「第一步」。
export const config = {
  clientId: 'a200df7f-2407-4483-b20b-23f8ab2ec8b3', // 應用程式 (用戶端) 識別碼
  tenantId: '2bb730d1-15af-44d7-8c95-03d300d5f83d', // 目錄 (租用戶) 識別碼

  rootFolder: '蝦皮出貨錄影',
  retentionDays: 35, // 只套用在「出貨」影片

  // 寄件編號格式。目前只有蝦皮店到店；要加其他物流就在這裡加一行。
  labelPatterns: [/^TW[0-9]{12}[0-9A-Z]$/],

  videoBitsPerSecond: 5_000_000,
  dwellMs: 1000, // 寄件單要在掃描框停留多久
  guardMs: 10_000, // 開始錄影後多久內不接受新單
  remindMs: 10 * 60_000,
  maxMs: 20 * 60_000,
};
