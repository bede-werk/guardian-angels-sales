// The rotation's copy, in one place (rotation-spec.md §3.9). Every surface
// that says why a place is being proposed, or what to do there - the Route
// Planner's stop rows and suggestions, the dashboard's Due Now list,
// PlaceDetail's Rotation row - reads these, so the three cannot drift.
//
// `explain` is the server's schedulingEngine.explain() shape:
//   { band: 'promise'|'focus'|'due'|'fill', cadenceDays, cadenceLabel,
//     anchorKind: 'visit'|'never', since, overdueRatio, dueIn, promiseDate,
//     firstVisit, capacityLevel, relationshipLevel,
//     focus: { userId, userName, manualCadence, mine } | null, allStar,
//     saidNoReferrals }
//
// 'focus' (focus-lists-spec.md §3.6) is a due place on the list of the rep
// the stop was ranked for. It has no entry in BAND_LABELS yet, so DueChip
// shows nothing for it: the chip's tint is picked in Phase 4 and shown to
// Bede first. The why-line below already speaks it.
//
// Language rule, from the no-targets decision: "Due", never "Overdue by 40
// days", for rotation stops. Promises are the one exception and keep their
// overdue-ness, because a promise is a thing a human said to another human.
import { formatDate } from './api';

export const BAND_LABELS = {
  promise: 'Promise',
  due: 'Due',
  fill: 'Nearby',
};

function daysPhrase(n) {
  if (n === 0) return 'today';
  if (n === 1) return '1 day';
  return `${n} days`;
}

// "Due · Weekly · last visit 12 days ago" / "Due · Weekly · never visited" /
// "Nearby · Quarterly · due in 30 days" / "Promised · Sep 2" /
// "Focus · Weekly · last visit 9 days ago" / "Focus · Weekly · never visited"
// / "Nearby · Focus · due in 4 days" (a not-yet-due place on my own list -
// "Focus" stands where the cadence would). The promise
// note, when there is one, rides on the commitment badge beside it rather
// than here - that badge already exists on every surface this line appears.
export function whyLine(explain) {
  if (!explain) return null;
  if (explain.band === 'promise') {
    return `Promised · ${explain.promiseDate ? formatDate(explain.promiseDate) : 'a date that has passed'}`;
  }
  const cadence = explain.cadenceLabel;
  if (explain.band === 'due' || explain.band === 'focus') {
    const since = explain.anchorKind === 'never' ? 'never visited' : `last visit ${daysPhrase(explain.since)} ago`;
    return `${explain.band === 'focus' ? 'Focus' : 'Due'} · ${cadence} · ${since}`;
  }
  const dueIn = Math.max(0, Math.ceil(explain.dueIn));
  const what = explain.focus?.mine ? 'Focus' : cadence;
  return `Nearby · ${what} · ${dueIn === 0 ? 'due today' : `due in ${daysPhrase(dueIn)}`}`;
}

// What to do at this stop, from its state, in this precedence (spec §3.9).
// `commitmentNote` is the binding promise's note when the band is promise.
export function whatLine(explain, { commitmentNote } = {}) {
  if (!explain) return null;
  if (explain.band === 'promise') return commitmentNote || 'Keep the promise';
  if (explain.firstVisit) return 'Pre-qualify: do they refer to homecare, and about how often?';
  if (explain.relationshipLevel === 'weak' && explain.capacityLevel === 'high') return 'Find the decision maker and get a name';
  if (explain.relationshipLevel === 'weak') return 'Introduce yourself, leave materials, get a name';
  return 'Check in, keep it warm, ask for a referral';
}

// A place's standing as one short phrase for directory rows and detail
// heads: "Weekly · Due" / "Quarterly · due Oct 4" / "Weekly · promised Sep 2".
export function standingPhrase(explain, today) {
  if (!explain) return null;
  if (explain.band === 'promise') return `${explain.cadenceLabel} · promised ${explain.promiseDate ? formatDate(explain.promiseDate) : ''}`.trim();
  if (explain.band === 'due' || explain.band === 'focus') return `${explain.cadenceLabel} · Due`;
  const dueIn = Math.max(0, Math.ceil(explain.dueIn));
  if (dueIn === 0) return `${explain.cadenceLabel} · due today`;
  if (today) {
    const [y, m, d] = today.split('-').map(Number);
    const due = new Date(Date.UTC(y, m - 1, d) + dueIn * 86400000).toISOString().slice(0, 10);
    return `${explain.cadenceLabel} · due ${formatDate(due)}`;
  }
  return `${explain.cadenceLabel} · due in ${daysPhrase(dueIn)}`;
}
