// GOOGLE BRAKE (v1.30.0, her ask 28 Dec 2026: fix the page writer). The cap (cap.mjs) moves with the
// whole site's impressions, so a site could keep getting pages Google never listed (Porch & Party: 46
// pages, none listed). This looks at the engine's own pages: live, at least 14 days old, asked of
// Google in the last 21 days. It only ever lowers the pace and never raises a site's mode.
import { daysBetween } from './util.mjs';
export const BRAKE = { min_pages: 10, min_age_days: 14, fresh_days: 21, slow_under: 0.5, stop_under: 0.25 };

export function googleBrake(book, today, c = BRAKE) {
  const judged = (book?.pages || []).filter((p) => p.status === 'live' && p.published_at && daysBetween(p.published_at, today) >= c.min_age_days && p.inspected_at && daysBetween(p.inspected_at, today) <= c.fresh_days);
  const listed = judged.filter((p) => p.indexed).length;
  const out = { judged: judged.length, listed };
  if (judged.length < c.min_pages) return { ...out, state: 'none', left: Infinity, reason: `${judged.length} page(s) old enough and read, under ${c.min_pages}: too few to judge` };
  const share = listed / judged.length;
  if (share < c.stop_under) return { ...out, state: 'stop', left: 0, reason: `Google lists ${listed} of ${judged.length} of this site's written pages; no new page until at least a quarter are listed` };
  if (share >= c.slow_under) return { ...out, state: 'none', left: Infinity, reason: `Google lists ${listed} of ${judged.length}` };
  const week = (book.pages || []).filter((p) => { const at = p.published_at || p.queued_at; const n = at ? daysBetween(at, today) : -1; return n >= 0 && n < 7; }).length;
  return { ...out, state: 'slow', left: Math.max(0, 1 - week), reason: `Google lists ${listed} of ${judged.length} of this site's written pages; 1 new page a week until half are listed` };
}
