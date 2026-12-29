-- 0008：班費總帳（2026-12-29）。additive 新表，不動既有資料。
-- 現金流入不重複記帳：由 orders 現金成分與 transactions TopUp 聚合（口徑見 docs/API.md）。
-- fund_entries 只記管理員手動登記：支出 expense（正數）、期初調整 adjustment（可正可負，
-- 以調整紀錄加總為期初金額，預設無紀錄＝0）、盒子實點 count（最新一筆為實點金額）。
-- 刪除為軟刪除（is_deleted=1）並寫 audit_log，保留對帳鏈。
CREATE TABLE IF NOT EXISTS fund_entries (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  type TEXT NOT NULL CHECK (type IN ('expense', 'adjustment', 'count')),
  category TEXT NOT NULL DEFAULT '' CHECK (category IN ('', 'store', 'refund', 'other')),
  amount_cents INTEGER NOT NULL CHECK (
    (type = 'expense' AND amount_cents > 0)
    OR (type = 'count' AND amount_cents >= 0)
    OR (type = 'adjustment' AND amount_cents <> 0)
  ),
  entry_date TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fund_entries_class ON fund_entries (class_id, type, is_deleted, created_at DESC);
