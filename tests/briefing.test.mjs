// Daily briefing pipeline: when to write one, what counts as valid, and that bad output is never kept.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { needsBriefing, validateBriefing, buildContext, isWeekend } from '../scripts/briefing.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const row = (d, o = {}) => ({ d, xau: 3600, xag: 44, cad: 1.42, inr: 92.5, ...o });
const series = Array.from({ length: 40 }, (_, i) => {
  const d = new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10); // 1 Nov … 10 Dec 2026
  return row(d, { xau: 3500 + i * 5, xag: 40 + i * 0.1 });
});
const weekday = '2026-12-01'; // a Tuesday
const upTo = (d) => series.filter((r) => r.d <= d);

const good = (date = weekday) => ({
  date,
  headline: 'Gold edges higher as the dollar softens ahead of US jobs data',
  summary: 'Gold rose modestly as a softer US dollar and lower Treasury yields lifted demand for non-yielding assets, while traders positioned ahead of Friday’s jobs report.',
  drivers: [
    { title: 'Weaker US dollar', detail: 'The dollar index slipped, making bullion cheaper for holders of other currencies.', impact: 'up' },
    { title: 'Profit-taking after a rally', detail: 'Some investors locked in gains after last week’s run, capping the advance.', impact: 'down' },
  ],
  outlook: 'US payrolls on Friday and the Fed meeting later this month.',
  sources: [{ title: 'Gold firms as dollar eases', url: 'https://www.reuters.com/markets/commodities/example', publisher: 'Reuters' }],
});

describe('needsBriefing', () => {
  const s = upTo(weekday);
  test('skips without the subscription token', () => assert.equal(needsBriefing({ series: s, briefing: null, hasToken: false }).needed, false));
  test('writes one for new weekday prices', () => assert.equal(needsBriefing({ series: s, briefing: { date: '2026-11-30' }, hasToken: true }).needed, true));
  test("skips when today's briefing exists", () => assert.equal(needsBriefing({ series: s, briefing: { date: weekday }, hasToken: true }).needed, false));
  test('skips weekends', () => {
    assert.ok(isWeekend('2026-11-28') && isWeekend('2026-11-29') && !isWeekend(weekday));
    assert.equal(needsBriefing({ series: upTo('2026-11-28'), briefing: null, hasToken: true }).needed, false);
  });
  test('force overrides "already exists" and weekends', () => {
    assert.equal(needsBriefing({ series: s, briefing: { date: weekday }, hasToken: true, force: true }).needed, true);
    assert.equal(needsBriefing({ series: upTo('2026-11-28'), briefing: null, hasToken: true, force: true }).needed, true);
  });
});

describe('validateBriefing', () => {
  test('accepts a well-formed briefing and normalises whitespace', () => {
    const b = good(); b.headline = '  Gold   edges higher as the dollar softens ahead of US jobs data ';
    const r = validateBriefing(b, weekday);
    assert.deepEqual(r.errors, []);
    assert.equal(r.value.headline, 'Gold edges higher as the dollar softens ahead of US jobs data');
  });
  const bad = {
    'wrong date': (b) => { b.date = '2026-11-30'; },
    'headline too short': (b) => { b.headline = 'Gold up'; },
    'summary too long': (b) => { b.summary = 'x'.repeat(901); },
    'one driver only': (b) => { b.drivers = b.drivers.slice(0, 1); },
    'unknown impact': (b) => { b.drivers[0].impact = 'bullish'; },
    'no sources': (b) => { b.sources = []; },
    'javascript: URL': (b) => { b.sources[0].url = 'javascript:alert(1)'; },
    'not a URL': (b) => { b.sources[0].url = 'reuters dot com'; },
    'code fence': (b) => { b.summary = '```json\n' + b.summary; },
    'non-string field': (b) => { b.headline = 42; },
  };
  for (const [name, mutate] of Object.entries(bad)) {
    test(`rejects: ${name}`, () => { const b = good(); mutate(b); assert.equal(validateBriefing(b, weekday).ok, false); });
  }
  test('rejects non-objects', () => {
    for (const v of [null, [], 'text', 3]) assert.equal(validateBriefing(v, weekday).ok, false);
  });
  test('drops unknown keys', () => {
    const r = validateBriefing({ ...good(), injected: '<script>', drivers: good().drivers.map((d) => ({ ...d, extra: 1 })) }, weekday);
    assert.ok(r.ok);
    assert.equal(r.value.injected, undefined);
    assert.equal(r.value.drivers[0].extra, undefined);
  });
});

describe('buildContext', () => {
  test('states the date and exact day moves Claude must use', () => {
    const s = upTo(weekday), L = s.at(-1), P = s.at(-2);
    const md = buildContext(s);
    assert.match(md, new RegExp(`Briefing date: \\*\\*${weekday}\\*\\*`));
    assert.ok(md.includes(L.xau.toFixed(2)));
    assert.ok(md.includes(`+${((L.xau / P.xau - 1) * 100).toFixed(2)}%`));
    assert.equal(md.split('\n').filter((l) => /^\| 2026-/.test(l)).length, 10);
  });
});

describe('validate CLI (in a scratch git repo)', () => {
  async function scratch(prevBriefing) {
    const dir = await mkdtemp(join(tmpdir(), 'aurum-brief-'));
    await mkdir(join(dir, 'scripts')); await mkdir(join(dir, 'data'));
    await copyFile(join(ROOT, 'scripts/briefing.mjs'), join(dir, 'scripts/briefing.mjs'));
    await writeFile(join(dir, 'data/prices.json'), JSON.stringify({ series: upTo(weekday) }));
    if (prevBriefing) await writeFile(join(dir, 'data/briefing.json'), JSON.stringify(prevBriefing));
    const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
    git('init', '-q'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    const run = () => execFileSync(process.execPath, ['scripts/briefing.mjs', 'validate'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { dir, run };
  }

  test('valid new briefing is kept and stamped', async () => {
    const { dir, run } = await scratch(good('2026-11-30'));
    await writeFile(join(dir, 'data/briefing.json'), JSON.stringify(good()));
    run();
    const out = JSON.parse(await readFile(join(dir, 'data/briefing.json'), 'utf8'));
    assert.equal(out.date, weekday);
    assert.ok(out.generatedAt && out.author);
    await rm(dir, { recursive: true });
  });

  test('invalid briefing → previous one restored, warning emitted', async () => {
    const prev = good('2026-11-30');
    const { dir, run } = await scratch(prev);
    await writeFile(join(dir, 'data/briefing.json'), '{"date":"2026-12-01","headline":"x"}');
    const out = run();
    assert.match(out, /::warning/);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'data/briefing.json'), 'utf8')), prev);
    await rm(dir, { recursive: true });
  });

  test('invalid first-ever briefing → file removed', async () => {
    const { dir, run } = await scratch(null);
    await writeFile(join(dir, 'data/briefing.json'), 'not json');
    run();
    await assert.rejects(readFile(join(dir, 'data/briefing.json'), 'utf8'));
    await rm(dir, { recursive: true });
  });

  test('nothing new written → previous briefing kept silently', async () => {
    const prev = good('2026-11-30');
    const { dir, run } = await scratch(prev);
    assert.doesNotMatch(run(), /::warning/);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'data/briefing.json'), 'utf8')), prev);
    await rm(dir, { recursive: true });
  });
});
