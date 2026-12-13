// 離線遷移工具：把舊系統匯出檔轉成新 D1 可匯入的 SQL，並先做驗證對帳。
// 用法：
//   node tools/migration/import-supabase.mjs --input migration/converted-backup-2026-12-11.json --dry-run
//   node tools/migration/import-supabase.mjs --input ~/workspace/user/files/ordering-backup.sql --format sql --dry-run
//   node tools/migration/import-supabase.mjs --input <file> --format sql --clean-existing --sql-out /tmp/import.sql
//   --drop-test-debts：僅刪除金額恰為 $9,999×1、$99,999×2 的三筆疑似測試 custom_debts
//   （使用者 2026-12-13 明確指示）；金額組合不完全吻合時直接失敗，絕不以「大額」模糊擴大刪除範圍。
//   --zero-financial-history：金錢歷程全清零（使用者 2026-12-13 追加指示， supersede 測試欠費保留決定）：
//   users.wallet_balance_cents 全設 0、sessions.treat_used_cents 清零（treat_cap 保留為設定）、
//   orders/transactions/custom_debts/verification_records 全部不匯入；報告 JSON 記錄略過筆數與金額。
//   只保留菜單、帳號、場次、投票、行事曆等非金錢主資料。
//   --zero-financial-history 同步由完整匯出檔計算每位使用者年度訂餐報告彙總快照
//   （--annual-report-year，預設 2026；口徑：sessions.order_date 年度、未刪除訂單為主、
//   取消另計；只存彙總至 user_annual_reports，不存逐筆歷程）。39 人皆有報告（含 0 筆者）。
// 設計（使用者已確認：只接受離線匯出檔，不連正式 Supabase、不索取任何憑證）：
// - 預設只驗證、不寫入。產生 SQL 後由操作者用 wrangler d1 execute 匯入（本地 --local 或遠端 --remote）。
// - 支援兩種輸入：(1) 轉換後的 backup JSON（{manifest, tables}，見 migration/MIGRATION_NOTES.md）；
//   (2) pg_dump --data-only --column-inserts 的 SQL 匯出（--format sql，INSERT INTO public.表 (欄位)
//   OVERRIDING SYSTEM VALUE VALUES (...)），遇到不支援語法會明確報錯、絕不靜默跳過。
// 安全規則（寫死在程式裡）：
// - 絕不匯入舊密碼雜湊：全部使用者改設預設密碼 lunch1234 的雜湊 + must_change_password=1，
//   首次登入強制改姓名與密碼（注意：password_hash 不可設 NULL，登入邏輯要求非空，設 NULL 會全員登不進去）。
// - 絕不匯入舊 token / push 訂閱：auth_tokens、push_subscriptions 直接丟棄，重新登入、重新訂閱。
// - 絕不匯入核銷憑證明文：verification_records 的 payload（含明文 PIN）整欄丟棄，pin_hash 一律
//   改寫為 'redacted'，狀態只留 Resolved/Expired（過期／已使用憑證只留歷史狀態，不可再核銷）。
// - 新系統沒有 RFID 功能：rfid_cards / rfid_events / rfid_pending 直接忽略；app_settings 的 rfid_
//   設定跳過。含 key/secret/token 的設定（AI 金鑰等）一律跳過並在報告列出鍵名，由使用者決定是否另行設定。
//   last_*_reminder 是舊 Cron 節流時間戳，不匯入（新系統會自行產生）。
// - 金額：numeric → 整數分（Math.round(x*100)）；時間：ISO 文字 → UTC epoch 毫秒。
// - 每筆保留 legacy_id；新 id 用 crypto.randomUUID，參照關係以記憶體內的 legacy→uuid 對照表重建；
//   orders.items 的 itemId 同步改寫為新 menu_items uuid（保留 itemName/金額歷史欄位）。
// - 產生 SQL 用一般 INSERT（非 INSERT OR IGNORE）：約束違反時整批失敗，絕不靜默漏匯。
// - --clean-existing：在匯入 SQL 前加 FK 安全順序的清理 DELETE（清掉種子資料與既有班級資料），
//   正式匯入前必須先備份正式 D1；不加此旗標時，種子帳號 UNIQUE 衝突會讓匯入整批失敗（刻意失敗即停）。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { computeAnnualStats, buildRanks } from '../../worker/src/annual-report.js';

const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => {
  if (a.startsWith('--')) { const k = a.slice(2); const v = arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true'; return [k, v]; } return [];
}));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const input = args.input || path.join(ROOT, 'migration/converted-backup-2026-12-11.json');
const dryRun = args['dry-run'] !== 'false';
const sqlOut = args['sql-out'] || null;
const cleanExisting = args['clean-existing'] === 'true';
const classNameOverride = typeof args['class-name'] === 'string' ? args['class-name'] : null;
const dropTestDebts = args['drop-test-debts'] === 'true';
const zeroFinancial = args['zero-financial-history'] === 'true';
const annualReportYear = args['annual-report-year'] === undefined ? 2026 : Number(args['annual-report-year']);
if (!Number.isInteger(annualReportYear) || annualReportYear < 2000 || annualReportYear > 2100) { console.error('--annual-report-year 須為 2000–2100 整數'); process.exit(2); }
const format = args.format || (input.endsWith('.sql') ? 'sql' : 'json');

// 預設密碼 lunch1234 的 PBKDF2-SHA256 100k 雜湊（與 worker/src/lib.js、scripts/seed.mjs 一致）
const DEFAULT_SALT = '3f9c2e7a1b5d8f0e6a4c2b8d9e7f1a3c';
const DEFAULT_HASH = 'ebcc41fc7a43d42d6b6b61b1817574e0ec01880db44ae9a58c926b883d03e537';

const cents = (x) => Math.round(Number(x || 0) * 100);
const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : 0; };
const esc = (v) => v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`;
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
// items/options 在舊庫可能是雙層編碼 JSON 字串，解析到陣列為止
const parseJsonArray = (v) => {
  let cur = v;
  for (let depth = 0; depth < 3; depth++) {
    if (Array.isArray(cur)) return cur;
    if (typeof cur !== 'string' || !cur) return [];
    try { cur = JSON.parse(cur); } catch { return null; }
  }
  return Array.isArray(cur) ? cur : null;
};

if (!existsSync(input)) { console.error(`找不到匯入檔：${input}`); process.exit(2); }

// ---------- 輸入解析 ----------
function parsePgDump(sqlText) {
  const tables = {};
  let i = 0;
  const marker = 'INSERT INTO public.';
  while (true) {
    const at = sqlText.indexOf(marker, i);
    if (at < 0) break;
    let p = at + marker.length;
    const nameMatch = /^[a-z_]+/.exec(sqlText.slice(p));
    if (!nameMatch) throw new Error(`INSERT 語法不支援（位置 ${at}）`);
    const table = nameMatch[0]; p += table.length;
    p = sqlText.indexOf('(', p);
    const colEnd = sqlText.indexOf(')', p);
    const cols = sqlText.slice(p + 1, colEnd).split(',').map((s) => s.trim());
    const valuesAt = sqlText.indexOf('VALUES', colEnd);
    if (valuesAt < 0) throw new Error(`${table} INSERT 找不到 VALUES`);
    p = valuesAt + 6;
    while (/\s/.test(sqlText[p])) p++;
    if (sqlText[p] !== '(') throw new Error(`${table} VALUES 後預期 (（位置 ${p}）`);
    p++;
    const vals = [];
    while (true) {
      while (/\s/.test(sqlText[p])) p++;
      let v;
      if (sqlText[p] === "'" || (sqlText[p] === 'E' && sqlText[p + 1] === "'")) {
        const eString = sqlText[p] === 'E';
        p += eString ? 2 : 1;
        let s = '';
        while (true) {
          const c = sqlText[p];
          if (c === "'") {
            if (sqlText[p + 1] === "'") { s += "'"; p += 2; }
            else { p++; break; }
          } else if (eString && c === '\\') {
            const n = sqlText[p + 1];
            s += ({ n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' })[n] ?? n; p += 2;
          } else { s += c; p++; }
        }
        v = s;
      } else {
        const m = /^(NULL|true|false|-?\d+(?:\.\d+)?)/.exec(sqlText.slice(p));
        if (!m) throw new Error(`${table} 有不支援的值語法（位置 ${p}），拒絕靜默跳過`);
        const tok = m[1]; p += tok.length;
        v = tok === 'NULL' ? null : tok === 'true' ? 1 : tok === 'false' ? 0 : Number(tok);
      }
      vals.push(v);
      while (/\s/.test(sqlText[p])) p++;
      if (sqlText[p] === ',') { p++; continue; }
      if (sqlText[p] === ')') { p++; break; }
      throw new Error(`${table} VALUES 解析失敗（位置 ${p}）`);
    }
    if (vals.length !== cols.length) throw new Error(`${table}：${vals.length} 個值 vs ${cols.length} 個欄位`);
    const row = {};
    cols.forEach((c, idx) => { row[c] = vals[idx]; });
    (tables[table] ||= []).push(row);
    i = p;
  }
  return tables;
}

let tables, manifest = {};
if (format === 'sql') {
  tables = parsePgDump(readFileSync(input, 'utf8'));
} else {
  const raw = JSON.parse(readFileSync(input, 'utf8'));
  tables = raw.tables || raw;
  manifest = raw.manifest || {};
}
const report = { input, format, manifest_completeness: manifest.completeness || 'unknown', counts: {}, warnings: [], errors: [], checks: {} };
const fail = (m) => report.errors.push(m);
const warn = (m) => report.warnings.push(m);
// --drop-test-debts：精確金額組合 $9,999×1 + $99,999×2，共 3 筆；不吻合即失敗（在產生 SQL 前擋下）
const TEST_DEBT_CENTS = [999900, 9999900, 9999900];
const droppedTestDebtIds = new Set();
report.dropped_test_debts = { enabled: dropTestDebts, count: 0, amount_cents: 0, amounts_cents: [] };
if (dropTestDebts) {
  const quota = new Map();
  for (const c of TEST_DEBT_CENTS) quota.set(c, (quota.get(c) || 0) + 1);
  const sorted = [...(tables.custom_debts || [])].sort((a, b) => num(a.legacy_id ?? a.id) - num(b.legacy_id ?? b.id));
  for (const d of sorted) {
    const c = cents(d.amount);
    if ((quota.get(c) || 0) > 0) {
      quota.set(c, quota.get(c) - 1);
      droppedTestDebtIds.add(d.legacy_id ?? d.id);
      report.dropped_test_debts.count++;
      report.dropped_test_debts.amount_cents += c;
      report.dropped_test_debts.amounts_cents.push(c);
    }
  }
  if (report.dropped_test_debts.count !== TEST_DEBT_CENTS.length)
    fail(`--drop-test-debts 預期恰刪 3 筆（$9,999×1、$99,999×2），實際只吻合 ${report.dropped_test_debts.count} 筆，拒絕以模糊規則擴大刪除`);
  else warn(`--drop-test-debts：將刪除 3 筆疑似測試欠費（$9,999、$99,999、$99,999，合計 ${report.dropped_test_debts.amount_cents} 分），其餘 custom_debts 照常匯入`);
}
for (const [k, v] of Object.entries(tables)) report.counts[k] = Array.isArray(v) ? v.length : 0;
const classId = (tables.classes?.[0]?.class_id) || 'demo';

// --zero-financial-history 稽核紀錄：略過筆數/金額（金額只彙總，不列個人）
report.zero_financial_history = { enabled: zeroFinancial };
if (zeroFinancial) {
  report.zero_financial_history.skipped = {
    orders: { count: (tables.orders || []).length, total_cents: (tables.orders || []).reduce((x, o) => x + cents(o.total_price), 0) },
    transactions: { count: (tables.transactions || []).length, sum_cents: (tables.transactions || []).reduce((x, t) => x + cents(t.amount), 0) },
    custom_debts: { count: (tables.custom_debts || []).length, amount_cents: (tables.custom_debts || []).reduce((x, d) => x + cents(d.amount), 0) },
    verification_records: { count: (tables.verification_records || []).length },
  };
  report.zero_financial_history.wallet_zeroed = { users: (tables.users || []).length, original_sum_cents: (tables.users || []).reduce((x, u) => x + cents(u.wallet_balance), 0), new_sum_cents: 0 };
  report.zero_financial_history.treat_used_zeroed = { sessions: (tables.sessions || []).length, original_sum_cents: (tables.sessions || []).reduce((x, s2) => x + cents(s2.treat_used), 0) };
  warn('--zero-financial-history：金錢歷程全清零——錢包餘額全設 0、treat_used 清零，orders/transactions/custom_debts/verification_records 全部不匯入');
}
// 年度報告快照（清零前由完整匯出檔計算彙總；原始逐筆歷程不匯入）
let annualReports = [];
if (zeroFinancial) {
  const sessByLegacy = new Map((tables.sessions || []).map((x) => [x.legacy_id ?? x.id, x]));
  const storeNameByLegacy = new Map((tables.stores || []).map((x) => [x.legacy_id ?? x.id, x.name]));
  const norm = (o) => {
    const sess = sessByLegacy.get(o.session_id);
    return {
      userLegacy: o.user_id, orderDate: sess?.order_date || '',
      storeName: storeNameByLegacy.get(sess?.store_id) || '未命名店家',
      totalCents: cents(o.total_price), isDeleted: Boolean(o.is_deleted),
      pickupStatus: o.pickup_status,
      items: (parseJsonArray(o.items) || []).map((it) => ({
        itemKey: it.itemId ?? it.itemName ?? it.name ?? '', name: it.itemName || it.name || '未命名品項',
        quantity: Number(it.quantity || 0), lineTotalCents: Math.round(Number(it.lineTotal || 0) * 100),
      })),
    };
  };
  const yearOrders = (tables.orders || []).map(norm).filter((o) => o.orderDate.startsWith(String(annualReportYear) + '-'));
  const activeYear = yearOrders.filter((o) => !o.isDeleted);
  const classTotals = {
    orderCount: activeYear.length,
    totalCents: activeYear.reduce((x, o) => x + o.totalCents, 0),
    userCount: (tables.users || []).length,
  };
  annualReports = (tables.users || []).map((u) => {
    const legacy = u.legacy_id ?? u.id;
    const mine = yearOrders.filter((o) => o.userLegacy === legacy);
    return { userLegacy: legacy, classId: u.class_id, stats: computeAnnualStats(annualReportYear, mine, classTotals) };
  });
  // 本人排名（同分同名次）+ 全班熱門店家/品項 Top 5（精確彙總，存入每份快照的小欄位）
  const allStats = annualReports.map((r) => r.stats);
  const storeAgg = new Map(), itemAgg = new Map();
  for (const o of activeYear) {
    const st = storeAgg.get(o.storeName) || { name: o.storeName, count: 0, totalCents: 0 };
    st.count++; st.totalCents += o.totalCents; storeAgg.set(o.storeName, st);
    for (const it of o.items) {
      const key = String(it.itemKey || it.name);
      const cur = itemAgg.get(key) || { name: it.name, quantity: 0, count: 0 };
      cur.quantity += Math.max(0, Math.round(Number(it.quantity || 0))); cur.count++;
      itemAgg.set(key, cur);
    }
  }
  const classPopularStores = [...storeAgg.values()]
    .sort((a, b) => b.count - a.count || b.totalCents - a.totalCents).slice(0, 5)
    .map((x) => ({ ...x, total: Math.round(x.totalCents) / 100 }));
  const classPopularItems = [...itemAgg.values()]
    .sort((a, b) => b.quantity - a.quantity || b.count - a.count).slice(0, 5);
  for (const r of annualReports) {
    r.stats.ranks = buildRanks(r.stats, allStats);
    r.stats.classPopularStores = classPopularStores;
    r.stats.classPopularItems = classPopularItems;
  }
  report.annual_reports = {
    year: annualReportYear, count: annualReports.length,
    active_orders: classTotals.orderCount, active_total_cents: classTotals.totalCents,
    cancelled_orders: yearOrders.length - activeYear.length,
    users_with_orders: annualReports.filter((r) => r.stats.orderCount > 0).length,
    users_zero_orders: annualReports.filter((r) => r.stats.orderCount === 0).length,
    sum_report_order_count: annualReports.reduce((x, r) => x + r.stats.orderCount, 0),
    sum_report_total_cents: annualReports.reduce((x, r) => x + r.stats.totalCents, 0),
  };
}
// ---------- 驗證 ----------
const users = tables.users || [];
const userIds = new Set(users.map((u) => u.legacy_id ?? u.id));
const storeIds = new Set((tables.stores || []).map((s) => s.legacy_id ?? s.id));
const sessionIds = new Set((tables.sessions || []).map((s) => s.legacy_id ?? s.id));
const menuIds = new Set((tables.menu_items || []).map((m) => m.legacy_id ?? m.id));
const orderIds = new Set((tables.orders || []).map((o) => o.legacy_id ?? o.id));

// 1. 密碼：明文欄位直接失敗；舊雜湊一律忽略改設預設密碼（彙總警告，不逐筆列座號）
let plainPw = 0, hashPresent = 0;
for (const u of users) {
  if (u.password !== undefined || u.plain_password !== undefined) plainPw++;
  if (u.password_hash !== undefined || u.salt !== undefined) hashPresent++;
}
if (plainPw) fail(`users 有 ${plainPw} 筆含明文密碼欄位，拒絕匯入`);
if (hashPresent) warn(`users 共 ${hashPresent} 筆含舊 password_hash/salt：全部忽略，改設預設密碼 lunch1234 + 首次登入強制改密碼`);
// 2. 參照完整性
let orphanOrders = 0, orphanTx = 0, missingMenuRefs = 0, orderItemLines = 0, itemSumMismatch = 0;
for (const o of tables.orders || []) {
  if (!sessionIds.has(o.session_id) || (o.user_id != null && !userIds.has(o.user_id))) orphanOrders++;
  const items = parseJsonArray(o.items);
  if (items === null) { fail(`orders legacy ${o.legacy_id ?? o.id} items JSON 解析失敗`); continue; }
  let sum = 0;
  for (const it of items) { orderItemLines++; sum += Math.round(Number(it.lineTotal || 0) * 100); if (!menuIds.has(Number(it.itemId))) missingMenuRefs++; }
  if (sum !== cents(o.total_price)) itemSumMismatch++;
}
if (itemSumMismatch) fail(`orders 有 ${itemSumMismatch} 筆品項加總 ≠ total_price`);
for (const t of tables.transactions || []) {
  if ((t.user_id != null && !userIds.has(t.user_id)) || (t.order_id != null && !orderIds.has(t.order_id))) orphanTx++;
}
const orphanCount = (rows, col, set) => (rows || []).filter((r) => r[col] != null && !set.has(r[col])).length;
report.checks = {
  orphan_orders: orphanOrders, orphan_transactions: orphanTx,
  orphan_menu_items_store: orphanCount(tables.menu_items, 'store_id', storeIds),
  orphan_sessions_store: orphanCount(tables.sessions, 'store_id', storeIds),
  orphan_votes: orphanCount(tables.votes, 'user_id', userIds) + orphanCount(tables.votes, 'store_id', storeIds),
  orphan_duty: orphanCount(tables.duty_assignments, 'user_id', userIds),
  orphan_calendar: orphanCount(tables.calendar_events, 'user_id', userIds),
  orphan_debts: orphanCount(tables.custom_debts, 'creditor_id', userIds) + orphanCount(tables.custom_debts, 'debtor_id', userIds),
  orphan_recommendations: orphanCount(tables.menu_recommendations, 'user_id', userIds),
  orphan_verification: orphanCount(tables.verification_records, 'user_id', userIds) + orphanCount(tables.verification_records, 'session_id', sessionIds),
  order_item_lines: orderItemLines, order_lines_missing_menu_item: missingMenuRefs,
  wallet_balance_sum_cents: users.reduce((s, u) => s + cents(u.wallet_balance), 0),
  orders_total_cents: (tables.orders || []).reduce((s, o) => s + cents(o.total_price), 0),
  orders_prior_paid_cents: (tables.orders || []).reduce((s, o) => s + cents(o.prior_paid), 0),
  orders_outstanding_cents: (tables.orders || []).reduce((s, o) => s + Math.max(0, cents(o.total_price) - cents(o.prior_paid)), 0),
  active_orders_outstanding_cents: (tables.orders || []).filter((o) => !o.is_deleted).reduce((s, o) => s + Math.max(0, cents(o.total_price) - cents(o.prior_paid)), 0),
  transactions_sum_cents: (tables.transactions || []).reduce((s, t) => s + cents(t.amount), 0),
  transactions_max_date: (tables.transactions || []).reduce((m, t) => (t.created_at > m ? t.created_at : m), ''),
  orders_max_date: (tables.orders || []).reduce((m, o) => (o.created_at > m ? o.created_at : m), ''),
};
// 3. 截斷偵測（舊備份 1000 筆上限）
for (const t of ['orders', 'transactions', 'menu_items']) {
  if (report.counts[t] === 1000) warn(`${t} 剛好 1000 筆：極可能被舊備份的 Supabase 預設上限截斷，此表不完整`);
}
if (report.checks.transactions_max_date && report.checks.orders_max_date && report.checks.transactions_max_date < report.checks.orders_max_date)
  warn(`transactions 最晚 ${report.checks.transactions_max_date}，早於 orders 最晚 ${report.checks.orders_max_date}：此後的金流缺失`);
// 4. 唯一約束衝突預檢（新 D1 有 UNIQUE 約束，舊庫靠程式碼）
const dupCount = (rows, keyFn, filterFn) => { const seen = new Set(); let d = 0; for (const r of rows || []) { if (filterFn && !filterFn(r)) continue; const k = keyFn(r); if (seen.has(k)) d++; seen.add(k); } return d; };
const dupChecks = [
  ['users (class_id, student_no)', dupCount(users, (u) => `${u.class_id}|${u.student_no}`)],
  ['users (class_id, seat_no)', dupCount(users, (u) => `${u.class_id}|${u.seat_no}`)],
  ['votes (user, week, store)', dupCount(tables.votes, (v) => `${v.user_id}|${v.week_label}|${v.store_id}`)],
  ['orders 未刪除 (session, user)', dupCount(tables.orders, (o) => `${o.session_id}|${o.user_id}`, (o) => !o.is_deleted)],
  ['stores (class_id, name)', dupCount(tables.stores, (s) => `${s.class_id}|${s.name}`)],
  ['holidays (class_id, holiday_date)', dupCount(tables.holidays, (h) => `${h.class_id}|${h.holiday_date}`)],
  ['duty_assignments (class_id, duty_date, user)', dupCount(tables.duty_assignments, (d) => `${d.class_id}|${d.duty_date}|${d.user_id}`)],
  ['recurring_menu (class_id, store)', dupCount(tables.recurring_menu, (r) => `${r.class_id}|${r.store_id}`)],
];
for (const [label, d] of dupChecks) if (d) fail(`${label} 有 ${d} 筆重複，違反新 UNIQUE 約束`);
// CHECK 預檢
const zeroTx = (tables.transactions || []).filter((t) => cents(t.amount) === 0).length;
if (zeroTx) fail(`transactions 有 ${zeroTx} 筆金額為 0，違反新 CHECK (amount_cents <> 0)`);
const badCategory = (tables.calendar_events || []).filter((e) => !['', '考試', '作業', '活動', '其他'].includes(e.category || '')).length;
if (badCategory) warn(`calendar_events 有 ${badCategory} 筆 category 不在新 CHECK 清單，將改為空字串`);
// 5. 核銷憑證：不得有未過期 Pending
const now = Date.now();
let payloadDropped = 0, pendingUnexpired = 0;
for (const v of tables.verification_records || []) {
  if (v.status === 'Pending' && Date.parse(v.expires_at) > now) pendingUnexpired++;
  if (v.payload) payloadDropped++;
}
if (pendingUnexpired) fail(`verification_records 有 ${pendingUnexpired} 筆未過期的 Pending 憑證，請先在舊系統作廢再匯入`);
if (payloadDropped) warn(`verification_records 共 ${payloadDropped} 筆 payload（含明文 PIN）將被丟棄，不匯入新庫`);
// 6. 場次：已過日期仍開放（彙總警告，匯入時關閉）
const today = new Date().toISOString().slice(0, 10);
const openPast = (tables.sessions || []).filter((s) => s.is_open && s.order_date < today && !s._note).length;
if (openPast) warn(`sessions 共 ${openPast} 筆已過日期仍開放，將在匯入時關閉`);
// 7. app_settings 分類（只列鍵名，不印值）
const settingsImported = [], settingsSkipped = [];
for (const s of tables.app_settings || []) {
  const key = String(s.key || '');
  if (key.startsWith('rfid')) settingsSkipped.push(`${key}（RFID，新系統無此功能）`);
  else if (/key|secret|token/i.test(key)) settingsSkipped.push(`${key}（疑似金鑰/密鑰，待使用者決定是否另行設定）`);
  else if (/^last_.*_reminder$/.test(key)) settingsSkipped.push(`${key}（舊 Cron 節流時間戳，不匯入）`);
  else settingsImported.push(key);
}
report.settings_imported_keys = settingsImported;
report.settings_skipped_keys = settingsSkipped;
report.dropped_tables = {
  auth_tokens: report.counts.auth_tokens || 0,
  push_subscriptions: report.counts.push_subscriptions || 0,
  rfid_cards: report.counts.rfid_cards || 0,
  rfid_events: report.counts.rfid_events || 0,
  rfid_pending: report.counts.rfid_pending || 0,
};
if (report.errors.length) {
  console.log(JSON.stringify(report, null, 2));
  console.error(`\n驗證失敗：${report.errors.length} 個錯誤，拒絕產生匯入 SQL。`);
  process.exit(1);
}

// ---------- 產生 D1 SQL（僅在 --sql-out 時） ----------
if (sqlOut) {
  const map = {}; // table -> legacyId -> new uuid
  const newId = (table, legacy) => { if (!map[table]) map[table] = {}; if (!map[table][legacy]) map[table][legacy] = randomUUID(); return map[table][legacy]; };
  const L = [];
  L.push('-- 由 tools/migration/import-supabase.mjs 自離線匯出檔產生；來源：' + input);
  L.push('-- 警告：含學生個資與金流資料，絕不可推上公開 repo。匯入前務必先備份正式 D1。');
  if (cleanExisting) {
    L.push('-- 清理既有班級資料（種子帳號等），FK 安全順序：子表先行，classes 列保留改 UPDATE');
    const cleanTables = ['user_annual_reports', 'verification_records', 'transactions', 'orders', 'votes', 'duty_assignments',
      'calendar_event_logs', 'calendar_events', 'leave_requests', 'custom_debts', 'menu_recommendations',
      'auth_tokens', 'push_subscriptions', 'idempotency_keys', 'sessions', 'recurring_menu', 'menu_items',
      'stores', 'holidays', 'changelog', 'app_settings', 'audit_log', 'users'];
    for (const t of cleanTables) {
      if (t === 'idempotency_keys' || t === 'push_subscriptions') L.push(`DELETE FROM ${t} WHERE user_id IN (SELECT id FROM users WHERE class_id = ${esc(classId)});`);
      else L.push(`DELETE FROM ${t} WHERE class_id = ${esc(classId)};`);
    }
    L.push('DELETE FROM login_attempts;');
  }
  // classes：以匯出檔為準（班級名預設用舊系統的，可用 --class-name 覆寫）
  for (const c of tables.classes || []) {
    L.push(`UPDATE classes SET name = ${esc(classNameOverride || c.name)}, pure_balance_mode = ${num(c.pure_balance_mode)}, overdue_remind_hours = ${num(c.overdue_remind_hours, 24)}, updated_at = ${Date.now()} WHERE class_id = ${esc(c.class_id)};`);
  }
  for (const u of users) {
    const id = newId('users', u.legacy_id ?? u.id);
    L.push(`INSERT INTO users (id, class_id, student_no, seat_no, student_name, email, password_hash, salt, role, wallet_balance_cents, is_disabled, must_change_password, duty_exempt, auth_version, legacy_id, created_at, updated_at) VALUES (${esc(id)}, ${esc(u.class_id)}, ${esc(u.student_no)}, ${esc(u.seat_no)}, ${esc(u.student_name)}, ${esc(u.email || '')}, ${esc(DEFAULT_HASH)}, ${esc(DEFAULT_SALT)}, ${esc(u.role)}, ${zeroFinancial ? 0 : cents(u.wallet_balance)}, ${num(u.is_disabled)}, 1, ${num(u.duty_exempt)}, 0, ${num(u.legacy_id ?? u.id)}, ${ms(u.created_at)}, ${ms(u.updated_at || u.created_at)});`);
  }
  for (const r of annualReports) {
    const userUuid = map.users?.[r.userLegacy];
    if (!userUuid) throw new Error('年度報告找不到對應使用者 uuid');
    const now = Date.now();
    L.push(`INSERT INTO user_annual_reports (id, class_id, user_id, year, stats_json, generated_at, created_at, updated_at) VALUES (${esc(randomUUID())}, ${esc(r.classId || classId)}, ${esc(userUuid)}, ${annualReportYear}, ${esc(JSON.stringify(r.stats))}, ${now}, ${now}, ${now});`);
  }
  for (const s of tables.stores || []) {
    const id = newId('stores', s.legacy_id ?? s.id);
    L.push(`INSERT INTO stores (id, class_id, name, sort_order, is_active, is_deleted, legacy_id, created_at, updated_at) VALUES (${esc(id)}, ${esc(s.class_id)}, ${esc(s.name)}, ${num(s.sort_order)}, ${num(s.is_active, 1)}, ${num(s.is_deleted)}, ${num(s.legacy_id ?? s.id)}, ${ms(s.created_at)}, ${ms(s.created_at)});`);
  }
  for (const m of tables.menu_items || []) {
    const id = newId('menu_items', m.legacy_id ?? m.id);
    const storeUuid = map.stores?.[m.store_id] || null;
    const options = parseJsonArray(m.options) || [];
    L.push(`INSERT INTO menu_items (id, class_id, store_id, name, dish, price_cents, options_json, menu_date, is_vegetarian, is_active, is_deleted, sort_order, legacy_id, created_at, updated_at) VALUES (${esc(id)}, ${esc(m.class_id)}, ${storeUuid ? esc(storeUuid) : 'NULL'}, ${esc(m.name)}, ${esc(m.dish || '')}, ${cents(m.price)}, ${esc(JSON.stringify(options))}, ${esc(m.menu_date || '1970-01-01')}, ${num(m.is_vegetarian)}, ${num(m.is_active, 1)}, 0, ${num(m.sort_order)}, ${num(m.legacy_id ?? m.id)}, ${ms(m.created_at)}, ${ms(m.created_at)});`);
  }
  for (const r of tables.recurring_menu || []) {
    const storeUuid = map.stores?.[r.store_id] || null;
    L.push(`INSERT INTO recurring_menu (id, class_id, store_id, cutoff_time, is_active, created_at, updated_at) VALUES (${esc(randomUUID())}, ${esc(r.class_id)}, ${storeUuid ? esc(storeUuid) : 'NULL'}, ${esc(r.cutoff_time)}, ${num(r.is_active, 1)}, ${ms(r.created_at)}, ${ms(r.created_at)});`);
  }
  for (const s of tables.sessions || []) {
    const id = newId('sessions', s.legacy_id ?? s.id);
    const storeUuid = map.stores?.[s.store_id] || null;
    const isOpen = (s.is_open && s.order_date >= today) ? 1 : 0;
    const cutoffMs = ms(s.cutoff_time);
    L.push(`INSERT INTO sessions (id, class_id, store_id, order_date, cutoff_at, cutoff_iso, week_label, is_open, is_treat, treat_cap_cents, treat_used_cents, start_notice_sent, cutoff_reminder_sent, closed_at, is_deleted, legacy_id, created_at, updated_at) VALUES (${esc(id)}, ${esc(s.class_id)}, ${storeUuid ? esc(storeUuid) : 'NULL'}, ${esc(s.order_date)}, ${cutoffMs}, ${esc(s.cutoff_time)}, ${esc(s.week_label)}, ${isOpen}, ${num(s.is_treat)}, ${cents(s.treat_cap)}, ${zeroFinancial ? 0 : cents(s.treat_used)}, ${num(s.start_notice_sent)}, ${num(s.cutoff_reminder_sent)}, ${s.closed_at ? ms(s.closed_at) : 'NULL'}, ${num(s.is_deleted)}, ${num(s.legacy_id ?? s.id)}, ${ms(s.created_at)}, ${ms(s.created_at)});`);
  }
  for (const h of tables.holidays || []) {
    L.push(`INSERT INTO holidays (id, class_id, holiday_date, note, created_at) VALUES (${esc(randomUUID())}, ${esc(h.class_id)}, ${esc(h.holiday_date)}, ${esc(h.note || '')}, ${ms(h.created_at)});`);
  }
  for (const d of tables.duty_assignments || []) {
    const userUuid = map.users?.[d.user_id] || null;
    L.push(`INSERT INTO duty_assignments (id, class_id, user_id, duty_date, created_at) VALUES (${esc(randomUUID())}, ${esc(d.class_id)}, ${userUuid ? esc(userUuid) : 'NULL'}, ${esc(d.duty_date)}, ${ms(d.created_at)});`);
  }
  for (const o of zeroFinancial ? [] : tables.orders || []) {
    const id = newId('orders', o.legacy_id ?? o.id);
    const sessUuid = map.sessions?.[o.session_id] || null;
    const userUuid = map.users?.[o.user_id] || null;
    const items = (parseJsonArray(o.items) || []).map((it) => ({
      ...it,
      itemId: map.menu_items?.[Number(it.itemId)] || it.itemId,
      unitPriceCents: Math.round(Number(it.unitPrice || 0) * 100),
      lineTotalCents: Math.round(Number(it.lineTotal || 0) * 100),
    }));
    L.push(`INSERT INTO orders (id, class_id, session_id, user_id, items_json, total_cents, prior_paid_cents, wallet_paid_cents, treat_covered_cents, payment_status, pickup_status, note, is_deleted, legacy_id, created_at, updated_at) VALUES (${esc(id)}, ${esc(o.class_id)}, ${sessUuid ? esc(sessUuid) : 'NULL'}, ${userUuid ? esc(userUuid) : 'NULL'}, ${esc(JSON.stringify(items))}, ${cents(o.total_price)}, ${cents(o.prior_paid)}, ${cents(o.wallet_paid)}, ${cents(o.treat_covered)}, ${esc(o.payment_status)}, ${esc(o.pickup_status)}, ${esc(o.note || '')}, ${num(o.is_deleted)}, ${num(o.legacy_id ?? o.id)}, ${ms(o.created_at)}, ${ms(o.updated_at || o.created_at)});`);
  }
  for (const t of zeroFinancial ? [] : tables.transactions || []) {
    const orderUuid = map.orders?.[t.order_id] || null;
    const userUuid = map.users?.[t.user_id] || null;
    L.push(`INSERT INTO transactions (id, class_id, user_id, order_id, amount_cents, kind, note, created_at) VALUES (${esc(randomUUID())}, ${esc(t.class_id)}, ${userUuid ? esc(userUuid) : 'NULL'}, ${orderUuid ? esc(orderUuid) : 'NULL'}, ${cents(t.amount)}, ${esc(t.kind)}, ${esc(t.note || '')}, ${ms(t.created_at)});`);
  }
  for (const v of zeroFinancial ? [] : tables.verification_records || []) {
    const userUuid = map.users?.[v.user_id] || null;
    const sessUuid = v.session_id ? (map.sessions?.[v.session_id] || null) : null;
    // payload（含明文 PIN）丟棄；pin_hash 改寫為 redacted；狀態只留 Expired/Resolved
    L.push(`INSERT INTO verification_records (id, class_id, session_id, user_id, code_hash, pin_hash, intent, status, attempts, expires_at, resolved_at, created_at) VALUES (${esc(randomUUID())}, ${esc(v.class_id)}, ${sessUuid ? esc(sessUuid) : 'NULL'}, ${userUuid ? esc(userUuid) : 'NULL'}, ${esc('redacted-' + (v.legacy_id ?? v.id))}, 'redacted', 'pickup', ${esc(v.status === 'Resolved' ? 'Resolved' : 'Expired')}, 0, ${ms(v.expires_at)}, ${v.resolved_at ? ms(v.resolved_at) : 'NULL'}, ${ms(v.created_at)});`);
  }
  for (const v of tables.votes || []) {
    const userUuid = map.users?.[v.user_id] || null;
    const storeUuid = map.stores?.[v.store_id] || null;
    L.push(`INSERT INTO votes (id, class_id, user_id, store_id, week_label, created_at) VALUES (${esc(randomUUID())}, ${esc(v.class_id)}, ${userUuid ? esc(userUuid) : 'NULL'}, ${storeUuid ? esc(storeUuid) : 'NULL'}, ${esc(v.week_label)}, ${ms(v.created_at)});`);
  }
  for (const s of tables.app_settings || []) {
    const key = String(s.key || '');
    if (key.startsWith('rfid') || /key|secret|token/i.test(key) || /^last_.*_reminder$/.test(key)) continue;
    L.push(`INSERT INTO app_settings (id, class_id, key, value, updated_at) VALUES (${esc(randomUUID())}, ${esc(s.class_id || classId)}, ${esc(key)}, ${esc(s.value ?? '')}, ${Date.now()}) ON CONFLICT(class_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`);
  }
  for (const e of tables.calendar_events || []) {
    const userUuid = map.users?.[e.user_id] || null;
    const category = ['', '考試', '作業', '活動', '其他'].includes(e.category || '') ? (e.category || '') : '';
    L.push(`INSERT INTO calendar_events (id, class_id, event_date, title, description, category, created_by, created_at, updated_at) VALUES (${esc(randomUUID())}, ${esc(e.class_id)}, ${esc(e.event_date)}, ${esc(e.title)}, ${esc(e.description || '')}, ${esc(category)}, ${esc(userUuid || '')}, ${ms(e.created_at)}, ${ms(e.updated_at || e.created_at)});`);
  }
  for (const d of zeroFinancial ? [] : tables.custom_debts || []) {
    if (droppedTestDebtIds.has(d.legacy_id ?? d.id)) continue; // --drop-test-debts 精確刪除
    const cred = map.users?.[d.creditor_id] || null, debt = map.users?.[d.debtor_id] || null;
    L.push(`INSERT INTO custom_debts (id, class_id, creditor_id, debtor_id, amount_cents, note, is_settled, created_at, updated_at) VALUES (${esc(randomUUID())}, ${esc(d.class_id)}, ${cred ? esc(cred) : 'NULL'}, ${debt ? esc(debt) : 'NULL'}, ${cents(d.amount)}, ${esc(d.note || '')}, ${d.status === 'Settled' ? 1 : 0}, ${ms(d.created_at)}, ${ms(d.settled_at || d.created_at)});`);
  }
  for (const r of tables.menu_recommendations || []) {
    const userUuid = map.users?.[r.user_id] || null;
    L.push(`INSERT INTO menu_recommendations (id, class_id, user_id, store_name, note, created_at) VALUES (${esc(randomUUID())}, ${esc(r.class_id)}, ${userUuid ? esc(userUuid) : 'NULL'}, ${esc(r.store_name)}, ${esc(r.note || '')}, ${ms(r.created_at)});`);
  }
  for (const c of tables.changelog || []) {
    L.push(`INSERT INTO changelog (id, class_id, version, title, body, source, created_at) VALUES (${esc(randomUUID())}, ${esc(c.class_id || classId)}, ${esc(c.version)}, ${esc(c.title)}, ${esc(c.body || '')}, 'manual', ${ms(c.created_at)});`);
  }
  // auth_tokens / push_subscriptions / rfid_*：直接丟棄，不轉換、不匯入。
  mkdirSync(path.dirname(sqlOut), { recursive: true });
  writeFileSync(sqlOut, L.join('\n') + '\n');
  report.sql_out = sqlOut;
  report.sql_statements = L.length;
  report.clean_existing = cleanExisting;
  // 對照表（legacy → 新 uuid，僅 users/stores/sessions/orders/menu_items，供事後對帳；不含任何密碼或卡號明文）
  const mapOut = sqlOut.replace(/\.sql$/, '-idmap.json');
  writeFileSync(mapOut, JSON.stringify(map, null, 2));
  report.idmap_out = mapOut;
}
report.checks.order_lines_missing_menu_item_note = '訂單品項指不到菜單時，訂單本身照原樣匯入，品項 JSON 保留歷史名稱與金額，不因菜單缺失而刪除訂單。';
console.log(JSON.stringify(report, null, 2));
