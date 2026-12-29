# API 清單（v1）

合約：`POST /api/gas`，body `{action, data, token}`，回應 `{ok, data}` 或 `{ok:false, error, code}`。
動作名稱與舊系統 `api/gas.js` 相同；另加 `GET /api/health`。
權限：P=公開（不需登入）、A=管理員（或啟動中的臨時管理員日常管理）、S=登入即可。身分僅學生 `Student`／幹部 `Officer`／臨時管理員 `TempAdmin`／管理員 `Admin`（老師身分已於 2026-12-17 移除）。

## 認證（`worker/src/handlers-core.js`）

| 動作 | 權限 | 說明 |
|---|---|---|
| `getPublicConfig` | P | 班級名稱、純儲值模式、VAPID 公鑰、`defaultPasswordHint: true` |
| `login` | P | `{studentNo, password}` → `{token, user}`；5 次失敗鎖 15 分鐘 |
| `completeSetup` | S（需 `must_change_password`） | `{studentName, password}`；新密碼 ≥8 字元且不可等於預設密碼；回傳新 token |
| `updateProfile` | S | 改姓名 |
| `changePassword` | S | 舊密碼驗證；新密碼 ≥8 且不可等於預設密碼；回傳新 token |
| `logout` | S | 銷毀目前 token |
| `getMe` | S | 目前登入者＋班級設定 |
| `getBootstrap` | S | 場次（前後 7/21 天，上限 200 筆）、我的訂單（上限 100 筆）、店家、投票、放假、公告、`reviewMode`/`annualReport`/`quarterlyReport`（見回顧章節） |
| `getAnnualReport` | S | 本人年度回顧；2026-12-31 過完後回 `null`（退場） |
| `getQuarterlyReport` | S | 本人季回顧；僅公布窗口（或座號 05 預覽）回傳，否則 `null` |
| `getSession` | S | 單一場次＋菜單＋我的訂單 |

## 訂單／錢包／核銷／投票／菜單

| 動作 | 權限 | 說明 |
|---|---|---|
| `placeOrder` | S | 下單；支援 `idempotencyKey`；純儲值模式餘額不足拒單 |
| `updateOrder` | S | 截止前改單（先退舊單錢包已付再重扣，保留已繳現金） |
| `deleteOrder` | S | 取消訂單並退款（軟刪除） |
| `adminCancelOrder` | A | 管理員取消指定訂單並退款 |
| `adminGetOrderContext` | A | 管理員補單上下文 |
| `adminEditOrder` | A | 管理員補單／改單（不受截止限制）；audit detail 帶 `created:true/false` 區分新建（補單）/改單 |
| `getWalletHistory` | S | 交易紀錄分頁（`offset`，每頁 50 筆）＋我的訂單 |
| `adminTopUp` | A | 儲值（只抵已截止場次欠單，剩餘入錢包） |
| `adminSettleCash` | A | 現金結清（優先以錢包餘額抵欠費） |
| `adminPreviewSettleWeek` | A | 週結算預覽（週別/日期範圍/場次/待結算筆數與金額/錢包與現金拆分/是否未來週；不寫入） |
| `adminSettleWeek` | A | 週結算；必須先預覽並帶 `confirm=true`、預期筆數/金額，未來週另需 `confirmFutureWeek=true`，資料變動會要求重新預覽 |
| `adminManualBalance` | A | 手動調帳（調後餘額不可 < 0） |
| `adminPartialPay` | A | 部分繳費（驗訂單歸屬與金額上限） |
| `createVerification` | S | 產生 QR + 4 位 PIN（`{type: 'pay' \| 'pickup', sessionId?}`，5 分鐘效期） |
| `adminResolveVerification` | A | 以 QR code 解析（一次有效） |
| `adminResolvePin` | A | 以 4 位 PIN 解析（多筆 Pending 時拒絕） |
| `adminResolveSeat` | A | 以座號查詢（取餐／結帳上下文） |
| `adminConfirmPickup` | A | 取餐標記 |
| `getVotes` | S | 本週投票狀況 |
| `castVote` / `removeVote` | S | 投票／撤票（每週 3 票） |
| `adminCatalog` | A | 店家＋品項目錄 |
| `adminSaveStore` / `adminDeleteStore` | A | 店家新增／刪除（軟刪除） |
| `adminSaveMenuItem` / `adminDeleteMenuItem` / `adminSetItemActive` | A | 品項新增／刪除／啟停 |
| `adminBatchSaveMenuItems` / `adminBatchAdjustPrice` | A | 批次新增／批次調價 |
| `adminGetDailyMenus` / `adminDeleteDailyMenu` / `adminDeleteDailyMenuItem` / `adminClearDailyMenus` | A | 每日菜單查詢／刪除／清除 |
| `adminImportMonthlyMenu` / `adminImportVendorMenu` | A | 匯入月菜單／廠商菜單（AI 辨識結果） |

## 場次排程（`worker/src/handlers-admin.js`）

`adminSaveSession`（新增／修改；`cutoffTime` 為 `HH:mm`，以場次日期當日台灣時間計算；
`isTreat`＋`treatCap` 為請客場次）、`adminUpdateSessionCutoff`（`HH:mm`，不可設為過去）、
`adminUpdateSessionDate`（搬移日期，保留時分，新截止不可為過去）、
`adminSetWeekCutoff`（整週改截止：**每天同一時分**分別計算）、
`adminCloseSession`、`adminDeleteSession`（含退款）、`adminPublishWeek`、
`adminSetHoliday` / `adminRemoveHoliday`、`adminGetWeekSchedule`、
`adminSaveRecurring` / `adminClearRecurring`（每日固定店家）。

## 管理後台

`adminGetDashboard`、`adminGetDaySummary`、`adminGetActivityLog`（統一 `audit_log`，分頁）、
`adminListUsers`、`adminCreateUser`（管理員輸入初始密碼 ≥8 字元）、
`adminSetUserDisabled`、`adminDeleteUser`（軟刪除：停用，歷史保留）、
`adminResetPassword`（重設為預設密碼 `lunch1234`，下次登入須重新設定）、
`adminSetRole`（至少留 1 位啟用管理員）、`adminGetSettings` / `adminSaveSettings`（只更新有傳的欄位）、
`adminGetOverdueList`、`adminResetAllData`（需 `confirm='RESET-ALL'`）、
`adminSetDutyExempt` / `adminSetDuty` / `adminClearDuty`、
`adminExportBackup`（分頁匯出，每頁 500 筆；密碼雜湊／PIN／QR 雜湊／AI 金鑰已剔除）、
`adminRestoreBackup`（501：拒絕線上直接覆寫，改走離線遷移工具）、
`adminAddChangelog` / `adminDeleteChangelog`、`adminGetTreatSessions`。

## 行事曆／請假／推薦／欠費／更新日誌（`worker/src/handlers-extra.js`）

`calendarList` / `calendarCreate` / `calendarUpdate` / `calendarDelete` / `calendarLogs` /
`calendarAiRecognize`（**A**；舊系統 gas.js 漏列，學生可呼叫，新版已補入 ADMIN）、
`createLeave` / `listLeave` / `adminListLeave` / `adminResolveLeave`（批准後取消當日訂單並退費）、
`createRecommendation` / `listRecommendations` / `adminDeleteRecommendation`、
`debtList` / `debtCreate`（以 `seatNo` 指定對象）/ `debtSettle`（僅新增者可核銷）/ `debtDelete`（僅新增者可刪除）、
`getChangelog`。

## 推播／AI／爬蟲

`pushSubscribe` / `pushUnsubscribe`（S）、`adminGetPushStatus` / `adminBroadcast`（A）、
`aiRecognizeMenu` / `aiRecognizeMonthlyMenu`（A；需 Gemini 或 OpenAI 金鑰，未設定時明確報錯）、
`aiGetSettings` / `aiSaveSettings`（A；金鑰只存後端，不回傳）、
`lunchCrawlVendors` / `lunchCrawlMenu`（A；雄中合作社午餐菜單網站，廠商清單＋PDF 再送 AI 辨識）。

## 錯誤碼

`INVALID_INPUT`（400）、`UNAUTHORIZED`（401）、`FORBIDDEN`（403）、`NOT_FOUND`（404）、
`CONFLICT`（409，並發衝突／重複）、`LOCKED`（429，登入鎖定）、`CUTOFF_PASSED`、`CLOSED`、
`INSUFFICIENT_BALANCE`、`NOT_CONFIGURED`（AI／推播未設定）、`NOT_SUPPORTED`（501）。
伺服器未預期錯誤一律回 500 通用訊息，不洩漏內部細節。

## 場次設定補充（2026-12-13）

- 週別與舊系統一致：W1 為 1 月 1 日所在週的週一（2026-12-14 = `2026-W51`）。週作用以日期範圍為準，涵蓋既有錯誤 `week_label`；不存在週別（如 `2026-W99`）回 `INVALID_INPUT`。
- `adminSaveSession`：同店同日重複需 `allowDuplicate=true`，否則 `DUPLICATE_SESSION`；已有訂單且改店家／日期／請客需 `confirmExistingOrders=true`，否則 `CONFIRM_REQUIRED`；回傳 `menuCount`、`isHoliday`、`warnings`、`orderCount`。
- `adminPublishWeek`：只公布今天起草稿；空菜單需 `confirmEmptyMenu=true`；回傳 published／skipped／push 統計。
- `adminReopenSession`：重新開放已關閉場次；截止已過需 `confirmPastCutoff=true`。
- `adminGetWeekSchedule`：回傳 dates、friendlyLabel、summary，場次含 status／menuCount／orderCount／isHoliday；店家含一般／每日菜單數。漸進載入可帶 `part=core`（先回場次／店家／放假，menuCount／orderCount 為 null、partial=true）再帶 `part=extras`（後補 sessionExtras 空菜單／訂單數、店家菜單數、固定店家、summaryPatch）；不帶 part 為完整回傳。
- 每日菜單：`adminImportMonthlyMenu` 與廠商 entries 匯入會建立草稿場次；`adminGetDailyMenus` 回傳 days 分組與空菜單場次數。

## 門檻與身分補充（2026-12-16，2026-12-17 修訂）

- `PUSH_REQUIRED`（403）：帳號無 push 訂閱時主要寫入操作被拒；登入/首次設定/
  推播訂閱/公開設定/登出/bootstrap/唯讀查詢豁免。前端另以 standalone + 本機
  訂閱 + 通知權限做全屏門檻（standalone 後端無法驗證）。
- 身分選單直接四選一：`adminCreateUser` 與 `adminSetRole` 的 `role` 可為
  `Student`／`Officer`／`TempAdmin`／`Admin`；傳入 `Teacher` 一律拒絕，
  舊 Teacher 資料有效身分降為 Student（migration 0007 轉正並清 token）。
  不能變更自己的身分；最後一位管理員不可降級。
- `Officer`（幹部）只能唯讀當日訂單：`officerGetTodayOrders`
  （幹部/臨時管理員/管理員，固定今日，不含錢包總額/未繳名單）、
  `getTempAdminStatus`（同上）。
- `TempAdmin`（臨時管理員）未啟動時同幹部唯讀；週一至週五、非放假、
  管理員 10:00 前未活動時 10:00–14:00 自動啟動。
  可執行日常管理 action，但 `adminSetRole`、`adminSetTempAdminAuthorized`、
  `adminCreateUser`、`adminDeleteUser`、`adminSetUserDisabled`、`adminResetPassword`、
  `adminResetAllData`、`adminRestoreBackup`、`adminExportBackup`、`aiSaveSettings`、
  `adminSaveSettings` 一律 `FORBIDDEN`；寫入操作 audit 另記 `tempAdminAction`。
- `adminSetTempAdminAuthorized`（僅 Admin）保留相容：`authorized=true` 等同
  改身分為 `TempAdmin`，`false` 將臨時管理員降回幹部；主入口是身分選單。

## 回顧：年度退場＋季回顧（2026-12-23）

- 年度回顧顯示至 2026-12-31 23:59（Asia/Taipei），2027-01-01 起公布欄入口消失、
  `getAnnualReport` 與 bootstrap `annualReport` 後端回 `null`。快照表
  `user_annual_reports` 保留不刪（備份/還原相容）。
- 季回顧窗口制：當季最後一個月 **25 號公布、數據結算至 24 號（含）、月底結束消失**
  （1-3 月季：3/25-3/31，數據至 3/24；4-6 月 6/25-6/30 至 6/24；7-9 月 9/25-9/30
  至 9/24；10-12 月 12/25-12/31 至 12/24）。非窗口期間不顯示入口、後端不回。
  季回顧自 **2027 Q1（2027-03-25）** 才開始；2026 Q4 不公布（12/25-12/31 只看年度），
  2027-01-01 至 2027-03-24 無任何回顧。啟用下限常數 `QUARTERLY_FIRST`。
- 預覽開關 `QUARTERLY_PREVIEW`（`worker/src/quarterly-report.js`）：僅座號 05
  看得到 2026 Q4 季回顧預覽（數據 2026-10-01 至 2026-12-22，標明「預覽」，
  年度回顧保留並存）；其他帳號後端不回。移除方式：`enabled:false` 或刪預覽分支。
- 季回顧內容：本人訂餐次數/天數/總消費/平均每單/份數、最常店家與餐點（次數金額）、
  季內 3 個月趨勢、星期分布、最活躍月/星期、與全班平均比較；
  排名：訂餐次數/總消費/訂餐天數/熱門店家/熱門品項 Top 5（座號+姓名+數值，同分同名次）。
  **不含取餐率、取消次數**（使用者指定移除）。本人詳細只看自己；未完成首次設定不顯示
  （路由層 `MUST_CHANGE_PASSWORD` 統一擋）。
- 飯錢遲交排名（使用者明確要求公開座號+姓名）：該季（結算至 24 號）未刪除訂單中，
  訂餐日當天結束前未付清者為遲交。付清時間以 `transactions` 對該 order 的付款類交易
  最後一筆判定（Cash 部分繳費/儲值抵欠款、Wallet 現金結清錢包抵扣；排除下單寫入的
  Cash「現金未繳」標記、Refund、Treat、TopUp）；查不到付款交易但狀態已付清
  （純現金結清不寫交易）用 `orders.updated_at`；仍未付清天數算到數據截止日。
  三面向：欠費次數（遲交筆數）、欠費時間（每筆「付清日-訂餐日」天數加總）、
  欠費金額（遲交訂單未付金額加總：仍未付者計目前未付額，已付清但曾遲交者以
  總額-請客折抵近似付清前未付額）。
  **綜合分 =（欠費次數百分位 + 欠費時間百分位 + 欠費金額百分位）/ 3**；
  百分位 =（小於自己人數 + 0.5×等於自己人數）/ 全班人數 × 100。
  UI 顯示公式與三項原始數字，Top 10 + 本人名次。
- 補單排名：補單 = 管理員透過 `adminEditOrder` 為學生**新增**的訂單。
  2026-12-23 起 audit detail 帶 `created:true/false` 精確區分；歷史紀錄（detail 只有
  seatNo）以「audit 時間與訂單 `created_at` 相差 5 分鐘內且操作者非訂單本人」推定。
  歸屬以場次 `order_date` 在統計範圍內判定，同一訂單只計一次。Top 10 + 本人名次。

## 班費總帳（2026-12-29，僅 Admin）

- 入口：管理區「班費」分頁（僅管理員可見）；幹部、學生、臨時管理員
  （含啟動中，`TEMP_ADMIN_FORBIDDEN`）後端一律 `FORBIDDEN`。
- Actions：`adminGetFund`（唯讀，推播門檻豁免）、`adminAddFundExpense`
  （category: store 付店家/refund 退款/other 其他，含日期/金額/備註）、
  `adminDeleteFundExpense`（只能刪自己登記的支出，軟刪除＋audit）、
  `adminSetFundOpening`（期初調整總額，可正可負，預設 0；以差額寫一筆
  adjustment 紀錄保留歷史）、`adminSetFundCount`（盒子實點，最新一筆生效）。
  全部寫入 audit_log。資料表 `fund_entries`（migration 0008）。
- 聚合口徑（現金流入不重複記帳）：
  - 累計現金結清（直接現金）= 未刪除訂單現金成分
    `SUM(MAX(prior_paid_cents - wallet_paid_cents, 0))` 減 Cash「儲值抵欠款」
    交易總額。現金結清/繳清全部/週結算不寫 Cash 交易、只改 `prior_paid`，
    部分繳費亦含在 `prior_paid`，故以訂單現況聚合。錢包抵扣、請客折抵
    不是現金不計；已刪除訂單視為現金已退回不計（取消訂單的現金退款
    不要再登記支出，否則重複扣）。
  - 累計儲值 = `transactions.kind='TopUp'` 總額（儲值當下收的全部現金；
    抵欠款部分已從現金結清扣除，不重複計算）。
  - 手動調帳（Manual）不視為現金流入；實際有收現金時用期初調整對齊。
  - 帳面應有 = 期初調整 + 現金結清 + 儲值 - 支出；
    差額 = 實點 - 帳面，負數顯示紅字「不足 $X」。
  - 主數字「現在應有的現金」只算實際已收付：期初調整 + 現金結清 + 現金儲值
    - 已登記支出（使用者 2026-12-29 更正：未獲得的不算）。
  - 參考資訊（回傳但**未計入主數字**，前端小字標明僅供參考）：
    欠費總額（未付清訂單待繳＋未結自訂欠費，分列人數/筆數）、
    全班錢包儲值餘額（人數）、接下來應付店家（今日＋未來場次已訂金額，
    減今日起登記的付店家支出；假設過去場次店家款已付，系統無店家付款
    紀錄、以支出登記為準）。後端另回 `netCents`（帳面+應收-錢包-應付）
    僅供內部對照，前端不顯示為主數字。
  - **最終口徑（2026-12-29 使用者定版）**：主數字「公庫現在的錢」
    （`fundNowCents`）= 盒子帳面現金 - 全班錢包儲值餘額總額。儲值現金
    雖已進盒子，但屬同學預付、公庫欠同學，須扣除；介面獨立一列顯示
    「錢包儲值餘額（扣除）」金額與人數。欠費與未來支出仍不計入，
    僅小字參考。實點差額仍與盒子帳面現金比（盒子裡實際應有的現金）。
  - 介面顯示兩個主數字：(1) 現在的錢（`fundNowCents`，上式）；
    (2) 全部結算後公庫淨額（`netCents`）= 現在的錢 + 應收欠費
    - 應付店家（錢包餘額已在 (1) 扣除，不重複扣）。兩者負數紅字，
    組成人數/筆數分列。實點差額對盒子帳面現金（期初+已收-已支出，
    未扣錢包餘額），介面分開標明。
