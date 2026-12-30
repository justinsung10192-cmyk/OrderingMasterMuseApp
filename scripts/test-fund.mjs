// 班費總帳測試（2026-12-29 定版口徑）：錢盒 baseline、繳款進錢盒、支出扣錢盒、
// 退款/刪單、欠費、場次支出、儲值金、欠班費償還、總結算公式、權限。
// 需 wrangler dev 8787（先跑 validate，管理員 05/AdminPass123）且本地 D1 已套 migration 0009。
import { execFileSync } from 'node:child_process';
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); } };
const BASE = process.env.BASE || 'http://localhost:8787';
const DB = process.env.LOCAL_DB || '.wrangler/state/v3/d1/miniflare-D1DatabaseObject/9cc7a7a7e499af9bce6cdef1f42c9c96616f67f1774e88efbf870ebb3bc976da.sqlite';
const sql = (q) => execFileSync('sqlite3', [DB, q], { encoding: 'utf8' }).trim();
async function gas(action, data = {}, token = '') {
  const r = await fetch(`${BASE}/api/gas`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, data, token }) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const ok = (r) => r.body?.ok === true; const res = (r) => r.body?.data || {};
const fund = async (tok) => res(await gas('adminGetFund', {}, tok));

const admin = res(await gas('login', { studentNo: '05', password: 'AdminPass123' })).token;
check('管理員登入（需先跑 validate）', !!admin);
await gas('pushSubscribe', { endpoint: `https://push.example.test/fund-test-admin-${Date.now()}`, keys: { p256dh: 'x', auth: 'y' } }, admin);
sql(`DELETE FROM fund_entries WHERE class_id='demo'; DELETE FROM transactions WHERE id LIKE 'fund-test-%'; DELETE FROM orders WHERE id LIKE 'fund-test-%'; DELETE FROM custom_debts WHERE id LIKE 'fund-test-%';`);

// 起點：錢盒 $1,046、欠班費 $700
check('設定錢盒起點 1046', ok(await gas('adminSetFundOpening', { amount: 1046, note: '測試起點' }, admin)));
check('設定欠班費 700', ok(await gas('adminSetFundClassDebt', { amount: 700 }, admin)));
const f0 = await fund(admin);
check('錢盒=起點 1046', f0.boxCents === 104600 && f0.baselineSet === true, JSON.stringify(f0).slice(0, 200));
check('欠班費 700', f0.classDebtCents === 70000);
check('總結算公式=錢盒+應收-應付店家-儲值金-欠班費',
  f0.netCents === f0.boxCents + f0.receivableCents - f0.payableStoreCents - f0.walletLiabilityCents - f0.classDebtCents);

// baseline 後繳款進錢盒：現金結清 $90、錢包$50+現金$30、請客$100、
// 已刪除現金$70（2026-12-30 起現金退費轉儲值，現金留在錢盒，計入）、
// 儲值 $200 其中抵欠款 $60（訂單現金成分含 $60）。流入增量 = 90+30+70+60-60+200 = $390。
const uid = sql(`SELECT id FROM users WHERE class_id='demo' AND student_no='01';`);
const sids = sql(`SELECT id FROM sessions WHERE class_id='demo' LIMIT 5;`).split('\n').filter(Boolean);
const uids = sql(`SELECT id FROM users WHERE class_id='demo' LIMIT 5;`).split('\n').filter(Boolean);
const pairs = []; for (const s of sids) for (const u of uids) pairs.push([s, u]);
const now = Date.now();
const oid = (n) => `fund-test-order-${n}`;
const order = (n, total, prior, wallet, treat, deleted) =>
  `INSERT INTO orders (id,class_id,session_id,user_id,items_json,total_cents,prior_paid_cents,wallet_paid_cents,treat_covered_cents,payment_status,pickup_status,note,is_deleted,created_at,updated_at) VALUES ('${oid(n)}','demo','${pairs[n * 3 % pairs.length][0]}','${pairs[n * 3 % pairs.length][1]}','[]',${total},${prior},${wallet},${treat},'PaidCash','Pending','',${deleted},${now},${now});`;
[[9000, 9000, 0, 0, 0], [8000, 8000, 5000, 0, 0], [10000, 0, 0, 10000, 0], [7000, 7000, 0, 0, 1], [6000, 6000, 0, 0, 0]]
  .forEach((sp, i) => sql(order(i, ...sp)));
sql(`INSERT INTO transactions (id,class_id,user_id,order_id,amount_cents,kind,note,created_at) VALUES
 ('fund-test-topup','demo','${uid}',NULL,20000,'TopUp','儲值',${now}),
 ('fund-test-applied','demo','${uid}','${oid(4)}',6000,'Cash','儲值抵欠款',${now});`);
const f1 = await fund(admin);
check('繳款進錢盒 +$390（錢包/請客/儲值抵欠不重複，刪單現金退儲值留盒）', f1.boxCents - f0.boxCents === 39000, `${f0.boxCents}->${f1.boxCents}`);
check('流入增量 $390', f1.inflowSinceCents === 39000);

// 刪單退款（2026-12-30 定版）：現金退成儲值金，現金留在錢盒 → 錢盒不變
sql(`UPDATE orders SET is_deleted=1 WHERE id='${oid(0)}';`);
const f1b = await fund(admin);
check('刪單現金退儲值錢盒不變', f1b.boxCents === f1.boxCents);
sql(`UPDATE orders SET is_deleted=0 WHERE id='${oid(0)}';`);

// 現金退費轉儲值實測：部分繳費現金 $110（總額 $210）取消 → 錢包 +$110、寫 Refund 交易、錢盒不變、儲值金 +$110
const refundUid = uids[4];
sql(`INSERT INTO orders (id,class_id,session_id,user_id,items_json,total_cents,prior_paid_cents,wallet_paid_cents,treat_covered_cents,payment_status,pickup_status,note,is_deleted,created_at,updated_at) VALUES ('fund-test-refund','demo','${sids[4]}','${refundUid}','[]',21000,11000,0,0,'PartiallyPaid','Pending','',0,${now},${now});`);
const walletBefore = Number(sql(`SELECT wallet_balance_cents FROM users WHERE id='${refundUid}';`));
const fR0 = await fund(admin);
check('取消部分繳費訂單', ok(await gas('adminCancelOrder', { orderId: 'fund-test-refund' }, admin)));
const fR1 = await fund(admin);
check('現金退費進錢包 +$110', Number(sql(`SELECT wallet_balance_cents FROM users WHERE id='${refundUid}';`)) - walletBefore === 11000);
check('現金退費交易紀錄', sql(`SELECT amount_cents||'|'||note FROM transactions WHERE order_id='fund-test-refund' AND kind='Refund';`) === '11000|訂單取消退款（現金退費轉儲值）');
check('現金退儲值錢盒不變、儲值金 +$110', fR1.boxCents === fR0.boxCents && fR1.walletLiabilityCents - fR0.walletLiabilityCents === 11000);
sql(`UPDATE users SET wallet_balance_cents=wallet_balance_cents-11000 WHERE id='${refundUid}'; DELETE FROM transactions WHERE order_id='fund-test-refund';`);

// 混合付款＋請客：總額 $100、已付 $80（錢包 $30＋現金 $50）、請客 $20 → 退 $60 進錢包（錢包 $30＋現金轉儲值 $30）
const mixUid = uids[3];
sql(`INSERT INTO orders (id,class_id,session_id,user_id,items_json,total_cents,prior_paid_cents,wallet_paid_cents,treat_covered_cents,payment_status,pickup_status,note,is_deleted,created_at,updated_at) VALUES ('fund-test-refund-mix','demo','${sids[4]}','${mixUid}','[]',10000,8000,3000,2000,'PartiallyPaid','Pending','',0,${now},${now});`);
const mixBefore = Number(sql(`SELECT wallet_balance_cents FROM users WHERE id='${mixUid}';`));
check('取消混合付款訂單', ok(await gas('adminCancelOrder', { orderId: 'fund-test-refund-mix' }, admin)));
check('混合退費進錢包 +$60（請客不退）', Number(sql(`SELECT wallet_balance_cents FROM users WHERE id='${mixUid}';`)) - mixBefore === 6000);
check('混合退費兩筆交易', sql(`SELECT GROUP_CONCAT(amount_cents,',') FROM (SELECT amount_cents FROM transactions WHERE order_id='fund-test-refund-mix' AND kind='Refund' ORDER BY amount_cents);`) === '3000,3000');
sql(`UPDATE users SET wallet_balance_cents=wallet_balance_cents-6000 WHERE id='${mixUid}'; DELETE FROM transactions WHERE order_id='fund-test-refund-mix';`);
const fR2 = await fund(admin);

// 支出扣錢盒 + 實點差額
const exp = await gas('adminAddFundExpense', { amount: 100, category: 'store', entryDate: '2026-12-29', note: '測試付店家' }, admin);
check('登記支出', ok(exp));
check('實點登記', ok(await gas('adminSetFundCount', { amount: 1 }, admin)));
const f2 = await fund(admin);
check('支出扣錢盒 -$100', f2.boxCents === fR2.boxCents - 10000);
check('差額=實點-錢盒（不足為負）', f2.diffCents === f2.countedCents - f2.boxCents && f2.diffCents < 0);
check('負支出拒絕', !ok(await gas('adminAddFundExpense', { amount: -5 }, admin)));
check('負實點拒絕', !ok(await gas('adminSetFundCount', { amount: -1 }, admin)));
check('負起點拒絕', !ok(await gas('adminSetFundOpening', { amount: -1 }, admin)));

// 欠費增減：自訂欠費 +$12.34 進應收、總結算 +$12.34；結清後錢盒 +$12.34、應收歸零、總結算不變
sql(`INSERT INTO custom_debts (id,class_id,creditor_id,debtor_id,amount_cents,note,is_settled,created_at,updated_at) VALUES ('fund-test-debt','demo','${uids[1]}','${uid}',1234,'測試',0,${now},${now});`);
const f3 = await fund(admin);
check('自訂欠費進應收 +$12.34、總結算 +$12.34', f3.receivableCustomCents - f2.receivableCustomCents === 1234 && f3.netCents - f2.netCents === 1234);
sql(`UPDATE custom_debts SET is_settled=1, updated_at=${Date.now()} WHERE id='fund-test-debt';`);
const f4 = await fund(admin);
check('欠費結清錢盒 +$12.34、總結算不變', f4.boxCents - f3.boxCents === 1234 && f4.netCents === f3.netCents);

// 儲值金：錢包 +$50 → 總結算 -$50、錢盒不變（退錢包退款同理）
sql(`UPDATE users SET wallet_balance_cents=wallet_balance_cents+5000 WHERE id='${uid}';`);
const f5 = await fund(admin);
check('儲值金 +$50 總結算 -$50、錢盒不變', f5.netCents - f4.netCents === -5000 && f5.boxCents === f4.boxCents);
sql(`UPDATE users SET wallet_balance_cents=wallet_balance_cents-5000 WHERE id='${uid}';`);

// 欠班費償還：還 $200 → 錢盒 -$200、欠班費 $500、總結算不變；超還拒絕
check('還欠班費 $200', ok(await gas('adminAddFundExpense', { amount: 200, category: 'class_debt', note: '測試還款' }, admin)));
const f6 = await fund(admin);
check('還款錢盒 -$200、欠班費 $500、總結算不變（相對 f4）',
  f6.boxCents - f4.boxCents === -20000 && f6.classDebtCents === 50000 && f6.netCents === f4.netCents,
  JSON.stringify({ box: f6.boxCents, cd: f6.classDebtCents, net: f6.netCents, net4: f4.netCents }));
check('超還欠班費拒絕', !ok(await gas('adminAddFundExpense', { amount: 501, category: 'class_debt' }, admin)));

// 權限：幹部/臨時管理員（啟動中）/學生皆拒
const stamp = String(Date.now()).slice(-6);
const mk = async (seat, role, pw) => {
  await gas('adminCreateUser', { studentNo: seat, studentName: '班費測試', password: pw, role }, admin);
  const t = res(await gas('login', { studentNo: seat, password: pw })).token;
  await gas('pushSubscribe', { endpoint: `https://push.example.test/fund-${seat}-${Date.now()}`, keys: { p256dh: 'x', auth: 'y' } }, t);
  return t;
};
const officerTok = await mk('8' + stamp, 'Officer', 'OfficerPass123');
const tempTok = await mk('9' + stamp, 'TempAdmin', 'TempAdminPass123');
const stuTok = await mk('7' + stamp, 'Student', 'StudentPass123');
for (const [label, tok] of [['幹部', officerTok], ['學生', stuTok]]) {
  check(`${label}不可看班費`, !ok(await gas('adminGetFund', {}, tok)));
  check(`${label}不可登記支出`, !ok(await gas('adminAddFundExpense', { amount: 1 }, tok)));
  check(`${label}不可改欠班費`, !ok(await gas('adminSetFundClassDebt', { amount: 0 }, tok)));
}
const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
sql(`INSERT OR REPLACE INTO temp_admin_grants (class_id, grant_date, activated_at, expires_at, expiry_audited) VALUES ('demo','${today}',${Date.now() - 60000},${Date.now() + 3600000},0);`);
check('臨時管理員啟動中不可看班費', !ok(await gas('adminGetFund', {}, tempTok)));
check('臨時管理員啟動中不可重設起點', !ok(await gas('adminSetFundOpening', { amount: 0 }, tempTok)));
sql(`DELETE FROM temp_admin_grants WHERE class_id='demo' AND grant_date='${today}';`);

// 刪除自己支出；audit 有紀錄
check('刪除自己支出', ok(await gas('adminDeleteFundExpense', { id: res(exp).id }, admin)));
const f7 = await fund(admin);
check('刪除支出錢盒 +$100', f7.boxCents - f6.boxCents === 10000);
check('audit 有班費紀錄', Number(sql(`SELECT COUNT(*) FROM audit_log WHERE class_id='demo' AND action LIKE '%Fund%';`)) >= 5);

// 起點重設：錢盒歸新起點、舊支出不再計入、欠班費保留
check('起點重設 $500', ok(await gas('adminSetFundOpening', { amount: 500, note: '測試重設' }, admin)));
const f8 = await fund(admin);
check('重設後錢盒=$500、支出增量歸零', f8.boxCents === 50000 && f8.expenseSinceCents === 0);
check('重設後欠班費保留 $500', f8.classDebtCents === 50000);
check('重設後總結算公式', f8.netCents === f8.boxCents + f8.receivableCents - f8.payableStoreCents - f8.walletLiabilityCents - f8.classDebtCents);
check('應付店家=今日+未來-今日起付店家（不為負）', f8.payableStoreCents === Math.max(0, f8.payableTodayCents + f8.payableFutureCents - f8.storePaidUpcomingCents));

// 清理
sql(`DELETE FROM transactions WHERE id LIKE 'fund-test-%'; DELETE FROM orders WHERE id LIKE 'fund-test-%'; DELETE FROM custom_debts WHERE id LIKE 'fund-test-%'; DELETE FROM fund_entries WHERE class_id='demo';`);
const users = res(await gas('adminListUsers', {}, admin)).users || [];
for (const seat of ['8' + stamp, '9' + stamp, '7' + stamp]) {
  const u = users.find((x) => x.studentNo === seat);
  if (u) await gas('adminDeleteUser', { userId: u.id }, admin);
}
console.log(`\n== 班費總帳：${pass} 通過，${fail} 失敗 ==`);
process.exit(fail ? 1 : 0);
