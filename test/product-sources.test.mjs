// v1.20.0: product.sources, the product's own public pages that state its facts.
// Why: a seed page is a person choosing an app, and its facts are about the product (price,
// terms, where it runs). With nothing to cite, the free model guessed government pages that
// refuse automated checks (ftc.gov 403) or are gone (consumerfinance.gov 404), so every draft
// failed "needs at least 2 distinct sources": aplayermode.com published 0 of 57 drafts from
// 27 Nov to 4 Dec 2026. These tests run the real path: prompt -> draft -> source fetch -> gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run } from '../bin/search-loop.mjs';
import { checkConfig } from '../src/config.mjs';
import { productBrief, productClaims } from '../src/product.mjs';
import { FIXTURE_CONFIG_RAW } from '../src/fixture.mjs';
import { site, fakeFetch, distinctChat, NOW, keepAll } from './harness.mjs';

const ledger = (root, f) => JSON.parse(fs.readFileSync(path.join(root, 'data/search-loop', f), 'utf8'));
const SEED = 'weekly planning app with no account';
const PRICING = 'https://example.com/pricing/';
const TERMS = 'https://example.com/terms/';
const SOURCES = [{ url: PRICING, name: 'Example Planner plans and prices' }, { url: TERMS, name: 'Example Planner terms' }];
const PRODUCT = { facts: ['Example Planner is a weekly planning notebook app for founders.', 'Example Planner needs no account.', 'Example Planner costs $5 a month.'], lacks: ['Example Planner does not work offline.'] };
const NORMAL = [{ keys: ['how to plan my week as a founder', 'https://example.com/weekly-planning/'], clicks: 0, impressions: 40, position: 12 }];

// A writer that cites only what it is given: the product's pages when the prompt lists them,
// otherwise the government pages the real free models guessed (which fail the source check).
function writer() {
  const draft = distinctChat();
  return async (args) => { if (keepAll(args.messages)) return keepAll(args.messages);
    const sys = args.messages[0].content;
    const user = args.messages[1].content;
    if (sys.startsWith('You screen search queries')) {
      const n = [...user.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
      return { ok: true, answer: JSON.stringify({ keep: n, comparison: [] }) };
    }
    if (sys.startsWith('You check one web page against the facts')) {
      const text = user.split('Page text:\n')[1].split('\n\nList EVERY')[0];
      const sentences = text.split(/(?<=[.!?])\s+|\n/).filter((s) => /Example Planner/.test(s));
      return { ok: true, answer: JSON.stringify({ claims: sentences.map((s) => ({ sentence: s, supported: true, why: 'in the facts' })) }) };
    }
    const d = JSON.parse((await draft(args)).answer);
    if (/This search compares options/.test(user)) d.rivals = [];
    d.sections[0].paragraphs[0] = `Example Planner needs no account. ${d.sections[0].paragraphs[0]}`;
    const offered = [...user.matchAll(/^- [^:\n]+: (https:\/\/\S+)$/gm)].map((m) => m[1]);
    d.facts = offered.length >= 2
      ? [{ claim: 'Example Planner costs $5 a month.', source_url: offered[0], source_name: 'Example Planner' }, { claim: 'Example Planner needs no account.', source_url: offered[1], source_name: 'Example Planner' }]
      : [{ claim: 'Example Planner costs $5 a month.', source_url: 'https://www.ftc.gov/business-guidance/privacy-security', source_name: 'FTC' }, { claim: 'Example Planner needs no account.', source_url: 'https://www.consumerfinance.gov/about-us/newsroom/gone/', source_name: 'CFPB' }];
    return { ok: true, answer: JSON.stringify(d) };
  };
}

// The fixture internet plus the product's own pages (a real page: 200 and more than 500 chars).
function net({ ownStatus = 200 } = {}) {
  const inner = fakeFetch({ gscRows: NORMAL });
  return async (url, init) => {
    const u = String(url);
    if (u === PRICING || u === TERMS) return new Response(ownStatus === 200 ? '<html><body>' + 'Example Planner costs $5 a month and needs no account. '.repeat(20) + '</body></html>' : 'gone', { status: ownStatus });
    if (u.includes('ftc.gov')) return new Response('Access Denied', { status: 403 });
    return inner(url, init);
  };
}

test('config: product.sources must be 1-10 named https pages on the site\'s own domains', () => {
  const base = { ...FIXTURE_CONFIG_RAW, seeds: [SEED] };
  assert.deepEqual(checkConfig({ ...base, product: { ...PRODUCT, sources: SOURCES } }), []);
  const bad = (sources) => checkConfig({ ...base, product: { ...PRODUCT, sources } }).some((p) => /^product\.sources: 1-10/.test(p));
  assert.ok(bad([]), 'empty list');
  assert.ok(bad([{ url: 'https://www.ftc.gov/x', name: 'FTC' }]), 'another publisher is not the product\'s own page');
  assert.ok(bad([{ url: 'https://example.com.evil.net/x', name: 'lookalike' }]), 'a lookalike host');
  assert.ok(bad([{ url: 'http://example.com/pricing/', name: 'plain http' }]), 'http');
  assert.ok(bad([{ url: PRICING }]), 'no name');
  assert.ok(bad(Array.from({ length: 11 }, (_, i) => ({ url: `https://example.com/p${i}/`, name: `page ${i}` }))), 'more than 10');
  assert.ok(bad('https://example.com/pricing/'), 'not a list');
});

test('the writer is told the product pages to cite; with none set, no such line', () => {
  const cfg = { ...FIXTURE_CONFIG_RAW, product: { ...PRODUCT, sources: SOURCES } };
  assert.match(productBrief(cfg), /Public pages that state these facts about Example Planner[^\n]*cites one of these as its source_url[\s\S]*\n- Example Planner plans and prices: https:\/\/example\.com\/pricing\/\n- Example Planner terms: https:\/\/example\.com\/terms\//);
  assert.doesNotMatch(productBrief({ ...FIXTURE_CONFIG_RAW, product: PRODUCT }), /Public pages that state/);
});

test('real path: a seed page sourced to the product\'s own pages passes the gate and is published', async () => {
  const root = site({ cfg: { seeds: [SEED], product: { ...PRODUCT, sources: SOURCES } } });
  await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: net(), chat: writer() });
  const book = ledger(root, 'pages.json');
  const page = book.pages.find((p) => p.query === SEED);
  assert.ok(page, `seed not published; dropped: ${JSON.stringify(book.dropped.find((d) => d.query === SEED)?.reason)}`);
  const html = fs.readFileSync(path.join(root, 'questions', page.slug, 'index.html'), 'utf8');
  assert.ok(html.includes(PRICING) && html.includes(TERMS), 'the page links both product sources');
  assert.equal(Object.values(ledger(root, 'seeds.json').seeds)[0].status, 'built');
});

test('without product.sources the same writer guesses government pages and the seed is dropped (the 0-page week)', async () => {
  const root = site({ cfg: { seeds: [SEED], product: PRODUCT } });
  await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: net(), chat: writer() });
  const book = ledger(root, 'pages.json');
  assert.equal(book.pages.filter((p) => p.query === SEED).length, 0);
  assert.ok(book.dropped.find((d) => d.query === SEED)?.reason.some((x) => /^facts: needs at least 2 distinct sources whose URLs answered 200 \(found 0\)/.test(x)));
});

test('outage: a product source that is gone fails closed; the seed is not published', async () => {
  for (const ownStatus of [404, 500]) {
    const root = site({ cfg: { seeds: [SEED], product: { ...PRODUCT, sources: SOURCES } } });
    await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: net({ ownStatus }), chat: writer() });
    const book = ledger(root, 'pages.json');
    assert.equal(book.pages.filter((p) => p.query === SEED).length, 0, `published with sources answering ${ownStatus}`);
    assert.notEqual(Object.values(ledger(root, 'seeds.json').seeds)[0].status, 'built');
  }
});

test('a long page: the product-claim answer has room for every sentence (a model that stops at the token budget)', async () => {
  // A model that honours max_tokens the way the real ones do: about 4 characters a token, then cut off.
  const lines = Array.from({ length: 30 }, (_, i) => `Example Planner keeps plan number ${i} for the week ahead and shows it each morning.`);
  const draft = { h1: 'Weekly planning app with no account', direct_answer: lines.join(' '), sections: [], faq: [], facts: [] };
  const chat = async ({ maxTokens }) => {
    const full = JSON.stringify({ claims: lines.map((s) => ({ sentence: s, supported: true, why: 'Supported by fact 1 about what Example Planner is and does for founders.' })) }, null, 2);
    return { ok: true, answer: full.slice(0, maxTokens * 4) };
  };
  const r = await productClaims({ ...FIXTURE_CONFIG_RAW, product: PRODUCT }, draft, { chat });
  assert.equal(r.ok, true, `not read: ${r.notRead}`);
  assert.deepEqual(r.problems, []);
});
