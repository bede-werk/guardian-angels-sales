// Referral metrics - the objective, time-aware replacement for the old manual
// relationship_temp field (hot/warm/cold/dormant). Everything here is derived
// live from the `referrals` table: nothing is stored, nothing needs upkeep.
//
// Three numbers per person (and, rolled up, per place):
//   lifetime_referrals      - total referral rows attributed to them, ever
//   last_referral_date      - the most recent referral_date on file, or null
//   referrals_last_90_days  - how many landed within the trailing recent
//                             window (90 days by default, see config/referrals.js)

// RECENT_WINDOW_DAYS lives in config/referrals.js (90 by default) so the
// settings page can tune it. Read `cfg.RECENT_WINDOW_DAYS` at call time -
// destructuring it here would snapshot the value and ignore any override.
const cfg = require('../config/referrals');

const EMPTY_METRICS = {
  lifetime_referrals: 0,
  last_referral_date: null,
  referrals_last_90_days: 0,
};

// 'YYYY-MM-DD' cutoff for the recent window, RECENT_WINDOW_DAYS back from
// `now`. referral_date is stored as a plain YYYY-MM-DD string, so a string
// comparison against this cutoff is all a "recent" check needs.
// UTC throughout (not .getDate()/.setDate(), which read/write the host's
// LOCAL calendar day) so the cutoff can't shift by a day depending on the
// server's timezone - same convention schedulingEngine.js's daysSince() uses.
function recentWindowCutoff(now = new Date()) {
  const todayUTC = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(todayUTC - cfg.RECENT_WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
}

// Turns aggregate query rows (see the two batch functions below) into a
// key -> metrics map.
function rowsToMetricsMap(rows, keyField) {
  const byKey = {};
  for (const r of rows) {
    const lifetime = Number(r.lifetime_referrals);
    const last90 = Number(r.referrals_last_90_days);
    byKey[r[keyField]] = {
      lifetime_referrals: lifetime,
      last_referral_date: r.last_referral_date || null,
      referrals_last_90_days: last90,
    };
  }
  return byKey;
}

// Looks up one id's metrics from a batch map, defaulting to "none yet" for an
// id with no referral rows at all.
function metricsFor(byKey, id) {
  return byKey[id] || EMPTY_METRICS;
}

// Batch per-person metrics: person_id -> metrics, one query for every id in
// `personIds`. Used by the People directory and a place's roster.
async function referralMetricsByPersonId(knex, personIds, now = new Date()) {
  if (!personIds.length) return {};
  const cutoff = recentWindowCutoff(now);
  const rows = await knex('referrals')
    .whereIn('person_id', personIds)
    .groupBy('person_id')
    .select(
      'person_id',
      knex.raw('COUNT(*) as lifetime_referrals'),
      knex.raw('MAX(referral_date) as last_referral_date'),
      knex.raw('SUM(CASE WHEN referral_date >= ? THEN 1 ELSE 0 END) as referrals_last_90_days', [cutoff])
    );
  return rowsToMetricsMap(rows, 'person_id');
}

// Batch per-place metrics, rolled up across each place's *current* people -
// same "live membership, not the referral's own place_id snapshot" rule the
// old referral_total used (see routes/places.js). Used by the places directory.
//
// Deliberate, not a bug: a referral relationship lives with the PERSON, not
// the building, so a place's displayed count should follow a strong referral
// source when they change jobs, and the place they left should stop getting
// credit for a relationship that's no longer there. Investigated as a
// possible bug 2026-08-07 (by analogy to capacity.js's measuredFloorByPlace,
// which deliberately reads referrals.place_id directly instead - because
// capacity IS a property of the building, a different question this rollup
// isn't answering) and closed 2026-08-10 as working as intended. See
// HANDOFF.md's mental model principle #2 and §18.
async function referralMetricsByPlaceId(knex, placeIds, now = new Date()) {
  if (!placeIds.length) return {};
  const cutoff = recentWindowCutoff(now);
  const rows = await knex('referrals as r')
    .join('people as pe', 'pe.id', 'r.person_id')
    .whereIn('pe.place_id', placeIds)
    .groupBy('pe.place_id')
    .select(
      'pe.place_id',
      knex.raw('COUNT(*) as lifetime_referrals'),
      knex.raw('MAX(r.referral_date) as last_referral_date'),
      knex.raw('SUM(CASE WHEN r.referral_date >= ? THEN 1 ELSE 0 END) as referrals_last_90_days', [cutoff])
    );
  return rowsToMetricsMap(rows, 'place_id');
}

// For a single entity whose referral rows are already in hand (e.g. a person
// detail page that already fetched its own `referrals` array) - computes the
// same three metrics without a second query.
function summarizeReferralDates(dates, now = new Date()) {
  const lifetime = dates.length;
  const dated = dates.filter(Boolean).sort(); // 'YYYY-MM-DD' sorts chronologically as a string
  const cutoff = recentWindowCutoff(now);
  const last90 = dated.filter((d) => d >= cutoff).length;
  return {
    lifetime_referrals: lifetime,
    last_referral_date: dated.length ? dated[dated.length - 1] : null,
    referrals_last_90_days: last90,
  };
}

// --- Payer mix (rotation-spec.md §3.7) ---------------------------------
//
// Over the trailing PAYER_MIX_WINDOW_DAYS (365 - the measured capacity
// floor's window, so the mix and the floor describe the same year): how
// many referrals of each class, how many carried no class at all, the
// private-pay share of the CLASSIFIED ones (null when nothing is
// classified), and a weighted value using config/referrals.js's
// CLASS_WEIGHT. Computed live, nothing stored, same as everything else here.
const PAYER_MIX_WINDOW_DAYS = 365;

function emptyPayerMix() {
  const counts = {};
  for (const key of Object.keys(cfg.REFERRAL_CLASSES)) counts[key] = 0;
  return { ...counts, unclassified: 0, total: 0, classified: 0, private_share: null, value: 0 };
}

function rowsToPayerMixMap(rows, keyField) {
  const byKey = {};
  for (const r of rows) {
    const mix = byKey[r[keyField]] || (byKey[r[keyField]] = emptyPayerMix());
    const cls = r.class && cfg.REFERRAL_CLASSES[r.class] ? r.class : null;
    const n = Number(r.n);
    if (cls) mix[cls] += n; else mix.unclassified += n;
    mix.total += n;
  }
  for (const mix of Object.values(byKey)) {
    mix.classified = mix.total - mix.unclassified;
    mix.private_share = mix.classified > 0 ? mix.private_pay / mix.classified : null;
    mix.value = Object.keys(cfg.REFERRAL_CLASSES).reduce((sum, key) => sum + mix[key] * (cfg.CLASS_WEIGHT[key] ?? 0), 0);
  }
  return byKey;
}

function payerMixWindowStart(asOf) {
  const [y, m, d] = asOf.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) - PAYER_MIX_WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
}

// place_id -> payer mix, by the referral's own place snapshot (r.place_id)
// - the same attribution the measured capacity floor uses, not the current
// roster's. asOf is 'YYYY-MM-DD'.
async function payerMixByPlaceId(knex, placeIds, asOf) {
  if (!placeIds.length) return {};
  const rows = await knex('referrals')
    .whereIn('place_id', placeIds)
    .where('referral_date', '>', payerMixWindowStart(asOf))
    .where('referral_date', '<=', asOf)
    .groupBy('place_id', 'class')
    .select('place_id', 'class', knex.raw('COUNT(*) as n'));
  return rowsToPayerMixMap(rows, 'place_id');
}

async function payerMixByPersonId(knex, personIds, asOf) {
  if (!personIds.length) return {};
  const rows = await knex('referrals')
    .whereIn('person_id', personIds)
    .where('referral_date', '>', payerMixWindowStart(asOf))
    .where('referral_date', '<=', asOf)
    .groupBy('person_id', 'class')
    .select('person_id', 'class', knex.raw('COUNT(*) as n'));
  return rowsToPayerMixMap(rows, 'person_id');
}

function payerMixFor(byKey, id) {
  return byKey[id] || emptyPayerMix();
}

module.exports = {
  EMPTY_METRICS,
  PAYER_MIX_WINDOW_DAYS,
  emptyPayerMix,
  payerMixByPlaceId,
  payerMixByPersonId,
  payerMixFor,
  recentWindowCutoff,
  referralMetricsByPersonId,
  referralMetricsByPlaceId,
  summarizeReferralDates,
  metricsFor,
};
