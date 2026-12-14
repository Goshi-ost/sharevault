import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  clock, fakeDdb, fakeS3, fakeShareId, parse, senderEvent, shareEvent,
} from './fakes.js';
import { makeHandler as makeSender } from '../src/sender.js';
import { makeHandler as makeShare } from '../src/share.js';

const ALICE = 'user-alice';
const MALLORY = 'user-mallory';
const HOUR = 3600 * 1000;

let ddb; let s3; let time; let sender; let share; let presigned;

beforeEach(() => {
  ddb = fakeDdb();
  s3 = fakeS3();
  time = clock();
  presigned = [];
  sender = makeSender({
    ddb, s3, now: time.now, newShareId: fakeShareId,
    presignPost: async (p) => { presigned.push(p); return { url: 'https://files-bucket.s3.amazonaws.com/', fields: { key: p.Key } }; },
  });
  share = makeShare({
    ddb, now: time.now,
    presignGet: async (p) => `https://files-bucket.s3.amazonaws.com/${p.Key}?X-Amz-Expires=60`,
  });
});

const validBody = (overrides = {}) => ({
  label: 'Lease for unit 4B', encMeta: 'abc_DEF-123', size: 1000, expiresInHours: 24, maxDownloads: 2, ...overrides,
});

/** Create, "upload" and activate a share the way the browser does. */
async function activeShare(body = validBody(), owner = ALICE) {
  const created = parse(await sender(senderEvent(owner, 'POST /files', { body })));
  assert.equal(created.status, 201);
  s3.objects.set(`files/${created.body.shareId}`, body.size);
  const done = parse(await sender(senderEvent(owner, 'POST /files/{id}/complete', { id: created.body.shareId })));
  assert.equal(done.status, 200);
  return created.body.shareId;
}

const logFor = (id) => [...ddb.tables.log.values()].filter((e) => e.shareId === id);

describe('sender API', () => {
  test('requires a signed-in user', async () => {
    const res = parse(await sender(senderEvent(null, 'GET /files')));
    assert.equal(res.status, 401);
  });

  test('rejects invalid share settings', async () => {
    const bad = [
      { encMeta: '' },
      { encMeta: 'has spaces' },
      { size: 0 },
      { size: 2 * 1024 * 1024 }, // MAX_FILE_MB is 1 in tests
      { size: 10.5 },
      { expiresInHours: 0 },
      { expiresInHours: 721 },
      { maxDownloads: 0 },
      { maxDownloads: 101 },
    ];
    for (const override of bad) {
      const res = parse(await sender(senderEvent(ALICE, 'POST /files', { body: validBody(override) })));
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(override)}`);
    }
    const notJson = await sender({ ...senderEvent(ALICE, 'POST /files'), body: '{nope' });
    assert.equal(notJson.statusCode, 400);
  });

  test('create reserves a pending share and a size-locked upload', async () => {
    const res = parse(await sender(senderEvent(ALICE, 'POST /files', { body: validBody() })));
    assert.equal(res.status, 201);
    const item = ddb.tables.shares.get(res.body.shareId);
    assert.equal(item.status, 'pending');
    assert.equal(item.ownerSub, ALICE);
    assert.equal(item.expiresAt, Math.floor(time.now() / 1000) + 24 * 3600);
    assert.deepEqual(presigned[0].Conditions, [['content-length-range', 1000, 1000]]);
    assert.equal(presigned[0].Key, `files/${res.body.shareId}`);
  });

  test('complete only activates once the exact upload exists', async () => {
    const { body } = parse(await sender(senderEvent(ALICE, 'POST /files', { body: validBody() })));
    const ev = senderEvent(ALICE, 'POST /files/{id}/complete', { id: body.shareId });

    assert.equal(parse(await sender(ev)).status, 409);
    s3.objects.set(`files/${body.shareId}`, 999);
    assert.equal(parse(await sender(ev)).status, 409);
    s3.objects.set(`files/${body.shareId}`, 1000);
    assert.equal(parse(await sender(ev)).status, 200);
    assert.equal(ddb.tables.shares.get(body.shareId).status, 'active');
  });

  test("another user cannot see, complete, read the log of, or revoke someone's share", async () => {
    const id = await activeShare();
    for (const [route, extra] of [['POST /files/{id}/complete'], ['GET /files/{id}/log'], ['DELETE /files/{id}']]) {
      const res = parse(await sender(senderEvent(MALLORY, route, { id, ...extra })));
      assert.equal(res.status, 404, route);
    }
    const list = parse(await sender(senderEvent(MALLORY, 'GET /files')));
    assert.deepEqual(list.body.shares, []);
    assert.equal(ddb.tables.shares.get(id).status, 'active');
  });

  test('list shows active shares newest first and hides unfinished uploads', async () => {
    const first = await activeShare(validBody({ label: 'first' }));
    time.advance(1000);
    await sender(senderEvent(ALICE, 'POST /files', { body: validBody({ label: 'never uploaded' }) }));
    time.advance(1000);
    const second = await activeShare(validBody({ label: 'second' }));

    const { body } = parse(await sender(senderEvent(ALICE, 'GET /files')));
    assert.deepEqual(body.shares.map((s) => s.shareId), [second, first]);
    assert.equal(body.shares[0].state, 'active');
    assert.equal(body.shares[0].encMeta, undefined, 'list never returns encrypted metadata');
  });

  test('revoke disables the link and deletes the stored file', async () => {
    const id = await activeShare();
    const res = parse(await sender(senderEvent(ALICE, 'DELETE /files/{id}', { id })));
    assert.equal(res.status, 200);
    assert.equal(ddb.tables.shares.get(id).status, 'revoked');
    assert.equal(s3.objects.has(`files/${id}`), false);

    const dl = parse(await share(shareEvent('POST /share/{id}/download', id)));
    assert.equal(dl.status, 410);
    assert.equal(dl.body.reason, 'revoked');
  });
});

describe('share-link API', () => {
  test('malformed or unknown IDs are 404', async () => {
    assert.equal(parse(await share(shareEvent('GET /share/{id}', '../../etc'))).status, 404);
    assert.equal(parse(await share(shareEvent('GET /share/{id}', 'x'.repeat(22)))).status, 404);
    assert.equal(parse(await share(shareEvent('POST /share/{id}/download', 'x'.repeat(22)))).status, 404);
    assert.equal(ddb.tables.shares.size, 0, 'a failed download must not create a share record');
  });

  test('a share whose upload never finished is not downloadable', async () => {
    const { body } = parse(await sender(senderEvent(ALICE, 'POST /files', { body: validBody() })));
    const res = parse(await share(shareEvent('POST /share/{id}/download', body.shareId)));
    assert.equal(res.status, 404);
    assert.equal(logFor(body.shareId).length, 0);
  });

  test('info does not count as a download', async () => {
    const id = await activeShare();
    const res = parse(await share(shareEvent('GET /share/{id}', id)));
    assert.equal(res.status, 200);
    assert.equal(res.body.encMeta, 'abc_DEF-123');
    assert.equal(res.body.downloadsRemaining, 2);
    assert.equal(ddb.tables.shares.get(id).downloadCount, 0);
  });

  test('download limit is enforced and every attempt is logged with IP', async () => {
    const id = await activeShare(validBody({ maxDownloads: 2 }));

    const one = parse(await share(shareEvent('POST /share/{id}/download', id, '198.51.100.1')));
    assert.equal(one.status, 200);
    assert.match(one.body.url, /files\/share/);
    assert.equal(one.body.downloadsRemaining, 1);

    const two = parse(await share(shareEvent('POST /share/{id}/download', id, '198.51.100.2')));
    assert.equal(two.body.downloadsRemaining, 0);

    const three = parse(await share(shareEvent('POST /share/{id}/download', id, '198.51.100.3')));
    assert.equal(three.status, 410);
    assert.equal(three.body.reason, 'limit_reached');

    const log = parse(await sender(senderEvent(ALICE, 'GET /files/{id}/log', { id })));
    assert.equal(log.status, 200);
    const byIp = Object.fromEntries(log.body.events.map((e) => [e.ip, e]));
    assert.equal(byIp['198.51.100.1'].outcome, 'downloaded');
    assert.equal(byIp['198.51.100.1'].downloadNumber, 1);
    assert.equal(byIp['198.51.100.2'].downloadNumber, 2);
    assert.equal(byIp['198.51.100.3'].outcome, 'denied:limit_reached');
    assert.equal(log.body.share.state, 'limit_reached');
    assert.equal(log.body.share.downloadCount, 2);
  });

  test('time expiry is enforced', async () => {
    const id = await activeShare(validBody({ expiresInHours: 1, maxDownloads: null }));
    assert.equal(parse(await share(shareEvent('POST /share/{id}/download', id))).status, 200);
    time.advance(HOUR);
    const late = parse(await share(shareEvent('POST /share/{id}/download', id)));
    assert.equal(late.status, 410);
    assert.equal(late.body.reason, 'expired');
    assert.equal(parse(await share(shareEvent('GET /share/{id}', id))).body.reason, 'expired');
    assert.deepEqual(logFor(id).map((e) => e.outcome).sort(), ['denied:expired', 'downloaded']);
  });

  test('unlimited shares keep working until they expire', async () => {
    const id = await activeShare(validBody({ maxDownloads: null }));
    for (let i = 0; i < 5; i += 1) {
      const res = parse(await share(shareEvent('POST /share/{id}/download', id)));
      assert.equal(res.status, 200);
      assert.equal(res.body.downloadsRemaining, null);
    }
  });

  test('no download URL is released if the audit log cannot be written', async () => {
    const id = await activeShare();
    ddb.failNextLogWrite = true;
    const res = parse(await share(shareEvent('POST /share/{id}/download', id)));
    assert.equal(res.status, 500);
    assert.equal(res.body.url, undefined);
  });
});
