# 班級訂餐管理系統 — 新系統 v1（OrderingMasterMuseApp）

架構重寫、功能照舊：Cloudflare Pages（前端靜態）+ Cloudflare Workers（API）+
Cloudflare D1（SQLite）。舊系統（`orderingMaster2`，Vercel + Supabase）**完全未動**，
只當唯讀參考。

## 範圍說明（使用者 2026-12-11 糾正）

這次是「架構重寫，實際功能要一樣」：使用者看得到的功能、流程、操作方式都跟舊系統一樣。
只改底層：Workers + D1、金額整數分、D1 batch 交易＋樂觀鎖、取消定時輪詢、參數化查詢、
輸出跳脫、索引與分頁等效率與底層修正。

**照舊保留的功能**（特別列出）：
- 37 組預設帳號，預設密碼一律 `lunch1234`，首次登入強制改姓名與密碼。
- 記住密碼：勾選時座號與密碼存在本機，下次自動帶入（與舊系統行為一致）。
- 登入、訂餐、投票、錢包、核銷（QR + 4 位 PIN）、管理後台、行事曆、請假、推播、
  AI 菜單辨識等流程與欄位照舊系統。

**不做的**：RFID（使用者要求：新系統完全不要 RFID 功能；核銷只留 QR + 4 位 PIN）。

## 目錄

```
frontend/          前端（index.html、app.js、styles.css、manifest.json、sw.js；無建置步驟）
worker/src/        Workers 後端（index.js 路由、lib.js、db.js、auth.js、money.js、
                   handlers-core.js、handlers-admin.js、handlers-extra.js、push.js）
migrations/        D1 migration（0001_init.sql，24 張表）
scripts/           seed.mjs（種子資料）、validate.mjs（功能 E2E）、
                   load-test.mjs（壓力／併發）、security-test.mjs（資安＋滲透）
tools/migration/   離線遷移工具 import-supabase.mjs（預設 --dry-run 只驗證）
docs/              ARCHITECTURE.md（架構＋審計摘要）、API.md（API 清單）、
                   TEST_REPORT.md（四項測試結果）、MIGRATION.md（遷移說明）
migration/         轉換好的舊備份（converted-backup-2026-12-11.json，備用；遷移暫緩）
```

## 本機開發

```bash
npm install
npm run validate        # 全部 JS 語法檢查 + 無 TODO/RFID 檢查
node scripts/seed.mjs --out seed.sql
npx wrangler d1 migrations apply ordering-master-db --local
npx wrangler d1 execute ordering-master-db --local --file seed.sql
npm run dev:worker      # wrangler dev，http://localhost:8787
# 另開終端：cd frontend && npx serve .   （或任何靜態伺服器；API_BASE 預設 localhost:8787）
```

測試（全部本機／本地 D1，不碰正式資料）：

```bash
node scripts/validate.mjs        # 功能 E2E（需 wrangler dev 先跑在 :8787）
node scripts/load-test.mjs        # 壓力／併發
node scripts/security-test.mjs    # 資安＋滲透
```

## 部署（由主代理在使用者確認後再做，不要自行部署）

1. 建立 D1：`npx wrangler d1 create ordering-master-db`，把回傳的 `database_id` 填入 `wrangler.toml`。
2. 套用 migration：`npx wrangler d1 migrations apply ordering-master-db --remote`。
3. 產生 seed 並匯入：`node scripts/seed.mjs --out seed.sql` 後
   `npx wrangler d1 execute ordering-master-db --remote --file seed.sql`。
4. 設定 Secrets（`wrangler secret put`）：`VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_KEY`（推播用；
   未設定時推播功能回傳 not-configured，前端隱藏開關）、`GEMINI_API_KEY` 或 `OPENAI_API_KEY`
   （AI 辨識用，未設定時 AI 功能明確報錯）。
5. 部署 Worker：`npm run deploy:worker`；部署 Pages：`npm run deploy:pages`。
   前端 `frontend/index.html` 內的 `ORDERING_API_BASE` 需改為正式 Worker 網址。
6. 取消註解 `wrangler.toml` 的 Cron triggers（每小時提醒）後再部署一次。

## 環境變數

| 變數 | 用途 |
|---|---|
| `ALLOWED_ORIGINS` | CORS 允許來源（逗號分隔，例如 `https://ordering-master.pages.dev`）；未設定時不回 `Access-Control-Allow-Origin` |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | Web Push 金鑰（未設定 → 推播停用） |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` / `GEMINI_MODEL` | AI 菜單辨識（未設定 → AI 功能報錯） |

## 限制說明

- 單班制 v1（`class_id='demo'`）；多班級需再擴充。
- D1 無 Postgres function／列鎖：金流以 batch 交易＋樂觀鎖實作（見 `docs/ARCHITECTURE.md`）。
- 推播需 VAPID 金鑰；iOS 需 PWA 加入主畫面且 iOS 16.4+。
- 備份還原不支援線上直接覆寫（`adminRestoreBackup` 回 501），請走離線遷移工具。
- 預設密碼 `lunch1234` 與舊系統相同；首次登入強制改密碼。記住密碼會把密碼存於本機
  localStorage，與舊系統行為一致（共用裝置請勿勾選）。

## 遷移 live 資料還缺什麼

完整遷移仍需使用者之後提供完整的 **pg_dump / Supabase SQL 匯出**，到時再重新轉換一次。
現有備份（`migration/converted-backup-2026-12-11.json`，4365 筆）**部分可用、不完整**：
orders／transactions／menu_items 各被截斷在 1000 筆、11/6 後金流缺失、523 筆訂單品項指不到菜單、
使用者無密碼雜湊（須全部重設）、token／推播訂閱不在備份內。詳見 `docs/MIGRATION.md` 與
`migration/MIGRATION_NOTES.md`。
