// 每日菜單爬蟲匯入測試（2027-01-02）：批次寫入正確性/速度、重跑 upsert、
// 已刪除場次不重建。需 wrangler dev 8787（先跑 validate，管理員 05/AdminPass123）。
// 來源廠商清單即時查詢需網路，設 CRAWL_LIVE=1 才跑（學校網站該月家數不固定，不寫死）。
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
await gas('pushSubscribe', { endpoint: `https://push.example.test/crawl-test-admin-${Date.now()}`, keys: { p256dh: 'x', auth: 'y' } }, admin);

const vendor = `爬蟲測試${Date.now().toString(36)}`;
const entries = [];
for (let d = 1; d <= 22; d++) {
  entries.push({ date: `2027-03-${String(d).padStart(2, '0')}`, items: [1, 2, 3].map((i) => ({ name: `品項${i}`, price: 60 + i * 5 })) });
}
const t0 = Date.now();
const r1 = res(await gas('adminImportVendorMenu', { storeName: vendor, entries }, admin));
const elapsed = Date.now() - t0;
check('整月匯入 66 品項', r1.saved === 66 && r1.createdItems === 66, JSON.stringify(r1));
check('建立 22 個草稿場次', r1.createdSessions === 22, JSON.stringify(r1));
console.log(`  匯入耗時 ${elapsed}ms（66 品項+22 場次，batch 寫入）`);
check('匯入耗時 < 5000ms', elapsed < 5000, `${elapsed}ms`);

const r2 = res(await gas('adminImportVendorMenu', { storeName: vendor, entries: entries.map((e) => ({ ...e, items: e.items.map((i) => ({ ...i, price: i.price + 1 })) })) }, admin));
check('重跑 upsert 不重複新增', r2.saved === 66 && r2.createdItems === 0 && r2.createdSessions === 0, JSON.stringify(r2));
const price = sql(`SELECT price_cents FROM menu_items WHERE name='${vendor}-品項1' AND menu_date='2027-03-01' AND is_deleted=0`);
check('重跑價格已更新', price === '6600', price);
const dup = sql(`SELECT count(*) FROM (SELECT 1 FROM menu_items WHERE name LIKE '${vendor}-%' AND is_deleted=0 GROUP BY name, menu_date HAVING count(*)>1)`);
check('無重複品項列', dup === '0', dup);

// 已刪除場次不重建：刪 3/1 內訂場次後重匯，該日不應再建場次
sql(`UPDATE sessions SET is_deleted=1 WHERE order_date='2027-03-01' AND store_id IN (SELECT id FROM stores WHERE name='內訂')`);
const r3 = res(await gas('adminImportVendorMenu', { storeName: vendor, entries: [entries[0]] }, admin));
check('已刪除場次不重建', r3.createdSessions === 0, JSON.stringify(r3));

// 同批重複品項後者覆蓋
const r4 = res(await gas('adminImportVendorMenu', { storeName: vendor, entries: [{ date: '2027-03-02', items: [{ name: '品項1', price: 70 }, { name: '品項1', price: 71 }] }] }, admin));
const p4 = sql(`SELECT price_cents FROM menu_items WHERE name='${vendor}-品項1' AND menu_date='2027-03-02' AND is_deleted=0`);
check('同批重複後者覆蓋', r4.saved === 2 && p4 === '7100', `${JSON.stringify(r4)} price=${p4}`);

if (process.env.CRAWL_LIVE === '1') {
  const v = res(await gas('lunchCrawlVendors', {}, admin));
  check('爬蟲廠商清單有回傳', Array.isArray(v.vendors) && v.vendors.length > 0, JSON.stringify(v).slice(0, 200));
  console.log('  來源當月廠商:', (v.vendors || []).map((x) => x.vendor).join('、'), v.month);
  const bad = await gas('lunchCrawlMenu', { vendor: '不存在的廠商XYZ', month: v.month }, admin);
  check('指定不存在廠商明確報錯（不抓第一家）', !ok(bad), JSON.stringify(bad.body).slice(0, 200));
}

// 清理測試資料
sql(`DELETE FROM menu_items WHERE name LIKE '${vendor}-%'; DELETE FROM sessions WHERE order_date>='2027-03-01' AND order_date<='2027-03-22' AND store_id IN (SELECT id FROM stores WHERE name='內訂') AND id NOT IN (SELECT session_id FROM orders);`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
