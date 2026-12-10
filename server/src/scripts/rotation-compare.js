// Side-by-side: what the OLD four-tier ranker and the NEW rotation propose
// for the next five weekdays on the live database (rotation-spec.md §10,
// test 14 - Phase 1 is not done until Bede has read this).
//
//   cd server && node src/scripts/rotation-compare.js [YYYY-MM-DD]
//
// Packs each day with the haversine estimator (no route optimizer), so the
// output is deterministic and fast; the real app re-sequences a day by road
// distance, which changes the ORDER within a day but not which places and
// which zone were chosen. Reads only - writes nothing.
//
// The legacy ranker is a frozen copy of schedulingEngine.js's rankKey as it
// stood on 2026-09-03 (COMMITMENT > ENDANGERED > EXPLORATION > MAINTENANCE,
// Infinity urgency for never-visited, exploration aging), kept here so the
// comparison survives the engine's own rewrite.

const knex = require('../db/knex');
const { buildCandidatePool } = require('../services/scheduleDraft');
const { eligibility, targetCadenceDays, daysSince, compareRankKeys, rankCandidates } = require('../services/schedulingEngine');
const { generateDraft } = require('../services/scheduleGenerator');
const cfg = require('../config/scheduling');
const { orgToday } = require('../services/orgDate');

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
    .filter((c) => eligibility({ ...c, today, config: cfg }).eligible)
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

(async () => {
  const today = process.argv[2] || orgToday();
  const days = nextWeekdays(today, 5);
  const homeBase = { lat: 40.8136, lng: -96.7026 }; // central Lincoln
  const pool = await buildCandidatePool(knex, { today });

  console.log(`Rotation compare · from ${today} · ${pool.length} places · ${days.length} weekdays · 4h/day · haversine packing\n`);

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

  await knex.destroy();
})().catch((e) => { console.error(e); process.exit(1); });
