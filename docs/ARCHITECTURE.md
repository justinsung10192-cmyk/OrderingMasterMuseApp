# 訂餐系統重建 — 架構文件（v1）

> **範圍（使用者 2026-12-11 糾正）：架構重寫，實際功能要一樣。** 使用者看得到的功能、
> 流程、操作方式都跟舊系統一樣；只改底層（Cloudflare Workers + D1、金額整數分、
> D1 batch 交易＋樂觀鎖、取消定時輪詢、參數化查詢、輸出跳脫、索引與分頁等效率與底層修正）。
> 不要再把「取消共用預設密碼」或「不存密碼」當作改進成果——這兩項已改回舊系統原樣。

## 1. 部署架構

| 層 | 舊系統 | 新系統 v1 |
|---|---|---|
| 前端 | Vite + Tailwind，部署 Vercel | 靜態 HTML/CSS/Vanilla JS，Cloudflare Pages（無建置步驟） |
| 後端 | Vercel Serverless `api/gas.js` 單一 POST `{action, data, token}` | Cloudflare Workers `worker/src/index.js`，**同一合約** POST `/api/gas {action, data, token}`，另加 `GET /api/health` |
| 資料庫 | Supabase PostgreSQL + plpgsql 函式 | Cloudflare D1（SQLite），邏輯全部搬進 Worker JS |
| 排程 | Supabase pg_cron + pg_net 呼叫 `/api/cron?secret=…` | Workers Cron Triggers（每小時，`wrangler.toml` 的 `triggers.crons`，部署時取消註解） |
| 推播 | Web Push / VAPID（後端 Node `web-push`） | Web Push / VAPID（Worker 內 WebCrypto 實作 ES256 JWT、ECDH/HKDF/AES-128-GCM，`worker/src/push.js`）；未設定金鑰時回傳 not-configured、前端隱藏開關 |

- Worker 名稱：`ordering-master-api`；D1 名稱：`ordering-master-db`（`database_id` 目前為佔位，部署時建立後填回）。
- CORS：只允許 `ALLOWED_ORIGINS` 環境變數列出的來源（逗號分隔），不用 `*`。
- Supabase 只當「舊資料來源」用於遷移，新系統 runtime 不依賴 Supabase / Vercel。

## 2. 資料表（D1，`migrations/0001_init.sql`，24 張表）

`classes`、`users`、`auth_tokens`、`login_attempts`、`idempotency_keys`、`stores`、
`menu_items`、`recurring_menu`、`sessions`、`holidays`、`duty_assignments`、`orders`、
`transactions`、`verification_records`、`votes`、`push_subscriptions`、`app_settings`、
`calendar_events`、`calendar_event_logs`、`custom_debts`、`leave_requests`、
`menu_recommendations`、`changelog`、`audit_log`。

**沒有 RFID 表**（使用者要求：新系統完全不要 RFID；舊備份的 `rfid_cards`/`rfid_events` 遷移時直接忽略）。

關鍵設計決策：
- **金額一律 INTEGER「分」**：杜絕舊 `numeric(10,2)` + JS `round2` 的浮點誤差。
- **ID 一律 TEXT（`crypto.randomUUID()`）**：不用可預測連續 bigint；舊 bigint id 只留 `legacy_id` 供遷移對帳。
- **時間一律 UTC epoch 毫秒（`*_at`）＋ ISO 文字（`cutoff_iso` 供顯示）**；週別一律由 Worker 以 `Intl` Asia/Taipei 計算，不再手動 +8 小時。
- **唯一約束寫進 schema**（舊系統靠程式碼先查再寫入，有競態）：未刪除訂單 `(session_id, user_id)` 唯一（部分索引）、投票 `(user_id, week_label, store_id)` 唯一、店家 `(class_id, name)` 唯一等。
- 所有外鍵欄位有索引；D1 不強制 FK，完整性由 Worker 交易保證。

## 3. 認證與權限（功能照舊，底層補強）

- **預設密碼照舊**：37 組帳號預設密碼一律 `lunch1234`，首次登入強制設定姓名與新密碼（`completeSetup`；新密碼不可等於預設密碼、至少 8 字元）。密碼雜湊 PBKDF2-SHA256 100000 次；**已驗證舊演算法細節**：舊系統 Node 端 `pbkdf2Sync(password, salt字串, …)`，salt 是「16 進位字串本身」當 UTF-8 位元組（不是 hex 解碼）。`PBKDF2('lunch1234', '3f9c2e7a1b5d8f0e6a4c2b8d9e7f1a3c') = ebcc41fc7a43d42d6b6b61b1817574e0ec01880db44ae9a58c926b883d03e537`，與舊種子雜湊一致，舊雜湊遷移後可直接沿用登入。使用者改密碼後改用每人隨機 salt。
- **記住密碼照舊**：勾選時座號與密碼以明文 JSON 存 `localStorage['meal.remember']`，下次自動帶入；token 存 `localStorage['meal.token']`。與舊系統行為一致。
- Token：32 bytes 隨機、只存 SHA-256 雜湊、6 小時效期；`validateSession` 比對 `auth_version`（舊系統 `bumpAuthVersion` 寫了卻未在 validate 檢查，現已補上），改密碼／重設／停用後舊 token 全失效。
- **登入限流（底層新增）**：每帳號＋IP 雜湊 5 次失敗鎖 15 分鐘（`login_attempts` 表）。舊系統登入無任何限流。
- 權限模型：`PUBLIC`（`getPublicConfig`、`login`）、`ADMIN` 白名單、`TEACHER_ALLOWED`（行事曆＋個人設定）；路由層統一守衛，`must_change_password` 者除 `completeSetup`／`logout` 外一律擋下。

## 4. 金流原子性（D1 無 Postgres function）

- D1 無預存程序與列鎖：金流改用「分階段、每階段先驗證再往下寫」＋錢包餘額／請客額度條件式 UPDATE（`WHERE wallet_balance_cents = 舊值`）樂觀鎖，`changes=0` 視為並發衝突回傳 409（`worker/src/money.js`）。注意：不可把樂觀鎖 UPDATE 與交易紀錄放在同一次 `db.batch()` 再事後檢查——D1 batch 會提交已執行的語句，事後檢查無法 rollback，併發下失敗方仍會寫入重複交易紀錄（此寫法在壓力測試前已被抓出並修正，見 `docs/TEST_REPORT.md`）。
- 退款改**軟刪除**（`is_deleted=1`），保留對帳鏈；舊 `fn_refund_order` 是硬 `DELETE FROM orders`，交易斷鏈（`ON DELETE SET NULL`）。
- 下單支援冪等鍵（重複提交不重複扣款）；`fn_topup` 只抵已截止場次的欠單；`fn_partial_pay` 回傳型別統一為結構化數字。
- 請客額度：`sessions.treat_used_cents` 在同一 batch 內以 `WHERE treat_used_cents = 舊值` 更新，防超額請客（舊版 `fn_settle_order` 有版本未更新 `treat_used`，額度形同虛設）。

## 5. 核銷（QR + 4 位 PIN，功能照舊、底層修正）

- QR 只帶不透明 code（32 bytes 隨機，雜湊儲存），payload 內沒有 PIN；舊系統 QR payload 明文內含 PIN。
- PIN 為 4 位（舊系統程式實際產生 6 位、文件寫 4 位，不一致；使用者指定 4 位），現場輸入備援，與 code 分開儲存；同一 PIN 有多筆 Pending 時視為 ambiguous 而拒絕，須改用 QR 或座號查詢；每筆紀錄失敗嘗試 ≥5 次即作廢；皆 5 分鐘效期、一次有效。
- `createVerification` 會驗證場次已開放、是今日場次、本人有該場次訂單（舊系統只驗場次存在）。
- 核銷解析以 `UPDATE … WHERE status='Pending'` 的 `changes` 數判斷，避免雙重核銷競態。

## 6. 效率修正（只列會影響架構的關鍵項）

舊系統審計（2026-12-11，三個子代理唯讀審計，詳見下方第 8 節）中影響新架構的關鍵項：

| 問題 | 舊證據 | 新做法 |
|---|---|---|
| 前端整包重抓 bootstrap、無分頁 | `getBootstrap` 全量；錢包／歷程／帳號全量渲染 | `getBootstrap` 只取前後 7/21 天場次（上限 200 筆）、訂單上限 100 筆；錢包歷史分頁（每頁 50 筆）；備份分頁匯出（每頁 500 筆） |
| 後端逐筆 await 迴圈寫入 | `adminSettleWeek` 逐人 RPC；批次調價逐品項 update | 批次寫入改 `db.batch()` 一次交易 |
| N+1／重複查詢 | 投票後重查全週票數；`getAppSetting` 先查再寫 | 單一查詢取場次菜單；設定讀寫合併 |
| 備份 `select('*')` 無分頁 | 正是備份被截斷在 1000 筆的原因 | `adminExportBackup` 分頁匯出 |
| 截止時間漂移（確認的 bug） | 編輯場次時把 UTC 時間 slice 填入 `datetime-local`，每編輯一次提前 8 小時 | 截止一律以「日期＋HH:mm（台灣時間）」計算（`cutoffMsForDate`）；整週截止改為「每天同一時分」分別計算（舊版把同一絕對時間戳套到整週，週日場次在週一就截止） |
| 週次計算非 ISO 週 | `weekLabelOf` 以 1/1 所在週為第一週 | 週別由 Worker 以 `Intl` Asia/Taipei 統一計算 |
| 投票 3 票上限靠先查再寫 | 並發可投出第 4 票 | 唯一約束＋條件式寫入，衝突回 409 |
| 歷程／管理操作無 audit log | 只有行事曆有 log | 全部管理員寫入操作寫統一 `audit_log` |

## 7. 保留原樣的功能（對照舊系統功能清單）

登入／預設密碼／首次設定／記住密碼；訂餐（週別→日期→場次、客製選項必選群組、備註 120 字、使用儲值金開關、純儲值模式、請客場次）；改單／取消；錢包（儲值、現金結清、週結算、手動調帳、部分繳費）；QR + PIN 核銷（掃碼／PIN／座號、取餐標記、結帳）；投票（每週 3 票、可撤票、推薦店家）；菜單管理（店家資料夾、品項、客製選項、素食標記、批次調價、批次新增）；每日菜單（AI 辨識匯入月菜單、廠商菜單爬蟲）；排程（上下週、放假、公布本週、整週截止、每日固定店家）；帳號管理（新增／角色／停用／刪除／重設密碼／儲值／調帳／免值日）；統計（總覽、當日彙總、CSV 匯出、欠繳名單）；行事曆（月檢視、分類、AI 辨識新增、歷史紀錄）；請假（當日 09:00 前、批准取消訂單退費）；自訂欠費；更新日誌；推播（開關、廣播）；AI 菜單辨識（Gemini/OpenAI，可選模組，未設定金鑰時明確報錯）；備份還原（還原拒絕線上直接覆寫，改走離線遷移工具）；值日；危險操作（清除全部資料需輸入 `RESET-ALL`）。

**不做的**：RFID（使用者要求完全不要：無表、無 API、無前端、無韌體）。

## 8. 審計摘要（舊系統，唯讀，未修改、未 push、未部署）

三個審計子代理 2026-12-11 完成（前端＋功能／後端／資料庫＋遷移）。完整發現見各子代理回報；以下只列影響新架構的關鍵項（其餘細節不抄）：

- **資料庫**：`supabase/schema.sql`（1504 行）是建表＋種子＋歷次修補函式的大雜燴；最終有效金流函式 7 個但重複定義 16 次；21 個 `migration_*.sql` 無版本順序；RLS 在 `schema.sql` 內完全未啟用；種子 37 人共用固定 salt＋同一雜湊（密碼皆 `lunch1234`）、座號 05 為 Admin；`fn_refund_order` 硬 DELETE 斷鏈；`fn_topup` 早期版會抵未來未到期訂單；`fn_partial_pay` 回傳型別不一致；重跑 `schema.sql` 不安全。
- **後端**：金流核心已盡量用 RPC＋`FOR UPDATE`，但仍有大量先查再寫競態；`calendarAiRecognize` 漏出 ADMIN 白名單（學生可呼叫消耗 AI 配額，新版已補入 ADMIN）；`adminPartialPay` 未驗訂單歸屬（新版已驗）；PIN 6 位、QR 明文含 PIN、無嘗試限制（新版已改）；`service_role` 全後端共用、權限全靠 JS 白名單；`adminResetAllData`／`adminRestoreBackup` 無操作 log（新版有 `audit_log`）；備份匯出 `app_settings` 明文 API Key 與 `verification_records` payload（含明文 PIN）——新版備份匯出仍需注意：`adminExportBackup` 目前匯出訂單／交易／場次／菜單／使用者（不含密碼雜湊）與設定；**設定中的 AI 金鑰不應隨備份外流**，見測試報告 S-備份。
- **前端**：30 秒輪詢不存在（唯一 `setInterval` 是 1 秒倒數）；每次切頁整包重抓 `getBootstrap`；`busy()` 只加 CSS class 不擋重複點擊（新版前端提交按鈕加 disabled、後端冪等鍵）；截止編輯漂移 8 小時（已修）；Service Worker 無快取（新版有 app shell 快取）。

## 9. 測試

見 `scripts/validate.mjs`（功能 E2E）、`scripts/load-test.mjs`（壓力／併發）、
`scripts/security-test.mjs`（資安＋滲透）。測試結果見 `docs/TEST_REPORT.md`。
測試全部在本機／本地 D1 做，不推 GitHub、不部署、不動舊系統。
