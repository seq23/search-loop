// The ONE free model reader for code that runs off her Mac (GitHub Actions, plain `node`).
//
// The model plan (her yes 4 Dec 2026, "go with draft 3") lives in ONE file: boss-os
// src/shared/models/chains.json. This reader fetches it from boss-os main at run time and
// walks a kind's `order` first -> last. No repo keeps its own model list or order: every
// lane, model id and Gemini key name below comes from the plan.
//
// Lanes this reader runs (all $0):
//   gemini_free      Google AI Studio free tier; the plan's geminiKeyPool names the keys,
//                    rotated per read and cooled on 429 for the plan's cooldownMinutes.
//   workers_ai_cf2   the second Cloudflare account (CF2_ACCOUNT_ID + CF2_WORKERS_AI_TOKEN),
//                    which has no Workers Paid plan, so it stops itself at the allowance.
//                    Refused when that id is the main (billed) account.
//   workers_ai_main  the main account, only inside its free daily allowance: today's neurons
//                    are read from Cloudflare analytics before every call and the lane fails
//                    closed when they cannot be read (overage is billed).
//   openrouter_free  `:free` slugs only, max_price 0; a reported cost or an answer from a
//                    model not on the plan throws PaidCostError.
// Lanes it skips, by name: the Mac-only lanes (agy, codex), the Claude seat (her plan, never
// from a site script) and claude_api (its ledger needs the Boss OS owner session).
//
// A plan that cannot be read is the named stop MODEL_PLAN_UNREADABLE: there is no default list.
import { setTimeout as delay } from 'node:timers/promises';
import { tierRules, tierName } from './tier.mjs';

export const PLAN_URL = 'https://raw.githubusercontent.com/seq23/boss-os/main/src/shared/models/chains.json';
export const MAIN_CLOUDFLARE_ACCOUNT_ID = '8d147e242033699dd37c6f5a451f48d2';
export const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
export const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
export const OPENROUTER_MODELS = 'https://openrouter.ai/api/v1/models';

// Time limits (ms): one request, and one whole read across lanes, models and backoff.
export const LIMITS = { requestMs: 90000, callMs: 4 * 60000 };
export const BACKOFF = { rounds: 3, maxWaitS: 120, budgetS: 360 };

// Workers AI on the main account bills past 10,000 neurons a day. The reader stops at
// ACCOUNT_CEILING (all models together, read live) and refuses a model with no rate here.
// Rates: developers.cloudflare.com/workers-ai/platform/pricing (Dec 2026).
export const WORKERS_MAIN = { accountCeiling: 9000, rates: { '@cf/meta/llama-3.3-70b-instruct-fp8-fast': { in: 26668, out: 204805 } } };

// The lanes this reader can run, and the `pay` the plan must give each one. A plan that
// changes a lane's pay (say openrouter_free to "capped") turns the lane off here.
const RUNNABLE = { gemini_free: 'free', workers_ai_cf2: 'free', workers_ai_main: 'overage', openrouter_free: 'free' };

export class PaidCostError extends Error {
  constructor(message, detail) { super(message); this.name = 'PaidCostError'; this.code = 'PAID_COST_REPORTED'; this.detail = detail; }
}

// ---------------------------------------------------------------------------- the plan
let planCache = null;

/** Every reason `p` is not a plan this reader can walk. Empty means it is. Pure. */
export function planErrors(p) {
  const e = [];
  if (!p || typeof p !== 'object') return ['the plan is not a JSON object'];
  if (p.version !== 1) e.push(`version ${JSON.stringify(p.version)} is not 1`);
  for (const k of ['lanes', 'models', 'kinds']) if (!p[k] || typeof p[k] !== 'object') e.push(`${k} is missing`);
  if (e.length) return e;
  if (!(Number(p.cooldownMinutes) > 0)) e.push('cooldownMinutes is not a positive number');
  if (!Array.isArray(p.geminiKeyPool) || !p.geminiKeyPool.length || p.geminiKeyPool.some((n) => !/^[A-Z][A-Z0-9_]*$/.test(String(n)))) e.push('geminiKeyPool is not a list of key names');
  const m = p.models;
  if (!Array.isArray(m.gemini_free) || !m.gemini_free.length) e.push('models.gemini_free is not a list');
  if (!Array.isArray(m.openrouter_free) || !m.openrouter_free.length) e.push('models.openrouter_free is not a list');
  else for (const id of m.openrouter_free) if (!String(id).endsWith(':free')) e.push(`models.openrouter_free has ${id}, not a :free slug`);
  if (typeof m.workers_ai !== 'string' || !m.workers_ai) e.push('models.workers_ai is not a model id');
  for (const [id, k] of Object.entries(p.kinds)) {
    if (!Array.isArray(k?.order) || !k.order.length) { e.push(`kinds.${id}.order is empty`); continue; }
    for (const s of k.order) if (!Object.hasOwn(p.lanes, s?.lane)) e.push(`kinds.${id} names lane ${s?.lane}, which is not in lanes`);
  }
  return e;
}

/**
 * The plan, read from boss-os main once per process. Throws an Error with code
 * MODEL_PLAN_UNREADABLE when it cannot be fetched, parsed or walked.
 */
export async function loadPlan({ fetchImpl = fetch, url = PLAN_URL, timeoutMs = 20000, fresh = false } = {}) {
  if (planCache && !fresh && planCache.url === url) return planCache.plan;
  const unreadable = (why) => Object.assign(new Error(`MODEL_PLAN_UNREADABLE ${url}: ${why}`), { code: 'MODEL_PLAN_UNREADABLE' });
  let plan;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw unreadable(`HTTP ${res.status}`);
    plan = JSON.parse(await res.text());
  } catch (err) {
    if (err?.code === 'MODEL_PLAN_UNREADABLE') throw err;
    throw unreadable(String(err?.message || err).slice(0, 160));
  }
  const errors = planErrors(plan);
  if (errors.length) throw unreadable(errors.join('; '));
  planCache = { url, plan };
  return plan;
}

/** "3", 3, "reading" -> "3"; undefined -> "3" (the plan's default kind); unknown -> null. */
export function kindId(plan, kind) {
  if (kind === undefined || kind === null || kind === '') return '3';
  const id = String(kind);
  if (Object.hasOwn(plan.kinds, id)) return id;
  const byName = Object.entries(plan.kinds).find(([, k]) => k.name === id);
  return byName ? byName[0] : null;
}

/** Why this reader does not run a lane, or null when it does. */
export function skipWhy(plan, lane, tier) {
  const l = plan.lanes[lane] || {};
  if (lane === 'gemini_free' && !tierRules(tier).gemini) return `${tierName(tier)} tier: the Gemini free quota is kept for her own sites`;
  if (Object.hasOwn(RUNNABLE, lane)) return l.pay === RUNNABLE[lane] ? null : `the plan says pay=${l.pay}; this reader runs it only as ${RUNNABLE[lane]}`;
  if (lane === 'claude_api') return 'capped Claude API: its ledger needs the Boss OS owner session (Mac only)';
  if (l.where === 'mac') return 'Mac-only lane (signs in with a file on her Mac)';
  if (lane === 'claude_seat') return "her Claude seat: never from a site script";
  return `not a $0 lane (pay=${l.pay})`;
}

/** A kind's order with each step marked run or skipped. */
export function routeFor(plan, kind, tier) {
  const id = kindId(plan, kind);
  if (!id) return null;
  return plan.kinds[id].order.map((s) => ({ ...s, kind: id, skip: skipWhy(plan, s.lane, tier) }));
}

// ----------------------------------------------------------------------- run state
// Per process: a lane whose day is used is closed for the run; a model that timed out with
// its full turn is skipped for the run; a Gemini key that answered 429 cools for the plan's
// cooldownMinutes. Tests call resetFreeReader().
export const readerState = { closed: {}, slow: {}, keyCool: {}, keyDead: {}, cursor: 0, workersNeurons: 0, workersRun: 0, logged: new Set(), lanes: {} };
export function resetFreeReader({ plan = false } = {}) {
  Object.assign(readerState, { closed: {}, slow: {}, keyCool: {}, keyDead: {}, cursor: 0, workersNeurons: 0, workersRun: 0, logged: new Set(), lanes: {} });
  if (plan) planCache = null;
}

// Per-lane outcome of every request this process made, so a lane that answers nothing is seen on the
// run summary instead of only failing over (OpenRouter answered "" for weeks, 20 Dec 2026, unseen):
// answered, empty (HTTP 200, no text), timeout, error (HTTP error, bad body), limited (429 / allowance;
// the quota story, which NO_FREE_MODEL already names). "cut short by the call budget" says nothing about
// the lane and is not counted.
export const LANE_OUTCOMES = ['answered', 'empty', 'timeout', 'error', 'limited'];
export function outcomeOfStatus(status) {
  const s = String(status || '');
  if (/^cut short/.test(s)) return null;
  if (/^empty/.test(s)) return 'empty';
  if (/^timeout/.test(s)) return 'timeout';
  if (/429|allowance|quota/.test(s)) return 'limited';
  return 'error';
}
function tally(lane, answered, newAttempts) {
  const t = (readerState.lanes[lane] ||= Object.fromEntries(LANE_OUTCOMES.map((k) => [k, 0])));
  if (answered) t.answered++;
  for (const a of newAttempts) { if (a.lane !== lane) continue; const o = outcomeOfStatus(a.status); if (o) t[o]++; }
}
/** A copy of this process's per-lane outcome counts: { lane: { answered, empty, timeout, error, limited } }. */
export const laneOutcomes = () => Object.fromEntries(Object.entries(readerState.lanes).map(([k, v]) => [k, { ...v }]));

const defaultLog = (line) => process.stderr.write(`free-read: ${line}\n`);

async function post(fetchImpl, url, headers, body, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method: 'POST', signal: ctrl.signal, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const raw = await res.text();
    let payload;
    try { payload = JSON.parse(raw); } catch { payload = { _raw: `${res.headers.get('content-type') || '?'} "${raw.slice(0, 40)}"` }; }
    return { res, payload };
  } catch (e) {
    return { error: ctrl.signal.aborted ? `timed out after ${Math.round(timeoutMs / 1000)}s` : String(e?.message || e).slice(0, 120), timedOut: ctrl.signal.aborted };
  } finally { clearTimeout(t); }
}

// The time a model may take: none once the read's deadline has passed or the model is slow.
function turn(ctx, lane, model) {
  if (readerState.slow[`${lane}:${model}`]) return null;
  const left = ctx.deadline - ctx.clock();
  return left <= 0 ? null : Math.max(1, Math.min(ctx.timeoutMs, left));
}
function timedOut(ctx, lane, model, r, ms) {
  const cut = r.timedOut && ms < ctx.timeoutMs; // cut short by the read's deadline says nothing about the model
  if (r.timedOut && !cut) readerState.slow[`${lane}:${model}`] = r.error;
  ctx.attempts.push({ lane, model, status: cut ? 'cut short by the call budget' : r.timedOut ? 'timeout' : `error ${r.error}` });
}
// A 200 whose body is not JSON is not a model answer: the endpoint is dead or replaced.
function notAnAnswer(ctx, lane, model, r) {
  if (!r.res?.ok || !r.payload?._raw) return false;
  readerState.closed[lane] = `endpoint answered HTTP 200 with no JSON (${r.payload._raw}); closed for the run`;
  ctx.attempts.push({ lane, model, status: `non-JSON 200 ${r.payload._raw}` });
  return true;
}
const retryAfter = (res) => { const n = Number(res?.headers?.get?.('retry-after')); return Number.isFinite(n) && n >= 0 ? n : null; };
const errText = (payload) => JSON.stringify(payload?.error || payload?.[0]?.error || payload?.errors || '').slice(0, 300);

// --------------------------------------------------------------------------- lanes
// Each returns { ok, text, model } | { missing } (no credential) | { next } (lane out) | { retryIn }.

async function geminiFree(ctx) {
  const { plan, env } = ctx;
  const pool = plan.geminiKeyPool.filter((n) => env[n]);
  if (!pool.length) return { missing: `no pooled Gemini key is set (${plan.geminiKeyPool.join(', ')})` };
  const cooldownMs = plan.cooldownMinutes * 60000;
  let soonest = null;
  for (const model of plan.models.gemini_free) {
    let modelDone = false;
    for (let i = 0; i < pool.length && !modelDone; i++) {
      const name = pool[(readerState.cursor + i) % pool.length];
      if (readerState.keyDead[name] || (readerState.keyCool[name] || 0) > ctx.clock()) continue;
      const ms = turn(ctx, 'gemini_free', model); if (ms == null) { modelDone = true; break; }
      const r = await post(ctx.fetchImpl, GEMINI_ENDPOINT, { authorization: `Bearer ${env[name]}` }, { model, messages: ctx.messages, max_tokens: Math.min(ctx.maxTokens, 8000), temperature: ctx.temperature, reasoning_effort: model.startsWith('gemini-3') ? 'minimal' : 'none' }, ms);
      if (r.error) { timedOut(ctx, 'gemini_free', model, r, ms); modelDone = true; break; }
      if (notAnAnswer(ctx, 'gemini_free', model, r)) return { next: true };
      const { res, payload } = r; const body = errText(payload);
      if (res.status === 401 || res.status === 403 || (res.status === 400 && /API[ _]?key/i.test(body))) { readerState.keyDead[name] = `refused (HTTP ${res.status})`; ctx.attempts.push({ lane: 'gemini_free', model, key: name, status: `key refused http_${res.status}` }); continue; }
      if (res.status === 429) {
        const daily = /PerDay|per day|daily/i.test(body);
        readerState.keyCool[name] = daily ? Infinity : ctx.clock() + cooldownMs;
        ctx.attempts.push({ lane: 'gemini_free', model, key: name, status: daily ? 'http_429 daily quota' : 'http_429' });
        if (!daily) soonest = Math.min(soonest ?? Infinity, retryAfter(res) ?? 30);
        continue;
      }
      if (res.status === 404 || res.status === 400) { readerState.slow[`gemini_free:${model}`] = res.status === 404 ? 'model gone (HTTP 404)' : 'request refused (HTTP 400)'; ctx.attempts.push({ lane: 'gemini_free', model, status: `http_${res.status}` }); modelDone = true; break; }
      const text = payload?.choices?.[0]?.message?.content || '';
      if (!res.ok || !String(text).trim()) { ctx.attempts.push({ lane: 'gemini_free', model, status: res.ok ? 'empty' : `http_${res.status}` }); modelDone = true; break; }
      readerState.cursor = (readerState.cursor + i + 1) % pool.length; // the next read starts on the next key
      return { ok: true, text, model };
    }
  }
  if (pool.every((n) => readerState.keyDead[n])) { readerState.closed.gemini_free = 'every pooled Gemini key was refused'; return { next: true }; }
  if (pool.every((n) => readerState.keyDead[n] || readerState.keyCool[n] === Infinity)) { readerState.closed.gemini_free = 'Gemini free daily quota used on every pooled key'; return { next: true }; }
  return soonest == null ? {} : { retryIn: soonest };
}

async function openrouterFree(ctx) {
  const key = ctx.env.OPENROUTER_API_KEY;
  if (!key) return { missing: 'OPENROUTER_API_KEY is not set' };
  const list = ctx.plan.models.openrouter_free;
  const onList = (id) => list.includes(id) || list.includes(`${id}:free`);
  let soonest = null;
  for (const model of list) {
    const ms = turn(ctx, 'openrouter_free', model); if (ms == null) continue;
    const r = await post(ctx.fetchImpl, OPENROUTER_ENDPOINT, { authorization: `Bearer ${key}` }, {
      model, messages: ctx.messages, max_tokens: ctx.maxTokens, temperature: ctx.temperature, usage: { include: true },
      // Reasoning off (v1.2.5 had it; v1.18.0 dropped it): the plan's :free models are thinking models, and with
      // reasoning on they spend the token budget on hidden thoughts and answer "" or time out at 90 s, so the lane
      // never answers and friend sites (no Gemini) fall through to the one shared Workers AI allowance.
      reasoning: { enabled: false },
      // Server-side guard as well: no provider may be picked above $0.
      provider: { max_price: { prompt: 0, completion: 0 }, allow_fallbacks: true },
    }, ms);
    if (r.error) { timedOut(ctx, 'openrouter_free', model, r, ms); continue; }
    if (notAnAnswer(ctx, 'openrouter_free', model, r)) return { next: true };
    const { res, payload } = r;
    const cost = payload?.usage?.cost;
    if (cost !== undefined && cost !== null && Number(cost) !== 0) throw new PaidCostError(`PAID COST REPORTED: ${model} returned usage.cost=${cost}; the plan's openrouter_free lane is $0 only`, { model, usage: payload.usage });
    if (res.ok && payload?.model && !onList(payload.model)) throw new PaidCostError(`OpenRouter answered with ${payload.model}, which is not on the plan's $0 list`, { requested: model, answered: payload.model });
    const msg = String(payload?.error?.message || '');
    // A refused key is not a model failure: every model would refuse it the same way. A 403
    // is also how OpenRouter refuses one model to this caller, so it counts as the key only
    // when its message is about the key.
    if (res.status === 401 || res.status === 402 || (res.status === 403 && /\bkey\b|disabled|user not found|credit|limit/i.test(msg))) {
      readerState.closed.openrouter_free = `OpenRouter refused the key (HTTP ${res.status})`;
      ctx.attempts.push({ lane: 'openrouter_free', model, status: `key refused http_${res.status}` });
      return { next: true, keyRefused: true };
    }
    if (res.status === 429) {
      ctx.attempts.push({ lane: 'openrouter_free', model, status: 'http_429' });
      if (/free-models-per-day|per day/i.test(msg)) { readerState.closed.openrouter_free = 'OpenRouter free daily quota used up (free-models-per-day)'; return { next: true }; }
      soonest = Math.min(soonest ?? Infinity, retryAfter(res) ?? 45);
      continue;
    }
    const text = payload?.choices?.[0]?.message?.content || '';
    if (!res.ok || !String(text).trim()) { ctx.attempts.push({ lane: 'openrouter_free', model, status: res.ok ? 'empty' : `http_${res.status}` }); continue; }
    return { ok: true, text, model: payload.model || model };
  }
  return soonest == null ? {} : { retryIn: soonest };
}

async function workersRun(ctx, lane, account, token) {
  const model = ctx.plan.models.workers_ai;
  const ms = turn(ctx, lane, model); if (ms == null) return {};
  const r = await post(ctx.fetchImpl, `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, { authorization: `Bearer ${token}` }, { messages: ctx.messages, max_tokens: ctx.maxTokens, temperature: ctx.temperature }, ms);
  if (r.error) { timedOut(ctx, lane, model, r, ms); return {}; }
  if (notAnAnswer(ctx, lane, model, r)) return { next: true };
  const { res, payload } = r;
  const why = String(payload?.errors?.[0]?.message || '').slice(0, 120);
  if (res.status === 401 || res.status === 403) { readerState.closed[lane] = `Workers AI refused the token (HTTP ${res.status})`; return { next: true }; }
  if (res.status === 429 || /daily free allocation|neurons/i.test(why)) { readerState.closed[lane] = `Workers AI daily allowance used (${why || 'HTTP 429'})`; ctx.attempts.push({ lane, model, status: 'allowance used' }); return { next: true }; }
  // Older models answer { result: { response } }; newer ones OpenAI-shaped { result: { choices } }.
  const text = payload?.result?.response || payload?.result?.choices?.[0]?.message?.content || '';
  if (!res.ok || !String(text).trim()) {
    if (/not allowed to access|No such model|model.*not found/i.test(why)) { readerState.closed[lane] = `Workers AI refused ${model}: ${why}`; ctx.attempts.push({ lane, model, status: 'model refused' }); return { next: true }; }
    ctx.attempts.push({ lane, model, status: (res.ok ? 'empty' : `http_${res.status}`) + (why ? ` ${why}` : '') });
    return {};
  }
  return { ok: true, text: typeof text === 'string' ? text : JSON.stringify(text), model };
}

async function workersCf2(ctx) {
  const account = ctx.env.CF2_ACCOUNT_ID; const token = ctx.env.CF2_WORKERS_AI_TOKEN;
  if (!account || !token) return { missing: 'CF2_ACCOUNT_ID or CF2_WORKERS_AI_TOKEN is not set' };
  const main = [MAIN_CLOUDFLARE_ACCOUNT_ID, ctx.env.CLOUDFLARE_ACCOUNT_ID].filter(Boolean).map((s) => s.trim().toLowerCase());
  if (main.includes(account.trim().toLowerCase())) { readerState.closed.workers_ai_cf2 = 'CF2_ACCOUNT_ID is the billed main account'; return { next: true }; }
  return workersRun(ctx, 'workers_ai_cf2', account, token);
}

/** Worst-case neurons of one call: every prompt char as a third of a token, every output token used. */
export function worstNeurons(rate, messages, maxTokens) {
  const chars = messages.reduce((n, m) => n + String(m.content || '').length, 0);
  return Math.ceil((chars / 3) * rate.in / 1e6 + maxTokens * rate.out / 1e6);
}

/** Today's neurons (UTC day) on an account, every model together. { all } or { notRead }. */
export async function workersUsedToday({ fetchImpl, account, token, now = new Date() }) {
  const since = now.toISOString().slice(0, 10) + 'T00:00:00Z';
  const query = 'query($a:String!,$s:Time!,$u:Time!){viewer{accounts(filter:{accountTag:$a}){aiInferenceAdaptiveGroups(limit:200,filter:{datetime_geq:$s,datetime_lt:$u}){sum{totalNeurons}}}}}';
  const r = await post(fetchImpl, 'https://api.cloudflare.com/client/v4/graphql', { authorization: `Bearer ${token}` }, { query, variables: { a: account, s: since, u: now.toISOString() } }, 20000);
  if (r.error) return { notRead: r.error };
  const rows = r.payload?.data?.viewer?.accounts?.[0]?.aiInferenceAdaptiveGroups;
  if (!Array.isArray(rows)) return { notRead: String(r.payload?.errors?.[0]?.message || `HTTP ${r.res.status}`).slice(0, 120) };
  return { all: rows.reduce((n, x) => n + Number(x?.sum?.totalNeurons || 0), 0) };
}

async function workersMain(ctx) {
  const account = ctx.env.CLOUDFLARE_ACCOUNT_ID; const token = ctx.env.CLOUDFLARE_API_TOKEN;
  if (!account || !token) return { missing: 'CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN (usage read) is not set' };
  const model = ctx.plan.models.workers_ai;
  const rate = WORKERS_MAIN.rates[model];
  if (!rate) { readerState.closed.workers_ai_main = `no neuron rate for ${model}, so its cost cannot be bounded; closed`; return { next: true }; }
  const worst = worstNeurons(rate, ctx.messages, ctx.maxTokens);
  const used = await workersUsedToday({ fetchImpl: ctx.fetchImpl, account, token, now: ctx.now });
  if (used.notRead) { readerState.closed.workers_ai_main = `today's Workers AI usage could not be read (${used.notRead}); overage is billed, so the lane fails closed`; return { next: true }; }
  const rules = tierRules(ctx.tier);
  const ceiling = Math.min(WORKERS_MAIN.accountCeiling, rules.workersCeiling);
  const all = Math.round(Math.max(used.all, readerState.workersNeurons));
  if (rules.workersRunShare != null && readerState.workersRun + worst > rules.workersRunShare) { readerState.closed.workers_ai_main = `${tierName(ctx.tier)} tier: this run's Workers AI share is used (${readerState.workersRun} + ${worst} > ${rules.workersRunShare} neurons)`; return { next: true }; }
  if (all + worst > ceiling) { readerState.closed.workers_ai_main = `the main account's free Workers AI allowance is used today (${all} + ${worst} > ${ceiling} neurons${tierName(ctx.tier) === 'own' ? '' : ', friend tier ceiling'})`; return { next: true }; }
  readerState.workersNeurons = all + worst;
  readerState.workersRun += worst;
  return workersRun(ctx, 'workers_ai_main', account, ctx.env.CLOUDFLARE_WORKERS_AI_TOKEN || token);
}

const LANES = { gemini_free: geminiFree, workers_ai_cf2: workersCf2, workers_ai_main: workersMain, openrouter_free: openrouterFree };

// ---------------------------------------------------------------------------- read
function logOnce(ctx, key, line) { if (readerState.logged.has(key)) return; readerState.logged.add(key); ctx.log(line); }

/**
 * Ask the plan's kind (default 3), first lane to last, $0 lanes only.
 * Returns { ok: true, text, lane, model, kind, attempts } or
 * { ok: false, stop, reason, rateLimited, attempts } with stop one of
 * MODEL_PLAN_UNREADABLE, UNKNOWN_KIND, KIND_NOT_SERVED, MODEL_TIME_BUDGET, FREE_MODEL_KEY_MISSING, NO_FREE_MODEL.
 * Throws PaidCostError on any reported cost or an answer from a model off the plan.
 */
export async function freeRead({
  kind, messages, prompt, system, maxTokens = 1024, temperature = 0.4, env = process.env,
  fetchImpl = fetch, sleepImpl = (ms) => delay(ms), timeoutMs = LIMITS.requestMs, callMs = LIMITS.callMs,
  deadline, clock = Date.now, now = new Date(), tier, plan, planUrl = PLAN_URL, log = defaultLog,
} = {}) {
  if (!messages) messages = [...(system ? [{ role: 'system', content: String(system) }] : []), ...(prompt ? [{ role: 'user', content: String(prompt) }] : [])];
  if (!Array.isArray(messages) || !messages.some((m) => m?.role === 'user' && String(m.content || '').trim())) throw new Error('freeRead: a user message (messages or prompt) is required');
  const attempts = [];
  try {
    plan = plan ?? await loadPlan({ fetchImpl, url: planUrl });
    const bad = planErrors(plan);
    if (bad.length) throw Object.assign(new Error(`MODEL_PLAN_UNREADABLE: ${bad.join('; ')}`), { code: 'MODEL_PLAN_UNREADABLE' });
  } catch (err) {
    if (err?.code !== 'MODEL_PLAN_UNREADABLE') throw err;
    return { ok: false, stop: 'MODEL_PLAN_UNREADABLE', reason: `${err.message}; nothing was generated (no default model list exists)`, rateLimited: false, attempts };
  }
  const id = kindId(plan, kind);
  if (!id) return { ok: false, stop: 'UNKNOWN_KIND', reason: `${String(kind)} is not a kind in boss-os chains.json`, rateLimited: false, attempts };
  if (plan.kinds[id].order.some((s) => s.maskedOnly)) return { ok: false, stop: 'KIND_NOT_SERVED', reason: `kind ${id} (${plan.kinds[id].name}) carries real LP data, which this reader never serves`, rateLimited: false, attempts };
  const steps = routeFor(plan, id, tier);
  const end = Math.min(clock() + callMs, deadline ?? Infinity);
  if (clock() >= end) return { ok: false, stop: 'MODEL_TIME_BUDGET', reason: 'the read budget is used; no model call started', rateLimited: false, attempts };
  const ctx = { plan, tier, env, fetchImpl, messages, maxTokens, temperature, timeoutMs, deadline: end, clock, now, attempts, log };
  const missing = {};
  let waited = 0;
  for (let round = 0; round < BACKOFF.rounds; round++) {
    let soonest = null;
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const next = steps.slice(i + 1).find((x) => !x.skip && !readerState.closed[x.lane])?.lane || 'none';
      if (s.skip) { logOnce(ctx, `skip:${id}:${s.lane}`, `${s.lane} skipped (${s.skip}); next ${next}`); continue; }
      if (readerState.closed[s.lane]) continue;
      if (clock() >= end) break;
      const seen = attempts.length;
      const r = await LANES[s.lane](ctx);
      tally(s.lane, Boolean(r.ok), attempts.slice(seen));
      if (r.ok) return { ok: true, text: r.text, lane: s.lane, model: r.model, kind: id, attempts };
      if (r.missing) { missing[s.lane] = r.missing; readerState.closed[s.lane] = `not read: ${r.missing}`; }
      if (readerState.closed[s.lane]) logOnce(ctx, `closed:${s.lane}:${readerState.closed[s.lane]}`, `${s.lane} out (${readerState.closed[s.lane]}); next ${next}`);
      if (r.retryIn != null) soonest = Math.min(soonest ?? Infinity, r.retryIn);
    }
    if (clock() >= end) { attempts.push({ lane: 'all', status: `read budget ${Math.round(callMs / 1000)}s used` }); break; }
    const open = steps.filter((s) => !s.skip && !readerState.closed[s.lane]);
    if (!open.length || soonest == null || round === BACKOFF.rounds - 1) break;
    const wait = Math.min(BACKOFF.maxWaitS, Math.max(5, soonest) * (round + 1));
    if (waited + wait > BACKOFF.budgetS || clock() + wait * 1000 >= end) break;
    log(`every open lane is rate-limited; backing off ${wait}s`);
    attempts.push({ lane: 'all', status: `backoff ${wait}s` });
    await sleepImpl(wait * 1000);
    waited += wait;
  }
  const run = steps.filter((s) => !s.skip);
  if (!run.length) return { ok: false, stop: 'NO_FREE_MODEL', reason: `kind ${id} has no $0 lane this reader runs off the Mac (${steps.map((s) => `${s.lane}: ${s.skip}`).join('; ')})`, rateLimited: false, attempts };
  if (run.every((s) => missing[s.lane] || /^not read: /.test(readerState.closed[s.lane] || ''))) {
    return { ok: false, stop: 'FREE_MODEL_KEY_MISSING', reason: `no $0 lane of kind ${id} has a credential (${run.map((s) => `${s.lane}: ${String(readerState.closed[s.lane] || missing[s.lane]).replace(/^not read: /, '')}`).join('; ')})`, rateLimited: false, attempts };
  }
  const outs = [...Object.entries(readerState.closed).map(([k, v]) => `${k}: ${v}`), ...Object.entries(readerState.slow).map(([k, v]) => `${k}: ${v} (skipped this run)`)];
  const limited = attempts.some((a) => /429|quota|backoff|allowance/.test(a.status)) || Object.values(readerState.closed).some((v) => /quota|allowance/.test(v));
  return { ok: false, stop: 'NO_FREE_MODEL', rateLimited: limited, reason: `every $0 lane of kind ${id} is out — ${outs.join('; ') || 'no lane answered'} (${attempts.slice(-6).map((a) => `${a.lane}:${String(a.model || '').split('/').pop()}:${a.status}`).join(', ')}); nothing was generated and no paid model was tried`, attempts };
}

// --------------------------------------------------------------------------- check
/**
 * For validators: the plan reads, the kind is known, and every OpenRouter model the kind
 * would run is still listed at $0 (read keyless from OpenRouter). `ping` also makes one
 * marked TEST read. Returns { ok, problems, notes, receipt }.
 */
export async function checkFree({ kind, ping = false, env = process.env, fetchImpl = fetch, planUrl = PLAN_URL, read = freeRead } = {}) {
  const problems = []; const notes = [];
  let plan;
  try { plan = await loadPlan({ fetchImpl, url: planUrl }); } catch (err) { return { ok: false, problems: [err.message], notes, receipt: { stop: 'MODEL_PLAN_UNREADABLE' } }; }
  const id = kindId(plan, kind);
  if (!id) return { ok: false, problems: [`UNKNOWN_KIND ${kind}`], notes, receipt: { stop: 'UNKNOWN_KIND' } };
  const steps = routeFor(plan, id);
  for (const s of steps) notes.push(`${s.lane}${s.skip ? ` skipped: ${s.skip}` : ' runs'}`);
  if (steps.some((s) => s.lane === 'openrouter_free' && !s.skip)) {
    try {
      const res = await fetchImpl(OPENROUTER_MODELS, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const listed = new Map(((await res.json())?.data || []).map((m) => [m.id, m]));
      if (!listed.size) throw new Error('the model list came back empty');
      const gone = [];
      for (const id2 of plan.models.openrouter_free) {
        const m = listed.get(id2);
        if (!m) { gone.push(id2); notes.push(`${id2} is not listed on OpenRouter today (a call to it fails; boss-os chains.json should replace it)`); continue; }
        for (const [k, v] of Object.entries(m.pricing || {})) if (Number(v) !== 0) problems.push(`${id2}: OpenRouter lists pricing.${k}=${v}, not $0`);
      }
      if (gone.length === plan.models.openrouter_free.length) problems.push(`openrouter_free can never answer: none of the plan's models is listed on OpenRouter today (${gone.join(', ')}); fix models.openrouter_free in boss-os src/shared/models/chains.json`);
    } catch (err) { problems.push(`OpenRouter pricing could not be read (${String(err?.message || err).slice(0, 120)}); $0 is not proven`); }
  }
  let answered = null;
  if (ping) {
    try {
      const r = await read({ kind: id, env, fetchImpl, planUrl, prompt: 'TEST free-read ping (an automated check, not a real request). Reply with the single word OK.', maxTokens: 64, temperature: 0 });
      if (r.ok) answered = `${r.lane} ${r.model}`; else problems.push(`ping: ${r.stop} ${r.reason}`);
    } catch (err) { problems.push(`ping: ${err.code || 'ERROR'} ${err.message}`); }
  }
  return { ok: problems.length === 0, problems, notes, receipt: { kind: id, plan: planUrl, lanes: steps.map((s) => (s.skip ? `${s.lane}:skip` : s.lane)), answered } };
}
