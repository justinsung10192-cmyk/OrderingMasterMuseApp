/* 班級訂餐管理系統 v1 前端（Vanilla JS，無建置步驟）
 * 後端：Cloudflare Workers + D1，合約 POST {API_BASE}/api/gas {action, data, token}
 * 保留舊系統行為（架構重寫、功能不變）：
 * - token 放 localStorage（舊系統 'meal.token'）；「記住密碼」勾選時，座號與密碼
 *   以明文 JSON 存 localStorage 'meal.remember'，下次自動帶入——與舊系統完全一致。
 * - 預設密碼照舊：37 組帳號皆為 lunch1234，首次登入強制設定姓名與新密碼。
 * 底層修正（對照舊系統）：
 * - 不再 30 秒輪詢：切換分頁／回到前景／手動重新整理時才抓資料。
 * - 不再 30 秒輪詢：切換分頁／回到前景／手動重新整理時才抓資料。
 * - 所有使用者內容一律經 esc() 跳脫後才插入 HTML（舊系統多處 innerHTML 雖有 escapeHtml，
 *   但新版統一在 render 層處理，減少遺漏）。
 * - QR 顯示用 cdnjs qrcodejs（用到時才載入）；掃碼優先用原生 BarcodeDetector，
 *   失敗時改用 html5-qrcode；兩者都失敗時仍可用 4 位 PIN 或座號核銷。
 */
'use strict';
const API_BASE = window.ORDERING_API_BASE || '';
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const money = (n) => '$' + (Math.round(Number(n || 0) * 100) / 100).toLocaleString('zh-Hant-TW');
// 選項標籤統一格式「群組：名稱 +$X」：舊快照可能把群組寫進名稱（大小：大）
// 或缺群組，顯示前正規化，避免同一選項兩種標籤（2026-12-17）。
function normalizeOptionDisplay(op) {
  let group = String(op?.group || '').trim();
  let name = String(op?.name || '').trim();
  const embedded = name.match(/^([^：:]{1,20})[：:]\s*(.+)$/);
  if (embedded && (!group || embedded[1].trim() === group)) { group = embedded[1].trim(); name = embedded[2].trim(); }
  return { group, name, price: Number(op?.price ?? (Number(op?.priceCents || 0) / 100)) };
}
function optionTagHtml(op) {
  const o = normalizeOptionDisplay(op);
  return `<span class="option-tag">${o.group ? `<span class="option-group">${esc(o.group)}：</span>` : ''}${esc(o.name)}${o.price > 0 ? ` <b>+${money(o.price)}</b>` : ''}</span>`;
}
function optionLabelText(op) {
  const o = normalizeOptionDisplay(op);
  return `${o.group ? o.group + '：' : ''}${o.name}${o.price > 0 ? `(+$${o.price})` : ''}`;
}
function formatTaipeiDateTime(value, options = {}) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-Hant-TW', { timeZone: 'Asia/Taipei', hourCycle: 'h23', ...options }).format(d);
}

/* ---------- 訂單明細共用呈現（核銷／我的訂單／總覽） ---------- */
function paymentBadge(status) {
  const map = { Paid: ['已繳', 'ok'], PaidCash: ['已繳', 'ok'], PaidWallet: ['已繳', 'ok'], PartiallyPaid: ['部分繳費', 'warn'], UnpaidCash: ['未繳', 'bad'] };
  const [label, cls] = map[status] || [status || '未繳', 'warn'];
  return `<span class="order-badge ${cls}">${esc(label)}</span>`;
}
function pickupBadge(status) {
  return status === 'PickedUp' ? '<span class="order-badge ok">已取餐</span>' : '<span class="order-badge warn">未取餐</span>';
}
function orderLineList(o) {
  const raw = (o?.lines?.length ? o.lines : (o?.items || []).map((i) => ({
    name: i.itemName || i.name || '未命名品項', quantity: Number(i.quantity || 0),
    unitPrice: Number(i.unitPriceCents ?? Math.round(Number(i.unitPrice || 0) * 100)) / 100,
    lineTotal: Number(i.lineTotalCents ?? (Number(i.unitPriceCents || 0) * Number(i.quantity || 0))) / 100,
    options: (i.options || []).map((op) => ({ name: op.name || '', group: op.group || '', price: Number(op.priceCents ?? Math.round(Number(op.price || 0) * 100)) / 100 })),
  })));
  if (!raw.length) return o?.itemName ? `<div class="order-line"><div class="order-line-main"><b>${esc(o.itemName)}</b></div></div>` : '<p class="muted">（無餐點明細）</p>';
  return raw.map((l) => {
    const qty = Number(l.quantity || 0);
    const unit = Number(l.unitPrice || 0);
    const total = Number(l.lineTotal ?? unit * qty);
    const opts = (l.options || []).filter((op) => op?.name);
    return `<div class="order-line">
      <div class="order-line-main"><b>${esc(l.name || '未命名品項')}</b><span class="order-qty">× ${esc(qty)}</span></div>
      <div class="order-line-price"><span class="muted">單價 ${money(unit)}</span><b>小計 ${money(total)}</b></div>
      ${opts.length ? `<div class="order-options" aria-label="選項">${opts.map(optionTagHtml).join('')}</div>` : ''}
    </div>`;
  }).join('');
}
function orderNoteHtml(o) {
  const note = String(o?.note || '').trim();
  return note ? `<div class="order-note"><span class="order-note-label">備註</span><span>${esc(note)}</span></div>` : '';
}
function orderCardHtml(o, { title = '', actions = '' } = {}) {
  const outstanding = Number(o?.outstandingAmount ?? o?.outstanding ?? 0);
  return `<article class="order-card">
    <div class="order-card-head">
      <div class="order-card-title">${title ? `<b>${esc(title)}</b>` : ''}<span>${esc(o?.orderDate || '')}${o?.storeName ? ` · ${esc(o.storeName)}` : ''}</span></div>
      <div class="order-badges">${paymentBadge(o?.paymentStatus)}${pickupBadge(o?.pickupStatus)}</div>
    </div>
    <div class="order-lines">${orderLineList(o)}</div>
    ${orderNoteHtml(o)}
    <div class="order-total"><span>總額 <b>${money(o?.totalPrice)}</b></span>${outstanding > 0 ? `<span class="order-outstanding">待繳 <b>${money(outstanding)}</b></span>` : '<span class="muted">無待繳</span>'}</div>
    ${actions ? `<div class="order-actions">${actions}</div>` : ''}
  </article>`;
}


function itemSummaryHtml(d) {
  const sum = d?.itemSummary;
  const date = sum?.date || d?.date || '';
  if (!sum || !sum.orderCount) {
    return `<section class="item-summary" aria-label="當天品項整理"><div class="item-summary-head"><h3>${esc(date)} 品項整理</h3></div><p class="muted">這天尚無訂單，沒有品項需要整理。</p></section>`;
  }
  const storeHtml = (sum.stores || []).map((g) => `
    <div class="item-summary-store">
      <div class="item-summary-store-head"><b>${esc(g.storeName)}</b><span>${esc(g.orderCount)} 筆 · 共 ${esc(g.totalQuantity)} 份 · ${money(g.totalAmount)}</span></div>
      <div class="item-summary-items">${(g.items || []).map((i) => `
        <div class="item-summary-row">
          <div class="item-summary-main"><b>${esc(i.name)}</b><span class="order-qty">× ${esc(i.quantity)}</span></div>
          <div class="item-summary-price"><span class="muted">單價 ${money(i.unitPrice)}</span><b>${money(i.subtotal)}</b></div>
          ${(i.options || []).length ? `<div class="order-options">${i.options.map(optionTagHtml).join('')}</div>` : ''}
        </div>`).join('') || '<p class="muted">無品項明細。</p>'}</div>
      ${Number(g.differenceCents) ? `<p class="status-pill warn">品項小計 ${money(g.itemTotalAmount)}，與訂單總額差 ${money(g.differenceAmount)}（舊資料明細差額），以訂單總額 ${money(g.totalAmount)} 為準。</p>` : ''}
      ${Number(g.treatCovered) > 0 ? `<p class="muted">請客折抵 ${money(g.treatCovered)} · 折抵後應付 ${money(g.netAmount)}</p>` : ''}
      ${(g.notes || []).length ? `<div class="item-summary-notes"><b>備註（${esc(g.notes.length)} 筆）</b>${g.notes.map((n) => `<div class="order-note"><span class="order-note-label">${esc(n.seatNo)} ${esc(n.studentName)}</span><span>${esc(n.note)}${n.items ? `<br><span class="muted">${esc(n.items)}</span>` : ''}</span></div>`).join('')}</div>` : ''}
    </div>`).join('');
  return `<section class="item-summary" aria-label="當天品項整理">
    <div class="item-summary-head"><h3>${esc(date)} 品項整理</h3><button class="btn secondary" data-action="copy-item-summary">複製品項整理</button></div>
    <p class="item-summary-total">全日 ${esc(sum.orderCount)} 筆 · 共 ${esc(sum.totalQuantity)} 份 · 總額 <b>${money(sum.totalAmount)}</b>${Number(sum.treatCovered) > 0 ? ` · 請客折抵 ${money(sum.treatCovered)} · 折抵後 ${money(sum.netAmount)}` : ''}</p>
    ${Number(sum.differenceCents) ? `<p class="status-pill warn">品項小計 ${money(sum.itemTotalAmount)}，與訂單總額差 ${money(sum.differenceAmount)}，以訂單總額為準。</p>` : ''}
    ${storeHtml}
  </section>`;
}
function itemSummaryText(d) {
  const sum = d?.itemSummary;
  if (!sum || !sum.orderCount) return `${d?.date || ''} 品項整理\n這天尚無訂單。`;
  const lines = [`【${sum.date} 品項整理】`, `全日 ${sum.orderCount} 筆 · 共 ${sum.totalQuantity} 份 · 總額 $${sum.totalAmount}`];
  if (Number(sum.treatCovered) > 0) lines.push(`請客折抵 $${sum.treatCovered} · 折抵後應付 $${sum.netAmount}`);
  if (Number(sum.differenceCents)) lines.push(`（品項小計 $${sum.itemTotalAmount}，與訂單總額差 $${sum.differenceAmount}，以訂單總額為準）`);
  for (const g of sum.stores || []) {
    lines.push('', `【${g.storeName}】${g.orderCount} 筆 · 共 ${g.totalQuantity} 份 · $${g.totalAmount}`);
    for (const i of g.items || []) {
      const opts = (i.options || []).map(optionLabelText).join('、');
      lines.push(`- ${i.name} × ${i.quantity}${opts ? `（${opts}）` : ''} $${i.subtotal}`);
    }
    if (Number(g.treatCovered) > 0) lines.push(`請客折抵 $${g.treatCovered} · 折抵後應付 $${g.netAmount}`);
    if ((g.notes || []).length) {
      lines.push('備註：');
      for (const n of g.notes) lines.push(`- ${n.seatNo} ${n.studentName}：${n.note}${n.items ? `（${n.items}）` : ''}`);
    }
  }
  return lines.join('\n');
}

const state = {
  token: (() => { try { return localStorage.getItem('meal.token') || ''; } catch (_) { return ''; } })(),
  user: null, boot: null, view: 'order', adminTab: 'dashboard',
  config: null, sessionDetail: null, selections: {}, note: '',
  wallet: null, votes: null, calendar: null, changelog: [],
  menuSearch: '', menuOpen: new Set(), menuSearchClosed: new Set(), orderFilter: 'all', userSearch: '', scheduleOpenDates: new Set(), dailyOpenDates: new Set(),
  admin: { fund: null, dashboard: null, dashboardOrdersExpanded: false, schedule: null, catalog: null, users: null, settings: null, leaves: null, scheduleCache: {}, scheduleLoading: false, scheduleSeq: 0, scheduleError: '', scheduleExtrasError: '' },
  verify: null, scanner: null, qrTimer: null, pushSubscribed: null, gateChecking: false, pushBusy: false, pushError: '', pushSwState: 'unknown',
};
function setToken(t) { state.token = t || ''; if (t) localStorage.setItem('meal.token', t); else localStorage.removeItem('meal.token'); }
async function api(action, data = {}, { timeoutMs = 30000 } = {}) {
  let res;
  try {
    res = await fetch(API_BASE + '/api/gas', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, data, token: state.token }), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(e?.name === 'TimeoutError' || e?.name === 'AbortError' ? '連線逾時，請檢查網路後再試。' : '無法連線到伺服器，請檢查網路後再試。');
  }
  let j;
  try { j = await res.json(); } catch { throw new Error('伺服器回應異常，請稍後再試。'); }
  if (!j.ok) { const e = new Error(j.error || '操作失敗。'); e.code = j.code;
    if (e.code === 'PUSH_REQUIRED' && state.user && !state.user.mustChangePassword) { state.pushSubscribed = false; closeModal(); render({ scroll: 'top' }); }
    throw e; }
  return j.data;
}
function toast(msg) { const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg; $('#toast-root').appendChild(t); setTimeout(() => t.remove(), 2600); }
function loadScript(src) { return new Promise((resolve, reject) => { if ($(`script[src="${src}"]`)) return resolve(); const s = document.createElement('script'); s.src = src; s.onload = resolve; s.onerror = reject; document.head.appendChild(s); }); }
function captureScrollState() {
  const ae = document.activeElement;
  const focus = ae && ae.id && ['INPUT', 'TEXTAREA', 'SELECT'].includes(ae.tagName)
    ? { id: ae.id, start: ae.selectionStart, end: ae.selectionEnd } : null;
  const containers = {};
  $$('[data-scroll-key]').forEach((el) => { containers[el.dataset.scrollKey] = { top: el.scrollTop, left: el.scrollLeft }; });
  return { x: window.scrollX || 0, y: window.scrollY || 0, focus, containers };
}
function restoreScrollState(saved) {
  if (!saved) return;
  $$('[data-scroll-key]').forEach((el) => {
    const v = saved.containers?.[el.dataset.scrollKey];
    if (v) { el.scrollTop = Math.min(v.top, Math.max(0, el.scrollHeight - el.clientHeight)); el.scrollLeft = v.left || 0; }
  });
  const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  window.scrollTo(saved.x || 0, Math.min(saved.y || 0, maxY));
  if (saved.focus?.id) {
    const el = document.getElementById(saved.focus.id);
    if (el) {
      el.focus({ preventScroll: true });
      if (saved.focus.start != null) { try { el.setSelectionRange(saved.focus.start, saved.focus.end ?? saved.focus.start); } catch (_) {} }
    }
  }
}
function openModal(html, { preserveScroll = null } = {}) {
  const prev = $('.modal');
  const keep = preserveScroll ?? Boolean(prev);
  const top = keep && prev ? prev.scrollTop : 0;
  const ae = document.activeElement;
  const focusId = keep && ae?.id && prev?.contains(ae) ? ae.id : '';
  const selStart = focusId ? ae.selectionStart : null;
  $('#modal-root').innerHTML = `<div class="modal-backdrop" data-close><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
  document.body.classList.add('modal-open');
  const modal = $('.modal');
  if (modal && top) modal.scrollTop = Math.min(top, Math.max(0, modal.scrollHeight - modal.clientHeight));
  if (focusId) { const el = document.getElementById(focusId); if (el) { el.focus({ preventScroll: true }); if (selStart != null) { try { el.setSelectionRange(selStart, selStart); } catch (_) {} } } }
}
function closeModal() { stopScanner(); $('#modal-root').innerHTML = ''; document.body.classList.remove('modal-open'); }
function stopScanner() { try { state.scanner && state.scanner.stop && state.scanner.stop(); } catch (_) {} state.scanner = null; if (state.qrTimer) { clearInterval(state.qrTimer); state.qrTimer = null; } }

/* ---------- 登入 / 首次設定 ---------- */
function renderLogin() {
  let remember = null;
  try { remember = JSON.parse(localStorage.getItem('meal.remember') || 'null'); } catch (_) {}
  $('#app').innerHTML = `
    <div class="main login-main">
      <div class="login-hero"><h1>班級訂餐管理系統</h1><p>${esc(state.config?.className || '')} · 訂餐、投票、錢包、核銷</p></div>
      <div class="card">
        <h2>登入</h2>
        <label class="lbl">座號／學號</label>
        <input id="login-no" class="field" inputmode="numeric" placeholder="例如 05" value="${esc(remember?.studentNo || '')}" autocomplete="username">
        <label class="lbl">密碼</label>
        <input id="login-pw" class="field" type="password" placeholder="••••••••" value="${esc(remember?.password || '')}" autocomplete="current-password">
        <label class="row small" style="margin:6px 0"><input type="checkbox" id="login-remember" ${remember ? 'checked' : ''}> 記住密碼（下次自動帶入）</label>
        <button class="btn block cta" id="btn-login">登入</button>
        <p class="small" style="margin-top:10px">首次登入請使用預設密碼，登入後系統會要求你修改。</p>
        <p class="small" id="login-err" style="color:#b91c1c"></p>
        <div class="row"><button class="btn secondary" data-action="guide-install">釘選到桌面說明</button><button class="btn secondary" data-action="guide-notify">開啟通知說明</button></div>
      </div>
    </div>`;
  $('#btn-login').onclick = async () => {
    const studentNo = $('#login-no').value.trim(), password = $('#login-pw').value;
    if (!studentNo || !password) { $('#login-err').textContent = '請輸入座號與密碼。'; return; }
    try {
      const r = await api('login', { studentNo, password });
      setToken(r.token); state.user = r.user;
      if ($('#login-remember').checked) localStorage.setItem('meal.remember', JSON.stringify({ studentNo, password }));
      else localStorage.removeItem('meal.remember');
      if (r.user.mustChangePassword) { renderSetup(); return; }
      await refreshPushState(); await bootstrap(); await navigate('order');
    } catch (e) { $('#login-err').textContent = e.code ? e.message : '無法連線到伺服器，請檢查網路後再試。'; }
  };
  $('#login-pw').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btn-login').click(); });
}
function renderSetup() {
  $('#app').innerHTML = `
    <div class="main">
      <div class="card">
        <h2>首次設定</h2>
        <p class="muted">請設定你的姓名與新密碼（至少 8 個字元，不可與預設密碼相同）。完成後即可開始訂餐。</p>
        <label class="lbl">姓名</label>
        <input id="setup-name" class="field" placeholder="你的姓名" maxlength="24" value="${esc(state.user?.name || '')}">
        <label class="lbl">新密碼（至少 8 字元）</label>
        <input id="setup-pw" class="field" type="password" placeholder="新密碼" autocomplete="new-password">
        <label class="lbl">確認新密碼</label>
        <input id="setup-pw2" class="field" type="password" placeholder="再輸入一次新密碼" autocomplete="new-password">
        <button class="btn block cta" id="btn-setup-go">完成設定</button>
        <p class="small" id="setup-err" style="color:#b91c1c"></p>
      </div>
    </div>`;
  $('#btn-setup-go').onclick = async () => {
    const pw = $('#setup-pw').value, pw2 = $('#setup-pw2').value;
    if (pw !== pw2) { $('#setup-err').textContent = '兩次輸入的新密碼不一致。'; return; }
    try {
      const r = await api('completeSetup', { studentName: $('#setup-name').value.trim(), password: pw });
      setToken(r.token); state.user = r.user; toast('設定完成，歡迎！'); await refreshPushState(); await bootstrap(); await navigate('order');
    } catch (e) { $('#setup-err').textContent = e.message; }
  };
}
/* ---------- 資料載入 ---------- */
async function bootstrap() {
  state.boot = await api('getBootstrap');
  state.user = state.boot.user;
  // 回顧：2026-12-31 前年度（無快照時動態計算）；2027-01-01 起季回顧（bootstrap 已附，缺漏才補呼叫）
  if (state.boot.reviewMode === 'quarterly' || state.boot.quarterlyPreview) {
    if (!state.boot.quarterlyReport) state.boot.quarterlyReport = await api('getQuarterlyReport').catch(() => null);
  }
  if (state.boot.reviewMode !== 'quarterly' && state.boot.reviewMode !== 'none' && !state.boot.annualReport) {
    state.boot.annualReport = await api('getAnnualReport').catch(() => null);
  }
}
function headerHtml() {
  const u = state.user || {};
  return `<header class="header"><div class="header-row"><div class="header-title"><h1>訂餐通</h1><div class="sub">${esc(state.config?.className || '')}</div></div>
    <div class="wallet">${esc(u.name || '')}（${esc(u.seatNo || u.studentNo || '')}）· <b>${money(u.walletBalance)}</b>${state.boot?.pureBalanceMode ? ' · 純儲值' : ''}</div>
    <button class="btn secondary refresh-btn" data-action="refresh" aria-label="重新整理">↻ 更新</button></div></header>`;
}
function roleLabel(r) { return { Admin: '管理員', TempAdmin: '臨時管理員', Officer: '幹部', Student: '學生' }[r] || r || ''; }
function fmtTaipeiTime(ms) {
  if (!ms) return '尚無紀錄';
  try { return new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms)); }
  catch (_) { return new Date(ms).toLocaleString(); }
}
function tempAdminStatusHtml(st, { authorized = false } = {}) {
  if (!st) return '<p class="muted">臨時管理員狀態載入中…</p>';
  if (st.active) {
    const left = Math.max(0, Number(st.expiresAt || 0) - Date.now());
    const h = Math.floor(left / 3600000), m = Math.floor((left % 3600000) / 60000);
    return `<p class="status-pill ok">臨時管理員已啟動，至今日 14:00 失效（剩 ${h} 小時 ${m} 分）</p>`;
  }
  const reason = { weekend: '今日週末，不啟動臨時管理員。', holiday: '今日放假，不啟動臨時管理員。',
    'admin-used': '管理員今日 10:00 前已使用系統，今日不啟動臨時管理員。',
    'before-10': '尚未到 10:00；若管理員 10:00 前未使用系統，臨時管理員身分者將自動啟動至 14:00。',
    expired: '今日臨時管理員已於 14:00 失效。', 'no-authorized': '尚未指定任何臨時管理員身分帳號（在帳號頁身分選單直接選「臨時管理員」）。' }[st.reason] || st.reasonLabel || '';
  return `<p class="status-pill warn">${esc(reason)}</p>${authorized ? '<p class="muted">你的身分是臨時管理員；未啟動時同幹部唯讀當日訂單。</p>' : ''}`;
}
function renderOfficer() {
  const d = state.officer;
  const st = d?.tempAdmin || state.boot?.tempAdmin;
  const head = `<div class="card"><h2>${state.user?.role === 'TempAdmin' ? '臨時管理員' : '幹部'}：當日訂單（唯讀）</h2>
    <p class="muted">只能查閱今天的訂單明細、品項整理、備註與付款/取餐狀態，不能取消、結帳、取餐或做任何管理操作。</p>
    ${tempAdminStatusHtml(st, { authorized: state.user?.role === 'TempAdmin' })}
    <button class="btn block" data-action="officer-refresh">重新整理當日訂單</button></div>`;
  if (!d) return head + '<div class="card"><p class="muted">載入中…</p></div>';
  const orders = d.orders || [];
  return head + `<div class="card"><h3>${esc(d.date)} 訂單總覽</h3>
    <p>訂單 <b>${esc(d.totalOrders ?? orders.length)}</b> 筆 · 總額 <b>${money(d.totalAmount)}</b> · 已繳 <b>${money(d.paidAmount)}</b> · 待繳 <b>${money(d.outstandingAmount)}</b> · 已取餐 <b>${esc(d.pickedUp ?? 0)}</b></p>
    ${itemSummaryHtml(d)}</div>
    <div class="card"><h3>訂單明細（${orders.length} 筆）</h3>
    ${orders.map((o) => orderCardHtml(o, { title: `${o.seatNo || o.studentNo || ''} ${o.studentName || ''}`.trim() })).join('') || '<p class="muted">今天尚無訂單。</p>'}</div>`;
}
function navHtml() {
  // 身分：學生/幹部/臨時管理員/管理員。幹部與臨時管理員（未啟動）有唯讀當日訂單分頁；
  // 臨時管理員啟動中另顯示管理分頁。
  const role = state.user?.role || '';
  const tabs = [['order', '訂餐'], ['vote', '投票'], ['wallet', '錢包'], ['calendar', '行事曆'], ['settings', '設定']];
  if (role === 'Officer' || role === 'TempAdmin') tabs.push(['officer', '幹部']);
  if (role === 'Admin' || state.boot?.isTempAdmin) tabs.push(['admin', '管理']);
  const icons = { order: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>', vote: '<path d="M5 12l4 4L19 6"/>', wallet: '<rect x="3" y="6" width="18" height="13" rx="3"/><path d="M3 10h18"/>', calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/>', settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.5 4.5l2 2M17.5 17.5l2 2M19.5 4.5l-2 2M6.5 17.5l-2 2"/>', admin: '<path d="M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z"/>', officer: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 9h6M9 13h6M9 17h4"/>' };
  return `<nav class="nav" style="--nav-count:${tabs.length}" aria-label="主要導覽">${tabs.map(([id, label]) => `<button data-view="${id}" class="${state.view === id ? 'on' : ''}" aria-current="${state.view === id ? 'page' : 'false'}"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icons[id] || ''}</svg><span>${label}</span></button>`).join('')}</nav>`;
}
// 截止倒數（每秒更新，僅顯示用，不發請求）
function startCountdowns() {
  if (state.cdTimer) clearInterval(state.cdTimer);
  const tick = () => {
    $$('[data-cd]').forEach((el) => {
      const left = Number(el.dataset.cd) - Date.now();
      if (left <= 0) { el.textContent = '已截止'; el.style.color = '#b91c1c'; const btn = el.closest('[data-session]'); if (btn) { btn.classList.add('is-cutoff'); const badge = btn.querySelector('[data-session-status]'); if (badge) { badge.textContent = '已截止'; badge.className = 'badge bad'; } } return; }
      const m = Math.floor(left / 60000), h = Math.floor(m / 60);
      el.textContent = h > 0 ? `剩 ${h} 小時 ${m % 60} 分` : `剩 ${m} 分`;
      el.style.color = left < 3600000 ? '#b91c1c' : '';
    });
  };
  tick();
  state.cdTimer = setInterval(tick, 1000);
}
async function navigate(view) {
  state.view = view;
  if (gateBlocked()) { render({ scroll: 'top' }); return; }
  render({ scroll: 'top' });
  const loadErr = (e) => { toast(`載入失敗：${e.message}（可切換分頁或按重新整理重試）`); return null; };
  if (view === 'vote') { const [votes, recos] = await Promise.all([state.votes ? Promise.resolve(state.votes) : api('getVotes').catch(loadErr), api('listRecommendations').catch(() => ({ recommendations: [] }))]); state.votes = votes; state.myRecos = recos; }
  if (view === 'wallet') { const [wallet, debts] = await Promise.all([state.wallet ? Promise.resolve(state.wallet) : api('getWalletHistory').catch(loadErr), api('debtList').catch(() => ({ debts: [] }))]); state.wallet = wallet; state.debts = debts; }
  if (view === 'calendar') { state.calMonth = state.calMonth || taipeiToday().slice(0, 7); const [calendar, leaves] = await Promise.all([api('calendarList', { month: state.calMonth }).catch(loadErr), api('listLeave').catch(() => ({ leaves: [] }))]); state.calendar = calendar; state.myLeaves = leaves; }
  if (view === 'settings') { await refreshPushState(); if (!state.changelog.length) state.changelog = (await api('getChangelog').catch(() => ({ changelog: [] }))).changelog || []; }
  if (view === 'officer') { state.officer = await api('officerGetTodayOrders').catch(loadErr); if (state.officer?.tempAdmin && state.boot) state.boot.tempAdmin = state.officer.tempAdmin; }
  if (view === 'admin') { if (state.user?.role === 'Officer' || state.user?.role === 'TempAdmin') { const st = await api('getTempAdminStatus').catch(() => null); if (st && state.boot) { state.boot.tempAdmin = st.tempAdmin; state.boot.isTempAdmin = !!st.isTempAdmin; } if (!state.boot?.isTempAdmin) { toast('臨時管理員權限已失效或尚未啟動。'); state.view = 'officer'; state.officer = await api('officerGetTodayOrders').catch(loadErr); render(); return; } } await loadAdminTab(state.adminTab, { progressive: state.adminTab === 'schedule' }); }
  render();
}
function render({ scroll = 'preserve' } = {}) {
  const savedScroll = scroll === 'preserve' ? captureScrollState() : null;
  if (state.cdTimer) { clearInterval(state.cdTimer); state.cdTimer = null; }
  if (!state.user) { renderLogin(); return; }
  if (state.user.mustChangePassword) { renderSetup(); return; }
  if (gateBlocked()) { renderGate(); return; }
  let body = '';
  try {
    if (state.view === 'order') body = renderOrder();
    else if (state.view === 'vote') body = renderVote();
    else if (state.view === 'wallet') body = renderWallet();
    else if (state.view === 'calendar') body = renderCalendar();
    else if (state.view === 'settings') body = renderSettings();
    else if (state.view === 'officer') body = renderOfficer();
    else if (state.view === 'admin') body = renderAdmin();
  } catch (e) {
    // render 例外不可讓點擊看起來完全沒反應：顯示錯誤與重試入口，保留分頁導覽。
    console.error(e);
    body = `<div class="card"><h2>畫面載入失敗</h2><p class="muted">${esc(e.message || '發生未預期錯誤。')}</p>
      <button class="btn block" data-action="refresh">重新載入</button>
      <button class="btn secondary block" data-action="reload-page" style="margin-top:8px">重新整理頁面</button></div>`;
    if (state.view === 'admin') {
      const tabs = [['dashboard', '總覽'], ['schedule', '排程'], ['menu', '菜單'], ['daily', '每日菜單'], ['users', '帳號'], ['verify', '核銷'], ['leave', '請假'], ['reco', '推薦'], ['treat', '請客'], ...(state.user?.role === 'Admin' ? [['fund', '班費']] : []), ['activity', '歷程'], ['settings', '設定']];
      body = `<div class="tabs admin-tabs" aria-label="管理分頁">${tabs.map(([id, label]) => `<button data-admin-tab="${id}" class="${state.adminTab === id ? 'on' : ''}">${label}</button>`).join('')}</div>` + body;
    }
  }
  $('#app').innerHTML = headerHtml() + `<div class="main">${body}</div>` + navHtml();
  const header = $('.header');
  if (header) document.documentElement.style.setProperty('--header-h', `${Math.ceil(header.getBoundingClientRect().height)}px`);
  if (state.view === 'order') startCountdowns();
  if (scroll === 'top') window.scrollTo(0, 0);
  else restoreScrollState(savedScroll);
}

// 季回顧 Wrapped（2027-01-01 起，最近已結束季度）：含遲交/補單排名（使用者要求公開座號姓名）
function quarterlySlides() {
  const rep = state.boot.quarterlyReport; const st = rep?.stats || {}; const q = rep?.quarter || {};
  const u = state.user || {}; const ranks = st.ranks || {}; const lb = rep?.leaderboard || {};
  const title = (q.labelZh || q.label || '季回顧') + (q.preview ? '（預覽）' : '');
  const rankLine = (r) => r ? `第 ${r.rank} 名 / 共 ${r.totalUsers} 人（前 ${r.topPercent}%）` : '—';
  const lbHtml = (list, fmt) => (list || []).length ? `<ol class="wrapped-lb">${list.map((e) => `<li><span>${esc(e.rank)}. ${esc(e.seatNo)} ${esc(e.name)}${e.isMe ? '（你）' : ''}</span><b>${fmt(e)}</b></li>`).join('')}</ol>` : '<p>尚無排行榜資料</p>';
  const late = lb.late || {}; const makeup = lb.makeup || {};
  const lateSlide = { cls: 'w6', html: `<p class="w-kicker">飯錢遲交排名</p><h2>${late.mine?.lateCount ? `你遲交 ${esc(late.mine.lateCount)} 次` : '你準時繳清！'}</h2><p class="w-sub">你的綜合分 ${esc(late.mine?.score ?? '—')} · 第 ${esc(late.mine?.rank ?? '—')} 名 / 共 ${esc(late.mine?.totalUsers ?? '—')} 人<br>欠費 ${esc(st.late?.lateCount || 0)} 次 · 累計 ${esc(st.late?.lateDays || 0)} 天 · 欠費金額 ${money((st.late?.lateAmountCents || 0) / 100)}${st.late?.stillUnpaidCount ? `（仍有 ${esc(st.late.stillUnpaidCount)} 筆未付）` : ''}</p><h3>遲交綜合 Top 10</h3>${(late.top10 || []).length ? `<ol class="wrapped-lb">${late.top10.map((e) => `<li><span>${esc(e.rank)}. ${esc(e.seatNo)} ${esc(e.name)}${e.isMe ? '（你）' : ''}</span><b>${esc(e.score)} 分</b></li>`).join('')}</ol><p class="w-sub">${late.top10.map((e) => `${esc(e.seatNo)}：${esc(e.lateCount)} 次/${esc(e.lateDays)} 天/${money(e.lateAmount)}`).join(' · ')}</p>` : '<p>這一季全班都準時繳清，太強了。</p>'}<p class="w-sub">評分：${esc(late.formula || '')}</p>` };
  const makeupSlide = { cls: 'w5', html: `<p class="w-kicker">補單排名</p><h2>${st.makeupCount ? `管理員幫你補了 ${esc(st.makeupCount)} 次單` : '你都自己訂，零補單'}</h2><p class="w-sub">你的補單名次：第 ${esc(makeup.mine?.rank ?? '—')} 名 / 共 ${esc(makeup.mine?.totalUsers ?? '—')} 人</p><h3>補單次數 Top 10</h3>${lbHtml(makeup.top10, (e) => esc(e.value) + ' 次')}<p class="w-sub">補單 = 管理員透過補單功能為學生新增的訂單。</p>` };
  if (!st.orderCount) {
    return [
      { cls: 'w1', html: `<p class="w-kicker">${esc(title)} 訂餐回顧</p><h2>${esc(u.name || '')}，<br>這一季還沒訂餐</h2><p class="w-sub">座號 ${esc(u.seatNo || u.studentNo || '')} · 訂餐次數名次：${esc(rankLine(ranks.orderCount))}</p><div class="w-big">0</div><p>次訂餐。下一餐，就是你的第一頁。</p>` },
      { cls: 'w6', html: `<p class="w-kicker">全班排行榜</p><h2>大家這一季吃了什麼？</h2><h3>訂餐次數 Top 5</h3>${lbHtml(lb.orderCountTop5, (e) => esc(e.value) + ' 次')}<h3>總消費 Top 5</h3>${lbHtml(lb.totalTop5, (e) => money(e.value))}<p class="w-sub">熱門店家：${(lb.popularStores || []).map((x) => `${esc(x.name)}（${esc(x.count)} 次）`).join('、') || '—'}<br>熱門品項：${(lb.popularItems || []).map((x) => `${esc(x.name)}（${esc(x.quantity)} 份）`).join('、') || '—'}</p>` },
      lateSlide, makeupSlide,
      { cls: 'w7', html: `<p class="w-kicker">總結</p><h2>${esc(title)}，<br>從下一餐開始</h2><p class="w-sub">目前 0 次 · 總消費 ${money(st.total || 0)} · 名次 ${esc(ranks.orderCount?.rank ?? '—')}</p><button class="btn cta wrapped-share" data-wrapped="share">分享／下載回顧卡</button>` },
    ];
  }
  const maxMonth = Math.max(1, ...(st.monthly || []).map((m) => m.count || 0));
  const bars = (st.monthly || []).map((m) => `<div class="w-bar-row"><span>${esc(m.month)}月</span><span class="w-bar"><i style="width:${Math.round(((m.count || 0) / maxMonth) * 100)}%"></i></span><b>${esc(m.count)}</b></div>`).join('');
  const wdLabels = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
  const maxWd = Math.max(1, ...(st.weekdayCounts || []));
  const wdBars = (st.weekdayCounts || []).map((c, i) => `<div class="w-bar-row"><span>${wdLabels[i]}</span><span class="w-bar"><i style="width:${Math.round((c / maxWd) * 100)}%"></i></span><b>${esc(c)}</b></div>`).join('');
  return [
    { cls: 'w1', html: `<p class="w-kicker">${esc(title)} 訂餐回顧</p><h2>${esc(u.name || '')} 的<br>午餐季度</h2><p class="w-sub">座號 ${esc(u.seatNo || u.studentNo || '')} · ${esc(q.startDate || '')} ～ ${esc(q.dataEndDate || '')} 結算</p><div class="w-big">${esc(st.orderCount)}</div><p>次訂餐，陪你走過 ${esc(st.orderDays)} 天。</p>` },
    { cls: 'w2', html: `<p class="w-kicker">你的餐費節奏</p><div class="w-big w-money">${money(st.total)}</div><p>這一季總消費</p><div class="w-grid"><div><b>${money(st.avg)}</b><span>平均每單</span></div><div><b>${esc(st.orderDays)} 天</b><span>訂餐天數</span></div><div><b>${esc(st.itemQuantity)}</b><span>餐點總份數</span></div><div><b>${esc(st.storeCount)} 家</b><span>去過的店</span></div></div><p class="w-sub">全班平均：每人 ${esc(st.classAverage?.orderCount ?? 0)} 次 · ${money(st.classAverage?.total || 0)}<br>吃過 ${esc(st.itemCount)} 種品項</p>` },
    { cls: 'w3', html: `<p class="w-kicker">你的本命店家</p><h2>${esc(st.topStore?.name || '—')}</h2><div class="w-big">${esc(st.topStore?.count || 0)}</div><p>次造訪 · 共 ${money(st.topStore?.total || 0)}</p><div class="w-list">${(st.topStores || []).map((x) => `<p><span>${esc(x.name)}</span><b>${esc(x.count)} 次</b></p>`).join('')}</div>` },
    { cls: 'w4', html: `<p class="w-kicker">你最常吃</p><h2>${esc(st.topItem?.name || '—')}</h2><div class="w-big">${esc(st.topItem?.quantity || 0)}</div><p>份 · 出現在 ${esc(st.topItem?.count || 0)} 次訂單</p><div class="w-list">${(st.topItems || []).map((x) => `<p><span>${esc(x.name)}</span><b>${esc(x.quantity)} 份</b></p>`).join('')}</div>` },
    { cls: 'w5', html: `<p class="w-kicker">每月與星期節奏</p><h2>${st.busiestMonth ? esc(st.busiestMonth.month) + ' 月最熱鬧' : '你的月份'}</h2><div class="w-bars">${bars}</div><div class="w-bars">${wdBars}</div><p class="w-sub">最活躍：${st.busiestMonth ? `${esc(st.busiestMonth.month)} 月（${esc(st.busiestMonth.count)} 次）` : '—'} · 最常在${esc(st.topWeekday?.label || '—')}訂餐（${esc(st.topWeekday?.count || 0)} 次）<br>第一次 ${esc(st.firstDate || '—')} · 最後一次 ${esc(st.lastDate || '—')}</p>` },
    { cls: 'w6', html: `<p class="w-kicker">你的排名</p><h2>訂餐次數<br>${esc(rankLine(ranks.orderCount))}</h2><p class="w-sub">總消費 ${esc(rankLine(ranks.total))} · 訂餐天數 ${esc(rankLine(ranks.orderDays))}</p><h3>全班訂餐次數 Top 5</h3>${lbHtml(lb.orderCountTop5, (e) => esc(e.value) + ' 次')}<h3>全班總消費 Top 5</h3>${lbHtml(lb.totalTop5, (e) => money(e.value))}<h3>訂餐天數 Top 5</h3>${lbHtml(lb.orderDaysTop5, (e) => esc(e.value) + ' 天')}<p class="w-sub">熱門店家：${(lb.popularStores || []).map((x) => `${esc(x.name)}（${esc(x.count)} 次）`).join('、') || '—'}<br>熱門品項：${(lb.popularItems || []).map((x) => `${esc(x.name)}（${esc(x.quantity)} 份）`).join('、') || '—'}</p>` },
    lateSlide, makeupSlide,
    { cls: 'w7', html: `<p class="w-kicker">${esc(title)} 總結卡</p><h2>${esc(u.name || '')} 的季回顧</h2><div class="w-summary"><p><span>訂餐次數</span><b>${esc(st.orderCount)} 次</b></p><p><span>總消費</span><b>${money(st.total)}</b></p><p><span>最常訂</span><b>${esc(st.topStore?.name || '—')}</b></p><p><span>最常吃</span><b>${esc(st.topItem?.name || '—')}</b></p><p><span>全班名次</span><b>第 ${esc(ranks.orderCount?.rank ?? '—')} 名</b></p><p><span>遲交</span><b>${esc(st.late?.lateCount || 0)} 次 · 綜合 ${esc(late.mine?.score ?? '—')} 分</b></p><p><span>補單</span><b>${esc(st.makeupCount || 0)} 次</b></p></div><button class="btn cta wrapped-share" data-wrapped="share">分享／下載回顧卡</button><p class="w-sub">回顧卡在本機產生，只含你的摘要與排名。</p>` },
  ];
}

// 登入後公布欄：公告 + Wrapped 式回顧入口（年度至 2026-12-31，之後季回顧）
let wrappedKind = 'annual';
function wrappedSlides() {
  if (wrappedKind === 'quarterly' && state.boot?.quarterlyReport) return quarterlySlides();
  const rep = state.boot?.annualReport; const st = rep?.stats || {}; const year = rep?.year || new Date().getFullYear();
  const u = state.user || {}; const ranks = st.ranks || {}; const lb = rep?.leaderboard || {};
  const rankLine = (r) => r ? `第 ${r.rank} 名 / 共 ${r.totalUsers} 人（前 ${r.topPercent}%）` : '—';
  const lbHtml = (list, fmt) => (list || []).length ? `<ol class="wrapped-lb">${list.map((e) => `<li><span>${esc(e.rank)}. ${esc(e.seatNo)} ${esc(e.name)}${e.isMe ? '（你）' : ''}</span><b>${fmt(e)}</b></li>`).join('')}</ol>` : '<p>尚無排行榜資料</p>';
  if (!st.orderCount) {
    return [
      { cls: 'w1', html: `<p class="w-kicker">${esc(year)} 訂餐回顧</p><h2>${esc(u.name || '')}，<br>今年還沒開始訂餐</h2><p class="w-sub">座號 ${esc(u.seatNo || u.studentNo || '')} · 訂餐次數名次：${esc(rankLine(ranks.orderCount))}</p><div class="w-big">0</div><p>次訂餐。下一餐，就是你的第一頁。</p>` },
      { cls: 'w6', html: `<p class="w-kicker">全班排行榜</p><h2>大家今年吃了什麼？</h2><h3>訂餐次數 Top 5</h3>${lbHtml(lb.orderCountTop5, (e) => esc(e.value) + ' 次')}<h3>總消費 Top 5</h3>${lbHtml(lb.totalTop5, (e) => money(e.value))}` },
      { cls: 'w7', html: `<p class="w-kicker">總結</p><h2>${esc(year)}，<br>從下一餐開始</h2><p class="w-sub">目前 0 次 · 總消費 ${money(st.total || 0)} · 名次 ${esc(ranks.orderCount?.rank ?? '—')}</p><button class="btn cta wrapped-share" data-wrapped="share">分享／下載回顧卡</button>` },
    ];
  }
  const maxMonth = Math.max(1, ...(st.monthly || []).map((m) => m.count || 0));
  const bars = (st.monthly || []).map((m) => `<div class="w-bar-row"><span>${esc(m.month)}月</span><span class="w-bar"><i style="width:${Math.round(((m.count || 0) / maxMonth) * 100)}%"></i></span><b>${esc(m.count)}</b></div>`).join('');
  return [
    { cls: 'w1', html: `<p class="w-kicker">${esc(year)} 訂餐回顧</p><h2>${esc(u.name || '')} 的<br>午餐年份</h2><p class="w-sub">座號 ${esc(u.seatNo || u.studentNo || '')}</p><div class="w-big">${esc(st.orderCount)}</div><p>次訂餐，陪你走過 ${esc(st.orderDays)} 天。</p>` },
    { cls: 'w2', html: `<p class="w-kicker">你的餐費節奏</p><div class="w-big w-money">${money(st.total)}</div><p>今年總消費</p><div class="w-grid"><div><b>${money(st.avg)}</b><span>平均每單</span></div><div><b>${esc(st.orderDays)} 天</b><span>訂餐天數</span></div><div><b>${esc(st.itemQuantity)}</b><span>餐點總份數</span></div><div><b>${esc(st.storeCount)} 家</b><span>去過的店</span></div></div><p class="w-sub">全班平均（匿名）：每人 ${esc(st.classAverage?.orderCount ?? 0)} 次 · ${money(st.classAverage?.total || 0)}</p>` },
    { cls: 'w3', html: `<p class="w-kicker">你的本命店家</p><h2>${esc(st.topStore?.name || '—')}</h2><div class="w-big">${esc(st.topStore?.count || 0)}</div><p>次造訪 · 共 ${money(st.topStore?.total || 0)}</p><div class="w-list">${(st.topStores || []).map((x) => `<p><span>${esc(x.name)}</span><b>${esc(x.count)} 次</b></p>`).join('')}</div>` },
    { cls: 'w4', html: `<p class="w-kicker">你最常吃</p><h2>${esc(st.topItem?.name || '—')}</h2><div class="w-big">${esc(st.topItem?.quantity || 0)}</div><p>份 · 出現在 ${esc(st.topItem?.count || 0)} 次訂單 · 吃過 ${esc(st.itemCount)} 種品項</p><div class="w-list">${(st.topItems || []).map((x) => `<p><span>${esc(x.name)}</span><b>${esc(x.quantity)} 份</b></p>`).join('')}</div>` },
    { cls: 'w5', html: `<p class="w-kicker">每月節奏</p><h2>${st.busiestMonth ? esc(st.busiestMonth.month) + ' 月最熱鬧' : '你的月份'}</h2><p class="w-sub">最活躍：${st.busiestMonth ? `${esc(st.busiestMonth.month)} 月（${esc(st.busiestMonth.count)} 次）` : '—'} · 最常在${esc(st.topWeekday?.label || '—')}訂餐（${esc(st.topWeekday?.count || 0)} 次）</p><div class="w-bars">${bars}</div><p class="w-sub">第一次 ${esc(st.firstDate || '—')} · 最後一次 ${esc(st.lastDate || '—')} · 取餐 ${esc(st.pickedUpCount)} 次（${esc(st.pickupRate)}%）· 取消 ${esc(st.cancelledCount)} 次</p>` },
    { cls: 'w6', html: `<p class="w-kicker">你的排名</p><h2>訂餐次數<br>${esc(rankLine(ranks.orderCount))}</h2><p class="w-sub">總消費 ${esc(rankLine(ranks.total))} · 訂餐天數 ${esc(rankLine(ranks.orderDays))}</p><h3>全班訂餐次數 Top 5</h3>${lbHtml(lb.orderCountTop5, (e) => esc(e.value) + ' 次')}<h3>全班總消費 Top 5</h3>${lbHtml(lb.totalTop5, (e) => money(e.value))}<p class="w-sub">熱門店家：${(lb.popularStores || []).map((x) => `${esc(x.name)}（${esc(x.count)} 次）`).join('、') || '—'}<br>熱門品項：${(lb.popularItems || []).map((x) => `${esc(x.name)}（${esc(x.quantity)} 份）`).join('、') || '—'}</p>` },
    { cls: 'w7', html: `<p class="w-kicker">${esc(year)} 總結卡</p><h2>${esc(u.name || '')} 的訂餐回顧</h2><div class="w-summary"><p><span>訂餐次數</span><b>${esc(st.orderCount)} 次</b></p><p><span>總消費</span><b>${money(st.total)}</b></p><p><span>最常訂</span><b>${esc(st.topStore?.name || '—')}</b></p><p><span>最常吃</span><b>${esc(st.topItem?.name || '—')}</b></p><p><span>全班名次</span><b>第 ${esc(ranks.orderCount?.rank ?? '—')} 名</b></p></div><button class="btn cta wrapped-share" data-wrapped="share">分享／下載回顧卡</button><p class="w-sub">回顧卡在本機產生，只含你的摘要與排名。</p>` },
  ];
}
let wrappedIdx = 0;
let wrappedDir = 1;
// 數字滾動（.w-big 純數字/金額）；reduced-motion 時直接顯示終值
function animateWrappedNumbers(rootEl) {
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  rootEl.querySelectorAll('.w-big').forEach((el) => {
    const raw = el.textContent.trim();
    const isMoney = raw.startsWith('$');
    const target = Number(raw.replace(/[$,]/g, ''));
    if (!Number.isFinite(target) || target <= 0 || reduced) return;
    const dur = 900; const t0 = performance.now();
    const tick = (t) => {
      const k = Math.min(1, (t - t0) / dur);
      const eased = 1 - Math.pow(1 - k, 3);
      const v = Math.round(target * eased);
      el.textContent = isMoney ? money(v) : String(v);
      if (k < 1 && el.isConnected) window.requestAnimationFrame(tick);
      else el.textContent = raw;
    };
    window.requestAnimationFrame(tick);
  });
}
function renderWrappedSlide() {
  const slides = wrappedSlides(); wrappedIdx = Math.max(0, Math.min(wrappedIdx, slides.length - 1));
  const rootEl = $('#wrapped-root'); if (!rootEl) return;
  rootEl.innerHTML = `<div class="wrapped-backdrop" role="dialog" aria-modal="true" aria-label="訂餐回顧">
    <div class="wrapped-card ${slides[wrappedIdx].cls}">
      <div class="wrapped-progress" aria-hidden="true">${slides.map((_, i) => `<span class="${i <= wrappedIdx ? 'on' : ''}"></span>`).join('')}</div>
      <button class="wrapped-close" data-wrapped="close" aria-label="關閉回顧">×</button>
      <div class="wrapped-body ${wrappedDir >= 0 ? 'slide-next' : 'slide-prev'}">${slides[wrappedIdx].html}</div>
      <div class="wrapped-nav">
        <button class="btn secondary" data-wrapped="prev" ${wrappedIdx === 0 ? 'disabled' : ''}>上一頁</button>
        <span aria-live="polite">${wrappedIdx + 1} / ${slides.length}</span>
        ${wrappedIdx < slides.length - 1 ? '<button class="btn" data-wrapped="next">下一頁</button>' : '<button class="btn" data-wrapped="close">完成</button>'}
      </div>
      <button class="wrapped-tap left" data-wrapped="prev" aria-label="上一頁"></button>
      <button class="wrapped-tap right" data-wrapped="next" aria-label="下一頁"></button>
    </div></div>`;
  animateWrappedNumbers(rootEl);
  const closeBtn = rootEl.querySelector('.wrapped-close'); if (closeBtn) closeBtn.focus({ preventScroll: true });
}
function openWrapped(kind) { wrappedKind = kind === 'quarterly' ? 'quarterly' : 'annual'; wrappedDir = 1; wrappedIdx = 0; if (!$('#wrapped-root')) { const d = document.createElement('div'); d.id = 'wrapped-root'; document.body.appendChild(d); } document.body.classList.add('wrapped-open'); renderWrappedSlide(); }
function closeWrapped() { const r = $('#wrapped-root'); if (r) r.innerHTML = ''; document.body.classList.remove('wrapped-open'); }
async function shareWrappedCard() {
  const rep = wrappedKind === 'quarterly' ? state.boot?.quarterlyReport : state.boot?.annualReport; const st = rep?.stats || {}; const year = rep?.quarter ? (rep.quarter.labelZh || rep.quarter.label) : (rep?.year || new Date().getFullYear()); const u = state.user || {};
  const canvas = document.createElement('canvas'); canvas.width = 1080; canvas.height = 1920;
  const c = canvas.getContext('2d'); const g = c.createLinearGradient(0, 0, 1080, 1920);
  g.addColorStop(0, '#123524'); g.addColorStop(.55, '#1d7a4f'); g.addColorStop(1, '#f59e0b'); c.fillStyle = g; c.fillRect(0, 0, 1080, 1920);
  c.fillStyle = 'rgba(255,255,255,.14)'; c.beginPath(); c.arc(920, 260, 300, 0, 7); c.fill(); c.beginPath(); c.arc(80, 1680, 260, 0, 7); c.fill();
  c.fillStyle = '#fff'; c.textAlign = 'left';
  const wrap = (text, x, y, max, lh, font) => { c.font = font; let line = '', yy = y; for (const ch of String(text)) { if (c.measureText(line + ch).width > max && line) { c.fillText(line, x, yy); line = ch; yy += lh; } else line += ch; } if (line) c.fillText(line, x, yy); return yy + lh; };
  let y = 220; y = wrap(`${year} 訂餐回顧`, 90, y, 900, 80, '700 56px sans-serif');
  y = wrap(u.name || '', 90, y + 30, 900, 110, '900 96px sans-serif');
  c.font = '900 300px sans-serif'; c.fillText(String(st.orderCount || 0), 80, y + 300); y += 380;
  c.font = '700 54px sans-serif'; c.fillText('次訂餐', 90, y); y += 130;
  const rows = [['總消費', money(st.total || 0)], ['最常訂', st.topStore?.name || '—'], ['最常吃', st.topItem?.name || '—'], ['全班名次', '第 ' + (st.ranks?.orderCount?.rank ?? '—') + ' 名']];
  for (const [k, v] of rows) { c.font = '600 44px sans-serif'; c.globalAlpha = .85; c.fillText(k, 90, y); c.globalAlpha = 1; y = wrap(v, 90, y + 72, 900, 76, '800 64px sans-serif') + 36; }
  c.font = '600 40px sans-serif'; c.fillText('班級訂餐管理系統', 90, 1820);
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
  if (!blob) { toast('回顧卡產生失敗，請再試一次。'); return; }
  const file = new File([blob], `${year}-ordering-wrapped.png`, { type: 'image/png' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: `${year} 訂餐回顧` }); return; } catch (e) { if (e?.name === 'AbortError') return; } }
  const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = file.name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 4000); toast('回顧卡已下載。');
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('modal-open')) { closeModal(); return; }
  if (!document.body.classList.contains('wrapped-open')) return;
  if (e.key === 'Escape') closeWrapped();
  else if (e.key === 'ArrowRight') { wrappedDir = 1; wrappedIdx++; renderWrappedSlide(); }
  else if (e.key === 'ArrowLeft') { wrappedDir = -1; wrappedIdx--; renderWrappedSlide(); }
});
function renderBulletin() {
  const ann = state.boot?.announcement || '';
  let html = '';
  if (ann) html += `<div class="card bulletin compact-card"><h2>公布欄</h2><p>${esc(ann)}</p></div>`;
  const entry = (rep, kind, periodLabel, periodWord) => {
    const st = rep?.stats; if (!rep || !st) return '';
    return `<section class="wrapped-entry compact-entry" aria-label="${esc(periodLabel)} 訂餐回顧">
      <div><p class="w-kicker">${esc(periodLabel)} 訂餐回顧</p>
      <h2>${st.orderCount ? `你${periodWord}訂了 ${esc(st.orderCount)} 次` : `你的${kind === 'quarterly' ? '季' : '年度'}回顧來了`}</h2>
      <p>${st.orderCount ? `最常訂 ${esc(st.topStore?.name || '—')} · 總消費 ${money(st.total)} · 第 ${esc(st.ranks?.orderCount?.rank ?? '—')} 名` : `看看全班${periodWord}的熱門店家與排行榜。`}</p></div>
      <button class="btn cta" data-wrapped="open" data-wrapped-kind="${kind}">開始回顧</button></section>`;
  };
  const arep = state.boot?.annualReport;
  if (arep) html += entry(arep, 'annual', `${arep.year} 年度`, '今年');
  const qrep = state.boot?.quarterlyReport;
  if (qrep) html += entry(qrep, 'quarterly',
    (qrep.quarter?.labelZh || qrep.quarter?.label || '季回顧') + (qrep.quarter?.preview ? '（預覽）' : ''), '這一季');
  let hint = '';
  try {
    if (!isStandaloneApp() || pushSupportState() !== 'on') {
      hint = `<details class="card guide-hint compact-details"><summary>訂餐通使用門檻：釘選桌面＋開啟通知</summary>
        <p class="muted">兩項都完成才能使用系統，確保收到訂餐開始、截止與催繳通知。</p>
        <div class="row"><button class="btn" data-action="guide-install">釘選說明</button><button class="btn secondary" data-action="guide-notify">通知說明</button></div></details>`;
    }
  } catch (_) {}
  return html + hint;
}
function renderOrder() {
  const allSessions = (state.boot?.sessions || []).filter((x) => x.isOpen && !x.isClosed);
  const myOrders = new Map((state.boot?.orders || []).map((o) => [o.sessionId, o]));
  const holidays = new Set(state.boot?.holidays || []);
  const filter = state.orderFilter || 'all';
  const sessions = allSessions.filter((x) => filter === 'all' ? true : filter === 'mine' ? myOrders.has(x.sessionId) : x.canOrder !== false && !x.cutoffPassed && x.hasMenu !== false);
  const toolbar = `<div class="sticky-toolbar" aria-label="訂餐常用操作">
    <button class="btn ${filter === 'all' ? '' : 'secondary'}" data-action="order-filter" data-filter="all">全部場次</button>
    <button class="btn ${filter === 'open' ? '' : 'secondary'}" data-action="order-filter" data-filter="open">只看可訂</button>
    <button class="btn ${filter === 'mine' ? '' : 'secondary'}" data-action="order-filter" data-filter="mine">我的已訂</button>
    <button class="btn secondary" data-action="refresh">重新整理</button>
  </div>`;
  if (!allSessions.length) return toolbar + renderBulletin() + `<div class="card"><h2>訂餐</h2><p class="muted">目前沒有開放中的場次。請等管理員公布菜單。</p></div>`;
  if (!sessions.length) return toolbar + renderBulletin() + `<div class="card"><h2>訂餐</h2><p class="muted">這個篩選目前沒有場次。</p><button class="btn" data-action="order-filter" data-filter="all">看全部場次</button></div>`;
  const weeks = new Map();
  for (const x of sessions) {
    const w = x.weekLabel || weekLabelOf(x.orderDate);
    if (!weeks.has(w)) weeks.set(w, new Map());
    const days = weeks.get(w);
    if (!days.has(x.orderDate)) days.set(x.orderDate, []);
    days.get(x.orderDate).push(x);
  }
  const sessionHtml = (x) => {
    const mine = myOrders.get(x.sessionId);
    const isHoliday = x.isHoliday || holidays.has(x.orderDate);
    const empty = x.hasMenu === false || x.menuCount === 0;
    const cutoff = x.cutoffPassed || new Date(x.cutoffTime).getTime() <= Date.now();
    return `<button class="session ${cutoff ? 'is-cutoff' : ''} ${empty ? 'is-empty-menu' : ''}" data-session="${esc(x.sessionId)}">
      <div class="row space"><span class="store">${esc(x.storeName)}</span><span>${mine ? '<span class="badge">已訂</span> ' : ''}${x.isTreat ? '<span class="badge warn">請客</span> ' : ''}${isHoliday ? '<span class="badge bad">放假日</span> ' : ''}${empty ? '<span class="badge bad">菜單未設定</span> ' : ''}<span class="badge ${cutoff ? 'bad' : ''}" data-session-status>${cutoff ? '已截止' : '開放中'}</span></span></div>
      <div class="meta">${esc(x.orderDate)} · 截止 ${esc(formatCutoffLabel(x.cutoffTime, x.orderDate))} · <span data-cd="${new Date(x.cutoffTime).getTime()}"></span>${empty ? ' · 管理員尚未設定品項' : ''}${mine ? ' · 已訂 ' + money(mine.totalPrice) : ''}</div>${mine ? `<div class="meta">${paymentBadge(mine.paymentStatus)}${pickupBadge(mine.pickupStatus)}</div>${orderNoteHtml(mine)}` : ''}
    </button>`;
  };
  const weekday = (d) => ['日', '一', '二', '三', '四', '五', '六'][new Date(d + 'T00:00:00Z').getUTCDay()];
  const today = taipeiToday();
  let weekIndex = 0;
  return toolbar + renderBulletin() + `<div class="card compact-card"><h2>訂餐</h2><p class="muted">點一場次下單；截止前可修改或取消。已截止／菜單未設定會直接標示。</p></div>` +
    [...weeks.entries()].map(([w, days]) => {
      const dates = [...days.keys()].sort();
      const allDates = weekDates(w);
      const range = allDates.length ? `${allDates[0].slice(5)} ～ ${allDates[6].slice(5)}` : `${dates[0].slice(5)} ～ ${dates[dates.length - 1].slice(5)}`;
      const openWeek = weekIndex++ === 0;
      return `<details class="week" ${openWeek ? 'open' : ''}><summary>${esc(w)}（${esc(range)}）· ${esc(dates.reduce((n, d) => n + days.get(d).length, 0))} 場</summary>` +
        dates.map((d) => {
          const openDay = d === today || days.get(d).some((x) => myOrders.has(x.sessionId)) || (openWeek && d === dates.find((x) => x >= today));
          return `<details class="date-group" ${openDay ? 'open' : ''}><summary><b>${esc(d.slice(5))}（週${weekday(d)}）</b><span class="muted"> ${esc(days.get(d).length)} 場${holidays.has(d) ? ' · 放假' : ''}</span></summary>${days.get(d).map(sessionHtml).join('')}</details>`;
        }).join('') +
        `</details>`;
    }).join('');
}

/* ---------- 下單 ---------- */
// 訂單合約（與舊系統相同）：selections = [{itemId, quantity, optionIndexes: [idx]}]，
// options 為扁平陣列 [{index, name, price, required, group}]；必選群組每組恰好擇一。
async function openSession(sessionId, adminSeat) {
  // adminSeat 有值時為管理員補單／改單模式（不受截止限制，呼叫 adminGetOrderContext／adminEditOrder）
  let detail;
  if (adminSeat) {
    const ctx = await api('adminGetOrderContext', { sessionId, seatNo: adminSeat });
    detail = { ...ctx.session, menuItems: ctx.session.menuItems, existingOrder: ctx.session.existingOrder, adminUser: ctx.user };
  } else detail = await api('getSession', { sessionId });
  const menu = detail.menuItems || [];
  const existing = detail.existingOrder || null;
  const byId = new Map(menu.map((m) => [m.itemId, m]));
  // 草稿：數量 + 已選選項 index；既有訂單回填（以選項名稱對回 index）
  const draft = {};
  const missingExisting = [];
  if (existing) {
    for (const it of (existing.items || [])) {
      const m = byId.get(it.itemId);
      if (!m) { missingExisting.push(it.itemName || it.itemId); continue; }
      const idxs = (it.options || []).map((o) => m.options.findIndex((x) => x.name === o.name)).filter((i) => i >= 0);
      draft[it.itemId] = { quantity: it.quantity, optionIndexes: idxs };
    }
  }
  let noteDraft = existing?.note || '';
  const canOrder = Boolean(adminSeat) || (detail.canOrder !== false && detail.status !== 'cutoff' && detail.status !== 'closed' && detail.status !== 'draft' && new Date(detail.cutoffTime).getTime() > Date.now() && menu.length > 0);
  const requiredGroups = (m) => {
    const g = new Map();
    (m.options || []).forEach((o) => { if (o.required && o.group) { if (!g.has(o.group)) g.set(o.group, []); g.get(o.group).push(o.index); } });
    return g;
  };
  const itemTotal = (m, sel) => {
    if (!sel || !sel.quantity) return 0;
    const optCents = sel.optionIndexes.reduce((sum, idx) => sum + Number(m.options[idx]?.priceCents || 0), 0);
    return (Number(m.priceCents || 0) + optCents) * sel.quantity;
  };
  const renderSheet = () => {
    let total = 0;
    for (const [id, sel] of Object.entries(draft)) total += itemTotal(byId.get(id), sel);
    const currentNote = $('#order-note')?.value;
    if (currentNote !== undefined) noteDraft = currentNote;
    openModal(`<h2>${esc(detail.storeName)} · ${esc(detail.orderDate)}</h2>
    <p class="muted">截止：${esc(formatTaipeiDateTime(detail.cutoffTime, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))}${detail.statusLabel ? ' · ' + esc(detail.statusLabel) : ''}${detail.isHoliday ? ' · 放假日場次' : ''}${detail.isTreat ? ' · 請客場次（每人最多折抵 ' + money(detail.treatCapPerPerson ?? detail.treatCap) + '）' : ''}</p>
    ${!menu.length ? '<p class="status-pill warn">此場次尚未設定菜單，管理員補上品項後才能訂餐。</p>' : ''}
    ${!canOrder && menu.length ? '<p class="status-pill warn">此場次已截止或未開放，只能查看，不能下單、改單或取消。</p>' : ''}
    ${missingExisting.length ? `<p class="status-pill warn">原訂單有品項已不在目前菜單：${esc(missingExisting.join('、'))}。送出改單前請確認新內容。</p>` : ''}
    ${menu.map((m) => {
      const sel = draft[m.itemId] || { quantity: 0, optionIndexes: [] };
      const groups = requiredGroups(m);
      return `<div class="card" style="margin-bottom:8px">
        <div class="row space"><div><b>${esc(m.name)}</b> · ${money(m.price)}${m.dish ? `<div class="small">${esc(m.dish)}</div>` : ''}</div>
        <span class="qty"><button data-dec="${esc(m.itemId)}">−</button><span>${sel.quantity}</span><button data-inc="${esc(m.itemId)}">＋</button></span></div>
        ${(m.options || []).length ? `<div style="margin-top:6px">${[...groups.entries()].map(([g, idxs]) => `<div class="small" style="margin:4px 0"><b>${esc(g)}（必選）</b><br>${idxs.map((i) => { const o = m.options[i]; return `<button class="btn secondary chip-btn ${sel.optionIndexes.includes(i) ? 'chip-on' : ''}" data-opt="${esc(m.itemId)}|${i}" aria-pressed="${sel.optionIndexes.includes(i)}">${esc(o.name)}${o.priceCents ? '（+' + money(o.priceCents / 100) + '）' : ''}</button>`; }).join('')}</div>`).join('')}
        ${(m.options || []).filter((o) => !(o.required && o.group)).map((o) => `<button class="btn secondary chip-btn ${sel.optionIndexes.includes(o.index) ? 'chip-on' : ''}" data-opt="${esc(m.itemId)}|${o.index}" aria-pressed="${sel.optionIndexes.includes(o.index)}">${esc(o.name)}${o.priceCents ? '（+' + money(o.priceCents / 100) + '）' : ''}</button>`).join('')}</div>` : ''}
      </div>`;
    }).join('') || '<p class="muted">此場次尚無菜單，請等管理員到「每日菜單」或「菜單」補上品項。</p>'}
    <label class="lbl">備註</label>
    <input id="order-note" class="field" maxlength="120" value="${esc(noteDraft)}" placeholder="例如：少冰、不辣" ${canOrder ? '' : 'disabled'}>
    ${existing && !adminSeat ? `<div class="order-secondary-actions"><button class="btn danger" id="btn-cancel-order" ${canOrder ? '' : 'disabled'}>取消訂單</button></div>` : ''}
    <div class="modal-footer order-footer">
      <div class="order-footer-summary">
        <span>已選 <b>${esc(Object.values(draft).reduce((n, d) => n + (d.quantity || 0), 0))}</b> 份</span>
        <span>錢包 <b>${money(state.user?.walletBalance)}</b></span>
        ${detail.isTreat ? `<span>請客折抵上限 <b>${money(detail.treatCapPerPerson ?? detail.treatCap)}</b></span>` : ''}
        ${adminSeat ? `<span>為 ${esc(detail.adminUser?.name || '')}（${esc(detail.adminUser?.seatNo || '')}）補單／改單</span>` : ''}
        <span class="order-footer-total">總計 <b id="order-total">${money(total / 100)}</b></span>
      </div>
      <div class="modal-footer-actions">
        <button class="btn secondary" data-close-btn>關閉</button>
        <button class="btn cta" id="btn-submit-order" ${canOrder ? '' : 'disabled'}>${existing ? '修改訂單' : '送出訂單'}</button>
      </div>
    </div>`);
    $$('[data-inc]').forEach((b) => b.onclick = () => { if (!canOrder) { toast('此場次目前不能訂餐。'); return; } const id = b.dataset.inc; const d = draft[id] || (draft[id] = { quantity: 0, optionIndexes: [] }); d.quantity = Math.min(99, d.quantity + 1); renderSheet(); });
    $$('[data-dec]').forEach((b) => b.onclick = () => { if (!canOrder) { toast('此場次目前不能訂餐。'); return; } const id = b.dataset.dec; const d = draft[id]; if (!d) return; d.quantity = Math.max(0, d.quantity - 1); if (!d.quantity) delete draft[id]; renderSheet(); });
    $$('[data-opt]').forEach((b) => b.onclick = () => {
      if (!canOrder) { toast('此場次目前不能訂餐。'); return; }
      const [id, idxStr] = b.dataset.opt.split('|'); const idx = Number(idxStr);
      const d = draft[id] || (draft[id] = { quantity: 0, optionIndexes: [] });
      const m = byId.get(id); const opt = m.options[idx];
      if (opt.required && opt.group) {
        // 必選群組：同組只能選一項（舊系統行為）
        d.optionIndexes = d.optionIndexes.filter((i) => m.options[i].group !== opt.group);
        d.optionIndexes.push(idx);
      } else {
        const at = d.optionIndexes.indexOf(idx);
        if (at >= 0) d.optionIndexes.splice(at, 1); else d.optionIndexes.push(idx);
      }
      renderSheet();
    });
    $('#btn-submit-order').onclick = async () => {
      const selections = Object.entries(draft).filter(([, d]) => d.quantity > 0).map(([itemId, d]) => ({ itemId, quantity: d.quantity, optionIndexes: d.optionIndexes }));
      if (!selections.length) { toast('請至少選一個品項。'); return; }
      const btn = $('#btn-submit-order'); btn.disabled = true;
      try {
        if (!btn.dataset.idem) btn.dataset.idem = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
        const r = await api(adminSeat ? 'adminEditOrder' : (existing ? 'updateOrder' : 'placeOrder'), adminSeat ? { sessionId, seatNo: adminSeat, selections, note: $('#order-note').value.trim() } : { sessionId, selections, note: $('#order-note').value.trim(), idempotencyKey: btn.dataset.idem });
        toast(existing ? '訂單已修改。' : '訂單已送出。'); closeModal(); await bootstrap(); render();
        if (r.paymentStatus === 'UnpaidCash' || r.paymentStatus === 'PartiallyPaid') toast('此筆需現金繳費，請記得繳交。');
      } catch (e) { toast(e.message); btn.disabled = false; }
    };
    const cancelBtn = $('#btn-cancel-order');
    if (cancelBtn && existing && !adminSeat) cancelBtn.onclick = async () => {
      if (!confirm('確定取消這筆訂單嗎？退費會退成儲值金進錢包。')) return;
      try { await api('deleteOrder', { sessionId, orderId: existing.orderId }); toast('訂單已取消，已退費。'); closeModal(); await bootstrap(); render(); } catch (e) { toast(e.message); }
    };
  };
  renderSheet();
}

/* ---------- 投票 ---------- */
function renderVote() {
  const v = state.votes;
  if (!v) return `<div class="card"><p class="muted">載入投票中…</p></div>`;
  const mySet = new Set(v.myVotes || []);
  const remaining = Math.max(0, (v.votesPerWeek || 3) - mySet.size);
  return `<div class="sticky-toolbar" aria-label="投票常用操作">
      <button class="btn" data-action="jump" data-target="vote-stores">開始投票</button>
      <button class="btn secondary" data-action="jump" data-target="vote-reco">推薦店家</button>
      <button class="btn secondary" data-action="refresh">重新整理</button>
    </div>
    <div class="card compact-card"><h2>下週店家投票</h2><p class="muted">投票週別：${esc(v.weekLabel)}${v.dateRangeLabel ? `（${esc(v.dateRangeLabel)}）` : ''} · 每週 ${esc(v.votesPerWeek || 3)} 票，已投 ${esc(mySet.size)} 票，剩餘 ${esc(remaining)} 票。投票不會自動建立場次，管理員會依結果排程。</p></div>
    <div id="vote-stores" class="scroll-anchor">${(v.stores || []).map((st) => { const mine = mySet.has(st.storeId); return `<div class="card compact-row row space"><div><b>${esc(st.name)}</b><div class="small">${esc(v.tally?.[st.storeId] || 0)} 票${mine ? ' · 已投' : ''}</div></div>
      <button class="btn ${mine ? 'danger' : ''}" data-vote="${esc(st.storeId)}">${mine ? '撤票' : '投票'}</button></div>`; }).join('') || '<div class="card"><p class="muted">目前沒有可投票的店家。</p></div>'}</div>
    <div class="card" id="vote-reco"><h2>推薦店家</h2><p class="muted">想吃但菜單沒有的店？推薦給管理員。</p>
      <input id="reco-name" class="field" placeholder="店家名稱" maxlength="60">
      <input id="reco-note" class="field" placeholder="備註（例如：好吃的炒飯）" maxlength="200">
      <button class="btn block" data-action="reco">送出推薦</button>
      <div id="reco-list" class="small" style="margin-top:8px">${(state.myRecos?.recommendations || []).map((r) => `<p>已推薦：${esc(r.storeName)}${r.note ? ` · ${esc(r.note)}` : ''}</p>`).join('')}</div></div>`;
}

/* ---------- 錢包 / QR ---------- */
function renderWallet() {
  const w = state.wallet;
  const rows = (w?.transactions || []).map((t) => `<tr><td>${esc(formatTaipeiDateTime(t.timestamp, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))}</td><td>${esc(t.type)}${t.note ? ' · ' + esc(t.note) : ''}</td><td style="text-align:right">${money(t.amount)}</td></tr>`).join('');
  return `<div class="sticky-toolbar" aria-label="錢包常用操作">
      <button class="btn" data-action="show-qr-pay">繳費 QR</button>
      <button class="btn secondary" data-action="show-qr-pickup">取餐 QR</button>
      <button class="btn secondary" data-action="jump" data-target="wallet-orders">我的訂單</button>
      <button class="btn secondary" data-action="jump" data-target="wallet-debts">自訂欠費</button>
    </div><div class="card"><h2>我的錢包</h2><p>目前餘額 <b style="font-size:22px">${money(state.user?.walletBalance)}</b>${w?.cashUnpaid ? ` · 尚欠現金 <b style="color:#b91c1c">${money(w.cashUnpaid)}</b>` : ''}</p>
    <p class="muted">儲值與現金結帳請找管理員，或出示下方繳費 QR。</p>
    <div class="row"><button class="btn" data-action="show-qr-pay">繳費 QR</button><button class="btn secondary" data-action="show-qr-pickup">取餐 QR</button></div></div>
  <div class="card scroll-anchor" id="wallet-orders"><h2>我的訂單</h2>
    ${(w?.orders || []).map((o) => orderCardHtml(o)).join('') || '<p class="muted">目前沒有訂單。</p>'}</div>
  <details class="card compact-details"><summary>交易紀錄</summary><table class="tbl"><tr><th>時間</th><th>內容</th><th style="text-align:right">金額</th></tr>${rows || '<tr><td colspan="3" class="muted">尚無紀錄。</td></tr>'}</table>
    ${w?.hasMore ? '<button class="btn secondary block" data-action="wallet-more" style="margin-top:8px">載入更多</button>' : ''}</details>
  <div class="card scroll-anchor" id="wallet-debts"><h2>自訂欠費</h2><p class="muted">記錄同學之間的借貸（例如先幫付午餐錢）。</p>
    <div class="row"><input id="debt-seat" class="field" placeholder="對方座號" style="flex:1"><input id="debt-amt" class="field" inputmode="numeric" placeholder="金額" style="flex:1"><input id="debt-note" class="field" placeholder="備註" style="flex:2"></div>
    <button class="btn secondary block" data-action="debt-add">新增欠費（對方欠我）</button>
    <div id="debt-list" class="small" style="margin-top:8px">${(state.debts?.debts || []).map((d) => `<p>${d.mine ? esc(d.debtorSeat) + ' ' + esc(d.debtorName) + ' 欠我' : esc(d.creditorSeat) + ' ' + esc(d.creditorName) + '（我欠對方）'}：${money(d.amount)} · ${esc(d.note || '')} · ${d.status === 'Settled' ? '已核銷' : '待還'} ${d.mine && d.status !== 'Settled' ? `<button class="btn secondary" data-action="debt-settle" data-id="${esc(d.id)}">核銷</button>` : ''} ${d.mine ? `<button class="btn danger" data-action="debt-del" data-id="${esc(d.id)}">刪除</button>` : ''}</p>`).join('') || '目前沒有欠費紀錄。'}</div></div>`;
}
async function showMyQr(type) {
  const isPay = type === 'pay';
  let r;
  try { r = await api('createVerification', { type: isPay ? 'pay' : 'pickup' }); } catch (e) { toast(e.message); return; }
  openModal(`<h2>${isPay ? '繳費 QR' : '取餐 QR'}</h2>
    <p class="muted">有效期限 5 分鐘，用一次即失效；請勿截圖外流。</p>
    <div class="qrbox" id="my-qr"><p class="muted">QR 載入中…</p></div>
    <p class="muted" style="text-align:center">或報 4 位 PIN：</p>
    <p class="pin">${esc(r.pin)}</p>
    <p class="small" style="text-align:center">到期：${esc(formatTaipeiDateTime(r.expiresAt, { hour: '2-digit', minute: '2-digit', second: '2-digit' }))}</p>
    <button class="btn secondary block" data-close-btn>關閉</button>`);
  try {
    await loadScript('https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js');
    const el = $('#my-qr'); if (el) { el.innerHTML = ''; new window.QRCode(el, { text: JSON.stringify(r.payload), width: 240, height: 240, correctLevel: 2 }); }
  } catch { const el = $('#my-qr'); if (el) el.innerHTML = '<p class="muted">QR 庫載入失敗，請改用上方 4 位 PIN。</p>'; }
}

/* ---------- 行事曆 / 設定 ---------- */
const CAL_CATS = ['考試', '作業', '活動', '其他'];
const CAL_CAT_COLOR = { '考試': '#fee2e2', '作業': '#fef3c7', '活動': '#dcfce7', '其他': '#e5e7eb' };
function readFileBase64(file) {
  return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve({ base64: String(r.result).split(',')[1] || '', mimeType: file.type || 'image/jpeg' }); r.onerror = reject; r.readAsDataURL(file); });
}
function openCalendarEventModal(ev) {
  const isNew = !ev;
  const d = ev?.eventDate || state.calDate || taipeiToday();
  openModal(`<h2>${isNew ? '新增事件' : '編輯事件'}</h2>
    <label class="lbl">日期</label><input id="cal-ev-date" type="date" class="field" value="${esc(d)}">
    <label class="lbl">標題</label><input id="cal-ev-title" class="field" maxlength="100" value="${esc(ev?.title || '')}">
    <label class="lbl">分類</label><select id="cal-ev-cat" class="field">${['', ...CAL_CATS].map((c) => `<option value="${c}" ${ev?.category === c ? 'selected' : ''}>${c || '未分類'}</option>`).join('')}</select>
    <label class="lbl">說明</label><input id="cal-ev-desc" class="field" maxlength="300" value="${esc(ev?.description || '')}">
    <button class="btn block" id="btn-cal-ev-go">儲存</button>
    <button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
  $('#btn-cal-ev-go').onclick = async () => {
    try {
      const payload = { eventDate: $('#cal-ev-date').value, title: $('#cal-ev-title').value.trim(), category: $('#cal-ev-cat').value, description: $('#cal-ev-desc').value.trim() };
      if (isNew) await api('calendarCreate', payload); else await api('calendarUpdate', { id: ev.id, ...payload });
      toast('已儲存。'); closeModal(); await navigate('calendar');
    } catch (e) { toast(e.message); }
  };
}
function renderCalendar() {
  const evs = state.calendar?.events || [];
  const month = state.calMonth || taipeiToday().slice(0, 7);
  const todayStr = taipeiToday();
  const byDate = new Map();
  for (const e of evs) { if (!byDate.has(e.eventDate)) byDate.set(e.eventDate, []); byDate.get(e.eventDate).push(e); }
  // 月曆格
  const first = new Date(month + '-01T00:00:00Z');
  const startDay = first.getUTCDay();
  const daysInMonth = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const selDate = state.calDate && state.calDate.startsWith(month) ? state.calDate : todayStr.startsWith(month) ? todayStr : month + '-01';
  let cells = '';
  for (let i = 0; i < startDay; i++) cells += '<div class="cal-cell empty"></div>';
  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${month}-${String(d).padStart(2, '0')}`;
    const dayEvs = byDate.get(ds) || [];
    cells += `<button class="cal-cell ${ds === selDate ? 'sel' : ''} ${ds === todayStr ? 'today' : ''}" data-action="cal-day" data-date="${ds}">
      <span class="cal-num">${d}</span>
      ${dayEvs.slice(0, 2).map((e) => `<span class="cal-ev" style="background:${CAL_CAT_COLOR[e.category] || '#e5e7eb'}">${esc(e.title)}</span>`).join('')}
      ${dayEvs.length > 2 ? `<span class="cal-more">＋${dayEvs.length - 2}</span>` : ''}</button>`;
  }
  const dayEvs = byDate.get(selDate) || [];
  const myLeaves = state.myLeaves?.leaves || [];
  return `<div class="sticky-toolbar" aria-label="行事曆常用操作">
      <button class="btn secondary" data-action="cal-prev">‹ 上月</button>
      <button class="btn" data-action="cal-add">新增事件</button>
      ${state.user?.role === 'Admin' ? '<button class="btn secondary" data-action="cal-ai">AI 新增</button>' : ''}
      <button class="btn secondary" data-action="leave">申請請假</button>
      <button class="btn secondary" data-action="cal-next">下月 ›</button>
    </div>` + renderBulletin() + `<div class="card"><div class="row space"><h2 style="margin:0">行事曆</h2><b>${esc(month)}</b></div>
    <div class="cal-grid"><div class="cal-head">日</div><div class="cal-head">一</div><div class="cal-head">二</div><div class="cal-head">三</div><div class="cal-head">四</div><div class="cal-head">五</div><div class="cal-head">六</div>${cells}</div>
    <div class="small" style="margin-top:6px">${CAL_CATS.map((c) => `<span class="cal-ev" style="background:${CAL_CAT_COLOR[c]}">${c}</span>`).join(' ')}</div></div>
  <div class="card"><h2>${esc(selDate)} 的事件</h2>
    ${dayEvs.map((e) => `<div class="row space"><div><span class="cal-ev" style="background:${CAL_CAT_COLOR[e.category] || '#e5e7eb'}">${esc(e.category || '未分類')}</span> <b>${esc(e.title)}</b><div class="small">${esc(e.description || '')}</div></div>
      <span><button class="btn secondary" data-action="cal-edit" data-id="${esc(e.id)}">編輯</button>
      <button class="btn danger" data-action="cal-del" data-id="${esc(e.id)}">刪除</button></span></div>`).join('') || '<p class="muted">這天沒有事件。</p>'}
    <div class="row"><button class="btn" data-action="cal-add">新增事件</button>
    ${state.user?.role === 'Admin' ? '<button class="btn secondary" data-action="cal-ai">AI 辨識圖片新增</button>' : ''}
    <button class="btn secondary" data-action="cal-logs">${state.calShowLogs ? '隱藏異動紀錄' : '異動紀錄'}</button></div>
    ${state.calShowLogs ? `<div style="margin-top:8px">${(state.calLogs?.logs || []).map((l) => `<p class="small">${esc(formatTaipeiDateTime(l.createdAt, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))} · ${esc(l.action)} · ${esc(l.detail || '')}</p>`).join('') || '<p class="muted">尚無異動紀錄。</p>'}</div>` : ''}</div>
  ${`<div class="card"><h2>請假</h2>
    <p class="muted">請假需於當日 09:00 前申請；核准後當日訂單自動取消退費。</p>
    <button class="btn secondary" data-action="leave">申請請假</button>
    <h3>我的請假紀錄</h3>
    ${myLeaves.map((l) => `<p>${esc(l.leaveDate)} · ${esc(l.reason)}（${esc(l.status)}）</p>`).join('') || '<p class="muted">尚無請假申請。</p>'}</div>`}`;
}

/* ---------- 釘選桌面 / 通知教學 ---------- */
function isStandaloneApp() {
  return window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
}
function detectDeviceTab() {
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isIOS) return /CriOS|EdgiOS|FxiOS/.test(ua) ? 'ios-other' : 'ios';
  if (/Android/.test(ua)) return 'android';
  return 'desktop';
}
function pushSupportState() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  const tab = detectDeviceTab();
  if ((tab === 'ios' || tab === 'ios-other') && !isStandaloneApp()) return 'need-install';
  if (Notification.permission === 'denied') return 'denied';
  if (state.pushSubscribed) return 'on';
  return 'off';
}
const PUSH_STATE_TEXT = {
  on: '通知已開啟', off: '通知未開啟', denied: '瀏覽器已封鎖通知',
  unsupported: '此瀏覽器不支援推播', 'need-install': '需先加入主畫面，再從桌面圖示開啟通知',
};
const PUSH_SW_TIMEOUT_MS = 4000;
function pushTimeout(promise, ms, message) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => {
    const e = new Error(message); e.name = 'PushTimeoutError'; reject(e);
  }, ms))]);
}
function iosVersion() {
  const m = (navigator.userAgent || '').match(/OS (\d+)_(\d+)/);
  return m ? Number(m[1]) + Number(m[2]) / 10 : null;
}
function iosTooOldForPush() {
  const tab = detectDeviceTab();
  if (tab !== 'ios' && tab !== 'ios-other') return false;
  const v = iosVersion();
  return v !== null && v < 16.4;
}
function pushErrorMessage(err) {
  const tab = detectDeviceTab();
  const name = err?.name || '';
  if (iosTooOldForPush()) return '此裝置 iOS/iPadOS 版本低於 16.4，不支援網頁推播。請先更新系統（設定→一般→軟體更新）到 16.4 以上，再從桌面圖示開啟訂餐通。';
  if (name === 'PushTimeoutError') return '通知服務啟動逾時。請完全關閉訂餐通後，從桌面圖示重新開啟，再點「開啟通知」；仍不行請重新開機或檢查網路。';
  if (name === 'NotAllowedError' || (typeof Notification !== 'undefined' && Notification.permission === 'denied')) {
    if (tab === 'ios' || tab === 'ios-other') return '通知已被封鎖。請到 iOS「設定」→「通知」→「訂餐通」開啟「允許通知」（找不到時改看「設定」→「訂餐通」→「通知」），再回來點「重新檢查」。';
    if (tab === 'android') return '通知已被封鎖。請到 Chrome 選單→「設定」→「網站設定」→訂餐通→「通知」改為允許，或 Android「設定」→「應用程式」→「訂餐通」→「通知」開啟，再回來點「重新檢查」。';
    return '通知已被封鎖。請點網址列左邊的網站設定圖示→「通知」→改為「允許」，重新整理後再點「開啟通知」。';
  }
  if (name === 'AbortError') return '訂閱通知時被瀏覽器中斷，常見原因是網路不穩或推播服務暫時無法連線。請確認網路正常後再點一次「開啟通知」。';
  if (name === 'InvalidStateError') return '舊的通知訂閱已失效。請再點一次「開啟通知」，系統會清掉舊訂閱重新訂閱；仍失敗請移除桌面圖示後重新加入主畫面。';
  if (name === 'NotSupportedError') return '此瀏覽器不支援推播通知。iPhone 請用 Safari 加入主畫面後從桌面圖示開啟；Android／電腦請用 Chrome 或 Edge。';
  return `開啟通知失敗（${name || '未知錯誤'}）：${err?.message || '請檢查網路後再試一次，仍失敗請截圖本頁給管理員。'}`;
}
async function ensureServiceWorker() {
  if (!('serviceWorker' in navigator)) { state.pushSwState = 'unsupported'; const e = new Error('不支援 Service Worker'); e.name = 'NotSupportedError'; throw e; }
  state.pushSwState = 'registering';
  try {
    // 每次都嘗試註冊（冪等）：先前註冊失敗時這裡能重試，不會永遠卡在 ready
    await pushTimeout(navigator.serviceWorker.register('/sw.js'), PUSH_SW_TIMEOUT_MS, 'Service Worker 註冊逾時');
    const reg = await pushTimeout(navigator.serviceWorker.ready, PUSH_SW_TIMEOUT_MS, 'Service Worker 啟動逾時');
    state.pushSwState = reg.active ? 'active' : 'registered';
    return reg;
  } catch (err) { state.pushSwState = 'failed'; throw err; }
}
async function syncPushSubscription(sub) {
  if (!sub || !state.user || state.user.mustChangePassword) return;
  // 後端 pushSubscribe 以 endpoint 為鍵 upsert，冪等：重複同步不會重複建紀錄
  await api('pushSubscribe', { endpoint: sub.endpoint, keys: sub.toJSON().keys }, { timeoutMs: 10000 });
}
async function subscribePushNow() {
  if (!('PushManager' in window) || !('Notification' in window)) { const e = new Error('不支援推播'); e.name = 'NotSupportedError'; throw e; }
  if (Notification.permission === 'denied') { const e = new Error('通知已被封鎖'); e.name = 'NotAllowedError'; throw e; }
  if (Notification.permission !== 'granted') {
    const perm = await pushTimeout(Notification.requestPermission(), 30000, '等待通知權限回應逾時');
    if (perm !== 'granted') { const e = new Error('未允許通知'); e.name = 'NotAllowedError'; throw e; }
  }
  const reg = await ensureServiceWorker();
  const cfg = state.config?.pushConfigured ? state.config : await api('getPublicConfig');
  state.config = cfg;
  if (!cfg.pushConfigured || !cfg.vapidPublicKey) throw new Error('伺服器尚未設定推播金鑰，請聯絡管理員。');
  const key = urlBase64ToUint8Array(cfg.vapidPublicKey);
  let sub;
  try {
    sub = await pushTimeout(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }), 15000, '訂閱通知逾時');
  } catch (err) {
    // VAPID 金鑰輪替後舊訂閱會擋新訂閱（InvalidStateError）：清掉舊的再訂一次
    if (err?.name !== 'InvalidStateError') throw err;
    const old = await reg.pushManager.getSubscription().catch(() => null);
    if (old) await old.unsubscribe().catch(() => {});
    sub = await pushTimeout(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }), 15000, '訂閱通知逾時');
  }
  await syncPushSubscription(sub);
  localStorage.removeItem('meal.pushOptOut');
  state.pushSubscribed = true; state.pushError = '';
  return sub;
}
async function refreshPushState() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      state.pushSwState = 'unsupported'; state.pushSubscribed = false; return;
    }
    const reg = await ensureServiceWorker();
    const sub = await pushTimeout(reg.pushManager.getSubscription(), PUSH_SW_TIMEOUT_MS, '讀取通知訂閱逾時');
    if (sub) {
      // 前端有訂閱就同步後端（冪等），避免後端沒紀錄被 PUSH_REQUIRED 擋下
      try { await syncPushSubscription(sub); state.pushSubscribed = true; state.pushError = ''; }
      catch (err) { state.pushSubscribed = false; state.pushError = `通知訂閱同步失敗：${err.message || '請檢查網路後點「開啟通知」重試。'}`; }
      return;
    }
    state.pushSubscribed = false;
    // 權限已允許但訂閱遺失（換裝置/被清掉/過期）：自動重新訂閱，不必手動按
    const canAuto = state.user && !state.user.mustChangePassword
      && Notification.permission === 'granted'
      && pushSupportState() !== 'need-install'
      && !localStorage.getItem('meal.pushOptOut');
    if (canAuto) {
      try { await subscribePushNow(); }
      catch (err) { state.pushSubscribed = false; state.pushError = pushErrorMessage(err); }
    }
  } catch (err) {
    // SW 未註冊/未啟動不再無限等待：視為未訂閱，gate 會顯示開啟按鈕與原因
    state.pushSubscribed = false;
    if (state.user && !state.user.mustChangePassword) state.pushError = pushErrorMessage(err);
  }
}
function pushDiagLine() {
  const tabLabel = { ios: 'iPhone/iPad Safari', 'ios-other': 'iOS 其他瀏覽器', android: 'Android', desktop: '電腦' }[detectDeviceTab()];
  const perm = ('Notification' in window) ? { granted: '已允許', denied: '已封鎖', default: '未詢問' }[Notification.permission] : '不支援';
  const sub = state.pushSubscribed === null ? '檢查中' : state.pushSubscribed ? '已訂閱' : '未訂閱';
  const sw = { active: '已啟用', registered: '已註冊', registering: '註冊中', failed: '啟動失敗', unsupported: '不支援', unknown: '未檢查' }[state.pushSwState] || state.pushSwState;
  const ver = iosVersion();
  return `診斷：${tabLabel}${ver ? `（iOS ${ver}）` : ''} · 桌面圖示開啟：${isStandaloneApp() ? '是' : '否'} · 通知權限：${perm} · 訂閱：${sub} · 通知服務：${sw} · 版本 v23`;
}
const GUIDE_STEPS = {
  install: {
    ios: ['用 Safari 開啟訂餐通網址（ordering-master.pages.dev）。', '點畫面下方（或上方）的「分享」按鈕。', '往下找，點「加入主畫面」。', '確認名稱是「訂餐通」，點右上角「新增」。', '回到桌面，點「訂餐通」圖示開啟——用桌面圖示開啟才算完成釘選。'],
    'ios-other': ['iPhone/iPad 的 Chrome、Edge 等瀏覽器不能直接釘選，也不能開啟通知。', '先複製訂餐通網址，改用 Safari 開啟同一網址。', '在 Safari 點「分享」→「加入主畫面」→「新增」。', '之後都從桌面「訂餐通」圖示開啟，通知也要從圖示開啟才能設定。'],
    android: ['用 Chrome 開啟訂餐通。', '點右上角選單「⋮」。', '點「安裝應用程式」或「加入主畫面」。', '點「安裝／新增」，桌面會出現「訂餐通」圖示。', '之後從桌面圖示開啟即可；若瀏覽器跳出安裝提示，也可以直接點安裝。'],
    desktop: ['用 Chrome 或 Edge 開啟訂餐通。', '點網址列右邊的「安裝」圖示；或開選單找「安裝訂餐通／將此網站安裝為應用程式」。', '點「安裝」，桌面或程式清單會出現「訂餐通」。', '之後點該圖示開啟，就像一般 App。'],
  },
  notify: {
    ios: ['需要 iOS/iPadOS 16.4 以上。', '先照「釘選到桌面說明」把訂餐通加入主畫面。', '從桌面「訂餐通」圖示開啟並登入（不要用 Safari 分頁）。', '在本頁點「開啟通知」按鈕，跳出詢問時點「允許」。', '若曾拒絕：到 iOS「設定」→「通知」→「訂餐通」開啟「允許通知」；找不到時改看「設定」→「訂餐通」→「通知」。改完回訂餐通點「重新檢查」。'],
    'ios-other': ['iOS 其他瀏覽器不能開啟訂餐通通知。', '先用 Safari 把訂餐通加入主畫面（見釘選說明）。', '從桌面圖示開啟、登入，點「開啟通知」→「允許」。', '需要 iOS/iPadOS 16.4 以上。'],
    android: ['登入後點「開啟通知」按鈕，跳出詢問時點「允許」。', '若已封鎖：Chrome 選單 →「設定」→「網站設定」→ 找到訂餐通 →「通知」改為允許。', '或到 Android「設定」→「應用程式」→ Chrome／訂餐通 →「通知」開啟。', '回訂餐通再點一次「開啟通知」或「重新檢查」。'],
    desktop: ['登入後點「開啟通知」按鈕，跳出詢問時點「允許」。', '若已封鎖：點網址列左邊的網站設定圖示 →「通知」→ 改為「允許」。', '重新整理頁面後，再點「開啟通知」。'],
  },
};
let guideKind = 'install', guideTab = null, guideAuto = false;
function openGuide(kind, tab, auto = false) {
  guideKind = kind; guideAuto = auto; guideTab = tab || guideTab || detectDeviceTab();
  const tabs = [['ios', 'iPhone/iPad Safari'], ['ios-other', 'iOS 其他瀏覽器'], ['android', 'Android'], ['desktop', '電腦']];
  const steps = GUIDE_STEPS[kind][guideTab] || [];
  const standalone = isStandaloneApp();
  const pushState = pushSupportState();
  openModal(`<div class="guide-head"><h2>${kind === 'install' ? '釘選到桌面說明' : '開啟通知說明'}</h2><button class="guide-close" data-close-btn aria-label="關閉說明">×</button></div>
    <div class="guide-tabs guide-kind-tabs" role="tablist">
      <button role="tab" aria-selected="${kind === 'install'}" class="${kind === 'install' ? 'on' : ''}" data-action="guide-kind" data-kind="install">釘選到桌面</button>
      <button role="tab" aria-selected="${kind === 'notify'}" class="${kind === 'notify' ? 'on' : ''}" data-action="guide-kind" data-kind="notify">開啟通知</button>
    </div>
    ${kind === 'install' && standalone ? '<p class="status-pill ok">已從桌面圖示開啟，釘選完成。</p>' : ''}
    ${kind === 'notify' ? `<p class="status-pill ${pushState === 'on' ? 'ok' : 'warn'}">目前狀態：${esc(PUSH_STATE_TEXT[pushState])}</p>
      <p class="muted">通知用途：訂餐開始、截止前提醒、逾期欠繳催繳與行事曆提醒。可隨時在設定關閉；換手機或瀏覽器需重新開啟。系統遷移後舊訂閱已清零，所有人都要重新開啟一次。</p>` : '<p class="muted">釘選後桌面會出現「訂餐通」圖示。網頁不能自動替 iPhone 釘選，需照步驟手動加入。</p>'}
    <div class="guide-tabs" role="tablist">${tabs.map(([id, label]) => `<button role="tab" aria-selected="${guideTab === id}" class="${guideTab === id ? 'on' : ''}" data-action="guide-tab" data-tab="${id}">${label}</button>`).join('')}</div>
    <ol class="guide-steps">${steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>
    ${kind === 'install' && typeof deferredInstallPrompt !== 'undefined' && deferredInstallPrompt ? '<button class="btn cta block" data-action="install-app">立即安裝</button>' : ''}
    ${kind === 'notify' ? `<p class="small muted">${esc(pushDiagLine())}</p>${state.pushError ? `<p class="status-pill warn">${esc(state.pushError)}</p>` : ''}` : ''}
    ${kind === 'notify' && pushState === 'off' ? `<button class="btn cta block" data-action="push-toggle" ${state.pushBusy ? 'disabled' : ''}>${state.pushBusy ? '處理中…' : '開啟通知'}</button>` : ''}
    ${kind === 'notify' && pushState === 'on' ? '<button class="btn secondary block" data-action="push-toggle">關閉通知</button>' : ''}
    ${kind === 'notify' && pushState === 'need-install' ? '<button class="btn cta block" data-action="guide-install">先看釘選到桌面說明</button>' : ''}
    <button class="btn secondary block" data-close-btn style="margin-top:10px">關閉</button>`);
  const cb = $('.guide-close'); if (cb) cb.focus({ preventScroll: true });
}
/* ---------- 硬性門檻：釘選桌面 + 開啟通知，缺一不可 ---------- */
function gateStatus() {
  const standalone = isStandaloneApp();
  const push = pushSupportState();
  const notifyOk = push === 'on' && state.pushSubscribed === true && (!('Notification' in window) || Notification.permission === 'granted');
  return { standalone, push, notifyOk, checking: state.pushSubscribed === null, ok: standalone && notifyOk };
}
function gateBlocked() {
  if (!state.user || state.user.mustChangePassword) return false;
  return !gateStatus().ok;
}
async function recheckGate({ bootstrapIfOpen = true } = {}) {
  if (state.gateChecking) return gateStatus();
  state.gateChecking = true;
  try { await refreshPushState(); } finally { state.gateChecking = false; }
  const st = gateStatus();
  if (st.ok && bootstrapIfOpen && state.user && !state.boot) { try { await bootstrap(); } catch (_) {} }
  if (state.user && !state.user.mustChangePassword) render();
  return st;
}
function renderGate() {
  if (state.cdTimer) { clearInterval(state.cdTimer); state.cdTimer = null; }
  const st = gateStatus();
  const tab = detectDeviceTab();
  const installSteps = GUIDE_STEPS.install[tab] || [];
  const notifySteps = GUIDE_STEPS.notify[tab] || [];
  const item = (done, title, desc, inner) => `<section class="gate-item ${done ? 'done' : 'todo'}">
      <div class="gate-item-head"><span class="gate-badge">${done ? '已完成' : '未完成'}</span><h3>${title}</h3></div>
      <p class="muted">${desc}</p>${inner || ''}</section>`;
  const installInner = st.standalone ? '<p class="status-pill ok">已從桌面圖示開啟</p>'
    : `<ol class="guide-steps">${installSteps.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>
       ${typeof deferredInstallPrompt !== 'undefined' && deferredInstallPrompt ? '<button class="btn cta block" data-action="install-app">立即安裝</button>' : ''}
       <p class="muted">安裝完成後，請關閉此分頁，改從桌面「訂餐通」圖示重新開啟並登入。</p>`;
  let notifyInner = '';
  if (st.notifyOk) notifyInner = '<p class="status-pill ok">通知已開啟</p>';
  else if (iosTooOldForPush()) notifyInner = `<p class="status-pill warn">${esc(pushErrorMessage(new Error('iOS 版本過舊')))}</p><ol class="guide-steps">${notifySteps.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>`;
  else if (st.checking) notifyInner = '<p class="muted">正在檢查通知狀態…（最多約 4 秒，逾時會自動顯示開啟按鈕）</p><button class="btn cta block" disabled>處理中…</button>';
  else if (st.push === 'need-install') notifyInner = '<p class="status-pill warn">iPhone/iPad 必須先釘選到桌面，再從桌面圖示開啟，才能開啟通知。</p>';
  else if (st.push === 'denied') notifyInner = `<p class="status-pill warn">${esc(state.pushError || '通知已被封鎖，請先依下列步驟解除封鎖，再按「重新檢查」。')}</p><ol class="guide-steps">${notifySteps.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>`;
  else if (st.push === 'unsupported') notifyInner = `<p class="status-pill warn">此瀏覽器不支援推播通知，請改用支援的瀏覽器（iPhone 請用 Safari 釘選後從桌面圖示開啟；Android/電腦請用 Chrome 或 Edge）。</p><ol class="guide-steps">${notifySteps.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>`;
  else notifyInner = `${state.pushError ? `<p class="status-pill warn">${esc(state.pushError)}</p>` : ''}<ol class="guide-steps">${notifySteps.map((x) => `<li>${esc(x)}</li>`).join('')}</ol><button class="btn cta block" data-action="push-toggle" ${state.pushBusy ? 'disabled' : ''}>${state.pushBusy ? '處理中…' : '開啟通知'}</button>`;
  $('#app').innerHTML = `<div class="main gate-main">
    <div class="login-hero"><h1>訂餐通</h1><p>${esc(state.config?.className || '')} · 使用前請先完成兩項設定</p></div>
    <div class="card gate-card">
      <h2>尚未完成設定，暫時不能使用</h2>
      <p>為確保你能收到<strong>訂餐開始、截止提醒與欠繳催繳</strong>通知，必須同時完成「釘選到桌面」與「開啟通知」，兩項都完成後系統會自動放行。管理員也適用。</p>
      <p class="muted">目前帳號：${esc(state.user?.name || '')}（${esc(state.user?.seatNo || state.user?.studentNo || '')}）</p>
      ${item(st.standalone, '1. 釘選到桌面', '把訂餐通加入主畫面／桌面，並從桌面圖示開啟。', installInner)}
      ${item(st.notifyOk, '2. 開啟通知', '允許訂餐通推播通知。', notifyInner)}
      <p class="small muted">${esc(pushDiagLine())}<br>卡住時請截圖本頁給管理員（不含個資）。</p>
      <button class="btn block" data-action="gate-recheck" ${state.gateChecking ? 'disabled' : ''}>${state.gateChecking ? '檢查中…' : '重新檢查'}</button>
      <button class="btn danger block" data-action="logout" style="margin-top:10px">登出（換帳號）</button>
    </div></div>`;
  window.scrollTo(0, 0);
}
function renderSettings() {
  const isAdmin = state.user?.role === 'Admin';
  return `<div class="sticky-toolbar" aria-label="設定常用操作">
      <button class="btn" data-action="guide-install">釘選桌面</button>
      <button class="btn secondary" data-action="guide-notify">開啟通知</button>
      <button class="btn secondary" data-action="change-pw">修改密碼</button>
      <button class="btn danger" data-action="logout">登出</button>
    </div><div class="card"><h2>設定</h2>
    <p>帳號：${esc(state.user?.name)}（${esc(state.user?.seatNo || state.user?.studentNo)}）· 角色：${esc(roleLabel(state.user?.role))}</p>
    <button class="btn secondary block" data-action="change-name">修改姓名</button>
    <button class="btn secondary block" data-action="change-pw" style="margin-top:8px">修改密碼</button>
    <h3>安裝與通知</h3>
    <p class="status-pill ${isStandaloneApp() ? 'ok' : 'warn'}">${isStandaloneApp() ? '已從桌面圖示開啟' : '尚未從桌面圖示開啟（必須釘選到桌面才能使用）'}</p>
    <p class="status-pill ${pushSupportState() === 'on' ? 'ok' : 'warn'}">通知狀態：${esc(PUSH_STATE_TEXT[pushSupportState()])}${state.config?.pushConfigured ? '' : '（伺服器推播尚未設定）'}</p>
    <button class="btn block cta" data-action="guide-install">釘選到桌面說明</button>
    <button class="btn secondary block cta" data-action="guide-notify" style="margin-top:10px">開啟通知說明</button>
    ${pushSupportState() === 'on' ? '<button class="btn secondary block" data-action="push-toggle" style="margin-top:10px">關閉通知</button>'
      : pushSupportState() === 'off' ? `<button class="btn block" data-action="push-toggle" style="margin-top:10px" ${state.pushBusy ? 'disabled' : ''}>${state.pushBusy ? '處理中…' : '開啟通知'}</button>`
      : '<button class="btn secondary block" data-action="guide-notify" style="margin-top:10px">查看開啟方法</button>'}
    <button class="btn danger block" data-action="logout" style="margin-top:8px">登出</button>
    ${(['Officer', 'TempAdmin'].includes(state.user?.role) || isAdmin) ? `<h3>臨時管理員</h3>${tempAdminStatusHtml(state.boot?.tempAdmin, { authorized: state.user?.role === 'TempAdmin' })}<p class="muted">最後管理員活動：${esc(fmtTaipeiTime(state.boot?.tempAdmin?.lastAdminActivityAt))}</p>` : ''}
    ${isAdmin ? `<p class="muted" style="margin-top:12px">管理員設定請到「管理」分頁。</p>` : ''}
    <details class="compact-details"><summary>更新日誌</summary>
    ${(state.changelog || []).map((c) => `<p><b>${esc(c.version || '')}</b> ${esc(c.title)}<br><span class="small">${esc(c.body || '')}</span></p>`).join('') || '<p class="muted">尚無更新日誌。</p>'}</details>
  </div>`;
}

/* ---------- 管理員：場次／品項編輯 Modal ---------- */
const DEFAULT_SESSION_CUTOFF = '10:00';
function taipeiToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function taipeiNowHHmm() {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
}
function formatTaipeiHHmm(value) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return DEFAULT_SESSION_CUTOFF;
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}
// 截止日期+時間（2026-12-17 跨日截止）：datetime-local 值以台北時間呈現
function taipeiDateTimeLocal(value) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const o = {}; for (const x of parts) o[x.type] = x.value;
  return `${o.year}-${o.month}-${o.day}T${o.hour}:${o.minute}`;
}
function cutoffDateStr(value) { return taipeiDateTimeLocal(value).slice(0, 10); }
// 截止顯示：與訂餐日同日只顯示時分，跨日含日期，避免誤導
function formatCutoffLabel(cutoffTime, orderDate) {
  const local = taipeiDateTimeLocal(cutoffTime);
  if (!local) return '';
  const [date, time] = local.split('T');
  if (!orderDate || date === orderDate) return time;
  return `${date.slice(5).replace('-', '/')} ${time}`;
}
function isRealDateStr(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const d = new Date(value + 'T00:00:00Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
const WEEKDAY_ZH = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
function weekdayName(dateStr) {
  const d = new Date(String(dateStr || '') + 'T00:00:00Z');
  return Number.isFinite(d.getTime()) ? (WEEKDAY_ZH[d.getUTCDay()] || '') : '';
}
function mondayOfDate(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  const day = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() + (day === 0 ? -6 : 1 - day));
  return d.toISOString().slice(0, 10);
}
function firstMondayOfYear(year) {
  const jan1 = new Date(Date.UTC(year, 0, 1));
  jan1.setUTCDate(jan1.getUTCDate() + (1 - jan1.getUTCDay()));
  return jan1;
}
// 與舊系統／後端一致：W1 是 1 月 1 日所在週的週一，不可用 ISO 週別。
function weekLabelOf(dateStr) {
  const monday = mondayOfDate(dateStr);
  const year = Number(monday.slice(0, 4));
  const week = Math.floor((Date.parse(monday + 'T00:00:00Z') - firstMondayOfYear(year).getTime()) / (7 * 86400000)) + 1;
  return `${year}-W${week}`;
}
function weekDates(weekLabel) {
  const m = /^(\d{4})-W(\d{1,2})$/.exec(String(weekLabel || ''));
  if (!m) return [];
  const year = Number(m[1]); const week = Number(m[2]);
  if (week < 1 || week > 53) return [];
  const monday = firstMondayOfYear(year);
  monday.setUTCDate(monday.getUTCDate() + (week - 1) * 7);
  if (monday.getUTCFullYear() > year) return [];
  return Array.from({ length: 7 }, (_, i) => new Date(monday.getTime() + i * 86400000).toISOString().slice(0, 10));
}
function mondayOfWeekLabel(weekLabel) { return weekDates(weekLabel)[0] || ''; }
function shiftWeekLabel(weekLabel, weeks) {
  const monday = mondayOfWeekLabel(weekLabel);
  if (!monday) return weekLabelOf(taipeiToday());
  const d = new Date(monday + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + weeks * 7);
  return weekLabelOf(d.toISOString().slice(0, 10));
}
function defaultNewSessionDate(presetDate) {
  if (isRealDateStr(presetDate)) return presetDate;
  const today = taipeiToday();
  const monday = mondayOfWeekLabel(state.admin.schedule?.weekLabel || state.admin.scheduleWeek);
  return monday && monday > today ? monday : today;
}
function openSessionModal(session = null, presetDate = '') {
  const stores = (state.admin.schedule?.stores || []).filter((x) => !x.isDeleted);
  const isNew = !session?.sessionId;
  const orderDate = isNew ? defaultNewSessionDate(presetDate) : session.orderDate;
  const cutoff = isNew ? `${orderDate}T${DEFAULT_SESSION_CUTOFF}` : taipeiDateTimeLocal(session.cutoffTime);
  const storeLabel = (st) => {
    const bits = [];
    if (!st.isActive) bits.push('停用');
    if (st.generalMenuCount == null) bits.push('菜單數載入中');
    else if (st.generalMenuCount) bits.push(`一般菜單 ${st.generalMenuCount} 項`);
    else bits.push('每日菜單／無一般菜單');
    return `${st.name}（${bits.join(' · ')}）`;
  };
  openModal(`<h2>${isNew ? '新增場次' : '編輯場次'}</h2>
    ${stores.length ? '' : '<p class="status-pill warn">目前沒有可用的店家，請先到「菜單」新增店家。</p>'}
    ${!isNew && session.orderCount ? `<p class="status-pill warn">此場次已有 ${esc(session.orderCount)} 筆訂單；改店家、日期或請客設定前請確認。</p>` : ''}
    ${!isNew && session.isClosed ? '<p class="status-pill warn">此場次已關閉；儲存編輯不會自動重新開放。</p>' : ''}
    <label class="lbl">店家</label><select id="sm-store" class="field" ${stores.length ? '' : 'disabled'}>${stores.map((st) => `<option value="${esc(st.storeId)}" ${session?.storeId === st.storeId ? 'selected' : ''}>${esc(storeLabel(st))}</option>`).join('')}</select>
    <label class="lbl">日期</label><input id="sm-date" type="date" class="field" ${isNew ? `min="${esc(taipeiToday())}"` : ''} value="${esc(orderDate)}">
    <label class="lbl">截止日期與時間（台北時間，可跨日）</label><input id="sm-cutoff" type="datetime-local" class="field" value="${esc(cutoff)}">
    <p class="muted">預設為訂餐日當天早上 10:00；可改為前一天晚上截止或延後到訂餐日之後。${isNew ? '若該週已公布，新場次會直接開放；未公布則先成為草稿。' : ''}</p>
    <div id="sm-warning" aria-live="polite"></div>
    <label class="row small"><input type="checkbox" id="sm-treat" ${session?.isTreat ? 'checked' : ''}> 請客場次</label>
    <label class="lbl">每人免費上限（元，請客時必填）</label><input id="sm-cap" type="number" min="0.01" step="0.01" class="field" inputmode="decimal" value="${esc(session?.treatCap || '')}">
    <button class="btn block cta" id="btn-sm-go" ${stores.length ? '' : 'disabled'}>${isNew ? '新增場次' : '儲存變更'}</button>
    <button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
  const updateWarning = () => {
    const box = $('#sm-warning');
    if (!box) return;
    const store = stores.find((x) => x.storeId === $('#sm-store')?.value);
    const date = $('#sm-date')?.value || '';
    const warnings = [];
    if (store && !store.isActive) warnings.push(`「${store.name}」目前停用。`);
    if (store && isRealDateStr(date)) {
      const known = store.menuCountsByDate?.[date];
      if (known === 0) warnings.push(`「${store.name}」在 ${date} 沒有可用品項，學生點入會看到空菜單。請先到「每日菜單」補品項，或改選有菜單的店家／日期。`);
      else if (known === undefined && store.generalMenuCount === 0) warnings.push(`「${store.name}」沒有一般菜單，請確認 ${date} 已設定每日菜單，否則學生會看到空菜單。`);
    }
    if ((state.admin.schedule?.holidayDates || []).includes(date)) warnings.push(`${date} 已標記放假；場次不會自動關閉。`);
    const cutoffVal = $('#sm-cutoff')?.value || '';
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(cutoffVal) && isRealDateStr(date)) {
      const gap = Math.round((Date.parse(cutoffVal.slice(0, 10) + 'T00:00:00Z') - Date.parse(date + 'T00:00:00Z')) / 86400000);
      if (gap > 3 || gap < -7) warnings.push(`截止日期 ${cutoffVal.slice(0, 10)} 與訂餐日 ${date} 相差 ${Math.abs(gap)} 天，請確認不是選錯日期。`);
      if (new Date(cutoffVal + ':00+08:00').getTime() <= Date.now()) warnings.push('截止時間已過，學生將無法下單或改單。');
    }
    const duplicate = (state.admin.schedule?.sessions || []).find((x) => x.storeId === store?.storeId && x.orderDate === date && x.sessionId !== session?.sessionId);
    if (duplicate) warnings.push(`同店同日已有場次（${duplicate.statusLabel || (duplicate.isOpen ? '開放中' : '草稿')}），儲存時會再確認是否重複新增。`);
    box.innerHTML = warnings.map((w) => `<p class="status-pill warn">${esc(w)}</p>`).join('');
    return warnings;
  };
  ['sm-store', 'sm-cutoff'].forEach((id) => { const el = $('#' + id); if (el) el.onchange = updateWarning; });
  // 改訂餐日時截止同步平移相同天數，保留相對偏移（如前一天 21:00）
  let prevOrderDate = orderDate;
  const dateEl = $('#sm-date');
  if (dateEl) dateEl.onchange = () => {
    const next = dateEl.value;
    const cutoffEl = $('#sm-cutoff');
    if (cutoffEl && isRealDateStr(next) && isRealDateStr(prevOrderDate) && /^\d{4}-\d{2}-\d{2}T/.test(cutoffEl.value)) {
      const shift = Math.round((Date.parse(next + 'T00:00:00Z') - Date.parse(prevOrderDate + 'T00:00:00Z')) / 86400000);
      if (shift) {
        const d = new Date(cutoffEl.value.slice(0, 10) + 'T00:00:00Z');
        d.setUTCDate(d.getUTCDate() + shift);
        cutoffEl.value = d.toISOString().slice(0, 10) + cutoffEl.value.slice(10);
      }
    }
    prevOrderDate = next;
    updateWarning();
  };
  updateWarning();
  $('#btn-sm-go').onclick = async () => {
    const btn = $('#btn-sm-go');
    if (btn.disabled) return;
    const storeId = $('#sm-store').value;
    const date = $('#sm-date').value;
    const cutoffTime = $('#sm-cutoff').value.trim();
    const isTreat = $('#sm-treat').checked;
    const treatCap = isTreat ? Number($('#sm-cap').value) : 0;
    if (!storeId) { toast('請先新增店家，再新增場次。'); return; }
    if (!isRealDateStr(date)) { toast('請選擇正確的訂餐日期。'); return; }
    if (isNew && date < taipeiToday()) { toast('新增場次的訂餐日期不可為過去日期。'); return; }
    if (!/^\d{4}-\d{2}-\d{2}[T]([01]\d|2[0-3]):[0-5]\d$/.test(cutoffTime) || !isRealDateStr(cutoffTime.slice(0, 10))) { toast('請選擇正確的截止日期與時間。'); return; }
    if (isTreat && (!Number.isFinite(treatCap) || treatCap <= 0)) { toast('請客場次請填寫大於 0 的每人免費上限。'); return; }
    const warnings = updateWarning();
    if (warnings.length && !confirm(`${warnings.join('\n')}\n\n仍要${isNew ? '新增' : '儲存'}嗎？`)) return;
    if (new Date(cutoffTime + ':00+08:00').getTime() <= Date.now() && !confirm(`截止時間 ${cutoffTime.replace('T', ' ')} 已過，學生將無法下單。仍要${isNew ? '新增' : '儲存'}嗎？`)) return;
    if (!isNew && session.orderCount && (storeId !== session.storeId || date !== session.orderDate || isTreat !== Boolean(session.isTreat) || treatCap !== Number(session.treatCap || 0))
      && !confirm(`此場次已有 ${session.orderCount} 筆訂單。改店家、日期或請客設定不會自動改寫既有訂單，確定要儲存嗎？`)) return;
    btn.disabled = true;
    btn.textContent = '儲存中…';
    const payload = { sessionId: isNew ? undefined : session.sessionId, storeId, orderDate: date, cutoffTime, isTreat, treatCap, confirmExistingOrders: true };
    try {
      let result;
      try { result = await api('adminSaveSession', payload); }
      catch (e) {
        if (e.code === 'DUPLICATE_SESSION' && confirm(`${e.message}\n\n確定要建立重複的同店同日場次嗎？`)) result = await api('adminSaveSession', { ...payload, allowDuplicate: true });
        else throw e;
      }
      state.admin.scheduleWeek = result.weekLabel || weekLabelOf(date);
      closeModal();
      await loadAdminTab('schedule');
      render();
      const warnText = result.warnings?.length ? ` 注意：${result.warnings.map((w) => w.message).join(' ')}` : '';
      toast((isNew ? (result.autoOpen ? '場次已新增並開放訂餐。' : '場次已新增為草稿，請按上方「公布這一週」後學生才能訂餐。') : '場次已更新。') + warnText);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = isNew ? '新增場次' : '儲存變更';
      toast(e.message);
    }
  };
}
function openMoveSessionModal(session) {
  if (!session) { toast('找不到場次。'); return; }
  openModal(`<h2>搬移場次日期</h2>
    <p class="muted">${esc(session.storeName)} · 目前 ${esc(session.orderDate)} · 截止 ${esc(formatCutoffLabel(session.cutoffTime, session.orderDate))}${session.orderCount ? ` · 已有 ${esc(session.orderCount)} 筆訂單` : ''}</p>
    <label class="lbl">新日期</label><input id="move-date" type="date" class="field" min="${esc(taipeiToday())}" value="${esc(session.orderDate)}">
    <p class="muted">截止與訂餐日的相對偏移會保留（例如前一天 21:00 截止，搬移後仍為新日期前一天 21:00）；搬移後會自動切到新日期所在週。請確認新日期有菜單、不是放假日。</p>
    <button class="btn block cta" id="btn-move-go">搬移場次</button>
    <button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
  $('#btn-move-go').onclick = async () => {
    const date = $('#move-date').value;
    if (!isRealDateStr(date)) { toast('請選擇正確日期。'); return; }
    if (session.orderCount && date !== session.orderDate && !confirm(`此場次已有 ${session.orderCount} 筆訂單，搬移會改變訂單所屬日期。確定嗎？`)) return;
    const btn = $('#btn-move-go'); btn.disabled = true; btn.textContent = '搬移中…';
    try {
      let r;
      try { r = await api('adminUpdateSessionDate', { sessionId: session.sessionId, orderDate: date, confirmExistingOrders: true }); }
      catch (e) {
        if (e.code === 'DUPLICATE_SESSION' && confirm(`${e.message}\n\n確定仍要搬移嗎？`)) r = await api('adminUpdateSessionDate', { sessionId: session.sessionId, orderDate: date, confirmExistingOrders: true, allowDuplicate: true });
        else throw e;
      }
      state.admin.scheduleWeek = r.weekLabel || weekLabelOf(date);
      closeModal(); await loadAdminTab('schedule'); render();
      toast('場次已搬移。' + (r.warnings?.length ? ' 注意：' + r.warnings.map((w) => w.message).join(' ') : ''));
    } catch (e) { btn.disabled = false; btn.textContent = '搬移場次'; toast(e.message); }
  };
}
function openWeekCutoffModal() {
  const sched = state.admin.schedule || {};
  openModal(`<h2>整週改截止</h2>
    <p class="muted">作用範圍：${esc(sched.friendlyLabel || sched.weekLabel || '')}（${esc(sched.weekLabel || '')}）。只改今天起、未關閉的場次；過去與已關閉場次會跳過。每天套用同一時分（會覆蓋個別場次的跨日截止，改為訂餐日當天該時分）。</p>
    <p class="muted">目前共 ${esc(sched.summary?.total ?? (sched.sessions || []).length)} 場，草稿 ${esc(sched.summary?.draft ?? 0)} 場，開放 ${esc(sched.summary?.open ?? 0)} 場，空菜單 ${esc(sched.summary?.emptyMenu ?? 0)} 場。</p>
    <label class="lbl">每天截止時間（台北時間）</label><input id="week-cutoff-time" type="time" class="field" value="10:00">
    <button class="btn block cta" id="btn-week-cutoff-go">套用到這一週</button>
    <button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
  $('#btn-week-cutoff-go').onclick = async () => {
    const cutoffTime = $('#week-cutoff-time').value.trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(cutoffTime)) { toast('請輸入正確的截止時間（HH:mm）。'); return; }
    if (!confirm(`確定把 ${sched.friendlyLabel || sched.weekLabel} 今天起未關閉場次的截止改為每天 ${cutoffTime} 嗎？`)) return;
    const btn = $('#btn-week-cutoff-go'); btn.disabled = true; btn.textContent = '更新中…';
    try {
      const r = await api('adminSetWeekCutoff', { weekLabel: sched.weekLabel, cutoffTime });
      closeModal(); await loadAdminTab('schedule'); render();
      toast(`整週截止已更新 ${r.updated} 場${r.skippedPast ? `，跳過過去 ${r.skippedPast} 場` : ''}${r.skippedClosed ? `，跳過已關閉 ${r.skippedClosed} 場` : ''}${r.cutoffPassed ? `；其中 ${r.cutoffPassed} 場截止已過` : ''}。`);
    } catch (e) { btn.disabled = false; btn.textContent = '套用到這一週'; toast(e.message); }
  };
}
function openSettleWeekModal() {
  const currentWeek = weekLabelOf(taipeiToday());
  openModal(`<h2>週結算</h2>
    <p class="muted">這會把該週所有未繳／部分繳費訂單標記為已結清，並優先扣錢包餘額。請先預覽，確認筆數與金額後才可結算。</p>
    <label class="lbl">週別</label>
    <div class="row"><input id="settle-week-label" class="field" value="${esc(currentWeek)}" placeholder="例如 2026-W51" style="flex:1;margin:0">
    <button class="btn secondary" id="btn-settle-preview">預覽</button></div>
    <div id="settle-preview" aria-live="polite"><p class="muted">尚未預覽，不能直接結算。</p></div>
    <label class="row small" id="settle-future-wrap" hidden><input type="checkbox" id="settle-future-confirm"> 我知道這是未來週，仍要提前結算</label>
    <button class="btn danger block cta" id="btn-settle-go" disabled>確認結算</button>
    <button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
  let preview = null;
  const go = $('#btn-settle-go');
  const futureWrap = $('#settle-future-wrap');
  const futureConfirm = $('#settle-future-confirm');
  const syncGo = () => {
    go.disabled = !preview || !preview.unpaidOrders || (preview.isFutureWeek && !futureConfirm.checked);
    go.textContent = preview?.unpaidOrders ? `確認結算 ${preview.unpaidOrders} 筆 · ${money(preview.outstandingAmount)}` : '確認結算';
  };
  const invalidate = () => {
    preview = null;
    futureWrap.hidden = true;
    futureConfirm.checked = false;
    $('#settle-preview').innerHTML = '<p class="muted">週別已變更，請重新預覽；未預覽不能結算。</p>';
    syncGo();
  };
  $('#settle-week-label').oninput = invalidate;
  futureConfirm.onchange = syncGo;
  $('#btn-settle-preview').onclick = async () => {
    const btn = $('#btn-settle-preview');
    const weekLabel = $('#settle-week-label').value.trim();
    if (!weekLabel) { toast('請輸入週別。'); return; }
    btn.disabled = true; btn.textContent = '預覽中…';
    $('#settle-preview').innerHTML = '<p class="muted">正在計算待結算筆數與金額…</p>';
    try {
      preview = await api('adminPreviewSettleWeek', { weekLabel });
      futureWrap.hidden = !preview.isFutureWeek;
      futureConfirm.checked = false;
      const kind = preview.isFutureWeek ? '未來週' : preview.isCurrentWeek ? '本週' : '過去週';
      $('#settle-preview').innerHTML = `
        ${preview.isFutureWeek ? '<p class="status-pill warn">警告：這是未來週，場次尚未到訂餐日；提前結算會把預訂標記為已付。</p>' : ''}
        <p><b>${esc(preview.weekLabel)}（${kind}）</b><br>${esc(preview.startDate)} 至 ${esc(preview.endDate)} · 場次 ${esc(preview.sessionCount)} 場</p>
        ${preview.unpaidOrders ? `<p>待結算：<b>${esc(preview.unpaidOrders)} 筆</b>，共 <b>${money(preview.outstandingAmount)}</b>（${esc(preview.unpaidUsers)} 人）<br>
        預計扣錢包 ${money(preview.walletUsedAmount)}，現金結清 ${money(preview.cashDueAmount)}。</p>` : '<p class="status-pill">這一週沒有待結算訂單，不需要結算。</p>'}`;
    } catch (e) {
      preview = null;
      $('#settle-preview').innerHTML = `<p class="status-pill warn">${esc(e.message)}</p>`;
    } finally {
      btn.disabled = false; btn.textContent = '預覽';
      syncGo();
    }
  };
  go.onclick = async () => {
    if (!preview?.unpaidOrders) return;
    if (!confirm(`最後確認：結算 ${preview.weekLabel}（${preview.startDate} 至 ${preview.endDate}）共 ${preview.unpaidOrders} 筆、${money(preview.outstandingAmount)}？\n此操作會標記為已付並扣錢包 ${money(preview.walletUsedAmount)}。`)) return;
    go.disabled = true; go.textContent = '結算中…';
    try {
      const r = await api('adminSettleWeek', {
        weekLabel: preview.weekLabel, confirm: true,
        expectedOrders: preview.unpaidOrders, expectedCents: preview.outstandingCents,
        confirmFutureWeek: Boolean(preview.isFutureWeek && futureConfirm.checked),
      });
      closeModal();
      toast(`週結算完成：${r.settledOrders} 筆、共 ${money(r.settledAmount)}。`);
      await loadAdminTab('dashboard'); render();
    } catch (e) {
      toast(e.message);
      preview = null;
      $('#settle-preview').innerHTML = '<p class="status-pill warn">資料可能已變動，請重新預覽後再確認。</p>';
      syncGo();
    }
  };
  syncGo();
}

function openItemEditor(item, storeId) {
  const isNew = !item;
  let options = (item?.options || []).map((o) => ({ name: o.name || '', price: Number(o.priceCents ?? o.price ?? 0) / 100, required: Boolean(o.required), group: o.group || '' }));
  const renderOpts = () => {
    $('#item-opts').innerHTML = options.map((o, i) => `<div class="row" style="margin:4px 0">
      <input class="field" style="flex:2;margin:0" placeholder="選項名" value="${esc(o.name)}" data-opt-name="${i}">
      <input class="field" style="flex:1;margin:0" placeholder="加價" inputmode="numeric" value="${esc(o.price || '')}" data-opt-price="${i}">
      <label class="small"><input type="checkbox" data-opt-req="${i}" ${o.required ? 'checked' : ''}> 必選</label>
      <input class="field" style="flex:1;margin:0" placeholder="群組" value="${esc(o.group)}" data-opt-group="${i}">
      <button class="btn danger" data-opt-del="${i}">刪</button></div>`).join('') || '<p class="muted">尚無選項。</p>';
    $$('[data-opt-name]').forEach((el) => el.onchange = () => { options[Number(el.dataset.optName)].name = el.value; });
    $$('[data-opt-price]').forEach((el) => el.onchange = () => { options[Number(el.dataset.optPrice)].price = Number(el.value) || 0; });
    $$('[data-opt-req]').forEach((el) => el.onchange = () => { options[Number(el.dataset.optReq)].required = el.checked; });
    $$('[data-opt-group]').forEach((el) => el.onchange = () => { options[Number(el.dataset.optGroup)].group = el.value; });
    $$('[data-opt-del]').forEach((el) => el.onclick = () => { options.splice(Number(el.dataset.optDel), 1); renderOpts(); });
  };
  openModal(`<h2>${isNew ? '新增品項' : '編輯品項'}</h2>
    <label class="lbl">品項名</label><input id="item-name" class="field" maxlength="80" value="${esc(item?.name || '')}">
    <label class="lbl">價格（元）</label><input id="item-price" class="field" inputmode="numeric" value="${esc(item?.price ?? '')}">
    <label class="lbl">說明</label><input id="item-dish" class="field" maxlength="80" value="${esc(item?.dish || '')}">
    <label class="row small"><input type="checkbox" id="item-veg" ${item?.vegetarian ? 'checked' : ''}> 素食</label>
    <h3>客製選項</h3><div id="item-opts"></div>
    <div class="modal-footer">
      <div class="modal-footer-actions">
        <button class="btn secondary" data-close-btn>取消</button>
        <button class="btn secondary" id="btn-opt-add">＋ 新增選項</button>
        <button class="btn cta" id="btn-item-go">儲存品項</button>
      </div>
    </div>`);
  renderOpts();
  $('#btn-opt-add').onclick = () => { options.push({ name: '', price: 0, required: false, group: '' }); renderOpts(); const rows = $$('#item-opts [data-opt-name]'); const last = rows[rows.length - 1]; if (last) { last.scrollIntoView({ block: 'center' }); last.focus({ preventScroll: true }); } };
  $('#btn-item-go').onclick = async () => {
    try {
      await api('adminSaveMenuItem', { storeId, itemId: item?.itemId, name: $('#item-name').value.trim(), price: Number($('#item-price').value), dish: $('#item-dish').value.trim(), vegetarian: $('#item-veg').checked, options: options.filter((o) => o.name.trim()).map((o) => ({ name: o.name.trim(), price: o.price, required: o.required, group: o.group.trim() })) });
      toast('品項已儲存。'); closeModal(); await loadAdminTab('menu'); render();
    } catch (e) { toast(e.message); }
  };
}

/* ---------- 管理後台 ---------- */
function mergeScheduleExtras(core, extras) {
  const byId = new Map((extras.sessionExtras || []).map((x) => [x.sessionId, x]));
  const sessions = (core.sessions || []).map((x) => ({ ...x, ...(byId.get(x.sessionId) || {}) }));
  return { ...core, partial: false, sessions, stores: extras.stores || core.stores,
    recurring: extras.recurring || [],
    summary: { ...(core.summary || {}), ...(extras.summaryPatch || {}) } };
}
async function loadScheduleProgressive() {
  const seq = ++state.admin.scheduleSeq;
  const weekLabel = state.admin.scheduleWeek || shiftWeekLabel(weekLabelOf(taipeiToday()), 1);
  state.admin.scheduleWeek = weekLabel;
  const cached = state.admin.scheduleCache[weekLabel];
  if (cached) { state.admin.schedule = cached; }
  state.admin.scheduleLoading = true;
  state.admin.scheduleError = '';
  state.admin.scheduleExtrasError = '';
  if (state.view === 'admin' && state.adminTab === 'schedule') render();
  try {
    const core = await api('adminGetWeekSchedule', { weekLabel, part: 'core' }, { timeoutMs: 12000 });
    if (seq !== state.admin.scheduleSeq) return;
    state.admin.scheduleWeek = core.weekLabel || weekLabel;
    // 若有快取，先把舊的空菜單/訂單數貼回，避免閃爍；extras 回來再更新。
    state.admin.schedule = cached && cached.weekLabel === core.weekLabel
      ? mergeScheduleExtras(core, { sessionExtras: (cached.sessions || []).map((x) => ({ sessionId: x.sessionId, menuCount: x.menuCount, hasMenu: x.hasMenu, orderCount: x.orderCount, orderTotal: x.orderTotal })),
          stores: cached.stores, recurring: cached.recurring, summaryPatch: { emptyMenu: cached.summary?.emptyMenu, orders: cached.summary?.orders } })
      : core;
    state.admin.scheduleLoading = false;
    if (state.view === 'admin' && state.adminTab === 'schedule') render();
    try {
      const extras = await api('adminGetWeekSchedule', { weekLabel: core.weekLabel, part: 'extras' }, { timeoutMs: 12000 });
      if (seq !== state.admin.scheduleSeq) return;
      const full = mergeScheduleExtras(core, extras);
      state.admin.schedule = full;
      state.admin.scheduleCache[core.weekLabel] = full;
      state.admin.scheduleExtrasError = '';
    } catch (e) {
      if (seq !== state.admin.scheduleSeq) return;
      // extras 失敗：保留 core 可操作，明確標示並提供重試，不可無限顯示「載入中」。
      state.admin.scheduleExtrasError = e.message || '空菜單／訂單數載入失敗。';
      toast(`排程補充資料載入失敗：${state.admin.scheduleExtrasError}`);
    }
    if (state.view === 'admin' && state.adminTab === 'schedule') render();
  } catch (e) {
    if (seq !== state.admin.scheduleSeq) return;
    state.admin.scheduleLoading = false;
    state.admin.scheduleError = e.message || '排程載入失敗。';
    toast(`排程載入失敗：${state.admin.scheduleError}`);
    if (state.view === 'admin' && state.adminTab === 'schedule') render();
  }
}
async function loadAdminTab(tab, opts = {}) {
  state.adminTab = tab;
  try {
    if (tab === 'dashboard') { const [dashboard, overdue] = await Promise.all([api('adminGetDashboard'), api('adminGetOverdueList').catch(() => ({ overdue: [] }))]); state.admin.dashboard = dashboard; state.admin.overdue = overdue; }
    else if (tab === 'schedule') {
      if (opts.progressive) { await loadScheduleProgressive(); return; }
      state.admin.schedule = await api('adminGetWeekSchedule', state.admin.scheduleWeek ? { weekLabel: state.admin.scheduleWeek } : {});
      if (state.admin.schedule?.weekLabel) state.admin.scheduleCache[state.admin.schedule.weekLabel] = state.admin.schedule;
    }
    else if (tab === 'menu') state.admin.catalog = await api('adminCatalog');
    else if (tab === 'users') state.admin.users = await api('adminListUsers');
    else if (tab === 'verify') state.admin.verify = null;
    else if (tab === 'settings') { const [settings, aiSettings, changelogManage] = await Promise.all([api('adminGetSettings'), api('aiGetSettings').catch(() => ({ loadError: true })), api('getChangelog').catch(() => ({ changelog: [] }))]); state.admin.settings = settings; state.admin.aiSettings = aiSettings; state.admin.changelogManage = changelogManage; }
    else if (tab === 'leave') state.admin.leaves = await api('adminListLeave');
    else if (tab === 'reco') state.admin.reco = await api('listRecommendations').catch(() => ({ recommendations: [] }));
    else if (tab === 'daily') { const [daily, catalog] = await Promise.all([api('adminGetDailyMenus', { month: state.admin.dailyMonth || taipeiToday().slice(0, 7) }), state.admin.catalog ? Promise.resolve(state.admin.catalog) : api('adminCatalog')]); state.admin.daily = daily; state.admin.catalog = catalog; }
    else if (tab === 'activity') state.admin.activity = await api('adminGetActivityLog', { limit: 50 });
    else if (tab === 'treat') state.admin.treat = await api('adminGetTreatSessions');
    else if (tab === 'fund') state.admin.fund = await api('adminGetFund');
  } catch (e) { toast(e.message); }
}
function renderAdmin() {
  const tabs = [['dashboard', '總覽'], ['schedule', '排程'], ['menu', '菜單'], ['daily', '每日菜單'], ['users', '帳號'], ['verify', '核銷'], ['leave', '請假'], ['reco', '推薦'], ['treat', '請客'], ...(state.user?.role === 'Admin' ? [['fund', '班費']] : []), ['activity', '歷程'], ['settings', '設定']];
  let body = '';
  const t = state.adminTab;
  const toolbar = (label, buttons) => `<div class="sticky-toolbar admin-toolbar" aria-label="${esc(label)}">${buttons}</div>`;
  if (t === 'dashboard' && state.admin.dashboard) {
    const d = state.admin.dashboard;
    const overdue = state.admin.overdue?.overdue || [];
    body = toolbar('總覽常用操作', `
      <button class="btn" data-action="admin-order">補單／改單</button>
      <button class="btn secondary" data-action="settle-week">週結算</button>
      <button class="btn secondary" data-action="export-orders-csv">匯出訂單 CSV</button>
      <button class="btn secondary" data-action="copy-overdue">複製逾期名單</button>
      <button class="btn secondary" data-action="jump" data-target="dashboard-orders">今日訂單</button>
      <button class="btn secondary" data-action="jump" data-target="dashboard-backup">備份</button>`) +
    `<div class="card"><h2>總覽（${esc(d.date)}）</h2>
      <div class="row"><input id="day-pick" type="date" class="field" value="${esc(d.date)}" style="flex:1;margin:0"><button class="btn secondary" data-action="day-summary">查詢該日彙總</button></div>
      <p><b>全班錢包總餘額：${money(d.totalWalletBalance)}</b> <span class="muted">（${esc(d.nonzeroWalletCount ?? 0)} / ${esc(d.walletAccountCount ?? 0)} 個帳號有餘額）</span></p>
      <p class="muted">訂單 ${esc(d.totalOrders)} 筆 · 總額 ${money(d.totalAmount)} · 已付 ${money(d.paidAmount)} · 未結 ${money(d.outstandingAmount)} · 已取餐 ${esc(d.pickedUp)} 人</p>
      ${(d.byStore || []).map((b) => `<p>${esc(b.storeName)}：${esc(b.count)} 筆 · ${money(b.totalAmount)}</p>`).join('')}
      <p class="muted">今日值日：${(d.dutyStudents || []).map((x) => `${esc(x.seatNo)} ${esc(x.studentName)}`).join('、') || '未排定'}</p>
      <div class="row"><button class="btn secondary" data-action="duty-set">指派值日</button><button class="btn secondary" data-action="duty-clear">清除今日值日</button></div>
      <details class="compact-details" open><summary>未繳清名單（${esc((d.unpaidDebtors || []).length)} 人）</summary>${(d.unpaidDebtors || []).map((u) => `<div class="debtor-row"><div><b>${esc(u.seatNo)} ${esc(u.studentName)}</b><div class="small muted">待繳 ${money(u.debt)}（${esc(u.orderCount)} 筆）· 錢包 ${money(u.walletBalance)}</div></div><button class="btn" data-action="dash-settle-all" data-user="${esc(u.userId)}">繳清全部 ${money(u.debt)}</button></div>`).join('') || '<p class="muted">無未繳。</p>'}</details>
      <details class="compact-details"><summary>逾期未結（${esc(overdue.length)} 人）</summary>${overdue.map((u) => `<p>${esc(u.seatNo)} ${esc(u.studentName)}：${money(u.debt)}（${esc(u.orderCount)} 筆）</p>`).join('') || '<p class="muted">無逾期。</p>'}</details>
      ${itemSummaryHtml(d)}
      <details class="compact-details scroll-anchor" id="dashboard-orders" open><summary>訂單明細（${esc((d.orders || []).length)} 筆）</summary>${(state.admin.dashboardOrdersExpanded ? (d.orders || []) : (d.orders || []).slice(0, 30)).map((o) => orderCardHtml(o, { title: `${o.seatNo || ''} ${o.studentName || ''}`.trim(), actions: `<button class="btn danger" data-action="admin-cancel-order" data-order="${esc(o.orderId)}">取消此訂單</button>` })).join('') || '<p class="muted">這天尚無訂單。</p>'}${(d.orders || []).length > 30 ? `<button class="btn secondary block" data-action="dashboard-orders-toggle">${state.admin.dashboardOrdersExpanded ? '收合明細（只顯示前 30 筆）' : `顯示全部 ${esc((d.orders || []).length)} 筆明細`}</button>` : ''}</details></div>
      <details class="card compact-details scroll-anchor" id="dashboard-backup"><summary>備份</summary><p class="muted">匯出會分頁下載完整資料（每頁 500 筆），不截斷；密碼雜湊、PIN／QR 雜湊、AI 金鑰已剔除。</p><button class="btn secondary" data-action="export-backup">下載備份（JSON）</button>
      <p class="muted" style="margin-top:8px">還原備份請用離線遷移工具先驗證再匯入；線上還原需在設定頁的「還原備份」區上傳備份檔並輸入確認碼。</p></details>`;
  } else if (t === 'fund' && state.admin.fund) {
    const f = state.admin.fund;
    const neg = (cents, val) => Number(cents) < 0 ? `<b class="neg">${money(val)}</b>` : `<b>${money(val)}</b>`;
    const catLabel = { store: '付店家', refund: '退款', other: '其他', class_debt: '還欠班費' };
    const typeLabel = { expense: '支出', adjustment: '調整', count: '實點', baseline: '錢盒起點', payable: '欠班費應付' };
    body = `<div class="card"><h2>班費總帳</h2>
      <p class="muted">錢盒＝起點金額＋之後繳款（現金結清、現金儲值自動加入）－記帳支出（從錢盒拿錢要登記）。總結算餘額＝錢盒＋應收欠費－應付店家（每天場次支出）－儲值金（錢包餘額）－欠班費，自動計算。</p>
      <p style="font-size:1.3em">錢盒：${neg(f.boxCents, f.box)}</p>
      <p class="small muted">起點 ${money(f.baselineBox)}${f.baselineAt ? `（${esc(fmtTaipeiTime(f.baselineAt))} 設定）` : '（尚未設定起點）'}＋起點後繳款 ${money(f.inflowSince)}－起點後支出 ${money(f.expenseSince)}${Number(f.adjustmentSinceCents) ? `＋調整 ${money(f.adjustmentSince)}` : ''}</p>
      <p style="font-size:1.3em">總結算餘額：${neg(f.netCents, f.net)}</p>
      <p>＋應收欠費：<b>${money(f.receivable)}</b> <span class="muted">（未付清訂單 ${money(f.receivableOrders)} ${esc(f.receivableOrderPeople)} 人 ${esc(f.receivableOrderCount)} 筆＋自訂欠費 ${money(f.receivableCustom)} ${esc(f.receivableCustomPeople)} 人 ${esc(f.receivableCustomCount)} 筆）</span></p>
      <p>－應付店家：<b>${money(f.payableStore)}</b> <span class="muted">（今日已訂 ${money(f.payableToday)}＋未來已訂 ${money(f.payableFuture)}－今日起已付店家 ${money(f.storePaidUpcoming)}；過去場次視為已付）</span></p>
      <p>－儲值金（錢包餘額）：<b>${money(f.walletLiability)}</b> <span class="muted">（${esc(f.walletPeople)} 人有餘額，同學預付）</span></p>
      <p>－欠班費：<b>${money(f.classDebt)}</b> <span class="muted">（系統外應付，償還時在下方登記支出選「還欠班費」）</span></p>
      ${f.countedCents === null ? '<p class="muted">盒子實點金額：尚未登記（清算盒子後在下方填入，與錢盒對帳）。</p>'
        : `<p>盒子實點金額：<b>${money(f.counted)}</b> <span class="muted">（${esc(fmtTaipeiTime(f.countedAt))} 登記）</span></p>
           ${Number(f.diffCents) < 0 ? `<p class="neg" style="font-size:1.15em"><b>不足 ${money(-f.diff)}</b>（實點比錢盒少）</p>`
             : Number(f.diffCents) > 0 ? `<p style="font-size:1.15em"><b>多出 ${money(f.diff)}</b>（實點比錢盒多）</p>`
             : '<p style="font-size:1.15em"><b>帳實相符</b></p>'}`}
    </div>
    <div class="card"><h3>登記支出（從錢盒拿錢）</h3>
      <div class="row"><input id="fund-exp-date" type="date" class="field" value="${esc(taipeiToday())}" style="flex:1;margin:0">
      <select id="fund-exp-cat" class="field" style="flex:1;margin:0" aria-label="支出類別"><option value="store">付店家</option><option value="refund">退款</option><option value="class_debt">還欠班費</option><option value="other">其他</option></select></div>
      <div class="row"><input id="fund-exp-amount" type="number" inputmode="decimal" min="0" step="1" class="field" placeholder="金額（元）" style="flex:1;margin:0">
      <input id="fund-exp-note" class="field" placeholder="備註（例：付蝦米飯 12/29）" style="flex:2;margin:0"></div>
      <button class="btn block" data-action="fund-add-expense">登記支出</button>
      <p class="muted">取消訂單的退費一律退成儲值金進錢包（含現金繳的），現金留在錢盒、儲值金增加，不要再登記退款支出。</p>
    </div>
    <div class="card"><h3>盒子實點</h3>
      <p class="muted">清算盒子後填入實際金額，系統會算出與錢盒的差額。</p>
      <div class="row"><input id="fund-count" type="number" inputmode="decimal" min="0" step="1" class="field" placeholder="實點金額（元）" value="${f.countedCents === null ? '' : esc(f.counted)}" style="flex:1;margin:0">
      <button class="btn" data-action="fund-set-count">登記實點</button></div>
    </div>
    <div class="card"><h3>欠班費</h3>
      <p class="muted">系統外欠班費應付，目前 ${neg(f.classDebtCents, f.classDebt)}。填入新的應付總額後按儲存；償還請用上方登記支出選「還欠班費」。</p>
      <div class="row"><input id="fund-class-debt" type="number" inputmode="decimal" min="0" step="1" class="field" value="${esc(f.classDebt)}" style="flex:1;margin:0" aria-label="欠班費金額">
      <button class="btn" data-action="fund-set-class-debt">儲存欠班費</button></div>
    </div>
    <div class="card"><h3>錢盒起點重設</h3>
      <p class="muted">重新清算後可用實點金額重設起點，之後繳款與支出從新起點計算（舊紀錄保留、不再計入）。</p>
      <div class="row"><input id="fund-baseline" type="number" inputmode="decimal" min="0" step="1" class="field" placeholder="起點金額（元）" style="flex:1;margin:0" aria-label="錢盒起點金額">
      <button class="btn" data-action="fund-set-baseline">重設起點</button></div>
    </div>
    <div class="card"><h3>歷史紀錄</h3>
      ${(f.entries || []).map((e) => `<div class="debtor-row"><div><b>${esc(typeLabel[e.type] || e.type)}${e.type === 'expense' ? '・' + esc(catLabel[e.category] || '其他') : ''}</b>
        <div class="small muted">${esc(e.entryDate || '')} · ${esc(e.createdBySeatNo)} ${esc(e.createdByName)}${e.note ? ' · ' + esc(e.note) : ''}</div></div>
        <div style="text-align:right">${e.type === 'expense' ? `<b>-${money(e.amount)}</b>` : neg(e.amountCents, e.amount)}
        ${e.type === 'expense' && e.mine ? `<div><button class="btn danger" data-action="fund-del-expense" data-id="${esc(e.id)}">刪除</button></div>` : ''}</div></div>`).join('') || '<p class="muted">尚無登記紀錄。</p>'}
      <p class="muted">只能刪除自己登記的支出；刪除會保留稽核紀錄。</p>
    </div>`;
  } else if (t === 'schedule' && (!state.admin.schedule || (state.admin.scheduleLoading && state.admin.schedule.weekLabel !== state.admin.scheduleWeek))) {
    const wk = state.admin.scheduleWeek || shiftWeekLabel(weekLabelOf(taipeiToday()), 1);
    const dates = weekDates(wk);
    body = toolbar('排程常用操作', `
      <button class="btn" data-action="add-session" data-date="">＋ 新增場次</button>
      <button class="btn secondary" data-action="schedule-prev-week">‹ 上一週</button>
      <button class="btn secondary" data-action="schedule-this-week">本週</button>
      <button class="btn secondary" data-action="schedule-next-week">下一週 ›</button>`) +
    (state.admin.scheduleError && !state.admin.scheduleLoading
      ? `<div class="card compact-card"><h2>週排程：${esc(wk)}</h2>
        <p class="status-pill warn">排程載入失敗：${esc(state.admin.scheduleError)}</p>
        <button class="btn block cta" data-action="schedule-retry">重新載入排程</button></div>`
      : `<div class="card compact-card"><h2>週排程：${esc(wk)}</h2><p class="muted">載入場次中…</p>
        ${dates.map((d) => `<details class="schedule-day"><summary><span><b>${esc(d)}（${esc(weekdayName(d))}）</b></span><span class="muted">載入中</span></summary><p class="muted">載入中…</p></details>`).join('')}
      </div>`);
  } else if (t === 'schedule' && state.admin.schedule) {
    const s = state.admin.schedule;
    const hol = new Set(s.holidayDates || []);
    const byDate = new Map();
    for (const x of (s.sessions || [])) { if (!byDate.has(x.orderDate)) byDate.set(x.orderDate, []); byDate.get(x.orderDate).push(x); }
    const dates = s.dates?.length ? s.dates : weekDates(s.weekLabel);
    const summary = s.summary || {};
    const statusBadge = (x) => {
      const cls = x.status === 'open' ? '' : x.status === 'draft' ? 'warn' : 'bad';
      return `<span class="badge ${cls}">${esc(x.statusLabel || (x.isOpen ? '開放中' : '草稿'))}</span>`;
    };
    body = toolbar('排程常用操作', `
      <button class="btn" data-action="add-session" data-date="">＋ 新增場次</button>
      <button class="btn" data-action="publish-week">公布這一週</button>
      <button class="btn secondary" data-action="set-week-cutoff">整週改截止</button>
      <button class="btn secondary" data-action="schedule-prev-week">‹ 上一週</button>
      <button class="btn secondary" data-action="schedule-this-week">本週</button>
      <button class="btn secondary" data-action="schedule-next-week">下一週 ›</button>
      <button class="btn secondary" data-action="admin-tab-jump" data-tab="daily">每日菜單</button>
      <button class="btn secondary" data-action="jump" data-target="recurring-card">固定店家</button>`) +
    `<div class="card compact-card"><h2>週排程：${esc(s.friendlyLabel || s.weekLabel)} <span class="muted">（${esc(s.weekLabel)}）</span></h2>
      <p class="muted">共 ${esc(summary.total ?? (s.sessions || []).length)} 場 · 開放 ${esc(summary.open ?? 0)} · 草稿 ${esc(summary.draft ?? 0)} · 已截止 ${esc(summary.cutoff ?? 0)} · 已關閉 ${esc(summary.closed ?? 0)} · 空菜單 ${summary.emptyMenu == null ? '…' : esc(summary.emptyMenu)} · 訂單 ${summary.orders == null ? '…' : esc(summary.orders)} 筆。${s.partial ? '（空菜單／訂單數載入中）' : ''}預設先看下週；新增後會自動切到該場次所在週。</p>
      ${state.admin.scheduleExtrasError ? `<p class="status-pill warn">空菜單／訂單數載入失敗：${esc(state.admin.scheduleExtrasError)} <button class="btn secondary btn-inline" data-action="schedule-retry">重新載入</button></p>` : ''}
      ${summary.emptyMenu ? `<p class="status-pill warn">這一週有 ${esc(summary.emptyMenu)} 場沒有可用品項，學生點入會看到空菜單。請到「每日菜單」補品項，或編輯／關閉該場次。</p>` : ''}
      ${dates.map((d) => {
        const rows = byDate.get(d) || [];
        const isToday = d === (s.today || taipeiToday());
        const openDay = isToday || rows.some((x) => x.status === 'open' || x.hasMenu === false || x.isHoliday) || d >= (s.today || taipeiToday());
        return `<details class="schedule-day" ${openDay ? 'open' : ''}>
          <summary><span><b>${esc(d)}（${esc(weekdayName(d))}）</b>${isToday ? ' <span class="badge">今天</span>' : ''}${hol.has(d) ? ' <span class="badge bad">放假</span>' : ''}</span><span class="muted">${esc(rows.length)} 場</span></summary>
          ${rows.map((x) => `<div class="session-row ${x.hasMenu === false ? 'is-empty-menu' : ''}">
            <div class="session-row-main"><b>${esc(x.storeName)}</b> ${statusBadge(x)}${x.hasMenu === false ? ' <span class="badge bad">空菜單</span>' : ''}${x.isHoliday ? ' <span class="badge bad">放假日</span>' : ''}${x.storeIsActive === false ? ' <span class="badge bad">店家停用</span>' : ''}
              <div class="small">截止 ${esc(formatCutoffLabel(x.cutoffTime, x.orderDate))} · 品項 ${x.menuCount == null ? '載入中' : esc(x.menuCount)} · 訂單 ${x.orderCount == null ? '載入中' : esc(x.orderCount) + ' 筆'}${x.isTreat ? ` · 請客（每人上限 ${money(x.treatCap)}，已折抵 ${money(x.treatUsed)}）` : ''}</div>
            </div>
            <div class="session-row-actions">
              <button class="btn secondary btn-inline" data-action="edit-session" data-id="${esc(x.sessionId)}">編輯</button>
              <button class="btn secondary btn-inline" data-action="move-session" data-id="${esc(x.sessionId)}">搬移</button>
              ${x.isClosed ? `<button class="btn btn-inline" data-action="reopen-session" data-id="${esc(x.sessionId)}">重新開放</button>` : x.isOpen ? `<button class="btn secondary btn-inline" data-action="close-session" data-id="${esc(x.sessionId)}">關閉</button>` : ''}
              <button class="btn danger btn-inline" data-action="del-session" data-id="${esc(x.sessionId)}">刪除</button>
            </div></div>`).join('') || '<p class="muted">這天尚無場次。</p>'}
          <div class="row schedule-day-actions"><button class="btn secondary" data-action="add-session" data-date="${esc(d)}">在此日新增</button>
          <button class="btn secondary" data-action="set-holiday" data-date="${esc(d)}">${hol.has(d) ? '取消放假' : '設放假'}</button></div>
        </details>`;
      }).join('')}
    </div>
    <details class="card compact-details scroll-anchor" id="recurring-card" open><summary>每日固定店家</summary>
      <p class="muted">設定後自動產生未來 14 天場次，包含週末、放假除外、已過截止不產生，每小時自動補展開。若店家靠每日菜單，請確認週末／假日前後已有品項，否則會出現空菜單場次。</p>
      ${s.recurring == null ? '<p class="muted">固定店家載入中…</p>' : ((s.recurring || []).map((r) => `<p>${esc(r.storeName)} · 每天截止 ${esc(r.cutoffTime)}${r.storeIsActive === false ? ' · <span class="badge bad">店家停用</span>' : ''}${!r.generalMenuCount ? ' · 每日菜單店' : ` · 一般菜單 ${esc(r.generalMenuCount)} 項`} <button class="btn danger btn-inline" data-action="recurring-off" data-store="${esc(r.storeId)}">停用</button></p>`).join('') || '<p class="muted">目前沒有固定店家。</p>')}
      <div class="row"><select id="rec-store" class="field" style="flex:2;margin:0">${(s.stores || []).map((st) => `<option value="${esc(st.storeId)}">${esc(st.name)}${st.isActive ? '' : '（停用）'}${st.generalMenuCount == null ? ' · 菜單數載入中' : st.generalMenuCount ? ` · 一般菜單 ${esc(st.generalMenuCount)} 項` : ' · 每日菜單／無一般菜單'}</option>`).join('')}</select>
      <input id="rec-cutoff" type="time" class="field" value="10:00" style="flex:1;margin:0" placeholder="HH:mm">
      <button class="btn" data-action="recurring-set">設為固定店家</button></div>
      <button class="btn danger" data-action="recurring-clear" style="margin-top:8px">取消全部固定店家（未來場次退款刪除）</button></details>`;
  } else if (t === 'menu' && state.admin.catalog) {
    const c = state.admin.catalog;
    const items = (c.items || c.menuItems || []).filter((m) => !m.isDeleted);
    const visibleStores = (c.stores || []).filter((st) => !st.isDeleted);
    const byStore = new Map();
    for (const m of items) { if (!byStore.has(m.storeId)) byStore.set(m.storeId, []); byStore.get(m.storeId).push(m); }
    const q = (state.menuSearch || '').trim().toLowerCase();
    const itemMatch = (m) => !q || [m.name, m.dish, ...(m.options || []).map((o) => o.name)].some((x) => String(x || '').toLowerCase().includes(q));
    let matchStores = 0, matchItems = 0, rendered = 0;
    const CAP = q ? 300 : (state.menuRenderCap || 300);
    const storeBlocks = visibleStores.map((st) => {
      const all = byStore.get(st.storeId) || [];
      const inactive = all.filter((m) => !m.isActive).length;
      const storeHit = q && String(st.name || '').toLowerCase().includes(q);
      const shown = q ? (storeHit ? all : all.filter(itemMatch)) : all;
      if (q && !shown.length) return '';
      if (q) { matchStores++; matchItems += shown.length; }
      const open = q ? !state.menuSearchClosed.has(st.storeId) : state.menuOpen.has(st.storeId);
      let itemsHtml = '';
      if (open) {
        const slice = shown.slice(0, Math.max(0, CAP - rendered));
        rendered += slice.length;
        itemsHtml = `<div class="menu-store-body">
          ${slice.map((m) => `<div class="menu-item"><div class="menu-item-main"><b>${esc(m.name)}</b> · ${money(m.price)}${m.dish ? `<div class="small">${esc(m.dish)}</div>` : ''}${m.vegetarian ? ' <span class="badge">素食</span>' : ''} ${m.isActive ? '' : '<span class="badge bad">停售</span>'}</div>
            <div class="menu-item-actions">
            <button class="btn secondary" data-action="edit-item" data-id="${esc(m.itemId)}" data-store="${esc(st.storeId)}">編輯</button>
            <button class="btn secondary" data-action="toggle-item" data-id="${esc(m.itemId)}" data-on="${m.isActive ? 0 : 1}">${m.isActive ? '停售' : '恢復'}</button>
            <button class="btn danger" data-action="del-item" data-id="${esc(m.itemId)}">刪除</button></div></div>`).join('') || '<p class="muted">尚無品項。</p>'}
          ${shown.length > slice.length ? `<p class="muted">此店還有 ${esc(shown.length - slice.length)} 個品項未顯示${q ? '，請縮小搜尋關鍵字' : '，點下方「顯示更多品項」繼續載入'}。</p>` : ''}
          <div class="row menu-add-row"><input class="field" id="ni-name-${esc(st.storeId)}" placeholder="品項名"><input class="field" id="ni-price-${esc(st.storeId)}" placeholder="價格" inputmode="numeric"><button class="btn" data-action="add-item" data-store="${esc(st.storeId)}">新增品項</button></div>
          <div class="row"><button class="btn secondary" data-action="batch-add-items" data-store="${esc(st.storeId)}">批次新增品項</button>
          <button class="btn secondary" data-action="batch-price" data-store="${esc(st.storeId)}">批次調價</button>
          <button class="btn secondary" data-action="ai-scan-menu" data-store="${esc(st.storeId)}">AI 拍照辨識新增</button>
          <button class="btn danger" data-action="del-store" data-id="${esc(st.storeId)}">刪除店家</button></div></div>`;
      }
      return `<section class="menu-store">
        <button class="menu-store-head" data-action="menu-toggle" data-store="${esc(st.storeId)}" aria-expanded="${open}">
          <span class="menu-store-name">${esc(st.name)}${st.isActive ? '' : ' <span class="badge bad">停用</span>'}</span>
          <span class="menu-store-meta">${esc(all.length)} 個品項${inactive ? ` · 停售 ${esc(inactive)}` : ''}${q ? ` · 符合 ${esc(shown.length)}` : ''}</span>
          <span class="menu-chevron" aria-hidden="true">${open ? '▾ 收合' : '▸ 展開'}</span>
        </button>${itemsHtml}</section>`;
    }).join('');
    body = `<div class="sticky-toolbar admin-toolbar menu-sticky" aria-label="菜單常用操作">
        <input id="menu-search" class="field menu-search" type="search" placeholder="搜尋店家、品項、菜色或選項" value="${esc(state.menuSearch || '')}" autocomplete="off" enterkeyhint="search" aria-label="搜尋菜單">
        ${q ? '<button class="btn secondary" data-action="menu-clear-search">清除</button>' : ''}
        <button class="btn secondary" data-action="menu-expand-all">全部展開</button>
        <button class="btn secondary" data-action="menu-collapse-all">全部收合</button>
        <button class="btn" data-action="jump" data-target="new-store-row">新增店家</button>
      </div>
      <div class="card"><h2>菜單目錄</h2>
      <p class="muted">共 ${esc(visibleStores.length)} 家店、${esc(items.length)} 個一般品項。點店名展開或收合；搜尋與展開／收合固定在上方。</p>
      <p class="muted" aria-live="polite">${q ? `符合 ${esc(matchStores)} 家店、${esc(matchItems)} 個品項${matchItems > 300 ? '（先顯示 300 個，請縮小關鍵字）' : ''}` : ''}</p>
      <div class="row scroll-anchor" id="new-store-row"><input id="new-store" class="field" placeholder="新店家名稱" style="flex:1"><button class="btn" data-action="add-store">新增店家</button></div>
      ${!q && items.length > rendered ? `<div class="row" style="margin:10px 0"><button class="btn secondary" data-action="menu-show-more">顯示更多品項（已顯示 ${esc(rendered)} / ${esc(items.length)}）</button></div>` : ''}
      ${q && !matchStores ? `<div class="empty-state"><h3>找不到符合「${esc(state.menuSearch.trim())}」的店家或品項</h3><p class="muted">換個關鍵字，或清除搜尋看全部菜單。</p><button class="btn" data-action="menu-clear-search">清除搜尋</button></div>` : storeBlocks}
      </div>`;
  } else if (t === 'users' && state.admin.users) {
    const q = (state.userSearch || '').trim().toLowerCase();
    const users = (state.admin.users.users || []).filter((u) => !q || [u.seatNo, u.studentNo, u.name, u.role, roleLabel(u.role)].some((x) => String(x || '').toLowerCase().includes(q)));
    body = `<div class="sticky-toolbar admin-toolbar" aria-label="帳號常用操作">
        <input id="user-search" class="field toolbar-search" type="search" placeholder="搜尋座號、姓名、角色" value="${esc(state.userSearch || '')}" aria-label="搜尋帳號">
        ${q ? '<button class="btn secondary" data-action="user-clear-search">清除</button>' : ''}
        <button class="btn" data-action="jump" data-target="new-user-row">新增帳號</button>
      </div>
      <div class="card"><h2>帳號管理</h2>
      <h3>臨時管理員身分</h3>
      ${tempAdminStatusHtml(state.admin.users.tempAdmin)}
      <p class="muted">臨時管理員：${esc((state.admin.users.users || []).filter((u) => u.role === 'TempAdmin').map((u) => `${u.seatNo || u.studentNo} ${u.name}`).join('、') || '尚未指定')} · 最後管理員活動：${esc(fmtTaipeiTime(state.admin.users.tempAdmin?.lastAdminActivityAt))}</p>
      <p class="muted">直接在下方身分選單選「臨時管理員」即可（新增帳號也可直接選）。規則：週一至週五若管理員 10:00 前未使用系統（放假日不啟動），臨時管理員 10:00–14:00 自動啟動（可日常管理，不可改身分、刪帳號、清除/還原、改敏感設定）；未啟動時同幹部唯讀當日訂單。幹部只能唯讀當日訂單。</p>
      <p><b>全班錢包總餘額：${money(state.admin.users.totalWalletBalance)}</b> <span class="muted">（${esc(state.admin.users.nonzeroWalletCount ?? 0)} / ${esc(state.admin.users.walletAccountCount ?? 0)} 個帳號有餘額）</span></p>
      <div class="row scroll-anchor" id="new-user-row"><input id="nu-no" class="field" placeholder="座號" style="flex:1"><input id="nu-name" class="field" placeholder="姓名" style="flex:1"><input id="nu-pw" class="field" type="password" placeholder="初始密碼（至少 8 字元）" style="flex:1"><select id="nu-role" class="field" style="flex:1" aria-label="身分"><option value="Student">學生</option><option value="Officer">幹部</option><option value="TempAdmin">臨時管理員</option><option value="Admin">管理員</option></select><button class="btn" data-action="add-user">新增帳號</button></div>
      <p class="muted">新增帳號時由管理員設定初始密碼；若要讓學生用預設密碼登入，可用「重設密碼」將其密碼重設為預設密碼 lunch1234（下次登入需重新設定）。${q ? `目前顯示 ${esc(users.length)} 個符合帳號。` : ''}</p>
      <table class="tbl"><tr><th>座號</th><th>姓名</th><th>角色</th><th>錢包</th><th></th></tr>
      ${users.map((u) => `<tr><td>${esc(u.seatNo || u.studentNo)}</td><td>${esc(u.name)}${u.dutyExempt ? '（免值日）' : ''}${u.isDisabled ? ' <span class="badge bad">停用</span>' : ''}</td><td>${esc(roleLabel(u.role))}</td><td>${money(u.walletBalance)}</td>
        <td><button class="btn secondary" data-action="topup" data-id="${esc(u.id)}">儲值</button>
        <button class="btn secondary" data-action="manual-balance" data-id="${esc(u.id)}">調帳</button>
        <button class="btn secondary" data-action="reset-pw" data-id="${esc(u.id)}">重設密碼</button>
        <select data-role-select="${esc(u.id)}" class="field role-select" aria-label="身分">${['Student', 'Officer', 'TempAdmin', 'Admin'].map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${roleLabel(r)}</option>`).join('')}</select>
        <button class="btn secondary" data-action="duty-exempt" data-id="${esc(u.id)}" data-on="${u.dutyExempt ? 0 : 1}">${u.dutyExempt ? '取消免值日' : '免值日'}</button>
        <button class="btn secondary" data-action="toggle-user" data-id="${esc(u.id)}" data-on="${u.isDisabled ? 1 : 0}">${u.isDisabled ? '啟用' : '停用'}</button>
        <button class="btn danger" data-action="del-user" data-id="${esc(u.id)}">刪除</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">找不到符合的帳號。</td></tr>'}</table></div>`;
  } else if (t === 'verify') {
    body = `<div class="card verify-card"><h2>核銷查詢</h2>
      <p class="muted">選擇一種方式查詢學生，結果會顯示今日訂單、歷史未繳、備註與選項。</p>
      <section class="verify-method" aria-labelledby="verify-scan-title">
        <h3 id="verify-scan-title">1. 掃描 QR</h3>
        <div class="verify-method-actions">
          <button class="btn" data-action="scan">開啟相機掃碼</button>
          <button class="btn secondary" data-action="scan-photo">上傳照片掃碼</button>
        </div>
        <input id="scan-photo-file" type="file" accept="image/*" style="display:none">
        <div id="qr-reader"></div>
      </section>
      <section class="verify-method" aria-labelledby="verify-pin-title">
        <h3 id="verify-pin-title">2. 輸入 4 位 PIN</h3>
        <label class="lbl" for="verify-pin">PIN</label>
        <div class="verify-input-row">
          <input id="verify-pin" class="field scroll-anchor" inputmode="numeric" autocomplete="one-time-code" maxlength="4" placeholder="例如 1234">
          <button class="btn" data-action="resolve-pin">查詢</button>
        </div>
      </section>
      <section class="verify-method" aria-labelledby="verify-seat-title">
        <h3 id="verify-seat-title">3. 輸入座號</h3>
        <label class="lbl" for="verify-seat">座號</label>
        <div class="verify-input-row">
          <input id="verify-seat" class="field scroll-anchor" inputmode="numeric" placeholder="例如 05">
          <button class="btn secondary" data-action="resolve-seat">查詢</button>
        </div>
      </section>
      <div id="verify-result" aria-live="polite"></div></div>`;
  } else if (t === 'leave' && state.admin.leaves) {
    body = toolbar('請假常用操作', `<button class="btn secondary" data-action="refresh">重新整理</button>`) +
    `<div class="card"><h2>請假審核</h2>
      ${(state.admin.leaves.leaves || []).map((l) => `<p>${esc(l.leaveDate)} · ${esc(l.seatNo)} ${esc(l.studentName)}：${esc(l.reason)}（${esc(l.status)}）
        ${l.status === 'Pending' ? `<button class="btn" data-action="leave-ok" data-id="${esc(l.id)}">批准</button> <button class="btn danger" data-action="leave-no" data-id="${esc(l.id)}">拒絕</button>` : ''}</p>`).join('') || '<p class="muted">沒有請假申請。</p>'}</div>`;
  } else if (t === 'daily' && state.admin.daily) {
    const daily = state.admin.daily;
    // 後端不再重複回傳 days，前端由 items/sessions 分組
    const dayMap = new Map();
    for (const m of daily.items || []) { if (!dayMap.has(m.menuDate)) dayMap.set(m.menuDate, { date: m.menuDate, items: [], sessions: [] }); dayMap.get(m.menuDate).items.push(m); }
    for (const x of daily.sessions || []) { if (!dayMap.has(x.orderDate)) dayMap.set(x.orderDate, { date: x.orderDate, items: [], sessions: [] }); dayMap.get(x.orderDate).sessions.push(x); }
    const holidaySet = new Set(daily.holidayDates || []);
    const days = [...dayMap.values()].sort((x, y) => x.date.localeCompare(y.date)).map((d) => ({ ...d, weekday: weekdayName(d.date), isHoliday: holidaySet.has(d.date) }));
    const stores = (state.admin.catalog?.stores || []).filter((x) => !x.isDeleted);
    body = `<div class="sticky-toolbar admin-toolbar" aria-label="每日菜單常用操作">
        <input id="daily-month" type="month" class="field toolbar-month" value="${esc(daily.month || '')}" aria-label="每日菜單月份">
        <button class="btn secondary" data-action="daily-month-go">查詢</button>
        <button class="btn" data-action="daily-add-item">手動新增品項</button>
        <button class="btn secondary" data-action="crawl-menu">合作社爬蟲</button>
        <button class="btn secondary" data-action="ai-monthly">AI 月菜單</button>
        <button class="btn secondary" data-action="ai-vendor">廠商 AI</button>
        <button class="btn secondary" data-action="admin-tab-jump" data-tab="schedule">回排程</button>
      </div>
      <div class="card"><h2>每日菜單（內訂）</h2>
      <p class="muted">${esc(daily.month || '')} · 每日品項 ${esc((daily.items || []).length)} 筆 · 場次 ${esc((daily.sessions || []).length)} 場 · 空菜單場次 ${esc(daily.emptySessionCount ?? 0)} 場。</p>
      <p class="muted">每日菜單品項只在指定日期有效；一般菜單品項每天都可用。匯入月菜單／廠商菜單會自動建立草稿場次，公布後學生才能訂。沒有 AI 金鑰時可用上方「手動新增品項」補單日菜單。</p>
      ${daily.emptySessionCount ? `<p class="status-pill warn">本月有 ${esc(daily.emptySessionCount)} 場空菜單。展開下方日期可看到是哪一場；補上該日品項後學生就能訂。</p>` : ''}
      ${days.map((day) => {
        const emptySessions = (day.sessions || []).filter((x) => !x.hasMenu);
        const openDay = emptySessions.length || day.date === taipeiToday();
        return `<details class="schedule-day" ${openDay ? 'open' : ''}>
          <summary><span><b>${esc(day.date)}（${esc(day.weekday || weekdayName(day.date))}）</b>${day.isHoliday ? ' <span class="badge bad">放假</span>' : ''}${emptySessions.length ? ` <span class="badge bad">空菜單 ${esc(emptySessions.length)} 場</span>` : ''}</span><span class="muted">${esc((day.items || []).length)} 品項 · ${esc((day.sessions || []).length)} 場</span></summary>
          ${(day.sessions || []).map((x) => `<p class="small">${esc(x.storeName)} · ${esc(x.statusLabel || (x.isOpen ? '開放中' : '草稿'))} · 截止 ${esc(formatCutoffLabel(x.cutoffTime, x.orderDate))} · 品項 ${esc(x.menuCount ?? 0)} · 訂單 ${esc(x.orderCount ?? 0)} 筆${!x.hasMenu ? ' · <b style="color:#b91c1c">空菜單</b>' : ''}</p>`).join('')}
          ${(day.items || []).map((m) => `<div class="compact-row row space"><span>${esc(m.storeName || stores.find((x) => x.storeId === m.storeId)?.name || '')}：${esc(m.name)} ${money(m.price)}${m.isActive === false ? ' <span class="badge bad">停售</span>' : ''}</span><button class="btn danger btn-inline" data-action="del-daily-item" data-id="${esc(m.itemId)}">刪除</button></div>`).join('') || '<p class="muted">這天沒有每日菜單品項。</p>'}
          <div class="row"><button class="btn secondary" data-action="daily-add-item" data-date="${esc(day.date)}">在此日新增品項</button>
          ${(day.items || []).length ? `<button class="btn danger" data-action="del-daily-day" data-date="${esc(day.date)}">刪除整日每日菜單</button>` : ''}</div>
        </details>`;
      }).join('') || '<p class="muted">本月尚無每日菜單或場次。</p>'}
      <details class="compact-details"><summary>匯入與清除說明</summary>
        <p class="small">AI 辨識需先在「設定」頁設定 Gemini／OpenAI 金鑰。合作社爬蟲與廠商月菜單會整合到「內訂」並建立草稿場次。</p>
        <button class="btn danger" data-action="clear-daily">清除整月每日菜單</button>
        <p class="small">清除整月只會刪除有每日菜單品項的日期／店家對應場次並退款，不會誤刪同月其他店家場次。</p>
      </details></div>`;
  } else if (t === 'activity' && state.admin.activity) {
    body = toolbar('歷程常用操作', `
      <button class="btn secondary" data-action="export-activity">匯出 CSV</button>
      <button class="btn secondary" data-action="activity-more">載入更多</button>
      <button class="btn secondary" data-action="refresh">重新整理</button>`) +
    `<div class="card"><h2>歷程記錄</h2>
      ${(state.admin.activity.logs || []).map((l) => `<p class="small">${esc(formatTaipeiDateTime(l.createdAt, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))} · ${esc(l.actionLabel || l.action)}${l.actorSeatNo ? ` · ${esc(l.actorSeatNo)} ${esc(l.actorName || '')}` : ''}${l.amount != null ? ` · ${money(l.amount)}` : ''}</p>`).join('') || '<p class="muted">尚無紀錄。</p>'}</div>`;
  } else if (t === 'reco' && state.admin.reco) {
    body = toolbar('推薦常用操作', `<button class="btn secondary" data-action="refresh">重新整理</button><button class="btn secondary" data-action="admin-tab-jump" data-tab="menu">到菜單新增店家</button>`) +
    `<div class="card"><h2>推薦店家</h2>
      ${(state.admin.reco.recommendations || []).map((r) => `<p>${esc(r.storeName)}${r.note ? ` · ${esc(r.note)}` : ''} <span class="small">${esc(formatTaipeiDateTime(r.createdAt, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))}</span> <button class="btn danger btn-inline" data-action="del-reco" data-id="${esc(r.id)}">刪除</button></p>`).join('') || '<p class="muted">目前沒有推薦。</p>'}</div>`;
  } else if (t === 'treat' && state.admin.treat) {
    body = toolbar('請客常用操作', `<button class="btn" data-action="admin-tab-jump" data-tab="schedule">到排程新增請客場次</button>`) +
    `<div class="card"><h2>請客場次</h2>
      ${(state.admin.treat.sessions || []).map((x) => `<p>${esc(x.orderDate)} · 每人免費上限 ${money(x.treatCap)} · 已折抵 ${money(x.treatUsed)}</p>`).join('') || '<p class="muted">目前沒有請客場次。</p>'}
      <p class="muted">建立請客場次：請到「排程」新增場次時勾選請客並填寫每人免費上限。</p></div>`;
  } else if (t === 'settings' && state.admin.settings) {
    const s = state.admin.settings;
    const ai = state.admin.aiSettings || {};
    const logs = state.admin.changelogManage?.changelog || [];
    body = toolbar('管理設定常用操作', `
      <button class="btn" data-action="save-settings">儲存班級設定</button>
      <button class="btn secondary" data-action="push-status">推播狀態</button>
      <button class="btn secondary" data-action="jump" data-target="admin-broadcast">廣播推播</button>
      <button class="btn secondary" data-action="jump" data-target="admin-ai-settings">AI 設定</button>
      <button class="btn secondary" data-action="jump" data-target="admin-restore">還原備份</button>`) +
    `<div class="card"><h2>班級設定</h2>
      <label class="lbl">班級名稱</label><input id="set-class" class="field" value="${esc(s.className || '')}">
      <label class="lbl">公告（顯示在訂餐頁頂部，上限 500 字）</label><textarea id="set-announce" class="field" rows="2" maxlength="500">${esc(s.announcement || '')}</textarea>
      <label class="lbl">每週投票上限</label><input id="set-votes" class="field" inputmode="numeric" value="${esc(s.votesPerWeek ?? 3)}">
      <label class="lbl">催繳間隔（小時）</label><input id="set-overdue" class="field" inputmode="numeric" value="${esc(s.overdueRemindHours ?? 24)}">
      <label class="lbl">結帳截止時間（HH:mm）</label><input id="set-cutoff" class="field" value="${esc(s.settlementCutoff || '15:00')}">
      <label class="row small"><input type="checkbox" id="set-pure" ${s.pureBalanceMode ? 'checked' : ''}> 純儲值模式（下單一律扣錢包，不收現金）</label>
      <button class="btn block" data-action="save-settings" style="margin-top:10px">儲存設定</button>
      <h3>推播</h3><div id="push-status"><p class="muted">按上方「推播狀態」查詢。</p></div>
      <h3 class="scroll-anchor" id="admin-broadcast">廣播推播</h3><p class="muted">對全班發送通知（需設定推播金鑰）。</p>
      <input id="bc-title" class="field" placeholder="標題" maxlength="60" value="訂餐通通知">
      <input id="bc-body" class="field" placeholder="通知內容" maxlength="200">
      <button class="btn secondary" data-action="broadcast">發送廣播</button>
      <details class="compact-details"><summary>危險操作</summary><p class="muted">清除全部資料會刪除所有訂單、場次與錢包紀錄，無法復原。</p>
      <button class="btn danger" data-action="reset-all">清除全部資料</button></details></div>
    <details class="card compact-details scroll-anchor" id="admin-ai-settings"><summary>AI 辨識設定</summary>
      <p class="muted">${ai.loadError ? 'AI 設定讀取失敗，請重新整理後再試。' : `Gemini：${ai.geminiConfigured ? '已設定' : '未設定'} · OpenAI：${ai.openaiConfigured ? '已設定' : '未設定'} · 模型：${esc(ai.model || 'gemini-2.5-flash')}`}</p>
      <label class="lbl">Gemini 金鑰（留空表示不更動）</label><input id="ai-gemini" type="password" class="field" placeholder="AIza…">
      <label class="lbl">OpenAI 金鑰（留空表示不更動）</label><input id="ai-openai" type="password" class="field" placeholder="sk-…">
      <label class="lbl">供應商</label><select id="ai-provider" class="field">${[['auto', '自動（Gemini 優先、OpenAI 備援）'], ['gemini', '只用 Gemini'], ['openai', 'OpenAI 優先、Gemini 備援']].map(([v, label]) => `<option value="${v}" ${(ai.provider || 'auto') === v ? 'selected' : ''}>${label}</option>`).join('')}</select>
      <label class="lbl">Gemini 模型</label><input id="ai-model" class="field" value="${esc(ai.model || 'gemini-2.5-flash')}">
      <label class="lbl">OpenAI 模型</label><input id="ai-openai-model" class="field" value="${esc(ai.openaiModel || 'gpt-4o-mini')}">
      <div class="row"><button class="btn secondary" data-action="save-ai-settings">儲存 AI 設定</button>
      <button class="btn danger" data-action="clear-gemini-key">清除 Gemini 金鑰</button>
      <button class="btn danger" data-action="clear-openai-key">清除 OpenAI 金鑰</button></div>
      <p class="small">Gemini 優先、OpenAI 備援；PDF 辨識（月菜單／合作社）需要 Gemini 金鑰。</p></details>
    <details class="card compact-details"><summary>更新日誌管理</summary>
      ${logs.map((c) => `<p><b>${esc(c.version || '')}</b> ${esc(c.title)}${c.source === 'github' ? ' <span class="badge">GitHub</span>' : ''} ${c.id ? `<button class="btn danger btn-inline" data-action="del-changelog" data-id="${esc(c.id)}">刪除</button>` : ''}</p>`).join('') || '<p class="muted">尚無更新日誌。</p>'}
      <div class="row"><input id="cl-ver" class="field" placeholder="版本" style="flex:1"><input id="cl-title" class="field" placeholder="標題" style="flex:2"></div>
      <input id="cl-body" class="field" placeholder="內容">
      <button class="btn secondary" data-action="add-changelog">新增日誌</button>
      <p class="small" style="margin-top:8px">GitHub commits 會自動合併顯示在更新日誌中（來源：github）。</p></details>
    <details class="card compact-details scroll-anchor" id="admin-restore"><summary>還原備份</summary>
      <p class="muted">上傳 adminExportBackup 匯出的備份 JSON。還原前會先預覽各表筆數；確認後以備份內容覆寫本班資料，使用者密碼一律重設為預設密碼、需重新設定。請謹慎操作。</p>
      <input id="restore-file" type="file" accept="application/json" class="field">
      <div class="row"><button class="btn secondary" data-action="restore-dryrun">預覽還原內容</button>
      <button class="btn danger" data-action="restore-go">確認還原（輸入 RESTORE）</button></div>
      <div id="restore-preview" class="small" style="margin-top:8px"></div></details>`;
  } else body = `<div class="card"><p class="muted">載入中…</p></div>`;
  return `<div class="tabs admin-tabs" aria-label="管理分頁">${tabs.map(([id, label]) => `<button data-admin-tab="${id}" class="${t === id ? 'on' : ''}" aria-current="${t === id ? 'page' : 'false'}">${label}</button>`).join('')}</div>${body}`;
}
// 一鍵繳清全部費用：先向後端預覽（筆數/總額/錢包抵扣/應收現金），確認後才執行；
// 後端會比對預覽值，期間金額變動就擋下並要求重新確認。
async function openSettleAllModal(userId) {
  if (!userId) return;
  openModal('<h2>繳清全部費用</h2><p class="muted">正在計算待繳筆數與金額…</p>');
  let p;
  try { p = await api('adminPreviewSettleAll', { userId }); }
  catch (e) { closeModal(); toast(e.message); return; }
  if (!p.unpaidOrders) {
    openModal(`<h2>繳清全部費用</h2><p class="status-pill">${esc(p.student?.seatNo || '')} ${esc(p.student?.name || '')} 目前沒有待繳費用。</p>
      <button class="btn secondary block" data-close-btn>關閉</button>`);
    return;
  }
  openModal(`<h2>繳清全部費用</h2>
    <p><b>${esc(p.student?.seatNo || '')} 號 ${esc(p.student?.name || '')}</b>，將一次結清全部待繳訂單。</p>
    <div class="settle-all-summary">
      <div><span>待繳筆數</span><b>${esc(p.unpaidOrders)} 筆</b></div>
      <div><span>待繳總額</span><b>${money(p.outstandingAmount)}</b></div>
      <div><span>錢包餘額</span><b>${money(p.walletBalance)}</b></div>
      <div><span>錢包抵扣</span><b>${money(p.walletUsedAmount)}</b></div>
      <div class="cash-due"><span>實際應收現金</span><b>${money(p.cashDueAmount)}</b></div>
    </div>
    <p class="muted">確認後訂單會標記為已付並扣錢包抵扣金額；若期間金額有變動，系統會擋下並要求重新確認。</p>
    <button class="btn block cta" id="btn-settle-all-go">確認繳清 ${money(p.outstandingAmount)}（收現金 ${money(p.cashDueAmount)}）</button>
    <button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
  $('#btn-settle-all-go').onclick = async () => {
    const btn = $('#btn-settle-all-go');
    btn.disabled = true; btn.textContent = '繳清中…';
    try {
      const r = await api('adminSettleAll', {
        userId, confirm: true,
        expectedOrders: p.unpaidOrders, expectedCents: p.outstandingCents, expectedWalletCents: p.walletBalanceCents,
      });
      closeModal();
      toast(`已繳清 ${r.settledOrders} 筆、共 ${money(r.settled)}（錢包抵 ${money(r.walletUsed)}，收現金 ${money(r.cashCollected)}）。${r.remainingDebtCents > 0 ? `期間新增待繳 ${money(r.remainingDebt)}（${r.remainingOrders} 筆）未結清，請重新確認。` : ''}`);
      if (state.adminTab === 'verify' && state.verifySeatNo) {
        const v = await api('adminResolveSeat', { seatNo: state.verifySeatNo });
        renderVerifyResult(v);
      } else if (state.adminTab === 'dashboard') {
        await loadAdminTab('dashboard'); render();
      }
    } catch (e) {
      toast(e.message);
      if (e.code === 'SETTLE_ALL_CONFIRM_REQUIRED') { await openSettleAllModal(userId); return; }
      btn.disabled = false; btn.textContent = `確認繳清 ${money(p.outstandingAmount)}（收現金 ${money(p.cashDueAmount)}）`;
    }
  };
}
function renderVerifyResult(v, { scrollToResult = false } = {}) {
  const el = $('#verify-result'); if (!el) return;
  state.verifySeatNo = v.student?.seatNo || v.student?.studentNo || '';
  state.verifyUserId = v.student?.id || '';
  const todayOrders = v.todayOrders || [];
  const todayIds = new Set(todayOrders.map((o) => o.orderId));
  const otherUnpaid = (v.unpaidOrders || []).filter((o) => !todayIds.has(o.orderId));
  const actionsFor = (o) => `
    ${Number(o.outstanding ?? o.outstandingAmount ?? 0) > 0 ? `<button class="btn" data-action="v-settle" data-order="${esc(o.orderId)}">結帳 ${money(o.outstanding ?? o.outstandingAmount)}</button><button class="btn secondary" data-action="v-partial" data-order="${esc(o.orderId)}">部分繳費</button>` : ''}
    ${o.pickupStatus !== 'PickedUp' ? `<button class="btn secondary" data-action="v-pickup" data-order="${esc(o.orderId)}">標記取餐</button>` : ''}`;
  const group = (title, orders, emptyText) => `<section class="verify-group"><h3>${esc(title)} <span class="muted">（${esc(orders.length)} 筆）</span></h3>
    ${orders.map((o) => orderCardHtml(o, { actions: actionsFor(o) })).join('') || `<p class="muted">${esc(emptyText)}</p>`}</section>`;
  el.innerHTML = `<div class="verify-student">
      <div class="verify-student-main"><span class="verify-seat">${esc(v.student?.seatNo || '—')} 號</span><b>${esc(v.student?.name || '')}</b></div>
      <div class="verify-balances">
        <div><span>錢包餘額</span><b>${money(v.walletBalance)}</b></div>
        <div class="${Number(v.totalDebt) > 0 ? 'has-debt' : ''}"><span>總欠費</span><b>${money(v.totalDebt)}</b></div>
      </div>
      ${Number(v.totalDebt) > 0
        ? `<button class="btn block cta" data-action="v-settle-all" data-user="${esc(v.student?.id)}">繳清全部費用 ${money(v.totalDebt)}</button>`
        : '<button class="btn secondary block cta" disabled>已繳清，無待繳費用</button>'}
      <button class="btn secondary block" data-action="v-topup" data-user="${esc(v.student?.id)}" style="margin-top:8px">儲值</button>
    </div>
    ${group('今日訂單（取餐優先）', todayOrders, '今日沒有訂單。')}
    ${group('歷史／其他未繳訂單', otherUnpaid, '沒有其他未繳訂單。')}`;
  if (scrollToResult) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ---------- 小工具：ISO 週別、檔案選擇、CSV 下載、AI 匯入預覽 ---------- */
function isoWeekLabel(dateStr) { return weekLabelOf(dateStr); }
function pickFile(accept) {
  return new Promise((resolve) => { const input = document.createElement('input'); input.type = 'file'; input.accept = accept || '*/*'; input.onchange = () => resolve(input.files?.[0] || null); input.click(); });
}
function downloadCsv(filename, header, rows) {
  const cell = (c) => { let v = String(c ?? ''); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; };
  const csv = header + '\n' + rows.map((r) => r.map(cell).join(',')).join('\n');
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv' }); const url = URL.createObjectURL(blob);
  const link = document.createElement('a'); link.href = url; link.download = filename; link.click(); URL.revokeObjectURL(url);
}
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; }
  catch { const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select(); let ok = false; try { ok = document.execCommand('copy'); } catch (_) {} ta.remove(); return ok; }
}
function openAiImportPreview(title, lines, onConfirm, presetStoreId, options = {}) {
  const stores = (state.admin.catalog?.stores || []).filter((x) => !x.isDeleted);
  openModal(`<h2>${esc(title)}</h2>
    <div style="max-height:40vh;overflow:auto">${lines.map((l) => `<p class="small">${esc(l)}</p>`).join('') || '<p class="muted">沒有辨識到內容。</p>'}</div>
    ${options.note ? `<p class="muted">${esc(options.note)}</p>` : ''}
    ${options.hideStore ? '<input id="ai-store-hidden" type="hidden" value="">' : `<label class="lbl">寫入店家</label><select id="ai-store" class="field">${stores.map((s) => `<option value="${esc(s.storeId)}" ${s.storeId === presetStoreId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>`}
    <div class="modal-footer"><div class="modal-footer-actions">
      <button class="btn secondary" data-close-btn>取消</button>
      <button class="btn cta" id="btn-ai-import">確認匯入</button>
    </div></div>`);
  $('#btn-ai-import').onclick = async () => { try { const r = await onConfirm($('#ai-store')?.value || ''); toast(`匯入完成${r?.createdSessions ? `，建立 ${r.createdSessions} 個草稿場次，請到排程公布` : ''}${r?.saved ? `，寫入 ${r.saved} 個品項` : ''}。`); closeModal(); state.admin.catalog = null; await loadAdminTab('daily'); render(); } catch (e) { toast(e.message); } };
}


function openDailyItemModal(presetDate = '') {
  const stores = (state.admin.catalog?.stores || []).filter((x) => !x.isDeleted);
  const date = isRealDateStr(presetDate) ? presetDate : taipeiToday();
  openModal(`<h2>手動新增每日菜單品項</h2>
    <p class="muted">品項只在指定日期有效，適合補空菜單場次。儲存後若該店該日尚無場次，可一併建立場次。</p>
    <label class="lbl">店家</label><select id="daily-item-store" class="field">${stores.map((st) => `<option value="${esc(st.storeId)}">${esc(st.name)}${st.isActive ? '' : '（停用）'}</option>`).join('')}</select>
    <label class="lbl">日期</label><input id="daily-item-date" type="date" class="field" value="${esc(date)}">
    <label class="lbl">品項名</label><input id="daily-item-name" class="field" maxlength="80" placeholder="例如：正園-B餐">
    <label class="lbl">價格（元）</label><input id="daily-item-price" class="field" inputmode="decimal" placeholder="例如：65">
    <label class="lbl">說明</label><input id="daily-item-dish" class="field" maxlength="80" placeholder="可留空">
    <label class="row small"><input type="checkbox" id="daily-item-session" checked> 若尚無場次，一併建立場次（截止當天 10:00）</label>
    <div class="modal-footer"><div class="modal-footer-actions">
      <button class="btn secondary" data-close-btn>取消</button>
      <button class="btn cta" id="btn-daily-item-go">新增每日品項</button>
    </div></div>`);
  $('#btn-daily-item-go').onclick = async () => {
    const storeId = $('#daily-item-store').value;
    const menuDate = $('#daily-item-date').value;
    const name = $('#daily-item-name').value.trim();
    const price = Number($('#daily-item-price').value);
    if (!storeId || !isRealDateStr(menuDate) || !name || !Number.isFinite(price) || price < 0) { toast('請填店家、日期、品項名與價格。'); return; }
    const btn = $('#btn-daily-item-go'); btn.disabled = true; btn.textContent = '新增中…';
    try {
      await api('adminSaveMenuItem', { storeId, name, price, dish: $('#daily-item-dish').value.trim(), menuDate, options: [] });
      let sessionNote = '';
      if ($('#daily-item-session').checked) {
        const exists = (state.admin.daily?.sessions || []).some((x) => x.storeId === storeId && x.orderDate === menuDate);
        if (!exists && menuDate >= taipeiToday()) {
          try {
            const r = await api('adminSaveSession', { storeId, orderDate: menuDate, cutoffTime: '10:00', isTreat: false, treatCap: 0, confirmExistingOrders: true });
            sessionNote = r.autoOpen ? '，場次已建立並開放' : '，已建立草稿場次，請到排程公布';
          } catch (e) { if (e.code !== 'DUPLICATE_SESSION') throw e; sessionNote = '，該日已有場次'; }
        } else sessionNote = exists ? '，已補入既有場次' : '';
      }
      closeModal();
      state.admin.dailyMonth = menuDate.slice(0, 7);
      await loadAdminTab('daily'); render();
      toast(`每日品項已新增${sessionNote}。`);
    } catch (e) { btn.disabled = false; btn.textContent = '新增每日品項'; toast(e.message); }
  };
}

/* ---------- 全域事件委派 ---------- */
document.addEventListener('click', async (e) => {
  if (gateBlocked() && !e.target.closest('[data-action]')) { render({ scroll: 'top' }); return; }
  const wBtn = e.target.closest('[data-wrapped]');
  if (wBtn) {
    const w = wBtn.dataset.wrapped;
    if (w === 'open') openWrapped(wBtn.dataset.wrappedKind);
    else if (w === 'close') closeWrapped();
    else if (w === 'next') { wrappedDir = 1; wrappedIdx++; renderWrappedSlide(); }
    else if (w === 'prev') { wrappedDir = -1; wrappedIdx--; renderWrappedSlide(); }
    else if (w === 'share') { try { await shareWrappedCard(); } catch (err) { toast('分享失敗：' + err.message); } }
    return;
  }
  const closeBtn = e.target.closest('[data-close-btn]');
  if (closeBtn || e.target.classList?.contains('modal-backdrop')) { closeModal(); return; }
  const viewBtn = e.target.closest('[data-view]');
  if (viewBtn) { navigate(viewBtn.dataset.view); return; }
  const tabBtn = e.target.closest('[data-admin-tab]');
  if (tabBtn) { state.adminTab = tabBtn.dataset.adminTab; render({ scroll: 'top' }); await loadAdminTab(tabBtn.dataset.adminTab, { progressive: tabBtn.dataset.adminTab === 'schedule' }); render(); return; }
  const sessionBtn = e.target.closest('[data-session]');
  if (sessionBtn) { try { await openSession(sessionBtn.dataset.session); } catch (err) { toast(err.message); } return; }
  const voteBtn = e.target.closest('[data-vote]');
  if (voteBtn) {
    try { const r = await api(voteBtn.textContent.includes('撤票') ? 'removeVote' : 'castVote', { storeId: voteBtn.dataset.vote }); if (state.votes) { state.votes.myVotes = r.myVotes; state.votes.tally = r.tally; } render(); } catch (err) { toast(err.message); }
    return;
  }
  const act = e.target.closest('[data-action]');
  if (gateBlocked()) {
    const allowed = ['guide-install', 'guide-notify', 'guide-tab', 'guide-kind', 'install-app', 'push-toggle', 'gate-recheck', 'logout'];
    if (!act || !allowed.includes(act.dataset.action)) { render({ scroll: 'top' }); return; }
  }
  if (!act) return;
  const a = act.dataset.action;
  try {
    if (a === 'officer-refresh') { state.officer = await api('officerGetTodayOrders'); if (state.boot && state.officer?.tempAdmin) state.boot.tempAdmin = state.officer.tempAdmin; render(); }
    else if (a === 'gate-recheck') { const st = await recheckGate(); toast(st.ok ? '設定完成，歡迎使用訂餐通！' : '尚未完成，請依畫面步驟完成兩項設定。'); }
    else if (a === 'guide-install') openGuide('install');
    else if (a === 'guide-notify') openGuide('notify');
    else if (a === 'guide-tab') openGuide(guideKind, act.dataset.tab, guideAuto);
    else if (a === 'guide-kind') openGuide(act.dataset.kind, guideTab, guideAuto);
    else if (a === 'menu-toggle') {
      const sid = act.dataset.store;
      if ((state.menuSearch || '').trim()) { state.menuSearchClosed.has(sid) ? state.menuSearchClosed.delete(sid) : state.menuSearchClosed.add(sid); }
      else { state.menuOpen.has(sid) ? state.menuOpen.delete(sid) : state.menuOpen.add(sid); }
      render();
    }
    else if (a === 'menu-show-more') { state.menuRenderCap = (state.menuRenderCap || 300) + 300; render(); }
    else if (a === 'menu-expand-all') { state.menuRenderCap = 300;
      const ids = (state.admin.catalog?.stores || []).filter((x) => !x.isDeleted).map((x) => x.storeId);
      if ((state.menuSearch || '').trim()) state.menuSearchClosed.clear(); else state.menuOpen = new Set(ids);
      render();
    }
    else if (a === 'menu-collapse-all') {
      const ids = (state.admin.catalog?.stores || []).filter((x) => !x.isDeleted).map((x) => x.storeId);
      if ((state.menuSearch || '').trim()) state.menuSearchClosed = new Set(ids); else state.menuOpen.clear();
      render();
    }
    else if (a === 'menu-clear-search') { state.menuSearch = ''; state.menuSearchClosed.clear(); render(); const el = $('#menu-search'); if (el) el.focus({ preventScroll: true }); }
    else if (a === 'jump') { const el = document.getElementById(act.dataset.target); if (el) { if (el.tagName === 'DETAILS') el.open = true; el.scrollIntoView({ behavior: 'smooth', block: 'start' }); const focusable = el.querySelector?.('input,select,textarea,button'); if (focusable && ['INPUT','SELECT','TEXTAREA'].includes(focusable.tagName)) setTimeout(() => focusable.focus({ preventScroll: true }), 350); } }
    else if (a === 'admin-tab-jump') { state.adminTab = act.dataset.tab; render({ scroll: 'top' }); await loadAdminTab(act.dataset.tab, { progressive: act.dataset.tab === 'schedule' }); render(); }
    else if (a === 'order-filter') { state.orderFilter = act.dataset.filter || 'all'; render(); }
    else if (a === 'user-clear-search') { state.userSearch = ''; render(); const el = $('#user-search'); if (el) el.focus({ preventScroll: true }); }
    else if (a === 'daily-add-item') { if (!state.admin.catalog) state.admin.catalog = await api('adminCatalog'); openDailyItemModal(act.dataset.date || ''); }
    else if (a === 'reload-page') { location.reload(); }
    else if (a === 'schedule-retry') { render(); await loadAdminTab('schedule', { progressive: true }); render(); }
    else if (a === 'refresh') { await bootstrap(); if (state.view === 'vote') { state.votes = await api('getVotes').catch(() => state.votes); } if (state.view === 'wallet') { state.wallet = await api('getWalletHistory').catch(() => state.wallet); state.debts = await api('debtList').catch(() => state.debts); } if (state.view === 'calendar') { state.calendar = await api('calendarList', { month: state.calMonth || taipeiToday().slice(0, 7) }).catch(() => state.calendar); } if (state.view === 'admin') await loadAdminTab(state.adminTab, { progressive: state.adminTab === 'schedule' }); render(); toast('已更新。'); }
    else if (a === 'show-qr-pay') showMyQr('pay');
    else if (a === 'show-qr-pickup') showMyQr('pickup');
    else if (a === 'wallet-more') { const more = await api('getWalletHistory', { page: (state.wallet?.page || 1) + 1 }); state.wallet = { ...more, transactions: [...(state.wallet?.transactions || []), ...(more.transactions || [])] }; render(); }
    else if (a === 'reco') {
      const name = $('#reco-name').value.trim(); if (!name) { toast('請填寫店家名稱。'); return; }
      await api('createRecommendation', { storeName: name, note: $('#reco-note').value.trim() }); toast('推薦已送出。'); state.myRecos = await api('listRecommendations').catch(() => state.myRecos); render();
    }
    else if (a === 'debt-add') {
      const seat = $('#debt-seat').value.trim(), amt = Number($('#debt-amt').value);
      if (!seat || !amt || amt <= 0) { toast('請填對方座號與金額。'); return; }
      await api('debtCreate', { seatNo: seat, amount: amt, note: $('#debt-note').value.trim() }); toast('欠費已新增。'); state.debts = await api('debtList').catch(() => state.debts); render();
    }
    else if (a === 'debt-settle') { await api('debtSettle', { id: act.dataset.id }); toast('已核銷。'); state.debts = await api('debtList').catch(() => state.debts); render(); }
    else if (a === 'debt-del') { if (!confirm('確定刪除這筆欠費？')) return; await api('debtDelete', { id: act.dataset.id }); toast('已刪除。'); state.debts = await api('debtList').catch(() => state.debts); render(); }
    else if (a === 'del-daily-item') { if (!confirm('確定刪除這筆每日菜單品項？')) return; await api('adminDeleteDailyMenuItem', { itemId: act.dataset.id }); toast('已刪除。'); await loadAdminTab('daily'); render(); }
    else if (a === 'daily-month-go') { state.admin.dailyMonth = $('#daily-month').value || undefined; await loadAdminTab('daily'); render(); }
    else if (a === 'del-daily-day') { const dayItems = (state.admin.daily?.items || []).filter((x) => x.menuDate === act.dataset.date); if (!confirm(`確定刪除 ${act.dataset.date} 整日每日菜單？將刪除 ${dayItems.length} 個品項，並刪除對應場次、退款既有訂單。`)) return; const r = await api('adminDeleteDailyMenu', { date: act.dataset.date }); toast(`已刪除 ${r.deletedItems} 個品項、${r.deletedSessions} 場，退款 ${r.refundedOrders} 筆。`); await loadAdminTab('daily'); render(); }
    else if (a === 'clear-daily') { if (!confirm(`確定清除 ${state.admin.daily?.month || ''} 整月每日菜單？只會刪除有每日品項的日期／店家對應場次並退款，其他店家場次不受影響。`)) return; const r = await api('adminClearDailyMenus', { month: state.admin.daily?.month || taipeiToday().slice(0, 7) }); toast(`已清除 ${r.deletedItems} 個品項、${r.deletedSessions} 場，退款 ${r.refundedOrders} 筆。`); await loadAdminTab('daily'); render(); }
    else if (a === 'activity-more') { const cur = state.admin.activity?.logs || []; const more = await api('adminGetActivityLog', { limit: 50, offset: cur.length }); if (!(more.logs || []).length) { toast('沒有更多紀錄。'); return; } state.admin.activity = { logs: [...cur, ...more.logs] }; render(); }
    else if (a === 'export-activity') {
      const logs = state.admin.activity?.logs || [];
      downloadCsv('activity.csv', '時間,類型,座號,姓名,金額', logs.map((l) => [new Date(l.createdAt).toISOString(), l.actionLabel || l.action, l.actorSeatNo || '', l.actorName || '', l.amount != null ? l.amount : '']));
    }
    else if (a === 'leave') {
      openModal(`<h2>申請請假</h2><label class="lbl">日期</label><input id="leave-date" type="date" class="field"><label class="lbl">原因</label><input id="leave-reason" class="field" maxlength="200"><button class="btn block" id="btn-leave-go">送出申請</button><button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
      $('#btn-leave-go').onclick = async () => { try { await api('createLeave', { leaveDate: $('#leave-date').value, reason: $('#leave-reason').value }); toast('請假已送出。'); closeModal(); state.myLeaves = await api('listLeave').catch(() => state.myLeaves); render(); } catch (err) { toast(err.message); } };
    }
    else if (a === 'change-name') {
      openModal(`<h2>修改姓名</h2><label class="lbl">姓名</label><input id="name-new" class="field" maxlength="24" value="${esc(state.user?.name || '')}"><button class="btn block" id="btn-name-go">儲存</button><button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
      $('#btn-name-go').onclick = async () => { try { const r = await api('updateProfile', { studentName: $('#name-new').value.trim() }); state.user = r.user; toast('姓名已修改。'); closeModal(); render(); } catch (err) { toast(err.message); } };
    }
    else if (a === 'change-pw') {
      openModal(`<h2>修改密碼</h2><label class="lbl">舊密碼</label><input id="pw-old" type="password" class="field"><label class="lbl">新密碼（至少 8 字元）</label><input id="pw-new" type="password" class="field"><button class="btn block" id="btn-pw-go">儲存</button><button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
      $('#btn-pw-go').onclick = async () => { try { const r = await api('changePassword', { oldPassword: $('#pw-old').value, newPassword: $('#pw-new').value }); setToken(r.token); state.user = r.user; toast('密碼已修改。'); closeModal(); render(); } catch (err) { toast(err.message); } };
    }
    else if (a === 'logout') { await api('logout').catch(() => {}); setToken(''); state.user = null; state.boot = null; closeModal(); renderLogin(); }
    else if (a === 'push-toggle') {
      if (state.pushBusy) return;
      if (pushSupportState() === 'denied' || pushSupportState() === 'unsupported' || pushSupportState() === 'need-install') {
        state.pushError = pushErrorMessage(new Error(pushSupportState()));
        if (gateBlocked()) render(); else openGuide('notify');
        return;
      }
      state.pushBusy = true; state.pushError = '';
      if (act) { act.disabled = true; act.textContent = '處理中…'; }
      try {
        const reg = await ensureServiceWorker();
        const existing = await pushTimeout(reg.pushManager.getSubscription(), PUSH_SW_TIMEOUT_MS, '讀取通知訂閱逾時');
        if (existing && state.pushSubscribed) {
          if (!confirm('關閉通知後將無法使用訂餐通，必須重新開啟通知才能繼續。確定要關閉嗎？')) return;
          await api('pushUnsubscribe', { endpoint: existing.endpoint }).catch(() => {});
          await existing.unsubscribe();
          localStorage.setItem('meal.pushOptOut', '1');
          state.pushSubscribed = false; toast('推播已關閉。'); closeModal(); render({ scroll: 'top' });
        } else {
          await subscribePushNow();
          toast('推播已開啟。'); closeModal(); await recheckGate();
        }
      } catch (err) {
        state.pushSubscribed = false;
        state.pushError = pushErrorMessage(err);
        toast(state.pushError);
        if (gateBlocked()) render(); else openGuide('notify');
      } finally {
        state.pushBusy = false;
        if (!gateBlocked() && state.user) render();
      }
    }
    else if (a === 'export-backup') { const b = await api('adminExportBackup', { page: 0, pageSize: 500 }); const blob = new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = 'ordering-backup.json'; link.click(); URL.revokeObjectURL(url); toast('備份已下載（共 ' + Object.values(b.tables || {}).reduce((n, rows) => n + (rows?.length || 0), 0) + ' 筆資料）。'); }
    else if (a === 'schedule-prev-week' || a === 'schedule-next-week' || a === 'schedule-this-week') {
      const cur = state.admin.schedule?.weekLabel || weekLabelOf(taipeiToday());
      state.admin.scheduleWeek = a === 'schedule-this-week' ? weekLabelOf(taipeiToday()) : shiftWeekLabel(cur, a === 'schedule-next-week' ? 1 : -1);
      render(); window.scrollTo({ top: 0, behavior: 'smooth' });
      await loadAdminTab('schedule', { progressive: true }); render();
    }
    else if (a === 'publish-week') {
      const sched = state.admin.schedule || {};
      if (sched.partial) { toast('空菜單資訊載入中，請稍候再公布。'); return; }
      const summary = sched.summary || {};
      if (!summary.draft) { toast('這一週目前沒有可公布的草稿場次。'); return; }
      const emptyDrafts = (sched.sessions || []).filter((x) => x.status === 'draft' && !x.hasMenu).length;
      if (!confirm(`確定公布 ${sched.friendlyLabel || sched.weekLabel} 的 ${summary.draft} 個草稿場次嗎？${emptyDrafts ? `\n其中 ${emptyDrafts} 場是空菜單，學生點入會看到菜單未設定。` : ''}\n已關閉與過去場次不會被公布。`)) return;
      const r = await api('adminPublishWeek', { weekLabel: sched.weekLabel, confirmEmptyMenu: true });
      toast(`已公布 ${r.published} 場${r.skippedClosed ? `，跳過已關閉 ${r.skippedClosed} 場` : ''}${r.skippedPast ? `，跳過過去 ${r.skippedPast} 場` : ''}${r.pushSent ? `，已推播 ${r.pushSent} 台裝置` : ''}。`);
      await loadAdminTab('schedule'); render();
    }
    else if (a === 'set-week-cutoff') { openWeekCutoffModal(); }
    else if (a === 'add-session') { openSessionModal(null, act.dataset.date || ''); }
    else if (a === 'edit-session') { const x = (state.admin.schedule?.sessions || []).find((y) => y.sessionId === act.dataset.id); if (x) openSessionModal(x); else toast('找不到場次。'); }
    else if (a === 'move-session') { const x = (state.admin.schedule?.sessions || []).find((y) => y.sessionId === act.dataset.id); openMoveSessionModal(x); }
    else if (a === 'close-session') { const x = (state.admin.schedule?.sessions || []).find((y) => y.sessionId === act.dataset.id); if (!confirm(`確定關閉 ${x?.orderDate || ''} ${x?.storeName || ''} 場次嗎？關閉後學生無法下單，但可再按「重新開放」。`)) return; await api('adminCloseSession', { sessionId: act.dataset.id }); toast('場次已關閉。'); await loadAdminTab('schedule'); render(); }
    else if (a === 'reopen-session') {
      const x = (state.admin.schedule?.sessions || []).find((y) => y.sessionId === act.dataset.id);
      if (!confirm(`確定重新開放 ${x?.orderDate || ''} ${x?.storeName || ''} 場次嗎？${x?.cutoffPassed ? '\n注意：截止時間已過，學生仍無法下單。' : ''}${x && !x.hasMenu ? '\n注意：此場次目前是空菜單。' : ''}`)) return;
      await api('adminReopenSession', { sessionId: act.dataset.id, confirmPastCutoff: true }); toast('場次已重新開放。'); await loadAdminTab('schedule'); render();
    }
    else if (a === 'del-session') { const x = (state.admin.schedule?.sessions || []).find((y) => y.sessionId === act.dataset.id); if (!confirm(`確定刪除 ${x?.orderDate || ''} ${x?.storeName || ''} 場次嗎？已有 ${x?.orderCount || 0} 筆訂單會退款，刪除後學生與管理端都不會再顯示。`)) return; const r = await api('adminDeleteSession', { sessionId: act.dataset.id }); toast(`場次已刪除，退款 ${r.refundedCount} 筆、共 ${money(r.refundedTotal)}。`); await loadAdminTab('schedule'); render(); }
    else if (a === 'recurring-set') {
      const storeId = $('#rec-store').value; const cutoff = $('#rec-cutoff').value.trim();
      const store = (state.admin.schedule?.stores || []).find((x) => x.storeId === storeId);
      if (store && !store.isActive) { toast(`「${store.name}」目前停用，請先啟用店家。`); return; }
      if (!confirm(`確定把「${store?.name || ''}」設為每日固定店家嗎？\n會產生未來 14 天場次（包含週末、放假除外、截止 ${cutoff || '10:00'}）。${store && !store.generalMenuCount ? '\n此店沒有一般菜單，請確認每天都有每日菜單，否則會出現空菜單場次。' : ''}`)) return;
      const r = await api('adminSaveRecurring', { storeId, cutoffTime: cutoff });
      toast(`固定店家已設定：新增 ${r.created || 0} 場、已有 ${r.existing || 0} 場、跳過放假 ${r.skippedHoliday || 0} 天${r.emptyMenu ? `，其中 ${r.emptyMenu} 場目前空菜單` : ''}。`);
      await loadAdminTab('schedule'); render();
    }
    else if (a === 'recurring-off') { const r0 = (state.admin.schedule?.recurring || []).find((x) => x.storeId === act.dataset.store); if (!confirm(`確定停用「${r0?.storeName || ''}」固定店家嗎？已產生的場次會保留，只是不再自動新增。`)) return; const r = await api('adminSaveRecurring', { storeId: act.dataset.store, enabled: false }); toast(`固定店家已停用，已產生場次保留 ${r.retainedSessions || 0} 場。`); await loadAdminTab('schedule'); render(); }
    else if (a === 'recurring-clear') { const names = (state.admin.schedule?.recurring || []).map((x) => x.storeName).join('、'); if (!confirm(`確定取消全部固定店家（${names}）嗎？這些店家今天起全部未刪除場次都會退款刪除，包含手動建立的場次。`)) return; const r = await api('adminClearRecurring', {}); toast(`已取消 ${r.clearedRecurring} 個固定店家，刪除 ${r.deletedSessions} 場，退款 ${r.refundedOrders} 筆。`); await loadAdminTab('schedule'); render(); }
    else if (a === 'set-holiday') {
      const d = act.dataset.date; const hol = (state.admin.schedule?.holidayDates || []).includes(d);
      const rows = (state.admin.schedule?.sessions || []).filter((x) => x.orderDate === d);
      if (!hol && rows.length && !confirm(`${d} 已有 ${rows.length} 場（開放 ${rows.filter((x) => x.isOpen && !x.isClosed).length} 場）。設放假不會自動關閉或刪除既有場次，只會讓固定店家未來不再產生該日場次。確定設放假嗎？`)) return;
      const r = await api(hol ? 'adminRemoveHoliday' : 'adminSetHoliday', { date: d });
      toast(hol ? `已取消放假${r.materialized ? `，固定店家補產生 ${r.materialized} 場` : ''}。` : `已設放假${r.openCount ? `；該日仍有 ${r.openCount} 場開放中，請自行關閉或保留` : ''}。`);
      await loadAdminTab('schedule'); render();
    }
    else if (a === 'add-store') { const name = $('#new-store').value.trim(); if (!name) return; await api('adminSaveStore', { name }); toast('店家已新增。'); await loadAdminTab('menu'); render(); }
    else if (a === 'del-store') { if (!confirm('確定刪除此店家？已有場次的店家無法刪除。')) return; await api('adminDeleteStore', { storeId: act.dataset.id }); toast('店家已刪除。'); await loadAdminTab('menu'); render(); }
    else if (a === 'add-item') { const sid = act.dataset.store; const name = $('#ni-name-' + CSS.escape(sid)).value.trim(); const price = Number($('#ni-price-' + CSS.escape(sid)).value); if (!name || !price) { toast('請填品項名與價格。'); return; } await api('adminSaveMenuItem', { storeId: sid, name, price }); toast('品項已新增。'); await loadAdminTab('menu'); render(); }
    else if (a === 'del-item') { if (!confirm('確定刪除此品項？')) return; await api('adminDeleteMenuItem', { itemId: act.dataset.id }); toast('品項已刪除。'); await loadAdminTab('menu'); render(); }
    else if (a === 'toggle-item') { await api('adminSetItemActive', { itemId: act.dataset.id, isActive: act.dataset.on === '1' }); await loadAdminTab('menu'); render(); }
    else if (a === 'fund-add-expense') {
      const amount = Number($('#fund-exp-amount').value);
      if (!(amount > 0)) { toast('請填支出金額。'); return; }
      await api('adminAddFundExpense', { amount, category: $('#fund-exp-cat').value, entryDate: $('#fund-exp-date').value, note: $('#fund-exp-note').value.trim() });
      toast('支出已登記。'); await loadAdminTab('fund'); render();
    }
    else if (a === 'fund-del-expense') { if (!confirm('確定刪除這筆支出嗎？')) return; await api('adminDeleteFundExpense', { id: act.dataset.id }); toast('支出已刪除。'); await loadAdminTab('fund'); render(); }
    else if (a === 'fund-set-baseline') {
      const amount = Number($('#fund-baseline').value);
      if (!(amount >= 0) || $('#fund-baseline').value === '') { toast('請填錢盒起點金額。'); return; }
      if (!confirm(`確定把錢盒起點重設為 ${amount} 元嗎？之後的繳款與支出會從新起點計算。`)) return;
      await api('adminSetFundOpening', { amount, note: '錢盒起點重設' }); toast('錢盒起點已重設。'); await loadAdminTab('fund'); render();
    }
    else if (a === 'fund-set-class-debt') {
      const amount = Number($('#fund-class-debt').value);
      if (!(amount >= 0) || $('#fund-class-debt').value === '') { toast('請填欠班費金額。'); return; }
      await api('adminSetFundClassDebt', { amount }); toast('欠班費已儲存。'); await loadAdminTab('fund'); render();
    }
    else if (a === 'fund-set-count') {
      const amount = Number($('#fund-count').value);
      if (!(amount >= 0) || $('#fund-count').value === '') { toast('請填實點金額。'); return; }
      await api('adminSetFundCount', { amount }); toast('實點已登記。'); await loadAdminTab('fund'); render();
    }
    else if (a === 'add-user') {
      const no = $('#nu-no').value.trim(), name = $('#nu-name').value.trim(), pw = $('#nu-pw').value;
      if (!no || !name || !pw) { toast('請填座號、姓名與初始密碼。'); return; }
      await api('adminCreateUser', { studentNo: no, studentName: name, password: pw, role: $('#nu-role').value });
      toast('帳號已建立。'); await loadAdminTab('users'); render();
    }
    else if (a === 'reset-pw') { const r = await api('adminResetPassword', { userId: act.dataset.id }); toast(r.message || '已重設為預設密碼，該同學下次登入需重新設定。'); }
    else if (a === 'toggle-role') { await api('adminSetRole', { userId: act.dataset.id, role: act.dataset.role }); toast('身分已更新。'); await loadAdminTab('users'); render(); }
    else if (a === 'toggle-user') { await api('adminSetUserDisabled', { userId: act.dataset.id, disabled: act.dataset.on === '0' }); toast('已更新。'); await loadAdminTab('users'); render(); }
    else if (a === 'topup' || a === 'v-topup') {
      const userId = act.dataset.id || act.dataset.user; const amt = Number(prompt('儲值金額（元）', '100')); if (!amt || amt <= 0) return;
      await api('adminTopUp', { userId, amount: amt }); toast('儲值完成。'); await bootstrap(); if (state.view === 'admin') { await loadAdminTab('users'); } render();
    }
    else if (a === 'save-settings') {
      await api('adminSaveSettings', { className: $('#set-class').value.trim(), announcement: $('#set-announce').value.trim(), votesPerWeek: Number($('#set-votes').value), overdueRemindHours: Number($('#set-overdue').value), settlementCutoff: $('#set-cutoff').value.trim(), pureBalanceMode: $('#set-pure').checked });
      toast('設定已儲存。'); await loadAdminTab('settings'); render();
    }
    else if (a === 'save-ai-settings') {
      const payload = {};
      const modelNow = $('#ai-model').value.trim();
      const modelBefore = state.admin.aiSettings?.model || 'gemini-2.5-flash';
      if (modelNow && modelNow !== modelBefore) payload.model = modelNow;
      const omNow = $('#ai-openai-model').value.trim(); const omBefore = state.admin.aiSettings?.openaiModel || 'gpt-4o-mini';
      if (omNow && omNow !== omBefore) payload.openaiModel = omNow;
      if ($('#ai-provider').value !== (state.admin.aiSettings?.provider || 'auto')) payload.provider = $('#ai-provider').value;
      if ($('#ai-gemini').value.trim()) payload.geminiKey = $('#ai-gemini').value.trim();
      if ($('#ai-openai').value.trim()) payload.openaiKey = $('#ai-openai').value.trim();
      if (!Object.keys(payload).length) { toast('沒有變更。'); return; }
      await api('aiSaveSettings', payload); toast('AI 設定已儲存。'); await loadAdminTab('settings'); render();
    }
    else if (a === 'clear-gemini-key' || a === 'clear-openai-key') {
      const which = a === 'clear-gemini-key' ? 'Gemini' : 'OpenAI';
      if (!confirm(`確定清除 ${which} 金鑰？清除後 AI 辨識將無法使用（環境變數金鑰不受影響）。`)) return;
      await api('aiSaveSettings', a === 'clear-gemini-key' ? { clearGemini: true } : { clearOpenAI: true });
      toast(`${which} 金鑰已清除。`); await loadAdminTab('settings'); render();
    }
    else if (a === 'broadcast') {
      const r = await api('adminBroadcast', { title: $('#bc-title').value.trim(), body: $('#bc-body').value.trim() }); toast(`廣播已發送（${r.sent} 台裝置）。`); $('#bc-body').value = '';
    }
    else if (a === 'add-changelog') {
      await api('adminAddChangelog', { version: $('#cl-ver').value.trim(), title: $('#cl-title').value.trim(), body: $('#cl-body').value.trim() }); toast('日誌已新增。'); await loadAdminTab('settings'); render();
    }
    else if (a === 'del-changelog') { if (!confirm('確定刪除這筆日誌？')) return; await api('adminDeleteChangelog', { id: act.dataset.id }); toast('已刪除。'); await loadAdminTab('settings'); render(); }
    else if (a === 'restore-dryrun' || a === 'restore-go') {
      const file = $('#restore-file').files?.[0];
      if (!file) { toast('請先選擇備份檔。'); return; }
      let backup;
      try { backup = JSON.parse(await file.text()); } catch { toast('備份檔格式不正確。'); return; }
      if (a === 'restore-dryrun') {
        const r = await api('adminRestoreBackup', { backup, dryRun: true });
        $('#restore-preview').innerHTML = '預覽：' + Object.entries(r.counts || {}).map(([t, n]) => `${esc(t)} ${esc(n)} 筆`).join('、');
        toast('預覽完成，未寫入任何資料。');
      } else {
        const c = prompt('還原會覆寫本班全部資料，使用者密碼一律重設為預設密碼。若確定，請輸入 RESTORE'); if (c !== 'RESTORE') { toast('已取消。'); return; }
        const r = await api('adminRestoreBackup', { backup, confirm: 'RESTORE' });
        toast('還原完成。'); $('#restore-preview').innerHTML = '已還原：' + Object.entries(r.restored || {}).map(([t, n]) => `${esc(t)} ${esc(n)} 筆`).join('、');
        await bootstrap(); render();
      }
    }
    else if (a === 'push-status') { const r = await api('adminGetPushStatus'); $('#push-status').innerHTML = `<p>推播金鑰：${r.configured ? '已設定' : '未設定'} · 訂閱裝置 ${esc(r.deviceCount)} 台 · 訂閱人數 ${esc(r.userCount)} 位</p>`; }
    else if (a === 'reset-all') { const c = prompt('此操作會刪除所有訂單、場次與錢包紀錄，無法復原。若確定，請輸入 RESET-ALL'); if (c !== 'RESET-ALL') { toast('已取消。'); return; } await api('adminResetAllData', { confirm: 'RESET-ALL' }); toast('已清除全部資料。'); await bootstrap(); render(); }
    else if (a === 'leave-ok' || a === 'leave-no') { await api('adminResolveLeave', { id: act.dataset.id, approve: a === 'leave-ok' }); toast(a === 'leave-ok' ? '請假已批准，當日訂單已取消退費。' : '請假已拒絕。'); await loadAdminTab('leave'); render(); }
    else if (a === 'install-app') { if (deferredInstallPrompt) { const p = deferredInstallPrompt; deferredInstallPrompt = null; await p.prompt(); await p.userChoice.catch(() => {}); toast('若已安裝，請從桌面「訂餐通」圖示重新開啟。'); await recheckGate(); } else openGuide('install'); }
    else if (a === 'cal-prev' || a === 'cal-next') {
      const d = new Date(state.calMonth + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + (a === 'cal-next' ? 1 : -1));
      state.calMonth = d.toISOString().slice(0, 7); state.calDate = null; await navigate('calendar');
    }
    else if (a === 'cal-day') { state.calDate = act.dataset.date; render(); }
    else if (a === 'cal-add') { openCalendarEventModal(null); }
    else if (a === 'cal-edit') { const ev = (state.calendar?.events || []).find((x) => x.id === act.dataset.id); if (ev) openCalendarEventModal(ev); }
    else if (a === 'cal-del') { if (!confirm('確定刪除此事件？')) return; await api('calendarDelete', { id: act.dataset.id }); toast('已刪除。'); await navigate('calendar'); }
    else if (a === 'cal-logs') {
      state.calShowLogs = !state.calShowLogs;
      if (state.calShowLogs) state.calLogs = await api('calendarLogs').catch(() => ({ logs: [] }));
      render();
    }
    else if (a === 'cal-ai') {
      const file = await pickFile('image/*'); if (!file) return;
      toast('辨識中…'); const f = await readFileBase64(file);
      const r = await api('calendarAiRecognize', { imageBase64: f.base64, mimeType: f.mimeType });
      const evs = r.events || [];
      if (!evs.length) { toast('沒有辨識到事件。'); return; }
      state.calAiEvents = evs;
      openModal(`<h2>辨識結果（${evs.length} 筆）</h2>${evs.map((ev) => `<p>${esc(ev.date)} ${esc(ev.title)}</p>`).join('')}
        <button class="btn block" id="btn-cal-ai-save">全部儲存到行事曆</button>
        <button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
      $('#btn-cal-ai-save').onclick = async () => { try { for (const ev of state.calAiEvents || []) await api('calendarCreate', { eventDate: ev.date, title: ev.title, description: ev.description || '', category: '' }); toast('已儲存。'); closeModal(); await navigate('calendar'); } catch (err) { toast(err.message); } };
    }
    else if (a === 'day-summary') { const date = $('#day-pick').value; if (!date) return; state.admin.dashboard = await api('adminGetDaySummary', { date }); state.admin.dashboardOrdersExpanded = false; render(); }
    else if (a === 'dashboard-orders-toggle') { state.admin.dashboardOrdersExpanded = !state.admin.dashboardOrdersExpanded; render(); }
    else if (a === 'copy-item-summary') { toast(await copyText(itemSummaryText(state.admin.dashboard)) ? '品項整理已複製。' : '複製失敗，請手動複製。'); }
    else if (a === 'duty-set') {
      const seat = prompt('值日座號（例如 05）'); if (!seat) return;
      const date = prompt('值日日期（YYYY-MM-DD）', taipeiToday()); if (!date) return;
      const v = await api('adminResolveSeat', { seatNo: seat });
      await api('adminSetDuty', { userId: v.student?.id, date }); toast('值日已指派。'); await loadAdminTab('dashboard'); render();
    }
    else if (a === 'duty-clear') { const date = prompt('清除哪天的指派（YYYY-MM-DD）', taipeiToday()); if (!date) return; await api('adminClearDuty', { date }); toast('已清除。'); await loadAdminTab('dashboard'); render(); }
    else if (a === 'copy-overdue') {
      const list = state.admin.overdue?.overdue || [];
      if (!list.length) { toast('目前沒有逾期名單。'); return; }
      const text = '【午餐費逾期催繳】\n' + list.map((u) => `${u.seatNo} ${u.studentName}：尚欠 $${u.debt}（${u.orderCount} 筆）`).join('\n');
      toast(await copyText(text) ? '逾期名單已複製。' : '複製失敗，請手動複製。');
    }
    else if (a === 'export-orders-csv') {
      const d = state.admin.dashboard;
      if (!d?.orders?.length) { toast('今日沒有訂單。'); return; }
      downloadCsv(`orders-${d.date}.csv`, '日期,座號,姓名,品項,選項,備註,金額,待繳,付款狀態,取餐狀態', d.orders.map((o) => [d.date, o.seatNo, o.studentName, o.itemName, (o.lines || []).flatMap((l) => (l.options || []).map((op) => `${l.name}:${optionLabelText(op)}`)).join('；'), o.note || '', o.totalPrice, o.outstandingAmount ?? '', ({ PaidCash: '已繳', PaidWallet: '已繳', Paid: '已繳', PartiallyPaid: '部分繳費', UnpaidCash: '未繳' })[o.paymentStatus] || o.paymentStatus, o.pickupStatus === 'PickedUp' ? '已取餐' : '未取餐']));
      toast('訂單 CSV 已下載。');
    }
    else if (a === 'settle-week') { openSettleWeekModal(); }
    else if (a === 'admin-order') {
      const date = prompt('補單日期（YYYY-MM-DD）', state.admin.dashboard?.date || taipeiToday()); if (!date) return;
      const sched = await api('adminGetWeekSchedule', { weekLabel: weekLabelOf(date) });
      const sessions = (sched.sessions || []).filter((x) => x.orderDate === date);
      if (!sessions.length) { toast('該日沒有場次。'); return; }
      const seat = prompt('補單對象座號（例如 05）'); if (!seat) return;
      const pick = sessions.length === 1 ? sessions[0] : null;
      let sessionId = pick?.sessionId;
      if (!sessionId) { const names = sessions.map((s, i) => `${i + 1}. ${s.orderDate} ${s.storeName}`).join('\n'); const idx = Number(prompt(`選擇場次：\n${names}`, '1')); sessionId = sessions[idx - 1]?.sessionId; }
      if (!sessionId) return;
      try { await openSession(sessionId, seat); } catch (e) { toast(e.message); }
    }
    else if (a === 'admin-cancel-order') { if (!confirm('確定取消這筆訂單嗎？退費會退成儲值金進錢包。')) return; const r = await api('adminCancelOrder', { orderId: act.dataset.order }); toast(`訂單已取消，退款 $${r.refunded}。`); await loadAdminTab('dashboard'); render(); }
    else if (a === 'del-user') { if (!confirm('確定刪除此帳號嗎？帳號會停用，歷史訂單保留。')) return; await api('adminDeleteUser', { userId: act.dataset.id }); toast('帳號已刪除（停用）。'); await loadAdminTab('users'); render(); }
    else if (a === 'duty-exempt') { await api('adminSetDutyExempt', { userId: act.dataset.id, dutyExempt: act.dataset.on === '1' }); toast('已更新。'); await loadAdminTab('users'); render(); }
    else if (a === 'manual-balance') {
      const amt = Number(prompt('調整金額（元，可負數扣款）', '0')); if (!amt) return;
      const note = prompt('調整備註', '餘額手動調整') || '';
      const r = await api('adminManualBalance', { userId: act.dataset.id, amount: amt, note }); toast(`調帳完成，餘額 $${r.walletBalance}。`); await loadAdminTab('users'); render();
    }
    else if (a === 'edit-item') { const items = state.admin.catalog?.items || state.admin.catalog?.menuItems || []; const it = items.find((x) => x.itemId === act.dataset.id); if (it) openItemEditor(it, act.dataset.store); }
    else if (a === 'batch-add-items') {
      openModal(`<h2>批次新增品項</h2><p class="muted">每行一個品項，格式：名稱,價格（例如：排骨飯,65）</p>
        <textarea id="batch-items" class="field" rows="6" placeholder="排骨飯,65&#10;雞腿飯,70"></textarea>
        <div class="modal-footer"><div class="modal-footer-actions"><button class="btn secondary" data-close-btn>取消</button><button class="btn cta" id="btn-batch-add-go">新增品項</button></div></div>`);
      $('#btn-batch-add-go').onclick = async () => {
        const items = $('#batch-items').value.split('\n').map((l) => l.split(',')).filter((p) => p[0]?.trim() && Number(p[1]) > 0).map((p) => ({ name: p[0].trim(), price: Number(p[1]) }));
        if (!items.length) { toast('請輸入至少一個品項。'); return; }
        const r = await api('adminBatchSaveMenuItems', { storeId: act.dataset.store, items }); toast(`已新增 ${r.saved} 個品項。`); closeModal(); await loadAdminTab('menu'); render();
      };
    }
    else if (a === 'batch-price') { const delta = Number(prompt('批次調價（元，正數漲價、負數降價）', '0')); if (!delta) return; const r = await api('adminBatchAdjustPrice', { storeId: act.dataset.store, delta }); toast(`已調整 ${r.updated} 個品項。`); await loadAdminTab('menu'); render(); }
    else if (a === 'ai-scan-menu') {
      const file = await pickFile('image/*'); if (!file) return;
      toast('辨識中…'); const f = await readFileBase64(file);
      const r = await api('aiRecognizeMenu', { imageBase64: f.base64, mimeType: f.mimeType });
      const items = r.items || [];
      if (!state.admin.catalog) state.admin.catalog = await api('adminCatalog');
      openAiImportPreview('AI 辨識菜單（單張）', items.map((i) => `${i.name} · $${i.price}`), async (storeId) => api('adminImportVendorMenu', { storeId, items }), act.dataset.store, { note: '單張菜單會寫入所選店家的一般菜單，每天都可用。' });
    }
    else if (a === 'ai-monthly') {
      const file = await pickFile('application/pdf,image/*'); if (!file) return;
      toast('辨識中…'); const f = await readFileBase64(file);
      const month = state.admin.daily?.month || taipeiToday().slice(0, 7);
      const r = await api('aiRecognizeMonthlyMenu', { pdfBase64: f.base64, mimeType: f.mimeType, month });
      const entries = r.entries || [];
      if (!state.admin.catalog) state.admin.catalog = await api('adminCatalog');
      openAiImportPreview('AI 辨識月菜單', entries.slice(0, 10).flatMap((e) => [`${e.date}：` + (e.items || []).map((i) => `${i.name} $${i.price}`).join('、')]), async (storeId) => api('adminImportMonthlyMenu', { storeId, entries, defaultCutoff: '10:00' }), null, { note: '月菜單會依日期寫入每日品項，並自動建立草稿場次（截止當天 10:00）；請到排程公布。' });
    }
    else if (a === 'crawl-menu') {
      toast('載入廠商清單中…'); const idx = await api('lunchCrawlVendors', {});
      const vendors = idx.vendors || [];
      openModal(`<h2>合作社菜單爬蟲</h2>
        <label class="lbl">月份（改月份會重載該月廠商）</label><input id="crawl-month" type="month" class="field" value="${esc(idx.month || taipeiToday().slice(0, 7))}">
        <label class="lbl">廠商（<span id="crawl-count">${vendors.length}</span> 家，依學校網站該月清單）</label><select id="crawl-vendor" class="field">${vendors.map((v) => `<option value="${esc(v.vendor)}">${esc(v.vendor)}</option>`).join('')}</select>
        <label class="lbl">抓不到價格時的預設價格（元）</label><input id="crawl-price" class="field" inputmode="numeric" value="65">
        <button class="btn block" id="btn-crawl-go">下載並辨識</button><button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
      $('#crawl-month').onchange = async () => {
        try {
          toast('載入該月廠商中…');
          const r = await api('lunchCrawlVendors', { month: $('#crawl-month').value.trim() });
          const list = r.vendors || [];
          $('#crawl-vendor').innerHTML = list.map((v) => `<option value="${esc(v.vendor)}">${esc(v.vendor)}</option>`).join('');
          $('#crawl-count').textContent = list.length;
          $('#btn-crawl-go').disabled = !list.length;
          if (!list.length) toast(`學校網站 ${$('#crawl-month').value} 沒有廠商菜單。`);
        } catch (e) { toast(e.message); }
      };
      $('#btn-crawl-go').onclick = async () => {
        try {
          toast('下載辨識中，請稍候…');
          const r = await api('lunchCrawlMenu', { vendor: $('#crawl-vendor').value, month: $('#crawl-month').value.trim(), defaultPrice: Number($('#crawl-price').value) || 65 });
          const entries = r.entries || [];
          if (!state.admin.catalog) state.admin.catalog = await api('adminCatalog');
          openAiImportPreview(`合作社菜單：${r.vendor}（${r.month}）`, entries.slice(0, 10).flatMap((e) => [`${e.date}：` + (e.items || []).map((i) => `${i.name} $${i.price}`).join('、')]), async () => api('adminImportVendorMenu', { storeName: r.vendor, entries }), null, { hideStore: true, note: '合作社廠商菜單會整合到「內訂」，品項加廠商前綴，並自動建立草稿場次。' });
        } catch (e) { toast(e.message); }
      };
    }
    else if (a === 'ai-vendor') {
      const file = await pickFile('image/*,application/pdf'); if (!file) return;
      toast('辨識中…'); const f = await readFileBase64(file);
      const r = await api('aiRecognizeMenu', { imageBase64: f.base64, mimeType: f.mimeType });
      const items = r.items || [];
      if (!state.admin.catalog) state.admin.catalog = await api('adminCatalog');
      openAiImportPreview('廠商菜單 AI 辨識', items.map((i) => `${i.name} · $${i.price}`), async (storeId) => api('adminImportVendorMenu', { storeId, items }), null, { note: '這是單張一般菜單匯入，會寫入所選店家；若是整月廠商菜單，請用合作社爬蟲或 AI 月菜單。' });
    }
    else if (a === 'del-reco') { if (!confirm('確定刪除這則推薦？')) return; await api('adminDeleteRecommendation', { id: act.dataset.id }); toast('已刪除。'); await loadAdminTab('reco'); render(); }
    else if (a === 'scan-photo') {
      const input = $('#scan-photo-file');
      input.onchange = async () => {
        const file = input.files?.[0]; if (!file) return;
        try {
          if (!('BarcodeDetector' in window)) { toast('此瀏覽器不支援照片掃碼。'); return; }
          const bmp = await createImageBitmap(file);
          const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
          const codes = await detector.detect(bmp);
          if (!codes.length) { toast('照片中沒有找到 QR 碼。'); return; }
          const v = await api('adminResolveVerification', { code: codes[0].rawValue }); renderVerifyResult(v, { scrollToResult: true });
        } catch (e) { toast(e.message || '掃碼失敗。'); }
        input.value = '';
      };
      input.click();
    }
    else if (a === 'v-partial') {
      const amt = Number(prompt('部分繳費金額（元）', '')); if (!amt || amt <= 0) return;
      const r = await api('adminPartialPay', { userId: state.verifyUserId, orderId: act.dataset.order, amount: amt });
      toast(`已繳 $${r.applied}，尚欠 $${r.outstanding}。`);
      if (state.verifySeatNo) { const v = await api('adminResolveSeat', { seatNo: state.verifySeatNo }); renderVerifyResult(v); }
    }
    else if (a === 'scan') { startScanner(); }
    else if (a === 'resolve-pin') { const pin = $('#verify-pin').value.trim(); if (pin.length !== 4) { toast('請輸入 4 位 PIN。'); return; } const v = await api('adminResolvePin', { pin }); renderVerifyResult(v, { scrollToResult: true }); }
    else if (a === 'resolve-seat') { const seat = $('#verify-seat').value.trim(); if (!seat) return; const v = await api('adminResolveSeat', { seatNo: seat }); renderVerifyResult(v, { scrollToResult: true }); }
    else if (a === 'v-settle-all' || a === 'dash-settle-all') { await openSettleAllModal(act.dataset.user); }
    else if (a === 'v-settle') { const r = await api('adminSettleCash', { userId: state.verifyUserId, orderIds: [act.dataset.order] }); toast('已結帳（現金 ' + money(r.settled) + '，其中錢包抵 ' + money(r.walletUsed) + '）。'); if (state.verifySeatNo) { const v = await api('adminResolveSeat', { seatNo: state.verifySeatNo }); renderVerifyResult(v); } }
    else if (a === 'v-pickup') { await api('adminConfirmPickup', { userId: state.verifyUserId, orderIds: [act.dataset.order] }); toast('已標記取餐。'); if (state.verifySeatNo) { const v = await api('adminResolveSeat', { seatNo: state.verifySeatNo }); renderVerifyResult(v); } }
  } catch (err) { toast(err.message || '操作失敗。'); }
});
function urlBase64ToUint8Array(s) { const pad = '='.repeat((4 - (s.length % 4)) % 4); const b64 = (s + pad).replace(/-/g, '+').replace(/_/g, '/'); const raw = atob(b64); return Uint8Array.from([...raw].map((c) => c.charCodeAt(0))); }
async function startScanner() {
  const el = $('#qr-reader'); if (!el) return;
  el.innerHTML = '<p class="muted">啟動相機中…</p>';
  const onCode = async (code) => {
    stopScanner();
    try { const v = await api('adminResolveVerification', { code }); renderVerifyResult(v, { scrollToResult: true }); } catch (err) { toast(err.message); }
  };
  try {
    if ('BarcodeDetector' in window) {
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      const video = document.createElement('video'); video.srcObject = stream; video.playsInline = true; await video.play();
      el.innerHTML = ''; el.appendChild(video); video.style.width = '100%';
      state.qrTimer = setInterval(async () => {
        try { const codes = await detector.detect(video); if (codes.length) { stream.getTracks().forEach((t) => t.stop()); onCode(codes[0].rawValue); } } catch (_) {}
      }, 300);
      state.scanner = { stop: () => stream.getTracks().forEach((t) => t.stop()) };
      return;
    }
    throw new Error('no detector');
  } catch (_) {
    try {
      await loadScript('https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js');
      const scanner = new window.Html5Qrcode('qr-reader');
      state.scanner = scanner;
      await scanner.start({ facingMode: 'environment' }, { fps: 10, qrbox: 250 }, (text) => onCode(text), () => {});
    } catch { el.innerHTML = '<p class="muted">無法啟動相機掃碼，請改用 4 位 PIN 或座號查詢。</p>'; }
  }
}

/* ---------- 啟動 ---------- */
// PWA 安裝提示：攔截 beforeinstallprompt，設定頁才顯示安裝按鈕
let deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstallPrompt = e; const b = $('#btn-install-app'); if (b) b.style.display = ''; if (gateBlocked()) render(); });
window.addEventListener('appinstalled', () => { deferredInstallPrompt = null; recheckGate(); });
window.addEventListener('focus', () => { if (state.user && !state.user.mustChangePassword) recheckGate(); });
document.addEventListener('change', async (e) => {
  const sel = e.target.closest('[data-role-select]');
  if (!sel) return;
  try { await api('adminSetRole', { userId: sel.dataset.roleSelect, role: sel.value }); toast('身分已更新。'); await loadAdminTab('users'); render(); }
  catch (err) { toast(err.message); await loadAdminTab('users'); render(); }
});
let menuSearchTimer = null;
document.addEventListener('input', (e) => {
  if (e.target.id !== 'menu-search' && e.target.id !== 'user-search') return;
  const id = e.target.id;
  const val = e.target.value;
  clearTimeout(menuSearchTimer);
  menuSearchTimer = setTimeout(() => {
    if (id === 'menu-search') { state.menuSearch = val; state.menuSearchClosed.clear(); }
    else state.userSearch = val;
    render(); // render 會保留捲軸、焦點與游標位置
  }, 150);
});
document.addEventListener('visibilitychange', async () => { if (!document.hidden && state.user && !state.user.mustChangePassword) { await recheckGate(); if (!gateBlocked()) { await bootstrap().catch(() => {}); render(); } } });
(async function init() {
  try { state.config = await api('getPublicConfig'); } catch (e) { $('#app').innerHTML = `<div class="main"><div class="card"><h2>無法連線</h2><p class="muted">後端 API 目前無法連線（${esc(e.message)}）。</p><button class="btn block" onclick="location.reload()">重新連線</button></div></div>`; return; }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  if (state.token) {
    try { await refreshPushState(); await bootstrap(); await navigate('order'); return; } catch { setToken(''); }
  }
  renderLogin();
})();
