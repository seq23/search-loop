// The engine's model calls. Every call goes through the ONE free reader
// (src/free-reader.mjs), which reads the model plan (boss-os src/shared/models/chains.json,
// her yes 4 Dec 2026) at run time and walks kind 4, "public writing in bulk": the $0 lanes
// in the plan's order (Gemini free tier on the pooled keys, then OpenRouter :free models at
// max_price 0); the Mac-only and paid lanes are skipped by name. The engine keeps no model
// list of its own. No paid lane exists: a reported cost or a model off the plan throws
// PaidCostError; when every lane is out the call returns NO_FREE_MODEL and the search stays
// queued; a plan that cannot be read is MODEL_PLAN_UNREADABLE (nothing is generated).
import { freeRead, resetFreeReader, readerState, laneOutcomes, LIMITS } from './free-reader.mjs';
import { sleep, runClock, progress } from './util.mjs';

export const ENGINE_KIND = '4';
export { LIMITS };
export const laneState = readerState;
export { laneOutcomes };
export function resetLanes() { resetFreeReader(); }
// The site's tier for this process (one site per run). Set by run() from the config; "own" until then.
let engineTier = 'own';
export function setEngineTier(tier) { engineTier = tier; }
export const getEngineTier = () => engineTier;

// Returns { ok, answer, model } or { ok:false, stop, rateLimited, reason, attempts }.
// Bounded in time: every request has LIMITS.requestMs, the whole call LIMITS.callMs
// (lanes, models and backoff together), and no call starts once the run's soft
// budget has passed (stop MODEL_TIME_BUDGET; the search stays queued).
export async function freeChat({ messages, maxTokens = 3500, env = process.env, apiKey = env.OPENROUTER_API_KEY, fetchImpl = fetch, sleepImpl = sleep, timeoutMs = LIMITS.requestMs, callMs = LIMITS.callMs, clock = Date.now, now = new Date(), plan } = {}) {
  if (clock() > runClock.softAt) return { ok: false, stop: 'MODEL_TIME_BUDGET', rateLimited: false, reason: "the run's time budget is used; no new model call starts (the search stays queued)", attempts: [] };
  const r = await freeRead({ kind: ENGINE_KIND, tier: engineTier, messages, maxTokens, temperature: 0.4, env: { ...env, OPENROUTER_API_KEY: apiKey }, fetchImpl, sleepImpl, timeoutMs, callMs, deadline: runClock.softAt, clock, now, plan, log: (line) => progress('model', line) });
  if (r.ok) { progress('model', `answered by ${r.lane} ${r.model}`); return { ok: true, answer: r.text, model: `${r.lane}:${r.model}`, attempts: r.attempts }; }
  return { ok: false, stop: r.stop, rateLimited: !!r.rateLimited, reason: r.reason, attempts: r.attempts };
}

// A NO_FREE_MODEL run is always a note (the next run retries); the streak is
// counted so the note can say how long it has lasted. prev = runs.json
// `no_free_model` ({ since, runs }); returns the new streak, or null when this
// run's lanes answered / it published (streak over).
export function noFreeModelStreak(prev, { out, now = new Date() }) {
  if (!out) return null;
  const since = prev?.since && Number.isFinite(Date.parse(prev.since)) ? prev.since : now.toISOString();
  const runs = (Number(prev?.runs) || 0) + 1;
  return { since, runs, last_at: now.toISOString() };
}

export function parseJsonAnswer(text) {
  const s = String(text || '');
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const o = s.indexOf('{'), a = s.indexOf('[');
  const objBody = s.slice(o, s.lastIndexOf('}') + 1);
  // A reply that opens with a list (not with an object) is a list: [{"id":..},{..}].
  const listFirst = !fence && a >= 0 && (o < 0 || a < o);
  const body = fence ? fence[1] : (listFirst ? s.slice(a, s.lastIndexOf(']') + 1) : objBody);
  try { return JSON.parse(body); } catch { if (listFirst && o >= 0) { try { return JSON.parse(objBody); } catch { return null; } } return null; }
}
