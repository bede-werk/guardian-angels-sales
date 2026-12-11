// referrals.class becomes a constrained field with exactly three values
// (rotation-spec.md §3.7): private_pay, va, medicaid_waiver - the three payer
// sources Guardian Angels actually has, in value order. Stored as stable
// keys; config/referrals.js's REFERRAL_CLASSES carries the labels. The
// column stays text (SQLite has no enum, and the codebase's convention is
// app-level validation - see categories), so the constraint lives in
// routes/referrals.js.
//
// Data remap, Bede's mapping 2026-09-04: the eRSP import (2026-08-28) left
// free-text 'PRIV', 'MW' and 'Med.' - and 'Med.' is Medicaid waiver, not
// Medicare. Anything else goes to null with the original value appended to
// notes as "[class: <value>]" so nothing typed by a person is lost.
const MAP = {
  PRIV: 'private_pay',
  MW: 'medicaid_waiver',
  'Med.': 'medicaid_waiver',
  private_pay: 'private_pay',
  va: 'va',
  medicaid_waiver: 'medicaid_waiver',
};

exports.up = async function up(knex) {
  const rows = await knex('referrals').whereNotNull('class').whereNot('class', '').select('id', 'class', 'notes');
  const counts = {};
  for (const r of rows) {
    const key = MAP[r.class] ?? MAP[String(r.class).trim()] ?? null;
    if (key) {
      await knex('referrals').where({ id: r.id }).update({ class: key });
      counts[key] = (counts[key] || 0) + 1;
    } else {
      const note = `[class: ${r.class}]`;
      await knex('referrals').where({ id: r.id }).update({
        class: null,
        notes: r.notes ? `${r.notes} ${note}` : note,
      });
      counts.unmapped = (counts.unmapped || 0) + 1;
    }
  }
  await knex('referrals').where('class', '').update({ class: null });
  console.log(`[20260904010000] referral classes remapped: ${JSON.stringify(counts)}`);
};

// The keys are the canonical form now; there is nothing honest to map them
// back to, so down leaves the data as it is.
exports.down = async function down() {};
