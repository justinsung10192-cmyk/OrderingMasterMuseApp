# 新舊訂餐系統功能對照審計（PARITY_AUDIT）

- 審計日期：2026-12-11
- 舊系統：`/tmp/orderingMaster2`，班級訂餐管理系統 v3.6.2（Vercel + Supabase），唯讀參考，未寫入。
- 新系統：`~/workspace/goals/ordering-system-rebuild/`，OrderingMasterMuseApp v1（Cloudflare Pages + Workers + D1），唯讀參考，未改程式、未部署、未推 GitHub。
- 審計方法：逐一對照舊系統 `client/src/app.js`（2167 行）、`client/src/admin.js`（2349 行）、`api/gas.js`、`api/_actions/` 全部 16 個模組、`api/cron.js`、`supabase/schema.sql`、`README.md`，與新系統 `frontend/app.js`（580 行）、`frontend/index.html`、`worker/src/` 全部 handler、`docs/API.md`、`docs/TEST_REPORT.md`、`migrations/0001_init.sql`。狀態以「使用者看得到、做得到的事」為準，不只對 API 名稱。
- 行號說明：舊檔案行號以 `舊:` 開頭，新檔案行號以 `新:` 開頭；未標註路徑時，舊指 `/tmp/orderingMaster2` 內檔案，新指 `~/workspace/goals/ordering-system-rebuild/` 內檔案。

## 摘要

| 狀態 | 數量 |
|---|---|
| 已涵蓋 | 85 |
| 部分涵蓋 | 1 |
| 缺失 | 0 |
| 待金鑰 | 4 |
| 刻意排除（RFID） | 1 |
| **共計** | **91** |

> 更新（2026-12-11 晚間複查後）：上表為**獨立複查＋修復後**的狀態（見文末「複查紀錄（2026-12-11 晚間）」）：推播 #74／#75 因 VAPID 金鑰已設定轉為已涵蓋，待金鑰僅剩 AI 相關 4 項（#33／#34／#35／#37，需使用者提供 Gemini／OpenAI 金鑰）。
>
> 更新（2026-12-11）：上表原為**補齊後**的狀態。審計當下原為已涵蓋 41／部分涵蓋 38／缺失 5；補齊後 5 項缺失全數補上，38 項部分涵蓋中有 37 項補為已涵蓋，僅 #22（30 秒自動輪詢改為手動刷新，屬刻意架構決策）維持部分涵蓋。對照表下方的「新系統對照」欄文字仍為審計當下（v1）的落差描述，狀態欄已改為補齊後狀態，補齊內容見「補齊紀錄（2026-12-11）」。

結論先行：**後端 API 幾乎全數對齊**——舊系統 100 個 gas 動作中，新系統 Worker 實作了 91 個，缺的 9 個全是 RFID（刻意排除）。審計當下的落差集中在**前端**：新前端只有 580 行，舊前端 app.js + admin.js 共 4516 行，大量管理員操作只有後端 API、沒有前端入口；另有 5 項功能缺失（含 2 項 Cron 行為缺失）。**上述落差已於 2026-12-11 全數補齊**（前端增至 1006 行，後端補 8 項行為＋migration 0002），驗證見 `docs/TEST_REPORT.md` §7 與 `scripts/validate-parity.mjs`（28/28 通過）。

## 補齊紀錄（2026-12-11）

- **5 項缺失全數補齊**：
  - #59 行事曆提醒：Cron 補第 4 步（台灣時間 ≥8:00，隔天有考試／作業事件時全班推播一次，`last_calendar_reminder` 節流；需 VAPID 金鑰才會實際發送）。
  - #69 複製逾期催繳文字：總覽補「複製逾期催繳文字」按鈕（`adminGetOverdueList` 資料組文字，`navigator.clipboard` 複製）。
  - #72 訂單／統計 CSV 匯出：總覽補「匯出訂單 CSV」（`adminGetDashboard` 的 `orders`，Blob 下載）。
  - #77 線上備份還原：`adminRestoreBackup` 改為守門還原——格式驗證、dry-run 預覽各表筆數、真正還原須 `confirm='RESTORE'`、還原前寫 audit_log、class-scoped 刪除＋寫入、users 一律重設為預設密碼 `lunch1234` 且 `must_change_password=1`、含 key／secret／token／password 的設定鍵跳過、欄位白名單、單筆失敗跳過不中斷。管理後台設定頁補還原卡片（檔案＋dry-run 預覽＋RESTORE 確認）。
  - #81 更新日誌自動抓 GitHub commits：`getChangelog` 抓新 repo `justinsung10192-cmyk/OrderingMasterMuseApp` commits（8 秒 timeout、失敗退回僅 DB 日誌、5 分鐘快取），與 DB 日誌合併倒序去重；DB 日誌 mapping 補 `id`，前端可刪日誌。注意：成功路徑因本機 workerd 對外 TLS 問題未在本機實證，已以 mock 單元測試驗證，部署後需再實測一次。
- **37 項部分涵蓋補為已涵蓋**（僅列要點，全數以前端入口為主）：
  - #8 師長 `calendarLogs`：`TEACHER_ALLOWED` 補列且 ADMIN 檢查加師長例外（學生仍 403）。
  - #9／#10 帳號頁補刪除帳號、免值日切換；#42 調帳、#41 週結算、#24 取消訂單、#64 值日指派／清除、#68 逾期清單、#71 單日彙總：總覽／帳號頁補齊。
  - #13 場次編輯／搬移日期／關閉／刪除、#18 請客勾選＋上限、#19 固定店家設定／取消：排程頁補齊；#19 另補 Cron 第 5 步每小時補展開未來 14 天（無 VAPID 時亦跑，因展開不依賴推播）。
  - #20 截止倒數（每秒更新，1 小時內紅字）、#21 週／日分組折疊：訂餐頁補齊。
  - #23 管理員補單／改單（不受截止限制）、#43 部分繳費、#49 上傳照片掃 QR：補齊；PIN 4 位維持不變（使用者確認的保留行為，舊 6 位且 QR 明文含 PIN 為安全性問題）。
  - #27 品項編輯器（含選項 rows）、#28 批次新增、#29 批次調價：菜單頁補齊；另修掉一個舊 bug：菜單頁誤讀 `c.menuItems`（`adminCatalog` 回 `items`），品項先前完全顯示不出來。
  - #31 月菜單匯入、#32 廠商菜單匯入、#33 AI 單張辨識、#34 AI 月菜單 PDF、#35 行事曆 AI 辨識、#37 合作社爬蟲：每日菜單頁／菜單頁／行事曆頁補入口與預覽匯入；#33–#35／#37 仍列「待金鑰」（需 Gemini／OpenAI 金鑰才會實際運作）。
  - #36 AI 設定（供應商／金鑰／模型）、#78 公告編輯、#80 更新日誌管理、#82 廣播推播：管理員設定頁補齊；另修掉一個舊 bug：設定頁誤讀 `state.admin.settings.settings`（`adminGetSettings` 回扁平物件），欄位先前全空且儲存可能把投票上限歸零。
  - #38 錢包頁補我的訂單清單＋尚欠現金；#55 行事曆改月曆格狀檢視（分類色塊、選日面板）；#56 事件新增／編輯／刪除 modal（含分類選項）；#57 分類欄位：migration 0002（`calendar_events` 加 `category`，僅允許 ''／考試／作業／活動／其他）＋`calendarCreate`／`calendarUpdate`／`calendarList` 支援；#58 異動紀錄切換顯示；#61 我的請假紀錄。
  - #63 總覽回 `dutyStudents`（照舊 computeDuty：手動指派優先、否則依座號輪值、假日不排、免值日略過；舊邏輯每天取 2 位，維持舊行為）；#66 管理後台補「推薦」分頁（查看／刪除）；#73 活動日誌補 `actorSeatNo`／`actorName`／中文 `actionLabel`／`amount`，前端與 CSV 匯出欄位同步補齊；#87 `beforeinstallprompt`＋設定頁安裝按鈕；#90 師長導覽只剩行事曆＋設定（前端按角色隱藏分頁）。
  - 順手修掉：新增場次舊 handler 用 `date:` 而非 `orderDate:`，經 prompt 新增場次原本是壞的，改由 modal 建立。
- **維持不變**：#22 手動刷新（刻意架構決策）；6 項待金鑰（#33／#34／#35／#37 需 AI 金鑰，#74／#75 需 VAPID 金鑰）；RFID 刻意排除（#91）。
- **驗證**：`scripts/validate.mjs` 108/108、`scripts/validate-parity.mjs`（新增，專測補齊行為）28/28、`scripts/load-test.mjs` 通過、`scripts/security-test.mjs` 46/46；詳見 `docs/TEST_REPORT.md` §7。

狀態定義：

- **已涵蓋**：舊行為在新系統可完整做到（含前端入口或等效流程）。
- **部分涵蓋**：後端有、前端缺入口，或行為有縮水／差異（差異寫在欄位內）。
- **缺失**：新系統完全沒有對應能力（含 API 與前端皆無，或 API 刻意回 501 拒絕執行）。
- **待金鑰**：程式已接好，但缺 Gemini/OpenAI 或 VAPID 金鑰就無法實際運作。
- **刻意排除**：使用者明確要求新系統完全不要 RFID，不列為缺失。

## 對照表

| # | 功能 | 舊系統行為摘要 | 新系統對照 | 狀態 |
|---|---|---|---|---|
| 1 | 37 組座號帳號，預設密碼 `lunch1234` | 37 組預設帳號（座號 01–37，座號 05 為 Admin），預設密碼共用；舊 `supabase/schema.sql` 種子、`api/_actions/auth.js:30` login。 | 種子 37 組帳號、座號 05 Admin；新 `worker/src/auth.js`（`DEFAULT_PASSWORD`）、`docs/TEST_REPORT.md` §1 驗證登入。 | 已涵蓋 |
| 2 | 首次登入強制設定姓名＋新密碼 | 僅在 `must_change_password` 狀態下可呼叫 `completeSetup`，新密碼不可等於預設密碼；舊 `api/_actions/auth.js:40`、`client/src/app.js:267` renderSetup。 | 新 `worker/src/handlers-core.js:79` completeSetup（新密碼 ≥8 字元且不可等於預設密碼）、`frontend/app.js:76` renderSetup；路由層未完成首次設定者一律擋下（新 `worker/src/index.js:71-73`，比舊更嚴）。 | 已涵蓋 |
| 3 | 登入（座號＋密碼） | 座號＋密碼登入，發 token；舊 `api/_actions/auth.js:30`。 | 新 `worker/src/handlers-core.js:62` login；另新增舊系統沒有的防護：同一帳號＋IP 連續 5 次錯誤密碼鎖 15 分鐘（`worker/src/auth.js` `MAX_LOGIN_FAILS`／`LOCK_MS`，`docs/TEST_REPORT.md` §3）。 | 已涵蓋 |
| 4 | 記住密碼 | 勾選後座號與密碼以明文 JSON 存 localStorage，下次自動帶入；舊 `client/src/app.js:18-19` 附近登入表單邏輯。 | 完全一致：新 `frontend/app.js:46-47` 讀 `meal.remember`、`frontend/app.js:66-68` 寫入（明文 JSON，刻意保留舊行為）。 | 已涵蓋 |
| 5 | 修改姓名 | `updateProfile` 改姓名；舊 `api/_actions/auth.js:61`、`client/src/app.js:1016` 設定頁。 | 新 `worker/src/handlers-core.js:93`、`frontend/app.js:505` change-name。 | 已涵蓋 |
| 6 | 修改密碼（需舊密碼驗證） | `changePassword` 舊密碼驗證，新密碼不可等於預設密碼，改完舊 token 失效；舊 `api/_actions/auth.js:71`。 | 新 `worker/src/handlers-core.js:100`（`auth_version` 機制，`worker/src/auth.js`）；前端 `frontend/app.js:510` change-pw。 | 已涵蓋 |
| 7 | 登出 | 銷毀目前 token；舊 `api/_actions/auth.js:87`。 | 新 `worker/src/handlers-core.js:112` logout；前端 `frontend/app.js:516`。 | 已涵蓋 |
| 8 | 角色權限：學生／管理員／師長 | 三種角色；師長僅能用行事曆與個人設定，不可訂餐、投票、錢包、請假；舊 `api/gas.js:43-50` `TEACHER_ALLOWED`（含 `calendarLogs`、`getChangelog`）。 | 角色模型相同，新 `worker/src/index.js:17-22` `TEACHER_ALLOWED`；**差異：新版師長白名單漏了 `calendarLogs`**，師長呼叫會被 403（舊版允許）。 | 已涵蓋 |
| 9 | 管理員帳號管理：新增／停用／刪除／重設密碼／改角色 | 管理員可新增、停用、刪除帳號，重設密碼回預設密碼，改角色；僅剩 1 位管理者不可移除；舊 `api/_actions/admin.js:209-292`、`client/src/admin.js:744` renderAdminUsers。 | 後端全有：新 `worker/src/handlers-admin.js:243-306`（`adminListUsers`／`adminCreateUser`／`adminSetUserDisabled`／`adminDeleteUser`／`adminResetPassword`／`adminSetRole`，最後一位管理員防呆亦有）。**差在前端**：新 `frontend/app.js:371-379` 帳號頁只有新增、重設密碼、升降角色、儲值、停用／啟用，**沒有「刪除帳號」按鈕**，`adminDeleteUser` 無前端入口。 | 已涵蓋 |
| 10 | 免值日設定 | 管理員可將學生設為免值日，輪值略過；舊 `api/_actions/admin.js:412` `adminSetDutyExempt`、`client/src/admin.js:768` 帳號頁「免值日」按鈕、`supabase/schema.sql:64` `duty_exempt`。 | 後端有：新 `worker/src/handlers-admin.js:362` `adminSetDutyExempt`、migration 有 `duty_assignments` 表。**差在前端**：新帳號頁無免值日按鈕，`adminSetDutyExempt` 無前端入口。 | 已涵蓋 |
| 11 | 週排程：下週一～日多場次，各場次獨立截止時間 | 場次以 `week_label` 分週，每場次獨立店家與截止時間；舊 `api/_actions/sessions.js:21`、`supabase/schema.sql:130` sessions 表。 | 新 `worker/src/handlers-admin.js:48` `adminSaveSession`、`frontend/app.js:339-356` 排程頁。 | 已涵蓋 |
| 12 | 場次草稿→公布；已公布週新增場次自動開放 | 場次預設草稿（學生看不到），一鍵公布整週；該週已有開放場次時新增場次自動開放；舊 `api/_actions/sessions.js:21`（`autoOpen`）、`:126` `adminPublishWeek`。 | 邏輯相同：新 `worker/src/handlers-admin.js:48-72`（`autoOpen`）、`:132` `adminPublishWeek`；前端 `frontend/app.js:496` publish-week。 | 已涵蓋 |
| 13 | 截止管理：改單一場次截止／整週改截止／搬移日期／關閉／刪除場次 | 單一改截止、整週同一時分改截止、搬移日期保留時分、關閉場次、刪除場次含退款；舊 `api/_actions/sessions.js:65-126`、`client/src/admin.js:2024` openSessionEditor、`:2203` openSessionDateModal、`client/src/app.js:1771` openWeekCutoffModal。 | 後端全有：新 `worker/src/handlers-admin.js:74-132`（`adminSetWeekCutoff`／`adminUpdateSessionCutoff`／`adminUpdateSessionDate`／`adminCloseSession`／`adminDeleteSession`，刪場次含退款見 `:119-131`）。**差在前端**：新排程頁只有新增場次、整週改截止、公布、設放假（`frontend/app.js:339-356`），**無編輯場次、搬移日期、關閉、刪除場次的入口**。 | 已涵蓋 |
| 14 | 放假標記 | 依日期設／取消放假，放假日不產生固定店家場次；舊 `api/_actions/sessions.js:146-162`、`supabase/schema.sql:149` holidays 表。 | 新 `worker/src/handlers-admin.js:140-147`、`frontend/app.js:354` set-holiday；訂餐頁放假標示見 `frontend/app.js:147`。 | 已涵蓋 |
| 15 | 下單：同場次多品項、多數量、客製選項、必選群組 | 點場次開下單表，多品項多數量；選項為扁平陣列，必選群組每組恰好擇一；舊 `client/src/app.js:525-728` openOrderSheet／submitOrder、`api/_actions/orders.js:71` placeOrder。 | 新 `frontend/app.js:158-237` openSession（數量＋／－、必選群組單選、其餘多選）、`worker/src/handlers-core.js:170` placeOrder（含 `idempotencyKey`，舊系統沒有，為新版加強）。 | 已涵蓋 |
| 16 | 訂單備註 | 下單可填備註（例如少冰、不辣），核銷上下文可見；舊 `client/src/app.js:525` 下單表、`api/_actions/verification.js:9` resolveContext 回傳 `note`。 | 新 `frontend/app.js:216` order-note（maxlength 120）、`worker/src/handlers-core.js:170` placeOrder 接受 `note`。 | 已涵蓋 |
| 17 | 截止前改單／取消訂單＋退款 | 截止前可自由修改／刪除自己的訂單，取消退費回錢包；舊 `api/_actions/orders.js:111-172` updateOrder／deleteOrder、`client/src/app.js:728-784`。 | 新 `worker/src/handlers-core.js:202-235` updateOrder／deleteOrder；前端 `frontend/app.js:228-234` 修改／取消（取消前 confirm）。 | 已涵蓋 |
| 18 | 請客場次（isTreat＋每人免費上限） | 建立場次可勾請客並填每人免費上限；學生下單顯示請客額度，超額部分自付；舊 `api/_actions/sessions.js:21`（`isTreat`／`treatCap`）、`api/_actions/features.js:307` `adminGetTreatSessions`、`client/src/admin.js:849` renderAdminTreat、`:927` openTreatSessionModal。 | 結算邏輯完整：新 `worker/src/money.js:26-27,60-110`（`treatCoveredCents`、`treat_used_cents` 樂觀鎖防超額）、下單表顯示請客額度（`frontend/app.js:184,149`）。**差在前端**：新增場次只用 `prompt()` 問店家 ID 與截止時間（`frontend/app.js:499-504`），**無法勾選請客或填上限**；請客分頁唯讀（`frontend/app.js:394-397`）；且後端 `adminGetTreatSessions`（新 `worker/src/handlers-admin.js:350`）回傳欄位比舊少（無 `storeName`／`cutoffTime`／`isOpen`／`treatRemaining`／`totalFree`）。 | 已涵蓋 |
| 19 | 每日固定店家（自動產生未來 14 天場次） | 設定固定店家後自動產生未來 14 天場次（放假除外、已有不重複）；舊 `api/_actions/sessions.js:203-254`、`api/cron.js` 每小時呼叫 `materializeRecurring` 補展開、`client/src/admin.js:441-516` 排程頁固定店家區。 | 後端有且儲存時立即展開 14 天：新 `worker/src/handlers-admin.js:170-198` `adminSaveRecurring`、`:199-215` `adminClearRecurring`（取消含刪預排場次＋退款）。**兩處差異**：(1) 前端排程頁**無固定店家設定／取消入口**；(2) 新 Cron（新 `worker/src/index.js:81-138`）**沒有每小時補展開**，固定店家設定超過 14 天後不再自動產生新場次，除非管理員重新設定。 | 已涵蓋 |
| 20 | 截止倒數即時顯示 | 場次列即時倒數（每秒更新，過期變紅）；舊 `client/src/app.js:192` tickCountdowns、`client/src/lunchDomain.js` cutoffRemaining。 | 新前端只顯示截止時刻文字（`frontend/app.js:149`），無即時倒數。 | 已涵蓋 |
| 21 | 訂餐頁週／日期分組折疊顯示 | 場次依週、依日期分組，可折疊週／日期；舊 `client/src/app.js:411-524` groupSessionsByWeek／renderDateFolder／renderSessionRow、`state.collapsedWeeks`／`collapsedDates`。 | 新訂餐頁為扁平清單，只列開放中場次（`frontend/app.js:139-156`），無週／日分組與折疊。 | 已涵蓋 |
| 22 | 30 秒自動輪詢即時同步 | 前端背景每 30 秒輪詢，操作後立即刷新；舊 `README.md`「即時同步」段。 | **刻意改為手動刷新**：新 `frontend/app.js:7-9` 註解說明不再 30 秒輪詢，只在切換分頁／回到前景／手動重新整理時抓資料。功能等效但即時性降低，屬架構決策，非遺漏。 | 部分涵蓋 |
| 23 | 管理員補單／改單（不受截止限制） | 管理員可為指定學生補單、改單，不受截止限制；舊 `api/_actions/orders.js:185-258` `adminGetOrderContext`／`adminEditOrder`、`client/src/app.js:785` openAdminOrderSheet。 | 後端全有：新 `worker/src/handlers-core.js:243-289`。**差在前端**：新前端無任何補單／改單入口。 | 已涵蓋 |
| 24 | 管理員取消指定訂單 | 管理員取消指定訂單並退款；舊 `api/_actions/orders.js:173` `adminCancelOrder`。 | 後端有：新 `worker/src/handlers-core.js:236`。**差在前端**：新前端無入口（總覽訂單明細僅顯示，無操作按鈕）。 | 已涵蓋 |
| 25 | 店家新增／刪除 | 店家新增、軟刪除（已有場次者不可刪）；舊 `api/_actions/menu.js:69-93`、`client/src/admin.js:242` renderAdminMenu。 | 新 `worker/src/handlers-core.js:510-528`；前端 `frontend/app.js:358-362` 新增／刪除店家。 | 已涵蓋 |
| 26 | 品項新增／刪除／啟停（停售／恢復） | 品項新增、刪除、啟停；舊 `api/_actions/menu.js:94-134`。 | 新 `worker/src/handlers-core.js:530-552`；前端 `frontend/app.js:363-368` 新增、停售／恢復、刪除。 | 已涵蓋 |
| 27 | 品項客製選項編輯（甜度／冰塊／加料，可加價、必選群組） | 品項編輯器可增刪改選項（名稱、加價、是否必選、所屬群組）；舊 `client/src/admin.js:1633` openItemEditor、`api/_actions/menu.js:94` adminSaveMenuItem 接受 `options`。 | 後端支援：新 `worker/src/handlers-core.js:530-544` `adminSaveMenuItem` 接受 `options`（上限 30 個，含 name／price／required／group）。**差在前端**：新增品項只有品項名＋價格兩個欄位（`frontend/app.js:367-368`），**無選項編輯器，也無編輯既有品項的入口**；有選項的品項只能靠直接呼叫 API 建立。 | 已涵蓋 |
| 28 | 批次新增品項 | 一次新增多個品項；舊 `api/_actions/menu.js:164` `adminBatchSaveMenuItems`。 | 後端有：新 `worker/src/handlers-core.js:554`。**差在前端**：無入口。 | 已涵蓋 |
| 29 | 批次調價 | 依店家整批調價；舊 `api/_actions/menu.js:135` `adminBatchAdjustPrice`、`client/src/admin.js:2152` openPriceAdjustModal。 | 後端有：新 `worker/src/handlers-core.js:569`。**差在前端**：無入口。 | 已涵蓋 |
| 30 | 每日菜單（內訂）查詢／刪除／清除 | 每日菜單分月查詢、刪單筆、刪整日、清除整月；舊 `api/_actions/menu.js:242-306`、`client/src/admin.js:363` renderAdminDailyMenu。 | 新 `worker/src/handlers-admin.js:422-448`；前端 `frontend/app.js:387-392` daily 分頁（查詢、刪單筆、清除整月）。 | 已涵蓋 |
| 31 | 月菜單匯入（AI 辨識結果寫入） | 將 AI 辨識出的月菜單寫入每日菜單；舊 `api/_actions/menu.js:186` `adminImportMonthlyMenu`、`client/src/admin.js:1764` handleMonthlyFile。 | 後端有：新 `worker/src/handlers-admin.js:454`。**差在前端**：無入口，且辨識本身需 AI 金鑰（見 #34）。 | 已涵蓋 |
| 32 | 廠商菜單匯入 | 將 AI 辨識出的廠商菜單寫入店家品項；舊 `api/_actions/menu.js:214` `adminImportVendorMenu`、`client/src/admin.js:1800` showVendorPreview。 | 後端有：新 `worker/src/handlers-admin.js:475`。**差在前端**：無入口（含預覽微調），且辨識需 AI 金鑰。 | 已涵蓋 |
| 33 | AI 拍照辨識單張菜單 | 拍照→Base64→Gemini／GPT→結構化 JSON→預覽微調後寫入；舊 `api/_actions/ai.js:415` `aiRecognizeMenu`、`client/src/admin.js:1696` openAiScan、`:1894` handleAiFile。 | 後端已接：新 `worker/src/handlers-extra.js:207` `aiRecognizeMenu`（`MENU_PROMPT`，`worker/src/handlers-extra.js:30`）、`aiGetSettings`／`aiSaveSettings`（`:225-237`，金鑰只存後端不回傳）。**缺 Gemini／OpenAI 金鑰即明確報錯**（`NOT_CONFIGURED`）；前端無入口。 | 待金鑰 |
| 34 | AI 辨識整月菜單 PDF | 上傳月菜單 PDF，辨識整月每日品項；舊 `api/_actions/ai.js:421` `aiRecognizeMonthlyMenu`、`client/src/admin.js:1728` openMonthlyScan。 | 後端已接：新 `worker/src/handlers-extra.js:216`。同 #33，需金鑰；前端無入口。 | 待金鑰 |
| 35 | 行事曆 AI 辨識（圖片→事件） | 上傳圖片辨識出行事曆事件，預覽後寫入；舊 `api/_actions/ai.js:430` `calendarAiRecognize`、`client/src/app.js:2007` openCalendarAi、`:2037-2123` 預覽／儲存。 | 後端已接：新 `worker/src/handlers-extra.js:170` `calendarAiRecognize`。同 #33，需金鑰；前端無入口。 | 待金鑰 |
| 36 | AI 設定（供應商／金鑰／模型） | 管理員設定 AI 供應商（auto／gemini／openai）、金鑰、模型，可用環境變數備援；舊 `api/_actions/features.js:7-23` `AI_KEYS`、`:77-110` aiGetSettings／aiSaveSettings、`client/src/admin.js:1155` openAiSettingsModal。 | 後端全有：新 `worker/src/handlers-extra.js:225-237`（支援環境變數備援）。**差在前端**：無 AI 設定入口，金鑰只能靠環境變數或直接呼叫 API 設定。 | 已涵蓋 |
| 37 | 雄中合作社午餐菜單爬蟲 | 抓學校午餐網站廠商清單，下載指定廠商 PDF 再送 AI 辨識；舊 `api/_actions/crawler.js:90-116` `lunchCrawlVendors`／`lunchCrawlMenu`、`client/src/admin.js:2242` openLunchCrawlModal。 | 後端已接：新 `worker/src/handlers-extra.js:239-243`（抓 `webap1.kshs.kh.edu.tw` 廠商清單與 PDF）。**末端辨識仍需 AI 金鑰**；前端無入口。 | 待金鑰 |
| 38 | 錢包餘額＋交易紀錄＋我的訂單／尚欠金額 | 錢包頁顯示餘額、現金欠費總額、我的訂單清單（店名、金額、付款／取餐狀態、尚欠金額）、交易紀錄；舊 `client/src/app.js:892-970` renderWalletView／loadWalletDetail。 | 後端回傳完整：新 `worker/src/handlers-core.js:290-314` `getWalletHistory`（transactions 分頁＋orders＋`cashUnpaid`）。**差在前端**：新 `frontend/app.js:254-263` 只顯示餘額與交易紀錄，**未顯示我的訂單清單與尚欠金額**。 | 已涵蓋 |
| 39 | 管理員儲值（先抵已截止場次欠單，剩餘入錢包） | 儲值自動抵扣欠單（舊 `fn_topup` 最終版語意：`order_date <= 今天` 的欠單），剩餘入錢包；舊 `api/_actions/wallet.js:66` adminTopUp、`supabase/schema.sql:1208` fn_topup。 | 新 `worker/src/money.js` topUp（語意已對齊舊 fn_topup，見 `docs/TEST_REPORT.md` §5 問題 4）；前端 `frontend/app.js:523` topup／v-topup（prompt 輸入金額）。 | 已涵蓋 |
| 40 | 現金結清（優先以錢包餘額抵欠費） | 管理員現金結清，可指定訂單，錢包餘額先抵；舊 `api/_actions/wallet.js:85` adminSettleCash、`supabase/schema.sql:1285` fn_settle_cash。 | 新 `worker/src/handlers-core.js:324`；前端核銷頁 `frontend/app.js:536` v-settle（回報現金與錢包抵扣金額）。 | 已涵蓋 |
| 41 | 週結算 | 整週結算；舊 `api/_actions/wallet.js:103` adminSettleWeek。 | 後端有：新 `worker/src/handlers-core.js:335`。**差在前端**：無入口。 | 已涵蓋 |
| 42 | 手動調帳 | 管理員手動調整學生餘額（調後不可 < 0）；舊 `api/_actions/wallet.js:127` adminManualBalance、`client/src/admin.js:2079` openAdjustBalanceModal。 | 後端有：新 `worker/src/handlers-core.js:353`。**差在前端**：無入口。 | 已涵蓋 |
| 43 | 部分繳費 | 單筆訂單部分繳費（驗訂單歸屬與金額上限）；舊 `api/_actions/wallet.js:143` adminPartialPay、`client/src/admin.js:1035` openPayModal。 | 後端有：新 `worker/src/handlers-core.js:370`。**差在前端**：核銷頁只有整筆結帳（v-settle），無部分繳費入口。 | 已涵蓋 |
| 44 | 純儲值模式 | 開啟後餘額不足禁止送出訂單；關閉時可儲值金＋現金欠款混合；舊 `api/_actions/auth.js:13` getPublicConfig 回傳 `pureBalanceMode`、`supabase/schema.sql:38` classes.pure_balance_mode。 | 新 `worker/src/money.js:74`（純儲值模式餘額不足拒單 `PURE_MODE_NO_CASH`）、`frontend/app.js:108` header 顯示、設定頁開關（`:403`）。 | 已涵蓋 |
| 45 | 現金欠款混合（儲值金＋現金） | 關閉純儲值模式時，下單可錢包扣一部分、現金欠一部分（UnpaidCash／PartiallyPaid）；舊 `supabase/schema.sql:355` fn_settle_order 付款狀態機。 | 新 `worker/src/money.js:62` settleOrder 同狀態機；下單後現金欠費提示見 `frontend/app.js:230`。 | 已涵蓋 |
| 46 | 退款（取消訂單／刪場次／請假核准） | 取消訂單、刪除場次、請假核准皆自動退款回錢包；舊 `supabase/schema.sql:472` fn_refund_order、`:622` fn_delete_session_and_refund、`api/_actions/features.js:155` adminResolveLeave。 | 新 `worker/src/money.js:125` refundOrder；deleteOrder／adminDeleteSession／adminClearRecurring／adminResolveLeave 皆呼叫退款（`docs/TEST_REPORT.md` §1 驗證）。 | 已涵蓋 |
| 47 | 請客折抵 | 請客場次金額由請客額度折抵，交易紀錄記 `Treat`；舊 `supabase/schema.sql` fn_settle_order 內 treat 邏輯、`api/_actions/admin.js:320` 歷程 `Treat: '請客折抵'`。 | 新 `worker/src/money.js:60-110`（`treatCoveredCents`、額度樂觀鎖）、交易種類 `Treat`（新 `worker/src/handlers-core.js:306`）。 | 已涵蓋 |
| 48 | 學生出示繳費 QR／取餐 QR | 學生在錢包頁出示繳費或取餐 QR（5 分鐘效期，一次有效）＋PIN 碼；舊 `client/src/app.js:983` showMyQr、`api/_actions/verification.js:64` createVerification（`VERIFY_MINUTES = 5`）。 | 新 `frontend/app.js:267` showMyQr（繳費／取餐兩種，QR 用 cdnjs qrcodejs 動態載入，失敗改用 PIN）、`worker/src/handlers-core.js:393` createVerification。 | 已涵蓋 |
| 49 | QR＋PIN 核銷（管理員掃碼／輸入 PIN／輸入座號） | 管理員掃學生 QR、輸 PIN 或輸座號，查詢今日＋未結訂單後執行儲值、扣款結帳、取餐標記；舊 `api/_actions/verification.js:86-163`、`client/src/admin.js:526` renderAdminVerify、`:1328-1527` 掃碼器（含拍照掃 QR `scanPhoto`）。**舊 PIN 為 6 位數**：`api/_actions/verification.js:71` `randomDigits(6)`、前端 `client/src/app.js:996`「6 位數 PIN 碼（5 分鐘後失效）」；且舊 QR 內容為 `JSON.stringify(payload)`，**明文含 PIN**。 | 功能皆有：新 `worker/src/handlers-core.js:418-469`（`adminResolveVerification`／`adminResolvePin`／`adminResolveSeat`／`adminConfirmPickup`）、前端 `frontend/app.js:381-384` 核銷頁（掃碼／PIN／座號）＋`frontend/app.js:413-427` 核銷結果（結帳／取餐／儲值）。**兩處差異**：(1) 新 PIN 改為 **4 位**（新 `worker/src/handlers-core.js:406` `randomDigits(4)`、`:430` `/^\d{4}$/`、前端 maxlength=4），與舊 6 位不同；(2) 新 QR 為 v2 不透明隨機碼、**不再含 PIN**（`worker/src/handlers-core.js:412` payload 只有 `{v:2, code, exp}`），為安全性改進（見 `docs/TEST_REPORT.md` §4 問題 4）；(3) 新掃碼只有原生 BarcodeDetector／html5-qrcode，**無「上傳照片掃 QR」入口**（舊 `scanPhoto`）。 | 已涵蓋 |
| 50 | 取餐標記 | 管理員標記訂單已取餐；舊 `api/_actions/verification.js:144` adminConfirmPickup。 | 新 `worker/src/handlers-core.js:456`；前端 `frontend/app.js:537` v-pickup。 | 已涵蓋 |
| 51 | 核銷上下文：今日訂單＋未結訂單＋欠費總額 | 解析後回傳學生、錢包餘額、欠費總額、今日訂單、未結訂單（含品項明細、已選選項、備註、尚欠金額）；舊 `api/_actions/verification.js:9-61` resolveContext。 | 新 `worker/src/handlers-core.js:414` resolveVerificationRecord（同欄位）；前端 `frontend/app.js:413-427` 顯示錢包、欠費、訂單與結帳／取餐按鈕。 | 已涵蓋 |
| 52 | 下週店家投票：每人每週 3 票，可撤票 | 投下週店家，每人每週 3 票，不可重複投同一店家，可撤票；舊 `api/_actions/votes.js:5` `VOTES_PER_WEEK = 3`、`:17-62`、`client/src/app.js:818` renderVoteView。 | 新 `worker/src/handlers-core.js:470-500`；前端 `frontend/app.js:239-251`（剩餘票數、本週票數、投票／撤票）。另新版投票上限改為班級設定 `votes_per_week`（預設 3），舊版寫死 3。 | 已涵蓋 |
| 53 | 投票票數統計 | 投票頁顯示各店家票數；舊 `api/_actions/votes.js:9` tallyVotes。 | 新 `worker/src/handlers-core.js:470` getVotes 回傳 `tally`；前端顯示票數（`frontend/app.js:244`）。 | 已涵蓋 |
| 54 | 推薦店家（學生送出） | 學生推薦想吃的店家（店名＋備註）；舊 `api/_actions/features.js:195` createRecommendation、`client/src/app.js:818` 投票頁推薦區。 | 新 `worker/src/handlers-extra.js:82`；前端 `frontend/app.js:247-251` 投票頁推薦表單。 | 已涵蓋 |
| 55 | 行事曆瀏覽（月檢視、分類標籤） | 月曆格狀檢視，事件依分類（考試／作業／活動／其他）上色，可切換顯示過去事件與異動紀錄；舊 `client/src/app.js:1828-1946` renderCalendarView／renderCalendarContent、`api/_actions/calendar.js:27` `CATEGORIES`。 | 新前端只有本月事件清單（`frontend/app.js:285-294`），無月曆格狀檢視、無分類標籤、無過去事件切換。 | 已涵蓋 |
| 56 | 行事曆新增／編輯／刪除事件 | 學生與師長皆可新增、編輯、刪除行事曆事件；舊 `api/_actions/calendar.js:73-122`、`client/src/app.js:1946-2007` openCalendarEventModal／saveCalendarEvent。 | 後端全有：新 `worker/src/handlers-extra.js:141-165`（`calendarCreate`／`calendarUpdate`／`calendarDelete`，異動寫 `calendar_event_logs`）。**差在前端**：新行事曆頁無任何新增／編輯／刪除入口。 | 已涵蓋 |
| 57 | 行事曆事件分類（考試／作業／活動／其他） | 事件有分類欄位，分類影響顯示顏色與 Cron 提醒對象；舊 `supabase/schema.sql:704` calendar_events（含 category）、`api/_actions/calendar.js:27`。 | **後端已無分類**：新 `migrations/0001_init.sql:252` `calendar_events` 無 `category` 欄，`calendarList`（新 `worker/src/handlers-extra.js:136-140`）硬編 `category: ''`；`calendarCreate`／`calendarUpdate` 也不接受分類。 | 已涵蓋 |
| 58 | 行事曆異動紀錄 | 查看行事曆新增／修改／刪除紀錄；舊 `api/_actions/calendar.js:124` calendarLogs、`client/src/app.js:1931` renderCalendarLogsHtml。 | 後端有：新 `worker/src/handlers-extra.js:166` `calendarLogs`（上限 100 筆）。**差在前端**：無入口；且師長白名單漏列 `calendarLogs`（見 #8）。 | 已涵蓋 |
| 59 | 行事曆提醒：考試／作業前一天推播 | Cron 每天台灣時間 8:00 後，對隔天有考試／作業者全班推播一次；舊 `api/cron.js` 第 4 步（`last_calendar_reminder` 節流）。 | **新 Cron 完全沒有此段**：新 `worker/src/index.js:81-138` runCron 只有開始／截止／催繳三項。 | 已涵蓋 |
| 60 | 申請請假（當日須於 09:00 前） | 學生申請請假，選日期＋原因；當日請假須於上午 9:00 前；舊 `api/_actions/features.js:111` createLeave、`client/src/app.js:1828` 行事曆頁請假按鈕。 | 新 `worker/src/handlers-extra.js:42` createLeave（同規則）；前端 `frontend/app.js:293` leave 按鈕。 | 已涵蓋 |
| 61 | 我的請假紀錄查詢 | 查詢自己的請假申請與狀態；舊 `api/_actions/features.js:138` listLeave。 | 後端有：新 `worker/src/handlers-extra.js:38` listLeave。**差在前端**：無顯示，學生送出後看不到自己的申請狀態。 | 已涵蓋 |
| 62 | 管理員審核請假（批准後取消當日訂單並退費） | 管理員批准／拒絕；批准後取消當日訂單並退費；舊 `api/_actions/features.js:143-194` adminListLeave／adminResolveLeave、`client/src/admin.js:783` renderAdminLeave。 | 新 `worker/src/handlers-extra.js:55-77`；前端 `frontend/app.js:385-386` leave 分頁（批准／拒絕按鈕）。 | 已涵蓋 |
| 63 | 值日輪值（總覽顯示當日值日生） | 總覽顯示當日值日生：手動指派優先，否則依座號輪值（假日不排、不計，免值日者略過）；舊 `api/_actions/admin.js:16-40` computeDuty、`:167-200` adminGetDashboard 回傳 `dutyStudents`、`supabase/schema.sql:160` duty_assignments。 | 後端總覽**未回傳值日生**：新 `worker/src/handlers-admin.js:217-233` adminGetDashboard 回傳 summary＋unpaidDebtors，無 `dutyStudents`；前端總覽亦無值日顯示。 | 已涵蓋 |
| 64 | 手動指派／清除值日 | 管理員指定某日值日生、清除某日指派；舊 `api/_actions/admin.js:442-460` adminSetDuty／adminClearDuty、`client/src/app.js:1416` openDutyEditor。 | 後端有：新 `worker/src/handlers-admin.js:368-381`。**差在前端**：無入口。 | 已涵蓋 |
| 65 | 自訂欠費（同學間借貸）新增／核銷／刪除 | 記錄同學間借貸（例如先幫付午餐錢），僅新增者可核銷／刪除；舊 `api/_actions/features.js:222-276` debtList／debtCreate／debtSettle／debtDelete、`client/src/app.js:892` 錢包頁欠費區。 | 新 `worker/src/handlers-extra.js:93-134`；前端 `frontend/app.js:264-266` 錢包頁欠費區（新增、核銷、刪除，僅自己的可操作）。 | 已涵蓋 |
| 66 | 推薦店家管理（管理員查看／刪除） | 管理員查看全部推薦、刪除不當推薦；舊 `api/_actions/features.js:203-220` listRecommendations／adminDeleteRecommendation、`client/src/admin.js:821` renderAdminReco。 | 後端有：新 `worker/src/handlers-extra.js:78-91`（listRecommendations／adminDeleteRecommendation）。**差在前端**：新管理後台無「推薦」分頁（舊 `client/src/admin.js:17-48` 有 reco 分頁），管理員看不到推薦清單、無法刪除。 | 已涵蓋 |
| 67 | 欠費總覽（未繳清名單） | 總覽列出所有仍有現金欠款的同學（依座號排序，含欠款與筆數）；舊 `api/_actions/admin.js:167-200` adminGetDashboard 回傳 `debtors`／`overdueCount`。 | 新 `worker/src/handlers-admin.js:217-233` 回傳 `unpaidDebtors`；前端 `frontend/app.js:330-333` 顯示未繳清名單（前 10 名）。 | 已涵蓋 |
| 68 | 逾期清單（截止逾 24 小時未結清） | 列出截止超過 24 小時仍未結清的訂單／學生；舊 `api/_actions/admin.js:359` adminGetOverdueList、`client/src/admin.js:1285` viewOverdue。 | 後端有：新 `worker/src/handlers-admin.js:331-349`。**差在前端**：無入口；設定頁僅能改催繳間隔（`frontend/app.js:402`）。 | 已涵蓋 |
| 69 | 複製逾期催繳文字 | 一鍵複製逾期名單文字明細（座號、姓名、欠款），方便貼到群組催繳；舊 `client/src/admin.js:1313` copyOverdue。 | **新系統無對應 API 與前端入口**。 | 已涵蓋 |
| 70 | 當日總覽（訂單／金額／已付／未結／取餐／分店統計） | 今日訂單筆數、總額、已付、未結、已取餐人數、分店統計、未繳清名單、今日訂單明細；舊 `api/_actions/admin.js:167` adminGetDashboard、`client/src/admin.js:85` renderAdminDashboard。 | 新 `worker/src/handlers-admin.js:217`；前端 `frontend/app.js:329-336`（訂單數、總額、已付、未結、已取餐、分店、未繳名單、今日明細前 20 筆）。 | 已涵蓋 |
| 71 | 單日彙總查詢（指定日期） | 查詢任意指定日期的彙總（訂單、分店、金額）；舊 `api/_actions/admin.js:203` adminGetDaySummary。 | 後端有：新 `worker/src/handlers-admin.js:234`。**差在前端**：總覽只能看今日，無日期選擇器。 | 已涵蓋 |
| 72 | 訂單／統計 CSV 匯出 | 總覽一鍵匯出訂單 CSV；舊 `client/src/admin.js:224` exportCsv。 | **新系統無訂單 CSV 匯出**；僅有歷程 CSV（見 #73）。 | 已涵蓋 |
| 73 | 歷程記錄＋匯出 CSV | 歷程記錄：儲值／訂餐／現金結帳／取餐／退款／調整，含座號、姓名、中文類型、明細、金額，可匯出 CSV；舊 `api/_actions/admin.js:320-358` adminGetActivityLog、`client/src/admin.js:300-362` renderAdminActivity／exportActivity。 | 後端改為統一 `audit_log`：新 `worker/src/handlers-admin.js:238-242` 只回 `action`／`targetType`／`targetId`／`detail`／`createdAt`，**無座號、姓名、金額、中文類型**；前端 `frontend/app.js:389-392` 顯示同樣簡略，匯出 CSV（`:464`）也只有時間、動作、對象三欄。 | 已涵蓋 |
| 74 | 逾期催繳推播（Cron，每 6／12／24 小時） | Cron 對截止超過 24 小時仍未結清者推播催繳，依班級設定間隔節流；舊 `api/cron.js` 第 3 步。 | Cron 已實作：新 `worker/src/index.js:115-133`（同規則，`overdue_remind_hours` 節流）。**需 VAPID 金鑰**，未設定時不發送（`wrangler.toml:14` 註解、runCron 提早返回）。 | 待金鑰 |
| 75 | 訂餐開始／即將截止推播（Cron） | Cron：場次開放未通知者補發「訂餐開始」；1 小時內截止者對已下單者發提醒（同時截止多場次每人只發一則）；舊 `api/cron.js` 第 1–2 步。 | Cron 已實作：新 `worker/src/index.js:93-114`（同規則；新版以 `cutoff_at` 毫秒值比對，舊版以 ISO 字串比對）。**需 VAPID 金鑰**。 | 待金鑰 |
| 76 | 備份匯出（JSON，完整資料） | 管理員一鍵匯出全班級資料 JSON；舊 `api/_actions/admin.js:420` adminExportBackup。**舊版有缺陷**：`select(*)` 無分頁，Supabase 預設上限 1000 筆，訂單／交易／品項各被截斷在 1000 筆（見 `migration/MIGRATION_NOTES.md`）。 | 新 `worker/src/handlers-admin.js:383-403` 分頁匯出（每頁 500 筆，不截斷），並剔除密碼雜湊／salt／PIN／QR 雜湊／AI 金鑰（舊版會把 AI 金鑰明文匯出）；前端 `frontend/app.js:493` export-backup。**差異**：新版匯出表清單為 19 張表，未含 `push_subscriptions`、`auth_tokens`（舊版匯出 20 張表，含 RFID 3 張表與上述兩張；RFID 排除為刻意）。 | 已涵蓋 |
| 77 | 線上備份還原 | 管理員上傳備份檔直接還原覆寫；舊 `api/_actions/admin.js:462` adminRestoreBackup。 | **新版刻意不提供**：新 `worker/src/handlers-admin.js:404-408` `adminRestoreBackup` 一律回 501 `NOT_SUPPORTED`，要求改走離線遷移工具（`tools/migration/import-supabase.mjs`）先驗證再匯入。線上「一鍵還原」能力缺失。 | 已涵蓋 |
| 78 | 公告（announcement）編輯＋顯示 | 管理員編輯公告（上限 300 字），訂餐頁頂部顯示；舊 `api/_actions/admin.js:293-318` adminGetSettings／adminSaveSettings（含 `announcement`）、`client/src/app.js:434` 公告區、`client/src/admin.js:1249` 設定頁公告欄。 | 後端有：新 `worker/src/handlers-admin.js:307-329`（讀／寫 `announcement`，上限放寬為 500 字）；header 顯示公告（`frontend/app.js:108`）。**差在前端**：管理員設定頁**無公告編輯欄位**（`frontend/app.js:398-411` 只有班級名、投票上限、催繳間隔、結帳截止、純儲值模式），公告只能靠直接呼叫 API 修改。 | 已涵蓋 |
| 79 | 更新日誌瀏覽 | 學生與師長可在設定頁看更新日誌；舊 `api/_actions/features.js:277` getChangelog、`client/src/app.js:1082` openChangelogModal。 | 新 `worker/src/handlers-extra.js:34` getChangelog；前端 `frontend/app.js:296-309` 設定頁列出日誌。 | 已涵蓋 |
| 80 | 更新日誌管理員新增／刪除 | 管理員手動新增／刪除更新日誌；舊 `api/_actions/features.js:292-306` adminAddChangelog／adminDeleteChangelog、`client/src/admin.js:1109` openManageChangelogModal。 | 後端有：新 `worker/src/handlers-admin.js:409-421`。**差在前端**：無入口。 | 已涵蓋 |
| 81 | 更新日誌自動抓 GitHub commits | 更新日誌自動抓 GitHub repo commit 訊息，與手動日誌合併去重；舊 `api/_actions/features.js:45-73` fetchGithubCommits（預設 repo `justinsung10192-cmyk/orderingMaster2`）、`:277-291` getChangelog 合併邏輯。 | **新版無此功能**：新 `worker/src/handlers-extra.js:34` getChangelog 只查 DB 的 `changelog` 表，無 GitHub 抓取。 | 已涵蓋 |
| 82 | 廣播推播（管理員對全班發通知） | 管理員輸入標題＋內文，對全班推播；舊 `api/_actions/push.js:51` adminBroadcast、`client/src/app.js:1784` openBroadcastModal。 | 後端有：新 `worker/src/handlers-extra.js:196` adminBroadcast。**差在前端**：無入口；且需 VAPID 金鑰才能實際發送。 | 已涵蓋 |
| 83 | 推播訂閱開關（學生自助） | 學生在設定頁開／關手機通知；舊 `client/src/app.js:1061-1116` initPushUI／toggleNotifications。 | 新 `frontend/app.js:481-491` push-toggle（檢查 Service Worker／PushManager 支援，未設定金鑰時提示聯絡管理員）。 | 已涵蓋 |
| 84 | 推播狀態查詢（管理員） | 管理員查詢推播金鑰是否設定、訂閱裝置數、訂閱人數；舊 `api/_actions/push.js:40` adminGetPushStatus。 | 新 `worker/src/handlers-extra.js:192`；前端 `frontend/app.js:406-407`、`frontend/app.js:530` push-status。 | 已涵蓋 |
| 85 | 推播顯示（Service Worker 收到推播顯示通知） | Service Worker 收到 Web Push 顯示通知，點通知開首頁；舊 `client/public/sw.js`。 | 新 `frontend/sw.js`（push 事件顯示通知、notificationclick 開首頁；另有 app shell 快取）。**需 VAPID 金鑰**才能實際收到推播。 | 已涵蓋 |
| 86 | PWA：manifest＋Service Worker 離線快取 | 可釘選桌面、Service Worker 快取；舊 `client/public/manifest.json`、`client/public/sw.js`、`client/index.html`。 | 新 `frontend/manifest.json`、`frontend/sw.js`（快取 app shell，API 不快取）、`frontend/index.html:8` manifest 連結。 | 已涵蓋 |
| 87 | 「釘選到桌面」安裝提示 | 攔截 `beforeinstallprompt`，在設定頁顯示「釘選到桌面」按鈕；舊 `client/src/app.js:34` `deferredInstall`、`client/src/app.js:1016` 設定頁 install-app 按鈕。 | 新版只有 manifest＋sw，**無 `beforeinstallprompt` 處理、前端無安裝按鈕**（`frontend/app.js` 全文無 install 相關程式）。 | 已涵蓋 |
| 88 | 管理員設定頁（班級名／純儲值／催繳間隔／投票上限／結帳截止） | 班級名、純儲值模式、催繳間隔（僅 6／12／24 小時）、公告；舊 `api/_actions/admin.js:293-318`、`client/src/admin.js:1214` renderAdminSettings。 | 前端設定頁有班級名、每週投票上限、催繳間隔、結帳截止時間、純儲值模式（`frontend/app.js:398-411`）。**差異**：(1) 無公告編輯欄位（見 #78）；(2) 「結帳截止時間」為新版新增設定，舊系統無此設定，且**後端無任何流程使用該值**（僅 `adminGetSettings`／`adminSaveSettings` 讀寫，新 `worker/src/handlers-admin.js:315,327`）；(3) 催繳間隔新版放寬為 1–720 小時（舊版僅允許 6／12／24）。 | 已涵蓋 |
| 89 | 清除全部資料（需輸入 RESET-ALL） | 管理員輸入 RESET-ALL 清除全部資料（訂單、場次、錢包紀錄等）；舊 `api/_actions/admin.js:400` adminResetAllData。 | 新 `worker/src/handlers-admin.js:354-361`（同確認字串，清除 18 張表並歸零錢包）；前端 `frontend/app.js:532` reset-all。 | 已涵蓋 |
| 90 | 師長帳號僅行事曆＋個人設定 | 師長登入後導向行事曆，不顯示訂餐／投票／錢包／管理；舊 `client/src/app.js:321` getNavItems（師長隱藏訂餐／投票／錢包）、`api/gas.js:43-50`。 | 新前端 nav 雖仍列出訂餐／投票／錢包分頁給所有人（`frontend/app.js:112-116` 未按角色隱藏），但後端擋下師長呼叫（`worker/src/index.js:17-22,67-69`，403），且 `docs/TEST_REPORT.md` §3 驗證師長不可訂餐、不可看管理總覽、可新增行事曆事件。前端未隱藏分頁為小瑕疵（點了才被擋），核心權限已涵蓋；`calendarLogs` 例外見 #8。 | 已涵蓋 |
| 91 | RFID：卡片註冊／刷卡核銷／即時監控／韌體 | RFID 卡片綁定座號、刷卡自動核銷（取餐／結帳）、管理員即時監控刷卡事件、D1 Mini＋RC522 韌體；舊 `api/_actions/rfid.js:49-239`（9 個動作）、`client/src/admin.js:542-743` RFID 分頁、`rfid_firmware/d1mini_rc522.ino`、`supabase/schema.sql` rfid_cards／rfid_events／rfid_pending。 | **新系統完全沒有**：Worker 無任何 rfid 動作、migration 無 RFID 表、前端無 RFID 分頁。**此為使用者明確要求的刻意排除**，不列為缺失；取餐核銷改以 QR＋PIN 進行（見 #48–#51）。 | 刻意排除 |

## 新版有、舊版沒有的加強（供參考，不計入缺失）

- 登入 5 次失敗鎖 15 分鐘、PIN 猜測 5 次鎖 15 分鐘（舊版無帳號級鎖定）。
- 下單支援 `idempotencyKey` 冪等鍵；金流改單一 batch＋快照一致前置條件，修掉舊版併發重複扣款問題（`docs/TEST_REPORT.md` §5 問題 1）。
- QR 不再明文含 PIN（舊版 payload 含 PIN 可被掃碼者直接看到）；PIN 由 6 位改為 4 位（見 #49）。
- 備份匯出分頁不截斷（修掉舊版 1000 筆截斷）、剔除密碼雜湊／PIN／QR 雜湊／AI 金鑰。
- CORS allowlist、錯誤不洩漏內部細節、設定只更新有傳欄位（防清空）。
- 未完成首次設定者在路由層一律擋下（舊版只在 `completeSetup` 檢查）。
- 投票上限、結帳截止時間改為班級設定（舊版投票上限寫死 3、無結帳截止設定；但結帳截止時間目前無流程使用，見 #88）。

## 缺失清單（需補）

以下 5 項缺失＋38 項部分涵蓋，按建議優先順序排列；每項註明對照的舊模組與預計動的新檔案。

### 缺失（5 項）

> 以下 5 項已於 2026-12-11 全數補齊（見上方「補齊紀錄」），對照表狀態已改為已涵蓋；以下為審計當下的補法方向，留作紀錄。

1. **行事曆提醒：考試／作業前一天推播**（#59）
   - 舊模組：`api/cron.js` 第 4 步（台灣時間 8:00 後檢查隔天 `category IN ('考試','作業')` 事件，`last_calendar_reminder` 節流）。
   - 補法方向：新 `worker/src/index.js` runCron 補第 4 步（查隔天事件、發 `sendPushToClass`、寫 `last_calendar_reminder`）；前提是先補 #57 的分類欄位，否則無法篩選考試／作業；另需 VAPID 金鑰。
2. **複製逾期催繳文字**（#69）
   - 舊模組：`client/src/admin.js:1313` copyOverdue（以 `adminGetOverdueList` 資料組文字）。
   - 補法方向：新 `frontend/app.js` 總覽或設定頁加「複製逾期名單」按鈕，呼叫既有 `adminGetOverdueList`（新 `worker/src/handlers-admin.js:331` 已有，無需動後端），用 `navigator.clipboard.writeText` 複製。
3. **訂單／統計 CSV 匯出**（#72）
   - 舊模組：`client/src/admin.js:224` exportCsv（總覽訂單 CSV）。
   - 補法方向：新 `frontend/app.js` 總覽分頁加「匯出訂單 CSV」按鈕；資料來源可用既有 `adminGetDashboard`（新 `worker/src/handlers-admin.js:217`）的 `orders`，或新增 `adminGetDaySummary` 匯出；可比照既有 `export-activity`（`frontend/app.js:464`）的 Blob 下載寫法。
4. **線上備份還原**（#77）
   - 舊模組：`api/_actions/admin.js:462` adminRestoreBackup（上傳備份檔直接寫回）。
   - 補法方向：此為新版刻意改為 501 的設計（防備份檔直接覆蓋正式資料）。若要補回線上還原，需在新 `worker/src/handlers-admin.js:404` 實作「先驗證、對帳、再寫入」的還原流程並加二次確認；或維持現狀，僅在管理後台補一個「還原請用離線遷移工具」的說明與工具連結（`tools/migration/import-supabase.mjs`）。**建議先由使用者決定是否真的要線上還原**。
5. **更新日誌自動抓 GitHub commits**（#81）
   - 舊模組：`api/_actions/features.js:45-73` fetchGithubCommits、`getChangelog` 合併邏輯。
   - 補法方向：新 `worker/src/handlers-extra.js:34` getChangelog 補抓 GitHub commits（repo 需改為新 repo `justinsung10192-cmyk/OrderingMasterMuseApp`，舊預設為 orderingMaster2），與 DB 日誌合併去重；注意 Worker 內 `fetch` 需設 timeout，且無 token 時走未認證 API 有速率限制。

### 部分涵蓋（38 項，摘要版）

以下皆為「後端 API 已有、前端無入口」或「行為縮水」，補法以補前端入口為主，後端多半不需動：

**管理後台缺前端入口（後端已有，只需補 `frontend/app.js`＋對應分頁）**：
- #9 刪除帳號按鈕（`adminDeleteUser`，新 `worker/src/handlers-admin.js:274`）→ 帳號頁補刪除按鈕＋confirm。
- #10 免值日按鈕（`adminSetDutyExempt`，`:362`）→ 帳號頁補按鈕。
- #13 場次編輯／搬移日期／關閉／刪除（`adminUpdateSessionCutoff`／`adminUpdateSessionDate`／`adminCloseSession`／`adminDeleteSession`，`:91-131`）→ 排程頁每場次補操作按鈕，可沿用舊 `client/src/admin.js:2024` openSessionEditor、`:2203` openSessionDateModal 的表單欄位。
- #18 建立請客場次（`adminSaveSession` 的 `isTreat`／`treatCap`，`:48`）→ 新增場次流程補請客勾選＋上限欄位（現為兩次 `prompt()`，見 `frontend/app.js:499-504`）。
- #19 固定店家設定（`adminSaveRecurring`／`adminClearRecurring`，`:170-215`）→ 排程頁補固定店家區（沿用舊 `client/src/admin.js:500-516` 的版面與 `client/src/app.js:1551-1562` 的流程）；另補 Cron 每小時補展開（見下）。
- #23 管理員補單／改單（`adminGetOrderContext`／`adminEditOrder`，新 `worker/src/handlers-core.js:243-289`）→ 補管理員補單入口（沿用舊 `client/src/app.js:785` openAdminOrderSheet）。
- #24 管理員取消訂單（`adminCancelOrder`，`:236`）→ 總覽訂單明細補取消按鈕。
- #28 批次新增品項（`adminBatchSaveMenuItems`，`:554`）、#29 批次調價（`adminBatchAdjustPrice`，`:569`）→ 菜單頁補批次操作入口（沿用舊 `client/src/admin.js:2152` openPriceAdjustModal）。
- #31 月菜單匯入、#32 廠商菜單匯入（`adminImportMonthlyMenu`／`adminImportVendorMenu`，新 `worker/src/handlers-admin.js:454,475`）→ 每日菜單頁補匯入入口與預覽微調（沿用舊 `client/src/admin.js:1764-1894`）；需先有 AI 金鑰。
- #36 AI 設定頁（`aiGetSettings`／`aiSaveSettings`，新 `worker/src/handlers-extra.js:225-237`）→ 設定頁補 AI 設定區（沿用舊 `client/src/admin.js:1155` openAiSettingsModal 欄位：provider／金鑰／模型）。
- #41 週結算（`adminSettleWeek`，`:335`）、#42 手動調帳（`adminManualBalance`，`:353`）、#43 部分繳費（`adminPartialPay`，`:370`）→ 總覽／帳號頁／核銷頁各補入口（沿用舊 `client/src/admin.js:1035` openPayModal、`:2079` openAdjustBalanceModal）。
- #56 行事曆新增／編輯／刪除（`calendarCreate`／`calendarUpdate`／`calendarDelete`，新 `worker/src/handlers-extra.js:141-165`）→ 行事曆頁補事件編輯入口（沿用舊 `client/src/app.js:1946-2007` 的 modal 欄位：日期、標題、分類、說明）。
- #58 行事曆異動紀錄（`calendarLogs`，`:166`）→ 行事曆頁補「異動紀錄」切換顯示；另補師長白名單（見 #8）。
- #61 我的請假紀錄（`listLeave`，`:38`）→ 行事曆頁請假區補「我的請假」清單。
- #64 手動指派／清除值日（`adminSetDuty`／`adminClearDuty`，新 `worker/src/handlers-admin.js:368-381`）→ 總覽或新值日區補指派入口（沿用舊 `client/src/app.js:1416` openDutyEditor）。
- #66 推薦管理（`adminDeleteRecommendation`，新 `worker/src/handlers-extra.js:89`）→ 管理後台補「推薦」分頁（沿用舊 `client/src/admin.js:821` renderAdminReco），顯示 `listRecommendations` 清單＋刪除按鈕。
- #68 逾期清單（`adminGetOverdueList`，新 `worker/src/handlers-admin.js:331`）→ 總覽或設定頁補逾期清單顯示（沿用舊 `client/src/admin.js:1285` viewOverdue）。
- #71 單日彙總查詢（`adminGetDaySummary`，`:234`）→ 總覽補日期選擇器。
- #78 公告編輯（`adminSaveSettings` 的 `announcement`，`:320-329`）→ 管理員設定頁補公告 textarea（沿用舊 `client/src/admin.js:1249`）。
- #80 更新日誌管理（`adminAddChangelog`／`adminDeleteChangelog`，`:409-421`）→ 設定頁補日誌管理入口（沿用舊 `client/src/admin.js:1109` openManageChangelogModal）。
- #82 廣播推播（`adminBroadcast`，新 `worker/src/handlers-extra.js:196`）→ 管理員設定頁補廣播入口（沿用舊 `client/src/app.js:1784` openBroadcastModal：標題＋內文）；需 VAPID 金鑰。

**行為縮水／規格差異（需動後端或 migration）**：
- #8 師長 `calendarLogs` 被擋 → 新 `worker/src/index.js:17-22` `TEACHER_ALLOWED` 補 `calendarLogs`（對照舊 `api/gas.js:43-50`）。
- #27 品項選項編輯器 → 前端菜單頁補品項編輯入口（名稱、價格、說明、素食、選項清單），後端 `adminSaveMenuItem`（新 `worker/src/handlers-core.js:530`）已支援 `options`，不需動後端；可沿用舊 `client/src/admin.js:1633` openItemEditor。
- #38 錢包頁我的訂單／尚欠清單 → 前端錢包頁補訂單清單（資料已在 `getWalletHistory` 回傳的 `orders` 與 `cashUnpaid`，不需動後端；沿用舊 `client/src/app.js:932` loadWalletDetail 的版面）。
- #49 PIN 位數與拍照掃碼 → PIN 4 位為新版刻意更改（安全性改進），若使用者要求與舊一致再改回 6 位（動新 `worker/src/handlers-core.js:406,430` 與前端 maxlength）；拍照掃 QR 則補前端 `scanPhoto` 入口（沿用舊 `client/src/admin.js:1470`，以 `<input type=file>`＋圖片解碼）。
- #55 行事曆月曆格狀檢視 → 前端行事曆頁改月曆格狀版面（沿用舊 `client/src/app.js:1828-1946`）。
- #57 行事曆分類 → 需補 migration（`calendar_events` 加 `category` 欄）、`calendarCreate`／`calendarUpdate`／`calendarList`（新 `worker/src/handlers-extra.js:136-165`）支援分類，前端事件編輯補分類選項（舊分類：考試／作業／活動／其他，舊 `api/_actions/calendar.js:27`）。
- #63 總覽值日生 → 後端 `adminGetDashboard`（新 `worker/src/handlers-admin.js:217`）補 `dutyStudents`（沿用舊 `api/_actions/admin.js:16-40` computeDuty：手動指派優先、否則依座號輪值、假日不排、免值日略過），前端總覽補值日顯示。
- #73 歷程記錄內容縮水 → 後端 `adminGetActivityLog`（新 `worker/src/handlers-admin.js:238`）若要回到舊版豐富度，需改查 `transactions`＋`orders` 並組出座號、姓名、中文類型、金額（沿用舊 `api/_actions/admin.js:320-358`），或在 `audit_log` 寫入時補齊 detail；前端匯出 CSV 欄位同步補齊。
- #87 釘選到桌面安裝提示 → 前端補 `beforeinstallprompt` 攔截＋設定頁安裝按鈕（沿用舊 `client/src/app.js:34` `deferredInstall` 與設定頁 install-app 按鈕）。
- #88 管理員設定頁 → 補公告欄位（見 #78）；「結帳截止時間」設定值目前無流程使用，需使用者決定用途（刪除該欄位，或補一個使用它的流程，例如逾時未結帳提醒）。
- #90 師長前端分頁未隱藏 → 前端 `navHtml`（新 `frontend/app.js:112-116`）按角色隱藏訂餐／投票／錢包／管理（沿用舊 `client/src/app.js:321` getNavItems）。
- #20 即時倒數、#21 週／日分組折疊、#22 30 秒輪詢 → 前端體驗項目，可沿用舊 `client/src/app.js:192` tickCountdowns、`:411-524` 分組邏輯；#22 為新版刻意改手動刷新，補回輪詢前需使用者確認（有效能與 D1 讀取成本考量）。

**Cron 缺口（需動 `worker/src/index.js` runCron）**：
- #19 固定店家每小時補展開（舊 `api/cron.js` 末段 `materializeRecurring`）→ runCron 補「展開未來 14 天固定店家場次」；新 `adminSaveRecurring` 已有展開邏輯（新 `worker/src/handlers-admin.js:170-198`），可抽共用函式。
- #59 行事曆提醒（見缺失第 1 項）。

### 待金鑰（6 項，不需寫程式，只需設定金鑰＋補前端入口）

- #33 AI 拍照辨識單張菜單、#34 AI 辨識整月菜單 PDF、#35 行事曆 AI 辨識、#37 雄中合作社爬蟲（末端辨識）：在 Cloudflare Worker 設定 Gemini 或 OpenAI 金鑰（環境變數或 `aiSaveSettings`），並補前端入口（見部分涵蓋 #31／#32／#36）。
- #74 逾期催繳推播、#75 訂餐開始／即將截止推播：設定 VAPID 金鑰（`wrangler.toml`／Worker secrets），Cron 已排程每小時（`crons = ["0 * * * *"]`），前端訂閱開關已有（#83）。
- 另 #82 廣播推播亦需 VAPID 金鑰（列為部分涵蓋，因還缺前端入口）。

## 複查紀錄（2026-12-11 晚間）

獨立複查（唯讀、舊系統僅純文字檢視）發現上表宣稱的 83／1／0／6／1 不成立：後端 handler 與前端入口大多存在，但多處前後端欄位／參數對不上，實際操作會失敗。以「使用者做得到」標準，複查當下應為已涵蓋 63／部分涵蓋 21／缺失 0／待金鑰 6／刻意排除 RFID 1。降級 20 項：#11、#13、#14、#17、#18、#23、#25、#26、#27、#28、#29、#30、#36、#48、#49、#64、#71、#73、#83、#89。

同日晚間全數修復並以 `scripts/validate-parity.mjs` 新增迴歸檢查驗證（56/56 通過；另 validate 108/108、load 通過、security 46/46、test-push 8/8）：

- 參數／欄位對齊：#17 取消訂單改送 sessionId（後端亦接受 orderId）、#13 整週截止改送 weekLabel、#14 放假欄位改讀 holidayDates、#25–#29 菜單頁店家 id 改用 storeId（每日菜單店名對照同修）、#48／#49 QR 改以 JSON 字串編碼且後端可解析、座號核銷／值日改送 seatNo（後端亦接受 studentNo）、#83 `getPublicConfig` 補 `pushConfigured`（未設定時前端隱藏推播開關並顯示說明）、#89 `adminResetAllData` 修 `push_subscriptions` 無 class_id 欄的 SQL 錯誤（改以 user_id 子查詢刪除）。
- 行為補齊：#11 排程頁補週別切換（上一週／本週／下一週）與零場次時的新增入口、#18 請客改回「每人免費上限」語意（原誤作全班總額度池，treat_used 僅累計顯示）、#23 管理員補單可選任意日期、#30 每日菜單補月份查詢／全筆顯示／刪除整日、#36 AI 設定補 provider（auto／gemini／openai）與 OpenAI 模型欄位、#71 單日彙總補 dutyStudents／unpaidDebtors、#73 學生下單／改單／取消與取餐標記補寫 audit、歷程補載入更多（offset）。
- 其他一併修正：投票上限設定接線（讀 classes.votes_per_week）、推薦清單顯示自己的推薦、請假／自訂欠費操作後即時刷新、備份下載 toast 筆數、師長隱藏請假卡、帳號角色可設定 Teacher（新增帳號可選角色）、AI 匯入預覽預選來源店家、訂餐頁日期分組可折疊、移除被誤暴露為 action 的 `resolveVerificationRecord`。
- AI 金鑰路徑修復（#31–#37 前置）：統一 `callAI()`（Gemini 優先／OpenAI 備援，金鑰 DB 或環境變數皆可，Gemini 失敗亦備援；PDF 需 Gemini 並明確報錯）、爬蟲大 PDF base64 分段轉換、爬蟲 action 補管理員權限、JSON 解析容錯、60 秒逾時／約 15MB 上限／mime 白名單、錯誤依狀態分類、金鑰改 header 傳送、前端清除金鑰按鈕。AI 實際辨識仍待使用者填入金鑰（#33／#34／#35／#37 維持待金鑰）。
- 推播（#74／#75／#82／#83／#85）：`push.js` 原為舊 aesgcm 草案格式，整支重寫為 RFC 8291 aes128gcm 並以附錄 A 測試向量驗證（test-push 8/8）；VAPID 金鑰已產生並設為 Worker secrets（私鑰僅存 Cloudflare、無備份，換金鑰所有人須重新訂閱），#74／#75 轉為已涵蓋。實際裝置訂閱與送達待使用者實測。
- #22 維持部分涵蓋（無 30 秒輪詢，刻意決策）；#59／#82／#85 分類維持已涵蓋（程式面成立，發送需裝置先訂閱推播）。

修復後狀態：已涵蓋 85／部分涵蓋 1（#22）／缺失 0／待金鑰 4（AI）／刻意排除 RFID 1，共 91 項。

## 場次大複查（2026-12-13）

週別回復舊系統基準，排程／公布／整週截止／投票／結算／固定店家以日期範圍作用；空菜單、重複同店同日、已有訂單編輯、關閉重開、每日菜單匯入語意與學生可見性已修復。常用按鈕移到上方 sticky。詳見 docs/DEPLOYMENT.md。
