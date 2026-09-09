// places.is_internal - "this is our own office" (rotation-spec.md §3.8).
//
// An internal place is never proposed by the route planner and never feeds
// any score: not Top Referrers, not the measured capacity floor, not the
// payer-mix bump. Its referrals stay on the books (they are real business,
// logged against the staff member who took the call) and the dashboard
// reads them as call-ins rather than partner referrals. This replaces the
// belt-and-braces do_not_visit mark Guardian Angels carried, which kept it
// out of the planner but not out of the scoring - the 2026-09-03 measured
// floor fix made it read as Medium capacity off its own call-ins, which is
// the leak this flag closes.
//
// Seeds exactly the one row named 'Guardian Angels'. Guarded by a row count:
// if the name matches zero or several rows the migration throws rather than
// guess, because the flag silently excludes a place from everything.
exports.up = async function up(knex) {
  await knex.schema.alterTable('places', (t) => {
    t.boolean('is_internal').notNullable().defaultTo(false);
  });

  const matches = await knex('places').where({ name: 'Guardian Angels' }).select('id');
  if (matches.length > 1) {
    throw new Error(`[20260904000000] expected at most one place named 'Guardian Angels', found ${matches.length} - flag is_internal by hand`);
  }
  if (matches.length === 1) {
    await knex('places').where({ id: matches[0].id }).update({ is_internal: true });
    console.log(`[20260904000000] flagged place ${matches[0].id} (Guardian Angels) as internal.`);
  } else {
    console.log('[20260904000000] no place named Guardian Angels on this database - nothing flagged.');
  }
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('places', (t) => {
    t.dropColumn('is_internal');
  });
};
