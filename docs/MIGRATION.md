# 遷移說明（離線匯入）

> **狀態：完整匯出檔已取得並驗證通過，等待使用者確認切換時機後匯入。**
> 2026-12-13 使用者以 pg_dump 匯出 `workspace/user/files/ordering-backup.sql`（3.3MB，含個資，勿推 GitHub）。

## 2026-12-13 pg_dump 匯出檔驗證結論：完整可用

- 逐表筆數：transactions 3013、menu_items 2036、auth_tokens 1896、orders 1332、
  verification_records 739、sessions 225、votes 183、stores 48、rfid_events 47、users 39、
  push_subscriptions 28、holidays 25、calendar_events 24、rfid_cards 8、changelog 7、
  custom_debts 5、app_settings 5、menu_recommendations 4、duty_assignments 4、recurring_menu 1、
  classes 1；calendar_event_logs／leave_requests／rfid_pending 為 0 筆。共 9670 筆，無 1000 筆截斷跡象。
- 日期範圍：orders／transactions 2026-09-08 至 2026-12-11（匯出日 12-13 為週日，最後上課日 12-11），
  資料涵蓋到匯出前最後一個上課日；sessions 排到 2026-12-31，未來場次 17 筆（3 筆開放）。
- 參照完整性：全部外鍵孤兒列 0；訂單品項 1462 行全部指得到菜單（舊備份 523 行指不到的問題消失），
  品項加總與訂單總額 1332 筆全數吻合。
- 金流：訂單總額 12213400 分、已付 12037000 分、未結 176400 分（其中未刪除訂單僅 1 筆 $120，
  其餘為已刪除訂單）；錢包餘額合計 38500 分；以 TopUp+Wallet+Manual+Refund 推算錢包，
  39 人中 33 人完全吻合，6 人餘額比交易推算少合計 165400 分（舊系統既有帳差，遷移照原樣搬餘額與交易）。
- custom_debts 5 筆合計 21177700 分，其中 3 筆為 9999／99999／99999 元（疑似測試欠費），
  是否保留待使用者決定。
- app_settings 鍵名：announcement（匯入）、rfid_last_seen／rfid_device_secret（跳過）、
  last_calendar_reminder／last_overdue_reminder（Cron 節流時間戳，跳過）。**無 AI 金鑰設定。**
- classes：name=210、overdue_remind_hours=6、pure_balance_mode=false。匯入會把正式站班級名
  由「三年甲班」改為「210」（可用工具 --class-name 覆寫），待使用者決定。

## 遷移工具修正（2026-12-13）

`tools/migration/import-supabase.mjs` 原本只支援 JSON，--format sql 未實作，已補齊並修正：
pg_dump column-inserts 解析；orders.items 雙層編碼 JSON 正規化＋itemId 改寫新 uuid；
**密碼改設預設密碼 lunch1234 雜湊（原工具設 NULL 會導致全員無法登入）**；
app_settings 過濾（rfid／金鑰類／節流時間戳跳過並列鍵名）；calendar category 匯入；
警告彙總不列座號；INSERT 改失敗即停（原 INSERT OR IGNORE 會靜默漏匯）；
新增 --clean-existing 清理種子資料（FK 安全順序）與 --class-name 覆寫。
乾跑：0 錯誤、3 警告。本地 D1 完整演練（migrations＋種子＋清理＋匯入 7713 句，約 15 秒）：
逐表筆數／金額與匯出檔全數吻合、foreign_key_check 0 違規、must_change_password 39/39。
既有測試：validate 107/108（1 失敗為週日跨週的既有日期相依問題，與本次修改無關）、
exception-test 378/378。

## 匯入計畫（待使用者下令）

1. 切換時機選無訂餐進行時；匯出後舊系統新訂單不會跟過來，必要時切換前重新匯出。
2. 匯入前先唯讀備份正式 D1 現況（37 種子帳號、0 訂單、1 推播訂閱）存本機，不推 GitHub。
3. 產生匯入 SQL：`--format sql --clean-existing --sql-out <本機路徑>`（含個資，勿推 GitHub），
   以 wrangler d1 execute --remote --file 匯入（約 7713 句；正式環境建議分批或確認單檔可執行）。
4. 匯入後驗證：逐表筆數、錢包合計 38500 分、訂單總額、FK 檢查、座號登入抽測（預設密碼＋首次設定）。
5. 回滾：以匯入前備份重建（清理＋還原種子狀態）；舊系統未動，可隨時切回舊站。
6. 全班影響：密碼全數重設為 lunch1234 首次登入改密碼；推播重新訂閱（含正式站既有 1 筆訂閱將被清除）；
   RFID 資料不搬；未來場次與投票保留，可直接接續訂餐。

## 舊狀態紀錄（2026-12-11）

> 使用者 2026-12-11 指示先做新系統，遷移之後再說。本文件只說明「到時怎麼做」，不要把遷移列為已完成。

## 建議的匯出格式（完整遷移）

請使用者之後提供以下任一種（以完整為優先）：

1. **pg_dump（最完整）**：`pg_dump --data-only --column-inserts` 或完整 dump（含 schema＋資料），
   由 Supabase Dashboard → Database → Backups，或本機 `pg_dump` 連唯讀帳號執行。
2. **Supabase SQL 匯出**：Dashboard → SQL Editor 匯出各表完整資料（務必分頁匯出，
   舊 `adminExportBackup` 的 `select('*')` 無分頁會被截斷在 1000 筆）。

不要用舊系統內建備份功能（`adminExportBackup`）當完整遷移來源：它無分頁、
會截斷，且不含密碼雜湊、token、推播訂閱。

## 現有備份的結論（已驗證，2026-12-11）

- 來源：`workspace/user/files/-2026-12-11.json`（原始檔未動），舊系統內建備份輸出，21 張表。
- 轉換檔：`migration/converted-backup-2026-12-11.json`（4365 筆），說明見 `migration/MIGRATION_NOTES.md`。
- **部分可用，但不完整，絕對不要當作完整遷移來源**：
  - `orders`、`transactions`、`menu_items` 剛好各 1000 筆（被截斷）。
  - `transactions` 只到 2026-11-06，但 `orders` 到 2026-12-09，11/6 後金流缺失。
  - `menu_items` 從 legacy id 341 開始，1100 個訂單品項中有 523 筆指不到備份裡的菜單。
  - `users` 沒有密碼雜湊，`auth_tokens`、`push_subscriptions` 完全不在備份裡：
    新系統所有人要重設密碼（預設密碼 `lunch1234`，首次登入強制改密碼）、重新登入、重新訂閱推播。
  - `verification_records` 399 筆 Pending 全部已過期，轉換檔已改為 Expired，不可再當核銷憑證。
  - `sessions` 有 200 筆過期仍 `is_open=1`，轉換檔已改為關閉。
  - `app_settings` 裡的 RFID 裝置密鑰在原始檔是明文，轉換檔已遮蔽；新系統不要 RFID，不可沿用。
  - `rfid_cards`（8 筆）、`rfid_events`（47 筆）遷移時直接忽略。

## 匯入工具

`tools/migration/import-supabase.mjs`（預設 `--dry-run` 只驗證；`--sql-out` 產生 D1 SQL）。

安全規則（寫死在工具內）：
- 不匯入明文密碼（備份本來就沒有雜湊）；匯入的使用者全部 `must_change_password=1`，
  以預設密碼 `lunch1234` 登入後首次設定。
- 不匯入 token／推播訂閱（作廢重發、重新訂閱）。
- 核銷 payload（含明文 PIN）整欄丟棄，`pin_hash` 改寫為 `redacted`；PIN／QR 重新產生。
- RFID 兩表直接忽略；RFID 設定跳過。
- 金額轉分、時間轉毫秒、保留 `legacy_id`。

匯入前驗證項目：筆數、參照完整性、訂單品項加總、錢包合計、1000 筆截斷偵測、
交易日期缺口、唯一約束衝突預檢、未過期 Pending 憑證。

實測（2026-12-11，以轉換檔 dry-run）：0 錯誤、5 警告（3 表各 1000 筆截斷、
交易最晚 2026-11-06 早於訂單 2026-12-09、739 筆 payload 將被丟棄）；
孤兒訂單／交易 0、訂單品項 1100 行、523 行指不到菜單、錢包合計 47000 分、
訂單總額 9103600 分、已付 8951700 分、未結 151900 分；產生 SQL 4307 句、其中 0 行含 RFID。

## 欄位對應（重點）

| 舊（Postgres） | 新（D1） | 備註 |
|---|---|---|
| `id bigint identity` | `id TEXT (uuid)`＋`legacy_id` | 舊 id 只留對帳用 |
| 金額 `numeric(10,2)` | `INTEGER 分` | ×100 四捨五入 |
| `timestamptz` | `INTEGER 毫秒` | UTC epoch ms |
| `boolean` | `INTEGER 0/1` | |
| `jsonb`（options/items） | `TEXT` JSON 字串 | |
| `password_hash`/`salt` | 備份無此欄 → 全部重設為預設密碼 | 雜湊格式相容（PBKDF2-SHA256 100k，salt 為字串） |
| `auth_tokens` | 不匯入 | 全部重新登入 |
| `push_subscriptions` | 不匯入 | 重新訂閱 |
| `verification_records.payload` | 丟棄 | PIN／QR 重新產生 |
| `rfid_cards`／`rfid_events` | 忽略 | 新系統無 RFID |
| `sessions.is_open=1` 且已過期 | 改為關閉 | |
| `verification_records` Pending 且已過期 | 改為 Expired | |

## 正式匯入完成（2026-12-13，使用者指示：匯入＋金錢歷程清零＋年度報告）

> 中途狀態：原「完整匯入（含金錢歷程）」計畫在正式寫入前被使用者修訂，
> 正式 D1 從未寫入金錢歷程；先唯讀核對現況（37 種子帳號、0 訂單、3 店家、
> 1 推播訂閱、班級名當時為「210」）並完整備份至本機
> `migration/backups/prod-d1-pre-import-2026-12-13.json`（gitignored，不推 GitHub），
> 另留 D1 Time Travel bookmark 於同目錄本機檔供回滾。

- 工具選項：`--format sql --clean-existing --class-name 三年甲班 --zero-financial-history`
  （含 `--drop-test-debts` 精確刪除選項，但清零後 custom_debts 全不匯入，測試欠費自然不留）。
- 保留：classes（三年甲班）、users 39（密碼全重設預設、首次登入強制改）、stores 48、
  menu_items 2036、recurring_menu 1、sessions 225（未來開放 3、treat_used 清零）、
  votes 183、holidays 25、calendar_events 24、duty_assignments 4、menu_recommendations 4、
  changelog 7、app_settings 1（announcement）。
- 清零證明：orders 0、transactions 0、custom_debts 0、verification_records 0、
  auth_tokens 0、push_subscriptions 0、audit_log 0；users.wallet_balance_cents 合計 0。
  略過彙總：orders 1332（12213400 分）、transactions 3013、custom_debts 5（21177700 分）、
  verification_records 739、原錢包合計 38500 分清零。
- 年度報告：清零前由完整匯出檔計算 2026 彙總快照 39 份存 `user_annual_reports`
  （migration 0005；只存彙總、不存逐筆歷程）。口徑：sessions.order_date 2026 年、
  未刪除訂單為主、取消另計。對帳：未刪除 1281 筆、總消費 11747400 分、取消 51 筆，
  與匯出檔同口徑全吻合；35 人有訂單、4 人 0 筆。每人只能看自己的詳細報告
  （後端取登入身分、忽略前端 userId）；含三項排名（訂餐次數/總消費/訂餐天數，
  同分同名次）與全班 Top 5 排行榜（座號/姓名/數值，不含錢包/欠費）。
  無快照年度由現有 orders 動態計算同格式（getAnnualReport）。
- 全班錢包總餘額：adminGetDashboard / adminListUsers 以 SQL 聚合回傳
  totalWalletBalance / totalWalletBalanceCents / walletAccountCount / nonzeroWalletCount，
  管理員總覽與帳號頁顯示；一般學生不可取得。
- 匯入方式：D1 import 端點上傳整份 SQL（2661 句）一次完成；匯入後逐表驗證與
  foreign_key_check（0 違規）通過。
- 回滾：以匯入前備份重建種子狀態，或 D1 Time Travel restore 至匯入前 bookmark；
  舊系統（orderingMaster2 / Supabase / Vercel）全程未動，可切回舊站。
- 全班影響：首次登入以預設密碼登入後強制改姓名/密碼；推播須重新訂閱；
  公布欄（登入後訂餐頁頂部）顯示公告與本人 2026 年度報告。
