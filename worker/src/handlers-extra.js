// 次要模組 handlers：行事曆、請假、推薦、自訂欠費、更新日誌、推播訂閱、AI 辨識、學校菜單爬蟲。
// 全部為真實實作（接 D1 / 外部 API），未設定金鑰或服務不可用時回傳明確錯誤，絕不假裝成功。
import { appError, uuid, nowMs, taipeiDateString, reqStr, reqId, isValidDateStr } from './lib.js';
import { qOne, qAll, qRun, getSetting, setSetting, audit } from './db.js';
import { sendPushToClass, sendPushToUser, pushConfigured } from './push.js';

function money(c) { return Math.round(Number(c || 0)) / 100; }

async function callGemini(ctx, classId, base64, mimeType, prompt) {
  const env = ctx.env;
  const key = (await getSetting(ctx.db, classId, 'ai_gemini_key', '')) || env.GEMINI_API_KEY || '';
  if (!key) throw appError('NOT_CONFIGURED', '尚未設定 AI 辨識金鑰。請在「管理 → 設定 → AI 辨識設定」填寫 Gemini 金鑰，或設定環境變數 GEMINI_API_KEY。');
  const model = (await getSetting(ctx.db, classId, 'ai_gemini_model', '')) || env.GEMINI_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: base64 } }] }], generationConfig: { response_mime_type: 'application/json' } }) });
  if (!res.ok) throw appError('AI_FAILED', `Gemini 回應錯誤（${res.status}）。請檢查 GEMINI_API_KEY 是否有效。`);
  const j = await res.json();
  const text = j?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  try { return JSON.parse(text); } catch { throw appError('AI_FAILED', 'AI 回傳格式無法解析，請改手動新增。'); }
}
async function callOpenAI(ctx, classId, base64, mimeType, prompt) {
  const env = ctx.env;
  const key = (await getSetting(ctx.db, classId, 'ai_openai_key', '')) || env.OPENAI_API_KEY || '';
  if (!key) throw appError('NOT_CONFIGURED', '尚未設定 AI 辨識金鑰。');
  const res = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64}` } }] }], response_format: { type: 'json_object' } }) });
  if (!res.ok) throw appError('AI_FAILED', `OpenAI 回應錯誤（${res.status}）。`);
  const j = await res.json();
  try { return JSON.parse(j?.choices?.[0]?.message?.content || ''); } catch { throw appError('AI_FAILED', 'AI 回傳格式無法解析，請改手動新增。'); }
}
const MENU_PROMPT = '辨識這張菜單照片，輸出 JSON：{"items":[{"name":"品項名","price":數字元,"dish":"","options":[{"name":"選項名","price":0,"required":false,"group":""}]}]}。只輸出 JSON，不要其他文字。價格抓不到時填 0。';

// 行事曆分類（#57；舊系統 api/_actions/calendar.js CATEGORIES）
const CALENDAR_CATEGORIES = new Set(['', '考試', '作業', '活動', '其他']);
function reqCategory(v) {
  const c = String(v ?? '').trim();
  if (!CALENDAR_CATEGORIES.has(c)) throw appError('INVALID_INPUT', '行事曆分類不正確（限：考試、作業、活動、其他）。');
  return c;
}

// 更新日誌自動抓 GitHub commits（#81）：模組層 5 分鐘快取，未認證 API 有速率限制，
// 失敗（不可用／超時／非 2xx）時回空陣列、只用 DB 日誌，絕不讓整支 API 失敗。
// 失敗結果也快取 5 分鐘，避免每次請求都重打 GitHub。
let githubCommitsCache = { at: 0, commits: [] };
async function fetchGithubCommits() {
  const now = Date.now();
  if (now - githubCommitsCache.at < 5 * 60 * 1000) return githubCommitsCache.commits;
  try {
    const res = await fetch('https://api.github.com/repos/justinsung10192-cmyk/OrderingMasterMuseApp/commits?per_page=20', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ordering-master' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) { githubCommitsCache = { at: now, commits: [] }; return []; }    const commits = await res.json();
    const list = (Array.isArray(commits) ? commits : []).map((c) => {
      const msg = String(c?.commit?.message || '').trim();
      const lines = msg.split('\n');
      return {
        version: String(c?.sha || '').slice(0, 7),
        title: lines[0] || '',
        body: lines.slice(1).join('\n').trim().slice(0, 300),
        source: 'github',
        createdAt: Date.parse(c?.commit?.author?.date || '') || 0,
      };
    }).filter((e) => e.title);
    githubCommitsCache = { at: now, commits: list };
    return list;
  } catch {
    githubCommitsCache = { at: now, commits: [] };
    return [];
  }
}

export const extraActions = {
  // ---- 更新日誌 / 推薦 / 請假 / 自訂欠費 ----
  async getChangelog(_data, ctx) {
    const rows = await qAll(ctx.db, 'SELECT * FROM changelog WHERE class_id = ? ORDER BY created_at DESC LIMIT 50', [ctx.classId]);
    const manual = rows.map((r) => ({ id: r.id, version: r.version, title: r.title, body: r.body, source: r.source || 'manual', createdAt: r.created_at }));
    const git = await fetchGithubCommits();
    // 合併、依時間倒序、去重（同一訊息＋同一日期只留一筆）
    const seen = new Set();
    const merged = [];
    for (const e of [...manual, ...git]) {
      const day = new Date(Number(e.createdAt) || 0).toISOString().slice(0, 10);
      const key = `${e.title}||${day}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(e);
    }
    merged.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
    return { changelog: merged.slice(0, 50) };
  },
  async listLeave(_data, ctx) {
    const rows = await qAll(ctx.db, 'SELECT * FROM leave_requests WHERE class_id = ? AND user_id = ? ORDER BY leave_date DESC LIMIT 50', [ctx.classId, ctx.user.id]);
    return { leaves: rows.map((r) => ({ id: r.id, leaveDate: r.leave_date, reason: r.reason, status: r.status })) };
  },
  async createLeave(data, ctx) {
    const date = reqStr(data.leaveDate, 10);
    if (!isValidDateStr(date)) throw appError('INVALID_INPUT', '日期格式不正確。');
    // 請假須於當日 09:00（台北）前申請
    if (date === taipeiDateString()) {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Taipei', hour: '2-digit', hour12: false }).formatToParts(new Date());
      const hh = Number(parts.find((p) => p.type === 'hour')?.value || 0);
      if (hh >= 9) throw appError('INVALID_INPUT', '當日請假請於 09:00 前申請。');
    }
    const id = uuid();
    await qRun(ctx.db, 'INSERT INTO leave_requests (id, class_id, user_id, leave_date, reason, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [id, ctx.classId, ctx.user.id, date, reqStr(data.reason, 200), 'Pending', nowMs(), nowMs()]);
    return { ok: true, id };
  },
  async adminListLeave(_data, ctx) {
    const rows = await qAll(ctx.db, 'SELECT l.*, u.seat_no, u.student_name FROM leave_requests l JOIN users u ON u.id = l.user_id WHERE l.class_id = ? ORDER BY l.leave_date DESC LIMIT 100', [ctx.classId]);
    return { leaves: rows.map((r) => ({ id: r.id, userId: r.user_id, seatNo: r.seat_no, studentName: r.student_name, leaveDate: r.leave_date, reason: r.reason, status: r.status })) };
  },
  async adminResolveLeave(data, ctx) {
    const req = await qOne(ctx.db, 'SELECT * FROM leave_requests WHERE id = ? AND class_id = ?', [reqId(data.id), ctx.classId]);
    if (!req) throw appError('NOT_FOUND', '找不到請假申請。');
    const approve = data.approve === true;
    await qRun(ctx.db, 'UPDATE leave_requests SET status = ?, resolved_by = ?, updated_at = ? WHERE id = ?', [approve ? 'Approved' : 'Rejected', ctx.user.id, nowMs(), req.id]);
    if (approve) {
      // 批准後取消該日訂單並退費（若已繳）
      const sessions = await qAll(ctx.db, 'SELECT id FROM sessions WHERE class_id = ? AND order_date = ? AND is_deleted = 0', [ctx.classId, req.leave_date]);
      for (const s of sessions) {
        const order = await qOne(ctx.db, 'SELECT * FROM orders WHERE session_id = ? AND user_id = ? AND is_deleted = 0', [s.id, req.user_id]);
        if (order) {
          const { refundOrder } = await import('./money.js');
          await refundOrder(ctx.db, { classId: ctx.classId, userId: req.user_id, orderId: order.id, note: '請假取消退款' });
        }
      }
    }
    await sendPushToUser(ctx.db, ctx.env, req.user_id, { title: '請假申請結果', body: approve ? '你的請假已批准，當日訂單已取消退費。' : '你的請假未批准。', url: '/' });
    return { ok: true, approved: approve };
  },
  async listRecommendations(_data, ctx) {
    const rows = await qAll(ctx.db, 'SELECT * FROM menu_recommendations WHERE class_id = ? ORDER BY created_at DESC LIMIT 50', [ctx.classId]);
    return { recommendations: rows.map((r) => ({ id: r.id, storeName: r.store_name, note: r.note, createdAt: r.created_at })) };
  },
  async createRecommendation(data, ctx) {
    const storeName = reqStr(data.storeName, 60);
    if (!storeName) throw appError('INVALID_INPUT', '請填寫推薦店家名稱。');
    const id = uuid();
    await qRun(ctx.db, 'INSERT INTO menu_recommendations (id, class_id, user_id, store_name, note, created_at) VALUES (?, ?, ?, ?, ?, ?)', [id, ctx.classId, ctx.user.id, storeName, reqStr(data.note, 200), nowMs()]);
    return { ok: true, id };
  },
  async adminDeleteRecommendation(data, ctx) {
    await qRun(ctx.db, 'DELETE FROM menu_recommendations WHERE id = ? AND class_id = ?', [reqId(data.id), ctx.classId]);
    return { ok: true };
  },
  async debtList(_data, ctx) {
    const rows = await qAll(ctx.db, `SELECT d.*, cu.seat_no AS creditor_seat, cu.student_name AS creditor_name, du.seat_no AS debtor_seat, du.student_name AS debtor_name
      FROM custom_debts d
      JOIN users cu ON cu.id = d.creditor_id
      JOIN users du ON du.id = d.debtor_id
      WHERE d.class_id = ? AND (d.creditor_id = ? OR d.debtor_id = ?) ORDER BY d.created_at DESC LIMIT 100`,
      [ctx.classId, ctx.user.id, ctx.user.id]);
    return { debts: rows.map((r) => ({ id: r.id, creditorId: r.creditor_id, debtorId: r.debtor_id, creditorSeat: r.creditor_seat, creditorName: r.creditor_name, debtorSeat: r.debtor_seat, debtorName: r.debtor_name, amount: money(r.amount_cents), note: r.note, status: r.is_settled ? 'Settled' : 'Outstanding', isSettled: Boolean(r.is_settled), createdAt: r.created_at, mine: r.creditor_id === ctx.user.id })) };
  },
  async debtCreate(data, ctx) {
    // 照舊系統：以座號指定欠費對象，後端解析（前端不需列出全班帳號）
    const seatNo = reqStr(data.seatNo || '', 30);
    let debtor = null;
    if (seatNo) {
      debtor = await qOne(ctx.db, 'SELECT * FROM users WHERE class_id = ? AND (seat_no = ? OR student_no = ?) AND is_disabled = 0', [ctx.classId, seatNo, seatNo.padStart(2, '0')])
        || await qOne(ctx.db, 'SELECT * FROM users WHERE class_id = ? AND (seat_no = ? OR student_no = ?) AND is_disabled = 0', [ctx.classId, seatNo.padStart(2, '0'), seatNo]);
    } else if (data.debtorId) {
      debtor = await qOne(ctx.db, 'SELECT * FROM users WHERE id = ? AND class_id = ?', [reqId(data.debtorId), ctx.classId]);
    }
    if (!debtor || debtor.id === ctx.user.id) throw appError('INVALID_INPUT', '欠費對象不正確（不能對自己新增欠費）。');
    const amountCents = Math.round(Number(data.amount) * 100);
    if (!Number.isFinite(amountCents) || amountCents <= 0 || amountCents > 10000000) throw appError('INVALID_INPUT', '金額不正確（需大於 0、不超過 $100,000）。');
    const id = uuid();
    await qRun(ctx.db, 'INSERT INTO custom_debts (id, class_id, creditor_id, debtor_id, amount_cents, note, is_settled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)', [id, ctx.classId, ctx.user.id, debtor.id, amountCents, reqStr(data.note, 120), nowMs(), nowMs()]);
    return { ok: true, id };
  },
  async debtDelete(data, ctx) {
    const debt = await qOne(ctx.db, 'SELECT * FROM custom_debts WHERE id = ? AND class_id = ?', [reqId(data.id), ctx.classId]);
    if (!debt) throw appError('NOT_FOUND', '找不到此筆欠費。');
    if (debt.creditor_id !== ctx.user.id) throw appError('FORBIDDEN', '只有新增者可以刪除。', 403);
    await qRun(ctx.db, 'DELETE FROM custom_debts WHERE id = ?', [debt.id]);
    return { ok: true };
  },
  async debtSettle(data, ctx) {
    const debt = await qOne(ctx.db, 'SELECT * FROM custom_debts WHERE id = ? AND class_id = ?', [reqId(data.id), ctx.classId]);
    if (!debt) throw appError('NOT_FOUND', '找不到此筆欠費。');
    // 照舊系統：只有新增者（債權人）可以核銷
    if (debt.creditor_id !== ctx.user.id) throw appError('FORBIDDEN', '只有新增者可以核銷。', 403);
    await qRun(ctx.db, 'UPDATE custom_debts SET is_settled = 1, updated_at = ? WHERE id = ?', [nowMs(), debt.id]);
    return { ok: true };
  },

  // ---- 行事曆 ----
  async calendarList(data, ctx) {
    const month = reqStr(data.month || taipeiDateString().slice(0, 7), 7);
    const rows = await qAll(ctx.db, 'SELECT * FROM calendar_events WHERE class_id = ? AND event_date LIKE ? ORDER BY event_date ASC', [ctx.classId, month + '%']);
    return { events: rows.map((r) => ({ id: r.id, eventDate: r.event_date, title: r.title, description: r.description, category: r.category || '' })) };
  },
  async calendarCreate(data, ctx) {
    const date = reqStr(data.eventDate, 10);
    if (!isValidDateStr(date)) throw appError('INVALID_INPUT', '日期格式不正確。');
    const title = reqStr(data.title, 100);
    if (!title) throw appError('INVALID_INPUT', '請填寫標題。');
    const category = reqCategory(data.category);
    const id = uuid();
    await qRun(ctx.db, 'INSERT INTO calendar_events (id, class_id, event_date, title, description, category, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [id, ctx.classId, date, title, reqStr(data.description, 300), category, ctx.user.id, nowMs(), nowMs()]);
    await qRun(ctx.db, 'INSERT INTO calendar_event_logs (id, class_id, event_id, action, actor_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [uuid(), ctx.classId, id, 'create', ctx.user.id, title, nowMs()]);
    return { ok: true, id };
  },
  async calendarUpdate(data, ctx) {
    const ev = await qOne(ctx.db, 'SELECT * FROM calendar_events WHERE id = ? AND class_id = ?', [reqId(data.id), ctx.classId]);
    if (!ev) throw appError('NOT_FOUND', '找不到行事曆事件。');
    const title = reqStr(data.title, 100);
    const date = reqStr(data.eventDate, 10);
    if (!title || !isValidDateStr(date)) throw appError('INVALID_INPUT', '標題或日期不正確。');
    // category 未傳時保留原值；有傳則驗證（只允許 ''、考試、作業、活動、其他）
    const category = data.category === undefined ? ev.category || '' : reqCategory(data.category);
    await qRun(ctx.db, 'UPDATE calendar_events SET event_date = ?, title = ?, description = ?, category = ?, updated_at = ? WHERE id = ?', [date, title, reqStr(data.description, 300), category, nowMs(), ev.id]);
    await qRun(ctx.db, 'INSERT INTO calendar_event_logs (id, class_id, event_id, action, actor_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [uuid(), ctx.classId, ev.id, 'update', ctx.user.id, title, nowMs()]);
    return { ok: true };
  },
  async calendarDelete(data, ctx) {
    await qRun(ctx.db, 'DELETE FROM calendar_events WHERE id = ? AND class_id = ?', [reqId(data.id), ctx.classId]);
    await qRun(ctx.db, 'INSERT INTO calendar_event_logs (id, class_id, event_id, action, actor_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [uuid(), ctx.classId, reqId(data.id), 'delete', ctx.user.id, '', nowMs()]);
    return { ok: true };
  },
  async calendarLogs(_data, ctx) {
    const rows = await qAll(ctx.db, 'SELECT * FROM calendar_event_logs WHERE class_id = ? ORDER BY created_at DESC LIMIT 100', [ctx.classId]);
    return { logs: rows.map((r) => ({ id: r.id, eventId: r.event_id, action: r.action, actorId: r.actor_id, detail: r.detail, createdAt: r.created_at })) };
  },
  async calendarAiRecognize(data, ctx) {
    const base64 = String(data.imageBase64 || '');
    if (!base64) throw appError('INVALID_INPUT', '請上傳行事曆圖片。');
    const parsed = await callGemini(ctx, ctx.classId, base64, data.mimeType || 'image/jpeg', '辨識這張行事曆／課表圖片，輸出 JSON：{"events":[{"date":"YYYY-MM-DD","title":"事件標題","description":""}]}。只輸出 JSON。');
    return { events: Array.isArray(parsed?.events) ? parsed.events.filter((e) => isValidDateStr(e.date)).slice(0, 100) : [] };
  },

  // ---- 推播 ----
  async pushSubscribe(data, ctx) {
    const endpoint = reqStr(data.endpoint, 500);
    const p256dh = reqStr(data.keys?.p256dh || '', 200);
    const auth = reqStr(data.keys?.auth || '', 200);
    if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) throw appError('INVALID_INPUT', '推播訂閱資料不正確。');
    await qRun(ctx.db, `INSERT INTO push_subscriptions (id, user_id, endpoint, keys_json, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, keys_json = excluded.keys_json`,
      [uuid(), ctx.user.id, endpoint, JSON.stringify({ p256dh, auth }), nowMs()]);
    return { ok: true };
  },
  async pushUnsubscribe(data, ctx) {
    const endpoint = reqStr(data.endpoint || '', 500);
    if (endpoint) await qRun(ctx.db, 'DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?', [endpoint, ctx.user.id]);
    return { ok: true };
  },
  async adminGetPushStatus(_data, ctx) {
    const rows = await qAll(ctx.db, 'SELECT user_id FROM push_subscriptions WHERE user_id IN (SELECT id FROM users WHERE class_id = ?)', [ctx.classId]);
    return { ok: true, configured: pushConfigured(ctx.env), deviceCount: rows.length, userCount: new Set(rows.map((r) => r.user_id)).size };
  },
  async adminBroadcast(data, ctx) {
    const title = reqStr(data.title || '訂餐通通知', 60) || '訂餐通通知';
    const body = reqStr(data.body, 200);
    if (!body) throw appError('INVALID_INPUT', '請輸入通知內容。');
    if (!pushConfigured(ctx.env)) throw appError('NOT_CONFIGURED', '伺服器尚未設定推播金鑰，無法發送通知。');
    const result = await sendPushToClass(ctx.db, ctx.env, ctx.classId, { title, body, url: '/' });
    await audit(ctx.db, ctx.classId, ctx.user.id, 'adminBroadcast', 'class', ctx.classId, { sent: result.sent });
    return { ok: true, sent: result.sent, attempted: result.attempted };
  },

  // ---- AI 辨識（可選模組；未設定金鑰時明確報錯，不假裝成功）----
  async aiRecognizeMenu(data, ctx) {
    const base64 = String(data.imageBase64 || '');
    if (!base64) throw appError('INVALID_INPUT', '請上傳菜單照片。');
    let parsed;
    try { parsed = await callGemini(ctx, ctx.classId, base64, data.mimeType || 'image/jpeg', MENU_PROMPT); }
    catch (e) { if (e.code === 'NOT_CONFIGURED' && ctx.env.OPENAI_API_KEY) parsed = await callOpenAI(ctx, ctx.classId, base64, data.mimeType || 'image/jpeg', MENU_PROMPT); else throw e; }
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    return { items: items.slice(0, 200).map((it) => ({ name: String(it.name || '').slice(0, 80), price: Number(it.price) || 0, dish: String(it.dish || ''), options: Array.isArray(it.options) ? it.options.slice(0, 20) : [] })) };
  },
  async aiRecognizeMonthlyMenu(data, ctx) {
    // PDF 以 base64 傳入時以 Gemini 多模態辨識；本機不做 PDF 解析
    const base64 = String(data.pdfBase64 || data.imageBase64 || '');
    if (!base64) throw appError('INVALID_INPUT', '請上傳菜單檔案。');
    const monthLabel = reqStr(data.month, 7);
    const parsed = await callGemini(ctx, ctx.classId, base64, data.mimeType || 'application/pdf', `辨識這份 ${monthLabel} 月份菜單，輸出 JSON：{"entries":[{"date":"YYYY-MM-DD","items":[{"name":"品項","price":0}]}]}。只輸出 JSON。`);
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    return { entries: entries.filter((e) => isValidDateStr(e.date)).slice(0, 100) };
  },
  async aiGetSettings(_data, ctx) {
    const gemini = await getSetting(ctx.db, ctx.classId, 'ai_gemini_key', '');
    const openai = await getSetting(ctx.db, ctx.classId, 'ai_openai_key', '');
    const model = await getSetting(ctx.db, ctx.classId, 'ai_gemini_model', '');
    return { geminiConfigured: Boolean(gemini || ctx.env.GEMINI_API_KEY), openaiConfigured: Boolean(openai || ctx.env.OPENAI_API_KEY), model };
  },
  async aiSaveSettings(data, ctx) {
    if (data.geminiKey !== undefined) await setSetting(ctx.db, ctx.classId, 'ai_gemini_key', reqStr(data.geminiKey, 200));
    if (data.openaiKey !== undefined) await setSetting(ctx.db, ctx.classId, 'ai_openai_key', reqStr(data.openaiKey, 200));
    if (data.model !== undefined) await setSetting(ctx.db, ctx.classId, 'ai_gemini_model', reqStr(data.model, 60));
    return { ok: true };
  },

  // ---- 學校菜單爬蟲（雄中合作社午餐便當菜單；與舊系統相同來源）----
  async lunchCrawlVendors(_data, ctx) {
    const { vendors, month } = await loadCrawlIndex();
    return { vendors, month };
  },
  async lunchCrawlMenu(data, ctx) {
    const { vendors, month } = await loadCrawlIndex();
    const want = String(data.vendor || '').trim().replace(/\s+/g, '');
    const vendor = vendors.find((v) => v.vendor.replace(/\s+/g, '') === want) || vendors.find((v) => v.vendor.replace(/\s+/g, '').includes(want) || want.includes(v.vendor.replace(/\s+/g, ''))) || vendors[0];
    if (!vendor) throw appError('NOT_FOUND', '找不到指定廠商。');
    const res = await fetchWithTimeout(`https://webap1.kshs.kh.edu.tw/kshssso/publicWebAP/lunchList/lunchDataListDownload.aspx?DLKey=${encodeURIComponent(vendor.dlKey)}&inline=1`, {}, 30000);
    if (!res.ok) throw appError('CRAWL_FAILED', `下載菜單失敗（${res.status}）。`);
    const buf = await res.arrayBuffer();
    if (!buf.byteLength) throw appError('CRAWL_FAILED', '下載的菜單檔案為空。');
    const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
    const monthLabel = /^\d{4}-\d{2}$/.test(data.month || '') ? data.month : month;
    if (!monthLabel) throw appError('INVALID_INPUT', '無法判斷菜單月份。');
    const parsed = await callGemini(ctx, ctx.classId, b64, 'application/pdf', `辨識這份 ${monthLabel} 月份菜單，輸出 JSON：{"entries":[{"date":"YYYY-MM-DD","items":[{"name":"品項","price":0}]}]}。只輸出 JSON。`);
    const defaultPrice = data.defaultPrice !== undefined ? Number(data.defaultPrice) : 65;
    const entries = (Array.isArray(parsed?.entries) ? parsed.entries : []).map((e) => ({ date: e.date, items: (e.items || []).map((i) => ({ ...i, price: Number(i.price) > 0 ? Number(i.price) : defaultPrice })) }));
    return { vendors, vendor: vendor.vendor, month: monthLabel, entries };
  },
};

async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal: c.signal }); } finally { clearTimeout(t); }
}
async function loadCrawlIndex() {
  let res;
  try { res = await fetchWithTimeout('https://webap1.kshs.kh.edu.tw/kshssso/publicWebAP/lunchList/index.aspx'); }
  catch { throw appError('CRAWL_FAILED', '無法連線到學校菜單網站，請稍後再試。'); }
  if (!res.ok) throw appError('CRAWL_FAILED', `學校菜單網站回應錯誤（${res.status}）。`);
  const html = await res.text();
  const decode = (s) => String(s || '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim();
  const vendors = [];
  for (const row of html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
    const tds = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    if (tds.length < 6) continue;
    const vendor = decode(tds[4].replace(/<[^>]+>/g, ''));
    const dlKey = (tds[5].match(/DLKey=(\d+)/) || [])[1] || '';
    if (vendor && dlKey) vendors.push({ vendor, dlKey });
  }
  if (!vendors.length) throw appError('CRAWL_FAILED', '找不到任何廠商菜單資料，網站格式可能已變更。');
  const yearMatch = html.match(/ddlYearList[^>]*>([\s\S]*?)<\/select>/);
  const monthMatch = html.match(/ddlMonthList[^>]*>([\s\S]*?)<\/select>/);
  const year = yearMatch ? (yearMatch[1].match(/<option[^>]*selected[^>]*value="(\d+)"/i) || [])[1] || '' : '';
  const month = monthMatch ? (monthMatch[1].match(/<option[^>]*selected[^>]*value="(\d+)"/i) || [])[1] || '' : '';
  return { vendors, month: year && month ? `${year}-${String(Number(month)).padStart(2, '0')}` : '' };
}
