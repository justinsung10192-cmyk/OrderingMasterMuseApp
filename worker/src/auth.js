// 認證層：PBKDF2 密碼、Session Token（只存 SHA-256 雜湊）、登入限流。
// v1 修正（對照舊系統）：
// - 舊：全部 37 人共用固定 salt + 同一雜湊、預設密碼 lunch1234。
//   新：預設密碼照舊是 lunch1234（37 組帳號、首次登入強制改姓名與密碼，流程不變）；
//   使用者自行改密碼後改用每人隨機 salt（createPassword 已是隨機 salt）。
// - 舊：登入無任何限流，可無限暴力嘗試座號＋弱密碼。
//   新：每帳號＋IP 雜湊 5 次失敗鎖 15 分鐘（login_attempts）。
// - 舊：login 只依 student_no 查（跨班級座號重複會多列報錯）。
//   新：登入固定查 class_id='demo'（單班制 v1），查詢帶 class 條件。
// - 舊：token 6 小時但無 auth_version 檢查（bumpAuthVersion 寫了卻未在 validate 檢查）。
//   新：validate 比對使用者的 auth_version，改密碼／停用／升降權限後舊 token 全失效。

import { appError, sha256Hex, randomHex, hashPassword, verifyPassword, createPassword, nowMs, uuid, timingSafeEqualHex } from './lib.js';
import { qOne, qRun, qAll, effectiveRole } from './db.js';

export const SESSION_SECONDS = 6 * 60 * 60;
export const MAX_LOGIN_FAILS = 5;
export const LOCK_MS = 15 * 60 * 1000;
// 預設密碼（照舊系統）：37 組預設帳號皆為 lunch1234，首次登入強制改姓名與密碼。
// 固定 salt 與雜湊值與舊 supabase/schema.sql 種子資料一致。
export const DEFAULT_PASSWORD = 'lunch1234';
export const DEFAULT_SALT = '3f9c2e7a1b5d8f0e6a4c2b8d9e7f1a3c';
export async function defaultPasswordCredentials() {
  const hash = await hashPassword(DEFAULT_PASSWORD, DEFAULT_SALT);
  return { salt: DEFAULT_SALT, hash };
}

export async function createSession(db, user) {
  const raw = randomHex(32);
  const hash = await sha256Hex(raw);
  const exp = nowMs() + SESSION_SECONDS * 1000;
  await qRun(db, 'INSERT INTO auth_tokens (id, class_id, user_id, type, token_hash, auth_version, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [uuid(), user.class_id || 'demo', user.id, 'Session', hash, Number(user.auth_version || 0), exp, nowMs()]);
  return raw;
}

export async function validateSession(db, token) {
  if (!token) throw appError('UNAUTHORIZED', '請先登入。', 401);
  const hash = await sha256Hex(String(token));
  const rec = await qOne(db, 'SELECT * FROM auth_tokens WHERE token_hash = ? AND type = ?', [hash, 'Session']);
  if (!rec || rec.expires_at < nowMs()) throw appError('UNAUTHORIZED', '登入狀態已失效，請重新登入。', 401);
  const user = await qOne(db, 'SELECT * FROM users WHERE id = ?', [rec.user_id]);
  if (!user) throw appError('UNAUTHORIZED', '帳號不存在，請重新登入。', 401);
  if (user.is_disabled) throw appError('DISABLED', '此帳號已停用。', 403);
  // auth_version：改密碼／重設／停用後舊 token 即失效（舊系統 validate 未檢查）
  if (Number(rec.auth_version || 0) !== Number(user.auth_version || 0)) throw appError('UNAUTHORIZED', '登入狀態已失效，請重新登入。', 401);
  if (user.role === 'Teacher') { user.is_officer = 0; user.temp_admin_authorized = 0; } // 舊 Teacher 旗標一併清，防 publicUser 重算誤判
  user.role = effectiveRole(user); // 有效身分：Student/Officer/TempAdmin/Admin；舊 Teacher 降為 Student
  return user;
}

export async function destroySession(db, token) {
  if (!token) return;
  const hash = await sha256Hex(String(token));
  await qRun(db, 'DELETE FROM auth_tokens WHERE token_hash = ?', [hash]);
}

export async function bumpAuthVersion(db, userId) {
  await qRun(db, 'UPDATE users SET auth_version = auth_version + 1, updated_at = ? WHERE id = ?', [nowMs(), userId]);
  await qRun(db, 'DELETE FROM auth_tokens WHERE user_id = ?', [userId]);
}

function loginKey(studentNo, ipHash) { return `login:${studentNo}:${ipHash}`; }

export async function checkLoginLock(db, studentNo, ipHash) {
  const rec = await qOne(db, 'SELECT * FROM login_attempts WHERE key = ?', [loginKey(studentNo, ipHash)]);
  if (rec && rec.locked_until > nowMs()) {
    const mins = Math.ceil((rec.locked_until - nowMs()) / 60000);
    throw appError('LOCKED', `登入失敗次數過多，請 ${mins} 分鐘後再試。`, 429);
  }
  return rec;
}
export async function recordLoginFail(db, studentNo, ipHash) {
  const key = loginKey(studentNo, ipHash);
  // 原子遞增：併發失敗不會遺失計數（讀-改-寫可被併發繞過限流）
  const now = nowMs();
  const row = await qOne(db, `INSERT INTO login_attempts (key, attempts, locked_until, updated_at) VALUES (?, 1, 0, ?)
    ON CONFLICT(key) DO UPDATE SET attempts = attempts + 1, updated_at = excluded.updated_at RETURNING attempts`, [key, now]);
  const attempts = Number(row?.attempts || 1);
  if (attempts >= MAX_LOGIN_FAILS) await qRun(db, 'UPDATE login_attempts SET locked_until = ? WHERE key = ?', [now + LOCK_MS, key]);
  return attempts;
}
export async function clearLoginFails(db, studentNo, ipHash) {
  await qRun(db, 'DELETE FROM login_attempts WHERE key = ?', [loginKey(studentNo, ipHash)]);
}

export { hashPassword, verifyPassword, createPassword, timingSafeEqualHex };
