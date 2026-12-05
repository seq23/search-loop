import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lengthenShort, keepRewrite } from '../src/build.mjs';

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
