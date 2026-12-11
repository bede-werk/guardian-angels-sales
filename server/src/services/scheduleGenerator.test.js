const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const defaultVisitTypesConfig = require('../config/visitTypes');
const defaultRouteOptimizerConfig = require('../config/routeOptimizer');
const { estimateDriveMinutes } = require('./driveTime');
const { TIERS } = require('./schedulingEngine');
const defaultSchedulingConfig = require('../config/scheduling');
const { fillDayFromZone, generateDraft, orderedZones, outOfZoneCommitments } = require('./scheduleGenerator');

// 2026-07-13 is a Monday (independently verified via day-of-year math).
const TODAY = '2026-07-13';

const DOWNTOWN = { lat: 40.8136, lng: -96.7026 };
const EAST_LINCOLN = { lat: 40.8140, lng: -96.6200 };
const SOUTHWEST_LINCOLN = { lat: 40.7550, lng: -96.7700 };

// Test-only helper: builds `n` explicit { date, hoursPerDay } entries for
// generateDraft, one per weekday starting the day after `from` - mirrors the
// date list a caller (scheduleDraft.js) would hand in after the user picks
// weekday dates on the calendar. Weekday-only (not calendar-day) so existing
// test assertions about specific resulting dates stay valid; generateDraft
// itself no longer knows or cares about weekdays vs weekends.
function mkDays(n, hoursPerDay, { from = TODAY } = {}) {
  const days = [];
  let cursor = from;
  while (days.length < n) {
    const [y, m, d] = cursor.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + 1);
    cursor = dt.toISOString().slice(0, 10);
    if (dt.getUTCDay() >= 1 && dt.getUTCDay() <= 5) days.push({ date: cursor, hoursPerDay });
  }
  return days;
}

function place(id, overrides = {}) {
  return {
    id,
    name: `Place ${id}`,
    region: 'East Lincoln',
    lat: EAST_LINCOLN.lat,
    lng: EAST_LINCOLN.lng,
    capacity_level: 'medium',
    capacity_status: 'estimated',
    relationship_level: 'weak',
    do_not_visit: false,
    snooze_until: null,
    capacity_seed: null,
    // No created_at by default: a never-visited fixture anchors on the day
    // being ranked (standing() in schedulingEngine.js), so it is FILL with
    // dueIn = its full cadence, and shorter cadences sort first among
    // them. Tests that need a never-visited place to be DUE set created_at.
    ...overrides,
  };
}

// Production builds candidates in buildCandidatePool, which attaches the
// COMPUTED capacityLevel/capacityConfidence/relationshipLevel explicitly - the
// generator has no fallback to a place column any more (those columns were
// dropped in 20260825000000). The place() fixture above keeps the old column
// names as readable shorthand, and this is the one place that translates them
// into the explicit fields real candidates carry. Anything in `overrides`
// still wins, since it is spread last.
function candidate(p, overrides = {}) {
  return {
    place: p,
    capacityLevel: p.capacity_level,
    capacityConfidence: p.capacity_status === 'estimated' ? 'unknown' : 'fresh',
    relationshipLevel: p.relationship_level,
    lastVisitDate: null,
    recentCompletedCount: 0,
    nextVisitDate: null,
    lockedElsewhere: false,
    ...overrides,
  };
}

// A stub optimizeRoute that just puts stops in reverse of whatever order
// they're given, with a flat legMinutes for every leg - deterministic and
// distinguishable from packTimeBlock's rank-order fallback, so tests can
// prove fillDayFromZone actually used the optimizer's answer.
function reversingOptimizer(legMinutes = 10) {
  return async ({ stops }) => ({
    orderedStops: [...stops].reverse(),
    legMinutes: stops.map(() => legMinutes),
  });
}

describe('fillDayFromZone', () => {
  test('packs only in-zone candidates, preserving rank order', async () => {
    const c1 = candidate(place(1, { region: 'East Lincoln' }));
    const c2 = candidate(place(2, { region: 'Southwest Lincoln' }));
    const c3 = candidate(place(3, { region: 'East Lincoln' }));

    const result = await fillDayFromZone({
      candidates: [c1, c2, c3],
      zone: 'East Lincoln',
      homeBase: DOWNTOWN,
      budgetMinutes: 1000,
    });

    assert.deepEqual(result.stops.map((s) => s.place_id), [1, 3]);
  });

  test('returns empty stops with full remainingMinutes when the zone has no candidates', async () => {
    const c1 = candidate(place(1, { region: 'East Lincoln' }));
    const result = await fillDayFromZone({ candidates: [c1], zone: 'Nowhere', homeBase: DOWNTOWN, budgetMinutes: 100 });
    assert.deepEqual(result.stops, []);
    assert.equal(result.totalMinutes, 0);
    assert.equal(result.remainingMinutes, 100);
  });

  test("resolves each stop's visitType by capacity level once capacity is declared, falling back to DEFAULT_VISIT_TYPE for an unrecognized level", async () => {
    const c1 = candidate(place(1, { capacity_status: 'verified', capacity_level: 'high' }));
    const c2 = candidate(place(2, { capacity_status: 'verified', capacity_level: null }));

    const result = await fillDayFromZone({ candidates: [c1, c2], zone: 'East Lincoln', homeBase: DOWNTOWN, budgetMinutes: 1000 });

    assert.equal(result.stops[0].visitType, 'working_visit');
    assert.equal(result.stops[1].visitType, defaultVisitTypesConfig.DEFAULT_VISIT_TYPE);
  });

  test('a place whose capacity has not been declared yet always defaults to pre_qualification, regardless of capacity level', async () => {
    const unqualified = candidate(place(1, { capacity_status: 'estimated', capacity_level: 'high' }));
    const qualified = candidate(place(2, { capacity_status: 'verified', capacity_level: 'high' }));

    const result = await fillDayFromZone({ candidates: [unqualified, qualified], zone: 'East Lincoln', homeBase: DOWNTOWN, budgetMinutes: 1000 });

    const stopsById = Object.fromEntries(result.stops.map((s) => [s.place_id, s]));
    assert.equal(stopsById[1].visitType, 'pre_qualification', 'capacity not yet declared should force pre_qualification regardless of capacity_level');
    assert.equal(stopsById[2].visitType, 'working_visit', 'once capacity is declared, the capacity-level default applies');
  });

  test("chains drive time from homeBase for the first stop", async () => {
    const c1 = candidate(place(1, { region: 'East Lincoln', lat: EAST_LINCOLN.lat, lng: EAST_LINCOLN.lng }));
    const result = await fillDayFromZone({ candidates: [c1], zone: 'East Lincoln', homeBase: DOWNTOWN, budgetMinutes: 1000 });
    assert.equal(result.stops[0].driveMinutes, estimateDriveMinutes(DOWNTOWN, EAST_LINCOLN, {}));
  });

  describe('with optimizeRoute (phase 5)', () => {
    test('uses the optimizer\'s order and leg minutes instead of rank-order/haversine', async () => {
      const c1 = candidate(place(1, { region: 'East Lincoln' }));
      const c2 = candidate(place(2, { region: 'East Lincoln' }));

      const result = await fillDayFromZone({
        candidates: [c1, c2],
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 1000,
        optimizeRoute: reversingOptimizer(7),
      });

      assert.deepEqual(result.stops.map((s) => s.place_id), [2, 1], 'reversingOptimizer should flip rank order');
      assert.ok(result.stops.every((s) => s.driveMinutes === 7));
    });

    test('falls back to packTimeBlock (rank order + haversine) when the optimizer returns null', async () => {
      const c1 = candidate(place(1, { region: 'East Lincoln' }));
      const c2 = candidate(place(2, { region: 'East Lincoln' }));
      const failingOptimizer = async () => null;

      const result = await fillDayFromZone({
        candidates: [c1, c2],
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 1000,
        optimizeRoute: failingOptimizer,
      });

      assert.deepEqual(result.stops.map((s) => s.place_id), [1, 2], 'unoptimized fallback should preserve rank order');
    });

    test('caps the optimizer input pool at routeOptimizerConfig.MAX_OPTIMIZE_STOPS', async () => {
      // A generous budget means the top-up pass will keep calling the
      // optimizer with progressively larger stop sets after the initial
      // call - capture only the FIRST call to isolate the pool-cap behavior
      // itself from top-up's separate, intentional reach-past-the-cap logic.
      const candidates = Array.from({ length: 5 }, (_, i) => candidate(place(i + 1, { region: 'East Lincoln' })));
      let firstCallStopCount = null;
      const capturingOptimizer = async ({ stops }) => {
        if (firstCallStopCount === null) firstCallStopCount = stops.length;
        return { orderedStops: stops, legMinutes: stops.map(() => 5) };
      };

      await fillDayFromZone({
        candidates,
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 1000,
        optimizeRoute: capturingOptimizer,
        routeOptimizerConfig: { MAX_OPTIMIZE_STOPS: 3 },
      });

      assert.equal(firstCallStopCount, 3, 'only the top 3 rank-ordered candidates should be offered to the initial optimize call');
    });

    test('tops up leftover budget with the next-best-ranked candidate beyond the pool cap', async () => {
      // 4 same-zone drop_in candidates (each a 16min block: 1min flat drive +
      // 7 visit + 3 prep + 5 data-entry), cap of 2 for the initial optimize
      // call. Budget of 50 fits exactly 3 blocks (48) but not 4 (64) - the
      // top-up pass should reach past the pool cap to pull candidate 3 in,
      // then reject candidate 4 once it no longer fits.
      const candidates = Array.from({ length: 4 }, (_, i) => candidate(place(i + 1, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' })));
      const optimizer = async ({ stops }) => ({ orderedStops: stops, legMinutes: stops.map(() => 1) });

      const result = await fillDayFromZone({
        candidates,
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 50,
        optimizeRoute: optimizer,
        routeOptimizerConfig: { MAX_OPTIMIZE_STOPS: 2, MIN_TOPUP_MINUTES: 1 },
      });

      assert.deepEqual(result.stops.map((s) => s.place_id).sort(), [1, 2, 3], 'top-up should pull candidate 3 in beyond the pool cap of 2, but reject candidate 4 once the budget is exhausted');
    });

    test('does not attempt a top-up re-optimize call once remainingMinutes drops below MIN_TOPUP_MINUTES', async () => {
      const candidates = Array.from({ length: 2 }, (_, i) => candidate(place(i + 1, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'high' })));
      let calls = 0;
      const optimizer = async ({ stops }) => {
        calls += 1;
        return { orderedStops: stops, legMinutes: stops.map(() => 0) };
      };
      const workingVisitBlock = defaultVisitTypesConfig.VISIT_TYPES.working_visit.minutes + defaultVisitTypesConfig.PREP_MINUTES + defaultVisitTypesConfig.DATA_ENTRY_MINUTES;

      await fillDayFromZone({
        candidates,
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: workingVisitBlock, // exactly enough for one stop, 0 leftover
        optimizeRoute: optimizer,
        routeOptimizerConfig: { MAX_OPTIMIZE_STOPS: 1, MIN_TOPUP_MINUTES: 1 },
      });

      assert.equal(calls, 1, 'only the initial optimize call should happen; top-up should never fire with 0 remainingMinutes left');
    });

    test('never regresses: a candidate that would shrink the packed set after re-optimizing is rejected', async () => {
      const c1 = candidate(place(1, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' }));
      const c2 = candidate(place(2, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' }));

      // First call (the initial optimize) packs both fine; the top-up pass's
      // re-optimize call reports a huge leg time that blows the budget,
      // which would otherwise trim the packed set back down to 0 or 1.
      let call = 0;
      const optimizer = async ({ stops }) => {
        call += 1;
        if (call === 1) return { orderedStops: stops, legMinutes: stops.map(() => 1) };
        return { orderedStops: stops, legMinutes: stops.map(() => 9999) };
      };

      const result = await fillDayFromZone({
        candidates: [c1, c2],
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 1000,
        optimizeRoute: optimizer,
        routeOptimizerConfig: { MAX_OPTIMIZE_STOPS: 1, MIN_TOPUP_MINUTES: 1 },
      });

      assert.equal(result.stops.length, 1, 'the regressive re-optimize result should be rejected, keeping the original single packed stop');
    });

    // Before 2026-12-10 this test pinned the opposite: the optimizer put the
    // commitment last, the tight budget cut it, and droppedCommitments
    // reported it. A due promise (and a rep's due focus place) is now
    // protected - see fillDayFromZone's PROTECTED STOPS note - so the
    // lower-ranked stop gives way instead.
    test('a commitment the optimizer sequences last is kept; the lower-ranked stop gives way', async () => {
      const commitmentPlace = candidate(place(1, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' }), { rankKey: [TIERS.PROMISE, 5] });
      const otherPlace = candidate(place(2, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' }));
      const reorderingOptimizer = async ({ stops }) => ({ orderedStops: [...stops].reverse(), legMinutes: stops.map(() => 1) });

      const result = await fillDayFromZone({
        candidates: [commitmentPlace, otherPlace],
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 16, // fits exactly one drop_in block (1 drive + 7 + 3 + 5), not two
        optimizeRoute: reorderingOptimizer,
        routeOptimizerConfig: { MIN_TOPUP_MINUTES: 1000 },
      });

      assert.deepEqual(result.stops.map((s) => s.place_id), [1]);
      assert.deepEqual(result.droppedCommitments, []);
    });

    test('droppedCommitments still surfaces a promise when the protected stops cannot all fit on their own', async () => {
      const promiseA = candidate(place(1, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' }), { rankKey: [TIERS.PROMISE, 9] });
      const promiseB = candidate(place(2, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' }), { rankKey: [TIERS.PROMISE, 5] });
      const reorderingOptimizer = async ({ stops }) => ({ orderedStops: [...stops].reverse(), legMinutes: stops.map(() => 1) });

      const result = await fillDayFromZone({
        candidates: [promiseA, promiseB],
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 16,
        optimizeRoute: reorderingOptimizer,
        routeOptimizerConfig: { MIN_TOPUP_MINUTES: 1000 },
      });

      assert.equal(result.stops.length, 1);
      assert.equal(result.droppedCommitments.length, 1, 'one promise had to go, and it is reported, not silently lost');
    });

    test('a due focus place the optimizer sequences last is kept: the lowest-ranked pool stops give way first', async () => {
      const low = (id) => place(id, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' });
      const focus = candidate(low(1), { rankKey: [TIERS.FOCUS, -7, 2, -1] });
      const pool = [2, 3, 4].map((id) => candidate(low(id), { rankKey: [TIERS.DUE, -7, 2, -id] }));
      // Always routes the focus place last, as the real optimizer did for
      // Bridge to Better Living at the edge of its zone.
      const focusLast = async ({ stops }) => {
        const order = [...stops.filter((st) => st.place_id !== 1), ...stops.filter((st) => st.place_id === 1)];
        return { orderedStops: order, legMinutes: order.map(() => 1) };
      };

      const result = await fillDayFromZone({
        candidates: [focus, ...pool],
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 32, // two drop_in blocks
        optimizeRoute: focusLast,
        routeOptimizerConfig: { MIN_TOPUP_MINUTES: 1000 },
      });

      assert.deepEqual(result.stops.map((s) => s.place_id).sort(), [1, 2], 'the focus place plus the best-ranked pool stop; 3 and 4 gave way');
    });

    test('top-up never trades a protected stop for more stops', async () => {
      const low = (id) => place(id, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' });
      const focus = candidate(low(1), { rankKey: [TIERS.FOCUS, -7, 2, -1] });
      const pool = [2, 3].map((id) => candidate(low(id), { rankKey: [TIERS.DUE, -7, 2, -id] }));
      // The focus place goes last, and its leg gets long once it has company -
      // so the top-up trial [2, 3, focus] fits two stops but not the focus one.
      const optimizer = async ({ stops }) => {
        const order = [...stops.filter((st) => st.place_id !== 1).reverse(), ...stops.filter((st) => st.place_id === 1)];
        return { orderedStops: order, legMinutes: order.map((st) => (st.place_id === 1 && stops.length > 1 ? 30 : 1)) };
      };

      const result = await fillDayFromZone({
        candidates: [focus, ...pool],
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 50,
        optimizeRoute: optimizer,
        // Only the focus place goes in first; top-up then offers 2 and 3.
        routeOptimizerConfig: { MAX_OPTIMIZE_STOPS: 1, MIN_TOPUP_MINUTES: 1 },
      });

      assert.deepEqual(result.stops.map((s) => s.place_id), [1], 'two pool stops are not worth the focus place');
    });

    test('droppedCommitments is empty when nothing was dropped', async () => {
      const commitmentPlace = candidate(place(1, { region: 'East Lincoln' }), { rankKey: [TIERS.PROMISE, 5] });
      const result = await fillDayFromZone({
        candidates: [commitmentPlace],
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 1000,
        optimizeRoute: reversingOptimizer(5),
      });
      assert.deepEqual(result.droppedCommitments, []);
    });

    test('topUpDay stops growing the packed set once MAX_TOPUP_STOPS is hit, even with budget and candidates left', async () => {
      const candidates = Array.from({ length: 6 }, (_, i) => candidate(place(i + 1, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' })));
      const optimizer = async ({ stops }) => ({ orderedStops: stops, legMinutes: stops.map(() => 1) });

      const result = await fillDayFromZone({
        candidates,
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 1000, // generous - budget alone would fit all 6
        optimizeRoute: optimizer,
        routeOptimizerConfig: { MAX_OPTIMIZE_STOPS: 2, MAX_TOPUP_STOPS: 3, MIN_TOPUP_MINUTES: 1 },
      });

      assert.equal(result.stops.length, 3, 'top-up should stop growing the packed set once MAX_TOPUP_STOPS is hit, even though budget and candidates remain');
    });

    test('a candidate that fails to fit after re-optimizing is skipped, not treated as the end of top-up', async () => {
      // Candidate 3 is deliberately "bad" (the optimizer reports it blows
      // the budget); candidate 4 is "good" (fits fine). Top-up should skip
      // 3 and still pick up 4, rather than giving up the moment 3 fails.
      const candidates = Array.from({ length: 4 }, (_, i) => candidate(place(i + 1, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' })));
      const optimizer = async ({ stops }) => {
        const includesBadCandidate = stops.some((s) => s.place_id === 3);
        return { orderedStops: stops, legMinutes: stops.map(() => (includesBadCandidate ? 9999 : 1)) };
      };

      const result = await fillDayFromZone({
        candidates,
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 50, // fits 3 cheap (16min) stops, never one that includes candidate 3's blown-up leg time
        optimizeRoute: optimizer,
        routeOptimizerConfig: { MAX_OPTIMIZE_STOPS: 2, MIN_TOPUP_MINUTES: 1 },
      });

      assert.deepEqual(result.stops.map((s) => s.place_id).sort(), [1, 2, 4], 'candidate 3 should be skipped without blocking candidate 4 from being tried');
    });

    test('skips a network call for a candidate whose own visit type cannot fit the remaining budget', async () => {
      const cheap = candidate(place(1, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' }));
      const tooLong = candidate(place(2, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'high' }));

      let topUpCalls = 0;
      const optimizer = async ({ stops }) => {
        if (stops.length > 1) topUpCalls += 1; // only count calls beyond the initial single-candidate optimize
        return { orderedStops: stops, legMinutes: stops.map(() => 1) };
      };

      await fillDayFromZone({
        candidates: [cheap, tooLong],
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 20, // room for the drop_in (16min) plus a sliver, nowhere near working_visit's 39min block
        optimizeRoute: optimizer,
        routeOptimizerConfig: { MAX_OPTIMIZE_STOPS: 1, MIN_TOPUP_MINUTES: 1 },
      });

      assert.equal(topUpCalls, 0, 'the presentation candidate should be ruled out locally, without spending a network call to discover it');
    });

    test('batches multiple leftover candidates into one re-optimize call instead of one call per stop', async () => {
      // 5 same-zone drop_in candidates, cap of 2 for the initial call. A
      // generous budget means all 3 leftover candidates can plausibly fit
      // together - top-up should fold them into ONE re-optimize call
      // rather than three separate one-at-a-time round-trips.
      const candidates = Array.from({ length: 5 }, (_, i) => candidate(place(i + 1, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' })));
      let topUpCallCount = 0;
      let lastBatchSize = 0;
      const optimizer = async ({ stops }) => {
        if (stops.length > 2) { topUpCallCount += 1; lastBatchSize = stops.length; }
        return { orderedStops: stops, legMinutes: stops.map(() => 1) };
      };

      const result = await fillDayFromZone({
        candidates,
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 1000,
        optimizeRoute: optimizer,
        routeOptimizerConfig: { MAX_OPTIMIZE_STOPS: 2, MIN_TOPUP_MINUTES: 1 },
      });

      assert.equal(result.stops.length, 5, 'all 5 candidates should end up packed');
      assert.equal(topUpCallCount, 1, 'top-up should fold all 3 leftover candidates into ONE re-optimize call, not three');
      assert.equal(lastBatchSize, 5, 'that one call should include all 5 stops (2 already-packed + 3 batched in)');
    });

    test('a batch candidate that would overflow the batch total is skipped in favor of a cheaper later one, within the same round', async () => {
      // candidate 2 (working_visit, 39min block) would blow the batch total
      // on its own; candidates 3 and 4 (drop_in, 16min blocks) are cheaper
      // and rank-ordered right behind it - the batch builder should skip 2
      // and still include 3 and 4 in the same round.
      const candidates = [
        candidate(place(1, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' })),
        candidate(place(2, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'high' })),
        candidate(place(3, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' })),
        candidate(place(4, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' })),
      ];
      const optimizer = async ({ stops }) => ({ orderedStops: stops, legMinutes: stops.map(() => 1) });

      const result = await fillDayFromZone({
        candidates,
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 50, // fits candidate 1 (16min) + two more 16min drop_ins (48 total), never candidate 2's 39min working_visit block
        optimizeRoute: optimizer,
        routeOptimizerConfig: { MAX_OPTIMIZE_STOPS: 1, MIN_TOPUP_MINUTES: 1 },
      });

      assert.deepEqual(result.stops.map((s) => s.place_id).sort(), [1, 3, 4], 'candidate 2 should be skipped in favor of the cheaper candidates 3 and 4 in the same batch');
    });

    test('threads driveConfig through to optimizeRoute so a MIN_DRIVE_MINUTES override applies on the optimized path too', async () => {
      const c1 = candidate(place(1, { region: 'East Lincoln' }));
      let receivedDriveConfig = null;
      const capturingOptimizer = async ({ stops }, config, driveConfig) => {
        receivedDriveConfig = driveConfig;
        return { orderedStops: stops, legMinutes: stops.map(() => 1) };
      };

      await fillDayFromZone({
        candidates: [c1],
        zone: 'East Lincoln',
        homeBase: DOWNTOWN,
        budgetMinutes: 1000,
        driveConfig: { MIN_DRIVE_MINUTES: 15 },
        optimizeRoute: capturingOptimizer,
      });

      assert.equal(receivedDriveConfig.MIN_DRIVE_MINUTES, 15, 'driveConfig should reach optimizeRoute, not just the haversine fallback path');
    });
  });
});

describe('orderedZones - by due weight (rotation-spec.md §3.4)', () => {
  // Hand-built rank keys: [band, -cadence, ratio, -id] for DUE, [band, -dueIn, -cadence, -id] for FILL.
  const due = (id, region, cadence) => candidate(place(id, { region }), { rankKey: [TIERS.DUE, -cadence, 2, -id], explain: { band: 'due', cadenceDays: cadence } });
  const fill = (id, region, dueIn) => candidate(place(id, { region }), { rankKey: [TIERS.FILL, -dueIn, -21, -id], explain: { band: 'fill', cadenceDays: 21 } });
  const promise = (id, region) => candidate(place(id, { region }), { rankKey: [TIERS.PROMISE, 3], explain: { band: 'promise', cadenceDays: 21 } });

  test('with nothing due, dedupes regions in rank order, first-encountered wins', () => {
    const ranked = [fill(1, 'East Lincoln', 3), fill(2, 'South Lincoln', 4), fill(3, 'East Lincoln', 5), fill(4, 'Southeast Lincoln', 6)];
    assert.deepEqual(orderedZones(ranked), ['East Lincoln', 'South Lincoln', 'Southeast Lincoln']);
  });

  test('one due Weekly place (12.9) beats two due Every-3-weeks places (8.6)', () => {
    const ranked = [due(1, 'A', 21), due(2, 'A', 21), due(3, 'B', 7)];
    assert.equal(orderedZones(ranked)[0], 'B');
  });

  test('three due Every-3-weeks places tie one due Weekly place and break toward the top-ranked candidate\'s region', () => {
    const ranked = [due(1, 'A', 21), due(2, 'A', 21), due(3, 'A', 21), due(4, 'B', 7)];
    assert.equal(orderedZones(ranked)[0], 'A', 'tie at 12.86 - A appears first in rank order');
    const reversed = [due(4, 'B', 7), due(1, 'A', 21), due(2, 'A', 21), due(3, 'A', 21)];
    assert.equal(orderedZones(reversed)[0], 'B');
  });

  test('a due promise overrides the score', () => {
    const ranked = [promise(1, 'C'), due(2, 'A', 7), due(3, 'A', 7), due(4, 'A', 7)];
    assert.deepEqual(orderedZones(ranked), ['C', 'A']);
  });

  test('fill candidates never add weight, but their regions stay on the menu after the due ones', () => {
    const ranked = [fill(1, 'A', 2), due(2, 'B', 90)];
    assert.deepEqual(orderedZones(ranked), ['B', 'A']);
  });

  test('ZONE_WEIGHT_BASE scales every region together and never changes the winner', () => {
    const ranked = [due(1, 'A', 21), due(2, 'A', 21), due(3, 'B', 7)];
    assert.equal(orderedZones(ranked, { ZONE_WEIGHT_BASE: 7 })[0], 'B');
    assert.equal(orderedZones(ranked, { ZONE_WEIGHT_BASE: 1000 })[0], 'B');
  });

  test('empty input yields an empty list', () => {
    assert.deepEqual(orderedZones([]), []);
  });

  test('a candidate with no region is skipped rather than producing a blank zone', () => {
    const ranked = [candidate(place(1, { region: null })), candidate(place(2, { region: 'East Lincoln' }))];
    assert.deepEqual(orderedZones(ranked), ['East Lincoln']);
  });
});

describe('outOfZoneCommitments', () => {
  test('a commitment in a zone that is NOT selected is surfaced, even though it was never a candidate for the selected zone at all', () => {
    // This is the case fillDayFromZone's own droppedCommitments can't see -
    // it only ever looks in-zone. A rep using "Somewhere else" to move from
    // zone A to zone B must still be told zone A's promise didn't get kept
    // today, not have it silently vanish because it was never considered.
    const commitmentInA = candidate(place(1, { region: 'Zone A' }), { rankKey: [TIERS.PROMISE, 5] });
    const maintenanceInB = candidate(place(2, { region: 'Zone B' }), { rankKey: [TIERS.FILL, -20, -21, -2] }); // an ordinary not-yet-due stop

    const result = outOfZoneCommitments([commitmentInA, maintenanceInB], 'Zone B');

    assert.deepEqual(result.map((s) => s.place_id), [1], 'the commitment in the non-selected zone should be surfaced as dropped');
  });

  test('a commitment IN the selected zone is not included here - fillDayFromZone\'s own droppedCommitments covers that case', () => {
    const commitmentInB = candidate(place(1, { region: 'Zone B' }), { rankKey: [TIERS.PROMISE, 5] });
    assert.deepEqual(outOfZoneCommitments([commitmentInB], 'Zone B'), []);
  });

  test('a non-commitment candidate in a different zone is not surfaced - only commitments count as a dropped promise', () => {
    const maintenanceInA = candidate(place(1, { region: 'Zone A' }), { rankKey: [TIERS.FILL, -20, -21, -2] });
    assert.deepEqual(outOfZoneCommitments([maintenanceInA], 'Zone B'), []);
  });
});

describe('generateDraft', () => {
  test('produces exactly one day entry per requested date, in date order', async () => {
    const candidates = [candidate(place(1))];
    const result = await generateDraft({
      candidates, days: mkDays(3, 4), homeBase: DOWNTOWN,
    });
    assert.deepEqual(result.days.map((d) => d.date), ['2026-07-14', '2026-07-15', '2026-07-16']);
  });

  test("default zone shifts to the next-highest remaining candidate's region after dedupe", async () => {
    // Nothing here is due (no created_at, so every candidate is FILL with
    // dueIn = its cadence), which makes the zone pick "the top-ranked
    // candidate's region" - East's high-capacity place (Weekly, due in 7)
    // ties Southwest's, and East is listed first. A tight budget fits
    // exactly one stop, so after day 1 dedupes East's top pick, day 2 should
    // reconsider: East's remaining candidate is Quarterly (due in 90),
    // Southwest's is Weekly (due in 7). Every candidate resolves to the SAME
    // pre_qualification duration, and real haversine drive time from
    // DOWNTOWN alone (14min to East, 16min to Southwest) already makes the
    // 1-hour budget too tight for a second stop chained behind the first.
    const eastTop = candidate(place(1, { region: 'East Lincoln', capacity_level: 'high' }));
    const eastSecond = candidate(place(2, { region: 'East Lincoln', capacity_level: 'low' }));
    const southwestTop = candidate(place(3, { region: 'Southwest Lincoln', capacity_level: 'high', lat: SOUTHWEST_LINCOLN.lat, lng: SOUTHWEST_LINCOLN.lng }));

    const result = await generateDraft({
      candidates: [eastTop, eastSecond, southwestTop],
      days: mkDays(2, 1), // tight: fits exactly one ~38min stop, not two
      homeBase: DOWNTOWN,
    });

    assert.equal(result.days[0].zone, 'East Lincoln');
    assert.deepEqual(result.days[0].stops.map((s) => s.place_id), [1]);
    // Day 2: East's remaining candidate is low-capacity, Southwest's is
    // high-capacity, so Southwest should now be the top remaining pick.
    assert.equal(result.days[1].zone, 'Southwest Lincoln');
    assert.deepEqual(result.days[1].stops.map((s) => s.place_id), [3]);
  });

  test('zoneOverrides for a specific date wins over the computed default', async () => {
    const eastTop = candidate(place(1, { region: 'East Lincoln', capacity_level: 'high' }));
    const southwestPlace = candidate(place(2, { region: 'Southwest Lincoln', capacity_level: 'low', lat: SOUTHWEST_LINCOLN.lat, lng: SOUTHWEST_LINCOLN.lng }));

    const result = await generateDraft({
      candidates: [eastTop, southwestPlace],
      days: mkDays(1, 4), homeBase: DOWNTOWN,
      zoneOverrides: { '2026-07-14': 'Southwest Lincoln' },
    });

    assert.equal(result.days[0].zone, 'Southwest Lincoln');
    assert.deepEqual(result.days[0].stops.map((s) => s.place_id), [2]);
  });

  test('multi-day dedupe: a place packed on an earlier day never reappears on a later day', async () => {
    const candidates = [
      candidate(place(1, { capacity_level: 'high' })),
      candidate(place(2, { capacity_level: 'medium' })),
      candidate(place(3, { capacity_level: 'low' })),
    ];
    const result = await generateDraft({
      candidates, days: mkDays(3, 1), // fits exactly one stop per day
      homeBase: DOWNTOWN,
    });

    const allPackedIds = result.days.flatMap((d) => d.stops.map((s) => s.place_id));
    assert.deepEqual(allPackedIds.sort(), [1, 2, 3]);
    assert.equal(new Set(allPackedIds).size, 3, 'no place should appear twice across the draft');
  });

  test('a candidate excluded by budget on day 1 remains available and gets packed on day 2', async () => {
    // capacity_status: 'verified' so visitType is capacity-level driven
    // (working_visit / check_in) rather than the much shorter
    // pre_qualification default - real drive time from DOWNTOWN already
    // leaves the 1-hour budget too tight for a second stop regardless.
    const candidates = [
      candidate(place(1, { capacity_status: 'verified', capacity_level: 'high' })),
      candidate(place(2, { capacity_status: 'verified', capacity_level: 'medium' })),
    ];
    const result = await generateDraft({
      candidates, days: mkDays(2, 1), homeBase: DOWNTOWN,
    });

    assert.deepEqual(result.days[0].stops.map((s) => s.place_id), [1]);
    assert.deepEqual(result.days[1].stops.map((s) => s.place_id), [2]);
  });

  test('ineligible candidates (do_not_visit / hard floor / snoozed) never appear in any day\'s output', async () => {
    const blocked = candidate(place(1, { do_not_visit: true }));
    const snoozed = candidate(place(2, { snooze_until: '2026-07-20' }));
    const tooRecent = candidate(place(3, { capacity_status: 'verified' }), { lastVisitDate: '2026-07-13' }); // 1 day since -> under HARD_FLOOR_DAYS
    const eligible = candidate(place(4, { capacity_level: 'high' }));

    const result = await generateDraft({
      candidates: [blocked, snoozed, tooRecent, eligible],
      days: mkDays(5, 8), homeBase: DOWNTOWN,
    });

    const allPackedIds = new Set(result.days.flatMap((d) => d.stops.map((s) => s.place_id)));
    assert.ok(!allPackedIds.has(1), 'do_not_visit place should never appear');
    assert.ok(!allPackedIds.has(2), 'snoozed place should not appear before its snooze_until passes');
    assert.ok(allPackedIds.has(4), 'the eligible place should still appear');
  });

  test('mixed visit-type budgeting within a single day reuses the capacity-based default end-to-end', async () => {
    const candidates = [
      candidate(place(1, { capacity_status: 'estimated' })), // not yet pre-qualified
      candidate(place(2, { capacity_status: 'verified', capacity_level: 'low' })),
      candidate(place(3, { capacity_status: 'verified', capacity_level: 'medium' })),
      candidate(place(4, { capacity_status: 'verified', capacity_level: 'high' })),
    ];
    const result = await generateDraft({
      candidates, days: mkDays(1, 8), homeBase: DOWNTOWN,
    });

    const stopsById = Object.fromEntries(result.days[0].stops.map((s) => [s.place_id, s]));
    assert.equal(stopsById[1].visitMinutes, defaultVisitTypesConfig.VISIT_TYPES.pre_qualification.minutes);
    assert.equal(stopsById[2].visitMinutes, defaultVisitTypesConfig.VISIT_TYPES.drop_in.minutes);
    assert.equal(stopsById[3].visitMinutes, defaultVisitTypesConfig.VISIT_TYPES.check_in.minutes);
    assert.equal(stopsById[4].visitMinutes, defaultVisitTypesConfig.VISIT_TYPES.working_visit.minutes);
  });

  test('empty-pool day entries (zone: null) once the whole pool is exhausted', async () => {
    const candidates = [candidate(place(1)), candidate(place(2))];
    const result = await generateDraft({
      candidates, days: mkDays(4, 8), homeBase: DOWNTOWN, // generous enough to pack both on day 1
    });

    assert.equal(result.days[0].stops.length, 2);
    for (const day of result.days.slice(1)) {
      assert.equal(day.zone, null);
      assert.deepEqual(day.stops, []);
      assert.equal(day.totalMinutes, 0);
    }
  });

  test('lockedByDate excludes a place only on the specific date it\'s locked for, not the whole window', async () => {
    // Regression test for the bug Bede found: another rep already has place
    // 1 committed/drafted for day 1 specifically, but it's genuinely free on
    // day 2. lockedByDate must be re-applied fresh each iteration of the day
    // loop (not baked into the candidate once up front) so day 1 correctly
    // skips it in favor of the next-best candidate, while day 2 still offers
    // it - matching what addStop/getSuggestions already did per-date, which
    // generation's old single generation-day-scoped check did not.
    const locked = candidate(place(1, { capacity_level: 'high' }));
    const filler = candidate(place(2, { capacity_level: 'low' }));
    const days = mkDays(2, 1); // tight budget: one stop per day

    const result = await generateDraft({
      candidates: [locked, filler],
      days,
      homeBase: DOWNTOWN,
      lockedByDate: { [days[0].date]: new Set([1]) }, // place 1 locked on day 1 only
    });

    assert.deepEqual(result.days[0].stops.map((s) => s.place_id), [2], 'day 1: place 1 is locked elsewhere, filler gets packed instead');
    assert.deepEqual(result.days[1].stops.map((s) => s.place_id), [1], 'day 2: place 1 is free again and gets proposed');
  });

  test('a place under the hard floor relative to today becomes eligible starting the day it actually clears the floor, not before', async () => {
    // HARD_FLOOR_DAYS defaults to 5. lastVisitDate = 2026-07-11 means:
    // day1 (07-14) daysSince=3 -> ineligible; day2 (07-15) daysSince=4 -> ineligible;
    // day3 (07-16) daysSince=5 -> eligible (>= floor).
    const candidates = [candidate(place(1, { capacity_status: 'verified' }), { lastVisitDate: '2026-07-11' })];
    const result = await generateDraft({
      candidates, days: mkDays(3, 8), homeBase: DOWNTOWN,
    });

    assert.equal(result.days[0].stops.length, 0, 'day 1: still under the hard floor');
    assert.equal(result.days[1].stops.length, 0, 'day 2: still under the hard floor');
    assert.equal(result.days[2].stops.length, 1, 'day 3: the hard floor has now cleared');
    assert.equal(result.days[2].stops[0].place_id, 1);
  });

  test('config.scheduling override changes rank order', async () => {
    // capacity high + relationship strong -> cadence 14. lastVisitDate is 21
    // days before day 1 (2026-07-14) -> 1.5x, DUE. The competitor entered
    // the book 3 days before day 1 and is Weekly, so it is FILL (due in 4).
    // DUE beats FILL by default. Stretching the high/strong cell to 30 days
    // makes the visited place 0.7x - FILL, due in 9 - and now the competitor,
    // due sooner, comes first.
    const visited = candidate(
      place(1, { capacity_status: 'verified', capacity_level: 'high', relationship_level: 'strong', region: 'East Lincoln' }),
      { lastVisitDate: '2026-06-23' }
    );
    const newcomer = candidate(place(2, { capacity_status: 'estimated', capacity_level: 'high', region: 'East Lincoln', created_at: '2026-07-11' }));

    const withDefault = await generateDraft({
      candidates: [visited, newcomer], days: mkDays(1, 1), homeBase: DOWNTOWN,
    });
    const withOverride = await generateDraft({
      candidates: [visited, newcomer], days: mkDays(1, 1), homeBase: DOWNTOWN,
      config: { scheduling: { CADENCE_DAYS: { ...defaultSchedulingConfig.CADENCE_DAYS, high: { ...defaultSchedulingConfig.CADENCE_DAYS.high, strong: 30 } } } },
    });

    assert.equal(withDefault.days[0].stops[0].place_id, 1, 'default: the due place wins over one not yet due');
    assert.equal(withOverride.days[0].stops[0].place_id, 2, 'override: a longer cadence makes the visited place not-yet-due, and the sooner-due newcomer leads');
  });

  test('config.drive override changes driveMinutes', async () => {
    const candidates = [candidate(place(1, { lat: EAST_LINCOLN.lat, lng: EAST_LINCOLN.lng }))];
    const withDefault = await generateDraft({
      candidates, days: mkDays(1, 8), homeBase: DOWNTOWN,
    });
    const withOverride = await generateDraft({
      candidates, days: mkDays(1, 8), homeBase: DOWNTOWN,
      config: { drive: { SPEED_MPH_SHORT: 1, SPEED_MPH_MEDIUM: 1, SPEED_MPH_LONG: 1 } },
    });

    assert.ok(withOverride.days[0].stops[0].driveMinutes > withDefault.days[0].stops[0].driveMinutes);
  });

  test('config.visitTypes override changes visitMinutes', async () => {
    const candidates = [candidate(place(1, { capacity_status: 'verified', capacity_level: 'high' }))];
    const result = await generateDraft({
      candidates, days: mkDays(1, 20), homeBase: DOWNTOWN, // generous enough to still fit the inflated 999-minute visit
      config: { visitTypes: { VISIT_TYPES: { ...defaultVisitTypesConfig.VISIT_TYPES, working_visit: { label: 'Working visit', minutes: 999 } } } },
    });

    assert.equal(result.days[0].stops[0].visitMinutes, 999);
  });

  test('full multi-day integration: 2+ zones, small synthetic candidate set', async () => {
    const eastPlaces = [1, 2, 3, 4].map((n) => candidate(place(n, { region: 'East Lincoln', capacity_level: n % 2 === 0 ? 'high' : 'medium' })));
    const southwestPlaces = [5, 6].map((n) =>
      candidate(place(n, { region: 'Southwest Lincoln', capacity_level: 'medium', lat: SOUTHWEST_LINCOLN.lat, lng: SOUTHWEST_LINCOLN.lng }))
    );

    const result = await generateDraft({
      candidates: [...eastPlaces, ...southwestPlaces],
      days: mkDays(3, 4), homeBase: DOWNTOWN,
    });

    assert.equal(result.days.length, 3);
    const allPackedIds = result.days.flatMap((d) => d.stops.map((s) => s.place_id));
    assert.equal(new Set(allPackedIds).size, allPackedIds.length, 'no place should be packed twice across the draft');

    const budgetMinutes = 4 * 60;
    for (const day of result.days) {
      assert.equal(day.totalMinutes + day.remainingMinutes, budgetMinutes);
    }
  });

  test('with optimizeRoute: still re-ranks and dedupes correctly across days, using the optimizer for each day\'s sequence', async () => {
    const candidates = [
      candidate(place(1, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' })),
      candidate(place(2, { region: 'East Lincoln', capacity_status: 'verified', capacity_level: 'low' })),
    ];

    const result = await generateDraft({
      candidates, days: mkDays(2, 0.5), homeBase: DOWNTOWN, // 30min budget: fits exactly one 20min drop_in block (5 drive + 7 visit + 3 prep + 5 data-entry), not two
      optimizeRoute: reversingOptimizer(5),
    });

    const allPackedIds = result.days.flatMap((d) => d.stops.map((s) => s.place_id));
    assert.deepEqual(allPackedIds.sort(), [1, 2], 'both candidates should still get packed exactly once across the two days');
    assert.ok(result.days.every((d) => d.stops.every((s) => s.driveMinutes === 5)), 'each day should reflect the optimizer\'s leg minutes, not the haversine estimate');
  });

  describe('committedMinutesByDate - a manual/real committed visit shrinks that day\'s packing budget', () => {
    test('enough committed minutes squeezes out the only candidate, without changing which zone was picked', async () => {
      const candidates = [candidate(place(1))]; // East Lincoln, ~37min all-in (drive+visit+overhead) per the budget test above
      const days = mkDays(1, 4); // 240min budget

      const baseline = await generateDraft({ candidates, days, homeBase: DOWNTOWN });
      assert.deepEqual(baseline.days[0].stops.map((s) => s.place_id), [1], 'sanity check: it packs fine with no committed minutes');

      const withCommitted = await generateDraft({
        candidates, days, homeBase: DOWNTOWN,
        committedMinutesByDate: { [days[0].date]: 210 }, // leaves 30min - not enough for the ~37min stop
      });
      assert.deepEqual(withCommitted.days[0].stops, [], 'no room left once the committed visit\'s minutes come off the top');
      assert.equal(withCommitted.days[0].zone, 'East Lincoln', 'zone selection is untouched by the budget reduction');
    });

    test('committed minutes exceeding the whole day clamp to zero budget instead of going negative/crashing', async () => {
      const candidates = [candidate(place(1))];
      const days = mkDays(1, 4); // 240min budget

      const result = await generateDraft({
        candidates, days, homeBase: DOWNTOWN,
        committedMinutesByDate: { [days[0].date]: 999 },
      });
      assert.deepEqual(result.days[0].stops, []);
      assert.equal(result.days[0].remainingMinutes, 0);
    });

    test('only dates present in committedMinutesByDate are affected - other dates keep their full budget', async () => {
      // Different regions so each day's zone (and pool, via fillDayFromZone's
      // in-zone filter) is naturally distinct - day 1 packs place 1 (East,
      // ranks first by insertion order at equal capacity), day 2 then packs
      // whatever's left, place 2 (Southwest). Deliberately a PARTIAL squeeze
      // on day 1 (190 of 240min, not all of it) rather than enough to empty
      // it out entirely - emptying day 1 would leave place 1 unpacked and
      // therefore still in the pool for day 2, which would then roll over
      // and pack place 1 instead of place 2, muddying exactly the isolation
      // this test wants to prove.
      const candidates = [
        candidate(place(1, { region: 'East Lincoln' })),
        candidate(place(2, { region: 'Southwest Lincoln', lat: SOUTHWEST_LINCOLN.lat, lng: SOUTHWEST_LINCOLN.lng })),
      ];
      const days = mkDays(2, 4);

      const baseline = await generateDraft({ candidates, days, homeBase: DOWNTOWN });
      assert.deepEqual(baseline.days[0].stops.map((s) => s.place_id), [1]);
      assert.deepEqual(baseline.days[1].stops.map((s) => s.place_id), [2], 'sanity check: day 2 packs place 2 with no committed minutes anywhere');

      const withCommitted = await generateDraft({
        candidates, days, homeBase: DOWNTOWN,
        committedMinutesByDate: { [days[0].date]: 190 }, // day 1 only - leaves 50min, still enough for place 1's ~37min block
      });

      assert.deepEqual(withCommitted.days[0].stops.map((s) => s.place_id), [1], 'day 1: place 1 still fits in the shrunk budget');
      assert.ok(withCommitted.days[0].remainingMinutes < baseline.days[0].remainingMinutes, 'day 1: less headroom left than baseline, proving the subtraction actually applied');
      assert.deepEqual(withCommitted.days[1], baseline.days[1], 'day 2: identical to baseline, unaffected by day 1\'s entry');
    });
  });
});

describe('defaultRouteOptimizerConfig sanity', () => {
  test('MIN_TOPUP_MINUTES and MAX_OPTIMIZE_STOPS are positive', () => {
    assert.ok(defaultRouteOptimizerConfig.MIN_TOPUP_MINUTES > 0);
    assert.ok(defaultRouteOptimizerConfig.MAX_OPTIMIZE_STOPS > 0);
  });
});
