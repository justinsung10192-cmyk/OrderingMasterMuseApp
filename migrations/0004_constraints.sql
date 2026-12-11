-- 0004：資料庫約束重建（2026-12-11 健檢殘餘風險第一點，使用者核准修正）
-- 24 張表全數重建，加入 FK／CHECK／UNIQUE 與效率索引。
--
-- 設計要點：
-- 1. class_id 一律 FK -> classes(class_id) ON DELETE RESTRICT（班級永不硬刪）。
-- 2. 跨班級參照防護：子表的 (class_id, user_id/store_id/session_id/order_id)
--    以複合 FK 參照父表 (class_id, id)，父表因此加 UNIQUE (class_id, id)。
--    單靠 user_id FK 擋不住「A 班訂單指向 B 班學生」，複合 FK 可以。
-- 3. ON DELETE 依現有程式語意：帳號/店家/場次/訂單皆軟刪除，硬刪除只發生在
--    重置/還原（程式已改為子表先刪）。金流相關（orders/transactions/custom_debts）
--    用 RESTRICT，絕不靜默連帶刪除帳目；短命資料（token/推播/冪等鍵/投票/值日/
--    請假/推薦/核銷紀錄）用 CASCADE；可空參照（核銷場次、請假核准者）用 SET NULL。
-- 4. log 表（audit_log、calendar_event_logs）與 calendar_events.created_by
--    刻意不加 actor/event FK：紀錄須在帳號/事件被刪後保留，且還原流程不刪
--    audit_log（加了會讓還原必爆）。class_id FK 仍加。
-- 5. CHECK 只加程式已保證的不變量：金額非負（錢包餘額永不為負——手動調帳與
--    結算皆有守衛；交易金額可負但不可為 0）、狀態列舉、布林 0/1、
--    prior/wallet/treat 不超過訂單總額。不加 treat_used <= treat_cap
--    （管理員可事後調降上限或關閉請客，used > cap 為合法狀態）。
-- 6. 重建順序父表先行：舊 schema 無 FK，逐表 CREATE 新表 -> 複製 -> DROP 舊表
--    -> RENAME -> 重建索引。輪到某表時尚無任何 FK 參照它，DROP 不會被擋，
--    RENAME 也不會改寫其他表的參照。D1 預設 foreign_keys=ON（本機實測），
--    複製資料時即逐列驗證新約束，違反者整批 migration 失敗（不會半套）。
-- 7. 效率索引（資料量成長驗證後補入）：idx_orders_unpaid（未結清訂單 partial
--    複合 index，總覽欠款/逾期/錢包欠款/儲值抵欠不隨歷史訂單變慢）、
--    匯出 keyset 分頁用 (class_id, id) 索引、Cron 清理用
--    verification_records(status, expires_at) / idempotency_keys(created_at) /
--    login_attempts(updated_at)、請假管理列表 (class_id, leave_date DESC)。

CREATE TABLE classes_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  pure_balance_mode INTEGER NOT NULL DEFAULT 0 CHECK (pure_balance_mode IN (0, 1)),
  overdue_remind_hours INTEGER NOT NULL DEFAULT 24 CHECK (overdue_remind_hours BETWEEN 1 AND 720),
  votes_per_week INTEGER NOT NULL DEFAULT 3 CHECK (votes_per_week BETWEEN 0 AND 10),
  settlement_cutoff TEXT NOT NULL DEFAULT '15:00',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO classes_new (id, class_id, name, pure_balance_mode, overdue_remind_hours, votes_per_week, settlement_cutoff, created_at, updated_at) SELECT id, class_id, name, pure_balance_mode, overdue_remind_hours, votes_per_week, settlement_cutoff, created_at, updated_at FROM classes;
DROP TABLE classes;
ALTER TABLE classes_new RENAME TO classes;

CREATE TABLE users_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  student_no TEXT NOT NULL,
  seat_no TEXT NOT NULL,
  student_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  salt TEXT,
  role TEXT NOT NULL DEFAULT 'Student' CHECK (role IN ('Student','Admin','Teacher')),
  wallet_balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (wallet_balance_cents >= 0),
  is_disabled INTEGER NOT NULL DEFAULT 0 CHECK (is_disabled IN (0, 1)),
  must_change_password INTEGER NOT NULL DEFAULT 1 CHECK (must_change_password IN (0, 1)),
  duty_exempt INTEGER NOT NULL DEFAULT 0 CHECK (duty_exempt IN (0, 1)),
  auth_version INTEGER NOT NULL DEFAULT 0 CHECK (auth_version >= 0),
  legacy_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  UNIQUE (class_id, student_no),
  UNIQUE (class_id, seat_no),
  UNIQUE (class_id, id)
);
INSERT INTO users_new (id, class_id, student_no, seat_no, student_name, email, password_hash, salt, role, wallet_balance_cents, is_disabled, must_change_password, duty_exempt, auth_version, legacy_id, created_at, updated_at, version) SELECT id, class_id, student_no, seat_no, student_name, email, password_hash, salt, role, wallet_balance_cents, is_disabled, must_change_password, duty_exempt, auth_version, legacy_id, created_at, updated_at, version FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
CREATE INDEX idx_users_class ON users (class_id);
CREATE INDEX idx_users_role ON users (class_id, role);
CREATE INDEX idx_users_legacy ON users (legacy_id);

CREATE TABLE stores_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  legacy_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (class_id, name),
  UNIQUE (class_id, id)
);
INSERT INTO stores_new (id, class_id, name, sort_order, is_active, is_deleted, legacy_id, created_at, updated_at) SELECT id, class_id, name, sort_order, is_active, is_deleted, legacy_id, created_at, updated_at FROM stores;
DROP TABLE stores;
ALTER TABLE stores_new RENAME TO stores;
CREATE INDEX idx_stores_class ON stores (class_id);

CREATE TABLE auth_tokens_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'Session' CHECK (type IN ('Session')),
  token_hash TEXT NOT NULL UNIQUE,
  auth_version INTEGER NOT NULL DEFAULT 0 CHECK (auth_version >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > 0),
  created_at INTEGER NOT NULL,
  FOREIGN KEY (class_id, user_id) REFERENCES users(class_id, id) ON DELETE CASCADE
);
INSERT INTO auth_tokens_new (id, class_id, user_id, type, token_hash, auth_version, expires_at, created_at) SELECT id, class_id, user_id, type, token_hash, auth_version, expires_at, created_at FROM auth_tokens;
DROP TABLE auth_tokens;
ALTER TABLE auth_tokens_new RENAME TO auth_tokens;
CREATE INDEX idx_tokens_user ON auth_tokens (user_id);
CREATE INDEX idx_tokens_expires ON auth_tokens (expires_at);

CREATE TABLE login_attempts_new (
  key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  locked_until INTEGER NOT NULL DEFAULT 0 CHECK (locked_until >= 0),
  updated_at INTEGER NOT NULL
);
INSERT INTO login_attempts_new (key, attempts, locked_until, updated_at) SELECT key, attempts, locked_until, updated_at FROM login_attempts;
DROP TABLE login_attempts;
ALTER TABLE login_attempts_new RENAME TO login_attempts;
CREATE INDEX idx_login_attempts_updated ON login_attempts (updated_at);

CREATE TABLE idempotency_keys_new (
  key TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
INSERT INTO idempotency_keys_new (key, user_id, response_json, created_at) SELECT key, user_id, response_json, created_at FROM idempotency_keys;
DROP TABLE idempotency_keys;
ALTER TABLE idempotency_keys_new RENAME TO idempotency_keys;
CREATE INDEX idx_idempotency_created ON idempotency_keys (created_at);

CREATE TABLE menu_items_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  name TEXT NOT NULL,
  dish TEXT NOT NULL DEFAULT '',
  price_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  options_json TEXT NOT NULL DEFAULT '[]',
  menu_date TEXT NOT NULL DEFAULT '1970-01-01',
  is_vegetarian INTEGER NOT NULL DEFAULT 0 CHECK (is_vegetarian IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  legacy_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (class_id, store_id) REFERENCES stores(class_id, id) ON DELETE RESTRICT
);
INSERT INTO menu_items_new (id, class_id, store_id, name, dish, price_cents, options_json, menu_date, is_vegetarian, is_active, is_deleted, sort_order, legacy_id, created_at, updated_at) SELECT id, class_id, store_id, name, dish, price_cents, options_json, menu_date, is_vegetarian, is_active, is_deleted, sort_order, legacy_id, created_at, updated_at FROM menu_items;
DROP TABLE menu_items;
ALTER TABLE menu_items_new RENAME TO menu_items;
CREATE INDEX idx_menu_store ON menu_items (store_id, menu_date);
CREATE INDEX idx_menu_class ON menu_items (class_id, store_id);
CREATE INDEX idx_menu_class_date ON menu_items (class_id, menu_date, sort_order);
CREATE INDEX idx_menu_class_id ON menu_items (class_id, id);

CREATE TABLE recurring_menu_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  cutoff_time TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (class_id, store_id),
  FOREIGN KEY (class_id, store_id) REFERENCES stores(class_id, id) ON DELETE RESTRICT
);
INSERT INTO recurring_menu_new (id, class_id, store_id, cutoff_time, is_active, created_at, updated_at) SELECT id, class_id, store_id, cutoff_time, is_active, created_at, updated_at FROM recurring_menu;
DROP TABLE recurring_menu;
ALTER TABLE recurring_menu_new RENAME TO recurring_menu;

CREATE TABLE sessions_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  order_date TEXT NOT NULL,
  cutoff_at INTEGER NOT NULL CHECK (cutoff_at > 0),
  cutoff_iso TEXT NOT NULL,
  week_label TEXT NOT NULL,
  is_open INTEGER NOT NULL DEFAULT 0 CHECK (is_open IN (0, 1)),
  is_treat INTEGER NOT NULL DEFAULT 0 CHECK (is_treat IN (0, 1)),
  treat_cap_cents INTEGER NOT NULL DEFAULT 0 CHECK (treat_cap_cents >= 0),
  treat_used_cents INTEGER NOT NULL DEFAULT 0 CHECK (treat_used_cents >= 0),
  start_notice_sent INTEGER NOT NULL DEFAULT 0 CHECK (start_notice_sent IN (0, 1)),
  cutoff_reminder_sent INTEGER NOT NULL DEFAULT 0 CHECK (cutoff_reminder_sent IN (0, 1)),
  closed_at INTEGER,
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  legacy_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (class_id, id),
  FOREIGN KEY (class_id, store_id) REFERENCES stores(class_id, id) ON DELETE RESTRICT
);
INSERT INTO sessions_new (id, class_id, store_id, order_date, cutoff_at, cutoff_iso, week_label, is_open, is_treat, treat_cap_cents, treat_used_cents, start_notice_sent, cutoff_reminder_sent, closed_at, is_deleted, legacy_id, created_at, updated_at) SELECT id, class_id, store_id, order_date, cutoff_at, cutoff_iso, week_label, is_open, is_treat, treat_cap_cents, treat_used_cents, start_notice_sent, cutoff_reminder_sent, closed_at, is_deleted, legacy_id, created_at, updated_at FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_new RENAME TO sessions;
CREATE INDEX idx_sessions_class_date ON sessions (class_id, order_date);
CREATE INDEX idx_sessions_week ON sessions (class_id, week_label);
CREATE INDEX idx_sessions_cutoff ON sessions (cutoff_at);
CREATE INDEX idx_sessions_open_notice ON sessions (is_open, is_deleted, start_notice_sent) WHERE is_open = 1 AND is_deleted = 0 AND start_notice_sent = 0;
CREATE INDEX idx_sessions_week_date ON sessions (class_id, week_label, order_date, cutoff_at);
CREATE INDEX idx_sessions_class_id ON sessions (class_id, id);

CREATE TABLE holidays_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  holiday_date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (class_id, holiday_date)
);
INSERT INTO holidays_new (id, class_id, holiday_date, note, created_at) SELECT id, class_id, holiday_date, note, created_at FROM holidays;
DROP TABLE holidays;
ALTER TABLE holidays_new RENAME TO holidays;

CREATE TABLE duty_assignments_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  duty_date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (class_id, duty_date, user_id),
  FOREIGN KEY (class_id, user_id) REFERENCES users(class_id, id) ON DELETE CASCADE
);
INSERT INTO duty_assignments_new (id, class_id, user_id, duty_date, created_at) SELECT id, class_id, user_id, duty_date, created_at FROM duty_assignments;
DROP TABLE duty_assignments;
ALTER TABLE duty_assignments_new RENAME TO duty_assignments;
CREATE INDEX idx_duty_class_date ON duty_assignments (class_id, duty_date);

CREATE TABLE orders_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  items_json TEXT NOT NULL DEFAULT '[]',
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  prior_paid_cents INTEGER NOT NULL DEFAULT 0 CHECK (prior_paid_cents >= 0),
  wallet_paid_cents INTEGER NOT NULL DEFAULT 0 CHECK (wallet_paid_cents >= 0),
  treat_covered_cents INTEGER NOT NULL DEFAULT 0 CHECK (treat_covered_cents >= 0),
  payment_status TEXT NOT NULL DEFAULT 'UnpaidCash' CHECK (payment_status IN ('UnpaidCash','PartiallyPaid','PaidCash','PaidWallet')),
  pickup_status TEXT NOT NULL DEFAULT 'Pending' CHECK (pickup_status IN ('Pending','PickedUp')),
  note TEXT NOT NULL DEFAULT '',
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  legacy_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  UNIQUE (class_id, id),
  CHECK (prior_paid_cents <= total_cents),
  CHECK (wallet_paid_cents <= total_cents),
  CHECK (treat_covered_cents <= total_cents),
  FOREIGN KEY (class_id, session_id) REFERENCES sessions(class_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (class_id, user_id) REFERENCES users(class_id, id) ON DELETE RESTRICT
);
INSERT INTO orders_new (id, class_id, session_id, user_id, items_json, total_cents, prior_paid_cents, wallet_paid_cents, treat_covered_cents, payment_status, pickup_status, note, is_deleted, legacy_id, created_at, updated_at, version) SELECT id, class_id, session_id, user_id, items_json, total_cents, prior_paid_cents, wallet_paid_cents, treat_covered_cents, payment_status, pickup_status, note, is_deleted, legacy_id, created_at, updated_at, version FROM orders;
DROP TABLE orders;
ALTER TABLE orders_new RENAME TO orders;
CREATE INDEX idx_orders_session ON orders (session_id);
CREATE INDEX idx_orders_user ON orders (user_id);
CREATE INDEX idx_orders_status ON orders (class_id, is_deleted, payment_status);
CREATE UNIQUE INDEX idx_orders_unique_active ON orders (session_id, user_id) WHERE is_deleted = 0;
CREATE INDEX idx_orders_user_created ON orders (user_id, is_deleted, created_at DESC);
CREATE INDEX idx_orders_class_id ON orders (class_id, id);
CREATE INDEX idx_orders_unpaid ON orders (class_id, user_id, session_id, total_cents, prior_paid_cents, created_at) WHERE is_deleted = 0 AND payment_status IN ('UnpaidCash','PartiallyPaid');

CREATE TABLE transactions_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  order_id TEXT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents <> 0),
  kind TEXT NOT NULL CHECK (kind IN ('Wallet','Cash','Refund','Treat','TopUp','Manual')),
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  FOREIGN KEY (class_id, user_id) REFERENCES users(class_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (class_id, order_id) REFERENCES orders(class_id, id) ON DELETE RESTRICT
);
INSERT INTO transactions_new (id, class_id, user_id, order_id, amount_cents, kind, note, created_at) SELECT id, class_id, user_id, order_id, amount_cents, kind, note, created_at FROM transactions;
DROP TABLE transactions;
ALTER TABLE transactions_new RENAME TO transactions;
CREATE INDEX idx_tx_user ON transactions (user_id, created_at DESC);
CREATE INDEX idx_tx_class ON transactions (class_id, created_at DESC);
CREATE INDEX idx_tx_order ON transactions (order_id);
CREATE INDEX idx_tx_class_id ON transactions (class_id, id);

CREATE TABLE verification_records_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  session_id TEXT,
  user_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  pin_hash TEXT NOT NULL,
  intent TEXT NOT NULL DEFAULT 'pickup' CHECK (intent IN ('pickup','pay')),
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','Resolved','Expired')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at INTEGER NOT NULL,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (class_id, user_id) REFERENCES users(class_id, id) ON DELETE CASCADE,
  FOREIGN KEY (class_id, session_id) REFERENCES sessions(class_id, id) ON DELETE SET NULL
);
INSERT INTO verification_records_new (id, class_id, session_id, user_id, code_hash, pin_hash, intent, status, attempts, expires_at, resolved_at, created_at) SELECT id, class_id, session_id, user_id, code_hash, pin_hash, intent, status, attempts, expires_at, resolved_at, created_at FROM verification_records;
DROP TABLE verification_records;
ALTER TABLE verification_records_new RENAME TO verification_records;
CREATE INDEX idx_verify_user ON verification_records (user_id, status, expires_at);
CREATE INDEX idx_verify_pin ON verification_records (class_id, pin_hash) WHERE status = 'Pending';
CREATE INDEX idx_verify_status_expires ON verification_records (status, expires_at);
CREATE INDEX idx_verify_class_id ON verification_records (class_id, id);

CREATE TABLE votes_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  week_label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, week_label, store_id),
  FOREIGN KEY (class_id, user_id) REFERENCES users(class_id, id) ON DELETE CASCADE,
  FOREIGN KEY (class_id, store_id) REFERENCES stores(class_id, id) ON DELETE RESTRICT
);
INSERT INTO votes_new (id, class_id, user_id, store_id, week_label, created_at) SELECT id, class_id, user_id, store_id, week_label, created_at FROM votes;
DROP TABLE votes;
ALTER TABLE votes_new RENAME TO votes;
CREATE INDEX idx_votes_week ON votes (class_id, week_label);
CREATE INDEX idx_votes_class_id ON votes (class_id, id);

CREATE TABLE push_subscriptions_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  keys_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
INSERT INTO push_subscriptions_new (id, user_id, endpoint, keys_json, created_at) SELECT id, user_id, endpoint, keys_json, created_at FROM push_subscriptions;
DROP TABLE push_subscriptions;
ALTER TABLE push_subscriptions_new RENAME TO push_subscriptions;
CREATE INDEX idx_push_user ON push_subscriptions (user_id);

CREATE TABLE app_settings_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  key TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  UNIQUE (class_id, key)
);
INSERT INTO app_settings_new (id, class_id, key, value, updated_at) SELECT id, class_id, key, value, updated_at FROM app_settings;
DROP TABLE app_settings;
ALTER TABLE app_settings_new RENAME TO app_settings;

CREATE TABLE calendar_events_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  event_date TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  category TEXT NOT NULL DEFAULT '' CHECK (category IN ('','考試','作業','活動','其他'))
);
INSERT INTO calendar_events_new (id, class_id, event_date, title, description, created_by, created_at, updated_at, category) SELECT id, class_id, event_date, title, description, created_by, created_at, updated_at, category FROM calendar_events;
DROP TABLE calendar_events;
ALTER TABLE calendar_events_new RENAME TO calendar_events;
CREATE INDEX idx_cal_class_date ON calendar_events (class_id, event_date);

CREATE TABLE calendar_event_logs_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  event_id TEXT,
  action TEXT NOT NULL,
  actor_id TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
INSERT INTO calendar_event_logs_new (id, class_id, event_id, action, actor_id, detail, created_at) SELECT id, class_id, event_id, action, actor_id, detail, created_at FROM calendar_event_logs;
DROP TABLE calendar_event_logs;
ALTER TABLE calendar_event_logs_new RENAME TO calendar_event_logs;
CREATE INDEX idx_cal_logs ON calendar_event_logs (class_id, created_at DESC);
CREATE INDEX idx_cal_logs_class_id ON calendar_event_logs (class_id, id);

CREATE TABLE custom_debts_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  creditor_id TEXT NOT NULL,
  debtor_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  note TEXT NOT NULL DEFAULT '',
  is_settled INTEGER NOT NULL DEFAULT 0 CHECK (is_settled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (creditor_id <> debtor_id),
  FOREIGN KEY (class_id, creditor_id) REFERENCES users(class_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (class_id, debtor_id) REFERENCES users(class_id, id) ON DELETE RESTRICT
);
INSERT INTO custom_debts_new (id, class_id, creditor_id, debtor_id, amount_cents, note, is_settled, created_at, updated_at) SELECT id, class_id, creditor_id, debtor_id, amount_cents, note, is_settled, created_at, updated_at FROM custom_debts;
DROP TABLE custom_debts;
ALTER TABLE custom_debts_new RENAME TO custom_debts;
CREATE INDEX idx_debt_creditor ON custom_debts (class_id, creditor_id);
CREATE INDEX idx_debt_debtor ON custom_debts (class_id, debtor_id);
CREATE INDEX idx_debt_cred_created ON custom_debts (class_id, creditor_id, created_at DESC);
CREATE INDEX idx_debt_debt_created ON custom_debts (class_id, debtor_id, created_at DESC);

CREATE TABLE leave_requests_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  leave_date TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','Approved','Rejected')),
  resolved_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (class_id, user_id) REFERENCES users(class_id, id) ON DELETE CASCADE,
  FOREIGN KEY (class_id, resolved_by) REFERENCES users(class_id, id) ON DELETE SET NULL
);
INSERT INTO leave_requests_new (id, class_id, user_id, leave_date, reason, status, resolved_by, created_at, updated_at) SELECT id, class_id, user_id, leave_date, reason, status, resolved_by, created_at, updated_at FROM leave_requests;
DROP TABLE leave_requests;
ALTER TABLE leave_requests_new RENAME TO leave_requests;
CREATE INDEX idx_leave_class ON leave_requests (class_id, status, leave_date);
CREATE INDEX idx_leave_user ON leave_requests (class_id, user_id, leave_date DESC);
CREATE INDEX idx_leave_class_date ON leave_requests (class_id, leave_date DESC);

CREATE TABLE menu_recommendations_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  store_name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  FOREIGN KEY (class_id, user_id) REFERENCES users(class_id, id) ON DELETE CASCADE
);
INSERT INTO menu_recommendations_new (id, class_id, user_id, store_name, note, created_at) SELECT id, class_id, user_id, store_name, note, created_at FROM menu_recommendations;
DROP TABLE menu_recommendations;
ALTER TABLE menu_recommendations_new RENAME TO menu_recommendations;
CREATE INDEX idx_reco_class ON menu_recommendations (class_id, created_at DESC);

CREATE TABLE changelog_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  version TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','github','seed')),
  created_at INTEGER NOT NULL
);
INSERT INTO changelog_new (id, class_id, version, title, body, source, created_at) SELECT id, class_id, version, title, body, source, created_at FROM changelog;
DROP TABLE changelog;
ALTER TABLE changelog_new RENAME TO changelog;
CREATE INDEX idx_changelog ON changelog (class_id, created_at DESC);

CREATE TABLE audit_log_new (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
INSERT INTO audit_log_new (id, class_id, actor_id, action, target_type, target_id, detail_json, created_at) SELECT id, class_id, actor_id, action, target_type, target_id, detail_json, created_at FROM audit_log;
DROP TABLE audit_log;
ALTER TABLE audit_log_new RENAME TO audit_log;
CREATE INDEX idx_audit_class ON audit_log (class_id, created_at DESC);
CREATE INDEX idx_audit_actor ON audit_log (actor_id, created_at DESC);
