// Tunables for the route-planning scoring engine (services/schedulingEngine.js).
// Plain module whose values the settings page (services/settings.js) mutates
// in place - read them at call time, never destructure at require time.
//
// 2026-09-04: NEGLECT_MULTIPLIER and EXPLORATION_AGING_DAYS are gone with the
// tiers they tuned (rotation-spec.md §3.3). ZONE_WEIGHT_BASE and
// PRIVATE_PAY_BUMP_SHARE arrived with the rotation.

module.exports = {
  // Target days between visits, by capacity level x relationship level.
  // Deliberately inverted: high-capacity + weak-relationship is visited MOST
  // often (biggest gap between potential and reality = biggest opportunity).
  CADENCE_DAYS: {
    high: { strong: 14, medium: 10, weak: 7 },
    medium: { strong: 30, medium: 21, weak: 21 },
    low: { strong: 90, medium: 60, weak: 90 },
  },

  // Never propose a place visited within this many days, regardless of score.
  HARD_FLOOR_DAYS: 5,

  // Fatigue guard: if a place has this many-or-more completed visits within
  // the trailing FATIGUE_WINDOW_DAYS, its effective cadence is stretched by
  // FATIGUE_MULTIPLIER until the count drops.
  FATIGUE_WINDOW_DAYS: 30,
  FATIGUE_THRESHOLD: 4,
  FATIGUE_MULTIPLIER: 1.5,

  // ROTATION (2026-09-04, rotation-spec.md §3.4). When no promise is due, a
  // day's zone is the region with the most due work in it, where one due
  // place is worth ZONE_WEIGHT_BASE / its cadence: at 90, a due Weekly place
  // weighs 12.9, a due Every-3-weeks place 4.3, a due Quarterly place 1. The
  // ratio between cadences is what matters, not the absolute number - a due
  // Weekly place is worth about thirteen due Quarterly ones under any base.
  ZONE_WEIGHT_BASE: 90,

  // ROTATION (rotation-spec.md §3.7). A place whose trailing-year referrals
  // are at least this share private pay (with at least
  // MEASURED_MIN_REFERRAL_COUNT classified) moves up one capacity row in the
  // ranker, the same mechanism as a Key account. Quality changes how OFTEN
  // we go; it never changes the capacity count itself.
  PRIVATE_PAY_BUMP_SHARE: 0.5,

  // Tunables for services/capacity.js (capacity-computation-spec.md). Single
  // scale across every category - see the spec's §4 for why per-category
  // thresholds were rejected.
  //
  // RETUNED 2026-09-02 (was 4/11, and 6/16 before that). Bede's read on his
  // own market, after two rounds of it being wrong in the same direction:
  // "I largely overestimated the amount of referrals that would put a place
  // into the high category." At 11/month nothing in homecare at this agency's
  // size ever reaches high, so the top row of CADENCE_DAYS was unreachable by
  // construction - the exact failure the 4/11 retune was supposed to fix and
  // did not go far enough on.
  //
  // The scale now reads as three decisions rather than three numbers:
  //
  //   4+/month  -> high    target hard, build the relationship fast
  //   1-3/month -> medium  keep visiting, do not over-invest
  //   <1/month  -> low     refers genuinely but rarely (elder law, churches,
  //                        funeral homes). Stored as 0 - see below.
  //   never     -> not a level at all. places.refers_to_homecare = false,
  //                excluded from the route planner (migration 20260902000000).
  //
  // WHY `low` IS NOW REACHED BY ZERO. monthly_referrals is an integer and the
  // pre-qual form rounds to one, so "less than one a month" has no
  // representation except 0. That is only safe because the qualification
  // question is a SEPARATE field now: 0 + refers=true is the low tier, 0 +
  // refers=false is out of the book. Before that split they were the same
  // answer, which is why the old scale had no honest home for the ~221 places
  // that refer a few times a year.
  //
  // NOTE that MEDIUM_MIN and HIGH_MIN now sit 3 apart on a 0-5 scale, so the
  // old "keep every seed value at least 2 away from a boundary" rule is dead -
  // there is no room for it. A one-digit threshold nudge from the Settings
  // page CAN now re-level a whole tier of the book. That is the accepted cost
  // of a scale that matches reality; the rating screen prints which bucket
  // each choice lands in, computed live, so the coupling stays visible.
  CAPACITY_THRESHOLDS: {
    MEDIUM_MIN: 1, // 0 => low ("less than one a month", when qualified)
    HIGH_MIN: 4, // 1-3 => medium, 4+ => high
  },

  // The rate behind each choice on the place capacity rating screen, in
  // referrals/month - the human seed that stands in for a real pre-qual
  // answer until one exists (see services/capacity.js's resolution ladder).
  //
  // THREE VALUES, FOUR CHOICES. The screen offers major / average /
  // occasional / never; only the first three are rates. `never` is not a
  // number and deliberately has no entry here - it writes
  // places.refers_to_homecare = false, because "they don't refer to homecare"
  // answers a different question than "how many." Giving it a value would
  // have put it back on the same integer scale as `occasional` (both 0) and
  // re-created exactly the collapse migration 20260902000000 exists to undo.
  //
  // Renamed from major/strong/steady/occasional 2026-09-02. Bede's wording,
  // and the names are more conservative on purpose: the old set had two
  // choices ("strong", "steady") that both sounded like praise and between
  // them held 97 of 268 places, which is how the middle of the book inflated.
  //
  // Remapped values, not just renamed - see migration 20260902010000 for the
  // old -> new table and the live distribution it produces (high 21, medium
  // 26, low 221).
  CAPACITY_SEED_VALUES: {
    major: 5,
    average: 2,
    occasional: 0,
  },

  // How many KEY ACCOUNTS the book is meant to hold (schedulingEngine.js's
  // bumpCapacityLevel). A key account is one of the handful of places we have
  // decided to invest in regardless of what the numbers say yet. It exists
  // because capacity is a pure count and cannot see the low-volume,
  // high-value source - but it is not restricted to those: an
  // already-high-capacity key account is a normal, expected case where the
  // bump simply has nothing left to give.
  //
  // 6, down from 25 when this was called all-star (renamed 2026-09-04,
  // migration 20260904020000). Bede's number: 'I think there are only going
  // to be six key accounts or so.' The old name had drifted toward 'a place
  // that is doing well', which 22 places can be; six is a decision.
  //
  // This is a SOFT target, deliberately. Nothing refuses to set the 7th; the
  // UI shows the live count against this number and warns past it. The number
  // is the point, not the enforcement: a flag with no sense of scarcity
  // drifts until it means nothing, which is exactly how the ⭐ Priority flag
  // two renames ago died.
  KEY_ACCOUNT_TARGET: 6,

  // Our own referral throughput only counts as a measured floor once there's
  // enough of it to not be noise - small counts over a short window are
  // exactly the kind of "3 referrals in a week" fluke that shouldn't ratchet
  // a place's capacity number up permanently (see spec §6.2 - the floor only
  // ever raises, never lowers, so a loose gate's failure mode is
  // over-stating capacity, not under-stating it).
  MEASURED_MIN_EXPOSURE_DAYS: 180,
  MEASURED_MIN_REFERRAL_COUNT: 3,

  // A declared observation (pre-qual answer or manual override) older than
  // this many days is 'stale', not 'fresh' - see spec §6.6. An override does
  // NOT reset this clock; it only says "don't trust the stale number in the
  // meantime," it doesn't make the number current again.
  CAPACITY_STALE_DAYS: 365,

  // Starting guess for a place that's never been pre-qualified and has no
  // measured referral floor yet - spec §6.5. Ordered first-match-wins,
  // case-insensitive substring match against places.category. This is a
  // FRESH copy of the same keyword table the 20260712000000 migration
  // seeded places.capacity_level from (not imported from that migration -
  // migrations in this codebase are frozen historical snapshots, not living
  // config; see that migration's own header). Keep the two in sync only if
  // there's a reason to - the migration's copy did its one-time job already
  // and this one is what actually governs new/never-pre-qualified places
  // going forward. Tuned against the real category values in this dataset,
  // not just the spec's illustrative examples (which used category names -
  // 'SNF/Rehab', 'ALF', 'Legal and Trust' - that don't match this app's
  // actual, messier category strings).
  // RETUNED 2026-09-02, alongside the threshold/seed-value rescale above.
  // Bede's call, checked against what this book's categories have actually
  // produced (46 of 75 lifetime referrals came from 3 Community Partners; 6
  // total came from every hospital/rehab/PT/senior-living place combined) -
  // hospitals, senior living, and PT dropped from `high` to `medium`. Rehab
  // and Senior Advisors stay `high`: Bede's explicit call to keep them there
  // despite the same thin evidence, so they are not a hedge that quietly
  // reverts on the next pass - a real judgment, just not one this table's
  // own numbers argue for on their own.
  //
  // INERT FOR EVERY EXISTING PLACE. All 268 places on file already carry an
  // explicit places.capacity_seed (from the 20260823000000 backfill or a
  // rating since), which supersedes this table outright in the resolution
  // ladder - see computeCapacityPure. This only seeds a place that has NEVER
  // been rated and has no measured referral floor: a brand-new hospital
  // added tomorrow, not any hospital already in the book.
  CATEGORY_CAPACITY_SEED: [
    [/rehab/i, 'high'],
    [/senior advisor/i, 'high'],
    [/case manager/i, 'high'],
    [/hospital/i, 'medium'],
    [/physical therapy/i, 'medium'],
    [/senior living|assisted living|independent living|memory care/i, 'medium'],
    [/hospice/i, 'medium'],
    [/physician|concierge doc|medical/i, 'medium'],
    [/pharmac/i, 'medium'],
    [/community partner/i, 'medium'],
    [/elder law|legal|attorney|trust/i, 'low'],
    [/church/i, 'low'],
    [/fire station/i, 'low'],
    [/vendor/i, 'low'],
    [/funeral/i, 'low'],
    [/online resource/i, 'low'],
  ],
  CATEGORY_CAPACITY_SEED_DEFAULT: 'low', // spec §6.5's explicit DEFAULT - deliberately more conservative than the migration's 'medium' fallback, since this now governs live ranking, not a one-time backfill guess

};
