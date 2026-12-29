// v1.24.0: config "sources", reference pages known to pass the source check for a site's topics.
// Why: with nothing to cite, the free models guessed deep links on dental bodies' sites that are
// gone (ada.org, mouthhealthy.org: 404) or refuse automated checks (aae.org, mayoclinic.org: 403),
// so every draft failed "needs at least 2 distinct sources" and cynthiabrowndds.com published 0 of
// its quota from 8 to 10 Dec 2026 (ZERO_PUBLISHED, exit 4). These tests run the real path:
// prompt -> draft -> source fetch -> gate -> pages.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run } from '../bin/search-loop.mjs';
import { checkConfig } from '../src/config.mjs';
import { draftPrompt, sourcesBrief } from '../src/build.mjs';
import { FIXTURE_CONFIG_RAW } from '../src/fixture.mjs';
import { site, fakeFetch, distinctChat, NOW, keepAll } from './harness.mjs';

const ledger = (root, f) => JSON.parse(fs.readFileSync(path.join(root, 'data/search-loop', f), 'utf8'));
const QUERY = 'how to plan my week as a founder';
const A = 'https://www.cdc.gov/oral-health/about/index.html';
const B = 'https://www.nidcr.nih.gov/health-info/gum-disease';
const SOURCES = [{ url: A, name: 'CDC oral health basics' }, { url: B, name: 'NIDCR gum disease' }];
const ROWS = [{ keys: [QUERY, 'https://example.com/weekly-planning/'], clicks: 0, impressions: 40, position: 12 }];
// The deep links the real free models guessed on 9 Dec 2026 (both answered 404).
const GUESSED = ['https://www.ada.org/resources/ada-library/oral-health-topics/dental-exams', 'https://www.mouthhealthy.org/all-topics-a-z/knocked-out-tooth'];

// A writer that cites the listed reference pages when the prompt gives them, otherwise guesses.
function writer() {
  const draft = distinctChat();
  return async (args) => { if (keepAll(args.messages)) return keepAll(args.messages);
    const user = args.messages[1].content;
    if (args.messages[0].content.startsWith('You screen search queries')) {
      const n = [...user.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
      return { ok: true, answer: JSON.stringify({ keep: n, comparison: [] }) };
    }
    const d = JSON.parse((await draft(args)).answer);
    if (!d.facts) return { ok: true, answer: JSON.stringify(d) };
    const offered = [...user.matchAll(/^- [^:\n]+: (https:\/\/\S+)$/gm)].map((m) => m[1]);
    const urls = offered.length >= 2 ? offered : GUESSED;
    d.facts = [{ claim: 'Brushing twice a day with fluoride toothpaste helps prevent tooth decay.', source_url: urls[0], source_name: 'one' }, { claim: 'Gum disease can be prevented with daily brushing and flossing.', source_url: urls[1], source_name: 'two' }];
    return { ok: true, answer: JSON.stringify(d) };
  };
}

// The fixture internet plus the reference pages (a real page: 200 and more than 500 chars) and the
// guessed deep links (404).
function net({ refStatus = 200 } = {}) {
  const inner = fakeFetch({ gscRows: ROWS });
  return async (url, init) => {
    const u = String(url);
    if (u === A || u === B) return new Response(refStatus === 200 ? '<html><body>' + 'Brush twice a day with fluoride toothpaste and floss daily. '.repeat(20) + '</body></html>' : 'gone', { status: refStatus });
    if (GUESSED.includes(u)) return new Response('Not found', { status: 404 });
    return inner(url, init);
  };
}

test('config: sources must be 2-30 distinct named https pages', () => {
  assert.deepEqual(checkConfig({ ...FIXTURE_CONFIG_RAW, sources: SOURCES }), []);
  assert.deepEqual(checkConfig({ ...FIXTURE_CONFIG_RAW }), [], 'optional');
  const bad = (sources) => checkConfig({ ...FIXTURE_CONFIG_RAW, sources }).some((p) => /^sources: 2-30/.test(p));
  assert.ok(bad([]), 'empty list');
  assert.ok(bad([SOURCES[0]]), 'one page cannot meet the 2-source floor');
  assert.ok(bad([SOURCES[0], { ...SOURCES[0], name: 'again' }]), 'the same URL twice');
  assert.ok(bad([SOURCES[0], { url: 'http://www.cdc.gov/x', name: 'plain http' }]), 'http');
  assert.ok(bad([SOURCES[0], { url: B }]), 'no name');
  assert.ok(bad([SOURCES[0], { url: B, name: '  ' }]), 'blank name');
  assert.ok(bad([SOURCES[0], { url: 'https://localhost', name: 'no path, no dot' }]), 'not a public page address');
  assert.ok(bad(Array.from({ length: 31 }, (_, i) => ({ url: `https://www.cdc.gov/p${i}/`, name: `page ${i}` }))), 'more than 30');
  assert.ok(bad('https://www.cdc.gov/'), 'not a list');
});

test('the writer is told the reference pages; with none set, no such line', () => {
  const cfg = { ...FIXTURE_CONFIG_RAW, sources: SOURCES };
  const user = draftPrompt(cfg, { query: QUERY }, [], null)[1].content;
  assert.ok(user.includes(sourcesBrief(cfg)) && sourcesBrief(cfg).length > 0, 'the brief is in the draft prompt');
  assert.ok(user.includes(`\n- CDC oral health basics: ${A}`) && user.includes(`\n- NIDCR gum disease: ${B}`), 'every page listed by name and URL');
  assert.equal(sourcesBrief(FIXTURE_CONFIG_RAW), '');
  assert.ok(!draftPrompt(FIXTURE_CONFIG_RAW, { query: QUERY }, [], null)[1].content.includes(A));
});

test('real path: pages sourced to the reference pages pass the gate and are published', async () => {
  const root = site({ cfg: { sources: SOURCES } });
  await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: net(), chat: writer() });
  const book = ledger(root, 'pages.json');
  assert.ok(book.pages.length >= 1, `nothing published; dropped: ${JSON.stringify(book.dropped.map((d) => d.reason))}`);
  assert.deepEqual(book.dropped, []);
  for (const page of book.pages) {
    const html = fs.readFileSync(path.join(root, 'questions', page.slug, 'index.html'), 'utf8');
    assert.ok(html.includes(A) && html.includes(B), `${page.slug} links both reference pages`);
  }
});

test('without sources the same writer guesses deep links that 404 and every page is dropped (the 0-page days)', async () => {
  const root = site();
  await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: net(), chat: writer() });
  const book = ledger(root, 'pages.json');
  assert.equal(book.pages.length, 0);
  assert.ok(book.dropped.length >= 1);
  for (const d of book.dropped) assert.ok(d.reason.some((x) => /^facts: needs at least 2 distinct sources whose URLs answered 200 \(found 0\)/.test(x)), JSON.stringify(d.reason));
});

test('outage: a reference page that is gone, refuses or errors fails closed; nothing is published', async () => {
  for (const refStatus of [404, 403, 500]) {
    const root = site({ cfg: { sources: SOURCES } });
    await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: net({ refStatus }), chat: writer() });
    const book = ledger(root, 'pages.json');
    assert.equal(book.pages.length, 0, `published with reference pages answering ${refStatus}`);
    assert.ok(book.dropped.length >= 1);
  }
});
