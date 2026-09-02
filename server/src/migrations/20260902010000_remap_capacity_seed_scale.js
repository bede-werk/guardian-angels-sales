// Re-spaces `places.capacity_seed` onto the 2026-09-02 capacity scale.
//
// WHY THIS IS REQUIRED AND NOT COSMETIC
//
// The rating screen reverse-maps a stored seed back to a rating name by exact
// equality (api.js's capacityRatingKey: `CAPACITY_RATING_KEYS.find((k) =>
// seedValues[k] === seed)`), and renders "needs re-rating" when nothing
// matches. Move CAPACITY_SEED_VALUES without moving the stored numbers and
// all 268 places strand at once - every rating Bede has ever entered reads as
// missing.
//
// WHAT CHANGED, AND WHY THE NUMBERS MOVED AT ALL
//
// The old scale ran to 15/month with `high` starting at 11. Nothing in
// homecare at this agency's size ever reaches 11 referrals/month, so the top
// cadence row was unreachable by construction - Bede's own read on
// 2026-09-01: "I largely overestimated the amount of referrals that would put
// a place into the high category." The new thresholds are high 4+, medium
// 1-3, low <1 (see config/scheduling.js).
//
// Moving the thresholds ALONE would have been a disaster, and this is the
// whole reason this migration exists. Measured against the live book:
//
//   thresholds moved, seeds untouched  ->  high 118  medium 150  low   0
//
// because the old `steady` (7/month, 72 places) sails past a 4/month bar. 118
// "target hard" places is the opposite of narrowing. Remapping by rating
// MEANING rather than by number is what keeps the book honest.
//
// THE MAPPING (Bede's call, 2026-09-02, against three costed options)
//
//   old major      15 -> 5   high     22 places   "one of my biggest sources"
//   old strong     13 -> 2   medium   25 places   -> new `average`
//   old steady      7 -> 0   low      72 places   -> new `occasional`
//   old occasional  1 -> 0   low     149 places   -> new `occasional`
//
//   resulting book:  high 21   medium 26   low 221
//
// (21, not 22: one place carries a capacity_override_level that wins outright
// over any computed level - see capacity.js's computeCapacityPure.)
//
// He chose the most conservative of the three options on offer. The looser
// ones kept 119 places in high+medium, which is more than anyone can rotate;
// this leaves 47, which is roughly the size of a pool you can pick a ~10-place
// primary and ~15-place secondary rotation from. The cost, stated plainly: 72
// places drop from a 21-30 day cadence to 60-90 days. That is the intended
// effect, not a side effect.
//
// NOTE the collapse: old `steady` and old `occasional` both land on 0. Four
// rating choices become three rate values plus a qualification flag (see
// 20260902000000), so a 4->3 squeeze somewhere was unavoidable, and Bede put
// it at the bottom where it costs least.
//
// WHY capacity_seeded_at IS NOT TOUCHED
//
// That column means "a human has actually looked at this place and rated it,"
// and drives the rating screen's unrated filter. A units change is not a
// re-rating - nobody looked at anything. Stamping it here would silently
// empty the review queue of exactly the places that most need a second look.

// old value -> new value. Anything not in this map is left alone deliberately:
// it means someone set a seed the four rating choices never produced, and the
// honest outcome is that it reads as "needs re-rating" rather than being
// guessed at here.
const REMAP = [
  [15, 5],
  [13, 2],
  [7, 0],
  [1, 0],
];

exports.up = async function up(knex) {
  // Descending by old value so the rewrites can never collide: every target
  // is strictly smaller than its source, so a row written by an earlier step
  // is never re-matched by a later one. (15->5 then 13->2 then 7->0 then
  // 1->0; nothing rewritten to 5, 2 or 0 is ever a later step's source.)
  for (const [from, to] of REMAP) {
    await knex('places').where({ capacity_seed: from }).update({ capacity_seed: to });
  }
};

// LOSSY BY CONSTRUCTION - 7 and 1 both became 0, so nothing here can tell
// them apart on the way back. 0 restores to 1 (`occasional`), which was 149 of
// those 221 rows; the 72 that were `steady` come back understated. Documented
// rather than fixed: the alternative is a shadow column carrying the old value
// forever to serve a rollback nobody expects to run.
exports.down = async function down(knex) {
  for (const [from, to] of [[0, 1], [2, 13], [5, 15]]) {
    await knex('places').where({ capacity_seed: from }).update({ capacity_seed: to });
  }
};
