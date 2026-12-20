// Tier (v1.25.0): her own sites first, friends' and clients' sites only on what is left.
// Own and missing tier are unchanged; friend loses Gemini, stops Workers AI at 6,000 neurons
// (and 1,500 in one run), runs 40-79 minutes after the cron and defaults to slow.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { freeRead, resetFreeReader, readerState, routeFor, worstNeurons, WORKERS_MAIN } from '../src/free-reader.mjs';
import { freeChat, resetLanes, getEngineTier } from '../src/llm.mjs';
import { loadConfig, checkConfig } from '../src/config.mjs';
import { tierRules, TIER_RULES } from '../src/tier.mjs';
import { run, staggerMinutes } from '../bin/search-loop.mjs';
import { checkReport } from '../src/report.mjs';
import { PLAN, S } from './plan-fixture.mjs';
import { site, fakeFetch, goodChat, NOW } from './harness.mjs';

const J = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const usage = (n) => J(200, { data: { viewer: { accounts: [{ aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: n } }] }] } } });
const msgs = [{ role: 'user', content: 'TEST question' }];
const quiet = { log: () => {}, sleepImpl: async () => {} };
function net(route) {
  const calls = [];
  const f = async (u) => { const s = String(u); calls.push(s); for (const [k, h] of Object.entries(route)) if (s.includes(k)) return h(); return J(404, {}); };
  f.calls = calls; return f;
}
const gem = () => J(200, { choices: [{ message: { content: 'gemini answer' } }] });
const orr = () => J(200, { choices: [{ message: { content: 'openrouter answer' } }], model: 'or/a:free' });
beforeEach(() => resetFreeReader({ plan: true }));

test('README time limits match the scheduled loop job timeout', () => {
  const workflow = fs.readFileSync(new URL('../.github/workflows/search-loop.yml', import.meta.url), 'utf8');
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const loopJob = workflow.match(/^  loop:\n(?:^ {4}.*\n|^\n)*/m)?.[0];
  const timeout = loopJob?.match(/^    timeout-minutes: (\d+)$/m)?.[1];
  assert.ok(timeout, 'loop job must declare a timeout');
  const timeLimits = readme.split('\n').find((line) => line.startsWith('- **Time limits'));
  assert.ok(timeLimits, 'README must document time limits');
  assert.equal(timeLimits.match(/job itself times out at (\d+) min/)?.[1], timeout);
});

test('own tier and a missing tier keep Gemini first, exactly as before', async () => {
  for (const tier of [undefined, null, 'own']) {
    resetFreeReader();
    const f = net({ generativelanguage: gem, openrouter: orr });
    const r = await freeRead({ kind: 4, tier, messages: msgs, plan: PLAN(), fetchImpl: f, env: { GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'k' }, ...quiet });
    assert.equal(r.lane, 'gemini_free', `tier ${tier}`);
  }
  assert.equal(routeFor(PLAN(), 4).find((s) => s.lane === 'gemini_free').skip, null);
});

test('friend tier is refused the Gemini lane and is served by OpenRouter :free; Gemini is never called', async () => {
  const f = net({ generativelanguage: gem, openrouter: orr });
  const r = await freeRead({ kind: 4, tier: 'friend', messages: msgs, plan: PLAN(), fetchImpl: f, env: { GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'k' }, ...quiet });
  assert.equal(r.ok, true); assert.equal(r.lane, 'openrouter_free');
  assert.equal(f.calls.filter((u) => u.includes('generativelanguage')).length, 0, 'no Gemini request');
  assert.match(routeFor(PLAN(), 4, 'friend').find((s) => s.lane === 'gemini_free').skip, /kept for her own sites/);
});

test('friend with only a Gemini key gets nothing (waits), never a Gemini answer', async () => {
  const f = net({ generativelanguage: gem });
  const r = await freeRead({ kind: 4, tier: 'friend', messages: msgs, plan: PLAN(), fetchImpl: f, env: { GEMINI_API_KEY: 'g' }, ...quiet });
  assert.equal(r.ok, false);
  assert.equal(f.calls.filter((u) => u.includes('generativelanguage')).length, 0);
});

test('an unreadable tier value is treated as friend in the reader: it never takes from own sites', async () => {
  for (const tier of ['frend', 'FRIEND', '', 7, {}]) {
    resetFreeReader();
    const f = net({ generativelanguage: gem, openrouter: orr });
    const r = await freeRead({ kind: 4, tier, messages: msgs, plan: PLAN(), fetchImpl: f, env: { GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'k' }, ...quiet });
    assert.equal(r.lane, 'openrouter_free', `tier ${JSON.stringify(tier)}`);
  }
  assert.equal(tierRules('frend'), TIER_RULES.friend);
});

test('Workers AI main: friend stops at 6,000 neurons of the day, own keeps going to 9,000', async () => {
  const p = PLAN(); p.kinds[3].order = [S('workers_ai_main')];
  const worst = worstNeurons(WORKERS_MAIN.rates[p.models.workers_ai], msgs, 1024);
  assert.ok(worst > 100 && worst < 400, `worst ${worst}`);
  const env = { CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'c' };
  const go = async (tier, used) => {
    resetFreeReader();
    let runs = 0;
    const f = net({ '/graphql': () => usage(used), '/ai/run/': () => { runs++; return J(200, { result: { response: 'w' } }); } });
    const r = await freeRead({ kind: 3, tier, messages: msgs, plan: p, fetchImpl: f, env, ...quiet });
    return { runs, r };
  };
  // exactly at the line: used + worst == 6,000 is allowed; one neuron more is refused
  assert.equal((await go('friend', 6000 - worst)).runs, 1, 'friend just under 6,000 still runs');
  const over = await go('friend', 6000 - worst + 1);
  assert.equal(over.runs, 0, 'friend over 6,000 makes no Workers AI call');
  assert.match(readerState.closed.workers_ai_main, /friend tier ceiling/);
  // the same usage is fine for own and for a missing tier (they stop at 9,000)
  for (const tier of ['own', undefined]) assert.equal((await go(tier, 6000 - worst + 1)).runs, 1, `tier ${tier}`);
  assert.equal((await go('own', 9000 - worst)).runs, 1);
  assert.equal((await go('own', 9000 - worst + 1)).runs, 0);
});

test('Workers AI main: a friend run spends at most 1,500 neurons; own has no per-run share', async () => {
  const p = PLAN(); p.kinds[3].order = [S('workers_ai_main')];
  const env = { CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'c' };
  const worst = worstNeurons(WORKERS_MAIN.rates[p.models.workers_ai], msgs, 3500);
  const calls = Math.floor(TIER_RULES.friend.workersRunShare / worst);
  assert.ok(calls >= 1 && calls < 4, `${calls} calls fit`);
  for (const [tier, want] of [['friend', calls], ['own', calls + 2]]) {
    resetFreeReader();
    let runs = 0;
    const f = net({ '/graphql': () => usage(0), '/ai/run/': () => { runs++; return J(200, { result: { response: 'w' } }); } });
    for (let i = 0; i < calls + 2; i++) await freeRead({ kind: 3, tier, messages: msgs, maxTokens: 3500, plan: p, fetchImpl: f, env, ...quiet });
    assert.equal(runs, want, `${tier} made ${runs} Workers AI calls`);
  }
  assert.match(readerState.closed.workers_ai_main || 'own is never closed', /own is never closed/);
});

test('an unreadable usage figure still fails closed for friend (the lane waits)', async () => {
  const p = PLAN(); p.kinds[3].order = [S('workers_ai_main')];
  let runs = 0;
  const f = net({ '/graphql': () => J(200, { errors: [{ message: 'not authorized' }] }), '/ai/run/': () => { runs++; return J(200, { result: { response: 'w' } }); } });
  const r = await freeRead({ kind: 3, tier: 'friend', messages: msgs, plan: p, fetchImpl: f, env: { CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'c' }, ...quiet });
  assert.equal(r.ok, false); assert.equal(runs, 0);
});

test('config: a missing tier is own and nothing else changes; friend defaults to slow; a bad tier is refused', () => {
  const root = site();
  const read = (extra, drop) => {
    const raw = JSON.parse(fs.readFileSync(`${root}/search-loop.config.json`, 'utf8'));
    delete raw.tier; delete raw.mode; Object.assign(raw, extra);
    fs.writeFileSync(`${root}/search-loop.config.json`, JSON.stringify(raw));
    return loadConfig('search-loop.config.json', root);
  };
  const none = read({});
  assert.deepEqual(none.problems, []); assert.equal(none.cfg.tier, 'own'); assert.equal(none.cfg.mode, 'normal');
  const own = read({ tier: 'own' }); assert.equal(own.cfg.mode, 'normal');
  const friend = read({ tier: 'friend' }); assert.deepEqual(friend.problems, []); assert.equal(friend.cfg.tier, 'friend'); assert.equal(friend.cfg.mode, 'slow');
  assert.equal(read({ tier: 'friend', mode: 'off' }).cfg.mode, 'off', 'a site may still go lower');
  assert.equal(read({ tier: 'friend', mode: 'normal' }).cfg.mode, 'normal', 'an explicit mode is the owner\'s call');
  for (const tier of ['frend', 'Friend', '', null, 1, 'friends']) {
    assert.ok(read({ tier }).problems.some((p) => /^tier must be/.test(p)), `tier ${JSON.stringify(tier)} is refused`);
  }
  assert.ok(checkConfig({}).length > 0);
});

test('friend sites wait 40-79 minutes after the cron, own sites 0-39; the same hash for both', () => {
  const sites = ['a.com', 'b.com', 'c.com', 'd.com', 'e.com', 'f.com', 'horselegalguide.com'];
  for (const s of sites) {
    assert.ok(staggerMinutes(s, 'own') >= 0 && staggerMinutes(s, 'own') < 40);
    assert.ok(staggerMinutes(s, 'friend') >= 40 && staggerMinutes(s, 'friend') < 80);
    assert.equal(staggerMinutes(s, 'friend'), staggerMinutes(s, 'own') + 40);
    assert.equal(staggerMinutes(s), staggerMinutes(s, 'own'), 'no tier = own');
  }
  assert.ok(Math.max(...sites.map((s) => staggerMinutes(s, 'own'))) < Math.min(...sites.map((s) => staggerMinutes(s, 'friend'))), 'every own site starts before any friend site');
});

test('the real run reads the tier from the site config: it sets the engine tier and the report names it', async () => {
  const go = async (cfg) => run({ root: site({ cfg }), now: NOW, 'global-mode': 'normal', fetchImpl: fakeFetch({}), chat: goodChat() });
  const friend = await go({ tier: 'friend' });
  assert.equal(getEngineTier(), 'friend'); assert.equal(friend.report.tier, 'friend'); assert.deepEqual(checkReport(friend.report), []);
  assert.equal(friend.mode, 'slow', 'friend with no mode of its own runs slow');
  // the engine's own model call now refuses Gemini for this process
  resetLanes();
  const f = net({ generativelanguage: gem, openrouter: orr });
  const r = await freeChat({ plan: PLAN(), env: { GEMINI_API_KEY: 'g' }, messages: msgs, apiKey: 'k', sleepImpl: async () => {}, fetchImpl: f });
  assert.equal(r.ok, true); assert.match(r.model, /^openrouter_free:/); assert.equal(f.calls.filter((u) => u.includes('generativelanguage')).length, 0);
  const own = await go({});
  assert.equal(getEngineTier(), 'own'); assert.equal(own.report.tier, 'own'); assert.equal(own.mode, 'normal');
  resetLanes();
  const g = net({ generativelanguage: gem, openrouter: orr });
  assert.equal((await freeChat({ plan: PLAN(), env: { GEMINI_API_KEY: 'g' }, messages: msgs, apiKey: 'k', sleepImpl: async () => {}, fetchImpl: g })).model, 'gemini_free:gem-a');
});

test('a report with an unreadable tier is refused by the report check', () => {
  assert.ok(checkReport({ tier: 'frend' }).some((p) => /tier must be own or friend/.test(p)));
});
