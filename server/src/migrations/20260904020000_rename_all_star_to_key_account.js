// places.is_all_star -> places.is_key_account (rotation-spec.md §3.6).
//
// Same flag, same mechanism (one capacity row up in the ranker), new name and
// a much smaller target: KEY_ACCOUNT_TARGET is 6, where ALL_STAR_TARGET was
// 25. "All-star" had drifted toward "a place that is doing well"; "Key
// account" says what it is for - the handful of places we have decided to
// invest in regardless of what the numbers say yet. The data is untouched:
// Bede prunes the 22 currently flagged by hand.
//
// RENAME COLUMN is native in SQLite (>= 3.25) and Postgres, so this does NOT
// rebuild the table and is not exposed to the dropColumn FK hazard the next
// migration has to guard against. transaction:false + the PRAGMA guard are
// kept anyway for uniformity with the other place-column migrations.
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
  if (await knex.schema.hasColumn('places', 'is_key_account')) return;
  await withoutForeignKeys(knex, async () => {
    await knex.schema.alterTable('places', (t) => {
      t.renameColumn('is_all_star', 'is_key_account');
    });
  });
  const n = await knex('places').where({ is_key_account: true }).count({ n: '*' }).first();
  console.log(`[20260904020000] is_all_star -> is_key_account; ${n.n} place(s) carry the flag (target is now 6).`);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('places', 'is_key_account'))) return;
  await withoutForeignKeys(knex, async () => {
    await knex.schema.alterTable('places', (t) => {
      t.renameColumn('is_key_account', 'is_all_star');
    });
  });
};
