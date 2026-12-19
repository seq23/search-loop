#!/usr/bin/env node
// The free reader from a shell, a validator or another language (python calls it as a subprocess).
//   node bin/free-read.mjs --check [--kind 4] [--ping]   the plan reads, $0 still holds; --ping also makes one marked TEST read
//   node bin/free-read.mjs --stdin                       one read: stdin {"kind","messages"|"prompt","system","max_tokens","temperature"}
//                                                       stdout one JSON line {"ok","text","lane","model"} or {"ok":false,"stop","reason"}
// Exit: 0 answered / check passed; 2 bad input; 3 a named stop (nothing generated); 4 PAID_COST_REPORTED.
import { freeRead, checkFree, PaidCostError } from '../src/free-reader.mjs';

const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

async function main() {
  if (flag('--check')) {
    const r = await checkFree({ kind: val('--kind'), ping: flag('--ping') });
    for (const n of r.notes) console.error(`free-read: ${n}`);
    for (const p of r.problems) console.error(`free-read: PROBLEM ${p}`);
    console.log(`FREE_READ_RECEIPT ${JSON.stringify({ ok: r.ok, ...r.receipt, problems: r.problems.length })}`);
    return r.ok ? 0 : 3;
  }
  if (flag('--stdin')) {
    let input;
    try { input = JSON.parse(await new Response(process.stdin).text()); } catch (e) { out({ ok: false, stop: 'BAD_INPUT', reason: `stdin is not JSON: ${e.message}` }); return 2; }
    try {
      const r = await freeRead({ kind: input.kind, messages: input.messages, prompt: input.prompt, system: input.system, tier: input.tier, maxTokens: Number(input.max_tokens) || 1024, temperature: input.temperature ?? 0.4 });
      out(r.ok ? { ok: true, text: r.text, lane: r.lane, model: r.model, kind: r.kind } : { ok: false, stop: r.stop, reason: r.reason, rate_limited: r.rateLimited });
      return r.ok ? 0 : 3;
    } catch (e) {
      if (e instanceof PaidCostError) { out({ ok: false, stop: 'PAID_COST_REPORTED', reason: e.message }); return 4; }
      if (/a user message/.test(e.message)) { out({ ok: false, stop: 'BAD_INPUT', reason: e.message }); return 2; }
      throw e;
    }
  }
  console.error('usage: free-read.mjs --check [--kind K] [--ping] | --stdin');
  return 2;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error(`free-read: ${e.stack || e}`); process.exitCode = 3; });
