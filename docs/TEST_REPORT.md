# 訂餐系統 v1 測試報告（2026-12-11）

> 測試全部在本機完成：`npx wrangler dev`（:8787）＋本地 D1（`ordering-master-db --local`）。
> 沒有推 GitHub、沒有部署到 Cloudflare、沒有動舊系統（舊系統 `git status` 乾淨，見最終回報）。

## 測試環境

- Node v24.22.1、wrangler 4.173.1
- 前置：`npx wrangler d1 migrations apply ordering-master-db --local`
  → `node scripts/seed.mjs --out /tmp/seed.sql`
  → `npx wrangler d1 execute ordering-master-db --local --file /tmp/seed.sql`
  （37 組帳號、3 家示範店家、5 品項；座號 05 為 Admin）
- 測試腳本：`scripts/validate.mjs`（功能）、`scripts/load-test.mjs`（壓力）、
  `scripts/security-test.mjs`（資安＋滲透）

## 1. 功能測試 — 108 通過，0 失敗

`node scripts/validate.mjs`：**108/108 PASS**

覆蓋：健康檢查、公開設定（`defaultPasswordHint=true`）、錯誤密碼登入失敗、
管理員與學生以預設密碼 `lunch1234` 登入、首次設定（拒絕與預設密碼相同的新密碼、
姓名＋新密碼、完成後 `mustChangePassword=false`、已完成者再次呼叫被拒）、
店家／品項新增（扁平 options、必選群組）、場次新增／公布／查看、訂餐／改單／
冪等鍵（同一鍵重送回同一訂單）、跨帳號改單被拒、儲值抵欠（$100 抵 $45+$30 欠單、
剩 $25 入錢包）、錢包抵扣下單、取消退款、現金結清、投票（3 票上限、重複店家被拒、
撤票）、QR + 4 位 PIN 核銷（PIN 4 位、QR payload 不含 PIN、錯誤 PIN 被拒、
正確 PIN 解析、重複使用被拒、取餐標記）、權限（學生呼叫管理員 API 被拒、
最後一位管理員不可被降級、重設密碼回預設密碼後可再登入）、整週截止（每天同一時分）、
行事曆／請假／欠費／推薦、備份匯出（不含密碼雜湊、pin_hash/code_hash、AI 金鑰）。

測試中發現並修掉的問題（見 §5）：`parseCutoff` 未定義、整週截止測試用錯週別、
`deleteOrder` 參數、`topUp` 抵欠語意、PIN 失敗計數跨次累積。

## 2. 壓力測試 — 全部通過

`node scripts/load-test.mjs`（最後一次執行結果）：

| 項目 | 結果 |
|---|---|
| 併發下單：同一學生同時下 20 次同一場次 | 成功 **1** 次，DUPLICATE/CONFLICT 19 次，其他失敗 0 次 → PASS |
| 錢包（儲值 $1000，下單 $50） | **$950**，恰好扣一次 → PASS |
| 該場次訂單數 | **1** 筆 → PASS |
| 併發結帳：同一筆訂單同時結帳 10 次 | 成功 **1** 次，其餘 CONFLICT/INVALID_INPUT 9 次 → PASS |
| 併發結帳後訂單狀態／錢包 | PaidWallet、錢包 $950（只扣一次） → PASS |
| 讀取延遲（各 50 次） | getBootstrap 中位數 27ms／p95 34ms／最大 55ms；getSession 中位數 28ms／p95 41ms／最大 69ms；adminGetDashboard 中位數 30ms／p95 39ms／最大 69ms；失敗 0 次 |

測試中發現並修掉的重大問題：金流併發重複扣款（見 §5 問題 1）。

## 3. 資安測試 — 46 通過，0 失敗

`node scripts/security-test.mjs`：**46/46 PASS**

- **SQL 注入**：登入（`' OR '1'='1`、`01' --`、密碼注入）、`getSession`、`adminResolveSeat`
  全部被拒；回應不洩漏 SQL 細節（無 `SQLITE_ERROR`／`near "`）。
- **XSS**：惡意店名／推薦／請假原因（含 `<script>alert(1)</script>`）寫入後不 500；
  回應 `Content-Type: application/json`，且有 `X-Content-Type-Options: nosniff`。
  前端人工檢查：`frontend/app.js` 全部 66 處 `esc()` 呼叫覆蓋使用者可控字串
  （店名、品項名、選項名、姓名、座號、交易備註、訂單資訊等皆經 `esc()`；
  未跳脫的插值只剩數字／布林／程式內固定字串）。`openConfirm`／`promptModal`／
  `statCard` 等舊系統未跳脫匯入點在新前端不存在。
- **越權**：學生呼叫 16 個管理員 API（總覽、帳號管理、設定、備份、廣播、建帳號、
  重設密碼、改角色、清除全部資料、儲值、PIN 解析、座號查詢、AI 辨識等）全被拒（403）；
  B 學生改／刪 A 學生訂單被拒；B 的 bootstrap／錢包歷史看不到 A 的資料。
- **師長權限邊界**：師長不可訂餐、不可看管理總覽；可新增行事曆事件。
- **登入暴力破解**：同一帳號＋IP 連續 5 次錯誤密碼後被鎖 15 分鐘（正確密碼也登入失敗，429 LOCKED）。
- **Token**：偽造／竄改／無 token 皆 401；改密碼後舊 token 失效（`auth_version`）。
- **PIN 猜測限制**：連續 5 次錯誤 PIN 後被鎖 15 分鐘（正確 PIN 也被拒）。
- **CORS**：`Origin: https://evil.example` 未取得 `Access-Control-Allow-Origin`；
  preflight 同樣未取得；回應不是 `*`。
  （測試中發現並修掉：`corsHeaders` 舊寫法會對任意來源回 `allowed[0]`，已改為只對
  allowlist 內的來源回傳該來源本身。）
- **敏感資料外洩**：`getPublicConfig`／登入回應不含密碼雜湊與 salt；備份不含 AI 金鑰與
  密碼雜湊；錯誤回應不含 stack／SQL 內部細節。

## 4. 滲透測試 — 46 項中與滲透相關者全數通過（併入 security-test.mjs）

以外部攻擊者角度測試的項目（皆在 `scripts/security-test.mjs`「滲透」段）：

| 攻擊嘗試 | 結果 |
|---|---|
| 未登入下單 | 被拒 |
| 偽造 QR code（隨機 64 hex）解析 | 被拒 |
| QR 重複使用 | 第一次成功，第二次被拒（一次有效） |
| 負數儲值（-$100） | 被拒 |
| 超大儲值（$9,999,999.99，超過上限） | 被拒 |
| 數量 0 下單 | 被拒 |
| 不存在的品項下單 | 被拒 |
| 學生呼叫全部管理員 API | 全被拒（403，見 §3） |
| A 學生改／刪 B 學生訂單 | 被拒（見 §3） |
| 登入注入、token 偽造、PIN 猜測 | 皆被拒（見 §3） |

未修掉、需使用者決策的已知殘留風險：

1. **無真正的使用者認證強度以外的防護**：預設密碼是共用的 `lunch1234`
   （照舊系統原樣保留，見 ARCHITECTURE.md）；首次登入強制改密碼是唯一的緩解。
   任何人拿到座號＋預設密碼即可登入尚未完成首次設定的帳號。
   這是舊系統的設計，新系統未擅自改掉；若要改，需使用者決定（例如改為一次性設定碼，
   但使用者已明確拒絕此方向）。
2. **記住密碼明文存 localStorage**（照舊系統原樣保留）；共用裝置上有被讀取的風險，
   是舊系統的行為，新系統未擅自改掉。
3. **無全域速率限制**：登入與 PIN 有帳號級鎖定（5 次／15 分鐘），但其他 API
   （如下單、投票）沒有全域 rate limit；上線前建議在 Cloudflare 儀表板加
   WAF／Rate Limiting 規則。
4. **QR code 為 64 hex 不透明隨機碼**：不可猜測，但掃碼畫面若被偷拍，5 分鐘內可被盜用；
   舊系統 QR 明文含 PIN 的問題已修掉（新 QR 不含 PIN），殘留風險與舊系統相同等級。

## 5. 測試中發現並修掉的問題

| # | 問題 | 嚴重度 | 修復 |
|---|---|---|---|
| 1 | **金流併發重複扣款**：`money.js` 原為「分階段 batch」——階段 A（扣錢）先提交，階段 B（寫訂單）再以 UNIQUE 擋重複；兩次併發下單的第二方會在第一方 INSERT 前讀到已扣款的餘額、通過階段 A 樂觀鎖，再於階段 B 撞 UNIQUE，錢已扣回不來。壓力測試證實：20 次併發下單，錢包 $1000→$900（應為 $950）。 | 高 | 改為「單一 batch＋快照一致的前置條件」（見 `worker/src/money.js` 開頭註解）：`settleOrder`／`refundOrder`／`topUp`／`settleCash` 四個函式全部寫入放同一 batch，每句 WHERE 綁同一快照（餘額＝舊值、訂單 EXISTS 新值、交易紀錄 `INSERT ... SELECT ... WHERE EXISTS`）；要嘛全部異動、要嘛全部 0 列。另以部分唯一索引 `idx_orders_unique_active` 兜底。修完重測：併發下單錢包 $950 恰好一次，併發結帳恰好成功 1 次。 |
| 2 | `corsHeaders` 對不在 allowlist 的來源仍回傳 `allowed[0]`（等於對任意來源放行第一個來源）。 | 中 | 只對 allowlist 內的來源回傳該來源本身；不在名單內不回 `Access-Control-Allow-Origin`。另補 `X-Content-Type-Options: nosniff`。 |
| 3 | `adminSaveSession` 仍呼叫已改名的 `parseCutoff`（應為 `cutoffMsForDate`），新增場次 500。 | 中 | 改呼叫 `cutoffMsForDate(orderDate, cutoffTime)`。 |
| 4 | `topUp` 抵欠條件寫成 `cutoff_at <= now`（截止前不抵），與舊 `fn_topup` 最終版語意不符（`order_date <= 今天`，含今日場次）。 | 中 | 改為 `s.order_date <= taipeiDateString()`；已對照舊 `schema.sql` L1206–1280 的最終版 `fn_topup` 核對。 |
| 5 | `adminResolveVerification` 誤植一行 `DELETE FROM login_attempts WHERE key = ?` 參照未定義的 `lockKey`，QR 解析 500。 | 中 | 刪除誤植行；正確的清除邏輯只留在 `adminResolvePin`（成功時清除該管理員 PIN 失敗計數）。 |
| 6 | seed 與測試重設 SQL 用錯欄名（`password_salt`／`is_active`／stores 的 `category`），migration 失敗。 | 低 | 統一為 migration 的欄名（`salt`／`is_disabled`；stores 無 `category`）。另修前端帳號停用按鈕誤用 `u.isActive`（應為 `u.isDisabled`）。 |
| 7 | 三支測試的重設 SQL 只清自己的 `T-`／`L-`／`S-` 店家，跨測試殘留的已開放場次會讓下一個測試的新場次自動開放，導致「公布數為 0」假失敗。 | 低 | 重設改為清除全部非種子店家（`NOT IN ('seed-store-1','seed-store-2','seed-store-3')`）。 |
| 8 | 測試腳本本身的 bug（非產品問題）：`admin.token` 應為 `admin.data.token`；`deleteOrder` 參數應為 `sessionId`；`order3.walletBalance || -1` 在 0 時誤判；師長帳號座號與種子帳號衝突、`adminDeleteUser` 是軟刪除故座號殘留。 | 低 | 腳本已修正；產品程式未因此改動（除第 6 項前端按鈕）。 |

## 6. 未測試項目（v1 範圍外，待後續）

- 前端在真實瀏覽器中的操作流程（本次只測 API；前端程式已寫好，未用瀏覽器逐頁點過）。
- Web Push 實際發送（需 VAPID 金鑰，未設定；程式在未設定時明確回 `not-configured`，不假裝發送）。
- AI 菜單辨識、雄中合作社爬蟲（需 API 金鑰／外部網站，未設定；未設定時明確報錯）。
- 雲端部署後的行為（本次只測本機 wrangler dev；D1 遠端、Pages、Cron Triggers 未跑）。
- 完整 live 資料遷移（備份檔不完整，見 MIGRATION.md；遷移工具只做過 dry-run）。

## 7. UI 升級＋功能補齊（2026-12-11，v1.1）

> 對照審計見 `docs/PARITY_AUDIT.md`（舊系統 91 項：補齊前已涵蓋 41／部分涵蓋 38／缺失 5；
> 補齊後已涵蓋 83／部分涵蓋 1（#22 手動刷新，刻意決策）／缺失 0／待金鑰 6／RFID 排除 1）。
> 本節測試全部在本機完成：`npx wrangler dev`（:8787）＋本地 D1（已重建，`migrations/0001`＋新增
> `migrations/0002_calendar_category.sql`，再 `seed.mjs` 37 組帳號）。
> 沒有推 GitHub、沒有部署到 Cloudflare、沒有動舊系統、沒有動正式 D1。

### 7.1 改了什麼

- **畫面升級**（`frontend/styles.css` 全面重寫，約 8.9 KB；`frontend/app.js` 渲染 HTML 配合）：
  現代手機 App 風格——品牌深綠 `#1e3a2f` 不變（theme-color 體系未動）、圓角 18px 卡片＋柔和陰影、
  漸層頁首＋錢包 pill、毛玻璃底部導覽＋作用中 pill、按鈕最小 44px、focus ring、
  底部滑出式 modal（含抓柄）、登入頁大 hero；手機直式優先，桌機以 720px 置中欄位呈現。
  訂餐頁改週／日分組折疊＋每場次即時截止倒數（1 秒更新，1 小時內紅字）；行事曆改月曆格狀檢視
  （分類色塊、選日面板）；錢包頁補我的訂單＋尚欠現金；管理後台各分頁版面同步整理。
  補上先前被引用但不存在的 PWA 圖示：`frontend/icons/icon-192.png`、`icon-512.png`、`favicon.svg`。
- **功能補齊**（後端 8 項＋前端 37 項入口，詳見 `docs/PARITY_AUDIT.md`「補齊紀錄」）：
  後端：師長 `calendarLogs` 權限、行事曆分類（migration 0002）、Cron 行事曆提醒（第 4 步）、
  Cron 固定店家補展開（第 5 步）、總覽 `dutyStudents`、請客場次欄位補齊、GitHub commits 合併進
  更新日誌、守門式線上備份還原、活動日誌豐富化（座號／姓名／中文類型／金額）。
  前端：管理後台全部缺口（場次編輯／搬移／關閉／刪除、請客場次、固定店家、補單／改單、取消訂單、
  刪除帳號、免值日、調帳、週結算、部分繳費、批次品項／調價、品項編輯器、AI 辨識／爬蟲匯入、
  AI 設定、公告、廣播、日誌管理、備份還原、推薦管理、值日指派、逾期清單、單日彙總、安裝按鈕），
  以及行事曆 CRUD／月曆格／異動紀錄／我的請假、錢包訂單清單、核銷照片掃碼、師長導覽。
  順手修掉 3 個舊 bug：菜單頁誤讀 `c.menuItems` 致品項全不顯示、設定頁誤讀
  `state.admin.settings.settings` 致欄位全空且儲存可能歸零投票上限、新增場次 handler 用錯
  `date:` 欄位致 prompt 新增場次失效。

### 7.2 測試結果（全部通過）

| 腳本 | 結果 |
|---|---|
| `node scripts/validate.mjs`（功能，舊 108 項） | **108/108 PASS**（重跑，補齊後無迴歸） |
| `node scripts/validate-parity.mjs`（新增，專測補齊行為） | **28/28 PASS**：行事曆分類寫入／更新／非法分類拒絕、總覽 `dutyStudents`、請客場次欄位（`storeName`／`cutoffTime`／`isOpen`／`treatRemaining`／`totalFree`）、日誌帶 `id` 且可新增／刪除、備份還原 dry-run／格式錯誤拒絕／無確認字串拒絕、活動日誌含 `actorSeatNo`／`actorName`／`actionLabel` |
| `node scripts/load-test.mjs`（壓力） | **通過**：併發下單 20 次只成功 1 次、錢包 $950 恰好扣一次、併發結帳 10 次只成功 1 次；讀取中位數 getBootstrap 28ms／getSession 27ms／adminGetDashboard 31ms，失敗 0 次 |
| `node scripts/security-test.mjs`（資安＋滲透） | **46/46 PASS**（重跑，補齊後無迴歸） |
| `node --check`（全部 JS） | 前端 `app.js`、Worker 全部 handler、`validate-parity.mjs` 全過 |
| 前端靜態檔案 | 本機 `http.server` 驗證 `index.html`／`styles.css`／`app.js`／`manifest.json`／`icons/icon-192.png` 皆 200 |

### 7.3 本輪測試中發現的事項（已處理／待追蹤）

| # | 事項 | 處理 |
|---|---|---|
| 1 | 後端子代理驗證時在本機留了一個 wrangler dev 在跑（:8787），本輪啟動新伺服器時撞 port；另本機 D1 曾被其驗證流程改動（管理員密碼、測試帳號、還原寫入）。 | 非產品問題。已 kill 舊伺服器、刪除本機 D1 state 後重建（migrations＋seed），再跑全部測試。 |
| 2 | 值日生人數：舊邏輯每天取 2 位，任務描述寫「通常 1 位」。 | 照舊邏輯維持 2 位（架構重寫、功能與舊一致）；若使用者要改 1 位再調整。 |
| 3 | `getChangelog` 的 GitHub 合併成功路徑無法在本機實證：本機 workerd 對 `api.github.com` 的 fetch 因沙箱 TLS 問題失敗（curl 同網址則 200），失敗退回 DB 日誌的路徑已實證；成功路徑以 mock 單元測試驗證通過。 | 部署後在正式環境實測一次（正式 Workers 對外 fetch 正常）。 |
| 4 | Cron 第 5 步（固定店家補展開）在無 VAPID 時也會跑。 | 刻意如此：舊 `api/cron.js` 的 `materializeRecurring` 本來就不依賴推播設定；若維持「無 VAPID 整個 runCron 不跑」，#19 在未設金鑰環境永遠不生效。 |

### 7.4 仍待使用者決定的事（與 v1 相同，未變）

- AI 金鑰（Gemini／OpenAI）與 VAPID 金鑰仍未設定：AI 辨識／爬蟲／推播功能程式與前端入口皆已就緒，
  未設定時明確報錯、不假裝運作；需使用者提供金鑰才能實際使用。
- 無全域速率限制（建議 Cloudflare WAF／Rate Limiting，見 §4）。
- 共用預設密碼 `lunch1234` 與記住密碼明文存 localStorage（照舊系統保留，見 §4）。

## 場次大複查測試（2026-12-13）

validate 131/131、parity 56/56、security 46/46、exception 379/379、load 通過、push 8/8、annual 14/14、session-modal/global-static/session-settings PASS。正式臨時帳號生命週期測試完成並清理至 baseline。
