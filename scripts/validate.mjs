// 功能測試（E2E）：對照舊系統功能清單逐項走通核心流程，全部在本機／本地 D1。
// 前置：wrangler dev 須先跑在 http://localhost:8787，且本地 D1 已 migrate + seed。
//   npx wrangler d1 migrations apply ordering-master-db --local
//   node scripts/seed.mjs --out seed.sql && npx wrangler d1 execute ordering-master-db --local --file seed.sql
//   npx wrangler dev
// 用法：node scripts/validate.mjs
// 本腳本會先以 wrangler d1 execute 重設測試帳號（01/02/05）為預設密碼並清除測試資料，
// 只動本地 D1，不碰正式資料、不推 GitHub、不部署。
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.API_BASE || 'http://localhost:8787';
const DEFAULT_HASH = 'ebcc41fc7a43d42d6b6b61b1817574e0ec01880db44ae9a58c926b883d03e537';
const DEFAULT_SALT = '3f9c2e7a1b5d8f0e6a4c2b8d9e7f1a3c';
const TS = Date.now().toString(36);

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name} ${extra}`); }
}
async function gas(action, data = {}, token = '') {
  const res = await fetch(`${BASE}/api/gas`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ action, data, token }) });
  const j = await res.json().catch(() => ({}));
  return { status: res.status, ...j };
}
async function must(action, data, token, name) {
  const r = await gas(action, data, token);
  check(name || action, r.ok === true, JSON.stringify(r).slice(0, 200));
  return r.data;
}
async function mustFail(action, data, token, name, code) {
  const r = await gas(action, data, token);
  check(name || `${action} 應失敗`, r.ok === false && (!code || r.code === code || r.error?.includes(code)), JSON.stringify(r).slice(0, 200));
  return r;
}
function taipeiToday(offsetDays = 0) {
  const now = Date.now() + 8 * 3600 * 1000;
  const d = new Date(now + offsetDays * 86400 * 1000);
  return d.toISOString().slice(0, 10);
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
function taipeiHourOf(iso) {
  return new Date(new Date(iso).getTime() + 8 * 3600 * 1000).getUTCHours();
}

function resetTestData() {
  const sql = `
UPDATE users SET password_hash='${DEFAULT_HASH}', salt='${DEFAULT_SALT}', must_change_password=1, wallet_balance_cents=0, is_disabled=0, role=CASE WHEN student_no='05' THEN 'Admin' ELSE 'Student' END, is_officer=0, temp_admin_authorized=0 WHERE class_id='demo' AND student_no IN ('01','02','05');
UPDATE users SET wallet_balance_cents=0 WHERE class_id='demo';
DELETE FROM login_attempts WHERE key LIKE 'pin:%';
DELETE FROM login_attempts;
DELETE FROM push_subscriptions WHERE user_id IN (SELECT id FROM users WHERE student_no IN ('01','02','05'));
DELETE FROM verification_records WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','02','05'));
DELETE FROM votes WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','02','05'));
DELETE FROM transactions WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','02','05'));
DELETE FROM orders WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','02','05'));
DELETE FROM transactions WHERE order_id IN (SELECT id FROM orders WHERE session_id IN (SELECT id FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3')));
DELETE FROM verification_records WHERE session_id IN (SELECT id FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3'));
DELETE FROM orders WHERE session_id IN (SELECT id FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3'));
DELETE FROM votes WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM recurring_menu WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM sessions WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM menu_items WHERE class_id='demo' AND store_id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM stores WHERE class_id='demo' AND id NOT IN ('seed-store-1','seed-store-2','seed-store-3');
DELETE FROM calendar_events WHERE class_id='demo' AND title LIKE 'T-%';
DELETE FROM leave_requests WHERE class_id='demo' AND user_id IN (SELECT id FROM users WHERE student_no IN ('01','02','05'));
DELETE FROM custom_debts WHERE class_id='demo' AND (creditor_id IN (SELECT id FROM users WHERE student_no IN ('01','02','05')) OR debtor_id IN (SELECT id FROM users WHERE student_no IN ('01','02','05')));
`;
  const resetFile = join(tmpdir(), 'ordering-validate-reset.sql');
  writeFileSync(resetFile, sql);
  execSync(`npx wrangler d1 execute ordering-master-db --local --file ${resetFile}`, { stdio: 'pipe' });
}

async function main() {
  console.log('== 訂餐系統 v1 功能測試 ==');
  console.log(`API: ${BASE}（本機 wrangler dev + 本地 D1）`);
  const health = await fetch(`${BASE}/api/health`, { headers: { Connection: 'close' } }).then((r) => r.json()).catch(() => null);
  check('health 端點', health?.ok === true, JSON.stringify(health));
  if (!health?.ok) { console.log('Worker 未啟動：請先跑 npx wrangler dev。'); process.exit(2); }
  console.log('-- 重設測試資料（本地 D1）--');
  resetTestData();

  console.log('-- 登入／預設密碼／首次設定 --');
  const cfg = await must('getPublicConfig', {}, '', 'getPublicConfig（defaultPasswordHint=true）');
  check('defaultPasswordHint 為 true', cfg?.defaultPasswordHint === true);
  await mustFail('login', { studentNo: '01', password: 'wrongpass' }, '', '錯誤密碼登入失敗');
  const l05 = await must('login', { studentNo: '05', password: 'lunch1234' }, '', '管理員以預設密碼 lunch1234 登入');
  check('首次登入 mustChangePassword=true', l05?.user?.mustChangePassword === true);
  let adminToken = l05.token;
  // 新密碼不可等於預設密碼（舊系統規則）
  await mustFail('completeSetup', { studentName: '管理員', password: 'lunch1234' }, adminToken, '首次設定拒絕與預設密碼相同的新密碼');
  const setup05 = await must('completeSetup', { studentName: '管理員', password: 'AdminPass123' }, adminToken, '管理員首次設定姓名＋新密碼');
  adminToken = setup05.token;
  check('完成設定後 mustChangePassword=false', setup05?.user?.mustChangePassword === false);
  const l01 = await must('login', { studentNo: '01', password: 'lunch1234' }, '', '學生 01 以預設密碼登入');
  const setup01 = await must('completeSetup', { studentName: '同學01', password: 'Student01pass' }, l01.token, '學生 01 首次設定');
  let stu01 = setup01.token;
  const l02 = await must('login', { studentNo: '02', password: 'lunch1234' }, '', '學生 02 以預設密碼登入');
  const setup02 = await must('completeSetup', { studentName: '同學02', password: 'Student02pass' }, l02.token, '學生 02 首次設定');
  const stu02 = setup02.token;
  const me = await must('getMe', {}, stu01, 'getMe');
  check('getMe 回傳正確帳號', me?.user?.studentNo === '01');
  await mustFail('completeSetup', { studentName: 'X', password: 'Xxxxxxxx1' }, stu01, '已完成設定者再次 completeSetup 被拒');

  console.log('-- 硬性門檻：未開啟通知不得寫入 --');
  await mustFail('castVote', { storeId: 'seed-store-1' }, stu01, '未訂閱推播投票被拒（PUSH_REQUIRED）', 'PUSH_REQUIRED');
  await mustFail('adminTopUp', { userId: 'x', amount: 1 }, adminToken, '未訂閱推播管理寫入被拒（PUSH_REQUIRED）', 'PUSH_REQUIRED');
  for (const [tk, nm] of [[adminToken, 'admin'], [stu01, 'stu01'], [stu02, 'stu02']]) {
    await must('pushSubscribe', { endpoint: `https://push.example.test/${nm}-${TS}`, keys: { p256dh: 'test-p256dh', auth: 'test-auth' } }, tk, `測試帳號訂閱推播（${nm}）`);
  }
  await must('pushSubscribe', { endpoint: `https://push.example.test/stu01-${TS}`, keys: { p256dh: 'test-p256dh-2', auth: 'test-auth-2' } }, stu01, 'pushSubscribe 同 endpoint 重複同步冪等（不報錯）');
  console.log('-- 全班錢包總餘額 --');
  const usersZero = await must('adminListUsers', {}, adminToken, '清零後管理員列出帳號（含總餘額）');
  check('清零後全班總餘額為 0', usersZero?.totalWalletBalanceCents === 0 && usersZero?.totalWalletBalance === 0 && usersZero?.nonzeroWalletCount === 0, JSON.stringify({ t: usersZero?.totalWalletBalance, c: usersZero?.totalWalletBalanceCents }));
  const dashZero = await must('adminGetDashboard', {}, adminToken, '清零後管理員總覽（含總餘額）');
  check('總覽總餘額為 0 且帳號數正確', dashZero?.totalWalletBalanceCents === 0 && dashZero?.walletAccountCount === (usersZero?.users || []).length);
  await mustFail('adminListUsers', {}, stu01, '學生不可取得全班總餘額（帳號列表被拒）', 'FORBIDDEN');

  console.log('-- 菜單／場次排程 --');
  const storeA = await must('adminSaveStore', { name: `T-測試店A-${TS}` }, adminToken, '管理員新增店家 A');
  const storeB = await must('adminSaveStore', { name: `T-測試店B-${TS}` }, adminToken, '管理員新增店家 B');
  const storeC = await must('adminSaveStore', { name: `T-測試店C-${TS}` }, adminToken, '管理員新增店家 C');
  const item1 = await must('adminSaveMenuItem', { storeId: storeA.storeId, name: '測試蛋餅', price: 35, options: [{ name: '加起司', price: 10 }] }, adminToken, '新增品項（扁平 options）');
  const item2 = await must('adminSaveMenuItem', { storeId: storeA.storeId, name: '測試奶茶', price: 30, options: [{ name: '無糖', price: 0, required: true, group: '甜度' }, { name: '半糖', price: 0, required: true, group: '甜度' }] }, adminToken, '新增品項（含必選群組）');
  const today = taipeiToday(0);
  const sess = await must('adminSaveSession', { storeId: storeA.storeId, orderDate: today, cutoffTime: '23:59' }, adminToken, '新增今日場次（截止 23:59）');
  const weekLabel = weekLabelOf(today);
  const sched = await must('adminGetWeekSchedule', { weekLabel }, adminToken, '取得本週排程');
  check('排程回傳本週週別', sched?.weekLabel === weekLabel);
  const pub = await must('adminPublishWeek', { weekLabel }, adminToken, '公布本週');
  check('公布本週至少開放 1 場', (pub?.published || 0) >= 1);
  const sessDetail = await must('getSession', { sessionId: sess.sessionId }, stu01, '學生查看場次');
  check('場次菜單含 2 品項', (sessDetail?.menuItems || []).length === 2);
  check('場次已開放', sessDetail?.isOpen === true);

  console.log('-- 訂餐／改單／取消／冪等 --');
  const order1 = await must('placeOrder', { sessionId: sess.sessionId, selections: [{ itemId: item1.itemId, quantity: 2, optionIndexes: [0] }] }, stu01, '下單：2 份蛋餅＋起司（35+10）×2 = $90');
  check('訂單總額計算正確（錢包 0，現金欠 $90）', order1?.paymentStatus === 'UnpaidCash');
  await mustFail('placeOrder', { sessionId: sess.sessionId, selections: [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }] }, stu01, '重複下單同一場次被拒', 'DUPLICATE');
  // 必選群組未選 → 應失敗
  const sess2 = await must('adminSaveSession', { storeId: storeA.storeId, orderDate: today, cutoffTime: '23:59', allowDuplicate: true }, adminToken, '新增第二場次（同店同日，用於必選群組測試）');
  await must('adminPublishWeek', { weekLabel }, adminToken, '再次公布本週');
  await mustFail('placeOrder', { sessionId: sess2.sessionId, selections: [{ itemId: item2.itemId, quantity: 1, optionIndexes: [] }] }, stu01, '必選群組未擇一被拒');
  const order2 = await must('placeOrder', { sessionId: sess2.sessionId, selections: [{ itemId: item2.itemId, quantity: 1, optionIndexes: [0] }], idempotencyKey: `idem-${TS}` }, stu01, '下單奶茶（必選無糖）＋冪等鍵');
  const order2b = await must('placeOrder', { sessionId: sess2.sessionId, selections: [{ itemId: item2.itemId, quantity: 1, optionIndexes: [0] }], idempotencyKey: `idem-${TS}` }, stu01, '同一冪等鍵重送回傳同一訂單');
  check('冪等重送 orderId 相同', order2?.orderId === order2b?.orderId);
  // A 學生的訂單，B 學生改不到（updateOrder 找無自己的訂單）
  await mustFail('updateOrder', { sessionId: sess.sessionId, selections: [{ itemId: item1.itemId, quantity: 1, optionIndexes: [] }] }, stu02, 'B 學生改 A 學生訂單被拒');
  const upd = await must('updateOrder', { sessionId: sess.sessionId, selections: [{ itemId: item1.itemId, quantity: 1, optionIndexes: [0] }] }, stu01, '改單：改為 1 份（$45）');
  check('改單後仍為現金欠費', upd?.paymentStatus === 'UnpaidCash');

  console.log('-- 錢包：儲值／結帳／退款 --');
  const users = await must('adminListUsers', {}, adminToken, '管理員列出帳號');
  const u01 = users.users.find((u) => u.studentNo === '01');
  const topup = await must('adminTopUp', { userId: u01.id, amount: 100 }, adminToken, '儲值 $100（抵欠單 $45+$30，剩餘入錢包）');
  check('儲值後錢包 = 100-75 = $25', Math.abs((topup?.walletBalance || 0) - 25) < 0.01, JSON.stringify(topup));
  // 新場次下單：錢包 $25 先抵
  const sess3 = await must('adminSaveSession', { storeId: storeB.storeId, orderDate: today, cutoffTime: '23:59' }, adminToken, '新增第三場次（店 B）');
  await must('adminPublishWeek', { weekLabel }, adminToken, '公布本週（含第三場次）');
  const itemB = await must('adminSaveMenuItem', { storeId: storeB.storeId, name: '測試鍋貼', price: 60 }, adminToken, '店 B 新增品項 $60');
  const order3 = await must('placeOrder', { sessionId: sess3.sessionId, selections: [{ itemId: itemB.itemId, quantity: 1, optionIndexes: [] }] }, stu01, '下單 $60（錢包抵 $25，現金欠 $35）');
  check('錢包抵扣後餘額為 $0', Math.abs((order3?.walletBalance ?? -1) - 0) < 0.01, JSON.stringify(order3));
  // 取消訂單 → 退款：錢包 $25 應退回
  await must('deleteOrder', { sessionId: sess3.sessionId }, stu01, '取消訂單（退款）');
  const wh = await must('getWalletHistory', {}, stu01, '查詢錢包歷史');
  check('取消後錢包回到 $25', Math.abs(((wh?.user?.walletBalance) ?? -1) - 25) < 0.01, JSON.stringify(wh?.user));
  // 現金結清：第一筆訂單已被儲值抵掉，改下新單（錢包 $25 抵、現金欠 $35）再結清
  const order4 = await must('placeOrder', { sessionId: sess3.sessionId, selections: [{ itemId: itemB.itemId, quantity: 1, optionIndexes: [] }] }, stu01, '再下單 $60（錢包抵 $25，現金欠 $35）');
  check('新單為部分繳費（現金欠 $35）', order4?.paymentStatus === 'PartiallyPaid', JSON.stringify(order4));
  const settlePreview = await must('adminPreviewSettleWeek', { weekLabel }, adminToken, '週結算預覽（不寫入）');
  check('週結算預覽含待結算筆數與金額', settlePreview?.unpaidOrders >= 1 && settlePreview?.outstandingCents >= 3500 && settlePreview?.dates?.length === 7, JSON.stringify(settlePreview));
  await mustFail('adminSettleWeek', { weekLabel }, adminToken, '週結算未確認被拒（防誤按）', 'SETTLE_CONFIRM_REQUIRED');
  await mustFail('adminSettleWeek', { weekLabel, confirm: true, expectedOrders: settlePreview.unpaidOrders, expectedCents: settlePreview.outstandingCents + 100 }, adminToken, '週結算預覽金額變動被拒', 'SETTLE_CONFIRM_REQUIRED');
  const settled = await must('adminSettleCash', { userId: u01.id, orderIds: [order4.orderId] }, adminToken, '管理員現金結清新單');
  check('結清金額 $35', Math.abs((settled?.settled || 0) - 35) < 0.01, JSON.stringify(settled));

  console.log('-- 一鍵繳清全部費用 --');
  const itemC = await must('adminSaveMenuItem', { storeId: storeC.storeId, name: '測試便當', price: 50 }, adminToken, '店 C 新增品項 $50');
  const sessC = await must('adminSaveSession', { storeId: storeC.storeId, orderDate: today, cutoffTime: '23:59' }, adminToken, '新增店 C 今日場次');
  const sessB2 = await must('adminSaveSession', { storeId: storeB.storeId, orderDate: today, cutoffTime: '23:59', allowDuplicate: true }, adminToken, '新增店 B 第二場次');
  await must('adminPublishWeek', { weekLabel }, adminToken, '公布本週（含繳清測試場次）');
  await must('adminTopUp', { userId: u01.id, amount: 20 }, adminToken, '繳清測試：01 儲值 $20');
  const orderSA1 = await must('placeOrder', { sessionId: sessC.sessionId, selections: [{ itemId: itemC.itemId, quantity: 1, optionIndexes: [] }] }, stu01, '繳清測試下單 $50（錢包抵 $20，欠 $30）');
  check('繳清測試單1部分繳費', orderSA1?.paymentStatus === 'PartiallyPaid', JSON.stringify(orderSA1));
  const orderSA2 = await must('placeOrder', { sessionId: sessB2.sessionId, selections: [{ itemId: itemB.itemId, quantity: 1, optionIndexes: [] }] }, stu01, '繳清測試下單 $60（全欠）');
  // 部分繳費一筆：欠款變 $30 + ($60-$20) = $70
  await must('adminPartialPay', { userId: u01.id, orderId: orderSA2.orderId, amount: 20 }, adminToken, '繳清測試：單2部分繳費 $20');
  await must('adminManualBalance', { userId: u01.id, amount: 15 }, adminToken, '繳清測試：錢包手動加 $15（不抵欠）');
  const saPreview = await must('adminPreviewSettleAll', { userId: u01.id }, adminToken, '繳清全部預覽');
  check('預覽 2 筆欠 $70、錢包抵 $15、應收現金 $55', saPreview?.unpaidOrders === 2 && saPreview?.outstandingCents === 7000 && saPreview?.walletUsedCents === 1500 && saPreview?.cashDueCents === 5500, JSON.stringify(saPreview));
  await mustFail('adminPreviewSettleAll', { userId: u01.id }, stu01, '學生不可預覽繳清全部', 'FORBIDDEN');
  await mustFail('adminSettleAll', { userId: u01.id }, adminToken, '繳清全部未確認被拒', 'SETTLE_ALL_CONFIRM_REQUIRED');
  await mustFail('adminSettleAll', { userId: u01.id, confirm: true, expectedOrders: saPreview.unpaidOrders, expectedCents: saPreview.outstandingCents + 100, expectedWalletCents: saPreview.walletBalanceCents }, adminToken, '繳清全部金額變動被拒', 'SETTLE_ALL_CONFIRM_REQUIRED');
  await mustFail('adminSettleAll', { userId: u01.id, confirm: true, expectedOrders: saPreview.unpaidOrders, expectedCents: saPreview.outstandingCents, expectedWalletCents: saPreview.walletBalanceCents + 100 }, adminToken, '繳清全部錢包變動被拒', 'SETTLE_ALL_CONFIRM_REQUIRED');
  await mustFail('adminSettleAll', { userId: u01.id, confirm: true, expectedOrders: saPreview.unpaidOrders, expectedCents: saPreview.outstandingCents, expectedWalletCents: saPreview.walletBalanceCents }, stu01, '學生不可繳清全部', 'FORBIDDEN');
  const saDone = await must('adminSettleAll', { userId: u01.id, confirm: true, expectedOrders: saPreview.unpaidOrders, expectedCents: saPreview.outstandingCents, expectedWalletCents: saPreview.walletBalanceCents }, adminToken, '一鍵繳清全部費用');
  check('繳清 2 筆 $70（錢包抵 $15、收現金 $55、剩餘欠費 0）', saDone?.settledOrders === 2 && saDone?.settledCents === 7000 && saDone?.walletUsedCents === 1500 && saDone?.cashCollectedCents === 5500 && saDone?.remainingDebtCents === 0, JSON.stringify(saDone));
  const saResolved = await must('adminResolveSeat', { seatNo: '01' }, adminToken, '繳清後核銷查詢');
  check('繳清後總欠費 0、錢包 0', saResolved?.totalDebtCents === 0 && saResolved?.walletBalanceCents === 0, JSON.stringify({ d: saResolved?.totalDebt, w: saResolved?.walletBalance }));
  const saPreview0 = await must('adminPreviewSettleAll', { userId: u01.id }, adminToken, '無欠費預覽');
  check('無欠費預覽 0 筆 $0', saPreview0?.unpaidOrders === 0 && saPreview0?.outstandingCents === 0);
  await mustFail('adminSettleAll', { userId: u01.id, confirm: true, expectedOrders: 0, expectedCents: 0, expectedWalletCents: 0 }, adminToken, '無欠費繳清被拒', 'NOT_FOUND');
  // 錢包足夠全抵：02 下單 $60、錢包手動加 $80 → 應收現金 $0，結清後錢包剩 $20 再手動扣回 0（不影響後續總餘額測試）
  const u02pre = (await must('adminListUsers', {}, adminToken, '繳清測試列帳號')).users.find((u) => u.studentNo === '02');
  await must('placeOrder', { sessionId: sessB2.sessionId, selections: [{ itemId: itemB.itemId, quantity: 1, optionIndexes: [] }] }, stu02, '繳清測試：02 下單 $60');
  await must('adminManualBalance', { userId: u02pre.id, amount: 80 }, adminToken, '繳清測試：02 錢包加 $80');
  const sa2Preview = await must('adminPreviewSettleAll', { userId: u02pre.id }, adminToken, '錢包足夠預覽');
  check('錢包足夠：應收現金 $0', sa2Preview?.outstandingCents === 6000 && sa2Preview?.walletUsedCents === 6000 && sa2Preview?.cashDueCents === 0, JSON.stringify(sa2Preview));
  const sa2Done = await must('adminSettleAll', { userId: u02pre.id, confirm: true, expectedOrders: sa2Preview.unpaidOrders, expectedCents: sa2Preview.outstandingCents, expectedWalletCents: sa2Preview.walletBalanceCents }, adminToken, '錢包全抵繳清');
  check('錢包全抵：收現金 $0、錢包剩 $20', sa2Done?.cashCollectedCents === 0 && Math.abs((sa2Done?.walletBalance || 0) - 20) < 0.01, JSON.stringify(sa2Done));
  await must('adminManualBalance', { userId: u02pre.id, amount: -20 }, adminToken, '繳清測試：02 錢包扣回 $0');
  const saAudit = await must('adminGetActivityLog', { limit: 20 }, adminToken, '繳清全部 audit 查詢');
  check('audit 含繳清全部費用紀錄', (saAudit?.logs || []).some((l) => l.action === 'adminSettleAll' && l.actionLabel === '繳清全部費用'));

  console.log('-- 投票 --');
  await must('castVote', { storeId: storeA.storeId }, stu01, '投票給店 A');
  await must('castVote', { storeId: storeB.storeId }, stu01, '投票給店 B');
  await must('castVote', { storeId: storeC.storeId }, stu01, '投票給店 C（第 3 票）');
  await mustFail('castVote', { storeId: storeA.storeId }, stu01, '第 4 票（重複店家）被拒');
  const votes = await must('getVotes', {}, stu01, '查詢投票');
  check('已投 3 票', (votes?.myVotes || []).length === 3);
  await must('removeVote', { storeId: storeC.storeId }, stu01, '撤票');
  const votes2 = await must('getVotes', {}, stu01, '撤票後查詢');
  check('撤票後剩 2 票', (votes2?.myVotes || []).length === 2);

  console.log('-- 核銷 QR + PIN --');
  const ver = await must('createVerification', { type: 'pickup' }, stu01, '學生產生取餐 QR + PIN');
  check('PIN 為 4 位數字', /^\d{4}$/.test(ver?.pin || ''));
  check('QR payload 不含 PIN', !JSON.stringify(ver?.payload || {}).includes(ver?.pin));
  const wrongPin = ver.pin === '0000' ? '0001' : '0000';
  await mustFail('adminResolvePin', { pin: wrongPin }, adminToken, '錯誤 PIN 被拒', 'INVALID_PIN');
  const resolved = await must('adminResolvePin', { pin: ver.pin }, adminToken, '管理員以正確 PIN 解析');
  check('解析到正確學生', resolved?.student?.studentNo === '01');
  await mustFail('adminResolvePin', { pin: ver.pin }, adminToken, '同一 PIN 重複使用被拒');
  const todayOrders = (resolved?.todayOrders || []);
  const pickupTarget = todayOrders.find((o) => o.sessionId === sess.sessionId);
  if (pickupTarget) {
    await must('adminConfirmPickup', { userId: u01.id, orderIds: [pickupTarget.orderId] }, adminToken, '取餐標記');
  } else check('今日訂單含第一場次', false, JSON.stringify(todayOrders.map((o) => o.sessionId)));

  console.log('-- 權限／管理後台 --');
  await mustFail('adminGetDashboard', {}, stu01, '學生呼叫管理員 API 被拒', 'FORBIDDEN');
  const dash = await must('adminGetDashboard', {}, adminToken, '管理員總覽');
  check('總覽含今日訂單', (dash?.totalOrders || 0) >= 1);
  check('總覽品項整理金額與訂單總額對齊', dash?.itemSummary?.orderCount === dash?.totalOrders && dash?.itemSummary?.differenceCents === 0 && Math.abs((dash?.itemSummary?.totalAmount || 0) - (dash?.totalAmount || 0)) < 0.001 && (dash?.itemSummary?.stores || []).every((g) => g.items.reduce((x, i) => x + i.subtotalCents, 0) === g.itemTotalCents), JSON.stringify(dash?.itemSummary).slice(0, 300));
  check('總覽品項整理含份數與店家分組', (dash?.itemSummary?.totalQuantity || 0) >= 1 && (dash?.itemSummary?.stores || []).length >= 1);
  // 不同餘額加總：01 儲值 $30.50、02 儲值 $12.25（此時其餘帳號皆 0）→ 總額應為 $42.75
  const u02 = users.users.find((u) => u.studentNo === '02');
  await must('adminTopUp', { userId: u01.id, amount: 30.5 }, adminToken, '總餘額測試：01 儲值 $30.50');
  await must('adminTopUp', { userId: u02.id, amount: 12.25 }, adminToken, '總餘額測試：02 儲值 $12.25');
  const dashTotal = await must('adminGetDashboard', {}, adminToken, '總餘額測試：管理員總覽');
  check('總覽全班總餘額 = $42.75（4275 分、2 帳號有餘額）', dashTotal?.totalWalletBalanceCents === 4275 && Math.abs(dashTotal?.totalWalletBalance - 42.75) < 0.001 && dashTotal?.nonzeroWalletCount === 2, JSON.stringify({ t: dashTotal?.totalWalletBalance, c: dashTotal?.totalWalletBalanceCents, n: dashTotal?.nonzeroWalletCount }));
  const usersTotal = await must('adminListUsers', {}, adminToken, '總餘額測試：管理員帳號列表');
  check('帳號頁總餘額與總覽一致', usersTotal?.totalWalletBalanceCents === dashTotal?.totalWalletBalanceCents && usersTotal?.walletAccountCount === dashTotal?.walletAccountCount);
  console.log('-- 年度訂餐報告／排名 --');
  await mustFail('getAnnualReport', {}, '', '未登入不可看年度報告');
  const rep01 = await must('getAnnualReport', {}, stu01, '學生 01 本人年度報告');
  check('本人報告含訂餐統計與三項排名', (rep01?.stats?.orderCount || 0) >= 1 && rep01?.stats?.ranks?.orderCount?.rank >= 1 && rep01?.stats?.ranks?.total?.totalUsers >= 37, JSON.stringify(rep01?.stats?.ranks));
  check('每月加總 = 年度總額', (rep01?.stats?.monthly || []).reduce((x, m) => x + m.totalCents, 0) === rep01?.stats?.totalCents);
  const repSpoof = await must('getAnnualReport', { userId: u02.id }, stu01, '傳入他人 userId 仍只回本人報告');
  check('不可藉 userId 取得他人詳細報告', repSpoof?.stats?.orderCount === rep01?.stats?.orderCount && repSpoof?.stats?.totalCents === rep01?.stats?.totalCents);
  const rep02 = await must('getAnnualReport', {}, stu02, '學生 02 年度報告');
  check('02 報告含訂單統計與名次', (rep02?.stats?.orderCount || 0) >= 1 && rep02?.stats?.ranks?.orderCount?.rank >= 1, JSON.stringify(rep02?.stats?.ranks));
  check('排行榜 Top5 只含座號/姓名/數值', (rep01?.leaderboard?.orderCountTop5 || []).length >= 1 && (rep01?.leaderboard?.orderCountTop5 || []).length <= 5 && rep01.leaderboard.orderCountTop5.every((e) => e.seatNo && e.name && typeof e.value === 'number' && !('walletBalance' in e)));
  await mustFail('getAnnualReport', { year: 1800 }, stu01, '年度範圍外被拒');
  const boot01 = await must('getBootstrap', {}, stu01, 'bootstrap 附公布欄資料');
  check('bootstrap 含 announcement 與 annualReport 欄位', 'announcement' in (boot01 || {}) && 'annualReport' in (boot01 || {}));
  await mustFail('adminSetRole', { userId: u01.id, role: 'Admin' }, stu01, '學生改角色被拒');
  const me05 = await must('getMe', {}, adminToken, '管理員 getMe');
  await mustFail('adminSetRole', { userId: me05.user.id, role: 'Student' }, adminToken, '最後一位管理員不可被降級');
  const reset = await must('adminResetPassword', { userId: u01.id }, adminToken, '管理員重設 01 密碼為預設密碼');
  check('重設回傳預設密碼訊息', (reset?.message || '').includes('預設密碼'));
  const l01b = await must('login', { studentNo: '01', password: 'lunch1234' }, '', '重設後 01 可以預設密碼再登入');
  check('重設後須重新設定密碼', l01b?.user?.mustChangePassword === true);
  // 重設後舊 token 已失效（auth_version 機制）：重新完成設定，取回新 token 供後續測試
  const setup01b = await must('completeSetup', { studentName: '同學01', password: 'Student01pass2' }, l01b.token, '重設後 01 再次完成首次設定');
  stu01 = setup01b.token;

  console.log('-- 整週截止（每天同一時分）--');
  const daysToNextMonday = 7 - ((new Date(taipeiToday() + 'T00:00:00Z').getUTCDay() + 6) % 7);
  const d1 = taipeiToday(daysToNextMonday), d2 = taipeiToday(daysToNextMonday + 1);
  const cutoffWeekLabel = weekLabelOf(d1);
  await must('adminSaveSession', { storeId: storeA.storeId, orderDate: d1, cutoffTime: '23:59' }, adminToken, '新增下週一場次');
  await must('adminSaveSession', { storeId: storeA.storeId, orderDate: d2, cutoffTime: '23:59' }, adminToken, '新增下週二場次');
  await must('adminSetWeekCutoff', { weekLabel: cutoffWeekLabel, cutoffTime: '10:00' }, adminToken, '整週改截止 10:00');
  const sched2 = await must('adminGetWeekSchedule', { weekLabel: cutoffWeekLabel }, adminToken, '再查下週排程');
  const cutoffs = (sched2.sessions || []).filter((x) => x.orderDate === d1 || x.orderDate === d2).map((x) => ({ d: x.orderDate, h: taipeiHourOf(x.cutoffTime) }));
  check('整週截止：每天都是台北 10:00', cutoffs.length === 2 && cutoffs.every((c) => c.h === 10), JSON.stringify(cutoffs));

  console.log('-- 行事曆／請假／欠費／推薦 --');
  const ev = await must('calendarCreate', { eventDate: taipeiToday(3), title: `T-測試事件-${TS}`, description: '功能測試' }, adminToken, '新增行事曆事件');
  const cal = await must('calendarList', { month: taipeiToday(0).slice(0, 7) }, stu01, '查詢行事曆');
  check('行事曆含新增事件', (cal?.events || []).some((e) => e.id === ev.id));
  await must('calendarDelete', { id: ev.id }, adminToken, '刪除行事曆事件');
  const leave = await must('createLeave', { leaveDate: taipeiToday(5), reason: '功能測試請假' }, stu01, '學生申請請假');
  const leaves = await must('adminListLeave', {}, adminToken, '管理員列出請假');
  check('請假申請在清單內', (leaves?.leaves || []).some((l) => l.id === leave.id));
  await must('adminResolveLeave', { id: leave.id, approve: true }, adminToken, '批准請假');
  const debt = await must('debtCreate', { seatNo: '02', amount: 50, note: '功能測試欠費' }, stu01, '新增欠費（對方座號 02，$50）');
  await mustFail('debtSettle', { id: debt.id }, stu02, '債務人不可自行核銷（僅新增者可核銷）');
  await must('debtSettle', { id: debt.id }, stu01, '新增者核銷欠費');
  await must('createRecommendation', { storeName: `T-推薦店-${TS}`, note: '好吃' }, stu01, '推薦店家');

  console.log('-- 備份匯出（敏感欄位剔除）--');
  const backup = await must('adminExportBackup', { page: 0, pageSize: 500 }, adminToken, '匯出備份');
  const backupStr = JSON.stringify(backup);
  check('備份不含密碼雜湊', !backupStr.includes(DEFAULT_HASH));
  check('備份不含 pin_hash / code_hash', !backupStr.includes('pin_hash') && !backupStr.includes('code_hash'));
  await must('aiSaveSettings', { geminiKey: 'test-key-should-not-leak' }, adminToken, '設定測試用 AI 金鑰');
  const backup2 = await must('adminExportBackup', { page: 0, pageSize: 500 }, adminToken, '再次匯出備份');
  check('備份不含 AI 金鑰', !JSON.stringify(backup2).includes('test-key-should-not-leak'));
  await must('aiSaveSettings', { geminiKey: '' }, adminToken, '清除測試 AI 金鑰');

  console.log(`\n== 結果：${pass} 通過，${fail} 失敗 ==`);
  if (failures.length) console.log('失敗項目：\n- ' + failures.join('\n- '));
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error('測試腳本異常：', e); process.exit(2); });
