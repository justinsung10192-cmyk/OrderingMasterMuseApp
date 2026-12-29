-- 0009：班費總帳改版（2026-12-29 使用者定版口徑）。
-- 錢盒 baseline 起點（type='baseline'，amount=起點錢盒金額，meta_json 存起點當下
-- 現金流入聚合快照 inflowCents）；欠班費應付（type='payable', category='class_debt'，
-- amount 可正可負，以加總為應付總額；償還以 expense category='class_debt' 登記扣錢盒）。
-- 重建 fund_entries 放寬 CHECK 並加 meta_json；舊資料（adjustment/count）全數保留。
CREATE TABLE fund_entries_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  type TEXT NOT NULL CHECK (type IN ('expense', 'adjustment', 'count', 'baseline', 'payable')),
  category TEXT NOT NULL DEFAULT '' CHECK (category IN ('', 'store', 'refund', 'other', 'class_debt')),
  amount_cents INTEGER NOT NULL CHECK (
    (type = 'expense' AND amount_cents > 0)
    OR (type = 'count' AND amount_cents >= 0)
    OR (type = 'baseline' AND amount_cents >= 0)
    OR (type = 'adjustment' AND amount_cents <> 0)
    OR (type = 'payable' AND amount_cents <> 0)
  ),
  entry_date TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO fund_entries_new (id, class_id, type, category, amount_cents, entry_date, note, meta_json, created_by, is_deleted, created_at, updated_at)
  SELECT id, class_id, type, category, amount_cents, entry_date, note, '', created_by, is_deleted, created_at, updated_at FROM fund_entries;
DROP TABLE fund_entries;
ALTER TABLE fund_entries_new RENAME TO fund_entries;
CREATE INDEX IF NOT EXISTS idx_fund_entries_class ON fund_entries (class_id, type, is_deleted, created_at DESC);
