// 共用工具：錯誤、時間（Asia/Taipei）、金錢（分）、雜湊、隨機碼
// 台灣時間一律用 Intl.DateTimeFormat timeZone Asia/Taipei；週別基準與舊系統一致。

export class AppError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
export const appError = (code, message, status = 400) => new AppError(code, message, status);
export const nowMs = () => Date.now();
export const uuid = () => crypto.randomUUID();
export const roundCents = (dollars) => Math.round(Number(dollars || 0) * 100);
export const centsToDollars = (cents) => Math.round(Number(cents || 0)) / 100;

export function sha256Hex(text) {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)))
    .then((b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join(''));
}
export function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
export function randomHex(bytes = 32) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((x) => x.toString(16).padStart(2, '0')).join('');
}
export function randomDigits(n = 6) {
  let s = '';
  const buf = crypto.getRandomValues(new Uint8Array(n));
  for (let i = 0; i < n; i++) s += String(buf[i] % 10);
  return s;
}
export function randomCode(n = 8) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  const buf = crypto.getRandomValues(new Uint8Array(n));
  for (let i = 0; i < n; i++) s += alphabet[buf[i] % alphabet.length];
  return s;
}

// ---- 台灣時間 ----
const TZ = 'Asia/Taipei';
const dtf = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
export function taipeiDateString(ms = Date.now()) {
  return dtf.format(new Date(ms)); // YYYY-MM-DD
}
export function taipeiParts(ms = Date.now()) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(ms));
  const o = {};
  for (const x of p) o[x.type] = x.value;
  return o;
}
// 把「台灣本地日期 + HH:MM」轉成 UTC epoch ms（datetime-local 無時區的正確做法）
export function taipeiLocalToMs(dateStr, hhmm) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = String(hhmm || '00:00').split(':').map(Number);
  // 先以 UTC 猜一個時間，再用該時刻的台北偏移校正（台灣無夏令時，固定 +8h）
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  return guess - 8 * 3600 * 1000;
}
// 截止時間解析：接受 "HH:mm"（以 dateStr 當日、台灣時間）、"YYYY-MM-DDTHH:MM"（台灣時間）、ISO（含時區）。
// 舊系統的 adminSaveSession/adminSetWeekCutoff/adminUpdateSessionCutoff 傳的都是 HH:mm；
export function cutoffMsForDate(dateStr, value) {
  const raw = String(value || '').trim();
  const hm = raw.match(/^(\d{1,2}):(\d{2})$/);
  if (hm && isValidDateStr(dateStr)) {
    const hh = Number(hm[1]), mm = Number(hm[2]);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    return taipeiLocalToMs(dateStr, `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`);
  }
  return parseCutoff(raw);
}
export function parseCutoff(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(raw)) { const t = new Date(raw).getTime(); return Number.isFinite(t) ? t : null; }
  // datetime-local：YYYY-MM-DDTHH:MM，視為台灣時間；日期須真實存在、時分須在範圍內
  const mm = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (!mm) return null;
  const dateStr = `${mm[1]}-${mm[2]}-${mm[3]}`;
  if (!isValidDateStr(dateStr) || Number(mm[4]) > 23 || Number(mm[5]) > 59) return null;
  return taipeiLocalToMs(dateStr, `${mm[4]}:${mm[5]}`);
}
// 嚴格 HH:mm（00:00–23:59）；不合法回 null
export function reqTime(v) {
  const m = String(v ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`;
}
// 週一為週首的週標籤 YYYY-Www（以台北日期為準）。
// 必須與舊系統完全一致：W1 的週一是「1 月 1 日所在週的週一」（可落在前一年 12 月底），
// 不是 1 月 1 日之後的第一個週一。2026 年若用後者，12/14 會被算成 W50，
// 與遷移資料的 W51 差一週，排程／公布／投票全部錯位（2026-12-13 大複查根因）。
export function mondayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay(); // 0 Sun
  const diff = day === 0 ? -6 : 1 - day;
  dt.setUTCDate(dt.getUTCDate() + diff);
  return dt.toISOString().slice(0, 10);
}
function firstMondayOfYear(year) {
  const jan1 = new Date(Date.UTC(year, 0, 1));
  jan1.setUTCDate(jan1.getUTCDate() + (1 - jan1.getUTCDay()));
  return jan1;
}
export function weekLabelOf(dateStr) {
  const monday = mondayOf(dateStr);
  const year = Number(monday.slice(0, 4));
  const week = Math.floor((Date.parse(monday + 'T00:00:00Z') - firstMondayOfYear(year).getTime()) / (7 * 86400000)) + 1;
  return `${year}-W${week}`;
}
export function currentWeekLabel() { return weekLabelOf(taipeiDateString()); }
export function shiftWeekLabel(weekLabel, weeks) {
  const dates = weekDates(weekLabel);
  if (!dates.length) return '';
  const d = new Date(dates[0] + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + weeks * 7);
  return weekLabelOf(d.toISOString().slice(0, 10));
}
export function nextWeekLabel() {
  const monday = mondayOf(taipeiDateString());
  const dt = new Date(monday + 'T00:00:00Z');
  dt.setUTCDate(dt.getUTCDate() + 7);
  return weekLabelOf(dt.toISOString().slice(0, 10));
}
export function weekDates(weekLabel) {
  const m = /^(\d{4})-W(\d{1,2})$/.exec(String(weekLabel || ''));
  if (!m) return [];
  const year = Number(m[1]); const week = Number(m[2]);
  if (week < 1 || week > 53) return [];
  const monday = firstMondayOfYear(year);
  monday.setUTCDate(monday.getUTCDate() + (week - 1) * 7);
  // 跨年週的週一可能在前一年；但若已落到下一年，代表該年沒有這一週（如 2026-W54 形式）。
  if (monday.getUTCFullYear() > year) return [];
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday.getTime() + i * 86400000);
    return d.toISOString().slice(0, 10);
  });
}
export function isValidWeekLabel(weekLabel) { return weekDates(weekLabel).length === 7; }
export const WEEKDAY_ZH = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
export function weekdayName(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  return WEEKDAY_ZH[d.getUTCDay()] || '';
}

// ---- 密碼：PBKDF2-SHA256 100k，WebCrypto（Workers 可用）----
// 與舊系統演算法完全相容：舊系統 Node 端 crypto.pbkdf2Sync(password, salt字串, 100000, 32, 'sha256')，
// salt 是「16 進位字串本身」當 UTF-8 位元組（不是 hex 解碼後的位元組）。
// 已驗證：PBKDF2('lunch1234', '3f9c2e7a1b5d8f0e6a4c2b8d9e7f1a3c') =
// ebcc41fc7a43d42d6b6b61b1817574e0ec01880db44ae9a58c926b883d03e537，與舊種子雜湊一致。
// 因此舊雜湊值遷移後可直接沿用登入；新密碼的 salt 仍是每人隨機（createPassword）。
export async function hashPassword(password, saltHex) {
  const salt = new TextEncoder().encode(String(saltHex));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256);
  return [...new Uint8Array(bits)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
export async function createPassword(password) {
  if (!password || String(password).length < 8 || String(password).length > 128) throw appError('WEAK_PASSWORD', '密碼須為 8–128 個字元。');
  const salt = randomHex(16);
  return { salt, hash: await hashPassword(password, salt) };
}
export async function verifyPassword(user, password) {
  if (!user?.password_hash || !user?.salt) return false;
  const expected = await hashPassword(password, user.salt);
  return timingSafeEqualHex(expected, user.password_hash);
}

// ---- 輸入驗證 ----
export function reqStr(v, max = 200) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' && !(typeof v === 'number' && Number.isFinite(v))) throw appError('INVALID_INPUT', '輸入格式不正確。');
  const s = String(v).trim();
  if (s.length > max) throw appError('INVALID_INPUT', '輸入過長。');
  return s;
}
export function reqInt(v, min, max, name = '數值') {
  if (typeof v === 'boolean' || Array.isArray(v) || (v !== null && typeof v === 'object')) throw appError('INVALID_INPUT', `${name}不正確。`);
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw appError('INVALID_INPUT', `${name}不正確。`);
  return n;
}
// 金額（元）→ 整數分：只接受數字或數字字串、至多 2 位小數；布林/陣列/物件/NaN 一律拒絕
export function reqMoney(v, { min = 0, max = 10000000, allowZero = false, allowNegative = false, name = '金額' } = {}) {
  if (typeof v !== 'number' && typeof v !== 'string') throw appError('INVALID_INPUT', `${name}不正確。`);
  const n = Number(v);
  if (!Number.isFinite(n)) throw appError('INVALID_INPUT', `${name}不正確。`);
  const cents = Math.round(n * 100);
  if (Math.abs(n * 100 - cents) > 1e-6) throw appError('INVALID_INPUT', `${name}至多到小數第二位。`);
  if (!allowNegative && cents < 0) throw appError('INVALID_INPUT', `${name}不可為負。`);
  if (!allowZero && cents === 0) throw appError('INVALID_INPUT', `${name}不可為 0。`);
  if (cents < min || cents > max) throw appError('INVALID_INPUT', `${name}超出允許範圍。`);
  return cents;
}
// 布林欄位嚴格檢查：字串 "false" 不可被當成 true
export function reqBool(v, def = false, name = '選項') {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') throw appError('INVALID_INPUT', `${name}格式不正確。`);
  return v;
}
// 客製選項正規化：元素須為物件、名稱非空、價格整數分且 >= 0（防浮點/負價混入）
export function normalizeOptions(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw appError('INVALID_INPUT', '客製選項格式不正確。');
  return raw.slice(0, 30).map((o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw appError('INVALID_INPUT', '客製選項格式不正確。');
    const name = reqStr(o.name, 40);
    if (!name) throw appError('INVALID_INPUT', '客製選項名稱不可空白。');
    const priceCents = o.priceCents !== undefined ? reqInt(o.priceCents, 0, 10000000, '選項價格') : reqMoney(o.price ?? 0, { allowZero: true, name: '選項價格' });
    return { name, priceCents, required: reqBool(o.required, false, '必選設定'), group: reqStr(o.group || '', 40) };
  });
}
export function reqId(v, name = 'id') {
  const s = reqStr(v, 64);
  if (!s) throw appError('INVALID_INPUT', `${name}不正確。`);
  return s;
}
export function isValidDateStr(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

// ---- 訂單金額計算（不信任前端金額；與舊 serialize.computeOrderItems 同規則）----
export function computeOrderItems(menuItems, selections) {
  if (!Array.isArray(selections) || !selections.length) throw appError('INVALID_INPUT', '請至少選擇一項餐點。');
  if (selections.length > 20) throw appError('INVALID_INPUT', '單次最多可選擇 20 項餐點。');
  const byId = new Map(menuItems.map((i) => [String(i.id), i]));
  const used = new Set();
  const items = selections.map((sel) => {
    if (!sel || typeof sel !== 'object' || Array.isArray(sel)) throw appError('INVALID_INPUT', '餐點資料不正確。');
    const itemId = String(sel?.itemId || '');
    const quantity = typeof sel?.quantity === 'boolean' ? NaN : Number(sel?.quantity);
    const item = byId.get(itemId);
    if (!item) throw appError('INVALID_INPUT', '餐點資料不正確。');
    if (used.has(itemId)) throw appError('INVALID_INPUT', '相同餐點請直接調整數量。');
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw appError('INVALID_INPUT', '每項餐點數量須為 1–99。');
    used.add(itemId);
    const options = Array.isArray(item.options) ? item.options : [];
    const optionIndexes = Array.isArray(sel?.optionIndexes) ? sel.optionIndexes.map((x) => (typeof x === 'boolean' || x === null || typeof x === 'object' ? NaN : Number(x))) : [];
    if (new Set(optionIndexes).size !== optionIndexes.length) throw appError('INVALID_INPUT', '客製選項不可重複選擇。');
    const requiredGroups = new Map();
    options.forEach((o, idx) => { if (o?.required && o?.group) { if (!requiredGroups.has(o.group)) requiredGroups.set(o.group, []); requiredGroups.get(o.group).push(idx); } });
    for (const [group, idxs] of requiredGroups) {
      if (idxs.filter((i) => optionIndexes.includes(i)).length !== 1) throw appError('INVALID_INPUT', `「${item.name}」的必選選項「${group}」請擇一。`);
    }
    const chosen = optionIndexes.map((idx) => {
      const o = Number.isInteger(idx) ? options[idx] : null;
      if (!o) throw appError('INVALID_INPUT', '客製選項資料不正確。');
      const priceCents = Number(o.priceCents ?? Math.round(Number(o.price || 0) * 100));
      if (!Number.isInteger(priceCents) || priceCents < 0) throw appError('INVALID_INPUT', '客製選項價格不正確。');
      return { name: o.name, priceCents, group: String(o.group || '') };
    });
    const unitCents = Number(item.price_cents) + chosen.reduce((s, o) => s + o.priceCents, 0);
    if (!Number.isInteger(unitCents)) throw appError('INVALID_INPUT', '餐點金額不正確。');
    if (unitCents < 0) throw appError('INVALID_INPUT', '餐點金額不正確。');
    return { itemId, itemName: item.dish ? `${item.name}（${item.dish}）` : item.name, quantity, unitPriceCents: unitCents, lineTotalCents: unitCents * quantity, options: chosen };
  });
  return { items, totalQuantity: items.reduce((s, i) => s + i.quantity, 0), totalCents: items.reduce((s, i) => s + i.lineTotalCents, 0) };
}

export function jsonResponse(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers } });
}
export function corsHeaders(env, req) {
  const origin = req.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  // 只回傳「請求來源本身在 allowlist 內」時的 ACAO；不在名單內就不回 header。
  // 舊寫法是不在名單內仍回 allowed[0]，等於對任意來源洩漏並放行第一個來源，已修正。
  const headers = { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Max-Age': '86400' };
  if (origin && allowed.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}
