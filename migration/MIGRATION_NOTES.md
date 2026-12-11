# 備份檔檢查與轉換說明（2026-12-11）

來源：使用者上傳 `workspace/user/files/-2026-12-11.json`（2.0 MB），
是舊系統 `adminExportBackup` 備份功能的輸出，格式為 `{tables: {...}}`，共 21 張表。
原始檔未動，轉換檔在同目錄 `converted-backup-2026-12-11.json`。

## 結論：資料「部分可用，但不完整」，不能當作完整遷移來源

### 可用的部分
- 班級 1 筆（210 班）、使用者 39 筆（37 學生 + 2 管理者）、店家 48 筆、場次 225 筆、投票 183 筆、行事曆 24 筆、放假 25 筆、RFID 卡 8 筆等，未滿 1000 筆的表基本完整。
- 備份內的參照檢查通過：訂單、交易、菜單、場次、投票對使用者／店家／場次都沒有孤兒；1000 筆訂單的品項小計加總都等於 total_price。
- 時間範圍約 2026-09-03 至 2026-12-11，符合使用者說的「用了約兩個月」。

### 不完整／缺失的證據
1. `orders`、`transactions`、`menu_items` 剛好各 1000 筆。舊程式 `api/_actions/admin.js` 的 `adminExportBackup` 用 `supabase.from(table).select('*')`，沒有寫 limit／分頁，Supabase 預設上限就是 1000 筆，所以這三張表被截斷了。
2. `transactions` 只到 2026-11-06，但 `orders` 一直有到 2026-12-09，11/6 之後的金流交易缺失。
3. `menu_items` 從 legacy id 341 才開始，到 2426，區間內缺 1086 個 id；1100 個訂單品項中有 523 筆指不到備份裡的菜單品項。
4. `users` 沒有密碼雜湊（舊備份設計上會把 `password_hash`、`salt`、`auth_version` 拿掉），所以新系統無法沿用舊密碼，所有人第一次登入都要重設密碼。
5. `auth_tokens`、`push_subscriptions` 根本不在備份裡：所有登入 session 作廢、推播要重新訂閱。
6. `verification_records` 有 399 筆 Pending，但全部都已過期（expires_at < 2026-12-11），不能再當有效核銷憑證。
7. `sessions` 有 200 筆已過日期卻還標 `is_open=1`，是舊系統沒關場次的問題。

### 轉換檔做了什麼
- Boolean 轉 0/1、dict／list 欄位（`menu_items.options`、`orders.items`）轉 JSON 文字、時間保持 ISO 文字。
- 每筆保留 `legacy_id`（原本 Postgres id），新 D1 可以用自己的流水 id。
- 全部使用者 `must_change_password` 強制為 1。
- 過期的 Pending 核銷紀錄轉為 `Expired`；過期仍開著的場次轉為關閉。
- `app_settings.rfid_device_secret` 在原始檔是明文，已在轉換檔遮蔽，新系統必須重新產生、不可沿用。

### 要完整遷移還缺什麼
需要一份完整的 Supabase SQL 匯出（pg_dump 或 Supabase 的完整備份），不要再用系統內建的備份功能，
因為它一定會在 1000 筆被截斷。拿到完整匯出後，再用同樣的轉換邏輯重新產生一次轉換檔。
