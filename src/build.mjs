// BUILD (daily): one page per easy, DISTINCT search, published straight away
// once it passes the gate, only while the site is under its outcome-gated cap
// (cap.mjs). A search with the same intent as an existing page becomes a
// "strengthen <URL>" brief instead (distinct.mjs).
import { googleBrake } from './brake.mjs';
import { missingMessage, missingStrings, primaryLang, siteLang } from './language.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { ledger } from './ledger.mjs';
import { buildIndex } from './site-index.mjs';
import { freeChat, parseJsonAnswer } from './llm.mjs';
import { render, pageRel, pageUrl, withRelatedLink, fitMeta } from './render.mjs';
import { gateReport, LIMITS, GATE_VERSION, rivalPattern } from './gate.mjs';
import { centralDate, slugify, tokenOverlap, shingles, stripTags, sha256, fetchText, daysBetween, pastSoft, progress, wordCount } from './util.mjs';
import { intentKey as keyOf } from './find.mjs';
import { currentCap, liveEnginePages, recordHeld, CAP_DEFAULTS } from './cap.mjs';
import { corpusFor, matchIntent, rankedOwnPage, matchAnswer, engineAnswers, intentWords, siteWordsOf, answerShingles } from './distinct.mjs';
import { isProtected, publishedFrozen, approvalOf } from './config.mjs';
import { laneQueue, laneRatio } from './compete.mjs';
import { productBrief, productClaims, hasProduct, productName } from './product.mjs';
import { markSeed } from './seeds.mjs';
import { reasonHead, addReason } from './zero-published.mjs';

export const DROP_RETRY_DAYS = 28;
// A drop whose every problem is one the next draft can fix (a length aim, too few
// working sources, a malformed or missing model answer) is tried again after
// FIXABLE_RETRY_DAYS, starting from last time's problems; after
// FIXABLE_MAX_DROPS drops of the same search it waits the full DROP_RETRY_DAYS.
export const FIXABLE_RETRY_DAYS = 3;
export const FIXABLE_MAX_DROPS = 3;
const FIXABLE = [/^b[45] .* words \(aim \d/, /^b9 \d+ words of visible text/, /^facts: needs at least 2 distinct sources/, /^facts: needs a facts_heading/, /^the answer was not the JSON object/, /^no draft from the free model/];
export const fixableDrop = (d) => Array.isArray(d.reason) && d.reason.length > 0 && d.reason.every((r) => FIXABLE.some((re) => re.test(String(r))));
// Pages are written in the site's language; a search clearly in another language
// (a stopword from it, or letters English never uses) is skipped, not queued.
const NOT_ENGLISH = /\b(gibt|es|was|besseres|kosten|sessie|hoe|vaak|vinden|wat|het|een|und|oder|wie|f\u00fcr|ist|nicht|que|para|como|los|las|por|qu\u00e9|c'est|pour|avec|les|des|une|est)\b|[\u00e0-\u00ff\u00df]/i;
export const retryWaitDays = (d, dropsOfQuery) => (fixableDrop(d) && dropsOfQuery < FIXABLE_MAX_DROPS ? FIXABLE_RETRY_DAYS : DROP_RETRY_DAYS);
export const offLanguage = (cfg, query) => (cfg.language || 'en').startsWith('en') && NOT_ENGLISH.test(String(query));
// v1.22.0 (5 Dec 2026, her words: "this is very very fucking important… we need to sort this shit out asap"):
// the top drop reason across her sites was length, not facts: porchandparty901.com's ledger held
// "b5 FAQ answer is N words" 44 times; wekeepyouspry.com and peacebestillapp.com the same. Free models
// write 18-28 word answers and a whole-page redraft rarely fixes it. So before the gate, every answer
// under the floor (the direct answer and each FAQ answer) goes back to the model in ONE small call:
// "the same answer in 45-55 words, no new facts". A rewrite is kept only when it lands in the band and
// adds no number, price or capitalised name the original lacked; anything else keeps the original,
// and the gate judges it as before. Nothing is padded by code.
export const LENGTHEN_BAND = [LIMITS.faqAnswer[0], 70];
export const META_BAND = [LIMITS.meta[0], LIMITS.meta[1]];
const numbersOf = (t) => new Set(String(t).match(/\$?\d[\d,.]*%?/g) || []);
const namesOf = (t) => new Set((String(t).match(/(?<!^|[.!?]\s)\b[A-Z][a-z]{2,}\b/g) || []));
// Why a rewrite is refused, or '' when it is kept. `known` is the rest of the same draft (its H1, questions, other
// answers) plus the site's own name: a word already on the page is not a new fact. A new number is never let through.
export function rewriteVerdict(before, after, { chars = false, known = '' } = {}) {
  const [lo, hi] = chars ? META_BAND : LENGTHEN_BAND;
  const n = chars ? String(after || '').length : wordCount(after);
  if (!after) return 'empty';
  if (n < lo || n > hi) return `${n} ${chars ? 'characters' : 'words'}, wanted ${lo}-${hi}`;
  const bn = numbersOf(before); for (const x of numbersOf(after)) if (!bn.has(x)) return `added the number ${x}`;
  const bw = new Set(`${before} ${known}`.split(/\W+/)); for (const x of namesOf(after)) if (!bw.has(x)) return `added the name ${x}`;
  return '';
}
export const keepRewrite = (before, after, opts) => !rewriteVerdict(before, after, opts);
// A model's reply to "give me JSON items" comes in more shapes than {"items":[{id,text}]}: a bare array, an object
// keyed by id, "FAQ 1" for "faq1", "answer" for "text". All of them mean the same thing; none of them adds a fact.
const idKey = (x) => String(x ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
export function rewrittenItems(parsed) {
  const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items
    : (parsed && typeof parsed === 'object' ? Object.entries(parsed.items && typeof parsed.items === 'object' ? parsed.items : parsed).map(([id, text]) => ({ id, text })) : []);
  const got = new Map();
  for (const x of rows) {
    const text = typeof x?.text === 'string' ? x.text : String(x?.text ?? x?.answer ?? x?.rewrite ?? x?.a ?? '');
    if (x?.id !== undefined && text.trim()) got.set(idKey(x.id), text.trim());
  }
  return got;
}
const rewriteAsk = (items, refused = {}) => 'Rewrite each item below. For an item with unit "words" write 5 sentences of 9 to 12 words each (45 to 60 words in all, count them); for unit "characters" write 125-155 characters (count them). Keep the same meaning and the same facts. Add no new number, price, date, name, promise or claim: explain, give the reason or the next step instead. Plain words.' + (Object.keys(refused).length ? ' Your last rewrite of some items was refused; each says why under "refused": fix exactly that. Where an item carries "previous", that is your last rewrite: keep it and add the sentences asked for, do not start again.' : '') + ' Reply with only JSON: {"items":[{"id":"...","text":"..."}]}\n\n' + JSON.stringify({ items: items.map((it) => ({ ...it, ...(refused[it.id] ? { refused: refused[it.id].why, ...(refused[it.id].previous ? { previous: refused[it.id].previous } : {}) } : {}) })) });
export async function lengthenShort(draft, { cfg, chat, fetchImpl }) {
  if (!draft) return draft;
  const short = [];
  if (wordCount(draft.direct_answer) < LIMITS.answer[0]) short.push({ id: 'answer', unit: 'words', text: draft.direct_answer });
  (draft.faq || []).forEach((f, i) => { if (wordCount(f.a) < LIMITS.faqAnswer[0]) short.push({ id: `faq${i}`, unit: 'words', q: f.q, text: f.a }); });
  if (draft.meta_description && String(draft.meta_description).length < LIMITS.meta[0]) short.push({ id: 'meta', unit: 'characters', text: draft.meta_description });
  if (!short.length) return draft;
  const known = [cfg?.site_name, draft.h1, draft.title_lead, draft.direct_answer, ...(draft.faq || []).flatMap((f) => [f.q, f.a])].filter(Boolean).join(' ');
  const out = { ...draft, faq: (draft.faq || []).map((f) => ({ ...f })) };
  let todo = short, refused = {};
  // Two asks at most: the second names, for each refused item, exactly why (a new number, a new name, the wrong length).
  for (let round = 0; round < 2 && todo.length; round++) {
    const r = await chat({ cfg, messages: [{ role: 'user', content: rewriteAsk(todo, refused) }], fetchImpl });
    if (!r?.ok) { progress('lengthen', `round ${round + 1}: no answer from the free model`); break; }
    const got = rewrittenItems(parseJsonAnswer(r.answer));
    if (!got.size) progress('lengthen', `round ${round + 1}: the reply was not the items asked for`);
    const next = []; refused = {};
    for (const it of todo) {
      const t = got.get(idKey(it.id));
      const why = t ? rewriteVerdict(it.text, t, { chars: it.id === 'meta', known }) : 'no rewrite came back for this item';
      if (!why) { if (it.id === 'answer') out.direct_answer = t; else if (it.id === 'meta') out.meta_description = t; else out.faq[Number(it.id.slice(3))].a = t; continue; }
      progress('lengthen', `round ${round + 1}: ${it.id} kept as written (${why})`);
      // A rewrite that was only too short is handed back to be extended, with how many sentences to add: Llama 3.3 and Nemotron
      // write about half the words asked for (20-38 of 45-55), and asking again from the original gave the same half.
      const n = t ? wordCount(t) : 0;
      const tooShort = it.id !== 'meta' && n > 0 && n < LENGTHEN_BAND[0];
      refused[it.id] = tooShort ? { why: `${why}; add ${Math.ceil((LENGTHEN_BAND[0] - n) / 10) + 1} more plain sentences`, previous: t } : { why };
      next.push(it);
    }
    todo = next;
  }
  return out;
}

export const MAX_ATTEMPTS = 3; // one draft + two fix passes, then drop

export function menuRoutes(cfg) {
  if (Array.isArray(cfg.menu_pages)) return new Set(cfg.menu_pages);
  const home = path.join(cfg.root, 'index.html');
  if (!fs.existsSync(home)) return new Set();
  const html = fs.readFileSync(home, 'utf8');
  const out = new Set();
  for (const nav of html.match(/<nav[\s\S]*?<\/nav>/gi) || []) for (const m of nav.matchAll(/href=["'](\/[^"'#?]*)/g)) out.add(m[1]);
  return out;
}

export function pickRelated(cfg, index, query, { exclude = new Set(), n = 3, editable = false, menu = new Set() } = {}) {
  return index
    .filter((p) => !exclude.has(p.route) && p.title && !(editable && (p.protected || (cfg.menu_pages_need_approval && menu.has(p.route)) || (p.canonical && !p.canonical.startsWith(cfg.base_url)))))
    .map((p) => ({ p, s: Math.max(tokenOverlap(p.h1 || p.title, query), tokenOverlap(p.title, query) * 0.9) }))
    .filter((x) => x.s >= 0.34)
    .sort((a, b) => b.s - a.s)
    .slice(0, n)
    .map((x) => x.p);
}

// How a page is named to the model: its H1, the words a reader sees, never the "Title | Site"
// browser-tab form (the model copied "Can you leave? | Dianne's Place" into prose). A bare
// string (a calendar slot's related list) loses a trailing "| Site" / "— Site" suffix.
export function pageName(cfg, page) {
  if (page && typeof page === 'object' && page.h1) return String(page.h1).trim();
  const t = String((page && typeof page === 'object' ? page.title : page) || '').trim();
  const names = [cfg.site_name, cfg.site_words].filter(Boolean).map((n) => String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return names.length ? t.replace(new RegExp(`\\s*[|–—-]\\s*(?:${names.join('|')})\\s*$`, 'i'), '').trim() : t;
}

// v1.24.0: a site's reference pages (config "sources"). Why: with nothing to cite, the free models
// guessed deep links on dental bodies' sites that are gone (ada.org, mouthhealthy.org 404) or refuse
// automated checks (aae.org, mayoclinic.org 403), so every draft failed the 2-source floor and
// cynthiabrowndds.com published 0 pages from 8 to 10 Dec 2026. Each listed page is still fetched
// like any source; a page that is down does not count.
export function sourcesBrief(cfg) {
  if (!cfg.sources?.length) return '';
  return `\nReference pages for this site's topics that answer the source check today. When one of them states a fact you use, cite that page's exact URL as the fact's source_url. Any other source_url must be a page you are certain exists at that exact address: a guessed deep link fails the check and the page is not published. Never cite a listed page for a fact it does not state.${cfg.sources.map((s) => `\n- ${s.name}: ${s.url}`).join('')}`;
}

export function draftPrompt(cfg, target, related, problems) {
  const facts = cfg.health?.real_facts ? `\nReal facts on record (use only these for services/hours): ${JSON.stringify(cfg.health.real_facts)}` : '';
  // v1.5.0: a search that names one of the site's places gets real local substance, never a city-name swap.
  const places = cfg.local ? [cfg.local.city, ...(cfg.local.neighbourhoods || [])].filter(Boolean) : [];
  const place = places.find((pl) => String(target.query).toLowerCase().includes(String(pl).toLowerCase()));
  const local = place && cfg.local?.substance ? `\nThis is a local page for ${place}. ${cfg.local.substance}` : '';
  // v1.16.0: a comparison search names other companies' products. Every claim about one is a sourced
  // fact (risk brain: claims about another company need a source), and the gate checks it by the
  // names the model lists in "rivals".
  // v1.17.0: a hand-given seed is a person choosing an app; it gets the comparison rules too
  // (a rival is named only in a sourced fact), plus what the searcher asked for by name.
  const choosing = Boolean(target.comparison || target.seed);
  const wants = target.seed?.wants?.length ? `\nThe person searching asked for: ${target.seed.wants.join(', ')}. For each, say plainly whether ${productName(cfg)} has it, using only the facts about ${productName(cfg)} below; never say it has one the facts do not state.` : '';
  const seedLine = target.seed ? `\nThis is a search people run before they pick an app or tool for this need. Explain how to choose, name where ${productName(cfg)} fits and who it does not fit, and stay fair to the other options.${wants}` : '';
  const versus = choosing ? `${seedLine}\nThis search compares options. Name every company, product or service the search or the page names exactly as that company spells it, and list each one in "rivals" (never ${cfg.site_name} itself; [] when the options are not companies or products, such as two methods). Anything you say about a rival (what it does, offers, costs, lacks or its terms) goes in "facts" with the URL of the rival's own page or an independent publication that states it; give one section a "table" ({"columns": ["2-4 short headers"], "rows": [["one cell per column"], ...]}, 2-8 rows) that lays out how to choose: what the reader decides by and which kind of person each option fits, never what a rival offers, costs or lacks; in the rest of the page a rival's name appears only in headings or in a sentence that repeats one of those facts word for word, so the direct answer defines the choice in your own words without naming a rival (for example "Choosing a coaching platform for a sales team is ..."). Never call a rival bad, a scam or worse, never imply ${cfg.site_name} is affiliated with or endorsed by one, and say plainly who each option fits. A rival's own public page (what it is, what it offers) is a fine source. Something about a rival you cannot source is left out: write instead what the reader should check and where, so the page still helps them choose. The page is checked: an unsourced sentence about a rival stops it from being published.` : '';
  return [
    { role: 'system', content: `You write one web page that answers one search for ${cfg.site_name} (${cfg.base_url}). Audience: ${cfg.audience}. Voice (how to write; never copy these sentences into the page): ${cfg.voice}. You return ONLY a JSON object, no prose around it.` },
    { role: 'user', content: `Search to answer: "${target.query}"
Existing pages on the site you may mention by name (do not invent others): ${related.map((r) => pageName(cfg, r)).join(' | ') || 'none'}
The page ends by inviting the reader to: ${cfg.action.label}.${facts}${local}${productBrief(cfg)}${sourcesBrief(cfg)}${versus}

Return JSON with exactly these keys:
{
 "h1": "the search phrased as a clear question or title, 30-70 characters",
 "title_lead": "the search first, ${LIMITS.title[0] - cfg.site_name.length - 3 > 10 ? LIMITS.title[0] - cfg.site_name.length - 3 : 15}-${LIMITS.title[1] - cfg.site_name.length - 3} characters, no site name",
 "meta_description": "${LIMITS.meta[0]}-${LIMITS.meta[1]} characters, plain answer to the search",
 "language": "the two-letter ISO 639-1 code of the language you wrote this page in, for example en or es",
 "direct_answer": "${LIMITS.answer[0]}-${LIMITS.answer[1]} words that answer the search outright and define it in the form '<subject> is ...'",
 "sections": [ {"heading": "a question people ask about this, written as a full question ending in a question mark, never a statement or label", "paragraphs": ["120-180 words", "..."], "bullets": ["optional: 3-6 short list items"]} ],  // 4-5 sections, 650+ words in total; at least one section has "bullets"
 "faq": [ {"q": "a related question", "a": "${LIMITS.faqAnswer[0]}-${LIMITS.faqAnswer[1]} words"} ],  // exactly 4
 "facts_heading": "a short question heading for the facts below, in the page's voice, ending in a question mark, that asks what they help the reader do (for example 'What should you check before you plan the food table?'); never 'What the sources say', 'Sources' or 'Facts'",
 "facts": [ {"claim": "one checkable fact, in one plain sentence, that this reader can act on for this search (a safety rule, a timing, a local rule or condition that changes their plan); never trivia such as which county a town is in or how big it is", "source_url": "https URL of the exact public page that states it (government, university, major publication)", "source_name": "publisher name"} ]  // 2-4, from at least 2 different sources${choosing ? ',\n "rivals": ["each other company, product or service the page names"]' : ''}
}
If this search does not fit the audience or the site (a different meaning of the words, someone else's brand), return {"skip":"why"} instead.
Hard rules: no statistics, percentages or "studies show" anywhere except inside "facts"; no prices, fees or money amounts (in digits or words, e.g. "$49" or "forty-nine dollars") anywhere except inside "facts" with a source that states them; no named people, quotes, doctors, credentials, reviews, testimonials or star ratings; no sentence or phrase repeated anywhere on the page (say each thing once, in words only this page would use); no promises of outcomes${cfg.health_gate !== 'none' ? '; no treatment or outcome claims, never "painless", no medical advice, no hours or services beyond the real facts' : ''}; no filler; second person, short sentences.${problems ? `\n\nYour previous draft failed these checks; fix every one:\n- ${problems.join('\n- ')}` : ''}` },
  ];
}

// Lengths are fitted where the page is written (render.mjs); kept exported here for callers.
export { fitMeta };

// v1.16.0: a comparison page lays the options out in a table (ship-ready search d2: "a table for any
// comparison"). Kept only when it is a real grid: 2-4 columns, 2-8 rows, every row as wide as the header.
function tableOf(t, str) {
  if (!t || !Array.isArray(t.columns) || !Array.isArray(t.rows)) return {};
  const columns = t.columns.map(str);
  const rows = t.rows.filter(Array.isArray).map((r) => r.map(str));
  if (columns.length < 2 || columns.length > 4 || columns.some((c) => !c) || rows.length < 2 || rows.length > 8 || rows.some((r) => r.length !== columns.length || r.some((c) => !c))) return {};
  return { table: { columns, rows } };
}

export function cleanDraft(d) {
  if (!d || typeof d !== 'object') return null;
  const str = (x) => (typeof x === 'string' ? x.trim() : '');
  const out = {
    h1: str(d.h1), title_lead: str(d.title_lead), meta_description: str(d.meta_description), direct_answer: str(d.direct_answer),
    sections: (Array.isArray(d.sections) ? d.sections : []).map((s) => ({ heading: str(s?.heading), paragraphs: (Array.isArray(s?.paragraphs) ? s.paragraphs : []).map(str).filter(Boolean), bullets: (Array.isArray(s?.bullets) ? s.bullets : []).map(str).filter(Boolean).slice(0, 8), ...tableOf(s?.table, str) })).filter((s) => s.heading && s.paragraphs.length),
    faq: (Array.isArray(d.faq) ? d.faq : []).map((f) => ({ q: str(f?.q), a: str(f?.a) })).filter((f) => f.q && f.a).slice(0, 6),
    facts_heading: str(d.facts_heading),
    facts: (Array.isArray(d.facts) ? d.facts : []).map((f) => ({ claim: str(f?.claim), source_url: str(f?.source_url), source_name: str(f?.source_name) })).filter((f) => f.claim && /^https:\/\//.test(f.source_url)).slice(0, 4),
    ...(str(d.language) ? { language: primaryLang(d.language) || str(d.language) } : {}),
    ...(Array.isArray(d.rivals) ? { rivals: [...new Set(d.rivals.map(str).filter(Boolean))].slice(0, 8) } : {}),
  };
  if (!(out.h1 && out.direct_answer && out.sections.length && out.faq.length)) return null;
  return defineLead(capRepeats(out));
}

// v1.7.1: a stock sentence the model repeats ("you give us the date and the place, and we bring
// everything") is template filler: the Monday page-quality sample fails any page whose body repeats
// an 8-word phrase more than 3 times (p-n-p, 7 Nov 2026: 5 of 5 question pages). The first three uses
// stay (the sample's own line, boss-os QUALITY.SLOT_MAX); every later sentence that would use an 8-word
// phrase a fourth time is dropped. A paragraph, bullet or FAQ answer is never emptied by this.
export const REPEAT_WORDS = 8;
export const REPEAT_MAX = 3;
const ABBREV = /\b(?:Mt|St|Dr|Mr|Mrs|Ms|Jr|Sr|Ave|Rd|Blvd|vs|etc|e\.g|i\.e|[A-Z])\.$/;
const wordsOf = (t) => String(t).toLowerCase().match(/[a-z0-9][\w'’-]*/g) || [];
const phrases = (t, n = REPEAT_WORDS) => { const w = wordsOf(t), out = []; for (let i = 0; i + n <= w.length; i++) out.push(w.slice(i, i + n).join(' ')); return out; };
export function capRepeats(d) {
  const seen = new Map();
  const keep = (text) => {
    // A full stop after an abbreviation ("Mt. Moriah Station") does not end the sentence.
    const sentences = String(text).split(/(?<=[.!?])\s+/).filter(Boolean).reduce((a, x) => (a.length && ABBREV.test(a[a.length - 1]) ? (a[a.length - 1] += ` ${x}`, a) : (a.push(x), a)), []);
    const kept = sentences.filter((s) => { const ph = phrases(s); if (ph.some((x) => (seen.get(x) || 0) >= REPEAT_MAX)) return false; ph.forEach((x) => seen.set(x, (seen.get(x) || 0) + 1)); return true; });
    return kept.length ? kept.join(' ') : '';
  };
  const direct_answer = keep(d.direct_answer) || d.direct_answer;
  const sections = (d.sections || []).map((s) => {
    const paragraphs = (s.paragraphs || []).map(keep).filter(Boolean);
    return { ...s, paragraphs: paragraphs.length ? paragraphs : (s.paragraphs || []).slice(0, 1), bullets: (s.bullets || []).map((b) => keep(b) || b) };
  });
  const faq = (d.faq || []).map((f) => ({ ...f, a: keep(f.a) || f.a }));
  return { ...d, direct_answer, sections, faq };
}

// v1.9.2: the answer under the H1 must define its subject ("X is ...", page-shape b4). The prompt asks
// for it, but free models often open "To X, do Y" or "X services include Y" (porchandparty901.com,
// 9 Nov 2026: /questions/party-rentals-memphis failed the Monday sample's b4). The writer rewrites
// those two shapes without adding facts; any other lead is sent back to the model (BUILD) once more.
export const DEFINES = /\b(is|are)\b/; // the same test as the gate's b4 note and boss-os page-quality-sample b4
const NOT_IMPERATIVE = /^(you|your|we|our|i|it|they|this|that|there|the|a|an|most|many|some|all|people)\b/i;
export function defineLead(d) {
  const a = String(d?.direct_answer || '');
  if (!a || DEFINES.test(a)) return d;
  let m = a.match(/^To ([^,.;:]{3,140}), ([a-z][\s\S]*)$/);
  if (m && !NOT_IMPERATIVE.test(m[2])) return { ...d, direct_answer: `The way to ${m[1]} is to ${m[2]}` };
  m = a.match(/^([A-Z][^,.;:]{2,100}?) (include|includes|offer|offers|cover|covers|feature|features|mean|means) ([\s\S]+)$/);
  if (m) return { ...d, direct_answer: `${m[1]} ${m[2].endsWith('s') ? 'is' : 'are'} ${m[3]}` };
  return d;
}

// v1.9.0: the page-shape gaps v1.7.1 fixes at write time, read off a live page, so CHECK can
// re-render pages built before it (reshape): a how-to with no numbered steps (d2) and template
// filler (an 8-word phrase more than REPEAT_MAX times in <main>). Same tests as the write path.
export function shapeGaps(html, query) {
  const main = (String(html).match(/<main[\s\S]*?<\/main>/i) || [String(html)])[0];
  const title = stripTags((String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
  const h1 = stripTags((main.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '');
  const out = {};
  if (/\bhow to\b/i.test(`${query || ''} ${title} ${h1}`) && !/<ol\b/i.test(main)) out.steps = 'd2: a how-to page has no numbered steps';
  const seen = new Map();
  for (const x of phrases(stripTags(main.replace(/<\/(p|li|h[1-6]|section)>/gi, ' </$1>')))) seen.set(x, (seen.get(x) || 0) + 1);
  const top = [...seen].filter(([, c]) => c > REPEAT_MAX).sort((a, b) => b[1] - a[1])[0];
  if (top) out.filler = `filler: "${top[0]}" appears ${top[1]} times`;
  // v1.9.2: only the engine's own answer paragraph (class="direct-answer") is read for b4.
  const lead = main.match(/<p class="direct-answer">([\s\S]*?)<\/p>/i);
  if (lead && !DEFINES.test(stripTags(lead[1]))) out.lead = 'b4: the answer under the H1 defines nothing ("X is ...")';
  return out;
}

// v1.16.0: a fact that names a rival (a comparison page's "rivals") counts only when its source page
// names that rival too, so a fact pinned to the wrong company (a draft for "second nature
// alternatives" cited a page about another product) is not a source for it.
export async function verifyFacts(facts, fetchImpl = fetch, rivals = []) {
  const named = (t, x) => rivalPattern(x).test(t);
  for (const f of facts) {
    if (f.verified !== undefined) continue;
    const r = await fetchText(f.source_url, { fetchImpl, timeoutMs: 10000, headers: { 'user-agent': 'Mozilla/5.0 (compatible; search-loop source check; +https://github.com/seq23/search-loop)' } });
    f.verified = r.status >= 200 && r.status < 400 && r.text.length > 500;
    f.checked_status = r.status;
    const unnamed = f.verified && rivals.find((x) => named(f.claim, x) && !named(r.text, x));
    if (unnamed) { f.verified = false; f.unnamed = unnamed; }
  }
  return facts;
}

const HARD_STOPS = ['FREE_MODEL_KEY_MISSING', 'FREE_MODEL_KEY_REFUSED', 'MODEL_PLAN_UNREADABLE', 'UNKNOWN_KIND'];
// Today's per-run guard after the mode (normal: cap.max_per_day 10; slow: 3; off: 0).
export function perDayLimit(cfg, rules) {
  if (!rules.build) return 0;
  const perDay = { ...CAP_DEFAULTS, ...(cfg.cap || {}) }.max_per_day;
  return rules.build_cap == null ? perDay : Math.min(perDay, rules.build_cap);
}

// Same intent as an existing page: no new page. The brief goes on the existing
// strengthen path (targets.json "strengthen", and the engine page's own
// strengthen queries) and into pages.json "redirected" for the week report.
export function redirectToStrengthen(L, book, target, match, { today, stage, frozen = false, cfg = null }) {
  if (cfg && target.seed) {
    const eng = !frozen && book.pages.find((p) => p.route === match.route && p.status === 'live');
    markSeed(L, cfg, target.query, eng
      ? { status: 'strengthen', at: today, url: eng.url, route: eng.route, reason: `same intent as the engine page ${eng.url} (${match.by}): strengthened there, not a second page` }
      : { status: 'answered_by', at: today, url: match.url, route: match.route, reason: frozen ? 'same intent as a page on a site whose published pages are frozen' : `same intent as ${match.url} (${match.by}), a page the engine does not edit` });
  }
  if (frozen) {
    // Published pages frozen on this site: the search is simply skipped; no brief touches the existing page.
    const rec = { query: target.query, at: today, reason: [`same intent as ${match.url} (${match.by}); skipped, published pages are frozen on this site`] };
    book.dropped.push(rec);
    return rec;
  }
  const rec = { query: target.query, at: today, url: match.url, route: match.route, kind: match.kind, matched_by: match.by, matched_text: match.matched_text, stage };
  book.redirected ||= [];
  book.redirected.push(rec);
  book.redirected = book.redirected.slice(-500);
  const eng = book.pages.find((p) => p.route === match.route && p.status === 'live');
  if (eng) eng.extra_queries = [...new Set([...(eng.extra_queries || []), target.query])].slice(-10);
  const t = L.read('targets', null);
  if (t) {
    t.strengthen ||= [];
    if (!t.strengthen.some((x) => x.query === target.query && x.page === match.route)) t.strengthen.unshift({ query: target.query, page: match.route, url: match.url, score: target.score, from: 'distinct-gate', matched_by: match.by, at: today });
    t.strengthen = t.strengthen.slice(0, 100);
    L.write('targets', t);
  }
  return rec;
}

// Approval mode: pages the owners approved go live (copied from the queue to
// their real route); declined pages leave the queue for good. Nothing else
// ever moves a queued page into the site.
export function promoteApproved(cfg, appr, L, book, today, result, notes) {
  const file = path.join(cfg.root, appr.approvals_file);
  let list = {};
  if (fs.existsSync(file)) {
    try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { notes.push(`NAMED NOTE [APPROVALS_UNREADABLE] ${appr.approvals_file} is not valid JSON (${e.message}); no queued page went live this run`); return; }
  }
  const ids = (xs) => new Set((Array.isArray(xs) ? xs : []).map((x) => (typeof x === 'string' ? x : x?.slug)).filter(Boolean));
  const ok = ids(list.approved); const no = ids(list.declined);
  let went = 0; let declined = 0;
  const drop = (src) => { if (cfg.output.format === 'dir-index') fs.rmSync(path.dirname(src), { recursive: true, force: true }); else fs.rmSync(src, { force: true }); };
  for (const p of book.pages) {
    if (p.status !== 'pending_approval') continue;
    const src = path.join(cfg.root, appr.pending_dir, p.rel);
    if (no.has(p.slug)) { drop(src); p.status = 'declined'; p.declined_at = today; declined++; continue; }
    if (!ok.has(p.slug)) continue;
    const dest = path.join(cfg.root, p.rel);
    if (!fs.existsSync(src)) { notes.push(`NAMED NOTE [APPROVED_PAGE_MISSING] "${p.slug}" is approved but ${appr.pending_dir}/${p.rel} is gone; it stays off the site`); continue; }
    if (fs.existsSync(dest) || isProtected(cfg, p.rel)) { notes.push(`NAMED NOTE [APPROVED_PATH_TAKEN] "${p.slug}" is approved but ${p.rel} already exists or is protected; it stays in the queue`); continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    drop(src);
    p.status = 'live'; p.published_at = today; p.approved_at = today;
    result.published++; went++;
  }
  if (went || declined) { L.write('pages', book); notes.push(`BUILD approval: ${went} approved page(s) went live, ${declined} declined page(s) left the queue`); }
}

export async function build(cfg, { mode, rules, now = new Date(), fetchImpl = fetch, chat = freeChat, notes = [] } = {}) {
  const L = ledger(cfg);
  const today = centralDate(now);
  const result = { published: 0, dropped: 0, attempted: 0, related_links: 0, quota: 0, redirected: 0, held: 0, mode, drop_reasons: {} };
  // v1.21.0: why each search this run made no page, by problem head (ZERO_PUBLISHED names the top 3).
  const why = (r) => addReason(result.drop_reasons, reasonHead(r));
  if (!rules.build) { notes.push('BUILD skipped: mode=off'); return result; }
  const book = L.pages();
  book.pages ||= []; book.dropped ||= []; book.redirected ||= [];
  const appr = approvalOf(cfg);
  if (appr) { result.queued = 0; promoteApproved(cfg, appr, L, book, today, result, notes); }
  const made = () => result.published + (result.queued || 0);
  // Approval mode: the day's limit counts pages written to the queue, not approvals.
  const publishedToday = book.pages.filter((p) => (appr ? p.queued_at === today : p.published_at === today)).length;
  const perDay = perDayLimit(cfg, rules);
  const dayLeft = Math.max(0, perDay - publishedToday);
  let capState = currentCap(cfg, L, book);
  const live = liveEnginePages(book).length;
  const room = Math.max(0, capState.max_live_pages - live);
  result.cap = { max_live_pages: capState.max_live_pages, live, room };
  result.quota = Math.min(dayLeft, room);
  if (!dayLeft) { notes.push(`BUILD: today's limit (${perDay}) already published`); return result; }
  const brake = googleBrake(book, today);
  result.brake = { state: brake.state, judged: brake.judged, listed: brake.listed };
  if (brake.state !== 'none') notes.push(`NAMED NOTE [GOOGLE_BRAKE] ${brake.reason}`);
  if (!brake.left) { result.quota = 0; return result; }
  result.quota = Math.min(result.quota, brake.left);
  // v1.30.0: only a topic the relevance screen kept is ever written; a list saved by an older engine waits for the next FIND.
  const list = L.read('targets', { targets: [] });
  const targets = (list.targets || []).filter((t) => t.kind === 'new' && t.screened === true);
  const unread = targets.length ? null : list.screen_not_read;
  if (unread) {
    // The same stops and notes a draft call that got no answer gives: a missing key is still a named stop, a used-up lane still a note.
    why('no answer from the free model');
    if (HARD_STOPS.includes(unread.stop)) { notes.push(`NAMED STOP [${unread.stop}] ${unread.reason}; BUILD wrote nothing, CHECK and the report still run`); result.stopped = unread.stop; return result; }
    notes.push('NAMED NOTE [TOPIC_CHECK_NOT_READ] the topic check could not run, so no page is written today; FIND tries again on the next daily run');
    if (unread.rate_limited || unread.stop === 'NO_FREE_MODEL') { result.lanes_out = unread.reason; result.mode = 'slow'; notes.push(`NAMED NOTE [FREE_MODEL_RATE_LIMITED] the free model route is rate-limited or exhausted (${unread.reason}); this run dropped itself to slow for today`); result.quota = Math.min(result.quota, Math.max(0, 3 - publishedToday)); }
    return result;
  }
  if (!targets.length) { why('NO_TARGETS: FIND has queued no new search'); notes.push('NAMED STOP [NO_TARGETS] FIND has produced no new searches to build; the next weekly FIND refills the list'); return result; }
  const taken = new Set(book.pages.map((p) => keyOf(p.query)));
  // A gate drop (reason is the gate's problem list) recorded under an older gate is
  // retried now; path drops and redirects keep the 28-day wait.
  const staleGateDrop = (d) => Array.isArray(d.reason) && d.gate !== GATE_VERSION && !String(d.reason[0] || '').startsWith('same intent as');
  const dropCount = new Map();
  for (const d of book.dropped) dropCount.set(keyOf(d.query), (dropCount.get(keyOf(d.query)) || 0) + 1);
  const waitFor = (d) => retryWaitDays(d, dropCount.get(keyOf(d.query)) || 0);
  const recentlyDropped = new Set([...book.dropped.map((d) => ({ d, wait: waitFor(d) })), ...book.redirected.map((d) => ({ d, wait: DROP_RETRY_DAYS }))]
    .filter(({ d, wait }) => daysBetween(d.at, today) < wait && !staleGateDrop(d)).map(({ d }) => keyOf(d.query)));
  // The last fixable drop's problems start the next draft, so the first pass fixes them.
  const lastProblems = new Map();
  for (const d of book.dropped) if (fixableDrop(d)) lastProblems.set(keyOf(d.query), d.reason); else lastProblems.delete(keyOf(d.query));
  const offLang = targets.filter((t) => offLanguage(cfg, t.query));
  if (offLang.length) result.skipped_language = offLang.length;
  const queue = targets.filter((t) => !taken.has(keyOf(t.query)) && !recentlyDropped.has(keyOf(t.query)) && !offLanguage(cfg, t.query));
  const index = buildIndex(cfg, { withText: true });
  const corpus = corpusFor(cfg, index, book);
  const inLang = (lang) => (p) => (p.lang || siteLang(cfg)) === lang;
  const answers = engineAnswers(cfg, L, book);
  const sw = siteWordsOf(cfg);
  const menu = menuRoutes(cfg);
  const frozen = publishedFrozen(cfg);
  const siblings = [];
  let failsInRow = 0;
  let heldStop = false;
  let considered = 0;
  // Lanes (v1.6.0): the next search comes from the lane behind its share of the
  // pages made so far (all engine pages + this run), so the 2:1 split holds even
  // when some searches are skipped or dropped.
  const laneMade = { can_be_one: 0, striking: 0 };
  for (const p of book.pages) if (p.lane && p.status !== 'declined') laneMade[p.lane] = (laneMade[p.lane] || 0) + 1;
  // Priority searches (find.priority_topics, v1.11.0) are taken before any other, in either lane.
  // v1.14.0: AI answer misses with no page that fits are taken first of all.
  const aiMiss = (t) => t.ai_miss_ids?.length > 0;
  // v1.16.0: comparison searches the free-model screen confirmed come next, before priority topics.
  const lanesAi = laneQueue(queue.filter(aiMiss), laneRatio(cfg), laneMade);
  const lanesCmp = laneQueue(queue.filter((t) => !aiMiss(t) && t.comparison), laneRatio(cfg), laneMade);
  // v1.17.0: hand-given seeds right after comparisons, before priority topics.
  const lanesSeed = laneQueue(queue.filter((t) => !aiMiss(t) && !t.comparison && t.seed), laneRatio(cfg), laneMade);
  const lanesFirst = laneQueue(queue.filter((t) => !aiMiss(t) && !t.comparison && !t.seed && t.priority), laneRatio(cfg), laneMade);
  const lanesRest = laneQueue(queue.filter((t) => !aiMiss(t) && !t.comparison && !t.seed && !t.priority), laneRatio(cfg), laneMade);
  const lanes = { next: () => lanesAi.next() || lanesCmp.next() || lanesSeed.next() || lanesFirst.next() || lanesRest.next() };
  for (let target = lanes.next(); target; target = lanes.next()) {
    if (made() >= room) { heldStop = true; break; }
    if (made() >= result.quota || result.attempted >= result.quota * 2 + 2 || considered >= result.quota * 6 + 10) break;
    considered++;
    // Distinct intent gate, before any model call: same intent as an existing page -> strengthen brief.
    const pre = matchIntent(cfg, target.query, corpus) || rankedOwnPage(cfg, target, corpus);
    if (pre) { redirectToStrengthen(L, book, target, pre, { today, stage: 'search', frozen, cfg }); if (frozen) result.skipped_same_intent = (result.skipped_same_intent || 0) + 1; else result.redirected++; continue; }
    if (pastSoft()) { notes.push(`NAMED NOTE [RUN_TIME_BUDGET] BUILD stopped at the run's time budget after ${result.attempted} search(es); the rest stay queued for the next run`); break; }
    result.attempted++;
    progress('build', `page ${result.attempted} (quota ${result.quota}): "${target.query}"`);
    const slug = slugify(target.query);
    const rel = pageRel(cfg, slug);
    const route = cfg.output.url_prefix + slug + (cfg.output.format === 'dir-index' ? '/' : '');
    if (fs.existsSync(path.join(cfg.root, rel)) || (appr && fs.existsSync(path.join(cfg.root, appr.pending_dir, rel))) || isProtected(cfg, rel)) { book.dropped.push({ query: target.query, at: today, reason: 'path exists or is protected' }); why('path exists or is protected'); result.dropped++; continue; }
    const related = pickRelated(cfg, index, target.query, { n: 3 });
    const seed = lastProblems.get(keyOf(target.query)) || null;
    let problems = null; let html = null; let draft = null; let gateNotes = []; let passing = null; let claimNotRead = null; let wordless = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const r = await chat({ cfg, messages: draftPrompt(cfg, target, related, problems || seed), fetchImpl });
      if (!r.ok) {
        if (r.stop === 'MODEL_TIME_BUDGET') { why('the run time budget was used before a model answered'); result.model_failed = (result.model_failed || 0) + 1; notes.push(`NAMED NOTE [RUN_TIME_BUDGET] ${r.reason}`); return finish(); }
        if (HARD_STOPS.includes(r.stop)) { notes.push(`NAMED STOP [${r.stop}] ${r.reason}; BUILD wrote nothing, CHECK and the report still run`); why(`${r.stop}: no model key or plan`); result.stopped = r.stop; return finish(); }
        failsInRow++;
        if (r.rateLimited || r.stop === 'NO_FREE_MODEL') {
          result.lanes_out = String(r.reason).slice(0, 400);
          if (result.mode !== 'slow') {
            result.mode = 'slow';
            notes.push(`NAMED NOTE [FREE_MODEL_RATE_LIMITED] the free model route is rate-limited or exhausted (${r.reason}); this run dropped itself to slow for today`);
            result.quota = Math.min(result.quota, Math.max(0, 3 - publishedToday));
          }
        }
        if (failsInRow >= 2) { why('no answer from the free model'); notes.push('BUILD stopped early: the free model route failed twice in a row'); return finish(); }
        break;
      }
      failsInRow = 0;
      const parsed = parseJsonAnswer(r.answer);
      if (parsed?.skip) { problems = [`off-audience: ${String(parsed.skip).slice(0, 120)}`]; html = null; break; }
      draft = cleanDraft(parsed);
      if (!draft) { problems = ['the answer was not the JSON object asked for, with every key filled']; continue; }
      // v1.28.0: a new page states its own language; unstated would render in the site's.
      if (!draft.language) { draft = null; problems = ['the answer was not the JSON object asked for, with every key filled: "language" is missing']; continue; }
      if (missingStrings(cfg, draft.language).length) { wordless = draft.language; draft = null; html = null; problems = null; break; }
      draft.meta_description = fitMeta(draft.meta_description);
      draft = await lengthenShort(draft, { cfg, chat, fetchImpl });
      const choosing = Boolean(target.comparison || target.seed);
      draft.facts = await verifyFacts(draft.facts, fetchImpl, choosing ? draft.rivals || [] : []);
      // A page links, and is linked from, pages in its own language only.
      const own = draft.language === siteLang(cfg) && related.every(inLang(draft.language)) ? related : pickRelated(cfg, index.filter(inLang(draft.language)), target.query, { n: 3 });
      html = render(cfg, { slug, draft, related: own.map((p) => ({ route: p.route, anchor: p.h1 || p.title })), published: today });
      // Distinct intent gate, after drafting: the H1 the model chose, and the answer it gave.
      const post = matchIntent(cfg, draft.h1, corpus) || matchAnswer(cfg, draft.direct_answer, answers);
      if (post) { draft = null; html = null; problems = null; target.__redirect = post; break; }
      ({ problems, notes: gateNotes } = gateReport({ query: target.query, html, facts: draft.facts, comparison: choosing, rivals: draft.rivals }, { cfg, corpus: index, siblings, selfRoute: route }));
      // v1.17.0: a draft that passed every other check is read against the product's own facts.
      // Not read (no free model, a bad answer) = no page this run; the search stays queued.
      if (!problems.length && hasProduct(cfg)) {
        const pc = await productClaims(cfg, draft, { chat, fetchImpl });
        if (!pc.ok) { claimNotRead = pc.notRead; html = null; problems = null; draft = null; break; }
        problems.push(...pc.problems);
      }
      // A missing heading is asked for again, but on the last try it is a note: the page still
      // shows its facts, below the FAQ under "Sources" (render.mjs), so it ships rather than drops.
      if (!draft.facts_heading && draft.facts.some((f) => f.verified)) (attempt < MAX_ATTEMPTS - 1 ? problems : gateNotes).push('facts: needs a facts_heading that says, in the page\'s voice, what the facts help the reader do');
      if (!problems.length) {
        // v1.9.2: a passing draft whose answer still defines nothing is asked for once more; it is kept
        // (with its gate note) if that try does not come back better.
        if (DEFINES.test(draft.direct_answer) || attempt >= MAX_ATTEMPTS - 1 || passing) break;
        passing = { html, draft, gateNotes };
        problems = [`b4 the direct answer must open by defining the subject in the form "<subject> is ...": "${draft.direct_answer.slice(0, 80)}"`];
        continue;
      }
    }
    if (passing && (!html || problems?.length || target.__redirect || !DEFINES.test(draft?.direct_answer || ''))) {
      ({ html, draft, gateNotes } = passing); problems = []; delete target.__redirect;
    }
    if (target.__redirect) { const m = target.__redirect; delete target.__redirect; why('same intent as an existing page, so no new page'); redirectToStrengthen(L, book, target, m, { today, stage: 'draft', frozen, cfg }); if (frozen) result.skipped_same_intent = (result.skipped_same_intent || 0) + 1; else result.redirected++; continue; }
    if (wordless) {
      const msg = missingMessage(cfg, wordless);
      book.dropped.push({ query: target.query, at: today, reason: msg });
      why('the page is in a language with no words for the page template');
      markSeed(L, cfg, target.query, { status: 'queued', at: today, reason: msg.slice(0, 200) });
      notes.push(`NAMED STOP [LANGUAGE_STRINGS_MISSING] ${msg}; "${target.query}" was not written and BUILD stopped`);
      result.dropped++;
      return finish();
    }
    if (claimNotRead && !html) {
      result.model_failed = (result.model_failed || 0) + 1; why('product check not read');
      notes.push(`BUILD: "${target.query}" not written: ${claimNotRead}; it stays queued for the next run`);
      markSeed(L, cfg, target.query, { status: 'queued', at: today, reason: `not written yet: ${claimNotRead}` });
      continue;
    }
    if (!html && !problems) { result.model_failed = (result.model_failed || 0) + 1; why('no answer from the free model'); continue; } // model never answered: retry next run, not a drop
    if (!html || problems?.length) {
      book.dropped.push({ query: target.query, at: today, gate: GATE_VERSION, reason: (problems || ['no draft from the free model']).slice(0, 5) });
      for (const pr of new Set((problems?.length ? problems : ['no draft from the free model']).map(reasonHead))) why(pr);
      markSeed(L, cfg, target.query, { status: 'queued', at: today, reason: `dropped by the page gate, tried again later: ${String((problems || ['no draft from the free model'])[0]).slice(0, 200)}` });
      result.dropped++;
      continue;
    }
    // Approval mode: the page goes into the owners' queue, never into the site.
    const full = appr ? path.join(cfg.root, appr.pending_dir, rel) : path.join(cfg.root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, html);
    siblings.push({ route, sh: shingles(stripTags(html)) });
    // Later searches this run are compared with this page too.
    corpus.push({ route, url: pageUrl(cfg, slug), kind: 'engine', slug, sets: [target.query, draft.h1].map((t) => ({ text: t, words: intentWords(t, sw) })).filter((x) => x.words.size) });
    answers.push({ route, url: pageUrl(cfg, slug), text: draft.direct_answer, sh: answerShingles(draft.direct_answer) });
    fs.mkdirSync(path.join(L.dir, 'drafts'), { recursive: true });
    fs.writeFileSync(path.join(L.dir, 'drafts', `${slug}.json`), JSON.stringify(draft, null, 2) + '\n');
    // Never an orphan: link the new page from up to N relevant existing pages
    // (not on a site whose published pages are frozen: those are never edited).
    const linkedFrom = [];
    const hosts = frozen || appr ? [] : pickRelated(cfg, index.filter(inLang(draft.language)), target.query, { n: cfg.related.max_pages_per_new_page, editable: true, menu });
    for (const h of hosts) {
      const file = path.join(cfg.root, h.rel);
      const before = fs.readFileSync(file, 'utf8');
      const after = withRelatedLink(before, { route, anchor: draft.h1 });
      if (!after || after === before) continue;
      fs.writeFileSync(file, after);
      linkedFrom.push({ rel: h.rel, route: h.route, before_hash: sha256(before), after_hash: sha256(after) });
    }
    result.related_links += linkedFrom.length;
    if (appr) {
      book.pages.push({ slug, query: target.query, lane: target.lane || 'striking', ...(target.priority ? { priority: target.priority } : {}), ...(target.comparison ? { comparison: true } : {}), score: target.score, scores: target.scores, reasons: target.reasons || [], signals: target.signals, rel, route, url: pageUrl(cfg, slug), published_at: null, queued_at: today, status: 'pending_approval', pending_rel: path.posix.join(appr.pending_dir, rel), hash: sha256(html), model: 'free-route', facts: draft.facts.filter((f) => f.verified).map((f) => f.source_url), linked_from: [], checks: {}, ...(gateNotes.length ? { gate_notes: gateNotes } : {}) });
      markSeed(L, cfg, target.query, { status: 'queued', at: today, reason: `written to the owners' approval queue (${appr.pending_dir}); live once approved` });
      result.queued++; laneMade[target.lane || 'striking']++;
      continue;
    }
    markSeed(L, cfg, target.query, { status: 'built', at: today, url: pageUrl(cfg, slug), route });
    book.pages.push({ slug, query: target.query, lane: target.lane || 'striking', ...(target.priority ? { priority: target.priority } : {}), ...(target.comparison ? { comparison: true } : {}), ...(target.seed ? { seed: true } : {}), score: target.score, scores: target.scores, reasons: target.reasons || [], signals: target.signals, rel, route, url: pageUrl(cfg, slug), published_at: today, status: 'live', hash: sha256(html), model: 'free-route', facts: draft.facts.filter((f) => f.verified).map((f) => f.source_url), linked_from: linkedFrom, checks: {}, ...(gateNotes.length ? { gate_notes: gateNotes } : {}) });
    result.published++; laneMade[target.lane || 'striking']++;
    if (gateNotes.length) result.noted = (result.noted || 0) + 1;
  }
  if (!heldStop && room < dayLeft && made() >= room && queue.length > considered) heldStop = true;
  return finish();
  function finish() {
    if (!made() && result.quota && !Object.keys(result.drop_reasons).length) why(considered ? 'searches were tried but none was written' : 'no search left to try: each was built, dropped recently or is off-language');
    if (heldStop || room === 0) {
      result.held = Math.max(0, Math.min(dayLeft - result.published, queue.length - considered));
      if (result.held) { capState = recordHeld(capState, result.held, now); L.write('cap', capState); }
      notes.push(`BUILD held by the cap: ${live + result.published} live engine page(s), cap ${capState.max_live_pages} (${capState.reason}); ${result.held} more page(s) today would have gone over it, those searches stay queued`);
    }
    if (result.skipped_same_intent) notes.push(`BUILD distinct gate: ${result.skipped_same_intent} search(es) are already answered by an existing page and were skipped (published pages are frozen on this site, so no strengthen brief)`);
    if (frozen && result.published) notes.push(`BUILD: published pages are frozen on this site, so no existing page was edited to link the ${result.published} new page(s); link them from the site's own build or nav`);
    if (appr && result.queued) notes.push(`BUILD approval mode: ${result.queued} new page(s) written to the owners' queue (${appr.pending_dir}); none goes live until its slug is approved in ${appr.approvals_file}`);
    if (result.redirected) notes.push(`BUILD distinct gate: ${result.redirected} search(es) are already answered by an existing page (same intent, or the search data names it as ranking) and became strengthen briefs, not new pages (pages.json "redirected")`);
    L.write('pages', book);
    if (result.noted) notes.push(`BUILD gate notes (not blocking): ${result.noted} published page(s) are outside a length or style aim; each is listed under gate_notes in pages.json`);
    if (!made() && !result.stopped && result.quota) notes.push(`BUILD published 0 of quota ${result.quota}: ${result.dropped} draft(s) failed the gate and were dropped; ${result.model_failed || 0} got no answer from the free model and stay queued`);
    return result;
  }
}
