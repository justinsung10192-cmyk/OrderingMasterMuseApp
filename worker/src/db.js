// D1 資料存取層：全部參數化查詢（? 佔位符），不拼接 SQL。
// 金流寫入一律走 db.batch()（D1 以單一交易執行，失敗整批 rollback），
// 並以「條件式 UPDATE + 檢查 changes」做樂觀鎖，取代舊系統 Postgres 的 FOR UPDATE。

export function row(r) { return r || null; }
export async function qOne(db, sql, params = []) {
  const r = await db.prepare(sql).bind(...params).first();
  return r || null;
}
export async function qAll(db, sql, params = []) {
  const r = await db.prepare(sql).bind(...params).all();
  return r.results || [];
}
export async function qRun(db, sql, params = []) {
  return db.prepare(sql).bind(...params).run();
}
// 批次交易：stmts 為已 bind 的 statement 陣列；回傳各結果（含 meta.changes）
export async function tx(db, stmts) {
  const res = await db.batch(stmts);
  return res;
}
export function stmt(db, sql, params = []) { return db.prepare(sql).bind(...params); }

export async function getClass(db, classId) {
  const r = await qOne(db, 'SELECT * FROM classes WHERE class_id = ?', [classId]);
  if (!r) throw new Error('NOT_FOUND_CLASS');
  return r;
}
export async function getSetting(db, classId, key, def = '') {
  const r = await qOne(db, 'SELECT value FROM app_settings WHERE class_id = ? AND key = ?', [classId, key]);
  return r ? r.value : def;
}
export async function setSetting(db, classId, key, value) {
  const now = Date.now();
  await qRun(db, `INSERT INTO app_settings (id, class_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(class_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [crypto.randomUUID(), classId, key, String(value ?? ''), now]);
}
export async function audit(db, classId, actorId, action, targetType = '', targetId = '', detail = {}) {
  await qRun(db, 'INSERT INTO audit_log (id, class_id, actor_id, action, target_type, target_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [crypto.randomUUID(), classId, actorId, action, targetType, targetId, JSON.stringify(detail), Date.now()]);
}
// 有效身分（2026-12-17）：學生 / 幹部 / 臨時管理員 / 管理員。
// D1 users.role CHECK 仍含舊 Teacher 且無法在正式環境重建表，故幹部與臨時管理員
// 以 Student + is_officer/temp_admin_authorized 旗標表示；舊 Teacher 一律視為學生，
// 不再有任何特殊權限（migration 0007 亦會把正式資料轉為 Student 並清 token）。
export function effectiveRole(u) {
  if (!u) return 'Student';
  if (u.role === 'Admin') return 'Admin';
  // 冪等：validateSession 已把 role 覆寫為有效身分，publicUser 再算一次不可降回 Student
  // （2026-12-29 修：幹部/臨時管理員 getBootstrap/getMe 回 Student，前端藏起幹部分頁）。
  if (u.role === 'Officer' || u.role === 'TempAdmin') return u.role;
  if (u.role === 'Student' && Number(u.is_officer) === 1 && Number(u.temp_admin_authorized) === 1) return 'TempAdmin';
  if (u.role === 'Student' && Number(u.is_officer) === 1) return 'Officer';
  return 'Student';
}
export function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, name: u.student_name, studentName: u.student_name, studentNo: u.student_no,
    seatNo: u.seat_no, email: u.email || '', role: effectiveRole(u),
    walletBalance: Math.round(Number(u.wallet_balance_cents || 0)) / 100,
    walletBalanceCents: Number(u.wallet_balance_cents || 0),
    mustChangePassword: Boolean(u.must_change_password), isDisabled: Boolean(u.is_disabled),
    dutyExempt: Boolean(u.duty_exempt), tempAdminAuthorized: Boolean(u.temp_admin_authorized),
  };
}
export function orderItems(order) {
  try { const v = JSON.parse(order?.items_json || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
// 選項快照正規化（2026-12-17 修品項整理重複列）：舊訂單快照格式不一，
// 同一選項可能寫成 {group:'大小',name:'大'}、{group:'',name:'大'} 或
// {group:'',name:'大小：大'}。聚合/顯示前統一成 {group,name,priceCents}，
// 不改真實訂單資料。群組缺失時的補齊由呼叫端依菜單定義/同日其他訂單推斷。
export function normalizeOptionSnapshot(op) {
  let group = String(op?.group || '').trim().replace(/\s+/g, ' ');
  let name = String(op?.name || '').trim().replace(/\s+/g, ' ');
  const embedded = name.match(/^([^：:]{1,20})[：:]\s*(.+)$/);
  if (embedded && (!group || embedded[1].trim() === group)) {
    group = embedded[1].trim();
    name = embedded[2].trim();
  }
  const priceCents = Math.round(Number(op?.priceCents ?? Math.round(Number(op?.price || 0) * 100)));
  return { name, group, priceCents };
}
export function orderLines(order) {
  return orderItems(order).map((i) => {
    const quantity = Number(i.quantity || 0);
    const unitPriceCents = Number(i.unitPriceCents ?? Math.round(Number(i.unitPrice || 0) * 100));
    const lineTotalCents = Number(i.lineTotalCents ?? unitPriceCents * quantity);
    return {
      name: i.itemName || i.name || '未命名品項', quantity,
      unitPrice: Math.round(unitPriceCents) / 100, lineTotal: Math.round(lineTotalCents) / 100,
      options: (i.options || []).map((op) => {
        const n = normalizeOptionSnapshot(op);
        return { name: n.name, group: n.group, price: n.priceCents / 100 };
      }).filter((op) => op.name),
    };
  });
}
export function publicOrder(o) {
  return {
    orderId: o.id, sessionId: o.session_id,
    items: orderItems(o).map((i) => ({
      ...i,
      options: (i.options || []).map((op) => {
        const n = normalizeOptionSnapshot(op);
        return { ...op, name: n.name, group: n.group, priceCents: n.priceCents, price: n.priceCents / 100 };
      }).filter((op) => op.name),
    })),
    totalPrice: Math.round(Number(o.total_cents || 0)) / 100, totalCents: Number(o.total_cents || 0),
    priorPaid: Math.round(Number(o.prior_paid_cents || 0)) / 100, priorPaidCents: Number(o.prior_paid_cents || 0),
    treatCovered: Math.round(Number(o.treat_covered_cents || 0)) / 100,
    paymentStatus: o.payment_status, pickupStatus: o.pickup_status, note: o.note || '', createdAt: o.created_at,
  };
}
export function outstandingCents(order) {
  if (order.payment_status === 'PaidWallet' || order.payment_status === 'PaidCash') return 0;
  return Math.max(0, Number(order.total_cents || 0) - Number(order.prior_paid_cents || 0));
}
