// LANE_EMPTY (v1.29.0): a model lane that answers nothing usable is a named, red stop with counts on the
// run summary. Real incident: OpenRouter answered "" for weeks (engine v1.18.0 dropped reasoning:{enabled:false}),
// every run failed over to a weaker lane, and no log said so.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { run, exitFor } from '../bin/search-loop.mjs';
import { freeRead, resetFreeReader, laneOutcomes, outcomeOfStatus } from '../src/free-reader.mjs';
import { freeChat, resetLanes } from '../src/llm.mjs';
import { deadLanes, laneCensus, laneEmptyLine, LANE_MIN_CALLS } from '../src/lane-outcomes.mjs';
import { EXIT } from '../src/util.mjs';
import { stopsInLog, KNOWN } from '../bin/report-stops.mjs';
import { PLAN } from './plan-fixture.mjs';
import { site, fakeFetch, goodChat, NOW } from './harness.mjs';

const J = (status, body, h = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...h } });
const ok = (text) => J(200, { choices: [{ message: { content: text } }] });
const quiet = { log: () => {}, sleepImpl: async () => {} };
const msgs = [{ role: 'user', content: 'TEST question' }];
const env = { OPENROUTER_API_KEY: 'k' };
beforeEach(() => resetFreeReader({ plan: true }));

test('the reader counts every request per lane: answered, empty, timeout, error, limited', async () => {
  // The plan has 2 OpenRouter models: one empty 200, one HTTP 500 -> a stop, and both are counted.
  let r = await freeRead({ kind: 4, messages: msgs, plan: PLAN(), env, ...quiet, fetchImpl: async () => ok('') });
  assert.equal(r.ok, false);
  assert.deepEqual(laneOutcomes().openrouter_free, { answered: 0, empty: 2, timeout: 0, error: 0, limited: 0 });

  resetFreeReader({ plan: true });
  let n = 0;
  r = await freeRead({ kind: 4, messages: msgs, plan: PLAN(), env, ...quiet, fetchImpl: async () => (++n === 1 ? J(500, { error: { message: 'boom' } }) : ok('a real answer')) });
  assert.equal(r.ok, true);
  assert.deepEqual(laneOutcomes().openrouter_free, { answered: 1, empty: 0, timeout: 0, error: 1, limited: 0 });

  resetFreeReader({ plan: true });
  r = await freeRead({ kind: 4, messages: msgs, plan: PLAN(), env, ...quiet, timeoutMs: 5, fetchImpl: (u, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))) });
  assert.equal(r.ok, false);
  assert.equal(laneOutcomes().openrouter_free.timeout, 2, 'both models timed out');

  resetFreeReader({ plan: true });
  r = await freeRead({ kind: 4, messages: msgs, plan: PLAN(), env, ...quiet, fetchImpl: async () => J(429, { error: { message: 'free-models-per-day' } }) });
  assert.deepEqual(laneOutcomes().openrouter_free, { answered: 0, empty: 0, timeout: 0, error: 0, limited: 1 }, 'a daily 429 is the quota story, not an empty lane');
  assert.equal(outcomeOfStatus('cut short by the call budget'), null, 'a call cut short by the budget says nothing about the lane');
  assert.equal(outcomeOfStatus('empty some reason'), 'empty');
});

test('a lane is dead only when 3+ counted calls and more than half were empty or timed out', () => {
  const o = (x) => ({ answered: 0, empty: 0, timeout: 0, error: 0, limited: 0, ...x });
  assert.equal(LANE_MIN_CALLS, 3);
  assert.equal(deadLanes({ a: o({ empty: 2 }) }).length, 0, 'two calls is too few to say');
  assert.equal(deadLanes({ a: o({ empty: 3 }) }).length, 1);
  assert.equal(deadLanes({ a: o({ timeout: 3 }) }).length, 1, 'a lane that only times out answers nothing too');
  assert.equal(deadLanes({ a: o({ answered: 2, empty: 2 }) }).length, 0, 'exactly half is not most');
  assert.equal(deadLanes({ a: o({ answered: 1, empty: 2 }) }).length, 1, 'two of three is most');
  assert.equal(deadLanes({ a: o({ answered: 3, empty: 1 }) }).length, 0, 'a lane that mostly answers is fine');
  assert.equal(deadLanes({ a: o({ empty: 1, limited: 40 }) }).length, 0, '429s are not counted as calls');
  assert.equal(deadLanes({ a: o({ error: 5 }) }).length, 0, 'HTTP errors are visible already and are not "silent"');
  assert.equal(deadLanes({}).length, 0);
  assert.equal(deadLanes(undefined).length, 0);
  assert.equal(laneEmptyLine('x.com', { a: o({ answered: 5 }) }), null);
  assert.match(laneEmptyLine('heavenlyhello.co', { openrouter_free: o({ empty: 4, answered: 1 }) }), /^NAMED STOP \[LANE_EMPTY\] heavenlyhello\.co: openrouter_free answered 1 of 5 calls \(4 empty, 0 timed out, 0 errors\)/);
  assert.equal(laneCensus({}), 'none');
  assert.equal(laneCensus({ openrouter_free: o({ answered: 3, empty: 4 }) }), 'openrouter_free:3a/4e/0t/0x/0l');
  assert.equal(laneCensus({ gemini_free: o({}), openrouter_free: o({ answered: 1 }) }), 'openrouter_free:1a/0e/0t/0x/0l', 'a lane that was only walked past is not listed');
  assert.equal(laneCensus({ gemini_free: o({}) }), 'none');
  assert.ok(KNOWN.includes('LANE_EMPTY'), 'the stop reaches Open Loops through report-stops');
});

// The real path: run() -> build -> freeChat -> the reader -> a fake OpenRouter. No stubbed chat answer.
const realChat = (fetchImpl) => (a) => freeChat({ ...a, plan: PLAN(), env, apiKey: 'k', fetchImpl, sleepImpl: async () => {} });

test('run(): an OpenRouter lane that answers empty makes the run red with LANE_EMPTY, counts on the census, ledger intact', async () => {
  resetLanes();
  const root = site();
  const r = await run({ root, now: NOW, 'global-mode': 'normal', stage: 'build', fetchImpl: fakeFetch(), chat: realChat(async () => ok('')) });
  const o = laneOutcomes().openrouter_free;
  assert.ok(o.empty >= LANE_MIN_CALLS && o.answered === 0, `lane saw empty answers: ${JSON.stringify(o)}`);
  assert.match(r.census, / lanes=openrouter_free:0a\/\d+e\/0t\/0x\/0l/);
  assert.match(r.laneStop, /^NAMED STOP \[LANE_EMPTY\]/);
  assert.ok(r.report.notes.some((n) => /NAMED STOP \[LANE_EMPTY\]/.test(n)), 'the stop is in the report notes (job summary)');
  const stop = exitFor(r);
  assert.equal(stop?.stopCode, 'LANE_EMPTY');
  assert.equal(stop?.code, EXIT.LANE_EMPTY);
  assert.deepEqual(stopsInLog(`${stop.message}\n`).map((s) => s.code), ['LANE_EMPTY']);
  assert.ok(fs.existsSync(`${root}/data/search-loop/runs.json`), 'the ledger was written before the run goes red');
  resetLanes();
});

test('run(): a lane that answers is no stop, and its counts are on the census', async () => {
  resetLanes();
  const root = site();
  const good = goodChat();
  const fetchOr = async (u, init) => { const r = await good({ messages: JSON.parse(init.body).messages }); return r.ok ? ok(r.answer) : ok(''); };
  const r = await run({ root, now: NOW, 'global-mode': 'normal', stage: 'build', fetchImpl: fakeFetch(), chat: realChat(fetchOr) });
  assert.equal(r.laneStop, null);
  assert.equal(laneOutcomes().openrouter_free.empty, 0);
  assert.match(r.census, / lanes=openrouter_free:[1-9]\d*a\/0e\/0t\/0x\/0l /);
  assert.equal(exitFor(r)?.stopCode ?? null, null);
  resetLanes();
});

test('the caller workflow still commits the ledger on exit 5 before the run goes red', () => {
  const yml = fs.readFileSync(new URL('../.github/workflows/search-loop.yml', import.meta.url), 'utf8');
  const steps = yml.split(/\n      - name: /).slice(1).map((s) => ({ name: s.split('\n')[0], body: s }));
  const commit = steps.find((s) => /^Commit and push/.test(s.name));
  const cond = (commit.body.match(/\n\s+if: (.*)/) || [])[1] || '';
  const clauses = [...cond.matchAll(/steps\.engine\.outputs\.exit_code\s*(==|!=)\s*'(\d+)'/g)];
  assert.ok(clauses.length > 0);
  const holdsFor = (code) => clauses.every(([, op, v]) => (op === '==' ? String(code) === v : String(code) !== v));
  assert.equal(holdsFor(EXIT.LANE_EMPTY), true, `commit step runs on exit ${EXIT.LANE_EMPTY}: ${cond}`);
  assert.equal(holdsFor(EXIT.PROBLEMS), false, 'sanity: the evaluator sees the exit-1 skip');
});
