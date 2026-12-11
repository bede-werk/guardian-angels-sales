// Tunables for services/referralMetrics.js - the live-derived referral
// numbers shown on people and places (nothing stored, nothing needs upkeep).
module.exports = {
  // The trailing window behind `referrals_last_90_days`. This is the
  // "recent throughput" number the UI shows; note that the capacity model's
  // own measured-floor window is a separate, longer gate (see
  // config/scheduling.js's MEASURED_MIN_EXPOSURE_DAYS) so that a short burst
  // of referrals can't permanently ratchet a place's capacity up.
  //
  // The field LABEL follows this number - it renders as "last N days"
  // wherever it appears, so changing it here doesn't leave the UI lying.
  RECENT_WINDOW_DAYS: 90,

  // The three payer sources a referral can carry (rotation-spec.md §3.7), in
  // value order, key -> label. The keys are what referrals.class stores and
  // routes/referrals.js validates; the client's REFERRAL_CLASS_LABELS in
  // api.js mirrors this. Not a tunable: adding a fourth is a code change.
  REFERRAL_CLASSES: {
    private_pay: 'Private pay',
    va: 'VA',
    medicaid_waiver: 'Medicaid waiver',
  },

  // How much each payer source is worth relative to a private-pay referral,
  // for the Top Referrers ordering and the payer-mix "value" figure. Bede's
  // ordering (2026-09-04): private pay, then VA, then Medicaid waiver. The
  // numbers encode that order, not a measured ratio - tune freely.
  CLASS_WEIGHT: {
    private_pay: 1.0,
    va: 0.6,
    medicaid_waiver: 0.3,
  },
};
