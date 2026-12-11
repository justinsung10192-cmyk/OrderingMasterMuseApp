// Web Push 加密與 VAPID JWT 測試。
// 1) RFC 8291 附錄 A / §5 測試向量：固定 salt 與臨時金鑰，body 必須 byte-exact。
// 2) 以 UA 私鑰依 RFC 8291 解密 roundtrip（含 p256dh 省略 0x04 前綴的變體）。
// 3) VAPID JWT：ES256 raw 簽章可被公鑰驗證，sub 預設值與 env 覆寫正確。
// 用法：node scripts/test-push.mjs
import { __test } from '../worker/src/push.js';

const { encryptPayload, vapidJwt, b64url, unb64url } = __test;
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  PASS ${name}`); } else { fail++; console.log(`  FAIL ${name} ${extra}`); } };

// RFC 8291 附錄 A 向量
const V = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  expectedBody: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};
const sub = { endpoint: 'https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV', keys_json: JSON.stringify({ p256dh: V.uaPublic, auth: V.auth }) };
const { body } = await encryptPayload(sub, V.plaintext, {
  salt: unb64url(V.salt),
  ephemeral: { privateD: unb64url(V.asPrivate), publicRaw: unb64url(V.asPublic) },
});
check('RFC 8291 §5 body byte-exact', b64url(body) === V.expectedBody, `\n    got      ${b64url(body)}\n    expected ${V.expectedBody}`);
check('body 長度 144（86 header + 41 明文 + 1 delimiter + 16 tag）', body.length === 144, `got ${body.length}`);

// UA 端解密（依 RFC 8291 從接收端實作，不共用加密程式碼路徑）
async function decrypt(bodyBytes, uaPrivateD, uaPublicRaw, auth) {
  const salt = bodyBytes.slice(0, 16);
  const rs = new DataView(bodyBytes.buffer, bodyBytes.byteOffset + 16, 4).getUint32(0, false);
  const idLen = bodyBytes[20];
  const asPub = bodyBytes.slice(21, 21 + idLen);
  const ct = bodyBytes.slice(21 + idLen);
  const jwk = { kty: 'EC', crv: 'P-256', x: b64url(uaPublicRaw.slice(1, 33)), y: b64url(uaPublicRaw.slice(33, 65)), d: b64url(uaPrivateD), ext: true };
  const uaPriv = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const asKey = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, uaPriv, 256));
  const hkdf = async (s, ikm, info, len) => new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: s, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), len * 8));
  const concat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
  const ikm = await hkdf(auth, shared, concat(new TextEncoder().encode('WebPush: info\0'), uaPublicRaw, asPub), 32);
  const cek = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ct));
  return { rs, delimiter: pt[pt.length - 1], text: new TextDecoder().decode(pt.slice(0, -1)) };
}
const dec = await decrypt(body, unb64url(V.uaPrivate), unb64url(V.uaPublic), unb64url(V.auth));
check('UA 解密還原明文', dec.text === V.plaintext, dec.text);
check('record size = 4096、delimiter = 0x02', dec.rs === 4096 && dec.delimiter === 2);

// 隨機臨時金鑰 roundtrip + p256dh 64 位元組變體
const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey));
const uaJwk = await crypto.subtle.exportKey('jwk', ua.privateKey);
const auth2 = crypto.getRandomValues(new Uint8Array(16));
for (const [name, p256dh] of [['65 位元組 p256dh', b64url(uaPubRaw)], ['64 位元組 p256dh（無 0x04）', b64url(uaPubRaw.slice(1))]]) {
  const s2 = { keys_json: JSON.stringify({ p256dh, auth: b64url(auth2) }) };
  const { body: b2 } = await encryptPayload(s2, JSON.stringify({ title: '訂餐開始囉！', body: '測試', url: '/' }));
  const d2 = await decrypt(b2, unb64url(uaJwk.d), uaPubRaw, auth2);
  check(`隨機金鑰 roundtrip（${name}）`, JSON.parse(d2.text).title === '訂餐開始囉！');
}

// VAPID JWT：產生金鑰對、簽章、驗證
const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const vPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', vapid.publicKey));
const vJwk = await crypto.subtle.exportKey('jwk', vapid.privateKey);
const env = { VAPID_PUBLIC_KEY: b64url(vPubRaw), VAPID_PRIVATE_KEY: vJwk.d };
for (const [name, e, expectSub] of [
  ['sub 預設值', env, 'mailto:justinsung1019.2@gmail.com'],
  ['sub 由 env.VAPID_SUBJECT 覆寫', { ...env, VAPID_SUBJECT: 'mailto:admin@school.example' }, 'mailto:admin@school.example'],
]) {
  const jwt = await vapidJwt(e, 'https://fcm.googleapis.com');
  const [h, p, s] = jwt.split('.');
  const header = JSON.parse(new TextDecoder().decode(unb64url(h)));
  const payload = JSON.parse(new TextDecoder().decode(unb64url(p)));
  const sig = unb64url(s);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, vapid.publicKey, sig, new TextEncoder().encode(`${h}.${p}`));
  check(`JWT ${name}`, header.alg === 'ES256' && payload.aud === 'https://fcm.googleapis.com' && payload.sub === expectSub && sig.length === 64 && ok,
    JSON.stringify({ header, payload, sigLen: sig.length, ok }));
}

console.log(`\ntest-push: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
