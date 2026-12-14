// Public share-link API: no sign-in, the unguessable share ID is the capability.
// The decryption key never reaches this code - it stays in the link's #fragment.
import { randomBytes } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  BLOCKED_MESSAGES, HttpError, LIMITS, blockedReason, isShareId, json, wrap,
} from './lib.js';

export function defaultDeps() {
  const s3 = new S3Client({});
  return {
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    presignGet: (params) => getSignedUrl(s3, new GetObjectCommand(params), {
      expiresIn: LIMITS.downloadUrlSeconds,
    }),
    now: () => Date.now(),
  };
}

function blocked(reason) {
  const status = reason === 'not_found' ? 404 : 410;
  return new HttpError(status, BLOCKED_MESSAGES[reason], { reason });
}

export function makeHandler(deps) {
  const { ddb, presignGet, now } = deps;
  const tables = () => ({ shares: process.env.SHARES_TABLE, log: process.env.LOG_TABLE });

  const getShare = async (id) => (await ddb.send(new GetCommand({
    TableName: tables().shares, Key: { shareId: id },
  }))).Item;

  async function writeLog(id, event, nowMs, outcome, downloadNumber) {
    const http = event.requestContext?.http ?? {};
    await ddb.send(new PutCommand({
      TableName: tables().log,
      Item: {
        shareId: id,
        at: `${new Date(nowMs).toISOString()}#${randomBytes(4).toString('hex')}`,
        ip: http.sourceIp ?? 'unknown',
        userAgent: String(http.userAgent ?? '').slice(0, 300),
        outcome,
        ...(downloadNumber && { downloadNumber }),
      },
    }));
  }

  // GET /share/{id} - what the recipient sees before downloading. Does not count as a download.
  async function info(id) {
    const share = await getShare(id);
    const reason = blockedReason(share, Math.floor(now() / 1000));
    if (reason) throw blocked(reason);
    return json(200, {
      encMeta: share.encMeta,
      size: share.size,
      expiresAt: share.expiresAt,
      downloadsRemaining: share.maxDownloads == null ? null : share.maxDownloads - share.downloadCount,
    });
  }

  // POST /share/{id}/download - validate, count, log, then release a 60-second S3 URL.
  async function download(id, event) {
    const nowMs = now();
    const nowSec = Math.floor(nowMs / 1000);
    let share;
    try {
      // One atomic conditional write: two recipients racing for the last
      // download of a "1 download" link cannot both win.
      ({ Attributes: share } = await ddb.send(new UpdateCommand({
        TableName: tables().shares,
        Key: { shareId: id },
        UpdateExpression: 'SET downloadCount = downloadCount + :one, lastDownloadAt = :now',
        ConditionExpression: '#s = :active AND expiresAt > :now'
          + ' AND (attribute_not_exists(maxDownloads) OR downloadCount < maxDownloads)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':one': 1, ':active': 'active', ':now': nowSec },
        ReturnValues: 'ALL_NEW',
      })));
    } catch (err) {
      if (err?.name !== 'ConditionalCheckFailedException') throw err;
      const current = await getShare(id);
      const reason = blockedReason(current, nowSec) ?? 'not_found';
      // Refused attempts on real links are audited too, so senders see late or repeated tries.
      if (reason !== 'not_found') await writeLog(id, event, nowMs, `denied:${reason}`);
      throw blocked(reason);
    }

    const url = await presignGet({ Bucket: process.env.FILES_BUCKET, Key: share.s3Key });
    // The log entry is written before the URL leaves Lambda: no logged entry, no download.
    await writeLog(id, event, nowMs, 'downloaded', share.downloadCount);
    return json(200, {
      url,
      expiresIn: LIMITS.downloadUrlSeconds,
      downloadsRemaining: share.maxDownloads == null ? null : share.maxDownloads - share.downloadCount,
    });
  }

  return wrap(async (event) => {
    const id = event.pathParameters?.id;
    if (!isShareId(id)) throw blocked('not_found');
    switch (event.routeKey) {
      case 'GET /share/{id}': return info(id);
      case 'POST /share/{id}/download': return download(id, event);
      default: throw new HttpError(404, 'Not found');
    }
  });
}

let cached;
export const handler = (event) => (cached ??= makeHandler(defaultDeps()))(event);
