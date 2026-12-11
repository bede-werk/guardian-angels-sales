// The ranker side of focus lists (focus-lists-spec.md §3, tests 1-6): the
// focus cadence, the four bands, focus_elsewhere and the not-qualified skip,
// the lexicographic zone rule, the multi-day recompute, and explain plus the
// why-lines the client builds from it. All pure - no database. The DB half
// (generate as a rep, the warning tag) is routes/focusPlanner.test.js.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const config = require('../config/scheduling');
const {
  TIERS,
  effectiveCadenceDays,
  standing,
  eligibility,
  rankKey,
  rankCandidates,
  explain,
  cadenceLabel,
} = require('./schedulingEngine');
const { orderedZones, zoneScores, generateDraft } = require('./scheduleGenerator');

const TODAY = '2026-07-10';
const NIKKI = 2;
const LISA = 3;

function daysAgo(n, today = TODAY) {
  const [y, m, d] = today.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - n);
  return dt.toISOString().slice(0, 10);
}

function daysAfter(n, from = TODAY) {
  return daysAgo(-n, from);
}

let nextId = 1;
// A candidate in buildCandidatePool's shape. Defaults: high/weak (pool cadence
// Weekly), capacity known, visited 10 days ago - so due (u = 10/7) unless a
// test says otherwise. lat/lng sit near HOME so packing has something to do.
function cand({ place = {}, focus = null, forUserId = null, ...rest } = {}) {
  const id = nextId++;
  return {
    place: { id, name: `Place ${id}`, region: 'Central', lat: 40.81 + id * 0.0005, lng: -96.70, do_not_visit: false, snooze_until: null, ...place },
    lastVisitDate: daysAgo(10),
    recentCompletedCount: 0,
    nextVisitDate: null,
    plannedVisitDates: [],
    lockedElsewhere: false,
    relationshipLevel: 'weak',
    capacityLevel: 'high',
    capacityConfidence: 'fresh',
    capacityQualified: true,
    privatePayProducer: false,
    focus,
    forUserId,
    ...rest,
  };
}

const lisaFocus = (cadenceDays = null) => ({ entryId: 900, userId: LISA, userName: 'Lisa Marks', cadenceDays });
const nikkiFocus = (cadenceDays = null) => ({ entryId: 901, userId: NIKKI, userName: 'Nikki Shasserre', cadenceDays });

const keyOf = (c) => rankKey({ ...c, today: TODAY, config });
const explainOf = (c) => explain({ ...c, today: TODAY, config });
const eligibilityOf = (c) => eligibility({ ...c, today: TODAY, config });

describe('test 1 - effectiveCadenceDays with focus', () => {
  const base = { recentCompletedCount: 0, relationshipLevel: 'weak', capacityLevel: 'low', config };

  test('a focus place with a manual cadence uses it, replacing the table', () => {
    assert.equal(effectiveCadenceDays({ ...base }), 90, 'low/weak pool cadence, for contrast');
    assert.equal(effectiveCadenceDays({ ...base, focus: lisaFocus(14) }), 14);
    assert.equal(effectiveCadenceDays({ ...base, focus: lisaFocus(30) }), 30);
  });

  test('a focus place with a null cadence uses FOCUS_DEFAULT_CADENCE_DAYS, read from the config passed in', () => {
    assert.equal(effectiveCadenceDays({ ...base, focus: lisaFocus(null) }), config.FOCUS_DEFAULT_CADENCE_DAYS);
    assert.equal(effectiveCadenceDays({ ...base, focus: lisaFocus(null), config: { ...config, FOCUS_DEFAULT_CADENCE_DAYS: 21 } }), 21);
  });

  test('focus ignores fatigue and the private-pay bump, and all-star never mattered', () => {
    const tired = { ...base, recentCompletedCount: config.FATIGUE_THRESHOLD + 3 };
    assert.equal(effectiveCadenceDays({ ...tired }), 90 * config.FATIGUE_MULTIPLIER, 'pool place: fatigue stretches');
    assert.equal(effectiveCadenceDays({ ...tired, focus: lisaFocus(7) }), 7, 'focus place: the rep said Weekly, so it is Weekly');
    assert.equal(effectiveCadenceDays({ ...base, privatePayProducer: true }), 21, 'pool place: private pay lifts low -> medium');
    assert.equal(effectiveCadenceDays({ ...base, privatePayProducer: true, focus: lisaFocus(14) }), 14, 'focus place: no bump');
    assert.equal(effectiveCadenceDays({ ...base, place: { is_all_star: true }, focus: lisaFocus(null) }), 7);
  });

  test('a non-focus place still reads the table, with no key-account bump', () => {
    assert.equal(effectiveCadenceDays({ ...base, capacityLevel: 'medium', place: { is_all_star: true } }), 21);
  });

  test('standing() reads the focus cadence, and the anchor is still the last visit by anyone', () => {
    const c = cand({ capacityLevel: 'low', lastVisitDate: daysAgo(9), focus: lisaFocus(null) });
    const s = standing({ ...c, today: TODAY, config });
    assert.equal(s.cadence, 7);
    assert.equal(s.label, 'Weekly');
    assert.equal(s.since, 9);
    assert.ok(s.u > 1);
  });
});

describe('test 2 - rankKey bands', () => {
  test('my due focus place beats a due pool place regardless of cadence', () => {
    const myFocus = cand({ capacityLevel: 'low', lastVisitDate: daysAgo(15), focus: nikkiFocus(14), forUserId: NIKKI });
    const poolWeekly = cand({ capacityLevel: 'high', lastVisitDate: daysAgo(30), forUserId: NIKKI });
    assert.equal(keyOf(myFocus)[0], TIERS.FOCUS);
    assert.equal(keyOf(poolWeekly)[0], TIERS.DUE);
    const ranked = rankCandidates([poolWeekly, myFocus], { today: TODAY, config });
    assert.deepEqual(ranked.map((c) => c.place.id), [myFocus.place.id, poolWeekly.place.id],
      'Every 2 weeks focus (u 1.07) before a Weekly pool place at 4.3x');
  });

  test('a due promise beats my due focus place', () => {
    const myFocus = cand({ lastVisitDate: daysAgo(40), focus: nikkiFocus(7), forUserId: NIKKI });
    const promised = cand({ capacityLevel: 'low', lastVisitDate: daysAgo(20), nextVisitDate: daysAgo(1), forUserId: NIKKI });
    assert.equal(keyOf(promised)[0], TIERS.PROMISE);
    const ranked = rankCandidates([myFocus, promised], { today: TODAY, config });
    assert.equal(ranked[0].place.id, promised.place.id);
  });

  test('another rep\'s due focus place is band DUE when there is no forUserId, on its focus cadence', () => {
    const c = cand({ capacityLevel: 'low', lastVisitDate: daysAgo(8), focus: lisaFocus(null), forUserId: null });
    const key = keyOf(c);
    assert.equal(key[0], TIERS.DUE);
    assert.equal(key[1], -7, 'ranked on the focus cadence, not the low/weak 90');
  });

  test('the same place is band FOCUS for its owner', () => {
    const c = cand({ lastVisitDate: daysAgo(8), focus: lisaFocus(null), forUserId: LISA });
    assert.equal(keyOf(c)[0], TIERS.FOCUS);
  });

  test('a focus place that is not yet due is fill, behind due pool places', () => {
    const notYet = cand({ lastVisitDate: daysAgo(6), focus: nikkiFocus(14), forUserId: NIKKI });
    const poolDue = cand({ capacityLevel: 'medium', lastVisitDate: daysAgo(25), forUserId: NIKKI });
    assert.equal(keyOf(notYet)[0], TIERS.FILL);
    const ranked = rankCandidates([notYet, poolDue], { today: TODAY, config });
    assert.deepEqual(ranked.map((c) => c.place.id), [poolDue.place.id, notYet.place.id]);
  });

  test('within FOCUS: shortest cadence first, then most overdue, then place.id', () => {
    const monthly = cand({ lastVisitDate: daysAgo(60), focus: nikkiFocus(30), forUserId: NIKKI });
    const weeklyA = cand({ lastVisitDate: daysAgo(8), focus: nikkiFocus(7), forUserId: NIKKI });
    const weeklyB = cand({ lastVisitDate: daysAgo(14), focus: nikkiFocus(null), forUserId: NIKKI });
    const ranked = rankCandidates([monthly, weeklyA, weeklyB], { today: TODAY, config });
    assert.deepEqual(ranked.map((c) => c.place.id), [weeklyB.place.id, weeklyA.place.id, monthly.place.id]);
    assert.ok(ranked.every((c) => c.rankKey[0] === TIERS.FOCUS));
  });
});

describe('test 3 - eligibility: focus_elsewhere and the not-qualified skip', () => {
  test('another rep\'s focus place is focus_elsewhere when forUserId is set', () => {
    const r = eligibilityOf(cand({ focus: lisaFocus(), forUserId: NIKKI }));
    assert.deepEqual(r, { eligible: false, reason: 'focus_elsewhere' });
  });

  test('a due promise does not bypass focus_elsewhere', () => {
    const r = eligibilityOf(cand({ focus: lisaFocus(), forUserId: NIKKI, nextVisitDate: daysAgo(2) }));
    assert.equal(r.reason, 'focus_elsewhere');
  });

  test('absent with no forUserId, and absent for the owner', () => {
    assert.equal(eligibilityOf(cand({ focus: lisaFocus(), forUserId: null })).eligible, true);
    assert.equal(eligibilityOf(cand({ focus: lisaFocus(), forUserId: LISA })).eligible, true);
  });

  test('internal, do_not_visit and already_planned_today still win over it', () => {
    const other = { focus: lisaFocus(), forUserId: NIKKI };
    assert.equal(eligibilityOf(cand({ ...other, place: { is_internal: true } })).reason, 'internal');
    assert.equal(eligibilityOf(cand({ ...other, place: { do_not_visit: true } })).reason, 'do_not_visit');
    assert.equal(eligibilityOf(cand({ ...other, plannedVisitDates: [TODAY] })).reason, 'already_planned_today');
  });

  test('snoozed and locked_elsewhere report first, focus_elsewhere sits directly after them', () => {
    const other = { focus: lisaFocus(), forUserId: NIKKI };
    assert.equal(eligibilityOf(cand({ ...other, place: { snooze_until: daysAfter(3) } })).reason, 'snoozed');
    assert.equal(eligibilityOf(cand({ ...other, lockedElsewhere: true })).reason, 'locked_elsewhere');
    assert.equal(eligibilityOf(cand({ ...other, capacityQualified: false })).reason, 'focus_elsewhere', 'before not_qualified');
    assert.equal(eligibilityOf(cand({ ...other, lastVisitDate: daysAgo(1) })).reason, 'focus_elsewhere', 'before the hard floor');
  });

  test('a focus place whose answer was "we don\'t refer" stays eligible, and its explain says so', () => {
    const mine = cand({ capacityQualified: false, focus: nikkiFocus(), forUserId: NIKKI });
    assert.deepEqual(eligibilityOf(mine), { eligible: true, reason: null });
    assert.equal(explainOf(mine).saidNoReferrals, true);
    const ranked = rankCandidates([mine], { today: TODAY, config });
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0].explain.saidNoReferrals, true);
    assert.equal(ranked[0].explain.band, 'focus');
  });

  test('the same place off any list is still not_qualified (unchanged)', () => {
    assert.equal(eligibilityOf(cand({ capacityQualified: false, forUserId: NIKKI })).reason, 'not_qualified');
    assert.equal(eligibilityOf(cand({ capacityQualified: false })).reason, 'not_qualified');
  });

  test('org-wide (no forUserId), a not-qualified focus place is eligible too', () => {
    assert.equal(eligibilityOf(cand({ capacityQualified: false, focus: lisaFocus() })).eligible, true);
  });

  test('the hard floor still applies to my own focus place', () => {
    assert.equal(eligibilityOf(cand({ lastVisitDate: daysAgo(2), focus: nikkiFocus(7), forUserId: NIKKI })).reason, 'hard_floor');
  });
});

describe('test 4 - zone: focus score, then pool score', () => {
  const rank = (cands) => rankCandidates(cands, { today: TODAY, config });

  test('one due focus place beats five due Weekly pool places', () => {
    const north = cand({ place: { region: 'North' }, capacityLevel: 'low', lastVisitDate: daysAgo(15), focus: nikkiFocus(14), forUserId: NIKKI });
    const south = Array.from({ length: 5 }, () => cand({ place: { region: 'South' }, lastVisitDate: daysAgo(20), forUserId: NIKKI }));
    const ranked = rank([...south, north]);
    const scores = zoneScores(ranked, config);
    assert.ok(scores.pool.get('South') > 60, 'five Weekly pool places weigh ~64');
    assert.ok(Math.abs(scores.focus.get('North') - 90 / 14) < 1e-9, 'one Every-2-weeks focus place weighs 6.4');
    assert.equal(orderedZones(ranked, config)[0], 'North');
  });

  test('the same pool ranked org-wide (no forUserId) goes back to pool scoring', () => {
    const north = cand({ place: { region: 'North' }, capacityLevel: 'low', lastVisitDate: daysAgo(15), focus: nikkiFocus(14) });
    const south = Array.from({ length: 5 }, () => cand({ place: { region: 'South' }, lastVisitDate: daysAgo(20) }));
    assert.equal(orderedZones(rank([...south, north]), config)[0], 'South');
  });

  test('with no focus place due, pool scoring is exactly the old rule: Σ ZONE_WEIGHT_BASE / cadence', () => {
    const east = [cand({ place: { region: 'East' }, lastVisitDate: daysAgo(8) }), cand({ place: { region: 'East' }, lastVisitDate: daysAgo(9) })];
    const west = Array.from({ length: 5 }, () => cand({ place: { region: 'West' }, capacityLevel: 'medium', lastVisitDate: daysAgo(30) }));
    // A not-yet-due focus place of mine is fill: it adds nothing to either score.
    const fillFocus = cand({ place: { region: 'West' }, lastVisitDate: daysAgo(3), focus: nikkiFocus(14), forUserId: NIKKI });
    const ranked = rank([...west, ...east, fillFocus]);
    const scores = zoneScores(ranked, config);
    assert.equal(scores.focus.size, 0);
    assert.ok(Math.abs(scores.pool.get('East') - 2 * (90 / 7)) < 1e-9);
    assert.ok(Math.abs(scores.pool.get('West') - 5 * (90 / 21)) < 1e-9);
    assert.deepEqual(orderedZones(ranked, config), ['East', 'West']);
  });

  test('a due promise overrides both scores', () => {
    const north = cand({ place: { region: 'North' }, lastVisitDate: daysAgo(10), focus: nikkiFocus(7), forUserId: NIKKI });
    const south = Array.from({ length: 3 }, () => cand({ place: { region: 'South' }, lastVisitDate: daysAgo(20), forUserId: NIKKI }));
    const promised = cand({ place: { region: 'Rural' }, capacityLevel: 'low', lastVisitDate: daysAgo(20), nextVisitDate: daysAgo(1), forUserId: NIKKI });
    assert.deepEqual(orderedZones(rank([north, ...south, promised]), config), ['Rural', 'North', 'South']);
  });

  test('orderedZones sorts by focus score, then pool score, then rank order', () => {
    const f = (region, cadence, extra = {}) => cand({ place: { region }, lastVisitDate: daysAgo(cadence + 1), focus: nikkiFocus(cadence), forUserId: NIKKI, ...extra });
    const p = (region, capacityLevel = 'high', days = 20) => cand({ place: { region }, capacityLevel, lastVisitDate: daysAgo(days), forUserId: NIKKI });
    const ranked = rank([
      f('A', 14), // focus 6.4, pool 0
      p('B'), p('B'), p('B'), p('B'), // focus 0, pool 51
      p('C'), // focus 0, pool 12.9
      f('D', 14), p('D'), // focus 6.4, pool 12.9
    ]);
    assert.deepEqual(orderedZones(ranked, config), ['D', 'A', 'B', 'C']);
  });
});

describe('test 5 - generateDraft recomputes the focus score each day', () => {
  test('day two moves to the next focus zone once day one has packed the first', async () => {
    const homeBase = { lat: 40.81, lng: -96.70 };
    // North: one Weekly focus place (12.9) and a big pool (6 Weekly due, 77).
    // South: one Every-2-weeks focus place (6.4) and a single pool place.
    const northFocus = cand({ place: { region: 'North' }, lastVisitDate: daysAgo(10), focus: nikkiFocus(7), forUserId: NIKKI });
    const northPool = Array.from({ length: 6 }, () => cand({ place: { region: 'North' }, lastVisitDate: daysAgo(20), forUserId: NIKKI }));
    const southFocus = cand({ place: { region: 'South' }, lastVisitDate: daysAgo(16), focus: nikkiFocus(14), forUserId: NIKKI });
    const southPool = cand({ place: { region: 'South' }, lastVisitDate: daysAgo(20), forUserId: NIKKI });

    const { days } = await generateDraft({
      candidates: [...northPool, southPool, southFocus, northFocus],
      // A short day: room for a couple of stops, so North's pool is not used up.
      days: [{ date: TODAY, hoursPerDay: 1.5 }, { date: daysAfter(1), hoursPerDay: 1.5 }],
      homeBase,
    });

    assert.equal(days[0].zone, 'North');
    assert.equal(days[0].stops[0].place_id, northFocus.place.id, 'the focus stop leads day one');
    assert.equal(days[0].stops[0].explain.band, 'focus');
    assert.ok(days[0].stops.length < 7, 'North still has due pool places left for day two');
    assert.equal(days[1].zone, 'South', 'North no longer has a due focus place, so South\'s focus score wins over North\'s bigger pool');
    assert.equal(days[1].stops[0].place_id, southFocus.place.id);
  });
});

describe('test 6 - explain and the why-lines', () => {
  // client/src/rotation.js is the single home of the copy (rotation-spec.md
  // §3.9). It is browser ESM with an extensionless `./api` import that Node
  // will not resolve, so load it through a data: URL with that one specifier
  // pointed at the real file. Nothing else about the module changes.
  async function loadRotationCopy() {
    const clientSrc = path.join(__dirname, '..', '..', '..', 'client', 'src');
    const source = fs.readFileSync(path.join(clientSrc, 'rotation.js'), 'utf8')
      .replace("from './api'", `from '${pathToFileURL(path.join(clientSrc, 'api.js')).href}'`);
    return import(`data:text/javascript,${encodeURIComponent(source)}`);
  }

  test('band focus, the focus object, allStar and saidNoReferrals', () => {
    const c = cand({ place: { is_all_star: true }, lastVisitDate: daysAgo(9), focus: nikkiFocus(null), forUserId: NIKKI });
    const e = explainOf(c);
    assert.equal(e.band, 'focus');
    assert.deepEqual(e.focus, { userId: NIKKI, userName: 'Nikki Shasserre', manualCadence: false, mine: true });
    assert.equal(e.allStar, true);
    assert.equal(e.saidNoReferrals, false);
    assert.equal(e.cadenceLabel, 'Weekly');
  });

  test('someone else\'s focus place carries the owner, not mine, and is band due', () => {
    const e = explainOf(cand({ lastVisitDate: daysAgo(9), focus: lisaFocus(14), forUserId: null }));
    assert.equal(e.band, 'fill', '9 days into Every 2 weeks: not yet due');
    assert.deepEqual(e.focus, { userId: LISA, userName: 'Lisa Marks', manualCadence: true, mine: false });
    assert.equal(explainOf(cand({ lastVisitDate: daysAgo(20), focus: lisaFocus(14) })).band, 'due');
  });

  test('a pool place: focus null, allStar false', () => {
    const e = explainOf(cand());
    assert.equal(e.focus, null);
    assert.equal(e.allStar, false);
    assert.equal(e.band, 'due');
  });

  test('the three new why-lines, and the old ones unchanged', async () => {
    const { whyLine, standingPhrase } = await loadRotationCopy();

    const visited = explainOf(cand({ lastVisitDate: daysAgo(9), focus: nikkiFocus(null), forUserId: NIKKI }));
    assert.equal(whyLine(visited), 'Focus · Weekly · last visit 9 days ago');

    const never = explainOf(cand({ lastVisitDate: null, place: { created_at: daysAgo(30) }, focus: nikkiFocus(null), forUserId: NIKKI }));
    assert.equal(whyLine(never), 'Focus · Weekly · never visited');

    const fillMine = explainOf(cand({ lastVisitDate: daysAgo(10), focus: nikkiFocus(14), forUserId: NIKKI }));
    assert.equal(whyLine(fillMine), 'Nearby · Focus · due in 4 days');

    // Someone else's not-yet-due focus place says its cadence, as before.
    const fillTheirs = explainOf(cand({ lastVisitDate: daysAgo(10), focus: lisaFocus(14), forUserId: NIKKI }));
    assert.equal(whyLine(fillTheirs), 'Nearby · Every 2 weeks · due in 4 days');

    assert.equal(whyLine(explainOf(cand({ lastVisitDate: daysAgo(12) }))), 'Due · Weekly · last visit 12 days ago');
    assert.equal(standingPhrase(visited), 'Weekly · Due');
    assert.equal(cadenceLabel(visited.cadenceDays), 'Weekly');
  });
});
