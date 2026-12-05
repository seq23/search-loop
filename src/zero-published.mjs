// ZERO_PUBLISHED (v1.21.0, her order 5 Dec 2026: "a run that publishes 0 pages for 2 runs in a
// row must turn red ... never 'success'"). Same shape as the NO_FREE_MODEL streak (llm.mjs
// noFreeModelStreak), kept in runs.json `zero_published` per site config (each config has its
// own ledger_dir, so two configs in one repo never share a streak).
//
// A run COUNTS when BUILD ran with a quota above 0 and made no page (published, or written to the
// owners' approval queue). Quota 0 already covers mode off, today's limit used, and BUILD wholly
// held by the outcome-gated cap (her 3 Nov 2026 ruling): those neither count nor reset, they are
// named by their own notes. A stage without BUILD (find, check, report) leaves the streak as it was.
// Any page made ends it.

export const ZERO_PUBLISHED_RUNS = 2;

const made = (b) => (Number(b?.published) || 0) + (Number(b?.queued) || 0);

/** 'count' | 'reset' | 'none' for one run's BUILD result (null when BUILD did not run). Pure. */
export function zeroPublishedVerdict(build) {
  if (!build) return 'none';
  if (made(build) > 0) return 'reset';
  if ((Number(build.quota) || 0) > 0) return 'count';
  return 'none';
}

/** The new runs.json `zero_published` value: undefined = delete it. Pure.
 * seed: when there is no streak yet, the earlier zero days read from pages.json (seedFromPages),
 * so the first v1.21.0 run at a site that already went days without a page is not run 1. */
export function zeroPublishedStreak(prev, build, { now = new Date(), seed = null } = {}) {
  const v = zeroPublishedVerdict(build);
  if (v === 'reset') return undefined;
  if (v === 'none') return prev || undefined;
  if (!prev && seed?.runs > 0) prev = seed;
  const since = prev?.since && Number.isFinite(Date.parse(prev.since)) ? prev.since : now.toISOString();
  // Reasons are summed over the whole streak: run 2 often has only the searches run 1 left.
  const sum = { ...(prev?.drop_reasons || {}) };
  for (const [k, n] of Object.entries(build.drop_reasons || {})) addReason(sum, k, Number(n) || 0);
  return { since, runs: (Number(prev?.runs) || 0) + 1, last_at: now.toISOString(), quota: build.quota, drop_reasons: sum, reasons: topReasons(sum), ...(prev?.seeded_from ? { seeded_from: prev.seeded_from } : {}) };
}

/** Earlier days with a dropped search and no page made since the last page (published or queued),
 * before today (YYYY-MM-DD, her clock): one run each, as the loop runs daily. A lower bound: two runs
 * on one day count once. Cap-held days drop nothing, so they never count here either. Pure. */
export function seedFromPages(book, today) {
  const made = (book?.pages || []).flatMap((p) => [p.published_at, p.queued_at]).filter((d) => typeof d === 'string');
  const last = made.reduce((a, d) => (d > a ? d : a), '');
  const days = new Map();
  for (const d of book?.dropped || []) {
    if (typeof d?.at !== 'string' || d.at <= last || d.at >= today) continue;
    const m = days.get(d.at) || {};
    for (const r of new Set((Array.isArray(d.reason) ? d.reason : [d.reason]).map(reasonHead))) addReason(m, r);
    days.set(d.at, m);
  }
  if (!days.size) return null;
  const drop_reasons = {};
  for (const m of days.values()) for (const [k, n] of Object.entries(m)) addReason(drop_reasons, k, n);
  return { since: [...days.keys()].sort()[0], runs: days.size, drop_reasons, seeded_from: 'pages.json' };
}

// Counts a reason head into a {head: count} map. Heads that differ only in their numbers ("b5 FAQ
// answer is 27 words", "... is 24 words") are one problem, then named with N for the number.
const numless = (h) => h.replace(/\b\d+(?:\.\d+)?\b/g, 'N');
export function addReason(map, head, n = 1) {
  const k = Object.keys(map).find((x) => numless(x) === numless(head));
  if (k === undefined) { map[head] = n; return map; }
  const total = map[k] + n;
  delete map[k];
  map[k === head ? k : numless(head)] = total;
  return map;
}

// The head of a gate problem, so the same problem on different drafts counts once:
// quoted text, URLs/paths and a trailing "(...)" are structure, cut by shape, not by meaning.
export function reasonHead(s) {
  return String(s ?? '')
    .replace(/"[^"]*"/g, '"…"')
    .replace(/https?:\/\/\S*/g, '<url>')
    .replace(/(^|\s)\/\S*/g, '$1<url>')
    .replace(/\s*\(.*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100) || 'no reason recorded';
}

/** Up to 3 [{reason, count}] from a {head: count} map, most first. Pure. */
export function topReasons(map, n = 3) {
  return Object.entries(map || {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n).map(([reason, count]) => ({ reason, count }));
}

/** The named-stop line for a streak at or past the limit, or null. Pure. */
export function zeroPublishedLine(site, streak, { lanesOut = false } = {}) {
  if (!streak || streak.runs < ZERO_PUBLISHED_RUNS) return null;
  const reasons = streak.reasons?.length ? streak.reasons.map((r) => `"${r.reason}" x${r.count}`).join(', ') : 'none recorded';
  const date = String(streak.since).slice(0, 10);
  return `NAMED STOP [ZERO_PUBLISHED] ${site}: 0 of quota ${streak.quota} published, run ${streak.runs} in a row since ${date}; top drop reasons: ${reasons}${lanesOut ? '; NO_FREE_MODEL also applies (every free model lane was out)' : ''}. Fix the top reason (the site config or the engine); the ledger of this run is committed and the next run retries.`;
}
