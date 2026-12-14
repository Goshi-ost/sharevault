// Sender API. Every route sits behind the Cognito JWT authorizer, so the
// caller's identity (the token's `sub`) is already verified by API Gateway.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { DeleteObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import {
  HttpError, LIMITS, blockedReason, isShareId, json, newShareId, parseBody, wrap,
} from './lib.js';

export function defaultDeps() {
  const s3 = new S3Client({});
  return {
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    s3,
    presignPost: (params) => createPresignedPost(s3, params),
    now: () => Date.now(),
    newShareId,
  };
}

const intIn = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

export function makeHandler(deps) {
  const { ddb, s3, presignPost, now } = deps;
  const env = () => ({
    shares: process.env.SHARES_TABLE,
    log: process.env.LOG_TABLE,
    bucket: process.env.FILES_BUCKET,
  });

  /** Loads a share and makes sure the caller owns it. Someone else's share looks like a missing one. */
  async function ownedShare(id, ownerSub) {
    if (!isShareId(id)) throw new HttpError(404, 'Share not found');
    const { Item } = await ddb.send(new GetCommand({ TableName: env().shares, Key: { shareId: id } }));
    if (!Item || Item.ownerSub !== ownerSub) throw new HttpError(404, 'Share not found');
    return Item;
  }

  function publicView(share, nowSec) {
    return {
      shareId: share.shareId,
      label: share.label,
      size: share.size,
      createdAt: share.createdAt,
      expiresAt: share.expiresAt,
      maxDownloads: share.maxDownloads ?? null,
      downloadCount: share.downloadCount,
      lastDownloadAt: share.lastDownloadAt ?? null,
      state: blockedReason(share, nowSec) ?? 'active',
    };
  }

  // POST /files - reserve a share and return a presigned POST for the encrypted bytes.
  async function createShare(sub, event) {
    const body = parseBody(event);
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, LIMITS.maxLabelChars) : '';
    const { encMeta, size, expiresInHours } = body;
    const maxDownloads = body.maxDownloads ?? null;

    if (typeof encMeta !== 'string' || !encMeta || encMeta.length > LIMITS.maxMetaChars
        || !/^[A-Za-z0-9_-]+$/.test(encMeta)) {
      throw new HttpError(400, 'encMeta must be base64url-encoded encrypted metadata');
    }
    const maxCipherBytes = LIMITS.maxFileBytes() + LIMITS.cipherOverhead;
    if (!intIn(size, LIMITS.cipherOverhead + 1, maxCipherBytes)) {
      throw new HttpError(400, `File must be between 1 byte and ${process.env.MAX_FILE_MB || 100} MB`);
    }
    if (!intIn(expiresInHours, 1, LIMITS.maxExpiryHours)) {
      throw new HttpError(400, `expiresInHours must be a whole number from 1 to ${LIMITS.maxExpiryHours}`);
    }
    if (maxDownloads !== null && !intIn(maxDownloads, 1, LIMITS.maxDownloads)) {
      throw new HttpError(400, `maxDownloads must be empty or 1 to ${LIMITS.maxDownloads}`);
    }

    const nowSec = Math.floor(now() / 1000);
    const shareId = deps.newShareId();
    const s3Key = `files/${shareId}`;
    const item = {
      shareId,
      ownerSub: sub,
      label: label || 'Untitled share',
      encMeta,
      size,
      s3Key,
      status: 'pending',
      createdAt: nowSec,
      expiresAt: nowSec + expiresInHours * 3600,
      downloadCount: 0,
      ...(maxDownloads !== null && { maxDownloads }),
    };
    await ddb.send(new PutCommand({
      TableName: env().shares,
      Item: item,
      ConditionExpression: 'attribute_not_exists(shareId)',
    }));

    const upload = await presignPost({
      Bucket: env().bucket,
      Key: s3Key,
      // The browser can upload exactly the bytes it declared, to exactly this key, for 15 minutes.
      Conditions: [['content-length-range', size, size]],
      Fields: { 'Content-Type': 'application/octet-stream' },
      Expires: LIMITS.uploadUrlSeconds,
    });
    return json(201, { shareId, expiresAt: item.expiresAt, upload: { url: upload.url, fields: upload.fields } });
  }

  // POST /files/{id}/complete - confirm the encrypted upload landed, then switch the link on.
  async function completeShare(sub, id) {
    const share = await ownedShare(id, sub);
    if (share.status !== 'pending') return json(200, { shareId: id, status: share.status });

    let head;
    try {
      head = await s3.send(new HeadObjectCommand({ Bucket: env().bucket, Key: share.s3Key }));
    } catch (err) {
      // Without s3:ListBucket (deliberately not granted), S3 answers 403 rather than 404 for a missing key.
      const status = err?.$metadata?.httpStatusCode;
      if (status === 404 || status === 403 || err?.name === 'NotFound') {
        throw new HttpError(409, 'The encrypted file has not finished uploading');
      }
      throw err;
    }
    if (head.ContentLength !== share.size) throw new HttpError(409, 'Uploaded file size does not match');

    await ddb.send(new UpdateCommand({
      TableName: env().shares,
      Key: { shareId: id },
      UpdateExpression: 'SET #s = :active, activatedAt = :now',
      ConditionExpression: '#s = :pending AND ownerSub = :sub',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':active': 'active', ':pending': 'pending', ':sub': sub, ':now': Math.floor(now() / 1000),
      },
    }));
    return json(200, { shareId: id, status: 'active' });
  }

  // GET /files - the sender's shares, newest first.
  async function listShares(sub) {
    const { Items = [] } = await ddb.send(new QueryCommand({
      TableName: env().shares,
      IndexName: 'byOwner',
      KeyConditionExpression: 'ownerSub = :sub',
      ExpressionAttributeValues: { ':sub': sub },
      ScanIndexForward: false,
      Limit: 100,
    }));
    const nowSec = Math.floor(now() / 1000);
    const shares = Items.filter((s) => s.status !== 'pending').map((s) => publicView(s, nowSec));
    return json(200, { shares });
  }

  // GET /files/{id}/log - every download attempt on one share.
  async function shareLog(sub, id) {
    const share = await ownedShare(id, sub);
    const { Items = [] } = await ddb.send(new QueryCommand({
      TableName: env().log,
      KeyConditionExpression: 'shareId = :id',
      ExpressionAttributeValues: { ':id': id },
      ScanIndexForward: false,
      Limit: 500,
    }));
    const events = Items.map((e) => ({
      at: e.at.split('#')[0],
      ip: e.ip,
      userAgent: e.userAgent,
      outcome: e.outcome,
      downloadNumber: e.downloadNumber ?? null,
    }));
    return json(200, { share: publicView(share, Math.floor(now() / 1000)), events });
  }

  // DELETE /files/{id} - kill the link and delete the stored ciphertext.
  async function revokeShare(sub, id) {
    const share = await ownedShare(id, sub);
    await ddb.send(new UpdateCommand({
      TableName: env().shares,
      Key: { shareId: id },
      UpdateExpression: 'SET #s = :revoked, revokedAt = :now',
      ConditionExpression: 'ownerSub = :sub',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':revoked': 'revoked', ':sub': sub, ':now': Math.floor(now() / 1000) },
    }));
    await s3.send(new DeleteObjectCommand({ Bucket: env().bucket, Key: share.s3Key }));
    return json(200, { shareId: id, status: 'revoked' });
  }

  return wrap(async (event) => {
    const sub = event.requestContext?.authorizer?.jwt?.claims?.sub;
    if (!sub) throw new HttpError(401, 'Sign in required');
    const id = event.pathParameters?.id;

    switch (event.routeKey) {
      case 'POST /files': return createShare(sub, event);
      case 'POST /files/{id}/complete': return completeShare(sub, id);
      case 'GET /files': return listShares(sub);
      case 'GET /files/{id}/log': return shareLog(sub, id);
      case 'DELETE /files/{id}': return revokeShare(sub, id);
      default: throw new HttpError(404, 'Not found');
    }
  });
}

let cached;
export const handler = (event) => (cached ??= makeHandler(defaultDeps()))(event);
