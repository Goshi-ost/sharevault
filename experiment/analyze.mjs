// Analyzes experiment/results/*.csv from run-experiment.mjs.
// Usage: node experiment/analyze.mjs
// Writes results/per-run.csv, results/quantiles.csv and results/summary.json, and prints the tables.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const results = join(dirname(fileURLToPath(import.meta.url)), 'results');
const meta = JSON.parse(readFileSync(join(results, 'runs.json'), 'utf8'));

function readCsv(file) {
  const [head, ...lines] = readFileSync(join(results, file), 'utf8').trim().split(/\r?\n/);
  const cols = head.split(',');
  return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])));
}

// Nearest-rank percentile: the smallest value with at least q% of the data at or below it.
const pct = (sorted, q) => sorted[Math.max(0, Math.ceil((q / 100) * sorted.length) - 1)];
const sortNum = (xs) => [...xs].sort((a, b) => a - b);
const stats = (xs) => {
  const s = sortNum(xs);
  return {
    n: s.length,
    p50: pct(s, 50), p95: pct(s, 95), p99: pct(s, 99),
    min: s[0], max: s.at(-1), mean: s.reduce((a, b) => a + b, 0) / s.length,
  };
};
const round = (x, d = 1) => (typeof x === 'number' ? Number(x.toFixed(d)) : x);
const fmt = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, round(v)]));

// ---- Client-side end-to-end latency ----
const allRequests = readCsv('requests.csv');
const requests = allRequests.filter((r) => r.phase === 'measured');
const runIds = meta.runs.map((r) => r.run);
const armOf = Object.fromEntries(meta.runs.map((r) => [r.run, r.arm]));
const mbOf = meta.settings.ARMS;

const okLatency = (rows) => rows.filter((r) => r.status === '200').map((r) => Number(r.latency_ms));
const perRun = runIds.map((run) => {
  const rows = requests.filter((r) => r.run === run);
  const errors = rows.filter((r) => r.status !== '200');
  const warmupRejected = allRequests.filter((r) => r.run === run && r.phase === 'warmup' && r.status !== '200').length;
  return { run, arm: armOf[run], memory_mb: mbOf[armOf[run]], sent: rows.length, errors: errors.length,
    throttled: errors.filter((r) => r.status === '429' || r.status === '503').length,
    warmup_rejected: warmupRejected, ...fmt(stats(okLatency(rows))) };
});

const arms = Object.keys(mbOf);
const pooled = Object.fromEntries(arms.map((arm) => {
  const rows = requests.filter((r) => armOf[r.run] === arm);
  return [arm, { memory_mb: mbOf[arm], sent: rows.length, errors: rows.filter((r) => r.status !== '200').length,
    ...fmt(stats(okLatency(rows))) }];
}));

// Bootstrap 95% interval for the p95 reduction (resample requests within each arm; seeded so it repeats).
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(471);
const sample = (xs) => sortNum(Array.from({ length: xs.length }, () => xs.at(Math.floor(rand() * xs.length))));
const latA = okLatency(requests.filter((r) => armOf[r.run] === 'A'));
const latB = okLatency(requests.filter((r) => armOf[r.run] === 'B'));
const boot = sortNum(Array.from({ length: 2000 }, () => 1 - pct(sample(latB), 95) / pct(sample(latA), 95)));
const reductionP95 = 1 - pooled.B.p95 / pooled.A.p95;
const reductionP50 = 1 - pooled.B.p50 / pooled.A.p50;
const ci = [pct(boot, 2.5), pct(boot, 97.5)];

const runsA = perRun.filter((r) => r.arm === 'A');
const runsB = perRun.filter((r) => r.arm === 'B');
const separated = Math.max(...runsB.map((r) => r.p95)) < Math.min(...runsA.map((r) => r.p95));
// Sensitivity check: each A run against the B run that followed it (A1/B1, A2/B2, A3/B3).
const pairs = runsA.map((a, i) => ({ pair: `${a.run}/${runsB.at(i).run}`, a_p95: a.p95, b_p95: runsB.at(i).p95,
  reduction_p95: round((1 - runsB.at(i).p95 / a.p95) * 100), a_p50: a.p50, b_p50: runsB.at(i).p50,
  reduction_p50: round((1 - runsB.at(i).p50 / a.p50) * 100) }));
const verdict = reductionP95 >= 0.2 && separated ? 'supported'
  : reductionP95 >= 0.2 ? 'conditional (pooled reduction met, runs overlap)'
    : 'refuted';

// ---- Server-side Lambda duration ----
const reports = readCsv('lambda-reports.csv').filter((r) => r.phase === 'measured');
const wrongMemory = reports.filter((r) => Number(r.memory_size_mb) !== mbOf[r.arm]).length;
const lambdaPerRun = runIds.map((run) => {
  const rows = reports.filter((r) => r.run === run);
  return { run, arm: armOf[run], invocations: rows.length, cold_starts: rows.filter((r) => r.init_ms !== '').length,
    max_memory_used_mb: Math.max(...rows.map((r) => Number(r.max_memory_used_mb))),
    ...fmt(stats(rows.map((r) => Number(r.duration_ms)))) };
});
const PRICE_GB_S = 0.0000166667; // us-east-1, x86, per GB-second
const PRICE_REQ = 0.20 / 1e6;    // per request
const lambdaPooled = Object.fromEntries(arms.map((arm) => {
  const rows = reports.filter((r) => r.arm === arm);
  const billed = rows.reduce((s, r) => s + Number(r.billed_ms), 0) / rows.length;
  const costPerMillion = (billed / 1000) * (mbOf[arm] / 1024) * PRICE_GB_S * 1e6 + PRICE_REQ * 1e6;
  return [arm, { memory_mb: mbOf[arm], invocations: rows.length, ...fmt(stats(rows.map((r) => Number(r.duration_ms)))),
    mean_billed_ms: round(billed), cost_per_million_usd: round(costPerMillion, 2) }];
}));

// ---- Quantile curves for plotting (1st to 99th percentile, per arm) ----
const quantiles = [];
for (const arm of arms) {
  const e2e = sortNum(okLatency(requests.filter((r) => armOf[r.run] === arm)));
  const dur = sortNum(reports.filter((r) => r.arm === arm).map((r) => Number(r.duration_ms)));
  for (let q = 1; q <= 99; q++) {
    quantiles.push({ arm, memory_mb: mbOf[arm], percentile: q, e2e_ms: round(pct(e2e, q)), lambda_ms: round(pct(dur, q)) });
  }
}

const toCsv = (rows) => [Object.keys(rows[0]).join(','), ...rows.map((r) => Object.values(r).join(','))].join('\n') + '\n';
writeFileSync(join(results, 'per-run.csv'), toCsv(perRun.map((r, i) => ({ ...r, ...Object.fromEntries(
  Object.entries(lambdaPerRun.at(i)).filter(([k]) => !['run', 'arm'].includes(k)).map(([k, v]) => [`lambda_${k}`, v])) }))));
writeFileSync(join(results, 'quantiles.csv'), toCsv(quantiles));
const summary = {
  verdict, reduction_p95: round(reductionP95 * 100), reduction_p95_ci95: ci.map((x) => round(x * 100)),
  reduction_p50: round(reductionP50 * 100), runs_separated: separated, wrong_memory_reports: wrongMemory,
  pairs, pooled, perRun, lambdaPooled, lambdaPerRun,
};
writeFileSync(join(results, 'summary.json'), JSON.stringify(summary, null, 2));

console.log('End-to-end latency per run (ms, successful requests):');
console.table(perRun);
console.log('Pooled per arm:');
console.table(pooled);
console.log('Lambda duration per run (ms):');
console.table(lambdaPerRun);
console.log('Lambda pooled per arm:');
console.table(lambdaPooled);
console.log('Paired runs (each A run against the B run after it):');
console.table(pairs);
console.log(`p95 reduction ${summary.reduction_p95}% (bootstrap 95% CI ${summary.reduction_p95_ci95.join(' to ')}%),`
  + ` p50 reduction ${summary.reduction_p50}%, runs separated: ${separated}, REPORT lines with wrong memory: ${wrongMemory}`);
console.log(`Verdict: ${verdict}`);
