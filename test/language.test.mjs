// v1.28.0: a page's own language sets its chrome (lang, headings, button, footer, breadcrumbs,
// dates, structured-data language). The language comes from the page's record, never from its words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { site, fakeFetch, goodChat, filler } from './harness.mjs';
import { stopsInLog } from '../bin/report-stops.mjs';
import { englishCases, HAND_PAGE, LINK } from './language-cases.mjs';
import { fixtureConfig, fixtureDraft } from '../src/fixture.mjs';
import { render, withRelatedLink, withoutRelatedLink, humanDate } from '../src/render.mjs';
import { STRINGS, localize, missingStrings } from '../src/language.mjs';
import { checkConfig } from '../src/config.mjs';
import { gate } from '../src/gate.mjs';
import { refreshAction } from '../src/check.mjs';
import { refreshPages } from '../src/refresh.mjs';
import { ledger } from '../src/ledger.mjs';
import { run } from '../bin/search-loop.mjs';

const NOW = new Date('2026-12-22T12:00:00Z');
const ES = {
  action: { label: 'Descarga Example Planner', url: '/es/descargar' },
  home_url: '/es/', section_url: '/es/preguntas/',
  header_html: '<header><a href="/es/">Example Planner</a></header>',
  footer_html: '<footer><a href="/es/privacidad">Privacidad</a></footer>',
};
const esCfg = () => ({
  ...fixtureConfig(), languages: { es: ES },
  template: { header_html: '<header><a href="/">Home of the planner</a></header>', footer_html: '<footer><a href="/privacy">Privacy policy</a></footer>' },
});
// Spanish words throughout; `quote` puts an English quotation in the body (a mixed page).
const esDraft = ({ quote = false } = {}) => ({
  language: 'es',
  h1: '¿Cómo planifico mi semana?', title_lead: 'Cómo planificar la semana', meta_description: 'Elige tres resultados, reserva tiempo para cada uno y revisa el viernes. Una rutina sencilla que puedes retomar.',
  direct_answer: 'La planificación semanal es una rutina corta en la que eliges tres resultados y reservas tiempo.',
  sections: [{ heading: '¿Qué debe incluir?', paragraphs: [quote ? 'El dicho en inglés es "plan your week or someone else will".' : 'Escribe tres resultados.'], bullets: ['Reserva un bloque'] }],
  faq: [{ q: '¿Cuánto tiempo toma?', a: 'Unos veinte minutos.' }],
  facts_heading: 'Cómo se cuentan las semanas',
  facts: [{ claim: 'Las semanas empiezan en lunes.', source_url: 'https://en.wikipedia.org/wiki/ISO_week_date', source_name: 'Wikipedia', verified: true }],
});
const esPage = (cfg = esCfg(), draft = esDraft()) => render(cfg, { slug: 'semana', draft, related: [{ route: '/es/preguntas/otra/', anchor: 'Otra pregunta' }], published: '2026-12-02', modified: '2026-12-22' });

const words = (s) => (String(s).toLowerCase().match(/\p{L}+/gu) || []);
// Everything a reader (or a screen reader) is given: text nodes plus labels.
const readable = (html) => [
  html.replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' '),
  ...[...html.matchAll(/(?:aria-label|alt|title)="([^"]*)"/g)].map((m) => m[1]),
].join(' ');

test('every English page is byte-identical to what v1.27.0 wrote', () => {
  const golden = JSON.parse(fs.readFileSync(new URL('./fixtures/english-golden.json', import.meta.url), 'utf8'));
  for (const [name, [cfg, args]] of Object.entries(englishCases())) assert.equal(render(cfg, args), golden[name], name);
  assert.equal(withRelatedLink(HAND_PAGE, LINK), golden.related_new);
});

test('a Spanish page has no English chrome: every word on it is the page\'s, the site\'s Spanish config\'s or the engine\'s Spanish', () => {
  const html = esPage();
  const allowed = new Set([esDraft(), ES, STRINGS.es, 'Otra pregunta', 'Example Planner', STRINGS.es.date(1, 'x', 2026).replace('x', '')].flatMap((x) => words(typeof x === 'string' ? x : JSON.stringify(x))));
  assert.deepEqual([...new Set(words(readable(html)).filter((w) => !allowed.has(w)))], []);
  assert.match(html, /<html lang="es">/);
  assert.match(html, /<a class="button" href="\/es\/descargar">Descarga Example Planner<\/a>/);
  assert.match(html, /<footer><a href="\/es\/privacidad">/);
  assert.match(html, /<time datetime="2026-12-02">2 de diciembre de 2026<\/time>/);
  const graph = JSON.parse(html.match(/ld\+json">([\s\S]*?)<\/script>/)[1])['@graph'];
  assert.equal(graph[0].inLanguage, 'es');
  assert.deepEqual(graph[2].itemListElement.slice(0, 2).map((x) => x.item), ['https://example.com/es/', 'https://example.com/es/preguntas/']);
  assert.equal(graph[2].itemListElement[1].name, STRINGS.es.section);
});

test('a mixed page (Spanish body, English quote) stays Spanish: the record decides, not the words', () => {
  const html = esPage(esCfg(), esDraft({ quote: true }));
  assert.match(html, /<html lang="es">/);
  assert.ok(html.includes(`<h2>${STRINGS.es.faq}</h2>`));
});

test('a record with no language is in the site\'s language, on an English and on a Spanish site', () => {
  const d = esDraft(); delete d.language;
  assert.match(render(fixtureConfig(), { slug: 's', draft: d, published: '2026-12-22' }), /<html lang="en">[\s\S]*Frequently asked questions/);
  const es = render({ ...fixtureConfig(), language: 'es' }, { slug: 's', draft: d, published: '2026-12-22' });
  assert.match(es, /<html lang="es">/);
  assert.ok(es.includes(`<h2>${STRINGS.es.faq}</h2>`));
});

test('dates: first and last day of the year, both languages', () => {
  assert.equal(humanDate('2026-01-01', 'es'), '1 de enero de 2026');
  assert.equal(humanDate('2026-12-31', 'es'), '31 de diciembre de 2026');
  assert.equal(humanDate('2026-12-31'), '31 December 2026');
});

test('right language but the wrong button link: the gate refuses the English link on a Spanish page', () => {
  const cfg = esCfg();
  const actions = (html) => gate({ query: 'planificar la semana', html, facts: [] }, { cfg, corpus: [], siblings: [], selfRoute: '/questions/semana/' }).filter((x) => x.startsWith('action:'));
  assert.deepEqual(actions(esPage(cfg)), []);
  assert.deepEqual(actions(esPage(cfg).replace('href="/es/descargar"', 'href="/download"')), ['action: the page must end in the site\'s one action (/es/descargar)']);
});

test('a site with its own template: the Spanish page takes the Spanish header and footer, and stops if there is none', () => {
  const html = esPage();
  assert.ok(!html.includes('Privacy policy') && !html.includes('Home of the planner'));
  const cfg = esCfg(); cfg.languages = { es: { ...ES, footer_html: undefined } };
  assert.throws(() => esPage(cfg), /LANGUAGE_STRINGS_MISSING[\s\S]*languages\.es\.footer_html/);
});

test('a language with missing strings stops and names each one; it never renders in English', () => {
  assert.throws(() => render(fixtureConfig(), { slug: 's', draft: { ...esDraft(), language: 'fr' }, published: '2026-12-22' }), /LANGUAGE_STRINGS_MISSING[\s\S]*engine\.fr\.faq[\s\S]*languages\.fr\.action\.url/);
  assert.throws(() => localize(fixtureConfig(), 'es'), /languages\.es\.action\.label/);
  assert.ok(missingStrings(esCfg(), 'fr').includes('engine.fr.months'));
});

test('validate-config names the missing strings and a button outside the allowed links', () => {
  const base = { ...esCfg(), mode: 'normal' };
  assert.deepEqual(checkConfig(base).filter((x) => x.startsWith('languages')), []);
  const bad = checkConfig({ ...base, languages: { es: { ...ES, home_url: '' }, fr: ES, ko: { ...ES, action: { label: 'x', url: 'https://elsewhere.example/' } } } }).filter((x) => x.startsWith('languages'));
  assert.match(bad.join('\n'), /languages\.es: missing languages\.es\.home_url/);
  assert.match(bad.join('\n'), /languages\.fr: missing engine\.fr\.faq/);
  assert.match(bad.join('\n'), /languages\.ko\.action\.url must sit under one of allowed_link_targets/);
});

test('related links: the heading is in the host page\'s language; no words for it means no block', () => {
  const host = (lang) => HAND_PAGE.replace('lang="en"', `lang="${lang}"`);
  const es = withRelatedLink(host('es'), LINK);
  assert.ok(es.includes(`<h2>${STRINGS.es.related}</h2>`));
  assert.ok(!es.includes('Related questions'));
  assert.equal(withRelatedLink(host('fr'), LINK), null);
  assert.equal(withoutRelatedLink(es, LINK.route), withoutRelatedLink(host('es'), LINK.route));
});

test('the button refresh keeps a Spanish page\'s Spanish button', () => {
  const root = site({ cfg: {} });
  const cfg = { ...fixtureConfig(root), languages: { es: ES } };
  const L = ledger(cfg);
  fs.mkdirSync(path.join(L.dir, 'drafts'), { recursive: true });
  fs.writeFileSync(path.join(L.dir, 'drafts', 'semana.json'), JSON.stringify(esDraft()));
  const rel = 'questions/semana/index.html';
  fs.mkdirSync(path.join(root, 'questions/semana'), { recursive: true });
  const html = render(cfg, { slug: 'semana', draft: esDraft(), published: '2026-12-02' });
  fs.writeFileSync(path.join(root, rel), html);
  const p = { slug: 'semana', rel, route: '/questions/semana/' };
  assert.equal(refreshAction(cfg, L, p, { today: '2026-12-22' }), false);
  assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), html);
});

test('a rewrite of a Spanish page is asked for in Spanish, of an English page in English as before', async () => {
  const ask = async (draft) => {
    const root = site();
    const cfg = { ...fixtureConfig(root), languages: { es: ES } };
    const L = ledger(cfg);
    const rel = 'questions/s/index.html';
    fs.mkdirSync(path.join(root, 'questions/s'), { recursive: true });
    fs.mkdirSync(path.join(L.dir, 'drafts'), { recursive: true });
    fs.writeFileSync(path.join(root, rel), render(cfg, { slug: 's', draft, published: '2026-09-01' }));
    fs.writeFileSync(path.join(L.dir, 'drafts', 's.json'), JSON.stringify(draft));
    const prompts = [];
    const live = [{ slug: 's', route: '/questions/s/', url: 'https://example.com/questions/s/', rel, status: 'live', query: 'x', published_at: '2026-09-01' }];
    // The harness answers this one-dimension pull with 'plan week founder'; ask one neither draft covers.
    const base = fakeFetch();
    const fetchImpl = async (url, init) => (String(url).includes('/searchAnalytics/query') ? new Response(JSON.stringify({ rows: [{ keys: ['horario dominical para familias'], clicks: 0, impressions: 9, position: 8 }] })) : base(url, init));
    await refreshPages(cfg, L, live, { today: '2026-12-22', now: NOW, rules: { strengthen: true }, fetchImpl,
      chat: async ({ messages }) => { prompts.push(messages[1].content); return { ok: false, reason: 'x', stop: 'x' }; } });
    return prompts.join('\n');
  };
  assert.match(await ask(esDraft()), /in natural Spanish,/);
  assert.match(await ask(fixtureDraft()), /in natural English,/);
});

const chatIn = (language) => { const en = goodChat(); return async (a) => { const d = JSON.parse((await en(a)).answer.replace(/^```json\n|\n```$/g, '')); if (language) d.language = language; else delete d.language; return { ok: true, answer: JSON.stringify(d) }; }; };
const built = (root) => { const d = path.join(root, 'questions'); return fs.existsSync(d) ? fs.readdirSync(d) : []; };
const book = (root) => JSON.parse(fs.readFileSync(path.join(root, 'data/search-loop/pages.json'), 'utf8'));

test('a new draft that does not state its language is not published', async () => {
  const root = site();
  await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: chatIn(null) });
  assert.deepEqual(built(root), []);
  assert.ok(book(root).dropped.some((d) => JSON.stringify(d.reason).includes('\\"language\\" is missing')), JSON.stringify(book(root).dropped));
});

test('a draft in a language with no words stops the build and says which strings', async () => {
  const root = site();
  const calls = [];
  const fr = chatIn('fr');
  const r = await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: async (a) => { if (a.messages[1].content.startsWith('Search to answer')) calls.push(1); return fr(a); } });
  assert.deepEqual(built(root), []);
  assert.equal(calls.length, 1, 'the build stops at the first one');
  assert.deepEqual(stopsInLog(r.report.notes.join('\n')).map((x) => x.code), ['LANGUAGE_STRINGS_MISSING'], 'the stop reaches Open Loops');
  assert.ok(r.report.notes.some((n) => /NAMED STOP \[LANGUAGE_STRINGS_MISSING\] no fr words for: engine\.fr\.faq/.test(n)), r.report.notes.join('\n'));
});

test('an English page neither links nor is linked from a Spanish page', async () => {
  const root = site({ cfg: {} });
  const esHost = `<html lang="es"><head><title>Weekly planning routine — Example Planner</title></head><body><main><article><h1>Weekly planning routine</h1>${filler(20)}</article></main></body></html>`;
  fs.mkdirSync(path.join(root, 'weekly-routine'), { recursive: true });
  fs.writeFileSync(path.join(root, 'weekly-routine/index.html'), esHost);
  fs.rmSync(path.join(root, 'weekly-planning'), { recursive: true });
  fs.rmSync(path.join(root, 'weekly-review'), { recursive: true });
  await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: goodChat() });
  assert.ok(built(root).length > 0, 'pages were built');
  for (const slug of built(root)) assert.ok(!fs.readFileSync(path.join(root, 'questions', slug, 'index.html'), 'utf8').includes('/weekly-routine/'), slug);
  assert.equal(fs.readFileSync(path.join(root, 'weekly-routine/index.html'), 'utf8'), esHost);
});

test('strengthening a Spanish page asks for Spanish; an English page is asked as before', async () => {
  const ask = async (language, languages) => {
    const root = site();
    await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: goodChat() });
    if (languages) { const f = path.join(root, 'search-loop.config.json'); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), languages })); }
    const pages = book(root).pages;
    const dir = path.join(root, 'data/search-loop/drafts');
    for (const p of pages) {
      const f = path.join(dir, `${p.slug}.json`);
      fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), language }));
    }
    const prompts = [];
    const r = await run({ root, now: new Date(NOW.getTime() + 28 * 86400000), 'global-mode': 'normal', stage: 'check', fetchImpl: fakeFetch({ pageRows: pages.map((x) => ({ keys: [x.url], clicks: 0, impressions: 30, position: 14 })) }),
      chat: async ({ messages }) => { prompts.push(messages[1].content); return { ok: false, reason: 'x', stop: 'x' }; } });
    const own = prompts.filter((c) => c.includes('\nThe page is "'));
    assert.ok(own.length, `a strengthen was asked for: ${r.report?.notes?.join(' | ')}`);
    return own.join('\n');
  };
  assert.match(await ask('es', { es: ES }), /\nWrite in Spanish, the page's language\./);
  assert.doesNotMatch(await ask('en'), /Write in /);
});

test('a live page whose language has no words is left as it is, and the run names the strings', async () => {
  const root = site();
  await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: goodChat() });
  const pages = book(root).pages;
  const dir = path.join(root, 'data/search-loop/drafts');
  const before = pages.map((p) => fs.readFileSync(path.join(root, p.rel), 'utf8'));
  for (const p of pages) {
    const f = path.join(dir, `${p.slug}.json`);
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), language: 'es' }));
  }
  const prompts = [];
  const r = await run({ root, now: new Date(NOW.getTime() + 28 * 86400000), 'global-mode': 'normal', stage: 'check', fetchImpl: fakeFetch({ pageRows: pages.map((x) => ({ keys: [x.url], clicks: 0, impressions: 30, position: 14 })) }),
    chat: async ({ messages }) => { prompts.push(messages[1].content); return { ok: false, reason: 'x', stop: 'x' }; } });
  assert.deepEqual(pages.map((p) => fs.readFileSync(path.join(root, p.rel), 'utf8')), before);
  assert.deepEqual(prompts.filter((c) => c.includes('\nThe page is "')), []);
  const stops = r.report.notes.filter((n) => n.startsWith('NAMED STOP [LANGUAGE_STRINGS_MISSING] no es words for: languages.es.action.label'));
  assert.equal(stops.length, pages.length, r.report.notes.join('\n'));
});
