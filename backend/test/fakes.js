// In-memory stand-ins for DynamoDB and S3 so the handlers can be tested
// without an AWS account. Conditions are listed explicitly: if a handler's
// condition expression changes, the fake throws and the test must be updated.

export const TABLES = { shares: 'shares', log: 'log' };
process.env.SHARES_TABLE = TABLES.shares;
process.env.LOG_TABLE = TABLES.log;
process.env.FILES_BUCKET = 'files-bucket';
process.env.MAX_FILE_MB = '1';

const failed = () => Object.assign(new Error('The conditional request failed'), {
  name: 'ConditionalCheckFailedException',
});

const CONDITIONS = {
  'attribute_not_exists(shareId)': (item) => !item,
  '#s = :pending AND ownerSub = :sub': (item, v) => item?.status === v[':pending'] && item.ownerSub === v[':sub'],
  'ownerSub = :sub': (item, v) => item?.ownerSub === v[':sub'],
  '#s = :active AND expiresAt > :now AND (attribute_not_exists(maxDownloads) OR downloadCount < maxDownloads)':
    (item, v) => item?.status === v[':active'] && item.expiresAt > v[':now']
      && (item.maxDownloads === undefined || item.downloadCount < item.maxDownloads),
};

function checkCondition(input, item) {
  if (!input.ConditionExpression) return;
  const fn = CONDITIONS[input.ConditionExpression];
  if (!fn) throw new Error(`Fake DynamoDB does not know condition: ${input.ConditionExpression}`);
  if (!fn(item, input.ExpressionAttributeValues ?? {})) throw failed();
}

function applySet(item, input) {
  const names = input.ExpressionAttributeNames ?? {};
  const values = input.ExpressionAttributeValues ?? {};
  const expr = input.UpdateExpression.replace(/^SET\s+/, '');
  for (const clause of expr.split(/\s*,\s*/)) {
    const [lhsRaw, rhs] = clause.split(/\s*=\s*/);
    const lhs = names[lhsRaw] ?? lhsRaw;
    const add = /^(\w+) \+ (:\w+)$/.exec(rhs);
    item[lhs] = add ? item[add[1]] + values[add[2]] : values[rhs];
  }
}

export function fakeDdb() {
  const tables = { [TABLES.shares]: new Map(), [TABLES.log]: new Map() };
  const keyOf = (table, k) => (table === TABLES.log ? `${k.shareId}|${k.at}` : k.shareId);
  const ddb = {
    tables,
    failNextLogWrite: false,
    async send(cmd) {
      const { input } = cmd;
      const table = tables[input.TableName];
      if (!table) throw new Error(`Unknown table ${input.TableName}`);
      switch (cmd.constructor.name) {
        case 'PutCommand': {
          if (input.TableName === TABLES.log && ddb.failNextLogWrite) {
            ddb.failNextLogWrite = false;
            throw new Error('Simulated DynamoDB outage');
          }
          const key = keyOf(input.TableName, input.Item);
          checkCondition(input, table.get(key));
          table.set(key, structuredClone(input.Item));
          return {};
        }
        case 'GetCommand': {
          const item = table.get(keyOf(input.TableName, input.Key));
          return { Item: item && structuredClone(item) };
        }
        case 'UpdateCommand': {
          const key = keyOf(input.TableName, input.Key);
          const item = table.get(key);
          checkCondition(input, item);
          const next = structuredClone(item ?? { ...input.Key });
          applySet(next, input);
          table.set(key, next);
          return { Attributes: input.ReturnValues === 'ALL_NEW' ? structuredClone(next) : undefined };
        }
        case 'QueryCommand': {
          const v = input.ExpressionAttributeValues;
          let items = [...table.values()];
          if (input.IndexName === 'byOwner') {
            items = items.filter((i) => i.ownerSub === v[':sub']).sort((a, b) => a.createdAt - b.createdAt);
          } else {
            items = items.filter((i) => i.shareId === v[':id']).sort((a, b) => a.at.localeCompare(b.at));
          }
          if (input.ScanIndexForward === false) items.reverse();
          return { Items: items.slice(0, input.Limit).map((i) => structuredClone(i)) };
        }
        default:
          throw new Error(`Fake DynamoDB does not support ${cmd.constructor.name}`);
      }
    },
  };
  return ddb;
}

export function fakeS3() {
  const objects = new Map();
  return {
    objects,
    async send(cmd) {
      const { Key } = cmd.input;
      switch (cmd.constructor.name) {
        case 'HeadObjectCommand':
          if (!objects.has(Key)) {
            // Real S3 returns 403 here when the caller lacks s3:ListBucket, as the Lambda roles do.
            throw Object.assign(new Error('Forbidden'), { name: '403', $metadata: { httpStatusCode: 403 } });
          }
          return { ContentLength: objects.get(Key) };
        case 'DeleteObjectCommand':
          objects.delete(Key);
          return {};
        default:
          throw new Error(`Fake S3 does not support ${cmd.constructor.name}`);
      }
    },
  };
}

export function clock(startMs = Date.UTC(2026, 11, 1, 12)) {
  let t = startMs;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

let counter = 0;
export const fakeShareId = () => `share${String(counter++).padStart(17, '0')}`;

export function senderEvent(sub, routeKey, { id, body } = {}) {
  return {
    routeKey,
    pathParameters: id ? { id } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
    requestContext: sub ? { authorizer: { jwt: { claims: { sub } } } } : {},
  };
}

export function shareEvent(routeKey, id, ip = '203.0.113.7') {
  return {
    routeKey,
    pathParameters: { id },
    requestContext: { http: { sourceIp: ip, userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0' } },
  };
}

export const parse = (res) => ({ status: res.statusCode, body: JSON.parse(res.body) });
