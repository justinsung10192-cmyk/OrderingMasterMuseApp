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

- **PWA 圖示 PNG 未上線（已於 2026-12-11 晚間解決，見下方同步紀錄）**：圖示改以 base64 文字檔提交、Pages 建置指令解碼。

## 部署檢查清單（每次發版前核對）

- **改了前端檔案（`frontend/` 任一檔）就要換 `frontend/sw.js` 的快取名稱**（`CACHE = 'ordering-master-vN'` 版號 +1）：Service Worker 是 cache-first，`sw.js` 內容不變瀏覽器就不會重新安裝，舊快取裡的舊版檔案會一直被拿出來用。2026-12-11 就發生過：畫面升級上線後，使用者開起來還是舊版，就是因為快取名稱停在 v1。修復：快取名稱改為 `ordering-master-v2`，install 階段改用 `new Request(url, { cache: 'reload' })` 逐一抓檔，確保裝進去的是最新檔案；activate 階段原本就會刪掉非目前名稱的舊快取。
- Worker 上傳時 vars 必須用 `plain_text` 綁定，不要用 metadata `vars`（否則會被 API 忽略，CORS 再次失效）。
- 推 GitHub 前確認 `migration/converted-backup-2026-12-11.json`（含學生真實個資）不在推送清單內。

## 未設定（需使用者提供或決定）

- AI 金鑰（Gemini／OpenAI）：未設定（需使用者自行提供，見下方），AI 菜單辨識會明確報錯
- Cloudflare WAF／Rate Limiting：測試報告建議上線前加，但未擅自開啟，請使用者決定

## 金鑰設定＋功能複查同步（2026-12-11 晚間，100%）

- GitHub：`6c540be1d36a7545f4250b5ab2a1548a875f692f`（38 個檔案；排除轉換備份、node_modules、.wrangler、圖示 PNG 二進位與任何金鑰）
- Pages：自動部署 `388247c1`（commit `6c540be1`，production，success）。專案 build_config 新增 build_command：部署時把 `frontend/icons/icon-192.png.b64`／`icon-512.png.b64` 解碼為 PNG（GitHub snapshot push 只能推 UTF-8 文字、二進位圖示推不上 repo 的解法；root_dir 維持 `frontend`）。線上 `/icons/icon-192.png`（1563 bytes）與 `/icons/icon-512.png`（4552 bytes）皆回 200 `image/png`，尺寸正確。`sw.js` 快取名稱 `ordering-master-v2` → `ordering-master-v3`。
- Worker：重新部署（plain_text 綁定 APP_NAME／TIMEZONE／ALLOWED_ORIGINS＋D1，`keep_bindings: ["secret_text"]`）；Cron `0 * * * *` 確認仍在。部署後設定 VAPID secrets（`VAPID_PUBLIC_KEY`／`VAPID_PRIVATE_KEY`／`VAPID_SUBJECT`，Worker 版本 8，ID `19691909-c9b4-4604-b478-10a41463b4cb`）：金鑰對在 Cloudflare 沙箱內產生並直接寫入 secrets，私鑰不落地本機、不進 GitHub、無備份——換金鑰所有人須重新訂閱推播。公鑰 `BLOZEf4lNyrBhHYzUtcDWMgg6LztGUtyPw-NFhJwWLmHDYG8JxHrsrXGI04yH2cchlOGjPovMZ4F4gtk92dOnhk`。
- 推播加密：`worker/src/push.js` 由舊 aesgcm 草案重寫為 RFC 8291 aes128gcm，`scripts/test-push.mjs` 8/8（附錄 A 向量 byte-exact）。JWT `sub` 讀 `env.VAPID_SUBJECT`（預設 `mailto:justinsung1019.2@gmail.com`）。
- 功能複查：獨立複查發現 20 項「已涵蓋」實際為部分涵蓋（前後端參數／欄位對不上等），全數修復，詳見 `docs/PARITY_AUDIT.md` 文末複查紀錄。修復後 85 已涵蓋／1 部分（#22 輪詢刻意決策）／0 缺失／4 待金鑰（AI）／1 排除 RFID。
- AI 路徑修復：統一 `callAI()`（Gemini 優先／OpenAI 備援、DB 或環境變數金鑰、provider 與 OpenAI 模型設定）、爬蟲權限與大檔 base64、逾時／大小／mime 限制與錯誤分類。AI 金鑰仍需使用者提供：Google AI Studio 申請 Gemini 金鑰後，登入管理員帳號 → 管理 → 設定 → AI 辨識設定貼上即可，不需把金鑰傳給 Muse。
- 本機測試：test-push 8/8、validate 108/108、validate-parity 56/56、load 通過（20 併發下單僅 1 成功、錢包只扣一次）、security 46/46。
- 線上驗證：health ok；`getPublicConfig`（Origin pages.dev）回正確 ACAO、`vapidPublicKey` 非空、`pushConfigured: true`；惡意來源無 ACAO；座號 01 以預設密碼登入成功且 `mustChangePassword=true`（未完成首次設定、未改帳號資料）；正式 D1 部署前後一致（37 帳號、36 待首次設定、班級「三年甲班」、訂單 0）；線上 app.js／styles.css 與本機 md5 一致；圖示 200 PNG。瀏覽器實際渲染與裝置推播訂閱待實測。
- Worker 上傳注意：bundle 過大時 `--arguments-json` 會超過參數長度上限；本次以 gzip+base64 內嵌、在沙箱內解壓後上傳。

## 全系統健檢同步（2026-12-11 晚間，100%）

- GitHub：`98d76da609d47109c5c93f8c3f016efd690dc336`（12 個檔案；排除轉換備份、node_modules、.wrangler、圖示 PNG 二進位與任何金鑰）
- Cloudflare D1：已套用 `migrations/0003_health_check.sql`（users/orders 加 `version` 樂觀鎖欄位＋7 個複合索引，只加欄位/索引不動資料）。套用前唯讀檢查：25 表、37 帳號（36 待首次設定）、訂單 0、場次 0、店家 3、班級「三年甲班」、無非整數金額/負餘額/孤兒訂單、無 sqlite_stat1（planner 無統計，複合索引因此重要）。`PRAGMA integrity_check` 經 D1 API 回 SQLITE_AUTH 未授權，無法線上執行（本機合成 DB 為 ok）。
- Worker：重新部署（esbuild bundle、plain_text 綁定 APP_NAME／TIMEZONE／ALLOWED_ORIGINS＋D1，`keep_bindings: ["secret_text"]`，VAPID 三個 secret 確認保留，Cron `0 * * * *` 確認仍在）。
- Pages：自動部署 `5315b171`（commit `98d76da6`，production，success）。`sw.js` 快取名稱 `ordering-master-v3` → `ordering-master-v4`，策略改 stale-while-revalidate、只快取同源 200。
- 健檢內容與修復清單見 `docs/HEALTH_CHECK.md`；新增 `scripts/exception-test.mjs`（362 項）。
- 本機測試全過：validate 108/108、validate-parity 56/56、security 46/46、load 通過、test-push 8/8、exception-test 362/362。
- 線上驗證：health ok；`getPublicConfig`（Origin pages.dev）回正確 ACAO、`pushConfigured: true`；惡意來源無 ACAO；座號 01 預設密碼登入成功且 `mustChangePassword=true`（未完成首次設定）；圖示 200 PNG；線上 app.js／sw.js 與本機 md5 一致。瀏覽器實際渲染留待 parent agent 補做。

## 資料庫約束重建同步（2026-12-11 晚間，100%）

- 使用者核准修正健檢殘餘風險第一點（Schema 無 FK/CHECK），並追加要求驗證
  資料量成長效率（不要資料一多就查很久）。
- Cloudflare D1：已套用 `migrations/0004_constraints.sql` 到正式庫
  （24 表全數重建：40 條 FK 參照含複合 FK 防跨班級、52 個 CHECK、
  UNIQUE (class_id, id) 補齊、效率索引；147 句逐表以 D1 API 套用）。
  套用前：唯讀匯出全部表備份至本機
  `migration/backups/prod-d1-pre-0004-2026-12-11.json`（含帳號資料，
  絕不推 GitHub，已加入 .gitignore）、約束預檢 14 項全零。
  套用後：列數與備份一致（37 帳號、36 待首次設定、訂單 0、場次 0、店家 3、
  推播訂閱 1）、孤兒與 CHECK 違反寫入實測被擋且無殘留、索引 51 個。
  注意：正式庫無 d1_migrations 表（歷來 migration 皆以 API 套用），
  日後勿直接 `wrangler d1 migrations apply --remote`（會從 0001 重跑）。
  部署順序：先套 migration 再部署 Worker（topUp/resolveContext 使用
  INDEXED BY idx_orders_unpaid，索引不存在會報錯）。
- Worker：重新部署（esbuild bundle、plain_text 綁定
  APP_NAME／TIMEZONE／ALLOWED_ORIGINS＋D1，`keep_bindings: ["secret_text"]`
  VAPID 三個 secret 確認保留，Cron `0 * * * *` 確認仍在）。
  程式配合修改：reset/restore 刪除改子表先行、約束違反轉結構化錯誤
  （FK 409／CHECK 400／UNIQUE 409）、還原驗證允許負交易金額、
  Cron 清理有界（LIMIT 1000）＋查詢改寫（bootstrap/resolveContext/
  週結算/Cron 催繳/topUp，見 HEALTH_CHECK.md 效率段）。
  前端未改，sw.js 快取名稱維持 `ordering-master-v4`。
- 本機測試全過：validate 108/108、validate-parity 56/56、security 46/46、
  load 通過（併發下單僅 1 成功、錢包只扣一次）、test-push 8/8、
  exception-test 378/378（新增 16 項約束案例）。
  三學年合成資料（訂單 50,509、交易 100,000）重建 1.5 秒、
  integrity/FK check 乾淨、熱門查詢延遲見 HEALTH_CHECK.md。
- 線上驗證：health ok；`getPublicConfig`（Origin pages.dev）回正確 ACAO、
  `pushConfigured: true`；惡意來源無 ACAO；座號 01 預設密碼登入成功且
  `mustChangePassword=true`（未完成首次設定）；圖示 200 PNG；
  線上前端檔案與本機 md5 一致。瀏覽器實際渲染留待 parent agent 補做。
- 回滾方案：約束重建不可逆（舊 schema 無 FK/CHECK，無法以 ALTER 還原）。
  若新約束擋住合法流程：先以程式修正配合約束（首選）；真需回滾時，
  以套用前備份 `migration/backups/prod-d1-pre-0004-2026-12-11.json`
  為準，重建舊 schema 表並匯回資料（備份後的新寫入需另行對帳），
  同時 Worker 回退至不含 INDEXED BY 的版本。正式資料量小（訂單 0），
  回滾成本低，但備份檔含帳號雜湊，保管比照密鑰。
- 同步 ID：GitHub commit `466b45aa4d8b928444592ac079a4ccd18771036f`（12 檔；
  排除備份檔、轉換備份、node_modules、.wrangler、圖示 PNG、任何金鑰）；
  Pages 自動部署 `8d29ddab`（commit 466b45aa，production，success）；
  Worker 部署 ID `1ed75d9971f44fa08783680afe302fbe`。

## 清零匯入＋總餘額＋年度報告同步（2026-12-13）

- D1：先套 `migrations/0005_annual_reports.sql`（user_annual_reports 彙總快照表），
  再以 D1 import 端點匯入清零版資料（2661 句）：users 39、stores 48、menu_items 2036、
  sessions 225、年度報告 39 份；orders/transactions/custom_debts/verification_records 全 0，
  錢包合計 0。匯入前備份與 Time Travel bookmark 存本機 migration/backups/（不推 GitHub）。
  詳見 docs/MIGRATION.md「正式匯入完成」。
- Worker：新增全班錢包總餘額（adminGetDashboard/adminListUsers SQL 聚合）與
  getAnnualReport（本人報告＋排名＋Top 5 排行榜；bootstrap 附最新快照）。
  上傳保留 plain_text vars、keep_bindings secret_text（VAPID）、Cron `0 * * * *`。
- Pages：登入後公布欄卡片（公告＋本人年度報告，展開含每月圖表/排名/排行榜）；
  管理員總覽與帳號頁顯示全班錢包總餘額。sw.js 快取 `ordering-master-v4` → `v5`。
- 本機測試：validate 130 通過 1 失敗（既有週日跨週「整週截止」日期相依問題）、
  test-annual-report 14/14、security 45/46（1 失敗為重跑請假重複申請的測試隔離問題，
  與本次改動無關）、本機完整演練（migrations 0001–0005＋種子＋清零匯入）逐表吻合、
  FK check 0 違規。

## Wrapped 年度回顧＋整體 UI／裝置適配（2026-12-13）

- 年度報告改為「2026 訂餐回顧」story 形式：公布欄漸層入口、全螢幕一頁一重點（封面／總消費／本命店家／最常吃／每月節奏／排名與 Top 5／總結卡）、進度條、左右按鈕與點擊區、鍵盤左右鍵與 Esc、0 筆友善狀態；總結頁以 Canvas 本機產生 1080×1920 PNG 回顧卡，支援檔案分享時用系統分享，否則下載，不上傳第三方。統計口徑、隱私與 API 未改。
- 整體介面改版：溫暖米白背景、深綠品牌色、綠／橘／黃點綴、較大圓角與陰影；登入、Header、公布欄、場次、投票、錢包、行事曆、設定、管理後台、彈窗、表格、toast 一致化。按鈕全面放大：一般 ≥50px、重要 CTA 56px、底部導覽 68px＋safe-area、管理分頁籤與數量 +/− ≥48px、輸入框 52px／16px；移除 26–36px 小按鈕 inline style。
- 裝置適配：viewport-fit=cover、safe-area inset、100dvh/100svh、iOS PWA meta 與 apple-touch-icon、manifest id/scope/orientation any/maskable 圖示；小手機、一般手機、平板、桌面與橫式版面規則；prefers-reduced-motion。
- sw.js 快取 `ordering-master-v5` → `v6`。Worker／schema 未改，不重部署 Worker。
- 管理頁菜單改為可收合店家區塊＋即時搜尋（2026-12-13 追加）：預設全部收合、收合時不渲染品項 DOM、全部展開／收合、搜尋店名／品項／菜色／選項（自動展開符合店家、店名符合顯示全部品項、結果統計與空狀態、清除後保留原展開狀態、搜尋顯示上限 300 並提示縮小關鍵字）；sw.js 快取 v6 → v7。
- 釘選桌面／通知開啟教學彈窗（2026-12-13 追加）：設定頁「安裝與通知」入口、登入頁小入口、公布欄可關閉提示卡；教學以彈窗顯示（釘選／通知分頁＋iOS Safari／iOS 其他／Android／電腦裝置分頁、依 UA 預設、步驟卡、立即安裝／開啟通知動作、封鎖與不支援狀態）；登入且完成首次設定後若未釘選或通知未開啟自動彈一次，「稍後再說」7 天內不再自動彈、「不要再提醒」同版本不再自動彈，設定頁仍可手動開啟；彈窗支援背景點擊／Esc 關閉與背景捲動鎖定，並修正彈窗內部點擊誤觸背景關閉。sw.js 快取 v7 → v8。
- 已刪除菜單不再顯示（2026-12-13 追加）：adminCatalog 過濾已刪除店家且品項 JOIN 排除已刪除店家；排程可選店家與固定店家、每日菜單同樣排除已刪除店家（歷史場次/訂單名稱查詢保留）；前端菜單/搜尋/總數/展開收合/AI 匯入/新增場次再做防禦性過濾；停售品項仍顯示可恢復。Worker 重新部署（plain_text vars、VAPID secrets、Cron 保留）；sw.js 快取 v8 → v9。

## 場次新增修復＋全系統檢查（2026-12-13）

- 根因：新增場次把 `{orderDate}` 物件傳入 `openSessionModal`，被誤判為編輯且截止欄位可能為 Invalid Date；另有 9 處 `btn-inline` 誤寫入 data 屬性，導致編輯／搬移／關閉／刪除等入口 id 帶尾巴。
- 修復：新增／編輯明確分流；新增日期使用 Asia/Taipei 今天或指定日期／未來週週一；新增場次、每日固定店家、整週改截止預設皆為訂餐日當天 10:00；後端 cutoff 缺漏亦預設 10:00，有填寫仍嚴格驗證；既有場次與結帳截止設定不改。編輯回填與顯示時間固定 Asia/Taipei 24 小時；全域修正 UTC 今日／本月日期；固定店家展開跳過已刪除店家與已過截止日期；儲存後切換至場次所在週並以 toast 說明開放／草稿。
- 今日已截止場次：預設仍顯示 10:00，前端儲存前明確 confirm 提示已過；使用者確認後依既有後端規則允許建立／編輯並回傳 `cutoffPassed`，不默默改時間。`adminUpdateSessionCutoff` 仍拒絕把截止改到過去。
- 本機測試：validate 131/131、validate-parity 56/56、security 46/46、exception 379/379、load 通過、test-push 8/8、annual report 14/14、test-session-modal PASS、test-global-static PASS（103 data-actions、103 API actions）。測試 harness 修正 keep-alive socket、週日跨週日期與 exception 隔離庫前置。
- GitHub commit `1467052c5ac830c6867771294a7b4f5e1ad644dc`；Pages 線上 app.js／sw.js md5 與本機一致，sw 快取 `ordering-master-v9` → `v10`。
- Worker deployment `d22f0ec574ab4f6ca7621ea298864212`，compatibility_date `2026-12-01`；plain_text vars、D1 綁定、VAPID secrets、Cron `0 * * * *` 保留並驗證。
- 正式環境臨時 Student/Admin 與 TEST 店家／品項／場次端到端測試 80/80：權限、年度報告、儲值、下單／改單／取消退款、投票、行事曆、推薦、請假、欠費、PIN、場次新增預設 10:00／編輯／搬移／關閉／刪除、已刪除店家品項不顯示、AI 無金鑰錯誤。測試資料硬刪除後 25 表與 baseline 完全一致（DIFF {}），殘留 0；未登入或修改真實帳號。
- 正式資料唯讀核對：25 表、FK 違規 0、users 39、stores 48、menu_items 2036、sessions 227、年度報告 39、錢包總額 38,500 分、結帳截止設定 15:00。真實活動資料未修改。
- 仍需管理員確認：2026-12-19、12-20、12-26 開放內訂場次每日菜單為空。真機渲染／推播送達與 AI 辨識（未設金鑰）仍未驗證。

## 場次設定大複查＋常用按鈕上方化（2026-12-13）

- 根因：新系統週別演算法與舊系統差一週。舊系統 W1 為「1 月 1 日所在週的週一」，2026-12-14 應為 `2026-W51`；新系統誤用「1 月 1 日後第一個週一」，算成 W50，造成排程預設下週、公布、整週截止、投票、週結算、固定店家與學生分組錯位。已回復舊基準；週作用以日期範圍查詢／更新，涵蓋既有錯誤 `week_label` 場次，寫入時正規化，不批量改真實場次。
- 場次修復：排程固定顯示週一至週日與日期範圍／本週下週標籤；狀態分草稿／開放中／已截止／已關閉，另標空菜單、放假、停用店家、訂單數；同店同日重複與已有訂單危險編輯需確認；關閉可重新開放；公布只公布今天起草稿、空菜單需確認並回復推播；整週截止只改今天起未關閉場次；放假不自動關閉既有場次但明確警告，取消放假補展開固定店家；固定店家拒絕停用店家並回報展開／空菜單；每日菜單月匯入／廠商匯入回復舊語意並建立草稿場次，手動新增單日品項入口補上；每日菜單刪除／清除只作用對應 store+date 場次；學生 bootstrap 不再含草稿／已關閉／過去場次，空菜單與已截止明確禁用。
- 空菜單原因：2026-12-19、12-20、12-26 為「內訂」開放場次；內訂無一般菜單、只有每日菜單，三日每日品項為 0，且 12-19／12-20 為放假日。未擅自修改真實場次；新版排程與每日菜單頁會警告並提供手動補品項入口，需管理員決定補菜單、關閉或刪除。
- 常用按鈕上方化：管理分頁 sticky；排程上方 sticky 新增場次／公布這一週／整週改截止／上一週／本週／下一週／每日菜單／固定店家；菜單搜尋／清除／全部展開收合 sticky；帳號搜尋、每日菜單手動新增與匯入、總覽補單／結算／匯出、核銷掃碼、設定常用操作皆移到上方；學生訂餐篩選、投票、錢包、行事曆、設定工具列 sticky。日期與次要區收合，工具列按鈕至少 48px、手機橫向捲動。
- 本機測試：validate 131/131、validate-parity 56/56、security 46/46、exception 379/379、load 通過、test-push 8/8、annual 14/14、test-session-modal PASS、test-global-static PASS（109 data-actions、104 API actions）、新增 test-session-settings PASS。
- 正式測試：臨時 Student/Admin 與 TEST 店家／品項／場次完整生命週期 52 項檢查，48 項直接通過、4 項為測試腳本欄位假設錯誤（實際回應形狀不同，行為正確）；涵蓋預設下週 W51、空菜單／放假標示、草稿不可見、公布、下單／改單、編輯確認、整週截止、跨週搬移、關閉／重開、刪除退款、空菜單公布確認與下單拒絕、每日品項、月匯入草稿、固定店家展開／停用、放假、投票 W51。未在正式環境執行取消全部固定店家與取消放假補展開，避免影響真實內訂；該邏輯由本機測試覆蓋。測試資料硬刪除後 25 表與 baseline 完全一致，FK 違規 0，殘留 0。
- 部署：GitHub `0299131b8592eaa7b856bc7e2dfbd6dc32e24270`；Pages 線上 app.js／styles.css／sw.js md5 與本機一致，sw 快取 v10 → v11；Worker deployment `4f89b0ffe120467d9ac8e829aa2be479`，plain_text vars、D1、VAPID secrets、Cron `0 * * * *` 保留；health、public config、CORS 正確／惡意 Origin 驗證通過。
- 未驗證：iPhone 真機 sticky／safe-area／底部導覽遮擋、推播送達、AI 辨識（未設金鑰）。

## W51 誤觸週結算回復＋防誤按＋排程漸進載入（2026-12-14）

- 誤觸結算：2026-12-13 23:32 CST `adminSettleWeek` 結算 2026-W51 共 7 筆、83,700 分；
  已於同日 23:41 CST 以 `adminSettleWeekRevert` audit 精確回復（訂單回到
  UnpaidCash／PartiallyPaid，待繳 83,700 分；錢包與交易未被結算改動）。
  2026-12-14 使用者核准後唯讀對照正式 D1 確認回復已生效，未重複回復；
  之後新增的真實訂單保留，FK check 0 違規。回復前備份存本機
  `migration/backups/`（gitignore，不推 GitHub）。
- 防誤按：新增 `adminPreviewSettleWeek` 預覽（週別／日期範圍／場次／待結算筆數與金額／
  錢包與現金拆分／是否未來週，不寫入）；`adminSettleWeek` 後端強制
  `confirm=true`＋`expectedOrders`＋`expectedCents` 與預覽一致，未來週另需
  `confirmFutureWeek=true`，資料變動回 `SETTLE_CONFIRM_REQUIRED` 要求重新預覽。
  前端未預覽時結算按鈕停用，預覽後顯示筆數金額並最後 confirm。
- 排程漸進載入：點排程立即切頁顯示工具列／週別／日期骨架；
  `adminGetWeekSchedule` 支援 `part=core`（場次／店家／放假先呈現）與
  `part=extras`（空菜單／訂單數／固定店家後補），不帶 part 維持完整回傳；
  同週快取先呈現再背景更新，請求序號防競態，公布前若 extras 未到會提示稍候。
  正式量測（本機 VM 經網路，僅供相對參考）：完整排程中位數約 461–576ms／17.8KB，
  core 約 563ms／12.1KB，extras 約 541ms／12.1KB；首屏骨架為點擊立即呈現。
- 本機測試：validate 135/135、security 46/46、exception 379/379、
  test-session-settings PASS、前端與 Worker 語法檢查通過。
- 部署：GitHub `2211b961`（防誤按，sw v12）、`bf93fdfb`（排程漸進，sw v13）；
  Worker deployment `749dc6ea`（防誤按）、`6b46901e`（排程漸進），
  plain_text vars、D1、VAPID secrets、Cron `0 * * * *` 保留；
  Pages 線上 sw v13、app.js 含預覽與漸進載入，health／CORS 驗證通過。
  線上以臨時 Admin 驗證預覽與未確認／金額不符結算被拒（409），測試帳號已刪除，
  使用者回到 39 人。真機渲染與推播送達仍未驗證。

## 核銷整理＋捲軸保留＋固定底欄（2026-12-14）

- 核銷頁：掃碼／PIN／座號分三區，查詢結果學生座號姓名、錢包與總欠費醒目呈現；
  今日訂單（取餐優先）與歷史／其他未繳分組。每筆訂單獨立卡片，付款／取餐中文徽章、
  餐點逐項（品名×數量、單價、小計）、選項逐個標籤（群組＋名稱＋加價，0 元不顯示 +0）、
  備註獨立醒目區塊（無備註不佔版面），總額與待繳清楚，結帳／部分繳費／取餐／儲值按鈕固定位置。
- 同套訂單卡套用到學生「我的訂單」、管理總覽今日訂單明細；訂餐場次卡狀態改中文並顯示備註；
  訂單 CSV 新增選項／備註／待繳欄與中文狀態。後端新增共用 `orderLines`
  （含 line 小計與選項群組），錢包與總覽訂單回傳 `lines`／`note`；新訂單選項保存群組。
  結帳／取餐邏輯與權限未改。
- 捲軸保留：`render()` 預設保留 window scroll、內部捲動容器、搜尋焦點與游標位置，
  內容變短時 clamp；只有切換主分頁／管理分頁與明確跳轉才回頂。
  modal 重繪（訂餐數量／選項、說明分頁等）保留 modal scrollTop 與焦點；
  核銷僅查詢時捲到結果，結帳／取餐後刷新不跳。
- 固定底欄：訂餐彈窗底部 sticky 顯示已選份數、錢包、請客折抵上限、總計與送出／修改訂單，
  取消訂單移到底欄外；品項編輯（新增選項／儲存）、每日品項、AI 匯入預覽、批次新增
  主要操作同樣固定底部，含 safe-area。管理菜單／每日菜單維持上方 sticky 工具列，不遮底部導覽。
- 本機測試：validate 135/135、security 46/46、exception 379/379、
  test-verify-order-detail PASS（多品項／多選項／備註／部分繳費／已取餐合成 render，XSS 跳脫）、
  test-scroll-sticky-footer PASS（假 DOM 驗證 scrollTop／游標保留與 clamp、底欄 sticky/safe-area）、
  test-global-static、test-session-settings PASS。
- 部署：GitHub `1fc030ad`（核銷整理，sw v14）、`86c016c8`（捲軸保留＋固定底欄，sw v15）；
  Worker deployment etag `9245ee67…`（plain_text vars、D1、VAPID secrets、Cron `0 * * * *` 保留並驗證）；
  Pages 線上 sw v15、app.js／styles.css 含核銷分組、捲軸保留與固定底欄，health／CORS 驗證通過。
  iPhone 真機渲染、捲軸手感、底欄與底部導覽重疊仍待使用者實測。

## 總覽當天品項整理（2026-12-14）

- 總覽新增「品項整理」區塊（摘要之後、訂單明細之前，預設展開；查詢其他日期同步顯示該日）：
  後端 `loadDaySummary` 聚合全部當天訂單回傳 `itemSummary`，依店家分組，
  同品項同選項組合（群組／名稱／加價）與同單價才合併、選項不同分列，
  品項依份數多到少；每店顯示訂單筆數、總份數、金額，
  有備註訂單在店家下集中列出（座號／姓名／備註／品項）。
- 金額對齊：品項小計加總與訂單總額比對，差額（舊資料明細差異）會標示並以訂單總額為準；
  請客折抵另列折抵金額與折抵後應付，不混入品項小計。
- 「複製品項整理」複製純文字（店家、品項×份數、選項、備註、總額）供傳店家，不自動對外傳送。
- 訂單明細超過 30 筆可「顯示全部／收合」，不再看不到後段訂單；空狀態顯示尚無訂單。
- 本機測試：validate 137/137（含品項整理金額對齊斷言）、security 46/46、exception 379/379、
  test-item-summary PASS（多店家／多選項／備註／請客合成 render 與複製文字、XSS 跳脫）、
  test-verify-order-detail、test-scroll-sticky-footer、test-global-static、test-session-settings PASS。
- 部署：GitHub `cc085b04`（sw v16）；Worker deployment `db7a85c28c64421aa1e0075b6cdd9002`
  （plain_text vars、D1、VAPID secrets、Cron `0 * * * *` 保留並驗證）；
  Pages 線上 sw v16、app.js 含品項整理，health／CORS／未登入拒絕驗證通過。
  iPhone 真機渲染與複製手感仍待使用者實測。

## 排程點擊無反應修復＋一鍵繳清全部費用（2026-12-14，sw v17）

- **排程根因**：前端 `app.js` 排程骨架／完整畫面呼叫 `weekdayName(d)`，但前端從未定義
  （只有後端 `worker/src/lib.js` 有）；點「排程」時 render 同步拋 `ReferenceError`，
  handler 又無 try/catch，`loadAdminTab` 永遠沒跑到，畫面完全沒反應（jsdom 以線上
  v16 app.js 重現：`ReferenceError: weekdayName is not defined`）。
- 修復：前端補 `weekdayName`；`render()` 加例外保護（顯示錯誤卡＋重新載入，保留分頁導覽，
  不再假裝沒反應）；排程 core/extras 失敗顯示明確錯誤與「重新載入排程」重試按鈕，
  不再無限骨架；排程 API 逾時由 30 秒縮短為 12 秒後走錯誤／重試路徑；
  投票／錢包／行事曆／總覽／設定／每日菜單的獨立查詢改並行載入。
- 防回歸：`test-global-static.mjs` 新增未定義函式呼叫掃描與排程重試／繳清按鈕斷言。
- **一鍵繳清全部費用**（Admin 限定）：核銷學生卡片醒目大按鈕「繳清全部費用 $X」
  （無欠費顯示已繳清停用鈕）；總覽未繳清名單每人「繳清全部 $X」按鈕（名單不再截斷 20 人，
  顯示錢包餘額）。按下先向後端預覽：座號／姓名、待繳筆數、總欠費、錢包餘額、
  錢包抵扣、實際應收現金；確認後才執行。後端 `adminPreviewSettleAll`／`adminSettleAll`
  以使用者為單位查全部未繳（UnpaidCash／PartiallyPaid），不靠前端 orderIds；
  執行時以預覽的筆數／欠費分／錢包分綁定驗證，期間有新訂單或金額變動回
  `SETTLE_ALL_CONFIRM_REQUIRED` 要求重新確認，不默默多收；結清沿用 settleCash
  錢包先抵、現金補齊、交易紀錄與 audit（`adminSettleAll`／「繳清全部費用」），
  執行中新增的欠費不收、回報剩餘欠費。學生錢包頁維持顯示總欠費、現金交管理員流程，
  未改學生自助現金結清。
- 本機測試：validate 171/171（含多筆未繳／部分繳費／錢包部分抵扣／錢包足夠全抵／
  無欠費／金額與錢包變動被拒／非 Admin 被拒／audit）、security 46/46、exception 379/379、
  test-global-static、test-session-settings、test-verify-order-detail、test-item-summary、
  test-scroll-sticky-footer PASS；jsdom 點擊排程（正常／core 失敗／extras 失敗／core 慢）
  皆立即切頁，失敗有錯誤與重試。
- 部署：GitHub 見 commit 紀錄（sw v17）；Worker 保留 plain_text vars、D1、VAPID secrets、
  Cron `0 * * * *`。iPhone 真機排程點擊與繳清確認彈窗仍待使用者實測。

## 效能最佳化 P1/P2（2026-12-14，sw v18）

- 正式環境量測（臨時 Admin、5 次中位數、含網路）：每日菜單 3124ms／132KB、
  菜單目錄 332ms／424KB、總覽 514ms／17KB、bootstrap 240ms、排程 core 163ms。
- P1：每日菜單逐場次 N+1（每場次 2 次循序查詢）改 2 次聚合查詢，且不再重複回傳
  `days`（items/sessions/days 三份重複），前端自行分組；菜單目錄查詢並行＋payload
  精簡（移除逐筆常數欄位）；總覽 summary／欠費／值日／總餘額與當日彙總內部查詢並行。
- P2：菜單全部展開先渲染 300 品項、「顯示更多」分段載入（原一次渲染全部 2036 品項 DOM）；
  年度報告全班快照列快取 10 分鐘（bootstrap 不再每次掃全部快照 JSON）；
  toast 加 `pointer-events:none` 不擋點擊。
- 本機測試：validate 171/171、security 46/46、靜態測試 PASS。
- 部署與改善後量測見 GitHub commit 與回報；iPhone 真機仍待使用者實測。

## 強制釘選/通知門檻 + 幹部/臨時管理員（2026-12-16，sw v19）

- **硬性門檻**：登入與首次設定可完成；之後必須同時「從桌面圖示開啟（standalone）」
  且「通知已開啟並訂閱推播」，否則全屏阻擋頁（無稍後/不要再提醒/不用了），
  逐項顯示完成狀態、裝置教學、立即安裝（beforeinstallprompt 時）、開啟通知、
  重新檢查、登出。管理員與幹部同樣適用。visibilitychange/focus/重新檢查自動更新。
- **後端強制**：主要寫入操作在帳號無任何 push 訂閱時回 `PUSH_REQUIRED`（403），
  前端導回阻擋頁；登入、首次設定、推播訂閱/取消、公開設定、登出、bootstrap 與
  唯讀查詢豁免，避免鎖死無法自救。standalone 無法由後端驗證，僅前端判定；
  後端檢查的是帳號任一裝置有訂閱，本機裝置狀態由前端門檻把關。Cron 不受影響。
- **幹部（Officer）**：保留學生功能，另有唯讀「幹部」分頁查當日訂單明細/品項整理/
  備註選項/付款取餐狀態（`officerGetTodayOrders`，後端固定今日、不回錢包總額與
  未繳名單）；所有管理操作後端拒絕。
- **臨時管理員**：管理員在帳號頁指定授權幹部（`adminSetTempAdminAuthorized`，audit）。
  週一至週五（放假日依 holidays 表不啟動）若當天 00:00–10:00 無任何 Admin 活動
  （登入或任一已驗證 API，含唯讀，記錄於 `admin_activity_days`），授權幹部
  10:00–14:00 自動取得臨時管理員；啟動後 Admin 上線不提前收回，14:00 自動失效。
  可日常管理（核銷/結帳/場次/菜單等），不可改角色/授權名單、建/刪/停用帳號、
  重設密碼、清除全部/還原/匯出備份、改 AI 金鑰與系統設定。操作 audit 另記
  `tempAdminAction`；啟動/失效 audit 並推播授權幹部與管理員（每小時 Cron 與
  API 請求皆會評估）。狀態顯示於幹部頁/設定頁/管理員帳號頁（含最後管理員活動）。
- **Migration 0006**：users 加 `temp_admin_authorized`/`is_officer` 欄位（D1 不允許
  關閉 FK 強制、正式環境無法重建 users 改 role CHECK，幹部以 is_officer 旗標表示、
  role 維持 Student、程式層有效角色 Officer），新增
  `admin_activity_days`/`temp_admin_grants`。部署順序 migration 先於 Worker；
  production 無 d1_migrations 表，不用 `wrangler migrations apply --remote`。
- 測試：test-push-gate（四組合/denied/need-install）、test-officer-temp-admin
  （時鐘邊界 09:59/10:00/13:59/14:00、週末/放假/管理員已使用、幹部唯讀邊界、
  臨時管理員日常可/敏感不可、失效被擋、audit 標記）、validate/security/exception/
  靜態測試。iPhone 真機釘選/通知/推播送達仍待使用者實測。

### v19 部署完成（2026-12-17 上午，Asia/Taipei）

- Migration 0006 已套用正式 D1（users.temp_admin_authorized/is_officer、
  admin_activity_days、temp_admin_grants 皆存在；FK check 0 違規）。
- Worker 重新部署（etag `e8c57cab…`，plain_text vars APP_NAME/TIMEZONE/
  ALLOWED_ORIGINS、D1 綁定、VAPID secrets、Cron `0 * * * *` 保留）；
  health ok、CORS 正確、pushConfigured true。
- GitHub commit `cfcc6e5c22563b45dc985cca69c05f843ff579c5`（20 檔，
  不含個資/備份）；Pages 自動部署，線上 sw `ordering-master-v19`。
- 線上臨時幹部帳號驗證（測完硬刪除，users 回到 40、殘留 0）：
  登入 role=Officer、officerGetTodayOrders 可查當日、
  adminGetDashboard 回 403 FORBIDDEN、無推播訂閱 placeOrder 回
  403 PUSH_REQUIRED、getTempAdminStatus 正常（2026-12-17 管理員已在
  10:00 前使用系統，當日臨時管理員不啟動，符合規則）。
- 本機關鍵測試：test-push-gate PASS、test-global-static PASS
  （116 data-actions、110 API actions）、語法檢查通過。
- 待管理員操作：指定幹部與臨時管理員授權人（目前皆未指定）；
  iPhone 真機釘選/通知/推播送達仍待使用者實測。

## 臨時管理員改直接身分＋移除老師身分（2026-12-17，sw v20）

- 使用者回報找不到臨時管理員選擇入口：身分選單改為四種直接選擇——
  學生／幹部／臨時管理員／管理員。新增帳號與既有帳號改身分都可直接選
  「臨時管理員」，移除幹部列旁的兩步驟授權按鈕。
- 身分模型：有效身分 `Student`／`Officer`／`TempAdmin`／`Admin`；
  底層沿用旗標儲存（Officer = Student+is_officer，
  TempAdmin = Student+is_officer+temp_admin_authorized），API/前端一致回 `TempAdmin`。
  未啟動時臨時管理員同幹部唯讀當日訂單；啟動規則不變（週一至五非假日、
  管理員 10:00 前未使用、10:00–14:00 自動啟動、日常管理範圍與禁止項不變）。
  `adminSetTempAdminAuthorized` 保留相容（true 等同改 TempAdmin、false 降回幹部）。
  不能變更自己的身分；最後一位管理員不可降級；改身分後舊 token 失效。
- 移除老師/師長身分：身分選單、新增帳號、角色標籤、導覽、行事曆請假/異動紀錄
  特殊權限、後端接受清單全部移除；傳入 `Teacher` 一律拒絕。正式庫查無 Teacher
  帳號（0 人，遷移 0 筆）；migration `0007_remove_teacher_identity.sql` 已套正式 D1
  （清舊 Teacher token、轉 Student 並清旗標、旗標組合正規化；FK check 0 違規）。
  D1 users.role CHECK 仍含 Teacher 字樣（正式環境無法重建表），後端有效身分一律降學生，
  備份還原亦正規化，舊備份無法復活老師身分。
- 本機測試：validate 176/176、test-officer-temp-admin 52/52（直接建立 TempAdmin、
  未啟動唯讀、啟動日常可/敏感不可、身分互換、Teacher 拒絕與舊資料降級、
  自我/最後管理員防呆）、security 47/47、exception 379/379、
  test-global-static PASS、test-push-gate PASS。
- Worker 已部署（etag `558b3cb6…`，plain_text vars、D1、VAPID secrets、
  Cron `0 * * * *` 保留）；health、CORS、pushConfigured 驗證通過。
  GitHub/Pages 線上驗證見後續部署紀錄。

### v20 部署完成（2026-12-17 上午，Asia/Taipei）

- GitHub commit `20126028f351992c8a62176df59594f04a5ca207`（19 檔，不含個資/備份）；
  Pages 自動部署，線上 sw `ordering-master-v20`，線上 app.js 與本機 md5 一致，
  身分選單含「臨時管理員」、無老師/師長字樣與兩步驟授權按鈕。
- Worker etag `558b3cb6…`；部署後 bindings 核對：plain_text vars
  （ALLOWED_ORIGINS/APP_NAME/TIMEZONE）、D1、VAPID 三 secret 保留，
  Cron `0 * * * *` 保留；health、CORS、pushConfigured 正常。
- 線上臨時 TempAdmin 帳號驗證（測完硬刪除，users 回到 40、殘留 0、FK 0 違規）：
  登入 role=TempAdmin、officerGetTodayOrders 可查當日、
  getTempAdminStatus 正常（2026-12-17 管理員已在 10:00 前使用，今日不啟動）、
  adminGetDashboard 與 calendarLogs 皆 403。
- 正式身分現況：管理員 4、幹部 1、臨時管理員 0、老師 0；管理員在帳號頁
  身分選單直接選「臨時管理員」即可指定。

## 品項整理合併＋底部導覽溢出修復（2026-12-17，sw v21）

- 使用者截圖：總覽品項整理「蝦米便當 ×17（大小：大 +$10）」與
  「蝦米便當 ×3（大 +$10）」重複兩列。根因：舊訂單選項快照格式不一
  （一邊有群組「大小」、一邊群組空白），聚合 key 不同而分列；非訂單重複，
  正確總數為合併後 ×20（截圖當下）。
- 修法（不改真實訂單資料）：後端 `normalizeOptionSnapshot` 統一選項快照
  （群組寫進名稱如「大小：大」拆回群組/名稱、去空白）；`loadDaySummary`
  聚合前以菜單選項定義＋同日其他訂單快照補齊缺失群組，聚合 key 改為
  品名＋單價＋正規化選項組合（不以 itemId 分列）。總覽/幹部唯讀/複製文字/
  CSV/核銷/我的訂單選項標籤統一「群組：名稱 +$X」。
- 底部導覽：改 grid 等寬欄（`--nav-count` 由分頁數決定），6 分頁（管理員）
  與 7 分頁（臨時管理員啟動中）在 iPhone 寬度完整顯示，保留 safe-area
  與 68px 點擊高度；小螢幕縮圖示/字級。
- 測試：test-item-summary 新增截圖回歸（×17＋×3＋×2 三種快照格式合併、
  不同選項分列、總份數/金額不變）、validate 176/176、security 47/47、
  幹部/臨時管理員 52/52、靜態/push-gate/核銷明細/捲軸測試 PASS。
- 追加（同批 v21）：場次截止改為日期+時間（datetime-local，台北時間），
  可前一天晚上截止或延後到訂餐日之後，預設仍訂餐日 10:00；改訂餐日時
  截止同步平移保留相對偏移，搬移場次亦保留偏移。後端移除「截止須在
  訂餐日當天」限制（舊 HH:mm 仍相容），差距過大（晚於訂餐日 3 天以上
  或早於 7 天以上）只警告不硬擋，無效日期擋下。排程/學生列表/搬移
  顯示跨日時含日期；整週改截止維持每天時分並註明會覆蓋跨日設定。
- v21 部署完成（2026-12-17）：Worker deployment `d13ae5b9…`
  （plain_text vars/D1/VAPID secrets/Cron `0 * * * *` 保留，health/CORS/
  pushConfigured 驗證通過）；GitHub `a7ca7154…`（11 檔，不含個資/備份），
  Pages 線上 sw v21，app.js/styles.css/sw.js md5 與本機一致。
  正式臨時管理員驗證（測完硬刪除，users 回 40）：2026-12-17 蝦米飯
  品項整理蝦米便當（大小：大）合併為 ×20（原 ×17＋×3）、總份數 35、
  總額 $2,575 不變；跨日截止臨時場次（12/24 訂餐、12/23 21:00 截止）
  建立/儲存正確後已刪除。exception 379/379。

## 年度退場＋季回顧窗口制同步（2026-12-23）

- GitHub：`ffac90bb776eca06618000d9ef7428801f03f4ae`（9 檔：quarterly-report 新模組、
  handlers-core/index、frontend app/styles/sw、季回顧測試、push-gate 測試、API 文件）。
- Worker：`ordering-master-api` 已部署（esbuild bundle、plain_text vars＋D1、
  `keep_bindings:["secret_text"]` VAPID 三 secret 保留、Cron `0 * * * *` 確認仍在）。
  無 migration（季回顧動態計算，不用新表）。
- Pages：GitHub 連動部署，線上 sw `ordering-master-v22`，app.js md5 與本機一致。
- 內容：年度回顧至 2026-12-31 後退場（後端回 null，快照表保留）；季回顧窗口制
  （當季最後月 25 號公布、數據至 24 號、月底結束），2027 Q1 起，2026 Q4 不公布；
  遲交排名（百分位綜合分）＋補單排名（audit `created` 標記＋歷史推定）；
  不含取餐率/取消次數；Wrapped 動畫（轉場/數字滾動/逐列浮現/長條生長/漸層流動，
  reduced-motion 關閉）。
- 預覽：僅座號 05 看得到 2026 Q4 季回顧預覽（2026-10-01 至 12-22，標明預覽，
  年度保留並存），開關 `QUARTERLY_PREVIEW`，移除改 `enabled:false`。
- 測試：季回顧 32/32、年度 14/14、validate 176/176、security 47/47、
  exception 379/379、靜態/push-gate/session-modal/scroll PASS；
  officer 48 通過 4 失敗（測試當下週三 10:32 臨時管理員窗口啟動中，
  與本次變更無關的時間相依失敗）。
- 線上驗證：health ok、CORS 正式 origin 有 ACAO/惡意 origin 無；
  臨時非 05 帳號（座號 99）`getQuarterlyReport=null`、bootstrap 無季回顧、
  年度 2026 正常，測完硬刪除殘留 0、users 回 40。05 正式登入未驗（不改其密碼，
  本機已驗 05 預覽/非 05 擋下）；真機動畫與渲染待使用者實測。
- 預覽移除（2026-12-23 使用者看完預覽後指示）：`QUARTERLY_PREVIEW.enabled=false`，
  05 亦不再顯示季回顧；正式季回顧 2027-03-25（2027 Q1，數據至 3/24）自動出現。
  Worker 重新部署（etag 29e41f5b…，plain_text vars/D1/VAPID secrets/Cron 保留），
  前端無變更、sw 維持 v22。測試季回顧 32/32、年度 14/14、validate 176/176；
  線上 health ok，臨時帳號 `getQuarterlyReport=null`、bootstrap 無季回顧，
  測完硬刪除殘留 0、users 回 40。

## 通知門檻卡住修復（2026-12-28，sw v23）

- 使用者回報部分裝置卡在開啟通知環節。硬門檻保留（釘選＋通知缺一不可、
  無略過選項），只修卡住路徑，純前端（Worker 未改、不重部署）。
- 修復：`serviceWorker.ready` 加 4 秒逾時（註冊失敗可重試註冊，不再無限
  卡「正在檢查通知狀態」）；開啟通知明確 `Notification.requestPermission()`，
  依錯誤類型給中文下一步（封鎖→各裝置設定路徑、AbortError→網路、
  InvalidStateError→清舊訂閱自動重訂一次、iOS<16.4→更新系統），按鈕處理中
  狀態防連點；權限已允許但訂閱遺失時自動重新訂閱（手動關閉者以
  `meal.pushOptOut` 標記不自動重開）；前端有訂閱時主動同步後端
  （`pushSubscribe` 以 endpoint upsert，冪等），避免後端無紀錄被
  PUSH_REQUIRED 擋；gate 與通知說明加診斷行（裝置/桌面圖示/權限/訂閱/
  通知服務/版本，不含個資）；教學文案改為點本頁按鈕、iOS 封鎖路徑補
  「設定→訂餐通→通知」備選。
- 正式現況（2026-12-28 查 D1 彙總）：users 43、完成首次設定 38、停用 3；
  推播訂閱 36 台／34 人（Apple 20 台、Google FCM 16 台，2 人多裝置）；
  完成設定且未停用但無訂閱 4 人（卡住族群）。
- 測試：test-push-gate 新增逾時 reject、錯誤訊息、冪等靜態檢查 PASS；
  test-global-static PASS；validate 177/177（新增 pushSubscribe 冪等案例）、
  security 47/47、exception 379/379。
- Pages：sw.js 快取 `ordering-master-v22` → `v23`。

## 幹部入口 bug 修復（2026-12-29）

- 問題：`validateSession` 把 `user.role` 覆寫為有效身分後，`publicUser()` 再跑
  `effectiveRole()`，Officer/TempAdmin 落到預設 Student，`getBootstrap`/`getMe`
  回 `role=Student`，前端藏起「幹部」分頁與臨時管理員狀態區（後端權限本身正常）。
  正式現況：臨時管理員已指定 28、29 號，純幹部 0 人。
- 修復：`effectiveRole` 冪等化（已是 Officer/TempAdmin 直接回傳）；
  `validateSession` 對舊 Teacher 同時清幹部/臨時旗標，防重算誤判。
  前端無變更，sw 維持 v23。
- 測試：幹部/臨時管理員 63/63（新增 effectiveRole 冪等與
  getBootstrap/getMe 四身分 role 回歸）、security 47/47、exception 379/379；
  validate 176/177（「行事曆含新增事件」為跨月日期相依：新增 +3 天落在
  1 月、查詢 12 月，與本次變更無關）。
- Worker 重新部署（etag cdbd23a1…，plain_text vars/D1/VAPID secrets/Cron
  `0 * * * *` 保留驗證）；health ok、CORS 正式 origin 有 ACAO、
  pushConfigured true。
- 線上驗證：臨時幹部 98 號登入後 `getBootstrap`/`getMe` 皆回
  `role=Officer`（前端幹部分頁條件 `role==='Officer'||'TempAdmin'` 成立），
  `officerGetTodayOrders` 正常；驗證後硬刪除 98 號（含 4 筆 token），
  users 回 43、殘留 0。未改真實帳號資料。

## 班費總帳（2026-12-29，sw v24）

- 管理區新增「班費」分頁（僅 Admin 可見；幹部/學生/臨時管理員含啟動中
  後端 `FORBIDDEN`）。Migration 0008 新增 `fund_entries`（支出/期初調整/
  實點，軟刪除＋audit；支出只能刪自己登記的）。
- 兩個主數字：(1) 現在的錢 = 期初調整（可負，預設 0，未代填）+ 現金結清
  + 現金儲值 - 已登記支出 - 全班錢包儲值餘額；(2) 全部結算後公庫淨額
  = 現在的錢 + 應收欠費（未付清訂單＋自訂欠費）- 應付店家（今日＋未來
  已訂 - 今日起付店家登記；過去場次視為已付）。實點差額對盒子帳面現金
  （未扣錢包），不足紅字。聚合口徑見 docs/API.md（儲值抵欠款不重複、
  錢包/請客非現金、已刪除訂單視為已退款）。
- 正式現況（2026-12-29 臨時管理員驗證）：期初 0、現金結清 $25,851、
  儲值 $4,647、支出 $0、盒子帳面 $30,498、錢包餘額 $350（2 人）、
  現在的錢 $30,148、應收 $6,204、應付店家 $6,365、淨額 $29,987；
  尚未登記實點。驗證支出 $1 登記後刪除，臨時帳號硬刪除 users 回 43、
  fund_entries 0、殘留 0。使用者之後清算盒子再填期初調整/實點。
- 測試：test-fund 30/30、幹部 63/63、security 47/47、exception 379/379、
  global-static/push-gate PASS；validate 176/177（行事曆跨月日期相依，
  與本次無關）。Worker 部署保留 plain_text vars/D1/VAPID/Cron；
  Pages sw v24。GitHub commits a045ba7、8f86972、e972cb6、ac47c95。

## 班費總帳改版（2026-12-29，sw v25）

- 使用者定版口徑：錢盒 baseline 起點 $1,046（2026-12-29 實點，舊期初調整
  -$30,492 作廢保留不計）；之後繳款（現金結清/儲值/自訂欠費結清）自動加入
  錢盒，從錢盒拿錢登記支出扣錢盒；總結算餘額自動計算＝錢盒＋應收欠費
  －應付店家（今日＋未來已訂－今日起付店家登記）－儲值金（錢包餘額）
  －欠班費 $700（系統外應付，償還以支出 category=class_debt 登記）。
  退款如實：刪單現金自動扣錢盒、退錢包增儲值金。公式與口徑見 docs/API.md。
- Migration 0009 重建 fund_entries（新增 baseline/payable 型別、class_debt
  類別、meta_json 存 baseline 流入快照），已套正式 D1，舊 adjustment/count
  資料保留。正式初始化：baseline $1,046（inflow 快照 $30,498）＋欠班費
  $700，操作者座號 05，audit adminSetFundBaseline/adminSetFundClassDebt。
- 正式驗證（臨時管理員 99 號，測完硬刪除 users 回 43、殘留 0）：錢盒
  $1,046、應收 $6,145、應付店家 $6,365（今日 $3,550＋未來 $2,815）、
  儲值金 $291（2 人）、欠班費 $700、**總結算餘額 -$165**，與使用者手寫
  結算（補上 12/24 39 號未繳 $120 後）完全吻合。
- 測試：test-fund 38/38、幹部 63/63、security 47/47、exception 379/379、
  global-static/push-gate PASS；validate 176/177（行事曆跨月日期相依，
  與本次無關）。Worker 部署保留 plain_text vars/D1/VAPID（inherit）/Cron
  `0 * * * *`，health/CORS/pushConfigured 正常；Pages sw v25 線上確認。
  GitHub commit 794bf35b（後續實點顯示小修與本紀錄另推）。

## 現金退費退儲值（2026-12-30，sw v26）

- 使用者定版：「現金退費是要退成儲值金」。`refundOrder` 改為現金成分
  退成儲值金進錢包（寫 `Refund` 交易、備註「…（現金退費轉儲值）」），
  錢包成分退回錢包，請客折抵不退、部分繳費只退已繳；取消場次/刪單/
  請假取消共用此路徑，畫面退款總額與實際一致。班費聚合改含已刪除
  訂單現金成分（現金留在錢盒、儲值金負債增加，不重複扣錢盒；不要再
  登記退款支出）。
- 補退 2026-12-28 廣東仁記燒臘取消場次現金 $415 進錢包：11 號 $100、
  20 號 $105、24 號 $110（部分繳費）、31 號 $100，四人錢包原皆 $0，
  補退前查證無既有 Refund 紀錄；audit `adminRefundCashToWallet` 留痕。
  baseline 快照 inflowCents 同步 $30,498 → $31,108（+$610 歷史已刪訂單
  現金成分，audit `adminSyncFundBaselineInflow`），錢盒不變。
- 正式驗證（臨時管理員 99 號，測完硬刪除 users 回 43、殘留 0）：
  錢盒 $876（不變）、應收 $2,535、應付店家 $1,960、儲值金 $1,046
  （補退前 $631，+$415）、欠班費 $700、**總結算餘額 -$295**
  （補退前 $120，-$415）。Worker 部署保留 plain_text vars
  （ALLOWED_ORIGINS/APP_NAME/TIMEZONE）、D1 binding、VAPID secrets
  （inherit）、Cron `0 * * * *`；health ok、CORS 正式 origin 有 ACAO、
  pushConfigured true；Pages sw v26。
- 測試：test-fund 45/45、幹部 63/63、security 47/47、exception 379/379、
  global-static/push-gate PASS；validate 176/177（行事曆跨月日期相依，
  與本次無關）。

## 2027-01-02 每日菜單爬蟲三家原因與寫入加速（sw v27）

- 只有三家是來源本身：雄中合作社午餐菜單網站 2027-01 只列大家鐵路、
  太師傅、米寶三家（實抓 index.aspx 核對，DLKey 各一）；2027-02 與
  2027-12 該站無廠商。程式未寫死家數、無名稱對不上跳過問題。
- 修爬蟲月份：舊版月份欄位只改 AI 標籤、永遠抓當月，且指定廠商找不到
  時靜默改抓第一家。改為依選定年月 postback 查詢該月廠商，查無明確
  報錯；前端改月份自動重載廠商清單並顯示家數，sw v27。
- 寫入慢原因：匯入逐品項 SELECT+INSERT/UPDATE、逐日 SELECT+INSERT
  場次串行往返。改批次：記憶體驗證/去重、依店家預載既有品項與場次、
  db.batch 每批 50 句 upsert；已刪除場次不重建、同批重複後者覆蓋。
- 測試：test-crawl-import 本機 9/9（66 品項+22 場次匯入 119ms、
  重跑 upsert 不重複、價格更新、刪場次不重建）；exception 379/379、
  security 47/47、global-static PASS；validate 172/177，5 項失敗為
  年度回顧 2027-01-01 退場後日期相依舊測試，與本次無關。本機
  workerd 連學校站失敗（Node 直抓正常），爬蟲即時清單待正式部署後驗證。
- 三家 2027-01 菜單已依 PDF 整理於 imports/crawl-vendors-2027-01.json
  （gitignore；太師傅 12 天 36 項、米寶 12 天 36 項、大家鐵路週菜單
  12 天 12 項）。使用者 2027-01-02 核准部署與補匯入後核對正式 D1：
  三家已在「內訂」完整匯入（太師傅 36 項、米寶 36 項與整理檔逐項
  一致；大家鐵路 21 項涵蓋 1/1–1/29 平日週菜單，品名為全形括號
  變體），不需重複匯入以免同日重複品項；三家獨立店家列為舊資料
  已刪除狀態，未復活，爬蟲匯入本就整合至「內訂」加廠商前綴。
- 部署：GitHub commit 4239d8b（Pages 連動上線 sw v27 線上確認）；
  Worker 部署 etag c20e1838（plain_text vars/D1/VAPID inherit/Cron
  `0 * * * *` 保留驗證），health ok、CORS 正式 origin 有 ACAO。
- 正式驗證（臨時管理員 99 號，測完硬刪除 users 回 43、殘留 0）：
  lunchCrawlVendors 2027-01 回三家（大家鐵路、太師傅、米寶）；
  太師傅/米寶各 36 項重跑匯入 upsert createdItems 0、createdSessions 0，
  耗時 465ms/984ms（含網路往返）；adminGetDailyMenus 2027-01 共
  93 項（太師傅 36、米寶 36、大家鐵路 21）。
