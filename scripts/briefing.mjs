#!/usr/bin/env node
/**
 * Aurum — daily "why gold moved" briefing helper for the GitHub workflow.
 *
 *   node scripts/briefing.mjs plan      → prints `needed=true|false` and `date=YYYY-MM-DD` (for $GITHUB_OUTPUT)
 *                                         and writes .briefing/context.md, the exact figures Claude must use.
 *   node scripts/briefing.mjs validate  → checks data/briefing.json; if it is invalid, restores the previous
 *                                         briefing (or removes the new file) so a bad write is never published.
 *
 * The briefing itself is researched and written by Claude Code (anthropics/claude-code-action) signed in with
 * the repository owner's Claude subscription (secret CLAUDE_CODE_OAUTH_TOKEN) — no API billing.
 * Zero dependencies — Node 20+.
 */
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRICES = resolve(ROOT, 'data/prices.json');
const BRIEFING = resolve(ROOT, 'data/briefing.json');
const CONTEXT = resolve(ROOT, '.briefing/context.md');
const OZ_G = 31.1034768;

const pct = (a, b) => (a / b - 1) * 100;
const f2 = (v, dp = 2) => v.toFixed(dp);
const sgn = (v, dp = 2) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(dp)}%`;
export const isWeekend = (d) => [0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay());

// ---------------------------------------------------------------- plan
export function needsBriefing({ series, briefing, hasToken, force }) {
  const latest = series.at(-1)?.d;
  if (!hasToken) return { needed: false, reason: 'no CLAUDE_CODE_OAUTH_TOKEN secret configured' };
  if (!latest) return { needed: false, reason: 'no price data' };
  if (force) return { needed: true, reason: 'forced from the Run workflow button' };
  if (isWeekend(latest)) return { needed: false, reason: `${latest} is a weekend (markets mostly closed)` };
  if (briefing?.date === latest) return { needed: false, reason: `briefing for ${latest} already exists` };
  return { needed: true, reason: `new prices for ${latest}` };
}

export function buildContext(series) {
  const rows = series.slice(-11);
  const L = series.at(-1), P = series.at(-2);
  const last31 = series.slice(-31);
  const daily = last31.slice(1).map((r, i) => Math.abs(pct(r.xau, last31[i].xau)));
  const avgAbs = daily.reduce((a, b) => a + b, 0) / daily.length;
  const g = pct(L.xau, P.xau), s = pct(L.xag, P.xag);
  const inrGold = (r) => (r.xau / OZ_G) * 10 * r.inr, cadGold = (r) => (r.xau / OZ_G) * 10 * r.cad;
  const table = rows.slice(1).map((r, i) => {
    const p = rows[i];
    return `| ${r.d} | ${f2(r.xau)} | ${sgn(pct(r.xau, p.xau))} | ${f2(r.xag, 3)} | ${sgn(pct(r.xag, p.xag))} | ${f2(r.cad, 4)} | ${f2(r.inr, 2)} | ${f2(r.xau / r.xag, 1)} |`;
  }).join('\n');
  return `# Price facts for the briefing (use these exact figures — do not compute or invent others)

Briefing date: **${L.d}** (move measured against ${P.d}). Source: daily spot fix (USD per troy ounce) and FX reference rates.

- Spot gold: ${f2(L.xau)} USD/oz, ${sgn(g)} on the day (${f2(L.xau - P.xau)} USD)
- Spot silver: ${f2(L.xag, 3)} USD/oz, ${sgn(s)} on the day
- Gold/silver ratio: ${f2(L.xau / L.xag, 1)} (was ${f2(P.xau / P.xag, 1)})
- USD/CAD: ${f2(L.cad, 4)} (${sgn(pct(L.cad, P.cad))}); USD/INR: ${f2(L.inr, 2)} (${sgn(pct(L.inr, P.inr))})
- Gold per 10 g in INR: ${sgn(pct(inrGold(L), inrGold(P)))}; in CAD: ${sgn(pct(cadGold(L), cadGold(P)))}
- Gold's average absolute daily move over the last 30 days: ${f2(avgAbs)}% (today is ${f2(Math.abs(g) / avgAbs, 1)}× that)
- Gold over 7 days: ${sgn(pct(L.xau, series.at(-8).xau))}; over 30 days: ${sgn(pct(L.xau, series.at(-31).xau))}

## Last 10 days

| Date | Gold USD/oz | Gold Δ | Silver USD/oz | Silver Δ | USD/CAD | USD/INR | Au/Ag |
|---|---|---|---|---|---|---|---|
${table}
`;
}

// ---------------------------------------------------------------- validate
const LIMITS = {
  headline: [10, 140], summary: [80, 900], outlook: [0, 400],
  driverTitle: [3, 80], driverDetail: [20, 400], sourceTitle: [3, 200], publisher: [0, 80],
};
const BAD_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]|```/;

export function validateBriefing(b, latestDate) {
  const errors = [];
  const str = (v, [lo, hi], name, required = true) => {
    if (v == null || v === '') { if (required) errors.push(`${name} is missing`); return undefined; }
    if (typeof v !== 'string') { errors.push(`${name} must be a string`); return undefined; }
    const t = v.trim().replace(/\s+/g, ' ');
    if (t.length < lo || t.length > hi) errors.push(`${name} must be ${lo}–${hi} characters (got ${t.length})`);
    if (BAD_TEXT.test(t)) errors.push(`${name} contains control characters or code fences`);
    return t;
  };
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { ok: false, errors: ['briefing must be a JSON object'] };
  if (b.date !== latestDate) errors.push(`date must be ${latestDate} (got ${b.date})`);
  const out = {
    date: b.date,
    headline: str(b.headline, LIMITS.headline, 'headline'),
    summary: str(b.summary, LIMITS.summary, 'summary'),
  };
  if (!Array.isArray(b.drivers) || b.drivers.length < 2 || b.drivers.length > 5) errors.push('drivers must be a list of 2–5 items');
  out.drivers = (Array.isArray(b.drivers) ? b.drivers : []).slice(0, 5).map((d, i) => {
    if (!['up', 'down', 'mixed'].includes(d?.impact)) errors.push(`drivers[${i}].impact must be "up", "down" or "mixed"`);
    return { title: str(d?.title, LIMITS.driverTitle, `drivers[${i}].title`), detail: str(d?.detail, LIMITS.driverDetail, `drivers[${i}].detail`), impact: d?.impact };
  });
  const outlook = str(b.outlook, LIMITS.outlook, 'outlook', false);
  if (outlook) out.outlook = outlook;
  if (!Array.isArray(b.sources) || b.sources.length < 1 || b.sources.length > 8) errors.push('sources must be a list of 1–8 items');
  out.sources = (Array.isArray(b.sources) ? b.sources : []).slice(0, 8).map((x, i) => {
    let url;
    try { url = new URL(x?.url); } catch { errors.push(`sources[${i}].url is not a valid URL`); }
    if (url && url.protocol !== 'https:' && url.protocol !== 'http:') errors.push(`sources[${i}].url must be http(s)`);
    const src = { title: str(x?.title, LIMITS.sourceTitle, `sources[${i}].title`), url: url?.href };
    const pub = str(x?.publisher, LIMITS.publisher, `sources[${i}].publisher`, false);
    if (pub) src.publisher = pub;
    return src;
  });
  return { ok: errors.length === 0, errors, value: out };
}

// ---------------------------------------------------------------- CLI
async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}
const say = (...a) => console.error('[briefing]', ...a);

async function plan() {
  const prices = await readJson(PRICES);
  const briefing = await readJson(BRIEFING);
  const series = prices?.series ?? [];
  const decision = needsBriefing({ series, briefing, hasToken: process.env.HAS_CLAUDE_TOKEN === 'true', force: process.env.FORCE === 'true' });
  say(`${decision.needed ? 'writing' : 'skipping'} briefing: ${decision.reason}`);
  if (decision.needed) {
    await mkdir(dirname(CONTEXT), { recursive: true });
    await writeFile(CONTEXT, buildContext(series));
  }
  console.log(`needed=${decision.needed}`);
  console.log(`date=${series.at(-1)?.d ?? ''}`);
}

/** True when data/briefing.json differs from the committed version (or is new). */
function changedSinceCommit() {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', 'data/briefing.json'], { cwd: ROOT, stdio: 'ignore' });
  } catch { return true; } // untracked → new
  try { execFileSync('git', ['diff', '--quiet', '--', 'data/briefing.json'], { cwd: ROOT, stdio: 'ignore' }); return false; }
  catch { return true; }
}

function restorePrevious() {
  try { execFileSync('git', ['checkout', '--', 'data/briefing.json'], { cwd: ROOT, stdio: 'ignore' }); return 'restored the previous briefing'; }
  catch { return null; }
}

async function validate() {
  const prices = await readJson(PRICES);
  const latest = prices?.series?.at(-1)?.d;
  let raw;
  try { raw = await readFile(BRIEFING, 'utf8'); } catch { say('no briefing file was written'); return; }
  if (!changedSinceCommit()) { say('no new briefing was written — keeping the previous one'); return; }
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { /* handled below */ }
  const { ok, errors, value } = parsed ? validateBriefing(parsed, latest) : { ok: false, errors: ['not valid JSON'] };
  if (ok && parsed.date === latest) {
    const final = { ...value, generatedAt: new Date().toISOString(), author: 'Claude (via Claude Code)' };
    await writeFile(BRIEFING, JSON.stringify(final, null, 2) + '\n');
    say(`briefing for ${latest} is valid (${final.drivers.length} drivers, ${final.sources.length} sources)`);
    return;
  }
  const action = restorePrevious() ?? (await rm(BRIEFING, { force: true }), 'removed the invalid new file');
  console.log(`::warning title=Briefing rejected::${errors.join('; ')} — ${action}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cmd = process.argv[2];
  (cmd === 'plan' ? plan() : cmd === 'validate' ? validate() : Promise.reject(new Error('usage: briefing.mjs plan|validate')))
    .catch((e) => { console.error(e); process.exitCode = 1; });
}
