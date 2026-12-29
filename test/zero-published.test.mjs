// ZERO_PUBLISHED (v1.21.0): a run where BUILD had room and made no page, 2 runs in a row, is red
// with a named line, after its ledger is written and committed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run, exitFor } from '../bin/search-loop.mjs';
import { zeroPublishedVerdict, zeroPublishedStreak, zeroPublishedLine, reasonHead, seedFromPages, addReason } from '../src/zero-published.mjs';
import { checkReport } from '../src/report.mjs';
import { EXIT } from '../src/util.mjs';
import { stopsInLog } from '../bin/report-stops.mjs';
import { site, fakeFetch, goodChat, NOW, keepAll } from './harness.mjs';

const at = (h) => new Date(NOW.getTime() + h * 3600000);
const runsOf = (root) => JSON.parse(fs.readFileSync(path.join(root, 'data/search-loop/runs.json'), 'utf8'));
// Every draft fails the page gate the way porchandparty901.com's and wekeepyouspry.com's did on
// 5 Dec 2026: no verified source, so "facts: needs at least 2 distinct sources ..." on each one.
const gateFailChat = (inner = goodChat()) => async (args) => { if (keepAll(args.messages)) return keepAll(args.messages);
  const r = await inner(args);
  if (!r.ok || !/Search to answer/.test(args.messages?.[1]?.content || '')) return r;
  const d = JSON.parse(r.answer.replace(/^```json\n|\n```$/g, ''));
  d.facts = [];
  return { ok: true, answer: JSON.stringify(d) };
};

test('real 5 Dec 2026 shapes: p-n-p 0/10 and wekeepyouspry 0/3 count; keepmyproof 0/0 held by the cap does not', () => {
  const pnp = { published: 0, quota: 10, dropped: 6, held: 0, drop_reasons: { 'facts: needs at least 2 distinct sources whose URLs answered 200': 6 } };
  const spry = { published: 0, quota: 3, dropped: 8, held: 0, drop_reasons: { 'facts: needs at least 2 distinct sources whose URLs answered 200': 8 } };
  const kmp = { published: 0, quota: 0, held: 10, drop_reasons: {} };
  assert.equal(zeroPublishedVerdict(pnp), 'count');
  assert.equal(zeroPublishedVerdict(spry), 'count');
  assert.equal(zeroPublishedVerdict(kmp), 'none', 'BUILD wholly held by the cap is named by its own note, never counted');
  assert.equal(zeroPublishedVerdict(null), 'none', 'a run without BUILD (stage find/check/report) does not count');
  assert.equal(zeroPublishedVerdict({ published: 0, quota: 0, mode: 'off' }), 'none', 'mode off does not count');
  assert.equal(zeroPublishedVerdict({ published: 1, quota: 10 }), 'reset');
  assert.equal(zeroPublishedVerdict({ published: 0, queued: 1, quota: 3 }), 'reset', 'a page written to the owners\' approval queue is a page made');
  // Streak: count, count -> 2; a cap-held run in between neither counts nor resets.
  const s1 = zeroPublishedStreak(undefined, pnp, { now: at(0) });
  assert.equal(s1.runs, 1);
  const held = zeroPublishedStreak(s1, kmp, { now: at(1) });
  assert.deepEqual(held, s1, 'cap-held run leaves the streak exactly as it was');
  assert.deepEqual(zeroPublishedStreak(s1, null, { now: at(1) }), s1, 'a find-only run leaves the streak');
  const s2 = zeroPublishedStreak(held, pnp, { now: at(24) });
  assert.equal(s2.runs, 2);
  assert.equal(s2.since, at(0).toISOString(), 'since is the first run of the streak');
  assert.deepEqual(s2.reasons, [{ reason: 'facts: needs at least 2 distinct sources whose URLs answered 200', count: 12 }], 'reasons are summed over the streak');
  assert.equal(zeroPublishedStreak(s2, { published: 2, quota: 10 }), undefined, 'any published page ends it');
  // One run is not yet red; two are.
  assert.equal(zeroPublishedLine('porchandparty901.com', s1), null);
  assert.equal(zeroPublishedLine('porchandparty901.com', s2), 'NAMED STOP [ZERO_PUBLISHED] porchandparty901.com: 0 of quota 10 published, run 2 in a row since 2026-11-02; top drop reasons: "facts: needs at least 2 distinct sources whose URLs answered 200" x12. Fix the top reason (the site config or the engine); the ledger of this run is committed and the next run retries.');
  assert.match(zeroPublishedLine('x.com', s2, { lanesOut: true }), /NO_FREE_MODEL also applies/, 'both named when both apply');
});

test('reason heads group the same problem across drafts and keep the top 3 by count', () => {
  assert.equal(reasonHead('facts: needs at least 2 distinct sources whose URLs answered 200 (found 1: https://www.ftc.gov/x)'), 'facts: needs at least 2 distinct sources whose URLs answered 200');
  assert.equal(reasonHead('facts: "Rent is due" has no verified source'), reasonHead('facts: "Deposits vary" has no verified source'));
  assert.equal(reasonHead('near-duplicate of /questions/a/ (similarity 0.91)'), 'near-duplicate of <url>');
  assert.equal(reasonHead(''), 'no reason recorded');
  assert.deepEqual(addReason(addReason({}, 'b5 FAQ answer is 27 words'), 'b5 FAQ answer is 24 words'), { 'b5 FAQ answer is N words': 2 }, 'heads that differ only in numbers are one problem');
  assert.deepEqual(addReason(addReason({}, 'facts: needs at least 2 sources'), 'facts: needs at least 2 sources'), { 'facts: needs at least 2 sources': 2 }, 'the same wording keeps its number');
  const s = zeroPublishedStreak(undefined, { published: 0, quota: 5, drop_reasons: { a: 1, b: 5, c: 3, d: 2 } });
  assert.deepEqual(s.reasons.map((r) => r.reason), ['b', 'c', 'd']);
});

test('end to end: run 1 at 0 published counts (green), run 2 is red with the named line, the ledger written first; a publish resets', async () => {
  const root = site();
  const r1 = await run({ root, now: at(0), 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: gateFailChat() });
  assert.ok(r1.did.build.quota > 0 && r1.did.build.published === 0 && r1.did.build.dropped > 0, `run 1 tried and dropped (${JSON.stringify({ q: r1.did.build.quota, p: r1.did.build.published, d: r1.did.build.dropped })})`);
  assert.equal(runsOf(root).zero_published.runs, 1);
  assert.equal(r1.zeroStop, null);
  assert.equal(exitFor(r1), null, 'one run at 0 is not red yet');
  assert.match(r1.census, / zero_published_runs=1 /);
  assert.equal(r1.report.zero_published.red, false);

  const r2 = await run({ root, now: at(24), 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: gateFailChat() });
  assert.equal(r2.did.build.published, 0);
  // Ledger first: runs.json on disk already carries run 2 before the exit is decided.
  const led = runsOf(root).zero_published;
  assert.equal(led.runs, 2);
  const stop = exitFor(r2);
  assert.ok(stop, 'run 2 ends with a stop');
  assert.equal(stop.code, EXIT.ZERO_PUBLISHED);
  assert.equal(stop.code, 4);
  assert.match(stop.message, /^NAMED STOP \[ZERO_PUBLISHED\] example\.com: 0 of quota \d+ published, run 2 in a row since 2026-11-02; top drop reasons: "facts: needs at least 2 distinct sources whose URLs answered 200" x\d+/);
  console.log(`# named-stop line from this test: ${stop.message}`);
  assert.ok(r2.report.notes.includes(stop.message), 'the week report notes carry the line');
  assert.equal(r2.report.zero_published.runs, 2);
  assert.equal(r2.report.zero_published.red, true);
  assert.deepEqual(checkReport(r2.report), []);
  const weekFile = JSON.parse(fs.readFileSync(r2.out, 'utf8'));
  assert.equal(weekFile.zero_published.runs, 2, 'search-loop-week.json on disk has the block');
  assert.match(r2.census, / zero_published_runs=2 /);
  assert.deepEqual(stopsInLog(`note: ${stop.message}\n${stop.message}\n`).map((s) => s.code), ['ZERO_PUBLISHED'], 'Open Loops opens a row for it');

  // A run that publishes ends the streak and is green (5 weeks on, past the dropped searches' retry wait).
  const r3 = await run({ root, now: at(24 * 35), 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: goodChat() });
  assert.ok(r3.did.build.published > 0);
  assert.equal(runsOf(root).zero_published, undefined);
  assert.equal(exitFor(r3), null);
  assert.equal(r3.report.zero_published, undefined);
});

test('a run wholly held by the cap after a red streak neither counts nor resets, and is not red', async () => {
  const root = site();
  await run({ root, now: at(0), 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: gateFailChat() });
  const red = await run({ root, now: at(1), 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: gateFailChat() });
  assert.equal(exitFor(red)?.stopCode, 'ZERO_PUBLISHED');
  assert.equal(runsOf(root).zero_published.runs, 2);
  // The live-page cap is full: room 0, so quota 0 (keepmyproof.com, 5 Dec 2026: published=0/0 held_by_cap=10).
  const capFile = path.join(root, 'data/search-loop/cap.json');
  const cap = JSON.parse(fs.readFileSync(capFile, 'utf8'));
  fs.writeFileSync(capFile, JSON.stringify({ ...cap, max_live_pages: 0 }));
  const held = await run({ root, now: at(24), 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: gateFailChat() });
  assert.equal(held.did.build.quota, 0);
  assert.equal(runsOf(root).zero_published.runs, 2, 'cap-held run leaves the streak at 2');
  assert.equal(held.zeroStop, null);
  assert.equal(exitFor(held)?.stopCode === 'ZERO_PUBLISHED', false, 'a cap-held run is never ZERO_PUBLISHED');
  // Stage check only: BUILD does not run, the streak stays.
  fs.writeFileSync(capFile, JSON.stringify(cap));
  const chk = await run({ root, now: at(25), 'global-mode': 'normal', stage: 'check', fetchImpl: fakeFetch(), chat: gateFailChat() });
  assert.equal(chk.did.build, null);
  assert.equal(chk.zeroStop, null, 'a check-only run is not red for an old streak');
  assert.equal(runsOf(root).zero_published.runs, 2);
  // Mode off: BUILD skipped (quota 0), the streak stays.
  const off = await run({ root, now: at(26), 'global-mode': 'off', fetchImpl: fakeFetch(), chat: gateFailChat() });
  assert.equal(off.did.build.quota, 0);
  assert.equal(off.zeroStop, null, 'mode off is not red for an old streak');
  assert.equal(runsOf(root).zero_published.runs, 2);
});

test('every free lane out two runs in a row: NO_FREE_MODEL stays a note, ZERO_PUBLISHED makes it red and says both', async () => {
  const root = site();
  const limited = async () => ({ ok: false, stop: 'NO_FREE_MODEL', rateLimited: true, reason: 'all 429' });
  await run({ root, now: at(0), 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: limited });
  const r = await run({ root, now: at(2), 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: limited });
  const notes = r.report.notes.join('\n');
  assert.match(notes, /NAMED NOTE \[NO_FREE_MODEL\].*run 2 in a row/);
  assert.doesNotMatch(notes, /NAMED STOP \[NO_FREE_MODEL\]/);
  const stop = exitFor(r);
  assert.equal(stop?.code, EXIT.ZERO_PUBLISHED);
  assert.match(stop.message, /NAMED STOP \[ZERO_PUBLISHED\].*"no answer from the free model" x\d+; NO_FREE_MODEL also applies/);
});

// Data-loss guard: a red ZERO_PUBLISHED run must still commit its ledger. The workflow's commit
// step skips only listed exit codes; the Engine exit step (always, last) is what turns it red.
test('the caller workflow commits the ledger on exit 4 before the run goes red', () => {
  const yml = fs.readFileSync(new URL('../.github/workflows/search-loop.yml', import.meta.url), 'utf8');
  const steps = yml.split(/\n      - name: /).slice(1).map((s) => ({ name: s.split('\n')[0], body: s }));
  const idx = (re) => steps.findIndex((s) => re.test(s.name));
  const engine = idx(/^Run the search loop/); const commit = idx(/^Commit and push/); const exit = idx(/^Engine exit/);
  assert.ok(engine >= 0 && commit > engine && exit > commit, `order: run (${engine}) < commit (${commit}) < engine exit (${exit})`);
  const cond = (steps[commit].body.match(/\n\s+if: (.*)/) || [])[1] || '';
  assert.ok(cond, 'commit step has its condition');
  // Evaluate the exit-code part of the condition for exit 4: every clause on exit_code must hold.
  const clauses = [...cond.matchAll(/steps\.engine\.outputs\.exit_code\s*(==|!=)\s*'(\d+)'/g)];
  assert.ok(clauses.length > 0, 'the condition reads the engine exit code');
  const holdsFor = (code) => clauses.every(([, op, v]) => (op === '==' ? String(code) === v : String(code) !== v));
  assert.equal(holdsFor(EXIT.ZERO_PUBLISHED), true, `commit step runs on exit ${EXIT.ZERO_PUBLISHED}: ${cond}`);
  assert.equal(holdsFor(EXIT.PROBLEMS), false, 'sanity: the evaluator sees the exit-1 skip');
  assert.match(steps[exit].body, /if: always\(\)/);
  assert.match(steps[exit].body, /exit "\$code"/, 'the Engine exit step returns the engine code, so exit 4 is red');
  // The run step keeps going (exit 0) after recording the code, so the commit step is reached.
  assert.match(steps[engine].body, /set \+e[\s\S]*echo "exit_code=\$code"[\s\S]*exit 0/);
});

// The first v1.21.0 run at a site already days without a page (p-n-p, wekeepyouspry, 5 Dec 2026) is
// not run 1: earlier zero days are read from pages.json, one run per day with a drop after the last page.
test('first run on v1.21.0 seeds the streak from pages.json: earlier drop days after the last page count', async () => {
  const facts = ['facts: needs at least 2 distinct sources whose URLs answered 200 (found 1)'];
  const book = { pages: [{ published_at: '2026-12-01' }, { queued_at: null, published_at: '2026-11-20' }], dropped: [
    { at: '2026-12-01', reason: facts }, // same day as the last page: not a zero day
    { at: '2026-12-03', reason: facts }, { at: '2026-12-03', reason: facts },
    { at: '2026-12-04', reason: [...facts, 'b9 300 words of visible text (under 450)'] },
    { at: '2026-12-05', reason: facts }, // today: this run's own drops, counted by the run itself
  ] };
  const seed = seedFromPages(book, '2026-12-05');
  assert.equal(seed.runs, 2, 'two earlier days (two runs on 3 Dec count once)');
  assert.equal(seed.since, '2026-12-03');
  assert.equal(seed.drop_reasons['facts: needs at least 2 distinct sources whose URLs answered 200'], 3);
  assert.equal(seedFromPages({ pages: [{ published_at: '2026-12-04' }], dropped: [{ at: '2026-12-03', reason: facts }] }, '2026-12-05'), null, 'a page made after the drops: no seed');
  assert.equal(seedFromPages({ pages: [], dropped: [] }, '2026-12-05'), null);
  const s = zeroPublishedStreak(undefined, { published: 0, quota: 10, drop_reasons: { x: 1 } }, { seed });
  assert.equal(s.runs, 3);
  assert.equal(s.seeded_from, 'pages.json');
  // A seed is used only when there is no streak yet, and never on a run that does not count.
  assert.equal(zeroPublishedStreak({ since: '2026-12-04', runs: 1 }, { published: 0, quota: 10 }, { seed }).runs, 2);
  assert.equal(zeroPublishedStreak(undefined, { published: 0, quota: 0, held: 10 }, { seed }), undefined);

  // End to end: a site whose ledger shows yesterday's drops and no page since goes red on its first run.
  const root = site();
  const r0 = await run({ root, now: at(-24), 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: gateFailChat() });
  assert.equal(r0.did.build.published, 0);
  const runsFile = path.join(root, 'data/search-loop/runs.json');
  const led = JSON.parse(fs.readFileSync(runsFile, 'utf8')); delete led.zero_published; fs.writeFileSync(runsFile, JSON.stringify(led)); // as before v1.21.0
  const r1 = await run({ root, now: at(0), 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: gateFailChat() });
  assert.equal(runsOf(root).zero_published.runs, 2);
  assert.equal(exitFor(r1)?.code, EXIT.ZERO_PUBLISHED);
  assert.match(exitFor(r1).message, /run 2 in a row since 2026-11-01; top drop reasons: "facts: needs at least 2 distinct sources/);
});
