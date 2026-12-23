// Per-site config: search-loop.config.json in the site repo. One definition of
// what a valid config is; validators/validate.mjs and the CLI both call it.
import fs from 'node:fs';
import { checkSeeds } from './seeds.mjs';
import { checkProduct } from './product.mjs';
import path from 'node:path';
import { TIERS, tierRules } from './tier.mjs';
import { missingStrings, primaryLang } from './language.mjs';
import { CAP_DEFAULTS, DISTINCT_DEFAULTS, COMPETE_DEFAULTS } from './defaults.mjs';

export const CONFIG_SCHEMA = 'search-loop-config-v1';
export const HEALTH_GATES = ['none', 'health', 'dental'];
export const PAGE_FORMATS = ['dir-index', 'html-file'];

export const DEFAULTS = {
  mode: 'normal',
  tier: 'own',
  cap: CAP_DEFAULTS,
  distinct: DISTINCT_DEFAULTS,
  menu_pages_need_approval: false,
  published_pages_frozen: false,
  approval: { new_pages: false, pending_dir: null, approvals_file: null },
  health_gate: 'none',
  protected_paths: [],
  shares_audience_with: [],
  local: null,
  ledger_dir: 'data/search-loop',
  llm: { routing_file: null },
  analytics: { ai_referrals: 'none', ai_bot_hits: 'none' },
  conversions: { source: 'none' },
  related: { max_pages_per_new_page: 2, scan_dirs: ['.'], skip_dirs: [] },
  competition: COMPETE_DEFAULTS,
  find: { gsc_position_min: 8, gsc_position_max: 30, max_autocomplete_calls: 80, max_targets: 200 },
};

function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) && base[k] !== null ? merge(base[k], v) : v;
  }
  return out;
}

export function checkConfig(c) {
  const p = [];
  const need = (cond, msg) => { if (!cond) p.push(msg); };
  if (!c || typeof c !== 'object') return ['config is not an object'];
  need(c.schema === CONFIG_SCHEMA, `schema must be "${CONFIG_SCHEMA}"`);
  need(typeof c.site === 'string' && c.site.length > 2, 'site (a short id, e.g. the host) is required');
  need(/^https:\/\/[^/]+$/.test(c.base_url || ''), 'base_url must be https://host with no trailing slash');
  need(typeof c.site_name === 'string' && c.site_name.length > 1, 'site_name (the brand every title names) is required');
  need(c.site_words === undefined || (typeof c.site_words === 'string' && c.site_words.trim().length > 1), 'site_words, when given, is the brand part of site_name as a string');
  need(typeof c.audience === 'string' && c.audience.length > 5, 'audience is required');
  need(typeof c.voice === 'string' && c.voice.length > 5, 'voice is required');
  need(Array.isArray(c.topics) && c.topics.length > 0, 'topics: at least one topic seed');
  need(c.find?.priority_topics === undefined || (Number.isInteger(c.find.priority_topics) && c.find.priority_topics >= 0 && c.find.priority_topics <= (c.topics?.length || 0)), 'find.priority_topics: a whole number from 0 to the number of topics (how many of the first topics are the site\'s priority searches)');
  need(c.action && typeof c.action.label === 'string' && typeof c.action.url === 'string', 'action.label and action.url (the site\'s one action) are required');
  need(Array.isArray(c.allowed_link_targets) && c.allowed_link_targets.length > 0, 'allowed_link_targets: at least one origin');
  need(['normal', 'slow', 'off'].includes(c.mode ?? 'normal'), 'mode must be normal | slow | off');
  need(c.tier === undefined || TIERS.includes(c.tier), `tier must be ${TIERS.join(' | ')} (a missing tier is own)`);
  need(HEALTH_GATES.includes(c.health_gate ?? 'none'), `health_gate must be ${HEALTH_GATES.join(' | ')}`);
  need(c.gate?.banned_patterns === undefined || (Array.isArray(c.gate.banned_patterns) && c.gate.banned_patterns.every((x) => { try { new RegExp(x, 'i'); return typeof x === 'string'; } catch { return false; } })), 'gate.banned_patterns: a list of valid regular-expression strings');
  need(c.gate?.own_prices === undefined || (Array.isArray(c.gate.own_prices) && c.gate.own_prices.every((x) => typeof x === 'string' && x.trim().length >= 3)), 'gate.own_prices: a list of the site\'s own offer text, written exactly as on the page (e.g. "DIY Credit Letter Kit ($19 once)")');
  need(typeof (c.menu_pages_need_approval ?? false) === 'boolean', 'menu_pages_need_approval must be true or false');
  need(Array.isArray(c.protected_paths ?? []), 'protected_paths must be a list');
  need(c.author === undefined || (c.author && typeof c.author.name === 'string' && c.author.name.trim()), 'author: { name, url? } (a real person shown as the byline)');
  need(c.distinct?.near_dup === undefined || (typeof c.distinct.near_dup === 'number' && c.distinct.near_dup > 0 && c.distinct.near_dup <= 0.35), 'distinct.near_dup: above 0, at most 0.35 (stricter than the default only)');
  need(c.local?.substance === undefined || typeof c.local.substance === 'string', 'local.substance: what every local page must carry');
  need(c.reserved_titles === undefined || typeof c.reserved_titles === 'string', 'reserved_titles: a path to a JSON list of [{ route, title }]');
  need(typeof (c.published_pages_frozen ?? false) === 'boolean', 'published_pages_frozen must be true or false');
  const ap = c.approval || {};
  need(typeof (ap.new_pages ?? false) === 'boolean', 'approval.new_pages must be true or false');
  for (const k of ['pending_dir', 'approvals_file']) need(ap[k] == null || (typeof ap[k] === 'string' && ap[k] && !ap[k].startsWith('/') && !ap[k].includes('..')), `approval.${k}: a relative path inside the repo`);
  const o = c.output || {};
  need(typeof o.dir === 'string' && o.dir && !o.dir.startsWith('/') && !o.dir.includes('..'), 'output.dir: a relative directory for new pages');
  need(PAGE_FORMATS.includes(o.format), `output.format must be ${PAGE_FORMATS.join(' | ')}`);
  need(typeof o.url_prefix === 'string' && o.url_prefix.startsWith('/') && o.url_prefix.endsWith('/'), 'output.url_prefix like "/questions/"');
  // `pace` (the old fixed 10/day +5/week) is retired in v1.3.0; an old key is ignored.
  const cap = { ...CAP_DEFAULTS, ...(c.cap || {}) };
  need(cap.max_live_pages === null || (Number.isInteger(cap.max_live_pages) && cap.max_live_pages >= 1), 'cap.max_live_pages: null (start from the site\'s distinct live pages) or a whole number >= 1');
  need(Number.isInteger(cap.max_per_day) && cap.max_per_day >= 1 && cap.max_per_day <= 30, 'cap.max_per_day: 1-30 (a run guard for the shared free lanes)');
  need(typeof cap.grow_share === 'number' && cap.grow_share > 0 && cap.grow_share <= 0.5, 'cap.grow_share: above 0, at most 0.5');
  need(Number.isInteger(cap.min_pages) && cap.min_pages >= 0 && Number.isInteger(cap.start_pages) && cap.start_pages >= cap.min_pages, 'cap: 0 <= min_pages <= start_pages, whole numbers');
  const dist = { ...DISTINCT_DEFAULTS, ...(c.distinct || {}) };
  need([dist.jaccard, dist.same_answer].every((x) => typeof x === 'number' && x > 0 && x <= 1), 'distinct.jaccard and distinct.same_answer: above 0, at most 1');
  need(Number.isInteger(dist.containment_min_words) && dist.containment_min_words >= 2, 'distinct.containment_min_words: a whole number >= 2');
  need(dist.sitemap_files === null || Array.isArray(dist.sitemap_files), 'distinct.sitemap_files: null (every sitemap*.xml at the root) or a list of files');
  if (c.action?.url && c.allowed_link_targets) {
    const abs = c.action.url.startsWith('/') ? (c.base_url || '') + c.action.url : c.action.url;
    need(c.allowed_link_targets.some((t) => abs.startsWith(t)), 'action.url must sit under one of allowed_link_targets');
  }
  // v1.28.0: every other language the site publishes in carries its own button, links and chrome.
  need(c.language === undefined || primaryLang(c.language), `language: a language code such as "en" or "es", not "${c.language}"`);
  need(c.languages === undefined || (c.languages && typeof c.languages === 'object' && !Array.isArray(c.languages)), 'languages: { "es": { action: { label, url }, home_url, section_url, ... } }');
  for (const [code, own] of Object.entries(c.languages || {})) {
    need(/^[a-z]{2,3}$/.test(code) && primaryLang(code) === code, `languages.${code}: a lowercase language code in its short form (en, es; not eng, spa)`);
    const missing = missingStrings(c, code);
    need(missing.length === 0, `languages.${code}: missing ${missing.join(', ')}`);
    const url = own?.action?.url;
    if (url && c.allowed_link_targets) need(c.allowed_link_targets.some((t) => (url.startsWith('/') ? (c.base_url || '') + url : url).startsWith(t)), `languages.${code}.action.url must sit under one of allowed_link_targets`);
  }
  for (const s of c.shares_audience_with || []) need(s && (s.ledger_url || s.ledger_path), 'shares_audience_with entries need ledger_url or ledger_path');
  if (c.local) need(typeof c.local.city === 'string', 'local.city is required when local is set');
  if (c.indexnow) need(typeof c.indexnow.key === 'string' && c.indexnow.key.length >= 8, 'indexnow.key must be the key in the site\'s key file');
  const comp = c.competition || {};
  const lanes = { ...COMPETE_DEFAULTS.lanes, ...(comp.lanes || {}) };
  need(Number.isInteger(lanes.can_be_one) && Number.isInteger(lanes.striking) && lanes.can_be_one >= 0 && lanes.striking >= 0 && lanes.can_be_one + lanes.striking > 0, 'competition.lanes: { can_be_one, striking } whole numbers >= 0, not both 0 (default 2 and 1)');
  const t10 = { ...COMPETE_DEFAULTS.top10, ...(comp.top10 || {}) };
  need(['brave', 'none'].includes(t10.provider), 'competition.top10.provider must be brave | none');
  need(Number.isInteger(t10.daily_budget) && t10.daily_budget >= 0 && Number.isInteger(t10.monthly_budget) && t10.monthly_budget >= 0, 'competition.top10.daily_budget / monthly_budget: whole numbers >= 0 (a site can lower its share, never raise it past the fleet ceiling)');
  // v1.17.0: hand-given searches and the product's own facts.
  p.push(...checkSeeds(c), ...checkProduct(c));
  // v1.24.0: reference pages known to pass the source check for this site's topics (any publisher).
  if (c.sources !== undefined) {
    const urls = Array.isArray(c.sources) ? c.sources.map((s) => s?.url) : [];
    need(Array.isArray(c.sources) && c.sources.length >= 2 && c.sources.length <= 30 && c.sources.every((s) => s && typeof s.url === 'string' && /^https:\/\/[^\s/]+\.[^\s/]+\/\S*$/.test(s.url) && typeof s.name === 'string' && s.name.trim()) && new Set(urls).size === urls.length,
      'sources: 2-30 {"url", "name"}, each a distinct https page (a fact needs 2 distinct sources)');
  }
  const lowered = [...(c.protected_paths || [])].map(String);
  if (o.dir) need(!lowered.some((pp) => pp === o.dir || o.dir.startsWith(pp + '/')), 'output.dir sits inside a protected path');
  return p;
}

export function loadConfig(file, root = process.cwd()) {
  const full = path.resolve(root, file);
  if (!fs.existsSync(full)) return { problems: [`config not found: ${file}`] };
  let raw;
  try { raw = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (e) { return { problems: [`config is not valid JSON: ${e.message}`] }; }
  const problems = checkConfig(raw);
  const cfg = merge(DEFAULTS, raw);
  cfg.cap = { ...CAP_DEFAULTS, ...(raw.cap || {}) };
  cfg.distinct = { ...DISTINCT_DEFAULTS, ...(raw.distinct || {}) };
  // A friend-tier site with no `mode` of its own runs slow (the tier's default pace).
  if (raw.mode === undefined && TIERS.includes(raw.tier)) cfg.mode = tierRules(raw.tier).defaultMode;
  cfg.root = root;
  cfg.ledger_dir = raw.ledger_dir || DEFAULTS.ledger_dir;
  return { cfg, problems };
}

// Approval mode (owner ruling, 3 Nov 2026, Horse: "horse owners want to approve
// everything that goes live"). With approval.new_pages true, BUILD writes each
// new page into pending_dir (the owners' queue) and never into the site; a page
// goes live only once its slug is listed under "approved" in approvals_file.
export function approvalOf(cfg) {
  if (cfg?.approval?.new_pages !== true) return null;
  const led = String(cfg.ledger_dir || DEFAULTS.ledger_dir).replace(/\/+$/, '');
  return { pending_dir: cfg.approval.pending_dir || `${led}/pending`, approvals_file: cfg.approval.approvals_file || `${led}/approvals.json` };
}

// Sites whose already-published pages the engine never modifies, redirects,
// merges, unpublishes or undoes (her ruling, 3 Nov 2026: Horse and Hicks).
// Keyed by host so no caller repo changes; a site may also set
// published_pages_frozen: true in its own config. The list always wins.
export const FROZEN_SITES = ['horselegalguide.com', 'hicksconsulting.org'];
export function publishedFrozen(cfg) {
  if (cfg?.published_pages_frozen === true) return true;
  let host = '';
  try { host = new URL(cfg?.base_url || '').host.replace(/^www\./, ''); } catch { /* no base_url */ }
  return FROZEN_SITES.includes(host) || FROZEN_SITES.includes(String(cfg?.site || '').replace(/^www\./, ''));
}

export function isProtected(cfg, rel) {
  const r = String(rel).replace(/^\/+/, '');
  return (cfg.protected_paths || []).some((p) => {
    const pp = String(p).replace(/^\/+/, '');
    return r === pp || r.startsWith(pp.endsWith('/') ? pp : pp + '/');
  });
}
