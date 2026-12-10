// Side-by-side comparisons of what the route planner proposes for the next
// five weekdays on the live database. Reads only - writes nothing.
//
//   cd server && node src/scripts/rotation-compare.js [YYYY-MM-DD] [--lists FILE] [--legacy]
//
// DEFAULT - FOCUS LISTS (focus-lists-spec.md §8, the Phase 3 acceptance
// check). For every rep with an active focus list, their week BEFORE (the
// rotation as it was: no focus lists anywhere, every place on its pool
// cadence) next to AFTER (ranked for that rep: their due focus places in
// band 1, other reps' focus places never proposed, focus cadences in force),
// then their list with where each place stands and whether it made the week.
// Each rep is simulated on their own, as if no other rep were drafting, so
// two reps can both be shown the same pool place; the real planner's
// lockedElsewhere would split those between them.
//
//   --lists FILE  try lists that are not in the database yet, in memory only.
//                 JSON: { "<user id>": [placeId, { "place": placeId, "cadence": 14 }, ...] }.
//                 Replaces the database's lists for this run; cadence omitted
//                 or null means the default.
//
// --legacy - the original rotation-spec.md §10 compare: the OLD four-tier
// ranker against the rotation. The legacy ranker is a frozen copy of
// schedulingEngine.js's rankKey as it stood on 2026-09-03 (COMMITMENT >
// ENDANGERED > EXPLORATION > MAINTENANCE, Infinity urgency for never-visited,
// exploration aging), kept here so the comparison survives the engine's own
// rewrite. Both sides run with focus lists stripped, so it still compares
// what it always compared.
//
// Packs each day with the haversine estimator (no route optimizer), so the
// output is deterministic and fast; the real app re-sequences a day by road
// distance, which changes the ORDER within a day but not which places and
// which zone were chosen.

const knex = require('../db/knex');
const { buildCandidatePool } = require('../services/scheduleDraft');
const { eligibility, targetCadenceDays, daysSince, compareRankKeys, rankCandidates } = require('../services/schedulingEngine');
const { generateDraft } = require('../services/scheduleGenerator');
const cfg = require('../config/scheduling');
const { orgToday } = require('../services/orgDate');
const fs = require('node:fs');

const LEGACY = { NEGLECT_MULTIPLIER: 2, EXPLORATION_AGING_DAYS: 90 };

// The legacy ranker's one-row all-star lift, frozen here because the engine
// no longer has it (focus-lists-spec.md §3.5 removed the flag's cadence
// effect). On 2026-09-03 the column was places.is_all_star, which is its name
// again; since migration 20261210010000 cleared it, this is inert on real
// data, as the old flag would be today.
const LEGACY_NEXT_LEVEL_UP = { low: 'medium', medium: 'high' };
function legacyBump(level, place) {
  return place.is_all_star ? LEGACY_NEXT_LEVEL_UP[level] ?? level : level;
}

function legacyUrgency(c, today) {
  if (!c.lastVisitDate) return Infinity;
  let cadence = targetCadenceDays(legacyBump(c.capacityLevel, c.place), c.relationshipLevel, cfg);
  if (c.recentCompletedCount >= cfg.FATIGUE_THRESHOLD) cadence *= cfg.FATIGUE_MULTIPLIER;
  return daysSince(c.lastVisitDate, today) / cadence;
}

function legacyExplorationRank({ level, confidence, daysWaiting }) {
  const baseRank = ({ high: 0, medium: 1, low: 2 }[level] ?? 2) + (confidence === 'stale' ? 3 : 0);
  return Math.max(0, baseRank - Math.floor(Math.max(0, daysWaiting) / LEGACY.EXPLORATION_AGING_DAYS));
}

function legacyRankKey(c, today) {
  if (c.nextVisitDate && c.nextVisitDate <= today) return [0, daysSince(c.nextVisitDate, today)];
  const inExploration = c.capacityConfidence !== 'fresh';
  const u = legacyUrgency(c, today);
  if (!inExploration && u >= LEGACY.NEGLECT_MULTIPLIER) return [1, u];
  if (inExploration) {
    const level = legacyBump(c.capacityLevel, c.place);
    const daysWaiting = c.place.exploration_eligible_since ? daysSince(c.place.exploration_eligible_since, today) : 0;
    return [2, -legacyExplorationRank({ level, confidence: c.capacityConfidence, daysWaiting }), c.place.capacity_seed ?? -1, -c.place.id];
  }
  return [3, u];
}

function legacyRank(candidates, today) {
  return candidates
    .filter((c) => eligibility({ ...c, focus: null, forUserId: null, today, config: cfg }).eligible)
    .map((c) => ({ ...c, rankKey: legacyRankKey(c, today) }))
    .sort((a, b) => compareRankKeys(a.rankKey, b.rankKey));
}

// The old zone rule: the top-ranked candidate's region.
async function legacyDraft(pool, days, homeBase) {
  const { fillDayFromZone } = require('../services/scheduleGenerator');
  let remaining = pool;
  const out = [];
  for (const { date, hoursPerDay } of days) {
    const ranked = legacyRank(remaining, date);
    if (ranked.length === 0) { out.push({ date, zone: null, stops: [] }); continue; }
    const zone = ranked[0].place.region;
    const day = await fillDayFromZone({ candidates: ranked, zone, homeBase, budgetMinutes: hoursPerDay * 60 });
    const packed = new Set(day.stops.map((s) => s.place_id));
    remaining = remaining.filter((c) => !packed.has(c.place.id));
    out.push({ date, zone, stops: day.stops, ranked });
  }
  return out;
}

function nextWeekdays(from, n) {
  const days = [];
  const [y, m, d] = from.split('-').map(Number);
  const cursor = new Date(Date.UTC(y, m - 1, d));
  while (days.length < n) {
    const dow = cursor.getUTCDay();
    if (dow >= 1 && dow <= 5) days.push({ date: cursor.toISOString().slice(0, 10), hoursPerDay: cfg.DEFAULT_HOURS_PER_DAY ?? 4 });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

const LEGACY_TIER = ['Promise', 'Endangered', 'Exploration', 'Maintenance'];

// The rotation as it stood before focus lists: nobody's list, nobody ranked for.
const withoutFocus = (pool) => pool.map((c) => ({ ...c, focus: null, forUserId: null }));

async function legacyCompare(pool, days, homeBase, today) {
  pool = withoutFocus(pool);
  console.log(`Rotation compare (legacy) · from ${today} · ${pool.length} places · ${days.length} weekdays · 4h/day · haversine packing\n`);

  const oldDays = await legacyDraft(pool, days, homeBase);
  const { days: newDays } = await generateDraft({ candidates: pool, days, homeBase });

  const width = 46;
  for (let i = 0; i < days.length; i++) {
    const o = oldDays[i];
    const n = newDays[i];
    console.log(`${days[i].date}    OLD · ${o.zone ?? '-'}`.padEnd(width + 14) + `NEW · ${n.zone ?? '-'}`);
    const rows = Math.max(o.stops.length, n.stops.length);
    for (let r = 0; r < rows; r++) {
      const os = o.stops[r];
      const ns = n.stops[r];
      const oc = os && o.ranked.find((c) => c.place.id === os.place_id);
      const left = os ? `${String(r + 1).padStart(2)}. ${os.place_name.slice(0, 30).padEnd(31)} ${LEGACY_TIER[oc.rankKey[0]]}` : '';
      const right = ns ? `${String(r + 1).padStart(2)}. ${ns.place_name.slice(0, 30).padEnd(31)} ${ns.explain.band} · ${ns.explain.cadenceLabel}` : '';
      console.log(left.padEnd(width + 14) + right);
    }
    console.log('');
  }

  // Where the two disagree most: places the new model wants this week that the old one doesn't, and vice versa.
  const oldIds = new Set(oldDays.flatMap((d) => d.stops.map((s) => s.place_id)));
  const newIds = new Set(newDays.flatMap((d) => d.stops.map((s) => s.place_id)));
  const onlyNew = [...newIds].filter((id) => !oldIds.has(id));
  const onlyOld = [...oldIds].filter((id) => !newIds.has(id));
  const name = (id) => pool.find((c) => c.place.id === id)?.place.name ?? id;
  console.log(`Only in NEW this week (${onlyNew.length}): ${onlyNew.map(name).join(', ') || '-'}`);
  console.log(`Only in OLD this week (${onlyOld.length}): ${onlyOld.map(name).join(', ') || '-'}`);

  const ranked = rankCandidates(pool, { today, config: cfg });
  const bands = {};
  for (const c of ranked) bands[c.explain.band] = (bands[c.explain.band] || 0) + 1;
  const byLabel = {};
  for (const c of ranked) if (c.explain.band !== 'fill') byLabel[c.explain.cadenceLabel] = (byLabel[c.explain.cadenceLabel] || 0) + 1;
  console.log(`\nNEW standing today: ${JSON.stringify(bands)} · due by cadence ${JSON.stringify(byLabel)}`);
}

// --lists FILE -> Map<place_id, focus> in activeFocusByPlace's shape, so the
// pool can carry it exactly as if it had come from the database.
async function focusFromFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const users = new Map((await knex('users').select('id', 'name')).map((u) => [u.id, u.name]));
  const out = new Map();
  for (const [userKey, entries] of Object.entries(raw)) {
    const userId = Number(userKey);
    if (!users.has(userId)) throw new Error(`--lists: no user ${userKey}`);
    for (const e of entries) {
      const placeId = Number(typeof e === 'object' ? e.place : e);
      const cadenceDays = typeof e === 'object' && e.cadence != null ? Number(e.cadence) : null;
      if (out.has(placeId)) throw new Error(`--lists: place ${placeId} is on two lists (a place is on at most one)`);
      out.set(placeId, { entryId: null, userId, userName: users.get(userId), cadenceDays });
    }
  }
  return out;
}

function stopLine(r, s) {
  if (!s) return '';
  const e = s.explain;
  const tag = e.band === 'focus' ? 'FOCUS' : e.band;
  return `${String(r + 1).padStart(2)}. ${s.place_name.slice(0, 30).padEnd(31)} ${tag} · ${e.cadenceLabel}`;
}

async function focusCompare(pool, days, homeBase, today, listsFile) {
  let focusByPlace;
  if (listsFile) {
    focusByPlace = await focusFromFile(listsFile);
    pool = pool.map((c) => ({ ...c, focus: focusByPlace.get(c.place.id) ?? null }));
  } else {
    focusByPlace = new Map(pool.filter((c) => c.focus).map((c) => [c.place.id, c.focus]));
  }

  const reps = new Map();
  for (const f of focusByPlace.values()) reps.set(f.userId, f.userName);
  console.log(`Focus-list compare · from ${today} · ${pool.length} places · ${days.length} weekdays · 4h/day · haversine packing`);
  console.log(`Lists from ${listsFile ? `${listsFile} (in memory, not saved)` : 'the database'} · ${focusByPlace.size} focus places across ${reps.size} rep(s)\n`);
  if (reps.size === 0) {
    console.log('No focus lists yet. Assign some (or pass --lists FILE to try one) and run this again.');
    return;
  }

  const { days: beforeDays } = await generateDraft({ candidates: withoutFocus(pool), days, homeBase });
  const width = 60;

  for (const [userId, userName] of [...reps.entries()].sort((a, b) => a[0] - b[0])) {
    const mine = pool.map((c) => ({ ...c, forUserId: userId }));
    const { days: afterDays } = await generateDraft({ candidates: mine, days, homeBase });

    console.log(`=== ${userName} (user ${userId}) ${'='.repeat(Math.max(0, 70 - userName.length))}`);
    for (let i = 0; i < days.length; i++) {
      const b = beforeDays[i];
      const a = afterDays[i];
      console.log(`${days[i].date}  BEFORE · ${b.zone ?? '-'}`.padEnd(width) + `AFTER · ${a.zone ?? '-'}`);
      const rows = Math.max(b.stops.length, a.stops.length);
      for (let r = 0; r < rows; r++) console.log(stopLine(r, b.stops[r]).padEnd(width) + stopLine(r, a.stops[r]));
      console.log('');
    }

    // The list itself: where each place stands today, and whether this week reaches it.
    const visitedOn = new Map();
    for (const d of afterDays) for (const s of d.stops) visitedOn.set(s.place_id, d.date);
    const ranked = new Map(rankCandidates(mine, { today, config: cfg }).map((c) => [c.place.id, c]));
    const entries = mine.filter((c) => c.focus?.userId === userId);
    const load = entries.reduce((sum, c) => sum + 7 / (c.focus.cadenceDays ?? cfg.FOCUS_DEFAULT_CADENCE_DAYS), 0);
    const flagged = entries.filter((c) => c.capacityQualified === false).length;
    console.log(`${userName}'s list · ${entries.length} of ${cfg.FOCUS_LIST_TARGET} · about ${Math.round(load)} visits a week${flagged ? ` · ${flagged} said they don't refer` : ''}`);
    for (const c of entries) {
      const r = ranked.get(c.place.id);
      const where = r ? `${r.explain.band} · ${r.explain.cadenceLabel}` : `not proposable today (${eligibility({ ...c, today, config: cfg }).reason})`;
      const week = visitedOn.has(c.place.id) ? `this week ${visitedOn.get(c.place.id)}` : 'not this week';
      console.log(`  ${c.place.name.slice(0, 40).padEnd(41)} ${where.padEnd(32)} ${week}`);
    }
    const others = afterDays.flatMap((d) => d.stops).filter((s) => {
      const f = focusByPlace.get(s.place_id);
      return f && f.userId !== userId;
    });
    if (others.length) console.log(`  !! proposed another rep's focus place: ${others.map((s) => s.place_name).join(', ')}`);
    console.log('');
  }
}

(async () => {
  const args = process.argv.slice(2);
  const legacy = args.includes('--legacy');
  const listsAt = args.indexOf('--lists');
  const listsFile = listsAt >= 0 ? args[listsAt + 1] : null;
  if (listsAt >= 0 && !listsFile) throw new Error('--lists needs a file');
  const positional = args.filter((a, i) => !a.startsWith('--') && (listsAt < 0 || i !== listsAt + 1));
  const today = positional[0] || orgToday();
  const days = nextWeekdays(today, 5);
  const homeBase = { lat: 40.8136, lng: -96.7026 }; // central Lincoln
  const pool = await buildCandidatePool(knex, { today });

  if (legacy) await legacyCompare(pool, days, homeBase, today);
  else await focusCompare(pool, days, homeBase, today, listsFile);

  await knex.destroy();
})().catch(async (e) => { console.error(e.message || e); await knex.destroy(); process.exit(1); });
