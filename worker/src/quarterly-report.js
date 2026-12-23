// 季回顧（2026-12-23 使用者指示，含同日修正）：年度回顧於 2026-12-31 過完後退場。
// 季回顧窗口制：當季最後一個月 25 號公布、數據結算至 24 號（含）、月底結束消失
// （例 1-3 月季：3/25-3/31 顯示，數據至 3/24）。非窗口期間後端不回季回顧。
// 季回顧自 2027 Q1（2027-03-25）才開始；2026 Q4 不公布（12/25-12/31 只看年度）。
// 動態計算現有 orders，不用快照表。季度以 sessions.order_date 月份判定。
// 不含取餐率、取消次數（使用者指定移除）。
//
// 飯錢遲交排名口徑（使用者明確要求公開座號+姓名，覆蓋先前不公開欠費排名的決定）：
// - 遲交訂單：該季未刪除訂單中，訂餐日當天結束（Asia/Taipei 24:00）前未付清者。
//   付清時間判定：transactions 對該 order 的「付款類」交易最後一筆時間
//   （Cash 部分繳費/儲值抵欠款、Wallet 現金結清錢包抵扣；排除下單時寫入的
//   Cash「現金未繳」未繳標記、Refund、Treat、TopUp）。
//   查不到付款交易但狀態已付清（純現金結清不寫交易）→ 用 orders.updated_at。
//   仍未付清 → 遲交天數算到 min(季末, 今天)。
// - 三面向：欠費次數（遲交訂單筆數）、欠費時間（每筆遲交天數加總，
//   天數 = 付清日 - 訂餐日，未付清以季末/今天為終點）、
//   欠費金額（遲交訂單的「未付金額」加總：仍未付者計目前未付額，
//   已付清但曾遲交者計付清前未付額以總額-請客折抵近似，見文件註明）。
// - 綜合評分：三面向各算全班百分位（0-100，值越大百分位越高，
//   百分位 = (小於自己人數 + 0.5*等於自己人數)/全班人數*100），平均為綜合分。
//
// 補單排名口徑：補單 = 管理員透過 adminEditOrder 為學生「新增」的訂單。
// - 2026-12-23 起 audit detail 帶 created:true/false，可精確區分新建 vs 改單。
// - 歷史紀錄（detail 只有 seatNo）：audit 時間與訂單 created_at 相差 5 分鐘內、
//   且 audit actor 不是訂單本人 → 推定為補單（文件註明推定口徑）。
// - 歸屬季度以訂單場次 order_date 判定；同一訂單只計一次（最早一筆符合的 audit）。
import { qAll } from './db.js';
import { taipeiDateString, taipeiLocalToMs } from './lib.js';
import { computeAnnualStats, buildRanks, competitionRank, topFive } from './annual-report.js';

export const ANNUAL_RETIRE_DATE = '2027-01-01'; // 此日起年度退場
export const QUARTERLY_FIRST = { year: 2027, quarter: 1 }; // 季回顧啟用下限（易改常數）
// 預覽開關（2026-12-23 使用者要求先預覽）：僅座號 05 看得到 2026 Q4 季回顧預覽
// （數據 2026-10-01 至 2026-12-22），其他帳號後端不回。使用者看完決定去留：
// 移除方式 = 把 enabled 改 false（或整段刪除並移除 handlers 的預覽分支）。
export const QUARTERLY_PREVIEW = { enabled: false, seatNo: '05', startDate: '2026-10-01', dataEndDate: '2026-12-22' };
export function isQuarterlyPreviewUser(user) {
  return QUARTERLY_PREVIEW.enabled && user
    && (String(user.seat_no || '') === QUARTERLY_PREVIEW.seatNo
      || String(user.student_no || '') === QUARTERLY_PREVIEW.seatNo
      || String(user.seatNo || '') === QUARTERLY_PREVIEW.seatNo
      || String(user.studentNo || '') === QUARTERLY_PREVIEW.seatNo);
}

export function quarterFor(year, quarter) {
  const startMonth = (quarter - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  const lastDay = new Date(Date.UTC(year, endMonth, 0)).getUTCDate();
  const mm = (m) => String(m).padStart(2, '0');
  return {
    year, quarter,
    label: `${year} Q${quarter}`,
    labelZh: `${year} 年第 ${quarter} 季（${startMonth}-${endMonth} 月）`,
    startDate: `${year}-${mm(startMonth)}-01`,
    dataEndDate: `${year}-${mm(endMonth)}-24`, // 數據結算至最後月 24 號
    publishStart: `${year}-${mm(endMonth)}-25`, // 最後月 25 號公布
    publishEnd: `${year}-${mm(endMonth)}-${String(lastDay).padStart(2, '0')}`, // 月底結束
    months: [startMonth, startMonth + 1, endMonth],
  };
}

// 目前是否在季回顧公布窗口；是則回該季，否則 null（含 2027 Q1 之前一律 null）
export function quarterWindowAt(nowMsValue = Date.now()) {
  const today = taipeiDateString(nowMsValue);
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const quarter = Math.floor((month - 1) / 3) + 1;
  if (year < QUARTERLY_FIRST.year
    || (year === QUARTERLY_FIRST.year && quarter < QUARTERLY_FIRST.quarter)) return null;
  const q = quarterFor(year, quarter);
  return (today >= q.publishStart && today <= q.publishEnd) ? q : null;
}

export function previewQuarter() {
  return { ...quarterFor(2026, 4), dataEndDate: QUARTERLY_PREVIEW.dataEndDate, preview: true };
}

// 'annual'（至 2026-12-31）| 'quarterly'（公布窗口）| 'none'（其餘期間皆不顯示）
export function reviewModeAt(nowMsValue = Date.now()) {
  if (taipeiDateString(nowMsValue) < ANNUAL_RETIRE_DATE) return 'annual';
  return quarterWindowAt(nowMsValue) ? 'quarterly' : 'none';
}

function parseItems(itemsJson) {
  let items = [];
  try { items = JSON.parse(itemsJson || '[]'); } catch { items = []; }
  if (!Array.isArray(items)) return [];
  return items.map((it) => ({
    itemKey: it.itemId || it.itemName || it.name || '',
    name: it.itemName || it.name || '未命名品項',
    quantity: Number(it.quantity || 0),
    lineTotalCents: it.lineTotalCents !== undefined ? Number(it.lineTotalCents || 0) : Math.round(Number(it.lineTotal || 0) * 100),
  }));
}

const DAY_MS = 86400000;
const dateToMs = (d) => Date.parse(d + 'T00:00:00Z');

// 單筆訂單遲交判定（純函式，可測）。
// order: {orderDate, totalCents, priorPaidCents, treatCoveredCents, paymentStatus, updatedAt}
// lastPayMs: 付款類交易最後時間（ms）或 null；endCapDate: 未付清天數終點（季末/今天取早）
export function lateInfoForOrder(order, lastPayMs, endCapDate) {
  const total = Math.round(Number(order.totalCents || 0));
  const outstandingNow = (order.paymentStatus === 'PaidCash' || order.paymentStatus === 'PaidWallet')
    ? 0 : Math.max(0, total - Math.round(Number(order.priorPaidCents || 0)));
  const dayEndMs = taipeiLocalToMs(order.orderDate, '23:59') + 60000; // 訂餐日 24:00 台北
  let paidMs = null;
  if (outstandingNow <= 0) {
    paidMs = lastPayMs || Number(order.updatedAt || 0) || null;
    // 付清時間在訂餐日結束前（或無紀錄但已付清且 updated 在當天）→ 不遲交
    if (paidMs && paidMs < dayEndMs) return null;
    if (!paidMs) return null;
  }
  const endMs = outstandingNow > 0 ? dateToMs(endCapDate) : dateToMs(taipeiDateString(paidMs));
  const days = Math.max(1, Math.round((endMs - dateToMs(order.orderDate)) / DAY_MS));
  const amountCents = outstandingNow > 0
    ? outstandingNow
    : Math.max(0, total - Math.round(Number(order.treatCoveredCents || 0)));
  return { days, amountCents, stillUnpaid: outstandingNow > 0 };
}

// 百分位（0-100）：(小於人數 + 0.5*等於人數)/總人數*100
export function percentile(value, allValues) {
  if (!allValues.length) return 0;
  const less = allValues.filter((v) => v < value).length;
  const equal = allValues.filter((v) => v === value).length;
  return Math.round(((less + 0.5 * equal) / allValues.length) * 1000) / 10;
}

// entries: [{userId, seatNo, name, lateCount, lateDays, lateAmountCents}]
export function buildLateRanking(entries, myUserId) {
  const counts = entries.map((e) => e.lateCount);
  const days = entries.map((e) => e.lateDays);
  const amounts = entries.map((e) => e.lateAmountCents);
  const scored = entries.map((e) => {
    const pCount = percentile(e.lateCount, counts);
    const pDays = percentile(e.lateDays, days);
    const pAmount = percentile(e.lateAmountCents, amounts);
    return {
      seatNo: e.seatNo, name: e.name, isMe: e.userId === myUserId,
      lateCount: e.lateCount, lateDays: e.lateDays,
      lateAmountCents: e.lateAmountCents, lateAmount: Math.round(e.lateAmountCents) / 100,
      percentiles: { count: pCount, days: pDays, amount: pAmount },
      score: Math.round(((pCount + pDays + pAmount) / 3) * 10) / 10,
    };
  });
  const scores = scored.map((e) => e.score);
  const sorted = [...scored].sort((a, b) => b.score - a.score
    || b.lateCount - a.lateCount || b.lateDays - a.lateDays
    || String(a.seatNo).localeCompare(String(b.seatNo)));
  const top10 = sorted.filter((e) => e.lateCount > 0).slice(0, 10)
    .map((e) => ({ ...e, rank: competitionRank(e.score, scores) }));
  const mine = scored.find((e) => e.isMe) || null;
  return {
    formula: '綜合分 =（欠費次數百分位 + 欠費時間百分位 + 欠費金額百分位）/ 3；百分位 =（小於自己人數 + 0.5×等於自己人數）/ 全班人數 × 100',
    top10,
    mine: mine ? { ...mine, rank: competitionRank(mine.score, scores), totalUsers: entries.length } : null,
  };
}

// 補單判定（純函式）：auditRows [{actorId, targetId, detail, createdAt}]、
// ordersById Map(id -> {userId, createdAt, orderDate})、quarter 範圍。
// 回傳 Map(userId -> 補單次數)。同一訂單只計一次。
export function countMakeupOrders(auditRows, ordersById, quarter) {
  const counted = new Set();
  const perUser = new Map();
  const rows = [...auditRows].sort((a, b) => a.createdAt - b.createdAt);
  for (const a of rows) {
    const order = ordersById.get(a.targetId);
    if (!order || counted.has(a.targetId)) continue;
    if (order.orderDate < quarter.startDate || order.orderDate > (quarter.dataEndDate || quarter.endDate)) continue;
    let isMakeup = false;
    if (a.detail && typeof a.detail.created === 'boolean') {
      isMakeup = a.detail.created === true;
    } else {
      // 歷史推定：audit 與訂單建立相差 5 分鐘內、且操作者非訂單本人
      isMakeup = Math.abs(Number(a.createdAt) - Number(order.createdAt)) <= 5 * 60000
        && a.actorId !== order.userId;
    }
    if (!isMakeup) continue;
    counted.add(a.targetId);
    perUser.set(order.userId, (perUser.get(order.userId) || 0) + 1);
  }
  return perUser;
}

export async function computeQuarterlyReportFull(db, classId, userId, nowMsValue = Date.now(), opts = {}) {
  const quarter = opts.quarter || quarterWindowAt(nowMsValue);
  if (!quarter) return null; // 非公布窗口：後端不回季回顧
  const endCapDate = quarter.dataEndDate; // 遲交天數結算至數據截止日
  const [users, orderRows, auditRows] = await Promise.all([
    qAll(db, 'SELECT id, seat_no, student_name FROM users WHERE class_id = ? ORDER BY seat_no ASC', [classId]),
    qAll(db, `SELECT o.id, o.user_id, o.total_cents, o.prior_paid_cents, o.treat_covered_cents,
        o.payment_status, o.pickup_status, o.is_deleted, o.items_json, o.created_at, o.updated_at,
        s.order_date, st.name AS store_name
      FROM orders o JOIN sessions s ON s.id = o.session_id LEFT JOIN stores st ON st.id = s.store_id
      WHERE o.class_id = ? AND s.order_date >= ? AND s.order_date <= ?`,
      [classId, quarter.startDate, quarter.dataEndDate]),
    qAll(db, `SELECT actor_id, target_id, detail_json, created_at FROM audit_log
      WHERE class_id = ? AND action = 'adminEditOrder' ORDER BY created_at ASC`, [classId]).catch(() => []),
  ]);
  // 付款類交易最後時間（排除下單未繳標記/退款/請客/儲值）
  const orderIds = orderRows.map((o) => o.id);
  const lastPayByOrder = new Map();
  for (let i = 0; i < orderIds.length; i += 90) {
    const chunk = orderIds.slice(i, i + 90);
    if (!chunk.length) break;
    const txs = await qAll(db, `SELECT order_id, kind, note, created_at FROM transactions
      WHERE class_id = ? AND order_id IN (${chunk.map(() => '?').join(',')})`, [classId, ...chunk]);
    for (const t of txs) {
      const isPayment = (t.kind === 'Cash' && t.note !== '現金未繳')
        || (t.kind === 'Wallet' && String(t.note || '').includes('現金結清'));
      if (!isPayment) continue;
      const prev = lastPayByOrder.get(t.order_id) || 0;
      if (Number(t.created_at) > prev) lastPayByOrder.set(t.order_id, Number(t.created_at));
    }
  }
  const ordersByUser = new Map(users.map((u) => [u.id, []]));
  const ordersById = new Map();
  for (const r of orderRows) {
    ordersById.set(r.id, { userId: r.user_id, createdAt: Number(r.created_at), orderDate: r.order_date });
    if (!ordersByUser.has(r.user_id)) ordersByUser.set(r.user_id, []);
    ordersByUser.get(r.user_id).push(r);
  }
  const classOrderCount = orderRows.filter((o) => !o.is_deleted).length;
  const classTotalCents = orderRows.filter((o) => !o.is_deleted)
    .reduce((s, o) => s + Math.round(Number(o.total_cents || 0)), 0);
  // 每人 stats（沿用年度彙總引擎，monthly 只取季內 3 個月呈現）
  const statsByUser = new Map();
  for (const u of users) {
    const rows = ordersByUser.get(u.id) || [];
    const st = computeAnnualStats(quarter.year, rows.map((r) => ({
      orderDate: r.order_date, storeName: r.store_name, totalCents: r.total_cents,
      isDeleted: Boolean(r.is_deleted), pickupStatus: r.pickup_status, items: parseItems(r.items_json),
    })), { orderCount: classOrderCount, totalCents: classTotalCents, userCount: users.length });
    st.monthly = st.monthly.filter((m) => quarter.months.includes(m.month));
    st.weekdayCounts = [0, 0, 0, 0, 0, 0, 0];
    for (const r of rows) {
      if (r.is_deleted) continue;
      st.weekdayCounts[new Date(r.order_date + 'T00:00:00Z').getUTCDay()]++;
    }
    delete st.pickedUpCount; delete st.pickupRate; delete st.cancelledCount; // 季回顧不含取餐率/取消次數
    statsByUser.set(u.id, st);
  }
  const myStats = statsByUser.get(userId) || computeAnnualStats(quarter.year, [], {});
  myStats.ranks = buildRanks(myStats, users.map((u) => statsByUser.get(u.id)));
  // 遲交彙總
  const lateEntries = users.map((u) => {
    let lateCount = 0, lateDays = 0, lateAmountCents = 0, stillUnpaidCount = 0;
    for (const r of ordersByUser.get(u.id) || []) {
      if (r.is_deleted) continue;
      const info = lateInfoForOrder({
        orderDate: r.order_date, totalCents: r.total_cents, priorPaidCents: r.prior_paid_cents,
        treatCoveredCents: r.treat_covered_cents, paymentStatus: r.payment_status, updatedAt: r.updated_at,
      }, lastPayByOrder.get(r.id) || null, endCapDate);
      if (!info) continue;
      lateCount++; lateDays += info.days; lateAmountCents += info.amountCents;
      if (info.stillUnpaid) stillUnpaidCount++;
    }
    return { userId: u.id, seatNo: u.seat_no, name: u.student_name, lateCount, lateDays, lateAmountCents, stillUnpaidCount };
  });
  const lateRanking = buildLateRanking(lateEntries, userId);
  const myLate = lateEntries.find((e) => e.userId === userId);
  myStats.late = myLate ? { ...myLate, userId: undefined } : { lateCount: 0, lateDays: 0, lateAmountCents: 0, stillUnpaidCount: 0 };
  // 補單彙總
  const makeupPerUser = countMakeupOrders(auditRows.map((a) => {
    let detail = {}; try { detail = JSON.parse(a.detail_json || '{}'); } catch { detail = {}; }
    return { actorId: a.actor_id, targetId: a.target_id, detail, createdAt: Number(a.created_at) };
  }), ordersById, quarter);
  const makeupEntries = users.map((u) => ({
    seatNo: u.seat_no, name: u.student_name, isMe: u.id === userId,
    value: makeupPerUser.get(u.id) || 0,
  }));
  const makeupValues = makeupEntries.map((e) => e.value);
  const makeupTop10 = [...makeupEntries].filter((e) => e.value > 0)
    .sort((a, b) => b.value - a.value || String(a.seatNo).localeCompare(String(b.seatNo)))
    .slice(0, 10).map((e) => ({ ...e, rank: competitionRank(e.value, makeupValues) }));
  myStats.makeupCount = makeupPerUser.get(userId) || 0;
  // 一般排行榜（沿用年度 Top5 格式）＋熱門店家/品項
  const storeAgg = new Map(), itemAgg = new Map();
  for (const r of orderRows) {
    if (r.is_deleted) continue;
    const sn = r.store_name || '未命名店家';
    const s = storeAgg.get(sn) || { name: sn, count: 0, totalCents: 0 };
    s.count++; s.totalCents += Math.round(Number(r.total_cents || 0)); storeAgg.set(sn, s);
    for (const it of parseItems(r.items_json)) {
      const key = String(it.itemKey || it.name);
      const cur = itemAgg.get(key) || { name: it.name, quantity: 0, count: 0 };
      cur.quantity += Math.max(0, Math.round(Number(it.quantity || 0))); cur.count++;
      itemAgg.set(key, cur);
    }
  }
  const leaderboard = {
    orderCountTop5: topFive(users.map((u) => ({ seatNo: u.seat_no, name: u.student_name, isMe: u.id === userId, value: statsByUser.get(u.id).orderCount }))),
    totalTop5: topFive(users.map((u) => ({ seatNo: u.seat_no, name: u.student_name, isMe: u.id === userId, value: statsByUser.get(u.id).total })))
      .map((e) => ({ ...e, valueCents: Math.round(e.value * 100) })),
    orderDaysTop5: topFive(users.map((u) => ({ seatNo: u.seat_no, name: u.student_name, isMe: u.id === userId, value: statsByUser.get(u.id).orderDays }))),
    popularStores: [...storeAgg.values()].map((s) => ({ ...s, total: Math.round(s.totalCents) / 100 }))
      .sort((a, b) => b.count - a.count || b.totalCents - a.totalCents).slice(0, 5),
    popularItems: [...itemAgg.values()].sort((a, b) => b.quantity - a.quantity || b.count - a.count).slice(0, 5),
    late: lateRanking,
    makeup: {
      top10: makeupTop10,
      mine: { count: myStats.makeupCount, rank: competitionRank(myStats.makeupCount, makeupValues), totalUsers: users.length },
    },
  };
  return {
    kind: 'quarterly', quarter, year: quarter.year, source: 'dynamic',
    generatedAt: nowMsValue, stats: myStats, leaderboard,
  };
}
