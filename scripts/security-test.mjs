// 資安測試＋滲透測試：只測本地新系統（wrangler dev + 本地 D1），不測舊系統。
// 用法：先跑 migrate + seed + wrangler dev，再執行 node scripts/security-test.mjs
// 涵蓋：SQL 注入、XSS（儲存型／反射型）、越權（學生→管理員 API、A 改 B 訂單、
// 老師身分移除邊界）、登入暴力破解限制、token 偽造／舊 token 失效、PIN 猜測限制、
// CORS、敏感資料外洩（密碼雜湊／AI 金鑰／備份）、外部攻擊者繞過登入／核銷／金流。
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.API_BASE || 'http://localhost:8787';
const DEFAULT_HASH = 'ebcc41fc7a43d42d6b6b61b1817574e0ec01880db44ae9a58c926b883d03e537';
const DEFAULT_SALT = '3f9c2e7a1b5d8f0e6a4c2b8d9e7f1a3c';
const TS = Date.now().toString(36);
const TEACHER_NO = '9' + Date.now().toString().slice(-8); // 每次測試用不同座號（adminDeleteUser 是軟刪除，座號會殘留）

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name} ${extra}`); }
}
async function gas(action, data = {}, token = '', extraHeaders = {}) {
  const res = await fetch(`${BASE}/api/gas`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...extraHeaders }, body: JSON.stringify({ action, data, token }) });
  const text = await res.text();
  let j = {};
  try { j = JSON.parse(text); } catch { /* 非 JSON 回應 */ }
  return { status: res.status, headers: res.headers, raw: text, ...j };
}
function taipeiToday(offsetDays = 0) {
  const now = Date.now() + 8 * 3600 * 1000;
  return new Date(now + offsetDays * 86400 * 1000).toISOString().slice(0, 10);
}
// 本週週別（與 worker/src/lib.js weekLabelOf 相同演算法：週一為週首，W1 為 1 月 1 日所在週的週一）
function weekLabelOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay();
  dt.setUTCDate(dt.getUTCDate() + (day === 0 ? -6 : 1 - day));
  const monday = dt.toISOString().slice(0, 10);
  const year = Number(monday.slice(0, 4));
  const jan1 = new Date(Date.UTC(year, 0, 1));
  jan1.setUTCDate(jan1.getUTCDate() + (1 - jan1.getUTCDay()));
  const week = Math.floor((Date.parse(monday + 'T00:00:00Z') - jan1.getTime()) / (7 * 86400000)) + 1;
  return `${year}-W${week}`;
}
function resetTestData() {
  const sql = `
UPDATE users SET password_hash='${DEFAULT_HASH}', salt='${DEFAULT_SALT}', must_change_password=1, wallet_balance_cents=0, is_disabled=0, role=CASE WHEN student_no='05' THEN 'Admin' ELSE 'Student' END, is_officer=0, temp_admin_authorized=0 WHERE class_id='demo' AND student_no IN ('01','02','03','05');
DELETE FROM login_attempts WHERE key LIKE 'login:03:%' OR key LIKE 'pin:%';
DELETE FROM verification_records WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','02','03','05'));
DELETE FROM votes WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','02','03','05'));
DELETE FROM transactions WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','02','03','05'));
DELETE FROM orders WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','02','03','05'));
DELETE FROM transactions WHERE order_id IN (SELECT id FROM orders WHERE session_id IN (SELECT id FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3')));
DELETE FROM verification_records WHERE session_id IN (SELECT id FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3'));
DELETE FROM orders WHERE session_id IN (SELECT id FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3'));
DELETE FROM votes WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM recurring_menu WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM menu_items WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM stores WHERE class_id='demo' AND id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM calendar_events WHERE class_id='demo' AND title LIKE 'S-%';
DELETE FROM menu_recommendations WHERE class_id='demo' AND store_name LIKE 'S-%';
DELETE FROM leave_requests WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','02','03','05'));
`;
  const resetFile = join(tmpdir(), 'ordering-sec-reset.sql');
  writeFileSync(resetFile, sql);
  execSync(`npx wrangler d1 execute ordering-master-db --local --file ${resetFile}`, { stdio: 'pipe' });
}

async function main() {
  console.log('== 訂餐系統 v1 資安測試＋滲透測試（本機）==');
  const health = await fetch(`${BASE}/api/health`, { headers: { Connection: 'close' } }).then((r) => r.json()).catch(() => null);
  if (!health?.ok) { console.log('Worker 未啟動：請先跑 npx wrangler dev。'); process.exit(2); }
  resetTestData();

  // 準備帳號：管理員 05、學生 01／02、暴力測試用 03
  const admin = await gas('login', { studentNo: '05', password: 'lunch1234' });
  const adminSetup = await gas('completeSetup', { studentName: '管理員', password: 'AdminPass123' }, admin.data.token);
  const adminToken = adminSetup.data.token;
  const s1 = await gas('login', { studentNo: '01', password: 'lunch1234' });
  const s1Setup = await gas('completeSetup', { studentName: '同學01', password: 'Student01pass' }, s1.data.token);
  const stu01 = s1Setup.data.token;
  const s2 = await gas('login', { studentNo: '02', password: 'lunch1234' });
  const s2Setup = await gas('completeSetup', { studentName: '同學02', password: 'Student02pass' }, s2.data.token);
  const stu02 = s2Setup.data.token;
  for (const [tk, nm] of [[adminToken, 'admin'], [stu01, 'stu01'], [stu02, 'stu02']]) await gas('pushSubscribe', { endpoint: `https://push.example.test/sec-${nm}-${TS}`, keys: { p256dh: 'test-p256dh', auth: 'test-auth' } }, tk);
  const users = await gas('adminListUsers', {}, adminToken);
  const u01 = users.data.users.find((u) => u.studentNo === '01');
  const u02 = users.data.users.find((u) => u.studentNo === '02');

  console.log('-- SQL 注入 --');
  const inj1 = await gas('login', { studentNo: "' OR '1'='1", password: 'x' });
  check('登入注入被拒（未登入）', inj1.ok === false);
  const inj2 = await gas('login', { studentNo: "01' --", password: 'x' });
  check('登入注入 -- 被拒', inj2.ok === false);
  const inj3 = await gas('login', { studentNo: '01', password: "' OR 1=1 --" });
  check('密碼注入被拒', inj3.ok === false);
  const inj4 = await gas('getSession', { sessionId: "' OR '1'='1" }, stu01);
  check('sessionId 注入未洩漏資料（NOT_FOUND 或錯誤，非成功）', inj4.ok === false);
  const inj5 = await gas('adminResolveSeat', { studentNo: "01' OR '1'='1" }, adminToken);
  check('座號查詢注入未回傳他人資料', inj5.ok === false || inj5.data?.student?.studentNo === '01');
  check('注入回應不洩漏 SQL 細節', !/sqlite|SQLITE_ERROR|near \"|syntax error/i.test((inj4.raw || '') + (inj5.raw || '')));

  console.log('-- XSS：儲存型（後端原樣儲存、前端 esc() 跳脫；此處驗證回應為 JSON 且不含可執行 HTML）--');
  const xss = `<script>alert(1)</script>`; // 25 字元，店名上限 60 字元內
  const storeX = await gas('adminSaveStore', { name: `S-${xss}` }, adminToken);
  check('惡意店名可寫入（儲存本身非漏洞，輸出須跳脫）', storeX.ok === true);
  const cat = await gas('adminCatalog', {}, adminToken);
  const stored = JSON.stringify(cat.data || {});
  check('儲存型內容以 JSON 回傳（Content-Type 為 json，非 text/html）', (await gas('adminCatalog', {}, adminToken)).headers.get('content-type')?.includes('application/json'));
  check('回應含 X-Content-Type-Options: nosniff', (await gas('adminCatalog', {}, adminToken)).headers.get('x-content-type-options') === 'nosniff');
  const reco = await gas('createRecommendation', { storeName: `S-${xss}`, note: xss }, stu01);
  check('推薦惡意內容寫入後未造成 500', reco.ok === true);
  const leaveX = await gas('createLeave', { leaveDate: taipeiToday(6), reason: xss }, stu01);
  check('請假惡意內容寫入後未造成 500', leaveX.ok === true);
  console.log('  （註：儲存型 XSS 的真正防線是前端 esc() 全量跳脫；見 TEST_REPORT.md 人工檢查項目）');

  console.log('-- 越權：學生呼叫管理員 API --');
  const adminActions = [
    ['adminGetDashboard', {}], ['adminListUsers', {}], ['adminGetSettings', {}],
    ['adminExportBackup', {}], ['adminBroadcast', { title: 'x', body: 'y' }],
    ['adminCreateUser', { studentNo: '99', studentName: '駭客', password: 'Hackpass1' }],
    ['adminResetPassword', { userId: u01.id }], ['adminSetRole', { userId: u01.id, role: 'Admin' }],
    ['adminResetAllData', { confirm: 'RESET-ALL' }], ['adminTopUp', { userId: u01.id, amount: 99999 }],
    ['adminResolvePin', { pin: '0000' }], ['adminResolveSeat', { studentNo: '01' }],
    ['aiRecognizeMenu', { imageBase64: 'x' }], ['calendarAiRecognize', { imageBase64: 'x' }],
    ['lunchCrawlVendors', {}], ['lunchCrawlMenu', { vendor: 'x' }], ['aiSaveSettings', { geminiKey: 'x' }],
    ['adminSaveStore', { name: '駭客店' }], ['adminGetActivityLog', {}],
  ];
  let allForbidden = true;
  for (const [a, d] of adminActions) {
    const r = await gas(a, d, stu01);
    if (r.ok !== false || (r.code !== 'FORBIDDEN' && r.status !== 403)) { allForbidden = false; console.log(`  FAIL ${a} 未被擋下：`, JSON.stringify(r).slice(0, 150)); }
  }
  check(`學生呼叫 ${adminActions.length} 個管理員 API 全被拒（403）`, allForbidden);

  console.log('-- 越權：跨帳號存取 --');
  // 準備一筆 01 的訂單
  const store = await gas('adminSaveStore', { name: `S-越權店-${TS}` }, adminToken);
  const item = await gas('adminSaveMenuItem', { storeId: store.data.storeId, name: '越權蛋餅', price: 40 }, adminToken);
  const sess = await gas('adminSaveSession', { storeId: store.data.storeId, orderDate: taipeiToday(0), cutoffTime: '23:59' }, adminToken);
  const weekLabel = weekLabelOf(taipeiToday(0));
  await gas('adminPublishWeek', { weekLabel }, adminToken);
  const order = await gas('placeOrder', { sessionId: sess.data.sessionId, selections: [{ itemId: item.data.itemId, quantity: 1, optionIndexes: [] }] }, stu01);
  const updOther = await gas('updateOrder', { sessionId: sess.data.sessionId, selections: [{ itemId: item.data.itemId, quantity: 5, optionIndexes: [] }] }, stu02);
  check('B 學生改 A 學生訂單被拒', updOther.ok === false);
  const delOther = await gas('deleteOrder', { orderId: order.data.orderId }, stu02);
  check('B 學生刪 A 學生訂單被拒', delOther.ok === false);
  const boot = await gas('getBootstrap', {}, stu02);
  check('B 學生的 bootstrap 看不到 A 的訂單', !(boot.data.orders || []).some((o) => o.orderId === order.data.orderId));
  const wh = await gas('getWalletHistory', {}, stu02);
  check('B 學生的錢包歷史看不到 A 的交易', !(wh.data.transactions || []).some((t) => (t.note || '').includes(order.data.orderId)));

  console.log('-- 老師身分已移除 --');
  const teacher = await gas('adminCreateUser', { studentNo: TEACHER_NO, studentName: '老師', password: 'Teacher01pass', role: 'Teacher' }, adminToken);
  check('不可再建立老師身分帳號', teacher.ok === false);
  const setTeacher = await gas('adminSetRole', { userId: u01.id, role: 'Teacher' }, adminToken);
  check('不可再把帳號改為老師身分', setTeacher.ok === false);
  const bruteUser = await gas('adminCreateUser', { studentNo: TEACHER_NO, studentName: '暴力測試', password: 'Teacher01pass', role: 'Student' }, adminToken);
  check('建立暴力破解測試學生帳號', bruteUser.ok === true && bruteUser.data?.user?.role === 'Student');
  const tLogin = await gas('login', { studentNo: TEACHER_NO, password: 'Teacher01pass' });
  const tToken = tLogin.data.token;
  check('學生不可看行事曆異動紀錄（舊師長例外已移除）', (await gas('calendarLogs', {}, tToken)).ok === false);
  check('學生不可看管理總覽', (await gas('adminGetDashboard', {}, tToken)).ok === false);

  console.log('-- 登入暴力破解限制 --');
  for (let i = 0; i < 5; i++) await gas('login', { studentNo: TEACHER_NO, password: 'wrong' });
  const locked = await gas('login', { studentNo: TEACHER_NO, password: 'Teacher01pass' });
  check('同一帳號＋IP 連續 5 次失敗後被鎖（正確密碼也登入失敗）', locked.ok === false && (locked.code === 'LOCKED' || locked.status === 429), JSON.stringify(locked).slice(0, 150));
  // 清除鎖定，避免影響後續（測試用）
  execSync(`npx wrangler d1 execute ordering-master-db --local --command "DELETE FROM login_attempts WHERE key LIKE 'login:${TEACHER_NO}:%';"`, { stdio: 'pipe' });

  console.log('-- Token 偽造／失效 --');
  const fake = await gas('getMe', {}, 'deadbeef'.repeat(8));
  check('偽造 token 被拒（401）', fake.ok === false && fake.status === 401);
  const tampered = await gas('getMe', {}, (stu01.slice(0, -2) + 'zz'));
  check('竄改 token 被拒', tampered.ok === false);
  const noToken = await gas('getMe', {}, '');
  check('無 token 被拒', noToken.ok === false);
  // 改密碼後舊 token 失效（auth_version）
  const chpw = await gas('changePassword', { oldPassword: 'Student01pass', newPassword: 'Student01passNew' }, stu01);
  check('改密碼成功', chpw.ok === true);
  const oldTokenUse = await gas('getMe', {}, stu01);
  check('改密碼後舊 token 失效', oldTokenUse.ok === false);
  const newLogin = await gas('login', { studentNo: '01', password: 'Student01passNew' });
  check('新密碼可登入', newLogin.ok === true);
  const stu01b = newLogin.data.token;

  console.log('-- PIN 猜測限制 --');
  const ver = await gas('createVerification', { type: 'pickup' }, stu01b);
  check('產生核銷 PIN', /^\d{4}$/.test(ver.data?.pin || ''));
  const wrongPin = ver.data.pin === '0000' ? '0001' : '0000';
  for (let i = 0; i < 5; i++) await gas('adminResolvePin', { pin: wrongPin }, adminToken);
  const pinLocked = await gas('adminResolvePin', { pin: ver.data.pin }, adminToken);
  check('連續 5 次錯誤 PIN 後被鎖（正確 PIN 也被拒）', pinLocked.ok === false && (pinLocked.code === 'LOCKED' || pinLocked.status === 429), JSON.stringify(pinLocked).slice(0, 150));
  execSync(`npx wrangler d1 execute ordering-master-db --local --command "DELETE FROM login_attempts WHERE key LIKE 'pin:%';"`, { stdio: 'pipe' });

  console.log('-- CORS --');
  const evil = await fetch(`${BASE}/api/health`, { headers: { Origin: 'https://evil.example' } });
  const evilAcao = evil.headers.get('access-control-allow-origin');
  check('惡意來源未取得 Access-Control-Allow-Origin', !evilAcao, `ACAO=${evilAcao}`);
  const preflight = await fetch(`${BASE}/api/gas`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
  check('惡意來源 preflight 未取得 ACAO', !preflight.headers.get('access-control-allow-origin'));
  check('回應不是 *', evilAcao !== '*');

  console.log('-- 敏感資料外洩 --');
  const cfg = await gas('getPublicConfig', {});
  check('getPublicConfig 未洩漏密碼雜湊', !JSON.stringify(cfg).includes(DEFAULT_HASH));
  const loginResp = await gas('login', { studentNo: '01', password: 'Student01passNew' });
  check('登入回應未含 password_hash / salt', !/password_hash|password_salt/.test(JSON.stringify(loginResp)));
  await gas('aiSaveSettings', { geminiKey: 'sec-test-key-123' }, adminToken);
  const backup = await gas('adminExportBackup', {}, adminToken);
  check('備份未含 AI 金鑰', !JSON.stringify(backup).includes('sec-test-key-123'));
  check('備份未含密碼雜湊', !JSON.stringify(backup).includes(DEFAULT_HASH));
  await gas('aiSaveSettings', { geminiKey: '' }, adminToken);
  const errResp = await gas('getSession', { sessionId: '不存在的id' }, stu01b);
  check('錯誤回應不洩漏內部細節（無 stack／SQL）', !/stack|at [a-zA-Z]+\.js|SQLITE_ERROR/i.test(errResp.raw || ''));

  console.log('-- 滲透：繞過登入／核銷／金流 --');
  const noAuthOrder = await gas('placeOrder', { sessionId: sess.data.sessionId, selections: [{ itemId: item.data.itemId, quantity: 1, optionIndexes: [] }] }, '');
  check('未登入不可下單', noAuthOrder.ok === false);
  const fakeQr = await gas('adminResolveVerification', { code: '00'.repeat(32) }, adminToken);
  check('偽造 QR code 被拒', fakeQr.ok === false);
  const ver2 = await gas('createVerification', { type: 'pay' }, stu01b);
  const reuseQr = await gas('adminResolveVerification', { code: ver2.data.payload.code }, adminToken);
  check('QR 解析一次有效（第一次成功）', reuseQr.ok === true);
  const reuseQr2 = await gas('adminResolveVerification', { code: ver2.data.payload.code }, adminToken);
  check('QR 重複使用被拒', reuseQr2.ok === false);
  const negTopup = await gas('adminTopUp', { userId: u01.id, amount: -100 }, adminToken);
  check('負數儲值被拒', negTopup.ok === false);
  const hugeTopup = await gas('adminTopUp', { userId: u01.id, amount: 999999999 }, adminToken);
  check('超大儲值被拒（上限）', hugeTopup.ok === false);
  const badAmountOrder = await gas('placeOrder', { sessionId: sess.data.sessionId, selections: [{ itemId: item.data.itemId, quantity: 0, optionIndexes: [] }] }, stu01b);
  check('數量 0 下單被拒', badAmountOrder.ok === false);
  const badItemOrder = await gas('placeOrder', { sessionId: sess.data.sessionId, selections: [{ itemId: '不存在的品項', quantity: 1, optionIndexes: [] }] }, stu01b);
  check('不存在的品項下單被拒', badItemOrder.ok === false);
  const otherStoreItem = await gas('adminSaveMenuItem', { storeId: store.data.storeId, name: '他店品項', price: 10 }, adminToken);
  const sessOther = await gas('adminSaveSession', { storeId: store.data.storeId, orderDate: taipeiToday(0), cutoffTime: '23:59', allowDuplicate: true }, adminToken);
  await gas('adminPublishWeek', { weekLabel }, adminToken);
  check('他店品項寫入成功（前置）', otherStoreItem.ok === true);

  await gas('adminDeleteUser', { userId: bruteUser.data.user.id }, adminToken);
  console.log(`\n== 結果：${pass} 通過，${fail} 失敗 ==`);
  if (failures.length) console.log('失敗項目：\n- ' + failures.join('\n- '));
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error('測試腳本異常：', e); process.exit(2); });
