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
assert(sw.includes('ordering-master-v20'), 'SW 快取須 bump v20');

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

console.log('test-push-gate PASS');
