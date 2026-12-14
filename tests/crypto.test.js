// Runs the browser encryption module under Node's Web Crypto implementation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildShareLink, decryptFile, decryptMeta, encryptFile, encryptMeta, exportKey,
  fromBase64Url, generateKey, importKey, parseShareFragment, toBase64Url, CIPHER_OVERHEAD,
} from '../frontend/js/crypto.js';

// getRandomValues fills at most 64 KiB per call.
function bytes(n) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) globalThis.crypto.getRandomValues(out.subarray(i, i + 65536));
  return out;
}

test('file round-trips through encrypt, link and decrypt', async () => {
  const key = await generateKey();
  const original = bytes(200_000);
  const sealed = await encryptFile(key, original);
  assert.equal(sealed.length, original.length + CIPHER_OVERHEAD);
  assert.notDeepEqual(sealed.subarray(12, 44), original.subarray(0, 32));

  const shareId = toBase64Url(bytes(16));
  const link = buildShareLink('https://d111.cloudfront.net', shareId, await exportKey(key));
  const parsed = parseShareFragment(new URL(link).hash);
  assert.equal(parsed.shareId, shareId);

  const recipientKey = await importKey(parsed.keyText);
  const plain = new Uint8Array(await decryptFile(recipientKey, sealed));
  assert.deepEqual(plain, original);
});

test('metadata round-trips and is base64url', async () => {
  const key = await generateKey();
  const meta = { name: 'Smith, J - lab results (2026).pdf', type: 'application/pdf', size: 12345 };
  const enc = await encryptMeta(key, meta);
  assert.match(enc, /^[A-Za-z0-9_-]+$/);
  assert.ok(!enc.includes('Smith'));
  assert.deepEqual(await decryptMeta(await importKey(await exportKey(key)), enc), meta);
});

test('a wrong key or tampered ciphertext is rejected', async () => {
  const key = await generateKey();
  const sealed = await encryptFile(key, bytes(1000));
  const otherKey = await importKey(await exportKey(await generateKey()));
  await assert.rejects(decryptFile(otherKey, sealed));

  const tampered = sealed.slice();
  tampered[500] ^= 1;
  const sameKey = await importKey(await exportKey(key));
  await assert.rejects(decryptFile(sameKey, tampered));
});

test('encrypted metadata cannot be passed off as the file (purpose binding)', async () => {
  const key = await generateKey();
  const enc = await encryptMeta(key, { name: 'a.txt', type: 'text/plain', size: 1 });
  await assert.rejects(decryptFile(key, fromBase64Url(enc)));
});

test('the same file encrypts differently each time (fresh IV)', async () => {
  const key = await generateKey();
  const data = bytes(64);
  const a = await encryptFile(key, data);
  const b = await encryptFile(key, data);
  assert.notDeepEqual(a, b);
});

test('share fragments are parsed strictly', () => {
  const id = 'A'.repeat(22);
  const k = 'B'.repeat(43);
  assert.deepEqual(parseShareFragment(`#${id}.${k}`), { shareId: id, keyText: k });
  assert.equal(parseShareFragment(''), null);
  assert.equal(parseShareFragment(`#${id}`), null);
  assert.equal(parseShareFragment(`#${id}.${k.slice(1)}`), null);
  assert.equal(parseShareFragment(`#${id}.${k}<script>`), null);
});

test('base64url handles all byte values and large inputs', () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  assert.deepEqual(fromBase64Url(toBase64Url(all)), all);
  const big = bytes(100_000);
  assert.deepEqual(fromBase64Url(toBase64Url(big)), big);
  assert.throws(() => fromBase64Url('not+valid/'));
});

test('importKey rejects keys of the wrong length', async () => {
  await assert.rejects(importKey(toBase64Url(bytes(16))));
});
