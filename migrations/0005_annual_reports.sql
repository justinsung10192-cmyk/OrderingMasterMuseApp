-- 0005：使用者年度訂餐報告彙總快照（2026-12-13 新增）
-- 只保存每位使用者每年的彙總統計（stats_json），不保存逐筆訂單／交易／欠費歷程。
-- 用途：金錢歷程清零後，登入後公布欄仍可顯示本人年度訂餐統計；每人只能看自己的。
CREATE TABLE user_annual_reports (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  stats_json TEXT NOT NULL CHECK (length(stats_json) BETWEEN 2 AND 65536),
  generated_at INTEGER NOT NULL CHECK (generated_at >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  UNIQUE (class_id, user_id, year),
  UNIQUE (class_id, id),
  FOREIGN KEY (class_id, user_id) REFERENCES users(class_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_annual_reports_user_year ON user_annual_reports (class_id, user_id, year DESC);
CREATE INDEX idx_annual_reports_class_year ON user_annual_reports (class_id, year);
