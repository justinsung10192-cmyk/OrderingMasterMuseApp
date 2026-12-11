# 全系統健檢（2026-12-11 晚間）

使用者要求重新檢查系統與資料庫架構是否正常、不會有例外差錯、效率足夠。
方法：資料庫架構、例外處理、效率三段獨立審查（學期規模合成資料：
37 使用者、200–250 場次、3,000–7,800 訂單、5,000–11,244 交易），
發現問題即修復、跑全套測試、同步上線。

## 結論

骨架正確（整數分、partial unique index、token/QR 雜湊、單 batch 結算），
但查出數個會隨時間或併發實際爆發的問題，已全數修復（見下）。
全班尖峰吞吐綽綽有餘（37 人同時 bootstrap→下單牆鐘約 0.71 秒，本機悲觀條件）。

## 一、資料庫架構

- 24 表、208 欄、32 顯式索引、0 FK、1 CHECK；金額 10 欄全 INTEGER 分。
- 本機合成 DB `integrity_check` = ok；39 條熱門查詢 EXPLAIN：真全表掃描僅
  3 條小表（≤250 列）＋備份匯出 verification_records。
- **H1 金流部分提交**：adminManualBalance、adminPartialPay、settleOrder 改單
  金額不變、topUp/settleCash 多筆欠單其一被併發改動時，會部分寫入後才丟
  CONFLICT（幽靈交易、重複收款無痕）。修法：`users.version`/`orders.version`
  認領式樂觀鎖（migration 0003），batch 第一句認領並檢查全部前置條件，
  其餘每句以新 version 為 guard，全有全無；CONFLICT 自動重試 3 次。
  topUp 的 remainingDebtCents 原寫死 0，改為如實計算。
- **H2 IN 參數懸崖（必爆）**：核銷 resolveContext 把學生全部訂單場次 id 塞 IN，
  訂單 >100 筆後 QR/PIN/座號核銷全回 500（實測 117 場次重現）；Cron 欠繳催繳
  同型（>100 場次每小時必爆且連帶行事曆提醒停擺）。修法：改 JOIN 只查
  今日＋未結清；orderIds 分塊；Cron 步驟有界（LIMIT、日期下限）＋過期資料清理。
- **H3 非原子操作**：還原/重置/刪場次逐列操作。修法：重置與還原刪除改單一
  batch；還原寫入前全量型別驗證（金額整數、布林 0/1、id 不重複）＋分批
  batch 寫入；刪場次/清固定店家/清每日菜單先關閉場次擋新單再退款並重查。
- **H4 型別防線**：options_json 與還原兩條入口可混入浮點/負價。修法：
  normalizeOptions 統一整數化並拒負價；computeOrderItems 驗整數；
  還原驗證 *_cents 非負整數。FK/CHECK 全面重建表未做（見殘餘風險）。
- **H5 冪等鍵**：前端從未送、後端非原子。修法：前端下單產生 UUID 並在
  重試時重用；後端先佔位（PENDING）再結算、完成寫結果、失敗刪佔位；
  鍵限字串 128 字並以 user 隔離；Cron 清 7 天前紀錄。
- 索引（migration 0003，EXPLAIN 驗證）：idx_orders_user_created
  （myOrders 2.54→0.48ms）、idx_menu_class_date、idx_leave_user、
  idx_sessions_open_notice、idx_sessions_week_date、欠費複合索引×2。
  LIKE 月份查詢改範圍查詢。未加 sessions 同店同日唯一索引（業務需求未確認），
  改以單句 INSERT...WHERE NOT EXISTS 原子防重複。
- 其他：投票上限改單句條件式寫入；login/PIN 限流改原子遞增；
  最後管理員保護寫進 UPDATE 條件；核銷產生上限＋作廢舊 Pending；
  店家軟刪除後同名復活重用；備份匯出改 keyset 分頁（原 OFFSET 無 ORDER BY）。

## 二、例外處理

- 新增 `scripts/exception-test.mjs`：362 項 assert（修復前 285 通過/78 失敗、
  14 筆 500；修復後 **362 通過/0 失敗**，34 項觀察）。
- 修掉：原型鏈 action（__proto__ 500、constructor 假成功）、非陣列 orderIds、
  null 元素、UNIQUE 未轉 409、NaN 分頁、seatNo 未驗格式＋前端 debtorSeat
  未跳脫的儲存型 XSS 鏈、不存在日期（2/30）、時間 99:99、過去日期排程/請假、
  型別冒充（布林/陣列金額、"false" 字串開啟純儲值/停用帳號/扣錢包）、
  負價選項、冪等鍵型別、dashboard 遠期日期 3.68 秒（computeDuty 改算術）、
  無 payload 上限（一般 1MB、AI 22MB）與 Content-Type 檢查、不存在 id 假成功、
  行事曆跨帳號改刪與 LIKE 萬用字元、欠費對象停用帳號不一致、密碼長度上限、
  adminImportVendorMenu 呼叫不存在函式（AI 匯入必 500）。
- 前端：api() 30 秒逾時、載入失敗有訊息可重試、openSession 錯誤處理、
  CSV 公式注入防護、localStorage 容錯、登入錯誤區分連線失敗。
- 全程無敏感洩漏（密碼雜湊/salt/SQL/stack 皆未出現），此點修復前後皆合格。

## 三、效率

- 熱門 API（學期規模、本機循序中位數）：getBootstrap 14.6ms、
  getSession 10.3ms、adminGetDashboard 18.0ms、placeOrder 14.0ms、
  login 32.0ms（PBKDF2）。壓力：同人併發下單 20 次僅 1 成功錢包只扣一次；
  37 人同時下單 37/37 牆鐘 233ms；下課尖峰 37×(bootstrap→下單) 37/37
  牆鐘 706ms；37 人同時登入 979ms。距離「慢到有感」約 3 倍餘裕，
  正式環境並行度高於本機單 isolate。
- 修掉的浪費：getBootstrap orders 改場次窗 JOIN（40.7KB 中 88% 為用不到的
  歷史訂單 → 只回窗內）、adminCatalog 排除每日菜單品項（306KB 全量問題
  主因）、dashboard/overdue 改 SQL GROUP BY 聚合、錢包歷程平行查詢＋
  欠款全量聚合（原只算最近 30 筆會少報）、投票省一趟查詢、
  SW 改 stale-while-revalidate 且只快取同源 200、changelog GitHub 逾時 8s→2s、
  同人併發儲值 CONFLICT 自動重試（原 20 併發僅 3 成功）。

## 測試（修復後全過）

validate 108/108、validate-parity 56/56、security 46/46、load 通過
（併發下單僅 1 成功、錢包 $950 只扣一次、讀取中位數 30–36ms）、
test-push 8/8、exception-test 362/362。

## 殘餘風險（誠實列出，非零風險）

- ~~Schema 無 FK、幾乎無 CHECK~~ **已修復（2026-12-11 晚間，使用者核准）**：
  migration 0004 重建全部 24 張表，加入 40 條 FK 參照（含複合 FK
  (class_id, user_id/store_id/session_id/order_id) 防跨班級參照）、52 個 CHECK
  （金額非負/交易非零、狀態列舉、布林 0/1、prior/wallet/treat 不超過總額）、
  UNIQUE 補齊（父表 (class_id, id) 供複合 FK）與效率索引（見下）。
  ON DELETE：金流 RESTRICT、短命資料 CASCADE、可空參照 SET NULL；
  log 表（audit_log、calendar_event_logs）與 calendar_events.created_by
  刻意不加 actor/event FK（紀錄須保留、還原不刪 audit_log）。
  程式配合：reset/restore 改子表先刪、約束違反轉結構化錯誤（FK 409／CHECK 400／
  UNIQUE 409，不洩漏 SQL）、還原驗證允許負交易金額（原整批拒絕含扣款的真實備份）。
  驗證：本機重建前後逐表 checksum 一致；三學年合成資料（訂單 50,509、交易
  100,000）重建 1.5 秒、integrity/FK check 乾淨；正式 D1 套用前備份＋預檢全零，
  套用後列數一致、孤兒/CHECK 寫入實測被擋且無殘留。exception-test 增至 378 項。

## 資料量成長效率（2026-12-11 晚間，使用者追加要求）

三學年合成資料（37 人、600 上課日、每天 3 場次：訂單 50,509、交易 100,000、
核銷 22,200、投票 13,320、audit 49,800、每日菜單 12,000）EXPLAIN＋延遲量測，
migration 0004 索引與查詢改寫前後對照（本機 sqlite 中位數）：

| 查詢 | 改前 | 改後 | 修法 |
|---|---|---|---|
| 備份匯出交易分頁（500/頁） | 85.6ms | 0.83ms | (class_id, id) 索引 ×7 表 |
| 備份匯出訂單分頁 | 29.9ms | 1.32ms | 同上 |
| Cron 欠繳催繳 | 16.2ms | ~1.8ms | EXISTS＋未結清 partial index 驅動 |
| 總覽欠款聚合 | 5.6ms | 0.70ms | idx_orders_unpaid partial index |
| 逾期清單 | 7.1ms | 2.1ms | 同上 |
| 錢包欠款聚合 | 3.1ms | 0.02ms | 同上 |
| 儲值抵欠查詢 | 3.4ms | 0.2ms | INDEXED BY idx_orders_unpaid |
| getBootstrap 本人訂單 | 4.1ms | 0.3ms | CROSS JOIN 場次窗驅動 |
| 核銷 resolveContext | 4.0ms | 分拆兩查詢 | 今日（場次驅動）＋未結清（partial index） |
| 週結算未結清 | 5.8ms | 0.6ms | CROSS JOIN 該週場次驅動 |
| Cron 清理（核銷/冪等） | 全表掃描 | 走索引 | (status, expires_at)/(created_at)/(updated_at) 索引＋每句 LIMIT 1000 有界 |
| 請假管理列表 | 0.76ms | 0.22ms | (class_id, leave_date DESC) |

其餘熱門查詢（getSession 菜單、錢包歷史含深分頁、投票 tally、PIN 查詢、
活動紀錄、每日菜單月查詢）改前即走索引，三學年規模皆 <1ms。
列表型 API 皆有 LIMIT/分頁、回傳有界。API 層實測（本機 dev＋三學年 DB）：
getBootstrap 中位數 41ms、dashboard 47ms、錢包歷史 37ms（與小資料量同級，
主要為本機 dev 固定開銷）；37 人併發 getBootstrap 37/37、牆鐘 510ms。
結論：三學年資料量下下課尖峰仍綽綽有餘，查詢成本不隨歷史資料線性成長
（未結清 partial index 只含未結清子集、日期窗查詢只碰窗內場次）。
累積型表清理：auth_tokens/核銷（30 天）/冪等鍵（7 天）/login_attempts 由 Cron
有界清理且有索引；transactions/audit_log 為帳目與稽核紀錄刻意保留，
查詢皆走 (user/class, created_at) 索引，成長不影響熱門路徑。
- PIN 以無鹽 SHA-256 儲存（4 位數，DB 外洩可反查）；已有限流與作廢舊碼，
  改 HMAC 需新增 Worker secret，待使用者同意再做。
- 共用預設密碼 lunch1234、記住密碼明文存 localStorage：使用者指定保留的
  舊行為，風險已知。
- 無全域 rate limit（登入/PIN 有帳號級鎖定）；WAF/Rate Limiting 待使用者決定。
- AI 金鑰未設定，AI 辨識未實測；推播實際送達待使用者裝置實測。
- 還原仍非全域原子（分批 batch，整批失敗逐筆重試）；寫入前已全量驗證，
  失敗機率低，但極端情況仍可能部分還原，操作前請先匯出備份。
