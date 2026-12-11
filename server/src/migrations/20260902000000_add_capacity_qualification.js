// Splits "does this place refer to homecare at all?" out of "how many does it
// send per month?" - two questions that shared one integer scale until now,
// and could not both be answered on it.
//
// WHY THIS EXISTS
//
// capacity is a RATE (see services/capacity.js's header). The old scale ran
// 0..n referrals/month with `low` as its bottom bucket, so a place that never
// refers to homecare and a place that refers a few times a YEAR both answered
// the same question with the same number: 0. `monthly_referrals` is an
// integer column and the pre-qual form rounds to one (VisitLogModal.jsx), so
// 0.33/month has nowhere else to go.
//
// That collapse mattered once Bede's 2026-09-02 rework made the bottom of the
// scale meaningful in two different directions at once:
//
//   4+/month  -> high    target hard
//   1-3/month -> medium  visit, do not over-invest
//   <1/month  -> low     refers genuinely, just rarely - elder law, churches,
//                        funeral homes. THESE ARE THE "10-15 others."
//   never     -> not qualified, out of the route planner entirely
//
// Reading `never` off a 0 would have disqualified the entire <1/month tier -
// precisely the places the narrowing strategy means to KEEP. So the
// qualification answer gets its own field and the rate keeps its own meaning.
//
// TWO COLUMNS, MIRRORING capacity.js's EXISTING RESOLUTION LADDER
//
// The rate already exists on both sides of that ladder: `capacity_seed` on
// places is the rep's own estimate, `capacity_observations.monthly_referrals`
// is what a place actually told us, and declared supersedes seed outright.
// Qualification is the same shape and gets the same treatment:
//
//   capacity_observations.refers_to_homecare - somebody asked, they answered
//   places.refers_to_homecare                - the rep's own "never" rating
//
// NULL on both means "nobody has said either way," and null must resolve to
// ELIGIBLE. An unasked place has to stay in the planner or the exploration
// tier - the entire mechanism for learning what a place actually sends -
// would never surface it to be asked in the first place.
//
// THE ASYMMETRY BETWEEN THE TWO
//
// A DECLARED answer ages: confidence goes stale after CAPACITY_STALE_DAYS
// (365), which drops the place back into the exploration tier to be re-asked.
// That is Bede's annual re-qualification, and it falls out of the existing
// staleness clock with no new mechanism.
//
// A SEEDED "never" has no such clock - nothing was observed, so there is no
// observation to age. That is a deliberate accepted risk, not an oversight:
// the point of a rated `never` is to drop 77 churches out of the rotation
// without visiting all 77 to confirm what you already believe. The mitigation
// is visibility, not expiry - a rated-never place keeps `confidence:
// 'unknown'`, so it stays in the "needs pre-qualification" queue and remains
// answerable forever rather than silently vanishing from the book.
// ---------------------------------------------------------------------------
// `up` needs no foreign-key guard: SQLite's ALTER TABLE ... ADD COLUMN is
// native and does not rebuild the table. `down` is a different story - see
// 20260828020000's header. dropColumn IS emulated by a rebuild, and a rebuild
// of `places` fires every ON DELETE CASCADE pointing at it, which would wipe
// place_distance (the entire cached OSRM matrix), capacity_observations,
// backfill_queue and schedule_draft_stops. transaction:false is what makes
// the pragma possible at all - it is a no-op inside a transaction, and Knex
// wraps migrations in one by default. The two go together or neither works.
exports.config = { transaction: false };

async function withoutForeignKeys(knex, fn) {
  const isSqlite = String(knex.client.config.client).includes('sqlite');
  if (!isSqlite) return fn();
  await knex.raw('PRAGMA foreign_keys = OFF');
  try {
    return await fn();
  } finally {
    await knex.raw('PRAGMA foreign_keys = ON');
  }
}

exports.up = async function up(knex) {
  // Guarded so up() is idempotent: transaction:false means a failure between
  // the two adds leaves the migration half-applied and unrecorded in
  // knex_migrations, and the retry would otherwise re-add a column that
  // already exists and wedge every later migration.
  if (!(await knex.schema.hasColumn('capacity_observations', 'refers_to_homecare'))) {
    await knex.schema.alterTable('capacity_observations', (t) => {
      // Nullable on purpose, and NOT backfilled: an observation recorded
      // before this question existed genuinely did not record an answer to
      // it, and `false` would be an invention. (Moot in practice - this table
      // has 0 rows on 2026-09-02, since no visit has ever been logged - but
      // the column's meaning has to be right for every row written after.)
      t.boolean('refers_to_homecare');
    });
  }

  if (!(await knex.schema.hasColumn('places', 'refers_to_homecare'))) {
    await knex.schema.alterTable('places', (t) => {
      // Nullable, no default. `false` here is the `never` rating; null is
      // "unrated on this question," which is every place today - nothing is
      // backfilled, because Bede has not rated anything `never` yet and the
      // category keyword table must not get to disqualify anyone on its own.
      t.boolean('refers_to_homecare');
    });
  }
};

exports.down = async function down(knex) {
  await withoutForeignKeys(knex, async () => {
    if (await knex.schema.hasColumn('capacity_observations', 'refers_to_homecare')) {
      await knex.schema.alterTable('capacity_observations', (t) => {
        t.dropColumn('refers_to_homecare');
      });
    }
    if (await knex.schema.hasColumn('places', 'refers_to_homecare')) {
      await knex.schema.alterTable('places', (t) => {
        t.dropColumn('refers_to_homecare');
      });
    }
  });
};
