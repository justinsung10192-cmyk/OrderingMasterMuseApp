// 金流結算（取代舊系統 7 個 Postgres plpgsql 函式：fn_settle_order / fn_refund_order /
// fn_topup / fn_settle_cash / fn_delete_session_and_refund / fn_manual_balance / fn_partial_pay）。
// 全部金額為 INTEGER 分。
//
// 並發正確性（D1 沒有列鎖；2026-12-11 壓力測試抓到並修掉）：
// D1 的 db.batch() 是單一交易（任一句出錯整批 rollback），但「0 列異動」不會出錯、
// 也不會 rollback——所以「分階段 batch＋事後檢查 changes」是錯的：階段 A（扣錢）
// 提交後，階段 B（寫訂單）若因競態失敗，錢已經扣了。壓力測試證實：20 次併發下單
// 會多扣一次（錢包 $1000→$900 而非 $950）。
// 正確做法是「單一 batch＋快照一致的前置條件」：
//   - 整個金流操作的所有寫入（餘額、訂單、請客額度、交易紀錄）放在同一個 batch。
//   - 每一句的 WHERE 都綁在同一個快照上：餘額 UPDATE 要求 balance = 讀到的舊值；
//     訂單寫入要求（SELECT 餘額）= 新值 或 EXISTS 剛寫入的訂單；交易紀錄用
//     INSERT ... SELECT ... WHERE EXISTS（訂單）/（餘額 = 新值）。
//   - 同一交易內讀到的快照一致，所以要嘛全部異動、要嘛全部 0 列（狀態完全沒變），
//     checkedBatch 任一句 0 列即報 CONFLICT，呼叫端重試即可，不會有半套寫入。
//   - 新訂單另有部分唯一索引 idx_orders_unique_active (session_id, user_id)
//     WHERE is_deleted=0 兜底：萬一兩筆 INSERT 同時通過前置檢查，後者會觸發
//     UNIQUE constraint failed → 整批 rollback，轉為 DUPLICATE。
// 舊系統已知問題的修正：
// - fn_refund_order 是硬 DELETE FROM orders，交易斷鏈 → 新系統一律軟刪除（is_deleted=1），保留對帳鏈。
// - fn_partial_pay 回傳型別不一致（有時文字、有時布林）→ 新系統一律回傳結構化數字。
// - fn_topup 不驗證金額 <= 0 → 新系統在 handler 層驗證。
// - fn_settle_order 的 p_prior_paid 是從未被讀取的死參數 → 新系統不設此參數，改讀 DB 內 prior_paid。
// - 改單後「已繳現金消失」已在舊最終版修掉，新系統沿用同一語意：現金已繳部分保留，
//   錢包已付部分先退回再重扣；請客額度（treat）以 sessions.treat_used_cents 為準，
//   以 WHERE treat_used_cents = 舊值 更新，防超額請客。
// - fn_topup 抵欠語意沿用舊最終版：只抵 order_date <= 今天的欠單（含今日場次），未來場次不抵。
//
// 2026-12-11 全系統健檢修正（H1）：原「快照 guard」在改單金額不變、多筆欠單其中一筆
// 被併發改動等情境會部分提交後才丟 CONFLICT（錢與交易紀錄對不上）。改為「認領」式：
// batch 第一句 UPDATE users 以 balance+version 認領並把所有前置條件（訂單 prior、
// treat_used、無重複訂單等）寫進同一句 WHERE；其餘每句一律以 EXISTS(version=舊+1)
// 為 guard。認領失敗（0 列）時整批皆 0 列、狀態完全沒變，可安全重試；認領成功時
// 前置條件在同一交易快照下已成立，其餘每句必然生效。

import { appError, uuid, nowMs, taipeiDateString } from './lib.js';
import { qOne, stmt } from './db.js';

function statusFor(totalCents, priorPaidCents, cashPaidCents) {
  const outstanding = totalCents - priorPaidCents;
  if (outstanding <= 0) return cashPaidCents > 0 ? 'PaidCash' : 'PaidWallet';
  if (priorPaidCents > 0) return 'PartiallyPaid';
  return 'UnpaidCash';
}

// 執行一個 batch，並要求每一句都確實影響列數；任一句 0 列即視為並發衝突。
// 依上述設計，0 列代表整批在同一快照下前置條件不成立、完全沒有寫入，可安全重試。
async function checkedBatch(db, stmts, label) {
  if (!stmts.length) return [];
  const results = await db.batch(stmts);
  for (let i = 0; i < results.length; i++) {
    if (!results[i]?.meta?.changes) throw appError('CONFLICT', `資料剛被其他操作修改，請重新再試一次。(${label}:${i})`, 409);
  }
  return results;
}
function txStmt(db, classId, userId, orderId, amountCents, kind, note, now) {
  return stmt(db, 'INSERT INTO transactions (id, class_id, user_id, order_id, amount_cents, kind, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [uuid(), classId, userId, orderId, amountCents, kind, note, now]);
}
// 交易紀錄只在主寫入成功時才寫：INSERT ... SELECT ... WHERE EXISTS（訂單）或（餘額 = 新值）。
function txStmtGuarded(db, classId, userId, orderId, amountCents, kind, note, now, guardSql, guardParams) {
  return stmt(db, `INSERT INTO transactions (id, class_id, user_id, order_id, amount_cents, kind, note, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guardSql}`,
    [uuid(), classId, userId, orderId, amountCents, kind, note, now, ...guardParams]);
}
// 認領句：第一句更新餘額＋version，並檢查全部前置條件（extraCond）。
function claimUser(db, { userId, oldBalance, oldVersion, newBalance, now, extraCond = '', extraParams = [] }) {
  return stmt(db, `UPDATE users SET wallet_balance_cents = ?, version = version + 1, updated_at = ? WHERE id = ? AND wallet_balance_cents = ? AND version = ?${extraCond}`,
    [newBalance, now, userId, oldBalance, oldVersion, ...extraParams]);
}
const claimGuard = 'EXISTS (SELECT 1 FROM users WHERE id = ? AND version = ?)';
// CONFLICT 自動重試（重讀快照再試）；DUPLICATE/其他錯誤不重試。
export async function withConflictRetry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { if (e.code !== 'CONFLICT') throw e; last = e; }
  }
  throw last;
}

// 建立／更新訂單並結算。opts: {orderId|null, treatCoveredCents}
// 回傳 {orderId, walletBalanceCents, paymentStatus}
export async function settleOrder(db, { classId, userId, session: sessionIn, totalCents, walletPaidCents, pureMode, orderId, items, note, treatCoveredCents }) {
  const user = await qOne(db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [userId, classId]);
  const session = (await qOne(db, 'SELECT * FROM sessions WHERE id = ?', [sessionIn.id])) || sessionIn;
  if (!user) throw appError('USER_NOT_FOUND', '找不到使用者。');
  let oldWalletPaid = 0, oldPriorPaid = 0, oldTreat = 0, existing = null;
  if (orderId) {
    existing = await qOne(db, 'SELECT * FROM orders WHERE id = ? AND user_id = ? AND class_id = ? AND is_deleted = 0', [orderId, userId, classId]);
    if (!existing) throw appError('ORDER_NOT_FOUND', '找不到訂單。');
    oldWalletPaid = Number(existing.wallet_paid_cents || 0);
    oldPriorPaid = Number(existing.prior_paid_cents || 0);
    oldTreat = Number(existing.treat_covered_cents || 0);
  }
  const cashPaid = Math.max(0, oldPriorPaid - oldWalletPaid);
  if (pureMode && walletPaidCents < totalCents - treatCoveredCents) throw appError('PURE_MODE_NO_CASH', '目前為純儲值模式，餘額不足無法訂餐。');
  // 退回舊單錢包已付再重扣
  const oldBalance = Number(user.wallet_balance_cents || 0);
  let balance = oldBalance + oldWalletPaid;
  if (balance < walletPaidCents) throw appError('INSUFFICIENT_BALANCE', '餘額不足，無法完成此操作。');
  balance -= walletPaidCents;
  const newPriorPaid = Math.min(totalCents, walletPaidCents + cashPaid);
  const status = statusFor(totalCents, newPriorPaid, cashPaid);
  const newTreatUsed = Math.max(0, Number(session.treat_used_cents || 0) - oldTreat + treatCoveredCents);
  const now = nowMs();
  const newOrderId = existing ? existing.id : uuid();
  const oldVersion = Number(user.version || 0);
  const guardParams = [userId, oldVersion + 1];
  // 認領句前置條件：改單要求訂單仍為讀到的狀態；新單要求尚無有效訂單；
  // 請客要求 treat_used 仍為讀到的值。任一不成立 → 整批 0 列。
  let extraCond = '', extraParams = [];
  if (existing) {
    extraCond += ' AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND is_deleted = 0 AND wallet_paid_cents = ? AND prior_paid_cents = ?)';
    extraParams.push(existing.id, oldWalletPaid, oldPriorPaid);
  } else {
    extraCond += ' AND NOT EXISTS (SELECT 1 FROM orders WHERE session_id = ? AND user_id = ? AND is_deleted = 0)';
    extraParams.push(session.id, userId);
  }
  if (session.is_treat) {
    extraCond += ' AND (SELECT treat_used_cents FROM sessions WHERE id = ?) = ?';
    extraParams.push(session.id, Number(session.treat_used_cents || 0));
  }
  const stmts = [claimUser(db, { userId, oldBalance, oldVersion, newBalance: balance, now, extraCond, extraParams })];
  if (existing) {
    stmts.push(stmt(db, `UPDATE orders SET items_json = ?, total_cents = ?, prior_paid_cents = ?, wallet_paid_cents = ?, treat_covered_cents = ?, payment_status = ?, note = ?, version = version + 1, updated_at = ? WHERE id = ? AND is_deleted = 0 AND ${claimGuard}`,
      [JSON.stringify(items), totalCents, newPriorPaid, walletPaidCents, treatCoveredCents, status, note, now, existing.id, ...guardParams]));
  } else {
    stmts.push(stmt(db, `INSERT INTO orders (id, class_id, session_id, user_id, items_json, total_cents, prior_paid_cents, wallet_paid_cents, treat_covered_cents, payment_status, pickup_status, note, is_deleted, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ? WHERE ${claimGuard}`,
      [newOrderId, classId, session.id, userId, JSON.stringify(items), totalCents, newPriorPaid, walletPaidCents, treatCoveredCents, status, 'Pending', note, now, now, ...guardParams]));
  }
  if (session.is_treat) {
    stmts.push(stmt(db, `UPDATE sessions SET treat_used_cents = ?, updated_at = ? WHERE id = ? AND ${claimGuard}`,
      [newTreatUsed, now, session.id, ...guardParams]));
  }
  if (oldWalletPaid > 0) stmts.push(txStmtGuarded(db, classId, userId, newOrderId, oldWalletPaid, 'Refund', '訂單修改退款', now, claimGuard, guardParams));
  if (walletPaidCents > 0) stmts.push(txStmtGuarded(db, classId, userId, newOrderId, -walletPaidCents, 'Wallet', '訂餐扣款', now, claimGuard, guardParams));
  if (totalCents - newPriorPaid > 0) stmts.push(txStmtGuarded(db, classId, userId, newOrderId, totalCents - newPriorPaid, 'Cash', '現金未繳', now, claimGuard, guardParams));
  if (treatCoveredCents > 0) stmts.push(txStmtGuarded(db, classId, userId, newOrderId, treatCoveredCents, 'Treat', '請客折抵', now, claimGuard, guardParams));
  try {
    await checkedBatch(db, stmts, 'settle');
  } catch (e) {
    if (String(e.message || '').includes('UNIQUE constraint failed')) throw appError('DUPLICATE', '此場次已有訂單，請直接修改。', 409);
    if (!existing && e.code === 'CONFLICT') {
      // 新單 INSERT ... SELECT 因「該場次已有訂單」而 0 列 → 應報 DUPLICATE 而非 CONFLICT
      const dup = await qOne(db, 'SELECT id FROM orders WHERE session_id = ? AND user_id = ? AND is_deleted = 0', [session.id, userId]);
      if (dup) throw appError('DUPLICATE', '此場次已有訂單，請直接修改。', 409);
    }
    throw e;
  }
  return { orderId: newOrderId, walletBalanceCents: balance, paymentStatus: status };
}

// 取消訂單並退款（軟刪除，保留對帳鏈；退「實際支付」= prior_paid - treat_covered）。
// 2026-12-30 使用者定版：現金成分一律退成儲值金進錢包（寫 Refund 交易、備註標明
// 「現金退費轉儲值」），不再由管理員另還現金；錢包成分退回錢包。請客折抵不退。
// 現金留在錢盒變成儲值金負債，班費聚合含已刪訂單現金成分，錢盒不重複扣。
export async function refundOrder(db, { classId, userId, orderId, note = '訂單取消退款' }) {
  const order = await qOne(db, 'SELECT * FROM orders WHERE id = ? AND user_id = ? AND class_id = ? AND is_deleted = 0', [orderId, userId, classId]);
  if (!order) throw appError('ORDER_NOT_FOUND', '找不到訂單。');
  const user = await qOne(db, 'SELECT * FROM users WHERE id = ?', [userId]);
  const refundWallet = Number(order.wallet_paid_cents || 0);
  const refundTotal = Math.max(0, Number(order.prior_paid_cents || 0) - Number(order.treat_covered_cents || 0));
  const refundCash = Math.max(0, refundTotal - refundWallet);
  const session = await qOne(db, 'SELECT * FROM sessions WHERE id = ?', [order.session_id]);
  const now = nowMs();
  const oldBalance = Number(user.wallet_balance_cents || 0);
  const balance = oldBalance + refundWallet + refundCash;
  const oldVersion = Number(user.version || 0);
  const guardParams = [userId, oldVersion + 1];
  const stmts = [
    claimUser(db, { userId, oldBalance, oldVersion, newBalance: balance, now,
      extraCond: ' AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND is_deleted = 0 AND wallet_paid_cents = ? AND prior_paid_cents = ?)',
      extraParams: [orderId, refundWallet, Number(order.prior_paid_cents || 0)] }),
    stmt(db, `UPDATE orders SET is_deleted = 1, version = version + 1, updated_at = ? WHERE id = ? AND is_deleted = 0 AND ${claimGuard}`,
      [now, orderId, ...guardParams]),
  ];
  if (session?.is_treat && Number(order.treat_covered_cents || 0) > 0) {
    stmts.push(stmt(db, `UPDATE sessions SET treat_used_cents = MAX(0, treat_used_cents - ?), updated_at = ? WHERE id = ? AND ${claimGuard}`,
      [Number(order.treat_covered_cents || 0), now, session.id, ...guardParams]));
  }
  if (refundWallet > 0) stmts.push(txStmtGuarded(db, classId, userId, orderId, refundWallet, 'Refund', note, now, claimGuard, guardParams));
  if (refundCash > 0) stmts.push(txStmtGuarded(db, classId, userId, orderId, refundCash, 'Refund', `${note}（現金退費轉儲值）`, now, claimGuard, guardParams));
  await checkedBatch(db, stmts, 'refund');
  return { walletBalanceCents: balance, refundedCents: refundTotal, refundedWalletCents: refundWallet, refundedCashCents: refundCash };
}

// 儲值：先按建立時間抵最舊現金欠單，剩餘入錢包（舊 fn_topup 最終版語意：只抵 order_date <= 今天的欠單）
export async function topUp(db, { classId, userId, amountCents }) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw appError('INVALID_INPUT', '請輸入正確的儲值金額。');
  const user = await qOne(db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [userId, classId]);
  if (!user) throw appError('USER_NOT_FOUND', '找不到使用者。');
  const now = nowMs();
  // INDEXED BY 未結清 partial index：planner 原本為 ORDER BY 改掃本人全部歷史訂單
  // （三學年資料實測 3.4ms -> 0.2ms）。索引由 migration 0004 建立，部署順序須先套 migration。
  const unpaid = await db.prepare(`SELECT o.* FROM orders o INDEXED BY idx_orders_unpaid JOIN sessions s ON s.id = o.session_id
    WHERE o.user_id = ? AND o.class_id = ? AND o.is_deleted = 0 AND o.payment_status IN ('UnpaidCash','PartiallyPaid')
    AND s.order_date <= ? ORDER BY o.created_at ASC`).bind(userId, classId, taipeiDateString()).all();
  // 舊 fn_topup 最終版語意：只抵「order_date <= 今天」的欠單（含今日場次，尚未到截止也抵）；未來場次不抵。
  const oldBalance = Number(user.wallet_balance_cents || 0);
  let remaining = amountCents, appliedToDebt = 0;
  const orderUpdates = [];
  // 認領句需逐筆檢查 prior，bound parameter 上限 100 → 單次最多抵 40 筆最舊欠單，
  // 其餘欠款留待下次儲值（remainingDebtCents 會如實回報）。
  for (const o of (unpaid.results || []).slice(0, 40)) {
    if (remaining <= 0) break;
    const outstanding = Math.max(0, Number(o.total_cents) - Number(o.prior_paid_cents));
    if (outstanding <= 0) continue;
    const apply = Math.min(remaining, outstanding);
    const newPrior = Number(o.prior_paid_cents) + apply;
    const status = newPrior >= Number(o.total_cents) ? (Number(o.prior_paid_cents) - Number(o.wallet_paid_cents) > 0 ? 'PaidCash' : 'PaidWallet') : 'PartiallyPaid';
    orderUpdates.push({ order: o, apply, newPrior, status, oldPrior: Number(o.prior_paid_cents) });
    remaining -= apply; appliedToDebt += apply;
  }
  const fullDebt = (unpaid.results || []).reduce((sum, o) => sum + Math.max(0, Number(o.total_cents) - Number(o.prior_paid_cents)), 0);
  const balance = oldBalance + remaining;
  const oldVersion = Number(user.version || 0);
  const guardParams = [userId, oldVersion + 1];
  const extraCond = orderUpdates.map(() => ' AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND is_deleted = 0 AND prior_paid_cents = ?)').join('');
  const extraParams = orderUpdates.flatMap((u) => [u.order.id, u.oldPrior]);
  const stmts = [
    claimUser(db, { userId, oldBalance, oldVersion, newBalance: balance, now, extraCond, extraParams }),
    ...orderUpdates.map((u) => stmt(db, `UPDATE orders SET prior_paid_cents = ?, payment_status = ?, version = version + 1, updated_at = ? WHERE id = ? AND is_deleted = 0 AND ${claimGuard}`,
      [u.newPrior, u.status, now, u.order.id, ...guardParams])),
  ];
  for (const u of orderUpdates) {
    stmts.push(txStmtGuarded(db, classId, userId, u.order.id, u.apply, 'Cash', '儲值抵欠款', now, claimGuard, guardParams));
  }
  stmts.push(txStmtGuarded(db, classId, userId, null, amountCents, 'TopUp', '儲值', now, claimGuard, guardParams));
  await checkedBatch(db, stmts, 'topup');
  return { walletBalanceCents: balance, appliedToDebtCents: appliedToDebt, remainingDebtCents: Math.max(0, fullDebt - appliedToDebt) };
}

// 現金結清多筆訂單：先以錢包餘額抵，不足收現金（舊 fn_settle_cash 語意）
export async function settleCash(db, { classId, userId, orderIds }) {
  const user = await qOne(db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [userId, classId]);
  if (!user) throw appError('USER_NOT_FOUND', '找不到使用者。');
  const now = nowMs();
  const oldBalance = Number(user.wallet_balance_cents || 0);
  let walletBalance = oldBalance, settled = 0, walletUsed = 0;
  const plan = [];
  for (const oid of orderIds) {
    const o = await qOne(db, 'SELECT * FROM orders WHERE id = ? AND user_id = ? AND class_id = ? AND is_deleted = 0', [oid, userId, classId]);
    if (!o) continue;
    const outstanding = Math.max(0, Number(o.total_cents) - Number(o.prior_paid_cents));
    if (outstanding <= 0) continue;
    const useWallet = Math.min(walletBalance, outstanding);
    const newPrior = Number(o.prior_paid_cents) + outstanding;
    const cashPaidBefore = Number(o.prior_paid_cents) - Number(o.wallet_paid_cents);
    const status = cashPaidBefore + (outstanding - useWallet) > 0 ? 'PaidCash' : 'PaidWallet';
    plan.push({ oid, o, outstanding, useWallet, newPrior, status });
    walletBalance -= useWallet; walletUsed += useWallet; settled += outstanding;
  }
  if (!plan.length) throw appError('INVALID_INPUT', '沒有可結清的訂單。');
  if (plan.length > 40) throw appError('INVALID_INPUT', '單次最多結清 40 筆訂單，請分批操作。');
  const oldVersion = Number(user.version || 0);
  const guardParams = [userId, oldVersion + 1];
  const extraCond = plan.map(() => ' AND EXISTS (SELECT 1 FROM orders WHERE id = ? AND is_deleted = 0 AND prior_paid_cents = ?)').join('');
  const extraParams = plan.flatMap((p) => [p.oid, Number(p.o.prior_paid_cents)]);
  const stmts = [claimUser(db, { userId, oldBalance, oldVersion, newBalance: walletBalance, now, extraCond, extraParams })];
  for (const p of plan) {
    stmts.push(stmt(db, `UPDATE orders SET prior_paid_cents = ?, wallet_paid_cents = wallet_paid_cents + ?, payment_status = ?, version = version + 1, updated_at = ? WHERE id = ? AND is_deleted = 0 AND ${claimGuard}`,
      [p.newPrior, p.useWallet, p.status, now, p.oid, ...guardParams]));
    if (p.useWallet > 0) {
      stmts.push(txStmtGuarded(db, classId, userId, p.oid, -p.useWallet, 'Wallet', '現金結清（錢包抵扣）', now, claimGuard, guardParams));
    }
  }
  await checkedBatch(db, stmts, 'settle-cash');
  return { settledCents: settled, walletUsedCents: walletUsed, walletBalanceCents: walletBalance };
}
