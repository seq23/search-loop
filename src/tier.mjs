// Site tier (v1.25.0, her words 19 Dec 2026: "i think my friends' sites should get less
// priorith of my free ai quota"). Her own selling sites are tier "own"; her friends' and
// clients' sites are tier "friend" and only use what her own sites leave.
//
// Why a rule table and not a live "do own sites still have work?" check: every site runs in its
// own GitHub Actions run in its own repo, so a friend run cannot see another repo's queue.
// A check it cannot make would have to guess; the table needs no other site's state:
//   - Gemini (the one scarce shared lane): friend sites never use it.
//   - Workers AI on the main account: friend stops at 6,000 of the day's neurons (own: 9,000)
//     and may spend at most 1,500 neurons in one run.
//   - Timing: friend runs wait 40-79 minutes after the cron (own: 0-39), so own sites go first.
//   - Pace: a friend site with no `mode` of its own runs `slow` (3 pages a day).
// A missing tier is "own" (nothing changes for a site that never set it). A tier value that is
// present but not one of the two is a config error, and in the reader it is treated as friend:
// an unreadable tier never takes quota from own sites.
export const TIERS = ['own', 'friend'];
export const TIER_RULES = {
  own: { gemini: true, workersCeiling: 9000, workersRunShare: null, staggerBase: 0, defaultMode: 'normal' },
  friend: { gemini: false, workersCeiling: 6000, workersRunShare: 1500, staggerBase: 40, defaultMode: 'slow' },
};
/** undefined / null -> own; "own" -> own; anything else (friend or unreadable) -> friend rules. */
export function tierRules(tier) {
  if (tier === undefined || tier === null) return TIER_RULES.own;
  return tier === 'own' ? TIER_RULES.own : TIER_RULES.friend;
}
export const tierName = (tier) => (tierRules(tier) === TIER_RULES.own ? 'own' : 'friend');
