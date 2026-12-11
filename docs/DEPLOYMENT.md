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

## 畫面升級＋功能補齊同步（2026-12-11 15:07，100%）

- GitHub：`8cbdecb433dcd1ac7079175c357ca3c4cbc9a0e6`（35 個檔案：前端 app.js 1006 行、styles.css v2 視覺、migrations/0002、validate-parity.mjs、PARITY_AUDIT.md、TEST_REPORT.md §7）
- Cloudflare D1：已套用 `migrations/0002_calendar_category.sql`（--remote，`calendar_events` 新增 `category TEXT NOT NULL DEFAULT ''`，已驗證欄位存在；0001 不重複套用）
- Worker：`ordering-master-api` 新版本 4，ID `fbb293a1-a3a9-4de8-998e-9d5b173976c6`（2026-12-11T07:12:02Z）
- Pages：GitHub 連動自動部署成功，部署 `473f1f05`（commit `8cbdecb4`，production，2026-12-11T07:08:22Z）
- Cron `0 * * * *` 重新部署後確認仍在（未變動）

### 同步時發現並修掉的問題

- **Worker 上傳後 vars 遺失、CORS 再次失效**：第一次用 Cloudflare API 上傳時，metadata 的 `vars` 欄位被 API 忽略（設定查詢只剩 D1 綁定），正式站 POST 帶 pages.dev Origin 回 200 但無 ACAO，OPTIONS 亦然——等於重現 14:43 的「連不上伺服器」。已修：改以 `plain_text` 綁定上傳 vars（APP_NAME／TIMEZONE／ALLOWED_ORIGINS），重新部署（版本 4）後驗證：POST 回 `Access-Control-Allow-Origin: https://ordering-master.pages.dev` 且 `getPublicConfig` 正常，`https://evil.example` 仍拿不到 ACAO，`/api/health` 正常。教訓：上傳 Worker 時 vars 必須用 `plain_text` 綁定，不要用 metadata `vars`。

### 線上驗證結果

- `GET /api/health` → `{"ok":true,"service":"ordering-master-api","version":"1.0.0"}`
- `POST /api/gas getPublicConfig`（Origin pages.dev）→ 班級「三年甲班」、defaultPasswordHint true，ACAO 正確
- Pages 線上 `styles.css` 為 v2 新視覺（login-hero 漸層、深綠品牌色），`app.js` 為新版（含 `dutyStudents` 等補齊功能）；`/` 回傳登入頁殼層

### 已知限制

- **PWA 圖示 PNG 未上線**：`frontend/icons/icon-192.png`／`icon-512.png` 是二進位檔，GitHub snapshot push 只接受 UTF-8 文字，無法推上 repo；線上 `/icons/*.png` 會 fallback 回 index.html（非致命，網站功能正常，僅 PWA 安裝圖示缺失）。`favicon.svg`（文字檔）已在 repo 內。後續可用 wrangler pages 直接上傳補上，或改由可推文字檔的方式提供圖示。

## 部署檢查清單（每次發版前核對）

- **改了前端檔案（`frontend/` 任一檔）就要換 `frontend/sw.js` 的快取名稱**（`CACHE = 'ordering-master-vN'` 版號 +1）：Service Worker 是 cache-first，`sw.js` 內容不變瀏覽器就不會重新安裝，舊快取裡的舊版檔案會一直被拿出來用。2026-12-11 就發生過：畫面升級上線後，使用者開起來還是舊版，就是因為快取名稱停在 v1。修復：快取名稱改為 `ordering-master-v2`，install 階段改用 `new Request(url, { cache: 'reload' })` 逐一抓檔，確保裝進去的是最新檔案；activate 階段原本就會刪掉非目前名稱的舊快取。
- Worker 上傳時 vars 必須用 `plain_text` 綁定，不要用 metadata `vars`（否則會被 API 忽略，CORS 再次失效）。
- 推 GitHub 前確認 `migration/converted-backup-2026-12-11.json`（含學生真實個資）不在推送清單內。

## 未設定（需使用者提供或決定）

- VAPID 金鑰：未設定，推播回 `not-configured`（提醒功能因此不會實際發送）
- AI 金鑰（Gemini／OpenAI）：未設定，AI 菜單辨識會明確報錯
- Cloudflare WAF／Rate Limiting：測試報告建議上線前加，但未擅自開啟，請使用者決定
