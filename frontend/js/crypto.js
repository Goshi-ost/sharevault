// Browser-side encryption. AES-256-GCM via the Web Crypto API.
//
// Each share gets its own random key. The key is put in the share link's
// #fragment, which browsers never send to any server, so ShareVault only ever
// stores and serves ciphertext. Format of each sealed blob: 12-byte IV || ciphertext+tag.
// Additional authenticated data ties a blob to its purpose so the encrypted file
// and the encrypted file name cannot be swapped for each other.

const subtle = globalThis.crypto.subtle;
const IV_BYTES = 12;
const AAD_FILE = new TextEncoder().encode('sharevault/v1/file');
const AAD_META = new TextEncoder().encode('sharevault/v1/meta');
export const CIPHER_OVERHEAD = IV_BYTES + 16;

export function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str) {
  if (!/^[A-Za-z0-9_-]*$/.test(str)) throw new Error('Invalid base64url');
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export async function generateKey() {
  return subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export async function exportKey(key) {
  return toBase64Url(new Uint8Array(await subtle.exportKey('raw', key)));
}

export async function importKey(encoded) {
  const raw = fromBase64Url(encoded);
  if (raw.length !== 32) throw new Error('Invalid key');
  return subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']);
}

async function seal(key, plaintext, aad) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plaintext));
  const out = new Uint8Array(IV_BYTES + ct.length);
  out.set(iv, 0);
  out.set(ct, IV_BYTES);
  return out;
}

async function open(key, sealed, aad) {
  const bytes = sealed instanceof Uint8Array ? sealed : new Uint8Array(sealed);
  if (bytes.length < CIPHER_OVERHEAD) throw new Error('Ciphertext too short');
  const iv = bytes.subarray(0, IV_BYTES);
  return subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, bytes.subarray(IV_BYTES));
}

/** @returns {Promise<Uint8Array>} the encrypted file */
export const encryptFile = (key, arrayBuffer) => seal(key, arrayBuffer, AAD_FILE);

/** @returns {Promise<ArrayBuffer>} the original file; throws if the key is wrong or data was altered */
export const decryptFile = (key, sealed) => open(key, sealed, AAD_FILE);

/** File name, type and size, encrypted so the server never sees them. */
export async function encryptMeta(key, meta) {
  const sealed = await seal(key, new TextEncoder().encode(JSON.stringify(meta)), AAD_META);
  return toBase64Url(sealed);
}

export async function decryptMeta(key, encoded) {
  const plain = await open(key, fromBase64Url(encoded), AAD_META);
  return JSON.parse(new TextDecoder().decode(plain));
}

/** Link format: https://<site>/download.html#<shareId>.<key> */
export function buildShareLink(origin, shareId, keyText) {
  return `${origin}/download.html#${shareId}.${keyText}`;
}

export function parseShareFragment(hash) {
  const m = /^#?([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(hash || '');
  return m ? { shareId: m[1], keyText: m[2] } : null;
}
