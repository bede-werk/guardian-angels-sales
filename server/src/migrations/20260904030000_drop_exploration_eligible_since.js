// Drops places.exploration_eligible_since - the EXPLORATION tier's
// starvation-guard clock, retired with the tier itself (rotation-spec.md
// §3.3). Nothing reads or writes it any more: the rotation has no tier for
// "not pre-qualified yet", so there is nothing for a place to wait in and
// nothing to age it out of.
//
// A REAL dropColumn on SQLite, which rebuilds the table and re-checks every
// foreign key pointing at it - the hazard that nulled 75 referrals once (see
// migration 20260825000000 and the SQLite dropColumn note in the project
// memory). transaction:false plus the PRAGMA guard is the fix, exactly as
// that migration does it.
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
  if (!(await knex.schema.hasColumn('places', 'exploration_eligible_since'))) return;
  await withoutForeignKeys(knex, async () => {
    await knex.schema.alterTable('places', (t) => {
      t.dropColumn('exploration_eligible_since');
    });
  });
  console.log('[20260904030000] dropped places.exploration_eligible_since (EXPLORATION tier is gone).');
};

// The column's values cannot be reconstructed - they were stamped at
// observation-write time from a threshold as it stood that day. Down restores
// the column so the schema matches, empty.
exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('places', 'exploration_eligible_since')) return;
  await knex.schema.alterTable('places', (t) => {
    t.date('exploration_eligible_since');
  });
};
