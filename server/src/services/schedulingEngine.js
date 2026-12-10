// Pure scoring/eligibility engine for the route planner. No knex, no I/O -
// every function takes plain-object inputs so it's directly unit-testable;
// scheduleDraft.js's job is "query the DB, shape rows into these input
// shapes, call this module." See server/src/config/scheduling.js for the
// tunable constants (CADENCE_DAYS, HARD_FLOOR_DAYS, FATIGUE_*, ZONE_WEIGHT_BASE,
// PRIVATE_PAY_BUMP_SHARE).
//
// THE ROTATION (2026-09-04, rotation-spec.md). Every eligible place has a
// cadence (days between visits, from capacity x relationship) and a next-due
// date. A day is built from what is due, most important first, and topped up
// with what is nearby. Four bands, lexicographic - a lower band always wins,
// and within a band each candidate is ordered by that band's own key:
//
//   0. PROMISE - a binding commitment whose promised_date has arrived. Most
//      overdue promise first. Unchanged from the model this replaced.
//   1. FOCUS   - due (u >= 1) AND on THIS rep's focus list (focus-lists-spec.md
//      §3.1, 2026-12-10). Same within-band key as DUE. A rep's due focus
//      places come before every due pool place, whatever the cadences; a
//      focus place that is NOT yet due is fill like anything else, so spare
//      time goes to the pool's due places first. Only populated when the pool
//      was built for a rep (candidate.forUserId) - org-wide callers (the
//      dashboard's pool counts) never see it, and a focus place ranks in DUE
//      for them on its focus cadence.
//   2. DUE     - overdue ratio u >= 1. Shortest cadence first (a Weekly place
//      at 1.1x goes before an Every-3-weeks place at 2.8x - Bede's call,
//      2026-09-04: cadence is the unit of importance), then most overdue,
//      then place.id for determinism.
//   3. FILL    - not yet due. Soonest-due first, so a day with slack after
//      its due stops picks up whatever is closest to coming due. A fill visit
//      is a real visit and resets the place's clock, which is what makes it
//      safe: a Weekly place picked up three days early comes due seven days
//      later, not four. Deliberately NO window ("only if due within N days")
//      - a Quarterly place visited 30 days early is serviced, not wasted, and
//      will not be back for another 90.
//
// What this replaced, and why it is not coming back: a four-tier ranker
// (COMMITMENT > ENDANGERED > EXPLORATION > MAINTENANCE) in which a
// never-pre-qualified place always outranked a known one, and a never-visited
// place had Infinity urgency. Verified on the live book 2026-09-03: 265 of
// 268 places sat in EXPLORATION, and the 22 most important places, once
// visited, fell to queue position 244 until they hit 2x cadence, then all
// jumped into ENDANGERED together - a 14-day sawtooth in place of the 7-day
// cadence the Settings page promised. The rotation has no tier for "we don't
// know yet": not knowing a place's capacity makes its FIRST VISIT a
// pre-qualification visit (scheduleGenerator.js's defaultVisitTypeForCapacity,
// unchanged), and nothing else. There is also no rescue for long-cadence
// places: a place that rarely refers is serviced by FILL when it is nearby
// and there is room, and never otherwise ("if a place doesn't really refer,
// it should be almost zero priority" - Bede, 2026-09-04).

// daysSince/isCommitmentDue/isFloorConflict live in conflictDetection.js
// (the shared floor/collision rule module - see its header) and are
// re-exported below unchanged, so existing consumers of this module's
// daysSince (crossRepFloorWarning.js, relationship.js) don't need to change
// their require() at all.
const { daysSince, isCommitmentDue, isFloorConflict } = require('./conflictDetection');
const { isDoNotVisitActive } = require('./doNotVisit');
const { toDateOnly } = require('./dateOnly');

const TIERS = { PROMISE: 0, FOCUS: 1, DUE: 2, FILL: 3 };
const BAND_NAMES = ['promise', 'focus', 'due', 'fill'];

// Days between visits this capacity/relationship combination should target.
// Deliberately inverted: high-capacity + weak-relationship gets the
// shortest cadence (biggest gap between potential and reality = biggest
// opportunity); low-capacity + strong-relationship gets the longest (already
// maxed out).
// Falls back to 'medium'/'weak' for a place with a null/unrecognized
// capacity level or relationship level.
function targetCadenceDays(capacityLevel, relationshipLevel, config) {
  const byCapacity = config.CADENCE_DAYS[capacityLevel] || config.CADENCE_DAYS.medium;
  return byCapacity[relationshipLevel] ?? byCapacity.weak;
}

// The rep-facing name of a cadence, derived from the number and never stored
// (rotation-spec.md §3.1). The tier a place is in IS its cadence, so this is
// the tier name too: retune CADENCE_DAYS and the labels follow, and there is
// no way for the label to describe a schedule the planner does not keep. A
// fatigue-stretched cadence labels as the stretched number, which is the
// honest answer to "how often will the planner bring me back here."
function cadenceLabel(days) {
  if (days <= 7) return 'Weekly';
  if (days <= 10) return 'Every 10 days';
  if (days <= 14) return 'Every 2 weeks';
  if (days <= 21) return 'Every 3 weeks';
  if (days <= 30) return 'Monthly';
  if (days <= 60) return 'Every 2 months';
  return 'Quarterly';
}

// THE BUMP. A one-row lift on the capacity level, applied before the cadence
// lookup, capped at high. It never touches the capacity level that
// services/capacity.js computes or that any UI displays: capacity keeps
// telling the truth about volume, and the lift lives here, in the ranker,
// where the decision it changes actually gets made.
//
// privatePay - the place's trailing-year referrals are mostly private pay
// (rotation-spec.md §3.7; computed by referralMetrics.js, thresholded by
// PRIVATE_PAY_BUMP_SHARE in scheduleDraft.js's buildCandidatePool). Quality
// changes how OFTEN we go; it never changes the capacity count.
//
// There used to be a second bump, keyAccount (places.is_key_account). It was
// removed 2026-12-10 (focus-lists-spec.md §3.5): the column is now
// places.is_all_star, a display-only flag nothing in the ranker reads, and
// "these are the places we are betting on" moves to per-rep focus lists. An
// object still carrying `keyAccount` is ignored, not an error.
//
// 'high' stays 'high' - there is no row above it - so the bump is INERT for a
// place that already reads high, and that is correct rather than a missed
// case: the place is already on the tightest cadence the table has.
const NEXT_LEVEL_UP = { low: 'medium', medium: 'high' };
function bumpCapacityLevel(level, { privatePay = false } = {}) {
  if (privatePay) return NEXT_LEVEL_UP[level] ?? level;
  return level;
}

// A place's effective cadence today: the table lookup on its bumped capacity
// level, stretched by FATIGUE_MULTIPLIER while it has had FATIGUE_THRESHOLD
// or more completed visits in the trailing FATIGUE_WINDOW_DAYS. The single
// source of truth for "how many days between visits here" - the label,
// standing, ranking and zone weight all read it.
//
// FOCUS (focus-lists-spec.md §3.2): a place on anyone's active focus list
// takes the cadence the rep chose, or FOCUS_DEFAULT_CADENCE_DAYS when they
// have not picked one - and nothing else. No bump, no fatigue stretch: the
// rep said Weekly, so it is Weekly. `focus` is the place's active entry
// WHOEVER owns it (activeFocusByPlace's shape), not just this rep's, because
// cadence describes the place, not the viewer. The default is read from
// `config` at call time (THE ONE RULE), so a Settings change applies on the
// next rank.
function effectiveCadenceDays({ focus = null, recentCompletedCount = 0, relationshipLevel, capacityLevel, privatePayProducer = false, config }) {
  if (focus) return focus.cadenceDays ?? config.FOCUS_DEFAULT_CADENCE_DAYS;
  const level = bumpCapacityLevel(capacityLevel, { privatePay: privatePayProducer });
  let cadence = targetCadenceDays(level, relationshipLevel, config);
  if (recentCompletedCount >= config.FATIGUE_THRESHOLD) cadence *= config.FATIGUE_MULTIPLIER;
  return cadence;
}

// Where a place stands in the rotation (rotation-spec.md §3.2):
//
//   anchor  = the last completed visit, or - for a place nobody has visited -
//             the day it entered the book (places.created_at). This is the
//             end of the old "never-visited = Infinity" rule: a place that
//             has never been visited counts as last visited on the day we
//             started watching it, so it comes due on its cadence like
//             everything else and the rotation staggers itself out of the
//             arithmetic. For the 268 places imported 2026-07-06 that makes
//             every Weekly place ~8x overdue on 2026-09-04 and every
//             Quarterly place due 2026-10-04.
//   since   = days from the anchor to today (never negative - a row created
//             later today in UTC terms is simply "just entered")
//   u       = since / cadence, the overdue ratio; >= 1 means due
//   dueIn   = days until due; negative once overdue
//
// A fixture with no created_at at all (only the engine's own unit tests do
// this) anchors on today: since 0, not due, honest for a place that entered
// the book this minute.
function standing({ place, focus = null, lastVisitDate, recentCompletedCount, relationshipLevel, capacityLevel, privatePayProducer, today, config }) {
  const cadence = effectiveCadenceDays({ focus, recentCompletedCount, relationshipLevel, capacityLevel, privatePayProducer, config });
  const anchorKind = lastVisitDate ? 'visit' : 'never';
  const anchor = lastVisitDate || (place.created_at ? toDateOnly(place.created_at) : today);
  const since = Math.max(0, daysSince(anchor, today));
  const u = since / cadence;
  return {
    cadence,
    label: cadenceLabel(cadence),
    anchor,
    anchorKind,
    since,
    u,
    dueIn: cadence - since,
  };
}

// How overdue a place is, as a ratio of its effective cadence. Kept under
// its old name for the callers that only want the number (relationship.js's
// cooling trend) - it is standing().u, finite for every place now.
function urgency(args) {
  return standing(args).u;
}

// The guard gate, applied before ranking. Returns { eligible, reason }
// rather than a bare bool so callers/UI can explain a skip.
//
// Precedence: internal (our own office - rotation-spec.md §3.8) excludes
// always, above everything, because it is not a judgment call -> do_not_visit
// excludes always, even over a due commitment (the ultimate manual veto) ->
// a visit already planned for TODAY excludes always too, for the same reason
// (Manual Visit Planning spec §7.1/§9 - see below) -> a due commitment
// (nextVisitDate <= today) bypasses the hard floor AND the not-qualified
// gate, since a human explicitly asking us back is exactly the justification
// those exist to protect against overriding -> every other guard (snooze,
// locked-elsewhere, not-qualified, and the floor itself when there's no due
// commitment) applies normally.
//
// FOCUS (focus-lists-spec.md §3.3, 2026-12-10). Two rules, both only about
// PROPOSALS - eligibility() is reached only from candidate selection, so
// neither touches manual planning, Log a Visit, a commit, or the Places
// directory:
//   - focus_elsewhere: the place is on a DIFFERENT rep's active list and the
//     pool was built for a rep (forUserId set). Sits directly after
//     locked_elsewhere and, like it, a due promise does NOT bypass it - the
//     promise still shows, to the rep who owns the place. With no forUserId
//     (the org-wide callers) it never applies.
//   - not_qualified is skipped for a place with an active focus entry: a rep
//     chose it, and that human choice outranks the "we don't refer" answer,
//     the same reasoning that lets a due promise bypass it. The place is
//     flagged instead (explain.saidNoReferrals, focusLists.listForUser).
//     The hard floor still applies to a focus place.
// Full precedence: internal -> do_not_visit -> already_planned_today ->
// snoozed -> locked_elsewhere -> focus_elsewhere -> (no due promise, not a
// focus place) not_qualified -> (no due promise) hard floor.
//
// plannedVisitDates: every OTHER planned visit this place already has on the
// books, checked against the SAME hard floor a completed visit is - a
// planned visit is a real commitment already made, and proposing this place
// again nearby in time is exactly the double-booking risk the floor exists
// to prevent. Deliberately NOT folded into lastVisitDate: that field also
// drives standing()'s cadence math, and a planned-but-not-yet-happened visit
// must not affect how overdue a place LOOKS - only whether it's eligible at
// all.
function eligibility({ place, today, lastVisitDate, nextVisitDate, plannedVisitDates = [], lockedElsewhere, capacityQualified = null, focus = null, forUserId = null, config }) {
  if (place.is_internal) {
    return { eligible: false, reason: 'internal' };
  }

  // The live-mark rule itself lives in services/doNotVisit.js - one predicate
  // for the ranker, the manual-plan policy layer, "Log a visit" and the route
  // planner's draft views alike (see that module's header). Only the
  // PRECEDENCE is this function's own business.
  if (isDoNotVisitActive(place, today)) {
    return { eligible: false, reason: 'do_not_visit' };
  }

  // A planned visit dated EXACTLY today (Manual Visit Planning spec §7.1) is
  // a same-day duplicate risk, not a recency judgment call - unlike the
  // nearby-but-not-exact floor case below, a due commitment must NOT be able
  // to bypass this one, or a place with both a due commitment and an
  // already-planned visit today would stay eligible and could be proposed a
  // second time on the very day it's already booked. Checked unconditionally,
  // same precedence tier as do_not_visit above, and before commitmentDue is
  // even computed - §9 depends on this holding regardless of commitment
  // status ("the generator... does not schedule a second stop").
  if (plannedVisitDates.includes(today)) {
    return { eligible: false, reason: 'already_planned_today' };
  }

  const commitmentDue = isCommitmentDue({ nextVisitDate, today });

  if (place.snooze_until && place.snooze_until >= today) return { eligible: false, reason: 'snoozed' };
  if (lockedElsewhere) return { eligible: false, reason: 'locked_elsewhere' };
  if (forUserId != null && focus && focus.userId !== forUserId) return { eligible: false, reason: 'focus_elsewhere' };
  if (!commitmentDue) {
    // NOT QUALIFIED (2026-09-02) - the place told us, or the rep rated, that
    // it does not refer to homecare at all. See capacity.js's QUALIFICATION
    // block for the three states and why `null` (nobody has said) must read
    // as eligible.
    //
    // GENERATOR-ONLY BY CONSTRUCTION, which is Bede's call and the reason
    // this check lives here rather than in doNotVisit.js. eligibility() is
    // reached only from the candidate-selection paths, so a disqualified
    // place stops being PROPOSED while staying fully available to manual
    // planning, to "Log a visit", and to the Places directory. "Out of the
    // rotation, still available for a marketing stop."
    //
    // A DUE COMMITMENT BYPASSES IT, same as the hard floor below and for the
    // same reason: somebody explicitly asked us to come back on a date, and a
    // standing promise outranks a judgment about referral volume. Only
    // internal, do_not_visit and already_planned_today are absolute (see the
    // precedence note in this function's header) - if a non-referring place
    // should be dropped even when a promise is outstanding, do_not_visit is
    // the tool that already does that.
    //
    // A FOCUS PLACE SKIPS IT (focus-lists-spec.md §3.3) - see this
    // function's header.
    if (capacityQualified === false && !focus) {
      return { eligible: false, reason: 'not_qualified' };
    }
    if (isFloorConflict({ lastVisitDate, today, config })) {
      return { eligible: false, reason: 'hard_floor' };
    }
    if (plannedVisitDates.some((date) => isFloorConflict({ lastVisitDate: date, today, config }))) {
      return { eligible: false, reason: 'hard_floor' };
    }
  }
  return { eligible: true, reason: null };
}

// [band, ...withinBandValues] - lower band sorts first; within a band, each
// subsequent value sorts higher-first (see compareRankKeys). Values that are
// meant to sort ASCENDING (cadence, dueIn, place.id) are negated at
// construction so the one higher-first comparator produces every band's
// intended order without per-index direction flags.
//
// FOCUS vs DUE share one within-band key; the only difference is whose list
// the place is on (isMyFocus). Nothing below may assume DUE is band 1.
function isMyFocus(candidate) {
  return candidate.forUserId != null && candidate.focus != null && candidate.focus.userId === candidate.forUserId;
}

function rankKey(candidate) {
  const { nextVisitDate, today, place } = candidate;
  if (nextVisitDate && nextVisitDate <= today) {
    return [TIERS.PROMISE, daysSince(nextVisitDate, today)];
  }
  const s = standing(candidate);
  if (s.u >= 1) {
    return [isMyFocus(candidate) ? TIERS.FOCUS : TIERS.DUE, -s.cadence, s.u, -place.id];
  }
  return [TIERS.FILL, -s.dueIn, -s.cadence, -place.id];
}

// The why behind a rank (rotation-spec.md §3.9): everything a stop row, the
// dashboard's due list, or PlaceDetail needs to say "Due · Weekly · never
// visited" or "Nearby · Quarterly · due in 30 days" without re-deriving any
// of it. Plain data; the copy itself lives client-side in one module so the
// three surfaces cannot drift. `promiseDate` is the binding commitment's
// date when band is 'promise' (its note and id ride on the existing
// commitment badge, which the draft view already attaches); `firstVisit`
// is whether the next visit here will be a pre-qualification visit.
//
// Focus lists (focus-lists-spec.md §3.6) add:
//   focus           - the place's active entry, whoever owns it:
//                     { userId, userName, manualCadence, mine }. `mine` (is it
//                     on the list of the rep this was ranked for) is what lets
//                     the why-line say "Nearby · Focus · due in 4 days" for a
//                     not-yet-due place on my own list; it is false for every
//                     org-wide caller.
//   allStar         - places.is_all_star. Display only; nothing ranks on it.
//   saidNoReferrals - the pre-qualification answer was "we don't refer"
//                     (capacityQualified === false). On a proposed stop that
//                     is only ever a focus place, because eligibility()
//                     excludes every other one.
function explain(candidate) {
  const key = rankKey(candidate);
  const s = standing(candidate);
  const focus = candidate.focus
    ? {
      userId: candidate.focus.userId,
      userName: candidate.focus.userName ?? null,
      manualCadence: candidate.focus.cadenceDays != null,
      mine: isMyFocus(candidate),
    }
    : null;
  return {
    band: BAND_NAMES[key[0]],
    cadenceDays: s.cadence,
    cadenceLabel: s.label,
    anchorKind: s.anchorKind,
    since: s.since,
    overdueRatio: s.u,
    dueIn: s.dueIn,
    promiseDate: key[0] === TIERS.PROMISE ? candidate.nextVisitDate : null,
    firstVisit: candidate.capacityConfidence === 'unknown',
    // The what-line (client rotation.js) picks its copy off these two.
    capacityLevel: candidate.capacityLevel ?? null,
    relationshipLevel: candidate.relationshipLevel ?? null,
    focus,
    allStar: !!candidate.place?.is_all_star,
    saidNoReferrals: candidate.capacityQualified === false,
  };
}

// Descending compare that treats Infinity as strictly larger than any other
// Infinity-free value without producing NaN (plain `b - a` breaks when both
// sides are Infinity, since Infinity - Infinity is NaN). No key produces
// Infinity any more, but the guard costs nothing and keeps the comparator
// total.
function compareDesc(a, b) {
  if (a === b) return 0;
  if (a === Infinity) return -1;
  if (b === Infinity) return 1;
  return b - a;
}

// Band first, then each within-band value higher-first. Two rankKeys are
// only ever compared when both came from candidates, so within a band both
// arrays are always the same length; the `?? 0` is just defensive.
function compareRankKeys(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  for (let i = 1; i < Math.max(a.length, b.length); i++) {
    const cmp = compareDesc(a[i] ?? 0, b[i] ?? 0);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

// candidates: [{ place, lastVisitDate, recentCompletedCount, nextVisitDate,
// plannedVisitDates, lockedElsewhere, relationshipLevel, capacityLevel,
// capacityConfidence, capacityQualified, privatePayProducer, focus,
// forUserId }]
// Filters out ineligible candidates, then sorts the rest by rankKey. Each
// survivor carries its `rankKey` and its `explain` so no downstream consumer
// (the generator's zone pick, the draft views, the dashboard) recomputes
// either.
function rankCandidates(candidates, { today, config }) {
  return candidates
    .filter((c) => eligibility({ place: c.place, today, lastVisitDate: c.lastVisitDate, nextVisitDate: c.nextVisitDate, plannedVisitDates: c.plannedVisitDates, lockedElsewhere: c.lockedElsewhere, capacityQualified: c.capacityQualified, focus: c.focus ?? null, forUserId: c.forUserId ?? null, config }).eligible)
    .map((c) => {
      const withDate = { ...c, today, config };
      return { ...c, rankKey: rankKey(withDate), explain: explain(withDate) };
    })
    .sort((a, b) => compareRankKeys(a.rankKey, b.rankKey));
}

module.exports = {
  TIERS,
  BAND_NAMES,
  isMyFocus,
  daysSince,
  targetCadenceDays,
  cadenceLabel,
  bumpCapacityLevel,
  effectiveCadenceDays,
  standing,
  urgency,
  eligibility,
  rankKey,
  explain,
  compareRankKeys,
  rankCandidates,
};
