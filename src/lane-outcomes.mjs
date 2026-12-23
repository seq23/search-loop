// LANE_EMPTY (v1.29.0): a model lane that answers nothing is a named stop, not a quiet failover.
//
// Why: from engine v1.18.0 the OpenRouter lane asked without reasoning off, so the thinking `:free` models
// answered "" or timed out on almost every call. Every run fell through to the shared Workers AI lane,
// whose short answers failed the word floor: ZERO_PUBLISHED on heavenlyhello.co for days, and nothing in
// any log said the OpenRouter lane had not answered once. The reader now counts every request per lane
// (src/free-reader.mjs `laneOutcomes`); this module reads those counts. Pure; no network.
//
// A lane is DEAD when, in this run, at least LANE_MIN_CALLS of its requests got an answer or a silent
// failure (answered + empty + timeout + error; 429 / allowance are "limited", the quota story that
// NO_FREE_MODEL already names, and are not counted) and more than half of them were empty or timed out.
export const LANE_MIN_CALLS = 3;

const total = (o) => (o.answered || 0) + (o.empty || 0) + (o.timeout || 0) + (o.error || 0);

/** The lanes that answered nothing usable on most of their calls: [{ lane, calls, silent, ...counts }]. */
export function deadLanes(outcomes) {
  const out = [];
  for (const [lane, o] of Object.entries(outcomes || {})) {
    const calls = total(o);
    const silent = (o.empty || 0) + (o.timeout || 0);
    if (calls >= LANE_MIN_CALLS && silent * 2 > calls) out.push({ lane, calls, silent, ...o });
  }
  return out;
}

/** One census field: `lanes=openrouter_free:3a/4e/0t/0x/0l,...` (answered/empty/timeout/error/limited), or `none`. */
export function laneCensus(outcomes) {
  // A lane that was walked past (no key, closed for the day) has no outcome to count, so it is not listed.
  const asked = (o) => (o.answered || 0) + (o.empty || 0) + (o.timeout || 0) + (o.error || 0) + (o.limited || 0) > 0;
  const parts = Object.entries(outcomes || {}).filter(([, o]) => asked(o)).map(([lane, o]) => `${lane}:${o.answered || 0}a/${o.empty || 0}e/${o.timeout || 0}t/${o.error || 0}x/${o.limited || 0}l`);
  return parts.length ? parts.join(',') : 'none';
}

/** The named-stop line, or null when no lane is dead. */
export function laneEmptyLine(site, outcomes) {
  const dead = deadLanes(outcomes);
  if (!dead.length) return null;
  const said = dead.map((d) => `${d.lane} answered ${d.answered || 0} of ${d.calls} calls (${d.empty || 0} empty, ${d.timeout || 0} timed out, ${d.error || 0} errors)`).join('; ');
  return `NAMED STOP [LANE_EMPTY] ${site}: ${said}. The lane is up but answers nothing usable, so the run fails over to a weaker lane or publishes nothing; check the request the lane sends (src/free-reader.mjs; reasoning off for OpenRouter) and the model list in boss-os chains.json`;
}
