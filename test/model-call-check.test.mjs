import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { selfTest, selfTestCases, findHits, globToRegExp } from '../bin/model-call-check.mjs';

const bin = fileURLToPath(new URL('../bin/model-call-check.mjs', import.meta.url));
const root = fileURLToPath(new URL('..', import.meta.url));

test('every self-test case gives its exit code and named line', () => {
  assert.ok(selfTestCases().length >= 19);
  assert.deepEqual(selfTest(), []);
});

test('hit detection: ids, slugs, endpoints, imports; comments and prose are not hits', () => {
  const whats = findHits([
    "const a = 'gpt-4o-mini', b = 'google/gemini-2.0-flash-exp:free';",
    "fetch('https://openrouter.ai/api/v1/chat/completions')",
    "const { GoogleGenAI } = require('@google/genai');",
    '// claude-opus-4-5 in a comment',
    "const copy = 'Ask ChatGPT or Claude';",
  ].join('\n')).map((h) => `${h.line}:${h.what}`);
  assert.deepEqual(whats, ['1:gpt-4o-mini', '1:google/gemini-2.0-flash-exp:free', '2:openrouter.ai/api', "3:require('@google/genai'"]);
});

test('glob: ** spans folders, * stays in one', () => {
  assert.ok(globToRegExp('scripts/**/probe*.mjs').test('scripts/a/b/probe_x.mjs'));
  assert.ok(globToRegExp('scripts/**/probe*.mjs').test('scripts/probe.mjs'));
  assert.ok(!globToRegExp('scripts/*.mjs').test('scripts/a/b.mjs'));
});

test('the real CLI passes on this repo with its allowlist and prints what it scanned', () => {
  const out = execFileSync(process.execPath, [bin], { cwd: root, encoding: 'utf8' });
  assert.match(out, /^MODEL_CALL_CHECK_OK model-call-check: scanned [1-9]\d* files/m);
});
