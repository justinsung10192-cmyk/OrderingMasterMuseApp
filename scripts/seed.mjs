// Seed 腳本：用舊 supabase/schema.sql 的種子資料產生測試資料（37 組帳號、示範店家／菜單）。
// 用法：node scripts/seed.mjs [--out seed.sql] [--apply-local]
//  - 預設只輸出 SQL 到 stdout（或 --out 指定檔案），不寫入任何資料庫。
//  - --apply-local 時以 `npx wrangler d1 execute ordering-master-db --local --file <seed.sql>` 套用到本機 D1。
// 帳號（照舊系統，一字不改）：
//  - 37 組帳號座號 01–37，姓名「同學01」–「同學37」，預設密碼一律 lunch1234，
//    首次登入強制改姓名與密碼（must_change_password=1）。
//  - 密碼雜湊與舊種子完全一致：PBKDF2-SHA256 100000 次，salt 為字串
//    '3f9c2e7a1b5d8f0e6a4c2b8d9e7f1a3c'（當 UTF-8 位元組），雜湊值
//    ebcc41fc7a43d42d6b6b61b1817574e0ec01880db44ae9a58c926b883d03e537。
//    本腳本會先驗算，算不出此值就直接失敗，絕不寫出錯誤的種子。
//  - 座號 05 為 Admin（舊 schema.sql L326–327 最終狀態；註解稱 01 是管理員是舊文件錯誤）。
import { pbkdf2Sync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const applyLocal = args.includes('--apply-local');

const CLASS_ID = 'demo';
const CLASS_NAME = '三年甲班';
const ADMIN_SEAT = '05';
const DEFAULT_PASSWORD = 'lunch1234';
const DEFAULT_SALT = '3f9c2e7a1b5d8f0e6a4c2b8d9e7f1a3c';
const DEFAULT_HASH = 'ebcc41fc7a43d42d6b6b61b1817574e0ec01880db44ae9a58c926b883d03e537';

// 驗算：舊系統 Node 端 pbkdf2Sync(password, salt字串, 100000, 32, 'sha256')
const computed = pbkdf2Sync(DEFAULT_PASSWORD, DEFAULT_SALT, 100000, 32, 'sha256').toString('hex');
if (computed !== DEFAULT_HASH) {
  console.error(`預設密碼雜湊驗算失敗：算出 ${computed}，預期 ${DEFAULT_HASH}。停止產生 seed。`);
  process.exit(1);
}

function sqlStr(v) { return "'" + String(v).replace(/'/g, "''") + "'"; }

const lines = [];
lines.push('-- OrderingMasterMuseApp seed（來自舊 supabase/schema.sql 種子資料）');
lines.push('-- 產生時間：' + new Date().toISOString());
lines.push(`INSERT INTO classes (id, class_id, name, votes_per_week, overdue_remind_hours, settlement_cutoff, pure_balance_mode, created_at, updated_at) VALUES ('seed-class', ${sqlStr(CLASS_ID)}, ${sqlStr(CLASS_NAME)}, 3, 24, '15:00', 0, 0, 0) ON CONFLICT(class_id) DO NOTHING;`);
lines.push(`INSERT INTO app_settings (id, class_id, key, value, updated_at) VALUES ('seed-announcement', ${sqlStr(CLASS_ID)}, 'announcement', '歡迎使用訂餐通！', 0) ON CONFLICT(class_id, key) DO NOTHING;`);

for (let n = 1; n <= 37; n++) {
  const seat = String(n).padStart(2, '0');
  const id = `seed-user-${seat}`;
  const isAdmin = seat === ADMIN_SEAT;
  const role = isAdmin ? 'Admin' : 'Student';
  const name = `同學${seat}`;
  // 欄位順序：wallet_balance_cents=0, must_change_password=<redacted>, is_disabled=0（舊種子皆為 false；勿寫 1，否則全部帳號無法登入）, auth_version=0, created_at=0, updated_at=0
  lines.push(`INSERT INTO users (id, class_id, student_no, seat_no, student_name, role, password_hash, salt, wallet_balance_cents, must_change_password, is_disabled, auth_version, created_at, updated_at) VALUES (${sqlStr(id)}, ${sqlStr(CLASS_ID)}, ${sqlStr(seat)}, ${sqlStr(seat)}, ${sqlStr(name)}, ${sqlStr(role)}, ${sqlStr(DEFAULT_HASH)}, ${sqlStr(DEFAULT_SALT)}, 0, 1, 0, 0, 0, 0) ON CONFLICT(class_id, student_no) DO NOTHING;`);
}

const stores = [
  ['seed-store-1', '麥味登'],
  ['seed-store-2', '八方雲集'],
  ['seed-store-3', '五十嵐'],
];
for (const [id, name] of stores) {
  lines.push(`INSERT INTO stores (id, class_id, name, is_active, created_at, updated_at) VALUES (${sqlStr(id)}, ${sqlStr(CLASS_ID)}, ${sqlStr(name)}, 1, 0, 0) ON CONFLICT(id) DO NOTHING;`);
}
// 品項與客製選項照舊 schema.sql L337–349 的示範菜單（價格以分為單位）
// 品項與客製選項照舊 schema.sql L337–349 的示範菜單；options 為扁平陣列
// [{name, price}]（price 為元；可含 required/group 做必選群組），與舊系統格式一致。
const items = [
  ['seed-item-1', 'seed-store-1', '火腿蛋吐司', 4500, '', '[{"name":"不加美乃滋","price":0},{"name":"加起司","price":10}]'],
  ['seed-item-2', 'seed-store-1', '奶茶', 3000, '', '[{"name":"無糖","price":0},{"name":"半糖","price":0},{"name":"全糖","price":0},{"name":"去冰","price":0}]'],
  ['seed-item-3', 'seed-store-2', '招牌鍋貼（10顆）', 7000, '', '[{"name":"加辣","price":0}]'],
  ['seed-item-4', 'seed-store-2', '酸辣湯', 3500, '', '[]'],
  ['seed-item-5', 'seed-store-3', '珍珠奶茶', 5500, '', '[{"name":"無糖","price":0},{"name":"微糖","price":0},{"name":"半糖","price":0},{"name":"加布丁","price":15}]'],
];
for (const [id, storeId, name, priceCents, dish, options] of items) {
  lines.push(`INSERT INTO menu_items (id, class_id, store_id, name, price_cents, dish, options_json, is_active, created_at, updated_at) VALUES (${sqlStr(id)}, ${sqlStr(CLASS_ID)}, ${sqlStr(storeId)}, ${sqlStr(name)}, ${priceCents}, ${sqlStr(dish)}, ${sqlStr(options)}, 1, 0, 0) ON CONFLICT(id) DO NOTHING;`);
}
lines.push(`INSERT INTO changelog (id, class_id, version, title, body, source, created_at) VALUES ('seed-changelog-1', ${sqlStr(CLASS_ID)}, '1.0.0', 'v1 上線', '新系統第一版：登入、訂餐、錢包、核銷、管理後台。', 'seed', 0) ON CONFLICT(id) DO NOTHING;`);

const sql = lines.join('\n') + '\n';
if (outFile) { writeFileSync(outFile, sql); console.log(`seed SQL 已寫入 ${outFile}（${lines.length} 句）`); }
else process.stdout.write(sql);

if (applyLocal) {
  const file = outFile || '/tmp/ordering-seed.sql';
  if (!outFile) writeFileSync(file, sql);
  console.log('套用到本機 D1…');
  execSync(`npx wrangler d1 execute ordering-master-db --local --file "${file}"`, { stdio: 'inherit' });
  console.log('完成。');
}
console.log('37 組帳號預設密碼皆為 lunch1234（雜湊已驗算與舊種子一致），首次登入強制改姓名與密碼；座號 05 為 Admin。');
