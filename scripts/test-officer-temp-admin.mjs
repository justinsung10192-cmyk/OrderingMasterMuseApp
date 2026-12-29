// 幹部唯讀 + 臨時管理員身分測試：純函式時鐘邊界 + 本機 API 整合（需 wrangler dev 8787 已套 migration 0006/0007）
// 身分：學生/幹部/臨時管理員/管理員；臨時管理員直接以 role=TempAdmin 建立或改身分，不再兩步驟授權。
// 老師身分已移除。整合部分建立臨時帳號測完刪除；grant 以 SQL 模擬今日已啟動，不改正式時間。
import { execFileSync } from 'node:child_process';
import { tempAdminDecision, taipeiParts } from '../worker/src/roles.js';
import { effectiveRole, publicUser } from '../worker/src/db.js';
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); } };
const tp = (d, h, m = 0) => Date.UTC(2026, 11, d, h - 8, m); // 2026-12-18 週五、19 週六（台北）
const D = (nowMs, o = {}) => tempAdminDecision({ nowMs, isHoliday: false, adminUsedBefore10: false, hasAuthorized: true, ...o });
check('週五09:59 未啟動 before-10', D(tp(18, 9, 59)).reason === 'before-10' && !D(tp(18, 9, 59)).active);
check('週五10:00 啟動', D(tp(18, 10)).active === true);
check('週五13:59 仍啟動', D(tp(18, 13, 59)).active === true);
check('週五14:00 失效', D(tp(18, 14)).reason === 'expired' && !D(tp(18, 14)).active);
check('週六不啟動', D(tp(19, 11)).reason === 'weekend');
check('放假日不啟動', D(tp(18, 11), { isHoliday: true }).reason === 'holiday');
check('管理員09:59已使用不啟動', D(tp(18, 11), { adminUsedBefore10: true }).reason === 'admin-used');
check('無臨時管理員身分者不啟動', D(tp(18, 11), { hasAuthorized: false }).reason === 'no-authorized');
check('taipeiParts 週五', taipeiParts(tp(18, 10)).weekday === 5 && taipeiParts(tp(18, 10)).date === '2026-12-18');
// 回歸（2026-12-29）：effectiveRole 必須冪等——validateSession 覆寫 role 後
// publicUser 再算一次，幹部/臨時管理員不可降回 Student（前端會藏起幹部分頁）
for (const [raw, want] of [
  [{ role: 'Admin' }, 'Admin'],
  [{ role: 'Student', is_officer: 1, temp_admin_authorized: 1 }, 'TempAdmin'],
  [{ role: 'Student', is_officer: 1, temp_admin_authorized: 0 }, 'Officer'],
  [{ role: 'Student', is_officer: 0, temp_admin_authorized: 0 }, 'Student'],
  [{ role: 'Teacher', is_officer: 1, temp_admin_authorized: 1 }, 'Student'],
]) {
  const once = effectiveRole(raw);
  // 模擬 validateSession：覆寫 role，舊 Teacher 同時清旗標
  const sessionUser = { ...raw, role: once, ...(raw.role === 'Teacher' ? { is_officer: 0, temp_admin_authorized: 0 } : {}) };
  check(`effectiveRole ${JSON.stringify(raw)} = ${want} 且冪等`, once === want && effectiveRole(sessionUser) === want && publicUser(sessionUser).role === want);
}

const BASE = process.env.BASE || 'http://localhost:8787';
const DB = process.env.LOCAL_DB || '.wrangler/state/v3/d1/miniflare-D1DatabaseObject/9cc7a7a7e499af9bce6cdef1f42c9c96616f67f1774e88efbf870ebb3bc976da.sqlite';
const sql = (q) => execFileSync('sqlite3', [DB, q], { encoding: 'utf8' }).trim();
async function gas(action, data = {}, token = '') {
  const r = await fetch(`${BASE}/api/gas`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, data, token }) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const ok = (r) => r.body?.ok === true; const res = (r) => r.body?.data || {};
const listUsers = async (admin) => res(await gas('adminListUsers', {}, admin)).users || [];
const bySeat = async (admin, seat) => (await listUsers(admin)).find((x) => x.studentNo === seat);

const adminLogin = await gas('login', { studentNo: '05', password: 'AdminPass123' });
check('管理員登入（需先跑 validate）', ok(adminLogin), JSON.stringify(adminLogin.body));
const admin = res(adminLogin).token;
const adminUser = res(adminLogin).user;
await gas('pushSubscribe', { endpoint: `https://push.example.test/officer-test-admin-${Date.now()}`, keys: { p256dh: 'x', auth: 'y' } }, admin);
const today = taipeiParts(Date.now()).date;
// 清掉今日 grant，確保「未啟動」段落真的未啟動（validate 期間管理員已活動，今日本就不啟動）
sql(`DELETE FROM temp_admin_grants WHERE class_id='demo' AND grant_date='${today}';`);

const stamp = String(Date.now()).slice(-6);
const SEAT_T = '9' + stamp, SEAT_O = '8' + stamp, SEAT_S = '7' + stamp;

// 老師身分已移除：建立與改身分皆拒絕
check('不可建立老師身分', !ok(await gas('adminCreateUser', { studentNo: '6' + stamp, studentName: '測試老師', password: 'TeacherPass123', role: 'Teacher' }, admin)));

// 直接建立臨時管理員身分（一步完成）
const createdT = await gas('adminCreateUser', { studentNo: SEAT_T, studentName: '測試臨時管理員', password: 'TempAdminPass123', role: 'TempAdmin' }, admin);
check('直接建立臨時管理員身分', ok(createdT) && res(createdT).user?.role === 'TempAdmin', JSON.stringify(createdT.body));
const tempUser = await bySeat(admin, SEAT_T);
check('帳號列表顯示臨時管理員身分', tempUser?.role === 'TempAdmin');
check('不可把帳號改為老師身分', !ok(await gas('adminSetRole', { userId: tempUser.id, role: 'Teacher' }, admin)));
check('改身分後仍是臨時管理員', (await bySeat(admin, SEAT_T))?.role === 'TempAdmin');

// 幹部身分
const createdO = await gas('adminCreateUser', { studentNo: SEAT_O, studentName: '測試幹部', password: 'OfficerPass123', role: 'Officer' }, admin);
check('建立幹部身分', ok(createdO) && res(createdO).user?.role === 'Officer', JSON.stringify(createdO.body));
const officer = await bySeat(admin, SEAT_O);
const stu = await bySeat(admin, '01');

// 未啟動：臨時管理員同幹部唯讀
const tLogin = await gas('login', { studentNo: SEAT_T, password: 'TempAdminPass123' });
check('臨時管理員登入身分正確', ok(tLogin) && res(tLogin).user?.role === 'TempAdmin', JSON.stringify(tLogin.body));
const tTok = res(tLogin).token;
await gas('pushSubscribe', { endpoint: `https://push.example.test/temp-test-${Date.now()}`, keys: { p256dh: 'x', auth: 'y' } }, tTok);
const todayOrders = await gas('officerGetTodayOrders', { date: '2000-01-01' }, tTok);
check('未啟動臨時管理員查當日訂單（傳他日仍回今日）', ok(todayOrders) && res(todayOrders).date === today, JSON.stringify(todayOrders.body).slice(0, 200));
check('唯讀回應無錢包總額/未繳名單', !('totalWalletBalance' in res(todayOrders)) && !('unpaid' in res(todayOrders)) && !('debtors' in res(todayOrders)));
check('未啟動不可看管理總覽', !ok(await gas('adminGetDashboard', {}, tTok)));
check('未啟動不可儲值', !ok(await gas('adminTopUp', { userId: stu.id, amount: 10 }, tTok)));
const st0 = await gas('getTempAdminStatus', {}, tTok);
check('未啟動臨時管理員 getBootstrap/getMe role=TempAdmin', res(await gas('getBootstrap', {}, tTok)).user?.role === 'TempAdmin' && res(await gas('getMe', {}, tTok)).user?.role === 'TempAdmin');
check('管理員 getBootstrap/getMe role=Admin', res(await gas('getBootstrap', {}, admin)).user?.role === 'Admin' && res(await gas('getMe', {}, admin)).user?.role === 'Admin');
check('未啟動狀態 isTempAdmin=false 且 role=TempAdmin', ok(st0) && res(st0).isTempAdmin === false && res(st0).role === 'TempAdmin', JSON.stringify(st0.body).slice(0, 200));

// 幹部唯讀邊界
const oLogin = await gas('login', { studentNo: SEAT_O, password: 'OfficerPass123' });
const oTok = res(oLogin).token;
await gas('pushSubscribe', { endpoint: `https://push.example.test/officer-test-${Date.now()}`, keys: { p256dh: 'x', auth: 'y' } }, oTok);
check('幹部查當日訂單', ok(await gas('officerGetTodayOrders', {}, oTok)));
check('幹部不可看管理總覽', !ok(await gas('adminGetDashboard', {}, oTok)));
check('幹部 getBootstrap/getMe role=Officer', res(await gas('getBootstrap', {}, oTok)).user?.role === 'Officer' && res(await gas('getMe', {}, oTok)).user?.role === 'Officer');
check('幹部不可儲值', !ok(await gas('adminTopUp', { userId: stu.id, amount: 10 }, oTok)));

// 學生不可查幹部訂單；舊 Teacher 資料降為學生且無特殊權限
await gas('adminCreateUser', { studentNo: SEAT_S, studentName: '測試學生', password: 'StudentPass123', role: 'Student' }, admin);
const stuLogin = await gas('login', { studentNo: SEAT_S, password: 'StudentPass123' });
check('學生 getBootstrap/getMe role=Student', res(await gas('getBootstrap', {}, res(stuLogin).token)).user?.role === 'Student' && res(await gas('getMe', {}, res(stuLogin).token)).user?.role === 'Student');
check('學生不可查幹部訂單', ok(stuLogin) && !ok(await gas('officerGetTodayOrders', {}, res(stuLogin).token)));
const tmpStu = await bySeat(admin, SEAT_S);
sql(`UPDATE users SET role='Teacher', is_officer=1, temp_admin_authorized=1 WHERE id='${tmpStu.id}';`);
const legacyLogin = await gas('login', { studentNo: SEAT_S, password: 'StudentPass123' });
check('舊 Teacher 資料登入降為學生', ok(legacyLogin) && res(legacyLogin).user?.role === 'Student', JSON.stringify(legacyLogin.body).slice(0, 200));
check('舊 Teacher getBootstrap/getMe role=Student', res(await gas('getBootstrap', {}, res(legacyLogin).token)).user?.role === 'Student' && res(await gas('getMe', {}, res(legacyLogin).token)).user?.role === 'Student');
check('舊 Teacher 無幹部/臨時權限', !ok(await gas('officerGetTodayOrders', {}, res(legacyLogin).token)) && !ok(await gas('calendarLogs', {}, res(legacyLogin).token)));
sql(`UPDATE users SET role='Student', is_officer=0, temp_admin_authorized=0 WHERE id='${tmpStu.id}';`);

// 身分互換：幹部 -> 臨時管理員 -> 幹部 -> 學生（改身分後舊 token 失效）
check('幹部改為臨時管理員', ok(await gas('adminSetRole', { userId: officer.id, role: 'TempAdmin' }, admin)) && (await bySeat(admin, SEAT_O))?.role === 'TempAdmin');
check('改身分後舊 token 失效', !ok(await gas('getMe', {}, oTok)));
check('臨時管理員改回幹部', ok(await gas('adminSetRole', { userId: officer.id, role: 'Officer' }, admin)) && (await bySeat(admin, SEAT_O))?.role === 'Officer');
check('幹部改回學生', ok(await gas('adminSetRole', { userId: officer.id, role: 'Student' }, admin)) && (await bySeat(admin, SEAT_O))?.role === 'Student');
// 相容舊 API：authorized=true 直接變臨時管理員，false 降回幹部
check('相容 API 直接授權為臨時管理員', ok(await gas('adminSetTempAdminAuthorized', { userId: officer.id, authorized: true }, admin)) && (await bySeat(admin, SEAT_O))?.role === 'TempAdmin');
check('相容 API 取消降回幹部', ok(await gas('adminSetTempAdminAuthorized', { userId: officer.id, authorized: false }, admin)) && (await bySeat(admin, SEAT_O))?.role === 'Officer');

// 防鎖死：不能改自己身分、最後管理員不可降級（本機僅 05 一位管理員）
check('管理員不可變更自己的身分', !ok(await gas('adminSetRole', { userId: adminUser.id, role: 'TempAdmin' }, admin)));
check('最後管理員不可降級', !ok(await gas('adminSetRole', { userId: adminUser.id, role: 'Student' }, admin)));

// 模擬今日已啟動 grant（未來到期）
sql(`INSERT OR REPLACE INTO temp_admin_grants (class_id, grant_date, activated_at, expires_at, expiry_audited) VALUES ('demo','${today}',${Date.now() - 60000},${Date.now() + 3600000},0);`);
const st = await gas('getTempAdminStatus', {}, tTok);
check('臨時管理員狀態 active', ok(st) && res(st).isTempAdmin === true, JSON.stringify(st.body).slice(0, 200));
check('啟動中可日常操作（儲值）', ok(await gas('adminTopUp', { userId: stu.id, amount: 1 }, tTok)));
check('啟動中臨時管理員 getBootstrap/getMe role=TempAdmin', res(await gas('getBootstrap', {}, tTok)).user?.role === 'TempAdmin' && res(await gas('getMe', {}, tTok)).user?.role === 'TempAdmin');
check('啟動中可看管理總覽', ok(await gas('adminGetDashboard', {}, tTok)));
check('臨時管理員不可改身分', !ok(await gas('adminSetRole', { userId: stu.id, role: 'Admin' }, tTok)));
check('臨時管理員不可改授權', !ok(await gas('adminSetTempAdminAuthorized', { userId: tempUser.id, authorized: false }, tTok)));
check('臨時管理員不可建帳號', !ok(await gas('adminCreateUser', { studentNo: '5' + stamp, studentName: 'x', password: 'Password123', role: 'Student' }, tTok)));
check('臨時管理員不可刪帳號', !ok(await gas('adminDeleteUser', { userId: stu.id }, tTok)));
check('臨時管理員不可清除全部', !ok(await gas('adminResetAllData', { confirm: 'RESET-ALL' }, tTok)));
check('臨時管理員不可改敏感設定', !ok(await gas('adminSaveSettings', { className: 'x' }, tTok)));
check('臨時管理員不可改 AI 金鑰', !ok(await gas('aiSaveSettings', { provider: 'gemini', apiKey: 'x' }, tTok)));
const auditMark = sql(`SELECT count(*) FROM audit_log WHERE action='tempAdminAction' AND actor_id='${tempUser.id}';`);
check('audit 標記臨時管理員操作', Number(auditMark) >= 1, auditMark);
// 失效後回唯讀
sql(`UPDATE temp_admin_grants SET expires_at=${Date.now() - 1000} WHERE class_id='demo' AND grant_date='${today}';`);
check('失效後不可管理操作', !ok(await gas('adminTopUp', { userId: stu.id, amount: 1 }, tTok)));
check('失效後仍可查當日訂單', ok(await gas('officerGetTodayOrders', {}, tTok)));
// 清理
sql(`DELETE FROM temp_admin_grants WHERE class_id='demo' AND grant_date='${today}';`);
for (const u of [tempUser, officer, tmpStu]) {
  if (u) check(`刪除測試帳號 ${u.studentNo}`, ok(await gas('adminDeleteUser', { userId: u.id }, admin)));
}
console.log(`\n結果：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);
