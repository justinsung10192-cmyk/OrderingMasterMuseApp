// 補功能驗證（Parity gap-fill）：驗證 UI 升級＋對照補齊的新增／修改行為。
// 前置：wrangler dev 跑在 http://localhost:8787，本地 D1 已 migrate + seed，
// 且已跑過 scripts/validate.mjs（管理員 05 密碼 AdminPass123、學生 01/02 已完成首次設定）。
// 用法：node scripts/validate-parity.mjs
// 只動本地 D1，不碰正式資料、不推 GitHub、不部署。
const BASE = process.env.API_BASE || 'http://localhost:8787';
const TS = Date.now().toString(36);
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name} ${extra}`); }
}
async function gas(action, data = {}, token = '') {
  const res = await fetch(`${BASE}/api/gas`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ action, data, token }) });
  const j = await res.json().catch(() => ({}));
  return { status: res.status, ...j };
}
async function must(action, data, token, name) {
  const r = await gas(action, data, token);
  check(name || action, r.ok === true, JSON.stringify(r).slice(0, 220));
  return r.data;
}
async function mustFail(action, data, token, name, code) {
  const r = await gas(action, data, token);
  check(name || `${action} 應失敗`, r.ok === false && (!code || r.code === code || r.error?.includes(code)), JSON.stringify(r).slice(0, 220));
  return r;
}
function taipeiToday(offsetDays = 0) {
  const now = Date.now() + 8 * 3600 * 1000;
  return new Date(now + offsetDays * 86400 * 1000).toISOString().slice(0, 10);
}

// --- 登入管理員（validate.mjs 跑完後密碼為 AdminPass123；若尚未設定則用預設密碼完成設定）---
let adminToken = '';
{
  const l = await gas('login', { studentNo: '05', password: 'AdminPass123' });
  if (l.ok) adminToken = l.data.token;
  else {
    const l2 = await must('login', { studentNo: '05', password: 'lunch1234' }, '', '管理員預設密碼登入（首次）');
    const s = await must('completeSetup', { studentName: '管理員', password: 'AdminPass123' }, l2.token, '管理員首次設定');
    adminToken = s.token;
  }
}
check('管理員已登入', !!adminToken);
await must('pushSubscribe', { endpoint: `https://push.example.test/parity-admin-${Date.now()}`, keys: { p256dh: 'test-p256dh', auth: 'test-auth' } }, adminToken, '測試管理員訂閱推播');

// --- #57 行事曆分類 ---
const evDate = taipeiToday(3);
const ev = await must('calendarCreate', { eventDate: evDate, title: `段考-${TS}`, description: '分類測試', category: '考試' }, adminToken, '行事曆建立（分類：考試）');
const list1 = await must('calendarList', { month: evDate.slice(0, 7) }, adminToken, '行事曆列表讀取');
const found1 = (list1.events || []).find((e) => e.id === ev.id);
check('行事曆分類寫入後讀回為「考試」', found1?.category === '考試', JSON.stringify(found1));
await mustFail('calendarCreate', { eventDate: evDate, title: '非法分類', description: '', category: '段考' }, adminToken, '非法分類被拒', 'INVALID_INPUT');
await must('calendarUpdate', { id: ev.id, eventDate: evDate, title: `段考-${TS}`, description: '分類測試', category: '作業' }, adminToken, '行事曆分類改為「作業」');
const list2 = await must('calendarList', { month: evDate.slice(0, 7) }, adminToken, '行事曆列表再次讀取');
check('行事曆分類更新後讀回為「作業」', (list2.events || []).find((e) => e.id === ev.id)?.category === '作業');
await must('calendarDelete', { id: ev.id }, adminToken, '測試事件刪除');

// --- #63 總覽值日生 ---
const dash = await must('adminGetDashboard', {}, adminToken, '管理員總覽（含值日）');
check('總覽回傳 dutyStudents 陣列', Array.isArray(dash.dutyStudents), JSON.stringify(dash.dutyStudents));
check('值日生每筆含座號與姓名', (dash.dutyStudents || []).every((d) => d.seatNo && d.studentName));

// --- #18 請客場次欄位 ---
const catalog = await must('adminCatalog', {}, adminToken, '管理員目錄讀取');
const storeId = catalog.stores?.[0]?.storeId || catalog.stores?.[0]?.id;
const sessDate = taipeiToday(4);
const sess = await must('adminSaveSession', { storeId, orderDate: sessDate, cutoffTime: '10:00', isTreat: true, treatCap: 5 }, adminToken, '建立請客場次');
const treats = await must('adminGetTreatSessions', {}, adminToken, '請客場次列表');
const foundTreat = (treats.sessions || treats.treatSessions || []).find((t) => t.sessionId === sess.sessionId || t.id === sess.sessionId);
check('請客場次回傳 storeName / cutoffTime / isOpen / treatRemaining / totalFree',
  !!foundTreat && typeof foundTreat.storeName === 'string' && typeof foundTreat.cutoffTime === 'string'
  && typeof foundTreat.isOpen === 'boolean' && foundTreat.treatRemaining === 5 && foundTreat.totalFree === 5,
  JSON.stringify(foundTreat));
await must('adminDeleteSession', { sessionId: sess.sessionId }, adminToken, '測試請客場次刪除');

// --- #81 更新日誌含 id、可刪 ---
const logs = await must('getChangelog', {}, adminToken, '更新日誌讀取');
const dbLog = (logs.changelog || []).find((c) => c.source !== 'github');
check('DB 更新日誌帶 id', !!dbLog?.id, JSON.stringify((logs.changelog || []).slice(0, 2)));
const added = await must('adminAddChangelog', { version: `9.9.${TS}`, title: 'Parity 測試日誌', body: '測試後刪除' }, adminToken, '新增更新日誌');
check('新增日誌回傳 id', !!added.id);
await must('adminDeleteChangelog', { id: added.id }, adminToken, '刪除測試日誌');

// --- #77 備份還原 dry-run 與格式驗證 ---
const dry = await must('adminRestoreBackup', { backup: { tables: { users: [], stores: [] } }, dryRun: true }, adminToken, '備份還原 dry-run 預覽');
check('dry-run 回傳各表筆數且不寫入', dry.counts?.users === 0 && dry.counts?.stores === 0, JSON.stringify(dry));
await mustFail('adminRestoreBackup', { backup: { tables: 'not-an-object' }, dryRun: true }, adminToken, '格式錯誤的備份被拒', 'INVALID_INPUT');
await mustFail('adminRestoreBackup', { backup: { tables: { users: [] } } }, adminToken, '無 RESTORE 確認字串被拒', 'INVALID_INPUT');

// --- #73 活動日誌豐富化 ---
const act = await must('adminGetActivityLog', { limit: 5 }, adminToken, '活動日誌讀取');
const first = (act.logs || act.activities || [])[0];
check('活動日誌含 actorSeatNo / actorName / actionLabel',
  !!first && typeof first.actionLabel === 'string' && 'actorSeatNo' in first && 'actorName' in first,
  JSON.stringify(first));

// --- 2026-12-11 複查修復迴歸（前後端參數對齊）---
{
  const cfg = await must('getPublicConfig', {}, '', 'getPublicConfig 讀取');
  check('getPublicConfig 含 pushConfigured 布林（#83）', typeof cfg.pushConfigured === 'boolean', JSON.stringify(cfg));
  const seat = await must('adminResolveSeat', { seatNo: '01' }, adminToken, 'adminResolveSeat 以 seatNo 查詢（#49）');
  check('座號查詢回傳學生', seat.student?.seatNo === '01', JSON.stringify(seat.student));
  const day = await must('adminGetDaySummary', { date: taipeiToday(0) }, adminToken, 'adminGetDaySummary 讀取（#71）');
  check('單日彙總含 dutyStudents / unpaidDebtors', Array.isArray(day.dutyStudents) && Array.isArray(day.unpaidDebtors), JSON.stringify(Object.keys(day)));
  const sched = await must('adminGetWeekSchedule', {}, adminToken, '週排程讀取（#14）');
  check('週排程回傳 holidayDates 陣列', Array.isArray(sched.holidayDates), JSON.stringify(Object.keys(sched)));
  const wk = await must('adminSetWeekCutoff', { weekLabel: sched.weekLabel, cutoffTime: '15:00' }, adminToken, '整週改截止以 weekLabel 呼叫（#13）');
  check('整週改截止回傳 updated 數字', typeof wk.updated === 'number', JSON.stringify(wk));
  const ai = await must('aiGetSettings', {}, adminToken, 'aiGetSettings 讀取（#36）');
  check('AI 設定含 provider / openaiModel', typeof ai.provider === 'string' && 'openaiModel' in ai, JSON.stringify(ai));
  // 請客每人上限：兩名學生各下單，兩人都應拿到折抵（#18）
  const catalog = await must('adminCatalog', {}, adminToken, '菜單目錄讀取（#25）');
  check('菜單目錄店家欄位為 storeId', (catalog.stores || []).every((x) => x.storeId), JSON.stringify(catalog.stores?.[0]));
  const store = (catalog.stores || [])[0];
  const item = (catalog.items || []).find((m) => m.storeId === store?.storeId && m.menuDate === '1970-01-01');
  if (store && item) {
    const sess = await must('adminSaveSession', { storeId: store.storeId, orderDate: taipeiToday(1), cutoffTime: '23:59', isTreat: true, treatCap: 10 }, adminToken, '建立請客場次（每人上限 10）');
    await must('adminPublishWeek', { weekLabel: sched.weekLabel }, adminToken, '公布場次週');
    // 場次可能屬下週；直接以該日期週別公布
    const d1 = new Date(taipeiToday(1) + 'T00:00:00Z'); const dayNum = (d1.getUTCDay() + 6) % 7; d1.setUTCDate(d1.getUTCDate() - dayNum + 3);
    const firstThu = new Date(Date.UTC(d1.getUTCFullYear(), 0, 4));
    const wkLabel = `${d1.getUTCFullYear()}-W${1 + Math.round(((d1 - firstThu) / 86400000 - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7)}`;
    await must('adminPublishWeek', { weekLabel: wkLabel }, adminToken, '公布請客場次所在週');
    for (const [no, pw] of [['01', 'Student01pass2'], ['02', 'Student02pass']]) {
      let l = await gas('login', { studentNo: no, password: pw });
      if (!l.ok) l = await gas('login', { studentNo: no, password: 'Student01pass' });
      check(`學生 ${no} 登入（請客測試）`, l.ok === true, JSON.stringify(l).slice(0, 160));
      if (!l.ok) continue;
      const placed = await must('placeOrder', { sessionId: sess.sessionId, selections: [{ itemId: item.itemId, quantity: 1, optionIndexes: [] }], note: '' }, l.data.token, `學生 ${no} 請客場次下單`);
      const ctx = await must('getSession', { sessionId: sess.sessionId }, l.data.token, `學生 ${no} 讀取場次`);
      check(`學生 ${no} 請客折抵為每人上限 10（treatCovered）`, ctx.existingOrder?.treatCovered === 10, JSON.stringify(ctx.existingOrder));
      await must('deleteOrder', { orderId: placed.orderId }, l.data.token, `學生 ${no} 以 orderId 取消訂單（#17）`);
    }
    await must('adminDeleteSession', { sessionId: sess.sessionId }, adminToken, '刪除請客測試場次');
  }
}

console.log(`\n== 補功能驗證結果：${pass} 通過，${fail} 失敗 ==`);
if (failures.length) { console.log('失敗項目：', failures.join('、')); process.exit(1); }
