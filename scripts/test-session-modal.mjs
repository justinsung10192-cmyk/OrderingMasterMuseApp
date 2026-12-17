import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const app = fs.readFileSync(new URL('../frontend/app.js', import.meta.url), 'utf8');
assert(!/data-[a-z-]+="[^"]*btn-inline/.test(app), 'data 屬性不可含 btn-inline');
assert(app.includes("const DEFAULT_SESSION_CUTOFF = '10:00'"));
assert(app.includes('id="rec-cutoff" type="time" class="field" value="10:00"'));
assert(app.includes('id="week-cutoff-time" type="time" class="field" value="10:00"'), '整週截止 modal 預設 10:00');
assert(app.includes("settlementCutoff || '15:00'"), '結帳截止設定不可被改成場次預設');

const start = app.indexOf("const DEFAULT_SESSION_CUTOFF");
const end = app.indexOf('function openItemEditor');
assert(start >= 0 && end > start);
const code = app.slice(start, end);

function harness({ weekLabel = '', apiResult = { weekLabel: '2099-W1', autoOpen: false } } = {}) {
  const calls = [];
  const toasts = [];
  let html = '';
  const fields = {};
  const field = (id) => fields[id] ||= { value: '', checked: false, disabled: false, textContent: '', onclick: null };
  const context = {
    console,
    state: { admin: { schedule: { weekLabel, stores: [{ storeId: 'store-1', name: 'TEST 店' }] }, scheduleWeek: weekLabel } },
    esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    openModal: (h) => {
      html = h;
      for (const id of ['sm-store', 'sm-date', 'sm-cutoff', 'sm-cap']) {
        const m = h.match(new RegExp(`id="${id}"[^>]*value="([^"]*)"`));
        field(id).value = id === 'sm-store' ? 'store-1' : (m?.[1] || '');
      }
      field('sm-treat').checked = /id="sm-treat" checked/.test(h);
      field('btn-sm-go').disabled = /id="btn-sm-go" disabled/.test(h);
    },
    closeModal: () => {},
    loadAdminTab: async () => {},
    render: () => {},
    toast: (m) => toasts.push(m),
    confirm: () => true,
    isoWeekLabel: () => '2099-W1',
    api: async (action, data) => { calls.push({ action, data }); return apiResult; },
    $: (sel) => field(sel.slice(1)),
  };
  vm.createContext(context);
  vm.runInContext(code, context);
  return { context, calls, toasts, fields, get html() { return html; } };
}

// 新增：帶入指定日期、預設 10:00、payload 不帶 sessionId
{
  const h = harness();
  h.context.openSessionModal(null, '2099-01-05');
  assert(h.html.includes('<h2>新增場次</h2>'));
  assert.equal(h.fields['sm-date'].value, '2099-01-05');
  assert.equal(h.fields['sm-cutoff'].value, '2099-01-05T10:00');
  assert(h.html.includes('id="sm-cutoff" type="datetime-local"'), '截止欄位須為日期+時間');
  await h.fields['btn-sm-go'].onclick();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].data.sessionId, undefined);
  assert.equal(h.calls[0].data.cutoffTime, '2099-01-05T10:00');
  assert.equal(h.context.state.admin.scheduleWeek, '2099-W1');
  assert(h.toasts.at(-1).includes('草稿'));
}

// 新增：正在看未來週時預設該週週一
{
  const h = harness({ weekLabel: '2099-W2' });
  h.context.openSessionModal(null, '');
  assert.equal(h.fields['sm-date'].value, h.context.mondayOfWeekLabel('2099-W2'));
  assert.equal(h.fields['sm-cutoff'].value, h.fields['sm-date'].value + 'T10:00');
}

// 編輯：UTC 02:00 回填台北 10:00，payload 帶 sessionId
{
  const h = harness({ apiResult: { weekLabel: '2099-W1', autoOpen: true } });
  h.context.openSessionModal({ sessionId: 'sess-1', storeId: 'store-1', orderDate: '2099-01-05', cutoffTime: '2099-01-05T02:00:00.000Z', isTreat: true, treatCap: 80 });
  assert(h.html.includes('<h2>編輯場次</h2>'));
  assert.equal(h.fields['sm-cutoff'].value, '2099-01-05T10:00');
  assert.equal(h.fields['sm-treat'].checked, true);
  await h.fields['btn-sm-go'].onclick();
  assert.equal(h.calls[0].data.sessionId, 'sess-1');
  assert.equal(h.calls[0].data.treatCap, 80);
}

// 請客上限不合法時不送出
{
  const h = harness();
  h.context.openSessionModal(null, '2099-01-05');
  h.fields['sm-treat'].checked = true;
  h.fields['sm-cap'].value = '0';
  await h.fields['btn-sm-go'].onclick();
  assert.equal(h.calls.length, 0);
  assert(h.toasts.at(-1).includes('免費上限'));
}


// 跨日截止：前一天 21:00 編輯回填與送出；改訂餐日截止同步平移保留偏移
{
  const h = harness({ apiResult: { weekLabel: '2099-W1', autoOpen: true } });
  h.context.openSessionModal({ sessionId: 'sess-2', storeId: 'store-1', orderDate: '2099-01-05', cutoffTime: '2099-01-04T13:00:00.000Z', isTreat: false, treatCap: 0 });
  assert.equal(h.fields['sm-cutoff'].value, '2099-01-04T21:00', '跨日截止回填台北日期時間');
  h.fields['sm-date'].value = '2099-01-06';
  h.fields['sm-date'].onchange();
  assert.equal(h.fields['sm-cutoff'].value, '2099-01-05T21:00', '改訂餐日截止同步平移');
  await h.fields['btn-sm-go'].onclick();
  assert.equal(h.calls[0].data.cutoffTime, '2099-01-05T21:00');
  assert.equal(h.context.formatCutoffLabel('2099-01-04T13:00:00.000Z', '2099-01-05'), '01/04 21:00', '跨日顯示含日期');
  assert.equal(h.context.formatCutoffLabel('2099-01-05T02:00:00.000Z', '2099-01-05'), '10:00', '同日只顯示時分');
}

// 後端截止解析：跨日 datetime-local 以台北時間轉換、無效日期擋下、舊 HH:mm 相容
{
  const { cutoffMsForDate } = await import(new URL('../worker/src/lib.js', import.meta.url));
  assert.equal(new Date(cutoffMsForDate('2099-01-05', '2099-01-04T21:00')).toISOString(), '2099-01-04T13:00:00.000Z');
  assert.equal(new Date(cutoffMsForDate('2099-01-05', '2099-01-06T12:00')).toISOString(), '2099-01-06T04:00:00.000Z');
  assert.equal(new Date(cutoffMsForDate('2099-01-05', '10:00')).toISOString(), '2099-01-05T02:00:00.000Z');
  assert.equal(cutoffMsForDate('2099-01-05', '2099-02-30T10:00'), null, '無效日期擋下');
  assert.equal(cutoffMsForDate('2099-01-05', '2099-01-05T25:00'), null, '無效時間擋下');
}
console.log('test-session-modal: PASS');
