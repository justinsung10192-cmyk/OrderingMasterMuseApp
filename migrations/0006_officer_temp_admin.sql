-- 0006：幹部（Officer）+ 臨時管理員授權 + 管理員活動/啟動紀錄（2026-12-16）
-- 注意：D1 不允許關閉 FK 強制，users 表無法在正式環境重建改 role CHECK；
-- 幹部以 is_officer 旗標表示（role 維持 Student，程式層有效角色為 Officer）。
ALTER TABLE users ADD COLUMN temp_admin_authorized INTEGER NOT NULL DEFAULT 0 CHECK (temp_admin_authorized IN (0, 1));
ALTER TABLE users ADD COLUMN is_officer INTEGER NOT NULL DEFAULT 0 CHECK (is_officer IN (0, 1));
CREATE TABLE IF NOT EXISTS admin_activity_days (
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  activity_date TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  last_user_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (class_id, activity_date)
);
CREATE TABLE IF NOT EXISTS temp_admin_grants (
  class_id TEXT NOT NULL REFERENCES classes(class_id) ON DELETE RESTRICT,
  grant_date TEXT NOT NULL,
  activated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  expiry_audited INTEGER NOT NULL DEFAULT 0 CHECK (expiry_audited IN (0, 1)),
  PRIMARY KEY (class_id, grant_date)
);
