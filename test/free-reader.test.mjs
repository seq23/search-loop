// The one free reader: walks the plan's kind order, $0 lanes only, named stops, never a paid model.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { freeRead, checkFree, loadPlan, planErrors, routeFor, resetFreeReader, readerState, PaidCostError, PLAN_URL, MAIN_CLOUDFLARE_ACCOUNT_ID } from '../src/free-reader.mjs';

import { PLAN, S } from './plan-fixture.mjs';
const J = (status, body, h = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...h } });
const ok = (text, extra = {}) => J(200, { choices: [{ message: { content: text } }], ...extra });
const usage = (n) => J(200, { data: { viewer: { accounts: [{ aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: n } }] }] } } });
// fetch that answers by URL and records every call.
function net(route) {
  const calls = [];
  const f = async (u, init = {}) => { const s = String(u); calls.push({ url: s, auth: init.headers?.authorization, body: init.body ? JSON.parse(init.body) : null }); for (const [k, h] of Object.entries(route)) if (s.includes(k)) return h(s, init, calls); return J(500, { error: { message: `unrouted ${s}` } }); };
  f.calls = calls; return f;
}
const quiet = { log: () => {}, sleepImpl: async () => {} };
const msgs = [{ role: 'user', content: 'TEST question' }];
beforeEach(() => resetFreeReader({ plan: true }));

test('plan unreadable -> MODEL_PLAN_UNREADABLE, and no model is called', async () => {
  for (const f of [net({}), net({ 'raw.githubusercontent.com': () => new Response('nope', { status: 404 }) }), net({ 'raw.githubusercontent.com': () => new Response('{"version":1', { status: 200 }) }), async () => { throw new Error('getaddrinfo ENOTFOUND'); }]) {
    resetFreeReader({ plan: true });
    const r = await freeRead({ kind: 4, messages: msgs, fetchImpl: f, env: { GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'k' }, ...quiet });
    assert.equal(r.ok, false); assert.equal(r.stop, 'MODEL_PLAN_UNREADABLE');
    if (f.calls) assert.deepEqual(f.calls.map((c) => c.url), [PLAN_URL], 'only the plan was asked for');
  }
  const bad = PLAN(); bad.models.openrouter_free = ['paid/model'];
  const r = await freeRead({ kind: 4, messages: msgs, plan: bad, fetchImpl: net({}), env: { OPENROUTER_API_KEY: 'k' }, ...quiet });
  assert.equal(r.stop, 'MODEL_PLAN_UNREADABLE'); assert.match(r.reason, /not a :free slug/);
});

test('the plan is read from boss-os main and cached for the process', async () => {
  const f = net({ 'raw.githubusercontent.com': () => J(200, PLAN()), generativelanguage: () => ok('hi') });
  await freeRead({ kind: 4, messages: msgs, fetchImpl: f, env: { GEMINI_API_KEY: 'g' }, ...quiet });
  await freeRead({ kind: 4, messages: msgs, fetchImpl: f, env: { GEMINI_API_KEY: 'g' }, ...quiet });
  assert.equal(f.calls.filter((c) => c.url === PLAN_URL).length, 1);
  assert.equal(PLAN_URL, 'https://raw.githubusercontent.com/seq23/boss-os/main/src/shared/models/chains.json');
  assert.deepEqual(planErrors(await loadPlan({ fetchImpl: f })), []);
});

test('unknown kind and the LP kind are refused, never read on another order', async () => {
  const f = net({ generativelanguage: () => ok('should not run') });
  assert.equal((await freeRead({ kind: 9, messages: msgs, plan: PLAN(), fetchImpl: f, env: { GEMINI_API_KEY: 'g' }, ...quiet })).stop, 'UNKNOWN_KIND');
  assert.equal((await freeRead({ kind: 'wpos_lp', messages: msgs, plan: PLAN(), fetchImpl: f, env: { GEMINI_API_KEY: 'g' }, ...quiet })).stop, 'KIND_NOT_SERVED');
  assert.equal(f.calls.length, 0);
  assert.equal(routeFor(PLAN(), 'public_bulk')[0].kind, '4', 'a kind may be named');
});

test('kind 4 walks the plan order: Gemini first, Mac and paid lanes skipped by name and logged', async () => {
  const lines = [];
  const f = net({ generativelanguage: () => ok('gemini answer') });
  const r = await freeRead({ kind: 4, messages: msgs, plan: PLAN(), fetchImpl: f, env: { GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'k' }, log: (l) => lines.push(l) });
  assert.equal(r.ok, true); assert.equal(r.lane, 'gemini_free'); assert.equal(r.model, 'gem-a'); assert.equal(r.text, 'gemini answer');
  assert.equal(f.calls[0].body.model, 'gem-a', 'the model id comes from the plan');
  const steps = routeFor(PLAN(), 4);
  assert.deepEqual(steps.map((s) => [s.lane, !!s.skip]), [['gemini_free', false], ['openrouter_free', false], ['agy_gemini', true], ['claude_seat', true], ['claude_api', true]]);
  assert.match(steps[4].skip, /owner session/);
});

test('Gemini key pool: a 429 cools that key and the next key answers; the next read starts on the next key; keys never logged', async () => {
  const lines = [];
  const f = net({ generativelanguage: (_u, init) => (init.headers.authorization === 'Bearer key-one' ? J(429, { error: { message: 'Resource exhausted' } }) : ok('from two')) });
  const env = { GEMINI_API_KEY: 'key-one', AP_GEMINI_API_KEY: 'key-two' };
  const r = await freeRead({ kind: 4, messages: msgs, plan: PLAN(), fetchImpl: f, env, log: (l) => lines.push(l), sleepImpl: async () => {} });
  assert.equal(r.ok, true); assert.equal(r.text, 'from two');
  assert.ok(readerState.keyCool.GEMINI_API_KEY > Date.now() + 9 * 60000, 'cooled for the plan cooldownMinutes');
  assert.ok(!JSON.stringify([lines, r.attempts]).includes('key-one'), 'a key value never appears in a log or attempt');
});

test('every lane rate-limited for the day -> NO_FREE_MODEL, rate-limited, and no paid lane is asked', async () => {
  const f = net({ generativelanguage: () => J(429, [{ error: { message: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' } }]), 'openrouter.ai': () => J(429, { error: { message: 'Rate limit exceeded: free-models-per-day' } }) });
  const r = await freeRead({ kind: 4, messages: msgs, plan: PLAN(), fetchImpl: f, env: { GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'k', ANTHROPIC_API_KEY: 'sk' }, ...quiet });
  assert.equal(r.ok, false); assert.equal(r.stop, 'NO_FREE_MODEL'); assert.equal(r.rateLimited, true);
  assert.ok(f.calls.every((c) => /generativelanguage|openrouter\.ai/.test(c.url)), 'only $0 lanes were called');
  assert.equal(f.calls.filter((c) => c.url.includes('openrouter')).length, 1, 'a used-up day closes the lane at once');
});

test('the OpenRouter request switches reasoning off (a thinking :free model otherwise answers empty or times out)', async () => {
  const f = net({ 'openrouter.ai': () => ok('an answer') });
  const r = await freeRead({ kind: 4, messages: msgs, plan: PLAN(), fetchImpl: f, env: { OPENROUTER_API_KEY: 'k' }, ...quiet });
  assert.equal(r.ok, true);
  assert.deepEqual(f.calls[0].body.reasoning, { enabled: false });
});

// The whole request, field by field (23 Dec 2026, after v1.18.0 silently dropped `reasoning` and nothing noticed for weeks):
// a field added, dropped or changed here changes what every friend site's page-writing lane does, so it is pinned in full.
test('the OpenRouter request body is exactly the pinned contract', async () => {
  const f = net({ 'openrouter.ai': () => ok('an answer') });
  const r = await freeRead({ kind: 4, messages: msgs, plan: PLAN(), fetchImpl: f, env: { OPENROUTER_API_KEY: 'k' }, maxTokens: 321, temperature: 0.25, ...quiet });
  assert.equal(r.ok, true);
  assert.equal(f.calls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.deepEqual(f.calls[0].body, {
    model: 'or/a:free',
    messages: msgs,
    max_tokens: 321,
    temperature: 0.25,
    usage: { include: true },
    reasoning: { enabled: false },
    provider: { max_price: { prompt: 0, completion: 0 }, allow_fallbacks: true },
  });
});

test('a per-minute 429 backs off and the next round answers', async () => {
  let n = 0; const waits = [];
  const f = net({ 'openrouter.ai': () => (++n <= 2 ? J(429, { error: { message: 'slow down' } }, { 'retry-after': '7' }) : ok('after backoff')) });
  const r = await freeRead({ kind: 4, messages: msgs, plan: PLAN(), fetchImpl: f, env: { OPENROUTER_API_KEY: 'k' }, log: () => {}, sleepImpl: async (ms) => waits.push(ms) });
  assert.equal(r.ok, true); assert.equal(r.text, 'after backoff'); assert.deepEqual(waits, [7000]);
});

test('a reported cost or a model off the plan throws PaidCostError; the request carries max_price 0', async () => {
  const f = net({ 'openrouter.ai': () => ok('x', { usage: { cost: 0.0001 } }) });
  await assert.rejects(freeRead({ kind: 4, messages: msgs, plan: PLAN(), fetchImpl: f, env: { OPENROUTER_API_KEY: 'k' }, ...quiet }), (e) => e instanceof PaidCostError && e.code === 'PAID_COST_REPORTED');
  assert.deepEqual(f.calls[0].body.provider.max_price, { prompt: 0, completion: 0 });
  resetFreeReader();
  const g = net({ 'openrouter.ai': () => ok('x', { model: 'openai/gpt-paid' }) });
  await assert.rejects(freeRead({ kind: 4, messages: msgs, plan: PLAN(), fetchImpl: g, env: { OPENROUTER_API_KEY: 'k' }, ...quiet }), PaidCostError);
  resetFreeReader();
  const h = net({ 'openrouter.ai': () => ok('fine', { model: 'or/a', usage: { cost: 0 } }) });
  assert.equal((await freeRead({ kind: 4, messages: msgs, plan: PLAN(), fetchImpl: h, env: { OPENROUTER_API_KEY: 'k' }, ...quiet })).ok, true, 'the slug without :free is on the list');
});

test('a refused OpenRouter key closes that lane; a plan that makes a lane paid turns it off', async () => {
  const p = PLAN(); p.kinds[4].order = [S('openrouter_free'), S('gemini_free')];
  const f = net({ 'openrouter.ai': () => J(401, { error: { message: 'User not found' } }), generativelanguage: () => ok('gemini') });
  const r = await freeRead({ kind: 4, messages: msgs, plan: p, fetchImpl: f, env: { OPENROUTER_API_KEY: 'k', GEMINI_API_KEY: 'g' }, ...quiet });
  assert.equal(r.lane, 'gemini_free'); assert.match(readerState.closed.openrouter_free, /refused the key/);
  assert.equal(f.calls.filter((c) => c.url.includes('openrouter')).length, 1);
  resetFreeReader();
  const paid = PLAN(); paid.lanes.openrouter_free.pay = 'capped';
  const g = net({ 'openrouter.ai': () => ok('should not run') });
  const r2 = await freeRead({ kind: 4, messages: msgs, plan: paid, fetchImpl: g, env: { OPENROUTER_API_KEY: 'k' }, ...quiet });
  assert.equal(r2.ok, false); assert.equal(g.calls.length, 0);
});

test('no credential for any $0 lane -> FREE_MODEL_KEY_MISSING; a kind with no $0 lane -> NO_FREE_MODEL', async () => {
  const r = await freeRead({ kind: 3, messages: msgs, plan: PLAN(), fetchImpl: net({}), env: {}, ...quiet });
  assert.equal(r.stop, 'FREE_MODEL_KEY_MISSING'); assert.match(r.reason, /GEMINI_API_KEY/); assert.match(r.reason, /OPENROUTER_API_KEY/);
  const r2 = await freeRead({ kind: 2, messages: msgs, plan: PLAN(), fetchImpl: net({}), env: { OPENROUTER_API_KEY: 'k' }, ...quiet });
  assert.equal(r2.stop, 'NO_FREE_MODEL'); assert.match(r2.reason, /no \$0 lane/);
});

test('Workers AI: CF2 refused when it is the main account; main account fails closed without a usage read and stops at its free allowance', async () => {
  const p = PLAN(); p.kinds[3].order = [S('workers_ai_cf2'), S('workers_ai_main')];
  let runs = 0;
  const f = net({ '/graphql': () => J(200, { errors: [{ message: 'not authorized' }] }), '/ai/run/': () => { runs++; return J(200, { result: { response: 'w' } }); } });
  const r = await freeRead({ kind: 3, messages: msgs, plan: p, fetchImpl: f, env: { CF2_ACCOUNT_ID: MAIN_CLOUDFLARE_ACCOUNT_ID, CF2_WORKERS_AI_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'c' }, ...quiet });
  assert.equal(r.ok, false); assert.equal(runs, 0, 'no Workers AI call');
  assert.match(readerState.closed.workers_ai_cf2, /billed main account/); assert.match(readerState.closed.workers_ai_main, /fails closed/);
  resetFreeReader();
  const g = net({ '/graphql': () => usage(8900), '/ai/run/': () => { runs++; return J(200, { result: { response: 'w' } }); } });
  await freeRead({ kind: 3, messages: msgs, plan: p, fetchImpl: g, env: { CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'c' }, ...quiet });
  assert.equal(runs, 0); assert.match(readerState.closed.workers_ai_main, /allowance is used/);
  resetFreeReader();
  const h = net({ '/graphql': () => usage(100), '/ai/run/': () => J(200, { result: { response: 'main answer' } }) });
  const r3 = await freeRead({ kind: 3, messages: msgs, plan: p, fetchImpl: h, env: { CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'c', CLOUDFLARE_WORKERS_AI_TOKEN: 'ai' }, ...quiet });
  assert.equal(r3.lane, 'workers_ai_main'); assert.equal(h.calls.find((c) => c.url.includes('/ai/run/')).auth, 'Bearer ai');
  resetFreeReader();
  const q = net({ '/ai/run/': () => J(429, { errors: [{ message: 'you have used up your daily free allocation of 10,000 neurons' }] }) });
  const r4 = await freeRead({ kind: 3, messages: msgs, plan: { ...p, kinds: { 3: { name: 'reading', order: [S('workers_ai_cf2')] } } }, fetchImpl: q, env: { CF2_ACCOUNT_ID: 'cf2', CF2_WORKERS_AI_TOKEN: 't' }, ...quiet });
  assert.equal(r4.stop, 'NO_FREE_MODEL'); assert.equal(r4.rateLimited, true);
});

test('checkFree: a priced OpenRouter model or unreadable pricing fails; a ping is a marked TEST read', async () => {
  const plan = PLAN();
  const models = (pricing) => net({ 'raw.githubusercontent.com': () => J(200, plan), '/api/v1/models': () => J(200, { data: [{ id: 'or/a:free', pricing }, { id: 'or/b:free', pricing: { prompt: '0', completion: '0' } }] }) });
  assert.equal((await checkFree({ kind: 4, fetchImpl: models({ prompt: '0', completion: '0' }) })).ok, true);
  resetFreeReader({ plan: true });
  const priced = await checkFree({ kind: 4, fetchImpl: models({ prompt: '0.000001', completion: '0' }) });
  assert.equal(priced.ok, false); assert.match(priced.problems[0], /pricing\.prompt/);
  resetFreeReader({ plan: true });
  const allGone = await checkFree({ kind: 4, fetchImpl: net({ 'raw.githubusercontent.com': () => J(200, plan), '/api/v1/models': () => J(200, { data: [{ id: 'or/a:free', pricing: { prompt: '0', completion: '0' } }].slice(1).concat([{ id: 'x/y:free', pricing: {} }]) }) }) });
  assert.equal(allGone.ok, false); assert.match(allGone.problems.join(' '), /openrouter_free can never answer/);
  resetFreeReader({ plan: true });
  const down = await checkFree({ kind: 4, fetchImpl: net({ 'raw.githubusercontent.com': () => J(200, plan) }) });
  assert.equal(down.ok, false); assert.match(down.problems[0], /\$0 is not proven/);
  resetFreeReader({ plan: true });
  let asked = null;
  const pinged = await checkFree({ kind: 4, ping: true, fetchImpl: models({ prompt: '0', completion: '0' }), read: async (a) => { asked = a.prompt; return { ok: false, stop: 'NO_FREE_MODEL', reason: 'out' } } });
  assert.equal(pinged.ok, false); assert.match(asked, /^TEST /);
  resetFreeReader({ plan: true });
  assert.equal((await checkFree({ kind: 4, fetchImpl: async () => { throw new Error('offline'); } })).receipt.stop, 'MODEL_PLAN_UNREADABLE');
});

test('CLI: bad stdin is exit 2 with a named stop, never exit 0', () => {
  const r = spawnSync(process.execPath, ['bin/free-read.mjs', '--stdin'], { input: 'not json', encoding: 'utf8' });
  assert.equal(r.status, 2); assert.equal(JSON.parse(r.stdout).stop, 'BAD_INPUT');
  const u = spawnSync(process.execPath, ['bin/free-read.mjs'], { encoding: 'utf8' });
  assert.equal(u.status, 2);
});
