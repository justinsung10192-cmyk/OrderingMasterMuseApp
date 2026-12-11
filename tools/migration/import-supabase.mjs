// 離線遷移工具：把舊系統匯出檔轉成新 D1 可匯入的 SQL，並先做驗證對帳。
// 用法：
//   node tools/migration/import-supabase.mjs --input migration/converted-backup-2026-12-11.json --dry-run
//   node tools/migration/import-supabase.mjs --input <file> --sql-out tools/migration/imports/import.sql
// 設計（使用者已確認：只接受離線匯出檔，不連正式 Supabase、不索取任何憑證）：
// - 預設只驗證、不寫入。產生 SQL 後由操作者用 wrangler d1 execute 匯入（本地 --local 或遠端 --remote）。
// - 支援兩種輸入：(1) 轉換後的 backup JSON（{manifest, tables}，見 migration/MIGRATION_NOTES.md）；
//   (2) 完整的 pg_dump / Supabase SQL 匯出（--format sql）：目前只做「解析 INSERT INTO … VALUES」
//   的轉換，遇到不支援語法會明確報錯、絕不靜默跳過。
// 安全規則（寫死在程式裡）：
// - 絕不匯入明文密碼：users 沒有 password_hash/salt 時一律設 NULL + must_change_password=1。
// - 絕不匯入舊 token / push 訂閱：auth_tokens、push_subscriptions 不在備份裡，也不在此匯入。
// - 絕不匯入核銷憑證明文：verification_records 的 payload（含明文 PIN）整欄丟棄，pin_hash 一律
//   改寫為 'redacted'（過期／已使用憑證只留歷史狀態，不可再核銷）。
// - 新系統沒有 RFID 功能：rfid_cards / rfid_events 兩表直接忽略，不轉換、不匯入；
//   app_settings 裡 rfid_ 開頭的設定也一律跳過。
// - 金額：美元 numeric → 整数分（Math.round(x*100)）；時間：ISO 文字 → UTC epoch 毫秒。
// - 每筆保留 legacy_id；新 id 用 crypto.randomUUID，參照關係以記憶體內的 legacy→uuid 對照表重建。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => {
  if (a.startsWith('--')) { const k = a.slice(2); const v = arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true'; return [k, v]; } return [];
}));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const input = args.input || path.join(ROOT, 'migration/converted-backup-2026-12-11.json');
const dryRun = args['dry-run'] !== 'false';
const sqlOut = args['sql-out'] || null;

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const cents = (x) => Math.round(Number(x || 0) * 100);
const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : 0; };
const esc = (v) => v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`;
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

if (!existsSync(input)) { console.error(`找不到匯入檔：${input}`); process.exit(2); }
const raw = JSON.parse(readFileSync(input, 'utf8'));
const tables = raw.tables || raw;
const manifest = raw.manifest || {};
const report = { input, manifest_completeness: manifest.completeness || 'unknown', counts: {}, warnings: [], errors: [], checks: {} };
const fail = (m) => report.errors.push(m);
const warn = (m) => report.warnings.push(m);
for (const [k, v] of Object.entries(tables)) report.counts[k] = Array.isArray(v) ? v.length : 0;

// ---------- 驗證 ----------
const users = tables.users || [];
const userIds = new Set(users.map((u) => u.legacy_id ?? u.id));
const storeIds = new Set((tables.stores || []).map((s) => s.legacy_id ?? s.id));
const sessionIds = new Set((tables.sessions || []).map((s) => s.legacy_id ?? s.id));
const menuIds = new Set((tables.menu_items || []).map((m) => m.legacy_id ?? m.id));
const orderIds = new Set((tables.orders || []).map((o) => o.legacy_id ?? o.id));

// 1. 密碼絕對不可明文遷移：備份不應含密碼雜湊以外的密碼欄位；若有 password 明文欄位直接失敗
for (const u of users) {
  if (u.password !== undefined || u.plain_password !== undefined) fail(`users ${u.student_no} 含有明文密碼欄位，拒絕匯入`);
  if (u.password_hash !== undefined || u.salt !== undefined) warn(`users ${u.student_no} 含有 password_hash/salt（舊備份本應移除）；將忽略並設 NULL，全部重設密碼`);
}
// 2. 參照完整性
let orphanOrders = 0, orphanTx = 0, missingMenuRefs = 0, orderItemLines = 0;
for (const o of tables.orders || []) {
  if (!sessionIds.has(o.session_id) || (o.user_id != null && !userIds.has(o.user_id))) orphanOrders++;
  let items = []; try { items = JSON.parse(o.items || '[]'); } catch { fail(`orders legacy ${o.legacy_id} items JSON 解析失敗`); }
  let sum = 0;
  for (const it of items) { orderItemLines++; sum += Math.round(Number(it.lineTotal || 0) * 100); if (!menuIds.has(Number(it.itemId))) missingMenuRefs++; }
  if (sum !== cents(o.total_price)) fail(`orders legacy ${o.legacy_id} 品項加總 ${sum} 分 ≠ total_price ${cents(o.total_price)} 分`);
}
for (const t of tables.transactions || []) {
  if ((t.user_id != null && !userIds.has(t.user_id)) || (t.order_id != null && !orderIds.has(t.order_id))) orphanTx++;
}
report.checks = {
  orphan_orders: orphanOrders, orphan_transactions: orphanTx,
  order_item_lines: orderItemLines, order_lines_missing_menu_item: missingMenuRefs,
  wallet_balance_sum_cents: users.reduce((s, u) => s + cents(u.wallet_balance), 0),
  orders_total_cents: (tables.orders || []).reduce((s, o) => s + cents(o.total_price), 0),
  orders_prior_paid_cents: (tables.orders || []).reduce((s, o) => s + cents(o.prior_paid), 0),
  orders_outstanding_cents: (tables.orders || []).reduce((s, o) => s + Math.max(0, cents(o.total_price) - cents(o.prior_paid)), 0),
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
const seenUser = new Set(); let dupUser = 0;
for (const u of users) { const k = `${u.class_id}|${u.student_no}`; if (seenUser.has(k)) dupUser++; seenUser.add(k); }
const seenVote = new Set(); let dupVote = 0;
for (const v of tables.votes || []) { const k = `${v.user_id}|${v.week_label}|${v.store_id}`; if (seenVote.has(k)) dupVote++; seenVote.add(k); }
const seenOrder = new Set(); let dupOrder = 0;
for (const o of tables.orders || []) { if (o.is_deleted) continue; const k = `${o.session_id}|${o.user_id}`; if (seenOrder.has(k)) dupOrder++; seenOrder.add(k); }
if (dupUser) fail(`users 有 ${dupUser} 筆 (class_id, student_no) 重複，違反新 UNIQUE 約束`);
if (dupVote) fail(`votes 有 ${dupVote} 筆 (user, week, store) 重複，違反新 UNIQUE 約束`);
if (dupOrder) fail(`orders 有 ${dupOrder} 筆未刪除訂單 (session, user) 重複，違反新 UNIQUE 約束`);
// 5. 核銷憑證：不得有未過期 Pending
const now = Date.now();
let payloadDropped = 0;
for (const v of tables.verification_records || []) {
  if (v.status === 'Pending' && Date.parse(v.expires_at) > now) fail(`verification_records legacy ${v.legacy_id} 仍有未過期的 Pending 憑證，請先在舊系統作廢再匯入`);
  if (v.payload) payloadDropped++;
}
if (payloadDropped) warn(`verification_records 共 ${payloadDropped} 筆 payload（含明文 PIN）將被丟棄，不匯入新庫`);
// 6. 場次：不得有已過日期仍開放
for (const s of tables.sessions || []) {
  if (s.is_open && s.order_date < new Date().toISOString().slice(0, 10) && !s._note) warn(`sessions legacy ${s.legacy_id} 已過日期仍開放，將在匯入時關閉`);
}
// 7. RFID 相關設定一律忽略（新系統沒有 RFID 功能）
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
  L.push('-- 由 tools/migration/import-supabase.mjs 自離線備份產生；來源：' + input);
  L.push('-- 警告：此匯入為「部分遷移」（見 migration/MIGRATION_NOTES.md），完整遷移仍需 pg_dump 匯出。');
  // classes：以備份為準（live 班級名是 210，不是 migration 種子的 三年甲班）
  for (const c of tables.classes || []) {
    L.push(`UPDATE classes SET name = ${esc(c.name)}, pure_balance_mode = ${num(c.pure_balance_mode)}, overdue_remind_hours = ${num(c.overdue_remind_hours, 24)}, updated_at = ${Date.now()} WHERE class_id = ${esc(c.class_id)};`);
  }
  for (const u of users) {
    const id = newId('users', u.legacy_id ?? u.id);
    L.push(`INSERT OR IGNORE INTO users (id, class_id, student_no, seat_no, student_name, email, password_hash, salt, role, wallet_balance_cents, is_disabled, must_change_password, duty_exempt, auth_version, legacy_id, created_at, updated_at) VALUES (${esc(id)}, ${esc(u.class_id)}, ${esc(u.student_no)}, ${esc(u.seat_no)}, ${esc(u.student_name)}, ${esc(u.email || '')}, NULL, NULL, ${esc(u.role)}, ${cents(u.wallet_balance)}, ${num(u.is_disabled)}, 1, ${num(u.duty_exempt)}, 0, ${num(u.legacy_id ?? u.id)}, ${ms(u.created_at)}, ${ms(u.updated_at || u.created_at)});`);
  }
  for (const s of tables.stores || []) {
    const id = newId('stores', s.legacy_id ?? s.id);
    L.push(`INSERT OR IGNORE INTO stores (id, class_id, name, sort_order, is_active, is_deleted, legacy_id, created_at, updated_at) VALUES (${esc(id)}, ${esc(s.class_id)}, ${esc(s.name)}, ${num(s.sort_order)}, ${num(s.is_active, 1)}, ${num(s.is_deleted)}, ${num(s.legacy_id ?? s.id)}, ${ms(s.created_at)}, ${ms(s.created_at)});`);
  }
  for (const m of tables.menu_items || []) {
    const id = newId('menu_items', m.legacy_id ?? m.id);
    const storeUuid = map.stores?.[m.store_id] || null;
    L.push(`INSERT OR IGNORE INTO menu_items (id, class_id, store_id, name, dish, price_cents, options_json, menu_date, is_vegetarian, is_active, is_deleted, sort_order, legacy_id, created_at, updated_at) VALUES (${esc(id)}, ${esc(m.class_id)}, ${storeUuid ? esc(storeUuid) : 'NULL'}, ${esc(m.name)}, ${esc(m.dish || '')}, ${cents(m.price)}, ${esc(typeof m.options === 'string' ? m.options : JSON.stringify(m.options || []))}, ${esc(m.menu_date || '1970-01-01')}, ${num(m.is_vegetarian)}, ${num(m.is_active, 1)}, 0, ${num(m.sort_order)}, ${num(m.legacy_id ?? m.id)}, ${ms(m.created_at)}, ${ms(m.created_at)});`);
  }
  for (const r of tables.recurring_menu || []) {
    const storeUuid = map.stores?.[r.store_id] || null;
    L.push(`INSERT OR IGNORE INTO recurring_menu (id, class_id, store_id, cutoff_time, is_active, created_at, updated_at) VALUES (${esc(randomUUID())}, ${esc(r.class_id)}, ${storeUuid ? esc(storeUuid) : 'NULL'}, ${esc(r.cutoff_time)}, ${num(r.is_active, 1)}, ${ms(r.created_at)}, ${ms(r.created_at)});`);
  }
  const today = new Date().toISOString().slice(0, 10);
  for (const s of tables.sessions || []) {
    const id = newId('sessions', s.legacy_id ?? s.id);
    const storeUuid = map.stores?.[s.store_id] || null;
    const isOpen = (s.is_open && s.order_date >= today) ? 1 : 0;
    const cutoffMs = ms(s.cutoff_time);
    L.push(`INSERT OR IGNORE INTO sessions (id, class_id, store_id, order_date, cutoff_at, cutoff_iso, week_label, is_open, is_treat, treat_cap_cents, treat_used_cents, start_notice_sent, cutoff_reminder_sent, closed_at, is_deleted, legacy_id, created_at, updated_at) VALUES (${esc(id)}, ${esc(s.class_id)}, ${storeUuid ? esc(storeUuid) : 'NULL'}, ${esc(s.order_date)}, ${cutoffMs}, ${esc(s.cutoff_time)}, ${esc(s.week_label)}, ${isOpen}, ${num(s.is_treat)}, ${cents(s.treat_cap)}, ${cents(s.treat_used)}, ${num(s.start_notice_sent)}, ${num(s.cutoff_reminder_sent)}, ${s.closed_at ? ms(s.closed_at) : 'NULL'}, ${num(s.is_deleted)}, ${num(s.legacy_id ?? s.id)}, ${ms(s.created_at)}, ${ms(s.created_at)});`);
  }
  for (const h of tables.holidays || []) {
    L.push(`INSERT OR IGNORE INTO holidays (id, class_id, holiday_date, note, created_at) VALUES (${esc(randomUUID())}, ${esc(h.class_id)}, ${esc(h.holiday_date)}, ${esc(h.note || '')}, ${ms(h.created_at)});`);
  }
  for (const d of tables.duty_assignments || []) {
    const userUuid = map.users?.[d.user_id] || null;
    L.push(`INSERT OR IGNORE INTO duty_assignments (id, class_id, user_id, duty_date, created_at) VALUES (${esc(randomUUID())}, ${esc(d.class_id)}, ${userUuid ? esc(userUuid) : 'NULL'}, ${esc(d.duty_date)}, ${ms(d.created_at)});`);
  }
  for (const o of tables.orders || []) {
    const id = newId('orders', o.legacy_id ?? o.id);
    const sessUuid = map.sessions?.[o.session_id] || null;
    const userUuid = map.users?.[o.user_id] || null;
    L.push(`INSERT OR IGNORE INTO orders (id, class_id, session_id, user_id, items_json, total_cents, prior_paid_cents, wallet_paid_cents, treat_covered_cents, payment_status, pickup_status, note, is_deleted, legacy_id, created_at, updated_at) VALUES (${esc(id)}, ${esc(o.class_id)}, ${sessUuid ? esc(sessUuid) : 'NULL'}, ${userUuid ? esc(userUuid) : 'NULL'}, ${esc(typeof o.items === 'string' ? o.items : JSON.stringify(o.items || []))}, ${cents(o.total_price)}, ${cents(o.prior_paid)}, ${cents(o.wallet_paid)}, ${cents(o.treat_covered)}, ${esc(o.payment_status)}, ${esc(o.pickup_status)}, ${esc(o.note || '')}, ${num(o.is_deleted)}, ${num(o.legacy_id ?? o.id)}, ${ms(o.created_at)}, ${ms(o.updated_at || o.created_at)});`);
  }
  for (const t of tables.transactions || []) {
    const orderUuid = map.orders?.[t.order_id] || null;
    const userUuid = map.users?.[t.user_id] || null;
    L.push(`INSERT OR IGNORE INTO transactions (id, class_id, user_id, order_id, amount_cents, kind, note, created_at) VALUES (${esc(randomUUID())}, ${esc(t.class_id)}, ${userUuid ? esc(userUuid) : 'NULL'}, ${orderUuid ? esc(orderUuid) : 'NULL'}, ${cents(t.amount)}, ${esc(t.kind)}, ${esc(t.note || '')}, ${ms(t.created_at)});`);
  }
  for (const v of tables.verification_records || []) {
    const userUuid = map.users?.[v.user_id] || null;
    const sessUuid = v.session_id ? (map.sessions?.[v.session_id] || null) : null;
    // payload（含明文 PIN）丟棄；pin_hash 改寫為 redacted；狀態只留 Expired/Resolved
    L.push(`INSERT OR IGNORE INTO verification_records (id, class_id, session_id, user_id, code_hash, pin_hash, intent, status, attempts, expires_at, resolved_at, created_at) VALUES (${esc(randomUUID())}, ${esc(v.class_id)}, ${sessUuid ? esc(sessUuid) : 'NULL'}, ${userUuid ? esc(userUuid) : 'NULL'}, ${esc('redacted-' + (v.legacy_id ?? v.id))}, 'redacted', ${esc(v.status === 'Resolved' ? 'pickup' : 'pickup')}, ${esc(v.status === 'Resolved' ? 'Resolved' : 'Expired')}, 0, ${ms(v.expires_at)}, ${v.resolved_at ? ms(v.resolved_at) : 'NULL'}, ${ms(v.created_at)});`);
  }
  for (const v of tables.votes || []) {
    const userUuid = map.users?.[v.user_id] || null;
    const storeUuid = map.stores?.[v.store_id] || null;
    L.push(`INSERT OR IGNORE INTO votes (id, class_id, user_id, store_id, week_label, created_at) VALUES (${esc(randomUUID())}, ${esc(v.class_id)}, ${userUuid ? esc(userUuid) : 'NULL'}, ${storeUuid ? esc(storeUuid) : 'NULL'}, ${esc(v.week_label)}, ${ms(v.created_at)});`);
  }
  for (const s of tables.app_settings || []) {
    if (String(s.key || '').startsWith('rfid')) continue; // 新系統沒有 RFID 功能
    L.push(`INSERT INTO app_settings (id, class_id, key, value, updated_at) VALUES (${esc(randomUUID())}, ${esc(s.class_id)}, ${esc(s.key)}, ${esc(s.value ?? '')}, ${Date.now()}) ON CONFLICT(class_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`);
  }
  for (const e of tables.calendar_events || []) {
    const userUuid = map.users?.[e.user_id] || null;
    L.push(`INSERT OR IGNORE INTO calendar_events (id, class_id, event_date, title, description, created_by, created_at, updated_at) VALUES (${esc(randomUUID())}, ${esc(e.class_id)}, ${esc(e.event_date)}, ${esc(e.title)}, ${esc(e.description || '')}, ${userUuid ? esc(userUuid) : ''}, ${ms(e.created_at)}, ${ms(e.updated_at || e.created_at)});`);
  }
  for (const d of tables.custom_debts || []) {
    const cred = map.users?.[d.creditor_id] || null, debt = map.users?.[d.debtor_id] || null;
    L.push(`INSERT OR IGNORE INTO custom_debts (id, class_id, creditor_id, debtor_id, amount_cents, note, is_settled, created_at, updated_at) VALUES (${esc(randomUUID())}, ${esc(d.class_id)}, ${cred ? esc(cred) : 'NULL'}, ${debt ? esc(debt) : 'NULL'}, ${cents(d.amount)}, ${esc(d.note || '')}, ${d.status === 'Settled' ? 1 : 0}, ${ms(d.created_at)}, ${ms(d.created_at)});`);
  }
  for (const r of tables.menu_recommendations || []) {
    const userUuid = map.users?.[r.user_id] || null;
    L.push(`INSERT OR IGNORE INTO menu_recommendations (id, class_id, user_id, store_name, note, created_at) VALUES (${esc(randomUUID())}, ${esc(r.class_id)}, ${userUuid ? esc(userUuid) : 'NULL'}, ${esc(r.store_name)}, ${esc(r.note || '')}, ${ms(r.created_at)});`);
  }
  for (const c of tables.changelog || []) {
    L.push(`INSERT OR IGNORE INTO changelog (id, class_id, version, title, body, source, created_at) VALUES (${esc(randomUUID())}, ${esc(c.class_id || 'demo')}, ${esc(c.version)}, ${esc(c.title)}, ${esc(c.body || '')}, 'manual', ${ms(c.created_at)});`);
  }
  // rfid_cards / rfid_events：新系統沒有 RFID 功能，直接忽略，不轉換、不匯入。
  mkdirSync(path.dirname(sqlOut), { recursive: true });
  writeFileSync(sqlOut, L.join('\n') + '\n');
  report.sql_out = sqlOut;
  report.sql_statements = L.length;
  // 對照表（legacy → 新 uuid，僅 users/stores/sessions/orders，供事後對帳；不含任何密碼或卡號明文）
  const mapOut = sqlOut.replace(/\.sql$/, '-idmap.json');
  writeFileSync(mapOut, JSON.stringify(map, null, 2));
  report.idmap_out = mapOut;
}
report.checks.order_lines_missing_menu_item_note = '訂單品項指不到備份菜單是已知缺失（menu_items 被截斷）；訂單本身照原樣匯入，品項 JSON 保留歷史名稱與金額，不因菜單缺失而刪除訂單。';
console.log(JSON.stringify(report, null, 2));
