// Used by both the local packer and the static browser entry point.
// A link is 32 secret bytes, followed by an unsigned Unix time (big-endian).
// Time is a UI policy only. It is intentionally not an authentication claim.
const utf8 = new TextEncoder();
const saltSize = 16;
const ivSize = 12;

export function encodeToken(secret, expiry) {
  if (secret.length !== 32 || !Number.isInteger(expiry) || expiry < 0 || expiry > 0xffffffff) {
    throw new RangeError('链接参数超出范围');
  }
  const bytes = new Uint8Array(36);
  bytes.set(secret);
  new DataView(bytes.buffer).setUint32(32, expiry);
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_');
}

export function decodeToken(token) {
  if (!/^[A-Za-z0-9_-]{48}$/.test(token)) throw new Error('链接无效');
  const raw = atob(token.replaceAll('-', '+').replaceAll('_', '/'));
  const bytes = Uint8Array.from(raw, ch => ch.charCodeAt(0));
  return {secret: bytes.slice(0, 32), expiry: new DataView(bytes.buffer).getUint32(32)};
}

// HTTP dates are in seconds. A cached response may also carry a CDN Age.
export function remainingMs(expiry, headers) {
  const date = Date.parse(headers.get('Date'));
  const age = Number(headers.get('Age') || 0);
  if (!Number.isFinite(date) || !Number.isFinite(age) || age < 0) throw new Error('无法核对时间');
  return expiry * 1000 - date - age * 1000;
}

// The long-lived private link derives a different AES key for each build.
// A visitor only receives the derived key for one build.
export async function editionKey(owner, salt) {
  if (owner.length !== 32 || salt.length !== saltSize) throw new Error('密钥格式错误');
  const key = await crypto.subtle.importKey('raw', owner, 'HKDF', false, ['deriveBits']);
  const params = {name: 'HKDF', hash: 'SHA-256', salt, info: utf8.encode('slides/edition/v1')};
  return new Uint8Array(await crypto.subtle.deriveBits(params, key, 256));
}

export function aesKey(bytes) {
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// File layout: edition salt | fresh IV | ciphertext including the GCM tag.
// Bind the file name and salt to prevent mixing assets from different builds.
function params(header, name) {
  const additionalData = new Uint8Array([...header.subarray(0, saltSize), ...utf8.encode('slides/v1/' + name)]);
  return {name: 'AES-GCM', iv: header.subarray(saltSize, saltSize + ivSize), additionalData};
}

export async function seal(key, salt, name, data) {
  const header = new Uint8Array(saltSize + ivSize);
  header.set(salt);
  crypto.getRandomValues(header.subarray(saltSize));
  const body = await crypto.subtle.encrypt(params(header, name), key, data);
  const bytes = new Uint8Array(header.length + body.byteLength);
  bytes.set(header);
  bytes.set(new Uint8Array(body), header.length);
  return bytes;
}

export function unseal(key, name, bytes) {
  return crypto.subtle.decrypt(params(bytes, name), key, bytes.subarray(saltSize + ivSize));
}

export async function unlock(token, bytes) {
  const {secret, expiry} = token;
  const raw = expiry ? secret : await editionKey(secret, bytes.subarray(0, saltSize));
  const key = await aesKey(raw);
  const body = await unseal(key, 'deck.enc', bytes);
  return {key, body};
}
