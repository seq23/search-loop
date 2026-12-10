import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { selfTest, selfTestCases, findHits, globToRegExp, htmlCode, verdict } from '../bin/model-call-check.mjs';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const bin = fileURLToPath(new URL('../bin/model-call-check.mjs', import.meta.url));
const root = fileURLToPath(new URL('..', import.meta.url));

test('every self-test case gives its exit code and named line', () => {
  assert.ok(selfTestCases().length >= 36);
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

test('html: only the code is kept, at its own line numbers', () => {
  const page = '<h1>gpt-4o</h1>\n<div id="gpt-4o">\n<script>\nconst m = "gpt-4o-mini";\n</script>\n<p>claude-opus-4-5</p>\n';
  const code = htmlCode(page);
  assert.equal(code.split('\n').length, page.split('\n').length);
  assert.deepEqual(findHits(code).map((h) => `${h.line}:${h.what}`), ['4:gpt-4o-mini']);
});

test('a data file over 1 MB is skipped while a code file over 1 MB is read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcc-big-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, 'big.json'), `{"m": "gpt-4o", "pad": "${'x'.repeat(1100000)}"}\n`);
    writeFileSync(join(dir, 'big.js'), `const pad = "${'x'.repeat(1100000)}";\nconst m = "gpt-4o";\n`);
    execFileSync('git', ['add', '-A'], { cwd: dir });
    const v = verdict({ root: dir });
    assert.deepEqual(v.result.outside.map((h) => `${h.file}:${h.line}`), ['big.js:2']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
