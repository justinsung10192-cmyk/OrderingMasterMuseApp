-- OrderingMasterMuseApp — D1 (SQLite) schema v1
-- 設計原則（對照舊系統 supabase/schema.sql 的修正）：
-- 1. 金額一律 INTEGER「分」儲存，杜絕舊系統 numeric/float + round2 的浮點誤差。
-- 2. id 一律 TEXT (crypto.randomUUID)，不用可預測的連續 bigint，避免列舉攻擊；
--    舊系統的 bigint id 只保留在 legacy_id 欄位，供遷移對帳用。
-- 3. 關鍵唯一約束直接寫進 schema（舊系統靠程式碼先查再寫入，有競態）：
--    訂單 (session_id, user_id) 未刪除唯一、投票 (user_id, week_label, store_id) 唯一。
-- 4. 所有外鍵欄位都有索引；D1 不強制 FK，完整性由 Worker 交易保證。
-- 5. 密碼雜湊格式：pbkdf2-sha256, 100000 次，salt 16 bytes hex，hash 32 bytes hex，
--    與舊系統演算法相容（可直接沿用舊雜湊值）。預設密碼照舊系統：37 組帳號皆為
--    lunch1234（固定 salt 3f9c2e7a1b5d8f0e6a4c2b8d9e7f1a3c，與舊種子相同），
--    首次登入強制改姓名與密碼；改密碼後改用每人隨機 salt。
-- 6. 時間一律存 UTC epoch 毫秒 INTEGER（*_at）＋ ISO 文字（cutoff_iso 供顯示），
--    不再用舊系統「手動 +8 小時」的做法；週別一律由 Worker 以 Asia/Taipei 時區計算。

CREATE TABLE IF NOT EXISTS classes (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  pure_balance_mode INTEGER NOT NULL DEFAULT 0,
  overdue_remind_hours INTEGER NOT NULL DEFAULT 24,
  votes_per_week INTEGER NOT NULL DEFAULT 3,
  settlement_cutoff TEXT NOT NULL DEFAULT '15:00',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  student_no TEXT NOT NULL,
  seat_no TEXT NOT NULL,
  student_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  salt TEXT,
  role TEXT NOT NULL DEFAULT 'Student' CHECK (role IN ('Student','Admin','Teacher')),
  wallet_balance_cents INTEGER NOT NULL DEFAULT 0,
  is_disabled INTEGER NOT NULL DEFAULT 0,
  must_change_password INTEGER NOT NULL DEFAULT 1,
  duty_exempt INTEGER NOT NULL DEFAULT 0,
  auth_version INTEGER NOT NULL DEFAULT 0,
  legacy_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (class_id, student_no),
  UNIQUE (class_id, seat_no)
);
CREATE INDEX IF NOT EXISTS idx_users_class ON users (class_id);
CREATE INDEX IF NOT EXISTS idx_users_role ON users (class_id, role);
CREATE INDEX IF NOT EXISTS idx_users_legacy ON users (legacy_id);

CREATE TABLE IF NOT EXISTS auth_tokens (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'Session',
  token_hash TEXT NOT NULL UNIQUE,
  auth_version INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON auth_tokens (user_id);
CREATE INDEX IF NOT EXISTS idx_tokens_expires ON auth_tokens (expires_at);

CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stores (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  legacy_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (class_id, name)
);
CREATE INDEX IF NOT EXISTS idx_stores_class ON stores (class_id);

CREATE TABLE IF NOT EXISTS menu_items (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  name TEXT NOT NULL,
  dish TEXT NOT NULL DEFAULT '',
  price_cents INTEGER NOT NULL DEFAULT 0,
  options_json TEXT NOT NULL DEFAULT '[]',
  menu_date TEXT NOT NULL DEFAULT '1970-01-01',
  is_vegetarian INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  legacy_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_menu_store ON menu_items (store_id, menu_date);
CREATE INDEX IF NOT EXISTS idx_menu_class ON menu_items (class_id, store_id);

CREATE TABLE IF NOT EXISTS recurring_menu (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  cutoff_time TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (class_id, store_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  order_date TEXT NOT NULL,
  cutoff_at INTEGER NOT NULL,
  cutoff_iso TEXT NOT NULL,
  week_label TEXT NOT NULL,
  is_open INTEGER NOT NULL DEFAULT 0,
  is_treat INTEGER NOT NULL DEFAULT 0,
  treat_cap_cents INTEGER NOT NULL DEFAULT 0,
  treat_used_cents INTEGER NOT NULL DEFAULT 0,
  start_notice_sent INTEGER NOT NULL DEFAULT 0,
  cutoff_reminder_sent INTEGER NOT NULL DEFAULT 0,
  closed_at INTEGER,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  legacy_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_class_date ON sessions (class_id, order_date);
CREATE INDEX IF NOT EXISTS idx_sessions_week ON sessions (class_id, week_label);
CREATE INDEX IF NOT EXISTS idx_sessions_cutoff ON sessions (cutoff_at);

CREATE TABLE IF NOT EXISTS holidays (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  holiday_date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (class_id, holiday_date)
);

CREATE TABLE IF NOT EXISTS duty_assignments (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  duty_date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (class_id, duty_date, user_id)
);
CREATE INDEX IF NOT EXISTS idx_duty_class_date ON duty_assignments (class_id, duty_date);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  items_json TEXT NOT NULL DEFAULT '[]',
  total_cents INTEGER NOT NULL DEFAULT 0,
  prior_paid_cents INTEGER NOT NULL DEFAULT 0,
  wallet_paid_cents INTEGER NOT NULL DEFAULT 0,
  treat_covered_cents INTEGER NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL DEFAULT 'UnpaidCash',
  pickup_status TEXT NOT NULL DEFAULT 'Pending',
  note TEXT NOT NULL DEFAULT '',
  is_deleted INTEGER NOT NULL DEFAULT 0,
  legacy_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_session ON orders (session_id);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders (user_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (class_id, is_deleted, payment_status);
-- 未刪除訂單：同一場次每人只能有一筆（舊系統靠 JS 先查再 RPC，有競態）
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_unique_active ON orders (session_id, user_id) WHERE is_deleted = 0;

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  order_id TEXT,
  amount_cents INTEGER NOT NULL,
  kind TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tx_class ON transactions (class_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tx_order ON transactions (order_id);

CREATE TABLE IF NOT EXISTS verification_records (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  session_id TEXT,
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  pin_hash TEXT NOT NULL,
  intent TEXT NOT NULL DEFAULT 'pickup',
  status TEXT NOT NULL DEFAULT 'Pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verify_user ON verification_records (user_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_verify_pin ON verification_records (pin_hash) WHERE status = 'Pending';

CREATE TABLE IF NOT EXISTS votes (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  week_label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, week_label, store_id)
);
CREATE INDEX IF NOT EXISTS idx_votes_week ON votes (class_id, week_label);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  keys_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions (user_id);

CREATE TABLE IF NOT EXISTS app_settings (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  UNIQUE (class_id, key)
);

CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  event_date TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cal_class_date ON calendar_events (class_id, event_date);

CREATE TABLE IF NOT EXISTS calendar_event_logs (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  event_id TEXT,
  action TEXT NOT NULL,
  actor_id TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cal_logs ON calendar_event_logs (class_id, created_at DESC);

CREATE TABLE IF NOT EXISTS custom_debts (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  creditor_id TEXT NOT NULL,
  debtor_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  is_settled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_debt_creditor ON custom_debts (class_id, creditor_id);
CREATE INDEX IF NOT EXISTS idx_debt_debtor ON custom_debts (class_id, debtor_id);

CREATE TABLE IF NOT EXISTS leave_requests (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  leave_date TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Pending',
  resolved_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_leave_class ON leave_requests (class_id, status, leave_date);

CREATE TABLE IF NOT EXISTS menu_recommendations (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  store_name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reco_class ON menu_recommendations (class_id, created_at DESC);

CREATE TABLE IF NOT EXISTS changelog (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  version TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_changelog ON changelog (class_id, created_at DESC);

-- 統一 audit log：舊系統只有行事曆 log；v1 所有管理員寫入操作都寫一筆
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_class ON audit_log (class_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log (actor_id, created_at DESC);

-- 種子：demo 班級（與舊系統 schema.sql 一致的班級代號與名稱）
INSERT OR IGNORE INTO classes (id, class_id, name, pure_balance_mode, overdue_remind_hours, created_at, updated_at)
VALUES ('class-demo', 'demo', '三年甲班', 0, 24, 0, 0);
