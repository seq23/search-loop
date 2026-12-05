// A synthetic plan in the shape of boss-os chains.json (model ids are made up on purpose).
const lanes = {
  claude_seat: { where: 'anywhere', pay: 'plan' }, agy_gemini: { where: 'mac', pay: 'plan' }, codex_seat: { where: 'mac', pay: 'plan' },
  gemini_free: { where: 'anywhere', pay: 'free' }, workers_ai_cf2: { where: 'anywhere', pay: 'free' }, workers_ai_main: { where: 'anywhere', pay: 'overage' },
  openrouter_free: { where: 'anywhere', pay: 'free' }, claude_api: { where: 'anywhere', pay: 'capped' },
};
export const S = (lane, model) => (model ? { lane, model } : { lane });
export const PLAN = () => ({
  version: 1, cooldownMinutes: 10, lanes: structuredClone(lanes),
  models: { gemini_free: ['gem-a'], openrouter_free: ['or/a:free', 'or/b:free'], workers_ai: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
  geminiKeyPool: ['GEMINI_API_KEY', 'AP_GEMINI_API_KEY'],
  kinds: {
    2: { name: 'hard_internal', order: [S('codex_seat'), S('claude_api', 'sonnet')] },
    3: { name: 'reading', order: [S('gemini_free'), S('workers_ai_cf2'), S('workers_ai_main'), S('openrouter_free'), S('agy_gemini', 'hydrogen'), S('claude_seat', 'haiku'), S('claude_api', 'haiku')] },
    4: { name: 'public_bulk', order: [S('gemini_free'), S('openrouter_free'), S('agy_gemini', 'carbon'), S('claude_seat', 'sonnet'), S('claude_api', 'sonnet')] },
    wpos_lp: { name: 'wpos_real_lp_data', order: [S('claude_seat', 'opus'), { lane: 'gemini_free', maskedOnly: true }] },
  },
});
