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
import { appError, uuid, nowMs, taipeiDateString, weekLabelOf, nextWeekLabel, weekDates, cutoffMsForDate, taipeiLocalToMs, weekdayName, reqStr, reqInt, reqId, isValidDateStr } from './lib.js';
import { qOne, qAll, qRun, getClass, getSetting, setSetting, audit, publicUser, publicOrder, orderItems, outstandingCents, stmt } from './db.js';
import { bumpAuthVersion, defaultPasswordCredentials, createPassword } from './auth.js';
import { refundOrder } from './money.js';

function money(c) { return Math.round(Number(c || 0)) / 100; }

async function loadDaySummary(db, classId, date) {
  const sessions = await qAll(db, 'SELECT * FROM sessions WHERE class_id = ? AND order_date = ? AND is_deleted = 0 ORDER BY cutoff_at ASC', [classId, date]);
  const sids = sessions.map((s) => s.id);
  const orders = sids.length ? await qAll(db, `SELECT * FROM orders WHERE session_id IN (${sids.map(() => '?').join(',')}) AND is_deleted = 0`, sids) : [];
  const users = await qAll(db, 'SELECT id, seat_no, student_no, student_name FROM users WHERE class_id = ?', [classId]);
  const userById = new Map(users.map((u) => [u.id, u]));
  const stores = await qAll(db, 'SELECT * FROM stores WHERE class_id = ?', [classId]);
  const storeById = new Map(stores.map((s) => [s.id, s]));
  let totalCents = 0, paidCents = 0, orderCount = 0, pickedUp = 0;
  const byStore = new Map();
  const detail = orders.map((o) => {
    const s = sessions.find((x) => x.id === o.session_id);
    const u = userById.get(o.user_id);
    totalCents += Number(o.total_cents || 0); paidCents += Number(o.prior_paid_cents || 0); orderCount++;
    if (o.pickup_status === 'PickedUp') pickedUp++;
    const key = s?.store_id || '';
    const e = byStore.get(key) || { storeName: storeById.get(key)?.name || '未命名', totalCents: 0, count: 0 };
    e.totalCents += Number(o.total_cents || 0); e.count++; byStore.set(key, e);
    return { orderId: o.id, sessionId: o.session_id, seatNo: u?.seat_no || '', studentName: u?.student_name || '已刪除帳號', itemName: orderItems(o).map((i) => `${Number(i.quantity) > 1 ? `${Number(i.quantity)}×` : ''}${i.itemName || ''}`).join('、'), totalPrice: money(o.total_cents), paymentStatus: o.payment_status, pickupStatus: o.pickup_status };
  });
  return {
    date, sessions: sessions.map((s) => ({ sessionId: s.id, storeName: storeById.get(s.store_id)?.name || '', orderDate: s.order_date, cutoffTime: s.cutoff_iso, isOpen: Boolean(s.is_open), isTreat: Boolean(s.is_treat) })),
    totalOrders: orderCount, totalAmount: money(totalCents), paidAmount: money(paidCents), outstandingAmount: money(totalCents - paidCents), pickedUp,
    byStore: [...byStore.values()].map((e) => ({ ...e, totalAmount: money(e.totalCents) })),
    orders: detail,
  };
}

export const adminActions = {
  // ---- 場次排程 ----
  async adminSaveSession(data, ctx) {
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.storeId), ctx.classId]);
    if (!store) throw appError('NOT_FOUND', '店家不存在。');
    const orderDate = reqStr(data.orderDate, 10);
    if (!isValidDateStr(orderDate)) throw appError('INVALID_INPUT', '請選擇訂餐日期。');
    const cutoffMs = cutoffMsForDate(orderDate, data.cutoffTime);
    if (!cutoffMs) throw appError('INVALID_INPUT', '請選擇截止時間（HH:mm）。');
    const isTreat = data.isTreat === true;
    let treatCapCents = 0;
    if (isTreat) { treatCapCents = Math.round(Number(data.treatCap) * 100); if (!Number.isFinite(treatCapCents) || treatCapCents <= 0 || treatCapCents > 10000000) throw appError('INVALID_INPUT', '請輸入正確的請客金額上限。'); }
    const weekLabel = weekLabelOf(orderDate);
    if (data.sessionId) {
      const existing = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ?', [reqId(data.sessionId), ctx.classId]);
      if (!existing) throw appError('NOT_FOUND', '場次不存在。');
      await qRun(ctx.db, 'UPDATE sessions SET store_id = ?, order_date = ?, cutoff_at = ?, cutoff_iso = ?, week_label = ?, is_treat = ?, treat_cap_cents = ?, updated_at = ? WHERE id = ?', [store.id, orderDate, cutoffMs, new Date(cutoffMs).toISOString(), weekLabel, isTreat ? 1 : 0, treatCapCents, nowMs(), existing.id]);
      await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSaveSession', 'session', existing.id, { orderDate });
      return { ok: true, sessionId: existing.id };
    }
    const weekOpen = await qOne(ctx.db, 'SELECT COUNT(*) AS c FROM sessions WHERE class_id = ? AND week_label = ? AND is_open = 1 AND is_deleted = 0', [ctx.classId, weekLabel]);
    const autoOpen = Number(weekOpen?.c || 0) > 0;
    const id = uuid();
    await qRun(ctx.db, 'INSERT INTO sessions (id, class_id, store_id, order_date, cutoff_at, cutoff_iso, week_label, is_open, is_treat, treat_cap_cents, treat_used_cents, start_notice_sent, cutoff_reminder_sent, is_deleted, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, ?, ?)',
      [id, ctx.classId, store.id, orderDate, cutoffMs, new Date(cutoffMs).toISOString(), weekLabel, autoOpen ? 1 : 0, isTreat ? 1 : 0, treatCapCents, autoOpen ? 1 : 0, nowMs(), nowMs()]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSaveSession', 'session', id, { orderDate, autoOpen });
    return { ok: true, sessionId: id, autoOpen };
  },
  async adminSetWeekCutoff(data, ctx) {
    const weekLabel = reqStr(data.weekLabel, 12);
    if (!/^\d{4}-W\d{1,2}$/.test(weekLabel)) throw appError('INVALID_INPUT', '週別格式不正確。');
    // 修正舊系統 bug（後端審計 C6）：舊版把「同一個絕對時間戳」套到整週場次，
    // 週一 10:00 的截止會讓週日場次在週一就截止。新版改為「每天同一時分」分別計算。
    const hm = String(data.cutoffTime || '').trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!hm) throw appError('INVALID_INPUT', '請輸入截止時間（HH:mm）。');
    const hhmm = `${String(Number(hm[1])).padStart(2, '0')}:${hm[2]}`;
    const sessions = await qAll(ctx.db, 'SELECT id, order_date FROM sessions WHERE class_id = ? AND week_label = ? AND is_deleted = 0', [ctx.classId, weekLabel]);
    let updated = 0;
    for (const sess of sessions) {
      const ms = taipeiLocalToMs(sess.order_date, hhmm);
      const res = await qRun(ctx.db, 'UPDATE sessions SET cutoff_at = ?, cutoff_iso = ?, cutoff_reminder_sent = 0, updated_at = ? WHERE id = ?', [ms, new Date(ms).toISOString(), nowMs(), sess.id]);
      updated += res.meta?.changes || 0;
    }
    return { ok: true, updated };
  },
  async adminUpdateSessionCutoff(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ?', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '場次不存在。');
    const cutoffMs = cutoffMsForDate(session.order_date, data.cutoffTime);
    if (!cutoffMs) throw appError('INVALID_INPUT', '請選擇截止時間（HH:mm）。');
    if (cutoffMs <= nowMs()) throw appError('INVALID_INPUT', '截止時間不可設為過去。');
    await qRun(ctx.db, 'UPDATE sessions SET cutoff_at = ?, cutoff_iso = ?, cutoff_reminder_sent = 0, updated_at = ? WHERE id = ?', [cutoffMs, new Date(cutoffMs).toISOString(), nowMs(), session.id]);
    return { ok: true };
  },
  async adminUpdateSessionDate(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ?', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '場次不存在。');
    const newDate = reqStr(data.orderDate, 10);
    if (!isValidDateStr(newDate)) throw appError('INVALID_INPUT', '請選擇訂餐日期。');
    const prev = new Date(Number(session.cutoff_at));
    const hh = String((prev.getUTCHours() + 8) % 24).padStart(2, '0');
    const mm = String(prev.getUTCMinutes()).padStart(2, '0');
    const newCutoff = taipeiLocalToMs(newDate, `${hh}:${mm}`);
    if (newCutoff <= nowMs()) throw appError('INVALID_INPUT', '搬移後的截止時間已過，請選未來的日期。');
    await qRun(ctx.db, 'UPDATE sessions SET order_date = ?, week_label = ?, cutoff_at = ?, cutoff_iso = ?, cutoff_reminder_sent = 0, updated_at = ? WHERE id = ?', [newDate, weekLabelOf(newDate), newCutoff, new Date(newCutoff).toISOString(), nowMs(), session.id]);
    return { ok: true, orderDate: newDate };
  },
  async adminCloseSession(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ?', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '場次不存在。');
    await qRun(ctx.db, 'UPDATE sessions SET is_open = 0, closed_at = ?, updated_at = ? WHERE id = ?', [nowMs(), nowMs(), session.id]);
    return { ok: true };
  },
  async adminDeleteSession(data, ctx) {
    const session = await qOne(ctx.db, 'SELECT * FROM sessions WHERE id = ? AND class_id = ?', [reqId(data.sessionId), ctx.classId]);
    if (!session) throw appError('NOT_FOUND', '場次不存在。');
    const orders = await qAll(ctx.db, 'SELECT * FROM orders WHERE session_id = ? AND is_deleted = 0', [session.id]);
    let refundedCount = 0, refundedTotalCents = 0;
    for (const o of orders) {
      const r = await refundOrder(ctx.db, { classId: ctx.classId, userId: o.user_id, orderId: o.id, note: '場次取消退款' });
      refundedCount++; refundedTotalCents += r.refundedCents;
    }
    await qRun(ctx.db, 'UPDATE sessions SET is_deleted = 1, is_open = 0, treat_used_cents = 0, updated_at = ? WHERE id = ?', [nowMs(), session.id]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminDeleteSession', 'session', session.id, { refundedCount, refundedTotalCents });
    return { ok: true, refundedCount, refundedTotal: money(refundedTotalCents) };
  },
  async adminPublishWeek(data, ctx) {
    const weekLabel = reqStr(data.weekLabel, 12);
    if (!/^\d{4}-W\d{1,2}$/.test(weekLabel)) throw appError('INVALID_INPUT', '週別格式不正確。');
    const drafts = await qAll(ctx.db, 'SELECT * FROM sessions WHERE class_id = ? AND week_label = ? AND is_deleted = 0 AND is_open = 0', [ctx.classId, weekLabel]);
    for (const s of drafts) await qRun(ctx.db, 'UPDATE sessions SET is_open = 1, start_notice_sent = 1, cutoff_reminder_sent = 0, updated_at = ? WHERE id = ?', [nowMs(), s.id]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminPublishWeek', 'week', weekLabel, { published: drafts.length });
    return { ok: true, published: drafts.length };
  },
  async adminSetHoliday(data, ctx) {
    const date = reqStr(data.date, 10);
    if (!isValidDateStr(date)) throw appError('INVALID_INPUT', '日期格式不正確。');
    const note = reqStr(data.note, 60);
    await qRun(ctx.db, `INSERT INTO holidays (id, class_id, holiday_date, note, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(class_id, holiday_date) DO UPDATE SET note = excluded.note`, [uuid(), ctx.classId, date, note, nowMs()]);
    return { ok: true };
  },
  async adminRemoveHoliday(data, ctx) {
    const date = reqStr(data.date, 10);
    if (!isValidDateStr(date)) throw appError('INVALID_INPUT', '日期格式不正確。');
    await qRun(ctx.db, 'DELETE FROM holidays WHERE class_id = ? AND holiday_date = ?', [ctx.classId, date]);
    return { ok: true };
  },
  async adminGetWeekSchedule(data, ctx) {
    const weekLabel = reqStr(data.weekLabel || nextWeekLabel(), 12);
    const [sessions, stores, holidays, recurring] = await Promise.all([
      qAll(ctx.db, 'SELECT * FROM sessions WHERE class_id = ? AND week_label = ? AND is_deleted = 0 ORDER BY order_date ASC, cutoff_at ASC', [ctx.classId, weekLabel]),
      qAll(ctx.db, 'SELECT * FROM stores WHERE class_id = ? ORDER BY sort_order ASC', [ctx.classId]),
      qAll(ctx.db, 'SELECT holiday_date FROM holidays WHERE class_id = ?', [ctx.classId]),
      qAll(ctx.db, 'SELECT * FROM recurring_menu WHERE class_id = ? AND is_active = 1', [ctx.classId]),
    ]);
    const storeById = new Map(stores.map((s) => [s.id, s]));
    return {
      weekLabel,
      stores: stores.map((s) => ({ storeId: s.id, name: s.name, isActive: Boolean(s.is_active) })),
      holidayDates: holidays.map((h) => h.holiday_date),
      recurring: recurring.map((r) => ({ storeId: r.store_id, storeName: storeById.get(r.store_id)?.name || '未命名店家', cutoffTime: r.cutoff_time })),
      sessions: sessions.map((s) => ({ sessionId: s.id, storeId: s.store_id, storeName: storeById.get(s.store_id)?.name || '未命名店家', orderDate: s.order_date, weekday: weekdayName(s.order_date), monthDay: `${Number(s.order_date.slice(5, 7))}/${Number(s.order_date.slice(8, 10))}`, cutoffTime: s.cutoff_iso, isOpen: Boolean(s.is_open), isTreat: Boolean(s.is_treat), treatCap: money(s.treat_cap_cents), treatUsed: money(s.treat_used_cents) })),
    };
  },
  async adminSaveRecurring(data, ctx) {
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.storeId), ctx.classId]);
    if (!store) throw appError('NOT_FOUND', '店家不存在。');
    const enabled = data.enabled !== false;
    if (enabled) {
      const cutoffTime = reqStr(data.cutoffTime, 5);
      if (!/^\d{2}:\d{2}$/.test(cutoffTime)) throw appError('INVALID_INPUT', '請選擇每天截止時間。');
      await qRun(ctx.db, `INSERT INTO recurring_menu (id, class_id, store_id, cutoff_time, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?) ON CONFLICT(class_id, store_id) DO UPDATE SET cutoff_time = excluded.cutoff_time, is_active = 1, updated_at = excluded.updated_at`, [uuid(), ctx.classId, store.id, cutoffTime, nowMs(), nowMs()]);
      // 展開未來 14 天場次（放假除外、已有場次不重複）
      const holidays = await qAll(ctx.db, 'SELECT holiday_date FROM holidays WHERE class_id = ?', [ctx.classId]);
      const holidaySet = new Set(holidays.map((h) => h.holiday_date));
      const today = taipeiDateString();
      let created = 0;
      for (let i = 0; i < 14; i++) {
        const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + i);
        const dateStr = d.toISOString().slice(0, 10);
        if (holidaySet.has(dateStr)) continue;
        const exists = await qOne(ctx.db, 'SELECT id FROM sessions WHERE class_id = ? AND store_id = ? AND order_date = ? AND is_deleted = 0', [ctx.classId, store.id, dateStr]);
        if (exists) continue;
        const cutoffMs = taipeiLocalToMs(dateStr, cutoffTime);
        await qRun(ctx.db, 'INSERT INTO sessions (id, class_id, store_id, order_date, cutoff_at, cutoff_iso, week_label, is_open, is_treat, treat_cap_cents, treat_used_cents, start_notice_sent, cutoff_reminder_sent, is_deleted, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 0, 1, 0, 0, ?, ?)',
          [uuid(), ctx.classId, store.id, dateStr, cutoffMs, new Date(cutoffMs).toISOString(), weekLabelOf(dateStr), nowMs(), nowMs()]);
        created++;
      }
      return { ok: true, created };
    }
    await qRun(ctx.db, 'UPDATE recurring_menu SET is_active = 0, updated_at = ? WHERE class_id = ? AND store_id = ?', [nowMs(), ctx.classId, store.id]);
    return { ok: true };
  },
  async adminClearRecurring(_data, ctx) {
    const recurring = await qAll(ctx.db, 'SELECT * FROM recurring_menu WHERE class_id = ? AND is_active = 1', [ctx.classId]);
    if (!recurring.length) throw appError('INVALID_INPUT', '目前沒有啟用中的固定店家。');
    const storeIds = [...new Set(recurring.map((r) => r.store_id))];
    const today = taipeiDateString();
    const sessions = await qAll(ctx.db, `SELECT * FROM sessions WHERE store_id IN (${storeIds.map(() => '?').join(',')}) AND class_id = ? AND is_deleted = 0 AND order_date >= ?`, [...storeIds, ctx.classId, today]);
    let deletedSessions = 0, refundedOrders = 0;
    for (const s of sessions) {
      const orders = await qAll(ctx.db, 'SELECT * FROM orders WHERE session_id = ? AND is_deleted = 0', [s.id]);
      for (const o of orders) { await refundOrder(ctx.db, { classId: ctx.classId, userId: o.user_id, orderId: o.id, note: '場次取消退款' }); refundedOrders++; }
      await qRun(ctx.db, 'UPDATE sessions SET is_deleted = 1, is_open = 0, updated_at = ? WHERE id = ?', [nowMs(), s.id]);
      deletedSessions++;
    }
    for (const r of recurring) await qRun(ctx.db, 'UPDATE recurring_menu SET is_active = 0, updated_at = ? WHERE id = ?', [nowMs(), r.id]);
    return { ok: true, clearedRecurring: recurring.length, deletedSessions, refundedOrders };
  },

  // ---- 總覽 / 帳號 / 設定 ----
  async adminGetDashboard(data, ctx) {
    const date = isValidDateStr(data.date) ? data.date : taipeiDateString();
    const summary = await loadDaySummary(ctx.db, ctx.classId, date);
    const unpaid = await qAll(ctx.db, "SELECT user_id, total_cents, prior_paid_cents FROM orders WHERE class_id = ? AND is_deleted = 0 AND payment_status IN ('UnpaidCash','PartiallyPaid')", [ctx.classId]);
    const debtorIds = [...new Set(unpaid.map((o) => o.user_id).filter(Boolean))];
    const debtors = debtorIds.length ? await qAll(ctx.db, `SELECT * FROM users WHERE id IN (${debtorIds.map(() => '?').join(',')})`, debtorIds) : [];
    const debtorById = new Map(debtors.map((u) => [u.id, u]));
    const debtMap = new Map();
    for (const o of unpaid) {
      const out = Math.max(0, Number(o.total_cents) - Number(o.prior_paid_cents));
      if (out <= 0) continue;
      const u = debtorById.get(o.user_id);
      const e = debtMap.get(o.user_id) || { userId: o.user_id, seatNo: u?.seat_no || '', studentNo: u?.student_no || '', studentName: u?.student_name || '已刪除帳號', debt: 0, orderCount: 0 };
      e.debt = Math.round((e.debt + out / 100) * 100) / 100; e.orderCount++; debtMap.set(o.user_id, e);
    }
    return { ...summary, unpaidDebtors: [...debtMap.values()].sort((a, b) => String(a.seatNo).localeCompare(String(b.seatNo))) };
  },
  async adminGetDaySummary(data, ctx) {
    const date = isValidDateStr(data.date) ? data.date : taipeiDateString();
    return loadDaySummary(ctx.db, ctx.classId, date);
  },
  async adminGetActivityLog(data, ctx) {
    const limit = Math.min(100, Math.max(1, Number(data.limit || 50)));
    const rows = await qAll(ctx.db, 'SELECT * FROM audit_log WHERE class_id = ? ORDER BY created_at DESC LIMIT ?', [ctx.classId, limit]);
    return { logs: rows.map((r) => ({ id: r.id, actorId: r.actor_id, action: r.action, targetType: r.target_type, targetId: r.target_id, detail: JSON.parse(r.detail_json || '{}'), createdAt: r.created_at })) };
  },
  async adminListUsers(_data, ctx) {
    const users = await qAll(ctx.db, 'SELECT * FROM users WHERE class_id = ? ORDER BY seat_no ASC', [ctx.classId]);
    return { adminCount: users.filter((u) => u.role === 'Admin' && !u.is_disabled).length, users: users.map(publicUser) };
  },
  async adminCreateUser(data, ctx) {
    const studentNo = reqStr(data.studentNo, 30);
    const seatNo = reqStr(data.seatNo || studentNo, 30);
    const studentName = reqStr(data.studentName, 24);
    const role = data.role === 'Admin' ? 'Admin' : data.role === 'Teacher' ? 'Teacher' : 'Student';
    if (!/^\d{1,30}$/.test(studentNo)) throw appError('INVALID_INPUT', '座號/學號格式不正確。');
    if (!studentName) throw appError('INVALID_INPUT', '請填寫姓名。');
    const password = String(data.password || '');
    if (!password || password.length < 8) throw appError('WEAK_PASSWORD', '初始密碼至少須為 8 個字元。');
    const dup = await qOne(ctx.db, 'SELECT id FROM users WHERE class_id = ? AND student_no = ?', [ctx.classId, studentNo]);
    if (dup) throw appError('DUPLICATE', '此座號／學號已存在。');
    const id = uuid();
    const { salt, hash } = await createPassword(password);
    await qRun(ctx.db, 'INSERT INTO users (id, class_id, student_no, seat_no, student_name, email, password_hash, salt, role, wallet_balance_cents, is_disabled, must_change_password, duty_exempt, auth_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?)',
      [id, ctx.classId, studentNo, seatNo, studentName, reqStr(data.email || '', 100), hash, salt, role, nowMs(), nowMs()]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminCreateUser', 'user', id, { studentNo, role });
    const fresh = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ?', [id]);
    return { ok: true, user: publicUser(fresh) };
  },
  async adminSetUserDisabled(data, ctx) {
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    if (target.id === ctx.user.id) throw appError('FORBIDDEN', '不能停用自己的帳號。');
    await qRun(ctx.db, 'UPDATE users SET is_disabled = ?, updated_at = ? WHERE id = ?', [data.disabled ? 1 : 0, nowMs(), target.id]);
    if (data.disabled) await bumpAuthVersion(ctx.db, target.id);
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
    const role = data.role === 'Admin' ? 'Admin' : data.role === 'Teacher' ? 'Teacher' : 'Student';
    if (target.role === 'Admin' && role !== 'Admin') {
      const admins = await qOne(ctx.db, "SELECT COUNT(*) AS c FROM users WHERE class_id = ? AND role = 'Admin' AND is_disabled = 0", [ctx.classId]);
      if (Number(admins?.c || 0) <= 1) throw appError('FORBIDDEN', '至少需保留一位管理員。');
    }
    await qRun(ctx.db, 'UPDATE users SET role = ?, updated_at = ? WHERE id = ?', [role, nowMs(), target.id]);
    await bumpAuthVersion(ctx.db, target.id);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSetRole', 'user', target.id, { role });
    return { ok: true };
  },
  async adminGetSettings(_data, ctx) {
    const classRow = await getClass(ctx.db, ctx.classId);
    const announcement = await getSetting(ctx.db, ctx.classId, 'announcement', '');
    const aiGemini = await getSetting(ctx.db, ctx.classId, 'ai_gemini_key', '');
    const aiOpenai = await getSetting(ctx.db, ctx.classId, 'ai_openai_key', '');
    const aiModel = await getSetting(ctx.db, ctx.classId, 'ai_gemini_model', '');
    return {
      pureBalanceMode: Boolean(classRow.pure_balance_mode), overdueRemindHours: Number(classRow.overdue_remind_hours || 24),
      votesPerWeek: Number(classRow.votes_per_week || 3), settlementCutoff: classRow.settlement_cutoff || '15:00',
      announcement, aiGeminiConfigured: Boolean(aiGemini || ctx.env.GEMINI_API_KEY), aiOpenaiConfigured: Boolean(aiOpenai || ctx.env.OPENAI_API_KEY),
      aiModel, className: classRow.name,
    };
  },
  async adminSaveSettings(data, ctx) {
    // 只更新有傳的欄位（舊 FRC 專案曾因全量覆寫把設定清空；此處絕不以空值覆寫未傳欄位）
    if (data.pureBalanceMode !== undefined) await qRun(ctx.db, 'UPDATE classes SET pure_balance_mode = ?, updated_at = ? WHERE class_id = ?', [data.pureBalanceMode ? 1 : 0, nowMs(), ctx.classId]);
    if (data.overdueRemindHours !== undefined) await qRun(ctx.db, 'UPDATE classes SET overdue_remind_hours = ?, updated_at = ? WHERE class_id = ?', [reqInt(data.overdueRemindHours, 1, 720, '催繳間隔'), nowMs(), ctx.classId]);
    if (data.className !== undefined) { const n = reqStr(data.className, 40); if (n) await qRun(ctx.db, 'UPDATE classes SET name = ?, updated_at = ? WHERE class_id = ?', [n, nowMs(), ctx.classId]); }
    if (data.announcement !== undefined) await setSetting(ctx.db, ctx.classId, 'announcement', reqStr(data.announcement, 500));
    if (data.votesPerWeek !== undefined) await qRun(ctx.db, 'UPDATE classes SET votes_per_week = ?, updated_at = ? WHERE class_id = ?', [reqInt(data.votesPerWeek, 0, 10, '每週投票上限'), nowMs(), ctx.classId]);
    if (data.settlementCutoff !== undefined) { const t = reqStr(data.settlementCutoff, 5); if (!/^\d{1,2}:\d{2}$/.test(t)) throw appError('INVALID_INPUT', '結帳截止時間格式不正確（HH:mm）。'); await qRun(ctx.db, 'UPDATE classes SET settlement_cutoff = ?, updated_at = ? WHERE class_id = ?', [t, nowMs(), ctx.classId]); }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminSaveSettings', 'class', ctx.classId, {});
    return { ok: true };
  },
  async adminGetOverdueList(_data, ctx) {
    const unpaid = await qAll(ctx.db, "SELECT * FROM orders WHERE class_id = ? AND is_deleted = 0 AND payment_status IN ('UnpaidCash','PartiallyPaid')", [ctx.classId]);
    const sessions = await qAll(ctx.db, 'SELECT * FROM sessions WHERE class_id = ?', [ctx.classId]);
    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const users = await qAll(ctx.db, 'SELECT * FROM users WHERE class_id = ?', [ctx.classId]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const map = new Map();
    const cutoffThreshold = nowMs() - 24 * 3600 * 1000;
    for (const o of unpaid) {
      const s = sessionById.get(o.session_id);
      if (!s || Number(s.cutoff_at) > cutoffThreshold) continue;
      const out = outstandingCents(o);
      if (out <= 0) continue;
      const u = userById.get(o.user_id);
      const e = map.get(o.user_id) || { userId: o.user_id, seatNo: u?.seat_no || '', studentName: u?.student_name || '已刪除帳號', debt: 0, orderCount: 0 };
      e.debt = Math.round((e.debt + out / 100) * 100) / 100; e.orderCount++; map.set(o.user_id, e);
    }
    return { overdue: [...map.values()].sort((a, b) => String(a.seatNo).localeCompare(String(b.seatNo))) };
  },
  async adminGetTreatSessions(_data, ctx) {
    const rows = await qAll(ctx.db, 'SELECT * FROM sessions WHERE class_id = ? AND is_treat = 1 AND is_deleted = 0 ORDER BY order_date DESC LIMIT 50', [ctx.classId]);
    return { sessions: rows.map((s) => ({ sessionId: s.id, orderDate: s.order_date, treatCap: money(s.treat_cap_cents), treatUsed: money(s.treat_used_cents) })) };
  },
  async adminResetAllData(data, ctx) {
    if (data.confirm !== 'RESET-ALL') throw appError('INVALID_INPUT', '請傳入 confirm=RESET-ALL 以確認清除全部資料。');
    const tables = ['orders', 'transactions', 'verification_records', 'votes', 'sessions', 'holidays', 'menu_items', 'recurring_menu', 'stores', 'calendar_events', 'calendar_event_logs', 'custom_debts', 'leave_requests', 'menu_recommendations', 'duty_assignments', 'push_subscriptions', 'auth_tokens', 'audit_log'];
    for (const t of tables) await qRun(ctx.db, `DELETE FROM ${t} WHERE class_id = ?`, [ctx.classId]);
    await qRun(ctx.db, 'UPDATE users SET wallet_balance_cents = 0, updated_at = ? WHERE class_id = ?', [nowMs(), ctx.classId]);
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminResetAllData', 'class', ctx.classId, {});
    return { ok: true };
  },
  async adminSetDutyExempt(data, ctx) {
    const target = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.userId), ctx.classId]);
    if (!target) throw appError('NOT_FOUND', '找不到使用者。');
    await qRun(ctx.db, 'UPDATE users SET duty_exempt = ?, updated_at = ? WHERE id = ?', [data.dutyExempt ? 1 : 0, nowMs(), target.id]);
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
    const tables = ['classes', 'users', 'stores', 'menu_items', 'sessions', 'orders', 'transactions', 'verification_records', 'votes', 'holidays', 'recurring_menu', 'app_settings', 'calendar_events', 'calendar_event_logs', 'custom_debts', 'leave_requests', 'menu_recommendations', 'duty_assignments', 'changelog'];
    const dump = { exportedAt: new Date().toISOString(), classId: ctx.classId, tables: {} };
    for (const t of tables) {
      const rows = [];
      let offset = 0;
      for (;;) {
        const page = await qAll(ctx.db, `SELECT * FROM ${t} WHERE class_id = ? LIMIT 500 OFFSET ?`, [ctx.classId, offset]);
        rows.push(...page);
        if (page.length < 500) break;
        offset += 500;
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
    // v1 不提供「一鍵還原覆寫」：還原必須走離線遷移工具（tools/migration/import-supabase.mjs）
    // 做驗證與對帳後再匯入，避免舊系統「備份檔直接寫回」造成覆蓋正式資料的風險。
    throw appError('NOT_SUPPORTED', '還原請使用離線遷移工具（tools/migration/import-supabase.mjs）先驗證再匯入，不支援線上直接覆寫。', 501);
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
    await qRun(ctx.db, 'DELETE FROM changelog WHERE id = ? AND class_id = ?', [reqId(data.id), ctx.classId]);
    return { ok: true };
  },
  // ---- 每日菜單（menu_items 以 menu_date 區分；舊系統另有每日菜單頁）----
  async adminGetDailyMenus(data, ctx) {
    const month = reqStr(data.month || taipeiDateString().slice(0, 7), 7);
    if (!/^\d{4}-\d{2}$/.test(month)) throw appError('INVALID_INPUT', '月份格式不正確。');
    const rows = await qAll(ctx.db, "SELECT * FROM menu_items WHERE class_id = ? AND menu_date LIKE ? AND menu_date != '1970-01-01' AND is_deleted = 0 ORDER BY menu_date ASC, sort_order ASC", [ctx.classId, month + '%']);
    return { month, items: rows.map((m) => ({ itemId: m.id, storeId: m.store_id, name: m.name, dish: m.dish || '', price: money(m.price_cents), menuDate: m.menu_date, options: JSON.parse(m.options_json || '[]') })) };
  },
  async adminDeleteDailyMenu(data, ctx) {
    const date = reqStr(data.date, 10);
    if (!isValidDateStr(date)) throw appError('INVALID_INPUT', '日期格式不正確。');
    await qRun(ctx.db, "UPDATE menu_items SET is_deleted = 1, updated_at = ? WHERE class_id = ? AND menu_date = ?", [nowMs(), ctx.classId, date]);
    return { ok: true };
  },
  async adminDeleteDailyMenuItem(data, ctx) {
    await qRun(ctx.db, 'UPDATE menu_items SET is_deleted = 1, updated_at = ? WHERE id = ? AND class_id = ?', [nowMs(), reqId(data.itemId), ctx.classId]);
    return { ok: true };
  },
  async adminClearDailyMenus(data, ctx) {
    const month = reqStr(data.month || taipeiDateString().slice(0, 7), 7);
    if (!/^\d{4}-\d{2}$/.test(month)) throw appError('INVALID_INPUT', '月份格式不正確。');
    const sessions = await qAll(ctx.db, 'SELECT * FROM sessions WHERE class_id = ? AND order_date LIKE ? AND is_deleted = 0', [ctx.classId, month + '%']);
    let deletedItems = 0, deletedSessions = 0, refundedOrders = 0;
    const r1 = await qRun(ctx.db, "UPDATE menu_items SET is_deleted = 1, updated_at = ? WHERE class_id = ? AND menu_date LIKE ? AND menu_date != '1970-01-01'", [nowMs(), ctx.classId, month + '%']);
    deletedItems = r1.meta?.changes || 0;
    for (const s of sessions) {
      const orders = await qAll(ctx.db, 'SELECT * FROM orders WHERE session_id = ? AND is_deleted = 0', [s.id]);
      for (const o of orders) { await refundOrder(ctx.db, { classId: ctx.classId, userId: o.user_id, orderId: o.id, note: '每日菜單清除退款' }); refundedOrders++; }
      await qRun(ctx.db, 'UPDATE sessions SET is_deleted = 1, is_open = 0, updated_at = ? WHERE id = ?', [nowMs(), s.id]);
      deletedSessions++;
    }
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminClearDailyMenus', 'month', month, { deletedItems, deletedSessions, refundedOrders });
    return { ok: true, deletedItems, deletedSessions, refundedOrders };
  },
  async adminImportMonthlyMenu(data, ctx) {
    // 接受 AI 辨識後的 entries（前端預覽確認後才寫入），不是直接寫原始 AI 輸出
    const store = await qOne(ctx.db, 'SELECT * FROM stores WHERE id = ? AND class_id = ? AND is_deleted = 0', [reqId(data.storeId), ctx.classId]);
    if (!store) throw appError('NOT_FOUND', '找不到店家。');
    const entries = Array.isArray(data.entries) ? data.entries : [];
    let saved = 0;
    const stmts = [];
    for (const e of entries.slice(0, 200)) {
      if (!isValidDateStr(e.date)) continue;
      for (const it of (e.items || []).slice(0, 100)) {
        const name = String(it.name || '').trim();
        const priceCents = Math.round(Number(it.price) * 100);
        if (!name || !Number.isFinite(priceCents) || priceCents < 0) continue;
        stmts.push(stmt(ctx.db, 'INSERT INTO menu_items (id, class_id, store_id, name, dish, price_cents, options_json, menu_date, is_vegetarian, is_active, is_deleted, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)',
          [uuid(), ctx.classId, store.id, name, String(it.dish || ''), priceCents, JSON.stringify(Array.isArray(it.options) ? it.options : []), e.date, it.vegetarian ? 1 : 0, Number(it.sortOrder || 0), nowMs(), nowMs()]));
        saved++;
      }
    }
    if (stmts.length) await ctx.db.batch(stmts);
    return { ok: true, saved };
  },
  async adminImportVendorMenu(data, ctx) {
    // 同 adminImportMonthlyMenu，但以「一般菜單（1970-01-01）」寫入
    return adminActions.adminBatchSaveMenuItems({ ...data, items: (data.items || []).map((i) => ({ ...i, menuDate: '1970-01-01' })) }, ctx);
  },
};
