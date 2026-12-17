// 例外處理健檢：路由／輸入／日期／狀態邊界 + 前端靜態審查 + 錯誤格式統計。
// 只測本機 wrangler dev + 本地 D1，不碰正式環境、不改 worker/frontend 程式碼。
// 前置（獨立埠與 persist 目錄，避免與其他工作衝突）：
//   mkdir -p /tmp/health-exc
//   npx wrangler d1 migrations apply ordering-master-db --local --persist-to /tmp/health-exc/state
//   node scripts/seed.mjs --out /tmp/health-exc/seed.sql
//   npx wrangler d1 execute ordering-master-db --local --persist-to /tmp/health-exc/state --file /tmp/health-exc/seed.sql
//   npx wrangler dev --port 8791 --persist-to /tmp/health-exc/state
// 用法：node scripts/exception-test.mjs
//   可用環境變數覆寫：API_BASE（預設 http://localhost:8791）、PERSIST_TO（預設 /tmp/health-exc/state）
// 本腳本會先以 wrangler d1 execute 重置本地測試資料（種子帳號 01/02/03/04/05、種子店家/品項），可重跑。
// 判定原則：check 失敗 = 例外邊界未達預期（疑似問題）；note = 觀察（語意可議、不計入失敗）。
// 結束碼：有失敗回 1，全通過回 0，環境未就緒回 2。
import { execSync } from 'node:child_process';
import { writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const BASE = process.env.API_BASE || 'http://localhost:8791';
const PERSIST = process.env.PERSIST_TO || join(tmpdir(), 'health-exc/state');
const DEFAULT_HASH = 'ebcc41fc7a43d42d6b6b61b1817574e0ec01880db44ae9a58c926b883d03e537';
const DEFAULT_SALT = '3f9c2e7a1b5d8f0e6a4c2b8d9e7f1a3c';
const TS = Date.now().toString(36);
const HUGE = 'x'.repeat(100000);

let pass = 0, fail = 0;
const failures = [], notes = [];
const statusCounts = {}, shapeCounts = {}, fivexx = [], leaks = [], errorNoCode = [];
const LEAK_RE = /password_hash|pin_hash|code_hash|SQLITE_ERROR|sqlite3|at\s+\w+\s+\(|Error:\s|stack/i;

function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name} ${String(extra).slice(0, 220)}`); }
}
function note(name, detail = '') { notes.push(`${name} ${detail}`); console.log(`  NOTE ${name} ${String(detail).slice(0, 180)}`); }
function section(s) { console.log(`\n-- ${s} --`); }

function record(label, status, raw, j) {
  statusCounts[status] = (statusCounts[status] || 0) + 1;
  const shape = label === 'health' ? 'health' : label === 'options' ? 'empty-204'
    : j && typeof j === 'object'
    ? (j.ok === true ? (('data' in j) ? 'ok+data' : 'ok-no-data') : j.ok === false ? (j.code ? 'err+code' : 'err-no-code') : 'json-no-ok')
    : 'non-json';
  shapeCounts[shape] = (shapeCounts[shape] || 0) + 1;
  if (status >= 500) fivexx.push(`${label} -> ${status} ${String(raw).slice(0, 120)}`);
  if (j?.ok === false && !j.code) errorNoCode.push(`${label} -> ${status}`);
  if (LEAK_RE.test(raw || '') || (raw || '').includes(DEFAULT_HASH) || (raw || '').includes(DEFAULT_SALT)) {
    leaks.push(`${label} -> ${String(raw).slice(0, 160)}`);
  }
}
async function rawReq(label, method, path, body, headers = {}) {
  const t0 = Date.now();
  try {
    const res = await fetch(`${BASE}${path}`, {
      method, headers: { Connection: 'close', ...headers }, body,
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let j = null;
    try { j = JSON.parse(text); } catch { /* 非 JSON */ }
    record(label, res.status, text, j);
    return { status: res.status, headers: res.headers, raw: text, ms: Date.now() - t0, ...(j && typeof j === 'object' ? j : {}), json: j };
  } catch (e) {
    record(label, 0, String(e?.message || e), null);
    return { status: 0, raw: String(e?.message || e), ms: Date.now() - t0, ok: false, error: String(e?.message || e) };
  }
}
async function gas(action, data = {}, token = '') {
  return rawReq(`gas:${action}`, 'POST', '/api/gas',
    JSON.stringify({ action, data, token }), { 'Content-Type': 'application/json' });
}
// 預期失敗：ok=false、非 5xx、結構化錯誤（有 error 訊息）、不洩漏
function expectFail(name, r) {
  check(name, r.ok === false && r.status > 0 && r.status < 500 && typeof r.error === 'string' && r.error.length > 0,
    `status=${r.status} body=${String(r.raw).slice(0, 180)}`);
  return r;
}
function expectOk(name, r) {
  check(name, r.ok === true && r.status === 200, `status=${r.status} body=${String(r.raw).slice(0, 180)}`);
  return r.data;
}
function taipeiToday(offsetDays = 0) {
  return new Date(Date.now() + 8 * 3600 * 1000 + offsetDays * 86400 * 1000).toISOString().slice(0, 10);
}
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
function execSql(sql, file = join(tmpdir(), 'health-exc/exc-reset.sql')) {
  writeFileSync(file, sql);
  execSync(`npx wrangler d1 execute ordering-master-db --local --persist-to ${PERSIST} --file ${file}`, { stdio: 'pipe' });
}
function resetTestData() {
  const seedSeats = Array.from({ length: 37 }, (_, i) => `'${String(i + 1).padStart(2, '0')}'`).join(',');
  execSql(`
DELETE FROM transactions; DELETE FROM orders; DELETE FROM verification_records; DELETE FROM votes;
DELETE FROM sessions; DELETE FROM holidays; DELETE FROM recurring_menu; DELETE FROM calendar_event_logs;
DELETE FROM calendar_events; DELETE FROM custom_debts; DELETE FROM leave_requests;
DELETE FROM menu_recommendations; DELETE FROM duty_assignments; DELETE FROM auth_tokens;
DELETE FROM login_attempts; DELETE FROM idempotency_keys; DELETE FROM audit_log; DELETE FROM push_subscriptions;
DELETE FROM menu_items WHERE id NOT IN ('seed-item-1','seed-item-2','seed-item-3','seed-item-4','seed-item-5');
DELETE FROM stores WHERE id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM changelog WHERE id != 'seed-changelog-1';
DELETE FROM users WHERE student_no NOT IN (${seedSeats});
INSERT OR IGNORE INTO stores (id, class_id, name, is_active, is_deleted, created_at, updated_at) VALUES
 ('seed-store-1','demo','麥味登',1,0,0,0),('seed-store-2','demo','八方雲集',1,0,0,0),('seed-store-3','demo','五十嵐',1,0,0,0);
UPDATE stores SET is_active=1, is_deleted=0 WHERE id IN ('seed-store-1','seed-store-2','seed-store-3');
UPDATE menu_items SET is_active=1, is_deleted=0 WHERE id LIKE 'seed-item-%';
UPDATE users SET password_hash='${DEFAULT_HASH}', salt='${DEFAULT_SALT}', must_change_password=1,
  wallet_balance_cents=0, is_disabled=0, duty_exempt=0,
  role=CASE WHEN student_no='05' THEN 'Admin' ELSE 'Student' END, is_officer=0, temp_admin_authorized=0,
  student_name='同學' || student_no
  WHERE class_id='demo';
UPDATE classes SET pure_balance_mode=0, votes_per_week=3, overdue_remind_hours=24, settlement_cutoff='15:00', name='三年甲班' WHERE class_id='demo';
DELETE FROM app_settings WHERE key LIKE 'ai_%' OR key LIKE 'last_%';
INSERT INTO app_settings (id, class_id, key, value, updated_at) VALUES ('seed-announcement','demo','announcement','歡迎使用訂餐通！',0)
  ON CONFLICT(class_id, key) DO UPDATE SET value='歡迎使用訂餐通！';
`);
}
async function loginSetup(seat, name, password) {
  const l = await gas('login', { studentNo: seat, password: 'lunch1234' });
  if (!l.ok) throw new Error(`login ${seat} failed: ${l.raw}`);
  const s = await gas('completeSetup', { studentName: name, password }, l.data.token);
  if (!s.ok) throw new Error(`completeSetup ${seat} failed: ${s.raw}`);
  await gas('pushSubscribe', { endpoint: `https://push.example.test/exc-${seat}-${Date.now()}`, keys: { p256dh: 'test-p256dh', auth: 'test-auth' } }, s.data.token);
  return s.data.token;
}

async function main() {
  console.log('== 訂餐系統例外處理健檢（本機）==');
  console.log(`API: ${BASE}  persist: ${PERSIST}`);
  const health = await rawReq('health', 'GET', '/api/health');
  check('health 端點', health.ok === true, health.raw);
  if (!health.ok) { console.log('Worker 未啟動，請依檔頭前置步驟啟動 wrangler dev --port 8791。'); process.exit(2); }
  resetTestData();

  // ---------- 1. 路由層 ----------
  section('1 路由層');
  expectFail('未知 action', await gas('noSuchAction', {}));
  expectFail('action 大小寫不同（Login）', await gas('Login', { studentNo: '01', password: 'x' }));
  expectFail('action 前後空白', await gas(' login ', { studentNo: '01', password: 'x' }));
  expectFail('action 空字串', await gas('', {}));
  expectFail('action 為數字', await rawReq('action-number', 'POST', '/api/gas', JSON.stringify({ action: 123, data: {} }), { 'Content-Type': 'application/json' }));
  expectFail('action 為物件', await rawReq('action-object', 'POST', '/api/gas', JSON.stringify({ action: { x: 1 }, data: {} }), { 'Content-Type': 'application/json' }));
  expectFail('action 超長字串（10 萬字）', await gas(HUGE, {}));
  expectFail('壞 JSON', await rawReq('bad-json', 'POST', '/api/gas', '{not json', { 'Content-Type': 'application/json' }));
  expectFail('空 body', await rawReq('empty-body', 'POST', '/api/gas', '', { 'Content-Type': 'application/json' }));
  expectFail('body 為 JSON null', await rawReq('body-null', 'POST', '/api/gas', 'null', { 'Content-Type': 'application/json' }));
  expectFail('body 為 JSON 陣列', await rawReq('body-array', 'POST', '/api/gas', '[]', { 'Content-Type': 'application/json' }));
  expectFail('body 為 JSON 字串', await rawReq('body-string', 'POST', '/api/gas', '"login"', { 'Content-Type': 'application/json' }));
  expectFail('body 缺 action', await rawReq('no-action', 'POST', '/api/gas', JSON.stringify({ data: {} }), { 'Content-Type': 'application/json' }));
  expectFail('login 缺 data', await rawReq('login-no-data', 'POST', '/api/gas', JSON.stringify({ action: 'login' }), { 'Content-Type': 'application/json' }));
  expectFail('login data 為字串', await gas('login', 'studentNo=01'));
  expectFail('login data 為陣列', await gas('login', ['01', 'lunch1234']));
  expectFail('login data 為數字', await gas('login', 42));
  expectFail('login data 為 null', await rawReq('login-data-null', 'POST', '/api/gas', JSON.stringify({ action: 'login', data: null }), { 'Content-Type': 'application/json' }));
  expectFail('GET /api/gas', await rawReq('get-gas', 'GET', '/api/gas'));
  expectFail('PUT /api/gas', await rawReq('put-gas', 'PUT', '/api/gas', '{}', { 'Content-Type': 'application/json' }));
  expectFail('DELETE /api/gas', await rawReq('delete-gas', 'DELETE', '/api/gas'));
  expectFail('POST /api/health', await rawReq('post-health', 'POST', '/api/health', '{}', { 'Content-Type': 'application/json' }));
  expectFail('未知路徑 /api/unknown', await rawReq('unknown-path', 'POST', '/api/unknown', '{}', { 'Content-Type': 'application/json' }));
  expectFail('路徑尾斜線 /api/gas/', await rawReq('trailing-slash', 'POST', '/api/gas/', JSON.stringify({ action: 'getPublicConfig', data: {} }), { 'Content-Type': 'application/json' }));
  const opt = await rawReq('options', 'OPTIONS', '/api/gas', undefined, { Origin: 'https://evil.example' });
  check('OPTIONS 惡意來源不回 ACAO', !opt.headers.get('access-control-allow-origin'), opt.headers.get('access-control-allow-origin'));
  // 錯誤 Content-Type：JSON body + text/plain 是否被接受（simple request 可繞 preflight）
  const wrongCt = await rawReq('wrong-ct', 'POST', '/api/gas',
    JSON.stringify({ action: 'getPublicConfig', data: {} }), { 'Content-Type': 'text/plain' });
  check('錯誤 Content-Type（text/plain）應被拒', wrongCt.ok === false, `status=${wrongCt.status} ok=${wrongCt.ok}`);
  const noCt = await rawReq('no-ct', 'POST', '/api/gas',
    JSON.stringify({ action: 'getPublicConfig', data: {} }), {});
  note('無 Content-Type 的 JSON body', `status=${noCt.status} ok=${noCt.ok}`);
  // 超大 payload：5MB 未知欄位
  const big = await rawReq('big-5mb', 'POST', '/api/gas',
    JSON.stringify({ action: 'getPublicConfig', data: { junk: 'x'.repeat(5 * 1024 * 1024) } }),
    { 'Content-Type': 'application/json' });
  check('超大 payload（5MB 未知欄位）應被拒（413/400）', big.ok === false && big.status < 500, `status=${big.status} ok=${big.ok} ms=${big.ms}`);
  // 深層巢狀 JSON
  let nested = {}; let cur = nested;
  for (let i = 0; i < 200; i++) { cur.a = {}; cur = cur.a; }
  const deep = await gas('getPublicConfig', { nested });
  note('深層巢狀 JSON（200 層）', `status=${deep.status} ok=${deep.ok}`);
  const dupKey = await rawReq('dup-key', 'POST', '/api/gas',
    '{"action":"nope","action":"getPublicConfig","data":{}}', { 'Content-Type': 'application/json' });
  note('重複 JSON key（後者勝出為標準行為）', `status=${dupKey.status} ok=${dupKey.ok}`);

  // 準備帳號
  let adminToken = await loginSetup('05', '管理員', 'AdminPass123');
  let stu01 = await loginSetup('01', '同學01', 'Student01pass');
  let stu02 = await loginSetup('02', '同學02', 'Student02pass');
  const users0 = expectOk('adminListUsers（前置）', await gas('adminListUsers', {}, adminToken));
  const u01 = users0.users.find((u) => u.studentNo === '01');
  const u02 = users0.users.find((u) => u.studentNo === '02');
  const u05 = users0.users.find((u) => u.studentNo === '05');

  // 原型鏈 action：HANDLERS 為一般物件，__proto__/constructor/toString 等非自有屬性
  for (const a of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    expectFail(`原型鏈 action「${a}」應回未知動作`, await gas(a, {}, adminToken));
  }
  // token 型別
  expectFail('token 為數字', await gas('getMe', {}, 12345));
  expectFail('token 為物件', await rawReq('token-object', 'POST', '/api/gas', JSON.stringify({ action: 'getMe', data: {}, token: { x: 1 } }), { 'Content-Type': 'application/json' }));
  expectFail('token 為陣列', await rawReq('token-array', 'POST', '/api/gas', JSON.stringify({ action: 'getMe', data: {}, token: ['a'] }), { 'Content-Type': 'application/json' }));
  expectFail('token 超長（10 萬字）', await gas('getMe', {}, HUGE));
  expectFail('偽造 token', await gas('getMe', {}, 'deadbeef'.repeat(8)));
  expectFail('缺 token 呼叫需登入 action', await gas('getMe', {}, ''));

  // ---------- 4a. 空資料狀態（先測，再建 fixtures）----------
  section('4a 空資料狀態');
  const dashEmpty = expectOk('無訂單時 adminGetDashboard', await gas('adminGetDashboard', {}, adminToken));
  check('空 dashboard totalOrders=0 且陣列為空', dashEmpty?.totalOrders === 0 && Array.isArray(dashEmpty?.orders) && dashEmpty.orders.length === 0, JSON.stringify(dashEmpty).slice(0, 160));
  const bootEmpty = expectOk('無場次時 getBootstrap', await gas('getBootstrap', {}, stu01));
  check('空 bootstrap sessions/orders 為空陣列', Array.isArray(bootEmpty?.sessions) && bootEmpty.sessions.length === 0 && bootEmpty.orders.length === 0);
  execSql(`UPDATE stores SET is_deleted=1, is_active=0 WHERE id LIKE 'seed-store-%';`);
  const bootNoStore = expectOk('無店家時 getBootstrap', await gas('getBootstrap', {}, stu01));
  check('無店家 bootstrap stores 為空陣列', Array.isArray(bootNoStore?.stores) && bootNoStore.stores.length === 0);
  const votesNoStore = expectOk('無店家時 getVotes', await gas('getVotes', {}, stu01));
  check('無店家 getVotes stores 為空陣列', Array.isArray(votesNoStore?.stores) && votesNoStore.stores.length === 0);
  const dashNoStore = expectOk('無店家時 adminGetDashboard', await gas('adminGetDashboard', {}, adminToken));
  check('無店家 dashboard 仍回結構化結果', dashNoStore?.totalOrders === 0);
  execSql(`UPDATE stores SET is_deleted=0, is_active=1 WHERE id LIKE 'seed-store-%';`);
  const whEmpty = expectOk('無交易時 getWalletHistory', await gas('getWalletHistory', {}, stu01));
  check('空錢包歷史 transactions/orders 為空', whEmpty?.transactions?.length === 0 && whEmpty?.orders?.length === 0);
  expectOk('無請假時 listLeave', await gas('listLeave', {}, stu01));
  expectOk('無欠費時 debtList', await gas('debtList', {}, stu01));
  expectOk('無推薦時 listRecommendations', await gas('listRecommendations', {}, stu01));
  expectOk('無事件時 calendarList', await gas('calendarList', { month: '2020-01' }, stu01));
  expectOk('無逾期時 adminGetOverdueList', await gas('adminGetOverdueList', {}, adminToken));
  expectOk('無請客場次時 adminGetTreatSessions', await gas('adminGetTreatSessions', {}, adminToken));
  expectOk('空月份 adminGetDailyMenus', await gas('adminGetDailyMenus', { month: '2020-01' }, adminToken));

  // fixtures：店家/品項/明日場次
  const tomorrow = taipeiToday(1);
  const storeX = expectOk('建立測試店 X', await gas('adminSaveStore', { name: `E-店X-${TS}` }, adminToken));
  const item1 = expectOk('建立品項 $50（選項加蛋 +10）', await gas('adminSaveMenuItem',
    { storeId: storeX.storeId, name: 'E-蛋餅', price: 50, options: [{ name: '加蛋', price: 10 }] }, adminToken));
  const itemReq = expectOk('建立品項 $30（必選甜度）', await gas('adminSaveMenuItem',
    { storeId: storeX.storeId, name: 'E-奶茶', price: 30, options: [{ name: '無糖', price: 0, required: true, group: '甜度' }, { name: '半糖', price: 0, required: true, group: '甜度' }] }, adminToken));
  const sessMain = expectOk('建立明日場次', await gas('adminSaveSession',
    { storeId: storeX.storeId, orderDate: tomorrow, cutoffTime: '23:59' }, adminToken));
  await gas('adminPublishWeek', { weekLabel: weekLabelOf(tomorrow) }, adminToken);
  const order1 = expectOk('學生01 下單主場次', await gas('placeOrder',
    { sessionId: sessMain.sessionId, selections: [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }] }, stu01));
  // 輔助：預期下單失敗；若意外成功，立刻取消清理，避免污染後續
  async function orderShouldFail(name, token, sessionId, selections, extra = {}) {
    const r = await gas('placeOrder', { sessionId, selections, ...extra }, token);
    expectFail(name, r);
    if (r.ok) await gas('deleteOrder', { sessionId }, token);
    return r;
  }
  async function newSession(storeId, date = tomorrow, cutoff = '23:59') {
    const s = await gas('adminSaveSession', { storeId, orderDate: date, cutoffTime: cutoff, allowDuplicate: true, confirmExistingOrders: true }, adminToken);
    if (!s.ok) throw new Error(`newSession failed ${s.raw}`);
    await gas('adminPublishWeek', { weekLabel: weekLabelOf(date), confirmEmptyMenu: true }, adminToken);
    return s.data.sessionId;
  }

  // ---------- 2. 輸入邊界 ----------
  section('2 輸入邊界：金額');
  // 拋棄式帳號承接「意外成功」的儲值，避免污染主帳號餘額
  const throwSeat = '9' + Date.now().toString().slice(-8);
  const throwUser = expectOk('建立拋棄式帳號', await gas('adminCreateUser',
    { studentNo: throwSeat, studentName: '拋棄', password: 'ThrowPass123' }, adminToken));
  const throwId = throwUser.user.id;
  for (const [label, amount] of [['負數 -100', -100], ['0', 0], ['字串 abc', 'abc'], ['null', null],
    ['物件 {}', {}], ['超大 999999999', 999999999], ['Infinity 字串', 'Infinity'], ['小數 0.001（四捨五入為 0 分）', 0.001]]) {
    expectFail(`adminTopUp 金額 ${label} 應被拒`, await gas('adminTopUp', { userId: throwId, amount }, adminToken));
  }
  for (const [label, amount] of [['布林 true', true], ['陣列 [100]', [100]], ['字串 "100"', '100']]) {
    const r = await gas('adminTopUp', { userId: throwId, amount }, adminToken);
    if (label.includes('字串')) note(`adminTopUp 金額${label} 被接受（型別寬鬆）`, `ok=${r.ok}`);
    else check(`adminTopUp 金額 ${label} 應被拒（型別冒充）`, r.ok === false, `status=${r.status} ${r.raw.slice(0, 120)}`);
  }
  const decTopup = await gas('adminTopUp', { userId: throwId, amount: 10.999 }, adminToken);
  check('adminTopUp 小數 10.999 不應靜默四捨五入為 $11', decTopup.ok === false, `ok=${decTopup.ok} ${decTopup.raw.slice(0, 140)}`);
  const dec2 = await gas('adminTopUp', { userId: throwId, amount: 10.5 }, adminToken);
  note('adminTopUp 小數 10.5（分單位可表示）', `ok=${dec2.ok}`);
  expectFail('adminTopUp 不存在 userId', await gas('adminTopUp', { userId: 'no-such-user', amount: 100 }, adminToken));
  expectFail('adminTopUp 空 userId', await gas('adminTopUp', { userId: '', amount: 100 }, adminToken));
  expectFail('adminTopUp 超長 userId', await gas('adminTopUp', { userId: HUGE, amount: 100 }, adminToken));
  expectFail('學生呼叫 adminTopUp 改自己錢包', await gas('adminTopUp', { userId: u01.id, amount: 100 }, stu01));
  expectFail('adminManualBalance 金額 0', await gas('adminManualBalance', { userId: throwId, amount: 0 }, adminToken));
  expectFail('adminManualBalance 超額扣款致負餘額', await gas('adminManualBalance', { userId: throwId, amount: -99999 }, adminToken));
  expectFail('adminManualBalance 布林金額', await gas('adminManualBalance', { userId: throwId, amount: true }, adminToken));
  expectFail('adminPartialPay 負數金額', await gas('adminPartialPay', { userId: u01.id, orderId: order1.orderId, amount: -5 }, adminToken));
  expectFail('adminPartialPay 不存在訂單', await gas('adminPartialPay', { userId: u01.id, orderId: 'nope', amount: 5 }, adminToken));
  expectFail('adminPartialPay 跨帳號訂單（userId=02, orderId=01 的單）', await gas('adminPartialPay', { userId: u02.id, orderId: order1.orderId, amount: 5 }, adminToken));
  // orderIds 型別（.map 對非陣列會拋 TypeError）
  expectFail('adminSettleCash orderIds 為字串', await gas('adminSettleCash', { userId: u01.id, orderIds: order1.orderId }, adminToken));
  expectFail('adminSettleCash orderIds 為數字', await gas('adminSettleCash', { userId: u01.id, orderIds: 123 }, adminToken));
  expectFail('adminSettleCash orderIds 空陣列', await gas('adminSettleCash', { userId: u01.id, orderIds: [] }, adminToken));
  expectFail('adminSettleCash orderIds 全不存在', await gas('adminSettleCash', { userId: u01.id, orderIds: ['nope1', 'nope2'] }, adminToken));
  expectFail('adminSettleCash 跨帳號訂單', await gas('adminSettleCash', { userId: u02.id, orderIds: [order1.orderId] }, adminToken));
  expectFail('adminConfirmPickup orderIds 為字串', await gas('adminConfirmPickup', { userId: u01.id, orderIds: order1.orderId }, adminToken));
  const pickupNope = await gas('adminConfirmPickup', { userId: u01.id, orderIds: ['nope'] }, adminToken);
  note('adminConfirmPickup 不存在訂單回 ok/updated=0（冪等語意）', `ok=${pickupNope.ok} updated=${pickupNope.data?.updated}`);

  section('2 輸入邊界：下單數量/選項/selections');
  const sessB = await newSession(storeX.storeId);
  await orderShouldFail('數量 0', stu02, sessB, [{ itemId: item1.itemId, quantity: 0, optionIndexes: [] }]);
  await orderShouldFail('數量 -1', stu02, sessB, [{ itemId: item1.itemId, quantity: -1, optionIndexes: [] }]);
  await orderShouldFail('數量 100（上限 99）', stu02, sessB, [{ itemId: item1.itemId, quantity: 100, optionIndexes: [] }]);
  await orderShouldFail('數量 10000', stu02, sessB, [{ itemId: item1.itemId, quantity: 10000, optionIndexes: [] }]);
  await orderShouldFail('數量小數 1.5', stu02, sessB, [{ itemId: item1.itemId, quantity: 1.5, optionIndexes: [] }]);
  await orderShouldFail('數量字串 abc', stu02, sessB, [{ itemId: item1.itemId, quantity: 'abc', optionIndexes: [] }]);
  await orderShouldFail('數量 null', stu02, sessB, [{ itemId: item1.itemId, quantity: null, optionIndexes: [] }]);
  await orderShouldFail('數量布林 true', stu02, sessB, [{ itemId: item1.itemId, quantity: true, optionIndexes: [] }]);
  const qtyStr = await gas('placeOrder', { sessionId: sessB, selections: [{ itemId: item1.itemId, quantity: '2', optionIndexes: [] }] }, stu02);
  note('數量字串 "2" 被接受（型別寬鬆）', `ok=${qtyStr.ok}`);
  if (qtyStr.ok) await gas('deleteOrder', { sessionId: sessB }, stu02);
  await orderShouldFail('selections 空陣列', stu02, sessB, []);
  await orderShouldFail('selections 為字串', stu02, sessB, 'x');
  await orderShouldFail('selections 為物件', stu02, sessB, { itemId: item1.itemId, quantity: 1 });
  await orderShouldFail('selections 含 null', stu02, sessB, [null]);
  await orderShouldFail('selections 重複品項', stu02, sessB,
    [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }, { itemId: item1.itemId, quantity: 1, optionIndexes: [] }]);
  await orderShouldFail('selections 21 項（上限 20）', stu02, sessB,
    Array.from({ length: 21 }, () => ({ itemId: item1.itemId, quantity: 1, optionIndexes: [] })));
  await orderShouldFail('不存在 itemId', stu02, sessB, [{ itemId: 'nope', quantity: 1, optionIndexes: [] }]);
  await orderShouldFail('optionIndexes 超界 [99]', stu02, sessB, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [99] }]);
  await orderShouldFail('optionIndexes 負數 [-1]', stu02, sessB, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [-1] }]);
  await orderShouldFail('optionIndexes 小數 [0.5]', stu02, sessB, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [0.5] }]);
  await orderShouldFail('optionIndexes 重複 [0,0]', stu02, sessB, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [0, 0] }]);
  await orderShouldFail('optionIndexes [null]（Number(null)=0 冒充選項 0）', stu02, sessB, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [null] }]);
  await orderShouldFail('optionIndexes [true]（Number(true)=1）', stu02, sessB, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [true] }]);
  await orderShouldFail('必選群組未選', stu02, sessB, [{ itemId: itemReq.itemId, quantity: 1, optionIndexes: [] }]);
  await orderShouldFail('必選群組選兩個', stu02, sessB, [{ itemId: itemReq.itemId, quantity: 1, optionIndexes: [0, 1] }]);
  await orderShouldFail('備註超長（10 萬字）', stu02, sessB, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }], { note: HUGE });
  const noteObj = await gas('placeOrder', { sessionId: sessB, selections: [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }], note: { x: 1 } }, stu02);
  check('備註為物件應被拒（勿存 [object Object]）', noteObj.ok === false, `ok=${noteObj.ok}`);
  if (noteObj.ok) {
    const sd = await gas('getSession', { sessionId: sessB }, stu02);
    note('物件備註實際存入值', JSON.stringify(sd.data?.existingOrder?.note));
    await gas('deleteOrder', { sessionId: sessB }, stu02);
  }
  // 冪等鍵型別：物件鍵 String() 後同為 [object Object]，跨場次誤判同一請求
  const sessC = await newSession(storeX.storeId);
  const idem1 = await gas('placeOrder', { sessionId: sessB, selections: [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }], idempotencyKey: { a: 1 } }, stu02);
  const idem2 = await gas('placeOrder', { sessionId: sessC, selections: [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }], idempotencyKey: { b: 2 } }, stu02);
  check('冪等鍵為物件應被拒/不可跨場次回傳舊訂單', !(idem1.ok && idem2.ok && idem1.data?.orderId === idem2.data?.orderId),
    `idem1=${idem1.data?.orderId} idem2=${idem2.data?.orderId}`);
  if (idem1.ok) await gas('deleteOrder', { sessionId: sessB }, stu02);
  if (idem2.ok && idem2.data?.orderId !== idem1.data?.orderId) await gas('deleteOrder', { sessionId: sessC }, stu02);
  const idemHuge = await gas('placeOrder', { sessionId: sessC, selections: [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }], idempotencyKey: HUGE }, stu02);
  check('冪等鍵超長（10 萬字）應被拒', idemHuge.ok === false, `ok=${idemHuge.ok}`);
  if (idemHuge.ok) await gas('deleteOrder', { sessionId: sessC }, stu02);
  // 跨店品項 / 已刪除品項 / 停售品項
  const storeY = expectOk('建立測試店 Y', await gas('adminSaveStore', { name: `E-店Y-${TS}` }, adminToken));
  const itemY = expectOk('店 Y 品項', await gas('adminSaveMenuItem', { storeId: storeY.storeId, name: 'E-Y飯', price: 60 }, adminToken));
  await orderShouldFail('下單他店品項', stu02, sessB, [{ itemId: itemY.itemId, quantity: 1, optionIndexes: [] }]);
  const itemDel = expectOk('建立待刪品項', await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: 'E-待刪', price: 10 }, adminToken));
  await gas('adminDeleteMenuItem', { itemId: itemDel.itemId }, adminToken);
  await orderShouldFail('下單已刪除品項', stu02, sessB, [{ itemId: itemDel.itemId, quantity: 1, optionIndexes: [] }]);
  const itemOff = expectOk('建立待停售品項', await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: 'E-停售', price: 10 }, adminToken));
  await gas('adminSetItemActive', { itemId: itemOff.itemId, isActive: false }, adminToken);
  await orderShouldFail('下單停售品項', stu02, sessB, [{ itemId: itemOff.itemId, quantity: 1, optionIndexes: [] }]);
  // 跨帳號改/刪他人訂單
  expectFail('B 改 A 的訂單（updateOrder）', await gas('updateOrder',
    { sessionId: sessMain.sessionId, selections: [{ itemId: item1.itemId, quantity: 5, optionIndexes: [] }] }, stu02));
  expectFail('B 刪 A 的訂單（deleteOrder by orderId）', await gas('deleteOrder', { orderId: order1.orderId }, stu02));
  expectFail('不存在 sessionId 下單', await gas('placeOrder', { sessionId: 'nope', selections: [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }] }, stu02));
  expectFail('空 sessionId 下單', await gas('placeOrder', { sessionId: '', selections: [] }, stu02));
  expectFail('getSession 不存在 id', await gas('getSession', { sessionId: 'nope' }, stu01));
  expectFail('getSession 超長 id', await gas('getSession', { sessionId: HUGE }, stu01));
  expectFail('getSession sessionId 為物件', await gas('getSession', { sessionId: { x: 1 } }, stu01));

  section('2 輸入邊界：店家/品項/帳號/設定寫入');
  expectFail('店名空字串', await gas('adminSaveStore', { name: '' }, adminToken));
  expectFail('店名純空白', await gas('adminSaveStore', { name: '   ' }, adminToken));
  expectFail('店名超長（10 萬字）', await gas('adminSaveStore', { name: HUGE }, adminToken));
  const storeNameObj = await gas('adminSaveStore', { name: { x: 1 } }, adminToken);
  check('店名為物件應被拒', storeNameObj.ok === false, `ok=${storeNameObj.ok}`);
  expectFail('重複店名建立應回結構化錯誤（勿 UNIQUE 約束 500）', await gas('adminSaveStore', { name: `E-店X-${TS}` }, adminToken));
  const updNoStore = await gas('adminSaveStore', { storeId: 'no-such-store', name: '幽靈店' }, adminToken);
  check('更新不存在店家應回 NOT_FOUND（勿假成功）', updNoStore.ok === false, `ok=${updNoStore.ok} ${updNoStore.raw.slice(0, 120)}`);
  expectFail('刪除不存在店家', await gas('adminDeleteStore', { storeId: 'no-such-store' }, adminToken));
  expectFail('品項負價格', await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: 'E-負價', price: -10 }, adminToken));
  expectFail('品項價格字串 abc', await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: 'E-壞價', price: 'abc' }, adminToken));
  expectFail('品項價格布林 true', await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: 'E-布林價', price: true }, adminToken));
  expectFail('品項價格超大', await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: 'E-天價', price: 999999999 }, adminToken));
  expectFail('品項名空字串', await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: '', price: 10 }, adminToken));
  expectFail('品項名超長', await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: HUGE, price: 10 }, adminToken));
  expectFail('品項不存在店家', await gas('adminSaveMenuItem', { storeId: 'nope', name: 'E-x', price: 10 }, adminToken));
  const priceDec = await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: 'E-小數價', price: 10.999 }, adminToken);
  check('品項價格 10.999 不應靜默四捨五入', priceDec.ok === false, `ok=${priceDec.ok}`);
  const freeItem = await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: 'E-免費', price: 0 }, adminToken);
  note('品項價格 0 可建立（免費品項語意）', `ok=${freeItem.ok}`);
  // 負價選項：可變相折扣
  const negOpt = await gas('adminSaveMenuItem', { storeId: storeY.storeId, name: 'E-折扣飯', price: 50, options: [{ name: '折扣', price: -20 }] }, adminToken);
  check('品項選項負價格應被拒', negOpt.ok === false, `ok=${negOpt.ok}`);
  if (negOpt.ok) {
    const sessNeg = await newSession(storeY.storeId);
    const o = await gas('placeOrder', { sessionId: sessNeg, selections: [{ itemId: negOpt.data.itemId, quantity: 1, optionIndexes: [0] }] }, stu02);
    note('負價選項下單結果（$50-20 應付總額）', `ok=${o.ok} paymentStatus=${o.data?.paymentStatus}`);
    const sd = await gas('getSession', { sessionId: sessNeg }, stu02);
    note('負價選項訂單總額', `totalPrice=${sd.data?.existingOrder?.totalPrice}`);
    if (o.ok) await gas('deleteOrder', { sessionId: sessNeg }, stu02);
  }
  expectFail('品項 options 含 null', await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: 'E-optnull', price: 10, options: [null] }, adminToken));
  const optEmptyName = await gas('adminSaveMenuItem', { storeId: storeX.storeId, name: 'E-optempty', price: 10, options: [{ name: '', price: 5 }] }, adminToken);
  check('品項選項空名稱應被拒', optEmptyName.ok === false, `ok=${optEmptyName.ok}`);
  const updNoItem = await gas('adminSaveMenuItem', { storeId: storeX.storeId, itemId: 'no-such-item', name: '幽靈品項', price: 10 }, adminToken);
  check('更新不存在品項應回 NOT_FOUND（勿假成功）', updNoItem.ok === false, `ok=${updNoItem.ok}`);
  const delNoItem = await gas('adminDeleteMenuItem', { itemId: 'no-such-item' }, adminToken);
  check('刪除不存在品項應回 NOT_FOUND', delNoItem.ok === false, `ok=${delNoItem.ok}`);
  const actNoItem = await gas('adminSetItemActive', { itemId: 'no-such-item', isActive: true }, adminToken);
  check('停售/啟用不存在品項應回 NOT_FOUND', actNoItem.ok === false, `ok=${actNoItem.ok}`);
  expectFail('批次品項不存在店家', await gas('adminBatchSaveMenuItems', { storeId: 'nope', items: [{ name: 'x', price: 1 }] }, adminToken));
  expectFail('批次品項 items 含 null', await gas('adminBatchSaveMenuItems', { storeId: storeX.storeId, items: [null] }, adminToken));
  const batchBad = await gas('adminBatchSaveMenuItems', { storeId: storeX.storeId, items: [{ name: '', price: -5 }, { name: 'E-批次ok', price: 10 }] }, adminToken);
  note('批次品項含壞資料時靜默略過壞筆', `ok=${batchBad.ok} saved=${batchBad.data?.saved}`);
  expectFail('批次調價 delta 0', await gas('adminBatchAdjustPrice', { storeId: storeX.storeId, delta: 0 }, adminToken));
  expectFail('批次調價 delta 字串 abc', await gas('adminBatchAdjustPrice', { storeId: storeX.storeId, delta: 'abc' }, adminToken));
  expectFail('匯入月菜單 entries 含 null', await gas('adminImportMonthlyMenu', { storeId: storeX.storeId, entries: [null] }, adminToken));
  expectFail('匯入廠商菜單 items 為字串', await gas('adminImportVendorMenu', { storeId: storeX.storeId, items: 'x' }, adminToken));
  expectFail('匯入廠商菜單 items 含 null', await gas('adminImportVendorMenu', { storeId: storeX.storeId, items: [null] }, adminToken));

  // 帳號建立邊界
  expectFail('建立帳號重複 studentNo', await gas('adminCreateUser', { studentNo: '01', studentName: '重複', password: 'Password123' }, adminToken));
  expectFail('建立帳號 studentNo 非數字', await gas('adminCreateUser', { studentNo: 'abc', studentName: 'x', password: 'Password123' }, adminToken));
  expectFail('建立帳號 studentNo 小數', await gas('adminCreateUser', { studentNo: '1.5', studentName: 'x', password: 'Password123' }, adminToken));
  expectFail('建立帳號姓名空', await gas('adminCreateUser', { studentNo: '8' + Date.now().toString().slice(-7), studentName: '', password: 'Password123' }, adminToken));
  expectFail('建立帳號密碼太短', await gas('adminCreateUser', { studentNo: '8' + Date.now().toString().slice(-7), studentName: 'x', password: 'short' }, adminToken));
  const hugePwSeat = '7' + Date.now().toString().slice(-8);
  const hugePw = await gas('adminCreateUser', { studentNo: hugePwSeat, studentName: '長密碼', password: HUGE }, adminToken);
  check('建立帳號密碼超長（10 萬字）應被拒', hugePw.ok === false, `ok=${hugePw.ok} ms=${hugePw.ms}`);
  const xssSeat = '6' + Date.now().toString().slice(-8);
  const xssUser = await gas('adminCreateUser', { studentNo: xssSeat, seatNo: '<img src=x onerror=alert(1)>', studentName: '座號XSS', password: 'Password123' }, adminToken);
  check('建立帳號 seatNo 含 HTML 應被拒（座號格式驗證）', xssUser.ok === false, `ok=${xssUser.ok}`);
  expectFail('建立帳號重複 seatNo 應回結構化錯誤（勿 UNIQUE 約束 500）',
    await gas('adminCreateUser', { studentNo: '5' + Date.now().toString().slice(-8), seatNo: '01', studentName: '重複座號', password: 'Password123' }, adminToken));
  const badRole = await gas('adminCreateUser', { studentNo: '4' + Date.now().toString().slice(-8), studentName: '壞角色', password: 'Password123', role: 'SuperAdmin' }, adminToken);
  note('建立帳號 role 垃圾值靜默降為 Student', `ok=${badRole.ok} role=${badRole.data?.user?.role}`);
  const badEmail = await gas('adminCreateUser', { studentNo: '3' + Date.now().toString().slice(-8), studentName: '壞信箱', password: 'Password123', email: 'not-an-email' }, adminToken);
  note('建立帳號 email 格式未驗證', `ok=${badEmail.ok}`);
  expectFail('updateProfile 姓名空', await gas('updateProfile', { studentName: '' }, stu01));
  expectFail('updateProfile 姓名超長', await gas('updateProfile', { studentName: HUGE }, stu01));
  const profObj = await gas('updateProfile', { studentName: { x: 1 } }, stu02);
  check('updateProfile 姓名為物件應被拒', profObj.ok === false, `ok=${profObj.ok}`);
  if (profObj.ok) await gas('updateProfile', { studentName: '同學02' }, stu02);
  expectFail('changePassword 舊密碼錯誤', await gas('changePassword', { oldPassword: 'wrong', newPassword: 'NewPassword123' }, stu01));
  expectFail('changePassword 新密碼太短', await gas('changePassword', { oldPassword: 'Student01pass', newPassword: 'short' }, stu01));
  expectFail('login 座號空', await gas('login', { studentNo: '', password: 'x' }));
  expectFail('login 密碼空', await gas('login', { studentNo: '01', password: '' }));
  expectFail('login 座號超長', await gas('login', { studentNo: HUGE, password: 'x' }));
  expectFail('login 座號為物件', await gas('login', { studentNo: { x: 1 }, password: 'x' }));
  expectFail('login 不存在座號', await gas('login', { studentNo: '999999', password: 'whatever1' }));

  // 設定邊界（測完還原）
  expectFail('設定 votesPerWeek -1', await gas('adminSaveSettings', { votesPerWeek: -1 }, adminToken));
  expectFail('設定 votesPerWeek 11', await gas('adminSaveSettings', { votesPerWeek: 11 }, adminToken));
  expectFail('設定 votesPerWeek 小數 2.5', await gas('adminSaveSettings', { votesPerWeek: 2.5 }, adminToken));
  expectFail('設定 votesPerWeek 字串 abc', await gas('adminSaveSettings', { votesPerWeek: 'abc' }, adminToken));
  expectFail('設定 overdueRemindHours 0', await gas('adminSaveSettings', { overdueRemindHours: 0 }, adminToken));
  expectFail('設定 announcement 超長', await gas('adminSaveSettings', { announcement: HUGE }, adminToken));
  const settleBad = await gas('adminSaveSettings', { settlementCutoff: '99:99' }, adminToken);
  check('設定 settlementCutoff 99:99 應被拒', settleBad.ok === false, `ok=${settleBad.ok}`);
  await gas('adminSaveSettings', { settlementCutoff: '15:00' }, adminToken);
  const pureStr = await gas('adminSaveSettings', { pureBalanceMode: 'false' }, adminToken);
  const cfgPure = await gas('getPublicConfig', {});
  check('設定 pureBalanceMode 字串 "false" 不應開啟純儲值', cfgPure.data?.pureBalanceMode === false,
    `pureBalanceMode=${cfgPure.data?.pureBalanceMode}`);
  await gas('adminSaveSettings', { pureBalanceMode: false }, adminToken);

  // 欠費邊界
  expectFail('欠費對自己（座號 01）', await gas('debtCreate', { seatNo: '01', amount: 50 }, stu01));
  expectFail('欠費不存在座號', await gas('debtCreate', { seatNo: '999999', amount: 50 }, stu01));
  expectFail('欠費負金額', await gas('debtCreate', { seatNo: '02', amount: -50 }, stu01));
  expectFail('欠費金額 0', await gas('debtCreate', { seatNo: '02', amount: 0 }, stu01));
  expectFail('欠費金額布林', await gas('debtCreate', { seatNo: '02', amount: true }, stu01));
  expectFail('欠費備註超長', await gas('debtCreate', { seatNo: '02', amount: 50, note: HUGE }, stu01));
  const debt1 = expectOk('建立欠費（前置）', await gas('debtCreate', { seatNo: '02', amount: 50, note: 'E-欠費' }, stu01));
  expectFail('債務人核銷他人欠費', await gas('debtSettle', { id: debt1.id }, stu02));
  expectFail('債務人刪除他人欠費', await gas('debtDelete', { id: debt1.id }, stu02));
  expectFail('核銷不存在欠費', await gas('debtSettle', { id: 'nope' }, stu01));
  // 分頁參數邊界
  expectFail('getWalletHistory page 字串 abc', await gas('getWalletHistory', { page: 'abc' }, stu01));
  const pageNeg = await gas('getWalletHistory', { page: -5 }, stu01);
  note('getWalletHistory page -5', `ok=${pageNeg.ok} page=${pageNeg.data?.page}`);
  const pageHuge = await gas('getWalletHistory', { page: 1e15 }, stu01);
  note('getWalletHistory page 1e15', `ok=${pageHuge.ok} status=${pageHuge.status}`);
  expectFail('adminGetActivityLog limit 字串 abc', await gas('adminGetActivityLog', { limit: 'abc' }, adminToken));
  expectFail('adminGetActivityLog offset 字串 abc', await gas('adminGetActivityLog', { offset: 'abc' }, adminToken));
  const actHuge = await gas('adminGetActivityLog', { limit: 100000, offset: 1e15 }, adminToken);
  note('adminGetActivityLog limit/offset 超大', `ok=${actHuge.ok} status=${actHuge.status} logs=${actHuge.data?.logs?.length}`);
  // 推播訂閱邊界
  expectFail('pushSubscribe endpoint 非 https', await gas('pushSubscribe', { endpoint: 'http://evil.example/x', keys: { p256dh: 'a', auth: 'b' } }, stu01));
  expectFail('pushSubscribe 缺 keys', await gas('pushSubscribe', { endpoint: 'https://example.com/x' }, stu01));
  expectFail('pushSubscribe endpoint 超長', await gas('pushSubscribe', { endpoint: 'https://' + HUGE, keys: { p256dh: 'a', auth: 'b' } }, stu01));
  expectFail('aiRecognizeMenu 空圖片', await gas('aiRecognizeMenu', { imageBase64: '' }, adminToken));
  expectFail('aiRecognizeMenu 不支援 mime', await gas('aiRecognizeMenu', { imageBase64: 'AAAA', mimeType: 'text/html' }, adminToken));
  expectFail('adminBroadcast 空內容', await gas('adminBroadcast', { title: 'x', body: '' }, adminToken));
  // 備份還原格式邊界（只 dryRun/格式錯誤，不真正還原）
  expectFail('adminRestoreBackup 無 tables', await gas('adminRestoreBackup', { dryRun: true }, adminToken));
  expectFail('adminRestoreBackup tables 為陣列', await gas('adminRestoreBackup', { tables: [], dryRun: true }, adminToken));
  expectFail('adminRestoreBackup 表非陣列', await gas('adminRestoreBackup', { tables: { users: {} }, dryRun: true }, adminToken));
  expectFail('adminRestoreBackup row 非物件', await gas('adminRestoreBackup', { tables: { users: [null] }, dryRun: true }, adminToken));
  expectFail('adminRestoreBackup 未確認 confirm', await gas('adminRestoreBackup', { tables: { users: [] } }, adminToken));
  const backup = expectOk('adminExportBackup', await gas('adminExportBackup', {}, adminToken));
  check('備份不含密碼雜湊/salt 欄位', !JSON.stringify(backup).includes(DEFAULT_HASH) && !JSON.stringify(backup).includes('password_hash'));

  // ---------- 3. 日期邊界 ----------
  section('3 日期邊界');
  const yesterday = taipeiToday(-1);
  const pastSess = await gas('adminSaveSession', { storeId: storeX.storeId, orderDate: yesterday, cutoffTime: '23:59' }, adminToken);
  check('過去日期排程應被拒', pastSess.ok === false, `ok=${pastSess.ok} date=${yesterday}`);
  if (pastSess.ok) {
    await gas('adminPublishWeek', { weekLabel: weekLabelOf(yesterday) }, adminToken);
    await orderShouldFail('過去日期場次下單', stu02, pastSess.data.sessionId, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }]);
  }
  for (const [label, d] of [['非法 2026-13-01', '2026-13-01'], ['非法 2026-00-10', '2026-00-10'],
    ['非法 2026-01-00', '2026-01-00'], ['非閏年 2027-02-29', '2027-02-29'], ['不存在 2026-02-30', '2026-02-30'],
    ['不存在 2026-04-31', '2026-04-31'], ['字串 garbage', 'garbage'], ['斜線格式 2026/12/12', '2026/12/12'],
    ['空字串', ''], ['超長日期', HUGE]]) {
    expectFail(`場次日期 ${label} 應被拒`, await gas('adminSaveSession', { storeId: storeX.storeId, orderDate: d, cutoffTime: '15:00' }, adminToken));
  }
  const leap = await gas('adminSaveSession', { storeId: storeX.storeId, orderDate: '2028-02-29', cutoffTime: '15:00' }, adminToken);
  expectOk('閏年 2028-02-29 場次可建立', leap);
  const monthEnd = await gas('adminSaveSession', { storeId: storeX.storeId, orderDate: '2028-01-31', cutoffTime: '15:00' }, adminToken);
  expectOk('月底 2028-01-31 場次可建立', monthEnd);
  const yearEnd = await gas('adminSaveSession', { storeId: storeX.storeId, orderDate: '2027-12-31', cutoffTime: '23:59' }, adminToken);
  expectOk('年底 2027-12-31 23:59 場次可建立', yearEnd);
  for (const [label, t] of [['24:00', '24:00'], ['23:60', '23:60'], ['99:99', '99:99'], ['abc', 'abc'], ['25:61', '25:61']]) {
    expectFail(`場次截止時間 ${label} 應被拒`, await gas('adminSaveSession', { storeId: storeX.storeId, orderDate: tomorrow, cutoffTime: t }, adminToken));
  }
  const emptyCutoff = await gas('adminSaveSession', { storeId: storeX.storeId, orderDate: tomorrow, cutoffTime: '', allowDuplicate: true }, adminToken);
  expectOk('場次截止時間空字串預設當天 10:00', emptyCutoff);
  const emptySched = await gas('adminGetWeekSchedule', { weekLabel: emptyCutoff.data?.weekLabel }, adminToken);
  const emptySession = (emptySched.data?.sessions || []).find((x) => x.sessionId === emptyCutoff.data?.sessionId);
  check('空字串截止實際為台北 10:00', !!emptySession && new Date(new Date(emptySession.cutoffTime).getTime() + 8 * 3600 * 1000).getUTCHours() === 10, JSON.stringify(emptySession));
  // 截止時間與訂餐日期不一致（ISO 全時間戳）
  const cutoffFar = await gas('adminSaveSession', { storeId: storeX.storeId, orderDate: tomorrow, cutoffTime: '2030-01-01T00:00:00+08:00' }, adminToken);
  check('截止時間遠晚於訂餐日（2030）應被拒/校正', cutoffFar.ok === false, `ok=${cutoffFar.ok}`);
  const cutoffBefore = await gas('adminSaveSession', { storeId: storeX.storeId, orderDate: tomorrow, cutoffTime: '2020-01-01T00:00:00+08:00' }, adminToken);
  check('截止時間早於訂餐日（2020）應被拒', cutoffBefore.ok === false, `ok=${cutoffBefore.ok}`);
  const cutoffBadDt = await gas('adminSaveSession', { storeId: storeX.storeId, orderDate: tomorrow, cutoffTime: '2026-13-99T99:99' }, adminToken);
  check('截止 datetime-local 非法值 2026-13-99T99:99 應被拒', cutoffBadDt.ok === false, `ok=${cutoffBadDt.ok}`);
  // 整週截止：99:99 與跨午夜 00:00
  const leapWeek = weekLabelOf('2028-02-29');
  const weekBad = await gas('adminSetWeekCutoff', { weekLabel: leapWeek, cutoffTime: '99:99' }, adminToken);
  check('整週截止 99:99 應被拒', weekBad.ok === false, `ok=${weekBad.ok} updated=${weekBad.data?.updated}`);
  if (weekBad.ok) {
    const sched = await gas('adminGetWeekSchedule', { weekLabel: leapWeek }, adminToken);
    note('99:99 整週截止後實際 cutoffTime', JSON.stringify((sched.data?.sessions || []).map((s) => s.cutoffTime)));
  }
  const weekMidnight = await gas('adminSetWeekCutoff', { weekLabel: leapWeek, cutoffTime: '00:00' }, adminToken);
  note('整週截止 00:00（訂餐日零時即截止）', `ok=${weekMidnight.ok} updated=${weekMidnight.data?.updated}`);
  expectFail('整週截止 weekLabel 格式錯誤', await gas('adminSetWeekCutoff', { weekLabel: 'garbage', cutoffTime: '15:00' }, adminToken));
  const week99 = await gas('adminSetWeekCutoff', { weekLabel: '2026-W99', cutoffTime: '15:00' }, adminToken);
  note('整週截止不存在週別 2026-W99', `ok=${week99.ok} updated=${week99.data?.updated}`);
  const pub99 = await gas('adminPublishWeek', { weekLabel: '2026-W99' }, adminToken);
  note('公布不存在週別 2026-W99', `ok=${pub99.ok} published=${pub99.data?.published}`);
  const schedBad = await gas('adminGetWeekSchedule', { weekLabel: 'garbage' }, adminToken);
  note('查詢排程 weekLabel 垃圾值', `ok=${schedBad.ok} sessions=${schedBad.data?.sessions?.length}`);
  expectFail('adminUpdateSessionCutoff 設為過去', await gas('adminUpdateSessionCutoff',
    { sessionId: sessMain.sessionId, cutoffTime: '2020-01-01T00:00:00+08:00' }, adminToken));
  expectFail('adminUpdateSessionCutoff 不存在場次', await gas('adminUpdateSessionCutoff', { sessionId: 'nope', cutoffTime: '15:00' }, adminToken));
  expectFail('adminUpdateSessionDate 非法日期', await gas('adminUpdateSessionDate', { sessionId: sessMain.sessionId, orderDate: '2027-02-29' }, adminToken));
  expectFail('adminUpdateSessionDate 過去日期', await gas('adminUpdateSessionDate', { sessionId: sessMain.sessionId, orderDate: yesterday }, adminToken));
  // 請假/行事曆/假日/值日日期
  const leavePast = await gas('createLeave', { leaveDate: '2020-01-01', reason: '過去請假' }, stu01);
  check('過去日期請假應被拒', leavePast.ok === false, `ok=${leavePast.ok}`);
  expectFail('請假非法日期 2027-02-29', await gas('createLeave', { leaveDate: '2027-02-29', reason: 'x' }, stu01));
  expectFail('請假原因超長', await gas('createLeave', { leaveDate: taipeiToday(7), reason: HUGE }, stu01));
  const leave1 = expectOk('建立請假（前置）', await gas('createLeave', { leaveDate: taipeiToday(7), reason: 'E-請假' }, stu01));
  const leaveDup = await gas('createLeave', { leaveDate: taipeiToday(7), reason: 'E-重複請假' }, stu01);
  note('同日重複請假可建立', `ok=${leaveDup.ok}`);
  expectFail('行事曆非法日期 2026-02-30', await gas('calendarCreate', { eventDate: '2026-02-30', title: 'E-壞日期' }, stu01));
  expectFail('行事曆標題空', await gas('calendarCreate', { eventDate: tomorrow, title: '' }, stu01));
  expectFail('行事曆標題超長', await gas('calendarCreate', { eventDate: tomorrow, title: HUGE }, stu01));
  expectFail('行事曆分類垃圾值', await gas('calendarCreate', { eventDate: tomorrow, title: 'E-x', category: '垃圾分類' }, stu01));
  const ev1 = expectOk('建立行事曆事件（01）', await gas('calendarCreate', { eventDate: tomorrow, title: 'E-事件01', description: 'd' }, stu01));
  const evCrossUpd = await gas('calendarUpdate', { id: ev1.id, eventDate: tomorrow, title: 'E-被02改掉' }, stu02);
  check('跨帳號修改他人行事曆事件應被拒（若為共用行事曆設計屬預期）', evCrossUpd.ok === false, `ok=${evCrossUpd.ok}`);
  const evCrossDel = await gas('calendarDelete', { id: ev1.id }, stu02);
  check('跨帳號刪除他人行事曆事件應被拒（若為共用行事曆設計屬預期）', evCrossDel.ok === false, `ok=${evCrossDel.ok}`);
  const calWild = await gas('calendarList', { month: '%' }, stu01);
  check('calendarList month="%" 不應以 LIKE 萬用字元撈全部事件', !(calWild.ok && (calWild.data?.events?.length || 0) > 0),
    `ok=${calWild.ok} events=${calWild.data?.events?.length}`);
  const calBadMonth = await gas('calendarList', { month: '2026-13' }, stu01);
  note('calendarList month=2026-13', `ok=${calBadMonth.ok} events=${calBadMonth.data?.events?.length}`);
  const delNoEv = await gas('calendarDelete', { id: 'no-such-event' }, adminToken);
  check('刪除不存在行事曆事件應回 NOT_FOUND', delNoEv.ok === false, `ok=${delNoEv.ok}`);
  expectFail('更新不存在行事曆事件', await gas('calendarUpdate', { id: 'nope', eventDate: tomorrow, title: 'x' }, adminToken));
  expectFail('設定假日非法日期 2027-02-29', await gas('adminSetHoliday', { date: '2027-02-29' }, adminToken));
  const holPast = await gas('adminSetHoliday', { date: '2020-01-01', note: '過去假日' }, adminToken);
  note('設定過去日期假日', `ok=${holPast.ok}`);
  expectFail('值日非法日期 2026-02-30', await gas('adminSetDuty', { userId: u01.id, date: '2026-02-30' }, adminToken));
  expectFail('值日不存在使用者', await gas('adminSetDuty', { userId: 'nope', date: tomorrow }, adminToken));
  const dashBadDate = await gas('adminGetDashboard', { date: '2026-02-30' }, adminToken);
  note('dashboard date=2026-02-30（不存在日期）', `ok=${dashBadDate.ok} date=${dashBadDate.data?.date}`);
  const dashFar = await gas('adminGetDashboard', { date: '9999-12-31' }, adminToken);
  check('dashboard date=9999-12-31 應快速回應（computeDuty 逐日迴圈）', dashFar.ok === true && dashFar.ms < 1000,
    `ok=${dashFar.ok} ms=${dashFar.ms}`);
  const dashGarbage = await gas('adminGetDashboard', { date: 'garbage' }, adminToken);
  note('dashboard date 垃圾值靜默改用今日', `ok=${dashGarbage.ok} date=${dashGarbage.data?.date}`);
  // 固定店家截止 99:99（隔離店家，測完清除）
  const storeRec = expectOk('建立固定店家測試店', await gas('adminSaveStore', { name: `E-固定店-${TS}` }, adminToken));
  const recBad = await gas('adminSaveRecurring', { storeId: storeRec.storeId, cutoffTime: '99:99' }, adminToken);
  check('固定店家截止 99:99 應被拒', recBad.ok === false, `ok=${recBad.ok} created=${recBad.data?.created}`);
  await gas('adminClearRecurring', {}, adminToken).catch(() => {});
  expectFail('固定店家截止格式 abc', await gas('adminSaveRecurring', { storeId: storeRec.storeId, cutoffTime: 'abc' }, adminToken));
  // 請客上限邊界
  expectFail('請客場次 treatCap 負數', await gas('adminSaveSession',
    { storeId: storeX.storeId, orderDate: tomorrow, cutoffTime: '15:00', isTreat: true, treatCap: -100 }, adminToken));
  expectFail('請客場次 treatCap 布林', await gas('adminSaveSession',
    { storeId: storeX.storeId, orderDate: tomorrow, cutoffTime: '15:00', isTreat: true, treatCap: true }, adminToken));
  expectFail('場次不存在店家', await gas('adminSaveSession', { storeId: 'nope', orderDate: tomorrow, cutoffTime: '15:00' }, adminToken));
  const sessDelStore = expectOk('建立待刪店家', await gas('adminSaveStore', { name: `E-待刪店-${TS}` }, adminToken));
  await gas('adminDeleteStore', { storeId: sessDelStore.storeId }, adminToken);
  expectFail('已刪除店家建立場次', await gas('adminSaveSession', { storeId: sessDelStore.storeId, orderDate: tomorrow, cutoffTime: '15:00' }, adminToken));
  expectFail('已刪除店家新增品項', await gas('adminSaveMenuItem', { storeId: sessDelStore.storeId, name: 'x', price: 10 }, adminToken));
  expectFail('投票給已刪除店家', await gas('castVote', { storeId: sessDelStore.storeId }, stu01));

  // ---------- 4. 狀態邊界 ----------
  section('4 狀態邊界：場次/訂單');
  // 已截止場次（SQL 模擬時間流逝把 cutoff 推到過去）
  const sessCut = await newSession(storeX.storeId);
  execSql(`UPDATE sessions SET cutoff_at=${Date.now() - 60000}, cutoff_iso='${new Date(Date.now() - 60000).toISOString()}' WHERE id='${sessCut}';`);
  await orderShouldFail('已截止場次下單', stu02, sessCut, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }]);
  // 未開放/已關閉場次
  const sessClosed = await newSession(storeX.storeId);
  await gas('adminCloseSession', { sessionId: sessClosed }, adminToken);
  await orderShouldFail('已關閉場次下單', stu02, sessClosed, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }]);
  expectFail('學生查看已關閉場次', await gas('getSession', { sessionId: sessClosed }, stu02));
  const adminViewClosed = await gas('getSession', { sessionId: sessClosed }, adminToken);
  note('管理員查看已關閉場次', `ok=${adminViewClosed.ok}`);
  // 已刪除場次
  const sessDel = await newSession(storeX.storeId);
  await gas('adminDeleteSession', { sessionId: sessDel }, adminToken);
  await orderShouldFail('已刪除場次下單', stu02, sessDel, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }]);
  expectFail('查看已刪除場次', await gas('getSession', { sessionId: sessDel }, stu02));
  expectFail('刪除不存在場次', await gas('adminDeleteSession', { sessionId: 'nope' }, adminToken));
  expectFail('關閉不存在場次', await gas('adminCloseSession', { sessionId: 'nope' }, adminToken));
  const delSessAgain = await gas('adminDeleteSession', { sessionId: sessDel }, adminToken);
  note('重複刪除同一場次', `ok=${delSessAgain.ok} refundedCount=${delSessAgain.data?.refundedCount}`);
  // 重複下單/取消後再下單
  await orderShouldFail('重複下單同一場次', stu01, sessMain.sessionId, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }]);
  expectFail('取消不存在訂單（無訂單場次）', await gas('deleteOrder', { sessionId: sessC }, stu01));
  // 純儲值模式餘額不足
  await gas('adminSaveSettings', { pureBalanceMode: true }, adminToken);
  const sessPure = await newSession(storeX.storeId);
  await orderShouldFail('純儲值模式餘額不足下單', stu02, sessPure, [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }]);
  await gas('adminSaveSettings', { pureBalanceMode: false }, adminToken);
  // useWallet 型別冒充：字串 "false" 仍扣錢包
  await gas('adminTopUp', { userId: u02.id, amount: 100 }, adminToken);
  const sessWallet = await newSession(storeX.storeId);
  const uw = await gas('placeOrder', { sessionId: sessWallet, selections: [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }], useWallet: 'false' }, stu02);
  check('useWallet 字串 "false" 不應扣錢包', !(uw.ok && uw.data?.paymentStatus === 'PaidWallet'),
    `ok=${uw.ok} paymentStatus=${uw.data?.paymentStatus} walletBalance=${uw.data?.walletBalance}`);
  if (uw.ok) await gas('deleteOrder', { sessionId: sessWallet }, stu02);

  section('4 狀態邊界：投票/核銷/取餐');
  for (const sid of ['seed-store-1', 'seed-store-2', 'seed-store-3']) {
    expectOk(`投票 ${sid}`, await gas('castVote', { storeId: sid }, stu01));
  }
  expectFail('投票超額（第 4 票）', await gas('castVote', { storeId: storeX.storeId }, stu01));
  expectFail('重複投同一店家', await gas('castVote', { storeId: 'seed-store-1' }, stu01));
  expectFail('投票不存在店家', await gas('castVote', { storeId: 'nope' }, stu02));
  const removeNoVote = await gas('removeVote', { storeId: storeX.storeId }, stu02);
  note('撤銷未投過的票', `ok=${removeNoVote.ok}`);
  // QR/PIN 重複核銷
  const ver1 = expectOk('產生核銷 QR+PIN', await gas('createVerification', { type: 'pickup' }, stu01));
  check('PIN 為 4 位數字', /^\d{4}$/.test(ver1?.pin || ''));
  expectOk('QR 第一次核銷', await gas('adminResolveVerification', { code: ver1.payload.code }, adminToken));
  expectFail('QR 重複核銷', await gas('adminResolveVerification', { code: ver1.payload.code }, adminToken));
  expectFail('已核銷後再用同一 PIN', await gas('adminResolvePin', { pin: ver1.pin }, adminToken));
  expectFail('偽造 QR code', await gas('adminResolveVerification', { code: '00'.repeat(32) }, adminToken));
  expectFail('QR code 空字串', await gas('adminResolveVerification', { code: '' }, adminToken));
  expectFail('QR code 壞 JSON 字串', await gas('adminResolveVerification', { code: '{bad json' }, adminToken));
  expectFail('PIN 非 4 位（3 位）', await gas('adminResolvePin', { pin: '123' }, adminToken));
  expectFail('PIN 非數字', await gas('adminResolvePin', { pin: 'abcd' }, adminToken));
  expectFail('PIN 為數字型別 1234', await gas('adminResolvePin', { pin: 1234 }, adminToken));
  // 過期憑證（SQL 模擬過期）
  const verExp = expectOk('產生待過期憑證', await gas('createVerification', { type: 'pay' }, stu01));
  execSql(`UPDATE verification_records SET expires_at=${Date.now() - 1000} WHERE status='Pending' AND user_id='${u01.id}';`);
  expectFail('過期 QR 核銷', await gas('adminResolveVerification', { code: verExp.payload.code }, adminToken));
  expectFail('過期 PIN 核銷', await gas('adminResolvePin', { pin: verExp.pin }, adminToken));
  execSql(`DELETE FROM login_attempts WHERE key LIKE 'pin:%';`);
  // PIN 鎖定後正確 PIN 也被拒
  const verLock = expectOk('產生 PIN 鎖定測試憑證', await gas('createVerification', { type: 'pickup' }, stu01));
  const wrongPin = verLock.pin === '0000' ? '0001' : '0000';
  for (let i = 0; i < 5; i++) await gas('adminResolvePin', { pin: wrongPin }, adminToken);
  const pinLocked = await gas('adminResolvePin', { pin: verLock.pin }, adminToken);
  check('PIN 連續錯誤 5 次後正確 PIN 也被鎖（429/LOCKED）',
    pinLocked.ok === false && (pinLocked.status === 429 || pinLocked.code === 'LOCKED'),
    `status=${pinLocked.status} code=${pinLocked.code}`);
  execSql(`DELETE FROM login_attempts WHERE key LIKE 'pin:%';`);
  expectOk('清除 PIN 鎖定後正確 PIN 可核銷', await gas('adminResolvePin', { pin: verLock.pin }, adminToken));
  // 取餐重複標記
  const pickup1 = await gas('adminConfirmPickup', { userId: u01.id, orderIds: [order1.orderId] }, adminToken);
  const pickup2 = await gas('adminConfirmPickup', { userId: u01.id, orderIds: [order1.orderId] }, adminToken);
  note('重複取餐標記', `first updated=${pickup1.data?.updated} second ok=${pickup2.ok} updated=${pickup2.data?.updated}`);
  const pickupCross = await gas('adminConfirmPickup', { userId: u02.id, orderIds: [order1.orderId] }, adminToken);
  check('跨帳號取餐標記不應更新他人訂單', pickupCross.data?.updated === 0, `updated=${pickupCross.data?.updated}`);
  expectFail('座號查詢不存在', await gas('adminResolveSeat', { seatNo: '999999' }, adminToken));
  expectFail('座號查詢空', await gas('adminResolveSeat', { seatNo: '' }, adminToken));
  expectFail('createVerification 不存在場次', await gas('createVerification', { sessionId: 'nope' }, stu01));
  expectFail('createVerification 未來場次（非今日）', await gas('createVerification', { sessionId: sessMain.sessionId }, stu01));

  section('4 狀態邊界：帳號/權限/Token');
  expectFail('最後管理員自我降級', await gas('adminSetRole', { userId: u05.id, role: 'Student' }, adminToken));
  expectFail('管理員停用自己', await gas('adminSetUserDisabled', { userId: u05.id, disabled: true }, adminToken));
  expectFail('管理員刪除自己', await gas('adminDeleteUser', { userId: u05.id }, adminToken));
  expectFail('adminSetRole 不存在使用者', await gas('adminSetRole', { userId: 'nope', role: 'Admin' }, adminToken));
  const roleGarbage = await gas('adminSetRole', { userId: throwId, role: 'SuperAdmin' }, adminToken);
  note('adminSetRole 垃圾角色靜默降為 Student', `ok=${roleGarbage.ok}`);
  expectFail('adminDeleteUser 不存在使用者', await gas('adminDeleteUser', { userId: 'nope' }, adminToken));
  expectFail('adminResetPassword 不存在使用者', await gas('adminResetPassword', { userId: 'nope' }, adminToken));
  // 停用帳號：登入與既有 token
  const disSeat = '2' + Date.now().toString().slice(-8);
  const disUser = expectOk('建立待停用帳號', await gas('adminCreateUser',
    { studentNo: disSeat, studentName: '待停用', password: 'DisablePass123' }, adminToken));
  const disLogin = await gas('login', { studentNo: disSeat, password: 'DisablePass123' });
  expectOk('停用前可登入', disLogin);
  await gas('adminSetUserDisabled', { userId: disUser.user.id, disabled: true }, adminToken);
  expectFail('停用帳號登入', await gas('login', { studentNo: disSeat, password: 'DisablePass123' }));
  expectFail('停用後既有 token 失效', await gas('getMe', {}, disLogin.data.token));
  const topupDisabled = await gas('adminTopUp', { userId: disUser.user.id, amount: 10 }, adminToken);
  note('儲值給停用帳號', `ok=${topupDisabled.ok}`);
  const debtDisabled = await gas('debtCreate', { debtorId: disUser.user.id, amount: 10 }, stu01);
  check('欠費對象為停用帳號（以 id 指定）應被拒', debtDisabled.ok === false, `ok=${debtDisabled.ok}`);
  await gas('adminSetUserDisabled', { userId: disUser.user.id, disabled: false }, adminToken);
  expectOk('重新啟用後可登入', await gas('login', { studentNo: disSeat, password: 'DisablePass123' }));
  // disabled 字串 "false" 型別冒充（對 stu02，測完還原並重新登入）
  await gas('adminSetUserDisabled', { userId: u02.id, disabled: 'false' }, adminToken);
  const stu02After = await gas('getMe', {}, stu02);
  check('adminSetUserDisabled disabled="false" 不應停用帳號', stu02After.ok === true, `ok=${stu02After.ok} code=${stu02After.code}`);
  await gas('adminSetUserDisabled', { userId: u02.id, disabled: false }, adminToken);
  const relogin02 = await gas('login', { studentNo: '02', password: 'Student02pass' });
  if (relogin02.ok) stu02 = relogin02.data.token;
  // 過期 token（SQL 模擬）
  let stu03 = await loginSetup('03', '同學03', 'Student03pass');
  const u03 = (await gas('adminListUsers', {}, adminToken)).data.users.find((u) => u.studentNo === '03');
  execSql(`UPDATE auth_tokens SET expires_at=${Date.now() - 1000} WHERE user_id='${u03.id}';`);
  expectFail('過期 token', await gas('getMe', {}, stu03));
  const relogin03 = await gas('login', { studentNo: '03', password: 'Student03pass' });
  expectOk('過期後重新登入', relogin03);
  stu03 = relogin03.data.token;
  // 登出後 token 重用
  await gas('logout', {}, stu03);
  expectFail('登出後 token 重用', await gas('getMe', {}, stu03));
  // 登入鎖定：04 連續錯誤 5 次
  let stu04 = await loginSetup('04', '同學04', 'Student04pass');
  for (let i = 0; i < 5; i++) await gas('login', { studentNo: '04', password: 'wrongpass' });
  const loginLocked = await gas('login', { studentNo: '04', password: 'Student04pass' });
  check('登入連續錯誤 5 次後正確密碼也被鎖', loginLocked.ok === false && (loginLocked.status === 429 || loginLocked.code === 'LOCKED'),
    `status=${loginLocked.status} code=${loginLocked.code}`);
  execSql(`DELETE FROM login_attempts WHERE key LIKE 'login:04:%';`);
  expectOk('清除登入鎖定後可登入', await gas('login', { studentNo: '04', password: 'Student04pass' }));
  // 首次設定未完成者存取一般 API
  const l06 = await gas('login', { studentNo: '06', password: 'lunch1234' });
  expectOk('未設定帳號以預設密碼登入', l06);
  expectFail('未完成首次設定呼叫 getBootstrap', await gas('getBootstrap', {}, l06.data.token));
  expectFail('未完成首次設定下單', await gas('placeOrder', { sessionId: sessMain.sessionId, selections: [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }] }, l06.data.token));
  expectFail('completeSetup 新密碼等於預設密碼', await gas('completeSetup', { studentName: '同學06', password: 'lunch1234' }, l06.data.token));
  expectFail('completeSetup 姓名超長', await gas('completeSetup', { studentName: HUGE, password: 'Password123' }, l06.data.token));
  // 請假核准/拒絕狀態
  expectFail('核准不存在請假', await gas('adminResolveLeave', { id: 'nope', approve: true }, adminToken));
  const leaveApproveStr = await gas('adminResolveLeave', { id: leave1.id, approve: 'true' }, adminToken);
  note('adminResolveLeave approve 字串 "true"（嚴格 === true 故視為拒絕）', `ok=${leaveApproveStr.ok} approved=${leaveApproveStr.data?.approved}`);
  const delNoReco = await gas('adminDeleteRecommendation', { id: 'no-such-reco' }, adminToken);
  check('刪除不存在推薦應回 NOT_FOUND', delNoReco.ok === false, `ok=${delNoReco.ok}`);
  const delNoChangelog = await gas('adminDeleteChangelog', { id: 'no-such-log' }, adminToken);
  check('刪除不存在更新日誌應回 NOT_FOUND', delNoChangelog.ok === false, `ok=${delNoChangelog.ok}`);
  expectFail('新增更新日誌標題空', await gas('adminAddChangelog', { version: '9.9.9', title: '' }, adminToken));
  expectFail('推薦店名空', await gas('createRecommendation', { storeName: '' }, stu01));
  expectFail('推薦店名超長', await gas('createRecommendation', { storeName: HUGE }, stu01));

  // ---------- 5. 前端靜態審查 ----------
  section('5 前端靜態審查（frontend/app.js）');
  const appJsPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'frontend', 'app.js');
  const appJs = readFileSync(appJsPath, 'utf8');
  const appLines = appJs.split('\n');
  const lineOf = (re) => { const i = appLines.findIndex((l) => re.test(l)); return i >= 0 ? i + 1 : -1; };
  const innerHtmlCount = (appJs.match(/innerHTML/g) || []).length;
  const escCount = (appJs.match(/\besc\(/g) || []).length;
  console.log(`  innerHTML 出現 ${innerHtmlCount} 次，esc() 出現 ${escCount} 次`);
  check('esc() 跳脫 & < > " \'', /replace\(\/&\/g/.test(appJs) && /&lt;/.test(appJs) && /&gt;/.test(appJs) && /&quot;/.test(appJs) && /&#39;/.test(appJs));
  check('meal.remember JSON.parse 有 try/catch', /try\s*\{\s*remember\s*=\s*JSON\.parse\(localStorage\.getItem\('meal\.remember'\)/.test(appJs),
    `line=${lineOf(/meal\.remember/)}`);
  check('meal.token 為純字串儲存（無 JSON.parse，損壞值只會登入失效）', !/JSON\.parse\([^)]*meal\.token/.test(appJs));
  note('state 初始化直接讀 localStorage（隱私模式拋錯會白屏）', `line=${lineOf(/token: localStorage/)}`);
  // 未跳脫的使用者欄位疑點
  const debtorSeatLine = lineOf(/d\.debtorSeat \+/);
  check('欠費列表 debtorSeat 有 esc() 跳脫', debtorSeatLine === -1, `frontend/app.js:${debtorSeatLine} d.debtorSeat 未跳脫（creditorSeat 有 esc）`);
  check('api() fetch 有逾時控制（AbortController/AbortSignal）', /AbortController|AbortSignal/.test(appJs),
    `api 定義 line=${lineOf(/async function api/)}，無逾時則網路掛住時畫面永久等待`);
  check('啟動無法連線畫面有重試按鈕', /無法連線[\s\S]{0,300}(重試|重新整理|button)/.test(appJs),
    `line=${lineOf(/無法連線/)}，僅顯示訊息、無重試入口`);
  check('投票/錢包/行事曆載入失敗有錯誤訊息而非永久「載入中」',
    !/state\.votes = await api\('getVotes'\)\.catch\(\(\) => null\)/.test(appJs),
    `navigate line=${lineOf(/getVotes.*catch/)}，失敗回 null 後 renderVote 永久顯示載入中`);
  const sessionClickLine = lineOf(/await openSession\(sessionBtn\.dataset\.session\)/);
  check('點場次 openSession 失敗有 toast 處理（非 unhandled rejection）',
    sessionClickLine > 0 && /try/.test(appLines[sessionClickLine - 1] || ''),
    `frontend/app.js:${sessionClickLine} await openSession 在 try 之外`);
  const activityCsvLine = lineOf(/logs\.map\(\(l\) => `\$\{new Date\(l\.createdAt\)/);
  check('歷程 CSV 匯出有欄位引號跳脫', !/l\.actorName \|\| ''\}/.test(appJs),
    `frontend/app.js:${activityCsvLine} 手工拼 CSV 未跳脫逗號/換行/公式前綴`);
  note('downloadCsv 有引號跳脫但未處理 =,+,-,@ 公式注入前綴', `line=${lineOf(/function downloadCsv/)}`);
  note('登入 catch 一律顯示座號或密碼不正確（bootstrap 網路失敗亦同，誤導）', `line=${lineOf(/座號或密碼不正確/)}`);
  note('toast 以 textContent 呈現（安全）', `line=${lineOf(/function toast/)}`);

  // ---------- 4b. 清除全部資料後的空狀態 ----------
  section('4b adminResetAllData 後空狀態');
  expectFail('adminResetAllData 未確認', await gas('adminResetAllData', {}, adminToken));
  expectFail('adminResetAllData 確認碼錯誤', await gas('adminResetAllData', { confirm: 'reset-all' }, adminToken));
  const resetAll = await gas('adminResetAllData', { confirm: 'RESET-ALL' }, adminToken);
  expectOk('adminResetAllData 正確確認碼', resetAll);
  expectFail('清除後舊 admin token 失效（auth_tokens 已清）', await gas('getMe', {}, adminToken));
  const reloginAdmin = await gas('login', { studentNo: '05', password: 'AdminPass123' });
  expectOk('清除後管理員可重新登入（帳號保留）', reloginAdmin);
  adminToken = reloginAdmin.data.token;
  // resetAll 會清推播訂閱與 token（硬性門檻下重新登入後須重新訂閱才能寫入）
  await gas('pushSubscribe', { endpoint: `https://push.example.test/exc-admin-after-reset-${Date.now()}`, keys: { p256dh: 'test-p256dh', auth: 'test-auth' } }, adminToken);
  const dashAfterReset = expectOk('清除後 dashboard', await gas('adminGetDashboard', {}, adminToken));
  check('清除後 dashboard 為空', dashAfterReset?.totalOrders === 0 && dashAfterReset?.orders?.length === 0);
  const relogin01 = await gas('login', { studentNo: '01', password: 'Student01pass' });
  const bootAfterReset = expectOk('清除後 getBootstrap', await gas('getBootstrap', {}, relogin01.data.token));
  check('清除後 bootstrap 店家/場次/訂單皆空',
    bootAfterReset?.stores?.length === 0 && bootAfterReset?.sessions?.length === 0 && bootAfterReset?.orders?.length === 0,
    JSON.stringify({ s: bootAfterReset?.stores?.length, se: bootAfterReset?.sessions?.length, o: bootAfterReset?.orders?.length }));
  const catalogAfterReset = expectOk('清除後 adminCatalog', await gas('adminCatalog', {}, adminToken));
  check('清除後 catalog 為空', catalogAfterReset?.stores?.length === 0 && catalogAfterReset?.items?.length === 0);

  // ---------- 5b. DB 約束（migration 0004 FK/CHECK/UNIQUE）----------
  section('5b DB 約束強制執行');
  const sqlFails = (name, sql) => {
    let threw = false;
    try { execSql(sql, join(tmpdir(), 'health-exc/exc-constraint.sql')); } catch { threw = true; }
    check(name, threw, 'SQL 應被約束擋下但成功了');
  };
  const sqlOk = (name, sql) => {
    let ok = true, err = '';
    try { execSql(sql, join(tmpdir(), 'health-exc/exc-constraint.sql')); } catch (e) { ok = false; err = String(e.message || e).slice(0, 160); }
    check(name, ok, err);
  };
  sqlFails('FK 孤兒訂單被擋', `INSERT INTO orders (id,class_id,session_id,user_id,created_at,updated_at) VALUES ('exc-orphan','demo','no-session','no-user',0,0);`);
  sqlFails('FK 不存在班級被擋', `INSERT INTO holidays (id,class_id,holiday_date,created_at) VALUES ('exc-hol','no-class','2026-01-01',0);`);
  sqlFails('CHECK 錢包負餘額被擋', `UPDATE users SET wallet_balance_cents=-1 WHERE student_no='01';`);
  sqlFails('CHECK 交易金額 0 被擋', `INSERT INTO transactions (id,class_id,user_id,amount_cents,kind,created_at) VALUES ('exc-tx0','demo',(SELECT id FROM users WHERE student_no='01'),0,'Manual',0);`);
  sqlFails('CHECK 交易 kind 列舉被擋', `INSERT INTO transactions (id,class_id,user_id,amount_cents,kind,created_at) VALUES ('exc-txk','demo',(SELECT id FROM users WHERE student_no='01'),100,'Bogus',0);`);
  sqlFails('CHECK 布林非 0/1 被擋', `UPDATE users SET is_disabled=2 WHERE student_no='01';`);
  sqlFails('RESTRICT 刪班級被擋', `DELETE FROM classes WHERE class_id='demo';`);
  // 跨班級參照：另建一班與其學生，demo 班訂單指向該學生應被複合 FK 擋下
  sqlOk('建立第二班測試資料', `
INSERT INTO classes (id,class_id,name,created_at,updated_at) VALUES ('exc-class-id','exc-class','測試班',0,0);
INSERT INTO users (id,class_id,student_no,seat_no,student_name,role,created_at,updated_at) VALUES ('exc-user-x','exc-class','01','01','跨班生','Student',0,0);
INSERT INTO stores (id,class_id,name,created_at,updated_at) VALUES ('exc-store','demo','約束店',0,0);
INSERT INTO sessions (id,class_id,store_id,order_date,cutoff_at,cutoff_iso,week_label,created_at,updated_at) VALUES ('exc-session','demo','exc-store','2026-01-01',1,'2026-01-01T00:00:00.000Z','2026-W1',0,0);`);
  sqlFails('複合 FK 跨班級訂單被擋', `INSERT INTO orders (id,class_id,session_id,user_id,created_at,updated_at) VALUES ('exc-xorder','demo','exc-session','exc-user-x',0,0);`);
  sqlFails('RESTRICT 刪有場次的店家被擋', `DELETE FROM stores WHERE id='exc-store';`);
  // CASCADE：刪跨班學生，其 token 應連帶刪除
  sqlOk('CASCADE 前置 token', `INSERT INTO auth_tokens (id,class_id,user_id,token_hash,expires_at,created_at) VALUES ('exc-token','exc-class','exc-user-x','exc-hash',9999999999999,0);`);
  sqlOk('CASCADE 刪學生連帶 token', `DELETE FROM users WHERE id='exc-user-x';`);
  {
    let tokenLeft = true;
    try { execSql(`INSERT INTO auth_tokens (id,class_id,user_id,token_hash,expires_at,created_at) VALUES ('exc-token2','exc-class','exc-user-x','exc-hash',9999999999999,0);`, join(tmpdir(), 'health-exc/exc-constraint.sql')); } catch { tokenLeft = false; }
    check('CASCADE 後 token 已不存在（同 hash 可重用需先過 FK，孤兒被擋）', tokenLeft === false);
  }
  sqlOk('清理約束測試資料', `
DELETE FROM sessions WHERE id='exc-session';
DELETE FROM stores WHERE id='exc-store';
DELETE FROM classes WHERE class_id='exc-class';`);
  // 還原驗證對齊約束：含負交易金額（錢包扣款）的備份 dryRun 不應被整批拒絕
  // （外部 SQL 直接寫入 persist DB 後，dev server 首個請求可能連線中斷，先 warmup）
  for (let i = 0; i < 5; i++) { try { const h = await fetch(`${BASE}/api/health`, { headers: { Connection: 'close' } }); if (h.ok) break; } catch { /* retry */ } }
  const restoreDry = await gas('adminRestoreBackup', {
    dryRun: true,
    tables: { transactions: [{ id: 'exc-restore-tx', class_id: 'demo', user_id: 'u', amount_cents: -5000, kind: 'Wallet', created_at: 0 }] },
  }, adminToken);
  expectOk('還原 dryRun 接受負交易金額', restoreDry);
  expectFail('還原 dryRun 拒絕 0 交易金額', await gas('adminRestoreBackup', {
    dryRun: true,
    tables: { transactions: [{ id: 'exc-restore-tx0', class_id: 'demo', user_id: 'u', amount_cents: 0, kind: 'Wallet', created_at: 0 }] },
  }, adminToken));

  // ---------- 6. 錯誤回應格式統計 ----------
  section('6 錯誤回應格式一致性統計');
  console.log(`  HTTP status 分布：${JSON.stringify(statusCounts)}`);
  console.log(`  body 結構分布：${JSON.stringify(shapeCounts)}`);
  console.log(`  5xx 共 ${fivexx.length} 筆${fivexx.length ? '：\n    - ' + fivexx.join('\n    - ') : ''}`);
  console.log(`  敏感洩漏疑似 ${leaks.length} 筆${leaks.length ? '：\n    - ' + leaks.join('\n    - ') : ''}`);
  console.log(`  錯誤回應缺 code 共 ${errorNoCode.length} 筆${errorNoCode.length ? '：' + [...new Set(errorNoCode)].join('、') : ''}`);
  check('全程無 5xx', fivexx.length === 0, fivexx.join(' | '));
  check('全程無敏感洩漏（password_hash/salt/SQL/stack）', leaks.length === 0, leaks.join(' | '));
  check('所有錯誤回應皆含 code（格式一致）', errorNoCode.length === 0, [...new Set(errorNoCode)].join('、'));
  check('所有回應皆為結構化 JSON（ok 欄位）', !shapeCounts['non-json'] && !shapeCounts['json-no-ok'],
    JSON.stringify(shapeCounts));

  console.log(`\n== 結果：${pass} 通過，${fail} 失敗，${notes.length} 項觀察 ==`);
  if (failures.length) console.log('失敗項目：\n- ' + failures.join('\n- '));
  if (notes.length) console.log('觀察項目：\n- ' + notes.join('\n- '));
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error('測試腳本異常：', e); process.exit(2); });
