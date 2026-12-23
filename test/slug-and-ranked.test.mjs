// v1.28.0, review of #65: accented searches keep their letters in addresses; a stated language the
// engine cannot read stops by name; a search our own page already ranks for gets no second page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { site, fakeFetch, goodChat, NOW } from './harness.mjs';
import { norm, slugify } from '../src/util.mjs';
import { primaryLang, pageLang, missingStrings } from '../src/language.mjs';
import { checkConfig } from '../src/config.mjs';
import { fixtureConfig } from '../src/fixture.mjs';
import { rankedOwnPage, intentWords, sameIntent, matchIntent, siteWordsOf } from '../src/distinct.mjs';
import { run } from '../bin/search-loop.mjs';

const book = (root) => JSON.parse(fs.readFileSync(path.join(root, 'data/search-loop/pages.json'), 'utf8'));
const built = (root) => { const d = path.join(root, 'questions'); return fs.existsSync(d) ? fs.readdirSync(d) : []; };

test('accented searches keep their letters in the address, and año becomes anio', () => {
  const expected = {
    'salmo 4 versículo 8': 'salmo-4-versiculo-8',
    'oración de la noche': 'oracion-de-la-noche',
    'oración por la noche': 'oracion-por-la-noche',
    'oracion de la mañana': 'oracion-de-la-manana',
    'oracion de la mañana de hoy': 'oracion-de-la-manana-de-hoy',
    'oracio\u0301n de la noche': 'oracion-de-la-noche', // decomposed accent
    'Año nuevo en oración': 'anio-nuevo-en-oracion',
    'salmos para los años difíciles': 'salmos-para-los-anios-dificiles',
    '¿qué versículo leer?': 'que-versiculo-leer',
  };
  for (const [q, slug] of Object.entries(expected)) assert.equal(slugify(q), slug, q);
});

test('an address written from plain words does not move', () => {
  for (const [q, slug] of Object.entries({
    'how to run a weekly review': 'how-to-run-a-weekly-review',
    'piano lesson planner for soprano students': 'piano-lesson-planner-for-soprano-students',
    "what's a good plan (free)?": 'whats-a-good-plan-free',
    'llc vs. insurance for horse business liability': 'llc-vs-insurance-for-horse-business-liability',
    'salmo 4 8 reina valera 1909': 'salmo-4-8-reina-valera-1909',
  })) assert.equal(slugify(q), slug, q);
  assert.equal(norm('Weekly   Planning!'), 'weekly planning');
});

test('"eng" and "spa" mean en and es; "Spanish" and "English" are never read as English', () => {
  assert.equal(primaryLang('eng'), 'en');
  assert.equal(primaryLang('spa'), 'es');
  assert.equal(primaryLang('es-MX'), 'es');
  const cfg = { ...fixtureConfig(), languages: {} };
  assert.equal(pageLang(cfg, { language: 'spa' }), 'es');
  assert.deepEqual(missingStrings(cfg, 'eng'), []);
  for (const written of ['Spanish', 'English']) {
    assert.equal(pageLang(cfg, { language: written }), written, 'not turned into the site language');
    assert.ok(missingStrings(cfg, written).includes(`engine.${written}.faq`), written);
  }
  assert.equal(pageLang(cfg, {}), 'en', 'only an absent language means the site');
});

test('a draft that says "Spanish" stops the build, naming what it wrote', async () => {
  const root = site();
  const en = goodChat();
  const chat = async (a) => ({ ok: true, answer: JSON.stringify({ ...JSON.parse((await en(a)).answer.replace(/^```json\n|\n```$/g, '')), language: 'Spanish' }) });
  const r = await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: fakeFetch(), chat });
  assert.deepEqual(built(root), []);
  assert.ok(r.report.notes.some((n) => n.startsWith('NAMED STOP [LANGUAGE_STRINGS_MISSING]') && n.includes('"Spanish", which is not a language code')), r.report.notes.join('\n'));
});

test('config refuses a written-out language and a three-letter languages key', () => {
  const problems = (extra) => checkConfig({ ...fixtureConfig(), ...extra }).join('\n');
  assert.match(problems({ language: 'Spanish' }), /language: /);
  assert.match(problems({ languages: { spa: {} } }), /languages\.spa: a lowercase language code/);
  assert.doesNotMatch(problems({ language: 'en-US' }), /language: /);
});

// The real route: FIND records which page ranks for each search, BUILD reads it.
async function ranked(query, page) {
  const root = site();
  const gscRows = [{ keys: [query, `https://example.com${page}`], clicks: 0, impressions: 40, position: 14 }];
  await run({ root, now: NOW, 'global-mode': 'normal', stage: 'find', fetchImpl: fakeFetch({ gscRows }), chat: goodChat() });
  const file = path.join(root, 'data/search-loop/targets.json');
  const targets = JSON.parse(fs.readFileSync(file, 'utf8'));
  const mine = targets.targets.filter((t) => t.query === query);
  assert.equal(mine[0]?.signals?.gsc_page, `https://example.com${page}`, 'FIND kept the ranking page');
  fs.writeFileSync(file, JSON.stringify({ ...targets, targets: mine }));
  const asked = [];
  const chat = goodChat(asked);
  await run({ root, now: NOW, 'global-mode': 'normal', stage: 'build', fetchImpl: fakeFetch(), chat });
  return { root, book: book(root), asked };
}

test('a search our own page already ranks for becomes a strengthen brief, not a second page', async () => {
  const query = 'how do founders block out quiet mornings';
  const r = await ranked(query, '/weekly-planning/');
  assert.deepEqual(r.book.pages, []);
  assert.equal(r.asked.length, 0, 'no model call spent');
  assert.equal(r.book.redirected[0].url, 'https://example.com/weekly-planning/');
  assert.match(r.book.redirected[0].matched_by, /already ranking/);
  const t = JSON.parse(fs.readFileSync(path.join(r.root, 'data/search-loop/targets.json'), 'utf8'));
  assert.ok(t.strengthen.some((x) => x.query === query && x.page === '/weekly-planning/'));
});

test('the home page ranking for a search does not count as answering it', async () => {
  const query = 'how do founders block out quiet mornings';
  const r = await ranked(query, '/');
  assert.deepEqual(r.book.redirected, []);
  assert.deepEqual(r.book.pages.map((p) => p.query), [query]);
});

test('a hub, a scheduled page, an engine page or another host is not "our page answers it"', () => {
  const cfg = fixtureConfig();
  const at = (route, kind) => ({ route, url: cfg.base_url + route, kind, sets: [{ text: 'x', words: new Set(['x']) }] });
  const hit = (page, corpus, c = cfg) => rankedOwnPage(c, { signals: { gsc_page: page } }, corpus);
  assert.equal(hit('https://example.com/guides/a', [at('/guides/a.html', 'page')])?.route, '/guides/a.html', 'address form does not matter');
  assert.equal(hit('https://example.com/questions/', [at('/questions/', 'page')]), null);
  assert.equal(hit('https://example.com/es/', [at('/es/', 'page')], { ...cfg, languages: { es: { home_url: '/es/' } } }), null);
  assert.equal(hit('https://example.com/soon/', [at('/soon/', 'reserved')]), null);
  assert.equal(hit('https://example.com/questions/a/', [at('/questions/a/', 'engine'), at('/questions/a/', 'page')]), null);
  assert.equal(hit('https://elsewhere.com/guides/a', [at('/guides/a', 'page')]), null);
  assert.equal(rankedOwnPage(cfg, { signals: {} }, []), null);
});

test('a one-digit number is part of the search: psalm 4 is not psalm 5 or psalm 23', () => {
  const same = (a, b) => sameIntent(intentWords(a), intentWords(b));
  assert.equal(same('salmo 4', 'salmo 5'), null);
  assert.equal(same('salmo 4 explicacion', 'salmo 23 explicacion'), null);
  assert.equal(same('salmo 4 explicacion', 'salmo 5 explicacion'), null);
  assert.equal(same('salmo 4 explicacion', 'explicacion salmo 4').by, 'same wording');
  const corpus = [{ route: '/questions/a/', url: 'https://x.test/questions/a/', kind: 'reserved', sets: [{ text: 'salmo 4 8 explicacion', words: intentWords('salmo 4 8 explicacion') }] }];
  assert.equal(matchIntent({}, 'salmo 23 explicacion', corpus), null);
  assert.equal(matchIntent({}, 'salmo 4 8 explicacion', corpus).by, 'same wording');
});

test('a lone digit on one side only changes nothing: no new near-twin of a page that names a duration', () => {
  const page = intentWords('bible verses for sleep 8 hours');
  assert.ok(sameIntent(intentWords('bible verses for sleep and rest'), page), 'the 8 made a near-twin look new');
  assert.ok(sameIntent(page, intentWords('bible verses for sleep and rest')), 'the order of the two changes the answer');
});

test('a number both sides share does not make the other side\'s lone digit count', () => {
  const page = intentWords('psalm 91 prayer for sleep');
  assert.ok(sameIntent(intentWords('psalm 91 for sleeping 8 hours'), page), 'the 8 made a near-twin of the Psalm 91 page look new');
  assert.ok(sameIntent(page, intentWords('psalm 91 for sleeping 8 hours')), 'the order of the two changes the answer');
});

test('a number inside the site name is dropped only with the name, so grades stay different searches', () => {
  const own = siteWordsOf({ site_name: 'Time-2-Read' });
  const words = (t) => intentWords(t, own);
  assert.equal(sameIntent(words('time2read grade 2'), words('time 2 read grade 3')), null);
  assert.equal(sameIntent(words('time 2 read grade 1'), words('time-2-read grade 2')), null);
  assert.ok(sameIntent(words('time2read grade 2'), words('time 2 read grade 2')), 'the two spellings of the name read as two searches');
  assert.ok(words('grade 2 reading list').has('2'), 'grade 2 lost its number');
});
