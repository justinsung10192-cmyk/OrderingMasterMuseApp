// 硬性門檻測試：釘選桌面 + 開啟通知缺一不可（前端判定 + 後端強制靜態檢查）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const app = fs.readFileSync(path.join(root, 'frontend/app.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'worker/src/index.js'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'frontend/sw.js'), 'utf8');

// 無繞過選項
for (const banned of ['稍後再說', '不要再提醒', 'guide-snooze', 'guide-never', 'guide-dismiss-hint', 'maybeAutoGuide']) {
  assert(!app.includes(banned), `不可存在繞過選項：${banned}`);
}
// 門檻 UI 與放行路徑
for (const needle of ['renderGate', 'gate-recheck', '重新檢查', '登出（換帳號）', '訂餐開始、截止提醒與欠繳催繳',
  "window.addEventListener('focus'", 'visibilitychange', 'appinstalled', 'beforeinstallprompt']) {
  assert(app.includes(needle), `門檻缺少：${needle}`);
}
assert(sw.includes('ordering-master-v25'), 'SW 快取須 bump v25');

// 後端強制
assert(index.includes('PUSH_GATE_EXEMPT') && index.includes("'PUSH_REQUIRED'"), '後端須有 PUSH_REQUIRED 強制');
for (const exempt of ['login', 'completeSetup', 'logout', 'getBootstrap', 'pushSubscribe']) {
  assert(index.includes(`'${exempt}'`), `豁免清單缺少 ${exempt}`);
}
for (const write of ['placeOrder', 'castVote', 'adminTopUp']) {
  const exemptBlock = index.match(/const PUSH_GATE_EXEMPT = new Set\(\[([\s\S]*?)\]\);/)[1];
  assert(!exemptBlock.includes(`'${write}'`), `${write} 不可豁免`);
}

// 抽出 gateStatus/gateBlocked 實際執行四種組合
const fnText = app.match(/function gateStatus\(\) \{[\s\S]*?\n\}\nfunction gateBlocked\(\) \{[\s\S]*?\n\}/)[0];
function run({ standalone, push, subscribed, permission = 'granted', mustChange = false }) {
  const state = { user: { mustChangePassword: mustChange }, pushSubscribed: subscribed };
  const isStandaloneApp = () => standalone;
  const pushSupportState = () => push;
  const Notification = { permission };
  const window = { Notification };
  const fn = new Function('state', 'isStandaloneApp', 'pushSupportState', 'Notification', 'window',
    `${fnText}; return { status: gateStatus(), blocked: gateBlocked() };`);
  return fn(state, isStandaloneApp, pushSupportState, Notification, window);
}
assert.equal(run({ standalone: false, push: 'off', subscribed: false }).blocked, true, '未釘選未通知須擋');
assert.equal(run({ standalone: true, push: 'off', subscribed: false }).blocked, true, '已釘選未通知須擋');
assert.equal(run({ standalone: false, push: 'on', subscribed: true }).blocked, true, '未釘選已通知須擋');
assert.equal(run({ standalone: true, push: 'on', subscribed: true }).blocked, false, '兩者完成須放行');
assert.equal(run({ standalone: true, push: 'denied', subscribed: false, permission: 'denied' }).blocked, true, 'denied 須擋');
assert.equal(run({ standalone: false, push: 'need-install', subscribed: false }).blocked, true, 'need-install 須擋');
assert.equal(run({ standalone: true, push: 'on', subscribed: true, permission: 'denied' }).blocked, true, '權限 denied 即使有舊訂閱也須擋');
assert.equal(run({ standalone: false, push: 'off', subscribed: false, mustChange: true }).blocked, false, '首次設定未完成不套門檻（先完成設定）');
assert.equal(run({ standalone: true, push: 'off', subscribed: null }).status.checking, true, '檢查中狀態');

// ---- 2026-12-28 卡住修復 ----
const extraHandlers = fs.readFileSync(path.join(root, 'worker/src/handlers-extra.js'), 'utf8');
assert(extraHandlers.includes('ON CONFLICT(endpoint) DO UPDATE'), 'pushSubscribe 須以 endpoint upsert 冪等');
for (const needle of ['PUSH_SW_TIMEOUT_MS', 'pushTimeout(navigator.serviceWorker.ready',
  'Notification.requestPermission()', 'meal.pushOptOut', 'syncPushSubscription',
  'subscribePushNow', 'pushDiagLine', '診斷：', '處理中…', 'iosTooOldForPush',
  "localStorage.removeItem('meal.pushOptOut')"]) {
  assert(app.includes(needle), `卡住修復缺少：${needle}`);
}
assert(!app.includes('const reg = await navigator.serviceWorker.ready;'), '不可再有無逾時的 serviceWorker.ready 等待');

// 實際執行 pushTimeout：永不 resolve 的 promise 須在逾時後 reject（gate 不再卡死）
const timeoutFn = app.match(/function pushTimeout\(promise, ms, message\) \{[\s\S]*?\n\}/)[0];
const pushTimeout = new Function(`${timeoutFn}; return pushTimeout;`)();
await assert.rejects(pushTimeout(new Promise(() => {}), 30, '逾時測試'),
  (e) => e.name === 'PushTimeoutError', 'pushTimeout 逾時須 reject');
assert.equal(await pushTimeout(Promise.resolve(42), 1000, 'x'), 42, 'pushTimeout 正常 resolve');

// 實際執行 pushErrorMessage：各錯誤類型給中文下一步
const errFn = app.match(/function pushErrorMessage\(err\) \{[\s\S]*?\n\}\nasync function ensureServiceWorker/)[0]
  .replace(/\nasync function ensureServiceWorker$/, '');
function runErr({ name, tab = 'android', perm = 'default', tooOld = false }) {
  const fn = new Function('detectDeviceTab', 'iosTooOldForPush', 'Notification',
    `${errFn}; return pushErrorMessage;`)(() => tab, () => tooOld, { permission: perm });
  const e = new Error('x'); e.name = name; return fn(e);
}
assert(runErr({ name: 'PushTimeoutError' }).includes('重新開啟'), '逾時訊息須給下一步');
assert(runErr({ name: 'NotAllowedError', tab: 'ios', perm: 'denied' }).includes('設定'), 'iOS 封鎖訊息須給設定路徑');
assert(runErr({ name: 'NotAllowedError', tab: 'android', perm: 'denied' }).includes('網站設定'), 'Android 封鎖訊息須給設定路徑');
assert(runErr({ name: 'AbortError' }).includes('網路'), 'AbortError 訊息');
assert(runErr({ name: 'InvalidStateError' }).includes('失效'), 'InvalidStateError 訊息');
assert(runErr({ name: 'NotSupportedError' }).includes('不支援'), 'NotSupportedError 訊息');
assert(runErr({ name: 'Whatever', tooOld: true }).includes('16.4'), 'iOS 過舊訊息');

console.log('test-push-gate PASS');
