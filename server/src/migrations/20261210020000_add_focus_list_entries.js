// focus_list_entries (focus-lists-spec.md §4, migration E).
//
// A rep's focus list is the set of places they are betting on right now. Each
// row is one stint of one place on one rep's list. History, not a single
// column on places, per this project's detach-not-delete rule: taking a place
// off a list CLOSES its entry (removed_at / removed_by), it never deletes it.
// That keeps "what was on Nikki's list in March, and what came off" answerable,
// which is the whole point while the team narrows ~10 candidates to the 5-6
// real referral partners.
//
// At most one ACTIVE entry per place (one rep owns it at a time), enforced by
// the partial unique index below, not just by services/focusLists.js's
// pre-check: two reps adding the same place at once both pass the pre-check,
// and the index is what makes the second insert fail (mapped to the same 409).
// Plain SQL partial index, same as visits_place_date_planned_unique; works on
// SQLite and Postgres alike. NULL place_ids (detached history, see below)
// never collide in a unique index on either engine.
//
// DELIBERATE DEVIATION FROM THE SPEC (Bede, 2026-12-10): §4 said place_id is
// NOT NULL / ON DELETE RESTRICT on the premise that places are never deleted.
// They are - DELETE /api/places/:id removes the row and detaches its people
// and visits (ON DELETE SET NULL, visits keep a place_name snapshot). RESTRICT
// would have made deleting any place that had ever been on a list a 500. So
// entries detach the same way visits do: place_id is nullable, ON DELETE SET
// NULL, and place_name snapshots the name so a detached entry still reads. The
// delete route refreshes that snapshot and closes any active entry in the
// same transaction as the delete.
//
// A new table only - no rebuild of an existing table, so none of the
// dropColumn FK hazard applies and the default migration transaction is fine.

exports.up = async function up(knex) {
  await knex.schema.createTable('focus_list_entries', (t) => {
    t.increments('id').primary();
    t.integer('place_id').nullable().references('id').inTable('places').onDelete('SET NULL');
    t.string('place_name').notNullable();
    t.integer('user_id').notNullable().references('id').inTable('users');
    // null = use FOCUS_DEFAULT_CADENCE_DAYS; otherwise one of
    // FOCUS_CADENCE_CHOICES (services/focusLists.js validates).
    t.integer('cadence_days').nullable();
    t.timestamp('added_at').notNullable().defaultTo(knex.fn.now());
    t.integer('added_by').nullable().references('id').inTable('users').onDelete('SET NULL');
    // null = active.
    t.timestamp('removed_at').nullable();
    t.integer('removed_by').nullable().references('id').inTable('users').onDelete('SET NULL');
  });
  await knex.raw('CREATE UNIQUE INDEX focus_one_active_per_place ON focus_list_entries(place_id) WHERE removed_at IS NULL');
  await knex.raw('CREATE INDEX focus_active_by_user ON focus_list_entries(user_id) WHERE removed_at IS NULL');
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS focus_active_by_user');
  await knex.raw('DROP INDEX IF EXISTS focus_one_active_per_place');
  await knex.schema.dropTableIfExists('focus_list_entries');
};
