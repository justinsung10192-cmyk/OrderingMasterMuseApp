// 幹部（Officer）與臨時管理員（TempAdmin）身分權限（2026-12-16，2026-12-17 改為直接身分）
// 規則（Asia/Taipei）：週一至五、非放假日，若當天 00:00–10:00 無任何 Admin 使用系統，
// 10:00 起「臨時管理員」身分者取得臨時管理員權限，至當天 14:00 自動失效；未啟動時同幹部唯讀。
// 啟動後 Admin 上線不提前收回。後端以伺服器時間判定，不靠前端。
import { qOne, qAll, qRun, audit } from './db.js';
import { sendPushToUser, pushConfigured } from './push.js';

export const TEMP_ADMIN_START_HOUR = 10;
export const TEMP_ADMIN_END_HOUR = 14;

// 台北時間部件（nowMs 可注入供測試）
export function taipeiParts(nowMs) {
  const d = new Date(nowMs + 8 * 3600 * 1000);
  return {
    date: d.toISOString().slice(0, 10),
    weekday: d.getUTCDay(), // 0=日 1=一 ... 6=六
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}
export function taipeiDayStartMs(dateStr) {
  return Date.parse(`${dateStr}T00:00:00Z`) - 8 * 3600 * 1000;
}

// 純判定（可注入時鐘測試）：回傳狀態與原因
export function tempAdminDecision({ nowMs, isHoliday = false, adminUsedBefore10 = false, hasAuthorized = false }) {
  const p = taipeiParts(nowMs);
  const base = { date: p.date, weekday: p.weekday, startHour: TEMP_ADMIN_START_HOUR, endHour: TEMP_ADMIN_END_HOUR };
  if (p.weekday === 0 || p.weekday === 6) return { ...base, active: false, reason: 'weekend', reasonLabel: '週末不啟動臨時管理員' };
  if (isHoliday) return { ...base, active: false, reason: 'holiday', reasonLabel: '放假日不啟動臨時管理員' };
  if (!hasAuthorized) return { ...base, active: false, reason: 'no-authorized', reasonLabel: '尚未指定臨時管理員身分帳號' };
  if (adminUsedBefore10) return { ...base, active: false, reason: 'admin-used', reasonLabel: '管理員已在今天 10:00 前使用系統，不啟動' };
  if (p.hour < TEMP_ADMIN_START_HOUR) return { ...base, active: false, reason: 'before-10', reasonLabel: '未到 10:00，若管理員未使用將於 10:00 啟動' };
  if (p.hour >= TEMP_ADMIN_END_HOUR) return { ...base, active: false, reason: 'expired', reasonLabel: '今日臨時管理員權限已於 14:00 失效' };
  return { ...base, active: true, reason: 'active', reasonLabel: '臨時管理員權限已啟動，至今天 14:00' };
}

// 記錄 Admin 活動（登入與任一已驗證 Admin API，唯讀也算）；60 秒內重複不重寫
export async function recordAdminActivity(db, classId, userId, nowMs = Date.now()) {
  try {
    const p = taipeiParts(nowMs);
    const row = await qOne(db, 'SELECT * FROM admin_activity_days WHERE class_id = ? AND activity_date = ?', [classId, p.date]);
    if (!row) {
      await qRun(db, 'INSERT OR IGNORE INTO admin_activity_days (class_id, activity_date, first_at, last_at, last_user_id) VALUES (?, ?, ?, ?, ?)',
        [classId, p.date, nowMs, nowMs, userId]);
    } else if (nowMs - Number(row.last_at) > 60000) {
      await qRun(db, 'UPDATE admin_activity_days SET last_at = ?, last_user_id = ? WHERE class_id = ? AND activity_date = ?',
        [nowMs, userId, classId, p.date]);
    }
  } catch (_) { /* 活動記錄失敗不可擋住管理員操作 */ }
}

async function notifyUsers(db, env, userIds, payload) {
  if (!env || !pushConfigured(env)) return;
  for (const id of [...new Set(userIds)]) {
    try { await sendPushToUser(db, env, id, payload); } catch (_) {}
  }
}

// 評估今日臨時管理員狀態；必要時寫入啟動/失效 audit 並推播（只通知一次）
export async function evaluateTempAdmin(db, env, classId, nowMs = Date.now()) {
  const p = taipeiParts(nowMs);
  const [holiday, activity, authorized, admins, grant] = await Promise.all([
    qOne(db, 'SELECT id FROM holidays WHERE class_id = ? AND holiday_date = ?', [classId, p.date]),
    qOne(db, 'SELECT * FROM admin_activity_days WHERE class_id = ? AND activity_date = ?', [classId, p.date]),
    qAll(db, "SELECT id FROM users WHERE class_id = ? AND role = 'Student' AND is_officer = 1 AND temp_admin_authorized = 1 AND is_disabled = 0", [classId]),
    qAll(db, "SELECT id FROM users WHERE class_id = ? AND role = 'Admin' AND is_disabled = 0", [classId]),
    qOne(db, 'SELECT * FROM temp_admin_grants WHERE class_id = ? AND grant_date = ?', [classId, p.date]),
  ]);
  const tenAm = taipeiDayStartMs(p.date) + TEMP_ADMIN_START_HOUR * 3600 * 1000;
  const adminUsedBefore10 = Boolean(activity && Number(activity.first_at) < tenAm);
  // 已啟動（有 grant）者至 14:00 不收回，即使管理員後來上線
  let decision;
  if (grant && nowMs >= Number(grant.activated_at) && nowMs < Number(grant.expires_at) && authorized.length) {
    decision = { date: p.date, weekday: p.weekday, startHour: TEMP_ADMIN_START_HOUR, endHour: TEMP_ADMIN_END_HOUR, active: true, reason: 'active', reasonLabel: '臨時管理員權限已啟動，至今天 14:00' };
  } else {
    decision = tempAdminDecision({ nowMs, isHoliday: Boolean(holiday), adminUsedBefore10, hasAuthorized: authorized.length > 0 });
  }
  const expiresAt = taipeiDayStartMs(p.date) + TEMP_ADMIN_END_HOUR * 3600 * 1000;
  if (decision.active && !grant) {
    const res = await qRun(db, 'INSERT OR IGNORE INTO temp_admin_grants (class_id, grant_date, activated_at, expires_at, expiry_audited) VALUES (?, ?, ?, ?, 0)',
      [classId, p.date, nowMs, expiresAt]);
    if (res.meta?.changes) {
      await audit(db, classId, 'system', 'tempAdminActivated', 'class', classId, { date: p.date, expiresAt, authorizedCount: authorized.length });
      await notifyUsers(db, env, [...authorized.map((u) => u.id), ...admins.map((u) => u.id)], {
        title: '臨時管理員權限已啟動', body: '管理員今天 10:00 前未使用系統，臨時管理員身分者取得權限至 14:00。', url: '/',
      });
    }
  }
  if (grant && nowMs >= Number(grant.expires_at) && !grant.expiry_audited) {
    const res = await qRun(db, 'UPDATE temp_admin_grants SET expiry_audited = 1 WHERE class_id = ? AND grant_date = ? AND expiry_audited = 0', [classId, p.date]);
    if (res.meta?.changes) {
      await audit(db, classId, 'system', 'tempAdminExpired', 'class', classId, { date: p.date, expiresAt: Number(grant.expires_at) });
      await notifyUsers(db, env, [...authorized.map((u) => u.id), ...admins.map((u) => u.id)], {
        title: '臨時管理員權限已失效', body: '今日臨時管理員權限已於 14:00 自動失效。', url: '/',
      });
    }
  }
  return {
    ...decision,
    expiresAt: decision.active ? expiresAt : null,
    authorizedCount: authorized.length,
    lastAdminActivityAt: activity ? Number(activity.last_at) : null,
    adminUsedBefore10,
    isHoliday: Boolean(holiday),
  };
}

export function isTempAdminUser(user, status) {
  return Boolean(status?.active && user?.role === 'TempAdmin' && Number(user?.temp_admin_authorized) === 1 && !user?.is_disabled);
}

// 臨時管理員不可執行的敏感操作
export const TEMP_ADMIN_FORBIDDEN = new Set([
  'adminSetRole', 'adminSetTempAdminAuthorized', 'adminCreateUser', 'adminDeleteUser',
  'adminSetUserDisabled', 'adminResetPassword', 'adminResetAllData', 'adminRestoreBackup',
  'adminExportBackup', 'aiSaveSettings', 'adminSaveSettings',
  // 班費總帳屬敏感財務：臨時管理員不可看不可改（2026-12-29）
  'adminGetFund', 'adminAddFundExpense', 'adminDeleteFundExpense', 'adminSetFundOpening', 'adminSetFundCount', 'adminSetFundClassDebt',
]);
