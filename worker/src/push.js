// Web Push 發送（Workers WebCrypto 實作，不依賴 web-push 套件）。
// 限制（誠實說明）：VAPID 金鑰仍需事先產生並設為 Workers Secrets（VAPID_PUBLIC_KEY /
// VAPID_PRIVATE_KEY，base64url 的 P-256 私鑰）；未設定時所有發送直接回傳 not-configured，
// 前端據此隱藏推播開關，絕不假裝發送成功。iOS 需 PWA 加入主畫面且 iOS 16.4+ 才收得到，
// 與舊系統相同限制。
import { qAll } from './db.js';

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => { const t = s.replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4)); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };

export function pushConfigured(env) { return Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY); }

async function importVapidKeys(env) {
  const pub = unb64url(env.VAPID_PUBLIC_KEY);
  const priv = unb64url(env.VAPID_PRIVATE_KEY);
  // 私鑰以 JWK 匯入：x/y 由公鑰取得，d 為私鑰
  const x = pub.slice(1, 33), y = pub.slice(33, 65);
  const jwk = { kty: 'EC', crv: 'P-256', x: b64url(x), y: b64url(y), d: b64url(priv), ext: true };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return { key, pub };
}
async function vapidJwt(env, audience) {
  const { key, pub } = await importVapidKeys(env);
  const header = { typ: 'JWT', alg: 'ES256' };
  const now = Math.floor(Date.now() / 1000);
  const payload = { aud: audience, exp: now + 12 * 3600, sub: 'mailto:admin@example.invalid' };
  const enc = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const data = `${enc(header)}.${enc(payload)}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(data));
  // JWT 需 raw r||s 簽章：WebCrypto 回傳 DER，轉 raw
  const der = new Uint8Array(sig);
  // DER: 30 <len> 02 <lenR> <r> 02 <lenS> <s>
  const lenR = der[3]; const r = der.slice(4, 4 + lenR);
  const sOff = 4 + lenR; // 位置應為 0x02
  const lenS = der[sOff + 1]; const s = der.slice(sOff + 2, sOff + 2 + lenS);
  const pad = (a) => { const b = a.length > 32 ? a.slice(a.length - 32) : a; const out = new Uint8Array(32); out.set(b, 32 - b.length); return out; };
  return `${data}.${b64url(concat(pad(r), pad(s)))}`;
}
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8);
  return new Uint8Array(bits);
}
async function encryptPayload(sub, plaintext, env) {
  const { pub: serverPub } = await importVapidKeys(env);
  const keys = JSON.parse(sub.keys_json || '{}');
  const p256dh = unb64url(keys.p256dh || '');
  const auth = unb64url(keys.auth || '');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const localPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const remote = await crypto.subtle.importKey('raw', concat(new Uint8Array([4]), p256dh), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: remote }, local.privateKey, 256));
  const prk = await hkdf(auth, shared, new TextEncoder().encode('Content-Encoding: auth\0'), 32);
  const ctx = concat(new TextEncoder().encode('P-256\0'), new Uint8Array([0, p256dh.length]), p256dh, new Uint8Array([0, localPubRaw.length - 1]), localPubRaw.slice(1));
  const cekInfo = concat(new TextEncoder().encode('Content-Encoding: aes128gcm\0'), ctx);
  const cek = await hkdf(salt, prk, cekInfo, 16);
  const nonceInfo = concat(new TextEncoder().encode('Content-Encoding: nonce\0'), ctx);
  const nonce = await hkdf(salt, prk, nonceInfo, 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const pt = concat(new TextEncoder().encode(plaintext), new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, pt));
  return { body: ct, salt, localPub: localPubRaw };
}

export async function sendPushToSubscription(env, sub, payload) {
  if (!pushConfigured(env)) return { sent: false, reason: 'not_configured' };
  try {
    const url = new URL(sub.endpoint);
    const jwt = await vapidJwt(env, `${url.protocol}//${url.host}`);
    const { body, salt, localPub } = await encryptPayload(sub, JSON.stringify(payload), env);
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'aes128gcm',
        Encryption: `salt=${b64url(salt)}`,
        'Crypto-Key': `dh=${b64url(localPub)};p256ecdsa=${env.VAPID_PUBLIC_KEY}`,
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
