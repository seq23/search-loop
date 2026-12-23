import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lengthenShort, keepRewrite, rewriteVerdict, rewrittenItems } from '../src/build.mjs';
import { parseJsonAnswer } from '../src/llm.mjs';

const w = (n, word = 'plan') => Array.from({ length: n }, () => word).join(' ');
const longer = 'A party rental package is the set of tables, chairs and decor that arrives together, so you book one delivery window instead of three. It saves time on the day, keeps the look consistent, and lets you ask one team about setup, timing and what happens if the weather turns.';

test('a short FAQ answer and direct answer are rewritten when the rewrite lands in the band', async () => {
  const draft = { direct_answer: 'Short answer here.', faq: [{ q: 'What is it?', a: 'It is a package.' }, { q: 'Long one?', a: w(45) }] };
  let calls = 0;
  const chat = async () => { calls++; return { ok: true, answer: JSON.stringify({ items: [{ id: 'answer', text: longer }, { id: 'faq0', text: longer }] }) }; };
  const out = await lengthenShort(draft, { cfg: {}, chat });
  assert.equal(calls, 1);
  assert.equal(out.direct_answer, longer);
  assert.equal(out.faq[0].a, longer);
  assert.equal(out.faq[1].a, w(45));
});

test('nothing short means no model call', async () => {
  let calls = 0;
  const out = await lengthenShort({ direct_answer: w(45), faq: [{ q: 'q', a: w(41) }] }, { cfg: {}, chat: async () => { calls++; return { ok: false }; } });
  assert.equal(calls, 0); assert.equal(out.faq[0].a, w(41));
});

test('a rewrite that adds a number, a name, or misses the band is refused', () => {
  assert.equal(keepRewrite('It is a package.', longer + ' It costs $250.'), false);
  assert.equal(keepRewrite('It is a package.', longer.replace('the weather', 'Acme Rentals')), false);
  assert.equal(keepRewrite('It is a package.', 'Too short still.'), false);
  assert.equal(keepRewrite('It is a package.', longer), true);
});

test('a model failure keeps the original draft', async () => {
  const draft = { direct_answer: 'Short.', faq: [] };
  const out = await lengthenShort(draft, { cfg: {}, chat: async () => ({ ok: false }) });
  assert.equal(out.direct_answer, 'Short.');
});

test('the build loop runs lengthenShort on every draft before the gate', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/build.mjs', import.meta.url), 'utf8');
  const call = src.indexOf('draft = await lengthenShort(draft, { cfg, chat, fetchImpl });');
  assert.ok(call > 0, 'the build loop must call lengthenShort');
  assert.ok(call < src.indexOf('gateReport({ query: target.query'), 'lengthenShort runs before the gate');
});

const asked = (c) => JSON.parse(c.messages[0].content.split('\n\n').slice(1).join('\n\n')).items;

test('a refused rewrite is asked again once, with the reason, and the second one is kept', async () => {
  const draft = { direct_answer: w(45), faq: [{ q: 'What is it?', a: 'It is a package.' }] };
  const calls = [];
  const chat = async (c) => { calls.push(c); return { ok: true, answer: JSON.stringify({ items: [{ id: 'faq0', text: calls.length === 1 ? longer + ' It costs $250.' : longer }] }) }; };
  const out = await lengthenShort(draft, { cfg: {}, chat });
  assert.equal(calls.length, 2);
  assert.match(calls[1].messages[0].content, /refused/);
  assert.match(calls[1].messages[0].content, /added the number \$250/);
  assert.equal(out.faq[0].a, longer);
});

test('a rewrite that still invents a number after the second ask keeps the original, and there is no third ask', async () => {
  let n = 0;
  const bad = longer + ' It costs $250.';
  const out = await lengthenShort({ direct_answer: w(45), faq: [{ q: 'q', a: 'It is a package.' }] }, { cfg: {}, chat: async () => { n++; return { ok: true, answer: JSON.stringify({ items: [{ id: 'faq0', text: bad }] }) }; } });
  assert.equal(n, 2); assert.equal(out.faq[0].a, 'It is a package.');
});

test('an item the model skipped is asked for again by name', async () => {
  const calls = [];
  const chat = async (c) => { calls.push(asked(c).map((i) => i.id)); return { ok: true, answer: JSON.stringify({ items: calls.length === 1 ? [{ id: 'answer', text: longer }] : [{ id: 'faq0', text: longer }] }) }; };
  const out = await lengthenShort({ direct_answer: 'Short.', faq: [{ q: 'q', a: 'It is a package.' }] }, { cfg: {}, chat });
  assert.deepEqual(calls, [['answer', 'faq0'], ['faq0']]);
  assert.equal(out.direct_answer, longer); assert.equal(out.faq[0].a, longer);
});

test('a name already on the page (the site, the H1, another answer) is not a new fact; a stranger still is', () => {
  const brand = longer.replace('the weather', 'Heavenly Hello');
  assert.equal(rewriteVerdict('It is a card.', brand), 'added the name Heavenly');
  assert.equal(rewriteVerdict('It is a card.', brand, { known: 'Heavenly Hello' }), '');
  assert.match(rewriteVerdict('It is a card.', longer.replace('the weather', 'Acme Rentals'), { known: 'Heavenly Hello' }), /added the name Acme/);
  assert.match(rewriteVerdict('It is a card.', longer + ' It takes 5 minutes.', { known: 'x' }), /added the number 5/);
});

test('the reply shapes models really send all read the same: array, object by id, "FAQ 1", answer for text', () => {
  const want = new Map([['faq1', 'x y']]);
  assert.deepEqual(rewrittenItems({ items: [{ id: 'faq1', text: 'x y' }] }), want);
  assert.deepEqual(rewrittenItems([{ id: 'FAQ 1', text: 'x y' }]), want);
  assert.deepEqual(rewrittenItems({ faq1: 'x y' }), want);
  assert.deepEqual(rewrittenItems({ items: { faq1: 'x y' } }), want);
  assert.deepEqual(rewrittenItems({ items: [{ id: 'faq_1', answer: 'x y' }] }), want);
  assert.equal(rewrittenItems(null).size, 0); assert.equal(rewrittenItems('nope').size, 0);
});

test('a reply that opens with a list parses; an object reply with a list inside still parses as the object', () => {
  assert.deepEqual(parseJsonAnswer('Here you go:\n[{"id":"a","text":"b"}]'), [{ id: 'a', text: 'b' }]);
  assert.deepEqual(parseJsonAnswer('{"items":[{"id":"a"}]}'), { items: [{ id: 'a' }] });
  assert.deepEqual(parseJsonAnswer('```json\n{"a":[1]}\n```'), { a: [1] });
  assert.equal(parseJsonAnswer('no json at all'), null);
});

test('a short meta description is lengthened to the 120-160 band, a long one or a new number is refused', async () => {
  const m = 'A short plain meta line about the card.';
  const ok = 'A short plain meta line about the card, who it is for, how a person writes it in their own words and what happens when it is sent to someone grieving.';
  assert.ok(ok.length >= 120 && ok.length <= 160, String(ok.length));
  const draft = { meta_description: m, direct_answer: w(45), faq: [] };
  const out = await lengthenShort(draft, { cfg: {}, chat: async () => ({ ok: true, answer: JSON.stringify({ items: [{ id: 'meta', text: ok }] }) }) });
  assert.equal(out.meta_description, ok);
  assert.equal(rewriteVerdict(m, ok + ' '.repeat(40) + 'more', { chars: true }).includes('characters'), true);
  assert.match(rewriteVerdict(m, ok.replace('someone', '3 people'), { chars: true }), /added the number 3/);
  const fine = await lengthenShort({ meta_description: ok, direct_answer: w(45), faq: [] }, { cfg: {}, chat: async () => { throw new Error('no call expected'); } });
  assert.equal(fine.meta_description, ok);
});

test('when every rewrite is kept it is one call, as before', async () => {
  let n = 0;
  await lengthenShort({ direct_answer: 'Short.', faq: [{ q: 'q', a: 'Short.' }] }, { cfg: {}, chat: async () => { n++; return { ok: true, answer: JSON.stringify({ items: [{ id: 'answer', text: longer }, { id: 'faq0', text: longer }] }) }; } });
  assert.equal(n, 1);
});

test('the word band edges: 39 and 71 refused, 40 and 70 kept', () => {
  assert.match(rewriteVerdict('It is a card.', w(39)), /39 words, wanted 40-70/);
  assert.equal(rewriteVerdict('It is a card.', w(40)), '');
  assert.equal(rewriteVerdict('It is a card.', w(70)), '');
  assert.match(rewriteVerdict('It is a card.', w(71)), /71 words/);
});

// Recorded shapes, not live calls: on 23 Dec 2026 the free Llama 3.3 70B and Nemotron answered the old "write 45-55 words"
// ask with 20-27 words and a sentence-count ask with 28-38 (heavenlyhello.co dropped "b5 FAQ answer is 18-30 words" three
// runs in a row). The stub below answers like that model: it writes ~7 words a sentence, and only extends when handed its own text back.
const sevenWords = (k) => ['Sit', 'with', 'them', 'and', 'listen', 'closely', `now${'abcdefgh'[k % 8]}`].join(' ') + '.';
const llamaStub = (log) => async (c) => {
  const msg = c.messages[0].content; log.push(msg);
  const payload = JSON.parse(msg.slice(msg.lastIndexOf('\n\n') + 2));
  const items = payload.items.map((it) => {
    const asked = /5 sentences/.test(msg);
    if (it.previous) return { id: it.id, text: `${it.previous} ${sevenWords(1)} ${sevenWords(2)} ${sevenWords(3)}` }; // extends its own text
    return { id: it.id, text: Array.from({ length: asked ? 5 : 3 }, (_, k) => sevenWords(k)).join(' ') }; // 35 words with the sentence ask, 21 without
  });
  return { ok: true, answer: JSON.stringify({ items }) };
};

test('a Llama-like model that writes half the words reaches the 40-word floor: sentence ask, then its own rewrite handed back to extend', async () => {
  const log = [];
  const out = await lengthenShort({ direct_answer: w(45), faq: [{ q: 'How do I help?', a: 'Listen to them.' }] }, { cfg: {}, chat: llamaStub(log) });
  assert.equal(log.length, 2);
  assert.match(log[0], /5 sentences of 9 to 12 words/);
  assert.match(log[1], /"previous":"Sit with them/);
  assert.match(log[1], /35 words, wanted 40-70; add 2 more plain sentences/);
  const n = out.faq[0].a.split(/\s+/).length;
  assert.ok(n >= 40 && n <= 70, `the answer is ${n} words`);
  assert.equal(keepRewrite('Listen to them.', out.faq[0].a), true);
});

test('the floor is not lowered: a rewrite still under 40 words after the second ask keeps the original', async () => {
  let n = 0;
  const out = await lengthenShort({ direct_answer: w(45), faq: [{ q: 'q', a: 'Listen to them.' }] }, { cfg: {}, chat: async () => { n++; return { ok: true, answer: JSON.stringify({ items: [{ id: 'faq0', text: w(39) }] }) }; } });
  assert.equal(n, 2); assert.equal(out.faq[0].a, 'Listen to them.');
});

test('a rewrite refused for a new number is not handed back as "previous" to extend', async () => {
  const log = [];
  await lengthenShort({ direct_answer: w(45), faq: [{ q: 'q', a: 'Listen to them.' }] }, { cfg: {}, chat: async (c) => { log.push(c.messages[0].content); return { ok: true, answer: JSON.stringify({ items: [{ id: 'faq0', text: longer + ' It costs $250.' }] }) }; } });
  assert.equal(log.length, 2); assert.doesNotMatch(log[1], /"previous":"/);
});
