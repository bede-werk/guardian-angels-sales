// Clear places.is_all_star on every row (focus-lists-spec.md §4, migration G).
//
// The places flagged before this ran were flagged as Key accounts: "lift this
// place's cadence one row". Under its new meaning the flag is a display-only
// "one of our prized places" (§3.5), and Bede decided (§0) that it starts
// empty rather than inheriting a list made for a different purpose. The 22
// names on production as of 2026-12-10 are in the spec's Appendix A; every
// row this changes is also logged below, so the run itself is a record.
//
// A plain UPDATE, no schema change, so none of the dropColumn FK hazard
// applies and the default per-migration transaction is fine.

exports.up = async function up(knex) {
  const flagged = await knex('places').where({ is_all_star: true }).select('id', 'name').orderBy('id');
  for (const p of flagged) {
    console.log(`[20261210010000] clearing is_all_star: place ${p.id} ${p.name}`);
  }
  if (flagged.length) {
    await knex('places').whereIn('id', flagged.map((p) => p.id)).update({ is_all_star: false });
  }
  console.log(`[20261210010000] cleared is_all_star on ${flagged.length} place(s).`);
};

// Deliberately a no-op. The old list was a different concept (Key account,
// with a cadence effect) and must not come back under the All-star name by
// accident. If it is ever needed, the up() log and Appendix A have it.
exports.down = async function down() {};
