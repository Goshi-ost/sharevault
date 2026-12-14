import { randomBytes } from 'node:crypto';

export const LIMITS = {
  maxFileBytes: () => Number(process.env.MAX_FILE_MB || 100) * 1024 * 1024,
  // AES-GCM adds a 12-byte IV and a 16-byte tag to each encrypted file.
  cipherOverhead: 28,
  maxExpiryHours: 24 * 30,
  maxDownloads: 100,
  maxMetaChars: 4096,
  maxLabelChars: 120,
  uploadUrlSeconds: 15 * 60,
  downloadUrlSeconds: 60,
};

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  };
}

/** 128 random bits, URL-safe: share links cannot be guessed or enumerated. */
export const newShareId = () => randomBytes(16).toString('base64url');
export const isShareId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{22}$/.test(id);

export function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  try {
    const value = JSON.parse(raw);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
}

/** Why a share can no longer be downloaded, or null if it still can. */
export function blockedReason(share, nowSec) {
  if (!share || share.status === 'pending') return 'not_found';
  if (share.status === 'revoked') return 'revoked';
  if (share.expiresAt <= nowSec) return 'expired';
  if (share.maxDownloads != null && share.downloadCount >= share.maxDownloads) return 'limit_reached';
  return null;
}

export const BLOCKED_MESSAGES = {
  not_found: 'This link is not valid.',
  revoked: 'The sender has revoked this link.',
  expired: 'This link has expired.',
  limit_reached: 'This link has reached its download limit.',
};

export function wrap(fn) {
  return async (event) => {
    try {
      return await fn(event);
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { error: err.message, ...err.extra });
      console.error(err);
      return json(500, { error: 'Something went wrong. Please try again.' });
    }
  };
}
