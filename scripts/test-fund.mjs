// 班費總帳測試（2026-12-29）：聚合口徑、權限、負數、支出刪除。
// 需 wrangler dev 8787（先跑 validate，管理員 05/AdminPass123）且本地 D1 已套 migration 0008。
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

const admin = res(await gas('login', { studentNo: '05', password: 'AdminPass123' })).token;
check('管理員登入（需先跑 validate）', !!admin);
await gas('pushSubscribe', { endpoint: `https://push.example.test/fund-test-admin-${Date.now()}`, keys: { p256dh: 'x', auth: 'y' } }, admin);
sql(`DELETE FROM fund_entries WHERE class_id='demo';`);
const base = res(await gas('adminGetFund', {}, admin));
check('期初預設 0、未實點 diff=null', base.openingCents === 0 && base.countedCents === null && base.diffCents === null, JSON.stringify(base).slice(0, 200));

// 聚合情境（SQL 直插受控資料，測完清除）：
// 訂單A 現金結清 $90（prior=9000,wallet=0）；訂單B 錢包 $50+現金 $30（prior=8000,wallet=5000）；
// 訂單C 請客折抵 $100、現金 $0（prior=0,wallet=0,treat=10000）；訂單D 已刪除現金 $70（不計）；
// 儲值 $200（TopUp tx），其中抵欠款 $60（Cash 儲值抵欠款，訂單E prior=6000 現金成分含此 $60）。
// 預期：現金結清增量 = 90+30+0+60-60 = $120；儲值增量 = $200。
const uid = sql(`SELECT id FROM users WHERE class_id='demo' AND student_no='01';`);
const sid = sql(`SELECT id FROM sessions WHERE class_id='demo' LIMIT 1;`);
const now = Date.now();
const oid = (n) => `fund-test-order-${n}`;
sql(`DELETE FROM transactions WHERE id LIKE 'fund-test-%'; DELETE FROM orders WHERE id LIKE 'fund-test-%';`);
const order = (n, total, prior, wallet, treat, deleted) =>
  `INSERT INTO orders (id,class_id,session_id,user_id,items_json,total_cents,prior_paid_cents,wallet_paid_cents,treat_covered_cents,payment_status,pickup_status,note,is_deleted,created_at,updated_at) VALUES ('${oid(n)}','demo','${sid}','${uid}','[]',${total},${prior},${wallet},${treat},'PaidCash','Pending','',${deleted},${now},${now});`;
// session+user 唯一索引：借用不同 session，若不足改用不同 user
const sids = sql(`SELECT id FROM sessions WHERE class_id='demo' LIMIT 5;`).split('\n').filter(Boolean);
const uids = sql(`SELECT id FROM users WHERE class_id='demo' LIMIT 5;`).split('\n').filter(Boolean);
const pairs = [];
for (const s of sids) for (const u of uids) pairs.push([s, u]);
const specs = [[9000, 9000, 0, 0, 0], [8000, 8000, 5000, 0, 0], [10000, 0, 0, 10000, 0], [7000, 7000, 0, 0, 1], [6000, 6000, 0, 0, 0]];
specs.forEach((sp, i) => {
  const [s, u] = pairs[i * 3 % pairs.length];
  sql(order(i, ...sp).replace(`'${sid}','${uid}'`, `'${s}','${u}'`));
});
sql(`INSERT INTO transactions (id,class_id,user_id,order_id,amount_cents,kind,note,created_at) VALUES
 ('fund-test-topup','demo','${uid}',NULL,20000,'TopUp','儲值',${now}),
 ('fund-test-applied','demo','${uid}','${oid(4)}',6000,'Cash','儲值抵欠款',${now}),
 ('fund-test-unpaid','demo','${uid}','${oid(0)}',9000,'Cash','現金未繳',${now});`);
const f1 = res(await gas('adminGetFund', {}, admin));
check('現金結清增量 $120（錢包/請客/刪除/儲值抵欠不重複）', f1.cashSettledCents - base.cashSettledCents === 12000, `${base.cashSettledCents}->${f1.cashSettledCents}`);
check('儲值增量 $200', f1.topUpCents - base.topUpCents === 20000, `${base.topUpCents}->${f1.topUpCents}`);

// 期初負數 + 支出 + 實點不足
check('期初調整可負數', ok(await gas('adminSetFundOpening', { amount: -500 }, admin)));
const exp = await gas('adminAddFundExpense', { amount: 100, category: 'store', entryDate: '2026-12-29', note: '測試付店家' }, admin);
check('登記支出', ok(exp));
check('實點登記', ok(await gas('adminSetFundCount', { amount: 1 }, admin)));
const f2 = res(await gas('adminGetFund', {}, admin));
check('帳面=期初+結清+儲值-支出', f2.bookCents === f2.openingCents + f2.cashSettledCents + f2.topUpCents - f2.expenseCents);
check('期初 -$500 顯示', f2.openingCents === -50000 && f2.opening === -500);
check('差額=實點-帳面', f2.diffCents === f2.countedCents - f2.bookCents);
await gas('adminSetFundOpening', { amount: 5000 }, admin);
const f2b = res(await gas('adminGetFund', {}, admin));
check('實點不足 diff 為負', f2b.diffCents < 0 && f2b.diffCents === f2b.countedCents - f2b.bookCents, JSON.stringify(f2b).slice(0, 200));
check('負支出拒絕', !ok(await gas('adminAddFundExpense', { amount: -5 }, admin)));
check('負實點拒絕', !ok(await gas('adminSetFundCount', { amount: -1 }, admin)));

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
}
// 臨時管理員啟動中（grant 模擬）仍不可
const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
sql(`INSERT OR REPLACE INTO temp_admin_grants (class_id, grant_date, activated_at, expires_at, expiry_audited) VALUES ('demo','${today}',${Date.now() - 60000},${Date.now() + 3600000},0);`);
check('臨時管理員啟動中不可看班費', !ok(await gas('adminGetFund', {}, tempTok)));
check('臨時管理員啟動中不可改期初', !ok(await gas('adminSetFundOpening', { amount: 0 }, tempTok)));
sql(`DELETE FROM temp_admin_grants WHERE class_id='demo' AND grant_date='${today}';`);

// 刪除自己支出；audit 有紀錄
check('刪除自己支出', ok(await gas('adminDeleteFundExpense', { id: res(exp).id }, admin)));
const f3 = res(await gas('adminGetFund', {}, admin));
check('刪除後支出歸零（本測試）', f3.expenseCents === base.expenseCents);
check('audit 有班費紀錄', Number(sql(`SELECT COUNT(*) FROM audit_log WHERE class_id='demo' AND action LIKE '%Fund%';`)) >= 4);

// 公庫淨額：公式與組成增量（自訂欠費 +$12.34、錢包負債 +$50）
const fNet0 = res(await gas('adminGetFund', {}, admin));
check('淨額公式=帳面+應收-錢包負債-應付店家', fNet0.netCents === fNet0.bookCents + fNet0.receivableCents - fNet0.walletLiabilityCents - fNet0.payableStoreCents);
check('應收分列訂單+自訂', fNet0.receivableCents === fNet0.receivableOrderCents + fNet0.receivableCustomCents);
check('應付店家=今日+未來-今日起付店家（不為負）', fNet0.payableStoreCents === Math.max(0, fNet0.payableTodayCents + fNet0.payableFutureCents - fNet0.storePaidUpcomingCents));
sql(`INSERT INTO custom_debts (id,class_id,creditor_id,debtor_id,amount_cents,note,is_settled,created_at,updated_at) VALUES ('fund-test-debt','demo','${uids[1]}','${uid}',1234,'測試',0,${now},${now}); UPDATE users SET wallet_balance_cents=wallet_balance_cents+5000 WHERE id='${uid}';`);
const fNet1 = res(await gas('adminGetFund', {}, admin));
check('自訂欠費進應收 +$12.34', fNet1.receivableCustomCents - fNet0.receivableCustomCents === 1234);
check('錢包負債 +$50', fNet1.walletLiabilityCents - fNet0.walletLiabilityCents === 5000);
check('淨額增量 = +12.34-50', fNet1.netCents - fNet0.netCents === 1234 - 5000);
check('主數字=帳面-錢包儲值餘額', fNet1.fundNowCents === fNet1.bookCents - fNet1.walletLiabilityCents);
check('錢包+$50 主數字-$50（欠費不影響主數字）', fNet1.fundNowCents - fNet0.fundNowCents === -5000);
sql(`DELETE FROM custom_debts WHERE id='fund-test-debt'; UPDATE users SET wallet_balance_cents=wallet_balance_cents-5000 WHERE id='${uid}';`);

// 清理
sql(`DELETE FROM transactions WHERE id LIKE 'fund-test-%'; DELETE FROM orders WHERE id LIKE 'fund-test-%'; DELETE FROM fund_entries WHERE class_id='demo';`);
const users = res(await gas('adminListUsers', {}, admin)).users || [];
for (const seat of ['8' + stamp, '9' + stamp, '7' + stamp]) {
  const u = users.find((x) => x.studentNo === seat);
  if (u) await gas('adminDeleteUser', { userId: u.id }, admin);
}
console.log(`\n== 班費總帳：${pass} 通過，${fail} 失敗 ==`);
process.exit(fail ? 1 : 0);
