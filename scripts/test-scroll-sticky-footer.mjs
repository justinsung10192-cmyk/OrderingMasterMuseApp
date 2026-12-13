import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const root = new URL('..', import.meta.url).pathname;
const app = fs.readFileSync(root + 'frontend/app.js', 'utf8');
const css = fs.readFileSync(root + 'frontend/styles.css', 'utf8');

// 以假 DOM 實際執行 capture/restore，證明捲軸與游標保留、高度變短時 clamp
const start = app.indexOf('function captureScrollState');
const end = app.indexOf('function closeModal', start);
assert(start >= 0 && end > start);
let scrolledTo = null;
const input = { id: 'menu-search', tagName: 'INPUT', selectionStart: 3, selectionEnd: 3, focused: false,
  focus() { this.focused = true; }, setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; } };
const container = { dataset: { scrollKey: 'x' }, scrollTop: 500, scrollLeft: 0, scrollHeight: 800, clientHeight: 200 };
const ctx = {
  window: { scrollX: 0, scrollY: 900, innerHeight: 700, scrollTo(x, y) { scrolledTo = [x, y]; } },
  document: { activeElement: input, documentElement: { scrollHeight: 1200 }, getElementById: (id) => (id === 'menu-search' ? input : null) },
  $$: () => [container],
  $: () => null,
};
vm.createContext(ctx);
vm.runInContext(app.slice(start, end) + '\nthis.captureScrollState=captureScrollState;this.restoreScrollState=restoreScrollState;', ctx);
const saved = ctx.captureScrollState();
assert.equal(saved.y, 900); assert.equal(saved.focus.id, 'menu-search'); assert.equal(saved.focus.start, 3);
container.scrollTop = 0; input.focused = false; input.selectionStart = 0;
ctx.restoreScrollState(saved);
assert.deepEqual(scrolledTo, [0, 500], 'window scroll 須 clamp 到新高度上限 500');
assert.equal(container.scrollTop, 500, '內部容器 scrollTop 保留');
assert(input.focused && input.selectionStart === 3, '焦點與游標保留');

// render 預設保留、切分頁回頂
assert(app.includes("function render({ scroll = 'preserve' } = {})"), 'render 預設保留捲軸');
assert(app.includes("render({ scroll: 'top' })"), '切主分頁回頂');
assert(app.includes("state.adminTab = tabBtn.dataset.adminTab; render({ scroll: 'top' })"), '切管理分頁回頂');
assert(app.includes('preserveScroll ?? Boolean(prev)'), 'modal 重繪保留 scrollTop');
assert(app.includes('scrollToResult: true') && app.includes('if (scrollToResult)'), '核銷僅查詢時捲到結果，操作刷新不跳');
assert(!app.includes('el.setSelectionRange(n, n)'), '搜尋游標不可強制跳到最後');

// 固定底欄
for (const text of ['modal-footer order-footer', 'order-footer-summary', '已選', '總計', 'btn-submit-order', 'btn-item-go', 'btn-daily-item-go', 'btn-ai-import']) {
  assert(app.includes(text), `缺少固定底欄元素：${text}`);
}
assert(css.includes('.modal-footer{position:sticky'), '底欄須 sticky');
assert(css.includes('env(safe-area-inset-bottom'), '底欄須含 safe-area');
assert(app.indexOf('order-secondary-actions') < app.indexOf('modal-footer order-footer'), '取消訂單在底欄外，不擠壓送出');

console.log('test-scroll-sticky-footer: PASS');
