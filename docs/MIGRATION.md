# 遷移說明（離線匯入）

> **狀態：遷移暫緩。** 使用者 2026-12-11 指示先做新系統，遷移之後再說。
> 本文件只說明「到時怎麼做」，不要把遷移列為已完成。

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
