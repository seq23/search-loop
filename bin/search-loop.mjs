#!/usr/bin/env node
// search-loop run      --config search-loop.config.json [--stage auto|find|build|check|report] [--global-mode normal|slow|off] [--report-out path]
// search-loop validate-config --config search-loop.config.json   (config + routing only; no network)
// search-loop --self-test
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { resolveMode, rulesFor } from '../src/mode.mjs';
import { find } from '../src/find.mjs';
import { build } from '../src/build.mjs';
import { check } from '../src/check.mjs';
import { buildReport, checkReport } from '../src/report.mjs';
import { currentCap, impressionWindows, nextCap } from '../src/cap.mjs';
import { perDayLimit } from '../src/build.mjs';
import { ledger } from '../src/ledger.mjs';
import { readAiMisses, aiLedger, actionFor, recordAction, recordRead, saveAiLedger } from '../src/ai-misses.mjs';
import { publishedFrozen } from '../src/config.mjs';
import { NamedStop, EXIT, isoWeek, centralDate, writeJson, startClock, progress, runClock } from '../src/util.mjs';
import { selfTest } from '../src/self-test.mjs';
import { draftSlot } from '../src/slot.mjs';
import { resetLanes, setEngineTier, noFreeModelStreak, laneOutcomes } from '../src/llm.mjs';
import { laneEmptyLine, laneCensus } from '../src/lane-outcomes.mjs';
import { TIER_RULES } from '../src/tier.mjs';
import { zeroPublishedStreak, zeroPublishedVerdict, zeroPublishedLine, seedFromPages } from '../src/zero-published.mjs';
import crypto from 'node:crypto';
import { treeSnapshot, pagesWritten } from '../src/written.mjs';

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; o[k] = v; } else o._.push(a);
  }
  return o;
}

// Own sites wait 0-39 minutes after the cron; friend sites 40-79, so her own sites go first.
export const staggerMinutes = (site, tier) => (tier === 'friend' ? TIER_RULES.friend.staggerBase : 0) + (parseInt(crypto.createHash('sha256').update(String(site)).digest('hex').slice(0, 8), 16) % 40);

export async function run(opts) {
  const root = path.resolve(opts.root || process.cwd());
  const { cfg, problems } = loadConfig(opts.config || 'search-loop.config.json', root);
  if (problems.length) throw new NamedStop('CONFIG_INVALID', `${opts.config || 'search-loop.config.json'}: ${problems.join('; ')}`, EXIT.PROBLEMS);
  const now = opts.now || new Date();
  const notes = [];
  // Before anything is written: what the site looks like, to tell afterwards which files this run changed.
  const snapBefore = treeSnapshot(root);
  resetLanes();
  setEngineTier(cfg.tier);
  // Stagger: every site shares the same free lanes, so a scheduled run waits a
  // fixed, site-specific 0-39 minutes before it starts (runner minutes are free on
  // public repos). Dispatched runs start at once. cfg.llm.stagger=false turns it off.
  if (process.env.GITHUB_EVENT_NAME === 'schedule' && cfg.llm?.stagger !== false && !opts.noStagger) {
    const mins = staggerMinutes(cfg.site, cfg.tier);
    console.log(`stagger: ${cfg.site} (${cfg.tier} tier) waits ${mins} min so sites do not hit the shared free lanes together${cfg.tier === 'friend' ? ' and her own sites go first' : ''}`);
    await new Promise((r) => setTimeout(r, mins * 60000));
  }
  // Time budget, counted after the stagger. Soft: nothing new starts after it
  // (model call, page, inspection); the run still writes its report and commits.
  // Hard: the watchdog in main() ends a stuck run with NAMED STOP [RUN_HUNG].
  startClock({ softMinutes: opts.softMinutes ?? Number(process.env.SEARCH_LOOP_SOFT_MINUTES || 35) });
  if (opts.onClockStart) opts.onClockStart();
  progress('mode', 'reading the global switch');
  const m = await resolveMode({ globalMode: opts['global-mode'], siteMode: cfg.mode, fetchImpl: opts.fetchImpl, now });
  notes.push(...m.notes);
  let mode = m.mode;
  const stage = opts.stage || 'auto';
  const L = ledger(cfg);
  const did = { find: null, build: null, check: null };

  // AI answer misses (v1.14.0): read once from Boss OS, before FIND. Any failed read is
  // "could not tell" for this run (a note and the report's ai_misses.read), never "no misses";
  // the rest of the run goes on as before.
  const today = centralDate(now);
  const frozen = publishedFrozen(cfg);
  let ai = null;
  if (stage !== 'report') {
    progress('ai-misses', 'reading AI answer misses from Boss OS');
    ai = { ...(await readAiMisses(cfg, { fetchImpl: opts.fetchImpl })), skipped: [] };
    const book = aiLedger(L);
    recordRead(book, ai, now);
    if (!ai.ok) notes.push(`not read: AI answer misses (${ai.reason}); could not tell this run`);
    else {
      if (ai.rejected.length) notes.push(`AI misses: ${ai.rejected.length} row(s) rejected, never fetched or edited (${ai.rejected.slice(0, 3).map((r) => r.reason).join('; ')})`);
      // Frozen sites (Horse, Hicks): every miss is recorded, nothing is built or changed for it.
      if (frozen) for (const m of ai.misses) recordAction(book, ai.week, m.id, { action: 'skipped', reason: 'published pages are frozen on this site; the miss is recorded only', ...(m.page_url ? { page_url: m.page_url } : {}), at: today });
    }
    saveAiLedger(L, book);
  }
  // A miss with no page that fits becomes a FIND candidate, once per Boss OS week.
  const noPage = ai?.ok && !frozen ? ai.misses.filter((m) => !m.page_url && !actionFor(aiLedger(L), ai.week, m.id)) : [];

  // FIND weekly (never in off).
  const t = L.read('targets', null);
  // BUILD with no target list (fresh checkout, a replay after main moved) finds first.
  // A new AI miss with no page runs FIND again that day, so it is not left for next week.
  const wantFind = stage === 'find' || (['auto', 'build'].includes(stage) && rulesFor(mode).find === 'weekly' && (!t || (stage === 'auto' && (t.week !== isoWeek(now) || screenRetryDue(t))) || noPage.length > 0));
  if (wantFind && rulesFor(mode).find !== 'never') {
    progress('find', 'start');
    did.find = await find(cfg, { fetchImpl: opts.fetchImpl, now, chat: opts.chat, aiMisses: noPage });
    for (const [k, v] of Object.entries(did.find.sources)) if (String(v).startsWith('not read')) notes.push(`FIND ${k}: ${v}`);
    notes.push(...(did.find.notes || []));
    if (noPage.length) {
      const book = aiLedger(L);
      for (const m of noPage) { const o = did.find.ai_misses.get(m.id); if (o) recordAction(book, ai.week, m.id, { ...o, at: today }); }
      saveAiLedger(L, book);
    }
  } else {
    if (stage === 'find') notes.push(`FIND skipped: mode=${mode}`);
    for (const m of noPage) ai.skipped.push({ id: m.id, reason: `FIND does not run in mode=${mode} at stage ${stage}` });
  }

  // CAP weekly, before BUILD: the per-site cap moves only with Google impressions.
  if ((stage === 'auto' || stage === 'build') && rulesFor(mode).build) {
    progress('cap', 'weekly cap check');
    const cur = currentCap(cfg, L, L.pages());
    const nc = cur.last_eval_week === isoWeek(now) ? { cap: cur, evaluated: false } : nextCap(cfg, cur, await impressionWindows(cfg, { now, fetchImpl: opts.fetchImpl }), now);
    if (nc.evaluated) {
      L.write('cap', nc.cap);
      notes.push(nc.held ? `NAMED NOTE [CAP_HELD_NO_DATA] cap ${nc.reason}` : `cap: ${nc.reason}`);
    } else if (!L.read('cap', null)) L.write('cap', cur);
  }

  // BUILD daily.
  if (stage === 'auto' || stage === 'build') {
    progress('build', 'start');
    did.build = await build(cfg, { mode, rules: rulesFor(mode), now, fetchImpl: opts.fetchImpl, chat: opts.chat, notes });
    if (did.build.mode && did.build.mode !== mode) mode = did.build.mode; // free route rate-limited -> slow for today
  }
  // CHECK + REPAIR (daily; weekly in slow; still runs in off).
  if (stage === 'auto' || stage === 'check') progress('check', 'start');
  if (stage === 'auto' || stage === 'check') did.check = await check(cfg, { rules: rulesFor(mode), mode, now, fetchImpl: opts.fetchImpl, chat: opts.chat, notes, ai: frozen ? null : ai });

  // NO_FREE_MODEL: a run where every free lane was out and nothing was
  // published is a NAMED NOTE (job summary + weekly report), exit 0: the
  // searches stay queued and the next scheduled run retries them. Her rule:
  // "a stop the next scheduled run retries is a note, not a red main". The
  // streak (runs in a row, since when) is kept in runs.json and named in the
  // note so a lasting outage is visible; any run whose lanes answer ends it.
  const lanesOut = Boolean(did.build?.lanes_out && !did.build.published);
  let zeroStreak = null; let zeroStop = null;
  if (did.build) {
    const runsLedger = L.read('runs', { last_check: null, history: [] });
    const streak = noFreeModelStreak(runsLedger.no_free_model, { out: lanesOut, now });
    if (streak) runsLedger.no_free_model = streak; else delete runsLedger.no_free_model;
    // ZERO_PUBLISHED (v1.21.0): BUILD had room and made no page, 2 runs in a row -> a red run
    // (exit 4, after the ledger is committed: the workflow's commit step skips only 1 and 9).
    const zp = zeroPublishedStreak(runsLedger.zero_published, did.build, { now, seed: runsLedger.zero_published ? null : seedFromPages(L.pages(), centralDate(now)) });
    if (zp) runsLedger.zero_published = zp; else delete runsLedger.zero_published;
    zeroStreak = zp || null;
    L.write('runs', runsLedger);
    if (lanesOut) {
      notes.push(`NAMED NOTE [NO_FREE_MODEL] every free model lane is out; 0 of ${did.build.quota} page(s) published, the searches stay queued for the next run (run ${streak.runs} in a row since ${streak.since}) — ${did.build.lanes_out}`);
    }
    zeroStop = zeroPublishedLine(cfg.site, zeroPublishedVerdict(did.build) === 'count' ? zp : null, { lanesOut });
    if (zeroStop) notes.push(zeroStop);
  }
  // LANE_EMPTY (v1.29.0): a lane that answered nothing usable on most of its calls this run is red,
  // however the other lanes did (a silent lane went unseen for weeks, 20 Dec 2026). Counts: free-reader.
  const lanes = laneOutcomes();
  const laneStop = laneEmptyLine(cfg.site, lanes);
  if (laneStop) notes.push(laneStop);
  // Site files this run wrote, rewrote or removed: the caller runs the site's finishing step
  // when this is above 0 or could not be read (pages_written in --github-output).
  const out = path.resolve(root, opts['report-out'] || path.join(cfg.ledger_dir, 'search-loop-week.json'));
  const written = pagesWritten(snapBefore, treeSnapshot(root), [path.resolve(root, cfg.ledger_dir), out, path.join(root, '.search-loop-run.log'), path.join(root, '.search-loop-engine')]);
  if (written.count === null) notes.push(`NAMED NOTE [PAGES_WRITTEN_UNREAD] could not tell which site files this run changed (${written.reason}); the site's finishing step runs anyway`);
  progress('report', 'writing');
  const rules = rulesFor(mode);
  const effectivePace = perDayLimit(cfg, rules);
  const nothing = !did.find && !(did.build?.published) && !(did.build?.attempted) && !(did.build?.redirected) && !(did.build?.held) && !(did.check?.checked) && !(did.check?.measured) && !(did.check?.indexnow) && !did.check?.skipped && !(did.check?.ai_misses?.strengthened);
  const report = buildReport(cfg, { mode, effectivePace, notes, stopped: Boolean(did.build?.stopped), now, check: did.check || {}, ai, zeroPublished: zeroStreak });
  const rp = checkReport(report);
  if (rp.length) throw new NamedStop('REPORT_SHAPE', rp.join('; '), EXIT.PROBLEMS);
  writeJson(out, report);
  const census = `search-loop ${cfg.site}: mode=${mode} find=${did.find ? `${did.find.targets} targets${did.find.priority ? ` (${did.find.priority} priority)` : ''}` : 'skipped'} published=${did.build?.published ?? 0}/${did.build?.quota ?? 0} held_by_cap=${did.build?.held ?? 0} zero_published_runs=${zeroStreak?.runs ?? 0} lanes=${laneCensus(lanes)} redirected=${did.build?.redirected ?? 0} dropped=${did.build?.dropped ?? 0} related_links=${did.build?.related_links ?? 0} checked=${did.check?.checked ?? 0} measured=${did.check?.measured ?? 0} wins=${did.check?.wins ?? 0} strengthened=${did.check?.strengthened ?? 0} undone=${did.check?.undone ?? 0} merged=${did.check?.merged ?? 0} refreshed=${did.check?.refresh?.refreshed ?? 0}/${did.check?.refresh?.due ?? 0} indexnow=${did.check?.indexnow ?? 0} seeds=${typeof report.seeds === 'string' ? 'none' : `${report.seeds.configured}/built:${report.seeds.built.length}/strengthened:${report.seeds.strengthened.length}/answered:${report.seeds.answered_by.length}/refused:${report.seeds.refused.length}/queued:${report.seeds.queued.length}`} pages_written=${written.count ?? 'unknown'} ai_misses=${!ai ? 'skipped' : ai.ok ? `${ai.misses.length}/strengthened:${report.ai_misses.strengthened.length}/new:${report.ai_misses.new_candidates.length}/skipped:${report.ai_misses.skipped.length}/rejected:${report.ai_misses.rejected.length}` : 'could_not_tell'} report=${path.relative(root, out)}`;
  return { report, census, nothing, mode, did, out, root, cfg, written, zeroStop, laneStop, lanes };
}

// The step outputs the caller workflow reads. pages_written (v1.17.2) gates the site's finishing
// step: "unknown" when the run could not tell, which runs it (never a silent skip).
export function githubOutputs(r) {
  return { report: r.out, mode: r.mode, published: r.did.build?.published ?? 0, pages_written: r.written.count ?? 'unknown', pages_dir: path.resolve(r.root, r.cfg.output.dir), ledger_dir: path.resolve(r.root, r.cfg.ledger_dir) };
}

// v1.30.0: a list whose topic check was not read, or one saved before every topic needed it, is found again on the next daily run.
function screenRetryDue(t) { return String(t.sources?.relevance_screen || '').startsWith('not read') || (t.targets || []).some((x) => x.kind === 'new' && !x.screened); }

async function main() {
  const o = args(process.argv.slice(2));
  if (o['self-test']) { const r = await selfTest(); console.log(r); return; }
  const cmd = o._[0] || 'run';
  if (cmd === 'validate-config') {
    // Config only: no network, no model call. The model route is the model plan (boss-os
    // chains.json, read by src/free-reader.mjs at run time), never a site file: a site's
    // old llm.routing_file is ignored and said so.
    const { cfg, problems } = loadConfig(o.config || 'search-loop.config.json', path.resolve(o.root || process.cwd()));
    if (problems.length) throw new NamedStop('CONFIG_INVALID', problems.join('; '), EXIT.PROBLEMS);
    if (cfg?.llm?.routing_file) console.log(`note: llm.routing_file (${cfg.llm.routing_file}) is ignored since v1.18.0: the model plan (boss-os chains.json, kind 4) decides every model; delete the key and the file`);
    console.log('config OK (the model route is the plan, read at run time)');
    return;
  }
  if (cmd === 'draft-slot') {
    // v1.5.0: the material for one calendar slot, as JSON; never published, no ledger.
    const root = path.resolve(o.root || process.cwd());
    const { cfg, problems } = loadConfig(o.config || 'search-loop.config.json', root);
    if (problems.length) throw new NamedStop('CONFIG_INVALID', problems.join('; '), EXIT.PROBLEMS);
    if (!o.slot || !o.out) throw new NamedStop('SLOT_INVALID', 'draft-slot needs --slot <slot.json> and --out <draft.json>', EXIT.PROBLEMS);
    setEngineTier(cfg.tier);
    const r = await draftSlot(cfg, JSON.parse(fs.readFileSync(path.resolve(root, o.slot), 'utf8')));
    writeJson(path.resolve(root, o.out), r);
    if (!r.ok) throw new NamedStop(r.stop, r.reason, r.stop === 'FREE_MODEL_KEY_MISSING' ? EXIT.CREDENTIAL : EXIT.PROBLEMS);
    console.log(`draft-slot: ${r.words} words by ${r.model} in ${r.attempts} attempt(s) -> ${o.out}`);
    return;
  }
  if (cmd !== 'run') throw new NamedStop('UNKNOWN_COMMAND', `"${cmd}" — use run, draft-slot, validate-config or --self-test`, EXIT.PROBLEMS);
  // Hard ceiling: a run that is still going this long after its clock started is
  // stuck somewhere no timeout covers; end it loudly with the stage it is in.
  const hardMin = Number(process.env.SEARCH_LOOP_HARD_MINUTES || 55);
  const r = await run({ ...o, onClockStart: () => setTimeout(() => {
    console.error(`NAMED STOP [RUN_HUNG] still running ${hardMin} min after start; stalled in stage "${runClock.stage}". Nothing from this run is committed; the next run retries.`);
    process.exit(EXIT.INCOMPLETE);
  }, hardMin * 60000).unref() });
  for (const n of r.report.notes) console.log(`note: ${n}`);
  console.log(r.census);
  if (o['github-output'] && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(githubOutputs(r)).map(([k, v]) => `${k}=${v}\n`).join(''));
  const stop = exitFor(r);
  if (stop) throw stop;
}

// The stop a finished run ends with (null = exit 0), most specific first. Pure; main() throws it.
export function exitFor(r) {
  const planNote = r.report.notes.find((n) => /NAMED STOP \[MODEL_PLAN_UNREADABLE\]/.test(n));
  const plan = planNote && !r.did.check?.checked && !r.did.find ? new NamedStop('MODEL_PLAN_UNREADABLE', planNote, EXIT.PROBLEMS) : null;
  const keyNote = r.report.notes.find((n) => /NAMED STOP \[FREE_MODEL_KEY_(MISSING|REFUSED)\]/.test(n));
  const key = keyNote && !r.did.check?.checked && !r.did.find ? new NamedStop('FREE_MODEL_KEY', keyNote, EXIT.CREDENTIAL) : null;
  // ZERO_PUBLISHED yields only to the plan and key stops (their own codes) and comes before
  // NOTHING_DONE (its streak and reasons say more). The line is already in the notes, the week
  // report and the job summary; this makes the run red with exit 4, which the workflow's commit
  // step does not skip, so the ledger lands first.
  if (r.zeroStop && !plan && !key) return Object.assign(new Error(r.zeroStop), { stopCode: 'ZERO_PUBLISHED', code: EXIT.ZERO_PUBLISHED });
  if (r.laneStop && !plan && !key) return Object.assign(new Error(r.laneStop), { stopCode: 'LANE_EMPTY', code: EXIT.LANE_EMPTY });
  if (r.nothing && r.mode !== 'off') return new NamedStop('NOTHING_DONE', 'no search was found, no page built and no page checked this run; the report above says which source was not read', EXIT.NOTHING);
  return plan || key || null;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('search-loop.mjs')) {
  main().catch((e) => { console.error(e.message); process.exit(e.code && Number.isInteger(e.code) ? e.code : 1); });
}
