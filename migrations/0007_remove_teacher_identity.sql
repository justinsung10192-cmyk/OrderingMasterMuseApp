-- 0007：移除老師/師長身分，臨時管理員改為直接身分（2026-12-17）
-- 身分僅剩：學生 Student / 幹部 Officer / 臨時管理員 TempAdmin / 管理員 Admin。
-- 底層儲存沿用 0006 旗標：Officer = Student+is_officer，
-- TempAdmin = Student+is_officer+temp_admin_authorized。
-- D1 無法在正式環境重建 users 改 role CHECK（FK 強制），CHECK 仍含 Teacher 字樣，
-- 但後端已拒絕設定 Teacher、有效身分一律降為 Student；本 migration 再把既有資料轉正。
-- 先清舊 Teacher 的登入 token，避免舊 token 延續特殊權限。
DELETE FROM auth_tokens
 WHERE user_id IN (SELECT id FROM users WHERE role = 'Teacher');
UPDATE users
   SET role = 'Student', is_officer = 0, temp_admin_authorized = 0,
       auth_version = auth_version + 1, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE role = 'Teacher';
-- 正規化旗標組合：Admin 不帶幹部/臨時旗標；臨時旗標必同時具幹部旗標（TempAdmin 身分）。
UPDATE users SET is_officer = 0, temp_admin_authorized = 0
 WHERE role = 'Admin' AND (is_officer <> 0 OR temp_admin_authorized <> 0);
UPDATE users SET is_officer = 1
 WHERE role = 'Student' AND temp_admin_authorized = 1 AND is_officer <> 1;
