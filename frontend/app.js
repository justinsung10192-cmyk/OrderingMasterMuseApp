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
const state = {
  token: localStorage.getItem('meal.token') || '',
  user: null, boot: null, view: 'order', adminTab: 'dashboard',
  config: null, sessionDetail: null, selections: {}, note: '',
  wallet: null, votes: null, calendar: null, changelog: [],
  admin: { dashboard: null, schedule: null, catalog: null, users: null, settings: null, leaves: null },
  verify: null, scanner: null, qrTimer: null,
};
function setToken(t) { state.token = t || ''; if (t) localStorage.setItem('meal.token', t); else localStorage.removeItem('meal.token'); }
async function api(action, data = {}) {
  const res = await fetch(API_BASE + '/api/gas', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, data, token: state.token }) });
  let j;
  try { j = await res.json(); } catch { throw new Error('伺服器回應異常，請稍後再試。'); }
  if (!j.ok) { const e = new Error(j.error || '操作失敗。'); e.code = j.code; throw e; }
  return j.data;
}
function toast(msg) { const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg; $('#toast-root').appendChild(t); setTimeout(() => t.remove(), 2600); }
function loadScript(src) { return new Promise((resolve, reject) => { if ($(`script[src="${src}"]`)) return resolve(); const s = document.createElement('script'); s.src = src; s.onload = resolve; s.onerror = reject; document.head.appendChild(s); }); }
function openModal(html) { $('#modal-root').innerHTML = `<div class="modal-backdrop" data-close><div class="modal">${html}</div></div>`; }
function closeModal() { stopScanner(); $('#modal-root').innerHTML = ''; }
function stopScanner() { try { state.scanner && state.scanner.stop && state.scanner.stop(); } catch (_) {} state.scanner = null; if (state.qrTimer) { clearInterval(state.qrTimer); state.qrTimer = null; } }

/* ---------- 登入 / 首次設定 ---------- */
function renderLogin() {
  let remember = null;
  try { remember = JSON.parse(localStorage.getItem('meal.remember') || 'null'); } catch (_) {}
  $('#app').innerHTML = `
    <div class="main">
      <div class="login-hero"><h1>班級訂餐管理系統</h1><p>${esc(state.config?.className || '')} · 訂餐、投票、錢包、核銷</p></div>
      <div class="card">
        <h2>登入</h2>
        <label class="lbl">座號／學號</label>
        <input id="login-no" class="field" inputmode="numeric" placeholder="例如 05" value="${esc(remember?.studentNo || '')}" autocomplete="username">
        <label class="lbl">密碼</label>
        <input id="login-pw" class="field" type="password" placeholder="••••••••" value="${esc(remember?.password || '')}" autocomplete="current-password">
        <label class="row small" style="margin:6px 0"><input type="checkbox" id="login-remember" ${remember ? 'checked' : ''}> 記住密碼（下次自動帶入）</label>
        <button class="btn block" id="btn-login">登入</button>
        <p class="small" style="margin-top:10px">首次登入請使用預設密碼，登入後系統會要求你修改。</p>
        <p class="small" id="login-err" style="color:#b91c1c"></p>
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
      await bootstrap(); navigate('order');
    } catch (e) { $('#login-err').textContent = e.code === 'LOCKED' ? e.message : '座號或密碼不正確。'; }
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
        <button class="btn block" id="btn-setup-go">完成設定</button>
        <p class="small" id="setup-err" style="color:#b91c1c"></p>
      </div>
    </div>`;
  $('#btn-setup-go').onclick = async () => {
    const pw = $('#setup-pw').value, pw2 = $('#setup-pw2').value;
    if (pw !== pw2) { $('#setup-err').textContent = '兩次輸入的新密碼不一致。'; return; }
    try {
      const r = await api('completeSetup', { studentName: $('#setup-name').value.trim(), password: pw });
      setToken(r.token); state.user = r.user; toast('設定完成，歡迎！'); await bootstrap(); navigate('order');
    } catch (e) { $('#setup-err').textContent = e.message; }
  };
}
/* ---------- 資料載入 ---------- */
async function bootstrap() {
  state.boot = await api('getBootstrap');
  state.user = state.boot.user;
}
function headerHtml() {
  const u = state.user || {};
  return `<header class="header"><div class="row space"><div><h1>訂餐通</h1><div class="sub">${esc(state.boot?.announcement || state.config?.className || '')}</div></div>
    <button class="btn secondary" style="padding:6px 10px;background:transparent;color:#fff;border-color:#fff" data-action="refresh">重新整理</button></div>
    <div class="wallet">${esc(u.name || '')}（${esc(u.seatNo || u.studentNo || '')}）· 錢包 <b>${money(u.walletBalance)}</b>${state.boot?.pureBalanceMode ? ' · 純儲值模式' : ''}</div></header>`;
}
function navHtml() {
  const isAdmin = state.user?.role === 'Admin';
  const tabs = [['order', '訂餐'], ['vote', '投票'], ['wallet', '錢包'], ['calendar', '行事曆'], ['settings', '設定']];
  if (isAdmin) tabs.push(['admin', '管理']);
  return `<nav class="nav">${tabs.map(([id, label]) => `<button data-view="${id}" class="${state.view === id ? 'on' : ''}">${label}</button>`).join('')}</nav>`;
}
async function navigate(view) {
  state.view = view;
  render();
  if (view === 'vote' && !state.votes) state.votes = await api('getVotes').catch(() => null);
  if (view === 'wallet') { if (!state.wallet) state.wallet = await api('getWalletHistory').catch(() => null); state.debts = await api('debtList').catch(() => ({ debts: [] })); }
  if (view === 'calendar' && !state.calendar) state.calendar = await api('calendarList', {}).catch(() => null);
  if (view === 'settings' && !state.changelog.length) state.changelog = (await api('getChangelog').catch(() => ({ changelog: [] }))).changelog || [];
  if (view === 'admin') await loadAdminTab(state.adminTab);
  render();
}
function render() {
  if (!state.user) { renderLogin(); return; }
  let body = '';
  if (state.view === 'order') body = renderOrder();
  else if (state.view === 'vote') body = renderVote();
  else if (state.view === 'wallet') body = renderWallet();
  else if (state.view === 'calendar') body = renderCalendar();
  else if (state.view === 'settings') body = renderSettings();
  else if (state.view === 'admin') body = renderAdmin();
  $('#app').innerHTML = headerHtml() + `<div class="main">${body}</div>` + navHtml();
}
function renderOrder() {
  const sessions = (state.boot?.sessions || []).filter((s) => s.isOpen);
  const myOrders = new Map((state.boot?.orders || []).map((o) => [o.sessionId, o]));
  const holidays = new Set(state.boot?.holidays || []);
  if (!sessions.length) return `<div class="card"><h2>訂餐</h2><p class="muted">目前沒有開放中的場次。請等管理員公布本週菜單。</p></div>`;
  return `<div class="card"><h2>訂餐</h2><p class="muted">點一場次下單；截止前可修改或取消。</p></div>` +
    sessions.map((s) => {
      const mine = myOrders.get(s.sessionId);
      const isHoliday = holidays.has(s.orderDate);
      return `<button class="session" data-session="${esc(s.sessionId)}">
        <div class="row space"><span class="store">${esc(s.storeName)}</span>${mine ? '<span class="badge">已訂</span>' : ''}${s.isTreat ? '<span class="badge warn">請客</span>' : ''}${isHoliday ? '<span class="badge bad">放假？</span>' : ''}</div>
        <div class="meta">${esc(s.orderDate)} · 截止 ${esc(new Date(s.cutoffTime).toLocaleString('zh-Hant-TW', { hour: '2-digit', minute: '2-digit' }))}${mine ? ' · ' + esc(mine.itemName || '') + ' · ' + money(mine.totalPrice) + ' · ' + esc(mine.paymentStatus) : ''}</div>
      </button>`;
    }).join('');
}

/* ---------- 下單 ---------- */
// 訂單合約（與舊系統相同）：selections = [{itemId, quantity, optionIndexes: [idx]}]，
// options 為扁平陣列 [{index, name, price, required, group}]；必選群組每組恰好擇一。
async function openSession(sessionId) {
  const detail = await api('getSession', { sessionId });
  const menu = detail.menuItems || [];
  const existing = detail.existingOrder || null;
  const byId = new Map(menu.map((m) => [m.itemId, m]));
  // 草稿：數量 + 已選選項 index；既有訂單回填（以選項名稱對回 index）
  const draft = {};
  if (existing) {
    for (const it of (existing.items || [])) {
      const m = byId.get(it.itemId); if (!m) continue;
      const idxs = (it.options || []).map((o) => m.options.findIndex((x) => x.name === o.name)).filter((i) => i >= 0);
      draft[it.itemId] = { quantity: it.quantity, optionIndexes: idxs };
    }
  }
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
    openModal(`<h2>${esc(detail.storeName)} · ${esc(detail.orderDate)}</h2>
    <p class="muted">截止：${esc(new Date(detail.cutoffTime).toLocaleString('zh-Hant-TW'))}${detail.isTreat ? ' · 請客場次（每人免費上限 ' + money(detail.treatCap) + '，剩餘 ' + money(detail.treatRemaining) + '）' : ''}</p>
    ${menu.map((m) => {
      const sel = draft[m.itemId] || { quantity: 0, optionIndexes: [] };
      const groups = requiredGroups(m);
      return `<div class="card" style="margin-bottom:8px">
        <div class="row space"><div><b>${esc(m.name)}</b> · ${money(m.price)}${m.dish ? `<div class="small">${esc(m.dish)}</div>` : ''}</div>
        <span class="qty"><button data-dec="${esc(m.itemId)}">−</button><span>${sel.quantity}</span><button data-inc="${esc(m.itemId)}">＋</button></span></div>
        ${(m.options || []).length ? `<div style="margin-top:6px">${[...groups.entries()].map(([g, idxs]) => `<div class="small" style="margin:4px 0"><b>${esc(g)}（必選）</b><br>${idxs.map((i) => { const o = m.options[i]; return `<button class="btn secondary" data-opt="${esc(m.itemId)}|${i}" style="padding:4px 8px;margin:2px;${sel.optionIndexes.includes(i) ? 'background:var(--ledger);color:#fff' : ''}">${esc(o.name)}${o.priceCents ? '（+' + money(o.priceCents / 100) + '）' : ''}</button>`; }).join('')}</div>`).join('')}
        ${(m.options || []).filter((o) => !(o.required && o.group)).map((o) => `<button class="btn secondary" data-opt="${esc(m.itemId)}|${o.index}" style="padding:4px 8px;margin:2px;${sel.optionIndexes.includes(o.index) ? 'background:var(--ledger);color:#fff' : ''}">${esc(o.name)}${o.priceCents ? '（+' + money(o.priceCents / 100) + '）' : ''}</button>`).join('')}</div>` : ''}
      </div>`;
    }).join('') || '<p class="muted">此場次尚無菜單。</p>'}
    <label class="lbl">備註</label>
    <input id="order-note" class="field" maxlength="120" value="${esc(existing?.note || '')}" placeholder="例如：少冰、不辣">
    <div class="row space"><b>總計 <span id="order-total">${money(total / 100)}</span></b>
      <span><button class="btn danger" id="btn-cancel-order" ${existing ? '' : 'disabled'}>取消訂單</button>
      <button class="btn" id="btn-submit-order">${existing ? '修改訂單' : '送出訂單'}</button></span></div>
    <button class="btn secondary block" data-close-btn style="margin-top:8px">關閉</button>`);
    $$('[data-inc]').forEach((b) => b.onclick = () => { const id = b.dataset.inc; const d = draft[id] || (draft[id] = { quantity: 0, optionIndexes: [] }); d.quantity = Math.min(99, d.quantity + 1); renderSheet(); });
    $$('[data-dec]').forEach((b) => b.onclick = () => { const id = b.dataset.dec; const d = draft[id]; if (!d) return; d.quantity = Math.max(0, d.quantity - 1); if (!d.quantity) delete draft[id]; renderSheet(); });
    $$('[data-opt]').forEach((b) => b.onclick = () => {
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
        const r = await api(existing ? 'updateOrder' : 'placeOrder', { sessionId, selections, note: $('#order-note').value.trim() });
        toast(existing ? '訂單已修改。' : '訂單已送出。'); closeModal(); await bootstrap(); render();
        if (r.paymentStatus === 'UnpaidCash' || r.paymentStatus === 'PartiallyPaid') toast('此筆需現金繳費，請記得繳交。');
      } catch (e) { toast(e.message); btn.disabled = false; }
    };
    const cancelBtn = $('#btn-cancel-order');
    if (cancelBtn && existing) cancelBtn.onclick = async () => {
      if (!confirm('確定取消這筆訂單嗎？已扣款項會退回錢包。')) return;
      try { await api('deleteOrder', { orderId: existing.orderId }); toast('訂單已取消，已退費。'); closeModal(); await bootstrap(); render(); } catch (e) { toast(e.message); }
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
  return `<div class="card"><h2>店家投票</h2><p class="muted">每週 ${esc(v.votesPerWeek || 3)} 票，已投 ${esc(mySet.size)} 票，剩餘 ${esc(remaining)} 票。本週：${esc(v.weekLabel)}</p></div>` +
    (v.stores || []).map((st) => { const mine = mySet.has(st.storeId); return `<div class="card row space"><div><b>${esc(st.name)}</b><div class="small">${esc(v.tally?.[st.storeId] || 0)} 票${mine ? ' · 已投' : ''}</div></div>
      <button class="btn ${mine ? 'danger' : ''}" data-vote="${esc(st.storeId)}">${mine ? '撤票' : '投票'}</button></div>`; }).join('') +
    `<div class="card"><h2>推薦店家</h2><p class="muted">想吃但菜單沒有的店？推薦給管理員。</p>
      <input id="reco-name" class="field" placeholder="店家名稱" maxlength="60">
      <input id="reco-note" class="field" placeholder="備註（例如：好吃的炒飯）" maxlength="200">
      <button class="btn block" data-action="reco">送出推薦</button>
      <div id="reco-list" class="small" style="margin-top:8px"></div></div>`;
}
/* ---------- 錢包 / QR ---------- */
function renderWallet() {
  const w = state.wallet;
  const rows = (w?.transactions || []).map((t) => `<tr><td>${esc(new Date(t.timestamp).toLocaleString('zh-Hant-TW', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))}</td><td>${esc(t.type)}${t.note ? ' · ' + esc(t.note) : ''}</td><td style="text-align:right">${money(t.amount)}</td></tr>`).join('');
  return `<div class="card"><h2>我的錢包</h2><p>目前餘額 <b style="font-size:22px">${money(state.user?.walletBalance)}</b></p>
    <p class="muted">儲值與現金結帳請找管理員，或出示下方繳費 QR。</p>
    <div class="row"><button class="btn" data-action="show-qr-pay">繳費 QR</button><button class="btn secondary" data-action="show-qr-pickup">取餐 QR</button></div></div>
  <div class="card"><h2>交易紀錄</h2><table class="tbl"><tr><th>時間</th><th>內容</th><th style="text-align:right">金額</th></tr>${rows || '<tr><td colspan="3" class="muted">尚無紀錄。</td></tr>'}</table>
    ${w?.hasMore ? '<button class="btn secondary block" data-action="wallet-more" style="margin-top:8px">載入更多</button>' : ''}</div>
  <div class="card"><h2>自訂欠費</h2><p class="muted">記錄同學之間的借貸（例如先幫付午餐錢）。</p>
    <div class="row"><input id="debt-seat" class="field" placeholder="對方座號" style="flex:1"><input id="debt-amt" class="field" inputmode="numeric" placeholder="金額" style="flex:1"><input id="debt-note" class="field" placeholder="備註" style="flex:2"></div>
    <button class="btn secondary block" data-action="debt-add">新增欠費（對方欠我）</button>
    <div id="debt-list" class="small" style="margin-top:8px">${(state.debts?.debts || []).map((d) => `<p>${d.mine ? d.debtorSeat + ' ' + esc(d.debtorName) + ' 欠我' : esc(d.creditorSeat) + ' ' + esc(d.creditorName) + '（我欠對方）'}：${money(d.amount)} · ${esc(d.note || '')} · ${d.status === 'Settled' ? '已核銷' : '待還'} ${d.mine && d.status !== 'Settled' ? `<button class="btn secondary" data-action="debt-settle" data-id="${esc(d.id)}">核銷</button>` : ''} ${d.mine ? `<button class="btn danger" data-action="debt-del" data-id="${esc(d.id)}">刪除</button>` : ''}</p>`).join('') || '目前沒有欠費紀錄。'}</div></div>`;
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
    <p class="small" style="text-align:center">到期：${esc(new Date(r.expiresAt).toLocaleTimeString('zh-Hant-TW'))}</p>
    <button class="btn secondary block" data-close-btn>關閉</button>`);
  try {
    await loadScript('https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js');
    const el = $('#my-qr'); if (el) { el.innerHTML = ''; new window.QRCode(el, { text: r.payload, width: 240, height: 240, correctLevel: 2 }); }
  } catch { const el = $('#my-qr'); if (el) el.innerHTML = '<p class="muted">QR 庫載入失敗，請改用上方 4 位 PIN。</p>'; }
}

/* ---------- 行事曆 / 設定 ---------- */
function renderCalendar() {
  const evs = state.calendar?.events || [];
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const monthEvs = evs.filter((e) => e.eventDate.startsWith(month));
  return `<div class="card"><h2>行事曆（${esc(month)}）</h2>
    ${monthEvs.map((e) => `<div class="row space"><div><b>${esc(e.eventDate)}</b> ${esc(e.title)}<div class="small">${esc(e.description || '')}</div></div></div>`).join('') || '<p class="muted">本月沒有活動。</p>'}
    <h3>請假</h3>
    <p class="muted">請假需於當日 09:00 前申請；核准後當日訂單自動取消退費。</p>
    <button class="btn secondary" data-action="leave">申請請假</button></div>`;
}
function renderSettings() {
  const isAdmin = state.user?.role === 'Admin';
  return `<div class="card"><h2>設定</h2>
    <p>帳號：${esc(state.user?.name)}（${esc(state.user?.seatNo || state.user?.studentNo)}）· 角色：${esc(state.user?.role)}</p>
    <button class="btn secondary block" data-action="change-name">修改姓名</button>
    <button class="btn secondary block" data-action="change-pw" style="margin-top:8px">修改密碼</button>
    <button class="btn secondary block" data-action="push-toggle" style="margin-top:8px">開啟／關閉推播通知</button>
    <button class="btn danger block" data-action="logout" style="margin-top:8px">登出</button>
    ${isAdmin ? `<p class="muted" style="margin-top:12px">管理員設定請到「管理」分頁。</p>` : ''}
    <h3>更新日誌</h3>
    ${(state.changelog || []).map((c) => `<p><b>${esc(c.version || '')}</b> ${esc(c.title)}<br><span class="small">${esc(c.body || '')}</span></p>`).join('') || '<p class="muted">尚無更新日誌。</p>'}
  </div>`;
}

/* ---------- 管理後台 ---------- */
async function loadAdminTab(tab) {
  state.adminTab = tab;
  try {
    if (tab === 'dashboard') state.admin.dashboard = await api('adminGetDashboard');
    else if (tab === 'schedule') state.admin.schedule = await api('adminGetWeekSchedule', {});
    else if (tab === 'menu') state.admin.catalog = await api('adminCatalog');
    else if (tab === 'users') state.admin.users = await api('adminListUsers');
    else if (tab === 'verify') state.admin.verify = null;
    else if (tab === 'settings') state.admin.settings = await api('adminGetSettings');
    else if (tab === 'leave') state.admin.leaves = await api('adminListLeave');
    else if (tab === 'daily') { state.admin.daily = await api('adminGetDailyMenus', { month: new Date().toISOString().slice(0, 7) }); if (!state.admin.catalog) state.admin.catalog = await api('adminCatalog'); }
    else if (tab === 'activity') state.admin.activity = await api('adminGetActivityLog', { limit: 50 });
    else if (tab === 'treat') state.admin.treat = await api('adminGetTreatSessions');
  } catch (e) { toast(e.message); }
}
function renderAdmin() {
  const tabs = [['dashboard', '總覽'], ['schedule', '排程'], ['menu', '菜單'], ['daily', '每日菜單'], ['users', '帳號'], ['verify', '核銷'], ['leave', '請假'], ['treat', '請客'], ['activity', '歷程'], ['settings', '設定']];
  let body = '';
  const t = state.adminTab;
  if (t === 'dashboard' && state.admin.dashboard) {
    const d = state.admin.dashboard;
    body = `<div class="card"><h2>今日總覽（${esc(d.date)}）</h2>
      <p class="muted">訂單 ${esc(d.totalOrders)} 筆 · 總額 ${money(d.totalAmount)} · 已付 ${money(d.paidAmount)} · 未結 ${money(d.outstandingAmount)} · 已取餐 ${esc(d.pickedUp)} 人</p>
      ${(d.byStore || []).map((b) => `<p>${esc(b.storeName)}：${esc(b.count)} 筆 · ${money(b.totalAmount)}</p>`).join('')}
      <h3>未繳清名單</h3>${(d.unpaidDebtors || []).slice(0, 10).map((u) => `<p>${esc(u.seatNo)} ${esc(u.studentName)}：${money(u.debt)}（${esc(u.orderCount)} 筆）</p>`).join('') || '<p class="muted">無未繳。</p>'}
      <h3>今日訂單明細</h3>${(d.orders || []).slice(0, 20).map((o) => `<p class="small">${esc(o.seatNo)} ${esc(o.studentName)}：${esc(o.itemName)} · ${money(o.totalPrice)} · ${esc(o.paymentStatus)} · ${esc(o.pickupStatus)}</p>`).join('') || '<p class="muted">今日尚無訂單。</p>'}</div>
      <div class="card"><h2>備份</h2><p class="muted">匯出會分頁下載完整資料（每頁 500 筆），不截斷；密碼雜湊、PIN／QR 雜湊、AI 金鑰已剔除。</p><button class="btn secondary" data-action="export-backup">下載備份（JSON）</button></div>`;
  } else if (t === 'schedule' && state.admin.schedule) {
    const s = state.admin.schedule;
    const hol = new Set(s.holidayDates || []);
    const byDate = new Map();
    for (const x of (s.sessions || [])) { if (!byDate.has(x.orderDate)) byDate.set(x.orderDate, []); byDate.get(x.orderDate).push(x); }
    const dates = [...byDate.keys()].sort();
    body = `<div class="card"><h2>本週排程（${esc(s.weekLabel)}）</h2>
      <button class="btn" data-action="publish-week">公布本週</button>
      <button class="btn secondary" data-action="set-week-cutoff">整週改截止</button>
      ${dates.map((d) => `<div class="card" style="margin:8px 0"><b>${esc(d)}（${esc(byDate.get(d)[0].weekday)}）</b>${hol.has(d) ? ' <span class="badge bad">放假</span>' : ''}
        ${byDate.get(d).map((x) => `<p>${esc(x.storeName)} · ${x.isOpen ? '開放中' : '草稿'} · 截止 ${esc(new Date(x.cutoffTime).toLocaleTimeString('zh-Hant-TW', { hour: '2-digit', minute: '2-digit' }))}${x.isTreat ? ' · 請客' : ''}</p>`).join('')}
        <div class="row"><button class="btn secondary" data-action="add-session" data-date="${esc(d)}">新增場次</button>
        <button class="btn secondary" data-action="set-holiday" data-date="${esc(d)}">${hol.has(d) ? '取消放假' : '設放假'}</button></div></div>`).join('') || '<p class="muted">本週尚無場次。</p>'}</div>`;
  } else if (t === 'menu' && state.admin.catalog) {
    const c = state.admin.catalog;
    body = `<div class="card"><h2>菜單目錄</h2>
      <div class="row"><input id="new-store" class="field" placeholder="新店家名稱" style="flex:1"><button class="btn" data-action="add-store">新增店家</button></div>
      ${(c.stores || []).map((st) => `<div class="card" style="margin-top:8px"><div class="row space"><b>${esc(st.name)}</b><button class="btn danger" data-action="del-store" data-id="${esc(st.id)}">刪除</button></div>
        ${(c.menuItems || []).filter((m) => m.storeId === st.id).map((m) => `<p>${esc(m.name)} · ${money(m.price)} ${m.isActive ? '' : '<span class="badge bad">停售</span>'}
          <button class="btn secondary" data-action="toggle-item" data-id="${esc(m.itemId)}" data-on="${m.isActive ? 0 : 1}">${m.isActive ? '停售' : '恢復'}</button>
          <button class="btn danger" data-action="del-item" data-id="${esc(m.itemId)}">刪除</button></p>`).join('') || '<p class="muted">尚無品項。</p>'}
        <div class="row"><input class="field" id="ni-name-${esc(st.id)}" placeholder="品項名" style="flex:2"><input class="field" id="ni-price-${esc(st.id)}" placeholder="價格" inputmode="numeric" style="flex:1"><button class="btn" data-action="add-item" data-store="${esc(st.id)}">新增品項</button></div></div>`).join('')}</div>`;
  } else if (t === 'users' && state.admin.users) {
    body = `<div class="card"><h2>帳號管理</h2>
      <div class="row"><input id="nu-no" class="field" placeholder="座號" style="flex:1"><input id="nu-name" class="field" placeholder="姓名" style="flex:1"><input id="nu-pw" class="field" type="password" placeholder="初始密碼（至少 8 字元）" style="flex:1"><button class="btn" data-action="add-user">新增帳號</button></div>
      <p class="muted">新增帳號時由管理員設定初始密碼；若要讓學生用預設密碼登入，可用「重設密碼」將其密碼重設為預設密碼 lunch1234（下次登入需重新設定）。</p>
      <table class="tbl"><tr><th>座號</th><th>姓名</th><th>角色</th><th>錢包</th><th></th></tr>
      ${(state.admin.users.users || []).map((u) => `<tr><td>${esc(u.seatNo || u.studentNo)}</td><td>${esc(u.name)}</td><td>${esc(u.role)}</td><td>${money(u.walletBalance)}</td>
        <td><button class="btn secondary" data-action="reset-pw" data-id="${esc(u.id)}">重設密碼</button>
        <button class="btn secondary" data-action="toggle-role" data-id="${esc(u.id)}" data-role="${u.role === 'Admin' ? 'Student' : 'Admin'}">${u.role === 'Admin' ? '降為學生' : '升管理員'}</button>
        <button class="btn secondary" data-action="topup" data-id="${esc(u.id)}">儲值</button>
        <button class="btn secondary" data-action="toggle-user" data-id="${esc(u.id)}" data-on="${u.isDisabled ? 1 : 0}">${u.isDisabled ? '啟用' : '停用'}</button></td></tr>`).join('')}</table></div>`;
  } else if (t === 'verify') {
    body = `<div class="card"><h2>核銷（QR + 4 位 PIN）</h2>
      <p class="muted">掃描學生的 QR、輸入 4 位 PIN，或直接輸入座號，即可快速執行「儲值、扣款結帳、取餐標記」。</p>
      <button class="btn" data-action="scan">開啟掃碼</button>
      <div id="qr-reader" style="margin-top:8px"></div>
      <label class="lbl">4 位 PIN</label><input id="verify-pin" class="field" inputmode="numeric" maxlength="4" placeholder="例如 1234">
      <button class="btn" data-action="resolve-pin">以 PIN 查詢</button>
      <label class="lbl">座號</label><input id="verify-seat" class="field" inputmode="numeric" placeholder="例如 05">
      <button class="btn secondary" data-action="resolve-seat">以座號查詢</button>
      <div id="verify-result" style="margin-top:10px"></div></div>`;
  } else if (t === 'leave' && state.admin.leaves) {
    body = `<div class="card"><h2>請假審核</h2>
      ${(state.admin.leaves.leaves || []).map((l) => `<p>${esc(l.leaveDate)} · ${esc(l.seatNo)} ${esc(l.studentName)}：${esc(l.reason)}（${esc(l.status)}）
        ${l.status === 'Pending' ? `<button class="btn" data-action="leave-ok" data-id="${esc(l.id)}">批准</button> <button class="btn danger" data-action="leave-no" data-id="${esc(l.id)}">拒絕</button>` : ''}</p>`).join('') || '<p class="muted">沒有請假申請。</p>'}</div>`;
  } else if (t === 'daily' && state.admin.daily) {
    const stores = new Map((state.admin.catalog?.stores || []).map((x) => [x.id, x.name]));
    body = `<div class="card"><h2>每日菜單（內訂）</h2><p class="muted">${esc(state.admin.daily.month || '')} · 共 ${esc((state.admin.daily.items || []).length)} 筆</p>
      ${(state.admin.daily.items || []).slice(0, 30).map((m) => `<p>${esc(m.menuDate)} ${esc(stores.get(m.storeId) || '')}：${esc(m.name)} ${money(m.price)} <button class="btn danger" data-action="del-daily-item" data-id="${esc(m.itemId)}">刪除</button></p>`).join('') || '<p class="muted">本月尚無每日菜單。請用 AI 辨識匯入廠商月菜單（見 API 文件）。</p>'}
      <button class="btn danger" data-action="clear-daily">清除整月</button></div>`;
  } else if (t === 'activity' && state.admin.activity) {
    body = `<div class="card"><h2>歷程記錄</h2>
      ${(state.admin.activity.logs || []).map((l) => `<p class="small">${esc(new Date(l.createdAt).toLocaleString('zh-Hant-TW'))} · ${esc(l.action)} · ${esc(l.targetType)} ${esc(l.targetId)}</p>`).join('') || '<p class="muted">尚無紀錄。</p>'}
      <button class="btn secondary" data-action="export-activity">匯出 CSV</button></div>`;
  } else if (t === 'treat' && state.admin.treat) {
    body = `<div class="card"><h2>請客場次</h2>
      ${(state.admin.treat.sessions || []).map((x) => `<p>${esc(x.orderDate)} · 每人免費上限 ${money(x.treatCap)} · 已用 ${money(x.treatUsed)}</p>`).join('') || '<p class="muted">目前沒有請客場次。</p>'}
      <p class="muted">建立請客場次：請到「排程」新增場次時勾選請客並填寫每人免費上限（或用 adminSaveSession API，isTreat=true、treatCap=金額）。</p></div>`;
  } else if (t === 'settings' && state.admin.settings) {
    const s = state.admin.settings.settings || {};
    body = `<div class="card"><h2>班級設定</h2>
      <label class="lbl">班級名稱</label><input id="set-class" class="field" value="${esc(s.className || '')}">
      <label class="lbl">每週投票上限</label><input id="set-votes" class="field" inputmode="numeric" value="${esc(s.votesPerWeek || 3)}">
      <label class="lbl">催繳間隔（小時）</label><input id="set-overdue" class="field" inputmode="numeric" value="${esc(s.overdueRemindHours || 24)}">
      <label class="lbl">結帳截止時間（HH:mm）</label><input id="set-cutoff" class="field" value="${esc(s.settlementCutoff || '15:00')}">
      <label class="row small"><input type="checkbox" id="set-pure" ${s.pureBalanceMode ? 'checked' : ''}> 純儲值模式（下單一律扣錢包，不收現金）</label>
      <button class="btn block" data-action="save-settings" style="margin-top:10px">儲存設定</button>
      <h3>推播</h3><div id="push-status"><p class="muted">載入中…</p></div>
      <button class="btn secondary" data-action="push-status">查詢推播狀態</button>
      <h3>危險操作</h3><p class="muted">清除全部資料會刪除所有訂單、場次與錢包紀錄，無法復原。</p>
      <button class="btn danger" data-action="reset-all">清除全部資料</button></div>`;
  } else body = `<div class="card"><p class="muted">載入中…</p></div>`;
  return `<div class="tabs">${tabs.map(([id, label]) => `<button data-admin-tab="${id}" class="${t === id ? 'on' : ''}">${label}</button>`).join('')}</div>${body}`;
}
function renderVerifyResult(v) {
  const el = $('#verify-result'); if (!el) return;
  state.verifySeatNo = v.student?.seatNo || v.student?.studentNo || '';
  state.verifyUserId = v.student?.id || '';
  const rows = [...(v.todayOrders || []), ...(v.unpaidOrders || []).filter((o) => !(v.todayOrders || []).some((t) => t.orderId === o.orderId))];
  el.innerHTML = `<div class="card"><b>${esc(v.student?.name || '')}（${esc(v.student?.seatNo || '')}）</b>
    <p>錢包：${money(v.walletBalance)} · 欠費：${money(v.totalDebt)}</p>
    ${rows.map((o) => `<p>${esc(o.orderDate)} ${esc(o.storeName)}：${esc(o.itemName)} · ${money(o.totalPrice)} · ${esc(o.paymentStatus)} · 取餐 ${esc(o.pickupStatus)}
      ${o.paymentStatus !== 'Paid' ? `<button class="btn" data-action="v-settle" data-order="${esc(o.orderId)}">結帳</button>` : ''}
      ${o.pickupStatus !== 'PickedUp' ? `<button class="btn secondary" data-action="v-pickup" data-order="${esc(o.orderId)}">取餐</button>` : ''}</p>`).join('') || '<p class="muted">今日無訂單。</p>'}
    <div class="row"><button class="btn secondary" data-action="v-topup" data-user="${esc(v.student?.id)}">儲值</button></div></div>`;
}

/* ---------- 全域事件委派 ---------- */
document.addEventListener('click', async (e) => {
  const closeBtn = e.target.closest('[data-close], [data-close-btn]');
  if (closeBtn) { closeModal(); return; }
  const viewBtn = e.target.closest('[data-view]');
  if (viewBtn) { navigate(viewBtn.dataset.view); return; }
  const tabBtn = e.target.closest('[data-admin-tab]');
  if (tabBtn) { await loadAdminTab(tabBtn.dataset.adminTab); render(); return; }
  const sessionBtn = e.target.closest('[data-session]');
  if (sessionBtn) { await openSession(sessionBtn.dataset.session); return; }
  const voteBtn = e.target.closest('[data-vote]');
  if (voteBtn) {
    try { await api(voteBtn.textContent.includes('撤票') ? 'removeVote' : 'castVote', { storeId: voteBtn.dataset.vote }); state.votes = await api('getVotes'); render(); } catch (err) { toast(err.message); }
    return;
  }
  const act = e.target.closest('[data-action]');
  if (!act) return;
  const a = act.dataset.action;
  try {
    if (a === 'refresh') { await bootstrap(); state.votes = null; state.wallet = null; state.calendar = null; render(); toast('已更新。'); }
    else if (a === 'show-qr-pay') showMyQr('pay');
    else if (a === 'show-qr-pickup') showMyQr('pickup');
    else if (a === 'wallet-more') { const more = await api('getWalletHistory', { page: (state.wallet?.page || 1) + 1 }); state.wallet = { ...more, transactions: [...(state.wallet?.transactions || []), ...(more.transactions || [])] }; render(); }
    else if (a === 'reco') {
      const name = $('#reco-name').value.trim(); if (!name) { toast('請填寫店家名稱。'); return; }
      await api('createRecommendation', { storeName: name, note: $('#reco-note').value.trim() }); toast('推薦已送出。'); $('#reco-name').value = ''; $('#reco-note').value = '';
    }
    else if (a === 'debt-add') {
      const seat = $('#debt-seat').value.trim(), amt = Number($('#debt-amt').value);
      if (!seat || !amt || amt <= 0) { toast('請填對方座號與金額。'); return; }
      await api('debtCreate', { seatNo: seat, amount: amt, note: $('#debt-note').value.trim() }); toast('欠費已新增。'); render();
    }
    else if (a === 'debt-settle') { await api('debtSettle', { id: act.dataset.id }); toast('已核銷。'); render(); }
    else if (a === 'debt-del') { if (!confirm('確定刪除這筆欠費？')) return; await api('debtDelete', { id: act.dataset.id }); toast('已刪除。'); render(); }
    else if (a === 'del-daily-item') { if (!confirm('確定刪除這筆每日菜單品項？')) return; await api('adminDeleteDailyMenuItem', { itemId: act.dataset.id }); toast('已刪除。'); await loadAdminTab('daily'); render(); }
    else if (a === 'clear-daily') { if (!confirm('確定清除整月每日菜單？')) return; await api('adminClearDailyMenus', { month: new Date().toISOString().slice(0, 7) }); toast('已清除。'); await loadAdminTab('daily'); render(); }
    else if (a === 'export-activity') {
      const r = await api('adminGetActivityLog', { limit: 100 });
      const csv = '時間,動作,對象\n' + (r.logs || []).map((l) => `${new Date(l.createdAt).toISOString()},${l.action},${l.targetType}:${l.targetId}`).join('\n');
      const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv' }); const url = URL.createObjectURL(blob);
      const link = document.createElement('a'); link.href = url; link.download = 'activity.csv'; link.click(); URL.revokeObjectURL(url);
    }
    else if (a === 'leave') {
      openModal(`<h2>申請請假</h2><label class="lbl">日期</label><input id="leave-date" type="date" class="field"><label class="lbl">原因</label><input id="leave-reason" class="field" maxlength="200"><button class="btn block" id="btn-leave-go">送出申請</button><button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
      $('#btn-leave-go').onclick = async () => { try { await api('createLeave', { leaveDate: $('#leave-date').value, reason: $('#leave-reason').value }); toast('請假已送出。'); closeModal(); } catch (err) { toast(err.message); } };
    }
    else if (a === 'change-name') {
      openModal(`<h2>修改姓名</h2><label class="lbl">姓名</label><input id="name-new" class="field" maxlength="24" value="${esc(state.user?.name || '')}"><button class="btn block" id="btn-name-go">儲存</button><button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
      $('#btn-name-go').onclick = async () => { try { const r = await api('updateProfile', { studentName: $('#name-new').value.trim() }); state.user = r.user; toast('姓名已修改。'); closeModal(); render(); } catch (err) { toast(err.message); } };
    }
    else if (a === 'change-pw') {
      openModal(`<h2>修改密碼</h2><label class="lbl">舊密碼</label><input id="pw-old" type="password" class="field"><label class="lbl">新密碼（至少 8 字元）</label><input id="pw-new" type="password" class="field"><button class="btn block" id="btn-pw-go">儲存</button><button class="btn secondary block" data-close-btn style="margin-top:8px">取消</button>`);
      $('#btn-pw-go').onclick = async () => { try { const r = await api('changePassword', { oldPassword: $('#pw-old').value, newPassword: $('#pw-new').value }); setToken(r.token); state.user = r.user; toast('密碼已修改。'); closeModal(); render(); } catch (err) { toast(err.message); } };
    }
    else if (a === 'logout') { await api('logout').catch(() => {}); setToken(''); state.user = null; state.boot = null; renderLogin(); }
    else if (a === 'push-toggle') {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) { toast('此瀏覽器不支援推播。'); return; }
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      if (existing) { await api('pushUnsubscribe', { endpoint: existing.endpoint }); await existing.unsubscribe(); toast('推播已關閉。'); }
      else {
        const cfg = await api('getPublicConfig');
        if (!cfg.pushConfigured) { toast('伺服器尚未設定推播金鑰，請聯絡管理員。'); return; }
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(cfg.vapidPublicKey) });
        await api('pushSubscribe', { endpoint: sub.endpoint, keys: sub.toJSON().keys }); toast('推播已開啟。');
      }
    }
    else if (a === 'export-backup') { const b = await api('adminExportBackup', { page: 0, pageSize: 500 }); const blob = new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = 'ordering-backup.json'; link.click(); URL.revokeObjectURL(url); toast('備份已下載（第 1 頁，共 ' + b.total + ' 筆訂單）。'); }
    else if (a === 'publish-week') { await api('adminPublishWeek', { weekLabel: state.admin.schedule?.weekLabel }); toast('本週已公布。'); await loadAdminTab('schedule'); render(); }
    else if (a === 'set-week-cutoff') {
      const t = prompt('整週截止時間（HH:mm，台北時間）', '15:00'); if (!t) return;
      await api('adminSetWeekCutoff', { date: new Date().toISOString().slice(0, 10), cutoffTime: t }); toast('整週截止已更新。'); await loadAdminTab('schedule'); render();
    }
    else if (a === 'add-session') {
      const storeId = prompt('店家 ID（請先到菜單頁確認，或輸入店家名稱前幾個字）'); if (!storeId) return;
      const stores = (state.admin.catalog?.stores || (await api('adminCatalog')).stores);
      const store = stores.find((s) => s.id === storeId) || stores.find((s) => s.name.includes(storeId));
      if (!store) { toast('找不到該店家。'); return; }
      const cutoff = prompt('截止時間（HH:mm）', '15:00'); if (!cutoff) return;
      await api('adminSaveSession', { date: act.dataset.date, storeId: store.id, cutoffTime: cutoff }); toast('場次已新增。'); await loadAdminTab('schedule'); render();
    }
    else if (a === 'set-holiday') { const d = act.dataset.date; const hol = (state.admin.schedule?.holidays || []).includes(d); await api(hol ? 'adminRemoveHoliday' : 'adminSetHoliday', { date: d }); toast(hol ? '已取消放假。' : '已設放假。'); await loadAdminTab('schedule'); render(); }
    else if (a === 'add-store') { const name = $('#new-store').value.trim(); if (!name) return; await api('adminSaveStore', { name }); toast('店家已新增。'); await loadAdminTab('menu'); render(); }
    else if (a === 'del-store') { if (!confirm('確定刪除此店家？已有場次的店家無法刪除。')) return; await api('adminDeleteStore', { storeId: act.dataset.id }); toast('店家已刪除。'); await loadAdminTab('menu'); render(); }
    else if (a === 'add-item') { const sid = act.dataset.store; const name = $('#ni-name-' + CSS.escape(sid)).value.trim(); const price = Number($('#ni-price-' + CSS.escape(sid)).value); if (!name || !price) { toast('請填品項名與價格。'); return; } await api('adminSaveMenuItem', { storeId: sid, name, price }); toast('品項已新增。'); await loadAdminTab('menu'); render(); }
    else if (a === 'del-item') { if (!confirm('確定刪除此品項？')) return; await api('adminDeleteMenuItem', { itemId: act.dataset.id }); toast('品項已刪除。'); await loadAdminTab('menu'); render(); }
    else if (a === 'toggle-item') { await api('adminSetItemActive', { itemId: act.dataset.id, isActive: act.dataset.on === '1' }); await loadAdminTab('menu'); render(); }
    else if (a === 'add-user') {
      const no = $('#nu-no').value.trim(), name = $('#nu-name').value.trim(), pw = $('#nu-pw').value;
      if (!no || !name || !pw) { toast('請填座號、姓名與初始密碼。'); return; }
      await api('adminCreateUser', { studentNo: no, studentName: name, password: pw });
      toast('帳號已建立。'); await loadAdminTab('users'); render();
    }
    else if (a === 'reset-pw') { const r = await api('adminResetPassword', { userId: act.dataset.id }); toast(r.message || '已重設為預設密碼，該同學下次登入需重新設定。'); }
    else if (a === 'toggle-role') { await api('adminSetRole', { userId: act.dataset.id, role: act.dataset.role }); toast('角色已更新。'); await loadAdminTab('users'); render(); }
    else if (a === 'toggle-user') { await api('adminSetUserDisabled', { userId: act.dataset.id, disabled: act.dataset.on === '0' }); toast('已更新。'); await loadAdminTab('users'); render(); }
    else if (a === 'topup' || a === 'v-topup') {
      const userId = act.dataset.id || act.dataset.user; const amt = Number(prompt('儲值金額（元）', '100')); if (!amt || amt <= 0) return;
      await api('adminTopUp', { userId, amount: amt }); toast('儲值完成。'); await bootstrap(); if (state.view === 'admin') { await loadAdminTab('users'); } render();
    }
    else if (a === 'save-settings') {
      await api('adminSaveSettings', { className: $('#set-class').value.trim(), votesPerWeek: Number($('#set-votes').value), overdueRemindHours: Number($('#set-overdue').value), settlementCutoff: $('#set-cutoff').value.trim(), pureBalanceMode: $('#set-pure').checked });
      toast('設定已儲存。'); await loadAdminTab('settings'); render();
    }
    else if (a === 'push-status') { const r = await api('adminGetPushStatus'); $('#push-status').innerHTML = `<p>推播金鑰：${r.configured ? '已設定' : '未設定'} · 訂閱裝置 ${esc(r.deviceCount)} 台 · 訂閱人數 ${esc(r.userCount)} 位</p>`; }
    else if (a === 'reset-all') { const c = prompt('此操作會刪除所有訂單、場次與錢包紀錄，無法復原。若確定，請輸入 RESET-ALL'); if (c !== 'RESET-ALL') { toast('已取消。'); return; } await api('adminResetAllData', { confirm: 'RESET-ALL' }); toast('已清除全部資料。'); await bootstrap(); render(); }
    else if (a === 'leave-ok' || a === 'leave-no') { await api('adminResolveLeave', { id: act.dataset.id, approve: a === 'leave-ok' }); toast(a === 'leave-ok' ? '請假已批准，當日訂單已取消退費。' : '請假已拒絕。'); await loadAdminTab('leave'); render(); }
    else if (a === 'scan') { startScanner(); }
    else if (a === 'resolve-pin') { const pin = $('#verify-pin').value.trim(); if (pin.length !== 4) { toast('請輸入 4 位 PIN。'); return; } const v = await api('adminResolvePin', { pin }); renderVerifyResult(v); }
    else if (a === 'resolve-seat') { const seat = $('#verify-seat').value.trim(); if (!seat) return; const v = await api('adminResolveSeat', { studentNo: seat }); renderVerifyResult(v); }
    else if (a === 'v-settle') { const r = await api('adminSettleCash', { userId: state.verifyUserId, orderIds: [act.dataset.order] }); toast('已結帳（現金 ' + money(r.settled) + '，其中錢包抵 ' + money(r.walletUsed) + '）。'); if (state.verifySeatNo) { const v = await api('adminResolveSeat', { studentNo: state.verifySeatNo }); renderVerifyResult(v); } }
    else if (a === 'v-pickup') { await api('adminConfirmPickup', { userId: state.verifyUserId, orderIds: [act.dataset.order] }); toast('已標記取餐。'); if (state.verifySeatNo) { const v = await api('adminResolveSeat', { studentNo: state.verifySeatNo }); renderVerifyResult(v); } }
  } catch (err) { toast(err.message || '操作失敗。'); }
});
function urlBase64ToUint8Array(s) { const pad = '='.repeat((4 - (s.length % 4)) % 4); const b64 = (s + pad).replace(/-/g, '+').replace(/_/g, '/'); const raw = atob(b64); return Uint8Array.from([...raw].map((c) => c.charCodeAt(0))); }
async function startScanner() {
  const el = $('#qr-reader'); if (!el) return;
  el.innerHTML = '<p class="muted">啟動相機中…</p>';
  const onCode = async (code) => {
    stopScanner();
    try { const v = await api('adminResolveVerification', { code }); renderVerifyResult(v); } catch (err) { toast(err.message); }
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
document.addEventListener('visibilitychange', async () => { if (!document.hidden && state.user) { await bootstrap().catch(() => {}); render(); } });
(async function init() {
  try { state.config = await api('getPublicConfig'); } catch (e) { $('#app').innerHTML = `<div class="main"><div class="card"><h2>無法連線</h2><p class="muted">後端 API 目前無法連線（${esc(e.message)}）。請確認 Worker 已部署且 API 位址正確。</p></div></div>`; return; }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  if (state.token) {
    try { await bootstrap(); navigate('order'); return; } catch { setToken(''); }
  }
  renderLogin();
})();
