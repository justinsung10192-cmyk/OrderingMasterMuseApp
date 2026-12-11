// Web Push 發送（Workers WebCrypto 實作，不依賴 web-push 套件）。
// 加密依 RFC 8291（aes128gcm / RFC 8188）：body = salt(16) + record size(4, BE)
// + keyid 長度(1) + 臨時公鑰(65) + 密文；IKM 以 "WebPush: info\0" + ua 公鑰 +
// as 公鑰 為 HKDF info 混合 auth secret。已用 RFC 8291 附錄 A 測試向量驗證
// （scripts/test-push.mjs，byte-exact）。
// VAPID 金鑰格式：公鑰 = base64url 的 65 位元組未壓縮 P-256 公鑰點，
// 私鑰 = base64url 的 32 位元組原始私鑰 d，設為 Workers Secrets
// （VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY，選用 VAPID_SUBJECT）。
// 未設定時所有發送直接回傳 not-configured，前端據此隱藏推播開關，
// 絕不假裝發送成功。iOS 需 PWA 加入主畫面且 iOS 16.4+ 才收得到，與舊系統相同限制。
import { qAll } from './db.js';

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => { const t = String(s || '').replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4)); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((sum, a) => sum + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
const RECORD_SIZE = 4096;
// 單一 record 上限：header 86 + 明文 + delimiter 1 + GCM tag 16 <= 4096
const MAX_PLAINTEXT = RECORD_SIZE - 86 - 1 - 16;

export function pushConfigured(env) { return Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY); }

async function importVapidKeys(env) {
  const pub = unb64url(env.VAPID_PUBLIC_KEY);
  const priv = unb64url(env.VAPID_PRIVATE_KEY);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC_KEY 格式錯誤（需 65 位元組未壓縮公鑰點）');
  if (priv.length !== 32) throw new Error('VAPID_PRIVATE_KEY 格式錯誤（需 32 位元組原始私鑰）');
  // 私鑰以 JWK 匯入：x/y 由公鑰取得，d 為私鑰
  const x = pub.slice(1, 33), y = pub.slice(33, 65);
  const jwk = { kty: 'EC', crv: 'P-256', x: b64url(x), y: b64url(y), d: b64url(priv), ext: true };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return { key, pub };
}
async function vapidJwt(env, audience) {
  const { key } = await importVapidKeys(env);
  const header = { typ: 'JWT', alg: 'ES256' };
  const now = Math.floor(Date.now() / 1000);
  const payload = { aud: audience, exp: now + 12 * 3600, sub: env.VAPID_SUBJECT || 'mailto:justinsung1019.2@gmail.com' };
  const enc = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const data = `${enc(header)}.${enc(payload)}`;
  // WebCrypto ECDSA 簽章回傳 raw r||s（64 位元組），正是 JWT ES256 需要的格式
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(data)));
  if (sig.length !== 64) throw new Error('VAPID 簽章長度異常');
  return `${data}.${b64url(sig)}`;
}
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8);
  return new Uint8Array(bits);
}
// opts 僅供測試注入固定 salt 與臨時金鑰（RFC 8291 附錄 A 向量）；正式發送不傳。
async function encryptPayload(sub, plaintext, opts = {}) {
  const keys = JSON.parse(sub.keys_json || '{}');
  let uaPub = unb64url(keys.p256dh || '');
  if (uaPub.length === 64) uaPub = concat(new Uint8Array([4]), uaPub); // 少數實作省略 0x04 前綴
  if (uaPub.length !== 65 || uaPub[0] !== 4) throw new Error('訂閱 p256dh 格式錯誤');
  const auth = unb64url(keys.auth || '');
  if (auth.length !== 16) throw new Error('訂閱 auth 格式錯誤');
  const ptBytes = new TextEncoder().encode(plaintext);
  if (ptBytes.length > MAX_PLAINTEXT) throw new Error('推播內容過長');
  const salt = opts.salt || crypto.getRandomValues(new Uint8Array(16));
  let localPrivate, localPubRaw;
  if (opts.ephemeral) {
    localPubRaw = opts.ephemeral.publicRaw;
    const jwk = { kty: 'EC', crv: 'P-256', x: b64url(localPubRaw.slice(1, 33)), y: b64url(localPubRaw.slice(33, 65)), d: b64url(opts.ephemeral.privateD), ext: true };
    localPrivate = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  } else {
    const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    localPrivate = local.privateKey;
    localPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  }
  const remote = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: remote }, localPrivate, 256));
  // RFC 8291 §3.3：IKM = HKDF(auth secret, ECDH secret, "WebPush: info\0" + ua 公鑰 + as 公鑰)
  const keyInfo = concat(new TextEncoder().encode('WebPush: info\0'), uaPub, localPubRaw);
  const ikm = await hkdf(auth, shared, keyInfo, 32);
  // RFC 8188：CEK / nonce 以 salt 為 HKDF salt、IKM 為輸入
  const cek = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: nonce\0'), 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const record = concat(ptBytes, new Uint8Array([2])); // 0x02 = 最後一筆 record 的 padding delimiter
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, record));
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, RECORD_SIZE, false);
  const body = concat(salt, rs, new Uint8Array([localPubRaw.length]), localPubRaw, ct);
  return { body };
}

export async function sendPushToSubscription(env, sub, payload) {
  if (!pushConfigured(env)) return { sent: false, reason: 'not_configured' };
  try {
    const url = new URL(sub.endpoint);
    const jwt = await vapidJwt(env, `${url.protocol}//${url.host}`);
    const { body } = await encryptPayload(sub, JSON.stringify(payload));
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'aes128gcm',
        Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
        TTL: '3600',
      },
      body,
    });
    if (res.status === 404 || res.status === 410) return { sent: false, reason: 'gone', delete: true };
    return { sent: res.ok, status: res.status };
  } catch (e) {
    return { sent: false, reason: String(e?.message || e) };
  }
}
export async function sendPushToUser(db, env, userId, payload) {
  if (!pushConfigured(env)) return { sent: 0, attempted: 0 };
  const subs = await qAll(db, 'SELECT * FROM push_subscriptions WHERE user_id = ?', [userId]);
  let sent = 0;
  for (const s of subs) {
    const r = await sendPushToSubscription(env, s, payload);
    if (r.sent) sent++;
    if (r.delete) await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').bind(s.id).run();
  }
  return { sent, attempted: subs.length };
}
export async function sendPushToClass(db, env, classId, payload) {
  if (!pushConfigured(env)) return { sent: 0, attempted: 0 };
  const users = await qAll(db, 'SELECT id FROM users WHERE class_id = ? AND is_disabled = 0', [classId]);
  let sent = 0, attempted = 0;
  for (const u of users) { const r = await sendPushToUser(db, env, u.id, payload); sent += r.sent; attempted += r.attempted; }
  return { sent, attempted };
}

// 僅供 scripts/test-push.mjs 驗證（RFC 8291 附錄 A 向量與 JWT）
export const __test = { encryptPayload, vapidJwt, b64url, unb64url };
