// OrderingMasterMuseApp Worker：POST /api/gas（與舊系統相同合約 {action, data, token}，
// 前端與舊流程不需改呼叫方式）+ GET /api/health + Workers Cron Triggers 提醒。
// 權限模型：PUBLIC 動作不需登入；ADMIN 動作需 Admin；Teacher 僅能用行事曆與個人設定。
// CORS：只允許 ALLOWED_ORIGINS（環境變數，以逗號分隔）；未設定時不回 Access-Control-Allow-Origin。
import { AppError, appError, jsonResponse, corsHeaders, taipeiDateString, taipeiLocalToMs, weekLabelOf } from './lib.js';
import { qOne, qAll, qRun, getSetting, setSetting, audit } from './db.js';
import { recordAdminActivity, evaluateTempAdmin, isTempAdminUser, TEMP_ADMIN_FORBIDDEN } from './roles.js';
import { validateSession } from './auth.js';
import { coreActions } from './handlers-core.js';
import { adminActions } from './handlers-admin.js';
import { extraActions } from './handlers-extra.js';
import { sendPushToClass, sendPushToUser, pushConfigured } from './push.js';

const HANDLERS = { ...coreActions, ...adminActions, ...extraActions };
const PUBLIC = new Set(['getPublicConfig', 'login']); // completeSetup 需登入（以預設密碼登入後、must_change_password 狀態下呼叫），照舊系統
const TEACHER_ALLOWED = new Set([
  'getBootstrap', 'getMe', 'getSession', 'getChangelog', 'getAnnualReport',
  'calendarList', 'calendarCreate', 'calendarUpdate', 'calendarDelete', 'calendarLogs',
  'completeSetup', 'updateProfile', 'changePassword', 'logout',
  'pushSubscribe', 'pushUnsubscribe',
]);
const ADMIN = new Set([
  'adminSaveSession', 'adminUpdateSessionCutoff', 'adminUpdateSessionDate', 'adminSetWeekCutoff',
  'adminCloseSession', 'adminReopenSession', 'adminDeleteSession', 'adminPublishWeek', 'adminSetHoliday', 'adminRemoveHoliday',
  'adminGetWeekSchedule', 'adminCatalog', 'adminSaveStore', 'adminDeleteStore', 'adminSaveMenuItem',
  'adminDeleteMenuItem', 'adminSetItemActive', 'adminBatchSaveMenuItems', 'adminBatchAdjustPrice',
  'adminTopUp', 'adminSettleCash', 'adminPreviewSettleAll', 'adminSettleAll', 'adminPartialPay', 'adminPreviewSettleWeek', 'adminSettleWeek', 'adminManualBalance',
  'adminResolveVerification', 'adminResolvePin', 'adminResolveSeat', 'adminConfirmPickup',
  'adminGetDashboard', 'adminGetDaySummary', 'adminGetActivityLog', 'adminListUsers', 'adminCreateUser',
  'adminSetUserDisabled', 'adminDeleteUser', 'adminResetPassword', 'adminSetRole', 'adminGetSettings',
  'adminSaveSettings', 'adminGetOverdueList', 'adminResetAllData', 'adminResolveSeat',
  'adminSaveRecurring', 'adminClearRecurring', 'aiRecognizeMenu', 'aiRecognizeMonthlyMenu',
  'adminImportMonthlyMenu', 'adminImportVendorMenu', 'calendarAiRecognize', 'adminGetDailyMenus', 'adminDeleteDailyMenu',
  'adminDeleteDailyMenuItem', 'adminClearDailyMenus', 'adminCancelOrder', 'adminGetOrderContext',
  'adminEditOrder', 'adminExportBackup', 'adminSetDutyExempt', 'adminSetDuty', 'adminClearDuty',
  'adminRestoreBackup', 'adminBroadcast', 'adminGetPushStatus', 'calendarLogs', 'aiGetSettings',
  'aiSaveSettings', 'lunchCrawlVendors', 'lunchCrawlMenu', 'adminGetTreatSessions', 'adminListLeave', 'adminResolveLeave',
  'adminDeleteRecommendation', 'adminAddChangelog', 'adminDeleteChangelog', 'adminSetTempAdminAuthorized',
]);

// 硬性門檻（後端強制）：未開啟通知（帳號無任何有效推播訂閱）者不得執行主要寫入操作。
// 豁免：登入/首次設定/公開設定/登出/bootstrap 與唯讀查詢/推播訂閱與取消/個人帳號設定，
// 避免鎖死無法自救。standalone（是否從桌面圖示開啟）無法由後端驗證，由前端門檻把關。
// Cron 為系統內部工作，不經此路由，不受影響。
const PUSH_GATE_EXEMPT = new Set([
  'getPublicConfig', 'login', 'completeSetup', 'logout', 'getBootstrap', 'getMe',
  'pushSubscribe', 'pushUnsubscribe', 'updateProfile', 'changePassword',
  // 唯讀查詢
  'getSession', 'getVotes', 'getWalletHistory', 'debtList', 'calendarList', 'calendarLogs',
  'listLeave', 'listRecommendations', 'getChangelog', 'getAnnualReport',
  'adminGetWeekSchedule', 'adminCatalog', 'adminGetDashboard', 'adminGetDaySummary',
  'adminGetActivityLog', 'adminListUsers', 'adminGetSettings', 'adminGetOverdueList',
  'adminGetDailyMenus', 'adminGetTreatSessions', 'adminListLeave', 'adminGetPushStatus',
  'adminPreviewSettleAll', 'adminPreviewSettleWeek', 'adminResolvePin', 'adminResolveSeat',
  'officerGetTodayOrders', 'getTempAdminStatus',
  'adminResolveVerification', 'aiGetSettings',
]);
async function requirePushSubscription(db, user) {
  const row = await qOne(db, 'SELECT id FROM push_subscriptions WHERE user_id = ? LIMIT 1', [user.id]);
  if (!row) throw appError('PUSH_REQUIRED', '請先釘選到桌面並開啟通知，才能使用訂餐通。', 403);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = corsHeaders(env, req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      if (req.method === 'GET' && url.pathname === '/api/health') {
        return jsonResponse({ ok: true, service: 'ordering-master-api', version: '1.0.0', time: new Date().toISOString() }, 200, cors);
      }
      if (req.method !== 'POST' || url.pathname !== '/api/gas') {
        return jsonResponse({ ok: false, error: '找不到此 API。', code: 'NOT_FOUND' }, 404, cors);
      }
      const ctype = (req.headers.get('Content-Type') || '').toLowerCase();
      if (!ctype.includes('application/json')) throw appError('INVALID_INPUT', '請求格式不正確（需 application/json）。');
      // payload 上限：一般動作 1MB；AI 辨識（base64 圖片/PDF）放寬至 22MB
      const declaredLen = Number(req.headers.get('Content-Length') || 0);
      let body;
      try { body = await req.json(); } catch { throw appError('INVALID_INPUT', '請求格式不正確。'); }
      const action = body?.action;
      const AI_ACTIONS = new Set(['aiRecognizeMenu', 'aiRecognizeMonthlyMenu', 'calendarAiRecognize', 'adminRestoreBackup']);
      const maxBytes = AI_ACTIONS.has(action) ? 22 * 1024 * 1024 : 1024 * 1024;
      if (declaredLen > maxBytes) throw appError('INVALID_INPUT', '請求資料過大。', 413);
      const data = (body?.data && typeof body.data === 'object' && !Array.isArray(body.data)) ? body.data : {};
      const token = typeof body?.token === 'string' ? body.token : '';
      if (!action || typeof action !== 'string' || !Object.hasOwn(HANDLERS, action)) throw appError('NOT_FOUND', '未知的動作。', 404);
      const ip = req.headers.get('CF-Connecting-IP') || req.headers.get('X-Forwarded-For') || 'unknown';
      const context = { db: env.DB, env, token, ip, classId: 'demo' };
      if (!PUBLIC.has(action)) {
        context.user = await validateSession(env.DB, token);
        context.classId = context.user.class_id || 'demo';
        if (context.user.role === 'Admin') await recordAdminActivity(env.DB, context.classId, context.user.id);
        // 臨時管理員評估（幹部授權人/管理員）：啟動/失效 audit 與推播在此觸發
        context.tempAdmin = null; context.isTempAdmin = false;
        if (context.user.role === 'Admin' || context.user.role === 'Officer') {
          context.tempAdmin = await evaluateTempAdmin(env.DB, env, context.classId).catch(() => null);
          context.isTempAdmin = isTempAdminUser(context.user, context.tempAdmin);
        }
        const effectiveAdmin = context.user.role === 'Admin' || context.isTempAdmin;
        if (context.isTempAdmin && TEMP_ADMIN_FORBIDDEN.has(action)) {
          throw appError('FORBIDDEN', '臨時管理員不可執行此操作（權限/帳號刪除/清除還原/敏感設定僅限管理員）。', 403);
        }
        if ((action === 'officerGetTodayOrders' || action === 'getTempAdminStatus')
          && !['Officer', 'Admin'].includes(context.user.role)) {
          throw appError('FORBIDDEN', '僅幹部與管理員可查閱。', 403);
        }
        if (ADMIN.has(action) && !effectiveAdmin && !(context.user.role === 'Teacher' && action === 'calendarLogs')) throw appError('FORBIDDEN', '需要管理員權限。', 403);
        if (context.user.role === 'Teacher' && !TEACHER_ALLOWED.has(action)) throw appError('FORBIDDEN', '師長帳號僅能使用行事曆與個人設定。', 403);
        // 首次設定未完成者：除完成設定相關動作外，一律擋下（舊系統只在 completeSetup 檢查，
        // 但 getBootstrap 等動作會讓未改密碼者繼續使用；新版在路由層統一擋）
        if (context.user.must_change_password && !['completeSetup', 'logout', 'getPublicConfig'].includes(action)) {
          throw appError('MUST_CHANGE_PASSWORD', '請先完成首次設定（設定姓名與新密碼）。', 403);
        }
        if (!context.user.must_change_password && !PUSH_GATE_EXEMPT.has(action)) {
          await requirePushSubscription(env.DB, context.user);
        }
      }
      const result = await HANDLERS[action](data, context);
      if (context.isTempAdmin && !PUSH_GATE_EXEMPT.has(action)) {
        await audit(env.DB, context.classId, context.user.id, 'tempAdminAction', 'action', action, { action, tempAdmin: true }).catch(() => {});
      }
      return jsonResponse({ ok: true, data: result }, 200, cors);
    } catch (e) {
      if (e instanceof AppError) return jsonResponse({ ok: false, error: e.message, code: e.code }, e.status || 400, cors);
      // DB 約束違反（migration 0004 起 FK/CHECK/UNIQUE 全面強制）轉結構化錯誤，
      // 不回 500、不洩漏 SQL 細節（CHECK 訊息含約束表達式，絕不可原樣回傳）。
      const msg = String(e?.message || '');
      if (msg.includes('FOREIGN KEY constraint failed')) {
        return jsonResponse({ ok: false, error: '參照的資料不存在或已被刪除，請重新整理後再試。', code: 'FK_CONFLICT' }, 409, cors);
      }
      if (msg.includes('CHECK constraint failed')) {
        return jsonResponse({ ok: false, error: '資料不符合允許範圍，請確認後再試。', code: 'INVALID_INPUT' }, 400, cors);
      }
      if (msg.includes('UNIQUE constraint failed')) {
        return jsonResponse({ ok: false, error: '資料已存在或與現有資料衝突。', code: 'DUPLICATE' }, 409, cors);
      }
      console.error('worker error', e);
      return jsonResponse({ ok: false, error: '系統暫時無法完成此操作。', code: 'INTERNAL' }, 500, cors);
    }
  },

  // Workers Cron Triggers（每小時）：訂餐開始補發、即將截止提醒、欠繳催繳、
  // 行事曆提醒（#59）、固定店家補展開（#19）。推播步驟需 VAPID，未設定時只跑補展開。
  // 舊系統用 Supabase pg_cron + pg_net 呼叫 /api/cron?secret=…；新版改 Cron Triggers，
  // 不再把 secret 放 URL。
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env));
  },
};

async function runCron(env) {
  const db = env.DB;
  // 臨時管理員 10:00 啟動 / 14:00 失效（audit + 推播）；每小時 Cron 觸發
  try {
    const clsRows = await qAll(db, 'SELECT class_id FROM classes');
    for (const c of clsRows) await evaluateTempAdmin(db, env, c.class_id).catch(() => {});
  } catch (_) {}
  const now = Date.now();
  const result = { startNotices: 0, cutoffReminders: 0, overdueReminders: 0, calendarReminders: 0, materialized: 0, pushConfigured: pushConfigured(env) };
  // 推播步驟（1–4）需 VAPID；未設定時跳過推播，但第 5 步固定店家補展開仍要跑
  // （舊系統 api/cron.js 的 materializeRecurring 不依賴推播設定，每小時無條件執行）。
  if (result.pushConfigured) {
    try {
      // 1) 訂餐開始（已開放但未通知）
      const startSessions = await qAll(db, `SELECT s.* FROM sessions s WHERE s.is_open = 1 AND s.closed_at IS NULL AND s.is_deleted = 0 AND s.start_notice_sent = 0 AND s.cutoff_at > ? AND s.order_date >= ?
          AND EXISTS (SELECT 1 FROM menu_items mi WHERE mi.class_id = s.class_id AND mi.store_id = s.store_id AND mi.is_deleted = 0 AND mi.is_active = 1 AND (mi.menu_date = '1970-01-01' OR mi.menu_date = s.order_date))
          ORDER BY s.cutoff_at ASC LIMIT 50`, [now, taipeiDateString(now)]);
      for (const s of startSessions) {
        const store = await qOne(db, 'SELECT name FROM stores WHERE id = ?', [s.store_id]);
        await sendPushToClass(db, env, s.class_id, { title: '訂餐開始囉！', body: `「${store?.name || '訂餐'}」${s.order_date} 已開放訂餐。`, url: '/' });
        await qRun(db, 'UPDATE sessions SET start_notice_sent = 1 WHERE id = ?', [s.id]);
        result.startNotices++;
      }
      // 2) 即將截止（1 小時內）
      const horizon = now + 60 * 60 * 1000;
      const cutoffSessions = await qAll(db, 'SELECT * FROM sessions WHERE is_open = 1 AND closed_at IS NULL AND is_deleted = 0 AND cutoff_reminder_sent = 0 AND cutoff_at <= ? AND cutoff_at > ?', [horizon, now]);
      const userIds = new Set();
      for (const s of cutoffSessions) {
        const orders = await qAll(db, 'SELECT user_id FROM orders WHERE session_id = ? AND is_deleted = 0', [s.id]);
        for (const o of orders) userIds.add(o.user_id);
      }
      for (const uid of userIds) {
        await sendPushToUser(db, env, uid, { title: '訂餐即將截止', body: '你的訂餐將於 1 小時內截止，記得確認訂單。', url: '/' });
        result.cutoffReminders++;
      }
      for (const s of cutoffSessions) await qRun(db, 'UPDATE sessions SET cutoff_reminder_sent = 1 WHERE id = ?', [s.id]);
      // 3) 欠繳催繳（截止超過 24 小時仍未結清；依班級設定的間隔節流）
      const classes = await qAll(db, 'SELECT * FROM classes');
      for (const cls of classes) {
        const remindHours = Number(cls.overdue_remind_hours || 24);
        const lastRow = await qOne(db, "SELECT value FROM app_settings WHERE class_id = ? AND key = 'last_overdue_reminder'", [cls.class_id]);
        const lastTs = lastRow ? Date.parse(lastRow.value) : 0;
        if (lastTs && now - lastTs < remindHours * 3600 * 1000) continue;
        const threshold = now - 24 * 3600 * 1000;
        // 以未結清 partial index 為驅動表（EXISTS 查場次截止）：三學年合成資料
        // 實測 JOIN 寫法 planner 改由全部場次驅動需 16ms，此寫法約 2ms 且不隨歷史成長。
        const unpaid = await qAll(db, `SELECT DISTINCT o.user_id FROM orders o
          WHERE o.class_id = ? AND o.is_deleted = 0
          AND o.payment_status IN ('UnpaidCash','PartiallyPaid')
          AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = o.session_id
            AND s.class_id = ? AND s.is_deleted = 0 AND s.cutoff_at < ?)
          LIMIT 200`, [cls.class_id, cls.class_id, threshold]);
        if (!unpaid.length) continue;
        for (const u of unpaid) {
          await sendPushToUser(db, env, u.user_id, { title: '午餐費用提醒', body: '你還有超過 24 小時未結清的午餐費用，請記得繳交。', url: '/' });
          result.overdueReminders++;
        }
        await qRun(db, `INSERT INTO app_settings (id, class_id, key, value, updated_at) VALUES (?, ?, 'last_overdue_reminder', ?, ?) ON CONFLICT(class_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          [crypto.randomUUID(), cls.class_id, new Date(now).toISOString(), now]);
      }
      // 4) 行事曆提醒（#59）：台灣時間 8:00 後，對隔天有考試／作業者全班推播一次。
      //    以 app_settings.last_calendar_reminder（值為隔天日期 YYYY-MM-DD）節流，當天只提醒一次。
      //    照舊系統 api/cron.js 第 4 步：無論當天有無事件都寫入，否則每小時都會重查。
      try {
        const taiwanNow = new Date(now + 8 * 3600 * 1000);
        if (taiwanNow.getUTCHours() >= 8) {
          const tomorrow = new Date(now + 8 * 3600 * 1000);
          tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
          const tomorrowDate = tomorrow.toISOString().slice(0, 10);
          for (const cls of classes) {
            const lastCalendar = await getSetting(db, cls.class_id, 'last_calendar_reminder', '');
            if (lastCalendar === tomorrowDate) continue;
            const events = await qAll(db, "SELECT * FROM calendar_events WHERE class_id = ? AND event_date = ? AND category IN ('考試','作業')", [cls.class_id, tomorrowDate]);
            if (events.length) {
              const titles = [...new Set(events.map((e) => e.title))].slice(0, 5).join('、');
              await sendPushToClass(db, env, cls.class_id, {
                title: '明天有考試／作業',
                body: `${tomorrowDate.slice(5).replace('-', '/')}：${titles}${events.length > 5 ? ' 等' : ''}`,
                url: '/',
              });
              result.calendarReminders += events.length;
            }
            await setSetting(db, cls.class_id, 'last_calendar_reminder', tomorrowDate);
          }
        }
      } catch (e) {
        // 分類欄位未遷移等問題不可擋住後面的固定店家補展開
        console.error('cron calendar reminder error', e);
      }
    } catch (e) {
      console.error('cron error', e);
    }
  }
  // 5) 固定店家補展開（#19）：對每個 is_active=1 的 recurring_menu，把未來 14 天內
  //    尚未產生的場次補產生（放假除外、已有場次不重複、is_open=1、start_notice_sent=1）。
  //    邏輯對照 adminSaveRecurring 的展開迴圈；不依賴 VAPID，每小時都跑。
  try {
    const recurring = await qAll(db, 'SELECT r.* FROM recurring_menu r JOIN stores st ON st.class_id = r.class_id AND st.id = r.store_id WHERE r.is_active = 1 AND st.is_deleted = 0 AND st.is_active = 1');
    if (recurring.length) {
      const holidays = await qAll(db, 'SELECT class_id, holiday_date FROM holidays WHERE holiday_date >= ?', [taipeiDateString(now)]);
      const holidaySet = new Set(holidays.map((h) => `${h.class_id}:${h.holiday_date}`));
      const today = taipeiDateString(now);
      for (const rec of recurring) {
        const cutoffTime = String(rec.cutoff_time || '');
        if (!/^\d{2}:\d{2}$/.test(cutoffTime)) continue;
        for (let i = 0; i < 14; i++) {
          const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + i);
          const dateStr = d.toISOString().slice(0, 10);
          if (holidaySet.has(`${rec.class_id}:${dateStr}`)) continue;
          const cutoffMs = taipeiLocalToMs(dateStr, cutoffTime);
          if (!cutoffMs || cutoffMs <= now) continue;
          // 單句 INSERT ... WHERE NOT EXISTS 原子防重複（check-then-insert 有競態）
          const ins = await qRun(db, `INSERT INTO sessions (id, class_id, store_id, order_date, cutoff_at, cutoff_iso, week_label, is_open, is_treat, treat_cap_cents, treat_used_cents, start_notice_sent, cutoff_reminder_sent, is_deleted, created_at, updated_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 0, 1, 0, 0, ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE class_id = ? AND store_id = ? AND order_date = ? AND is_deleted = 0)`,
            [crypto.randomUUID(), rec.class_id, rec.store_id, dateStr, cutoffMs, new Date(cutoffMs).toISOString(), weekLabelOf(dateStr), now, now, rec.class_id, rec.store_id, dateStr]);
          result.materialized += ins.meta?.changes || 0;
        }
      }
    }
  } catch (e) {
    console.error('cron materialize error', e);
  }
  // 6) 過期資料清理（避免 auth_tokens/核銷/冪等鍵/限流紀錄無界成長）
  // 每句以 id/key 子查詢 LIMIT 1000 有界執行：停機久了累積再多，單句也不會
  // 無界掃描/刪除拖慢整點工作；每小時跑一次，1000 筆/時綽綽有餘。
  // 查詢皆有對應索引（expires_at / (status, expires_at) / created_at / updated_at）。
  try {
    await qRun(db, 'DELETE FROM auth_tokens WHERE id IN (SELECT id FROM auth_tokens WHERE expires_at < ? LIMIT 1000)', [now]);
    await qRun(db, "DELETE FROM verification_records WHERE id IN (SELECT id FROM verification_records WHERE status IN ('Resolved','Expired') AND expires_at < ? LIMIT 1000)", [now - 30 * 24 * 3600 * 1000]);
    await qRun(db, "UPDATE verification_records SET status = 'Expired' WHERE id IN (SELECT id FROM verification_records WHERE status = 'Pending' AND expires_at < ? LIMIT 1000)", [now]);
    await qRun(db, 'DELETE FROM idempotency_keys WHERE key IN (SELECT key FROM idempotency_keys WHERE created_at < ? LIMIT 1000)', [now - 7 * 24 * 3600 * 1000]);
    await qRun(db, 'DELETE FROM login_attempts WHERE key IN (SELECT key FROM login_attempts WHERE updated_at < ? AND locked_until < ? LIMIT 1000)', [now - 24 * 3600 * 1000, now]);
  } catch (e) {
    console.error('cron cleanup error', e);
  }
  return result;
}
