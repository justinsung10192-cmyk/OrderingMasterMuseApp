// 管理員 handlers：場次排程、帳號管理、設定、總覽統計、備份還原、更新日誌、值日。
// v1 修正（對照舊系統）：
// - adminResetAllData：舊版無二次確認以外的防護且會刪 changelog 全域資料；新版要求 data.confirm === 'RESET-ALL'
//   且只清本班資料，並寫 audit log；仍是危險操作，前端需兩次確認。
// - adminResetPassword：照舊系統，重設為預設密碼 lunch1234，該同學下次登入需重新設定
//   （must_change_password=1）。
// - adminSetRole：舊版未防「最後一位管理員被降級」；新版檢查至少留 1 位啟用管理員。
// - adminDeleteUser：舊版直接刪帳號；新版改軟刪除（is_deleted 欄位在 users 表以 is_disabled + 保留歷史
//   訂單呈現——users 表無 is_deleted 欄位，故以 is_disabled=1 + student_name 標記呈現，訂單保留）。
// - 全部管理員寫入操作寫 audit_log（舊系統只有行事曆 log）。
import { appError, uuid, nowMs, taipeiDateString, weekLabelOf, currentWeekLabel, nextWeekLabel, weekDates, isValidWeekLabel, cutoffMsForDate, taipeiLocalToMs, weekdayName, reqStr, reqInt, reqId, reqMoney, reqBool, reqTime, normalizeOptions, isValidDateStr } from './lib.js';
import { qOne, qAll, qRun, getClass, getSetting, setSetting, audit, publicUser, effectiveRole, publicOrder, orderItems, orderLines, normalizeOptionSnapshot, outstandingCents, stmt } from './db.js';
import { bumpAuthVersion, defaultPasswordCredentials, createPassword } from './auth.js';
import { refundOrder, withConflictRetry } from './money.js';
import { coreActions } from './handlers-core.js';
import { sendPushToClass, pushConfigured } from './push.js';
import { evaluateTempAdmin } from './roles.js';

function money(c) { return Math.round(Number(c || 0)) / 100; }

// 身分模型（2026-12-17）：學生 Student / 幹部 Officer / 臨時管理員 TempAdmin / 管理員 Admin。
// 底層儲存：Officer = Student+is_officer，TempAdmin = Student+is_officer+temp_admin_authorized。
// 舊 Teacher 身分已移除：明確傳入 Teacher 一律拒絕；其他未知值沿用舊行為降為 Student。
const IDENTITY_STORAGE = {
  Student: { dbRole: 'Student', isOfficer: 0, tempAdminAuthorized: 0 },
  Officer: { dbRole: 'Student', isOfficer: 1, tempAdminAuthorized: 0 },
  TempAdmin: { dbRole: 'Student', isOfficer: 1, tempAdminAuthorized: 1 },
  Admin: { dbRole: 'Admin', isOfficer: 0, tempAdminAuthorized: 0 },
};
function parseIdentity(rawRole) {
  if (rawRole === 'Teacher') throw appError('INVALID_INPUT', '老師身分已移除，請選擇學生、幹部、臨時管理員或管理員。');
  return Object.hasOwn(IDENTITY_STORAGE, rawRole) ? rawRole : 'Student';
}

// 全班錢包總餘額（2026-12-13 新增）：SQL 聚合整數分，避免前端逐筆加總誤差。僅管理員 handler 使用。
async function walletTotals(db, classId) {
  const r = await qOne(db, `SELECT COALESCE(SUM(wallet_balance_cents), 0) AS total_cents,
      COUNT(*) AS account_count,
      COALESCE(SUM(CASE WHEN wallet_balance_cents <> 0 THEN 1 ELSE 0 END), 0) AS nonzero_count
    FROM users WHERE class_id = ?`, [classId]);
  const totalCents = Math.round(Number(r?.total_cents || 0));
  return {
    totalWalletBalance: money(totalCents),
    totalWalletBalanceCents: totalCents,
    walletAccountCount: Number(r?.account_count || 0),
    nonzeroWalletCount: Number(r?.nonzero_count || 0),
  };
}

// 線上備份還原（#77）接受的表與可寫入欄位白名單（對照 migrations/0001_init.sql＋0002）。
// 不在白名單的欄位一律忽略，避免備份檔夾帶未知欄位寫入。
const RESTORE_TABLES = ['classes', 'users', 'user_annual_reports', 'stores', 'menu_items', 'sessions', 'orders', 'transactions', 'verification_records', 'votes', 'holidays', 'recurring_menu', 'app_settings', 'calendar_events', 'calendar_event_logs', 'custom_debts', 'leave_requests', 'menu_recommendations', 'duty_assignments', 'changelog'];
const RESTORE_COLUMNS = {
  classes: ['id', 'class_id', 'name', 'pure_balance_mode', 'overdue_remind_hours', 'votes_per_week', 'settlement_cutoff', 'created_at', 'updated_at'],
  users: ['id', 'class_id', 'student_no', 'seat_no', 'student_name', 'email', 'role', 'wallet_balance_cents', 'is_disabled', 'must_change_password', 'duty_exempt', 'temp_admin_authorized', 'is_officer', 'auth_version', 'legacy_id', 'created_at', 'updated_at'],
  user_annual_reports: ['id', 'class_id', 'user_id', 'year', 'stats_json', 'generated_at', 'created_at', 'updated_at'],
  stores: ['id', 'class_id', 'name', 'sort_order', 'is_active', 'is_deleted', 'legacy_id', 'created_at', 'updated_at'],
  menu_items: ['id', 'class_id', 'store_id', 'name', 'dish', 'price_cents', 'options_json', 'menu_date', 'is_vegetarian', 'is_active', 'is_deleted', 'sort_order', 'legacy_id', 'created_at', 'updated_at'],
  sessions: ['id', 'class_id', 'store_id', 'order_date', 'cutoff_at', 'cutoff_iso', 'week_label', 'is_open', 'is_treat', 'treat_cap_cents', 'treat_used_cents', 'start_notice_sent', 'cutoff_reminder_sent', 'closed_at', 'is_deleted', 'legacy_id', 'created_at', 'updated_at'],
  orders: ['id', 'class_id', 'session_id', 'user_id', 'items_json', 'total_cents', 'prior_paid_cents', 'wallet_paid_cents', 'treat_covered_cents', 'payment_status', 'pickup_status', 'note', 'is_deleted', 'legacy_id', 'created_at', 'updated_at'],
  transactions: ['id', 'class_id', 'user_id', 'order_id', 'amount_cents', 'kind', 'note', 'created_at'],
  verification_records: ['id', 'class_id', 'session_id', 'user_id', 'intent', 'status', 'attempts', 'expires_at', 'resolved_at', 'created_at'],
  votes: ['id', 'class_id', 'user_id', 'store_id', 'week_label', 'created_at'],
  holidays: ['id', 'class_id', 'holiday_date', 'note', 'created_at'],
  recurring_menu: ['id', 'class_id', 'store_id', 'cutoff_time', 'is_active', 'created_at', 'updated_at'],
  app_settings: ['id', 'class_id', 'key', 'value', 'updated_at'],
  calendar_events: ['id', 'class_id', 'event_date', 'title', 'description', 'category', 'created_by', 'created_at', 'updated_at'],
  calendar_event_logs: ['id', 'class_id', 'event_id', 'action', 'actor_id', 'detail', 'created_at'],
  custom_debts: ['id', 'class_id', 'creditor_id', 'debtor_id', 'amount_cents', 'note', 'is_settled', 'created_at', 'updated_at'],
  leave_requests: ['id', 'class_id', 'user_id', 'leave_date', 'reason', 'status', 'resolved_by', 'created_at', 'updated_at'],
  menu_recommendations: ['id', 'class_id', 'user_id', 'store_name', 'note', 'created_at'],
  duty_assignments: ['id', 'class_id', 'user_id', 'duty_date', 'created_at'],
  changelog: ['id', 'class_id', 'version', 'title', 'body', 'source', 'created_at'],
};

// 當日值日生（#63；照舊系統 api/_actions/admin.js:16-40 computeDuty）：
// 手動指派（duty_assignments）優先，否則依座號輪值（假日不排、不計，免值日 duty_exempt 者
// 略過，停用者略過）。參考日＝最早場次日期（無場次時以當日為準）。
async function computeDuty(db, classId, date) {
  const manual = await qAll(db, 'SELECT * FROM duty_assignments WHERE class_id = ? AND duty_date = ?', [classId, date]);
  if (manual.length) {
    const ids = manual.map((m) => m.user_id);
    const users = await qAll(db, `SELECT * FROM users WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    const byId = new Map(users.map((u) => [u.id, u]));
    return manual.map((m) => { const u = byId.get(m.user_id); return { seatNo: u?.seat_no || '', studentName: u?.student_name || '已刪除帳號' }; });
  }
  const holidayToday = await qOne(db, 'SELECT id FROM holidays WHERE class_id = ? AND holiday_date = ?', [classId, date]);
  if (holidayToday) return [];
  const allUsers = await qAll(db, 'SELECT * FROM users WHERE class_id = ?', [classId]);
  const eligible = allUsers
    .filter((u) => !u.is_disabled && !u.duty_exempt)
    .sort((a, b) => Number(a.seat_no) - Number(b.seat_no));
  if (!eligible.length) return [];
  const firstSession = await qOne(db, 'SELECT order_date FROM sessions WHERE class_id = ? AND is_deleted = 0 ORDER BY order_date ASC LIMIT 1', [classId]);
  const refDate = firstSession?.order_date || date;
  // 算術計算 dayIndex（原逐日迴圈在遠期日期如 9999 年要跑數百萬次、耗時數秒）
  const spanDays = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${refDate}T00:00:00Z`)) / 86400000);
  let dayIndex = 0;
  if (spanDays > 0) {
    const hol = await qOne(db, 'SELECT COUNT(*) AS c FROM holidays WHERE class_id = ? AND holiday_date > ? AND holiday_date <= ?', [classId, refDate, date]);
    dayIndex = spanDays - Number(hol?.c || 0);
  }
  const take = eligible.length >= 2 ? 2 : 1;
  const out = [];
  for (let i = 0; i < take; i++) {
    const u = eligible[(dayIndex + i) % eligible.length];
    out.push({ seatNo: u.seat_no, studentName: u.student_name });
  }
  return out;
}

export async function loadDaySummary(db, classId, date) {
  const [sessions, orders, users, stores, menuItems] = await Promise.all([
    qAll(db, 'SELECT * FROM sessions WHERE class_id = ? AND order_date = ? AND is_deleted = 0 ORDER BY cutoff_at ASC', [classId, date]),
    qAll(db, 'SELECT o.* FROM orders o JOIN sessions s ON s.id = o.session_id WHERE s.class_id = ? AND s.order_date = ? AND s.is_deleted = 0 AND o.is_deleted = 0', [classId, date]),
    qAll(db, 'SELECT id, seat_no, student_no, student_name FROM users WHERE class_id = ?', [classId]),
    qAll(db, 'SELECT * FROM stores WHERE class_id = ?', [classId]),
    // 菜單選項定義：補齊舊訂單快照缺失的選項群組（如「大」→「大小：大」），
    // 讓同一選項不同快照格式聚合為一列（2026-12-17 蝦米便當 ×17＋×3 重複列）。
    qAll(db, `SELECT mi.id, mi.store_id, mi.name, mi.options_json FROM menu_items mi
      JOIN sessions s ON s.store_id = mi.store_id AND s.class_id = mi.class_id
      WHERE mi.class_id = ? AND s.order_date = ? AND s.is_deleted = 0
      GROUP BY mi.id`, [classId, date]),
  ]);
  // 選項群組推斷表：品項鍵（itemId 或 店+品名）+ 選項名 + 加價 → 唯一群組。
  // 來源：菜單定義優先，其次同日其他訂單快照中已有群組的同選項。
  const optionGroupHints = new Map();
  const addGroupHint = (itemKeys, op) => {
    if (!op.group || !op.name) return;
    for (const k of itemKeys) {
      const key = `${k}\u0000${op.name}\u0000${op.priceCents}`;
      if (!optionGroupHints.has(key)) optionGroupHints.set(key, new Set());
      optionGroupHints.get(key).add(op.group);
    }
  };
  for (const m of menuItems) {
    let defs = [];
    try { defs = JSON.parse(m.options_json || '[]'); } catch { defs = []; }
    for (const d of defs) addGroupHint([`id:${m.id}`, `name:${m.store_id}:${m.name}`], normalizeOptionSnapshot(d));
  }
  const sessionStoreById = new Map(sessions.map((s) => [s.id, s.store_id]));
  for (const o of orders) {
    const storeId = sessionStoreById.get(o.session_id) || '';
    for (const i of orderItems(o)) {
      const keys = [i.itemId ? `id:${i.itemId}` : '', `name:${storeId}:${i.itemName || i.name || ''}`].filter(Boolean);
      for (const op of i.options || []) addGroupHint(keys, normalizeOptionSnapshot(op));
    }
  }
  const normalizeDayOptions = (storeId, item, rawOptions) => (rawOptions || [])
    .map((op) => {
      const n = normalizeOptionSnapshot(op);
      if (!n.group && n.name) {
        const keys = [item.itemId ? `id:${item.itemId}` : '', `name:${storeId}:${item.itemName || item.name || ''}`].filter(Boolean);
        for (const k of keys) {
          const groups = optionGroupHints.get(`${k}\u0000${n.name}\u0000${n.priceCents}`);
          if (groups && groups.size === 1) { n.group = [...groups][0]; break; }
        }
      }
      return n;
    })
    .filter((op) => op.name)
    .sort((a, b) => `${a.group}:${a.name}:${a.priceCents}`.localeCompare(`${b.group}:${b.name}:${b.priceCents}`, 'zh-Hant'));
  const userById = new Map(users.map((u) => [u.id, u]));
  const storeById = new Map(stores.map((s) => [s.id, s]));
  let totalCents = 0, paidCents = 0, orderCount = 0, pickedUp = 0, treatCoveredCents = 0;
  const byStore = new Map();
  const sessionById = new Map(sessions.map((s) => [s.id, s]));
  const storeRank = new Map();
  sessions.forEach((s, idx) => { if (!storeRank.has(s.store_id)) storeRank.set(s.store_id, idx); });
  const itemSummaryByStore = new Map();
  const detail = orders.map((o) => {
    const s = sessionById.get(o.session_id);
    const u = userById.get(o.user_id);
    const storeId = s?.store_id || '';
    const storeName = storeById.get(storeId)?.name || '未指定店家';
    const rawItems = orderItems(o);
    totalCents += Number(o.total_cents || 0); paidCents += Number(o.prior_paid_cents || 0); orderCount++;
    treatCoveredCents += Number(o.treat_covered_cents || 0);
    if (o.pickup_status === 'PickedUp') pickedUp++;
    const e = byStore.get(storeId) || { storeId, storeName, totalCents: 0, count: 0 };
    e.totalCents += Number(o.total_cents || 0); e.count++; byStore.set(storeId, e);
    // 當天品項整理（後端聚合全部訂單，不受前端明細顯示筆數限制）：
    // 同店、同品項、同選項組合（群組/名稱/加價）與同單價才合併，選項不同分列。
    let group = itemSummaryByStore.get(storeId);
    if (!group) {
      group = { storeId, storeName, rank: storeRank.get(storeId) ?? 9999, orderCount: 0, totalQuantity: 0, totalCents: 0, treatCoveredCents: 0, items: new Map(), notes: [] };
      itemSummaryByStore.set(storeId, group);
    }
    group.orderCount++;
    group.totalCents += Number(o.total_cents || 0);
    group.treatCoveredCents += Number(o.treat_covered_cents || 0);
    for (const i of rawItems) {
      const quantity = Number(i.quantity || 0);
      if (!quantity) continue;
      const unitPriceCents = Math.round(Number(i.unitPriceCents ?? Math.round(Number(i.unitPrice || 0) * 100)));
      const lineTotalCents = Math.round(Number(i.lineTotalCents ?? unitPriceCents * quantity));
      const options = normalizeDayOptions(storeId, i, i.options);
      const name = String(i.itemName || i.name || '未命名品項').trim();
      // 不以 itemId 分列：同店同品名、同單價、同選項組合（正規化後）即同一列，
      // 避免菜單重建/快照格式不一造成 ×17＋×3 這種重複列。
      const key = JSON.stringify([name, unitPriceCents, options]);
      const item = group.items.get(key) || { itemId: i.itemId || '', name, quantity: 0, unitPriceCents, subtotalCents: 0, options };
      item.quantity += quantity;
      item.subtotalCents += lineTotalCents;
      group.items.set(key, item);
      group.totalQuantity += quantity;
    }
    const note = String(o.note || '').trim();
    if (note) group.notes.push({
      seatNo: u?.seat_no || '', studentName: u?.student_name || '已刪除帳號', note,
      items: rawItems.map((i) => {
        const opts = normalizeDayOptions(storeId, i, i.options);
        return `${Number(i.quantity) > 1 ? `${Number(i.quantity)}×` : ''}${i.itemName || i.name || '未命名品項'}${opts.length ? `（${opts.map((op) => `${op.group ? op.group + '：' : ''}${op.name}`).join('、')}）` : ''}`;
      }).join('、'),
    });
    const lines = orderLines(o).map((l, idx) => ({
      ...l,
      options: normalizeDayOptions(storeId, rawItems[idx] || {}, rawItems[idx]?.options)
        .map((op) => ({ name: op.name, group: op.group, price: op.priceCents / 100 })),
    }));
    return { orderId: o.id, sessionId: o.session_id, orderDate: s?.order_date || date, storeName, seatNo: u?.seat_no || '', studentName: u?.student_name || '已刪除帳號', itemName: rawItems.map((i) => `${Number(i.quantity) > 1 ? `${Number(i.quantity)}×` : ''}${i.itemName || ''}`).join('、'), lines, note: o.note || '', totalPrice: money(o.total_cents), treatCovered: money(o.treat_covered_cents), outstandingAmount: money(outstandingCents(o)), paymentStatus: o.payment_status, pickupStatus: o.pickup_status };
  });
  const itemSummaryStores = [...itemSummaryByStore.values()]
    .sort((a, b) => a.rank - b.rank || a.storeName.localeCompare(b.storeName, 'zh-Hant'))
    .map((g) => {
      const items = [...g.items.values()]
        .sort((a, b) => b.quantity - a.quantity || b.subtotalCents - a.subtotalCents || a.name.localeCompare(b.name, 'zh-Hant'))
        .map((i) => ({ ...i, unitPrice: money(i.unitPriceCents), subtotal: money(i.subtotalCents), options: i.options.map((op) => ({ ...op, price: money(op.priceCents) })) }));
      const itemTotalCents = items.reduce((sum, i) => sum + i.subtotalCents, 0);
      return {
        storeId: g.storeId, storeName: g.storeName, orderCount: g.orderCount, totalQuantity: g.totalQuantity,
        totalCents: g.totalCents, totalAmount: money(g.totalCents), itemTotalCents, itemTotalAmount: money(itemTotalCents),
        differenceCents: g.totalCents - itemTotalCents, differenceAmount: money(g.totalCents - itemTotalCents),
        treatCoveredCents: g.treatCoveredCents, treatCovered: money(g.treatCoveredCents),
        netAmount: money(g.totalCents - g.treatCoveredCents), items,
        notes: g.notes.sort((a, b) => String(a.seatNo).localeCompare(String(b.seatNo), 'zh-Hant', { numeric: true })),
      };
    });
  const itemTotalCents = itemSummaryStores.reduce((sum, g) => sum + g.itemTotalCents, 0);
  return {
    date, sessions: sessions.map((s) => ({ sessionId: s.id, storeName: storeById.get(s.store_id)?.name || '', orderDate: s.order_date, cutoffTime: s.cutoff_iso, isOpen: Boolean(s.is_open), isTreat: Boolean(s.is_treat) })),
    totalOrders: orderCount, totalAmount: money(totalCents), paidAmount: money(paidCents), outstandingAmount: money(totalCents - paidCents), pickedUp,
    treatCovered: money(treatCoveredCents), treatCoveredCents, netAmount: money(totalCents - treatCoveredCents),
    byStore: [...byStore.values()].map((e) => ({ ...e, totalAmount: money(e.totalCents) })),
    itemSummary: {
      date, orderCount, totalQuantity: itemSummaryStores.reduce((sum, g) => sum + g.totalQuantity, 0),
      totalCents, totalAmount: money(totalCents), itemTotalCents, itemTotalAmount: money(itemTotalCents),
      differenceCents: totalCents - itemTotalCents, differenceAmount: money(totalCents - itemTotalCents),
      treatCoveredCents, treatCovered: money(treatCoveredCents), netAmount: money(totalCents - treatCoveredCents),
      stores: itemSummaryStores,
    },
    orders: detail,
  };
}


// ---- 場次設定共用邏輯（2026-12-13 大複查）----
// 週作用一律以「日期範圍」為準，不只看 sessions.week_label：新系統上線初期
// 週別算法差一週，已有場次被寫入錯誤標籤；只查標籤會漏掉同週場次。
// 寫入時再把 week_label 正規化回正確值，不需批量改真實資料。
function requireWeek(value, fallbackLabel) {
  const raw = reqStr(value || fallbackLabel, 12);
  const dates = weekDates(raw);
  if (!isValidWeekLabel(raw) || dates.length !== 7) throw appError('INVALID_INPUT', '週別不正確，請重新整理排程後再試。');
  return { requestedWeekLabel: raw, weekLabel: weekLabelOf(dates[0]), dates, startDate: dates[0], endDate: dates[6] };
}
async function menuCountFor(db, classId, storeId, orderDate) {
  const r = await qOne(db, `SELECT COUNT(*) AS c FROM menu_items
    WHERE class_id = ? AND store_id = ? AND is_deleted = 0 AND is_active = 1
      AND (menu_date = '1970-01-01' OR menu_date = ?)`, [classId, storeId, orderDate]);
  return Number(r?.c || 0);
}
async function sessionOrderStats(db, sessionId) {
  const r = await qOne(db, `SELECT COUNT(*) AS c, COALESCE(SUM(total_cents),0) AS total_cents
    FROM orders WHERE session_id = ? AND is_deleted = 0`, [sessionId]);
  return { orderCount: Number(r?.c || 0), orderTotalCents: Number(r?.total_cents || 0) };
}
async function sessionWarnings(db, classId, store, orderDate, cutoffMs) {
  const [menuCount, holiday] = await Promise.all([
    menuCountFor(db, classId, store.id, orderDate),
    qOne(db, 'SELECT id FROM holidays WHERE class_id = ? AND holiday_date = ?', [classId, orderDate]),
  ]);
  const warnings = [];
  if (!store.is_active) warnings.push({ code: 'STORE_INACTIVE', message: `「${store.name}」目前停用，學生可能無法正常訂餐。` });
  if (!menuCount) warnings.push({ code: 'MENU_EMPTY', message: `「${store.name}」在 ${orderDate} 沒有可用品項，學生點入會看到空菜單。請先設定一般菜單或該日每日菜單。` });
  if (holiday) warnings.push({ code: 'HOLIDAY', message: `${orderDate} 已標記放假；既有／新增場次不會自動關閉。` });
  if (cutoffMs <= nowMs()) warnings.push({ code: 'CUTOFF_PASSED', message: '截止時間已過，學生將無法下單或改單。' });
  // 跨日截止允許（前一天晚上/延後），但與訂餐日差距過大提醒管理員確認（不硬擋）
  const cutoffDate = taipeiDateString(cutoffMs);
  const dayGap = Math.round((Date.parse(cutoffDate + 'T00:00:00Z') - Date.parse(orderDate + 'T00:00:00Z')) / 86400000);
  if (dayGap > 3 || dayGap < -7) warnings.push({ code: 'CUTOFF_FAR', message: `截止日期 ${cutoffDate} 與訂餐日 ${orderDate} 相差 ${Math.abs(dayGap)} 天，請確認不是選錯日期。` });
  return { menuCount, isHoliday: Boolean(holiday), warnings };
}
function sessionStatus(row, { menuCount = null, isHoliday = false } = {}) {
  const cutoffPassed = Number(row.cutoff_at) <= nowMs();
  let status = 'draft', statusLabel = '草稿';
  if (row.closed_at) { status = 'closed'; statusLabel = '已關閉'; }
  else if (row.is_open && cutoffPassed) { status = 'cutoff'; statusLabel = '已截止'; }
  else if (row.is_open) { status = 'open'; statusLabel = '開放中'; }
  return { status, statusLabel, cutoffPassed, isHoliday, menuCount, hasMenu: menuCount === null ? null : menuCount > 0 };
}
async function refundAndDeleteSessions(ctx, sessions, note) {
  let deletedSessions = 0, refundedOrders = 0, refundedTotalCents = 0;
  for (const sess of sessions) await qRun(ctx.db, 'UPDATE sessions SET is_open = 0, updated_at = ? WHERE id = ? AND is_deleted = 0', [nowMs(), sess.id]);
  for (const sess of sessions) {
    for (let round = 0; round < 3; round++) {
      const orders = await qAll(ctx.db, 'SELECT * FROM orders WHERE session_id = ? AND is_deleted = 0', [sess.id]);
      if (!orders.length) break;
      for (const o of orders) {
        const r = await withConflictRetry(() => refundOrder(ctx.db, { classId: ctx.classId, userId: o.user_id, orderId: o.id, note }));
        refundedOrders++; refundedTotalCents += r.refundedCents;
      }
    }
    const res = await qRun(ctx.db, 'UPDATE sessions SET is_deleted = 1, is_open = 0, treat_used_cents = 0, updated_at = ? WHERE id = ? AND is_deleted = 0', [nowMs(), sess.id]);
    deletedSessions += res.meta?.changes || 0;
  }
  return { deletedSessions, refundedOrders, refundedTotalCents, refundedTotal: money(refundedTotalCents) };
}
async function expandRecurringStore(db, classId, store, cutoffTime) {
  const today = taipeiDateString();
  const holidays = await qAll(db, 'SELECT holiday_date FROM holidays WHERE class_id = ? AND holiday_date >= ?', [classId, today]);
  const holidaySet = new Set(holidays.map((h) => h.holiday_date));
  let created = 0, existing = 0, skippedHoliday = 0, skippedCutoff = 0, emptyMenu = 0;
  const createdDates = [];
  for (let i = 0; i < 14; i++) {
    const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + i);
    const dateStr = d.toISOString().slice(0, 10);
    if (holidaySet.has(dateStr)) { skippedHoliday++; continue; }
    const cutoffMs = taipeiLocalToMs(dateStr, cutoffTime);
    if (cutoffMs <= nowMs()) { skippedCutoff++; continue; }
    const ins = await qRun(db, `INSERT INTO sessions (id, class_id, store_id, order_date, cutoff_at, cutoff_iso, week_label, is_open, is_treat, treat_cap_cents, treat_used_cents, start_notice_sent, cutoff_reminder_sent, is_deleted, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 0, 1, 0, 0, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE class_id = ? AND store_id = ? AND order_date = ? AND is_deleted = 0)`,
      [uuid(), classId, store.id, dateStr, cutoffMs, new Date(cutoffMs).toISOString(), weekLabelOf(dateStr), nowMs(), nowMs(), classId, store.id, dateStr]);
    if (ins.meta?.changes) { created++; createdDates.push(dateStr); if (!(await menuCountFor(db, classId, store.id, dateStr))) emptyMenu++; }
    else existing++;
  }
  return { created, existing, skippedHoliday, skippedCutoff, emptyMenu, createdDates };
}
async function findOrCreateStoreByName(db, classId, name) {
  const clean = reqStr(name, 60);
  if (!clean) throw appError('INVALID_INPUT', '店家名稱不可空白。');
  const dup = await qOne(db, 'SELECT * FROM stores WHERE class_id = ? AND name = ?', [classId, clean]);
  if (dup) {
    if (dup.is_deleted || !dup.is_active) await qRun(db, 'UPDATE stores SET is_deleted = 0, is_active = 1, updated_at = ? WHERE id = ?', [nowMs(), dup.id]);
    return { ...dup, is_deleted: 0, is_active: 1, created: false };
  }
  const id = uuid();
  await qRun(db, 'INSERT INTO stores (id, class_id, name, sort_order, is_active, is_deleted, created_at, updated_at) VALUES (?, ?, ?, 0, 1, 0, ?, ?)', [id, classId, clean, nowMs(), nowMs()]);
  return { id, class_id: classId, name: clean, is_active: 1, is_deleted: 0, created: true };
}
// 每日菜單批次匯入（2027-01-02 修寫入慢）：舊版逐品項 SELECT+INSERT/UPDATE、
// 逐日 SELECT+INSERT 場次，整月菜單要數百次串行 D1 往返。改為：先在記憶體
// 驗證/去重，依店家各一次查詢預載既有品項與場次，再以 db.batch 分批寫入
// （每批 50 句、批內單一交易；批與批之間非原子，與舊版逐筆語意相同，
// 重跑匯入為 upsert 可安全補齊）。entries: [{storeId, date, items, namePrefix, cutoffTime}]
async function importDailyEntries(db, classId, entries) {
  const byKey = new Map(); // storeId|date|name -> 品項（同批重複後者覆蓋，saved 仍逐筆計）
  const sessionDays = new Map(); // storeId|date -> cutoffTime（有成功品項才建草稿場次）
  let saved = 0;
  for (const entry of entries) {
    let entrySaved = 0;
    for (const item of entry.items.slice(0, 100)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw appError('INVALID_INPUT', '匯入資料格式不正確。');
      try {
        const name = reqStr(`${entry.namePrefix || ''}${item.name || ''}`, 80);
        if (!name) continue;
        const parsed = {
          storeId: entry.storeId, date: entry.date, name,
          dish: reqStr(item.dish || '', 80),
          priceCents: reqMoney(item.price, { allowZero: true, name: '品項價格' }),
          optionsJson: JSON.stringify(normalizeOptions(item.options)),
          vegetarian: item.vegetarian === true ? 1 : 0,
          sortOrder: reqInt(item.sortOrder ?? 0, 0, 10000, '排序'),
        };
        byKey.set(`${entry.storeId}|${entry.date}|${name}`, parsed);
        saved++; entrySaved++;
      } catch (e) { if (e?.code === 'INVALID_INPUT') continue; throw e; }
    }
    if (entrySaved) sessionDays.set(`${entry.storeId}|${entry.date}`, entry.cutoffTime || '10:00');
  }
  if (!saved) return { saved: 0, createdItems: 0, createdSessions: 0 };
  const storeIds = [...new Set([...byKey.values()].map((x) => x.storeId))];
  const existingItems = new Map();
  const existingSessions = new Set();
  await Promise.all(storeIds.map(async (storeId) => {
    const dates = [...byKey.values()].filter((x) => x.storeId === storeId).map((x) => x.date).sort();
    const [items, sessions] = await Promise.all([
      qAll(db, 'SELECT id, name, menu_date, is_deleted, created_at FROM menu_items WHERE class_id = ? AND store_id = ? AND menu_date >= ? AND menu_date <= ? ORDER BY is_deleted ASC, created_at ASC', [classId, storeId, dates[0], dates[dates.length - 1]]),
      qAll(db, 'SELECT order_date FROM sessions WHERE class_id = ? AND store_id = ? AND order_date >= ? AND order_date <= ?', [classId, storeId, dates[0], dates[dates.length - 1]]),
    ]);
    for (const r of items) {
      const k = `${storeId}|${r.menu_date}|${r.name}`;
      if (!existingItems.has(k)) existingItems.set(k, r.id);
    }
    for (const r of sessions) existingSessions.add(`${storeId}|${r.order_date}`);
  }));
  const now = nowMs();
  const stmts = [];
  let createdItems = 0, createdSessions = 0;
  for (const [k, x] of byKey) {
    const existingId = existingItems.get(k);
    if (existingId) {
      stmts.push(stmt(db, 'UPDATE menu_items SET dish = ?, price_cents = ?, options_json = ?, is_vegetarian = ?, is_active = 1, is_deleted = 0, updated_at = ? WHERE id = ?', [x.dish, x.priceCents, x.optionsJson, x.vegetarian, now, existingId]));
    } else {
      createdItems++;
      stmts.push(stmt(db, 'INSERT INTO menu_items (id, class_id, store_id, name, dish, price_cents, options_json, menu_date, is_vegetarian, is_active, is_deleted, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)',
        [uuid(), classId, x.storeId, x.name, x.dish, x.priceCents, x.optionsJson, x.date, x.vegetarian, x.sortOrder, now, now]));
    }
  }
  for (const [k, cutoffTime] of sessionDays) {
    if (existingSessions.has(k)) continue; // 已有場次（含已刪除）不重建，尊重管理員刪除
    const [storeId, date] = k.split('|');
    const cutoffMs = taipeiLocalToMs(date, reqTime(cutoffTime) || '10:00');
    createdSessions++;
    stmts.push(stmt(db, `INSERT INTO sessions (id, class_id, store_id, order_date, cutoff_at, cutoff_iso, week_label, is_open, is_treat, treat_cap_cents, treat_used_cents, start_notice_sent, cutoff_reminder_sent, is_deleted, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, ?, ?)`,
      [uuid(), classId, storeId, date, cutoffMs, new Date(cutoffMs).toISOString(), weekLabelOf(date), now, now]));
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return { saved, createdItems, createdSessions };
}

export const adminActions = {
  // ---- 場次排程 ----
  async adminSaveSession(data, ctx) {
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.storeId), ctx.classId]);
    if (!store) throw appError('NOT_FOUND', '店家不存在或已刪除。');
    const orderDate = reqStr(data.orderDate, 10);
    if (!isValidDateStr(orderDate)) throw appError('INVALID_INPUT', '請選擇訂餐日期。');
    const existing = data.sessionId
      ? await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.sessionId), ctx.classId])
      : null;
    if (data.sessionId && !existing) throw appError('NOT_FOUND', '場次不存在或已刪除。');
    if (!existing && orderDate < taipeiDateString()) throw appError('INVALID_INPUT', '新增場次的訂餐日期不可為過去日期。');
    const cutoffMs = cutoffMsForDate(orderDate, data.cutoffTime === undefined || data.cutoffTime === null || data.cutoffTime === '' ? '10:00' : data.cutoffTime);
    if (!cutoffMs) throw appError('INVALID_INPUT', '請選擇截止日期與時間。');
    // 截止可跨日：前一天晚上、訂餐日當天或延後皆可（2026-12-17），差距過大只警告不擋。
    const isTreat = reqBool(data.isTreat, false, '請客設定');
    const treatCapCents = isTreat ? reqMoney(data.treatCap, { name: '請客金額上限' }) : 0;
    const weekLabel = weekLabelOf(orderDate);
    const duplicate = await qOne(ctx.db, `SELECT id FROM sessions WHERE class_id = ? AND store_id = ? AND order_date = ? AND is_deleted = 0 ${existing ? 'AND id <> ?' : ''} LIMIT 1`,
      existing ? [ctx.classId, store.id, orderDate, existing.id] : [ctx.classId, store.id, orderDate]);
    if (duplicate && !reqBool(data.allowDuplicate, false, '重複場次確認')) {
      throw appError('DUPLICATE_SESSION', `「${store.name}」在 ${orderDate} 已有場次。若確定要再新增一個同店同日場次，請再次確認。`, 409);
    }
    const stats = existing ? await sessionOrderStats(ctx.db, existing.id) : { orderCount: 0, orderTotalCents: 0 };
    const riskyChange = existing && (existing.store_id !== store.id || existing.order_date !== orderDate || Boolean(existing.is_treat) !== isTreat || Number(existing.treat_cap_cents || 0) !== treatCapCents);
    if (existing && stats.orderCount && riskyChange && !reqBool(data.confirmExistingOrders, false, '既有訂單確認')) {
      throw appError('CONFIRM_REQUIRED', `此場次已有 ${stats.orderCount} 筆訂單。改店家、日期或請客設定不會自動改寫既有訂單品項與折抵，確定要儲存嗎？`, 409);
    }
    const warn = await sessionWarnings(ctx.db, ctx.classId, store, orderDate, cutoffMs);
    if (existing) {
      await qRun(ctx.db, `UPDATE sessions SET store_id = ?, order_date = ?, cutoff_at = ?, cutoff_iso = ?, week_label = ?, is_treat = ?, treat_cap_cents = ?,
        cutoff_reminder_sent = CASE WHEN cutoff_at <> ? THEN 0 ELSE cutoff_reminder_sent END, updated_at = ? WHERE id = ? AND is_deleted = 0`,
        [store.id, orderDate, cutoffMs, new Date(cutoffMs).toISOString(), weekLabel, isTreat ? 1 : 0, treatCapCents, cutoffMs, nowMs(), existing.id]);
      await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSaveSession', 'session', existing.id, { orderDate, storeId: store.id, orderCount: stats.orderCount, warnings: warn.warnings.map((w) => w.code) });
      return { ok: true, sessionId: existing.id, orderDate, weekLabel, autoOpen: Boolean(existing.is_open), isOpen: Boolean(existing.is_open), isClosed: Boolean(existing.closed_at), cutoffPassed: cutoffMs <= nowMs(), menuCount: warn.menuCount, isHoliday: warn.isHoliday, warnings: warn.warnings, orderCount: stats.orderCount };
    }
    const dates = weekDates(weekLabel);
    const weekOpen = await qOne(ctx.db, `SELECT COUNT(*) AS c FROM sessions WHERE class_id = ? AND order_date >= ? AND order_date <= ?
      AND is_open = 1 AND closed_at IS NULL AND is_deleted = 0`, [ctx.classId, dates[0], dates[6]]);
    const autoOpen = Number(weekOpen?.c || 0) > 0;
    const id = uuid();
    await qRun(ctx.db, `INSERT INTO sessions (id, class_id, store_id, order_date, cutoff_at, cutoff_iso, week_label, is_open, is_treat, treat_cap_cents, treat_used_cents, start_notice_sent, cutoff_reminder_sent, closed_at, is_deleted, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, NULL, 0, ?, ?)`,
      [id, ctx.classId, store.id, orderDate, cutoffMs, new Date(cutoffMs).toISOString(), weekLabel, autoOpen ? 1 : 0, isTreat ? 1 : 0, treatCapCents, nowMs(), nowMs()]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSaveSession', 'session', id, { orderDate, storeId: store.id, autoOpen, warnings: warn.warnings.map((w) => w.code) });
    return { ok: true, sessionId: id, orderDate, weekLabel, autoOpen, isOpen: autoOpen, isClosed: false, cutoffPassed: cutoffMs <= nowMs(), menuCount: warn.menuCount, isHoliday: warn.isHoliday, warnings: warn.warnings, orderCount: 0 };
  },
  async adminSetWeekCutoff(data, ctx) {
    const week = requireWeek(data.weekLabel, currentWeekLabel());
    const hhmm = reqTime(data.cutoffTime === undefined || data.cutoffTime === null || data.cutoffTime === '' ? '10:00' : data.cutoffTime);
    if (!hhmm) throw appError('INVALID_INPUT', '請輸入截止時間（HH:mm）。');
    const today = taipeiDateString();
    const sessions = await qAll(ctx.db, `SELECT * FROM sessions WHERE class_id = ? AND order_date >= ? AND order_date <= ? AND is_deleted = 0
      ORDER BY order_date ASC, cutoff_at ASC`, [ctx.classId, week.startDate, week.endDate]);
    let updated = 0, skippedPast = 0, skippedClosed = 0, cutoffPassed = 0;
    for (const sess of sessions) {
      if (sess.order_date < today) { skippedPast++; continue; }
      if (sess.closed_at) { skippedClosed++; continue; }
      const ms = taipeiLocalToMs(sess.order_date, hhmm);
      if (ms <= nowMs()) cutoffPassed++;
      const res = await qRun(ctx.db, 'UPDATE sessions SET cutoff_at = ?, cutoff_iso = ?, week_label = ?, cutoff_reminder_sent = 0, updated_at = ? WHERE id = ? AND is_deleted = 0', [ms, new Date(ms).toISOString(), week.weekLabel, nowMs(), sess.id]);
      updated += res.meta?.changes || 0;
    }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSetWeekCutoff', 'week', week.weekLabel, { cutoffTime: hhmm, updated, skippedPast, skippedClosed, cutoffPassed });
    return { ok: true, weekLabel: week.weekLabel, dates: week.dates, cutoffTime: hhmm, updated, skippedPast, skippedClosed, cutoffPassed, total: sessions.length };
  },
  async adminUpdateSessionCutoff(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '場次不存在或已刪除。');
    const cutoffMs = cutoffMsForDate(session.order_date, data.cutoffTime === undefined || data.cutoffTime === null || data.cutoffTime === '' ? '10:00' : data.cutoffTime);
    if (!cutoffMs) throw appError('INVALID_INPUT', '請選擇截止日期與時間。');
    if (cutoffMs <= nowMs() && !reqBool(data.confirmPastCutoff, false, '截止已過確認')) throw appError('CONFIRM_REQUIRED', '截止時間已過，學生將無法下單或改單。確定要設定嗎？', 409);
    await qRun(ctx.db, 'UPDATE sessions SET cutoff_at = ?, cutoff_iso = ?, week_label = ?, cutoff_reminder_sent = 0, updated_at = ? WHERE id = ? AND is_deleted = 0', [cutoffMs, new Date(cutoffMs).toISOString(), weekLabelOf(session.order_date), nowMs(), session.id]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminUpdateSessionCutoff', 'session', session.id, { orderDate: session.order_date, cutoffMs });
    return { ok: true, cutoffPassed: cutoffMs <= nowMs() };
  },
  async adminUpdateSessionDate(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '場次不存在或已刪除。');
    const newDate = reqStr(data.orderDate, 10);
    if (!isValidDateStr(newDate)) throw appError('INVALID_INPUT', '請選擇訂餐日期。');
    // 搬移保留截止與訂餐日的相對偏移（如前一天 21:00 截止，搬移後仍為新日期前一天 21:00）
    const dayShiftMs = Date.parse(newDate + 'T00:00:00Z') - Date.parse(session.order_date + 'T00:00:00Z');
    const newCutoff = Number(session.cutoff_at) + dayShiftMs;
    if (newCutoff <= nowMs()) throw appError('INVALID_INPUT', '搬移後的截止時間已過，請選未來的日期。');
    const duplicate = await qOne(ctx.db, 'SELECT id FROM sessions WHERE class_id = ? AND store_id = ? AND order_date = ? AND is_deleted = 0 AND id <> ? LIMIT 1', [ctx.classId, session.store_id, newDate, session.id]);
    if (duplicate && !reqBool(data.allowDuplicate, false, '重複場次確認')) throw appError('DUPLICATE_SESSION', `該店家在 ${newDate} 已有場次。若確定仍要搬移，請再次確認。`, 409);
    const stats = await sessionOrderStats(ctx.db, session.id);
    if (stats.orderCount && newDate !== session.order_date && !reqBool(data.confirmExistingOrders, false, '既有訂單確認')) {
      throw appError('CONFIRM_REQUIRED', `此場次已有 ${stats.orderCount} 筆訂單，搬移日期會改變訂單所屬日期與取餐日。確定要搬移嗎？`, 409);
    }
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ?', [session.store_id, ctx.classId]);
    const warn = store ? await sessionWarnings(ctx.db, ctx.classId, store, newDate, newCutoff) : { menuCount: 0, isHoliday: false, warnings: [] };
    await qRun(ctx.db, 'UPDATE sessions SET order_date = ?, week_label = ?, cutoff_at = ?, cutoff_iso = ?, cutoff_reminder_sent = 0, updated_at = ? WHERE id = ? AND is_deleted = 0', [newDate, weekLabelOf(newDate), newCutoff, new Date(newCutoff).toISOString(), nowMs(), session.id]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminUpdateSessionDate', 'session', session.id, { from: session.order_date, to: newDate, orderCount: stats.orderCount, warnings: warn.warnings.map((w) => w.code) });
    return { ok: true, orderDate: newDate, weekLabel: weekLabelOf(newDate), menuCount: warn.menuCount, isHoliday: warn.isHoliday, warnings: warn.warnings, orderCount: stats.orderCount };
  },
  async adminCloseSession(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '場次不存在或已刪除。');
    if (session.closed_at && !session.is_open) return { ok: true, alreadyClosed: true };
    await qRun(ctx.db, 'UPDATE sessions SET is_open = 0, closed_at = ?, updated_at = ? WHERE id = ? AND is_deleted = 0', [nowMs(), nowMs(), session.id]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminCloseSession', 'session', session.id, { orderDate: session.order_date });
    return { ok: true, alreadyClosed: false };
  },
  async adminReopenSession(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '場次不存在或已刪除。');
    if (session.is_open && !session.closed_at) return { ok: true, alreadyOpen: true };
    if (Number(session.cutoff_at) <= nowMs() && !reqBool(data.confirmPastCutoff, false, '截止已過確認')) {
      throw appError('CONFIRM_REQUIRED', '此場次截止時間已過，重新開放後學生仍無法下單。確定要重新開放嗎？', 409);
    }
    await qRun(ctx.db, 'UPDATE sessions SET is_open = 1, closed_at = NULL, week_label = ?, start_notice_sent = 0, cutoff_reminder_sent = 0, updated_at = ? WHERE id = ? AND is_deleted = 0', [weekLabelOf(session.order_date), nowMs(), session.id]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminReopenSession', 'session', session.id, { orderDate: session.order_date });
    return { ok: true, alreadyOpen: false, cutoffPassed: Number(session.cutoff_at) <= nowMs() };
  },
  async adminDeleteSession(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '場次不存在或已刪除。');
    const r = await refundAndDeleteSessions(ctx, [session], '場次取消退款');
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminDeleteSession', 'session', session.id, { orderDate: session.order_date, refundedCount: r.refundedOrders, refundedTotalCents: r.refundedTotalCents });
    return { ok: true, refundedCount: r.refundedOrders, refundedTotal: r.refundedTotal };
  },
  async adminPublishWeek(data, ctx) {
    const week = requireWeek(data.weekLabel, nextWeekLabel());
    const today = taipeiDateString();
    const sessions = await qAll(ctx.db, `SELECT s.*, st.name AS store_name FROM sessions s JOIN stores st ON st.id = s.store_id
      WHERE s.class_id = ? AND s.order_date >= ? AND s.order_date <= ? AND s.is_deleted = 0
      ORDER BY s.order_date ASC, s.cutoff_at ASC`, [ctx.classId, week.startDate, week.endDate]);
    const drafts = sessions.filter((x) => !x.is_open && !x.closed_at && x.order_date >= today);
    const skippedPast = sessions.filter((x) => !x.is_open && !x.closed_at && x.order_date < today).length;
    const skippedClosed = sessions.filter((x) => x.closed_at).length;
    let emptyMenuCount = 0;
    for (const sess of drafts) if (!(await menuCountFor(ctx.db, ctx.classId, sess.store_id, sess.order_date))) emptyMenuCount++;
    if (emptyMenuCount && !reqBool(data.confirmEmptyMenu, false, '空菜單確認')) {
      throw appError('CONFIRM_REQUIRED', `這一週有 ${emptyMenuCount} 個草稿場次沒有可用品項，公布後學生點入會看到空菜單。確定仍要公布嗎？`, 409);
    }
    if (drafts.length) {
      for (const sess of drafts) {
        await qRun(ctx.db, 'UPDATE sessions SET is_open = 1, closed_at = NULL, week_label = ?, start_notice_sent = 0, cutoff_reminder_sent = 0, updated_at = ? WHERE id = ? AND is_deleted = 0 AND is_open = 0 AND closed_at IS NULL', [week.weekLabel, nowMs(), sess.id]);
      }
    }
    let pushSent = 0, pushAttempted = 0;
    if (drafts.length && pushConfigured(ctx.env)) {
      try {
        const range = `${week.startDate.slice(5).replace('-', '/')}–${week.endDate.slice(5).replace('-', '/')}`;
        const r = await sendPushToClass(ctx.db, ctx.env, ctx.classId, { title: '訂餐開始囉！', body: `${range} 已公布 ${drafts.length} 個訂餐場次。`, url: '/' });
        pushSent = r.sent; pushAttempted = r.attempted;
        for (const sess of drafts) await qRun(ctx.db, 'UPDATE sessions SET start_notice_sent = 1 WHERE id = ?', [sess.id]);
      } catch (e) { console.error('publish push error', e); }
    }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminPublishWeek', 'week', week.weekLabel, { published: drafts.length, skippedPast, skippedClosed, emptyMenuCount, pushSent });
    return { ok: true, weekLabel: week.weekLabel, dates: week.dates, published: drafts.length, skippedPast, skippedClosed, emptyMenuCount, pushSent, pushAttempted, total: sessions.length };
  },
  async adminSetHoliday(data, ctx) {
    const date = reqStr(data.date, 10);
    if (!isValidDateStr(date)) throw appError('INVALID_INPUT', '日期格式不正確。');
    const note = reqStr(data.note, 60);
    await qRun(ctx.db, `INSERT INTO holidays (id, class_id, holiday_date, note, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(class_id, holiday_date) DO UPDATE SET note = excluded.note`, [uuid(), ctx.classId, date, note, nowMs()]);
    const stats = await qOne(ctx.db, `SELECT COUNT(*) AS total, COALESCE(SUM(is_open),0) AS open_count FROM sessions WHERE class_id = ? AND order_date = ? AND is_deleted = 0`, [ctx.classId, date]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSetHoliday', 'holiday', date, { sessionCount: Number(stats?.total || 0), openCount: Number(stats?.open_count || 0) });
    return { ok: true, date, sessionCount: Number(stats?.total || 0), openCount: Number(stats?.open_count || 0) };
  },
  async adminRemoveHoliday(data, ctx) {
    const date = reqStr(data.date, 10);
    if (!isValidDateStr(date)) throw appError('INVALID_INPUT', '日期格式不正確。');
    const res = await qRun(ctx.db, 'DELETE FROM holidays WHERE class_id = ? AND holiday_date = ?', [ctx.classId, date]);
    let materialized = 0;
    if (res.meta?.changes) {
      const recurring = await qAll(ctx.db, `SELECT r.*, st.name AS store_name, st.is_active AS store_is_active FROM recurring_menu r
        JOIN stores st ON st.id = r.store_id AND st.class_id = r.class_id
        WHERE r.class_id = ? AND r.is_active = 1 AND st.is_deleted = 0 AND st.is_active = 1`, [ctx.classId]);
      for (const rec of recurring) {
        const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ?', [rec.store_id, ctx.classId]);
        if (store) materialized += (await expandRecurringStore(ctx.db, ctx.classId, store, rec.cutoff_time)).created;
      }
    }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminRemoveHoliday', 'holiday', date, { removed: res.meta?.changes || 0, materialized });
    return { ok: true, date, removed: res.meta?.changes || 0, materialized };
  },
  async adminGetWeekSchedule(data, ctx) {
    const week = requireWeek(data.weekLabel, nextWeekLabel());
    const today = taipeiDateString();
    // 漸進載入：part=core 先回場次/店家/放假基本資料；part=extras 後補空菜單/訂單數/固定店家。
    // 不帶 part 維持完整回傳（相容既有呼叫與測試）。
    const part = data.part === 'core' || data.part === 'extras' ? data.part : 'full';
    const needCore = part !== 'extras';
    const needExtras = part !== 'core';
    const [sessions, stores, holidays, recurring, menuCounts, orderCounts] = await Promise.all([
      needCore || needExtras ? qAll(ctx.db, `SELECT * FROM sessions WHERE class_id = ? AND order_date >= ? AND order_date <= ? AND is_deleted = 0
        ORDER BY order_date ASC, cutoff_at ASC, created_at ASC`, [ctx.classId, week.startDate, week.endDate]) : [],
      qAll(ctx.db, 'SELECT * FROM stores WHERE class_id = ? ORDER BY sort_order ASC, name ASC', [ctx.classId]),
      needCore ? qAll(ctx.db, 'SELECT holiday_date FROM holidays WHERE class_id = ? AND holiday_date >= ? AND holiday_date <= ?', [ctx.classId, week.startDate, week.endDate]) : [],
      needExtras ? qAll(ctx.db, 'SELECT * FROM recurring_menu WHERE class_id = ? AND is_active = 1', [ctx.classId]) : [],
      needExtras ? qAll(ctx.db, `SELECT store_id, menu_date, COUNT(*) AS c FROM menu_items
        WHERE class_id = ? AND is_deleted = 0 AND is_active = 1 AND (menu_date = '1970-01-01' OR (menu_date >= ? AND menu_date <= ?))
        GROUP BY store_id, menu_date`, [ctx.classId, week.startDate, week.endDate]) : [],
      needExtras ? qAll(ctx.db, `SELECT o.session_id, COUNT(*) AS c, COALESCE(SUM(o.total_cents),0) AS total_cents
        FROM orders o JOIN sessions s ON s.id = o.session_id
        WHERE s.class_id = ? AND s.order_date >= ? AND s.order_date <= ? AND s.is_deleted = 0 AND o.is_deleted = 0
        GROUP BY o.session_id`, [ctx.classId, week.startDate, week.endDate]) : [],
    ]);
    const storeById = new Map(stores.map((s) => [s.id, s]));
    const holidaySet = new Set(holidays.map((h) => h.holiday_date));
    const generalCount = new Map(), dailyCount = new Map();
    for (const r of menuCounts) {
      if (r.menu_date === '1970-01-01') generalCount.set(r.store_id, Number(r.c || 0));
      else dailyCount.set(`${r.store_id}:${r.menu_date}`, Number(r.c || 0));
    }
    const menuCountOf = (storeId, date) => (generalCount.get(storeId) || 0) + (dailyCount.get(`${storeId}:${date}`) || 0);
    const orderBySession = new Map(orderCounts.map((r) => [r.session_id, { orderCount: Number(r.c || 0), orderTotal: money(r.total_cents) }]));
    const sessionRows = sessions.map((sess) => {
      const store = storeById.get(sess.store_id);
      const menuCount = needExtras ? menuCountOf(sess.store_id, sess.order_date) : null;
      const st = sessionStatus(sess, { menuCount, isHoliday: holidaySet.has(sess.order_date) });
      const ord = needExtras ? (orderBySession.get(sess.id) || { orderCount: 0, orderTotal: 0 }) : { orderCount: null, orderTotal: null };
      return {
        sessionId: sess.id, storeId: sess.store_id, storeName: store?.name || '未命名店家',
        storeIsActive: Boolean(store?.is_active), storeIsDeleted: Boolean(store?.is_deleted),
        orderDate: sess.order_date, weekday: weekdayName(sess.order_date),
        monthDay: `${Number(sess.order_date.slice(5, 7))}/${Number(sess.order_date.slice(8, 10))}`,
        cutoffTime: sess.cutoff_iso, weekLabel: weekLabelOf(sess.order_date), storedWeekLabel: sess.week_label,
        isOpen: Boolean(sess.is_open), isClosed: Boolean(sess.closed_at), closedAt: sess.closed_at || null,
        isTreat: Boolean(sess.is_treat), treatCap: money(sess.treat_cap_cents), treatUsed: money(sess.treat_used_cents),
        ...st, ...ord,
      };
    });
    const summary = {
      total: sessionRows.length,
      open: sessionRows.filter((x) => x.status === 'open').length,
      draft: sessionRows.filter((x) => x.status === 'draft').length,
      cutoff: sessionRows.filter((x) => x.status === 'cutoff').length,
      closed: sessionRows.filter((x) => x.status === 'closed').length,
      emptyMenu: needExtras ? sessionRows.filter((x) => !x.hasMenu).length : null,
      holidaySessions: sessionRows.filter((x) => x.isHoliday).length,
      orders: needExtras ? sessionRows.reduce((n, x) => n + x.orderCount, 0) : null,
    };
    const currentLabel = currentWeekLabel(), nextLabel = nextWeekLabel();
    const friendlyPrefix = week.weekLabel === currentLabel ? '本週' : week.weekLabel === nextLabel ? '下週' : '';
    const storeRows = stores.filter((x) => !x.is_deleted).map((x) => ({
      storeId: x.id, name: x.name, isActive: Boolean(x.is_active), isDeleted: false,
      generalMenuCount: needExtras ? (generalCount.get(x.id) || 0) : null,
      dailyMenuCounts: needExtras ? Object.fromEntries(week.dates.map((d) => [d, dailyCount.get(`${x.id}:${d}`) || 0])) : null,
      menuCountsByDate: needExtras ? Object.fromEntries(week.dates.map((d) => [d, menuCountOf(x.id, d)])) : null,
    }));
    const recurringRows = recurring.filter((r) => !storeById.get(r.store_id)?.is_deleted).map((r) => ({
      storeId: r.store_id, storeName: storeById.get(r.store_id)?.name || '未命名店家', cutoffTime: r.cutoff_time,
      storeIsActive: Boolean(storeById.get(r.store_id)?.is_active), generalMenuCount: generalCount.get(r.store_id) || 0,
    }));
    if (part === 'extras') {
      return {
        weekLabel: week.weekLabel, part,
        sessionExtras: sessionRows.map((x) => ({ sessionId: x.sessionId, menuCount: x.menuCount, hasMenu: x.hasMenu, orderCount: x.orderCount, orderTotal: x.orderTotal })),
        stores: storeRows, recurring: recurringRows,
        summaryPatch: { emptyMenu: summary.emptyMenu, orders: summary.orders },
      };
    }
    return {
      weekLabel: week.weekLabel, requestedWeekLabel: week.requestedWeekLabel, part,
      partial: part === 'core',
      currentWeekLabel: currentLabel, nextWeekLabel: nextLabel, today,
      dates: week.dates, startDate: week.startDate, endDate: week.endDate,
      dateRangeLabel: `${week.startDate.slice(5).replace('-', '/')}–${week.endDate.slice(5).replace('-', '/')}`,
      friendlyLabel: `${friendlyPrefix ? friendlyPrefix + ' ' : ''}${week.startDate.slice(5).replace('-', '/')}–${week.endDate.slice(5).replace('-', '/')}`,
      summary,
      stores: storeRows,
      holidayDates: [...holidaySet],
      recurring: part === 'core' ? null : recurringRows,
      sessions: sessionRows,
    };
  },
  async adminSaveRecurring(data, ctx) {
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.storeId), ctx.classId]);
    if (!store) throw appError('NOT_FOUND', '店家不存在或已刪除。');
    const enabled = reqBool(data.enabled, true, '固定店家開關');
    if (enabled) {
      if (!store.is_active) throw appError('CLOSED', `「${store.name}」目前停用，請先啟用店家再設為固定店家。`);
      const cutoffTime = reqTime(data.cutoffTime === undefined || data.cutoffTime === null || data.cutoffTime === '' ? '10:00' : data.cutoffTime);
      if (!cutoffTime) throw appError('INVALID_INPUT', '請選擇每天截止時間。');
      await qRun(ctx.db, `INSERT INTO recurring_menu (id, class_id, store_id, cutoff_time, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(class_id, store_id) DO UPDATE SET cutoff_time = excluded.cutoff_time, is_active = 1, updated_at = excluded.updated_at`,
        [uuid(), ctx.classId, store.id, cutoffTime, nowMs(), nowMs()]);
      const expanded = await expandRecurringStore(ctx.db, ctx.classId, store, cutoffTime);
      await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSaveRecurring', 'store', store.id, { enabled: true, cutoffTime, ...expanded });
      return { ok: true, storeId: store.id, storeName: store.name, cutoffTime, ...expanded };
    }
    const res = await qRun(ctx.db, 'UPDATE recurring_menu SET is_active = 0, updated_at = ? WHERE class_id = ? AND store_id = ?', [nowMs(), ctx.classId, store.id]);
    const retained = await qOne(ctx.db, 'SELECT COUNT(*) AS c FROM sessions WHERE class_id = ? AND store_id = ? AND order_date >= ? AND is_deleted = 0', [ctx.classId, store.id, taipeiDateString()]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSaveRecurring', 'store', store.id, { enabled: false, retainedSessions: Number(retained?.c || 0) });
    return { ok: true, disabled: res.meta?.changes || 0, retainedSessions: Number(retained?.c || 0) };
  },
  async adminClearRecurring(_data, ctx) {
    const recurring = await qAll(ctx.db, 'SELECT * FROM recurring_menu WHERE class_id = ? AND is_active = 1', [ctx.classId]);
    if (!recurring.length) throw appError('INVALID_INPUT', '目前沒有啟用中的固定店家。');
    const storeIds = [...new Set(recurring.map((r) => r.store_id))];
    const stores = await qAll(ctx.db, `SELECT id, name FROM stores WHERE class_id = ? AND id IN (${storeIds.map(() => '?').join(',')})`, [ctx.classId, ...storeIds]);
    const today = taipeiDateString();
    const sessions = await qAll(ctx.db, `SELECT * FROM sessions WHERE store_id IN (${storeIds.map(() => '?').join(',')}) AND class_id = ? AND is_deleted = 0 AND order_date >= ?`, [...storeIds, ctx.classId, today]);
    const r = await refundAndDeleteSessions(ctx, sessions, '場次取消退款');
    for (const rec of recurring) await qRun(ctx.db, 'UPDATE recurring_menu SET is_active = 0, updated_at = ? WHERE id = ?', [nowMs(), rec.id]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminClearRecurring', 'recurring', storeIds.join(','), { clearedRecurring: recurring.length, ...r });
    return { ok: true, clearedRecurring: recurring.length, storeNames: stores.map((x) => x.name), deletedSessions: r.deletedSessions, refundedOrders: r.refundedOrders, refundedTotal: r.refundedTotal };
  },

  // ---- 總覽 / 帳號 / 設定 ----
  async adminGetDashboard(data, ctx) {
    const date = isValidDateStr(data.date) ? data.date : taipeiDateString();
    const [summary, debtRows, dutyStudents, totals] = await Promise.all([
      loadDaySummary(ctx.db, ctx.classId, date),
      qAll(ctx.db, `SELECT o.user_id, u.seat_no, u.student_no, u.student_name, u.wallet_balance_cents,
        SUM(MAX(0, o.total_cents - o.prior_paid_cents)) AS debt_cents, COUNT(*) AS order_count
      FROM orders o LEFT JOIN users u ON u.id = o.user_id
      WHERE o.class_id = ? AND o.is_deleted = 0 AND o.payment_status IN ('UnpaidCash','PartiallyPaid')
      GROUP BY o.user_id HAVING debt_cents > 0`, [ctx.classId]),
      computeDuty(ctx.db, ctx.classId, date),
      walletTotals(ctx.db, ctx.classId),
    ]);
    const debtMap = new Map(debtRows.map((r) => [r.user_id, {
      userId: r.user_id, seatNo: r.seat_no || '', studentNo: r.student_no || '',
      studentName: r.student_name || '已刪除帳號', debt: money(r.debt_cents), debtCents: Number(r.debt_cents),
      orderCount: Number(r.order_count), walletBalance: money(Math.max(0, Number(r.wallet_balance_cents || 0))),
    }]));
    return { ...summary, ...totals, unpaidDebtors: [...debtMap.values()].sort((a, b) => String(a.seatNo).localeCompare(String(b.seatNo))), dutyStudents };
  },
  async adminGetDaySummary(data, ctx) {
    return adminActions.adminGetDashboard(data, ctx);
  },
  async adminGetActivityLog(data, ctx) {
    const limit = data.limit === undefined ? 50 : reqInt(data.limit, 1, 100, '筆數');
    const offset = data.offset === undefined ? 0 : reqInt(data.offset, 0, 1000000, '偏移');
    const rows = await qAll(ctx.db, 'SELECT * FROM audit_log WHERE class_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?', [ctx.classId, limit, offset]);
    const users = await qAll(ctx.db, 'SELECT id, seat_no, student_name FROM users WHERE class_id = ?', [ctx.classId]);
    const userById = new Map(users.map((u) => [u.id, u]));
    // 中文類型對照（其餘原樣回 action）
    const ACTION_LABELS = {
      adminTopUp: '儲值', placeOrder: '訂餐', updateOrder: '改單', deleteOrder: '取消訂單',
      adminSettleCash: '現金結帳', adminSettleAll: '繳清全部費用', adminConfirmPickup: '取餐標記', adminManualBalance: '手動調帳',
      adminPartialPay: '部分繳費', refundOrder: '退款', adminCreateUser: '新增帳號',
      adminBroadcast: '廣播', adminPublishWeek: '公布場次週', adminSaveSession: '儲存場次', adminSetWeekCutoff: '整週改截止', adminUpdateSessionCutoff: '改場次截止', adminUpdateSessionDate: '搬移場次', adminCloseSession: '關閉場次', adminReopenSession: '重新開放場次', adminDeleteSession: '刪除場次', adminSetHoliday: '設定放假', adminRemoveHoliday: '取消放假', adminSaveRecurring: '固定店家設定', adminClearRecurring: '取消全部固定店家', adminDeleteDailyMenu: '刪除整日每日菜單', adminDeleteDailyMenuItem: '刪除每日菜單品項', adminClearDailyMenus: '清除整月每日菜單', adminImportMonthlyMenu: '匯入月菜單', adminImportVendorMenu: '匯入廠商菜單',
    };
    // 金額欄位（皆為「分」，換算為元；依序取第一個出現的數字欄位）
    const AMOUNT_KEYS = ['amountCents', 'totalCents', 'refundedCents', 'refundedTotalCents', 'settledCents', 'appliedCents', 'amount'];
    return {
      logs: rows.map((r) => {
        let detail = {};
        try { detail = JSON.parse(r.detail_json || '{}'); } catch { detail = {}; }
        const actor = userById.get(r.actor_id);
        let amount = null;
        for (const k of AMOUNT_KEYS) {
          if (typeof detail[k] === 'number' && Number.isFinite(detail[k])) { amount = money(detail[k]); break; }
        }
        return {
          id: r.id, actorId: r.actor_id, actorSeatNo: actor?.seat_no || '', actorName: actor?.student_name || '',
          action: r.action, actionLabel: ACTION_LABELS[r.action] || r.action,
          targetType: r.target_type, targetId: r.target_id, detail, amount, createdAt: r.created_at,
        };
      }),
    };
  },
  async adminListUsers(_data, ctx) {
    const [users, totals, tempAdmin] = await Promise.all([
      qAll(ctx.db, 'SELECT * FROM users WHERE class_id = ? ORDER BY seat_no ASC', [ctx.classId]),
      walletTotals(ctx.db, ctx.classId),
      evaluateTempAdmin(ctx.db, ctx.env, ctx.classId).catch(() => null),
    ]);
    return { adminCount: users.filter((u) => u.role === 'Admin' && !u.is_disabled).length, ...totals, tempAdmin, users: users.map(publicUser) };
  },
  // 幹部唯讀：僅當日訂單（明細/品項整理/備註選項/付款取餐狀態），不含錢包總額與未繳名單
  async officerGetTodayOrders(_data, ctx) {
    const date = taipeiDateString();
    const summary = await loadDaySummary(ctx.db, ctx.classId, date);
    return {
      date: summary.date, sessions: summary.sessions, totalOrders: summary.totalOrders,
      totalAmount: summary.totalAmount, paidAmount: summary.paidAmount,
      outstandingAmount: summary.outstandingAmount, pickedUp: summary.pickedUp,
      byStore: summary.byStore, itemSummary: summary.itemSummary, orders: summary.orders,
      tempAdmin: await evaluateTempAdmin(ctx.db, ctx.env, ctx.classId).catch(() => null),
    };
  },
  async getTempAdminStatus(_data, ctx) {
    return { tempAdmin: ctx.tempAdmin || await evaluateTempAdmin(ctx.db, ctx.env, ctx.classId), isTempAdmin: Boolean(ctx.isTempAdmin), role: ctx.user.role, authorized: ctx.user.role === 'TempAdmin' };
  },
  // 相容舊 API（主入口已改為身分選單直接選 TempAdmin）：authorized=true 等同改身分為臨時管理員，
  // authorized=false 將臨時管理員降回幹部；學生/幹部以外的身分不適用。
  async adminSetTempAdminAuthorized(data, ctx) {
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    const authorized = reqBool(data.authorized, false, '臨時管理員授權');
    const fromRole = effectiveRole(target);
    if (fromRole === 'Admin') throw appError('INVALID_INPUT', '管理員不需臨時管理員身分。');
    const toRole = authorized ? 'TempAdmin' : (fromRole === 'TempAdmin' ? 'Officer' : fromRole);
    if (toRole !== fromRole) {
      const st = IDENTITY_STORAGE[toRole];
      await qRun(ctx.db, 'UPDATE users SET role = ?, is_officer = ?, temp_admin_authorized = ?, updated_at = ? WHERE id = ?',
        [st.dbRole, st.isOfficer, st.tempAdminAuthorized, nowMs(), target.id]);
      await bumpAuthVersion(ctx.db, target.id);
    }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSetTempAdminAuthorized', 'user', target.id, { authorized, fromRole, role: toRole });
    return { ok: true, userId: target.id, authorized, role: toRole };
  },
  async adminCreateUser(data, ctx) {
    const studentNo = reqStr(data.studentNo, 30);
    const seatNo = reqStr(data.seatNo || studentNo, 30);
    const studentName = reqStr(data.studentName, 24);
    const role = parseIdentity(data.role);
    if (!/^\d{1,30}$/.test(studentNo) || !/^\d{1,30}$/.test(seatNo)) throw appError('INVALID_INPUT', '座號/學號格式不正確。');
    if (!studentName) throw appError('INVALID_INPUT', '請填寫姓名。');
    const password = String(data.password || '');
    if (!password || password.length < 8 || password.length > 128) throw appError('WEAK_PASSWORD', '初始密碼須為 8–128 個字元。');
    const dup = await qOne(ctx.db, 'SELECT id FROM users WHERE class_id = ? AND (student_no = ? OR seat_no = ?)', [ctx.classId, studentNo, seatNo]);
    if (dup) throw appError('DUPLICATE', '此座號／學號已存在。', 409);
    const id = uuid();
    const { salt, hash } = await createPassword(password);
    const identity = IDENTITY_STORAGE[role];
    await qRun(ctx.db, 'INSERT INTO users (id, class_id, student_no, seat_no, student_name, email, password_hash, salt, role, is_officer, temp_admin_authorized, wallet_balance_cents, is_disabled, must_change_password, duty_exempt, auth_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?)',
      [id, ctx.classId, studentNo, seatNo, studentName, reqStr(data.email || '', 100), hash, salt, identity.dbRole, identity.isOfficer, identity.tempAdminAuthorized, nowMs(), nowMs()]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminCreateUser', 'user', id, { studentNo, role });
    const fresh = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ?', [id]);
    return { ok: true, user: publicUser(fresh) };
  },
  async adminSetUserDisabled(data, ctx) {
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    if (target.id === ctx.user.id) throw appError('FORBIDDEN', '不能停用自己的帳號。');
    const disabled = reqBool(data.disabled, false, '停用設定');
    if (disabled && target.role === 'Admin') {
      const admins = await qOne(ctx.db, "SELECT COUNT(*) AS c FROM users WHERE class_id = ? AND role = 'Admin' AND is_disabled = 0", [ctx.classId]);
      if (Number(admins?.c || 0) <= 1) throw appError('FORBIDDEN', '至少需保留一位管理員。');
    }
    await qRun(ctx.db, 'UPDATE users SET is_disabled = ?, updated_at = ? WHERE id = ?', [disabled ? 1 : 0, nowMs(), target.id]);
    if (disabled) await bumpAuthVersion(ctx.db, target.id);
    return { ok: true };
  },
  async adminDeleteUser(data, ctx) {
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    if (target.id === ctx.user.id) throw appError('FORBIDDEN', '不能刪除自己的帳號。');
    // 軟刪除：停用帳號，歷史訂單與交易保留（舊版硬刪除會讓交易斷鏈）
    await qRun(ctx.db, 'UPDATE users SET is_disabled = 1, updated_at = ? WHERE id = ?', [nowMs(), target.id]);
    await bumpAuthVersion(ctx.db, target.id);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminDeleteUser', 'user', target.id, { studentNo: target.student_no });
    return { ok: true };
  },
  async adminResetPassword(data, ctx) {
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    // 照舊系統：重設為預設密碼 lunch1234，下次登入須重新設定；舊 token 全部失效
    const { salt, hash } = await defaultPasswordCredentials();
    await qRun(ctx.db, 'UPDATE users SET password_hash = ?, salt = ?, must_change_password = 1, updated_at = ? WHERE id = ?', [hash, salt, nowMs(), target.id]);
    await bumpAuthVersion(ctx.db, target.id);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminResetPassword', 'user', target.id, {});
    return { ok: true, message: '已重設為預設密碼，該同學下次登入需重新設定。' };
  },
  async adminSetRole(data, ctx) {
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    const role = parseIdentity(data.role);
    const fromRole = effectiveRole(target);
    if (role === fromRole) return { ok: true, role, unchanged: true };
    // 防鎖死：不能變更自己的身分（請由其他管理員操作）；最後管理員保護另寫進同一句 UPDATE
    if (target.id === ctx.user.id) throw appError('FORBIDDEN', '不能變更自己的身分，請由其他管理員操作。');
    const identity = IDENTITY_STORAGE[role];
    const res = await qRun(ctx.db, `UPDATE users SET role = ?, is_officer = ?, temp_admin_authorized = ?, updated_at = ? WHERE id = ?
      AND NOT (role = 'Admin' AND ? != 'Admin' AND is_disabled = 0
        AND (SELECT COUNT(*) FROM users WHERE class_id = ? AND role = 'Admin' AND is_disabled = 0) <= 1)`,
      [identity.dbRole, identity.isOfficer, identity.tempAdminAuthorized, nowMs(), target.id, role, ctx.classId]);
    if (!res.meta?.changes) throw appError('FORBIDDEN', '至少需保留一位管理員。');
    await bumpAuthVersion(ctx.db, target.id);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSetRole', 'user', target.id, { fromRole, role });
    return { ok: true, role };
  },
  async adminGetSettings(_data, ctx) {
    const [classRow, announcement, aiGemini, aiOpenai, aiModel] = await Promise.all([
      getClass(ctx.db, ctx.classId),
      getSetting(ctx.db, ctx.classId, 'announcement', ''),
      getSetting(ctx.db, ctx.classId, 'ai_gemini_key', ''),
      getSetting(ctx.db, ctx.classId, 'ai_openai_key', ''),
      getSetting(ctx.db, ctx.classId, 'ai_gemini_model', ''),
    ]);
    return {
      pureBalanceMode: Boolean(classRow.pure_balance_mode), overdueRemindHours: Number(classRow.overdue_remind_hours || 24),
      votesPerWeek: Number(classRow.votes_per_week || 3), settlementCutoff: classRow.settlement_cutoff || '15:00',
      announcement, aiGeminiConfigured: Boolean(aiGemini || ctx.env.GEMINI_API_KEY), aiOpenaiConfigured: Boolean(aiOpenai || ctx.env.OPENAI_API_KEY),
      aiModel, className: classRow.name,
    };
  },
  async adminSaveSettings(data, ctx) {
    // 只更新有傳的欄位（舊 FRC 專案曾因全量覆寫把設定清空；此處絕不以空值覆寫未傳欄位）
    if (data.pureBalanceMode !== undefined) await qRun(ctx.db, 'UPDATE classes SET pure_balance_mode = ?, updated_at = ? WHERE class_id = ?', [reqBool(data.pureBalanceMode, false, '純儲值模式') ? 1 : 0, nowMs(), ctx.classId]);
    if (data.overdueRemindHours !== undefined) await qRun(ctx.db, 'UPDATE classes SET overdue_remind_hours = ?, updated_at = ? WHERE class_id = ?', [reqInt(data.overdueRemindHours, 1, 720, '催繳間隔'), nowMs(), ctx.classId]);
    if (data.className !== undefined) { const n = reqStr(data.className, 40); if (n) await qRun(ctx.db, 'UPDATE classes SET name = ?, updated_at = ? WHERE class_id = ?', [n, nowMs(), ctx.classId]); }
    if (data.announcement !== undefined) await setSetting(ctx.db, ctx.classId, 'announcement', reqStr(data.announcement, 500));
    if (data.votesPerWeek !== undefined) await qRun(ctx.db, 'UPDATE classes SET votes_per_week = ?, updated_at = ? WHERE class_id = ?', [reqInt(data.votesPerWeek, 0, 10, '每週投票上限'), nowMs(), ctx.classId]);
    if (data.settlementCutoff !== undefined) { const t = reqTime(data.settlementCutoff); if (!t) throw appError('INVALID_INPUT', '結帳截止時間格式不正確（HH:mm）。'); await qRun(ctx.db, 'UPDATE classes SET settlement_cutoff = ?, updated_at = ? WHERE class_id = ?', [t, nowMs(), ctx.classId]); }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSaveSettings', 'class', ctx.classId, {});
    return { ok: true };
  },
  async adminGetOverdueList(_data, ctx) {
    const cutoffThreshold = nowMs() - 24 * 3600 * 1000;
    const rows = await qAll(ctx.db, `SELECT o.user_id, u.seat_no, u.student_name,
        SUM(MAX(0, o.total_cents - o.prior_paid_cents)) AS debt_cents, COUNT(*) AS order_count
      FROM orders o JOIN sessions s ON s.id = o.session_id LEFT JOIN users u ON u.id = o.user_id
      WHERE o.class_id = ? AND o.is_deleted = 0 AND o.payment_status IN ('UnpaidCash','PartiallyPaid')
        AND s.cutoff_at <= ?
      GROUP BY o.user_id HAVING debt_cents > 0`, [ctx.classId, cutoffThreshold]);
    const overdue = rows.map((r) => ({
      userId: r.user_id, seatNo: r.seat_no || '', studentName: r.student_name || '已刪除帳號',
      debt: money(r.debt_cents), orderCount: Number(r.order_count),
    })).sort((a, b) => String(a.seatNo).localeCompare(String(b.seatNo)));
    return { overdue };
  },
  async adminGetTreatSessions(_data, ctx) {
    const rows = await qAll(ctx.db, 'SELECT * FROM sessions WHERE class_id = ? AND is_treat = 1 AND is_deleted = 0 ORDER BY order_date DESC LIMIT 50', [ctx.classId]);
    const storeIds = [...new Set(rows.map((s) => s.store_id))];
    const stores = storeIds.length ? await qAll(ctx.db, `SELECT * FROM stores WHERE id IN (${storeIds.map(() => '?').join(',')})`, storeIds) : [];
    const storeById = new Map(stores.map((s) => [s.id, s]));
    return {
      sessions: rows.map((s) => ({
        sessionId: s.id, storeName: storeById.get(s.store_id)?.name || '未命名店家',
        orderDate: s.order_date, cutoffTime: s.cutoff_iso, isOpen: Boolean(s.is_open),
        treatCap: money(s.treat_cap_cents), treatUsed: money(s.treat_used_cents),
        treatRemaining: money(s.treat_cap_cents),
        totalFree: money(s.treat_cap_cents),
      })),
    };
  },
  async adminResetAllData(data, ctx) {
    if (data.confirm !== 'RESET-ALL') throw appError('INVALID_INPUT', '請傳入 confirm=RESET-ALL 以確認清除全部資料。');
    // 刪除順序子表先行（migration 0004 起 FK 強制執行，父表先刪會被 RESTRICT 擋下）
    const tables = ['user_annual_reports', 'transactions', 'verification_records', 'orders', 'votes', 'duty_assignments', 'leave_requests', 'custom_debts', 'menu_recommendations', 'sessions', 'menu_items', 'recurring_menu', 'stores', 'calendar_event_logs', 'calendar_events', 'holidays', 'auth_tokens', 'audit_log', 'changelog', 'admin_activity_days', 'temp_admin_grants', 'fund_entries'];
    // 單一 batch 原子清除（中途失敗整批 rollback，不留半套資料）
    await ctx.db.batch([
      ...tables.map((t) => stmt(ctx.db, `DELETE FROM ${t} WHERE class_id = ?`, [ctx.classId])),
      stmt(ctx.db, 'DELETE FROM push_subscriptions WHERE user_id IN (SELECT id FROM users WHERE class_id = ?)', [ctx.classId]),
      stmt(ctx.db, 'DELETE FROM idempotency_keys WHERE user_id IN (SELECT id FROM users WHERE class_id = ?)', [ctx.classId]),
      stmt(ctx.db, 'DELETE FROM login_attempts', []),
      stmt(ctx.db, "DELETE FROM app_settings WHERE class_id = ? AND key IN ('last_overdue_reminder', 'last_calendar_reminder')", [ctx.classId]),
      stmt(ctx.db, 'UPDATE users SET wallet_balance_cents = 0, version = version + 1, updated_at = ? WHERE class_id = ?', [nowMs(), ctx.classId]),
    ]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminResetAllData', 'class', ctx.classId, {});
    return { ok: true };
  },
  async adminSetDutyExempt(data, ctx) {
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    await qRun(ctx.db, 'UPDATE users SET duty_exempt = ?, updated_at = ? WHERE id = ?', [reqBool(data.dutyExempt, false, '免值日設定') ? 1 : 0, nowMs(), target.id]);
    return { ok: true };
  },
  async adminSetDuty(data, ctx) {
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    const date = reqStr(data.date, 10);
    if (!isValidDateStr(date)) throw appError('INVALID_INPUT', '日期格式不正確。');
    await qRun(ctx.db, 'INSERT OR IGNORE INTO duty_assignments (id, class_id, user_id, duty_date, created_at) VALUES (?, ?, ?, ?, ?)', [uuid(), ctx.classId, target.id, date, nowMs()]);
    return { ok: true };
  },
  async adminClearDuty(data, ctx) {
    const date = reqStr(data.date, 10);
    if (!isValidDateStr(date)) throw appError('INVALID_INPUT', '日期格式不正確。');
    await qRun(ctx.db, 'DELETE FROM duty_assignments WHERE class_id = ? AND duty_date = ?', [ctx.classId, date]);
    return { ok: true };
  },
  // ---- 備份還原（分頁匯出：修正舊 adminExportBackup 無分頁被截斷在 1000 筆的問題）----
  async adminExportBackup(_data, ctx) {
    const tables = ['classes', 'users', 'user_annual_reports', 'stores', 'menu_items', 'sessions', 'orders', 'transactions', 'verification_records', 'votes', 'holidays', 'recurring_menu', 'app_settings', 'calendar_events', 'calendar_event_logs', 'custom_debts', 'leave_requests', 'menu_recommendations', 'duty_assignments', 'changelog'];
    const dump = { exportedAt: new Date().toISOString(), classId: ctx.classId, tables: {} };
    for (const t of tables) {
      const rows = [];
      let lastId = '';
      for (;;) {
        const page = await qAll(ctx.db, `SELECT * FROM ${t} WHERE class_id = ? AND id > ? ORDER BY id ASC LIMIT 500`, [ctx.classId, lastId]);
        rows.push(...page);
        if (page.length < 500) break;
        lastId = page[page.length - 1].id;
      }
      dump.tables[t] = rows;
    }
    // 移除敏感欄位：密碼雜湊、salt、auth_version、token、PIN 雜湊、QR code 雜湊、
    // app_settings 的 AI 金鑰等密鑰（舊系統備份會把 ai_gemini_key／ai_openai_key 明文匯出）。
    dump.tables.users = (dump.tables.users || []).map((u) => { const { password_hash, salt, auth_version, ...rest } = u; return rest; });
    dump.tables.verification_records = (dump.tables.verification_records || []).map((v) => { const { code_hash, pin_hash, ...rest } = v; return rest; });
    dump.tables.app_settings = (dump.tables.app_settings || []).filter((row) => !/key|secret|token|password/i.test(row.key || ''));
    return dump;
  },
  async adminRestoreBackup(data, ctx) {
    // 線上備份還原（#77，有防護）：只接受 adminExportBackup 產出的 {tables:{...}} 格式。
    // 防護：(1) 先驗證格式，任一不符回 400、不寫入；(2) dryRun 只回筆數；
    // (3) 真正還原須 data.confirm === 'RESTORE'；(4) 還原前把目前各表筆數寫進 audit_log；
    // (5) 只寫入屬於本班的 rows；(6) 使用者密碼一律重設為預設密碼 lunch1234 且須重設；
    // (7) app_settings 中含 key/secret/token/password 者跳過。
    // 注意：classes 表不刪除重建，改為 upsert（刪除班級列會讓 getClass 失敗，風險過高）。
    const dump = data?.tables || data?.backup?.tables;
    if (!data || typeof data !== 'object' || !dump || typeof dump !== 'object' || Array.isArray(dump)) {
      throw appError('INVALID_INPUT', '備份資料格式不正確（須為 adminExportBackup 產出的 {tables:{...}}）。');
    }
    for (const t of RESTORE_TABLES) {
      if (dump[t] !== undefined && !Array.isArray(dump[t])) throw appError('INVALID_INPUT', `備份資料格式不正確（${t} 必須是陣列）。`);
      if (Array.isArray(dump[t])) {
        for (const row of dump[t]) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) throw appError('INVALID_INPUT', `備份資料格式不正確（${t} 內每筆必須是物件）。`);
        }
      }
    }
    const dryRun = data.dryRun === true;
    if (!dryRun && data.confirm !== 'RESTORE') throw appError('INVALID_INPUT', '還原請傳入 confirm=RESTORE 以確認覆寫本班資料。');
    // 屬於本班的 rows：class_id 缺失或為空字串時視為本班（相容舊版全域 changelog／設定）；
    // 非空且不符本班 class_id 者跳過。app_settings 含密鑰字樣者跳過。
    const eligible = (table, row) => {
      const cid = row.class_id;
      if (cid !== undefined && cid !== null && cid !== '' && cid !== ctx.classId) return false;
      if (table === 'app_settings' && /key|secret|token|password/i.test(String(row.key || ''))) return false;
      return true;
    };
    // 型別驗證（寫入前全量檢查）：金額/計數欄須為整數、布林欄須為 0/1、id 不可重複。
    // 任一不符整批拒絕，避免還原到一半才發現壞資料。
    for (const t of RESTORE_TABLES) {
      const seenIds = new Set();
      for (const row of dump[t] || []) {
        if (!eligible(t, row)) continue;
        if (row.id !== undefined && row.id !== null) {
          if (typeof row.id !== 'string' || !row.id) throw appError('INVALID_INPUT', `備份資料格式不正確（${t} 的 id 須為字串）。`);
          if (seenIds.has(row.id)) throw appError('INVALID_INPUT', `備份資料格式不正確（${t} 有重複 id）。`);
          seenIds.add(row.id);
        }
        for (const [col, val] of Object.entries(row)) {
          if (val === undefined || val === null) continue;
          // transactions.amount_cents 可為負（錢包扣款）但不可為 0，與 DB CHECK 一致；
          // 其餘 *_cents 皆非負。舊版一律拒負，導致含扣款紀錄的真實備份還原必被整批拒絕。
          if (t === 'transactions' && col === 'amount_cents') {
            if (!Number.isInteger(val) || val === 0) throw appError('INVALID_INPUT', `備份資料格式不正確（${t}.${col} 須為非零整數分）。`);
          } else if (/_cents$/.test(col) && (!Number.isInteger(val) || val < 0)) throw appError('INVALID_INPUT', `備份資料格式不正確（${t}.${col} 須為非負整數分）。`);
          if (/^(is_|must_|duty_|pure_|temp_admin_)/.test(col) && val !== 0 && val !== 1) throw appError('INVALID_INPUT', `備份資料格式不正確（${t}.${col} 須為 0 或 1）。`);
          if (typeof val === 'object') throw appError('INVALID_INPUT', `備份資料格式不正確（${t}.${col} 型別不正確）。`);
        }
      }
    }
    const counts = {};
    for (const t of RESTORE_TABLES) counts[t] = (dump[t] || []).filter((r) => eligible(t, r)).length;
    if (dryRun) return { ok: true, dryRun: true, counts };
    // 還原前先備份目前資料：各表筆數寫進 audit_log（一筆 adminRestoreBackup 紀錄）
    const beforeCounts = {};
    for (const t of RESTORE_TABLES) {
      const row = await qOne(ctx.db, `SELECT COUNT(*) AS c FROM ${t} WHERE class_id = ?`, [ctx.classId]);
      beforeCounts[t] = Number(row?.c || 0);
    }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminRestoreBackup', 'class', ctx.classId, { beforeCounts });
    const { salt: defaultSalt, hash: defaultHash } = await defaultPasswordCredentials();
    const written = {};
    const skipped = {};
    for (const t of RESTORE_TABLES) written[t] = 0, skipped[t] = 0;
    // 刪除本班現有資料（classes 例外：upsert；users 最後刪，避免中途查不到帳號；
    // 子表先行，migration 0004 起 FK 強制執行，父表先刪會被 RESTRICT 擋下。
    // audit_log 不刪：紀錄須保留，且 actor_id 刻意不加 FK，刪 users 不受影響）
    const deleteOrder = ['user_annual_reports', 'transactions', 'verification_records', 'orders', 'votes', 'duty_assignments', 'leave_requests', 'custom_debts', 'menu_recommendations', 'sessions', 'menu_items', 'recurring_menu', 'stores', 'calendar_event_logs', 'calendar_events', 'holidays', 'app_settings', 'changelog'];
    // 刪除以單一 batch 原子執行；舊 token/推播/冪等鍵在 users 之前清（本班範圍）
    await ctx.db.batch([
      ...deleteOrder.map((t) => stmt(ctx.db, `DELETE FROM ${t} WHERE class_id = ?`, [ctx.classId])),
      stmt(ctx.db, 'DELETE FROM auth_tokens WHERE class_id = ?', [ctx.classId]),
      stmt(ctx.db, 'DELETE FROM push_subscriptions WHERE user_id IN (SELECT id FROM users WHERE class_id = ?)', [ctx.classId]),
      stmt(ctx.db, 'DELETE FROM idempotency_keys WHERE user_id IN (SELECT id FROM users WHERE class_id = ?)', [ctx.classId]),
      stmt(ctx.db, 'DELETE FROM users WHERE class_id = ?', [ctx.classId]),
    ]);
    // 寫入（依依賴順序：classes → users → stores → 其餘）
    const insertOrder = ['classes', 'users', 'user_annual_reports', 'stores', 'menu_items', 'sessions', 'orders', 'transactions', 'verification_records', 'votes', 'holidays', 'recurring_menu', 'app_settings', 'calendar_events', 'calendar_event_logs', 'custom_debts', 'leave_requests', 'menu_recommendations', 'duty_assignments', 'changelog'];
    for (const t of insertOrder) {
      const pending = [];
      const flush = async () => {
        for (let i = 0; i < pending.length; i += 100) {
          const chunk = pending.slice(i, i + 100);
          try { await ctx.db.batch(chunk.map((x) => x.stmt)); written[t] += chunk.length; }
          catch { // 整批失敗時逐筆重試，壞筆跳過、好筆保留
            for (const x of chunk) { try { await x.stmt.run(); written[t]++; } catch { skipped[t]++; } }
          }
        }
        pending.length = 0;
      };
      for (const row of dump[t] || []) {
        if (!eligible(t, row)) { skipped[t]++; continue; }
        try {
          if (t === 'classes') {
            const cols = RESTORE_COLUMNS.classes.filter((c) => c !== 'id' && c !== 'class_id' && row[c] !== undefined && row[c] !== null);
            const existing = await qOne(ctx.db, 'SELECT id FROM classes WHERE class_id = ?', [ctx.classId]);
            if (existing) {
              if (cols.length) await qRun(ctx.db, `UPDATE classes SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE class_id = ?`, [...cols.map((c) => row[c]), ctx.classId]);
            } else {
              const allCols = ['id', 'class_id', ...cols];
              const vals = [row.id || uuid(), ctx.classId, ...cols.map((c) => row[c])];
              await qRun(ctx.db, `INSERT INTO classes (${allCols.join(', ')}) VALUES (${allCols.map(() => '?').join(', ')})`, vals);
            }
            written[t]++;
            continue;
          }
          // 還原身分正規化：舊備份 Teacher 轉學生並清旗標；Admin 清旗標；
          // TempAdmin 旗標組合（temp=1 必 is_officer=1）；未知 role 降學生。避免還原復活已移除身分。
          const srcRow = t === 'users' ? { ...row } : row;
          if (t === 'users') {
            if (srcRow.role === 'Admin') { srcRow.is_officer = 0; srcRow.temp_admin_authorized = 0; }
            else if (srcRow.role === 'Student') {
              srcRow.is_officer = srcRow.is_officer === 1 ? 1 : 0;
              srcRow.temp_admin_authorized = srcRow.temp_admin_authorized === 1 ? 1 : 0;
              if (srcRow.temp_admin_authorized === 1) srcRow.is_officer = 1;
            } else { srcRow.role = 'Student'; srcRow.is_officer = 0; srcRow.temp_admin_authorized = 0; }
          }
          const cols = RESTORE_COLUMNS[t].filter((c) => srcRow[c] !== undefined && srcRow[c] !== null);
          const vals = cols.map((c) => srcRow[c]);
          // id 缺失時補一個；class_id 一律寫本班
          if (!cols.includes('id')) { cols.unshift('id'); vals.unshift(row.id || uuid()); }
          if (!cols.includes('class_id')) { cols.push('class_id'); vals.push(ctx.classId); }
          else vals[cols.indexOf('class_id')] = ctx.classId;
          if (t === 'users') {
            // 備份裡本來就沒有密碼雜湊／salt；還原後一律為預設密碼且須重設
            for (const c of ['password_hash', 'salt']) if (!cols.includes(c)) { cols.push(c); vals.push(c === 'salt' ? defaultSalt : defaultHash); }
            if (!cols.includes('must_change_password')) { cols.push('must_change_password'); vals.push(1); }
            else vals[cols.indexOf('must_change_password')] = 1;
            if (!cols.includes('auth_version')) { cols.push('auth_version'); vals.push(0); }
          }
          if (t === 'verification_records') {
            // 備份已剔除 code_hash／pin_hash（NOT NULL）；補隨機值，舊驗證碼還原後即不可用
            for (const c of ['code_hash', 'pin_hash']) {
              if (!cols.includes(c)) { cols.push(c); vals.push(crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '')); }
            }
          }
          pending.push({ stmt: stmt(ctx.db, `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, vals) });
        } catch (e) {
          skipped[t]++;
        }
      }
      await flush();
    }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminRestoreBackup', 'class', ctx.classId, { restored: written, skipped });
    return { ok: true, restored: written, skipped };
  },
  async adminAddChangelog(data, ctx) {
    const version = reqStr(data.version, 20);
    const title = reqStr(data.title, 100);
    if (!version || !title) throw appError('INVALID_INPUT', '請填寫版本與標題。');
    const id = uuid();
    await qRun(ctx.db, 'INSERT INTO changelog (id, class_id, version, title, body, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [id, ctx.classId, version, title, reqStr(data.body, 2000), 'manual', nowMs()]);
    return { ok: true, id };
  },
  async adminDeleteChangelog(data, ctx) {
    const res = await qRun(ctx.db, 'DELETE FROM changelog WHERE id = ? AND class_id = ?', [reqId(data.id), ctx.classId]);
    if (!res.meta?.changes) throw appError('NOT_FOUND', '找不到更新日誌。');
    return { ok: true };
  },
  // ---- 每日菜單（menu_items 以 menu_date 區分；舊系統另有每日菜單頁）----
  async adminGetDailyMenus(data, ctx) {
    const month = reqStr(data.month || taipeiDateString().slice(0, 7), 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw appError('INVALID_INPUT', '月份格式不正確。');
    const nextMonth = month.slice(5, 7) === '12' ? `${Number(month.slice(0, 4)) + 1}-01` : `${month.slice(0, 5)}${String(Number(month.slice(5, 7)) + 1).padStart(2, '0')}`;
    const [rows, sessions, holidays] = await Promise.all([
      qAll(ctx.db, `SELECT mi.*, st.name AS store_name, st.is_active AS store_is_active FROM menu_items mi
        JOIN stores st ON st.id = mi.store_id AND st.is_deleted = 0
        WHERE mi.class_id = ? AND mi.menu_date >= ? AND mi.menu_date < ? AND mi.is_deleted = 0
        ORDER BY mi.menu_date ASC, st.sort_order ASC, mi.sort_order ASC, mi.id ASC LIMIT 3000`, [ctx.classId, month + '-01', nextMonth + '-01']),
      qAll(ctx.db, `SELECT s.*, st.name AS store_name FROM sessions s JOIN stores st ON st.id = s.store_id
        WHERE s.class_id = ? AND s.order_date >= ? AND s.order_date < ? AND s.is_deleted = 0
        ORDER BY s.order_date ASC, s.cutoff_at ASC`, [ctx.classId, month + '-01', nextMonth + '-01']),
      qAll(ctx.db, 'SELECT holiday_date FROM holidays WHERE class_id = ? AND holiday_date >= ? AND holiday_date < ?', [ctx.classId, month + '-01', nextMonth + '-01']),
    ]);
    const holidaySet = new Set(holidays.map((h) => h.holiday_date));
    const itemRows = rows.map((m) => ({ itemId: m.id, storeId: m.store_id, storeName: m.store_name, storeIsActive: Boolean(m.store_is_active), name: m.name, dish: m.dish || '', price: money(m.price_cents), menuDate: m.menu_date, isActive: Boolean(m.is_active), options: JSON.parse(m.options_json || '[]') }));
    // 聚合查詢取代逐場次 N+1（原每場次 2 次循序查詢，正式環境實測 3.1 秒）
    const [menuCounts, orderCounts] = await Promise.all([
      qAll(ctx.db, `SELECT store_id, menu_date, COUNT(*) AS c FROM menu_items
        WHERE class_id = ? AND is_deleted = 0 AND is_active = 1
          AND (menu_date = '1970-01-01' OR (menu_date >= ? AND menu_date < ?))
        GROUP BY store_id, menu_date`, [ctx.classId, month + '-01', nextMonth + '-01']),
      qAll(ctx.db, `SELECT o.session_id, COUNT(*) AS c FROM orders o
        JOIN sessions s ON s.id = o.session_id
        WHERE s.class_id = ? AND s.order_date >= ? AND s.order_date < ? AND s.is_deleted = 0 AND o.is_deleted = 0
        GROUP BY o.session_id`, [ctx.classId, month + '-01', nextMonth + '-01']),
    ]);
    const menuCountMap = new Map();
    for (const r of menuCounts) menuCountMap.set(`${r.store_id}|${r.menu_date}`, Number(r.c || 0));
    const orderCountMap = new Map(orderCounts.map((r) => [r.session_id, Number(r.c || 0)]));
    const sessionRows = sessions.map((sess) => {
      const menuCount = (menuCountMap.get(`${sess.store_id}|1970-01-01`) || 0) + (menuCountMap.get(`${sess.store_id}|${sess.order_date}`) || 0);
      return {
        sessionId: sess.id, storeId: sess.store_id, storeName: sess.store_name, orderDate: sess.order_date,
        cutoffTime: sess.cutoff_iso, isOpen: Boolean(sess.is_open), isClosed: Boolean(sess.closed_at),
        ...sessionStatus(sess, { menuCount, isHoliday: holidaySet.has(sess.order_date) }),
        orderCount: orderCountMap.get(sess.id) || 0,
      };
    });
    // 不再回傳 days（與 items/sessions 重複一份，payload 三倍）；前端自行分組
    return { month, items: itemRows, sessions: sessionRows, holidayDates: [...holidaySet], emptySessionCount: sessionRows.filter((x) => !x.hasMenu).length };
  },
  async adminDeleteDailyMenu(data, ctx) {
    const date = reqStr(data.date, 10);
    if (!isValidDateStr(date)) throw appError('INVALID_INPUT', '日期格式不正確。');
    const storeId = data.storeId ? reqId(data.storeId) : null;
    const pairs = await qAll(ctx.db, `SELECT DISTINCT store_id FROM menu_items WHERE class_id = ? AND menu_date = ? AND is_deleted = 0 ${storeId ? 'AND store_id = ?' : ''}`,
      storeId ? [ctx.classId, date, storeId] : [ctx.classId, date]);
    const sessions = [];
    for (const pair of pairs) {
      sessions.push(...await qAll(ctx.db, 'SELECT * FROM sessions WHERE class_id = ? AND store_id = ? AND order_date = ? AND is_deleted = 0', [ctx.classId, pair.store_id, date]));
    }
    const r = await refundAndDeleteSessions(ctx, sessions, '每日菜單刪除退款');
    const del = await qRun(ctx.db, `UPDATE menu_items SET is_deleted = 1, is_active = 0, updated_at = ? WHERE class_id = ? AND menu_date = ? AND is_deleted = 0 ${storeId ? 'AND store_id = ?' : ''}`,
      storeId ? [nowMs(), ctx.classId, date, storeId] : [nowMs(), ctx.classId, date]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminDeleteDailyMenu', 'dailyMenu', date, { storeId, deletedItems: del.meta?.changes || 0, ...r });
    return { ok: true, date, deletedItems: del.meta?.changes || 0, deletedSessions: r.deletedSessions, refundedOrders: r.refundedOrders, refundedTotal: r.refundedTotal };
  },
  async adminDeleteDailyMenuItem(data, ctx) {
    const item = await qOne(ctx.db, 'SELECT * FROM menu_items WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.itemId), ctx.classId]);
    if (!item) throw appError('NOT_FOUND', '找不到品項。');
    await qRun(ctx.db, 'UPDATE menu_items SET is_deleted = 1, is_active = 0, updated_at = ? WHERE id = ? AND class_id = ?', [nowMs(), item.id, ctx.classId]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminDeleteDailyMenuItem', 'menuItem', item.id, { menuDate: item.menu_date, storeId: item.store_id });
    return { ok: true };
  },
  async adminClearDailyMenus(data, ctx) {
    const month = reqStr(data.month || taipeiDateString().slice(0, 7), 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw appError('INVALID_INPUT', '月份格式不正確。');
    const nextMonth = month.slice(5, 7) === '12' ? `${Number(month.slice(0, 4)) + 1}-01` : `${month.slice(0, 5)}${String(Number(month.slice(5, 7)) + 1).padStart(2, '0')}`;
    // 只刪「有每日菜單品項的 store+date」對應場次；同月其他店家／手動場次不可誤刪。
    const pairs = await qAll(ctx.db, `SELECT DISTINCT store_id, menu_date FROM menu_items
      WHERE class_id = ? AND menu_date >= ? AND menu_date < ? AND is_deleted = 0`, [ctx.classId, month + '-01', nextMonth + '-01']);
    const sessions = [];
    for (const pair of pairs) {
      sessions.push(...await qAll(ctx.db, 'SELECT * FROM sessions WHERE class_id = ? AND store_id = ? AND order_date = ? AND is_deleted = 0', [ctx.classId, pair.store_id, pair.menu_date]));
    }
    const r = await refundAndDeleteSessions(ctx, sessions, '每日菜單清除退款');
    const del = await qRun(ctx.db, 'UPDATE menu_items SET is_deleted = 1, is_active = 0, updated_at = ? WHERE class_id = ? AND menu_date >= ? AND menu_date < ? AND is_deleted = 0', [nowMs(), ctx.classId, month + '-01', nextMonth + '-01']);
    const deletedItems = del.meta?.changes || 0;
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminClearDailyMenus', 'month', month, { deletedItems, deletedSessions: r.deletedSessions, refundedOrders: r.refundedOrders, refundedTotalCents: r.refundedTotalCents });
    return { ok: true, deletedItems, deletedSessions: r.deletedSessions, refundedOrders: r.refundedOrders, refundedTotal: r.refundedTotal };
  },
  async adminImportMonthlyMenu(data, ctx) {
    if (!Array.isArray(data.entries)) throw appError('INVALID_INPUT', '匯入資料格式不正確。');
    if (data.entries.length > 200) throw appError('INVALID_INPUT', '單次最多匯入 200 天。');
    const cutoffTime = reqTime(data.defaultCutoff || data.cutoffTime || '10:00') || '10:00';
    let selectedStore = null;
    if (data.storeId) {
      selectedStore = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.storeId), ctx.classId]);
      if (!selectedStore) throw appError('NOT_FOUND', '找不到店家。');
    }
    let createdStores = 0;
    const storeCache = new Map();
    const collected = [];
    for (const entry of data.entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw appError('INVALID_INPUT', '匯入資料格式不正確。');
      if (!isValidDateStr(entry.date) || !Array.isArray(entry.items) || !entry.items.length) continue;
      let store = selectedStore;
      const entryStoreName = reqStr(entry.store || entry.storeName || '', 60);
      if (entryStoreName) {
        if (!storeCache.has(entryStoreName)) {
          const found = await findOrCreateStoreByName(ctx.db, ctx.classId, entryStoreName);
          if (found.created) createdStores++;
          storeCache.set(entryStoreName, found);
        }
        store = storeCache.get(entryStoreName);
      }
      if (!store) throw appError('INVALID_INPUT', '請選擇要寫入的店家。');
      collected.push({ storeId: store.id, date: entry.date, items: entry.items, cutoffTime });
    }
    const { saved, createdItems, createdSessions } = await importDailyEntries(ctx.db, ctx.classId, collected);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminImportMonthlyMenu', 'dailyMenu', selectedStore?.id || '', { saved, createdItems, createdSessions, createdStores });
    return { ok: true, saved, items: saved, createdItems, sessions: createdSessions, createdSessions, stores: createdStores };
  },
  async adminImportVendorMenu(data, ctx) {
    // entries + storeName：舊系統廠商月菜單，整合至「內訂」、品項加廠商前綴、每天建草稿場次。
    if (Array.isArray(data.entries)) {
      const storeName = reqStr(data.storeName || data.vendor || '', 60);
      if (!storeName) throw appError('INVALID_INPUT', '請輸入廠商名稱。');
      if (!data.entries.length) throw appError('INVALID_INPUT', '沒有可匯入的菜單資料。');
      if (data.entries.length > 200) throw appError('INVALID_INPUT', '單次最多匯入 200 天。');
      const dailyStore = await findOrCreateStoreByName(ctx.db, ctx.classId, '內訂');
      const collected = [];
      for (const entry of data.entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw appError('INVALID_INPUT', '匯入資料格式不正確。');
        if (!isValidDateStr(entry.date) || !Array.isArray(entry.items) || !entry.items.length) continue;
        collected.push({ storeId: dailyStore.id, date: entry.date, items: entry.items, namePrefix: `${storeName}-`, cutoffTime: '10:00' });
      }
      const { saved, createdItems, createdSessions } = await importDailyEntries(ctx.db, ctx.classId, collected);
      await audit(ctx.db, ctx.classId, ctx.user.id, 'adminImportVendorMenu', 'store', dailyStore.id, { vendor: storeName, saved, createdItems, createdSessions });
      return { ok: true, storeId: dailyStore.id, storeName: dailyStore.name, saved, createdItems, createdSessions, sessions: createdSessions };
    }
    // items + storeId：單張一般菜單匯入（AI 拍照辨識），寫入指定店家一般菜單。
    if (!Array.isArray(data.items)) throw appError('INVALID_INPUT', '品項清單格式不正確。');
    const r = await coreActions.adminBatchSaveMenuItems({ ...data, items: data.items.map((i) => (i && typeof i === 'object' && !Array.isArray(i) ? { ...i, menuDate: '1970-01-01' } : i)) }, ctx);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminImportVendorMenu', 'store', data.storeId || '', { saved: r.saved, generalMenu: true });
    return r;
  },

  // ---- 班費總帳（2026-12-29 使用者定版口徑，僅 Admin；臨時管理員禁止，見 roles.js）----
  // 錢盒（實際現金）= baseline 起點金額（2026-12-29 實點 $1,046）
  //   + baseline 後現金流入增量（繳款自動加入：現金結清/部分繳費/週結算/繳清的現金成分
  //     + 現金儲值 + 自訂欠費結清收款；錢包抵扣、請客折抵非現金不計，儲值抵欠款不重複）
  //   - baseline 後記帳支出（從錢盒拿錢要記帳：付店家/退款/其他/還欠班費）
  //   + baseline 後手動調整（adjustment，僅供對帳修正）。
  // 流入增量以聚合快照差額計算：baseline entry 的 meta_json 存起點當下
  // 「訂單現金成分 - 儲值抵欠款 + 儲值總額」聚合值，之後以目前聚合減快照。
  // 2026-12-30 退費定版：取消/刪單現金成分退成儲值金進錢包，現金留在錢盒，
  // 故聚合含已刪除訂單現金成分（不扣錢盒），儲值金負債增加、總結算自動反映；
  // 不要再登記退款支出，否則重複扣。正式 baseline 快照已同步加上歷史已刪現金成分。
  // 總結算餘額（自動計算）= 錢盒 + 總收入（應收欠費：未付清訂單 + 自訂欠費）
  //   - 每天場次支出（應付店家：今日+未來已訂 - 今日起付店家登記；過去場次視為已付）
  //   - 儲值金（全班錢包餘額） - 欠班費（系統外應付，payable 登記，償還以支出登記）。
  // 舊期初調整（baseline 前的 adjustment）已作廢：保留資料與 audit，不計入、不顯示。
  async adminGetFund(_data, ctx) {
    const today = taipeiDateString();
    const [agg, baseline, users] = await Promise.all([
      qOne(ctx.db, `SELECT
        (SELECT COALESCE(SUM(MAX(prior_paid_cents - wallet_paid_cents, 0)), 0) FROM orders WHERE class_id = ?) AS order_cash_cents,
        (SELECT COALESCE(SUM(amount_cents), 0) FROM transactions WHERE class_id = ? AND kind = 'Cash' AND note = '儲值抵欠款') AS topup_applied_cents,
        (SELECT COALESCE(SUM(amount_cents), 0) FROM transactions WHERE class_id = ? AND kind = 'TopUp') AS topup_cents`,
        [ctx.classId, ctx.classId, ctx.classId]),
      qOne(ctx.db, `SELECT rowid AS _rowid, * FROM fund_entries WHERE class_id = ? AND type = 'baseline' AND is_deleted = 0 ORDER BY created_at DESC, rowid DESC LIMIT 1`, [ctx.classId]),
      qAll(ctx.db, 'SELECT id, seat_no, student_name FROM users WHERE class_id = ?', [ctx.classId]),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const inflowAggCents = Number(agg?.order_cash_cents || 0) - Number(agg?.topup_applied_cents || 0) + Number(agg?.topup_cents || 0);
    let baselineMeta = {};
    try { baselineMeta = JSON.parse(baseline?.meta_json || '{}'); } catch { baselineMeta = {}; }
    const baselineBoxCents = baseline ? Number(baseline.amount_cents) : 0;
    const baselineInflowCents = baseline ? Number(baselineMeta.inflowCents || 0) : inflowAggCents;
    const baselineRowid = baseline ? Number(baseline._rowid) : 0;
    const baselineAt = baseline ? Number(baseline.created_at) : null;
    const net = await qOne(ctx.db, `SELECT
      (SELECT COALESCE(SUM(amount_cents), 0) FROM fund_entries WHERE class_id = ? AND type = 'expense' AND is_deleted = 0 AND rowid > ?) AS expense_since_cents,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM fund_entries WHERE class_id = ? AND type = 'adjustment' AND is_deleted = 0 AND rowid > ?) AS adjustment_since_cents,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM custom_debts WHERE class_id = ? AND is_settled = 1 AND updated_at >= ?) AS custom_settled_since_cents,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM fund_entries WHERE class_id = ? AND type = 'payable' AND category = 'class_debt' AND is_deleted = 0) AS class_debt_total_cents,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM fund_entries WHERE class_id = ? AND type = 'expense' AND category = 'class_debt' AND is_deleted = 0) AS class_debt_paid_cents,
      (SELECT COALESCE(SUM(MAX(total_cents - prior_paid_cents, 0)), 0) FROM orders WHERE class_id = ? AND is_deleted = 0 AND payment_status IN ('UnpaidCash','PartiallyPaid')) AS receivable_order_cents,
      (SELECT COUNT(*) FROM orders WHERE class_id = ? AND is_deleted = 0 AND payment_status IN ('UnpaidCash','PartiallyPaid') AND total_cents > prior_paid_cents) AS receivable_order_count,
      (SELECT COUNT(DISTINCT user_id) FROM orders WHERE class_id = ? AND is_deleted = 0 AND payment_status IN ('UnpaidCash','PartiallyPaid') AND total_cents > prior_paid_cents) AS receivable_order_people,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM custom_debts WHERE class_id = ? AND is_settled = 0) AS receivable_custom_cents,
      (SELECT COUNT(*) FROM custom_debts WHERE class_id = ? AND is_settled = 0) AS receivable_custom_count,
      (SELECT COUNT(DISTINCT debtor_id) FROM custom_debts WHERE class_id = ? AND is_settled = 0) AS receivable_custom_people,
      (SELECT COALESCE(SUM(wallet_balance_cents), 0) FROM users WHERE class_id = ?) AS wallet_liability_cents,
      (SELECT COUNT(*) FROM users WHERE class_id = ? AND wallet_balance_cents <> 0) AS wallet_people,
      (SELECT COALESCE(SUM(o.total_cents), 0) FROM orders o JOIN sessions s ON s.id = o.session_id WHERE o.class_id = ? AND o.is_deleted = 0 AND s.order_date = ?) AS payable_today_cents,
      (SELECT COUNT(*) FROM orders o JOIN sessions s ON s.id = o.session_id WHERE o.class_id = ? AND o.is_deleted = 0 AND s.order_date = ?) AS payable_today_count,
      (SELECT COALESCE(SUM(o.total_cents), 0) FROM orders o JOIN sessions s ON s.id = o.session_id WHERE o.class_id = ? AND o.is_deleted = 0 AND s.order_date > ?) AS payable_future_cents,
      (SELECT COUNT(*) FROM orders o JOIN sessions s ON s.id = o.session_id WHERE o.class_id = ? AND o.is_deleted = 0 AND s.order_date > ?) AS payable_future_count,
      (SELECT COUNT(DISTINCT o.session_id) FROM orders o JOIN sessions s ON s.id = o.session_id WHERE o.class_id = ? AND o.is_deleted = 0 AND s.order_date > ?) AS payable_future_sessions,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM fund_entries WHERE class_id = ? AND type = 'expense' AND category = 'store' AND is_deleted = 0 AND entry_date >= ?) AS store_paid_upcoming_cents`,
      [ctx.classId, baselineRowid, ctx.classId, baselineRowid, ctx.classId, baselineAt || 0,
       ctx.classId, ctx.classId,
       ctx.classId, ctx.classId, ctx.classId, ctx.classId, ctx.classId, ctx.classId, ctx.classId, ctx.classId,
       ctx.classId, today, ctx.classId, today, ctx.classId, today, ctx.classId, today, ctx.classId, today,
       ctx.classId, today]);
    const entries = await qAll(ctx.db,
      `SELECT * FROM fund_entries WHERE class_id = ? AND is_deleted = 0 AND rowid >= ? ORDER BY created_at DESC, rowid DESC LIMIT 200`,
      [ctx.classId, baselineRowid]);
    const inflowSinceCents = (inflowAggCents - baselineInflowCents) + Number(net?.custom_settled_since_cents || 0);
    const expenseSinceCents = Number(net?.expense_since_cents || 0);
    const adjustmentSinceCents = Number(net?.adjustment_since_cents || 0);
    const boxCents = baselineBoxCents + inflowSinceCents - expenseSinceCents + adjustmentSinceCents;
    const receivableOrderCents = Number(net?.receivable_order_cents || 0);
    const receivableCustomCents = Number(net?.receivable_custom_cents || 0);
    const receivableCents = receivableOrderCents + receivableCustomCents;
    const walletLiabilityCents = Number(net?.wallet_liability_cents || 0);
    const payableTodayCents = Number(net?.payable_today_cents || 0);
    const payableFutureCents = Number(net?.payable_future_cents || 0);
    const storePaidUpcomingCents = Number(net?.store_paid_upcoming_cents || 0);
    const payableStoreCents = Math.max(0, payableTodayCents + payableFutureCents - storePaidUpcomingCents);
    const classDebtCents = Math.max(0, Number(net?.class_debt_total_cents || 0) - Number(net?.class_debt_paid_cents || 0));
    // 總結算餘額 = 錢盒 + 應收欠費 - 應付店家 - 儲值金 - 欠班費
    const netCents = boxCents + receivableCents - payableStoreCents - walletLiabilityCents - classDebtCents;
    // 實點獨立查最新一筆（baseline 前的實點就是起點本身，仍要顯示對帳）。
    const lastCount = await qOne(ctx.db, `SELECT * FROM fund_entries WHERE class_id = ? AND type = 'count' AND is_deleted = 0 ORDER BY created_at DESC, rowid DESC LIMIT 1`, [ctx.classId]);
    const countedCents = lastCount ? Number(lastCount.amount_cents) : null;
    const diffCents = countedCents === null ? null : countedCents - boxCents;
    return {
      baselineSet: Boolean(baseline), baselineAt,
      baselineBox: money(baselineBoxCents), baselineBoxCents,
      inflowSince: money(inflowSinceCents), inflowSinceCents,
      expenseSince: money(expenseSinceCents), expenseSinceCents,
      adjustmentSince: money(adjustmentSinceCents), adjustmentSinceCents,
      box: money(boxCents), boxCents,
      counted: countedCents === null ? null : money(countedCents), countedCents,
      countedAt: lastCount ? Number(lastCount.created_at) : null,
      diff: diffCents === null ? null : money(diffCents), diffCents,
      receivable: money(receivableCents), receivableCents,
      receivableOrders: money(receivableOrderCents), receivableOrderCents,
      receivableOrderCount: Number(net?.receivable_order_count || 0),
      receivableOrderPeople: Number(net?.receivable_order_people || 0),
      receivableCustom: money(receivableCustomCents), receivableCustomCents,
      receivableCustomCount: Number(net?.receivable_custom_count || 0),
      receivableCustomPeople: Number(net?.receivable_custom_people || 0),
      walletLiability: money(walletLiabilityCents), walletLiabilityCents,
      walletPeople: Number(net?.wallet_people || 0),
      payableStore: money(payableStoreCents), payableStoreCents,
      payableToday: money(payableTodayCents), payableTodayCents,
      payableTodayCount: Number(net?.payable_today_count || 0),
      payableFuture: money(payableFutureCents), payableFutureCents,
      payableFutureCount: Number(net?.payable_future_count || 0),
      payableFutureSessions: Number(net?.payable_future_sessions || 0),
      storePaidUpcoming: money(storePaidUpcomingCents), storePaidUpcomingCents,
      classDebt: money(classDebtCents), classDebtCents,
      net: money(netCents), netCents,
      entries: entries.map((e) => ({
        id: e.id, type: e.type, category: e.category || '',
        amount: money(e.amount_cents), amountCents: Number(e.amount_cents),
        entryDate: e.entry_date || '', note: e.note || '',
        createdBy: e.created_by, createdBySeatNo: userById.get(e.created_by)?.seat_no || '',
        createdByName: userById.get(e.created_by)?.student_name || '',
        mine: e.created_by === ctx.user.id, createdAt: Number(e.created_at),
      })),
    };
  },
  async adminAddFundExpense(data, ctx) {
    const amountCents = reqMoney(data.amount, { name: '支出金額' });
    const category = ['store', 'refund', 'other', 'class_debt'].includes(data.category) ? data.category : 'other';
    const entryDate = data.entryDate ? String(data.entryDate) : taipeiDateString();
    if (!isValidDateStr(entryDate)) throw appError('INVALID_INPUT', '支出日期不正確。');
    const note = reqStr(data.note || '', 200);
    if (category === 'class_debt') {
      // 還欠班費不可超過應付餘額（應付登記總額 - 已償還）。
      const r = await qOne(ctx.db, `SELECT
        (SELECT COALESCE(SUM(amount_cents), 0) FROM fund_entries WHERE class_id = ? AND type = 'payable' AND category = 'class_debt' AND is_deleted = 0) AS total_cents,
        (SELECT COALESCE(SUM(amount_cents), 0) FROM fund_entries WHERE class_id = ? AND type = 'expense' AND category = 'class_debt' AND is_deleted = 0) AS paid_cents`,
        [ctx.classId, ctx.classId]);
      const balance = Number(r?.total_cents || 0) - Number(r?.paid_cents || 0);
      if (amountCents > balance) throw appError('INVALID_INPUT', `還款金額超過欠班費餘額（目前欠 ${money(Math.max(0, balance))} 元）。`);
    }
    const id = uuid(); const now = nowMs();
    await qRun(ctx.db, `INSERT INTO fund_entries (id, class_id, type, category, amount_cents, entry_date, note, created_by, is_deleted, created_at, updated_at)
      VALUES (?, ?, 'expense', ?, ?, ?, ?, ?, 0, ?, ?)`, [id, ctx.classId, category, amountCents, entryDate, note, ctx.user.id, now, now]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminAddFundExpense', 'fund_entry', id, { amountCents, category, entryDate, note });
    return { ok: true, id };
  },
  async adminDeleteFundExpense(data, ctx) {
    const id = reqId(data.id, '支出 id');
    const entry = await qOne(ctx.db, `SELECT * FROM fund_entries WHERE id = ? AND class_id = ? AND type = 'expense' AND is_deleted = 0`, [id, ctx.classId]);
    if (!entry) throw appError('NOT_FOUND', '找不到這筆支出。');
    // 安全做法：只能刪自己登記的支出（另一位管理員登記的不可刪），軟刪除＋audit。
    if (entry.created_by !== ctx.user.id) throw appError('FORBIDDEN', '只能刪除自己登記的支出。', 403);
    await qRun(ctx.db, 'UPDATE fund_entries SET is_deleted = 1, updated_at = ? WHERE id = ? AND is_deleted = 0', [nowMs(), id]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminDeleteFundExpense', 'fund_entry', id, { amountCents: Number(entry.amount_cents), category: entry.category, note: entry.note });
    return { ok: true };
  },
  // 設定錢盒起點（baseline）：以目前現金流入聚合為快照，之後錢盒只算起點後的增減。
  // 重新設定即重新起算（舊支出/調整不再計入，資料保留）。舊名 adminSetFundOpening 沿用。
  async adminSetFundOpening(data, ctx) {
    const boxCents = reqMoney(data.amount, { allowZero: true, name: '錢盒起點金額' });
    const note = reqStr(data.note || '', 200) || '錢盒起點';
    const agg = await qOne(ctx.db, `SELECT
      (SELECT COALESCE(SUM(MAX(prior_paid_cents - wallet_paid_cents, 0)), 0) FROM orders WHERE class_id = ?) AS order_cash_cents,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM transactions WHERE class_id = ? AND kind = 'Cash' AND note = '儲值抵欠款') AS topup_applied_cents,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM transactions WHERE class_id = ? AND kind = 'TopUp') AS topup_cents`,
      [ctx.classId, ctx.classId, ctx.classId]);
    const inflowCents = Number(agg?.order_cash_cents || 0) - Number(agg?.topup_applied_cents || 0) + Number(agg?.topup_cents || 0);
    const id = uuid(); const now = nowMs();
    await qRun(ctx.db, `INSERT INTO fund_entries (id, class_id, type, category, amount_cents, entry_date, note, meta_json, created_by, is_deleted, created_at, updated_at)
      VALUES (?, ?, 'baseline', '', ?, ?, ?, ?, ?, 0, ?, ?)`,
      [id, ctx.classId, boxCents, taipeiDateString(), note, JSON.stringify({ inflowCents }), ctx.user.id, now, now]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSetFundBaseline', 'fund', ctx.classId, { boxCents, inflowCents, note });
    return { ok: true, box: money(boxCents), boxCents };
  },
  // 設定欠班費應付總額（系統外應付）：以差額寫一筆 payable 紀錄保留歷史；
  // 償還走 adminAddFundExpense category='class_debt'（扣錢盒＋減應付）。
  async adminSetFundClassDebt(data, ctx) {
    const targetCents = reqMoney(data.amount, { allowZero: true, name: '欠班費金額' });
    const note = reqStr(data.note || '', 200) || '欠班費';
    const cur = await qOne(ctx.db, `SELECT
      (SELECT COALESCE(SUM(amount_cents), 0) FROM fund_entries WHERE class_id = ? AND type = 'payable' AND category = 'class_debt' AND is_deleted = 0) AS total_cents,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM fund_entries WHERE class_id = ? AND type = 'expense' AND category = 'class_debt' AND is_deleted = 0) AS paid_cents`,
      [ctx.classId, ctx.classId]);
    const balanceCents = Number(cur?.total_cents || 0) - Number(cur?.paid_cents || 0);
    const delta = targetCents - balanceCents;
    if (delta !== 0) {
      const id = uuid(); const now = nowMs();
      await qRun(ctx.db, `INSERT INTO fund_entries (id, class_id, type, category, amount_cents, entry_date, note, created_by, is_deleted, created_at, updated_at)
        VALUES (?, ?, 'payable', 'class_debt', ?, ?, ?, ?, 0, ?, ?)`, [id, ctx.classId, delta, taipeiDateString(), note, ctx.user.id, now, now]);
    }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSetFundClassDebt', 'fund', ctx.classId, { classDebtCents: targetCents, deltaCents: delta, note });
    return { ok: true, classDebt: money(targetCents), classDebtCents: targetCents };
  },
  async adminSetFundCount(data, ctx) {
    const amountCents = reqMoney(data.amount, { allowZero: true, name: '實點金額' });
    const note = reqStr(data.note || '', 200) || '盒子實點';
    const id = uuid(); const now = nowMs();
    await qRun(ctx.db, `INSERT INTO fund_entries (id, class_id, type, category, amount_cents, entry_date, note, created_by, is_deleted, created_at, updated_at)
      VALUES (?, ?, 'count', '', ?, ?, ?, ?, 0, ?, ?)`, [id, ctx.classId, amountCents, taipeiDateString(), note, ctx.user.id, now, now]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSetFundCount', 'fund_entry', id, { amountCents, note });
    return { ok: true, counted: money(amountCents), countedCents: amountCents };
  },
};
