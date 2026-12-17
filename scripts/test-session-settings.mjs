import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const root = new URL('..', import.meta.url).pathname;
const read = (p) => fs.readFileSync(root + p, 'utf8');
const app = read('frontend/app.js');
const css = read('frontend/styles.css');
const lib = read('worker/src/lib.js');
const admin = read('worker/src/handlers-admin.js');
const core = read('worker/src/handlers-core.js');

// 週別必須與舊系統一致（2026-12-14 = W51，不是新算法誤算的 W50）
const weekStart = app.indexOf('function mondayOfDate');
const weekEnd = app.indexOf('function defaultNewSessionDate');
assert(weekStart >= 0 && weekEnd > weekStart);
const ctx = { console };
vm.createContext(ctx);
vm.runInContext(app.slice(weekStart, weekEnd), ctx);
assert.equal(ctx.weekLabelOf('2026-09-07'), '2026-W37');
assert.equal(ctx.weekLabelOf('2026-12-07'), '2026-W50');
assert.equal(ctx.weekLabelOf('2026-12-13'), '2026-W50');
assert.equal(ctx.weekLabelOf('2026-12-14'), '2026-W51');
assert.equal(ctx.weekLabelOf('2026-12-21'), '2026-W52');
assert.equal(ctx.weekLabelOf('2027-01-04'), '2027-W2');
assert.deepEqual([...ctx.weekDates('2026-W51')], ['2026-12-14','2026-12-15','2026-12-16','2026-12-17','2026-12-18','2026-12-19','2026-12-20']);
assert.equal(ctx.shiftWeekLabel('2026-W51', -1), '2026-W50');
assert.equal(ctx.shiftWeekLabel('2026-W51', 1), '2026-W52');
assert(lib.includes('1 月 1 日所在週的週一'), '後端週別基準須與舊系統一致');
assert(admin.includes('order_date >= ? AND order_date <= ?'), '週作用須以日期範圍涵蓋錯誤標籤場次');
assert(admin.includes('adminReopenSession'), '關閉場次須可重新開放');
assert(admin.includes('MENU_EMPTY') && core.includes('MENU_EMPTY'), '空菜單須有明確警告／錯誤');
assert(core.includes('s.is_open = 1 AND s.closed_at IS NULL'), '學生 bootstrap 不可含草稿／已關閉場次');

// renderAdmin：排程 7 天、狀態、空菜單、sticky 工具列在內容前
const renderStart = app.indexOf('function renderAdmin()');
const renderEnd = app.indexOf('function renderVerifyResult');
assert(renderStart >= 0 && renderEnd > renderStart);
const state = {
  adminTab: 'schedule', menuSearch: '', menuOpen: new Set(), menuSearchClosed: new Set(), userSearch: '',
  admin: {
    schedule: {
      weekLabel: '2026-W51', friendlyLabel: '下週 12/14–12/20', today: '2026-12-13',
      dates: ctx.weekDates('2026-W51'), holidayDates: ['2026-12-19'],
      summary: { total: 2, open: 1, draft: 1, cutoff: 0, closed: 0, emptyMenu: 1, orders: 3 },
      stores: [{ storeId: 's1', name: '內訂', isActive: true, generalMenuCount: 0, dailyMenuCounts: {}, menuCountsByDate: {} }],
      recurring: [{ storeId: 's1', storeName: '內訂', cutoffTime: '10:00', storeIsActive: true, generalMenuCount: 0 }],
      sessions: [
        { sessionId: 'a', storeId: 's1', storeName: '內訂', orderDate: '2026-12-14', cutoffTime: '2026-12-14T02:00:00.000Z', status: 'draft', statusLabel: '草稿', isOpen: false, isClosed: false, hasMenu: true, menuCount: 10, orderCount: 0, isTreat: false },
        { sessionId: 'b', storeId: 's1', storeName: '內訂', orderDate: '2026-12-19', cutoffTime: '2026-12-19T02:00:00.000Z', status: 'open', statusLabel: '開放中', isOpen: true, isClosed: false, hasMenu: false, menuCount: 0, orderCount: 3, isHoliday: true, isTreat: true, treatCap: 80, treatUsed: 20 },
      ],
    },
    catalog: { stores: [{ storeId: 's1', name: '內訂', isActive: true }], items: [] },
    daily: { month: '2026-12', items: [], sessions: [], emptySessionCount: 1, days: [{ date: '2026-12-19', weekday: '週六', isHoliday: true, items: [], sessions: [{ sessionId: 'b', storeName: '內訂', statusLabel: '開放中', cutoffTime: '2026-12-19T02:00:00.000Z', menuCount: 0, orderCount: 0, hasMenu: false }] }] },
    users: { totalWalletBalance: 0, nonzeroWalletCount: 0, walletAccountCount: 1, users: [{ id: 'u1', seatNo: '01', studentNo: '01', name: 'TEST', role: 'Student', walletBalance: 0 }] },
  },
};
const renderCtx = {
  console, state,
  esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  money: (n) => '$' + Number(n || 0),
  roleLabel: (r) => r,
  fmtTaipeiTime: () => '',
  tempAdminStatusHtml: () => '',
  weekdayName: (d) => ['週日','週一','週二','週三','週四','週五','週六'][new Date(d + 'T00:00:00Z').getUTCDay()],
  formatTaipeiHHmm: () => '10:00', formatCutoffLabel: () => '10:00',
  taipeiToday: () => '2026-12-13',
  weekDates: ctx.weekDates,
  formatTaipeiDateTime: () => '2026/12/13 10:00',
};
vm.createContext(renderCtx);
vm.runInContext(app.slice(renderStart, renderEnd), renderCtx);
let html = renderCtx.renderAdmin();
for (const d of ctx.weekDates('2026-W51')) assert(html.includes(d), `排程須顯示完整 7 天：缺 ${d}`);
assert(html.includes('下週 12/14–12/20') && html.includes('2026-W51'));
assert(html.includes('空菜單') && html.includes('放假') && html.includes('草稿') && html.includes('開放中'));
assert(html.indexOf('sticky-toolbar admin-toolbar') < html.indexOf('週排程'), '排程常用按鈕須在內容前');
for (const action of ['add-session','publish-week','set-week-cutoff','schedule-prev-week','schedule-this-week','schedule-next-week','admin-tab-jump']) {
  assert(html.includes(`data-action="${action}"`), `排程工具列缺 ${action}`);
}
assert(html.includes('id="rec-cutoff" type="time" class="field" value="10:00"'));
state.adminTab = 'menu'; html = renderCtx.renderAdmin();
assert(html.indexOf('id="menu-search"') < html.indexOf('菜單目錄'), '菜單搜尋須在上方');
assert(html.includes('menu-expand-all') && html.includes('menu-collapse-all'));
state.adminTab = 'daily'; html = renderCtx.renderAdmin();
assert(html.indexOf('daily-add-item') < html.indexOf('每日菜單（內訂）'), '每日菜單常用按鈕須在內容前');
assert(html.includes('空菜單') && html.includes('手動新增品項'));
state.adminTab = 'users'; html = renderCtx.renderAdmin();
assert(html.indexOf('id="user-search"') < html.indexOf('帳號管理'), '帳號搜尋須在上方');

// CSS：sticky、按鈕尺寸、safe-area 底部導覽不被工具列取代
assert(/\.sticky-toolbar\{[^}]*position:sticky/.test(css), '常用工具列須 sticky');
assert(/\.admin-tabs\{[^}]*position:sticky/.test(css), '管理分頁須 sticky');
assert(/\.sticky-toolbar \.btn\{[^}]*min-height:48px/.test(css), '工具列按鈕至少 48px');
assert(/\.btn\{[^}]*min-height:50px/.test(css), '一般按鈕至少 50px');
assert(css.includes('env(safe-area-inset-bottom'), '須保留 safe-area');
assert(app.includes("data-action=\"jump\"") && app.includes("a === 'jump'"), '快速跳轉須有 handler');
assert(app.includes('openWeekCutoffModal') && app.includes('openMoveSessionModal'), '整週截止／搬移須用 modal 保留輸入');
assert(!app.includes("prompt('整週截止時間"), '整週截止不可再用 prompt');
assert(!app.includes("prompt('搬移到的新日期"), '搬移不可再用 prompt');

assert(app.includes('openSettleWeekModal') && app.includes('adminPreviewSettleWeek'), '週結算須先預覽');
assert(app.includes('我知道這是未來週') && app.includes('expectedCents'), '未來週結算須額外確認且綁預覽金額');
assert(!app.includes("prompt('週別（例如"), '週結算不可再用 prompt 直接執行');
assert(core.includes('SETTLE_CONFIRM_REQUIRED') && core.includes('SETTLE_FUTURE_CONFIRM_REQUIRED'), '後端須強制週結算確認');

assert(app.includes('loadScheduleProgressive') && app.includes("part: 'core'") && app.includes("part: 'extras'"), '排程須漸進載入 core/extras');
assert(app.includes('scheduleLoading') && app.includes('載入場次中'), '排程點擊須立即切頁顯示骨架');

console.log('test-session-settings: PASS');
