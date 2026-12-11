// The dashboard is one big "rollup" endpoint: it runs several independent
// queries in parallel (Promise.all) and stitches the results into one JSON
// response, so the frontend can render the whole dashboard from a single
// request.
//
// Five sections, in the order the screen shows them (2026-08-18):
//   1. today                  - the day's route: count, first/next stop, drive time
//   2. this_week              - the calendar week's (Sun..Sat) completed/planned/skipped, day by day
//   3. commitments_due        - outstanding place_commitments, overdue + next N days
//   4. recent_referrals       - what just came in
//   5. top_referral_partners  - who sends the most business
//   6. due_now                - the rotation's due list (rotation-spec.md §8)
//
// SCOPING, because the five are deliberately not all the same:
// (1) and (2) are about the logged-in rep's own day and week, so they take
// `userId`. (3), (4) and (5) are org-wide facts - a commitment is place-level
// and cross-rep by design (see services/placeCommitments.js's header), and a
// referral belongs to the person who sent it, not to whoever typed it in.
// Narrowing those three to one rep would hide real work rather than focus it.
// (6) is org-wide too, and deliberately: the pool is shared (rotation-spec.md
// §0), so what is due is the same list for every rep, and whoever goes first
// takes it. Its one per-rep part is `due_now.focus` (focus-lists-spec.md §5):
// the viewing rep's own due focus places, in the order their route planner
// would take them. The org-wide counts beside it are ranked with no rep, so
// they are the same whoever is looking.
const express = require('express');
const knex = require('../db/knex');
const dashboardConfig = require('../config/dashboard');
const referralsConfig = require('../config/referrals');
const { orgToday } = require('../services/orgDate');
const { recentWindowCutoff } = require('../services/referralMetrics');
const { skipSweepMiddleware } = require('../services/visitLifecycle');
const { buildCandidatePool } = require('../services/scheduleDraft');
const { rankCandidates } = require('../services/schedulingEngine');
const schedulingConfig = require('../config/scheduling');
const {
  addDays,
  daysBetween,
  calendarWeekDates,
  routeDriveEstimate,
  weekDayBuckets,
  formatMinutes,
} = require('../services/dashboardMetrics');

const router = express.Router();

// This router shows 'planned' visit statuses for today AND for the days
// already gone by this week, so it needs the same lapse sweep every other
// status-showing router mounts (services/visitLifecycle.js's header lists
// them). Without it, Monday's unlogged route still read "planned" here on
// Thursday while the Calendar tab - which does run the sweep - correctly
// showed it as skipped.
router.use(skipSweepMiddleware(knex));

// GET /api/dashboard?userId=&date=YYYY-MM-DD
router.get('/', async (req, res, next) => {
  try {
    const userId = req.query.userId ? Number(req.query.userId) : undefined;
    const date = req.query.date || orgToday();

    const weekDates = calendarWeekDates(date);
    const weekStart = weekDates[0];
    const weekEnd = weekDates[6];
    const horizonEnd = addDays(date, dashboardConfig.COMMITMENT_HORIZON_DAYS);
    const referralCutoff = recentWindowCutoff();

    const [todayVisits, weekVisits, commitments, recentReferrals, topPartners, recentSplit] =
      await Promise.all([
        // --- 1. today ----------------------------------------------------
        // Every visit dated today for this rep, in route order. lat/lng come
        // along for the drive estimate; address/city for the first-stop line.
        //
        // Left join, not inner - detach-not-delete: a completed visit
        // survives its place being deleted, and v.place_name is the durable
        // name snapshot (same precedent as visits.js's fetchVisit()).
        knex('visits as v')
          .leftJoin('places as p', 'p.id', 'v.place_id')
          .where('v.scheduled_date', date)
          .modify((qb) => userId && qb.andWhere('v.user_id', userId))
          .orderBy('v.sort_order', 'asc')
          .orderBy('v.id', 'asc')
          .select(
            'v.id as visit_id',
            'v.place_id',
            knex.raw('COALESCE(v.place_name, p.name) as name'),
            'v.status',
            'v.visit_type',
            'v.sort_order',
            'p.address',
            'p.city',
            'p.state',
            'p.zip',
            'p.category',
            'p.lat',
            'p.lng'
          ),

        // --- 2. this week ------------------------------------------------
        // The status + date is all weekDayBuckets() needs, but the strip's
        // pips are clickable (Dashboard.jsx) - each opens the day's
        // completed / planned / skipped list - so the row also carries the
        // little a CompletedVisitsModal / SkippedVisitsModal row shows
        // (place name, category, visit type). Left join, not inner:
        // detach-not-delete means v.place_name is the durable name for a
        // visit whose place is gone (same as query 1).
        knex('visits as v')
          .leftJoin('places as p', 'p.id', 'v.place_id')
          .whereBetween('v.scheduled_date', [weekStart, weekEnd])
          .modify((qb) => userId && qb.andWhere('v.user_id', userId))
          .orderBy('v.sort_order', 'asc')
          .orderBy('v.id', 'asc')
          .select(
            'v.id',
            'v.scheduled_date',
            'v.status',
            'v.place_id',
            'v.visit_type',
            'v.user_id',
            knex.raw('COALESCE(v.place_name, p.name) as place_name'),
            'p.category'
          ),

        // --- 3. commitments due ------------------------------------------
        // Outstanding = discharged_at IS NULL (services/placeCommitments.js).
        // No lower bound on promised_date on purpose: an unkept promise
        // stays outstanding and climbs in overdue-ness until a human
        // resolves it, so the oldest ones are the MOST important rows here,
        // not the ones to filter out.
        //
        // The place's own suppression fields ride along so the card can flag
        // the contradiction of a promise sitting on a snoozed/do-not-visit
        // place - the client shares one rule for that (api.js's
        // suppressionNote), so nothing is decided here.
        knex('place_commitments as pc')
          .leftJoin('places as p', 'p.id', 'pc.place_id')
          .leftJoin('people as pe', 'pe.id', 'pc.person_id')
          .whereNull('pc.discharged_at')
          .where('pc.promised_date', '<=', horizonEnd)
          .orderBy('pc.promised_date', 'asc')
          .orderBy('pc.id', 'asc')
          .select(
            'pc.id',
            'pc.place_id',
            'pc.promised_date',
            'pc.note',
            'pc.person_id',
            'pe.name as person_name',
            'p.name as place_name',
            'p.city',
            'p.snooze_until',
            'p.do_not_visit',
            'p.do_not_visit_until'
          ),

        // --- 4. recent referrals -----------------------------------------
        // Just the N most recently dated referrals, newest first - a feed of
        // "what just came in", not a windowed count (there is no "X in the
        // last 90 days" figure on this card anymore, so nothing here has to
        // agree with one).
        //
        // whereNotNull('r.person_id'): a referral belongs to the person who
        // sent it, and person_id is SET NULL when that person is deleted
        // (detach-not-delete). A person-less row has no name, no place and
        // nothing to open - it would just be a dated blank taking a slot a
        // real recent referral could use. Same reason the leaderboard below
        // inner-joins people. The join to people stays a leftJoin only
        // because a kept person can still lack a place.
        //
        // The card row itself only renders date / "Referred by {name}" /
        // note; person_title and place_name ride along for the detail popup
        // (ReferralDetailModal - "Referred by {name · title}", "Came from
        // {place}"). place_name is the SNAPSHOT place (r.place_id, stamped
        // from the referrer's place the day it was logged - see
        // routes/referrals.js), not the person's place today - the
        // leaderboard card beside this one is the one that follows a partner
        // to their current place.
        //
        // Ordered by COALESCE(referral_date, ''), not by referral_date
        // itself: referral_date is nullable, and a bare DESC sort puts NULLs
        // LAST on SQLite (dev) but FIRST on Postgres (prod) - which would
        // put every undated referral at the top of this card in production
        // only. '' sorts below every real 'YYYY-MM-DD' on both engines.
        knex('referrals as r')
          .leftJoin('people as pe', 'pe.id', 'r.person_id')
          .leftJoin('places as p', 'p.id', 'r.place_id')
          .whereNotNull('r.person_id')
          .orderByRaw("COALESCE(r.referral_date, '') desc")
          .orderBy('r.id', 'desc')
          .limit(dashboardConfig.RECENT_REFERRALS_LIMIT)
          .select(
            'r.id',
            'r.referral_date',
            'r.notes',
            // Needed because this card's rows open ReferralDetailModal, which
            // shows the payer source - without it, class reads blank when the
            // same referral is opened from here rather than a person's page.
            'r.class',
            'r.person_id',
            'pe.name as person_name',
            'pe.title as person_title',
            'p.name as place_name',
            // Our own office (rotation-spec.md §3.8): the row stays - it is
            // tracked - but reads as a call-in rather than a partner referral.
            'p.is_internal as internal'
          ),

        // --- 5. top referral partners ------------------------------------
        // Inner join on people: a "partner" is a person, so a referral whose
        // person was deleted (person_id SET NULL, detach-not-delete) has
        // nobody left to credit and correctly drops out.
        //
        // The place shown is the person's CURRENT place, matching
        // referralMetrics.js's person-level rollup - a referral relationship
        // lives with the person, not the building, so this names where to
        // find them today rather than where they worked when they sent it.
        // (referrals.place_id, the frozen snapshot, is what capacity.js
        // reads instead, for the opposite and equally deliberate reason -
        // see HANDOFF.md §18.)
        //
        // Ranked by VALUE, not count (rotation-spec.md §3.7): each referral
        // weighs its payer source's CLASS_WEIGHT, read at call time so a
        // Settings change shows on the next load. Count breaks ties. Staff
        // at our own office (rotation-spec.md §3.8) are left out entirely -
        // a call-in they took is not a partner sending business.
        knex('referrals as r')
          .join('people as pe', 'pe.id', 'r.person_id')
          .leftJoin('places as p', 'p.id', 'pe.place_id')
          .where((qb) => qb.whereNull('p.is_internal').orWhere('p.is_internal', false))
          .groupBy('r.person_id', 'pe.name', 'pe.title', 'pe.place_id', 'p.name', 'p.city')
          .orderByRaw(classValueOrderSql('r.class'), classWeightBindings())
          .orderByRaw('COUNT(*) desc')
          .orderByRaw("MAX(COALESCE(r.referral_date, '')) desc")
          .orderBy('pe.name', 'asc')
          .limit(dashboardConfig.TOP_PARTNERS_LIMIT)
          .select(
            'r.person_id',
            'pe.name as person_name',
            'pe.title as person_title',
            'pe.place_id',
            'p.name as place_name',
            'p.city',
            knex.raw('COUNT(*) as lifetime_referrals'),
            knex.raw("MAX(COALESCE(r.referral_date, '')) as last_referral_date"),
            knex.raw('SUM(CASE WHEN r.referral_date >= ? THEN 1 ELSE 0 END) as recent_referrals', [referralCutoff]),
            knex.raw(`${classValueSql('r.class')} as value`, classWeightBindings()),
            knex.raw("SUM(CASE WHEN r.class = 'private_pay' THEN 1 ELSE 0 END) as private_pay"),
            knex.raw("SUM(CASE WHEN r.class = 'va' THEN 1 ELSE 0 END) as va"),
            knex.raw("SUM(CASE WHEN r.class = 'medicaid_waiver' THEN 1 ELSE 0 END) as medicaid_waiver")
          ),

        // --- 4b. partner vs call-in split, recent window ---------------
        // How much of the recent business came through partners and how
        // much through our own office (rotation-spec.md §3.8) - by the
        // referral's own place snapshot, the same attribution capacity uses.
        knex('referrals as r')
          .leftJoin('places as p', 'p.id', 'r.place_id')
          .where('r.referral_date', '>=', referralCutoff)
          .select(
            // `WHEN p.is_internal`, not `= 1`: Postgres has no boolean =
            // integer operator, so `= 1` made the whole dashboard 500 there
            // (found 2026-12-11 against a restored copy of production). A
            // bare boolean test works on both engines; NULL (no place) is
            // not internal.
            knex.raw('SUM(CASE WHEN p.is_internal THEN 1 ELSE 0 END) as internal_count'),
            knex.raw('COUNT(*) as total')
          )
          .first(),
      ]);

    // ---- today, assembled ------------------------------------------------
    // A skipped or snoozed stop is not part of the drive: skipped means the
    // rep never went, snoozed means it was deliberately deferred (and never
    // gets a new scheduled_date - HANDOFF §19), so neither belongs in the
    // day's distance or its stop numbering.
    // --- 6. due now --------------------------------------------------
    // The same ranked pool the route planner builds a day from, as of the
    // dashboard's date. Promises are band 0, due places band 1; fill (not
    // yet due) is counted but never listed - the card is about what is due.
    // One extra pass over the book on each dashboard load; the pool builder
    // is the same one every planner call already pays for.
    //
    // One pool, ranked twice: org-wide (no forUserId - focus places sit in
    // the due band on their focus cadence, and nobody's list is excluded)
    // for the shared counts, and for the viewer for their focus part. The
    // pool build is the expensive half, so it is not repeated.
    const viewerId = userId ?? req.user?.id ?? null;
    const pool = await buildCandidatePool(knex, { today: date, forUserId: viewerId });
    const ranked = rankCandidates(pool.map((c) => ({ ...c, forUserId: null })), { today: date, config: schedulingConfig });
    const dueNow = summariseDueNow(ranked, dashboardConfig.DUE_NOW_LIMIT);
    if (viewerId != null) {
      const rankedForViewer = rankCandidates(pool, { today: date, config: schedulingConfig });
      dueNow.focus = summariseFocusDue(pool, rankedForViewer, viewerId, schedulingConfig);
    }

    const route = todayVisits.filter((v) => v.status === 'planned' || v.status === 'completed');
    const drive = routeDriveEstimate(route);
    const counts = { planned: 0, completed: 0, skipped: 0, snoozed: 0 };
    for (const v of todayVisits) {
      if (counts[v.status] !== undefined) counts[v.status] += 1;
    }

    // Two different questions, both worth answering, and which one matters
    // depends on the time of day: `first_stop` is where the route begins
    // (the answer at 7am), `next_stop` is the first one not yet logged (the
    // answer at 2pm). The client shows first_stop, and adds next_stop only
    // once the day is genuinely underway.
    const firstStop = route[0] || null;
    const nextStop = route.find((v) => v.status === 'planned') || null;

    // ---- this week, assembled -------------------------------------------
    const weekCounts = { completed: 0, planned: 0, skipped: 0 };
    for (const v of weekVisits) {
      if (weekCounts[v.status] !== undefined) weekCounts[v.status] += 1;
    }
    const placesVisited = new Set(
      weekVisits.filter((v) => v.status === 'completed' && v.place_id != null).map((v) => v.place_id)
    );

    // ---- commitments, assembled -----------------------------------------
    // days_out carries the sign (negative = overdue), so the client never
    // re-derives overdue-ness from a date compare that could disagree with
    // the server's notion of today.
    const commitmentItems = commitments.map((c) => ({
      ...c,
      do_not_visit: !!c.do_not_visit,
      days_out: daysBetween(date, c.promised_date),
    }));
    const overdueCount = commitmentItems.filter((c) => c.days_out < 0).length;

    res.json({
      date,

      today: {
        date,
        counts,
        total: todayVisits.length,
        route,
        first_stop: firstStop,
        next_stop: nextStop && firstStop && nextStop.visit_id === firstStop.visit_id ? null : nextStop,
        drive: { ...drive, label: formatMinutes(drive.minutes) },
      },

      this_week: {
        start: weekStart,
        end: weekEnd,
        ...weekCounts,
        total: weekVisits.length,
        places_visited: placesVisited.size,
        days: weekDayBuckets(weekVisits, weekDates),
        // The rows behind the pips - Dashboard.jsx filters this by date +
        // status to feed a CompletedVisitsModal / SkippedVisitsModal when a
        // pip is clicked. One rep, one week: small enough to ship whole.
        visits: weekVisits,
      },

      commitments_due: {
        horizon_days: dashboardConfig.COMMITMENT_HORIZON_DAYS,
        horizon_end: horizonEnd,
        count: commitmentItems.length,
        overdue_count: overdueCount,
        // The counts above are uncapped (they describe the real backlog);
        // only the rendered list is trimmed. Sorted earliest-first already,
        // so the cut keeps the most urgent rows.
        items: commitmentItems.slice(0, dashboardConfig.COMMITMENT_LIST_LIMIT),
      },

      recent_referrals: {
        limit: dashboardConfig.RECENT_REFERRALS_LIMIT,
        window_days: referralsConfig.RECENT_WINDOW_DAYS,
        recent_total: Number(recentSplit?.total ?? 0),
        recent_internal: Number(recentSplit?.internal_count ?? 0),
        recent_partner: Number(recentSplit?.total ?? 0) - Number(recentSplit?.internal_count ?? 0),
        items: recentReferrals.map((r) => ({ ...r, internal: !!r.internal })),
      },

      top_referral_partners: {
        limit: dashboardConfig.TOP_PARTNERS_LIMIT,
        window_days: referralsConfig.RECENT_WINDOW_DAYS,
        items: topPartners.map((p) => ({
          ...p,
          lifetime_referrals: Number(p.lifetime_referrals),
          recent_referrals: Number(p.recent_referrals),
          value: Number(p.value),
          mix: { private_pay: Number(p.private_pay), va: Number(p.va), medicaid_waiver: Number(p.medicaid_waiver) },
          // '' is the COALESCE placeholder the ordering needs, not a date -
          // don't let it reach the client as one.
          last_referral_date: p.last_referral_date || null,
        })),
      },

      due_now: dueNow,
    });
  } catch (err) {
    next(err);
  }
});

// SQL for a referral's weighted value by payer source, with the weights read
// from config at CALL time (a Settings change applies on the next load).
// Bindings order matches the CASE arms. The ORDER BY needs its own `desc`
// and the SELECT alias must not have one, so they are separate functions -
// folding them into one string is what put a single-referral partner at the
// top of the leaderboard on 2026-09-04.
//
// Each weight is CAST to a float. Postgres types a CASE's untyped
// placeholders from its other arms, and `ELSE 0` made them integers, so the
// default va weight of 0.6 failed with `invalid input syntax for type
// integer: "0.6"` and the whole dashboard returned 500. SQLite has no such
// rule, so the test suite cannot catch this; it was found by booting against
// a restored copy of production on 2026-12-11. "DOUBLE PRECISION" is a float
// on both engines (SQLite gives it REAL affinity).
function classValueSql(column) {
  const w = 'CAST(? AS DOUBLE PRECISION)';
  return `SUM(CASE ${column} WHEN 'private_pay' THEN ${w} WHEN 'va' THEN ${w} WHEN 'medicaid_waiver' THEN ${w} ELSE 0.0 END)`;
}
function classValueOrderSql(column) {
  return `${classValueSql(column)} desc`;
}
function classWeightBindings() {
  const w = referralsConfig.CLASS_WEIGHT;
  return [w.private_pay, w.va, w.medicaid_waiver];
}

// The Due Now card's data from a ranked pool: how many promises have come
// due, how many places are due by cadence label, how many are not yet due
// (fill), and the first `limit` promise/due rows in rank order with their
// explain. Pure - exported for the tests.
function summariseDueNow(ranked, limit) {
  const byLabel = new Map(); // label -> { count, days }
  let promises = 0;
  let due = 0;
  let fill = 0;
  for (const c of ranked) {
    const band = c.explain?.band;
    if (band === 'promise') {
      promises += 1;
    } else if (band === 'due') {
      due += 1;
      const entry = byLabel.get(c.explain.cadenceLabel) || { count: 0, days: c.explain.cadenceDays };
      entry.count += 1;
      byLabel.set(c.explain.cadenceLabel, entry);
    } else {
      fill += 1;
    }
  }
  // Cadence labels in cadence order (shortest first), not alphabetical.
  const by_label = [...byLabel.entries()]
    .sort((a, b) => a[1].days - b[1].days)
    .map(([label, { count }]) => ({ label, count }));
  const items = ranked
    .filter((c) => c.explain?.band !== 'fill')
    .slice(0, limit)
    .map((c) => ({
      place_id: c.place.id,
      name: c.place.name,
      category: c.place.category,
      region: c.place.region,
      city: c.place.city,
      explain: c.explain,
    }));
  return { promises, due, fill, by_label, limit, items };
}

// due_now.focus (focus-lists-spec.md §5): the viewer's list in numbers, plus
// their DUE focus places (band 1) in rank order - exactly the stops their
// route planner would put first. `total` and `load_per_week` count every
// active entry, including one that is snoozed or under the floor today;
// `due` and `items` only what the planner would actually propose. Pure -
// exported for the tests.
function summariseFocusDue(pool, rankedForViewer, viewerId, config) {
  const entries = pool.filter((c) => c.focus && c.focus.userId === viewerId);
  const items = rankedForViewer
    .filter((c) => c.explain?.band === 'focus')
    .map((c) => ({
      place_id: c.place.id,
      name: c.place.name,
      category: c.place.category,
      region: c.place.region,
      city: c.place.city,
      explain: c.explain,
    }));
  return {
    due: items.length,
    total: entries.length,
    target: config.FOCUS_LIST_TARGET,
    load_per_week: entries.reduce((sum, c) => sum + 7 / (c.focus.cadenceDays ?? config.FOCUS_DEFAULT_CADENCE_DAYS), 0),
    items,
  };
}

module.exports = router;
module.exports.summariseDueNow = summariseDueNow;
module.exports.summariseFocusDue = summariseFocusDue;
