// 使用者年度訂餐報告（2026-12-13 新增）
// 口徑：以 sessions.order_date 的年度、未刪除訂單為主；已刪除（取消）訂單另計 cancelledCount，
// 不混入消費總額。只回傳彙總統計，不含錢包餘額／儲值／欠費／交易歷程，不含他人個人資料
// （全班平均僅為匿名彙總，不排名）。每人只能看自己的報告：user 一律取登入身分，忽略前端傳入的 userId。
import { qOne, qAll } from './db.js';

const WEEKDAY_LABELS = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
const money = (cents) => Math.round(Number(cents || 0)) / 100;

// orders: [{ orderDate, storeName, totalCents, isDeleted, pickupStatus,
//            items: [{ itemKey, name, quantity, lineTotalCents }] }]
// classTotals: { orderCount, totalCents, userCount }（匿名全班彙總，供平均比較）
export function computeAnnualStats(year, orders, classTotals = {}) {
  const active = orders.filter((o) => !o.isDeleted);
  const cancelledCount = orders.length - active.length;
  const totalCents = active.reduce((s, o) => s + Math.round(Number(o.totalCents || 0)), 0);
  const days = new Set(active.map((o) => o.orderDate));
  const monthly = Array.from({ length: 12 }, (_, i) => ({ month: i + 1, count: 0, totalCents: 0, total: 0 }));
  const storeMap = new Map(), itemMap = new Map(), weekdayCounts = [0, 0, 0, 0, 0, 0, 0];
  let itemQuantity = 0, pickedUpCount = 0;
  for (const o of active) {
    const m = Number(String(o.orderDate).slice(5, 7));
    if (m >= 1 && m <= 12) { monthly[m - 1].count++; monthly[m - 1].totalCents += Math.round(Number(o.totalCents || 0)); }
    const wd = new Date(o.orderDate + 'T00:00:00Z').getUTCDay();
    if (Number.isFinite(wd)) weekdayCounts[wd]++;
    if (o.pickupStatus === 'PickedUp') pickedUpCount++;
    const storeName = o.storeName || '未命名店家';
    const st = storeMap.get(storeName) || { name: storeName, count: 0, totalCents: 0, total: 0 };
    st.count++; st.totalCents += Math.round(Number(o.totalCents || 0)); storeMap.set(storeName, st);
    for (const it of o.items || []) {
      const qty = Math.max(0, Math.round(Number(it.quantity || 0)));
      itemQuantity += qty;
      const key = String(it.itemKey || it.name || '');
      if (!key) continue;
      const cur = itemMap.get(key) || { name: it.name || '未命名品項', quantity: 0, count: 0, totalCents: 0, total: 0 };
      cur.quantity += qty; cur.count++; cur.totalCents += Math.round(Number(it.lineTotalCents || 0));
      itemMap.set(key, cur);
    }
  }
  for (const m of monthly) m.total = money(m.totalCents);
  const topStores = [...storeMap.values()].map((s) => ({ ...s, total: money(s.totalCents) }))
    .sort((a, b) => b.count - a.count || b.totalCents - a.totalCents || a.name.localeCompare(b.name)).slice(0, 5);
  const topItems = [...itemMap.values()].map((s) => ({ ...s, total: money(s.totalCents) }))
    .sort((a, b) => b.quantity - a.quantity || b.count - a.count || a.name.localeCompare(b.name)).slice(0, 5);
  const busiest = monthly.reduce((best, m) => (m.count > (best?.count || 0) ? m : best), null);
  const topWeekdayIdx = weekdayCounts.reduce((best, c, i) => (c > weekdayCounts[best] ? i : best), 0);
  const dates = active.map((o) => o.orderDate).sort();
  const classUserCount = Math.max(0, Math.round(Number(classTotals.userCount || 0)));
  const classOrderCount = Math.max(0, Math.round(Number(classTotals.orderCount || 0)));
  const classTotalCents = Math.round(Number(classTotals.totalCents || 0));
  return {
    year,
    orderCount: active.length,
    orderDays: days.size,
    totalCents, total: money(totalCents),
    avgCents: active.length ? Math.round(totalCents / active.length) : 0,
    avg: active.length ? money(Math.round(totalCents / active.length)) : 0,
    itemQuantity,
    storeCount: storeMap.size,
    itemCount: itemMap.size,
    topStore: topStores[0] || null,
    topStores,
    topItem: topItems[0] || null,
    topItems,
    busiestMonth: busiest && busiest.count ? { month: busiest.month, count: busiest.count, totalCents: busiest.totalCents, total: busiest.total } : null,
    monthly,
    topWeekday: active.length ? { weekday: topWeekdayIdx, label: WEEKDAY_LABELS[topWeekdayIdx], count: weekdayCounts[topWeekdayIdx] } : null,
    firstDate: dates[0] || null,
    lastDate: dates[dates.length - 1] || null,
    pickedUpCount,
    pickupRate: active.length ? Math.round((pickedUpCount / active.length) * 1000) / 10 : 0,
    cancelledCount,
    classAverage: {
      userCount: classUserCount,
      orderCount: classUserCount ? Math.round((classOrderCount / classUserCount) * 10) / 10 : 0,
      totalCents: classUserCount ? Math.round(classTotalCents / classUserCount) : 0,
      total: classUserCount ? money(Math.round(classTotalCents / classUserCount)) : 0,
    },
  };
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

// 由現有 orders 動態計算（無快照的年度用；口徑與快照相同）
export async function computeDynamicAnnualReport(db, classId, userId, year) {
  const from = `${year}-01-01`, to = `${year}-12-31`;
  const [rows, agg, userAgg] = await Promise.all([
    qAll(db, `SELECT o.total_cents, o.is_deleted, o.pickup_status, o.items_json, s.order_date, st.name AS store_name
      FROM orders o JOIN sessions s ON s.id = o.session_id LEFT JOIN stores st ON st.id = s.store_id
      WHERE o.class_id = ? AND o.user_id = ? AND s.order_date >= ? AND s.order_date <= ?`, [classId, userId, from, to]),
    qOne(db, `SELECT COUNT(*) AS c, COALESCE(SUM(o.total_cents), 0) AS total
      FROM orders o JOIN sessions s ON s.id = o.session_id
      WHERE o.class_id = ? AND o.is_deleted = 0 AND s.order_date >= ? AND s.order_date <= ?`, [classId, from, to]),
    qOne(db, 'SELECT COUNT(*) AS c FROM users WHERE class_id = ?', [classId]),
  ]);
  const orders = rows.map((r) => ({
    orderDate: r.order_date, storeName: r.store_name, totalCents: r.total_cents,
    isDeleted: Boolean(r.is_deleted), pickupStatus: r.pickup_status, items: parseItems(r.items_json),
  }));
  return computeAnnualStats(year, orders, {
    orderCount: Number(agg?.c || 0), totalCents: Number(agg?.total || 0), userCount: Number(userAgg?.c || 0),
  });
}

// 讀本人快照；表不存在（migration 未套用）時回 null，由呼叫端改走動態計算，不讓首頁掛掉。
export async function loadAnnualReportSnapshot(db, classId, userId, year = null) {
  try {
    const row = year
      ? await qOne(db, 'SELECT * FROM user_annual_reports WHERE class_id = ? AND user_id = ? AND year = ?', [classId, userId, year])
      : await qOne(db, 'SELECT * FROM user_annual_reports WHERE class_id = ? AND user_id = ? ORDER BY year DESC LIMIT 1', [classId, userId]);
    if (!row) return null;
    let stats = null;
    try { stats = JSON.parse(row.stats_json); } catch { stats = null; }
    if (!stats || typeof stats !== 'object') return null;
    return { year: Number(row.year), source: 'snapshot', generatedAt: Number(row.generated_at || 0), stats };
  } catch { return null; }
}

// ---- 排名（2026-12-13 使用者同意可排名）----
// competition ranking：同分同名次（1,2,2,4）；0 筆者名次 = 有紀錄人數 + 1（同為 0 者同名次）。
export function competitionRank(value, allValues) {
  return 1 + allValues.filter((v) => v > value).length;
}
export function buildRanks(myStats, allStats) {
  const totalUsers = allStats.length;
  const mk = (value, values) => {
    const rank = competitionRank(value, values);
    return { rank, totalUsers, topPercent: totalUsers ? Math.round((rank / totalUsers) * 1000) / 10 : 0 };
  };
  return {
    orderCount: mk(myStats.orderCount, allStats.map((s) => s.orderCount)),
    total: mk(myStats.totalCents, allStats.map((s) => s.totalCents)),
    orderDays: mk(myStats.orderDays, allStats.map((s) => s.orderDays)),
  };
}
// entries: [{seatNo, name, value, isMe}] → Top 5（值降序，同分座號升序；附 competition rank）
export function topFive(entries) {
  const values = entries.map((e) => e.value);
  return [...entries]
    .sort((a, b) => b.value - a.value || String(a.seatNo).localeCompare(String(b.seatNo)))
    .slice(0, 5)
    .map((e) => ({ seatNo: e.seatNo, name: e.name, value: e.value, isMe: Boolean(e.isMe), rank: competitionRank(e.value, values) }));
}

// 快照版完整報告：本人 stats（含 ranks）+ 排行榜（由同年度全部快照即時彙總，只回 Top 5 座號/姓名/數值）
// 快照為靜態資料：全班快照列快取 10 分鐘，避免每次 bootstrap 都掃全部快照 JSON
const annualRowsCache = new Map();
export async function loadAnnualReportFull(db, classId, userId, year = null) {
  const snap = await loadAnnualReportSnapshot(db, classId, userId, year);
  if (!snap) return null;
  let leaderboard = null;
  try {
    const cacheKey = `${classId}|${snap.year}`;
    const cached = annualRowsCache.get(cacheKey);
    const rows = cached && cached.expires > Date.now() ? cached.rows : await qAll(db, `SELECT r.user_id, r.stats_json, u.seat_no, u.student_name
      FROM user_annual_reports r JOIN users u ON u.id = r.user_id
      WHERE r.class_id = ? AND r.year = ?`, [classId, snap.year]);
    if (!cached || cached.expires <= Date.now()) annualRowsCache.set(cacheKey, { rows, expires: Date.now() + 600000 });
    const entries = rows.map((r) => {
      let st = {}; try { st = JSON.parse(r.stats_json); } catch { st = {}; }
      return { seatNo: r.seat_no, name: r.student_name, isMe: r.user_id === userId, stats: st };
    });
    leaderboard = {
      orderCountTop5: topFive(entries.map((e) => ({ ...e, value: Number(e.stats.orderCount || 0) }))),
      totalTop5: topFive(entries.map((e) => ({ ...e, value: money(Number(e.stats.totalCents || 0)) })))
        .map((e) => ({ ...e, valueCents: Math.round(e.value * 100) })),
      popularStores: snap.stats.classPopularStores || [],
      popularItems: snap.stats.classPopularItems || [],
    };
    // 快照未含 ranks 時（舊快照）即時補算
    if (!snap.stats.ranks && entries.length) {
      snap.stats.ranks = buildRanks(snap.stats, entries.map((e) => ({
        orderCount: Number(e.stats.orderCount || 0), totalCents: Number(e.stats.totalCents || 0), orderDays: Number(e.stats.orderDays || 0),
      })));
    }
  } catch { leaderboard = null; }
  return { ...snap, leaderboard };
}

// 動態版完整報告（無快照年度）：本人 stats + ranks + 排行榜，皆由現有 orders 計算
export async function computeDynamicAnnualReportFull(db, classId, userId, year) {
  const stats = await computeDynamicAnnualReport(db, classId, userId, year);
  const from = `${year}-01-01`, to = `${year}-12-31`;
  const [aggRows, storeRows, itemRows] = await Promise.all([
    qAll(db, `SELECT u.id, u.seat_no, u.student_name,
        COUNT(o.id) AS order_count, COALESCE(SUM(o.total_cents), 0) AS total_cents,
        COUNT(DISTINCT s.order_date) AS order_days
      FROM users u
      LEFT JOIN orders o ON o.user_id = u.id AND o.class_id = u.class_id AND o.is_deleted = 0
        AND o.session_id IN (SELECT id FROM sessions WHERE class_id = ? AND order_date >= ? AND order_date <= ?)
      LEFT JOIN sessions s ON s.id = o.session_id
      WHERE u.class_id = ? GROUP BY u.id`, [classId, from, to, classId]),
    qAll(db, `SELECT st.name AS name, COUNT(*) AS c, COALESCE(SUM(o.total_cents), 0) AS total
      FROM orders o JOIN sessions s ON s.id = o.session_id JOIN stores st ON st.id = s.store_id
      WHERE o.class_id = ? AND o.is_deleted = 0 AND s.order_date >= ? AND s.order_date <= ?
      GROUP BY st.id ORDER BY c DESC, total DESC LIMIT 5`, [classId, from, to]),
    qAll(db, `SELECT o.items_json FROM orders o JOIN sessions s ON s.id = o.session_id
      WHERE o.class_id = ? AND o.is_deleted = 0 AND s.order_date >= ? AND s.order_date <= ?`, [classId, from, to]),
  ]);
  const allStats = aggRows.map((r) => ({
    orderCount: Number(r.order_count || 0), totalCents: Number(r.total_cents || 0), orderDays: Number(r.order_days || 0),
  }));
  stats.ranks = buildRanks(stats, allStats.length ? allStats : [stats]);
  const itemMap = new Map();
  for (const r of itemRows) for (const it of parseItems(r.items_json)) {
    const key = String(it.itemKey || it.name);
    const cur = itemMap.get(key) || { name: it.name, quantity: 0, count: 0 };
    cur.quantity += Math.max(0, Math.round(Number(it.quantity || 0))); cur.count++;
    itemMap.set(key, cur);
  }
  const leaderboard = {
    orderCountTop5: topFive(aggRows.map((r) => ({ seatNo: r.seat_no, name: r.student_name, isMe: r.id === userId, value: Number(r.order_count || 0) }))),
    totalTop5: topFive(aggRows.map((r) => ({ seatNo: r.seat_no, name: r.student_name, isMe: r.id === userId, value: money(Number(r.total_cents || 0)) })))
      .map((e) => ({ ...e, valueCents: Math.round(e.value * 100) })),
    popularStores: storeRows.map((r) => ({ name: r.name, count: Number(r.c), totalCents: Number(r.total), total: money(Number(r.total)) })),
    popularItems: [...itemMap.values()].sort((a, b) => b.quantity - a.quantity || b.count - a.count).slice(0, 5),
  };
  stats.classPopularStores = leaderboard.popularStores;
  stats.classPopularItems = leaderboard.popularItems;
  return { year, source: 'dynamic', generatedAt: Date.now(), stats, leaderboard };
}
