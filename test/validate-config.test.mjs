// validate-config with no network (v1.18.0): the model route is the model plan (boss-os
// chains.json, read at run time by src/free-reader.mjs), never a site file. A site's old
// llm.routing_file, whatever its shape, is ignored and the note says to delete it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const CLI = path.resolve('bin/search-loop.mjs');
function site(routing) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-validate-'));
  const cfg = JSON.parse(fs.readFileSync('examples/search-loop.config.json', 'utf8'));
  if (routing !== undefined) cfg.llm = { routing_file: 'config/llm_routing.json' }; else delete cfg.llm;
  fs.writeFileSync(path.join(dir, 'search-loop.config.json'), JSON.stringify(cfg));
  fs.mkdirSync(path.join(dir, 'config'));
  if (routing) fs.writeFileSync(path.join(dir, 'config/llm_routing.json'), JSON.stringify(routing));
  return dir;
}
const run = (dir) => spawnSync(process.execPath, [CLI, 'validate-config', '--root', dir], { encoding: 'utf8', env: { ...process.env, OPENROUTER_API_KEY: '' } });

test('validate-config passes a site with no routing file: the plan is the route', () => {
  const r = run(site(undefined));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /config OK \(the model route is the plan/);
  assert.doesNotMatch(r.stdout, /routing_file/);
});

test('a site routing file is ignored and named for deletion, never read (even a broken or missing one)', () => {
  for (const routing of [{ policy: { max_cost_usd: 0, paid_fallback: false }, models: [{ id: 'a/b:free' }] }, null]) {
    const r = run(site(routing));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /llm\.routing_file \(config\/llm_routing\.json\) is ignored since v1\.18\.0/);
  }
});
