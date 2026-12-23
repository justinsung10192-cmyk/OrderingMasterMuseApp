// 核心 handlers：認證、bootstrap、場次、訂單、錢包、核銷（QR + 4 位 PIN）、投票、菜單。
// 動作名稱與舊系統 api/gas.js 相同，前端與舊韌體以外的一切呼叫方式不變。
// 核銷設計（使用者指定 QR + 4 位 PIN；舊系統問題修正）：
// - 舊：QR payload 明文內含 PIN（任何人拿到 QR 就拿到 PIN）；PIN 6 位卻在文件寫 4 位；
//   PIN 以無鹽 SHA-256 儲存且全域以 pin_hash 查詢，跨使用者撞號會誤認。
// - 新：QR 只帶不透明 code（32 bytes 隨機，雜湊儲存），payload 內沒有 PIN；
//   PIN 為 4 位，僅作現場輸入的備援，與 code 分開儲存（pin_hash）；
//   解析時先以 code_hash 或 pin_hash 找「該筆」紀錄，再比對 user_id；
//   同一 PIN 有多筆 Pending 時視為 ambiguous 而拒絕，必須改用 QR 或座號查詢；
//   每筆紀錄失敗嘗試 >= 5 次即作廢；PIN 與 code 皆 5 分鐘效期、一次有效。
import { appError, sha256Hex, randomHex, randomDigits, uuid, nowMs, taipeiDateString, weekLabelOf, nextWeekLabel, mondayOf, weekDates, isValidWeekLabel, parseCutoff, taipeiLocalToMs, computeOrderItems, reqStr, reqInt, reqId, reqMoney, reqBool, normalizeOptions, isValidDateStr, centsToDollars } from './lib.js';
import { qOne, qAll, qRun, getClass, getSetting, setSetting, audit, publicUser, publicOrder, orderItems, orderLines, outstandingCents, stmt } from './db.js';
import { createSession, destroySession, bumpAuthVersion, checkLoginLock, recordLoginFail, clearLoginFails, createPassword, verifyPassword, DEFAULT_PASSWORD } from './auth.js';
import { recordAdminActivity, evaluateTempAdmin, isTempAdminUser } from './roles.js';
import { settleOrder, refundOrder, topUp, settleCash, withConflictRetry } from './money.js';
import { loadAnnualReportFull, computeDynamicAnnualReportFull } from './annual-report.js';
import { reviewModeAt, computeQuarterlyReportFull, isQuarterlyPreviewUser, previewQuarter } from './quarterly-report.js';

const CLASS_ID = 'demo';
const VOTES_PER_WEEK = 3; // 預設值；實際上限讀 classes.votes_per_week（管理設定）
async function votesPerWeek(db, classId) { try { const c = await getClass(db, classId); const v = Number(c.votes_per_week); return Number.isFinite(v) && v >= 0 ? v : VOTES_PER_WEEK; } catch { return VOTES_PER_WEEK; } }
const VERIFY_MINUTES = 5;
const MAX_VERIFY_ATTEMPTS = 5;

function money(cents) { return Math.round(Number(cents || 0)) / 100; }

async function loadMenuItems(db, classId, storeId, orderDate) {
  const rows = await qAll(db, `SELECT * FROM menu_items WHERE class_id = ? AND store_id = ? AND is_deleted = 0 AND is_active = 1 AND (menu_date = '1970-01-01' OR menu_date = ?) ORDER BY sort_order ASC, id ASC`, [classId, storeId, orderDate]);
  return rows.map((r) => ({ id: r.id, name: r.name, dish: r.dish || '', price_cents: Number(r.price_cents || 0), is_vegetarian: Boolean(r.is_vegetarian), options: JSON.parse(r.options_json || '[]') }));
}
function treatCovered(session, totalCents) {
  // 請客上限為「每人免費上限」（與舊系統 UI 語意一致），不是全班總額度池；
  // treat_used_cents 僅累計已折抵總額供管理員查看，不作為額度上限。
  if (!session?.is_treat) return 0;
  return Math.min(totalCents, Math.max(0, Number(session.treat_cap_cents || 0)));
}
async function loadOrderContext(db, ctx, sessionId) {
  const session = await qOne(db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ? AND is_deleted = 0', [sessionId, ctx.classId]);
  if (!session) throw appError('NOT_FOUND', '找不到場次。');
  if (!session.is_open) throw appError('CLOSED', '此場次尚未開放或已結束。');
  if (session.order_date < taipeiDateString()) throw appError('CLOSED', '此場次日期已過，無法訂餐。');
  if (session.cutoff_at <= nowMs()) throw appError('CUTOFF_PASSED', '已超過截止時間，無法修改訂單。');
  const menuItems = await loadMenuItems(db, ctx.classId, session.store_id, session.order_date);
  if (!menuItems.length) throw appError('MENU_EMPTY', '此場次尚未設定菜單，請等管理員補上品項後再訂餐。');
  return { session, menuItems };
}
async function resolveUserBySeat(db, classId, raw) {
  const value = String(raw || '').trim();
  if (!value) throw appError('INVALID_INPUT', '請輸入座號或學號。');
  const candidates = [value];
  if (/^\d+$/.test(value)) { const p = value.padStart(2, '0'); if (p !== value) candidates.push(p); }
  for (const no of candidates) {
    let u = await qOne(db, 'SELECT * FROM users WHERE class_id = ? AND seat_no = ? AND is_disabled = 0', [classId, no]);
    if (u) return u;
    u = await qOne(db, 'SELECT * FROM users WHERE class_id = ? AND student_no = ? AND is_disabled = 0', [classId, no]);
    if (u) return u;
  }
  throw appError('NOT_FOUND', '找不到此座號／學號的同學。');
}

// 一鍵繳清某學生全部欠費的預覽：以後端查到的全部未繳訂單為準（不靠前端傳 orderIds，
// 避免顯示上限漏單）。錢包先抵、現金補齊，算法與 settleCash 一致。
async function loadSettleAllPreview(db, classId, userId) {
  const target = await qOne(db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [userId, classId]);
  if (!target) throw appError('NOT_FOUND', '找不到使用者。');
  const unpaid = await qAll(db, `SELECT id, total_cents, prior_paid_cents FROM orders
    WHERE class_id = ? AND user_id = ? AND is_deleted = 0
    AND payment_status IN ('UnpaidCash','PartiallyPaid')
    ORDER BY created_at ASC, id ASC`, [classId, target.id]);
  let outstandingCents = 0;
  const orderIds = [];
  for (const o of unpaid) {
    const outstanding = Math.max(0, Number(o.total_cents || 0) - Number(o.prior_paid_cents || 0));
    if (outstanding <= 0) continue;
    outstandingCents += outstanding;
    orderIds.push(o.id);
  }
  const walletBalanceCents = Math.max(0, Number(target.wallet_balance_cents || 0));
  const walletUsedCents = Math.min(walletBalanceCents, outstandingCents);
  return {
    student: { id: target.id, name: target.student_name, studentNo: target.student_no, seatNo: target.seat_no },
    unpaidOrders: orderIds.length,
    outstandingCents, outstandingAmount: money(outstandingCents),
    walletBalanceCents, walletBalance: money(walletBalanceCents),
    walletUsedCents, walletUsedAmount: money(walletUsedCents),
    cashDueCents: outstandingCents - walletUsedCents, cashDueAmount: money(outstandingCents - walletUsedCents),
    orderIds,
  };
}

async function loadSettleWeekPreview(db, classId, rawWeekLabel) {
  const weekLabel = reqStr(rawWeekLabel, 12);
  const dates = weekDates(weekLabel);
  if (!isValidWeekLabel(weekLabel) || dates.length !== 7) throw appError('INVALID_INPUT', '週別不正確，請重新整理後再試。');
  const canonicalWeekLabel = weekLabelOf(dates[0]);
  const sessions = await qAll(db, 'SELECT id FROM sessions WHERE class_id = ? AND order_date >= ? AND order_date <= ? AND is_deleted = 0', [classId, dates[0], dates[6]]);
  const unpaid = await qAll(db, `SELECT o.id, o.user_id, o.total_cents, o.prior_paid_cents, u.wallet_balance_cents
    FROM sessions s CROSS JOIN orders o ON o.session_id = s.id JOIN users u ON u.id = o.user_id
    WHERE s.class_id = ? AND s.order_date >= ? AND s.order_date <= ? AND s.is_deleted = 0 AND o.is_deleted = 0
    AND o.payment_status IN ('UnpaidCash','PartiallyPaid') ORDER BY o.user_id, o.created_at`, [classId, dates[0], dates[6]]);
  const outstandingByUser = new Map();
  let outstandingCents = 0;
  for (const o of unpaid) {
    const outstanding = Math.max(0, Number(o.total_cents || 0) - Number(o.prior_paid_cents || 0));
    outstandingCents += outstanding;
    const cur = outstandingByUser.get(o.user_id) || { outstanding: 0, balance: Math.max(0, Number(o.wallet_balance_cents || 0)) };
    cur.outstanding += outstanding;
    outstandingByUser.set(o.user_id, cur);
  }
  let walletUsedCents = 0;
  for (const v of outstandingByUser.values()) walletUsedCents += Math.min(v.balance, v.outstanding);
  const today = taipeiDateString();
  return {
    weekLabel: canonicalWeekLabel, dates, startDate: dates[0], endDate: dates[6], today,
    isFutureWeek: dates[0] > today, isCurrentWeek: dates[0] <= today && today <= dates[6],
    sessionCount: sessions.length, unpaidOrders: unpaid.length, unpaidUsers: outstandingByUser.size,
    outstandingCents, outstandingAmount: money(outstandingCents),
    walletUsedCents, walletUsedAmount: money(walletUsedCents),
    cashDueCents: outstandingCents - walletUsedCents, cashDueAmount: money(outstandingCents - walletUsedCents),
    unpaid,
  };
}

export const coreActions = {
  // ---- 公開 ----
  async getPublicConfig(_data, ctx) {
    let className = '210', pureBalanceMode = false;
    try { const c = await getClass(ctx.db, CLASS_ID); className = c.name; pureBalanceMode = Boolean(c.pure_balance_mode); } catch { /* 預設值 */ }
    return { appName: '班級訂餐管理系統', className, pureBalanceMode, vapidPublicKey: ctx.env.VAPID_PUBLIC_KEY || '', pushConfigured: Boolean(ctx.env.VAPID_PUBLIC_KEY && ctx.env.VAPID_PRIVATE_KEY), defaultPasswordHint: true };
  },
  async login(data, ctx) {
    const studentNo = reqStr(data.studentNo, 30);
    const ipHash = await sha256Hex(ctx.ip || 'unknown');
    await checkLoginLock(ctx.db, studentNo, ipHash);
    const user = await qOne(ctx.db, 'SELECT * FROM users WHERE class_id = ? AND student_no = ?', [CLASS_ID, studentNo]);
    if (!user || !user.password_hash || !(await verifyPassword(user, String(data.password || '')))) {
      await recordLoginFail(ctx.db, studentNo, ipHash);
      throw appError('INVALID_CREDENTIALS', '座號或密碼不正確。', 401);
    }
    if (user.is_disabled) throw appError('DISABLED', '此帳號已停用，請聯絡管理者。', 403);
    await clearLoginFails(ctx.db, studentNo, ipHash);
    if (user.role === 'Admin') await recordAdminActivity(ctx.db, user.class_id, user.id);
    const token = await createSession(ctx.db, user);
    return { token, user: publicUser(user) };
  },
  // 首次設定（照舊系統）：以預設密碼 lunch1234 登入後，強制設定姓名與新密碼。
  // 僅在 must_change_password 狀態下允許（避免繞過「改密碼需舊密碼」）；新密碼不可等於預設密碼。
  // 完成後舊 token 失效（舊系統 completeSetup 漏了這一步，這裡補上），回傳新 token。
  async completeSetup(data, ctx) {
    if (!ctx.user.must_change_password) throw appError('FORBIDDEN', '請使用「修改密碼」功能，並輸入目前密碼。');
    const studentName = reqStr(data.studentName, 24);
    if (!studentName) throw appError('INVALID_INPUT', '請填寫你的姓名。');
    const password = String(data.password || '');
    if (password.length < 8 || password.length > 128) throw appError('WEAK_PASSWORD', '密碼須為 8–128 個字元。');
    if (password === DEFAULT_PASSWORD) throw appError('WEAK_PASSWORD', '新密碼不可與預設密碼相同，請改用其他密碼。');
    const { salt, hash } = await createPassword(password);
    await qRun(ctx.db, 'UPDATE users SET student_name = ?, password_hash = ?, salt = ?, must_change_password = 0, updated_at = ? WHERE id = ?', [studentName, hash, salt, nowMs(), ctx.user.id]);
    await bumpAuthVersion(ctx.db, ctx.user.id);
    const fresh = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ?', [ctx.user.id]);
    const token = await createSession(ctx.db, fresh);
    return { token, user: publicUser(fresh) };
  },
  async updateProfile(data, ctx) {
    const studentName = reqStr(data.studentName, 24);
    if (!studentName) throw appError('INVALID_INPUT', '請填寫你的姓名。');
    await qRun(ctx.db, 'UPDATE users SET student_name = ?, updated_at = ? WHERE id = ?', [studentName, nowMs(), ctx.user.id]);
    const fresh = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ?', [ctx.user.id]);
    return { user: publicUser(fresh) };
  },
  async changePassword(data, ctx) {
    if (!(await verifyPassword(ctx.user, String(data.oldPassword || '')))) throw appError('INVALID_CREDENTIALS', '目前密碼不正確。', 401);
    const newPassword = String(data.newPassword || '');
    if (newPassword.length < 8 || newPassword.length > 128) throw appError('WEAK_PASSWORD', '新密碼須為 8–128 個字元。');
    if (newPassword === DEFAULT_PASSWORD) throw appError('WEAK_PASSWORD', '新密碼不可與預設密碼相同，請改用其他密碼。');
    const { salt, hash } = await createPassword(newPassword);
    await qRun(ctx.db, 'UPDATE users SET password_hash = ?, salt = ?, updated_at = ? WHERE id = ?', [hash, salt, nowMs(), ctx.user.id]);
    await bumpAuthVersion(ctx.db, ctx.user.id);
    const fresh = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ?', [ctx.user.id]);
    const token = await createSession(ctx.db, fresh);
    return { token, user: publicUser(fresh) };
  },
  async logout(_data, ctx) { await destroySession(ctx.db, ctx.token); return { ok: true }; },
  async getMe(_data, ctx) {
    const [classRow, announcement] = await Promise.all([getClass(ctx.db, ctx.classId), getSetting(ctx.db, ctx.classId, 'announcement', '')]);
    return { user: publicUser(ctx.user), isAdmin: ctx.user.role === 'Admin', pureBalanceMode: Boolean(classRow.pure_balance_mode), announcement };
  },
  // 本人年度訂餐報告：user 一律取登入身分，忽略前端傳入的 userId（防越權偷看）。
  // 有 year：該年快照優先，無快照由現有 orders 動態計算；無 year：最新快照，無快照動態計算今年。
  async getAnnualReport(data, ctx) {
    // 年度回顧退場（2026-12-23 使用者指示）：2026-12-31 過完後後端不再回年度報告。
    if (reviewModeAt() !== 'annual') return null;
    let year = null;
    if (data.year !== undefined && data.year !== null && data.year !== '') {
      year = reqInt(data.year, 2000, 2100, '年度');
    }
    const snapshot = await loadAnnualReportFull(ctx.db, ctx.classId, ctx.user.id, year);
    if (snapshot) return snapshot;
    const targetYear = year || Number(taipeiDateString().slice(0, 4));
    return computeDynamicAnnualReportFull(ctx.db, ctx.classId, ctx.user.id, targetYear);
  },
  // 季回顧窗口制（當季最後月 25 號公布、數據至 24 號、月底結束；2027 Q1 起）：
  // 非窗口期間後端不回；僅預覽座號 05 例外回 2026 Q4 預覽（見 QUARTERLY_PREVIEW）。
  async getQuarterlyReport(_data, ctx) {
    if (reviewModeAt() === 'quarterly') return computeQuarterlyReportFull(ctx.db, ctx.classId, ctx.user.id);
    if (isQuarterlyPreviewUser(ctx.user)) {
      return computeQuarterlyReportFull(ctx.db, ctx.classId, ctx.user.id, Date.now(), { quarter: previewQuarter() });
    }
    return null;
  },
  async getBootstrap(_data, ctx) {
    const user = ctx.user, classId = user.class_id;
    const classRow = await getClass(ctx.db, classId);
    const pureBalanceMode = Boolean(classRow.pure_balance_mode);
    const voteWeek = nextWeekLabel();
    const today = taipeiDateString();
    const from = new Date(today + 'T00:00:00Z'); from.setUTCDate(from.getUTCDate() - 7);
    const sessionFrom = today;
    const to = new Date(today + 'T00:00:00Z'); to.setUTCDate(to.getUTCDate() + 21);
    const reviewMode = reviewModeAt();
    const quarterlyPreview = reviewMode !== 'quarterly' && isQuarterlyPreviewUser(user);
    const [sessions, myOrders, stores, myVotes, allVotes, holidays, announcement, annualReport, quarterlyReport] = await Promise.all([
      qAll(ctx.db, `SELECT s.*, st.name AS store_name, st.is_active AS store_is_active,
          (SELECT COUNT(*) FROM menu_items mi WHERE mi.class_id = s.class_id AND mi.store_id = s.store_id AND mi.is_deleted = 0 AND mi.is_active = 1 AND (mi.menu_date = '1970-01-01' OR mi.menu_date = s.order_date)) AS menu_count,
          EXISTS (SELECT 1 FROM holidays h WHERE h.class_id = s.class_id AND h.holiday_date = s.order_date) AS is_holiday
        FROM sessions s JOIN stores st ON st.id = s.store_id
        WHERE s.class_id = ? AND s.is_deleted = 0 AND s.is_open = 1 AND s.closed_at IS NULL AND s.order_date >= ? AND s.order_date <= ?
        ORDER BY s.order_date ASC, s.cutoff_at ASC, s.created_at ASC LIMIT 200`, [classId, sessionFrom, to.toISOString().slice(0, 10)]),
      // CROSS JOIN 固定由日期窗內場次驅動（每場次以 unique index 查本人訂單）；
      // 原寫法 planner 改掃本人全部歷史訂單，三學年資料實測 4.1ms -> 0.3ms。
      qAll(ctx.db, `SELECT o.* FROM sessions s CROSS JOIN orders o ON o.session_id = s.id WHERE s.class_id = ? AND s.order_date >= ? AND s.order_date <= ? AND o.class_id = ? AND o.user_id = ? AND o.is_deleted = 0 ORDER BY o.created_at DESC LIMIT 100`, [classId, from.toISOString().slice(0, 10), to.toISOString().slice(0, 10), classId, user.id]),
      qAll(ctx.db, 'SELECT * FROM stores WHERE class_id = ? AND is_deleted = 0 AND is_active = 1 ORDER BY sort_order ASC', [classId]),
      qAll(ctx.db, 'SELECT * FROM votes WHERE class_id = ? AND user_id = ? AND week_label = ?', [classId, user.id, voteWeek]),
      qAll(ctx.db, 'SELECT store_id FROM votes WHERE class_id = ? AND week_label = ?', [classId, voteWeek]),
      qAll(ctx.db, 'SELECT holiday_date FROM holidays WHERE class_id = ? AND holiday_date >= ? AND holiday_date <= ?', [classId, from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)]),
      getSetting(ctx.db, classId, 'announcement', ''),
      // 年度回顧：僅 2026-12-31 前；季回顧：公布窗口，或座號 05 預覽（與年度並存）
      reviewMode === 'annual' ? loadAnnualReportFull(ctx.db, classId, user.id) : Promise.resolve(null),
      reviewMode === 'quarterly'
        ? computeQuarterlyReportFull(ctx.db, classId, user.id).catch(() => null)
        : quarterlyPreview
          ? computeQuarterlyReportFull(ctx.db, classId, user.id, Date.now(), { quarter: previewQuarter() }).catch(() => null)
          : Promise.resolve(null),
    ]);
    // 單一查詢取場次菜單（舊系統 getBootstrap 不含菜單；場次詳情另由 getSession 取）
    const tally = {};
    for (const v of allVotes) tally[String(v.store_id)] = (tally[String(v.store_id)] || 0) + 1;
    const tempAdmin = ['Admin', 'Officer', 'TempAdmin'].includes(user.role)
      ? await evaluateTempAdmin(ctx.db, ctx.env, classId).catch(() => null) : null;
    return {
      user: publicUser(user), isAdmin: user.role === 'Admin' || isTempAdminUser(user, tempAdmin),
      isTempAdmin: isTempAdminUser(user, tempAdmin), tempAdmin, pureBalanceMode, announcement,
      reviewMode, annualReport, quarterlyReport, quarterlyPreview: Boolean(quarterlyReport?.quarter?.preview),
      sessions: sessions.map((s) => {
        const menuCount = Number(s.menu_count || 0);
        const cutoffPassed = Number(s.cutoff_at) <= nowMs();
        return { sessionId: s.id, storeId: s.store_id, storeName: s.store_name, storeIsActive: Boolean(s.store_is_active), orderDate: s.order_date, cutoffTime: s.cutoff_iso, weekLabel: weekLabelOf(s.order_date), isOpen: Boolean(s.is_open), isClosed: Boolean(s.closed_at), isTreat: Boolean(s.is_treat), treatCap: money(s.treat_cap_cents), treatUsed: money(s.treat_used_cents), menuCount, hasMenu: menuCount > 0, isHoliday: Boolean(s.is_holiday), cutoffPassed, status: cutoffPassed ? 'cutoff' : 'open', statusLabel: cutoffPassed ? '已截止' : '開放中', canOrder: !cutoffPassed && menuCount > 0 };
      }),
      orders: myOrders.map(publicOrder),
      stores: stores.map((s) => ({ storeId: s.id, name: s.name, isActive: Boolean(s.is_active) })),
      voteWeek, votesPerWeek: Number(classRow.votes_per_week ?? VOTES_PER_WEEK),
      myVotes: myVotes.map((v) => String(v.store_id)), voteTally: tally,
      holidays: holidays.map((h) => h.holiday_date),
    };
  },
  async getSession(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '找不到場次。');
    if (!session.is_open && ctx.user.role !== 'Admin' && !ctx.isTempAdmin) throw appError('CLOSED', '此場次尚未開放。');
    const [store, menuItems, existingOrder, classRow, holiday] = await Promise.all([
      qOne(ctx.db, 'SELECT * FROM stores WHERE id = ?', [session.store_id]),
      loadMenuItems(ctx.db, ctx.classId, session.store_id, session.order_date),
      qOne(ctx.db, 'SELECT * FROM orders WHERE session_id = ? AND user_id = ? AND is_deleted = 0', [session.id, ctx.user.id]),
      getClass(ctx.db, ctx.classId),
      qOne(ctx.db, 'SELECT id FROM holidays WHERE class_id = ? AND holiday_date = ?', [ctx.classId, session.order_date]),
    ]);
    const cutoffPassed = Number(session.cutoff_at) <= nowMs();
    const status = session.closed_at ? 'closed' : !session.is_open ? 'draft' : cutoffPassed ? 'cutoff' : 'open';
    return {
      sessionId: session.id, storeId: session.store_id, storeName: store?.name || '未命名店家',
      orderDate: session.order_date, cutoffTime: session.cutoff_iso, weekLabel: weekLabelOf(session.order_date),
      isOpen: Boolean(session.is_open), isClosed: Boolean(session.closed_at), storeIsActive: Boolean(store?.is_active), isHoliday: Boolean(holiday), menuCount: menuItems.length, hasMenu: menuItems.length > 0, cutoffPassed, status, statusLabel: status === 'closed' ? '已關閉' : status === 'draft' ? '草稿' : status === 'cutoff' ? '已截止' : '開放中', canOrder: status === 'open' && menuItems.length > 0, isTreat: Boolean(session.is_treat),
      treatCap: money(session.treat_cap_cents), treatUsed: money(session.treat_used_cents),
      treatRemaining: money(Math.max(0, Number(session.treat_cap_cents || 0) - Number(existingOrder?.treat_covered_cents || 0))), treatCapPerPerson: money(session.treat_cap_cents),
      pureBalanceMode: Boolean(classRow.pure_balance_mode), walletBalance: money(ctx.user.wallet_balance_cents),
      menuItems: menuItems.map((m) => ({ itemId: m.id, name: m.name, dish: m.dish, price: money(m.price_cents), priceCents: m.price_cents, vegetarian: m.is_vegetarian, options: m.options.map((o, i) => ({ index: i, name: o.name, price: money(o.priceCents ?? Math.round(Number(o.price || 0) * 100)), priceCents: o.priceCents ?? Math.round(Number(o.price || 0) * 100), required: Boolean(o.required), group: String(o.group || '') })) })),
      existingOrder: existingOrder ? publicOrder(existingOrder) : null,
    };
  },

  // ---- 訂單 ----
  async placeOrder(data, ctx) {
    const { session, menuItems } = await loadOrderContext(ctx.db, ctx, reqId(data.sessionId));
    const computed = computeOrderItems(menuItems, data.selections);
    const note = reqStr(data.note, 120);
    const classRow = await getClass(ctx.db, ctx.classId);
    const pureMode = Boolean(classRow.pure_balance_mode);
    const freshUser = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ?', [ctx.user.id]);
    const balanceCents = Number(freshUser.wallet_balance_cents || 0);
    const treatCoveredCents = treatCovered(session, computed.totalCents);
    const netTotal = Math.max(0, computed.totalCents - treatCoveredCents);
    let walletPaid = 0, cashOutstanding = 0;
    if (pureMode) walletPaid = netTotal;
    else if (reqBool(data.useWallet, true, '使用錢包')) { walletPaid = Math.min(balanceCents, netTotal); cashOutstanding = netTotal - walletPaid; }
    else cashOutstanding = netTotal;
    // 冪等鍵：先佔位再結算，併發同鍵只有一筆能進結算；完成後寫入結果供重送回放。
    let idemKey = null;
    if (data.idempotencyKey !== undefined && data.idempotencyKey !== null && data.idempotencyKey !== '') {
      if (typeof data.idempotencyKey !== 'string' || data.idempotencyKey.length > 128) throw appError('INVALID_INPUT', '冪等鍵格式不正確。');
      idemKey = `${ctx.user.id}:${data.idempotencyKey}`;
      const prev = await qOne(ctx.db, 'SELECT response_json FROM idempotency_keys WHERE key = ? AND user_id = ?', [idemKey, ctx.user.id]);
      if (prev?.response_json && prev.response_json !== 'PENDING') return JSON.parse(prev.response_json);
      if (prev) throw appError('CONFLICT', '相同請求處理中，請稍後再試。', 409);
      try {
        await qRun(ctx.db, "INSERT INTO idempotency_keys (key, user_id, response_json, created_at) VALUES (?, ?, 'PENDING', ?)", [idemKey, ctx.user.id, nowMs()]);
      } catch (e) {
        if (String(e.message || '').includes('UNIQUE')) throw appError('CONFLICT', '相同請求處理中，請稍後再試。', 409);
        throw e;
      }
    }
    let result;
    try {
      result = await withConflictRetry(() => settleOrder(ctx.db, { classId: ctx.classId, userId: ctx.user.id, session, totalCents: computed.totalCents, walletPaidCents: walletPaid, pureMode, orderId: null, items: computed.items, note, treatCoveredCents }));
    } catch (e) {
      if (idemKey) await qRun(ctx.db, 'DELETE FROM idempotency_keys WHERE key = ?', [idemKey]).catch(() => {});
      if (String(e.message || '').includes('UNIQUE constraint failed')) throw appError('DUPLICATE', '此場次已有訂單，請直接修改。', 409);
      throw e;
    }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'placeOrder', 'order', result.orderId, { totalCents: computed.totalCents });
    const out = { ok: true, orderId: result.orderId, walletBalance: money(result.walletBalanceCents), paymentStatus: result.paymentStatus };
    if (idemKey) await qRun(ctx.db, 'UPDATE idempotency_keys SET response_json = ? WHERE key = ?', [JSON.stringify(out), idemKey]);
    return out;
  },
  async updateOrder(data, ctx) {
    const { session, menuItems } = await loadOrderContext(ctx.db, ctx, reqId(data.sessionId));
    const existing = await qOne(ctx.db, 'SELECT * FROM orders WHERE session_id = ? AND user_id = ? AND is_deleted = 0', [session.id, ctx.user.id]);
    if (!existing) throw appError('NOT_FOUND', '找不到原訂單。');
    const computed = computeOrderItems(menuItems, data.selections);
    const note = reqStr(data.note, 120);
    const classRow = await getClass(ctx.db, ctx.classId);
    const pureMode = Boolean(classRow.pure_balance_mode);
    const freshUser = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ?', [ctx.user.id]);
    const balanceCents = Number(freshUser.wallet_balance_cents || 0);
    const walletPaidSoFar = Number(existing.wallet_paid_cents || 0);
    const treatCoveredCents = treatCovered(session, computed.totalCents);
    const netTotal = Math.max(0, computed.totalCents - treatCoveredCents);
    let walletPaid = 0, cashOutstanding = 0;
    if (pureMode) walletPaid = netTotal;
    else {
      walletPaid = reqBool(data.useWallet, true, '使用錢包') ? Math.min(balanceCents, netTotal) : 0;
      if (walletPaidSoFar > 0) walletPaid = Math.max(walletPaid, Math.min(walletPaidSoFar, netTotal));
      cashOutstanding = netTotal - walletPaid;
    }
    const result = await withConflictRetry(() => settleOrder(ctx.db, { classId: ctx.classId, userId: ctx.user.id, session, totalCents: computed.totalCents, walletPaidCents: walletPaid, pureMode, orderId: existing.id, items: computed.items, note, treatCoveredCents }));
    await audit(ctx.db, ctx.classId, ctx.user.id, 'updateOrder', 'order', result.orderId, { totalCents: computed.totalCents });
    return { ok: true, orderId: result.orderId, walletBalance: money(result.walletBalanceCents), paymentStatus: result.paymentStatus };
  },
  async deleteOrder(data, ctx) {
    let sessionId = data.sessionId;
    if (!sessionId && data.orderId) {
      const o = await qOne(ctx.db, 'SELECT session_id FROM orders WHERE id = ? AND class_id = ? AND user_id = ? AND is_deleted = 0', [reqId(data.orderId), ctx.classId, ctx.user.id]);
      if (!o) throw appError('NOT_FOUND', '找不到訂單。');
      sessionId = o.session_id;
    }
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '找不到場次。');
    if (!session.is_open) throw appError('CLOSED', '此場次尚未開放或已結束。');
    if (session.order_date < taipeiDateString()) throw appError('CLOSED', '此場次日期已過，無法刪除訂單。');
    if (session.cutoff_at <= nowMs()) throw appError('CUTOFF_PASSED', '已超過截止時間，無法刪除訂單。');
    const existing = await qOne(ctx.db, 'SELECT * FROM orders WHERE session_id = ? AND user_id = ? AND is_deleted = 0', [session.id, ctx.user.id]);
    if (!existing) throw appError('NOT_FOUND', '找不到訂單。');
    const result = await withConflictRetry(() => refundOrder(ctx.db, { classId: ctx.classId, userId: ctx.user.id, orderId: existing.id }));
    await audit(ctx.db, ctx.classId, ctx.user.id, 'deleteOrder', 'order', existing.id, { refundedCents: result.refundedCents });
    return { ok: true, walletBalance: money(result.walletBalanceCents), refunded: money(result.refundedCents) };
  },
  async adminCancelOrder(data, ctx) {
    const order = await qOne(ctx.db, 'SELECT * FROM orders WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.orderId), ctx.classId]);
    if (!order) throw appError('NOT_FOUND', '找不到訂單。');
    const result = await withConflictRetry(() => refundOrder(ctx.db, { classId: ctx.classId, userId: order.user_id, orderId: order.id }));
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminCancelOrder', 'order', order.id, { refundedCents: result.refundedCents });
    return { ok: true, refunded: money(result.refundedCents), walletBalance: money(result.walletBalanceCents) };
  },
  async adminGetOrderContext(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '找不到場次。');
    const user = await resolveUserBySeat(ctx.db, ctx.classId, data.seatNo);
    const menuItems = await loadMenuItems(ctx.db, ctx.classId, session.store_id, session.order_date);
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ?', [session.store_id]);
    const classRow = await getClass(ctx.db, ctx.classId);
    const existing = await qOne(ctx.db, 'SELECT * FROM orders WHERE session_id = ? AND user_id = ? AND is_deleted = 0', [session.id, user.id]);
    return {
      user: { id: user.id, seatNo: user.seat_no || user.student_no, name: user.student_name },
      session: {
        sessionId: session.id, storeId: session.store_id, storeName: store?.name || '未命名店家',
        orderDate: session.order_date, cutoffTime: session.cutoff_iso,
        pureBalanceMode: Boolean(classRow.pure_balance_mode), walletBalance: money(user.wallet_balance_cents),
        isTreat: Boolean(session.is_treat), treatCap: money(session.treat_cap_cents), treatUsed: money(session.treat_used_cents),
        treatRemaining: money(Math.max(0, Number(session.treat_cap_cents || 0) - Number(existing?.treat_covered_cents || 0))), treatCapPerPerson: money(session.treat_cap_cents), menuCount: menuItems.length, hasMenu: menuItems.length > 0,
        menuItems: menuItems.map((m) => ({ itemId: m.id, name: m.name, dish: m.dish, price: money(m.price_cents), priceCents: m.price_cents, options: m.options.map((o, i) => ({ index: i, name: o.name, price: money(o.priceCents ?? Math.round(Number(o.price || 0) * 100)), priceCents: o.priceCents ?? Math.round(Number(o.price || 0) * 100), required: Boolean(o.required), group: String(o.group || '') })) })),
        existingOrder: existing ? publicOrder(existing) : null,
      },
    };
  },
  async adminEditOrder(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '找不到場次。');
    const user = await resolveUserBySeat(ctx.db, ctx.classId, data.seatNo);
    const menuItems = await loadMenuItems(ctx.db, ctx.classId, session.store_id, session.order_date);
    const computed = computeOrderItems(menuItems, data.selections);
    const note = reqStr(data.note, 120);
    const classRow = await getClass(ctx.db, ctx.classId);
    const pureMode = Boolean(classRow.pure_balance_mode);
    const existing = await qOne(ctx.db, 'SELECT * FROM orders WHERE session_id = ? AND user_id = ? AND is_deleted = 0', [session.id, user.id]);
    const balanceCents = Number(user.wallet_balance_cents || 0);
    const walletPaidSoFar = Number(existing?.wallet_paid_cents || 0);
    const treatCoveredCents = treatCovered(session, computed.totalCents);
    const netTotal = Math.max(0, computed.totalCents - treatCoveredCents);
    let walletPaid = 0;
    if (pureMode) walletPaid = netTotal;
    else {
      walletPaid = reqBool(data.useWallet, true, '使用錢包') ? Math.min(balanceCents, netTotal) : 0;
      if (walletPaidSoFar > 0) walletPaid = Math.max(walletPaid, Math.min(walletPaidSoFar, netTotal));
    }
    const result = await withConflictRetry(() => settleOrder(ctx.db, { classId: ctx.classId, userId: user.id, session, totalCents: computed.totalCents, walletPaidCents: walletPaid, pureMode, orderId: existing?.id || null, items: computed.items, note, treatCoveredCents }));
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminEditOrder', 'order', result.orderId, { seatNo: user.seat_no, created: !existing }); // created 區分補單（新建）vs 改單，供季回顧補單排名
    return { ok: true, orderId: result.orderId, walletBalance: money(result.walletBalanceCents), paymentStatus: result.paymentStatus, seatNo: user.seat_no || user.student_no, name: user.student_name };
  },

  // ---- 錢包 ----
  async getWalletHistory(_data, ctx) {
    const page = _data.page === undefined ? 1 : reqInt(_data.page, 1, 10000, '頁碼');
    const limit = 50;
    const offset = (page - 1) * limit;
    const [transactions, activeOrders, freshUser, unpaidAgg] = await Promise.all([
      qAll(ctx.db, 'SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?', [ctx.user.id, limit, offset]),
      qAll(ctx.db, `SELECT o.*, s.order_date, st.name AS store_name FROM orders o
        LEFT JOIN sessions s ON s.id = o.session_id LEFT JOIN stores st ON st.id = s.store_id
        WHERE o.class_id = ? AND o.user_id = ? AND o.is_deleted = 0 ORDER BY o.created_at DESC LIMIT 30`, [ctx.classId, ctx.user.id]),
      qOne(ctx.db, 'SELECT * FROM users WHERE id = ?', [ctx.user.id]),
      qOne(ctx.db, `SELECT COALESCE(SUM(MAX(0, total_cents - prior_paid_cents)), 0) AS debt FROM orders
        WHERE class_id = ? AND user_id = ? AND is_deleted = 0 AND payment_status IN ('UnpaidCash','PartiallyPaid')`, [ctx.classId, ctx.user.id]),
    ]);
    const cashUnpaidCents = Number(unpaidAgg?.debt || 0);
    const KIND_LABEL = { TopUp: '儲值', Wallet: '訂餐扣款', Cash: '現金', Refund: '退款', Manual: '手動調整', Treat: '請客折抵' };
    return {
      user: publicUser(freshUser), cashUnpaid: money(cashUnpaidCents), page, hasMore: transactions.length === limit,
      transactions: transactions.map((t) => ({ type: KIND_LABEL[t.kind] || t.kind, amount: money(t.amount_cents), amountCents: Number(t.amount_cents), note: t.note || '', timestamp: t.created_at })),
      orders: activeOrders.map((o) => {
        const items = orderItems(o);
        return { orderId: o.id, sessionId: o.session_id, orderDate: o.order_date || '', storeName: o.store_name || '未指定店家', itemName: items.map((i) => `${Number(i.quantity) > 1 ? `${Number(i.quantity)}×` : ''}${i.itemName || ''}`).join('、') || '（無餐點）', lines: orderLines(o), note: o.note || '', totalPrice: money(o.total_cents), outstandingAmount: money(outstandingCents(o)), paymentStatus: o.payment_status, pickupStatus: o.pickup_status };
      }),
    };
  },
  async adminTopUp(data, ctx) {
    const amountCents = reqMoney(data.amount, { name: '儲值金額' });
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    const result = await withConflictRetry(() => topUp(ctx.db, { classId: ctx.classId, userId: target.id, amountCents }));
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminTopUp', 'user', target.id, { amountCents });
    return { ok: true, walletBalance: money(result.walletBalanceCents), appliedToDebt: money(result.appliedToDebtCents), remainingDebt: money(result.remainingDebtCents), message: '儲值完成。' };
  },
  async adminSettleCash(data, ctx) {
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    if (!Array.isArray(data.orderIds)) throw appError('INVALID_INPUT', '訂單清單格式不正確。');
    const orderIds = [...new Set(data.orderIds.map((x) => reqId(x, '訂單 id')))].slice(0, 200);
    if (!orderIds.length) throw appError('INVALID_INPUT', '沒有可結清的訂單。');
    const validIds = [];
    for (let i = 0; i < orderIds.length; i += 90) {
      const chunk = orderIds.slice(i, i + 90);
      const rows = await qAll(ctx.db, `SELECT id FROM orders WHERE id IN (${chunk.map(() => '?').join(',')}) AND user_id = ? AND class_id = ? AND is_deleted = 0`, [...chunk, target.id, ctx.classId]);
      validIds.push(...rows.map((r) => r.id));
    }
    if (!validIds.length) throw appError('INVALID_INPUT', '沒有可結清的訂單。');
    let settledCents = 0, walletUsedCents = 0;
    for (let i = 0; i < validIds.length; i += 25) {
      const r = await withConflictRetry(() => settleCash(ctx.db, { classId: ctx.classId, userId: target.id, orderIds: validIds.slice(i, i + 25) }));
      settledCents += r.settledCents; walletUsedCents += r.walletUsedCents;
    }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSettleCash', 'user', target.id, { settledCents });
    return { ok: true, settled: money(settledCents), walletUsed: money(walletUsedCents) };
  },
  async adminPreviewSettleAll(data, ctx) {
    const { orderIds, ...preview } = await loadSettleAllPreview(ctx.db, ctx.classId, reqId(data.userId));
    return { ok: true, ...preview };
  },
  async adminSettleAll(data, ctx) {
    const preview = await loadSettleAllPreview(ctx.db, ctx.classId, reqId(data.userId));
    if (!preview.unpaidOrders) throw appError('NOT_FOUND', '這位同學目前沒有待繳費用。');
    // 防誤按：必須先預覽並明確確認，且預覽後筆數/金額/錢包餘額不可已變動，
    // 否則實際收的現金會與確認畫面不符，要求重新預覽。
    if (data.confirm !== true
      || Number(data.expectedOrders) !== preview.unpaidOrders
      || Number(data.expectedCents) !== preview.outstandingCents
      || Number(data.expectedWalletCents) !== preview.walletBalanceCents) {
      throw appError('SETTLE_ALL_CONFIRM_REQUIRED', '待繳筆數、金額或錢包餘額已變動，請重新確認後再繳清。', 409);
    }
    let settledCents = 0, walletUsedCents = 0, walletBalanceCents = preview.walletBalanceCents;
    for (let i = 0; i < preview.orderIds.length; i += 25) {
      const r = await withConflictRetry(() => settleCash(ctx.db, { classId: ctx.classId, userId: preview.student.id, orderIds: preview.orderIds.slice(i, i + 25) }));
      settledCents += r.settledCents; walletUsedCents += r.walletUsedCents; walletBalanceCents = r.walletBalanceCents;
    }
    // 結清期間若有新訂單進來，不會被默默多收；回報剩餘欠費讓管理員重新確認。
    const after = await loadSettleAllPreview(ctx.db, ctx.classId, preview.student.id);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSettleAll', 'user', preview.student.id, {
      settledCents, settledOrders: preview.unpaidOrders, walletUsedCents,
      cashCollectedCents: settledCents - walletUsedCents, remainingDebtCents: after.outstandingCents,
    });
    return {
      ok: true, settledOrders: preview.unpaidOrders,
      settled: money(settledCents), settledCents,
      walletUsed: money(walletUsedCents), walletUsedCents,
      cashCollected: money(settledCents - walletUsedCents), cashCollectedCents: settledCents - walletUsedCents,
      walletBalance: money(walletBalanceCents),
      remainingDebt: money(after.outstandingCents), remainingDebtCents: after.outstandingCents,
      remainingOrders: after.unpaidOrders,
    };
  },
  async adminPreviewSettleWeek(data, ctx) {
    const { unpaid, ...preview } = await loadSettleWeekPreview(ctx.db, ctx.classId, data.weekLabel);
    return { ok: true, ...preview };
  },
  async adminSettleWeek(data, ctx) {
    const preview = await loadSettleWeekPreview(ctx.db, ctx.classId, data.weekLabel);
    const { dates, canonicalWeekLabel, unpaid } = preview;
    if (!preview.sessionCount) throw appError('NOT_FOUND', '該週沒有場次。');
    if (!unpaid.length) throw appError('NOT_FOUND', '該週沒有待結算的訂單。');
    // 防誤按：結算必須先預覽並明確確認，且預覽後筆數/金額不可已變動。
    if (data.confirm !== true || Number(data.expectedOrders) !== preview.unpaidOrders || Number(data.expectedCents) !== preview.outstandingCents) {
      throw appError('SETTLE_CONFIRM_REQUIRED', '請先預覽待結算筆數與金額，確認後再結算；若資料已變動，請重新預覽。', 409);
    }
    if (preview.isFutureWeek && data.confirmFutureWeek !== true) {
      throw appError('SETTLE_FUTURE_CONFIRM_REQUIRED', '這是未來週的結算，請再次確認真的要提前結算。', 409);
    }
    const byUser = new Map();
    for (const o of unpaid) { if (!byUser.has(o.user_id)) byUser.set(o.user_id, []); byUser.get(o.user_id).push(o.id); }
    let settledCents = 0;
    for (const [userId, orderIds] of byUser) {
      for (let i = 0; i < orderIds.length; i += 25) {
        const r = await withConflictRetry(() => settleCash(ctx.db, { classId: ctx.classId, userId, orderIds: orderIds.slice(i, i + 25) }));
        settledCents += r.settledCents;
      }
    }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSettleWeek', 'week', canonicalWeekLabel, { settledCents, settledOrders: unpaid.length });
    return { ok: true, weekLabel: canonicalWeekLabel, dates, settledOrders: unpaid.length, settledAmount: money(settledCents) };
  },
  async adminManualBalance(data, ctx) {
    const amountCents = reqMoney(data.amount, { allowNegative: true, min: -10000000, name: '調整金額' });
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    const note = reqStr(data.note, 120) || '餘額手動調整';
    const now = nowMs();
    const oldBalance = Number(target.wallet_balance_cents || 0);
    const balance = oldBalance + amountCents;
    if (balance < 0) throw appError('INVALID_INPUT', '調整後餘額不可為負。');
    const oldVersion = Number(target.version || 0);
    const res = await ctx.db.batch([
      stmt(ctx.db, 'UPDATE users SET wallet_balance_cents = ?, version = version + 1, updated_at = ? WHERE id = ? AND wallet_balance_cents = ? AND version = ?', [balance, now, target.id, oldBalance, oldVersion]),
      stmt(ctx.db, `INSERT INTO transactions (id, class_id, user_id, order_id, amount_cents, kind, note, created_at)
        SELECT ?, ?, ?, NULL, ?, 'Manual', ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND version = ?)`,
        [uuid(), ctx.classId, target.id, amountCents, note, now, target.id, oldVersion + 1]),
    ]);
    if (!res[0]?.meta?.changes || !res[1]?.meta?.changes) throw appError('CONFLICT', '資料剛被其他操作修改，請重新再試一次。', 409);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminManualBalance', 'user', target.id, { amountCents, note });
    return { ok: true, walletBalance: money(balance) };
  },
  async adminPartialPay(data, ctx) {
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    const order = await qOne(ctx.db, 'SELECT * FROM orders WHERE id = ? AND user_id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.orderId), target.id, ctx.classId]);
    if (!order) throw appError('NOT_FOUND', '找不到訂單。');
    const amountCents = reqMoney(data.amount, { name: '繳費金額' });
    const outstanding = Math.max(0, Number(order.total_cents) - Number(order.prior_paid_cents));
    const applied = Math.min(amountCents, outstanding);
    if (applied <= 0) throw appError('INVALID_INPUT', '此訂單已無欠款。');
    const newPrior = Number(order.prior_paid_cents) + applied;
    const cashPaidBefore = Number(order.prior_paid_cents) - Number(order.wallet_paid_cents);
    const status = newPrior >= Number(order.total_cents) ? (cashPaidBefore + (applied - 0) > 0 ? 'PaidCash' : 'PaidWallet') : 'PartiallyPaid';
    const now = nowMs();
    const oldVersion = Number(order.version || 0);
    const res = await ctx.db.batch([
      stmt(ctx.db, 'UPDATE orders SET prior_paid_cents = ?, payment_status = ?, version = version + 1, updated_at = ? WHERE id = ? AND is_deleted = 0 AND prior_paid_cents = ? AND version = ?', [newPrior, status, now, order.id, Number(order.prior_paid_cents), oldVersion]),
      stmt(ctx.db, `INSERT INTO transactions (id, class_id, user_id, order_id, amount_cents, kind, note, created_at)
        SELECT ?, ?, ?, ?, ?, 'Cash', '部分繳費', ? WHERE EXISTS (SELECT 1 FROM orders WHERE id = ? AND version = ?)`,
        [uuid(), ctx.classId, target.id, order.id, applied, now, order.id, oldVersion + 1]),
    ]);
    if (!res[0]?.meta?.changes || !res[1]?.meta?.changes) throw appError('CONFLICT', '資料剛被其他操作修改，請重新再試一次。', 409);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminPartialPay', 'order', order.id, { appliedCents: applied });
    return { ok: true, applied: money(applied), outstanding: money(Math.max(0, Number(order.total_cents) - newPrior)) };
  },

  // ---- 核銷：QR + 4 位 PIN ----
  async createVerification(data, ctx) {
    const sessionId = data.sessionId ? reqId(data.sessionId) : null;
    if (sessionId) {
      // 舊系統只檢查場次存在，未檢查是否開放／是否為今天／本人是否有訂單；
      // 新版補上：避免為任意場次產生核銷碼。
      const s = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ?', [sessionId, ctx.classId]);
      if (!s) throw appError('NOT_FOUND', '找不到場次。');
      if (!s.is_open || s.is_deleted) throw appError('CLOSED', '此場次尚未開放或已結束。');
      if (s.order_date !== taipeiDateString()) throw appError('INVALID_INPUT', '只能為今日場次產生核銷碼。');
      const mine = await qOne(ctx.db, 'SELECT id FROM orders WHERE session_id = ? AND user_id = ? AND is_deleted = 0', [sessionId, ctx.user.id]);
      if (!mine) throw appError('NOT_FOUND', '你今天沒有此場次的訂單。');
    }
    const intent = data.type === 'pay' ? 'pay' : 'pickup';
    // 產生上限＋作廢本人舊 Pending（避免多筆同時有效、PIN 撞號）
    const recent = await qOne(ctx.db, 'SELECT COUNT(*) AS c FROM verification_records WHERE user_id = ? AND created_at >= ?', [ctx.user.id, nowMs() - 60000]);
    if (Number(recent?.c || 0) >= 10) throw appError('LOCKED', '核銷碼產生太頻繁，請稍後再試。', 429);
    await qRun(ctx.db, "UPDATE verification_records SET status = 'Expired' WHERE user_id = ? AND status = 'Pending'", [ctx.user.id]);
    const pin = randomDigits(4);
    const code = randomHex(32);
    const exp = nowMs() + VERIFY_MINUTES * 60 * 1000;
    await qRun(ctx.db, 'INSERT INTO verification_records (id, class_id, session_id, user_id, code_hash, pin_hash, intent, status, attempts, expires_at, resolved_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)',
      [uuid(), ctx.classId, sessionId, ctx.user.id, await sha256Hex(code), await sha256Hex(pin), intent, 'Pending', exp, nowMs()]);
    // QR 只帶不透明 code，絕不含 PIN（舊系統 payload 明文含 PIN）
    return { payload: { v: 2, code, exp }, pin, expiresAt: exp };
  },
  async adminResolveVerification(data, ctx) {
    let code = String(data?.payload?.code || data?.code || '').trim();
    if (code.startsWith('{')) { try { code = String(JSON.parse(code)?.code || '').trim(); } catch { code = ''; } }
    if (!code) throw appError('INVALID_QR', 'QR Code 不是有效的驗證資料。');
    const record = await qOne(ctx.db, 'SELECT * FROM verification_records WHERE class_id = ? AND code_hash = ? AND status = ?', [ctx.classId, await sha256Hex(code), 'Pending']);
    if (!record) throw appError('EXPIRED', '此憑證已使用或已失效。');
    if (record.expires_at < nowMs()) { await qRun(ctx.db, "UPDATE verification_records SET status = 'Expired' WHERE id = ?", [record.id]); throw appError('EXPIRED', 'QR Code 已過期，請學生重新產生。'); }
    const res = await qRun(ctx.db, "UPDATE verification_records SET status = 'Resolved', resolved_at = ? WHERE id = ? AND status = 'Pending'", [nowMs(), record.id]);
    if (!res.meta?.changes) throw appError('EXPIRED', '此憑證已使用或已失效。');
    return resolveContext(ctx.db, ctx.classId, record.user_id).then((c) => ({ ...c, intent: record.intent || 'pickup' }));
  },
  async adminResolvePin(data, ctx) {
    const pin = String(data.pin || '').trim();
    if (!/^\d{4}$/.test(pin)) throw appError('INVALID_PIN', '請輸入 4 位數 PIN 碼。');
    // 限流：同一管理員短時間內多次錯誤 PIN 即鎖（舊系統無任何限流，4 位 PIN 只有一萬種）
    const ipHash = await sha256Hex(ctx.ip || 'unknown');
    const lockKey = `pin:${ctx.user.id}:${ipHash}`;
    const lock = await qOne(ctx.db, 'SELECT * FROM login_attempts WHERE key = ?', [lockKey]);
    if (lock && lock.locked_until > nowMs()) throw appError('LOCKED', 'PIN 嘗試次數過多，請 15 分鐘後再試。', 429);
    const pinHash = await sha256Hex(pin);
    const records = await qAll(ctx.db, 'SELECT * FROM verification_records WHERE class_id = ? AND pin_hash = ? AND status = ?', [ctx.classId, pinHash, 'Pending']);
    const live = records.filter((r) => r.expires_at >= nowMs());
    if (!live.length) {
      await recordPinFail(ctx.db, lockKey);
      throw appError('INVALID_PIN', '找不到對應的 PIN，或此 PIN 已失效。');
    }
    if (live.length > 1) throw appError('INVALID_PIN', '此 PIN 同時對應多筆憑證，請改用 QR 掃碼或座號查詢。');
    const record = live[0];
    const res = await qRun(ctx.db, "UPDATE verification_records SET status = 'Resolved', resolved_at = ? WHERE id = ? AND status = 'Pending'", [nowMs(), record.id]);
    if (!res.meta?.changes) throw appError('EXPIRED', '此憑證已使用或已失效。');
    await qRun(ctx.db, 'DELETE FROM login_attempts WHERE key = ?', [lockKey]);
    const context = await resolveContext(ctx.db, ctx.classId, record.user_id);
    return { ...context, intent: record.intent || 'pickup' };
  },
  async adminResolveSeat(data, ctx) {
    const student = await resolveUserBySeat(ctx.db, ctx.classId, data.seatNo || data.studentNo);
    const context = await resolveContext(ctx.db, ctx.classId, student.id);
    return { ...context, intent: 'all' };
  },
  async adminConfirmPickup(data, ctx) {
    if (!Array.isArray(data.orderIds)) throw appError('INVALID_INPUT', '訂單清單格式不正確。');
    const orderIds = [...new Set(data.orderIds.map((x) => reqId(x, '訂單 id')))].slice(0, 200);
    if (!orderIds.length) throw appError('INVALID_INPUT', '沒有可取餐的訂單。');
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    let updated = 0;
    for (let i = 0; i < orderIds.length; i += 90) {
      const chunk = orderIds.slice(i, i + 90);
      const r = await qRun(ctx.db, `UPDATE orders SET pickup_status = 'PickedUp', updated_at = ? WHERE id IN (${chunk.map(() => '?').join(',')}) AND user_id = ? AND pickup_status != 'PickedUp' AND is_deleted = 0`, [nowMs(), ...chunk, target.id]);
      updated += r.meta?.changes || 0;
    }
    if (updated) await audit(ctx.db, ctx.classId, ctx.user.id, 'adminConfirmPickup', 'user', target.id, { updated });
    return { ok: true, updated };
  },

  // ---- 投票 ----
  async getVotes(_data, ctx) {
    const weekLabel = nextWeekLabel();
    const limit = await votesPerWeek(ctx.db, ctx.classId);
    const [myVotes, allVotes, stores] = await Promise.all([
      qAll(ctx.db, 'SELECT * FROM votes WHERE class_id = ? AND user_id = ? AND week_label = ?', [ctx.classId, ctx.user.id, weekLabel]),
      qAll(ctx.db, 'SELECT store_id FROM votes WHERE class_id = ? AND week_label = ?', [ctx.classId, weekLabel]),
      qAll(ctx.db, 'SELECT * FROM stores WHERE class_id = ? AND is_deleted = 0 AND is_active = 1 ORDER BY sort_order ASC', [ctx.classId]),
    ]);
    const tally = {};
    for (const v of allVotes) tally[String(v.store_id)] = (tally[String(v.store_id)] || 0) + 1;
    const dates = weekDates(weekLabel);
    return { weekLabel, dates, startDate: dates[0], endDate: dates[6], dateRangeLabel: `${dates[0].slice(5).replace('-', '/')}–${dates[6].slice(5).replace('-', '/')}`, votesPerWeek: limit, myVotes: myVotes.map((v) => String(v.store_id)), tally, stores: stores.map((s) => ({ storeId: s.id, name: s.name, isActive: Boolean(s.is_active) })) };
  },
  async castVote(data, ctx) {
    const weekLabel = nextWeekLabel();
    const limit = await votesPerWeek(ctx.db, ctx.classId);
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ?', [reqId(data.storeId), ctx.classId]);
    if (!store) throw appError('NOT_FOUND', '店家不存在。');
    if (!store.is_active) throw appError('CLOSED', '此店家已停用。');
    // 票數上限以單句條件式寫入保證（先計數後寫入有競態，併發可超額）
    const res = await qRun(ctx.db, `INSERT OR IGNORE INTO votes (id, class_id, user_id, store_id, week_label, created_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM votes WHERE class_id = ? AND user_id = ? AND week_label = ?) < ?`,
      [uuid(), ctx.classId, ctx.user.id, store.id, weekLabel, nowMs(), ctx.classId, ctx.user.id, weekLabel, limit]);
    if (!res.meta?.changes) {
      const dup = await qOne(ctx.db, 'SELECT id FROM votes WHERE class_id = ? AND user_id = ? AND week_label = ? AND store_id = ?', [ctx.classId, ctx.user.id, weekLabel, store.id]);
      if (dup) throw appError('DUPLICATE', '你已投過這家店。');
      throw appError('LIMIT', `每週只能投 ${limit} 票。`);
    }
    return coreActions.getVotes(null, ctx).then((v) => ({ ok: true, myVotes: v.myVotes, tally: v.tally, remaining: Math.max(0, v.votesPerWeek - v.myVotes.length) }));
  },
  async removeVote(data, ctx) {
    const weekLabel = nextWeekLabel();
    await qRun(ctx.db, 'DELETE FROM votes WHERE class_id = ? AND user_id = ? AND store_id = ? AND week_label = ?', [ctx.classId, ctx.user.id, reqId(data.storeId), weekLabel]);
    const v = await coreActions.getVotes(null, ctx);
    return { ok: true, myVotes: v.myVotes, tally: v.tally, remaining: Math.max(0, v.votesPerWeek - v.myVotes.length) };
  },

  // ---- 菜單（管理）----
  async adminCatalog(_data, ctx) {
    const [stores, items] = await Promise.all([
      qAll(ctx.db, 'SELECT id, name, is_active, sort_order FROM stores WHERE class_id = ? AND is_deleted = 0 ORDER BY sort_order ASC', [ctx.classId]),
      qAll(ctx.db, "SELECT mi.id, mi.store_id, mi.name, mi.dish, mi.price_cents, mi.is_active, mi.is_vegetarian, mi.sort_order, mi.options_json FROM menu_items mi JOIN stores st ON st.id = mi.store_id AND st.is_deleted = 0 WHERE mi.class_id = ? AND mi.menu_date = '1970-01-01' AND mi.is_deleted = 0 ORDER BY mi.sort_order ASC, mi.id ASC", [ctx.classId]),
    ]);
    // 精簡 payload：已刪除者查詢已排除，不再逐筆回 isDeleted/menuDate 常數欄位
    return {
      stores: stores.map((s) => ({ storeId: s.id, name: s.name, isActive: Boolean(s.is_active), sortOrder: Number(s.sort_order || 0) })),
      items: items.map((m) => ({ itemId: m.id, storeId: m.store_id, name: m.name, dish: m.dish || '', price: money(m.price_cents), priceCents: Number(m.price_cents || 0), isActive: Boolean(m.is_active), vegetarian: Boolean(m.is_vegetarian), sortOrder: Number(m.sort_order || 0), options: JSON.parse(m.options_json || '[]') })),
    };
  },
  async adminSaveStore(data, ctx) {
    const name = reqStr(data.name, 60);
    if (!name) throw appError('INVALID_INPUT', '請填寫店家名稱。');
    if (data.storeId) {
      const res = await qRun(ctx.db, 'UPDATE stores SET name = ?, updated_at = ? WHERE id = ? AND class_id = ?', [name, nowMs(), reqId(data.storeId), ctx.classId]);
      if (!res.meta?.changes) throw appError('NOT_FOUND', '找不到店家。');
      await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSaveStore', 'store', data.storeId, { name });
      return { ok: true, storeId: data.storeId };
    }
    const dup = await qOne(ctx.db, 'SELECT * FROM stores WHERE class_id = ? AND name = ?', [ctx.classId, name]);
    if (dup && !dup.is_deleted) throw appError('DUPLICATE', '已有同名店家。', 409);
    if (dup) { // 已刪除的同名店家：復活重用，避免撞 UNIQUE
      await qRun(ctx.db, 'UPDATE stores SET is_deleted = 0, is_active = 1, updated_at = ? WHERE id = ?', [nowMs(), dup.id]);
      await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSaveStore', 'store', dup.id, { name, revived: true });
      return { ok: true, storeId: dup.id };
    }
    const id = uuid();
    await qRun(ctx.db, 'INSERT INTO stores (id, class_id, name, sort_order, is_active, is_deleted, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 0, ?, ?)', [id, ctx.classId, name, reqInt(data.sortOrder ?? 0, 0, 10000, '排序'), nowMs(), nowMs()]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSaveStore', 'store', id, { name });
    return { ok: true, storeId: id };
  },
  async adminDeleteStore(data, ctx) {
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ?', [reqId(data.storeId), ctx.classId]);
    if (!store) throw appError('NOT_FOUND', '找不到店家。');
    await qRun(ctx.db, 'UPDATE stores SET is_deleted = 1, is_active = 0, updated_at = ? WHERE id = ?', [nowMs(), store.id]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminDeleteStore', 'store', store.id, { name: store.name });
    return { ok: true };
  },
  async adminSaveMenuItem(data, ctx) {
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.storeId), ctx.classId]);
    if (!store) throw appError('NOT_FOUND', '找不到店家。');
    const name = reqStr(data.name, 80);
    if (!name) throw appError('INVALID_INPUT', '品項名稱不可空白。');
    const priceCents = reqMoney(data.price, { allowZero: true, name: '品項價格' });
    const options = normalizeOptions(data.options);
    const menuDate = isValidDateStr(data.menuDate) ? data.menuDate : '1970-01-01';
    if (data.itemId) {
      const res = await qRun(ctx.db, 'UPDATE menu_items SET name = ?, dish = ?, price_cents = ?, options_json = ?, menu_date = ?, is_vegetarian = ?, updated_at = ? WHERE id = ? AND class_id = ?', [name, reqStr(data.dish || '', 80), priceCents, JSON.stringify(options), menuDate, reqBool(data.vegetarian, false, '素食標記') ? 1 : 0, nowMs(), reqId(data.itemId), ctx.classId]);
      if (!res.meta?.changes) throw appError('NOT_FOUND', '找不到品項。');
      return { ok: true, itemId: data.itemId };
    }
    const id = uuid();
    await qRun(ctx.db, 'INSERT INTO menu_items (id, class_id, store_id, name, dish, price_cents, options_json, menu_date, is_vegetarian, is_active, is_deleted, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)', [id, ctx.classId, store.id, name, reqStr(data.dish || '', 80), priceCents, JSON.stringify(options), menuDate, reqBool(data.vegetarian, false, '素食標記') ? 1 : 0, reqInt(data.sortOrder ?? 0, 0, 10000, '排序'), nowMs(), nowMs()]);
    return { ok: true, itemId: id };
  },
  async adminDeleteMenuItem(data, ctx) {
    const res = await qRun(ctx.db, 'UPDATE menu_items SET is_deleted = 1, is_active = 0, updated_at = ? WHERE id = ? AND class_id = ?', [nowMs(), reqId(data.itemId), ctx.classId]);
    if (!res.meta?.changes) throw appError('NOT_FOUND', '找不到品項。');
    return { ok: true };
  },
  async adminSetItemActive(data, ctx) {
    const res = await qRun(ctx.db, 'UPDATE menu_items SET is_active = ?, updated_at = ? WHERE id = ? AND class_id = ?', [reqBool(data.isActive, true, '啟用狀態') ? 1 : 0, nowMs(), reqId(data.itemId), ctx.classId]);
    if (!res.meta?.changes) throw appError('NOT_FOUND', '找不到品項。');
    return { ok: true };
  },
  async adminBatchSaveMenuItems(data, ctx) {
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.storeId), ctx.classId]);
    if (!store) throw appError('NOT_FOUND', '找不到店家。');
    if (!Array.isArray(data.items)) throw appError('INVALID_INPUT', '品項清單格式不正確。');
    const items = data.items.slice(0, 500);
    const stmts = [];
    for (const it of items) {
      if (!it || typeof it !== 'object' || Array.isArray(it)) throw appError('INVALID_INPUT', '品項清單格式不正確。');
      let name, priceCents, options;
      try {
        name = reqStr(it.name, 80);
        priceCents = reqMoney(it.price, { allowZero: true, name: '品項價格' });
        options = normalizeOptions(it.options);
      } catch { continue; }
      if (!name) continue;
      stmts.push(stmt(ctx.db, 'INSERT INTO menu_items (id, class_id, store_id, name, dish, price_cents, options_json, menu_date, is_vegetarian, is_active, is_deleted, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)',
        [uuid(), ctx.classId, store.id, name, reqStr(it.dish || '', 80), priceCents, JSON.stringify(options), isValidDateStr(it.menuDate) ? it.menuDate : '1970-01-01', it.vegetarian === true ? 1 : 0, reqInt(it.sortOrder ?? 0, 0, 10000, '排序'), nowMs(), nowMs()]));
    }
    if (stmts.length) await ctx.db.batch(stmts);
    return { ok: true, saved: stmts.length };
  },
  async adminBatchAdjustPrice(data, ctx) {
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.storeId), ctx.classId]);
    if (!store) throw appError('NOT_FOUND', '找不到店家。');
    const deltaCents = reqMoney(data.delta, { allowNegative: true, min: -100000, max: 100000, name: '調價金額' });
    const res = await qRun(ctx.db, 'UPDATE menu_items SET price_cents = MAX(0, price_cents + ?), updated_at = ? WHERE store_id = ? AND class_id = ? AND is_deleted = 0', [deltaCents, nowMs(), store.id, ctx.classId]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminBatchAdjustPrice', 'store', store.id, { deltaCents });
    return { ok: true, updated: res.meta?.changes || 0 };
  },
};

async function recordPinFail(db, lockKey) {
  const now = nowMs();
  const row = await qOne(db, `INSERT INTO login_attempts (key, attempts, locked_until, updated_at) VALUES (?, 1, 0, ?)
    ON CONFLICT(key) DO UPDATE SET attempts = attempts + 1, updated_at = excluded.updated_at RETURNING attempts`, [lockKey, now]);
  if (Number(row?.attempts || 1) >= 5) await qRun(db, 'UPDATE login_attempts SET locked_until = ? WHERE key = ?', [now + 15 * 60 * 1000, lockKey]);
}

export async function resolveContext(db, classId, userId) {
  const student = await qOne(db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [userId, classId]);
  if (!student) throw appError('NOT_FOUND', '找不到學生帳號。');
  const today = taipeiDateString();
  // 只查今日＋未結清訂單（原撈全部歷史訂單再 IN 全部場次 id，>100 筆撞 D1 參數上限必爆）
  // 今日訂單（場次驅動）與未結清訂單（partial index 驅動）分開查再合併：
  // 原 OR 單查詢會掃本人全部歷史訂單，三學年資料實測約 4ms 且隨歷史線性成長。
  const [todayRows, unpaidRows, debtAgg] = await Promise.all([
    qAll(db, `SELECT o.*, s.order_date, st.name AS store_name FROM sessions s
      CROSS JOIN orders o ON o.session_id = s.id LEFT JOIN stores st ON st.id = s.store_id
      WHERE s.class_id = ? AND s.order_date = ? AND o.class_id = ? AND o.user_id = ? AND o.is_deleted = 0
      ORDER BY o.created_at DESC LIMIT 200`, [classId, today, classId, userId]),
    qAll(db, `SELECT o.*, s.order_date, st.name AS store_name FROM orders o INDEXED BY idx_orders_unpaid
      JOIN sessions s ON s.id = o.session_id LEFT JOIN stores st ON st.id = s.store_id
      WHERE o.class_id = ? AND o.user_id = ? AND o.is_deleted = 0
      AND o.payment_status IN ('UnpaidCash','PartiallyPaid')
      ORDER BY o.created_at DESC LIMIT 200`, [classId, userId]),
    qOne(db, `SELECT COALESCE(SUM(MAX(0, total_cents - prior_paid_cents)), 0) AS debt FROM orders
      WHERE class_id = ? AND user_id = ? AND is_deleted = 0 AND payment_status IN ('UnpaidCash','PartiallyPaid')`, [classId, userId]),
  ]);
  const rowsById = new Map();
  for (const o of [...todayRows, ...unpaidRows]) if (!rowsById.has(o.id)) rowsById.set(o.id, o);
  const rows = [...rowsById.values()].sort((a, b) => b.created_at - a.created_at).slice(0, 200);
  const todayOrders = [], unpaidOrders = [];
  for (const o of rows) {
    const outstanding = outstandingCents(o);
    const items = orderItems(o);
    const row = {
      orderId: o.id, sessionId: o.session_id, orderDate: o.order_date || '', storeName: o.store_name || '未指定店家',
      itemName: items.map((i) => `${Number(i.quantity) > 1 ? `${Number(i.quantity)}×` : ''}${i.itemName || ''}`).join('、') || '（無餐點）',
      lines: orderLines(o),
      note: o.note || '', totalPrice: money(o.total_cents), paymentStatus: o.payment_status, pickupStatus: o.pickup_status, outstanding: money(outstanding),
    };
    if (o.order_date === today) todayOrders.push(row);
    if (outstanding > 0) unpaidOrders.push(row);
  }
  return {
    student: { id: student.id, name: student.student_name, studentNo: student.student_no, seatNo: student.seat_no },
    walletBalance: money(student.wallet_balance_cents), walletBalanceCents: Math.max(0, Number(student.wallet_balance_cents || 0)),
    totalDebt: money(Number(debtAgg?.debt || 0)), totalDebtCents: Number(debtAgg?.debt || 0),
    unpaidOrderCount: unpaidOrders.length, todayOrders, unpaidOrders,
  };
}
