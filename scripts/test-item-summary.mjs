import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const root = new URL('..', import.meta.url).pathname;
const app = fs.readFileSync(root + 'frontend/app.js', 'utf8');
const css = fs.readFileSync(root + 'frontend/styles.css', 'utf8');
const admin = fs.readFileSync(root + 'worker/src/handlers-admin.js', 'utf8');
const start = app.indexOf('function itemSummaryHtml');
const end = app.indexOf('\nconst state = {', start);
assert(start >= 0 && end > start, '找不到品項整理函式');
const ctx = {
  esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
  money: (n) => '$' + (Math.round(Number(n || 0) * 100) / 100).toLocaleString('zh-Hant-TW'),
};
vm.createContext(ctx);
vm.runInContext(app.slice(start, end) + '\nthis.itemSummaryHtml = itemSummaryHtml; this.itemSummaryText = itemSummaryText;', ctx);
const d = { date: '2026-12-14', itemSummary: {
  date: '2026-12-14', orderCount: 3, totalQuantity: 6, totalAmount: 400, itemTotalAmount: 400,
  differenceCents: 0, differenceAmount: 0, treatCovered: 50, netAmount: 350,
  stores: [
    { storeName: '甲店<script>', orderCount: 2, totalQuantity: 5, totalAmount: 340, itemTotalAmount: 340, differenceCents: 0, treatCovered: 50, netAmount: 290,
      items: [
        { name: '乾麵', quantity: 3, unitPrice: 70, subtotal: 210, options: [{ group: '辣度', name: '大辣', price: 0 }] },
        { name: '乾麵', quantity: 1, unitPrice: 85, subtotal: 85, options: [{ group: '辣度', name: '小辣', price: 0 }, { group: '', name: '加蛋', price: 15 }] },
        { name: '紅茶', quantity: 1, unitPrice: 45, subtotal: 45, options: [] },
      ],
      notes: [{ seatNo: '05', studentName: '測試', note: '<b>不要香菜</b>', items: '乾麵（大辣）' }] },
    { storeName: '乙店', orderCount: 1, totalQuantity: 1, totalAmount: 60, itemTotalAmount: 60, differenceCents: 0, treatCovered: 0, netAmount: 60,
      items: [{ name: '飯', quantity: 1, unitPrice: 60, subtotal: 60, options: [] }], notes: [] },
  ],
}};
const html = ctx.itemSummaryHtml(d);
assert(html.includes('2026-12-14 品項整理') && html.includes('複製品項整理'), '標題與複製按鈕');
assert(html.includes('全日 3 筆') && html.includes('共 6 份') && html.includes('總額 <b>$400</b>'), '全日總計');
assert(html.includes('請客折抵 $50') && html.includes('折抵後 $350'), '請客折抵標示');
assert((html.match(/乾麵/g) || []).length >= 2 && html.includes('大辣') && html.includes('小辣') && html.includes('加蛋'), '不同選項組合分列');
assert(html.includes('甲店&lt;script&gt;') && html.includes('&lt;b&gt;不要香菜&lt;/b&gt;'), '店名備註 XSS 跳脫');
assert(!html.includes('<script>') && !html.includes('<b>不要'), '不可有未跳脫 HTML');
assert(html.includes('備註（1 筆）') && html.includes('05 測試'), '備註集中列出');
const text = ctx.itemSummaryText(d);
assert(text.includes('【2026-12-14 品項整理】') && text.includes('- 乾麵 × 3（辣度：大辣） $210'), '複製文字品項');
assert(text.includes('備註：') && text.includes('不要香菜') && text.includes('總額 $400'), '複製文字備註總額');
const empty = ctx.itemSummaryHtml({ date: '2026-12-15', itemSummary: { date: '2026-12-15', orderCount: 0, stores: [] } });
assert(empty.includes('尚無訂單'), '空狀態');
// 後端聚合：全部訂單、選項簽名分組、請客與差額欄位
for (const t of ['itemSummaryByStore', 'JSON.stringify([i.itemId', 'treatCoveredCents', 'differenceCents', 'itemSummary: {']) assert(admin.includes(t), `後端缺少 ${t}`);
assert(app.includes('dashboardOrdersExpanded') && app.includes('顯示全部'), '明細可展開全部');
assert(!app.includes('(d.orders || []).slice(0, 30).map'), '明細不可固定只顯示 30 筆');
assert(css.includes('.item-summary-store') && css.includes('.item-summary-row'), 'CSS 品項整理樣式');
console.log('test-item-summary PASS');
