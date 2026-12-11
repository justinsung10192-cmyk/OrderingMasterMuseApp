# 部署記錄（2026-12-11）

- GitHub：`justinsung10192-cmyk/OrderingMasterMuseApp`（main）
- Cloudflare D1：`ordering-master-db`，database_id `68441950-ae40-4fe0-b884-f4ad7378c45d`
  - 已套用 `migrations/0001_init.sql`（25 張表）與 seed 資料（37 組帳號、座號 01–37、
    預設密碼 `lunch1234`、座號 05 為 Admin、3 家示範店家、5 品項）
  - 未匯入舊備份 `migration/converted-backup-2026-12-11.json`（資料不完整，遷移暫停中）
- Worker：`ordering-master-api`，https://ordering-master-api.justinsung1019-2.workers.dev
  - 部署 ID `66273c7886124a0492647ae08b2624cd`，compatibility_date `2026-12-01`
  - Cron Trigger 每小時（`0 * * * *`）：訂餐開始補發、即將截止提醒、欠繳催繳
- Pages：`ordering-master`，https://ordering-master.pages.dev（GitHub 連動自動部署）
  - 前端目錄 `frontend/`，無建置步驟

## 未設定（需使用者提供或決定）

- VAPID 金鑰：未設定，推播回 `not-configured`（提醒功能因此不會實際發送）
- AI 金鑰（Gemini／OpenAI）：未設定，AI 菜單辨識會明確報錯
- Cloudflare WAF／Rate Limiting：測試報告建議上線前加，但未擅自開啟，請使用者決定
