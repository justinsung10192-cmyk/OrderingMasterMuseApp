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

## 部署時發現並修掉的問題

- **CORS 未設定導致正式網站連不上後端（2026-12-11 14:43 使用者回報「連不上伺服器」）**：
  前端開機呼叫 `getPublicConfig`，但 Worker 的 `corsHeaders` 只在請求 Origin 列於
  `env.ALLOWED_ORIGINS` 時才回 `Access-Control-Allow-Origin`，而正式 Worker 從未設定
  `ALLOWED_ORIGINS`（`wrangler.toml` 的 `[vars]` 只有 APP_NAME／TIMEZONE）。實測證實：
  帶 `Origin: https://ordering-master.pages.dev` 的 POST 回 200 但無 ACAO 標頭，瀏覽器擋下回應。
  修復：`wrangler.toml` 的 `[vars]` 加入
  `ALLOWED_ORIGINS = "https://ordering-master.pages.dev"`（只允許正式前端網域，不用 `*`），
  重新部署 Worker（新版本 ID `64ff8608-b4d0-4c3f-b92f-3054d408ddff`，version 2）。
  驗證：POST／OPTIONS 帶該 Origin 皆回 `Access-Control-Allow-Origin: https://ordering-master.pages.dev`，
  `getPublicConfig` 正常回傳班級設定；惡意來源 `https://evil.example` 仍拿不到 ACAO。
  Cron `0 * * * *` 不受重新部署影響，部署後確認仍在。相關 commit 見 GitHub 紀錄。
  （注意：第一次上傳時附帶的 schedules 設定呼叫因 body 格式錯誤回 400，後以正確格式
  `[{cron: "0 * * * *"}]` 重新確認，排程無變動。）

- **seed 帳號全部停用（2026-12-11 部署驗證時發現）**：`scripts/seed.mjs` 誤把
  `is_disabled` 寫成 1，舊種子應為 false；上線驗證時以正確預設密碼登入回 `DISABLED`。
  已修正 seed.mjs（改為 0）並推上 GitHub（commit `642defe2`），正式 D1 已執行
  `UPDATE users SET is_disabled=0`（37 筆），重測登入成功、`mustChangePassword=true`。
  本機測試沒抓到是因為 `validate.mjs` 重設測試帳號時會把 `is_disabled` 寫回 0。

## 未設定（需使用者提供或決定）

- VAPID 金鑰：未設定，推播回 `not-configured`（提醒功能因此不會實際發送）
- AI 金鑰（Gemini／OpenAI）：未設定，AI 菜單辨識會明確報錯
- Cloudflare WAF／Rate Limiting：測試報告建議上線前加，但未擅自開啟，請使用者決定
