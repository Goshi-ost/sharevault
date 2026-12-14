// Latency experiment: does raising the Share Lambda's memory from 256 MB to 1,024 MB
// cut the p95 latency of POST /share/{id}/download by at least 20%?
//
// Usage (from the sharevault folder, signed in to the AWS CLI):
//   node experiment/run-experiment.mjs [--stack sharevault] [--region us-east-1]
//
// It creates one test share, runs 6 interleaved runs (A B A B A B), pulls the Lambda REPORT
// lines from CloudWatch Logs, writes CSVs to experiment/results/, restores the memory size
// to 256 MB and revokes the test share. Then run: node experiment/analyze.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir, release, platform } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const STACK = arg('stack', 'sharevault');
const REGION = arg('region', 'us-east-1');

// ---- Experiment settings (the controlled variables) ----
const ARMS = { A: 256, B: 1024 };          // Share Lambda memory size, MB
const ORDER = ['A', 'B', 'A', 'B', 'A', 'B'];
const RATE_PER_SEC = 10;                    // open-loop request rate
const WARMUP = 30;                          // discarded requests at the start of each run
const MEASURED = 300;                       // measured requests per run
const TIMEOUT_MS = 10_000;                  // client timeout per request
const SETTLE_MS = 10_000;                   // pause after a configuration change
const LOG_DELAY_MS = 90_000;                // wait for CloudWatch Logs before reading them
const BASELINE_MB = 256;                    // value restored at the end

const results = join(here, 'results');
mkdirSync(results, { recursive: true });

const aws = (...a) => JSON.parse(execFileSync('aws', [...a, '--region', REGION, '--output', 'json'],
  { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }) || 'null');
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
const csv = (rows) => {
  const cols = Object.keys(rows[0]);
  const esc = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c] ?? '')).join(','))].join('\n') + '\n';
};

// ---- Stack lookup ----
const outputs = Object.fromEntries(aws('cloudformation', 'describe-stacks', '--stack-name', STACK)
  .Stacks[0].Outputs.map((o) => [o.OutputKey, o.OutputValue]));
const physical = (logical) => aws('cloudformation', 'describe-stack-resource', '--stack-name', STACK,
  '--logical-resource-id', logical).StackResourceDetail.PhysicalResourceId;
const senderFn = physical('SenderFunction');
const shareFn = physical('ShareFunction');
log(`Stack ${STACK}: API ${outputs.ApiUrl}, Share function ${shareFn}`);

// ---- Helpers ----
function invokeSender(routeKey, { id, body } = {}) {
  const event = {
    routeKey,
    pathParameters: id ? { id } : undefined,
    body: body && JSON.stringify(body),
    requestContext: { authorizer: { jwt: { claims: { sub: 'latency-experiment' } } } },
  };
  const inFile = join(tmpdir(), 'sv-exp-in.json');
  const outFile = join(tmpdir(), 'sv-exp-out.json');
  writeFileSync(inFile, JSON.stringify(event));
  execFileSync('aws', ['lambda', 'invoke', '--function-name', senderFn, '--cli-binary-format',
    'raw-in-base64-out', '--payload', `file://${inFile}`, outFile, '--region', REGION], { encoding: 'utf8' });
  const res = JSON.parse(readFileSync(outFile, 'utf8'));
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

async function setMemory(mb) {
  aws('lambda', 'update-function-configuration', '--function-name', shareFn, '--memory-size', String(mb));
  for (;;) {
    const cfg = aws('lambda', 'get-function-configuration', '--function-name', shareFn);
    if (cfg.LastUpdateStatus === 'Successful' && cfg.MemorySize === mb) return;
    if (cfg.LastUpdateStatus === 'Failed') throw new Error(`Memory update failed: ${cfg.LastUpdateStatusReason}`);
    await sleep(2000);
  }
}

async function createTestShare() {
  const c = await import(pathToFileURL(join(root, 'frontend/js/crypto.js')).href);
  const key = await c.generateKey();
  const plain = new TextEncoder().encode('ShareVault latency test file 36 b.'.padEnd(36, '.'));
  const sealed = await c.encryptFile(key, plain); // 36 bytes + 28 bytes of IV and tag = 64 bytes
  const encMeta = await c.encryptMeta(key, { name: 'latency-test.txt', type: 'text/plain', size: plain.length });
  const created = invokeSender('POST /files', {
    body: { label: 'Latency experiment (auto-revoked)', encMeta, size: sealed.length, expiresInHours: 720 },
  });
  if (created.status !== 201) throw new Error(`Create share failed: ${JSON.stringify(created)}`);
  const form = new FormData();
  for (const [k, v] of Object.entries(created.body.upload.fields)) form.append(k, v);
  form.append('file', new Blob([sealed]));
  const up = await fetch(created.body.upload.url, { method: 'POST', body: form });
  if (up.status !== 204) throw new Error(`Upload failed: HTTP ${up.status}`);
  const done = invokeSender('POST /files/{id}/complete', { id: created.body.shareId });
  if (done.status !== 200) throw new Error(`Complete failed: ${JSON.stringify(done)}`);
  return { shareId: created.body.shareId, bytes: sealed.length };
}

// Open loop: request i is sent at start + i * interval, whether or not earlier requests have returned.
async function runLoad(runId, arm, url) {
  const interval = 1000 / RATE_PER_SEC;
  const total = WARMUP + MEASURED;
  const tasks = [];
  let measuredStartMs = 0;
  const t0 = performance.now();
  const one = async (seq) => {
    const sentAt = Date.now();
    if (seq === WARMUP) measuredStartMs = sentAt;
    const start = performance.now();
    let status = 0;
    let error = '';
    try {
      const res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS) });
      await res.arrayBuffer();
      status = res.status;
    } catch (err) {
      error = err.name;
    }
    return {
      run: runId, arm, memory_mb: ARMS[arm], seq, phase: seq < WARMUP ? 'warmup' : 'measured',
      sent_at: new Date(sentAt).toISOString(), latency_ms: (performance.now() - start).toFixed(2), status, error,
    };
  };
  for (let seq = 0; seq < total; seq++) {
    const wait = t0 + seq * interval - performance.now();
    if (wait > 0) await sleep(wait);
    tasks.push(one(seq));
  }
  const rows = await Promise.all(tasks);
  return { rows, measuredStartMs, endMs: Date.now() };
}

function lambdaReports(startMs, endMs) {
  const res = aws('logs', 'filter-log-events', '--log-group-name', `/aws/lambda/${shareFn}`,
    '--start-time', String(startMs), '--end-time', String(endMs), '--filter-pattern', 'REPORT');
  const num = (msg, label) => {
    const m = new RegExp(`${label}: ([\\d.]+)`).exec(msg);
    return m ? Number(m[1]) : '';
  };
  return (res.events ?? []).map((e) => ({
    logged_at: new Date(e.timestamp).toISOString(),
    request_id: /RequestId: (\S+)/.exec(e.message)?.[1] ?? '',
    duration_ms: num(e.message, 'Duration'),
    billed_ms: num(e.message, 'Billed Duration'),
    memory_size_mb: num(e.message, 'Memory Size'),
    max_memory_used_mb: num(e.message, 'Max Memory Used'),
    init_ms: num(e.message, 'Init Duration'),
  }));
}

// The laptop's clock and AWS's can differ by seconds, so the REPORT lines are not cut by the
// client's run windows. Instead all REPORT lines around the session are read and split into runs
// at the gaps between bursts: each run is a ~33 s burst, separated by the ~14 s memory change.
// Within a burst, lines are in completion order, so the first lines are the warm-up requests: as
// many as there were warm-up requests that reached the function. A request that API Gateway turned
// away (503 when Lambda throttles, 429) or that timed out on the client leaves no REPORT line.
const reachedFunction = (row) => ![0, 429, 503].includes(Number(row.status));
function warmupLinesPerRun(requestRows) {
  const counts = {};
  for (const r of requestRows) {
    if (r.phase === 'warmup' && reachedFunction(r)) counts[r.run] = (counts[r.run] ?? 0) + 1;
  }
  return counts;
}

function collectReports(runList, warmupLines) {
  const from = Date.parse(runList[0].measured_start) - 120_000;
  const to = Date.parse(runList.at(-1).end) + 120_000;
  const events = lambdaReports(from, to).sort((a, b) => Date.parse(a.logged_at) - Date.parse(b.logged_at));
  const bursts = [];
  let prev = -Infinity;
  for (const e of events) {
    const t = Date.parse(e.logged_at);
    if (t - prev > 5000) bursts.push([]);
    bursts.at(-1).push(e);
    prev = t;
  }
  if (bursts.length !== runList.length) {
    throw new Error(`Expected ${runList.length} bursts of REPORT lines, found ${bursts.length}`
      + ` (sizes ${bursts.map((b) => b.length).join(', ')})`);
  }
  return bursts.flatMap((burst, i) => burst.map((e, k) => ({
    run: runList.at(i).run, arm: runList.at(i).arm, configured_mb: runList.at(i).memory_mb,
    phase: k < (warmupLines[runList.at(i).run] ?? WARMUP) ? 'warmup' : 'measured', ...e,
  })));
}

// --reports-only: re-read the REPORT lines for an earlier session (results/runs.json, requests.csv).
if (process.argv.includes('--reports-only')) {
  const saved = JSON.parse(readFileSync(join(results, 'runs.json'), 'utf8'));
  const [head, ...lines] = readFileSync(join(results, 'requests.csv'), 'utf8').trim().split(/\r?\n/);
  const cols = head.split(',');
  const savedRequests = lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])));
  const rows = collectReports(saved.runs, warmupLinesPerRun(savedRequests));
  writeFileSync(join(results, 'lambda-reports.csv'), csv(rows));
  log(`Wrote ${rows.length} Lambda REPORT rows (${rows.filter((r) => r.phase === 'measured').length} measured)`);
  process.exit(0);
}

// ---- Main ----
const runs = [];
const requestRows = [];
let share;
try {
  share = await createTestShare();
  log(`Test share ${share.shareId} (${share.bytes}-byte encrypted file, no download limit)`);
  const url = `${outputs.ApiUrl}/share/${share.shareId}/download`;

  for (let i = 0; i < ORDER.length; i++) {
    const arm = ORDER[i];
    const runId = `${arm}${ORDER.slice(0, i + 1).filter((a) => a === arm).length}`;
    log(`Run ${runId}: setting memory to ${ARMS[arm]} MB`);
    await setMemory(ARMS[arm]);
    await sleep(SETTLE_MS);
    log(`Run ${runId}: ${WARMUP} warm-up + ${MEASURED} measured requests at ${RATE_PER_SEC}/s`);
    const r = await runLoad(runId, arm, url);
    requestRows.push(...r.rows);
    const ok = r.rows.filter((x) => x.phase === 'measured' && x.status === 200).length;
    log(`Run ${runId}: ${ok}/${MEASURED} measured requests returned 200`);
    runs.push({ run: runId, arm, memory_mb: ARMS[arm], measured_start: new Date(r.measuredStartMs).toISOString(),
      end: new Date(r.endMs).toISOString(), measuredStartMs: r.measuredStartMs, endMs: r.endMs });
  }
} finally {
  log(`Restoring memory to ${BASELINE_MB} MB`);
  await setMemory(BASELINE_MB);
  if (share) {
    const revoked = invokeSender('DELETE /files/{id}', { id: share.shareId });
    log(`Test share revoked: HTTP ${revoked.status}`);
  }
}

log(`Waiting ${LOG_DELAY_MS / 1000}s for CloudWatch Logs`);
await sleep(LOG_DELAY_MS);
const reportRows = collectReports(runs, warmupLinesPerRun(requestRows));

writeFileSync(join(results, 'requests.csv'), csv(requestRows));
writeFileSync(join(results, 'lambda-reports.csv'), csv(reportRows));
writeFileSync(join(results, 'runs.json'), JSON.stringify({
  stack: STACK, region: REGION, api: outputs.ApiUrl, shareFunction: shareFn, shareId: share?.shareId,
  settings: { ARMS, ORDER, RATE_PER_SEC, WARMUP, MEASURED, TIMEOUT_MS, SETTLE_MS },
  client: { node: process.version, os: `${platform()} ${release()}` },
  runs: runs.map(({ measuredStartMs, endMs, ...rest }) => rest),
}, null, 2));
log(`Wrote ${requestRows.length} request rows and ${reportRows.length} Lambda REPORT rows to ${results}`);
