import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const app = read('frontend/app.js');
const css = read('frontend/styles.css');
const workerFiles = fs.readdirSync(path.join(root, 'worker/src')).filter((f) => f.endsWith('.js'));
const worker = workerFiles.map((f) => read(`worker/src/${f}`)).join('\n');
const index = read('worker/src/index.js');

// 前端按鈕 action 必須有 handler（toggle-role 由帳號列動態產生，handler 仍須存在）
const dataActions = new Set([...app.matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]));
const handled = new Set([...app.matchAll(/(?:a|act\.dataset\.action) === '([^']+)'/g)].map((m) => m[1]));
for (const action of dataActions) assert(handled.has(action), `data-action ${action} 沒有 handler`);

// 前端 API action 必須存在於後端 handler 物件（包含三元式呼叫）
const apiActions = new Set([
  ...[...app.matchAll(/api\('([^']+)'/g)].map((m) => m[1]),
  // 動態三元式 action（下單/改單/管理員改單、投票、放假切換）
  'adminEditOrder', 'updateOrder', 'placeOrder', 'castVote', 'removeVote', 'adminRemoveHoliday', 'adminSetHoliday',
]);
const backendKeys = new Set([...worker.matchAll(/^\s{2}(?:async )?([A-Za-z][A-Za-z0-9]*)\(/gm)].map((m) => m[1]));
for (const action of apiActions) assert(backendKeys.has(action), `前端 API ${action} 後端不存在`);

// admin* action 必須在 ADMIN 權限集合（calendarLogs 僅管理員/啟動中臨時管理員）
const adminSet = new Set([...index.match(/const ADMIN = new Set\(\[([\s\S]*?)\]\);/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
for (const action of backendKeys) {
  if (action.startsWith('admin') || action.startsWith('ai') || action.startsWith('lunchCrawl')) {
    assert(adminSet.has(action), `${action} 未列入 ADMIN 權限集合`);
  }
}

// 已知 bug 型態不可回歸
assert(!/data-[a-z-]+="[^"]*btn-inline/.test(app), 'btn-inline 不可誤入 data 屬性');
assert(!app.includes('new Date().toISOString().slice(0, 10)'), '今日日期不可用 UTC');
assert(!app.includes('new Date().toISOString().slice(0, 7)'), '本月不可用 UTC');
assert(app.includes("const DEFAULT_SESSION_CUTOFF = '10:00'"));
assert(app.includes('openSessionModal(null, act.dataset.date'));
assert(!app.includes("openSessionModal({ orderDate:"));
assert(app.includes('id="rec-cutoff" type="time" class="field" value="10:00"'));
assert(app.includes('id="week-cutoff-time" type="time" class="field" value="10:00"'), '整週截止 modal 預設 10:00');
assert(app.includes("settlementCutoff || '15:00'"), '結帳截止預設不可被場次預設取代');

// 靜態 id 不重複（模板內動態 id 除外）
const ids = [...app.matchAll(/id="([^"${]+)"/g)].map((m) => m[1]);
const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
assert.deepEqual([...new Set(dup)], [], `重複 id: ${dup}`);

// 按鈕尺寸底線
assert(/\.btn\{[^}]*min-height:50px/.test(css) || /min-height:50px;min-width:48px/.test(css), '一般按鈕至少 50px');
assert(/--nav-h:\s*68px/.test(css) && /\.nav button\{[^}]*min-height:var\(--nav-h\)/.test(css), '底部導覽至少 68px');

// 未定義函式呼叫不可回歸（2026-12-14：weekdayName 未定義導致點排程 render 拋錯、完全沒反應）
{
  const defined = new Set();
  for (const m of app.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)) defined.add(m[1]);
  for (const m of app.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) defined.add(m[1]);
  for (const m of app.matchAll(/\(\s*([A-Za-z_$][\w$]*)\s*(?:,|\))/g)) defined.add(m[1]);
  const builtins = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'new', 'await', 'async', 'function',
    'Number', 'String', 'Boolean', 'Array', 'Object', 'JSON', 'Math', 'Date', 'Promise', 'Set', 'Map', 'Intl', 'URL',
    'Blob', 'FileReader', 'FormData', 'AbortSignal', 'Uint8Array', 'Error', 'confirm', 'prompt', 'alert',
    'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'parseInt', 'parseFloat', 'isNaN',
    'encodeURIComponent', 'decodeURIComponent', 'fetch', 'atob', 'createImageBitmap', 'File',
    // 以下為字串/註解片段與解構參數的誤報（fmt/rgba/of/W 在文字中，onConfirm 為函式參數）
    'fmt', 'rgba', 'of', 'W', 'onConfirm', 'reject', 'OS']); // reject=Promise 參數、OS=UA 版本 regex 片段
  const undefinedCalls = new Set();
  for (const m of app.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!defined.has(m[1]) && !builtins.has(m[1])) undefinedCalls.add(m[1]);
  }
  assert.deepEqual([...undefinedCalls], [], `前端呼叫未定義函式: ${[...undefinedCalls]}`);
  assert(app.includes('function weekdayName('), 'weekdayName 必須有定義');
  assert(app.includes('data-action="schedule-retry"') && app.includes('scheduleError'), '排程載入失敗須有錯誤與重試');
  assert(app.includes('data-action="v-settle-all"') && app.includes('data-action="dash-settle-all"'), '核銷與總覽須有繳清全部按鈕');
  assert(app.includes("api('adminPreviewSettleAll'") && app.includes("api('adminSettleAll'"), '繳清全部須先預覽再確認');
}

// 身分選單（2026-12-17）：學生/幹部/臨時管理員/管理員，老師身分與兩步驟授權按鈕不可回歸
assert(app.includes('<option value="TempAdmin">臨時管理員</option>'), '新增帳號身分選單須含臨時管理員');
assert(app.includes("['Student', 'Officer', 'TempAdmin', 'Admin']"), '既有帳號身分選單須含臨時管理員');
assert(!app.includes('Teacher') && !app.includes('師長'), '前端不可再出現老師/師長身分');
assert(!app.includes('temp-admin-auth'), '不可再有兩步驟臨時授權按鈕');
assert(!index.includes('TEACHER_ALLOWED'), '後端不可再有師長白名單');
assert(worker.includes("role === 'TempAdmin'"), '後端須有 TempAdmin 有效身分判定');

console.log(`test-global-static: PASS (${dataActions.size} data-actions, ${apiActions.size} API actions)`);
