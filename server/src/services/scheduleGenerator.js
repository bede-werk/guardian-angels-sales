// Multi-day draft schedule generator. No knex/DB I/O - query the DB, shape
// rows into these input shapes, call this module - but as of phase 5, this
// module (and fillDayFromZone specifically) is no longer synchronous/pure
// like schedulingEngine.js/driveTime.js: it optionally calls out to
// services/routeOptimizer.js's optimizeRoute() for a real driving order.
// That call is intentionally *not* defaulted here - callers that don't pass
// `optimizeRoute` (all of today's tests, and any code not yet ready to hit a
// real routing API) get the exact same haversine/rank-order behavior as
// before. Wiring the real optimizeRoute in is the caller's job, same as it's
// the caller's job to assemble every other input shape.
//
// Deliberately out of scope here (see ROUTEPLANNER_PROGRESS.md's phase-4/5
// notes): the draft/commit lifecycle, multi-user collision handling, and the
// separate never-drop/flag-only packing function the later live-edit
// recalculation loop will need - packTimeBlock/packOptimizedTimeBlock's
// trim-to-budget/truncating behavior is exactly right for this one-time
// generation fill.

const defaultSchedulingConfig = require('../config/scheduling');
const defaultDriveConfig = require('../config/driveTime');
const defaultVisitTypesConfig = require('../config/visitTypes');
const defaultRouteOptimizerConfig = require('../config/routeOptimizer');
const { rankCandidates, TIERS } = require('./schedulingEngine');
const { packTimeBlock, packOptimizedTimeBlock, isGeocoded, resolveVisitType, visitDurationMinutes } = require('./driveTime');

// A place's default visit type: 'pre_qualification' until its capacity has
// actually been declared (confidence 'unknown' - see services/capacity.js;
// that's true whether the declaration came from a manual entry or from
// maybeCapturePreQualification on a visit, capacity.js doesn't distinguish),
// then keyed off its capacity level via config/visitTypes.js's
// DEFAULT_VISIT_TYPE_BY_CAPACITY once it has. You can't skip straight to a
// check-in/working-visit at a place nobody's actually qualified yet.
// presentation is never chosen here - DEFAULT_VISIT_TYPE_BY_CAPACITY
// deliberately excludes it, always a manual pick.
function defaultVisitTypeForCapacity({ level, confidence, visitTypesConfig = defaultVisitTypesConfig }) {
  if (confidence === 'unknown') return 'pre_qualification';
  return visitTypesConfig.DEFAULT_VISIT_TYPE_BY_CAPACITY[level] || visitTypesConfig.DEFAULT_VISIT_TYPE;
}

// Shapes a ranked candidate into packTimeBlock's stop input. Keeps the
// fields needed to read/identify the draft; packTimeBlock spreads these
// through untouched into its output.
function toPackableStop({ place, capacityLevel, capacityConfidence, explain = null }) {
  return {
    place_id: place.id,
    place_name: place.name,
    region: place.region,
    lat: place.lat,
    lng: place.lng,
    visitType: defaultVisitTypeForCapacity({
      level: capacityLevel,
      confidence: capacityConfidence,
    }),
    // The why behind the rank (rotation-spec.md §3.9) - attached by
    // rankCandidates, carried through packing untouched so the draft view
    // and the dashboard never recompute it.
    explain,
    // capacity_level/capacity_status/relationship_level used to be echoed
    // here straight off the place row. All three columns are gone (see
    // migration 20260825000000) and nothing ever consumed them from this
    // shape - the route planner's chips read the computed level attached in
    // scheduleDraft.js instead.
  };
}

// Packs one day: filters `candidates` (already ranked) down to `zone`, then
// either hands them to packTimeBlock in that same rank order (no
// `optimizeRoute` given - the pre-phase-5 behavior, and the fallback when
// OSRM fails), or, when `optimizeRoute` is given: rank order still decides
// which stops are *candidates* (capped at routeOptimizerConfig's
// MAX_OPTIMIZE_STOPS - real headroom over what a day can hold, not a working
// constraint), but the optimizer decides their *sequence* within that
// capped pool - a closer-but-lower-ranked stop can be visited before a
// farther-but-higher-ranked one, trading strict priority for real route
// efficiency (an accepted, conscious tradeoff - see the phase-5 discussion
// in project memory). Does not choose the zone or manage the multi-day
// pool - that's generateDraft's job.
//
// The tradeoff above is about *sequencing*, but the budget trim (in either
// packTimeBlock or packOptimizedTimeBlock) can go further and drop a stop
// from the day entirely - including, in principle, a TIERS.PROMISE stop
// (an explicit due-date promise, which schedulingEngine.js otherwise
// guarantees jumps every other guard). That's a different and worse outcome
// than reordering, so it's tracked and surfaced rather than left silent:
// `droppedCommitments` on the returned result lists any in-zone commitment
// that didn't make the final packed stops, regardless of which path (or
// which trim) is responsible.
//
// PROTECTED STOPS (focus-lists-spec.md §0/§3.1, 2026-12-10). The sequencing
// tradeoff above is fine for pool stops, but the budget trim used to cut
// whatever the optimizer happened to put LAST on the route - rank ignored -
// so a due promise or a rep's own due focus place could lose its day to a
// lower-ranked stop that was merely on the way. Measured on the local book
// 2026-12-10: Lisa's Bridge to Better Living (band 1, top of the Southeast
// zone) sat at the far edge of the route and was cut from a 4h day while
// nine pool places made it. So: band 0 and band 1 stops in the zone are
// protected. If a packing loses one, the lowest-ranked UNPROTECTED stop is
// taken out of the optimizer's input and the route re-solved, until every
// protected stop fits (or none unprotected are left - protected stops that
// cannot all fit on their own are trimmed as before and surfaced through
// droppedCommitments). Each re-solve is a local TSP over at most
// MAX_OPTIMIZE_STOPS points against cached distances. topUpDay below holds
// the same line: a top-up round may not trade a protected stop away.
function isProtectedCandidate(c) {
  const band = c.rankKey?.[0];
  return band === TIERS.PROMISE || band === TIERS.FOCUS;
}

async function fillDayFromZone({ candidates, zone, homeBase, budgetMinutes, driveConfig, visitTypesConfig, optimizeRoute, routeOptimizerConfig }) {
  const inZone = candidates.filter((c) => c.place.region === zone);
  const pool = inZone.map(toPackableStop);
  const commitmentStops = inZone.filter((c) => c.rankKey?.[0] === TIERS.PROMISE).map(toPackableStop);
  const protectedIds = new Set(inZone.filter(isProtectedCandidate).map((c) => c.place.id));

  let result;
  if (optimizeRoute) {
    const cfg = { ...defaultRouteOptimizerConfig, ...routeOptimizerConfig };
    const geocodedPool = pool.filter(isGeocoded);

    if (geocodedPool.length > 0) {
      let capped = geocodedPool.slice(0, cfg.MAX_OPTIMIZE_STOPS);
      let packed = null;
      for (;;) {
        const optimized = await optimizeRoute({ start: homeBase, stops: capped }, cfg, driveConfig);
        if (!optimized) { packed = null; break; }
        packed = packOptimizedTimeBlock(optimized.orderedStops, optimized.legMinutes, { start: homeBase, budgetMinutes, visitTypesConfig });
        const packedIds = new Set(packed.stops.map((st) => st.place_id));
        const lostProtected = capped.some((st) => protectedIds.has(st.place_id) && !packedIds.has(st.place_id));
        if (!lostProtected) break;
        // capped is in rank order, so the last unprotected stop is the
        // lowest-ranked one worth giving up.
        let drop = -1;
        for (let i = capped.length - 1; i >= 0; i--) {
          if (!protectedIds.has(capped[i].place_id)) { drop = i; break; }
        }
        if (drop < 0) break; // only protected stops left, and they do not all fit
        capped = capped.filter((_, i) => i !== drop);
      }

      if (packed) {
        result = await topUpDay(packed, geocodedPool, { homeBase, budgetMinutes, optimizeRoute, visitTypesConfig, routeOptimizerConfig: cfg, driveConfig, protectedIds });
      }
    }
  }

  if (!result) {
    result = packTimeBlock(pool, { start: homeBase, budgetMinutes, driveConfig, visitTypesConfig });
  }

  const packedIds = new Set(result.stops.map((s) => s.place_id));
  const droppedCommitments = commitmentStops.filter((s) => !packedIds.has(s.place_id));

  return { ...result, droppedCommitments };
}

// ZONE BY DUE WEIGHT (rotation-spec.md §3.4, amended by focus-lists-spec.md
// §3.4). Each region gets TWO scores, each the sum of ZONE_WEIGHT_BASE /
// effective cadence over one band's candidates in it - at the default base
// of 90 a due Weekly place weighs 12.9, a due Every-3-weeks place 4.3, a due
// Quarterly place 1:
//
//   focus score - over band 1 (this rep's DUE focus places)
//   pool score  - over band 2 (due places not on this rep's list)
//
// Regions sort by focus score, then pool score, then rank order -
// lexicographic, like the promise override, and deliberately NOT one summed
// score. Summing broke the moment focus lists existed: a pool place on a
// high/weak Weekly cadence weighs 12.9, more than a focus place on Every 2
// weeks (6.4), so a day could be pulled toward the pool and leave the rep's
// own list undone. With the pair, any region holding a due focus place beats
// every region holding none; with no focus place due anywhere (or no rep -
// the org-wide callers never populate band 1) every focus score is 0 and
// this is exactly the old pool scoring. A region with three moderately
// overdue Weekly places still beats one with a single very overdue one,
// within each band, which is the point: a day should reach the most due
// accounts, not the single most due one. Once the focus zone's day is packed
// with its focus stops it fills with pool due and fill stops IN THE SAME
// ZONE - that falls out of rank order in fillDayFromZone, no packer change.
//
// A due PROMISE overrides both outright: if any band-0 candidate exists, the
// zone is the most-overdue promise's region, so a kept promise never loses to
// weight of numbers. And when nothing at all is due (every candidate is
// fill), the top-ranked candidate's region wins - the soonest-due place is
// the best available reason to go anywhere.
//
// Returns every region the candidates span, best first, deduplicated -
// index 0 is the default zone, and the whole list is the "Somewhere else"
// menu (scheduleDraft.js's getDayZones), sorted by the same pair. Places with
// no region (region isn't NOT NULL) are skipped rather than surfacing as a
// blank zone. Final ties break toward whichever region appears first in rank
// order, so the ordering is deterministic for a deterministic ranked input.
function zoneScores(ranked, config = defaultSchedulingConfig) {
  const base = config.ZONE_WEIGHT_BASE ?? defaultSchedulingConfig.ZONE_WEIGHT_BASE;
  const firstSeen = new Map(); // region -> index in rank order, for the tiebreak
  const focus = new Map();
  const pool = new Map();
  for (let i = 0; i < ranked.length; i++) {
    const c = ranked[i];
    const region = c.place.region;
    if (!region) continue;
    if (!firstSeen.has(region)) firstSeen.set(region, i);
    const band = c.rankKey?.[0];
    if (band !== TIERS.FOCUS && band !== TIERS.DUE) continue;
    const cadence = c.explain?.cadenceDays ?? -(c.rankKey[1]); // bands 1 and 2 both carry -cadence at index 1
    const into = band === TIERS.FOCUS ? focus : pool;
    into.set(region, (into.get(region) || 0) + base / cadence);
  }
  return { firstSeen, focus, pool };
}

function orderedZones(ranked, config = defaultSchedulingConfig) {
  const { firstSeen, focus, pool } = zoneScores(ranked, config);
  const promise = ranked.find((c) => c.rankKey?.[0] === TIERS.PROMISE && c.place.region);
  const zones = [...firstSeen.keys()].sort((a, b) => {
    const byFocus = (focus.get(b) || 0) - (focus.get(a) || 0);
    if (byFocus !== 0) return byFocus;
    const byPool = (pool.get(b) || 0) - (pool.get(a) || 0);
    return byPool !== 0 ? byPool : firstSeen.get(a) - firstSeen.get(b);
  });
  if (promise) {
    // Move the promise's region to the front, keep the rest in score order.
    return [promise.place.region, ...zones.filter((z) => z !== promise.place.region)];
  }
  return zones;
}

// The region a day goes to when the rep has not picked one (rotation-spec.md
// §3.4) - orderedZones' first entry, or null when nothing is eligible.
function zoneByDueWeight(ranked, config) {
  return orderedZones(ranked, config)[0] ?? null;
}

// Every commitment-tier candidate that ISN'T going to be visited today
// because it's outside the selected zone - a real dropped promise, distinct
// from fillDayFromZone's own droppedCommitments (which only ever looks
// in-zone, so it can't see this). Matters because Tier 0 always sorts first:
// under the plain default zone pick (ranked[0].place.region), the
// auto-selected zone is guaranteed to contain the single most-overdue
// commitment, so this is normally empty - but a SECOND commitment sitting in
// a different zone would already be invisible to fillDayFromZone's
// droppedCommitments even without "Somewhere else" involved, and picking a
// non-default zone (the whole point of "Somewhere else") makes that the
// common case rather than a rare one. Callers that pick a non-default zone
// should union this with fillDayFromZone's own droppedCommitments for the
// full picture; the two are disjoint by construction (one is region ===
// zone, this is region !== zone), so no dedupe is needed.
function outOfZoneCommitments(ranked, zone) {
  return ranked
    .filter((c) => c.rankKey?.[0] === TIERS.PROMISE && c.place.region !== zone)
    .map(toPackableStop);
}

// After the optimizer's tighter real routing packs a day, there can be real
// slack left that the old greedy trim-to-budget had no way to notice (it
// only ever walked stops in one fixed order and broke at the first that
// didn't fit). While there's enough time left for at least one more
// plausible stop AND the packed set hasn't hit MAX_TOPUP_STOPS (a separate,
// more generous ceiling than fillDayFromZone's initial-selection
// MAX_OPTIMIZE_STOPS cap - top-up is deliberately meant to reach past that
// cap, so it needs its own backstop rather than reusing it):
//
// Each round, BATCH as many next-best-ranked unpacked candidates as could
// plausibly fit into ONE re-optimize call, rather than spending a separate
// network round-trip per candidate - a day with real slack could otherwise
// need one OSRM call per stop added. "Plausibly fit" is the same cheap local
// lower bound as before (a candidate's own visit + prep + data-entry time,
// ignoring drive time, which can only make the true requirement larger)
// applied against the batch's running total, not just the day's total -
// a candidate whose lower bound alone would overflow the batch so far is
// skipped (not treated as ending the batch), since geocodedPool is rank
// order, not cost order, and a later, cheaper candidate might still belong
// in this round.
//
// The whole batch - previously packed stops plus every candidate in the
// batch - goes to the optimizer in one call. Whatever real drive time
// reveals actually fits (which can be fewer than the whole batch, or in
// principle all of it) is accepted as a partial win; only a batch that nets
// zero new stops is rejected outright (added to `rejected`, never retried).
// This still terminates: each round either grows the packed count (bounded
// by MAX_TOPUP_STOPS) or moves at least one candidate into the rejected set
// (bounded by geocodedPool's size), so it can't loop forever even though a
// rejected whole-batch is coarser than the old one-candidate-at-a-time
// rejection.
//
// A trial that packs more stops but loses a protected one (a due promise or
// a due focus place already on the day - see fillDayFromZone) is rejected
// like a trial that adds nothing: more stops is not worth the one the day
// exists for.
async function topUpDay(packed, geocodedPool, { homeBase, budgetMinutes, optimizeRoute, visitTypesConfig, routeOptimizerConfig, driveConfig, protectedIds = new Set() }) {
  let { stops, totalMinutes, remainingMinutes } = packed;
  const rejected = new Set();
  const prepMinutes = visitTypesConfig?.PREP_MINUTES ?? defaultVisitTypesConfig.PREP_MINUTES;
  const dataEntryMinutes = visitTypesConfig?.DATA_ENTRY_MINUTES ?? defaultVisitTypesConfig.DATA_ENTRY_MINUTES;
  const minimumBlockFor = (stop) => visitDurationMinutes(resolveVisitType(stop.visitType, visitTypesConfig), visitTypesConfig) + prepMinutes + dataEntryMinutes;

  while (remainingMinutes >= routeOptimizerConfig.MIN_TOPUP_MINUTES && stops.length < routeOptimizerConfig.MAX_TOPUP_STOPS) {
    const packedIds = new Set(stops.map((s) => s.place_id));
    const available = geocodedPool.filter((s) => !packedIds.has(s.place_id) && !rejected.has(s.place_id));

    const batch = [];
    let batchMinutes = 0;
    for (const stop of available) {
      if (stops.length + batch.length >= routeOptimizerConfig.MAX_TOPUP_STOPS) break;
      const minimumBlock = minimumBlockFor(stop);
      if (batchMinutes + minimumBlock > remainingMinutes) continue; // this one doesn't fit alongside what's already in the batch - a cheaper one later might
      batch.push(stop);
      batchMinutes += minimumBlock;
    }
    if (batch.length === 0) break; // nothing left could possibly fit, even alone - no point spending a network call

    const optimized = await optimizeRoute({ start: homeBase, stops: [...stops, ...batch] }, routeOptimizerConfig, driveConfig);
    if (!optimized) break; // can't safely re-sequence without the optimizer; stop trying to top up

    const trial = packOptimizedTimeBlock(optimized.orderedStops, optimized.legMinutes, { start: homeBase, budgetMinutes, visitTypesConfig });
    const trialIds = new Set(trial.stops.map((st) => st.place_id));
    const losesProtected = stops.some((st) => protectedIds.has(st.place_id) && !trialIds.has(st.place_id));
    if (trial.stops.length <= stops.length || losesProtected) {
      for (const stop of batch) rejected.add(stop.place_id); // real drive time ruled out the whole batch - don't retry these
      continue;
    }

    ({ stops, totalMinutes, remainingMinutes } = trial);
  }

  return { stops, totalMinutes, remainingMinutes };
}

// Which zone fills a day's stops: the user's explicit pick for that date
// (via selectDayZone, whether just now or on an earlier round a regenerate
// is re-applying) always wins; otherwise the top-ranked remaining
// candidate's own region.
function pickZoneForDay({ explicitZone, algorithmZone }) {
  return explicitZone || algorithmZone;
}

// Top-level orchestrator. `days` is the caller's explicit, already-validated
// list of `{ date, hoursPerDay }` pairs (picked by hand on the "Plan My
// Visits" calendar - see scheduleDraft.js's validateDays) rather than a
// daysAhead/workingWeekdays/exceptionDates window this module used to
// compute itself; a caller-chosen date list means an already-committed date
// simply never gets handed in, instead of this module needing to know
// anything about commit state. For each day: re-ranks the remaining pool
// against THAT DAY'S OWN DATE (not once against `today`) - a place whose
// hard floor lapses by day 3, or a commitment that becomes due by day 4, is
// picked up correctly rather than frozen at today's view of the world.
// `lockedElsewhere` gets the same per-day treatment via `lockedByDate`
// (date -> Set of place ids someone else already has that specific date):
// re-derived fresh each iteration from `remaining`, not carried in on the
// candidate objects, so a place another rep has committed/drafted for day 3
// specifically is excluded on day 3 without needing to be excluded on day 1
// too (see scheduleDraft.js's generateAndPersistDraft for why this used to
// be computed once against generation-day and missed exactly this case).
// Picks a zone (zoneOverrides[date] if given, else the region with the most
// due weight - see orderedZones), packs it via fillDayFromZone (using that
// day's own hoursPerDay budget), then removes every PACKED place from the
// pool before the next day - candidates merely considered (wrong zone, or
// excluded by budget truncation) remain available for a later day.
//
// A plain for-of loop, not .map(): each day's ranking depends on `remaining`
// as left by the previous day, and fillDayFromZone is async since phase 5 -
// .map()'s callback would fire for every date before any single await
// resolved, running every day against the SAME stale `remaining` pool
// instead of each day seeing the previous day's dedupe.
async function generateDraft({ candidates, days, homeBase, zoneOverrides = {}, config = {}, optimizeRoute, lockedByDate = {}, committedMinutesByDate = {} }) {
  const schedulingConfig = { ...defaultSchedulingConfig, ...(config.scheduling ?? {}) };
  const driveConfig = { ...defaultDriveConfig, ...(config.drive ?? {}) };
  const visitTypesConfig = { ...defaultVisitTypesConfig, ...(config.visitTypes ?? {}) };
  const routeOptimizerConfig = { ...defaultRouteOptimizerConfig, ...(config.routeOptimizer ?? {}) };

  let remaining = candidates; // raw pool; shrinks as places get packed across days

  const result = [];
  for (const { date, hoursPerDay } of days) {
    // Time already spoken for by a real committed visit on this date (a
    // manual visit planned before generation ran, most commonly - see
    // scheduleDraft.js's generateAndPersistDraft, which is the only caller
    // that ever populates this) comes straight off the day's own budget,
    // same subtraction evaluateDay already does at view/reoptimize time -
    // this just lets the FIRST fill see it too, instead of packing against
    // the full, un-reduced hoursPerDay and only discovering the day was
    // over-committed once the draft is loaded. Deliberately budget-only:
    // this does NOT touch zone selection below or homeBase - which zone
    // gets picked and where a proposed stop's drive time starts from both
    // stay exactly as if the committed visit didn't exist. Coupling either
    // of those to an already-planned visit's location is the anchor-style
    // merge this file's callers are required to stay away from (see
    // feedback_route_planner_proposals_only); a plain minutes deduction
    // isn't that; it's just not overbooking the day.
    const budgetMinutes = Math.max(0, hoursPerDay * 60 - (committedMinutesByDate[date] || 0));
    const dayLocked = lockedByDate[date];
    const dayCandidates = dayLocked
      ? remaining.map((c) => ({ ...c, lockedElsewhere: dayLocked.has(c.place.id) }))
      : remaining;
    const ranked = rankCandidates(dayCandidates, { today: date, config: schedulingConfig });

    if (ranked.length === 0) {
      const zone = pickZoneForDay({ explicitZone: zoneOverrides[date] ?? null, algorithmZone: null });
      result.push({ date, zone, stops: [], totalMinutes: 0, remainingMinutes: budgetMinutes, droppedCommitments: [] });
      continue;
    }

    const zone = pickZoneForDay({ explicitZone: zoneOverrides[date] ?? null, algorithmZone: zoneByDueWeight(ranked, schedulingConfig) });
    const { stops, totalMinutes, remainingMinutes, droppedCommitments } = await fillDayFromZone({
      candidates: ranked,
      zone,
      homeBase,
      budgetMinutes,
      driveConfig,
      visitTypesConfig,
      optimizeRoute,
      routeOptimizerConfig,
    });

    const packedIds = new Set(stops.map((s) => s.place_id));
    remaining = remaining.filter((c) => !packedIds.has(c.place.id));

    result.push({ date, zone, stops, totalMinutes, remainingMinutes, droppedCommitments });
  }

  return { days: result };
}

module.exports = {
  toPackableStop,
  defaultVisitTypeForCapacity,
  fillDayFromZone,
  zoneScores,
  orderedZones,
  zoneByDueWeight,
  outOfZoneCommitments,
  pickZoneForDay,
  generateDraft,
};
