// v1.30.0 (her ask, 28 Dec 2026: "just fix the writer but not turn it on"). Porch & Party got 46 pages, "Party City"
// among them, and Google listed none. Each test here fails on 1.29.2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run } from '../bin/search-loop.mjs';
import { googleBrake } from '../src/brake.mjs';
import { relevanceScreen } from '../src/find.mjs';
import { intentWords, sameIntent } from '../src/distinct.mjs';
import { site, fakeFetch, goodChat, NOW } from './harness.mjs';

const ledger = (root, f) => JSON.parse(fs.readFileSync(path.join(root, 'data/search-loop', f)));
const isScreen = (a) => /You screen search queries/.test(a.messages.map((m) => m.content).join('\n'));
const page = (indexed, o = {}) => ({ status: 'live', published_at: '2026-10-01', inspected_at: '2026-11-01', indexed, ...o });
const book = (yes, no, o) => ({ pages: [...Array.from({ length: yes }, () => page(true, o)), ...Array.from({ length: no }, () => page(false, o))] });

test('no topic check, no page: nothing is queued or written, and the next daily run asks again', async () => {
  const root = site();
  const down = async (a) => (isScreen(a) ? { ok: false, reason: 'busy' } : goodChat()(a));
  const r = await run({ root, now: NOW, 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: down });
  assert.equal(ledger(root, 'targets.json').targets.length, 0);
  assert.equal(r.did.build.published, 0);
  assert.ok(r.report.notes.some((n) => /TOPIC_CHECK_NOT_READ/.test(n)));
  const next = await run({ root, now: new Date(NOW.getTime() + 864e5), 'global-mode': 'normal', fetchImpl: fakeFetch(), chat: goodChat() });
  assert.ok(next.did.find && next.did.build.published > 0, 'the next day finds again and writes');
});

test('a topic already saved without the check is never written', async () => {
  const root = site();
  await run({ root, now: NOW, 'global-mode': 'normal', stage: 'find', fetchImpl: fakeFetch(), chat: goodChat() });
  const f = path.join(root, 'data/search-loop/targets.json'); const t = JSON.parse(fs.readFileSync(f));
  assert.ok(t.targets.length > 0); for (const x of t.targets) delete x.screened; fs.writeFileSync(f, JSON.stringify(t));
  const r = await run({ root, now: NOW, 'global-mode': 'normal', stage: 'build', fetchImpl: fakeFetch(), chat: goodChat() });
  assert.equal(r.did.build.published, 0);
});

test('the check is told what the site offers and what it does not, and its no is final even for a search Google shows us for', async () => {
  let asked = '';
  await relevanceScreen({ site_name: 'P', base_url: 'https://p.test', audience: 'hosts', topics: ['party decor'], product: { facts: ['P decorates parties.'], lacks: ['P does not sell party supplies.'] } }, [{ query: 'party store' }], { chat: async (a) => { asked = a.messages[1].content; return { ok: true, answer: '{"keep":[],"comparison":[]}' }; } });
  assert.match(asked, /P decorates parties\./); assert.match(asked, /P does not sell party supplies\./);
  const root = site();
  const no = async (a) => (isScreen(a) ? { ok: true, answer: '{"keep":[],"comparison":[]}' } : goodChat()(a));
  await run({ root, now: NOW, 'global-mode': 'normal', stage: 'find', fetchImpl: fakeFetch({ gscRows: [{ keys: ['weekly planning template for founders', 'https://example.com/x/'], clicks: 0, impressions: 90, position: 12 }] }), chat: no });
  assert.equal(ledger(root, 'targets.json').targets.length, 0);
});

test('Google brake: too few to judge, fine, 1 a week, stop; old reads and young pages never count', () => {
  const day = '2026-11-05';
  assert.equal(googleBrake(book(0, 9), day).state, 'none');
  assert.equal(googleBrake(book(5, 5), day).state, 'none');
  const slow = googleBrake(book(3, 7), day); assert.equal(slow.state, 'slow'); assert.equal(slow.left, 1);
  const used = book(3, 7); used.pages.push({ status: 'live', published_at: '2026-11-03' });
  assert.equal(googleBrake(used, day).left, 0);
  assert.equal(googleBrake(book(2, 8), day).state, 'stop');
  assert.equal(googleBrake(book(0, 13, { inspected_at: '2026-10-01' }), day).state, 'none');
  assert.equal(googleBrake(book(0, 13, { published_at: '2026-11-01' }), day).state, 'none');
});

test('a stopped site writes nothing and says why', async () => {
  const root = site();
  await run({ root, now: NOW, 'global-mode': 'normal', stage: 'find', fetchImpl: fakeFetch(), chat: goodChat() });
  const day = NOW.toISOString().slice(0, 10);
  const pages = Array.from({ length: 12 }, (_, i) => ({ query: `old topic ${i}`, slug: `old-${i}`, url: `https://example.com/questions/old-${i}/`, route: `/questions/old-${i}/`, status: 'live', published_at: '2026-01-02', inspected_at: day, indexed: false, checks: {} }));
  fs.writeFileSync(path.join(root, 'data/search-loop/pages.json'), JSON.stringify({ pages, dropped: [] }));
  const r = await run({ root, now: NOW, 'global-mode': 'normal', stage: 'build', fetchImpl: fakeFetch(), chat: goodChat() });
  assert.equal(r.did.build.published, 0);
  assert.ok(r.report.notes.some((n) => /GOOGLE_BRAKE\] Google lists 0 of 12/.test(n)), r.report.notes.join(' | '));
});

test('a file format is not a second topic', () => {
  assert.ok(sameIntent(intentWords('weekly planner pdf'), intentWords('weekly planner printable')));
  assert.equal(sameIntent(intentWords('weekly planner pdf'), intentWords('budget planner pdf')), null);
});
