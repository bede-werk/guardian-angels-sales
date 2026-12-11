// places.is_key_account -> places.is_all_star (focus-lists-spec.md §3.5,
// migration F).
//
// The flag changes meaning, not just name. As a Key account it lifted a place
// one capacity row in the ranker; as an All-star it is display only - "one of
// our prized places", set by hand, read by nothing in the ranker. The work it
// used to do (saying "these are the places we are betting on") moves to
// per-rep focus lists. This migration only renames; the next one
// (20261210010000) clears every row, because the 22 flagged under the old
// meaning are not a list of prized places.
//
// Same shape as 20260904020000, which went the other way: RENAME COLUMN is
// native in SQLite (>= 3.25) and Postgres, so this does NOT rebuild the table
// and is not exposed to the dropColumn FK hazard. transaction:false + the
// PRAGMA guard are kept anyway for uniformity with the other place-column
// migrations.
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
  if (await knex.schema.hasColumn('places', 'is_all_star')) return;
  await withoutForeignKeys(knex, async () => {
    await knex.schema.alterTable('places', (t) => {
      t.renameColumn('is_key_account', 'is_all_star');
    });
  });
  const n = await knex('places').where({ is_all_star: true }).count({ n: '*' }).first();
  console.log(`[20261210000000] is_key_account -> is_all_star; ${n.n} place(s) carry the flag (cleared by the next migration).`);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('places', 'is_all_star'))) return;
  await withoutForeignKeys(knex, async () => {
    await knex.schema.alterTable('places', (t) => {
      t.renameColumn('is_all_star', 'is_key_account');
    });
  });
};
