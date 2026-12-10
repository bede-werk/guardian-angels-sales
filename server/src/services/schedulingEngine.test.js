const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../config/scheduling');
const {
  TIERS,
  urgency,
  eligibility,
  rankKey,
  rankCandidates,
  compareRankKeys,
  bumpCapacityLevel,
  effectiveCadenceDays,
  cadenceLabel,
  standing,
  explain,
} = require('./schedulingEngine');

const TODAY = '2026-07-10';

let nextPlaceId = 1;
function place(overrides = {}) {
  return {
    id: nextPlaceId++,
    capacity_level: 'medium',
    capacity_status: 'estimated',
    relationship_level: 'weak',
    do_not_visit: false,
    snooze_until: null,
    capacity_seed: null,
    // No created_at by default: a never-visited fixture then anchors on
    // TODAY (standing() - "just entered the book"), which is FILL with
    // dueIn = its full cadence. Tests about never-visited-and-DUE places set
    // created_at explicitly.
    ...overrides,
  };
}

function daysAgo(n, today = TODAY) {
  const [y, m, d] = today.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - n);
  return dt.toISOString().slice(0, 10);
}

// Production ALWAYS supplies capacityLevel/relationshipLevel/capacityConfidence
// explicitly, from buildCandidatePool's computed values - the engine has no
// fallback to a place column any more (those columns were dropped in
// 20260825000000, and the shims that read them went with them).
//
// These wrappers are what keeps that honest. The `place()` fixture below still
// carries capacity_level/capacity_status/relationship_level as a readable
// shorthand, and this is the ONE place that translates them into the explicit
// arguments the real callers pass. Before this existed, 63 of ~69 calls in
// this file relied on the removed fallback - so they were exercising a code
// path production never took. Any explicit value in `rest` still wins, since
// it is spread last.
function fixtureArgs(p) {
  return {
    capacityLevel: p.capacity_level,
    relationshipLevel: p.relationship_level,
    capacityConfidence: p.capacity_status === 'estimated' ? 'unknown' : 'fresh',
  };
}
const rankKeyF = ({ place: p, ...rest }) => rankKey({ place: p, ...fixtureArgs(p), ...rest });
const urgencyF = ({ place: p, ...rest }) => urgency({ place: p, ...fixtureArgs(p), ...rest });
const eligibilityF = ({ place: p, ...rest }) => eligibility({ place: p, ...fixtureArgs(p), ...rest });
const rankCandidatesF = (candidates, opts) =>
  rankCandidates(candidates.map((c) => ({ ...fixtureArgs(c.place), ...c })), opts);

// focus-lists-spec.md test 1, the bump part (Phase 1). The focus-cadence
// parts of test 1 land with the ranker in Phase 3.
describe('the bump - bumpCapacityLevel', () => {
  test('private-pay producer bumps one row', () => {
    assert.equal(bumpCapacityLevel('low', { privatePay: true }), 'medium');
    assert.equal(bumpCapacityLevel('medium', { privatePay: true }), 'high');
    assert.equal(bumpCapacityLevel('low', { privatePay: false }), 'low');
    assert.equal(bumpCapacityLevel('medium', {}), 'medium');
    assert.equal(bumpCapacityLevel('medium'), 'medium');
  });

  // The Key-account bump is gone (focus-lists-spec.md §3.5). A caller still
  // passing the old input gets no lift rather than an error, and the old
  // bare-boolean form no longer means anything either.
  test('the removed key-account input is ignored', () => {
    assert.equal(bumpCapacityLevel('low', { keyAccount: true }), 'low');
    assert.equal(bumpCapacityLevel('medium', { keyAccount: true }), 'medium');
    assert.equal(bumpCapacityLevel('low', { keyAccount: true, privatePay: true }), 'medium', 'only the private-pay row, not two');
    assert.equal(bumpCapacityLevel('low', true), 'low');
  });

  // Not a missed case: there's no row above high, and a place already on the
  // tightest cadence never needed lifting.
  test('high is a ceiling, not a wrap-around', () => {
    assert.equal(bumpCapacityLevel('high', { privatePay: true }), 'high');
  });

  test('an unrecognized level passes through untouched rather than throwing', () => {
    assert.equal(bumpCapacityLevel(null, { privatePay: true }), null);
    assert.equal(bumpCapacityLevel(undefined, { privatePay: true }), undefined);
  });
});

describe('effectiveCadenceDays - no key-account bump (focus-lists-spec.md test 1, bump part)', () => {
  const base = { recentCompletedCount: 0, relationshipLevel: 'weak', config };

  // Low + weak is 90 days. Under the old flag this read 21 (medium row).
  test('an all-star place gets no cadence lift: all-star is display only', () => {
    const plain = effectiveCadenceDays({ ...base, place: place(), capacityLevel: 'low' });
    const allStar = effectiveCadenceDays({ ...base, place: place({ is_all_star: true }), capacityLevel: 'low' });
    assert.equal(plain, 90);
    assert.equal(allStar, 90);
  });

  // Defence in depth: a row still carrying the pre-rename column (e.g. a
  // stale fixture or a half-migrated DB) must not resurrect the bump.
  test('a place still carrying the old is_key_account field gets no lift either', () => {
    assert.equal(effectiveCadenceDays({ ...base, place: place({ is_key_account: true }), capacityLevel: 'low' }), 90);
    assert.equal(effectiveCadenceDays({ ...base, place: place({ is_key_account: true }), capacityLevel: 'medium' }), 21);
  });

  // The measured case from §3.5: Cheney Ridge and Gateway Vista are medium
  // capacity and move from Weekly (bumped to high) to Every 3 weeks.
  test('a medium/weak former Key account reads Every 3 weeks, not Weekly', () => {
    const cadence = effectiveCadenceDays({ ...base, place: place({ is_all_star: false }), capacityLevel: 'medium' });
    assert.equal(cadence, 21);
    assert.equal(cadenceLabel(cadence), 'Every 3 weeks');
  });

  test('private-pay bump unchanged: low -> medium row, and it stacks with nothing else', () => {
    assert.equal(effectiveCadenceDays({ ...base, place: place(), capacityLevel: 'low', privatePayProducer: true }), 21);
    assert.equal(effectiveCadenceDays({ ...base, place: place({ is_all_star: true }), capacityLevel: 'low', privatePayProducer: true }), 21);
    assert.equal(effectiveCadenceDays({ ...base, place: place(), capacityLevel: 'medium', privatePayProducer: true }), 7);
  });

  test('fatigue still stretches a non-focus cadence', () => {
    assert.equal(
      effectiveCadenceDays({ ...base, place: place(), capacityLevel: 'medium', recentCompletedCount: config.FATIGUE_THRESHOLD }),
      21 * config.FATIGUE_MULTIPLIER
    );
  });

  test('urgency agrees: an all-star waits exactly as long as any other place', () => {
    const args = { lastVisitDate: daysAgo(45), recentCompletedCount: 0, capacityLevel: 'low', relationshipLevel: 'weak', today: TODAY, config };
    assert.equal(urgencyF({ place: place({ is_all_star: true }), ...args }), 45 / 90);
    assert.equal(urgencyF({ place: place(), privatePayProducer: true, ...args }), 45 / 21);
  });

  test('an internal place is never ranked, all-star or not', () => {
    const ranked = rankCandidatesF(
      [{ place: place({ is_internal: true, is_all_star: true, capacity_level: 'high' }), lastVisitDate: daysAgo(100), recentCompletedCount: 0, nextVisitDate: TODAY }],
      { today: TODAY, config }
    );
    assert.equal(ranked.length, 0);
  });
});

describe('cadenceLabel - the tier name IS the cadence', () => {
  test('boundaries', () => {
    assert.equal(cadenceLabel(7), 'Weekly');
    assert.equal(cadenceLabel(10), 'Every 10 days');
    assert.equal(cadenceLabel(14), 'Every 2 weeks');
    assert.equal(cadenceLabel(21), 'Every 3 weeks');
    assert.equal(cadenceLabel(30), 'Monthly');
    assert.equal(cadenceLabel(60), 'Every 2 months');
    assert.equal(cadenceLabel(90), 'Quarterly');
    assert.equal(cadenceLabel(91), 'Quarterly');
    assert.equal(cadenceLabel(10.5), 'Every 2 weeks', 'a fatigue-stretched 7 labels as the stretched number');
  });
});

describe('standing() - the anchor, the end of Infinity', () => {
  test('a never-visited place anchors on created_at and gets a finite ratio', () => {
    const p = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak', created_at: daysAgo(60) }); // cadence 7
    const s = standing({ place: p, lastVisitDate: null, recentCompletedCount: 0, ...fixtureArgs(p), today: TODAY, config });
    assert.equal(s.anchorKind, 'never');
    assert.equal(s.anchor, daysAgo(60));
    assert.equal(s.since, 60);
    assert.equal(s.u, 60 / 7);
    assert.equal(s.dueIn, 7 - 60);
    assert.equal(s.label, 'Weekly');
    assert.equal(urgencyF({ place: p, lastVisitDate: null, recentCompletedCount: 0, today: TODAY, config }), 60 / 7, 'urgency() is standing().u, never Infinity');
  });

  test('a visited place anchors on the last visit, whatever created_at says', () => {
    const p = place({ capacity_status: 'verified', capacity_level: 'medium', relationship_level: 'weak', created_at: daysAgo(400) }); // cadence 21
    const s = standing({ place: p, lastVisitDate: daysAgo(10), recentCompletedCount: 0, ...fixtureArgs(p), today: TODAY, config });
    assert.equal(s.anchorKind, 'visit');
    assert.equal(s.since, 10);
    assert.equal(s.dueIn, 11);
    assert.ok(s.u < 1);
  });

  test('a bare SQLite timestamp created_at is read as UTC, not local time', () => {
    const p = place({ capacity_level: 'high', relationship_level: 'weak', created_at: `${daysAgo(3)} 23:59:00` });
    const s = standing({ place: p, lastVisitDate: null, recentCompletedCount: 0, ...fixtureArgs(p), today: TODAY, config });
    assert.equal(s.since, 3);
  });

  test('no created_at at all anchors on today - just entered the book, not due', () => {
    const p = place({ capacity_level: 'high', relationship_level: 'weak' });
    const s = standing({ place: p, lastVisitDate: null, recentCompletedCount: 0, ...fixtureArgs(p), today: TODAY, config });
    assert.equal(s.since, 0);
    assert.equal(s.u, 0);
    assert.equal(s.dueIn, 7);
  });

  test('fatigue stretches the cadence and the label follows', () => {
    const p = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak' });
    const s = standing({ place: p, lastVisitDate: daysAgo(8), recentCompletedCount: config.FATIGUE_THRESHOLD, ...fixtureArgs(p), today: TODAY, config });
    assert.equal(s.cadence, 7 * config.FATIGUE_MULTIPLIER);
    assert.equal(s.label, cadenceLabel(7 * config.FATIGUE_MULTIPLIER));
  });
});

describe('urgency() / overdue math', () => {
  test('same cadence, more days since last visit -> higher urgency, ranks first', () => {
    const a = place({ capacity_status: 'verified', capacity_level: 'low', relationship_level: 'strong' }); // cadence 90
    const b = place({ capacity_status: 'verified', capacity_level: 'low', relationship_level: 'strong' });

    const uA = urgencyF({ place: a, lastVisitDate: daysAgo(30), recentCompletedCount: 0, today: TODAY, config });
    const uB = urgencyF({ place: b, lastVisitDate: daysAgo(60), recentCompletedCount: 0, today: TODAY, config });

    assert.equal(uA, 30 / 90);
    assert.equal(uB, 60 / 90);
    assert.ok(uB > uA);

    const ranked = rankCandidatesF(
      [
        { place: a, lastVisitDate: daysAgo(30), recentCompletedCount: 0, nextVisitDate: null },
        { place: b, lastVisitDate: daysAgo(60), recentCompletedCount: 0, nextVisitDate: null },
      ],
      { today: TODAY, config }
    );
    assert.equal(ranked[0].place, b);
  });
});

describe('fatigue guard', () => {
  test('stretches cadence by FATIGUE_MULTIPLIER once recentCompletedCount hits the threshold', () => {
    const fatigued = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak' }); // cadence 7
    const fresh = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak' });

    const uFatigued = urgencyF({ place: fatigued, lastVisitDate: daysAgo(8), recentCompletedCount: config.FATIGUE_THRESHOLD, today: TODAY, config });
    const uFresh = urgencyF({ place: fresh, lastVisitDate: daysAgo(8), recentCompletedCount: 1, today: TODAY, config });

    assert.equal(uFatigued, 8 / (7 * config.FATIGUE_MULTIPLIER));
    assert.equal(uFresh, 8 / 7);
    assert.ok(uFatigued < uFresh, 'fatigue should lower urgency relative to an unfatigued place with identical recency');

    const ranked = rankCandidatesF(
      [
        { place: fatigued, lastVisitDate: daysAgo(8), recentCompletedCount: config.FATIGUE_THRESHOLD, nextVisitDate: null },
        { place: fresh, lastVisitDate: daysAgo(8), recentCompletedCount: 1, nextVisitDate: null },
      ],
      { today: TODAY, config }
    );
    assert.equal(ranked[0].place, fresh, 'the unfatigued place should outrank the fatigued one despite identical recency');
  });
});

describe('eligibility() guards', () => {
  test('hard floor: ineligible under HARD_FLOOR_DAYS, eligible at and beyond the boundary', () => {
    const p = place();
    assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: daysAgo(3), lockedElsewhere: false, config }).eligible, false);
    assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: daysAgo(config.HARD_FLOOR_DAYS), lockedElsewhere: false, config }).eligible, true);
    assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: daysAgo(config.HARD_FLOOR_DAYS + 1), lockedElsewhere: false, config }).eligible, true);
  });

  test('snooze: ineligible while snooze_until is today or later, eligible once it has passed', () => {
    const snoozedToday = place({ snooze_until: TODAY });
    const snoozedFuture = place({ snooze_until: daysAgo(-5) });
    const snoozedPast = place({ snooze_until: daysAgo(1) });

    assert.equal(eligibilityF({ place: snoozedToday, today: TODAY, lastVisitDate: null, lockedElsewhere: false, config }).eligible, false);
    assert.equal(eligibilityF({ place: snoozedFuture, today: TODAY, lastVisitDate: null, lockedElsewhere: false, config }).eligible, false);
    assert.equal(eligibilityF({ place: snoozedPast, today: TODAY, lastVisitDate: null, lockedElsewhere: false, config }).eligible, true);
  });

  // --- the not-qualified gate (2026-09-02) ---------------------------------
  //
  // capacityQualified === false means the place told us, or the rep rated,
  // that it does not refer to homecare at all. Generator-only by
  // construction: eligibility() is reached from scheduleGenerator's day
  // builder and scheduleDraft's two candidate-selection paths and nowhere
  // else, so manual planning and "Log a visit" are untouched.
  test('not qualified: excluded from the generator', () => {
    const p = place();
    const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, capacityQualified: false, config });
    assert.equal(result.eligible, false);
    assert.equal(result.reason, 'not_qualified');
  });

  test('not qualified: null and true both stay eligible', () => {
    const p = place();
    // null is the case that matters - it means NOBODY HAS BEEN ASKED, which
    // is every place in the book today. If this ever reads as ineligible the
    // exploration tier has nothing left to propose and the planner goes dark.
    assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, capacityQualified: null, config }).eligible, true);
    assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, capacityQualified: true, config }).eligible, true);
    // Omitted entirely - the parameter defaults to null, so an older caller
    // that has not been taught to pass it cannot accidentally exclude anyone.
    assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, config }).eligible, true);
  });

  test('not qualified: a due commitment bypasses it', () => {
    // Somebody explicitly asked us back on a date. A standing promise
    // outranks a judgment about referral volume - same treatment the hard
    // floor gets, and for the same reason. do_not_visit remains the tool for
    // "drop them even so".
    const p = place();
    const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, nextVisitDate: TODAY, lockedElsewhere: false, capacityQualified: false, config });
    assert.equal(result.eligible, true);
  });

  test('not qualified: do_not_visit still reports first', () => {
    // Precedence, not redundancy: both exclude, but the REASON is what the UI
    // renders, and "you marked this do-not-visit" is the more actionable one.
    const p = place({ do_not_visit: true });
    const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, capacityQualified: false, config });
    assert.equal(result.reason, 'do_not_visit');
  });

  test('do_not_visit always wins, regardless of everything else', () => {
    const p = place({ do_not_visit: true });
    const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, config });
    assert.equal(result.eligible, false);
    assert.equal(result.reason, 'do_not_visit');
  });

  test('do_not_visit with no until date is indefinite', () => {
    const p = place({ do_not_visit: true, do_not_visit_until: null });
    assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, config }).eligible, false);
  });

  test('do_not_visit_until in the future still excludes', () => {
    const p = place({ do_not_visit: true, do_not_visit_until: daysAgo(-5) });
    assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, config }).eligible, false);
  });

  test('do_not_visit_until on today still excludes (boundary is inclusive)', () => {
    const p = place({ do_not_visit: true, do_not_visit_until: TODAY });
    assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, config }).eligible, false);
  });

  test('do_not_visit_until in the past has lapsed - no longer excludes', () => {
    const p = place({ do_not_visit: true, do_not_visit_until: daysAgo(1) });
    assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, config }).eligible, true);
  });

  test('locked-elsewhere guard (pure half of the multi-user collision check)', () => {
    const p = place();
    const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: true, config });
    assert.equal(result.eligible, false);
    assert.equal(result.reason, 'locked_elsewhere');
  });

  // Step 3 of the 2026-08 remediation ticket: a planned (not yet happened)
  // visit consumes the hard floor exactly like a completed one, via its own
  // field - lastVisitDate stays null/whatever it already was, so ranking
  // (urgency/cadence) never sees it, only eligibility does.
  describe('plannedVisitDates guard (FLOOR_PLANNED)', () => {
    test('a planned visit within the floor makes an otherwise-never-visited place ineligible', () => {
      const p = place();
      const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, plannedVisitDates: [daysAgo(2)], lockedElsewhere: false, config });
      assert.equal(result.eligible, false);
      assert.equal(result.reason, 'hard_floor');
    });

    test('eligible at and beyond the boundary, same threshold as a completed visit', () => {
      const p = place();
      assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: null, plannedVisitDates: [daysAgo(config.HARD_FLOOR_DAYS)], lockedElsewhere: false, config }).eligible, true);
      assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: null, plannedVisitDates: [daysAgo(config.HARD_FLOOR_DAYS + 1)], lockedElsewhere: false, config }).eligible, true);
    });

    // The actual bug this ticket had to avoid: a planned visit is routinely
    // dated AFTER `today` (this candidate is being ranked for an earlier day
    // in the window than the place's own planned date). An unsigned day-gap
    // there is a large negative number, which used to satisfy `< HARD_FLOOR_DAYS`
    // unconditionally and would have wrongly blocked every place with ANY
    // planned visit anywhere in the future, no matter how far out.
    test('a planned visit far in the future does not block an otherwise-eligible place', () => {
      const p = place();
      const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, plannedVisitDates: [daysAgo(-30)], lockedElsewhere: false, config });
      assert.equal(result.eligible, true);
    });

    test('a planned visit within the floor, but in the future, still blocks (bidirectional)', () => {
      const p = place();
      const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, plannedVisitDates: [daysAgo(-2)], lockedElsewhere: false, config });
      assert.equal(result.eligible, false);
      assert.equal(result.reason, 'hard_floor');
    });

    test('a due commitment suppresses FLOOR_PLANNED the same way it suppresses a completed floor conflict', () => {
      const p = place();
      const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, nextVisitDate: TODAY, plannedVisitDates: [daysAgo(2)], lockedElsewhere: false, config });
      assert.equal(result.eligible, true);
    });

    test('defaults to [] when omitted - every existing caller/test that never mentions plannedVisitDates is unaffected', () => {
      const p = place();
      assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, config }).eligible, true);
    });
  });

  // Manual Visit Planning spec §7.1/§9 - a planned visit dated EXACTLY today
  // is a same-day duplicate risk, distinct from the nearby-but-not-exact
  // floor case above: a due commitment is allowed to bypass a recency
  // judgment call, but must never bypass an outright same-day duplicate.
  describe('same-day exclusion (Manual Visit Planning §7.1)', () => {
    test('a planned visit dated exactly today makes the place ineligible', () => {
      const p = place();
      const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, plannedVisitDates: [TODAY], lockedElsewhere: false, config });
      assert.equal(result.eligible, false);
      assert.equal(result.reason, 'already_planned_today');
    });

    // The regression this exists to close: without this check running BEFORE
    // commitmentDue, a place with both a due commitment and an
    // already-planned visit today stayed eligible and could be proposed a
    // second time on the very day it's already booked (§9's "does not
    // schedule a second stop" guarantee depends on this).
    test('a due commitment does NOT suppress this, unlike FLOOR_PLANNED on a nearby (non-exact) date', () => {
      const p = place();
      const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, nextVisitDate: TODAY, plannedVisitDates: [TODAY], lockedElsewhere: false, config });
      assert.equal(result.eligible, false);
      assert.equal(result.reason, 'already_planned_today');
    });

    test('a nearby but non-exact planned date is unaffected by this rule - still governed by the ordinary floor check above', () => {
      const p = place();
      const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: null, plannedVisitDates: [daysAgo(2)], lockedElsewhere: false, config });
      assert.equal(result.eligible, false);
      assert.equal(result.reason, 'hard_floor', 'still the ordinary floor reason, not the new same-day one');
    });
  });
});

describe('promises jump the queue (band 0)', () => {
  test('a due next_visit_date outranks even an unverified high-capacity place', () => {
    const committed = place({ capacity_status: 'verified', capacity_level: 'low', relationship_level: 'weak' });
    const unverifiedHigh = place({ capacity_status: 'estimated', capacity_level: 'high' });

    const keyCommitted = rankKeyF({ place: committed, lastVisitDate: daysAgo(10), recentCompletedCount: 0, nextVisitDate: TODAY, today: TODAY, config });
    assert.equal(keyCommitted[0], TIERS.PROMISE);

    const ranked = rankCandidatesF(
      [
        { place: unverifiedHigh, lastVisitDate: null, recentCompletedCount: 0, nextVisitDate: null },
        { place: committed, lastVisitDate: daysAgo(10), recentCompletedCount: 0, nextVisitDate: TODAY },
      ],
      { today: TODAY, config }
    );
    assert.equal(ranked[0].place, committed);
  });

  test('a due commitment bypasses the hard floor - a human asking us back is exactly what the floor is for', () => {
    const p = place({ capacity_status: 'verified', capacity_level: 'medium', relationship_level: 'medium' });

    const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: daysAgo(3), nextVisitDate: TODAY, lockedElsewhere: false, config });
    assert.equal(result.eligible, true, 'a due commitment should override the hard floor, not get silently filtered out');

    const key = rankKeyF({ place: p, lastVisitDate: daysAgo(3), recentCompletedCount: 0, nextVisitDate: TODAY, today: TODAY, config });
    assert.equal(key[0], TIERS.PROMISE, 'and it should land in the top (commitment) tier, not just survive eligibility');
  });

  test('do_not_visit still wins even over a due commitment', () => {
    const p = place({ do_not_visit: true, capacity_status: 'verified', capacity_level: 'medium', relationship_level: 'medium' });

    const result = eligibilityF({ place: p, today: TODAY, lastVisitDate: daysAgo(3), nextVisitDate: TODAY, lockedElsewhere: false, config });
    assert.equal(result.eligible, false);
    assert.equal(result.reason, 'do_not_visit');
  });
});

describe('bands - DUE beats FILL, and within DUE the shortest cadence wins', () => {
  // created_at far enough back that every never-visited fixture is DUE.
  const OLD = daysAgo(400);

  test('a due place always outranks a not-yet-due one, whatever their cadences', () => {
    const dueQuarterly = place({ capacity_status: 'verified', capacity_level: 'low', relationship_level: 'weak' }); // 90
    const notDueWeekly = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak' }); // 7

    const keyDue = rankKeyF({ place: dueQuarterly, lastVisitDate: daysAgo(95), recentCompletedCount: 0, nextVisitDate: null, today: TODAY, config });
    const keyFill = rankKeyF({ place: notDueWeekly, lastVisitDate: daysAgo(6), recentCompletedCount: 0, nextVisitDate: null, today: TODAY, config });
    assert.equal(keyDue[0], TIERS.DUE);
    assert.equal(keyFill[0], TIERS.FILL);

    const ranked = rankCandidatesF(
      [
        { place: notDueWeekly, lastVisitDate: daysAgo(6), recentCompletedCount: 0, nextVisitDate: null },
        { place: dueQuarterly, lastVisitDate: daysAgo(95), recentCompletedCount: 0, nextVisitDate: null },
      ],
      { today: TODAY, config }
    );
    assert.equal(ranked[0].place, dueQuarterly);
  });

  test('within DUE, a shorter cadence beats a larger overdue ratio (Weekly 1.1x > Every-3-weeks 2.8x > Quarterly 3x)', () => {
    const weekly = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak' }); // 7
    const threeWeeks = place({ capacity_status: 'verified', capacity_level: 'medium', relationship_level: 'weak' }); // 21
    const quarterly = place({ capacity_status: 'verified', capacity_level: 'low', relationship_level: 'weak' }); // 90

    const ranked = rankCandidatesF(
      [
        { place: quarterly, lastVisitDate: daysAgo(270), recentCompletedCount: 0, nextVisitDate: null }, // 3.0x
        { place: threeWeeks, lastVisitDate: daysAgo(59), recentCompletedCount: 0, nextVisitDate: null }, // 2.8x
        { place: weekly, lastVisitDate: daysAgo(8), recentCompletedCount: 0, nextVisitDate: null }, // 1.14x
      ],
      { today: TODAY, config }
    );
    assert.deepEqual(ranked.map((c) => c.place), [weekly, threeWeeks, quarterly]);
    assert.ok(ranked.every((c) => c.rankKey[0] === TIERS.DUE));
  });

  test('within one cadence, the more overdue place goes first', () => {
    const a = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak' });
    const b = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak' });
    const ranked = rankCandidatesF(
      [
        { place: a, lastVisitDate: daysAgo(8), recentCompletedCount: 0, nextVisitDate: null },
        { place: b, lastVisitDate: daysAgo(20), recentCompletedCount: 0, nextVisitDate: null },
      ],
      { today: TODAY, config }
    );
    assert.equal(ranked[0].place, b);
  });

  test('place.id is the final deterministic tiebreak, ascending', () => {
    const first = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak', created_at: OLD });
    const second = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak', created_at: OLD });
    const [lower, higher] = first.id < second.id ? [first, second] : [second, first];
    const ranked = rankCandidatesF(
      [
        { place: higher, lastVisitDate: null, recentCompletedCount: 0, nextVisitDate: null },
        { place: lower, lastVisitDate: null, recentCompletedCount: 0, nextVisitDate: null },
      ],
      { today: TODAY, config }
    );
    assert.equal(ranked[0].place, lower);
  });

  test('not knowing capacity does not make a place more urgent - unknown and fresh rank identically', () => {
    const unknown = place({ capacity_status: 'estimated', capacity_level: 'high', relationship_level: 'weak', created_at: OLD });
    const fresh = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak', created_at: OLD });
    const kU = rankKeyF({ place: unknown, lastVisitDate: null, recentCompletedCount: 0, nextVisitDate: null, today: TODAY, config });
    const kF = rankKeyF({ place: fresh, lastVisitDate: null, recentCompletedCount: 0, nextVisitDate: null, today: TODAY, config });
    assert.deepEqual(kU.slice(0, 3), kF.slice(0, 3), 'same band, same cadence, same ratio - only the id differs');
  });

  test('a never-visited Quarterly place is NOT due until its cadence has passed since it entered the book - no rescue, no Infinity', () => {
    const church = place({ capacity_status: 'estimated', capacity_level: 'low', relationship_level: 'weak', created_at: daysAgo(60) }); // 90
    const key = rankKeyF({ place: church, lastVisitDate: null, recentCompletedCount: 0, nextVisitDate: null, today: TODAY, config });
    assert.equal(key[0], TIERS.FILL);
    assert.equal(-key[1], 30, 'due in 30 days');
  });

  test('an all-star that is not yet due is fill like anything else - it is a label, not a band', () => {
    const key = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak', is_all_star: true });
    assert.equal(rankKeyF({ place: key, lastVisitDate: daysAgo(3), recentCompletedCount: 0, nextVisitDate: null, today: TODAY, config })[0], TIERS.FILL);
  });
});

describe('FILL - soonest due first', () => {
  test('a Weekly place due in 3 days sorts before a Quarterly place due in 5', () => {
    const weekly = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak' }); // 7
    const quarterly = place({ capacity_status: 'verified', capacity_level: 'low', relationship_level: 'weak' }); // 90
    const ranked = rankCandidatesF(
      [
        { place: quarterly, lastVisitDate: daysAgo(85), recentCompletedCount: 0, nextVisitDate: null }, // due in 5
        { place: weekly, lastVisitDate: daysAgo(4), recentCompletedCount: 0, nextVisitDate: null }, // due in 3 - but under the 5-day floor!
      ],
      { today: TODAY, config }
    );
    // The weekly place at 4 days is under HARD_FLOOR_DAYS and gets filtered,
    // so this checks the floor still applies to fill. Re-run with a floor-clear wait.
    assert.deepEqual(ranked.map((c) => c.place), [quarterly]);

    const ranked2 = rankCandidatesF(
      [
        { place: quarterly, lastVisitDate: daysAgo(83), recentCompletedCount: 0, nextVisitDate: null }, // due in 7
        { place: weekly, lastVisitDate: daysAgo(5), recentCompletedCount: 0, nextVisitDate: null }, // due in 2, floor-clear
      ],
      { today: TODAY, config }
    );
    assert.deepEqual(ranked2.map((c) => c.place), [weekly, quarterly]);
    assert.ok(ranked2.every((c) => c.rankKey[0] === TIERS.FILL));
  });

  test('equal dueIn breaks toward the shorter cadence, then the lower id', () => {
    const weekly = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak' }); // 7, visited 5 ago -> due in 2
    const threeWeeks = place({ capacity_status: 'verified', capacity_level: 'medium', relationship_level: 'weak' }); // 21, visited 19 ago -> due in 2
    const ranked = rankCandidatesF(
      [
        { place: threeWeeks, lastVisitDate: daysAgo(19), recentCompletedCount: 0, nextVisitDate: null },
        { place: weekly, lastVisitDate: daysAgo(5), recentCompletedCount: 0, nextVisitDate: null },
      ],
      { today: TODAY, config }
    );
    assert.equal(ranked[0].place, weekly);
  });
});

describe('explain() - the why behind a rank', () => {
  test('due, never visited', () => {
    const p = place({ capacity_status: 'estimated', capacity_level: 'high', relationship_level: 'weak', created_at: daysAgo(60) });
    const e = explain({ place: p, lastVisitDate: null, recentCompletedCount: 0, nextVisitDate: null, ...fixtureArgs(p), today: TODAY, config });
    assert.equal(e.band, 'due');
    assert.equal(e.cadenceLabel, 'Weekly');
    assert.equal(e.anchorKind, 'never');
    assert.equal(e.since, 60);
    assert.equal(e.firstVisit, true);
    assert.equal(e.promiseDate, null);
  });

  test('due, visited', () => {
    const p = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak' });
    const e = explain({ place: p, lastVisitDate: daysAgo(12), recentCompletedCount: 0, nextVisitDate: null, ...fixtureArgs(p), today: TODAY, config });
    assert.equal(e.band, 'due');
    assert.equal(e.anchorKind, 'visit');
    assert.equal(e.since, 12);
    assert.equal(e.firstVisit, false);
  });

  test('fill', () => {
    const p = place({ capacity_status: 'verified', capacity_level: 'low', relationship_level: 'weak', created_at: daysAgo(60) });
    const e = explain({ place: p, lastVisitDate: null, recentCompletedCount: 0, nextVisitDate: null, ...fixtureArgs(p), today: TODAY, config });
    assert.equal(e.band, 'fill');
    assert.equal(e.cadenceLabel, 'Quarterly');
    assert.equal(e.dueIn, 30);
  });

  test('promise', () => {
    const p = place({ capacity_status: 'verified', capacity_level: 'low', relationship_level: 'weak' });
    const e = explain({ place: p, lastVisitDate: daysAgo(10), recentCompletedCount: 0, nextVisitDate: daysAgo(2), ...fixtureArgs(p), today: TODAY, config });
    assert.equal(e.band, 'promise');
    assert.equal(e.promiseDate, daysAgo(2));
  });

  test('rankCandidates attaches explain and rankKey to every survivor', () => {
    const p = place({ capacity_status: 'verified', capacity_level: 'high', relationship_level: 'weak' });
    const ranked = rankCandidatesF([{ place: p, lastVisitDate: daysAgo(12), recentCompletedCount: 0, nextVisitDate: null }], { today: TODAY, config });
    assert.equal(ranked[0].explain.band, 'due');
    assert.equal(ranked[0].rankKey[0], TIERS.DUE);
  });
});

describe('eligibility() - internal places', () => {
  test('internal is ineligible above everything, even a due promise', () => {
    const p = place({ is_internal: true });
    const r = eligibilityF({ place: p, today: TODAY, lastVisitDate: daysAgo(100), nextVisitDate: TODAY, lockedElsewhere: false, config });
    assert.equal(r.eligible, false);
    assert.equal(r.reason, 'internal');
  });

  test('internal reports before do_not_visit', () => {
    const p = place({ is_internal: true, do_not_visit: true });
    assert.equal(eligibilityF({ place: p, today: TODAY, lastVisitDate: null, lockedElsewhere: false, config }).reason, 'internal');
  });
});

describe('ordering determinism', () => {
  test('ordering is deterministic across repeated runs and independent of input array order, on identical data', () => {
    const places = ['low', 'medium', 'high', 'low', 'medium', 'high', 'low'].map((level, i) =>
      place({ capacity_status: 'estimated', capacity_level: level, created_at: daysAgo(30 + i * 20) })
    );
    const candidates = places.map((p) => ({ place: p, lastVisitDate: null, recentCompletedCount: 0, nextVisitDate: null }));

    const runA = rankCandidatesF(candidates, { today: TODAY, config }).map((c) => c.place.id);
    const runB = rankCandidatesF([...candidates].reverse(), { today: TODAY, config }).map((c) => c.place.id);
    const runC = rankCandidatesF([...candidates], { today: TODAY, config }).map((c) => c.place.id);

    assert.deepEqual(runB, runA, 'reversing the input order must not change the output order');
    assert.deepEqual(runC, runA, 'repeated runs over identical data must produce identical order');
  });

  test('compareRankKeys handles the 2-element promise key alongside the 4-element band keys', () => {
    const promiseKey = [TIERS.PROMISE, 3];
    const dueIdTwo = [TIERS.DUE, -7, 1.5, -2];
    const dueIdOne = [TIERS.DUE, -7, 1.5, -1];
    assert.ok(compareRankKeys(promiseKey, dueIdTwo) < 0, 'lower band always wins regardless of key length');
    assert.ok(compareRankKeys(dueIdTwo, dueIdOne) > 0, 'band, cadence and ratio tied -> the smaller place.id sorts first');
  });
});
