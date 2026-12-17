import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const root = new URL('..', import.meta.url).pathname;
const app = fs.readFileSync(root + 'frontend/app.js', 'utf8');
const css = fs.readFileSync(root + 'frontend/styles.css', 'utf8');
const core = fs.readFileSync(root + 'worker/src/handlers-core.js', 'utf8');
const admin = fs.readFileSync(root + 'worker/src/handlers-admin.js', 'utf8');
const db = fs.readFileSync(root + 'worker/src/db.js', 'utf8');

// 擷取共用訂單呈現函式，以合成資料實際 render（等效 jsdom 的 HTML 驗證）
const start = app.indexOf('function normalizeOptionDisplay');
const end = app.indexOf('\nconst state = {', start);
assert(start >= 0 && end > start, '找不到訂單呈現函式');
const ctx = {
  esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
  money: (n) => '$' + (Math.round(Number(n || 0) * 100) / 100).toLocaleString('zh-Hant-TW'),
};
vm.createContext(ctx);
vm.runInContext(app.slice(start, end) + '\nthis.orderCardHtml = orderCardHtml;', ctx);

const html = ctx.orderCardHtml({
  orderDate: '2026-12-14', storeName: '測試店<script>',
  paymentStatus: 'PartiallyPaid', pickupStatus: 'Pending',
  totalPrice: 185, outstanding: 85,
  note: '<img src=x onerror=alert(1)> 少辣',
  lines: [
    { name: '乾麵', quantity: 2, unitPrice: 70, lineTotal: 140, options: [
      { name: '大辣<script>', group: '辣度', price: 0 },
      { name: '加蛋', group: '', price: 15 },
    ] },
    { name: '紅茶', quantity: 1, unitPrice: 45, lineTotal: 45, options: [
      { name: '少冰', group: '冰量', price: 0 },
    ] },
  ],
}, { actions: '<button>結帳</button>' });

assert(html.includes('部分繳費') && html.includes('未取餐'), '狀態須中文徽章');
assert(html.includes('乾麵') && html.includes('× 2') && html.includes('單價 $70') && html.includes('小計 $140'), '品項數量單價小計');
assert(html.includes('辣度：') && html.includes('大辣&lt;script&gt;'), '選項群組與名稱須顯示且跳脫');
assert(html.includes('加蛋') && html.includes('+$15'), '加價選項須顯示金額');
assert(!html.includes('+$0'), '0 元選項不可顯示 +0');
assert(html.includes('order-note') && html.includes('備註') && html.includes('&lt;img'), '備註獨立區塊且 XSS 跳脫');
assert(!html.includes('<img') && !html.includes('<script>'), '不可有未跳脫 HTML');
assert(html.includes('總額 <b>$185</b>') && html.includes('待繳 <b>$85</b>'), '總額與待繳');
assert((html.match(/option-tag/g) || []).length === 3, '選項逐個標籤');

const paid = ctx.orderCardHtml({ orderDate: '2026-12-13', storeName: '店', paymentStatus: 'PaidWallet', pickupStatus: 'PickedUp', totalPrice: 60, outstanding: 0, note: '', lines: [{ name: '飯', quantity: 1, unitPrice: 60, lineTotal: 60, options: [] }] });
assert(paid.includes('已繳') && paid.includes('已取餐') && !paid.includes('order-note'), '已繳/已取餐且無備註不佔版面');

// 核銷頁分區與分組
for (const text of ['1. 掃描 QR', '2. 輸入 4 位 PIN', '3. 輸入座號', '今日訂單（取餐優先）', '歷史／其他未繳訂單', '錢包餘額', '總欠費']) {
  assert(app.includes(text), `核銷頁缺少：${text}`);
}
assert(app.includes('orderCardHtml(o)') && app.includes("title: `${o.seatNo"), '我的訂單/總覽須用同一訂單卡');
assert(!app.includes("esc(o.paymentStatus) · 取餐"), '不可再顯示英文狀態擠一行');
assert(css.includes('.order-note') && css.includes('.option-tag') && css.includes('.verify-method'), 'CSS 須含核銷/備註/選項樣式');

// 後端明細欄位
assert(db.includes('export function orderLines') && db.includes('lineTotal') && db.includes('normalizeOptionSnapshot'), 'orderLines 須含小計與選項群組');
assert(core.includes('lines: orderLines(o), note: o.note'), '錢包訂單須回 lines/note');
assert(admin.includes('normalizeDayOptions(storeId, rawItems[idx]'), '總覽訂單 lines 選項須正規化');

console.log('test-verify-order-detail: PASS');
