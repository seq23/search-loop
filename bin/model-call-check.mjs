#!/usr/bin/env node
// model-call-check: one model plan for every repo (boss-os src/shared/boss/chains.json, read through
// search-loop's free reader or seq-bin ai-run). A repo may not name its own model or call a provider
// directly; every exception sits in the repo's model-plan.allow.json with its group and reason.
//
//   node node_modules/search-loop/bin/model-call-check.mjs [--root DIR] [--allow FILE]
//   node bin/model-call-check.mjs --self-test
//
// Scans the tracked source (git ls-files): code and config files, plus the code inside .html pages and
// .astro/.vue/.svelte components (prose such as .md is not a caller), skipping node_modules, lockfiles,
// generated/dist/build output, minified files, data files (.json/.yaml/.toml) over 1 MB, and whole-line
// comments. Finds (a) hard-coded
// model ids and (b) direct provider endpoints or SDK imports (npm names and CDN URLs such as esm.sh/openai).
// In an .html page, the code is every <script> body (inline or module; JSON-LD is page text) and every
// code-bearing attribute (src=, on*=, data-*=, action=, value=, javascript: URLs, <link rel=modulepreload>);
// page text, comments, <style>, ids, canonical and <a href> links are not read. Line numbers stay the file's.
//
// model-plan.allow.json: {"allow":[{"glob":"scripts/llm_citation_probe.mjs","group":"C","reason":"the model id is what is measured"}]}
//   groups: C probe target (the model id is what is measured) · D not a caller (validator, guard, test,
//   fake, price table, lane adapter) · R a plan reader itself · B known, pending her ruling (customer
//   product runtime; listed, not fixed). A missing file is an empty allowlist.
//
// Exit 0 only when files were scanned and every hit is allowlisted. Exit 1 on any named stop:
//   MODEL_OUTSIDE_PLAN <file>:<line> <what>   a hit outside the allowlist
//   ALLOWLIST_UNREADABLE                       the allowlist is not JSON, or an entry lacks glob/group/4-word reason
//   NOTHING_SCANNED                            zero files scanned (not a git repo, or nothing tracked to read)
//   ALLOW_STALE <glob>                         an allowlist glob that matches no tracked file
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync, existsSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { Parser } from 'htmlparser2';

export const ALLOW_FILE = 'model-plan.allow.json';
export const GROUPS = { C: 'probe target', D: 'not a caller', R: 'plan reader', B: 'pending her ruling' };
const MAX_BYTES = 1024 * 1024;

const CODE_EXT = /\.(?:m?[jt]sx?|c[jt]s|py|sh|bash|zsh|rb|go|ya?ml|toml|json|jsonc|astro|vue|svelte)$/i;
const HTML_EXT = /\.(?:x?html?)$/i;
// Data files over MAX_BYTES (page stores, reports) are skipped; code and pages are read at any size and any
// line length, so a minified bundle or a one-line page is never passed unseen.
const DATA_EXT = /\.(?:json|jsonc|ya?ml|toml)$/i;
const SKIP_DIR = /(?:^|\/)(?:node_modules|dist|build|out|\.next|\.open-next|\.wrangler|\.vercel|\.output|coverage|generated|__generated__|vendor|\.venv|venv|__pycache__)\//;
const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|Pipfile\.lock|uv\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock|go\.sum)$/;
const MINIFIED = /\.min\.(?:js|mjs|css)$|\.map$|\.bundle\.js$/;
// A whole-line comment; a line that opens with /* ... */ and then has code (a minified bundle's license
// banner) is code.
const COMMENT_LINE = /^\s*(?:\/\/|#(?!!)|<!--|--\s|(?:\/\*|\*)(?!.*\*\/\s*\S))/;

// What counts as a hit. Model ids are matched in code and config; a quote or separator must sit before the
// short o-series ids so a variable named o1 is never a hit.
export const PATTERNS = [
  ['model', /\bclaude-(?:\d(?![\d])|instant|opus|sonnet|haiku)[\w.:@-]*/g],
  ['model', /\bgpt-(?:\d|oss|image|realtime|audio)[\w.:-]*/g],
  ['model', /(?<=["'`\s=:/])o[134]-(?:mini|pro|preview|deep-research|\d{4}-\d{2}-\d{2})[\w.-]*(?=["'`])/g],
  ['model', /(?<=\bmodel\w*["']?\s*[:=]\s*["'`])o[134](?=["'`])/gi],
  ['model', /\bgemini-(?:\d|pro|flash|ultra|nano|exp)[\w.:-]*/g],
  ['model', /\b(?:meta-)?llama-?[1-9][\w.:-]*/g],
  ['model', /\b(?:mistral|mixtral|codestral|ministral)-[\w.:-]+/g],
  ['model', /(?<![\w./@-])(?:openai|anthropic|google|meta-llama|mistralai|deepseek|qwen|x-ai|nousresearch|microsoft|cohere|nvidia|moonshotai|z-ai)\/(?=[\w.:-]*[\d-])[A-Za-z0-9][\w.:-]*/g],
  ['model', /@cf\/[\w-]+\/[\w.:-]+/g],
  ['endpoint', /\bapi\.openai\.com\b/gi],
  ['endpoint', /\bapi\.anthropic\.com\b/gi],
  ['endpoint', /\bgenerativelanguage\.googleapis\.com\b/gi],
  ['endpoint', /\bopenrouter\.ai\/api\b/gi],
  ['sdk', /(?:\bfrom\s+|\brequire\s*\(\s*|\bimport\s*\(\s*|\bimport\s+)["'](?:openai|@anthropic-ai\/sdk|@google\/genai|@google\/generative-ai)(?:\/[\w./-]*)?["']/g],
  ['sdk', /^\s*(?:from|import)\s+(?:openai|anthropic|google\.genai|google\.generativeai)\b/g],
  // The same SDKs by URL or Deno specifier: a CDN (esm.sh/openai), deno.land/x/openai, npm:openai, jsr:@openai/openai.
  ['sdk', /(?:\b(?:esm\.sh|esm\.run|cdn\.jsdelivr\.net\/npm|unpkg\.com|cdn\.skypack\.dev|jspm\.dev|deno\.land\/x)\/|\bga\.jspm\.io\/npm:|(?<![\w-])npm:)(?:openai|@anthropic-ai\/sdk|@google\/genai|@google\/generative-ai)(?![\w-])|(?<![\w-])jsr:@(?:openai\/openai|anthropic-ai\/sdk)(?![\w-])/g],
];

// The code inside an HTML page, at its own offsets: script bodies and code-bearing attributes are kept,
// every other character becomes a space (newlines stay, so a hit's line number is the file's). Code-bearing:
// src/srcdoc/data/action/formaction, on* handlers, data-* and value (a model picker's options), a
// javascript: URL, and <link href> that loads code (modulepreload, preload, prefetch, preconnect). Ids,
// classes, canonical links, <a href> and alt/title/meta text are names and prose, not calls.
const CODE_ATTR = /^(?:src|srcdoc|data|action|formaction|value|on[a-z]+|data-[\w.:-]+)$/i;
const LOADING_REL = /\b(?:modulepreload|preload|prefetch|preconnect|dns-prefetch)\b/i;
export function htmlCode(html) {
  const out = html.replace(/[^\n]/g, ' ').split('');
  const keep = (from, to) => { for (let i = from; i <= to && i < html.length; i++) out[i] = html[i]; };
  let inScript = false;
  let tag = '';
  const attrs = [];
  const parser = new Parser({
    onopentagname(name) { tag = name.toLowerCase(); attrs.length = 0; },
    onattribute(name, value) { attrs.push([name.toLowerCase(), parser.startIndex, parser.endIndex, value]); },
    onopentag(name, attribs) {
      for (const [n, from, to, value] of attrs) {
        const code = CODE_ATTR.test(n) || /^\s*javascript:/i.test(value || '') || (n === 'href' && tag === 'link' && LOADING_REL.test(attribs.rel || ''));
        if (code) keep(from, to);
      }
      attrs.length = 0;
      inScript = tag === 'script' && !/ld\+json/i.test(attribs.type || '');
    },
    ontext() { if (inScript) keep(parser.startIndex, parser.endIndex); },
    onclosetag() { inScript = false; },
  }, { decodeEntities: false });
  parser.write(html);
  parser.end();
  // Masked runs shrink to one space, so a minified page's line is only as long as its code.
  return out.join('').replace(/ {2,}/g, ' ');
}

export class Stop extends Error {
  constructor(code, detail) { super(`${code} ${detail}`); this.code = code; this.detail = detail; }
}

// Minimal glob: ** any path, * any run inside one segment, ? one char. Anchored to the whole path.
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function readAllow(root, file = join(root, ALLOW_FILE)) {
  if (!existsSync(file)) return { entries: [], present: false };
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Stop('ALLOWLIST_UNREADABLE', `${ALLOW_FILE}: ${e.message}`); }
  const list = raw && Array.isArray(raw.allow) ? raw.allow : null;
  if (!list) throw new Stop('ALLOWLIST_UNREADABLE', `${ALLOW_FILE}: needs {"allow":[...]}`);
  const entries = list.map((e, i) => {
    const at = `${ALLOW_FILE} allow[${i}]`;
    if (!e || typeof e.glob !== 'string' || !e.glob.trim()) throw new Stop('ALLOWLIST_UNREADABLE', `${at}: no glob`);
    if (!Object.hasOwn(GROUPS, e.group)) throw new Stop('ALLOWLIST_UNREADABLE', `${at} (${e.glob}): group must be one of ${Object.keys(GROUPS).join('/')}, got ${JSON.stringify(e.group)}`);
    if (typeof e.reason !== 'string' || e.reason.trim().split(/\s+/).length < 4) throw new Stop('ALLOWLIST_UNREADABLE', `${at} (${e.glob}): reason needs 4+ words`);
    return { glob: e.glob, group: e.group, reason: e.reason, re: globToRegExp(e.glob), used: 0 };
  });
  return { entries, present: true };
}

export function trackedFiles(root) {
  let out;
  try { out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) {
    throw new Stop('NOTHING_SCANNED', `git ls-files failed in ${root}: ${(e.stderr || e.message || '').toString().trim().split('\n')[0]}`);
  }
  return out.split('\0').filter(Boolean);
}

export function shouldScan(path) {
  return (CODE_EXT.test(path) || HTML_EXT.test(path)) && !SKIP_DIR.test(path) && !LOCKFILE.test(path) && !MINIFIED.test(path) && !path.endsWith(ALLOW_FILE);
}

function hasShebang(text) { return text.startsWith('#!'); }

export function findHits(text) {
  const hits = [];
  const lines = text.split('\n');
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    if (COMMENT_LINE.test(line)) continue;
    const found = [];
    for (const [kind, re] of PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line))) found.push({ kind, what: m[0], from: m.index, to: m.index + m[0].length });
    }
    // One hit per span: an id inside a longer slug (llama-3.1 inside @cf/meta/llama-3.1) is the slug's hit.
    for (const f of found) {
      if (!found.some((o) => o !== f && o.from <= f.from && o.to >= f.to && (o.to - o.from) > (f.to - f.from))) hits.push({ line: n + 1, kind: f.kind, what: f.what });
    }
  }
  return hits;
}

export function scan({ root = process.cwd(), allowFile } = {}) {
  const allow = readAllow(root, allowFile);
  const tracked = trackedFiles(root);
  let scanned = 0;
  let skipped = 0;
  const outside = [];
  const allowed = { C: 0, D: 0, R: 0, B: 0 };
  for (const rel of tracked) {
    const abs = join(root, rel);
    const byExt = shouldScan(rel);
    const noExt = !/\.[^/]+$/.test(rel) && !SKIP_DIR.test(rel);
    if (!byExt && !noExt) { skipped++; continue; }
    let st;
    try { st = statSync(abs); } catch { skipped++; continue; }
    if (!st.isFile() || (st.size > MAX_BYTES && DATA_EXT.test(rel))) { skipped++; continue; }
    let text;
    try { text = readFileSync(abs, 'utf8'); } catch { skipped++; continue; }
    if (noExt && !hasShebang(text)) { skipped++; continue; }
    if (text.includes('\0')) { skipped++; continue; }
    scanned++;
    const entry = allow.entries.find((e) => e.re.test(rel));
    if (entry) entry.used++;
    const hits = findHits(HTML_EXT.test(rel) ? htmlCode(text) : text);
    for (const h of hits) {
      if (entry) allowed[entry.group]++;
      else outside.push({ file: rel, ...h });
    }
  }
  // A glob is stale when it matches no tracked file at all (scanned or not).
  const stale = allow.entries.filter((e) => !tracked.some((f) => e.re.test(f))).map((e) => e.glob);
  return { scanned, skipped, tracked: tracked.length, outside, allowed, stale, allowEntries: allow.entries.length, allowPresent: allow.present };
}

// Returns { code, lines } so the self-test and the CLI read the same verdict.
export function verdict(opts) {
  const lines = [];
  let r;
  try { r = scan(opts); } catch (e) {
    if (e instanceof Stop) return { code: 1, lines: [`NAMED STOP [${e.code}] ${e.detail}`] };
    throw e;
  }
  if (r.scanned === 0) return { code: 1, lines: [`NAMED STOP [NOTHING_SCANNED] 0 of ${r.tracked} tracked files are code or config; a check that reads nothing never passes`] };
  for (const g of r.stale) lines.push(`NAMED STOP [ALLOW_STALE] ${g} matches no tracked file; remove it from ${ALLOW_FILE}`);
  for (const h of r.outside) lines.push(`MODEL_OUTSIDE_PLAN ${h.file}:${h.line} ${h.kind} ${h.what}`);
  const summary = `model-call-check: scanned ${r.scanned} files (skipped ${r.skipped}), ${r.outside.length} outside the plan, allowed C${r.allowed.C} D${r.allowed.D} R${r.allowed.R} B${r.allowed.B} by ${r.allowEntries} globs`;
  if (r.outside.length || r.stale.length) {
    lines.push(`${summary}. FAIL: read the model through the plan (search-loop free-read or seq-bin ai-run), or list the file in ${ALLOW_FILE} with its group (C/D/R/B) and reason.`);
    return { code: 1, lines, result: r };
  }
  lines.push(`MODEL_CALL_CHECK_OK ${summary}`);
  return { code: 0, lines, result: r };
}

function git(dir, ...args) { execFileSync('git', args, { cwd: dir, stdio: 'ignore' }); }
function fixtureRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'mcc-'));
  git(dir, 'init', '-q');
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  if (Object.keys(files).length) { git(dir, 'add', '-A'); }
  return dir;
}

// Each case: a fixture repo, the exit code it must give, and a line it must print.
export function selfTestCases() {
  const allow = (entries) => JSON.stringify({ allow: entries });
  const probe = { glob: 'scripts/probe.mjs', group: 'C', reason: 'the model id is measured' };
  return [
    ['clean repo passes', { 'src/a.mjs': 'export const x = 1;\n' }, 0, 'MODEL_CALL_CHECK_OK'],
    ['hard-coded claude id is a hit', { 'src/a.mjs': 'const m = "claude-haiku-4-5";\n' }, 1, 'MODEL_OUTSIDE_PLAN src/a.mjs:1 model claude-haiku-4-5'],
    ['hard-coded gemini id is a hit', { 'src/a.py': 'MODEL = "gemini-2.5-flash"\n' }, 1, 'MODEL_OUTSIDE_PLAN src/a.py:1 model gemini-2.5-flash'],
    ['gpt id in a workflow is a hit', { '.github/workflows/x.yml': 'env:\n  MODEL: gpt-4o-mini\n' }, 1, 'MODEL_OUTSIDE_PLAN .github/workflows/x.yml:2 model gpt-4o-mini'],
    ['bare o1 as a row id is not a hit', { 'src/a.mjs': "const row = { item_id: 'o1', org: [{ id: \"o3\" }] };\n" }, 0, 'MODEL_CALL_CHECK_OK'],
    ['bare o3 as a model value is a hit', { 'src/a.mjs': "const req = { model: 'o3' };\n" }, 1, 'MODEL_OUTSIDE_PLAN src/a.mjs:1 model o3'],
    ['a uid path like claude-501 is not a model', { 'src/a.json': '{"log": "/private/tmp/claude-501/x"}\n' }, 0, 'MODEL_CALL_CHECK_OK'],
    ['claude-3-haiku is a hit', { 'src/a.json': '{"model": "claude-3-haiku-20240307"}\n' }, 1, 'MODEL_OUTSIDE_PLAN src/a.json:1 model claude-3-haiku-20240307'],
    ['o-series id is a hit', { 'src/a.ts': "const m = 'o3-mini';\n" }, 1, 'MODEL_OUTSIDE_PLAN src/a.ts:1 model o3-mini'],
    ['a path like google/bing is not a slug', { 'src/a.mjs': "const why = 'autocomplete demand (google/bing)';\n" }, 0, 'MODEL_CALL_CHECK_OK'],
    ['provider slug is a hit', { 'src/a.mjs': "const m = 'meta-llama/llama-3.3-70b-instruct:free';\n" }, 1, 'MODEL_OUTSIDE_PLAN src/a.mjs:1 model meta-llama/llama-3.3-70b-instruct:free'],
    ['workers ai id is a hit', { 'src/a.ts': "env.AI.run('@cf/meta/llama-3.1-8b-instruct')\n" }, 1, 'MODEL_OUTSIDE_PLAN src/a.ts:1 model @cf/meta/llama-3.1-8b-instruct'],
    ['direct endpoint is a hit', { 'src/a.mjs': "fetch('https://api.anthropic.com/v1/messages')\n" }, 1, 'MODEL_OUTSIDE_PLAN src/a.mjs:1 endpoint api.anthropic.com'],
    ['sdk import is a hit', { 'src/a.mjs': "import OpenAI from 'openai';\n" }, 1, "MODEL_OUTSIDE_PLAN src/a.mjs:1 sdk from 'openai'"],
    ['python sdk import is a hit', { 'a.py': 'from anthropic import Anthropic\n' }, 1, 'MODEL_OUTSIDE_PLAN a.py:1 sdk from anthropic'],
    ['extensionless shebang script is scanned', { 'bin/run': '#!/bin/bash\ncurl https://generativelanguage.googleapis.com/v1beta\n' }, 1, 'MODEL_OUTSIDE_PLAN bin/run:2 endpoint generativelanguage.googleapis.com'],
    ['allowlisted probe passes', { 'scripts/probe.mjs': 'const m = "gpt-4o-mini";\n', [ALLOW_FILE]: allow([probe]) }, 0, 'allowed C1'],
    ['page text, comments, node_modules and lockfiles are not hits', { 'src/a.mjs': '// we used claude-sonnet-4-5 here once\nexport {};\n', 'docs/a.md': 'gpt-4o-mini\n', 'node_modules/x/i.js': 'claude-3-haiku\n', 'package-lock.json': '{"openai/gpt-4o":1}\n', 'dist/b.js': 'gpt-4o\n' }, 0, 'MODEL_CALL_CHECK_OK'],
    // Pages and components (v1.23.0): the code inside an .html page is read; its prose is not.
    ['html inline script fetch to a provider is a hit', { 'public/index.html': '<!doctype html>\n<p>Hi</p>\n<script>\n  fetch("https://api.openai.com/v1/chat/completions", { method: "POST" });\n</script>\n' }, 1, 'MODEL_OUTSIDE_PLAN public/index.html:4 endpoint api.openai.com'],
    ['html inline script model id is a hit', { 'site/ask.html': '<html><body>\n<script type="module">const body = { model: "claude-sonnet-4-5" };</script>\n' }, 1, 'MODEL_OUTSIDE_PLAN site/ask.html:2 model claude-sonnet-4-5'],
    ['html module script CDN sdk import is a hit', { 'a.html': '<script type="module">\nimport OpenAI from "https://esm.sh/openai@4";\n</script>\n' }, 1, 'MODEL_OUTSIDE_PLAN a.html:2 sdk esm.sh/openai'],
    ['html script src= CDN sdk is a hit', { 'a.htm': '<head>\n<script src="https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@0.30/+esm"></script>\n' }, 1, 'MODEL_OUTSIDE_PLAN a.htm:2 sdk cdn.jsdelivr.net/npm/@anthropic-ai/sdk'],
    ['html onclick handler endpoint is a hit', { 'a.html': '<p>Ask</p>\n<button onclick="fetch(\'https://generativelanguage.googleapis.com/v1beta/x\')">Go</button>\n' }, 1, 'MODEL_OUTSIDE_PLAN a.html:2 endpoint generativelanguage.googleapis.com'],
    ['html model picker option value is a hit', { 'a.html': '<select name="m">\n<option value="gpt-4o-mini">Fast</option>\n</select>\n' }, 1, 'MODEL_OUTSIDE_PLAN a.html:2 model gpt-4o-mini'],
    ['html one-line minified page past 4000 chars is read', { 'a.html': `<p>${'x'.repeat(5000)}</p><script>${'var a=1;'.repeat(600)}fetch("https://openrouter.ai/api/v1/chat")</script>` }, 1, 'MODEL_OUTSIDE_PLAN a.html:1 endpoint openrouter.ai/api'],
    ['html page text, ids, canonical, links, alt, meta, JSON-LD and comments are not hits', { 'a.html': '<head>\n<title>gpt-4o vs claude-opus-4-5</title>\n<meta name="description" content="We compared gpt-4o and gemini-2.5-pro">\n<link rel="canonical" href="https://x.example/q/which-is-better-openai-gpt-4o/">\n<script type="application/ld+json">{"name": "gpt-4o answer"}</script>\n</head>\n<!-- old: claude-3-haiku -->\n<div id="answer-gpt-4o-1" class="gpt-4o"><img alt="gpt-4o chart" src="/c.png"><a href="https://platform.openai.com/docs/models/gpt-4o">gpt-4o</a> said api.openai.com</div>\n<style>.gpt-4o{}</style>\n' }, 0, 'MODEL_CALL_CHECK_OK'],
    ['a line opening with a license banner then code is read', { 'src/v.js': '/*! lib v1 */ fetch("https://api.anthropic.com/v1/messages")\n' }, 1, 'MODEL_OUTSIDE_PLAN src/v.js:1 endpoint api.anthropic.com'],
    ['a Deno npm: sdk specifier is a hit', { 'supabase/functions/a/index.ts': 'import OpenAI from "npm:openai@4";\n' }, 1, 'MODEL_OUTSIDE_PLAN supabase/functions/a/index.ts:1 sdk npm:openai'],
    ['an astro component is read', { 'src/pages/ask.astro': '---\nconst r = await fetch("https://api.openai.com/v1/responses");\n---\n<p>Ask</p>\n' }, 1, 'MODEL_OUTSIDE_PLAN src/pages/ask.astro:2 endpoint api.openai.com'],
    ['a code file over 1 MB is read; a data file over 1 MB is skipped', { 'src/big.js': `${'// pad\n'.repeat(160000)}fetch("https://api.openai.com/v1")\n`, 'data/big.json': `{"m": "gpt-4o", "pad": "${'x'.repeat(1100000)}"}\n` }, 1, 'MODEL_OUTSIDE_PLAN src/big.js:160001 endpoint api.openai.com'],
    ['ALLOWLIST_UNREADABLE: not JSON', { 'src/a.mjs': 'x\n', [ALLOW_FILE]: '{nope' }, 1, 'NAMED STOP [ALLOWLIST_UNREADABLE]'],
    ['ALLOWLIST_UNREADABLE: unknown group', { 'scripts/probe.mjs': 'x\n', [ALLOW_FILE]: allow([{ ...probe, group: 'A' }]) }, 1, 'NAMED STOP [ALLOWLIST_UNREADABLE]'],
    ['ALLOWLIST_UNREADABLE: reason under 4 words', { 'scripts/probe.mjs': 'x\n', [ALLOW_FILE]: allow([{ ...probe, reason: 'probe' }]) }, 1, 'NAMED STOP [ALLOWLIST_UNREADABLE]'],
    ['NOTHING_SCANNED: no code tracked', { 'README.md': 'claude-opus-4-5\n' }, 1, 'NAMED STOP [NOTHING_SCANNED]'],
    ['NOTHING_SCANNED: not a git repo', null, 1, 'NAMED STOP [NOTHING_SCANNED] git ls-files failed'],
    ['ALLOW_STALE: glob matches no file', { 'src/a.mjs': 'x\n', [ALLOW_FILE]: allow([probe]) }, 1, 'NAMED STOP [ALLOW_STALE] scripts/probe.mjs'],
  ];
}

export function selfTest() {
  const fails = [];
  for (const [name, files, wantCode, wantLine] of selfTestCases()) {
    const dir = files ? fixtureRepo(files) : mkdtempSync(join(tmpdir(), 'mcc-nogit-'));
    try {
      const v = verdict({ root: dir });
      const ok = v.code === wantCode && v.lines.some((l) => l.includes(wantLine));
      if (!ok) fails.push(`${name}: want exit ${wantCode} and "${wantLine}", got exit ${v.code}: ${v.lines.join(' | ')}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  return fails;
}

function main(argv) {
  if (argv.includes('--self-test')) {
    const fails = selfTest();
    for (const f of fails) console.error(`model-call-check self-test FAIL ${f}`);
    console.log(fails.length ? `model-call-check self-test: ${fails.length} of ${selfTestCases().length} cases failed` : `model-call-check self-test: ${selfTestCases().length} of ${selfTestCases().length} cases pass`);
    return fails.length ? 1 : 0;
  }
  const at = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const v = verdict({ root: at('--root') || process.cwd(), allowFile: at('--allow') });
  for (const l of v.lines) (v.code ? console.error : console.log)(l);
  return v.code;
}

const isMain = () => { try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } };
if (process.argv[1] && isMain()) process.exitCode = main(process.argv.slice(2));
