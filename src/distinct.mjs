// DISTINCT INTENT GATE (her ruling, 3 Nov 2026: the search loop publishes only
// distinct pages). Five sites lost most of their Google exposure under
// thousands of near-identical template pages and recovered only after cutting
// to a few dozen to a few hundred distinct pages. So before a new page is
// written, its search is compared with every page the site already has
// (titles, H1s, the engine's own question pages and the site's sitemap). Same
// intent = no new page: a "strengthen <existing URL>" brief goes on the
// existing strengthen path instead, and the decision and the matched URL are
// logged in the week report.
//
// Same intent means any one of:
//   - same wording: identical intent words after normalising (stop words,
//     intent verbs like "how to / avoid / tips", plurals and -ing removed);
//   - high token overlap: Jaccard of the intent words >= distinct.jaccard (0.6);
//   - one names the other plus modifiers: every intent word of the shorter
//     (>= distinct.containment_min_words, 3) is in the longer — the template
//     shape ("wedding budget spreadsheet" + "for a small wedding");
//   - same answer (after drafting): the draft's direct answer shares
//     >= distinct.same_answer (0.5) of its 3-word shingles with an engine page's.
// Conservative by design: when in doubt the site gets a stronger existing page,
// not one more near-twin.
import fs from 'node:fs';
import path from 'node:path';
import { contentWords, norm, shingles, jaccard, NamedStop, EXIT } from './util.mjs';
import { INTENT_VERBS, stem } from './find.mjs';

import { DISTINCT_DEFAULTS } from './defaults.mjs';
export { DISTINCT_DEFAULTS };

// The brand words left out of intent comparisons: the site name's, or the
// optional site_words string when the full name holds topic words ("Dianne's
// Place Recovery Services" would otherwise drop "recovery" from every query).
// A one-digit number in the name ("Time-2-Read") is never a brand word by itself: it goes only where the
// whole name is written ("time 2 read", "time2read"), so "grade 2" keeps its number.
export function siteWordsOf(cfg) {
  const name = cfg.site_words || cfg.site_name || '';
  const words = new Set(contentWords(name).filter((w) => !/^\d$/.test(w)));
  const parts = norm(name).split(' ');
  if (parts.some((w) => /^\d$/.test(w))) words.name = new RegExp(`\\b${parts.join(' ?')}\\b`, 'g');
  return words;
}

// Intent words: content words minus intent verbs and the site's own name, stemmed. A single letter is
// noise; a single digit is not ("salmo 4" and "salmo 5" are two searches), so digits stay.
export function intentWords(text, siteWords = new Set()) {
  const own = siteWords.name ? norm(text).replace(siteWords.name, ' ') : text;
  const words = contentWords(own).filter((w) => !INTENT_VERBS.has(w) && !siteWords.has(w));
  // v1.30.0: a file format is not a second search ("weekly planner pdf" = "weekly planner printable").
  const topic = words.filter((w) => !FORMAT_WORDS.has(w));
  return new Set((topic.length >= 2 ? topic : words).map(stem).filter((w) => w.length > 1 || /^\d$/.test(w)));
}
const FORMAT_WORDS = new Set(['pdf', 'printable', 'printables', 'docx', 'download', 'downloadable']);

// A lone digit that only one side has counts only when the other side has a number of its own against it:
// "salmo 4" is not "salmo 23", while "psalm 91 for sleeping 8 hours" is still "psalm 91 prayer for sleep".
const hasOwnNumber = (a, b) => [...a].some((w) => /^\d+$/.test(w) && !b.has(w));
const dropLoneDigits = (a, b) => (hasOwnNumber(b, a) ? a : new Set([...a].filter((w) => !/^\d$/.test(w) || b.has(w))));

// Pure. a, b: intent-word sets. Returns { by, score } or null.
export function sameIntent(a, b, th = DISTINCT_DEFAULTS) {
  [a, b] = [dropLoneDigits(a, b), dropLoneDigits(b, a)];
  if (!a.size || !b.size) return null;
  let inter = 0; for (const w of a) if (b.has(w)) inter++;
  if (inter === a.size && inter === b.size) return { by: 'same wording', score: 1 };
  const jac = inter / (a.size + b.size - inter);
  if (jac >= th.jaccard) return { by: `high token overlap (${jac.toFixed(2)} >= ${th.jaccard})`, score: jac };
  const small = Math.min(a.size, b.size);
  if (small >= th.containment_min_words && inter === small) return { by: `same ${small} intent words plus modifiers`, score: inter / Math.max(a.size, b.size) };
  return null;
}

const routeOfUrl = (cfg, u) => { try { const x = new URL(u, cfg.base_url); return x.origin === cfg.base_url ? x.pathname : null; } catch { return null; } };
const slugWords = (route) => decodeURIComponent(String(route).replace(/\.html?$/, '').split('/').filter(Boolean).pop() || '').replace(/[-_]+/g, ' ');

// Local sitemap files: distinct.sitemap_files, or every sitemap*.xml at the repo root.
// v1.17.3 (Rule 0): a file the site names in distinct.sitemap_files must be there and hold at
// least one <loc> URL. Before, a named file that was missing (a build that had not written it,
// a moved path) was skipped in silence and the gate passed having compared against none of the
// site's sitemap pages, so the loop could publish a twin of a page only the sitemap knew about
// (found reviewing seq23/WKYS#3). Missing, unreadable or empty is now a NAMED STOP before
// anything is drafted. The default (no key: whatever sitemap*.xml is at the root, possibly
// none) is unchanged.
export function sitemapRoutes(cfg) {
  const root = cfg.root;
  let files = cfg.distinct?.sitemap_files;
  const named = Array.isArray(files);
  if (!named) { try { files = fs.readdirSync(root).filter((f) => /^sitemap.*\.xml$/i.test(f)); } catch { files = []; } }
  const out = new Set();
  for (const f of files) {
    let xml;
    try { xml = fs.readFileSync(path.join(root, f), 'utf8'); } catch (e) {
      if (named) throw new NamedStop('SITEMAP_MISSING', `${f} is named in distinct.sitemap_files but could not be read (${e.code || e.message}) under ${root}; nothing was drafted or published, because the distinct-intent gate would have compared new searches against none of the site's sitemap pages. Make the site's setup_command write ${f} before the engine runs, or fix the path in search-loop.config.json.`, EXIT.PROBLEMS);
      continue;
    }
    const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1]);
    if (named && !locs.length) throw new NamedStop('SITEMAP_EMPTY', `${f} is named in distinct.sitemap_files but holds 0 <loc> URLs; nothing was drafted or published, because the distinct-intent gate would have compared new searches against none of the site's sitemap pages. Check the step that writes ${f} (setup_command), or fix the path in search-loop.config.json.`, EXIT.PROBLEMS);
    for (const loc of locs) { if (/\.xml$/i.test(loc)) continue; const r = routeOfUrl(cfg, loc); if (r) out.add(r); }
  }
  return [...out];
}

// Everything the site already answers. index: buildIndex(); book: pages.json.
/** `reserved_titles` (config): a JSON file of [{ route, title, question? }] the site has scheduled. */
export function reservedOf(cfg) {
  if (!cfg.reserved_titles) return [];
  const f = path.resolve(cfg.root || '.', cfg.reserved_titles);
  if (!fs.existsSync(f)) return [];
  try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return (Array.isArray(j) ? j : j.items || []).filter((x) => x && x.route && x.title); } catch { return []; }
}

export function corpusFor(cfg, index, book) {
  const sw = siteWordsOf(cfg);
  const out = [];
  const seen = new Set();
  const add = (route, texts, kind, extra = {}) => {
    const sets = texts.filter(Boolean).map((t) => ({ text: t, words: intentWords(t, sw) })).filter((x) => x.words.size);
    if (!sets.length) return;
    out.push({ route, url: cfg.base_url + route, kind, sets, ...extra });
    seen.add(route);
  };
  for (const p of book?.pages || []) if (p.status === 'live') add(p.route, [p.query], 'engine', { slug: p.slug });
  for (const p of index || []) add(p.route, [p.title, p.h1], 'page', { protected: p.protected });
  // v1.5.0: pages a site has already scheduled but not yet published (an editorial calendar) count as
  // existing, so the loop never writes a question page on a search a calendar post will answer.
  for (const r of reservedOf(cfg)) if (!seen.has(r.route)) add(r.route, [r.title, r.question], 'reserved');
  for (const r of sitemapRoutes(cfg)) if (!seen.has(r) && !seen.has(r.replace(/\/$/, '')) && !seen.has(r + '/')) add(r, [slugWords(r)], 'sitemap');
  return out;
}

// First existing page with the same intent as `text`, preferring the strongest match.
export function matchIntent(cfg, text, corpus, { exceptRoute } = {}) {
  const th = { ...DISTINCT_DEFAULTS, ...(cfg.distinct || {}) };
  const a = intentWords(text, siteWordsOf(cfg));
  let best = null;
  for (const c of corpus) {
    if (c.route === exceptRoute) continue;
    for (const s of c.sets) {
      const m = sameIntent(a, s.words, th);
      if (m && (!best || m.score > best.score)) best = { url: c.url, route: c.route, kind: c.kind, matched_text: s.text, by: m.by, score: m.score };
    }
  }
  return best;
}

// The site's own search data can name the page a search already ranks with. When that is a page
// the engine did not write, a new page would compete with our own: it becomes a strengthen brief.
// The home page and a section hub rank for many searches and answer none, so they do not count.
export function rankedOwnPage(cfg, target, corpus) {
  const key = (r) => r.replace(/(\/index)?\.html?$/, '').replace(/\/$/, '');
  const url = target.signals?.gsc_page;
  const at = url ? routeOfUrl(cfg, url) : null;
  if (!at || !key(at)) return null;
  const hubs = [cfg.output.url_prefix, ...Object.values(cfg.languages || {}).flatMap((l) => [l?.home_url, l?.section_url])];
  if (hubs.some((h) => h && routeOfUrl(cfg, h) && key(routeOfUrl(cfg, h)) === key(at))) return null;
  const same = corpus.filter((c) => c.kind !== 'reserved' && key(c.route) === key(at));
  if (!same.length || same.some((c) => c.kind === 'engine')) return null;
  const c = same[0];
  return { url: c.url, route: c.route, kind: c.kind, matched_text: c.sets[0].text, by: 'the search data names this page as already ranking for it', score: 1 };
}

// Same answer: the draft's direct answer against every live engine page's stored draft.
export function answerShingles(text) { return shingles(text, 3); }
export function matchAnswer(cfg, answer, answers) {
  const th = { ...DISTINCT_DEFAULTS, ...(cfg.distinct || {}) };
  const sh = answerShingles(answer);
  let best = null;
  for (const a of answers) {
    const j = jaccard(sh, a.sh);
    if (j >= th.same_answer && (!best || j > best.score)) best = { url: a.url, route: a.route, kind: 'engine', matched_text: a.text.slice(0, 120), by: `same answer (${j.toFixed(2)} >= ${th.same_answer})`, score: j };
  }
  return best;
}

export function engineAnswers(cfg, L, book) {
  const out = [];
  for (const p of book?.pages || []) {
    if (p.status !== 'live') continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(L.dir, 'drafts', `${p.slug}.json`), 'utf8'));
      if (d.direct_answer) out.push({ route: p.route, url: p.url || cfg.base_url + p.route, text: d.direct_answer, sh: answerShingles(d.direct_answer) });
    } catch { /* no stored draft: the intent check above still covers it */ }
  }
  return out;
}

// Count of distinct intents among the live engine pages (near-twins count once).
export function distinctCount(cfg, pages) {
  const sw = siteWordsOf(cfg);
  const th = { ...DISTINCT_DEFAULTS, ...(cfg.distinct || {}) };
  const reps = [];
  for (const p of pages) {
    const w = intentWords(p.query, sw);
    if (!reps.some((r) => sameIntent(w, r, th))) reps.push(w);
  }
  return reps.length;
}
