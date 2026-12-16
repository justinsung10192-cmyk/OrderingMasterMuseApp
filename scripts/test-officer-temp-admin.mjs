// 幹部唯讀 + 臨時管理員測試：純函式時鐘邊界 + 本機 API 整合（需 wrangler dev 8787 已套 migration 0006）
// 整合部分建立臨時幹部帳號（座號 90）測完刪除；grant 以 SQL 模擬今日已啟動，不改正式時間。
import { execFileSync } from 'node:child_process';
import { tempAdminDecision, taipeiParts } from '../worker/src/roles.js';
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
check('無授權人不啟動', D(tp(18, 11), { hasAuthorized: false }).reason === 'no-authorized');
check('taipeiParts 週五', taipeiParts(tp(18, 10)).weekday === 5 && taipeiParts(tp(18, 10)).date === '2026-12-18');

const BASE = process.env.BASE || 'http://localhost:8787';
const DB = '.wrangler/state/v3/d1/miniflare-D1DatabaseObject/9cc7a7a7e499af9bce6cdef1f42c9c96616f67f1774e88efbf870ebb3bc976da.sqlite';
const sql = (q) => execFileSync('sqlite3', [DB, q], { encoding: 'utf8' }).trim();
async function gas(action, data = {}, token = '') {
  const r = await fetch(`${BASE}/api/gas`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, data, token }) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const ok = (r) => r.body?.ok === true; const res = (r) => r.body?.data || {};
const adminLogin = await gas('login', { studentNo: '05', password: 'AdminPass123' });
check('管理員登入（需先跑 validate）', ok(adminLogin), JSON.stringify(adminLogin.body));
const admin = res(adminLogin).token;
await gas('pushSubscribe', { endpoint: `https://push.example.test/officer-test-admin-${Date.now()}`, keys: { p256dh: 'x', auth: 'y' } }, admin);
// 清理舊測試帳號
const users0 = res(await gas('adminListUsers', {}, admin)).users || [];
for (const u of users0.filter((x) => x.studentNo === '90')) await gas('adminDeleteUser', { userId: u.id }, admin);
const SEAT = '9' + String(Date.now()).slice(-6);
const created = await gas('adminCreateUser', { studentNo: SEAT, studentName: '測試幹部', password: 'OfficerPass123', role: 'Officer' }, admin);
check('建立幹部帳號', ok(created), JSON.stringify(created.body));
const users1 = res(await gas('adminListUsers', {}, admin)).users || [];
const officer = users1.find((x) => x.studentNo === SEAT);
check('幹部角色正確', officer?.role === 'Officer');
// 非幹部不可授權
const stu = users1.find((x) => x.studentNo === '01');
const badAuth = await gas('adminSetTempAdminAuthorized', { userId: stu.id, authorized: true }, admin);
check('非幹部授權被拒', !ok(badAuth));
check('授權幹部', ok(await gas('adminSetTempAdminAuthorized', { userId: officer.id, authorized: true }, admin)));
const oLogin = await gas('login', { studentNo: SEAT, password: 'OfficerPass123' });
check('幹部登入', ok(oLogin), JSON.stringify(oLogin.body));
const oTok = res(oLogin).token;
await gas('pushSubscribe', { endpoint: `https://push.example.test/officer-test-${Date.now()}`, keys: { p256dh: 'x', auth: 'y' } }, oTok);
const today = taipeiParts(Date.now()).date;
const todayOrders = await gas('officerGetTodayOrders', { date: '2000-01-01' }, oTok);
check('幹部查當日訂單（傳他日仍回今日）', ok(todayOrders) && res(todayOrders).date === today, JSON.stringify(todayOrders.body).slice(0, 200));
check('幹部回應無錢包總額/未繳名單', !('totalWalletBalance' in res(todayOrders)) && !('unpaid' in res(todayOrders)) && !('debtors' in res(todayOrders)));
check('幹部不可看管理總覽', !ok(await gas('adminGetDashboard', {}, oTok)));
check('幹部不可儲值', !ok(await gas('adminTopUp', { userId: stu.id, amount: 10 }, oTok)));
check('幹部不可改場次', !ok(await gas('adminSaveSettings', { className: 'x' }, oTok)));
const SEAT2 = '8' + String(Date.now()).slice(-6);
await gas('adminCreateUser', { studentNo: SEAT2, studentName: '測試學生', password: 'StudentPass123', role: 'Student' }, admin);
const stuLogin = await gas('login', { studentNo: SEAT2, password: 'StudentPass123' });
check('學生不可查幹部訂單', ok(stuLogin) && !ok(await gas('officerGetTodayOrders', {}, res(stuLogin).token)));
const users2 = res(await gas('adminListUsers', {}, admin)).users || [];
const tmpStu = users2.find((x) => x.studentNo === SEAT2);
if (tmpStu) await gas('adminDeleteUser', { userId: tmpStu.id }, admin);
// 模擬今日已啟動 grant（未來到期）
sql(`INSERT OR REPLACE INTO temp_admin_grants (class_id, grant_date, activated_at, expires_at, expiry_audited) VALUES ('demo','${today}',${Date.now() - 60000},${Date.now() + 3600000},0);`);
const st = await gas('getTempAdminStatus', {}, oTok);
check('臨時管理員狀態 active', ok(st) && res(st).isTempAdmin === true, JSON.stringify(st.body).slice(0, 200));
check('臨時管理員可日常操作（儲值）', ok(await gas('adminTopUp', { userId: stu.id, amount: 1 }, oTok)));
check('臨時管理員不可改角色', !ok(await gas('adminSetRole', { userId: stu.id, role: 'Admin' }, oTok)));
check('臨時管理員不可改授權名單', !ok(await gas('adminSetTempAdminAuthorized', { userId: officer.id, authorized: false }, oTok)));
check('臨時管理員不可刪帳號', !ok(await gas('adminDeleteUser', { userId: stu.id }, oTok)));
check('臨時管理員不可清除全部', !ok(await gas('adminResetAllData', { confirm: 'RESET-ALL' }, oTok)));
check('臨時管理員不可改敏感設定', !ok(await gas('adminSaveSettings', { className: 'x' }, oTok)));
check('臨時管理員不可改 AI 金鑰', !ok(await gas('aiSaveSettings', { provider: 'gemini', apiKey: 'x' }, oTok)));
const auditMark = sql(`SELECT count(*) FROM audit_log WHERE action='tempAdminAction' AND actor_id='${officer.id}';`);
check('audit 標記臨時管理員操作', Number(auditMark) >= 1, auditMark);
// 失效
sql(`UPDATE temp_admin_grants SET expires_at=${Date.now() - 1000} WHERE class_id='demo' AND grant_date='${today}';`);
check('失效後不可管理操作', !ok(await gas('adminTopUp', { userId: stu.id, amount: 1 }, oTok)));
check('失效後仍可查當日訂單', ok(await gas('officerGetTodayOrders', {}, oTok)));
// 清理
sql(`DELETE FROM temp_admin_grants WHERE class_id='demo' AND grant_date='${today}';`);
check('刪除測試幹部帳號', ok(await gas('adminDeleteUser', { userId: officer.id }, admin)));
console.log(`\n結果：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);
