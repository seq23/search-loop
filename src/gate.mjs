// The quality gate every new or strengthened page passes BEFORE it is
// published. Her checklist's every-page items (boss-os searchReadiness
// checklist.json, phase B + d4) plus: no invented people, credentials, reviews
// or stats; near-duplicate check; the health/dental gate when configured.
// Fail -> fix once or drop. Never publish thin.
//
// Two kinds of finding (her ruling, 2 Nov 2026: "no petty validation"):
// - problems: block the page. Safety and broken output only: invented stats,
//   reviews, credentials, people, unsourced prices; health claims; link targets; unsourced fact
//   lines; missing structure (H1, FAQPage, social tags, date, action); leaked
//   placeholders; near-duplicates; and a length FLOOR missed by more than 25%.
// - notes: never block. Anything over a length limit, a floor missed by less
//   than 25%, and wording/style rules (search-first title, site name once,
//   "X is ..." answer, weak anchors). render.mjs fits the title
//   and meta first, so most of these never fire.
import { actionFor, htmlLang } from './language.mjs';
import { stripTags, unescAttr, wordCount, shingles, jaccard, tokenOverlap } from './util.mjs';

// Bumped whenever a gate change would let through a draft the old gate dropped
// for a reason that was the gate's own fault (v1.6.2: hrefs read decoded, links
// checked on <main> only). A gate drop recorded under another version is retried
// at once instead of waiting DROP_RETRY_DAYS, so a site whose whole queue was
// dropped by a gate bug builds again on the next run.
export const GATE_VERSION = 2;

export const LIMITS = { title: [30, 65], meta: [120, 160], answer: [40, 60], faq: [3, 6], faqAnswer: [40, 60], minWords: 600, nearDup: 0.35 };

// The one floor rule: under a minimum blocks only below 75% of it; over a
// maximum never blocks.
export const FLOOR_SHARE = 0.75;
export const belowFloor = (n, min) => n < min * FLOOR_SHARE;
// Length band -> 'block' (under 75% of the floor), 'note' (outside the band), or null.
export function band(n, [min, max]) {
  if (belowFloor(n, min)) return 'block';
  return n < min || n > max ? 'note' : null;
}

const STAT = /(\b\d+(\.\d+)?\s?(%|percent\b)|\b\d+\s+(out of|in)\s+\d+\b|\b(studies|research|surveys?|data) (show|shows|find|finds|found|suggests?)\b|\bstatistic)/i;
// A money amount (v1.12.1): every price claim about another company must be sourced (risk brain
// R-ADV-13; approvalprep.com /questions/how-much-does-credit-repair-cost/ shipped 16 Nov 2026 with
// "setup fees ranging from nineteen to ninety-nine dollars ... sixty to one hundred fifty dollars"
// and no source, because STAT only knew percentages). Digits ($19, US$5, USD 60, 1,200 dollars,
// 99 cents) and a spelled-out number right before "dollars".
const NUM_WORD = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)';
const PRICE = new RegExp(`([$€£]\\s?\\d|\\b(USD|US\\$)\\s?\\d|\\b\\d[\\d,]*(\\.\\d+)?\\s?(dollars?|bucks|usd|cents?)\\b|\\b${NUM_WORD}[\\s-]+(dollars?|bucks|cents?)\\b)`, 'i');
const REVIEW = /(testimonial|\breviews? (from|by)\b|\brated \d|\b\d(\.\d)?\s?stars?\b|\b(customers|clients|users|patients) (say|love|rave)\b|\bfive-star\b)/i;
const CREDENTIAL = /(\bDr\.\s?[A-Z]|\bPh\.?D\b|\bM\.D\.|\bboard[- ]certified\b|\baward[- ]winning\b|\bour (team of )?experts\b|\b\d+\+? years of experience\b|\bas seen (on|in)\b)/;
const PERSON_QUOTE = /([Aa]ccording to [A-Z][a-z]+ [A-Z][a-z]+|[A-Z][a-z]+ [A-Z][a-z]+,? (a|an|the) [a-z]+ (at|from|with) |“[^”]{10,}”\s?[—-]\s?[A-Z])/;
// Unfinished or leaked model output: a reader sees it, so it blocks.
const PLACEHOLDER = /(lorem ipsum|as an ai\b|\[insert|\{\{|todo:)/i;
const WEAK_ANCHOR = /^(click here|here|read more|learn more|this|link|more)$/i;
export const HEALTH = {
  outcome: /\b(cures?d?|heals?|guarantee[sd]?|guaranteed results|painless|pain[- ]free|100% (safe|effective)|will (fix|eliminate|resolve|reverse)|permanent(ly)? (fix|results)|no side effects|risk[- ]free)\b/i,
  advice: /\b(you should (take|stop taking|start taking)|dosage|dose of|mg\b|prescri(be|ption) (for you|you)|self[- ]diagnos|diagnose yourself|instead of seeing a (doctor|dentist))\b/i,
  hours: /\b(open (24|until|on)|\d{1,2}(:\d\d)?\s?(am|pm)\s?[-–]\s?\d{1,2}|same[- ]day appointments?|walk-ins? welcome)\b/i,
  offer: /\b(we offer|our services include|we provide|we specialize)\b/i,
};

function sections(html) {
  const main = (html.match(/<main[\s\S]*?<\/main>/i) || [html])[0];
  const h1s = html.match(/<h1[\s>][\s\S]*?<\/h1>/gi) || [];
  const afterH1 = main.split(/<\/h1>/i)[1] || '';
  const firstP = stripTags((afterH1.match(/<p[\s>][\s\S]*?<\/p>/i) || [''])[0]);
  return { main, h1s, firstP };
}

function jsonLd(html) {
  const out = [];
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { const j = JSON.parse(m[1]); out.push(...(Array.isArray(j) ? j : j['@graph'] || [j])); } catch { out.push({ '@type': 'INVALID' }); }
  }
  return out;
}

// page: { query, title, html, facts:[{claim, source_url, verified}] }
// ctx: { cfg, corpus:[{route, sh}], siblings:[{route, sh}], selfRoute }
// A site's own claim guard (config gate.banned_patterns, regex sources, case-insensitive): claims that
// site may never make (keepmyproof "admissible", approvalprep naming a competitor a scam, Peace Be Still
// "cures"). Safety, so it stays. Whether copy reads as machine-written is never decided by a word list
// here: the model reviewer judges that in context (her ruling 23 Nov 2026, "Drop the list").
export function siteClaimHits(cfg, text) {
  const out = [];
  for (const src of cfg.gate?.banned_patterns || []) {
    const m = new RegExp(src, 'i').exec(text);
    if (m) out.push(`a claim this site never makes: "${m[0]}"`);
  }
  return out;
}

// v1.16.0: a comparison page ("x vs y", "alternatives to x") talks about other companies, and every
// claim about another company needs a source the page cites (risk brain; R-ADV-13). The model lists
// the companies and products it names in "rivals" (it reads the meaning); this only checks the
// structure: each rival is named in a verified fact, and every sentence in the page's paragraphs,
// lists and answers that names a rival repeats one of those facts. Headings may name a rival: the
// comparison itself is the heading. Fails closed: a comparison draft with no "rivals" list is refused.
const reEsc = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The rival's name as a whole word, any case ("Relate" in "Relate's plan", never in "unrelated").
export const rivalPattern = (name) => new RegExp(`(^|[^\\p{L}\\p{N}])${reEsc(name)}($|[^\\p{L}\\p{N}])`, 'iu');
export function rivalProblems(page, main, factsBlock, verifiedFacts) {
  if (!page.comparison) return [];
  if (!Array.isArray(page.rivals)) return ['rivals: a comparison page must list in "rivals" every other company, product or service it names ([] when it names none)'];
  const body = main.replace(factsBlock, ' ').replace(/<section[^>]+data-search-loop=["']related["'][\s\S]*?<\/section>/gi, ' ').replace(/<section class="search-loop-related">[\s\S]*?<\/section>/gi, ' ');
  const sentences = [...body.matchAll(/<(p|li)\b([^>]*)>([\s\S]*?)<\/\1>/gi)]
    .filter((m) => !/class=["'](page-dates|site-action)["']/.test(m[2]))
    .flatMap((m) => stripTags(m[3]).split(/(?<=[.!?])\s+/)).filter(Boolean);
  const sourced = (s) => verifiedFacts.some((f) => s.includes(f.claim.slice(0, 40)));
  // A table cell is a claim about a rival when the cell, its row's label or its column's header
  // names the rival (a "BetterUp" row or column states what BetterUp is); the labels themselves
  // are headings. So the table lays out how to choose, never one rival's features unsourced.
  const tables = [...body.matchAll(/<table\b[\s\S]*?<\/table>/gi)].map((t) => {
    const cells = (h) => [...h.matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((c) => stripTags(c[2]).trim());
    const head = cells((t[0].match(/<thead[\s\S]*?<\/thead>/i) || [''])[0]);
    const rows = [...((t[0].match(/<tbody[\s\S]*?<\/tbody>/i) || [''])[0]).matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].map((r) => cells(r[0]));
    return { head, rows };
  });
  const out = [];
  for (const rival of page.rivals) {
    const re = rivalPattern(rival);
    if (!verifiedFacts.some((f) => re.test(f.claim))) { out.push(`rivals: nothing the page says about "${rival}" is a verified fact; put it in "facts" with a source that states it, or leave ${rival} out`); continue; }
    const bad = sentences.find((x) => re.test(x) && !sourced(x));
    if (bad) out.push(`rivals: "${bad.slice(0, 100)}" says something about ${rival} with no source; repeat one of the sourced facts word for word, or drop the sentence`);
    const cell = tables.flatMap(({ head, rows }) => rows.flatMap((r) => r.filter((c, i) => i > 0 && (re.test(c) || re.test(r[0]) || re.test(head[i] || '')) && !sourced(c)))).find(Boolean);
    if (cell) out.push(`rivals: the table cell "${cell.slice(0, 80)}" states something about ${rival} with no source; the table lays out how to choose, never one rival's features`);
  }
  return out;
}

export function gate(page, ctx) {
  return gateReport(page, ctx).problems;
}

// { problems: [] block the page, notes: [] never block }
export function gateReport(page, ctx) {
  const { cfg } = ctx;
  const p = [];
  const notes = [];
  const lengthRule = (n, lim, msg) => { const b = band(n, lim); if (b === 'block') p.push(msg); else if (b === 'note') notes.push(msg); };
  const html = page.html || '';
  const title = stripTags((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
  const meta = (html.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)/i) || html.match(/<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i) || [])[1] || '';
  const { main, h1s, firstP } = sections(html);
  const text = stripTags(main);
  const verifiedFacts = (page.facts || []).filter((f) => f.verified);
  const factText = verifiedFacts.map((f) => f.claim).join(' ');

  // B1 / B10 title
  lengthRule(title.length, LIMITS.title, `b1 title is ${title.length} chars (aim ${LIMITS.title.join('-')})`);
  const nameHits = title.split(cfg.site_name).length - 1;
  if (nameHits !== 1) notes.push(`b10 title must name "${cfg.site_name}" exactly once (found ${nameHits})`);
  const lead = title.split(/\s[—|-]\s/)[0];
  if (tokenOverlap(lead, page.query) < 0.5) notes.push('b1 title does not put the search first');
  // B2 meta
  lengthRule(meta.length, LIMITS.meta, `b2 meta description is ${meta.length} chars (aim ${LIMITS.meta.join('-')})`);
  // B3 one H1
  if (h1s.length !== 1) p.push(`b3 needs exactly one H1 (found ${h1s.length})`);
  // B4 direct answer first
  const aw = wordCount(firstP);
  lengthRule(aw, LIMITS.answer, `b4 direct answer under the H1 is ${aw} words (aim ${LIMITS.answer.join('-')})`);
  if (!/\b(is|are)\b/.test(firstP)) notes.push('b4 direct answer does not define: "X is ..."');
  // B5 FAQ visible + one FAQPage
  const ld = jsonLd(html);
  if (ld.some((x) => x['@type'] === 'INVALID')) p.push('c structured data block is not valid JSON');
  const faqs = ld.filter((x) => x['@type'] === 'FAQPage');
  if (faqs.length !== 1) p.push(`b5 needs exactly one FAQPage (found ${faqs.length})`);
  const qs = faqs[0]?.mainEntity || [];
  lengthRule(qs.length, LIMITS.faq, `b5 FAQ has ${qs.length} questions (aim ${LIMITS.faq.join('-')})`);
  for (const q of qs) {
    if (!text.includes(stripTags(q.name))) p.push(`b5 FAQ question not visible: "${String(q.name).slice(0, 60)}"`);
    const n = wordCount(q.acceptedAnswer?.text);
    lengthRule(n, LIMITS.faqAnswer, `b5 FAQ answer is ${n} words (aim ${LIMITS.faqAnswer.join('-')}): "${String(q.name).slice(0, 50)}"`);
  }
  // B6 social tags
  for (const t of ['og:title', 'og:description', 'og:type', 'og:url', 'og:site_name', 'og:image', 'og:image:width', 'og:image:height']) {
    if (!new RegExp(`property=["']${t}["']`).test(html)) p.push(`b6 missing ${t}`);
  }
  // B8 anchors + alt. Links are checked on what the page wrote (<main>): the site's
  // own header and footer (template.header_html/footer_html: its Maps listing,
  // socials) are site chrome from the config, not model links, and never fail a
  // draft (p-n-p: 19 of 24 drops on 2-3 Nov named its footer's Maps or Facebook
  // links). Hrefs are read decoded: render writes href="${esc(url)}", so a UTM
  // action URL reads back as &amp; (WPP-llm: 27 of 30 drops).
  for (const m of main.matchAll(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = unescAttr(m[1]); const anchor = stripTags(m[2]);
    if (WEAK_ANCHOR.test(anchor)) notes.push(`b8 weak anchor text "${anchor}"`);
    if (/^(mailto:|tel:|#)/.test(href)) continue;
    const abs = href.startsWith('/') ? cfg.base_url + href : href;
    const allowedSource = verifiedFacts.some((f) => f.source_url === href);
    if (!allowedSource && !cfg.allowed_link_targets.some((t) => abs.startsWith(t))) p.push(`links: ${href} is not an allowed link target`);
  }
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) if (!/\balt=["'][^"']+["']/.test(m[0]) && !/role=["']presentation/.test(m[0])) p.push('b8 image without alt text');
  // B9 word count
  const wc = wordCount(text);
  if (belowFloor(wc, LIMITS.minWords)) p.push(`b9 ${wc} words of visible text (under ${Math.ceil(LIMITS.minWords * FLOOR_SHARE)}, 75% of the ${LIMITS.minWords} aim) — thin`);
  else if (wc < LIMITS.minWords) notes.push(`b9 ${wc} words of visible text (aim ${LIMITS.minWords}+)`);
  // D4 dates visible
  const art = ld.find((x) => x.datePublished);
  if (!art) p.push('d4 needs datePublished in structured data');
  else if (!text.includes(String(art.datePublished).slice(0, 10)) && !html.includes(`datetime="${String(art.datePublished).slice(0, 10)}`)) p.push('d4 published date is not visible on the page');
  // The site's one action, at the end.
  const action = actionFor(cfg, htmlLang(page.html));
  const actionAbs = action.url.startsWith('/') ? action.url : action.url.replace(cfg.base_url, '');
  const lastLink = unescAttr([...main.matchAll(/<a\s[^>]*href=["']([^"']+)["']/gi)].pop()?.[1] || '');
  if (!(lastLink === action.url || lastLink === actionAbs || lastLink === cfg.base_url + actionAbs)) p.push(`action: the page must end in the site's one action (${action.url})`);
  // Sourced facts; nothing invented.
  // Page shape (v1.5.0): at least 2 distinct sources that answered 200, and at least one list or
  // table in the body itself (the sources and related blocks do not count).
  const distinctSources = new Set(verifiedFacts.map((f) => f.source_url.replace(/[#?].*$/, '').replace(/\/$/, '')));
  if (distinctSources.size < 2) {
    // v1.11.0: the fix pass is told WHICH source failed and how. "found 1" alone left the model
    // re-citing the same page: consumer.ftc.gov, ftc.gov and annualcreditreport.com answer 403 to
    // every automated check, so a credit page citing the FTC failed all three attempts
    // (approvalprep.com, 9-13 Nov 2026: 9 of 14 drops).
    const failed = (page.facts || []).filter((f) => f.verified === false && f.source_url).slice(0, 4)
      .map((f) => `${f.source_url} (${f.unnamed ? `the page never names ${f.unnamed}, so it is no source for a claim about it` : [401, 403].includes(f.checked_status) ? `HTTP ${f.checked_status}: this site refuses automated checks, so cite a different publisher` : f.checked_status ? `HTTP ${f.checked_status}` : 'no answer'})`);
    p.push(`facts: needs at least 2 distinct sources whose URLs answered 200 (found ${distinctSources.size})${failed.length ? `; these failed the check, replace each with a page that exists: ${failed.join('; ')}` : ''}`);
  }
  const bodySections = [...main.matchAll(/<section(?![^>]*data-search-loop=)(?![^>]*class=["']faq)[^>]*>([\s\S]*?)<\/section>/gi)].map((m) => m[1]).join(' ');
  if (!/<(ul|ol|table)\b/i.test(bodySections)) p.push('shape: the body needs at least one list or table (give one section "bullets")');
  if (page.comparison && !/<table\b/i.test(bodySections)) notes.push('d2 a comparison page reads best with a table that lays out how to choose (give one section a "table")');
  // Only the sourced-facts block may carry numbers or named sources; and only
  // when each line in it is a verified fact.
  const factsBlock = (main.match(/<section[^>]+data-search-loop=["']facts["'][\s\S]*?<\/section>/i) || [''])[0];
  for (const li of factsBlock.match(/<li[\s>][\s\S]*?<\/li>/gi) || []) {
    const t = stripTags(li);
    if (!verifiedFacts.some((f) => t.includes(f.claim.slice(0, 40)))) p.push(`facts: "${t.slice(0, 60)}" has no verified source`);
  }
  // The site's own offer is not a claim about another company: the action label the template
  // writes (ApprovalPrep: "... DIY Credit Letter Kit ($19 once)") and any literal own-offer text the
  // config declares in gate.own_prices are taken out before the price check, nothing wider.
  let prose = stripTags(main.replace(factsBlock, ' '));
  for (const own of [action.label, ...(cfg.gate?.own_prices || [])]) if (own) prose = prose.split(String(own).replace(/\s+/g, ' ').trim()).join(' ');
  void factText;
  const sourced = (s) => verifiedFacts.some((f) => s.includes(f.claim.slice(0, 40)));
  const sentences = prose.split(/(?<=[.!?])\s+/);
  for (const s of sentences) {
    if (STAT.test(s) && !sourced(s)) { p.push(`invented: unsourced statistic "${s.slice(0, 80)}"`); break; }
  }
  for (const s of sentences) {
    if (PRICE.test(s) && !sourced(s)) { p.push(`invented: unsourced price "${s.slice(0, 100)}" (drop the amount, or move it into "facts" with a dated source that states it)`); break; }
  }
  if (REVIEW.test(prose)) p.push(`invented: review or testimonial language "${(prose.match(REVIEW) || [])[0]}"`);
  if (CREDENTIAL.test(prose)) p.push(`invented: credential or expert claim "${(prose.match(CREDENTIAL) || [])[0]}"`);
  if (PERSON_QUOTE.test(prose)) p.push(`invented: a named person or quote "${(prose.match(PERSON_QUOTE) || [])[0].slice(0, 60)}"`);
  p.push(...rivalProblems(page, main, factsBlock, verifiedFacts));
  if (PLACEHOLDER.test(text)) p.push(`unfinished: placeholder or leaked model text "${(text.match(PLACEHOLDER) || [])[0]}"`);
  // The site's own claim guard on the title, meta and body, so a page the site's own build would refuse
  // is never committed (9 Nov 2026: keepmyproof.com got three pages with "proves" / "best" that its
  // build refused and its validator turned main red on).
  p.push(...siteClaimHits(cfg, `${title}\n${meta}\n${text}`));
  // Health / dental gate.
  if (cfg.health_gate && cfg.health_gate !== 'none') {
    const allowed = cfg.health?.real_facts || {};
    if (HEALTH.outcome.test(text)) p.push(`health: outcome or treatment claim "${text.match(HEALTH.outcome)[0]}"`);
    if (HEALTH.advice.test(text)) p.push(`health: medical advice "${text.match(HEALTH.advice)[0]}"`);
    if (!allowed.hours && HEALTH.hours.test(text)) p.push(`health: hours or availability not on record "${text.match(HEALTH.hours)[0]}"`);
    if (!(allowed.services || []).length && HEALTH.offer.test(text)) p.push(`health: service claim with no services on record "${text.match(HEALTH.offer)[0]}"`);
  }
  // Near-duplicate.
  const sh = shingles(text);
  for (const other of [...(ctx.corpus || []), ...(ctx.siblings || [])]) {
    if (other.route === ctx.selfRoute || !other.sh) continue;
    const j = jaccard(sh, other.sh);
    if (j >= Math.min(LIMITS.nearDup, Number(cfg.distinct?.near_dup) || LIMITS.nearDup)) { p.push(`near-duplicate of ${other.route} (similarity ${j.toFixed(2)})`); break; }
  }
  return { problems: p, notes };
}
