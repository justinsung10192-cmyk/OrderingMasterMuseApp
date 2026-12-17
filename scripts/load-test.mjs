// 壓力測試：對本地 wrangler dev（http://localhost:8787）＋本地 D1 做併發測試。
// 用法：先跑 migrate + seed + wrangler dev，再執行 node scripts/load-test.mjs
// 測試重點：
//  1. 同時下單（同一學生 20 次併發下同一場次）：只應成功 1 次，其餘 DUPLICATE/CONFLICT，
//     錢包只扣一次，不可重複扣款或超扣。
//  2. 同時結帳（同一學生多筆訂單併發 adminSettleCash）：最終狀態一致，錢包不為負。
//  3. 讀取延遲：getBootstrap / getSession / adminGetDashboard 各 50 次，記錄中位數／p95。
// 全部在本機，不碰正式資料。
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.API_BASE || 'http://localhost:8787';
const DEFAULT_HASH = 'ebcc41fc7a43d42d6b6b61b1817574e0ec01880db44ae9a58c926b883d03e537';
const DEFAULT_SALT = '3f9c2e7a1b5d8f0e6a4c2b8d9e7f1a3c';
const TS = Date.now().toString(36);

async function gas(action, data = {}, token = '') {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api/gas`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ action, data, token }) });
  const j = await res.json().catch(() => ({}));
  return { ms: Date.now() - t0, status: res.status, ...j };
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
function percentile(arr, p) {
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];
}
function resetTestData() {
  const sql = `
UPDATE users SET password_hash='${DEFAULT_HASH}', salt='${DEFAULT_SALT}', must_change_password=1, wallet_balance_cents=0, is_disabled=0, role=CASE WHEN student_no='05' THEN 'Admin' ELSE 'Student' END, is_officer=0, temp_admin_authorized=0 WHERE class_id='demo' AND student_no IN ('01','05');
DELETE FROM verification_records WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','05'));
DELETE FROM votes WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','05'));
DELETE FROM transactions WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','05'));
DELETE FROM orders WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','05'));
DELETE FROM transactions WHERE order_id IN (SELECT id FROM orders WHERE session_id IN (SELECT id FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3')));
DELETE FROM verification_records WHERE session_id IN (SELECT id FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3'));
DELETE FROM orders WHERE session_id IN (SELECT id FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3'));
DELETE FROM votes WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM recurring_menu WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM menu_items WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM stores WHERE class_id='demo' AND id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
`;
  const resetFile = join(tmpdir(), 'ordering-load-reset.sql');
  writeFileSync(resetFile, sql);
  execSync(`npx wrangler d1 execute ordering-master-db --local --file ${resetFile}`, { stdio: 'pipe' });
}

async function main() {
  console.log('== 訂餐系統 v1 壓力測試（本機）==');
  const health = await fetch(`${BASE}/api/health`, { headers: { Connection: 'close' } }).then((r) => r.json()).catch(() => null);
  if (!health?.ok) { console.log('Worker 未啟動：請先跑 npx wrangler dev。'); process.exit(2); }
  resetTestData();

  const admin = await gas('login', { studentNo: '05', password: 'lunch1234' });
  if (!admin.ok) { console.log('管理員登入失敗', JSON.stringify(admin)); process.exit(2); }
  const adminSetup = await gas('completeSetup', { studentName: '管理員', password: 'AdminPass123' }, admin.data.token);
  const adminToken = adminSetup.data.token;
  const stu = await gas('login', { studentNo: '01', password: 'lunch1234' });
  const stuSetup = await gas('completeSetup', { studentName: '同學01', password: 'Student01pass' }, stu.data.token);
  const stuToken = stuSetup.data.token;
  for (const [tk, nm] of [[adminToken, 'admin'], [stuToken, 'stu01']]) await gas('pushSubscribe', { endpoint: `https://push.example.test/load-${nm}-${TS}`, keys: { p256dh: 'test-p256dh', auth: 'test-auth' } }, tk);

  const store = await gas('adminSaveStore', { name: `L-壓測店-${TS}` }, adminToken);
  const item = await gas('adminSaveMenuItem', { storeId: store.data.storeId, name: '壓測蛋餅', price: 50 }, adminToken);
  const today = taipeiToday(0);
  const sess = await gas('adminSaveSession', { storeId: store.data.storeId, orderDate: today, cutoffTime: '23:59' }, adminToken);
  const weekLabel = weekLabelOf(today);
  await gas('adminPublishWeek', { weekLabel }, adminToken);
  // 儲值 $1000，讓錢包足以支付多次測試訂單
  const users = await gas('adminListUsers', {}, adminToken);
  const u01 = users.data.users.find((u) => u.studentNo === '01');
  await gas('adminTopUp', { userId: u01.id, amount: 1000 }, adminToken);

  console.log('-- 併發下單：同一學生同時下 20 次同一場次 --');
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    gas('placeOrder', { sessionId: sess.data.sessionId, selections: [{ itemId: item.data.itemId, quantity: 1, optionIndexes: [] }] }, stuToken)));
  const okCount = results.filter((r) => r.ok).length;
  const dupCount = results.filter((r) => !r.ok && (r.code === 'DUPLICATE' || r.code === 'CONFLICT')).length;
  const otherFail = results.filter((r) => !r.ok && r.code !== 'DUPLICATE' && r.code !== 'CONFLICT');
  console.log(`成功 ${okCount} 次，DUPLICATE/CONFLICT ${dupCount} 次，其他失敗 ${otherFail.length} 次`);
  console.log(`併發下單結果：${okCount === 1 && otherFail.length === 0 ? 'PASS（只成功 1 次）' : 'FAIL'}`);
  // 驗證錢包只扣一次：$1000 - $50 = $950
  const me = await gas('getMe', {}, stuToken);
  const wallet = me.data.user.walletBalance;
  console.log(`錢包餘額：$${wallet}（預期 $950）→ ${Math.abs(wallet - 950) < 0.01 ? 'PASS' : 'FAIL（重複扣款或超扣！）'}`);
  // 驗證只有一筆訂單
  const boot = await gas('getBootstrap', {}, stuToken);
  const myOrders = (boot.data.orders || []).filter((o) => o.sessionId === sess.data.sessionId);
  console.log(`該場次訂單數：${myOrders.length}（預期 1）→ ${myOrders.length === 1 ? 'PASS' : 'FAIL'}`);

  console.log('-- 併發結帳：同一筆訂單同時結帳 10 次 --');
  const orderId = myOrders[0].orderId;
  // 先讓訂單有現金欠費：取消（退款 $50 回錢包）後重下（不用錢包，現金欠 $50）
  await gas('deleteOrder', { sessionId: sess.data.sessionId }, stuToken);
  const reOrder = await gas('placeOrder', { sessionId: sess.data.sessionId, selections: [{ itemId: item.data.itemId, quantity: 1, optionIndexes: [] }], useWallet: false }, stuToken);
  const orderId2 = reOrder.data.orderId;
  const settleResults = await Promise.all(Array.from({ length: 10 }, () =>
    gas('adminSettleCash', { userId: u01.id, orderIds: [orderId2] }, adminToken)));
  const settleOk = settleResults.filter((r) => r.ok).length;
  const settleConflict = settleResults.filter((r) => !r.ok && (r.code === 'CONFLICT' || r.code === 'INVALID_INPUT')).length;
  const me2 = await gas('getMe', {}, stuToken);
  const wallet2 = me2.data.user.walletBalance;
  const boot3 = await gas('getBootstrap', {}, stuToken);
  const settledOrder = (boot3.data.orders || []).find((o) => o.orderId === orderId2);
  console.log(`結帳成功回應 ${settleOk} 次，CONFLICT/INVALID_INPUT ${settleConflict} 次；訂單狀態 ${settledOrder?.paymentStatus}；錢包 $${wallet2}（預期 $950，只扣一次）`);
  console.log(`併發結帳結果：${settleOk === 1 && settledOrder?.paymentStatus?.startsWith('Paid') && Math.abs(wallet2 - 950) < 0.01 ? 'PASS（只結一次、只扣一次）' : 'FAIL'}`);

  console.log('-- 讀取延遲（各 50 次）--');
  async function bench(name, action, data, token) {
    const times = [];
    let fails = 0;
    for (let i = 0; i < 50; i++) { const r = await gas(action, data, token); times.push(r.ms); if (!r.ok) { fails++; console.log(`  ${name} 第 ${i} 次失敗`, JSON.stringify(r).slice(0, 120)); } }
    const med = percentile(times, 50), p95 = percentile(times, 95), max = Math.max(...times);
    console.log(`  ${name}：中位數 ${med}ms，p95 ${p95}ms，最大 ${max}ms，失敗 ${fails} 次`);
    return { med, p95, max };
  }
  await bench('getBootstrap', 'getBootstrap', {}, stuToken);
  await bench('getSession', 'getSession', { sessionId: sess.data.sessionId }, stuToken);
  await bench('adminGetDashboard', 'adminGetDashboard', {}, adminToken);
  console.log('\n== 壓力測試完成 ==');
}
main().catch((e) => { console.error('測試腳本異常：', e); process.exit(2); });
