// Wires the pure route-planner engine (schedulingEngine.js/driveTime.js/
// scheduleGenerator.js/routeOptimizer.js) to the database. Owns the
// draft/commit lifecycle: generating a multi-day draft into
// schedule_drafts/schedule_draft_stops, live-recalculating a day on every
// read (never cached - see loadDraftDayView), collision handling
// (lockedElsewhere), and committing a day into real `visits` rows.
//
// The collision/commit DECISION logic is pulled out into plain functions
// (mergeLockedElsewhereIds, partitionCommittableStops) that take
// already-fetched rows and return a decision - no knex, no async - so it's
// directly unit-testable (see scheduleDraft.test.js) even though the
// queries that feed it aren't. This is the most consequential code in the
// planner (it's what stops two reps double-booking the same place), so it
// gets the same "query the DB, shape rows, call a pure function" split the
// rest of this stack uses.
const knex = require('../db/knex');
const defaultSchedulingConfig = require('../config/scheduling');
const planningConfig = require('../config/planning');
const defaultDriveConfig = require('../config/driveTime');
const defaultVisitTypesConfig = require('../config/visitTypes');
const defaultRouteOptimizerConfig = require('../config/routeOptimizer');
const { rankCandidates, explain: explainCandidate } = require('./schedulingEngine');
const { detectConflicts, detectConflictsPure, detectConflictsForStops, daysSince } = require('./conflictDetection');
const { crossRepVisitsByPlace, findCrossRepFloorWarning } = require('./crossRepFloorWarning');
const { generateDraft, fillDayFromZone, orderedZones, outOfZoneCommitments, defaultVisitTypeForCapacity } = require('./scheduleGenerator');
const { optimizeRoute, getRouteLegMinutes } = require('./routeOptimizer');
const { evaluateOptimizedTimeBlock, resolveVisitType, isGeocoded } = require('./driveTime');

// scheduleGenerator.js's fillDayFromZone/topUpDay/generateDraft stay pure
// (no knex) by receiving optimizeRoute as an injected callback rather than
// requiring routeOptimizer.js directly - see routeOptimizer.js's own header.
// It now needs a db to read the cached matrix, so it's bound to the shared
// knex here rather than changing that callback's (args, config, driveConfig)
// contract; `config` (routeOptimizerConfig) is scheduleGenerator.js's own
// stop-count-cap settings, unrelated to optimizeRoute's internals, so it's
// intentionally not forwarded.
const boundOptimizeRoute = (args, config, driveConfig) => optimizeRoute(knex, args, driveConfig);
const { orgToday, orgDateOf } = require('./orgDate');
const { computeRelationshipForPlaces, relationshipFor } = require('./relationship');
const { computeCapacityForPlaces, computeCapacityForPlace, attachCapacityLevel } = require('./capacity');
const { payerMixByPlaceId, payerMixFor } = require('./referralMetrics');
const { getBindingCommitmentsForPlaces, getOutstandingCommitmentsForPlaces } = require('./placeCommitments');
const { doNotVisitFinding } = require('./doNotVisit');
const { staleAddressFinding } = require('./staleAddress');
const { activeFocusByPlace } = require('./focusLists');

// Recognizes a unique-constraint violation across both engines this app runs
// on (SQLite in dev, Postgres in prod) - see commitDay's per-row insert loop,
// which relies on this to distinguish "this row lost a race" (skip it) from
// a real error (rethrow).
function isUniqueViolation(err) {
  return err.code === '23505' // Postgres
    || (typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT'))
    || /unique constraint/i.test(err.message || '');
}

// Calendar-driven planning bounds (MAX_PLAN_DATES, DEFAULT_HOURS_PER_DAY,
// MAX_DAYS_AHEAD) live in config/planning.js - they're limits on what the rep
// may ASK the planner for rather than inputs to the ranking algorithm, and
// RoutePlanner.jsx now reads the same three values from GET /api/settings
// instead of keeping its own hardcoded copies. Read `planningConfig.X` at
// call time so a settings override applies without a restart.

// Validates + normalizes the `days` the client sent for /generate: every
// entry must be a real future date with a positive hoursPerDay, no date can
// be picked twice, and - the actual fix for "I can still plan a day I
// already committed" - no date already carrying a committed visit for this
// user is allowed through. Pure (no knex) so it's directly unit-testable;
// `committedDates` is a Set the caller already queried fresh.
function validateDays(rawDays, { today, committedDates }) {
  if (!Array.isArray(rawDays) || rawDays.length === 0) {
    const err = new Error('Pick at least one date to plan for');
    err.status = 400;
    throw err;
  }
  if (rawDays.length > planningConfig.MAX_PLAN_DATES) {
    const err = new Error(`Cannot plan more than ${planningConfig.MAX_PLAN_DATES} dates at once`);
    err.status = 400;
    throw err;
  }

  const maxDate = maxPlanDateUTC(today);
  const seen = new Set();
  const normalized = [];
  for (const entry of rawDays) {
    const date = entry?.date;
    const hoursPerDay = Number(entry?.hoursPerDay);

    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const err = new Error(`Invalid date: ${date}`);
      err.status = 400;
      throw err;
    }
    if (date < today) {
      const err = new Error(`${date} is in the past - pick today or a future date`);
      err.status = 400;
      throw err;
    }
    if (date > maxDate) {
      const err = new Error(`${date} is more than ${planningConfig.MAX_DAYS_AHEAD} days out - pick a closer date`);
      err.status = 400;
      throw err;
    }
    if (isWeekendUTC(date)) {
      const err = new Error(`${date} is a weekend - visits are only planned Mon-Fri`);
      err.status = 400;
      throw err;
    }
    if (!(hoursPerDay > 0)) {
      const err = new Error(`Invalid hours for ${date}`);
      err.status = 400;
      throw err;
    }
    if (seen.has(date)) {
      const err = new Error(`${date} was selected twice`);
      err.status = 400;
      throw err;
    }
    seen.add(date);
    if (committedDates.has(date)) {
      const err = new Error(`${date} already has committed visits - pick a different date`);
      err.status = 409;
      throw err;
    }
    normalized.push({ date, hoursPerDay });
  }

  normalized.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return normalized;
}


// -- Pure: collision + commit-eligibility -----------------------------------

// Given the raw rows two separate queries return - that date's `visits`
// (any user, any status: two reps shouldn't be sent to the same place same
// day) and that date's OTHER users' active `schedule_draft_stops` (a place
// already claimed on someone else's in-progress draft for that date) -
// returns the unioned Set of place ids locked for that date. A place used
// elsewhere in the SAME user's own draft (any date) is a separate concern
// (own-draft dedupe), not folded in here - see ownDraftPlaceIds below.
// Derives its answer from conflictDetection.js's detectConflictsPure - the
// same SAME_DATE_VISIT/DRAFT_ELSEWHERE rules addStop and the manual
// visit-log route (routes/visits.js) now flag with, rather than a second,
// independently-maintained "union means locked" rule living only here. A
// place present in either row list produces exactly one hard conflict
// (SAME_DATE_VISIT and/or DRAFT_ELSEWHERE) either way, so the returned Set
// is unchanged from before this - only how the decision gets made.
function mergeLockedElsewhereIds({ committedRows = [], otherDraftRows = [] }) {
  const committedIds = new Set(committedRows.map((r) => r.place_id));
  const draftIds = new Set(otherDraftRows.map((r) => r.place_id));
  const ids = new Set();
  for (const placeId of new Set([...committedIds, ...draftIds])) {
    const conflicts = detectConflictsPure({
      placeId,
      sameDateVisit: committedIds.has(placeId) ? { scheduledDate: null } : null,
      draftElsewhere: draftIds.has(placeId) ? { date: null } : null,
    });
    if (conflicts.length > 0) ids.add(placeId);
  }
  return ids;
}

// Given a day's current draft stops and a freshly-queried locked-id set
// (re-checked right before commit - time may have passed since a stop was
// added to the draft), splits them into what can become real `visits` rows
// and what collided since. Never throws/fails the whole commit - a
// collision is reported back, not silently dropped or fatal.
function partitionCommittableStops(stops, lockedPlaceIds) {
  const committable = [];
  const skippedCollisions = [];
  for (const stop of stops) {
    (lockedPlaceIds.has(stop.place_id) ? skippedCollisions : committable).push(stop);
  }
  return { committable, skippedCollisions };
}

module.exports.mergeLockedElsewhereIds = mergeLockedElsewhereIds;
module.exports.partitionCommittableStops = partitionCommittableStops;

// -- DB-touching layer --------------------------------------------------

// orgToday (the org's "today" in America/Chicago, not UTC - see
// services/orgDate.js for the real evening-rollover bug that pinned it to a
// fixed zone) now lives in its own module, since services/relationship.js
// needs the same notion of today for its decay clock. Imported at the top of
// this file; this comment is just a signpost for anyone looking for it here.

// Queries `places` plus, per place: last COMPLETED visit date, count of
// completed visits in the trailing FATIGUE_WINDOW_DAYS before `today`, the
// binding place_commitments date (Place Commitments spec - the earliest
// OUTSTANDING promised_date, replacing the old "most recent visit that set
// next_visit_date" reconstruction, which never retired a kept promise), and
// every OTHER open PLANNED visit's date (Step 3 of the 2026-08 remediation
// ticket - see plannedDatesByPlace below for why this is a separate field,
// not folded into lastVisitDate). Shapes rows into rankCandidates' expected
// input, minus `lockedElsewhere`
// (date-specific - attached separately, see generateAndPersistDraft/
// getSuggestions). Reduces multiple queries to one-row-per-place in JS
// rather than correlated subqueries - more portable across SQLite/Postgres.
async function buildCandidatePool(db, { today, placeIds = null, forUserId = null }) {
  // placeIds (2026-09-04): restrict the pool to these places. The draft
  // views need standing/explain for a handful of stops on every reload,
  // and computing relationship + capacity for the whole book each time is
  // needless - the shape and every rule are identical, only the WHERE
  // changes. The ranker always takes the full pool.
  //
  // forUserId (focus-lists-spec.md §5): whose route this pool is ranked for.
  // Rides on every candidate next to `focus` so the engine can tell "my focus
  // place" from "someone else's" without another query. null = org-wide
  // (dashboard pool counts, Places standing). The engine reads both:
  // `focus` sets the cadence (schedulingEngine.effectiveCadenceDays), and
  // the pair decides band 1 and focus_elsewhere (rankKey, eligibility).
  const places = placeIds
    ? await db('places').whereIn('id', placeIds).select('*')
    : await db('places').select('*');

  const completedVisits = await db('visits')
    .where({ status: 'completed' })
    .whereNotNull('place_id')
    .orderBy('place_id')
    .orderBy('scheduled_date', 'desc')
    .select('place_id', 'scheduled_date');

  const lastVisitByPlace = {};
  for (const v of completedVisits) {
    if (!lastVisitByPlace[v.place_id]) lastVisitByPlace[v.place_id] = v.scheduled_date;
  }

  // Fatigue counts DISTINCT DAYS visited, not visit rows. One visit row is one
  // person met, so meeting three contacts at a place in a single afternoon
  // writes three rows - counting rows would burn three quarters of the
  // 4-visit fatigue budget for what was actually one trip, stretching that
  // place's cadence as if it were being over-serviced and pushing it DOWN the
  // priority list. Fatigue is about how often we show up, not how many
  // conversations happened once we were there.
  const fatigueCutoff = daysBeforeUTC(today, defaultSchedulingConfig.FATIGUE_WINDOW_DAYS);
  const recentDaysByPlace = {};
  for (const v of completedVisits) {
    if (v.scheduled_date >= fatigueCutoff && v.scheduled_date <= today) {
      if (!recentDaysByPlace[v.place_id]) recentDaysByPlace[v.place_id] = new Set();
      recentDaysByPlace[v.place_id].add(v.scheduled_date);
    }
  }
  const recentCounts = {};
  for (const [placeId, days] of Object.entries(recentDaysByPlace)) {
    recentCounts[placeId] = days.size;
  }

  // One query for the whole pool's binding commitments (earliest OUTSTANDING
  // promised_date per place) - same "fetch everything, reduce to first-wins"
  // shape the old next_visit_date reconstruction had, just sourced from
  // place_commitments now instead of rebuilt out of visit history on every
  // run. See services/placeCommitments.js's own header for why "binding" is
  // earliest-by-date, not earliest-created, and why a kept promise actually
  // retires now (fulfillCommitment discharges it) instead of pinning the
  // place to COMMITMENT forever.
  const bindingCommitmentByPlace = await getBindingCommitmentsForPlaces(db);

  // Every place's OTHER open planned visits - fed to eligibility() as its
  // own field (plannedVisitDates), never merged into lastVisitByPlace above.
  // lastVisitByPlace also drives urgency()/rankKey's cadence math; a planned
  // visit hasn't happened yet and must not make a place look more-recently-
  // serviced than it is (see conflictDetection.js's FLOOR_PLANNED and the
  // 2026-08 remediation ticket's Step 3). A place can have more than one
  // planned visit on the books (nothing prevented two reps from each
  // planning it before this ticket), so this keeps every date, not just one.
  const plannedVisits = await db('visits')
    .where({ status: 'planned' })
    .whereNotNull('place_id')
    .select('place_id', 'scheduled_date');
  const plannedDatesByPlace = {};
  for (const v of plannedVisits) {
    (plannedDatesByPlace[v.place_id] ||= []).push(v.scheduled_date);
  }

  // Relationship level is computed, not stored (services/relationship.js) -
  // fetched once for the WHOLE pool here, exactly like the three lookups
  // above, because this function runs on every draft generation across every
  // place. A per-place call here would be catastrophic.
  //
  // `asOf: today` only: the spec's per-day re-evaluation (a place's
  // relationship decays a little further on day 5 of a plan than on day 1) is
  // deliberately out of scope for now - computeRelationshipForPlaces already
  // takes asOf so threading a per-day date through generateDraft later won't
  // need to touch this call site's shape.
  const relationshipByPlace = await computeRelationshipForPlaces(db, places.map((p) => p.id), { asOf: today });

  // Capacity level is computed too now (services/capacity.js,
  // capacity-computation-spec.md step 6) - same "fetch once for the whole
  // pool" reasoning as relationship above, not a per-place call. Unlike
  // relationship, capacity's own `level` field is already override-aware
  // (computeCapacityForPlaces resolves override precedence internally - see
  // its own comment), so there's no separate "effective level" helper to
  // call here the way relationshipFor() provides one.
  const capacityByPlace = await computeCapacityForPlaces(db, places.map((p) => p.id), { asOf: today });

  // rotation-spec.md §3.7 - a place whose trailing-year referrals are mostly
  // private pay moves up a capacity row in the ranker. Needs enough
  // CLASSIFIED referrals to mean anything (the same count gate the measured
  // floor uses), and never applies to our own office.
  const payerMix = await payerMixByPlaceId(db, places.map((p) => p.id), today);

  // The place's ACTIVE focus entry, whoever owns it (cadence describes the
  // place, not the viewer - §3.2). One batched query, like the lookups above.
  const focusByPlace = await activeFocusByPlace(db, placeIds ? places.map((p) => p.id) : null);
  const privatePayProducer = (place) => {
    if (place.is_internal) return false;
    const mix = payerMixFor(payerMix, place.id);
    return mix.classified >= defaultSchedulingConfig.MEASURED_MIN_REFERRAL_COUNT
      && mix.private_share != null
      && mix.private_share >= defaultSchedulingConfig.PRIVATE_PAY_BUMP_SHARE;
  };

  return places.map((place) => ({
    place,
    lastVisitDate: lastVisitByPlace[place.id] || null,
    recentCompletedCount: recentCounts[place.id] || 0,
    nextVisitDate: bindingCommitmentByPlace.get(place.id)?.promised_date ?? null,
    plannedVisitDates: plannedDatesByPlace[place.id] || [],
    // The EFFECTIVE level - a manual override wins over the computed value,
    // which is the whole point of the override existing.
    relationshipLevel: relationshipFor(relationshipByPlace, place.id).effective_level,
    capacityLevel: capacityByPlace.get(place.id)?.level ?? null,
    // 'unknown' means the next visit here is a pre-qualification visit
    // (scheduleGenerator.js's defaultVisitTypeForCapacity) - since the
    // rotation (2026-09-04) that is ALL confidence decides; it no longer
    // moves a place between tiers.
    capacityConfidence: capacityByPlace.get(place.id)?.confidence ?? null,
    // Qualification (2026-09-02): `false` drops the place out of the
    // generator entirely - see schedulingEngine.js's eligibility(). `?? null`
    // is load-bearing: null means nobody has been asked, which must stay
    // ELIGIBLE, so a place missing from capacityByPlace can never be
    // accidentally excluded.
    capacityQualified: capacityByPlace.get(place.id)?.qualified ?? null,
    privatePayProducer: privatePayProducer(place),
    focus: focusByPlace.get(place.id) ?? null,
    forUserId,
  }));
}

function daysBeforeUTC(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - n);
  return dt.toISOString().slice(0, 10);
}

// The latest date validateDays allows - walks forward from `today` one day
// at a time, only counting weekdays (Mon-Fri) against MAX_DAYS_AHEAD, so a
// Saturday/Sunday inside the window doesn't shrink the actual planning
// horizon. A weekend date that ends up inside the resulting window is still
// itself selectable (this only affects where the boundary lands, not which
// dates within it are pickable).
function maxPlanDateUTC(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  let remaining = planningConfig.MAX_DAYS_AHEAD;
  while (remaining > 0) {
    dt.setUTCDate(dt.getUTCDate() + 1);
    const dow = dt.getUTCDay(); // 0 = Sunday, 6 = Saturday
    if (dow !== 0 && dow !== 6) remaining--;
  }
  return dt.toISOString().slice(0, 10);
}

// Visits are only ever planned Mon-Fri - validateDays rejects a weekend date
// outright rather than just excluding it from the MAX_DAYS_AHEAD count.
function isWeekendUTC(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 || dow === 6;
}

// The raw-query half of mergeLockedElsewhereIds, scoped to one date. Used by
// addStop/getDayZones/selectDayZone/getSuggestions to steer a rep away from
// a place another rep is ALREADY drafting, on top of what's already
// actually committed, for the one specific date each of those acts on -
// reduces how often a collision arises at all. Deliberately NOT used at
// commit time - see committedElsewherePlaceIds below for why that needs a
// narrower check. Bulk multi-date generation uses
// lockedElsewherePlaceIdsByDate instead (see its header for why a single
// date isn't enough there).
async function lockedElsewherePlaceIds(db, { date, userId }) {
  // Status-filtered the same way visits.js's own same-date collision check
  // is (see routes/visits.js's POST /visits) - a skipped visit never
  // happened, so it must not block the date for anyone else either.
  const committedRows = await db('visits').where({ scheduled_date: date }).whereNotNull('place_id').whereIn('status', ['planned', 'completed']).select('place_id');
  const otherDraftRows = await db('schedule_draft_stops as s')
    .join('schedule_drafts as d', 'd.id', 's.draft_id')
    .where('s.date', date)
    .whereNot('d.user_id', userId)
    .select('s.place_id');
  return mergeLockedElsewhereIds({ committedRows, otherDraftRows });
}

// Bulk counterpart to lockedElsewherePlaceIds: one query pair for EVERY date
// in a multi-day generation window, grouped by date in JS (same
// reduce-multiple-rows-to-one-per-key precedent as buildCandidatePool/
// loadDraftView) instead of one query pair per day. This is what lets
// generateAndPersistDraft give generateDraft a real per-date lock set -
// without it, a place another rep already has specifically on day 3 of the
// window has no way to be excluded from day 3 without the caller running
// this per date anyway.
async function lockedElsewherePlaceIdsByDate(db, { dates, userId }) {
  const rowsByDate = {};
  for (const date of dates) rowsByDate[date] = { committedRows: [], otherDraftRows: [] };
  if (dates.length === 0) return {};

  // Same status filter as lockedElsewherePlaceIds/committedElsewherePlaceIds
  // above - this is the bulk sibling that feeds real multi-day generation
  // (generateAndPersistDraft), so a skipped visit incorrectly blocking a
  // date here matters more than the other two, not less.
  const committedRows = await db('visits').whereIn('scheduled_date', dates).whereNotNull('place_id').whereIn('status', ['planned', 'completed']).select('scheduled_date', 'place_id');
  for (const row of committedRows) rowsByDate[row.scheduled_date].committedRows.push(row);

  const otherDraftRows = await db('schedule_draft_stops as s')
    .join('schedule_drafts as d', 'd.id', 's.draft_id')
    .whereIn('s.date', dates)
    .whereNot('d.user_id', userId)
    .select('s.date', 's.place_id');
  for (const row of otherDraftRows) rowsByDate[row.date].otherDraftRows.push(row);

  // Per-date union via mergeLockedElsewhereIds (now detector-backed) instead
  // of building each date's Set by hand - same reasoning as
  // lockedElsewherePlaceIds/committedElsewherePlaceIds: one decision
  // function, not a third copy of "union means locked".
  const byDate = {};
  for (const date of dates) byDate[date] = mergeLockedElsewhereIds(rowsByDate[date]);
  return byDate;
}

// What actually blocks a COMMIT: real `visits` rows only, never another
// user's still-uncommitted draft stops. Confirmed necessary by the
// two-user smoke test: using lockedElsewherePlaceIds (which also counts
// other drafts) here deadlocked BOTH reps out of ever committing a place
// they each independently had in their own still-open draft - neither
// commit could succeed, since each saw the other's uncommitted draft as a
// lock. An uncommitted draft is a proposal, not a claim; first to actually
// commit is the only real lock, so this only looks at `visits`.
async function committedElsewherePlaceIds(db, { date }) {
  // Same status filter as lockedElsewherePlaceIds above, for the same
  // reason: a skipped visit releases the date immediately, it doesn't hold it.
  const rows = await db('visits').where({ scheduled_date: date }).whereNotNull('place_id').whereIn('status', ['planned', 'completed']).select('place_id');
  return new Set(rows.map((r) => r.place_id));
}

// A place already used anywhere in THIS user's own active draft (any date) -
// separate from lockedElsewhere, which is specifically about other reps'
// commitments/drafts. Mirrors generateDraft()'s existing in-memory
// dedupe-across-days behavior.
async function ownDraftPlaceIds(db, draftId) {
  const rows = await db('schedule_draft_stops').where({ draft_id: draftId }).select('place_id');
  return new Set(rows.map((r) => r.place_id));
}

// Every date this user has a still-open (status: 'planned') visits row on,
// with its visit count - this is the "Already Planned" list's own data,
// so it's unscoped by source/planner_committed on purpose (fixed
// 2026-08-25): a manual-only date - nothing on it ever went through
// commitDay - is a real commitment a rep made and deserves to show up here
// exactly like a planner-committed one does, not just once it happens to
// share a date with one. Deliberately excludes completed/skipped visits:
// those are finished history, not an open plan.
//
// This is NOT the "can this date be selected/regenerated" gate - that's a
// separate, deliberately narrower question answered by committedDatesForUser
// below. The two used to be the same query (this function derived from a
// planner_committed-gated set), which meant a manual-only date was invisible
// here too - caught 2026-08-25 when a manually-planned visit with no
// planner-committed sibling that day, and zero further proposed stops once
// the date was generated, turned out to be unreachable anywhere in Route
// Planner (openDays' "already reflected in Already Planned above" assumption
// was false for it). Splitting the two queries apart fixes the visibility
// gap without touching the selection gate's own scoping.
//
// Scoped to today-or-later: a past date can never be selected/generated
// anyway, so there's no reason to drag the user's full visit history through
// this query as it grows over time.
async function committedDateSummaries(db, userId, { today } = {}) {
  const cutoff = today || orgToday();
  const rows = await db('visits')
    .where({ user_id: userId, status: 'planned' })
    .andWhere('scheduled_date', '>=', cutoff)
    .groupBy('scheduled_date')
    .orderBy('scheduled_date')
    .select('scheduled_date as date')
    .count('* as count');
  return rows.map((r) => ({ date: r.date, count: Number(r.count) }));
}

// The actual visits behind one "Already Planned" row - same user+date+
// status: 'planned' scope as committedDateSummaries above, so the list a
// rep sees after clicking a day always matches that day's count exactly
// (and never includes a completed/skipped visit that happens to share the
// date). Left-joins `places` for category/address/city/zip since a visit's
// place can be detached (place_id null, or the row simply gone) - v.place_name
// is the detach-safe snapshot, always present regardless.
// Includes v.scheduled_date/notes/status even though every row here is
// necessarily on `date` and status:'planned' (both already fixed by the where
// clause) - PlannedDayModal's "View visit" action feeds a row straight into
// UpcomingVisitDetailModal (status included: VisitLogModal uses it to decide
// whether its Date field is editable), which would otherwise show a blank
// header date.
//
// The person_* snapshot columns are NOT here anymore: they moved onto
// `visit_encounters` in 20260806000000_split_visit_encounters.js, and every
// row this returns is status:'planned' - a trip that hasn't happened yet, so
// it has no encounters at all until it's actually logged. There is nothing
// real to join to. (UpcomingVisitDetailModal now says exactly that in place
// of the old contact line.) Deliberately not a left join to
// visit_encounters either: a logged trip can carry several, which would emit
// the same visit once per person met and duplicate rows in a list whose
// whole contract is "one row per planned visit".
async function committedDayVisits(db, userId, date) {
  const rows = await db('visits as v')
    .leftJoin('places as p', 'v.place_id', 'p.id')
    // Manual Visit Planning spec §5/§7.3 - see committedVisitsQuery's
    // identical join above for why this is separate from user_id/v.user_id.
    .leftJoin('users as creator', 'creator.id', 'v.created_by_user_id')
    .where({ 'v.user_id': userId, 'v.scheduled_date': date, 'v.status': 'planned' })
    .orderBy('v.sort_order')
    .select(
      'v.id as visit_id',
      'v.place_id',
      'v.place_name',
      'v.visit_type',
      'v.scheduled_date',
      'v.status',
      'v.notes',
      'v.user_id',
      'v.planned_manually',
      'v.created_by_user_id',
      'creator.name as created_by_name',
      'p.category',
      'p.address',
      'p.city',
      'p.zip'
    );

  // Cross-rep hard-floor warning (informational only - see
  // crossRepFloorWarning.js), for the "Already Planned" day drill-down
  // (PlannedDayModal.jsx). Batched once across this day's distinct places.
  const byPlace = await crossRepVisitsByPlace(db, rows.map((r) => r.place_id));
  return rows.map((r) => ({
    ...r,
    crossRepFloorWarning: findCrossRepFloorWarning(
      { id: r.visit_id, user_id: r.user_id, place_id: r.place_id, scheduled_date: r.scheduled_date, status: r.status },
      byPlace.get(r.place_id) || [],
      defaultSchedulingConfig
    ),
  }));
}

// Every date that's locked from a fresh /generate call (see validateDays)
// because at least one visit commitDay ever created (planner_committed: 1)
// is still open on it - a committed day is done, not something a future
// plan should ever touch again.
//
// Gate scoped to planner_committed (fixed 2026-08-22 - see
// 20260822000000_add_visits_planner_committed.js): this used to gate on
// source: 'planner' instead, which broke the moment editVisit started
// promoting ANY successful hand-edit - even a notes-only one - to source:
// 'manual' (services/manualVisits.js's editVisit). A rep fixing a typo on
// the day's only committed visit would flip its `source` away from
// 'planner' and silently drop the whole date out of this gate, reopening it
// for a fresh /generate even though the visit was still sitting there,
// unresolved - confirmed live before this fix. planner_committed is a
// permanent birth fact set once by commitDay and never touched again by
// anything, including editVisit's promotion, so it can't be erased by an
// unrelated later edit the way `source` can.
//
// A manual-only date (nothing here ever went through commitDay) still
// correctly does NOT gate - a manually-planned visit is already a fixed,
// budget-consuming stop the generator routes around via the plain
// same-place-same-day exclusion (lockedElsewherePlaceIds/
// committedElsewherePlaceIds, both unscoped by source) and
// committedVisitsQuery/evaluateDay's budget accounting - blocking day
// SELECTION on top of that would add nothing, it would just make a
// manually-planned day unreachable from the planner entirely (reversed
// 2026-08-19, see feedback_route_planner_proposals_only). `source` itself
// stays the right scoping for reopenCommittedDay just below, which is a
// different question ("can this row be pulled back into a re-orderable
// draft right now" - correctly still 'no' once a rep has hand-edited it).
//
// Deliberately its own query rather than derived from committedDateSummaries
// above (split 2026-08-25) - that function is now intentionally unscoped by
// planner_committed so manual-only dates show up in "Already Planned", and
// reusing it here would have silently widened this selection gate to match,
// re-blocking the exact manual-only dates the 2026-08-19 reversal freed up.
async function committedDatesForUser(db, userId, { today } = {}) {
  const cutoff = today || orgToday();
  const rows = await db('visits')
    .where({ user_id: userId, status: 'planned', planner_committed: 1 })
    .andWhere('scheduled_date', '>=', cutoff)
    .groupBy('scheduled_date')
    .select('scheduled_date as date');
  return new Set(rows.map((r) => r.date));
}

async function getActiveDraft(db, userId) {
  return db('schedule_drafts').where({ user_id: userId }).orderBy('id', 'desc').first();
}

async function createDraft(db, { userId, params }) {
  const [inserted] = await db('schedule_drafts').insert({ user_id: userId, params_json: JSON.stringify(params) }).returning('id');
  return knex.extractId(inserted);
}

async function deleteDraft(db, draftId) {
  await db('schedule_drafts').where({ id: draftId }).del(); // cascades to schedule_draft_stops
}

async function assertOwnsDraft(db, draftId, userId) {
  const draft = await db('schedule_drafts').where({ id: draftId }).first();
  if (!draft) {
    const err = new Error('Draft not found');
    err.status = 404;
    throw err;
  }
  if (draft.user_id !== userId) {
    const err = new Error('Not your draft');
    err.status = 403;
    throw err;
  }
  return draft;
}

// Builds (or, with `regenerate: true`, rebuilds) a user's active draft.
// The candidate pool + engine call (generateDraft, which may make several
// matrix reads + local solves - see routeOptimizer.js/scheduleGenerator.js)
// run OUTSIDE any DB transaction: holding a SQLite transaction open across
// several days' worth of that work would lock the whole database file for
// writes for the duration, blocking every other request. Only the final
// persistence step (delete-old + insert-new draft rows) is wrapped in one.
//
// lockedElsewhere is computed per DATE across the whole window up front
// (lockedElsewherePlaceIdsByDate, one query pair for every day being
// planned rather than one per day) and handed to generateDraft as
// `lockedByDate`, which re-derives each candidate's flag fresh every
// iteration of its day loop - see that function's header for why a single
// flag computed once against generation-day used to miss a place locked
// specifically on a LATER date in the window (it would get proposed there,
// then rejected at commit by committedElsewherePlaceIds, which is correctly
// date-scoped). The per-day suggestions/addStop endpoints below were never
// affected by this - they already re-check lockedElsewhere fresh against
// their one specific date.
async function generateAndPersistDraft({ userId, params, regenerate = false }) {
  const today = params.today || orgToday();

  const existing = await getActiveDraft(knex, userId);
  if (existing && !regenerate) return loadDraftView(knex, existing.id);

  const committedDates = await committedDatesForUser(knex, userId, { today });
  const days = validateDays(params.days, { today, committedDates });
  const fullParams = {
    days,
    homeBase: params.homeBase,
    zoneOverrides: params.zoneOverrides ?? {},
  };

  // Ranked for the draft's owner (focus-lists-spec.md §5): their due focus
  // places are band 1, and another rep's focus places are never proposed.
  const basePool = await buildCandidatePool(knex, { today, forUserId: userId });
  const lockedByDate = await lockedElsewherePlaceIdsByDate(knex, { dates: fullParams.days.map((d) => d.date), userId });

  // A date can already carry a real committed visit the moment generation
  // runs on it now (most commonly a manual visit planned first - see
  // committedDatesForUser's own comment on why that no longer blocks the
  // date outright). Reuses evaluateDay's exact committed-segment math (real
  // cached drive time between committed stops, same as the view-time budget
  // accounting already does) purely to learn how many
  // minutes are already spoken for - the `[]` proposed-stops argument means
  // this only ever reads back `totalMinutes`, never a start point or zone,
  // so generateDraft's per-day budget shrinks but which zone gets picked and
  // where a proposed stop's drive time starts from are untouched. See
  // generateDraft's own comment on why that split matters.
  const committedRows = await committedVisitsQuery(knex, { userId }).whereIn('v.scheduled_date', fullParams.days.map((d) => d.date));
  const committedByDate = {};
  for (const row of committedRows) (committedByDate[row.scheduled_date] ||= []).push(row);
  const committedMinutesByDate = {};
  for (const date of Object.keys(committedByDate)) {
    const evaluated = await evaluateDay(knex, [], { homeBase: fullParams.homeBase, budgetMinutes: Infinity, committed: committedByDate[date] });
    committedMinutesByDate[date] = evaluated.totalMinutes;
  }

  const { days: generatedDays } = await generateDraft({
    candidates: basePool,
    days: fullParams.days,
    homeBase: fullParams.homeBase,
    zoneOverrides: fullParams.zoneOverrides,
    lockedByDate,
    committedMinutesByDate,
    optimizeRoute: boundOptimizeRoute,
  });

  return knex.transaction(async (trx) => {
    // Re-check inside the transaction: another generate call could have run
    // between the read above and now.
    const stillExisting = await getActiveDraft(trx, userId);
    if (stillExisting && !regenerate) return loadDraftView(trx, stillExisting.id);
    if (stillExisting) await deleteDraft(trx, stillExisting.id);

    const draftId = await createDraft(trx, { userId, params: fullParams });

    const rows = [];
    for (const day of generatedDays) {
      day.stops.forEach((stop, i) => {
        rows.push({ draft_id: draftId, date: day.date, place_id: stop.place_id, visit_type: stop.visitType || null, sort_order: i });
      });
    }
    if (rows.length > 0) await trx('schedule_draft_stops').insert(rows);

    return loadDraftView(trx, draftId);
  });
}

// place_id -> explain (rotation-spec.md §3.9) for the given places as of
// `date`. Built from the same candidate shape the ranker ranks, but WITHOUT
// the eligibility filter: a stop already sitting in a draft can have become
// ineligible since it was proposed (someone else's commit put it under the
// floor), and the row still needs to say where the place stands.
//
// forUserId is the DRAFT OWNER (focus-lists-spec.md §5), so a stored stop on
// the owner's focus list explains as band 'focus' - the same band the ranker
// gave it when it was proposed.
async function explainForPlaces(db, placeIds, date, { forUserId = null } = {}) {
  const out = new Map();
  const ids = [...new Set(placeIds)];
  if (!ids.length) return out;
  const pool = await buildCandidatePool(db, { today: date, placeIds: ids, forUserId });
  for (const c of pool) {
    out.set(c.place.id, explainCandidate({ ...c, today: date, config: defaultSchedulingConfig }));
  }
  return out;
}

function toDraftStopShape(row) {
  return {
    place_id: row.id,
    place_name: row.name,
    stop_id: row.stop_id,
    region: row.region,
    lat: row.lat,
    lng: row.lng,
    visitType: row.visit_type,
    category: row.category,
    // No `tier` any more, and deliberately NOT row.capacity_level either:
    // these rows come from `p.*`, so that name carries the DEAD legacy
    // column (the frozen 2026-07-12 keyword seed), not the computed level.
    // Callers attach the real one from computeCapacityForPlaces - see both
    // loadDraftView and loadDraftDayView below.
    address: row.address,
    city: row.city,
    zip: row.zip,
  };
}

// Real `visits` rows already committed for this user - shown ALONGSIDE
// (never instead of) whatever's still left in the draft for that date.
// commitDay always commits a day's stops as a single unit and clears every
// schedule_draft_stops row for that date (plus drops the date from
// params.days once anything committed), so this draft's OWN commit action
// can never leave both non-empty for the same day. They can still coexist
// if a visit for that date was logged outside this draft entirely (directly,
// or via another draft) while this draft still lists the date as open.
// Read-only here: editing an already-committed visit goes through the
// normal visit-log flow elsewhere in the app (PersonDetail/PlaceDetail), not
// this draft UI. `place_id` can be null (detach-not-delete) - the left join
// and the `place_name` snapshot column both exist specifically to survive
// that.
//
// status: 'planned' only, any source - same scope committedDayVisits and
// committedDateSummaries above already use for this exact "Already
// Planned"/budget-accounting concept (deliberately NOT gated to
// planner_committed like committedDatesForUser is: a manual visit still has
// to count here as a real, budget-consuming commitment for the day, even
// though it no longer blocks the day from being selected in the first
// place). Same reason as committedDayVisits too: RoutePlanner.jsx renders
// every row here under its own "Planned" section, so a completed (or
// skipped) visit that happens to share the date would show up mislabeled as
// still-open, duplicated once per real visit row logged that day at that
// place. A completed visit isn't "still open on the books" - it already
// happened; it has no business in a list whose whole point is "what's
// already committed for this day that the proposal below doesn't need to
// re-suggest."
function committedVisitsQuery(db, { userId }) {
  return db('visits as v')
    .leftJoin('places as p', 'p.id', 'v.place_id')
    // Manual Visit Planning spec §7.3/§5 - the creator's name, for the
    // "Planned by {Name}" marker on a cross-rep manual stop. Joined
    // separately from `userId` (always the CURRENT rep in this query - a
    // draft is always someone's own): created_by_user_id is who actually
    // decided to plan the stop, which can be a different rep entirely.
    .leftJoin('users as creator', 'creator.id', 'v.created_by_user_id')
    .where({ 'v.user_id': userId, 'v.status': 'planned' })
    .orderBy('v.sort_order')
    .select(
      'v.id as visit_id',
      'v.place_id',
      'v.place_name',
      'v.visit_type',
      'v.status',
      // v.outcome is gone - outcome is per-ENCOUNTER as of
      // 20260806000000_split_visit_encounters.js, and this list ("Planned",
      // in RoutePlanner.jsx) never rendered it. Dropped rather than re-joined:
      // a trip has zero-or-many outcomes now, so there's no honest single
      // value to put here, and nothing was reading it.
      'v.scheduled_date',
      'v.sort_order',
      // RoutePlanner's PLANNED rows open UpcomingVisitDetailModal, whose Edit
      // panel seeds its Notes field from this and writes the field back on
      // save - without it that panel would start blank and silently clear a
      // real note. committedDayVisits already selects it, for the same modal
      // reached from the Calendar.
      'v.notes',
      // Manual Visit Planning spec §7.3/§5 - the "manually planned by {Name}"
      // marker needs these on the committed row itself; a manual visit is
      // never a draft stop (it's already a real `visits` row), so this is the
      // only place they can come from.
      'v.planned_manually',
      'v.created_by_user_id',
      'creator.name as created_by_name',
      // Constant across this query (the where clause above pins it to
      // `userId`), selected anyway so the row is self-describing: client-side
      // api.js's manualPlanNote decides whether to name the planner by
      // comparing creator against ASSIGNEE, and a row without user_id would
      // leave it comparing against undefined. committedDayVisits already
      // selects it, for the same marker.
      'v.user_id',
      // checkpoint 6's staleAddress finding: when this visit was committed,
      // compared against the place's own address_changed_at below - see
      // attachStaleAddressFinding.
      'v.created_at as visit_created_at',
      'p.category',
      'p.address',
      'p.city',
      'p.zip',
      // lat/lng: needed so evaluateDay can route the committed segment for
      // real (see its header) - not previously selected because nothing
      // read them before that fix.
      'p.lat',
      'p.lng',
      'p.address_changed_at'
    );
}

// Cached-matrix time evaluation for a day's PROPOSED stops IN THEIR CURRENT
// ORDER - never resequences (see routeOptimizer.js's getRouteLegMinutes
// header for why that matters for live-edit recalc).
//
// `committed` (this day's already-planned real visits, from
// committedVisitsQuery) is packed FIRST, in its existing order, to work out
// how much of the day's budget and drive time they've already spent, and
// where they leave the rep - the proposed stops below are then evaluated
// against what's LEFT of the budget, starting from THAT location instead of
// always homeBase. Before this, a day with real committed visits still
// reported the full budgetMinutes as available and every proposed stop's
// drive time as if the day started fresh from home - harmless while
// committed-alongside-proposed was a rare edge case, but wrong on both
// counts, more so once one-at-a-time commits become the normal flow.
//
// This assumes committed always happens BEFORE every proposed stop - true
// today (a day is only ever partially committed as a whole batch, e.g. one
// day of a multi-day draft accepted while others stay open), but not
// necessarily true anymore once a single visit can be committed for later in
// the day while earlier stops are still just proposed. Not solved here -
// there's no time-of-day field yet for anything in a day, only list order,
// so "committed-then-proposed" is the only ordering the data can actually
// support. A committed stop missing coordinates (isGeocoded) is skipped for
// routing purposes, same as everywhere else in this file - its time still
// counts, it just can't contribute a drive leg.
async function evaluateDay(db, stops, { homeBase, budgetMinutes, committed = [] }) {
  const committedStops = committed.filter(isGeocoded).map((c) => ({ place_id: c.place_id, lat: c.lat, lng: c.lng, visitType: c.visit_type }));

  let committedMinutes = 0;
  let start = homeBase;
  // usedFallback (checkpoint 5): true once ANY leg of the day - committed or
  // proposed - fell back to the geometric estimate for want of a cached real
  // distance, so the caller can show the day's numbers as provisional rather
  // than presenting a fallback-derived total as if it were real. See
  // routeOptimizer.js's identical field on getRouteLegMinutes for the
  // "never flag the home leg" policy this inherits.
  let usedFallback = false;
  if (committedStops.length > 0) {
    // Unbounded budget here on purpose - this pass exists to learn the
    // committed segment's true total time and end point, not to flag it as
    // over/under anything itself (it's already real, not a proposal to
    // trim). The day's actual overBudget verdict comes from the combined
    // total against the real budgetMinutes, below.
    const committedLegs = await getRouteLegMinutes(db, { start: homeBase, stops: committedStops });
    if (committedLegs.usedFallback) usedFallback = true;
    const committedResult = evaluateOptimizedTimeBlock(committedStops, committedLegs.legMinutes, { start: homeBase, budgetMinutes: Infinity });
    committedMinutes = committedResult.totalMinutes;
    const last = committedResult.stops[committedResult.stops.length - 1];
    // place_id carried forward (not just lat/lng) so the proposed segment's
    // OWN first leg - last committed stop -> first proposed stop, a real
    // place-to-place pair - can still be matrix-matched and correctly
    // tracked by getRouteLegMinutes' usedFallback below, rather than reading
    // as id-less and silently treated like the home leg.
    start = { place_id: last.place_id, lat: last.lat, lng: last.lng };
  }

  const proposedBudget = budgetMinutes - committedMinutes;

  // Ungeocoded proposed stops have no honest drive-time estimate (same rule
  // driveTime.js's isGeocoded()-filtered paths follow elsewhere) - dropped
  // before the matrix lookup rather than let a null lat/lng reach it.
  const geocodedStops = stops.filter(isGeocoded);
  if (geocodedStops.length === 0) {
    return { stops: [], totalMinutes: committedMinutes, remainingMinutes: proposedBudget, overBudget: proposedBudget < 0, usedFallback };
  }

  const legs = await getRouteLegMinutes(db, { start, stops: geocodedStops });
  if (legs.usedFallback) usedFallback = true;
  const result = evaluateOptimizedTimeBlock(geocodedStops, legs.legMinutes, { start, budgetMinutes: proposedBudget });

  // result.remainingMinutes already came out of packStops as
  // `proposedBudget - result.totalMinutes`, which - since proposedBudget is
  // itself `budgetMinutes - committedMinutes` - already equals
  // `budgetMinutes - (committedMinutes + result.totalMinutes)`: the correct
  // whole-day remaining figure. Only totalMinutes needs combining explicitly,
  // so the UI's "~Xm of Yh" reads as the WHOLE day's usage (committed +
  // proposed), not just the still-open proposal.
  const totalMinutes = committedMinutes + result.totalMinutes;
  return { ...result, totalMinutes, overBudget: result.remainingMinutes < 0, usedFallback };
}

// Full recalculated draft (every day) - the "live workspace" read. Nothing
// here is cached: every call re-derives running totals/overBudget flags from
// the currently-persisted stops, matching this app's existing "no manual
// fields that need upkeep" convention (referralMetrics.js works the same
// way). Days with zero stops still appear (one per params.days entry - the
// exact dates the user picked at generate time) rather than silently
// vanishing.
// Which of `placeIds` already has a completed visit dated exactly `today` -
// by ANYONE, not just this draft's owner (an ad-hoc visit logged by another
// rep counts too). Surfaced as `alreadyVisitedToday` on a draft stop
// (see loadDraftView/loadDraftDayView below) so a place that got a real
// visit today doesn't just silently keep sitting in a future day's proposal
// with no indication - the draft's own persisted stops are never
// re-validated against eligibility on read (only new candidate selection
// is), so this is a deliberately narrow, targeted flag rather than a fix to
// that broader gap. Informational only: still fully addable/removable/
// committable, same "warn, don't block" spirit as the visits.js collision
// check on ad-hoc creation.
async function alreadyVisitedTodayPlaceIds(db, placeIds, today) {
  if (!placeIds.length) return new Set();
  const rows = await db('visits')
    .where({ status: 'completed', scheduled_date: today })
    .whereIn('place_id', placeIds)
    .select('place_id');
  return new Set(rows.map((r) => r.place_id));
}

// A draft stop whose place already has a real `visits` row (planned or
// completed) dated exactly the stop's OWN date is stale, not just
// warning-worthy: eligibility was satisfied when the stop was added, but a
// real visit has since landed on this exact place+date (logged outside this
// draft, via another draft's commit, or by another rep) - showing "propose a
// visit here" next to a place that already has one that day is never
// correct, unlike the softer FLOOR_*/DRAFT_ELSEWHERE conflicts a rep might
// reasonably keep and override. detectConflictsForStops already computes
// SAME_DATE_VISIT for exactly this case (see conflictDetection.js); this
// just acts on it - drops the stop - instead of only rendering it as a
// warning banner next to a proposal that's already spoken for.
function hasSameDateVisitConflict(conflicts) {
  return (conflicts || []).some((c) => c.type === 'SAME_DATE_VISIT');
}

// Splits a day's already-shaped stops into the ones the proposal still
// holds and the ones a real same-date visit has claimed since they were
// added. Both view functions below used to apply hasSameDateVisitConflict as
// a bare .filter(), which dropped the stop correctly but told nobody: the
// row vanished from the day on the next read - and that read is triggered by
// ANY draft mutation (a reorder, a visit-type change), so the disappearance
// was decoupled in time from the collision that caused it. The stop's own
// `schedule_draft_stops` row survives regardless (this is a view-level
// filter, not a delete), so commitDay still finds it and still reports it in
// `skippedCollisions` - but only for a rep who never reloaded in between.
// Reporting the drop here closes that gap: same fact, named at the moment
// the view acts on it, in the same { place_id, place_name } shape
// skippedCollisions already uses, plus the Conflict itself so the client can
// name who took it rather than falling back to "booked elsewhere".
function partitionSameDateDrops(shapedStops) {
  const stops = [];
  const droppedCollisions = [];
  for (const stop of shapedStops) {
    if (hasSameDateVisitConflict(stop.conflicts)) {
      droppedCollisions.push({
        place_id: stop.place_id,
        place_name: stop.place_name,
        conflict: stop.conflicts.find((c) => c.type === 'SAME_DATE_VISIT'),
      });
    } else {
      stops.push(stop);
    }
  }
  return { stops, droppedCollisions };
}

// A stop's full finding list: the detector's Conflict[] for this place+date,
// plus the place's own do_not_visit mark if it's still live (see
// services/doNotVisit.js - not a conflictDetection.js finding, but it rides
// the same array so the client renders it through the one badge it already
// has). `row` is the raw joined `p.*` row, which is where the two flag
// columns live - toDraftStopShape deliberately doesn't carry them onto the
// shaped stop.
//
// This is the whole of addStop's do-not-visit handling, on purpose and for
// exactly the reason its own header gives for DRAFT_ELSEWHERE: a human
// deliberately adding a stop is trusted to have a reason a screen can't
// see, so the flag is worth SAYING, not worth refusing on. Attaching it on
// the read (rather than one-shot at add time) also catches the case a
// one-shot check never could - a place marked do-not-visit AFTER it was
// already sitting in the draft, which is the version a rep is most likely
// to have forgotten about by commit time.
// staleAddress (checkpoint 6) - same "rides the existing array" reasoning as
// do-not-visit above, checked against `row.stop_created_at`
// (schedule_draft_stops.created_at, selected alongside `p.*` by both
// loadDraftView and loadDraftDayView below) rather than `today`: this finding
// never expires on its own (see staleAddress.js's own header for why), so it
// has nothing to compare against the current date at all.
function stopFindings(row, date, conflictsByStop, today) {
  const conflicts = conflictsByStop.get(`${row.id}|${date}`) || [];
  const findings = [...conflicts];
  const dnv = doNotVisitFinding(row, today);
  if (dnv) findings.push(dnv);
  const stale = staleAddressFinding(row, row.stop_created_at);
  if (stale) findings.push(stale);
  return findings;
}

// The committed-visit sibling of stopFindings above: a real `visits` row
// carries no conflictDetection.js Conflict[] at all today (nothing has ever
// needed one), so this only ever produces the one finding that matters for
// an already-committed stop - and matters MORE here than on a proposed one,
// per the checkpoint 6 decision: a committed visit means a rep is actually
// driving there. `rows` come from committedVisitsQuery, which selects
// `visit_created_at`/`p.address_changed_at` for exactly this.
function attachStaleAddressFinding(rows) {
  return rows.map((row) => {
    // committedVisitsQuery's rows carry `place_id`, not `id` (the same
    // caller-shape everywhere else in this file - see routeOptimizer.js's
    // withMatrixId header for why that distinction matters) - shimmed here
    // so the finding's own placeId comes out right.
    const stale = staleAddressFinding({ id: row.place_id, address_changed_at: row.address_changed_at }, row.visit_created_at);
    return { ...row, conflicts: stale ? [stale] : [] };
  });
}

// Shapes one place's outstanding commitments (already earliest-first - see
// getOutstandingCommitmentsForPlaces) into the route planner's badge (Place
// Commitments spec §6.1): who it was promised to, the date, and how overdue
// - "promised" alone tells a rep nothing actionable when deciding whether to
// keep a stop. `rows` empty/missing -> null (no badge). overdueDays is 0
// both when the binding date is still in the future AND when it's due
// exactly today - "0 days overdue" isn't a useful distinction from "not yet
// overdue," so the client only renders the overdue clause when this is > 0.
function commitmentBadge(rows, today) {
  if (!rows || !rows.length) return null;
  const [binding, ...rest] = rows;
  return {
    id: binding.id,
    promisedDate: binding.promised_date,
    personName: binding.person_name || null,
    note: binding.note || null,
    overdueDays: today > binding.promised_date ? daysSince(binding.promised_date, today) : 0,
    moreCount: rest.length,
  };
}

async function loadDraftView(db, draftId) {
  const draft = await db('schedule_drafts').where({ id: draftId }).first();
  if (!draft) return null;
  const params = JSON.parse(draft.params_json);

  const stopRows = await db('schedule_draft_stops as s')
    .join('places as p', 'p.id', 's.place_id')
    .where('s.draft_id', draftId)
    .orderBy('s.date')
    .orderBy('s.sort_order')
    // stop_created_at feeds stopFindings' staleAddress check (checkpoint 6) -
    // aliased since `p.*` already carries places' own created_at.
    .select('s.id as stop_id', 's.date', 's.visit_type', 's.created_at as stop_created_at', 'p.*');

  const byDate = {};
  for (const row of stopRows) {
    (byDate[row.date] ||= []).push(row);
  }

  const dates = params.days.map((d) => d.date);
  const hoursPerDayByDate = Object.fromEntries(params.days.map((d) => [d.date, d.hoursPerDay]));

  // One query for the whole window's committed visits, grouped by date in
  // JS - same "reduce multiple rows to one-per-key in JS rather than N
  // queries in a loop" precedent this codebase already uses (see
  // buildCandidatePool/dashboard.js), instead of a query per day.
  // capacity_level for each planned stop's chip - one bulk resolution for the
  // whole window, matching what the Places directory and the Visits tab show.
  const committedRows = attachStaleAddressFinding(
    await attachCapacityLevel(db, await committedVisitsQuery(db, { userId: draft.user_id }).whereIn('v.scheduled_date', dates))
  );
  const committedByDate = {};
  for (const row of committedRows) (committedByDate[row.scheduled_date] ||= []).push(row);

  // stopRows is 's.* (minus id) + p.*' - the place's own PK comes through as
  // plain `id` (same reason toDraftStopShape below reads `row.id`, not a
  // `place_id` that was never selected).
  const todaySet = await alreadyVisitedTodayPlaceIds(db, stopRows.map((r) => r.id), orgToday());

  // Cross-rep hard-floor warning, on PROPOSED stops too (see
  // crossRepFloorWarning.js) - not just already-committed visits. This is
  // the highest-value place to show it: a rep can see the collision and
  // pick a different stop BEFORE committing, rather than only finding out
  // after. The stop isn't a real visit yet, so there's no visit id to
  // exclude (`id: null` never matches a real row) and the date comes from
  // the proposal, not a scheduled_date column.
  const crossRepByPlace = await crossRepVisitsByPlace(db, stopRows.map((r) => r.id));

  // Full detector, re-run fresh on every read (Step 3 of the 2026-08
  // remediation ticket) - not just alreadyVisitedToday/crossRepFloorWarning
  // above. Before this, a stop already sitting in the draft was never
  // re-checked against SAME_DATE_VISIT/FLOOR_COMPLETED/FLOOR_PLANNED/
  // DRAFT_ELSEWHERE after being added - another rep could commit a
  // colliding visit and the draft would keep showing the stop as if nothing
  // had changed, right up until commit time. One batched call for the
  // WHOLE draft (every date at once), not one per stop - see
  // detectConflictsForStops's header.
  const conflictsByStop = await detectConflictsForStops(
    db,
    stopRows.map((r) => ({ placeId: r.id, date: r.date })),
    { userId: draft.user_id, excludeDraftId: draftId }
  );

  // Place Commitments badge (spec §6.1) - every outstanding commitment for
  // this draft's places, one query, shaped per-stop below via the pure
  // commitmentBadge helper.
  const commitmentRowsByPlace = await getOutstandingCommitmentsForPlaces(db, stopRows.map((r) => r.id));
  // Once for the whole window, not once per date - the loop below would
  // otherwise re-resolve the same places on every iteration.
  const stopCapacity = await computeCapacityForPlaces(db, stopRows.map((r) => r.id));
  const today = orgToday();

  const days = [];
  for (const date of dates) {
    const rows = byDate[date] || [];
    // Standing is as of THIS day, not today - a stop proposed for Thursday
    // is explained against Thursday, the same date the ranker ranked it for.
    const explainByPlace = await explainForPlaces(db, rows.map((r) => r.id), date, { forUserId: draft.user_id });
    // One pass over the RAW rows (not `.map(toDraftStopShape).map(...)` as
    // this used to be) - stopFindings needs the place columns toDraftStopShape
    // drops.
    const { stops, droppedCollisions } = partitionSameDateDrops(rows.map((row) => {
      const s = toDraftStopShape(row);
      return {
        ...s,
        capacity_level: stopCapacity.get(s.place_id)?.level ?? null,
        explain: explainByPlace.get(s.place_id) ?? null,
        alreadyVisitedToday: todaySet.has(s.place_id),
        crossRepFloorWarning: findCrossRepFloorWarning(
          { id: null, user_id: draft.user_id, place_id: s.place_id, scheduled_date: date, status: 'planned' },
          crossRepByPlace.get(s.place_id) || [],
          defaultSchedulingConfig
        ),
        conflicts: stopFindings(row, date, conflictsByStop, today),
        commitment: commitmentBadge(commitmentRowsByPlace.get(s.place_id), today),
      };
    }));
    const committedForDay = committedByDate[date] || [];
    const budgetMinutes = hoursPerDayByDate[date] * 60;
    // evaluateDay sees only the kept stops, exactly as before - a dropped
    // stop must not go on counting against the day's time budget.
    const evaluated = await evaluateDay(db, stops, { homeBase: params.homeBase, budgetMinutes, committed: committedForDay });
    days.push({ date, zone: params.zoneOverrides?.[date] ?? rows[0]?.region ?? null, committed: committedForDay, droppedCollisions, ...evaluated });
  }

  return { id: draft.id, userId: draft.user_id, params, days };
}

// Same as loadDraftView but scoped to one day - what every mutation endpoint
// returns, so a reorder/add/remove/visit-type-change doesn't need to
// recompute (or transmit) every other day.
async function loadDraftDayView(db, draftId, date) {
  const draft = await db('schedule_drafts').where({ id: draftId }).first();
  if (!draft) return null;
  const params = JSON.parse(draft.params_json);

  const rows = await db('schedule_draft_stops as s')
    .join('places as p', 'p.id', 's.place_id')
    .where({ 's.draft_id': draftId, 's.date': date })
    .orderBy('s.sort_order')
    // stop_created_at feeds stopFindings' staleAddress check (checkpoint 6) -
    // see loadDraftView's identical select for why it's aliased.
    .select('s.id as stop_id', 's.visit_type', 's.created_at as stop_created_at', 'p.*');

  const todaySet = await alreadyVisitedTodayPlaceIds(db, rows.map((r) => r.id), orgToday());
  const crossRepByPlace = await crossRepVisitsByPlace(db, rows.map((r) => r.id));
  // Full detector, fresh on every read - see loadDraftView's identical
  // comment; this is its one-day sibling.
  const conflictsByStop = await detectConflictsForStops(
    db,
    rows.map((r) => ({ placeId: r.id, date })),
    { userId: draft.user_id, excludeDraftId: draftId }
  );
  // Place Commitments badge - see loadDraftView's identical comment; this is
  // its one-day sibling.
  const commitmentRowsByPlace = await getOutstandingCommitmentsForPlaces(db, rows.map((r) => r.id));
  const stopCapacity = await computeCapacityForPlaces(db, rows.map((r) => r.id));
  const explainByPlace = await explainForPlaces(db, rows.map((r) => r.id), date, { forUserId: draft.user_id });
  const today = orgToday();
  // Same single pass, same partition (and same reasoning) as loadDraftView
  // above - this is its one-day sibling, so the drop has to be reported here
  // too or every MUTATION response (reorder/add/remove/visit-type, which all
  // return this shape) would go back to silently losing the stop.
  const { stops, droppedCollisions } = partitionSameDateDrops(rows.map((row) => {
    const s = toDraftStopShape(row);
    return {
      ...s,
      capacity_level: stopCapacity.get(s.place_id)?.level ?? null,
      explain: explainByPlace.get(s.place_id) ?? null,
      alreadyVisitedToday: todaySet.has(s.place_id),
      crossRepFloorWarning: findCrossRepFloorWarning(
        { id: null, user_id: draft.user_id, place_id: s.place_id, scheduled_date: date, status: 'planned' },
        crossRepByPlace.get(s.place_id) || [],
        defaultSchedulingConfig
      ),
      conflicts: stopFindings(row, date, conflictsByStop, today),
      commitment: commitmentBadge(commitmentRowsByPlace.get(s.place_id), today),
    };
  }));
  const hoursPerDay = params.days.find((d) => d.date === date)?.hoursPerDay ?? 0;
  const budgetMinutes = hoursPerDay * 60;
  const committed = attachStaleAddressFinding(
    await attachCapacityLevel(db, await committedVisitsQuery(db, { userId: draft.user_id }).where('v.scheduled_date', date))
  );
  const evaluated = await evaluateDay(db, stops, { homeBase: params.homeBase, budgetMinutes, committed });

  return { date, zone: params.zoneOverrides?.[date] ?? rows[0]?.region ?? null, committed, droppedCollisions, ...evaluated };
}

// Adds a stop (from a suggestion, or ad hoc) to one day of a draft.
// Rejects (409) a place already used anywhere else in this user's own draft,
// or one that already has a real visit (anyone's, planned or completed) on
// this specific date - both checked fresh, not against whatever was true
// when the draft was generated. A place visited OR already planned within
// the hard floor (FLOOR_COMPLETED/FLOOR_PLANNED) is allowed through, not
// rejected - a human deliberately adding a stop is trusted to have a reason
// a screen can't see; the floor blocks GENERATION from proposing it, not
// this.
//
// DRAFT_ELSEWHERE (another rep has this place in their own uncommitted draft
// for this date) is allowed through for the same reason as of 2026-08-25 -
// it used to be a hard reject here. See manualVisits.js's header for the
// full reasoning; the short version is that commitDay has never treated
// another rep's draft as a lock, so neither surface a human drives should
// either. Nothing extra is needed to WARN about it: the stop picks up a
// DRAFT_ELSEWHERE entry in its `conflicts` on the very next read and renders
// as the same informational badge every other non-blocking conflict does.
// Generation is deliberately untouched and still steers around those places
// (lockedElsewherePlaceIdsByDate, getSuggestions) - declining to PROPOSE a
// contested place costs nobody anything, which is not the same as refusing a
// rep who asked for it by name. loadDraftDayView's own fresh read below (every stop's `conflicts`
// field, recomputed on every load - see its header) is what surfaces the
// flag, so there's no separate one-shot signal to carry out of this
// function. The reject and the flag both run through the one shared
// detector, not several separately-maintained checks (see the 2026-08
// remediation ticket).
//
// A do_not_visit place is allowed through on exactly the same terms, and
// surfaced exactly the same way (stopFindings, attached on every read) -
// see that function's own header.
async function addStop({ draftId, userId, date, placeId, visitType }) {
  await knex.transaction(async (trx) => {
    const draft = await assertOwnsDraft(trx, draftId, userId);
    const draftParams = JSON.parse(draft.params_json);
    if (!draftParams.days.some((d) => d.date === date)) {
      const err = new Error('That date is not part of this draft');
      err.status = 400;
      throw err;
    }

    const conflicts = await detectConflicts(trx, placeId, date, { userId, excludeDraftId: draftId });

    if (conflicts.some((c) => c.type === 'OWN_DRAFT_DUPLICATE')) {
      const err = new Error('That place is already in this draft');
      err.status = 409;
      throw err;
    }

    const blocking = conflicts.filter((c) => c.type === 'SAME_DATE_VISIT');
    if (blocking.length > 0) {
      // "already booked" rather than the old "already booked elsewhere":
      // with DRAFT_ELSEWHERE no longer in this filter, the only way to get
      // here is a real visit on this exact date, which may well be the
      // caller's own. The client replaces this string with a named one
      // anyway (RoutePlanner.jsx's addStopErrorMessage); this is what other
      // consumers of the endpoint see.
      const err = new Error('That place already has a visit booked for this date');
      err.status = 409;
      err.conflicts = blocking; // named/dated - see conflictDetection.js's Conflict shape
      throw err;
    }

    const place = await trx('places').where({ id: placeId }).first();
    if (!place) {
      const err = new Error('Place not found');
      err.status = 404;
      throw err;
    }
    if (!isGeocoded(place)) {
      const err = new Error("This place doesn't have map coordinates yet and can't be added to a route - geocode its address first.");
      err.status = 400;
      throw err;
    }

    const { max } = await trx('schedule_draft_stops').where({ draft_id: draftId, date }).max('sort_order as max').first();
    const nextSortOrder = (max ?? -1) + 1;

    // Same capacity-driven default as auto-generated stops (see
    // scheduleGenerator.js's defaultVisitTypeForCapacity) - only applied when
    // the caller didn't explicitly pick a type, so a deliberate choice from
    // the "add a stop" UI is never second-guessed.
    let resolvedVisitType = visitType || null;
    if (!resolvedVisitType) {
      const capacity = await computeCapacityForPlace(trx, placeId, { asOf: orgToday() });
      resolvedVisitType = defaultVisitTypeForCapacity({ level: capacity?.level ?? null, confidence: capacity?.confidence ?? 'unknown' });
    }

    // Guards against the two-request race the pre-check above (own.has(placeId))
    // can't fully close: two near-simultaneous addStop calls for the same
    // place can both pass that SELECT before either INSERT lands. The real
    // backstop is the DB-level unique(['draft_id', 'place_id']) constraint
    // (see the migration that creates schedule_draft_stops) - catch its
    // violation here and surface the same clean 409 the pre-check throws,
    // rather than letting a raw constraint error fall through as a 500. Same
    // pattern as commitDay's per-row insert loop below.
    try {
      await trx('schedule_draft_stops').insert({ draft_id: draftId, date, place_id: placeId, visit_type: resolvedVisitType, sort_order: nextSortOrder });
    } catch (err) {
      if (isUniqueViolation(err)) {
        const dupErr = new Error('That place is already in this draft');
        dupErr.status = 409;
        throw dupErr;
      }
      throw err;
    }
  });

  return loadDraftDayView(knex, draftId, date);
}

async function removeStop({ draftId, userId, date, placeId }) {
  await knex.transaction(async (trx) => {
    await assertOwnsDraft(trx, draftId, userId);
    await trx('schedule_draft_stops').where({ draft_id: draftId, date, place_id: placeId }).del();
  });
  return loadDraftDayView(knex, draftId, date);
}

// Discards just one day's still-open proposal, as if that date had never
// been picked at generate time: its stops are deleted AND the date itself is
// dropped from params.days, so it stops being a day this draft has an
// opinion about at all (unlike every other per-day mutation here, which
// keeps every date in params.days fixed - see loadDraftView). The rest of
// the draft (its other days) is untouched, and so is anything already
// committed for THIS day (any visits already logged for that date live in
// `visits`, not `schedule_draft_stops`, so this can never touch them -
// though in practice a fully-committed date is dropped from params.days by
// commitDay and can't be re-picked per validateDays, so this mostly guards
// against a visit logged outside this draft's own commit flow). If
// this was the last remaining date, the whole draft is deleted rather than
// left behind as an empty, dateless husk - returns null in that case (same
// "no active draft" shape getActiveDraft/loadDraftView return), otherwise
// the full recalculated draft view (there's no single "day view" to hand
// back once the day itself no longer exists).
async function discardDay({ draftId, userId, date }) {
  const draftDeleted = await knex.transaction(async (trx) => {
    const draft = await assertOwnsDraft(trx, draftId, userId);
    await trx('schedule_draft_stops').where({ draft_id: draftId, date }).del();

    const params = JSON.parse(draft.params_json);
    const remainingDays = params.days.filter((d) => d.date !== date);

    if (remainingDays.length === 0) {
      await deleteDraft(trx, draftId);
      return true;
    }

    await trx('schedule_drafts').where({ id: draftId }).update({ params_json: JSON.stringify({ ...params, days: remainingDays }) });
    return false;
  });

  if (draftDeleted) return null;
  return loadDraftView(knex, draftId);
}

// Discards the whole proposal - every day, not just one. Unlike
// generate({ regenerate: true }), this doesn't build a replacement; the
// caller goes back to having no active draft at all. Ownership-checked
// (unlike the bare deleteDraft() above, which trusts its caller already did
// that - this is the one entry point meant to be reachable directly from a
// route). Nothing to return: once it's gone, there's no draft left to load.
async function deleteActiveDraft({ draftId, userId }) {
  return knex.transaction(async (trx) => {
    await assertOwnsDraft(trx, draftId, userId);
    await deleteDraft(trx, draftId);
  });
}

// Auto-discards any draft still sitting in the proposal stage from a
// previous org-day - the route-planner equivalent of visitLifecycle.js's
// skip sweep. Keyed off created_at (never bumped by day-edits/reoptimize/
// partial commits - see createDraft), so this is deliberately "when was this
// proposal first made," not "when was it last touched": a draft a rep is
// still actively shaping stays exactly as fresh as the day they started it,
// same as a 'planned' visit's scheduled_date isn't reset by editing it.
// Comparing org-DATE (not a raw instant) matches the calendar-day cutoff the
// skip sweep uses, not an elapsed-hours timer - a draft from 11pm yesterday
// is stale at 12:01am today, same as one from 9am yesterday.
async function discardStaleDrafts(db, { today } = {}) {
  const cutoff = today || orgToday();
  const rows = await db('schedule_drafts').select('id', 'created_at');
  const staleIds = rows.filter((r) => orgDateOf(r.created_at) < cutoff).map((r) => r.id);
  if (staleIds.length > 0) await db('schedule_drafts').whereIn('id', staleIds).del(); // cascades to schedule_draft_stops
  return staleIds.length;
}

// Express middleware wrapper - same fire-and-continue convention as
// visitLifecycle.js's skipSweepMiddleware: a failure here must never block
// the actual request it's riding in on.
function draftDiscardMiddleware(db) {
  return async function draftDiscardSweep(req, res, next) {
    try {
      await discardStaleDrafts(db);
    } catch (err) {
      return next(err);
    }
    next();
  };
}

async function reorderDay({ draftId, userId, date, placeIds }) {
  await knex.transaction(async (trx) => {
    await assertOwnsDraft(trx, draftId, userId);
    for (let i = 0; i < placeIds.length; i++) {
      await trx('schedule_draft_stops').where({ draft_id: draftId, date, place_id: placeIds[i] }).update({ sort_order: i });
    }
  });
  return loadDraftDayView(knex, draftId, date);
}

async function setVisitType({ draftId, userId, date, placeId, visitType }) {
  await knex.transaction(async (trx) => {
    await assertOwnsDraft(trx, draftId, userId);
    await trx('schedule_draft_stops').where({ draft_id: draftId, date, place_id: placeId }).update({ visit_type: visitType || null });
  });
  return loadDraftDayView(knex, draftId, date);
}

// Re-sequences a day's stops via the cached matrix + local solver - the ONE
// mutation that's allowed to resequence, since a user clicking "Re-optimize"
// is explicitly asking for that. Every other mutation above deliberately
// preserves whatever order the stops are already in (see
// routeOptimizer.js's getRouteLegMinutes header for why that matters for
// the rest of the live-edit loop). Only reorders stops with coordinates -
// an ungeocoded stop (rare; see driveTime.js's isGeocoded) has no honest
// route to compute, so it's left at the end in its current relative order
// rather than dropped.
async function reoptimizeDay({ draftId, userId, date }) {
  await assertOwnsDraft(knex, draftId, userId);

  const draft = await knex('schedule_drafts').where({ id: draftId }).first();
  const params = JSON.parse(draft.params_json);

  const rows = await knex('schedule_draft_stops as s')
    .join('places as p', 'p.id', 's.place_id')
    .where({ 's.draft_id': draftId, 's.date': date })
    .orderBy('s.sort_order')
    .select('s.id as stop_id', 's.visit_type', 'p.*');

  const stops = rows.map(toDraftStopShape);
  const routable = stops.filter(isGeocoded);
  const unroutable = stops.filter((s) => !isGeocoded(s));

  if (routable.length < 2) return loadDraftDayView(knex, draftId, date); // nothing worth reordering

  const result = await optimizeRoute(knex, { start: params.homeBase, stops: routable });
  const newOrder = [...result.orderedStops, ...unroutable];

  // Re-check ownership inside the write transaction: time has passed since
  // the check above, and the write's correctness depends on being atomic
  // with an ownership check made right before it -
  // same reasoning as every other mutation in this file.
  await knex.transaction(async (trx) => {
    await assertOwnsDraft(trx, draftId, userId);
    for (let i = 0; i < newOrder.length; i++) {
      await trx('schedule_draft_stops').where({ draft_id: draftId, date, place_id: newOrder[i].place_id }).update({ sort_order: i });
    }
  });

  return loadDraftDayView(knex, draftId, date);
}

// Ranked, eligible candidates for one day of a draft - shared by
// getDayZones (read-only) and selectDayZone (mutating) so both agree on
// exactly which zones are on offer for a given day. Deliberately date-scoped
// (excludes only OTHER dates' placements), NOT ownDraftPlaceIds(knex,
// draftId) unscoped: this day's OWN current stops must stay in the ranked
// pool, or (a) a commitment sitting among them would be invisible to
// outOfZoneCommitments, and (b) the day's own current zone could vanish from
// the list entirely if nothing else unplaced happens to sit in it - exactly
// the "the dropdown doesn't even list what's already selected" bug that'd
// produce. Only OTHER dates' placements need excluding here, to avoid
// re-ranking a place this draft already committed to on a different day
// (which schedule_draft_stops' unique(['draft_id', 'place_id']) would reject
// at insert time anyway, but better to never rank it as a candidate here).
async function rankedCandidatesForDay(db, { draftId, date, userId }) {
  // userId is the draft owner (assertOwnsDraft ran first in every caller), so
  // the zone menu and "Somewhere else" fill rank with their focus band.
  const basePool = await buildCandidatePool(db, { today: date, forUserId: userId });
  const ownElsewhere = await db('schedule_draft_stops')
    .where({ draft_id: draftId })
    .whereNot('date', date)
    .select('place_id');
  const own = new Set(ownElsewhere.map((r) => r.place_id));
  const locked = await lockedElsewherePlaceIds(db, { date, userId });
  const excluded = new Set([...own, ...locked]);
  const candidates = basePool
    .filter((c) => !excluded.has(c.place.id))
    .map((c) => ({ ...c, lockedElsewhere: false })); // already excluded above

  return rankCandidates(candidates, { today: date, config: defaultSchedulingConfig });
}

// The zones (regions) a day's dropdown can offer - every region this day's
// own ranked-and-eligible candidates span (scheduleGenerator.orderedZones),
// always including whatever zone the day is currently in (see
// rankedCandidatesForDay). Read-only: no fill, no routing call, no write.
// Never cached/stored - recomputed fresh on every call, same "no manual
// fields that need upkeep" convention as loadDraftView/loadDraftDayView
// elsewhere in this file, so it can never go stale relative to the current
// pool.
async function getDayZones({ draftId, userId, date }) {
  await assertOwnsDraft(knex, draftId, userId);

  const draft = await knex('schedule_drafts').where({ id: draftId }).first();
  const params = JSON.parse(draft.params_json);
  if (!params.days.some((d) => d.date === date)) {
    const err = new Error('That date is not part of this draft');
    err.status = 400;
    throw err;
  }

  const ranked = await rankedCandidatesForDay(knex, { draftId, date, userId });
  const list = orderedZones(ranked);

  return { list };
}

// "Somewhere else": the user directly picks which zone (region) a day
// covers from the dropdown (see getDayZones for the options list) instead
// of always taking the top-ranked one, then this re-fills the day from
// scratch in that zone. Ownership-checked and the candidate pool built
// PRE-transaction, same reasoning as generateAndPersistDraft: fillDayFromZone
// does several matrix reads + local solves, and a SQLite transaction held
// open across that would lock writes for everyone else for the duration.
async function selectDayZone({ draftId, userId, date, zone }) {
  await assertOwnsDraft(knex, draftId, userId);

  const draft = await knex('schedule_drafts').where({ id: draftId }).first();
  const params = JSON.parse(draft.params_json);
  const dayParams = params.days.find((d) => d.date === date);
  if (!dayParams) {
    const err = new Error('That date is not part of this draft');
    err.status = 400;
    throw err;
  }
  const budgetMinutes = dayParams.hoursPerDay * 60;

  const ranked = await rankedCandidatesForDay(knex, { draftId, date, userId });

  const zones = orderedZones(ranked);
  if (zones.length === 0) {
    const err = new Error('No eligible places to plan a zone for this date');
    err.status = 400;
    throw err;
  }
  if (!zones.includes(zone)) {
    // The dropdown's list can go stale (candidate pool shifted since it was
    // fetched) - surface that plainly rather than silently falling back to
    // some other zone the user didn't ask for.
    const err = new Error('That area is no longer available for this day - refresh and try again');
    err.status = 400;
    throw err;
  }

  const fillResult = await fillDayFromZone({
    candidates: ranked,
    zone,
    homeBase: params.homeBase,
    budgetMinutes,
    driveConfig: defaultDriveConfig,
    visitTypesConfig: defaultVisitTypesConfig,
    optimizeRoute: boundOptimizeRoute,
    routeOptimizerConfig: defaultRouteOptimizerConfig,
  });

  // Union, not merge-with-dedupe: outOfZoneCommitments only ever looks
  // OUTSIDE the selected zone, fillResult.droppedCommitments only ever looks
  // INSIDE it - disjoint by construction (see scheduleGenerator.js's
  // comments on both).
  const droppedCommitments = [...outOfZoneCommitments(ranked, zone), ...fillResult.droppedCommitments];

  // Re-check ownership inside the write transaction: time has passed since
  // the checks above (candidate pool build + the fill itself), same
  // discipline as every other mutation in this file.
  await knex.transaction(async (trx) => {
    await assertOwnsDraft(trx, draftId, userId);
    await trx('schedule_draft_stops').where({ draft_id: draftId, date }).del();

    const rows = fillResult.stops.map((stop, i) => ({
      draft_id: draftId,
      date,
      place_id: stop.place_id,
      visit_type: stop.visitType || null,
      sort_order: i,
    }));
    if (rows.length > 0) await trx('schedule_draft_stops').insert(rows);

    // Re-read params fresh inside the transaction - it could have changed
    // since the pre-transaction read above.
    const freshDraft = await trx('schedule_drafts').where({ id: draftId }).first();
    const freshParams = JSON.parse(freshDraft.params_json);
    const updatedParams = { ...freshParams, zoneOverrides: { ...freshParams.zoneOverrides, [date]: zone } };
    await trx('schedule_drafts').where({ id: draftId }).update({ params_json: JSON.stringify(updatedParams) });
  });

  const dayView = await loadDraftDayView(knex, draftId, date);
  return { ...dayView, droppedCommitments };
}

// Nearby eligible candidates not yet in the draft, for the "day is under
// budget - want to add one more?" suggestion. Mostly wiring: eligibility/
// ranking already exist in schedulingEngine.js.
async function getSuggestions({ draftId, userId, date, limit = 5 }) {
  await assertOwnsDraft(knex, draftId, userId);

  const own = await ownDraftPlaceIds(knex, draftId);
  const locked = await lockedElsewherePlaceIds(knex, { date, userId });
  const excluded = new Set([...own, ...locked]);

  const basePool = await buildCandidatePool(knex, { today: date, forUserId: userId });
  const candidates = basePool
    .filter((c) => !excluded.has(c.place.id))
    .map((c) => ({ ...c, lockedElsewhere: false })); // already excluded above

  const ranked = rankCandidates(candidates, { today: date, config: defaultSchedulingConfig });

  const dayView = await loadDraftDayView(knex, draftId, date);
  const inZone = dayView?.zone ? ranked.filter((c) => c.place.region === dayView.zone) : ranked;
  const top = (inZone.length > 0 ? inZone : ranked).slice(0, limit);

  // Cross-rep hard-floor warning (see crossRepFloorWarning.js), shown on a
  // SUGGESTION itself before it's even added - same synthetic-visit
  // approach loadDraftView/loadDraftDayView use for a proposed-but-not-yet-
  // committed stop.
  const crossRepByPlace = await crossRepVisitsByPlace(knex, top.map((c) => c.place.id));
  // Place Commitments badge, on a SUGGESTION too - same "before it's even
  // added" reasoning as crossRepFloorWarning above, and a real place to show
  // it: a commitment is exactly why a place is ranked to the top of
  // suggestions in the first place, so the badge is what explains the
  // ranking, not just decorates it. `orgToday()`, not `date` (the day being
  // planned for) - "how overdue" is a fact about right now, not about
  // whatever future day a rep happens to be planning.
  const commitmentRowsByPlace = await getOutstandingCommitmentsForPlaces(knex, top.map((c) => c.place.id));
  const today = orgToday();

  return top.map((c) => ({
    place_id: c.place.id,
    name: c.place.name,
    explain: c.explain,
    region: c.place.region,
    city: c.place.city,
    category: c.place.category,
    crossRepFloorWarning: findCrossRepFloorWarning(
      { id: null, user_id: userId, place_id: c.place.id, scheduled_date: date, status: 'planned' },
      crossRepByPlace.get(c.place.id) || [],
      defaultSchedulingConfig
    ),
    commitment: commitmentBadge(commitmentRowsByPlace.get(c.place.id), today),
  }));
}

// Commits one day's draft stops into real `visits` rows. Re-checks
// lockedElsewhere right before writing (time may have passed since a stop
// was added) - any stop that's since collided is excluded and reported back
// in `skippedCollisions` rather than failing the whole commit. Either way,
// the day's draft stops are cleared afterward - a collided stop can't be
// committed here, and leaving it in the still-draft view would just invite
// hitting the same collision again.
async function commitDay({ draftId, userId, date, db = knex }) {
  return db.transaction(async (trx) => {
    await assertOwnsDraft(trx, draftId, userId);

    const rows = await trx('schedule_draft_stops as s')
      .join('places as p', 'p.id', 's.place_id')
      .where({ 's.draft_id': draftId, 's.date': date })
      .select('s.place_id', 's.visit_type', 's.sort_order', 'p.name as place_name', 'p.lat', 'p.lng');

    if (rows.length === 0) return { date, committed: [], skippedCollisions: [] };

    // Defense-in-depth: a stop can have gone ungeocoded AFTER being added to
    // the draft (its place's address was edited and re-geocoding failed) -
    // addStop's own isGeocoded check only guards the moment of adding. Never
    // silently commit something that isn't even visible in the draft view;
    // treat it the same as a real collision.
    const geocodedRows = rows.filter((r) => isGeocoded({ lat: r.lat, lng: r.lng }));
    const ungeocodedRows = rows.filter((r) => !isGeocoded({ lat: r.lat, lng: r.lng }));

    const locked = await committedElsewherePlaceIds(trx, { date });
    const { committable, skippedCollisions: precheckCollisions } = partitionCommittableStops(geocodedRows, locked);

    // Resolve through config's own fallback (rather than passing s.visit_type
    // through as-is) as defense-in-depth only - both write sites (addStop,
    // generateAndPersistDraft) always resolve a concrete type up front now,
    // so this should never actually need to fall back.
    const visitRows = committable.map((r) => ({
      place_id: r.place_id,
      visit_type: resolveVisitType(r.visit_type),
      place_name: r.place_name,
      user_id: userId,
      scheduled_date: date,
      status: 'planned',
      sort_order: r.sort_order,
      // Distinguishes a planner-committed visit from one logged directly via
      // "Log a visit" (which stays the DB's plain 'manual' default) - needed
      // so visits_place_date_active_unique (see that migration) can be scoped
      // to only the planner's own commits. Logging two ad-hoc manual visits
      // to the same place on the same day (e.g. two different contacts met
      // there) is a legitimate, unrelated capability this must not restrict -
      // only two reps' planner commits racing for the same place/date should
      // ever be blocked.
      source: 'planner',
      // A permanent birth fact, never touched again by anything (not even
      // editVisit's own promotion, which mutates `source` above freely) -
      // see 20260822000000_add_visits_planner_committed.js for why this had
      // to be split out of `source`: committedDatesForUser needs to know
      // "was this date ever really committed by the planner" in a way a
      // later hand-edit can't silently erase.
      planner_committed: 1,
    }));

    // Insert one row at a time (rather than one bulk insert) so that a
    // unique-constraint violation on a single row - the TOCTOU race the
    // pre-check above can miss under READ COMMITTED, now closed by the
    // visits_place_date_active_unique partial index - only knocks that one
    // row out instead of failing the whole day's commit. Each insert runs in
    // its own nested transaction (a Postgres SAVEPOINT) rather than directly
    // against `trx`: on Postgres a failed statement aborts the enclosing
    // transaction outright (25P02), so every later statement in this loop -
    // and the schedule_draft_stops delete after it - would throw too, and
    // that second error wouldn't match isUniqueViolation and would rethrow,
    // rolling back rows that never actually collided. The savepoint contains
    // the failure to just the one row. See services/placeCommitments.js for
    // the same trx.transaction()-as-savepoint pattern already in use here.
    const committedRows = [];
    const raceCollisions = [];
    for (const row of visitRows) {
      try {
        await trx.transaction(async (sp) => {
          await sp('visits').insert(row);
        });
        committedRows.push(row);
      } catch (err) {
        if (isUniqueViolation(err)) {
          raceCollisions.push(row);
        } else {
          throw err;
        }
      }
    }

    await trx('schedule_draft_stops').where({ draft_id: draftId, date }).del();

    // Once at least one stop from this date actually became a real visit,
    // the date is done as far as this draft is concerned - drop it from
    // params.days so the draft stops claiming it's still an open proposal
    // (the ambiguous "committed AND still in the active draft" state this
    // whole reopen feature exists to eliminate). Skipped entirely if nothing
    // committed (every stop collided) - an all-collision day is still a live
    // proposal, not a done one. Deliberately does NOT delete the draft row
    // even if this empties params.days out completely: commitAll calls this
    // in a loop across multiple dates against one draftId captured up front,
    // and deleting the row mid-loop would break a later iteration's
    // assertOwnsDraft. An empty-but-present draft is already cleaned up by
    // RoutePlanner.jsx's own load() on its next read (see openDays().length
    // === 0 handling there) - no further action needed here.
    if (committedRows.length > 0) {
      const draftRow = await trx('schedule_drafts').where({ id: draftId }).first();
      const draftParams = JSON.parse(draftRow.params_json);
      const remainingDays = draftParams.days.filter((d) => d.date !== date);
      if (remainingDays.length !== draftParams.days.length) {
        await trx('schedule_drafts').where({ id: draftId }).update({ params_json: JSON.stringify({ ...draftParams, days: remainingDays }) });
      }
    }

    const skippedCollisions = [
      ...precheckCollisions.map((r) => ({ place_id: r.place_id, place_name: r.place_name })),
      ...ungeocodedRows.map((r) => ({ place_id: r.place_id, place_name: r.place_name })),
      ...raceCollisions.map((r) => ({ place_id: r.place_id, place_name: r.place_name })),
    ];

    // Cross-rep hard-floor warning, checked FRESH at the literal moment of
    // commit (inside this same transaction) - not relying on whatever the
    // draft view last showed on screen. The pre-commit draft-view warning
    // (loadDraftView/loadDraftDayView) is read-time only: two reps racing to
    // commit within moments of each other can each be looking at a screen
    // fetched before the other's commit landed, exactly like what actually
    // happened live (two commits 13 seconds apart, see scheduleDraft
    // progress notes). This is still informational only - never blocks,
    // matches the same "warn, don't block" philosophy as the rest of this
    // feature - but it's the one check guaranteed to see the true DB state
    // at commit time, same guarantee committedElsewherePlaceIds already has
    // for the same-date case above.
    let crossRepWarnings = [];
    if (committedRows.length > 0) {
      const crossRepByPlace = await crossRepVisitsByPlace(trx, committedRows.map((r) => r.place_id));
      crossRepWarnings = committedRows
        .map((r) => ({
          place_id: r.place_id,
          place_name: r.place_name,
          warning: findCrossRepFloorWarning(r, crossRepByPlace.get(r.place_id) || [], defaultSchedulingConfig),
        }))
        .filter((r) => r.warning);
    }

    return {
      date,
      committed: committedRows,
      skippedCollisions,
      crossRepWarnings,
    };
  });
}

async function commitAll({ draftId, userId }) {
  const draft = await assertOwnsDraft(knex, draftId, userId);
  const params = JSON.parse(draft.params_json);
  const validDates = new Set(params.days.map((d) => d.date));
  const dateRows = await knex('schedule_draft_stops').where({ draft_id: draftId }).distinct('date').select('date').orderBy('date');
  const results = [];
  for (const { date } of dateRows) {
    if (!validDates.has(date)) continue; // stray/orphaned date - shouldn't exist post-fix, skip defensively
    results.push(await commitDay({ draftId, userId, date }));
  }
  return results;
}

// Undoes a whole day's commit - the counterpart to commitDay/commitAll.
// Deliberately scoped to status: 'planned': a rep who's already logged an
// outcome for one of that day's stops has real completed/skipped history
// there, which this must never touch (same "never destroy visit history"
// spirit as detach-not-delete elsewhere in this app - see project-overview)
// - only the still-open plan gets removed. Once this empties a date out
// entirely, committedDatesForUser naturally stops counting it, which is
// what frees it back up as a selectable calendar date (and
// committedDateSummaries naturally stops listing it in "Already Planned"
// too, for the same reason).
//
// NOT scoped to source: 'planner' (deliberate reversal, Bede's call): "Discard
// plan" on PlannedDayModal is understood as "clear my whole day," manually-
// planned/promoted stops included - a rep hitting Discard doesn't expect a
// leftover visit to still be sitting there afterward just because it was
// hand-edited at some point. This is DIFFERENT from reopenCommittedDay right
// below, which stays source:'planner'-only: pulling a manual visit into
// schedule_draft_stops would misrepresent it as a re-orderable proposal,
// which is a real semantic loss discard doesn't have (deleting is symmetric
// regardless of how the row got there).
async function deleteCommittedDay(db, { userId, date }) {
  return db('visits').where({ user_id: userId, scheduled_date: date, status: 'planned' }).del();
}

// Reopens a whole day's ALREADY-COMMITTED visits back into the same
// draft-editing surface used before commit (schedule_draft_stops): pulls
// those `visits` rows back out, deletes them, and hands the day to whichever
// draft the user's currently working from - creating one (sourced from the
// passed-in `homeBase`) if they don't have one yet, or reusing an existing
// draft's own homeBase otherwise (a draft's homeBase is single-sourced from
// whenever it was created/last generated - a later per-day reopen shouldn't
// silently override it). Scoped to source: 'planner' only, same reasoning as
// commitDay's own source tagging - an ad-hoc "Log a visit" entry
// (source: 'manual') was never part of a plan and must never get swept into
// one just because it shares a date with a planner-committed day. Once the
// rows are back in schedule_draft_stops, every existing draft-editing
// endpoint (reorder/add/remove/visit-type/reoptimize/commit) works on this
// day exactly as if it had never been committed - "Accept proposal" simply
// re-commits it through the normal commitDay path.
//
// DB work stays inside a short transaction; loadDraftView (which triggers a
// matrix read + solve via evaluateDay) runs after it resolves - same
// convention as every other mutation in this file.
async function reopenCommittedDay({ userId, date, homeBase }) {
  const draftId = await knex.transaction(async (trx) => {
    const rows = await trx('visits')
      .where({ user_id: userId, scheduled_date: date, status: 'planned', source: 'planner' })
      .orderBy('sort_order')
      .select('id', 'place_id', 'visit_type', 'sort_order');

    if (rows.length === 0) {
      const err = new Error('Nothing committed for this date to edit');
      err.status = 404;
      throw err;
    }

    const existing = await getActiveDraft(trx, userId);
    let id;
    let params;
    if (existing) {
      id = existing.id;
      params = JSON.parse(existing.params_json);
    } else {
      if (!homeBase || homeBase.lat == null || homeBase.lng == null) {
        const err = new Error('homeBase is required to start editing this day');
        err.status = 400;
        throw err;
      }
      params = { days: [], homeBase, zoneOverrides: {} };
      id = await createDraft(trx, { userId, params });
    }

    if (!params.days.some((d) => d.date === date)) {
      params.days.push({ date, hoursPerDay: planningConfig.DEFAULT_HOURS_PER_DAY });
      params.days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      await trx('schedule_drafts').where({ id }).update({ params_json: JSON.stringify(params) });
    }

    const stopRows = rows.map((r, i) => ({
      draft_id: id,
      date,
      place_id: r.place_id,
      visit_type: r.visit_type,
      sort_order: r.sort_order ?? i,
    }));

    // One of these places can already sit on some OTHER day of this same
    // draft (e.g. a normal-cadence revisit already proposed for later this
    // week, generated before this earlier day was reopened) -
    // schedule_draft_stops' unique(draft_id, place_id) forbids the same
    // place appearing twice in one draft at all, so the plain insert below
    // would throw a raw constraint violation. What actually happened on the
    // day being reopened is real, already-committed history; it should win
    // over a not-yet-committed proposal for the same place elsewhere in the
    // draft (same "hard commitments jump the queue" precedent the ranking
    // engine itself uses - see urgency.js), so evict any such placement
    // first rather than let the insert crash on it.
    await trx('schedule_draft_stops')
      .where({ draft_id: id })
      .whereIn('place_id', rows.map((r) => r.place_id))
      .del();

    await trx('schedule_draft_stops').insert(stopRows);

    await trx('visits').whereIn('id', rows.map((r) => r.id)).del();

    return id;
  });

  return loadDraftView(knex, draftId);
}

module.exports = {
  // Live getters, not copies: the settings page mutates config/planning.js in
  // place, and a plain `MAX_PLAN_DATES: planningConfig.MAX_PLAN_DATES` would
  // hand every caller the value as it stood at require time.
  get MAX_PLAN_DATES() { return planningConfig.MAX_PLAN_DATES; },
  get MAX_DAYS_AHEAD() { return planningConfig.MAX_DAYS_AHEAD; },
  validateDays,
  mergeLockedElsewhereIds,
  partitionCommittableStops,
  partitionSameDateDrops,
  buildCandidatePool,
  lockedElsewherePlaceIds,
  lockedElsewherePlaceIdsByDate,
  committedElsewherePlaceIds,
  committedDatesForUser,
  committedDateSummaries,
  committedDayVisits,
  ownDraftPlaceIds,
  getActiveDraft,
  createDraft,
  deleteDraft,
  generateAndPersistDraft,
  loadDraftView,
  loadDraftDayView,
  addStop,
  removeStop,
  discardDay,
  deleteActiveDraft,
  discardStaleDrafts,
  draftDiscardMiddleware,
  reorderDay,
  setVisitType,
  reoptimizeDay,
  getDayZones,
  selectDayZone,
  getSuggestions,
  commitDay,
  commitAll,
  deleteCommittedDay,
  reopenCommittedDay,
};
