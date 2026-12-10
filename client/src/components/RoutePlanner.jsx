import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, formatDate, crossRepFloorWarningText, manualPlanNote, VISIT_TYPE_LABELS } from '../api';
import { useTunables } from '../hooks/useTunables';
import { getCurrentPosition } from '../geolocation';
import { CapacityChip, CategoryChip, DueChip } from './ui/Chip';
import { whyLine, whatLine } from '../rotation';
import Button from './ui/Button';
import PlacePicker from './ui/PlacePicker';
import AddressAutocomplete from './ui/AddressAutocomplete';
import Calendar from './ui/Calendar';
import EmptyState from './ui/EmptyState';
import PlaceDetail from './PlaceDetail';
import PlannedDayModal from './PlannedDayModal';
import UpcomingVisitDetailModal from './UpcomingVisitDetailModal';
import VisitLogModal from './VisitLogModal';
import InlineDropdown from './ui/InlineDropdown';

// The per-day budget picker shows hours + minutes as two selects, but the
// wire/schema shape is still a single decimal `hoursPerDay` (see
// scheduleDraft.js's `budgetMinutes = hoursPerDay * 60`) - HOUR_OPTIONS
// starts at 1, never 0, so hours+minutes can never both be zero and trip
// the server's `hoursPerDay > 0` validation.
const HOUR_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const MINUTE_OPTIONS = [0, 15, 30, 45];

// A PLANNED row carries neither the drag handle nor the order number a
// PROPOSED row below it does, so its text starts ~74px further left. Matching
// that full offset put the name too far in to read as part of the same card
// (Bede, 2026-08-25), so it clears only the drag-handle column: .reorder
// (24px) + .stop's 12px gap. The name then lines up with the order badges
// under it rather than with their place names. Applied only when there IS a
// proposed list below - on a day with nothing but planned visits there's no
// handle column to clear and the indent would just be dead space.
const PLANNED_ROW_INDENT = 36;

// api.js's manualPlanNote returns its phrase lowercase; here it follows a
// ' · ' break where a capital reads better. Same one-liner PlannedDayModal
// and Settings keep locally rather than any of them exporting a generic
// string util.
const capitalize = (str) => str.charAt(0).toUpperCase() + str.slice(1);
// The three planning bounds this screen respects (how many dates you may
// pick, the starting hours budget, and how far ahead you may plan) are
// tunable on the Settings page, so they're read from the server via
// useTunables rather than kept as a second copy here. They used to be
// hardcoded with a "keep this equal to scheduleDraft.js" comment, which is
// exactly the kind of pairing that drifts the moment one side becomes
// editable.

// Decimal hoursPerDay -> whole { hours, minutes } for the two selects above.
// 15-minute increments are exactly representable in binary floating point
// (0.25/0.5/0.75), so there's no rounding drift round-tripping through this.
function splitHoursPerDay(hoursPerDay) {
  const totalMinutes = Math.round(hoursPerDay * 60);
  return { hours: Math.floor(totalMinutes / 60), minutes: totalMinutes % 60 };
}

// addStop's 409 rejections (SAME_DATE_VISIT/DRAFT_ELSEWHERE) now carry
// structured conflicts (see services/conflictDetection.js's Conflict shape)
// alongside the generic error string - this names the other rep and date for
// both types instead of the old flat "already booked elsewhere" message.
// Delegates to stopConflictMessage (defined below, hoisted) rather than
// re-deriving the same "you" vs a name logic a second time - the two used to
// diverge here: this function used err.message as-is for SAME_DATE_VISIT,
// which is only personalized on the manual "Log a visit" route, not here, so
// it silently rendered the generic server string instead.
function addStopErrorMessage(err, viewerId) {
  const conflict = err.conflicts && err.conflicts[0];
  if (conflict && (conflict.type === 'DRAFT_ELSEWHERE' || conflict.type === 'SAME_DATE_VISIT')) {
    return stopConflictMessage(conflict, viewerId);
  }
  return err.message;
}

// Per-type message for a stop's `conflicts` (see services/scheduleDraft.js's
// loadDraftView/loadDraftDayView - every draft stop is re-checked against
// the shared detector on every read, not just at the moment it was added).
// Mirrors VisitLogModal.jsx's conflictMessage; no shared module between the
// two yet. addStopErrorMessage above calls this directly for its own
// DRAFT_ELSEWHERE/SAME_DATE_VISIT 409s rather than duplicating it.
// `viewerId` names the SAME_DATE_VISIT case correctly when it's the viewer's
// own other visit (detectConflictsForStops doesn't exclude the caller the
// way DRAFT_ELSEWHERE does - a rep's own duplicate is exactly as worth
// naming as anyone else's).
// Reduces a stop's full Conflict[] down to the single one worth surfacing -
// same priority order and same reasoning as VisitLogModal.jsx's
// primaryConflict (a same-date collision is a certain fact, outranking a
// floor proximity guess), just not shared between the two files yet. A stop
// can genuinely carry more than one true conflict at once (e.g. both
// FLOOR_COMPLETED and DRAFT_ELSEWHERE), but stacking every applicable one
// reads as pile-on for what's really one "this place is spoken for" signal.
// DO_NOT_VISIT is not a conflictDetection.js type - it's the place's own
// flag, attached to the same array by scheduleDraft.js's stopFindings. Ranked
// below SAME_DATE_VISIT (a recorded fact about this exact date) and above the
// rest, matching the WARNING_PRIORITY PlanVisitModal.jsx/
// UpcomingVisitDetailModal.jsx already use: a flag a rep set by hand outranks
// another rep's draft entry, which outranks a floor recency guess.
// ADDRESS_CHANGED (checkpoint 6, services/staleAddress.js) is neither a
// conflictDetection.js type nor a place-set flag - it's a fact about THIS
// stop (its place moved after it was planned/committed), which makes it as
// certain as SAME_DATE_VISIT/DO_NOT_VISIT rather than a recency guess, so it
// ranks alongside them, just under DO_NOT_VISIT (a rep's own deliberate mark
// still outranks a data-freshness fact).
const CONFLICT_PRIORITY = ['SAME_DATE_VISIT', 'DO_NOT_VISIT', 'ADDRESS_CHANGED', 'DRAFT_ELSEWHERE', 'FLOOR_COMPLETED', 'FLOOR_PLANNED'];
function primaryConflict(conflicts) {
  for (const type of CONFLICT_PRIORITY) {
    const found = conflicts.find((c) => c.type === type);
    if (found) return found;
  }
  return conflicts[0] || null;
}

function stopConflictMessage(c, viewerId) {
  switch (c.type) {
    // Reachable ONLY via addStopErrorMessage's 409, never from the stop badge
    // below: a stop carrying this conflict is partitioned out of the day
    // entirely on the way in (services/scheduleDraft.js's
    // partitionSameDateDrops) and reported as a droppedCollision instead, so
    // primaryConflict never sees one. Kept, not deleted - the add-time 409 is
    // a real caller, and it's the same sentence for the same fact.
    case 'SAME_DATE_VISIT': {
      const isViewer = viewerId != null && c.otherUserId === viewerId;
      const who = isViewer ? 'You' : c.otherUserName || 'Someone else';
      const verb = isViewer ? 'have' : 'has';
      return `${who} already ${verb} a ${c.status || 'planned'} visit here on ${formatDate(c.otherDate)}.`;
    }
    // Terse, like every other badge here ("In Sarah's draft for 8/28.") -
    // this row already names the place, so the sentence doesn't repeat it.
    // The until-date isn't shown: it's on the place's own page, and the only
    // thing this row has to answer is whether to keep the stop.
    case 'DO_NOT_VISIT':
      return 'Marked do-not-visit.';
    case 'FLOOR_COMPLETED': {
      // daysApart is measured against THIS STOP's own target date, not
      // real-world today (see conflictDetection.js's detectConflicts:
      // `today` is always the date under evaluation) - "ago" implies
      // "before now," which is wrong for any stop not dated today. "prior"
      // carries no such claim - same fix as VisitLogModal.jsx's
      // conflictMessage/mirror of this function.
      const days = c.daysApart;
      return `Visited by ${c.otherUserName || 'someone'} on ${formatDate(c.otherDate)} - ${days} day${days === 1 ? '' : 's'} prior.`;
    }
    case 'FLOOR_PLANNED':
      return `Visit already planned by ${c.otherUserName || 'someone'} for ${formatDate(c.otherDate)}.`;
    case 'DRAFT_ELSEWHERE':
      return `In ${c.otherUserName || 'another rep'}'s draft for ${formatDate(c.otherDate)}.`;
    // Distinct on purpose from the "estimated" wording a day carries when
    // usedFallback is true (services/routeOptimizer.js) - that means "no
    // cached distance yet"; this means "this specific stop's place moved
    // since it was planned, so its drive time may no longer be accurate."
    // Different facts, different words - collapsing them into one badge
    // would make both into wallpaper (checkpoint 6).
    case 'ADDRESS_CHANGED':
      return "This place's address has changed since this stop was planned — drive times may be off.";
    default:
      return null;
  }
}
// One line for a stop services/scheduleDraft.js's partitionSameDateDrops
// took out of this day (`day.droppedCollisions`). Deliberately NOT
// stopConflictMessage above, even though the underlying Conflict is the same
// SAME_DATE_VISIT: that one ends in "on <date>", which is the day this card
// is already headed by, so it reads as noise here - and it says "here",
// which only works next to a stop row that names the place itself. Same
// "You" vs a name handling though, for the same reason: a rep's own visit
// taking the slot is exactly as worth naming as another rep's.
function droppedStopMessage(d, viewerId) {
  const c = d.conflict || {};
  const isViewer = viewerId != null && c.otherUserId === viewerId;
  const who = isViewer ? 'You' : c.otherUserName || 'Someone else';
  const verb = isViewer ? 'have' : 'has';
  return `${d.place_name} was dropped - ${who} already ${verb} a ${c.status || 'planned'} visit there.`;
}

// Place Commitments badge text (spec §6.1) - `stop.commitment`/`s.commitment`,
// attached server-side by services/scheduleDraft.js's commitmentBadge. The
// promise itself, not just a flag: who it was for (when known), the date,
// how overdue (only once genuinely overdue - see that function's own
// comment on why "0 days overdue" is never shown), and how many OTHER
// outstanding commitments this same place has on file.
function commitmentBadgeText(c) {
  const base = c.personName ? `Promised to ${c.personName} for ${formatDate(c.promisedDate)}` : `Promised for ${formatDate(c.promisedDate)}`;
  const overdue = c.overdueDays > 0 ? ` - ${c.overdueDays} day${c.overdueDays === 1 ? '' : 's'} overdue` : '';
  const more = c.moreCount > 0 ? ` +${c.moreCount} more` : '';
  return `${base}${overdue}${more}`;
}

// 'YYYY-MM-DD' in the browser's local timezone.
function isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// The earliest selectable calendar date. Today itself IS selectable (a rep
// sitting down in the morning can still plan today's own route);
// scheduleDraft.js's validateDays enforces the same "today or later" floor
// server-side.
function todayISO() {
  return isoDate(new Date());
}

// The latest selectable calendar date - a proposal generated too far out
// goes stale before the rep actually gets there (a commitment that becomes
// due, or a higher-priority place, won't retroactively reshuffle an
// already-proposed day). Counts only weekdays (Mon-Fri) toward
// the limit, so a weekend inside the window doesn't shrink the actual
// planning horizon - mirrors scheduleDraft.js's validateDays/maxPlanDateUTC,
// which enforces the exact same bound server-side.
function maxPlanDateISO(maxDaysAhead) {
  const d = new Date();
  let remaining = maxDaysAhead;
  while (remaining > 0) {
    d.setDate(d.getDate() + 1);
    const dow = d.getDay(); // 0 = Sunday, 6 = Saturday
    if (dow !== 0 && dow !== 6) remaining--;
  }
  return isoDate(d);
}

// Visits are only ever planned Mon-Fri - mirrors scheduleDraft.js's
// validateDays, which rejects a weekend date server-side too.
function isWeekendISO(iso) {
  const dow = new Date(`${iso}T00:00:00`).getDay();
  return dow === 0 || dow === 6;
}

// Same {date, hoursPerDay} selection, order-independent - used to tell
// whether `selectedDays` has actually diverged from what the active draft
// was last generated with (see needsRegenerate below), not just whether
// there's technically something selected.
function daysEqual(a, b) {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort((x, y) => (x.date < y.date ? -1 : 1));
  const sortedB = [...b].sort((x, y) => (x.date < y.date ? -1 : 1));
  return sortedA.every((d, i) => d.date === sortedB[i].date && d.hoursPerDay === sortedB[i].hoursPerDay);
}

// Turns a minute count into "1h 45m" / "45m" / "2h".
function formatMinutes(minutes) {
  const sign = minutes < 0 ? '-' : '';
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = Math.round(abs % 60);
  if (h === 0) return `${sign}${m}m`;
  return m === 0 ? `${sign}${h}h` : `${sign}${h}h ${m}m`;
}

// A day's card is worth showing while it either still has open (uncommitted)
// stops, or never got any stops committed at all (the "nothing planned for
// this day yet, add one" case right after generating). Once a day has been
// fully accepted - no stops left, but it did produce committed visits - its
// card is a redundant empty shell (see RoutePlanner's render below) and drops
// out. Shared between the render and load()'s "is this whole draft spent?"
// check so they can't drift apart.
function openDays(draft) {
  return draft ? draft.days.filter((day) => day.stops.length > 0 || day.committed.length === 0) : [];
}

// One day's card: stop list with reorder (drag + arrow fallback), remove,
// visit-type change, and ad-hoc add. Every mutation calls its endpoint and
// replaces this day's slice from the response (loadDraftDayView's return) -
// the server always recalculates running totals/overBudget fresh, so the
// live time math and over-budget flagging just fall out of that, per the
// interaction model: edits recalculate in place, nothing is ever auto-
// dropped or auto-reshuffled beyond what the user themselves just did.
function DraftDay({ day, draftId, onDayUpdated, onError, reload, onDayCommitted, onDayDiscarded, onZoneSelected, userId, draftPlaceIds }) {
  const [busy, setBusy] = useState(false); // a reorder/add/remove request is in flight for this day
  const [pendingPlaceId, setPendingPlaceId] = useState(null); // one stop's own request (visit-type change)
  const [addingOpen, setAddingOpen] = useState(false);
  // A hard-block conflict (or any other failure) from the last addStop/
  // addSuggestion attempt - kept LOCAL to this day card rather than routed
  // through the shared onError page banner, so it renders right next to the
  // Add controls the rep just used instead of at the top of a page that may
  // have several days' cards scrolled well out of view.
  const [addError, setAddError] = useState(null);
  const [viewingPlaceId, setViewingPlaceId] = useState(null); // stop whose full PlaceDetail is open, if any
  // A PLANNED row is a real visit, not a proposal, so clicking it opens that
  // visit rather than its place - the same row-click/"View place"-button
  // split PlannedDayModal already uses on the Calendar (see its header).
  const [viewingVisit, setViewingVisit] = useState(null); // planned visit open in UpcomingVisitDetailModal, or null
  const [loggingVisit, setLoggingVisit] = useState(null); // planned visit open in VisitLogModal for completing, or null

  // Place Commitments badge actions (spec §6.2) - reschedule/waive, reachable
  // straight from the badge instead of only from PlaceDetail's own fuller
  // Commitments panel (PlaceCommitments.jsx). Deliberately a lighter-weight
  // surface than that panel: no person/note editing here (both are still
  // carried forward server-side per the reschedule contract, just not
  // exposed for edit in this already-dense row) - a rep who wants to change
  // those opens PlaceDetail instead. commitmentActionPlaceId is which stop's
  // mini-form is open (at most one at a time); commitmentActionMode picks
  // which of the two it is.
  const [commitmentActionPlaceId, setCommitmentActionPlaceId] = useState(null);
  const [commitmentActionMode, setCommitmentActionMode] = useState(null); // 'reschedule' | 'waive'
  const [commitmentDraftDate, setCommitmentDraftDate] = useState('');
  const [commitmentWaiveNote, setCommitmentWaiveNote] = useState('');
  const [commitmentActionBusy, setCommitmentActionBusy] = useState(false);

  function openCommitmentReschedule(placeId) {
    setCommitmentActionPlaceId(placeId);
    setCommitmentActionMode('reschedule');
    setCommitmentDraftDate('');
  }
  function openCommitmentWaive(placeId) {
    setCommitmentActionPlaceId(placeId);
    setCommitmentActionMode('waive');
    setCommitmentWaiveNote('');
  }
  function closeCommitmentAction() {
    setCommitmentActionPlaceId(null);
    setCommitmentActionMode(null);
  }

  // Both actions hit the same place-scoped endpoints PlaceDetail's
  // Commitments panel uses (server/src/routes/places.js) - nothing
  // draft-specific about a commitment, so there's no schedule-drafts route
  // for this. A full reload() afterward (not a patched-in-place day update,
  // unlike every other mutation in this component) since this changes
  // ranking/eligibility, not just this one stop's own fields - simplest way
  // to guarantee the whole draft reflects the place's new commitment state.
  async function submitCommitmentReschedule(commitmentId) {
    onError(null);
    setCommitmentActionBusy(true);
    try {
      await api.rescheduleCommitment(commitmentActionPlaceId, commitmentId, { promised_date: commitmentDraftDate });
      closeCommitmentAction();
      reload();
    } catch (e) {
      onError(e.message);
    } finally {
      setCommitmentActionBusy(false);
    }
  }
  async function submitCommitmentWaive(commitmentId) {
    onError(null);
    setCommitmentActionBusy(true);
    try {
      await api.waiveCommitment(commitmentActionPlaceId, commitmentId, { note: commitmentWaiveNote || null });
      closeCommitmentAction();
      reload();
    } catch (e) {
      onError(e.message);
    } finally {
      setCommitmentActionBusy(false);
    }
  }

  // Two-part gate for the Re-optimize button below, both set by anything
  // that changes which stops are in the day or their order (add/remove/
  // reorder) - NOT by a visit-type change, since that only changes a
  // stop's duration, never which order is fastest to drive:
  //  - everEdited: whether this day has been touched at all since it was
  //    generated (already real-OSRM-optimized at that point). Once true,
  //    stays true - controls whether the button appears at all.
  //  - needsReoptimize: whether it's been touched since the LAST optimize
  //    (generation, or a prior Re-optimize click). Toggles back to false
  //    right after a successful Re-optimize - controls whether the
  //    (still-visible) button is enabled or disabled.
  // Deliberately session-only, client-side state rather than a persisted
  // field: there's nothing to keep in sync, it just needs a safe default
  // (hidden/"already optimal") on every fresh load, same "no manual field
  // that needs upkeep" spirit as the rest of this app's computed-not-stored
  // data.
  const [everEdited, setEverEdited] = useState(false);
  const [needsReoptimize, setNeedsReoptimize] = useState(false);
  function markEdited() {
    setEverEdited(true);
    setNeedsReoptimize(true);
  }

  // Suggestions: nearby eligible places not already in this draft, offered
  // when the day still has budget to spare. Fetched on demand rather than
  // eagerly for every day, since it's a real API call per day.
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [suggestions, setSuggestions] = useState([]);
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [addingSuggestionId, setAddingSuggestionId] = useState(null);
  const canSuggest = !day.overBudget && day.remainingMinutes > 0;

  const [dragIndex, setDragIndex] = useState(null);
  const [overIndex, setOverIndex] = useState(null);
  const dragIndexRef = useRef(null);

  const budgetMinutes = day.totalMinutes + day.remainingMinutes;
  const usedPct = budgetMinutes > 0 ? Math.min(100, Math.round((day.totalMinutes / budgetMinutes) * 100)) : 0;

  // Defaulted rather than read straight off `day`: persistReorder below hands
  // onDayUpdated a locally-spread `{ ...day, stops }` for its optimistic
  // redraw, and the whole-draft load() path predates this field, so a day
  // object can legitimately reach here without it.
  const droppedCollisions = day.droppedCollisions || [];

  // Optimistically shows the new order right away (stale running totals until
  // the server responds, since those depend on real drive time between
  // stops). Rolls back via a full reload if the server rejects it.
  function persistReorder(nextStops) {
    onError(null);
    onDayUpdated({ ...day, stops: nextStops });
    markEdited();
    setBusy(true);
    api.scheduleDrafts.reorderDay(draftId, day.date, nextStops.map((s) => s.place_id))
      .then(onDayUpdated)
      .catch((e) => { onError(e.message); reload(); })
      .finally(() => setBusy(false));
  }

  function move(index, dir) {
    const target = index + dir;
    if (target < 0 || target >= day.stops.length) return;
    const next = [...day.stops];
    [next[index], next[target]] = [next[target], next[index]];
    persistReorder(next);
  }

  function onDrop(targetIndex) {
    const from = dragIndexRef.current;
    dragIndexRef.current = null;
    setDragIndex(null);
    setOverIndex(null);
    if (from === null || from === targetIndex) return;
    const next = [...day.stops];
    const [moved] = next.splice(from, 1);
    next.splice(targetIndex, 0, moved);
    persistReorder(next);
  }

  async function removeStop(stop) {
    onError(null);
    setPendingPlaceId(stop.place_id);
    try {
      onDayUpdated(await api.scheduleDrafts.removeStop(draftId, day.date, stop.place_id));
      markEdited();
    } catch (e) {
      onError(e.message);
    } finally {
      setPendingPlaceId(null);
    }
  }

  // Deletes ONE already-planned visit off this day (the PLANNED list), as
  // opposed to removeStop above, which drops a still-proposed stop out of the
  // draft. Same confirm+delete shape as PlannedDayModal's own removeVisit;
  // reload() rather than onDayUpdated, since this changes a real `visits` row
  // and so the day's committed segment - which the budget/drive-time maths for
  // every proposed stop below is evaluated against (see scheduleDraft.js's
  // evaluateDay), not just this one row.
  async function removeVisit(visit) {
    if (!window.confirm("Delete this planned visit? This can't be undone.")) return;
    try {
      await api.deleteVisit(visit.visit_id ?? visit.id);
      setViewingVisit(null);
      reload();
    } catch (e) {
      onError(e.message);
    }
  }

  async function changeVisitType(stop, visitType) {
    onError(null);
    setPendingPlaceId(stop.place_id);
    try {
      onDayUpdated(await api.scheduleDrafts.setVisitType(draftId, day.date, stop.place_id, visitType));
    } catch (e) {
      onError(e.message);
    } finally {
      setPendingPlaceId(null);
    }
  }

  async function addStop(place) {
    setAddError(null);
    setBusy(true);
    try {
      onDayUpdated(await api.scheduleDrafts.addStop(draftId, day.date, place.id));
      setAddingOpen(false);
      markEdited();
    } catch (e) {
      setAddError({ message: addStopErrorMessage(e, userId), conflict: !!e.conflicts });
    } finally {
      setBusy(false);
    }
  }

  async function toggleSuggestions() {
    setAddError(null);
    if (suggestionsOpen) { setSuggestionsOpen(false); return; }
    onError(null);
    setSuggestionsOpen(true);
    setSuggestLoading(true);
    try {
      setSuggestions(await api.scheduleDrafts.getSuggestions(draftId, day.date));
    } catch (e) {
      onError(e.message);
    } finally {
      setSuggestLoading(false);
    }
  }

  // Adding a suggested place reuses the same addStop endpoint an ad-hoc
  // add uses - a suggestion is just a pre-filtered candidate, not a
  // different kind of add. Pulled out of the local list on success so the
  // panel doesn't offer the same place twice without a re-fetch.
  async function addSuggestion(s) {
    setAddError(null);
    setAddingSuggestionId(s.place_id);
    try {
      onDayUpdated(await api.scheduleDrafts.addStop(draftId, day.date, s.place_id));
      setSuggestions((prev) => prev.filter((x) => x.place_id !== s.place_id));
      markEdited();
    } catch (e) {
      setAddError({ message: addStopErrorMessage(e, userId), conflict: !!e.conflicts });
    } finally {
      setAddingSuggestionId(null);
    }
  }

  async function commitThisDay() {
    if (day.stops.length === 0) return;
    if (!window.confirm(`Accept the proposal for ${formatDate(day.date)}? This turns ${day.stops.length} visit${day.stops.length === 1 ? '' : 's'} into real scheduled visits.`)) return;
    onError(null);
    setBusy(true);
    try {
      onDayCommitted(day.date, await api.scheduleDrafts.commitDay(draftId, day.date));
    } catch (e) {
      onError(e.message);
    } finally {
      setBusy(false);
    }
  }

  // Discards just THIS day's still-open proposal, as if the date had never
  // been picked at all - every other day (and anything already accepted for
  // this day) is untouched, unlike the page-level "Discard all proposals"
  // button. Unlike every other mutation here, the response isn't a day view
  // (the day itself no longer exists once its date drops out of the draft -
  // see scheduleDraft.js's discardDay) so this goes through onDayDiscarded,
  // not onDayUpdated: the parent removes the whole card and de-selects the
  // date on the calendar, rather than patching this day's slice in place.
  async function discardThisDay() {
    if (day.stops.length === 0) return;
    if (!window.confirm(`Discard the proposal for ${formatDate(day.date)}? ${day.stops.length} still-open visit${day.stops.length === 1 ? '' : 's'} will be removed - this can't be undone.`)) return;
    onError(null);
    setBusy(true);
    try {
      onDayDiscarded(day.date, await api.scheduleDrafts.discardDay(draftId, day.date));
    } catch (e) {
      onError(e.message);
      setBusy(false);
    }
  }

  // Re-sequences this day's stops via a real routing call - the only action
  // in this screen that's allowed to resequence (every other edit
  // deliberately preserves whatever order the stops are already in). The
  // button (see render below) only appears once this day's been edited at
  // all, and is only enabled while needsReoptimize is true - there's
  // nothing to gain from re-clicking this until the stop list or order has
  // changed again since the last time it ran.
  async function reoptimize() {
    onError(null);
    setBusy(true);
    try {
      onDayUpdated(await api.scheduleDrafts.reoptimizeDay(draftId, day.date));
      setNeedsReoptimize(false);
    } catch (e) {
      onError(e.message);
    } finally {
      setBusy(false);
    }
  }

  // The areas (regions) "Somewhere else" can offer for this day - not part
  // of the normal day view (see scheduleDraft.js's getDayZones), so it's
  // fetched separately, once per day identity. null while loading (the
  // dropdown falls back to showing day.zone as plain text until this
  // resolves, rather than flashing an empty/wrong list).
  const [zoneOptions, setZoneOptions] = useState(null);
  useEffect(() => {
    let cancelled = false;
    setZoneOptions(null);
    api.scheduleDrafts.getDayZones(draftId, day.date)
      .then((z) => { if (!cancelled) setZoneOptions(z.list); })
      .catch(() => { if (!cancelled) setZoneOptions([]); });
    return () => { cancelled = true; };
  }, [draftId, day.date]);

  // Re-packs this day from scratch with the user's directly-picked zone's
  // candidates - the server already does the same real routing/budget
  // packing generate() does, so the result is as fresh as a brand-new day:
  // everEdited/needsReoptimize reset, same as right after generation, rather
  // than carrying over whatever edit history this day had under its old
  // zone. Goes through onZoneSelected (not onDayUpdated directly) so the
  // parent can also surface the droppedCommitments notice - this day's
  // slice still gets patched in place either way, never a full draft
  // reload. Re-fetches the zone list afterward (fire-and-forget, own
  // failure ignored) since the candidate pool can shift once places move.
  async function selectZone(zone) {
    if (!zone || zone === day.zone) return;
    onError(null);
    setBusy(true);
    try {
      const result = await api.scheduleDrafts.selectZone(draftId, day.date, zone);
      onZoneSelected(result);
      setEverEdited(false);
      setNeedsReoptimize(false);
    } catch (e) {
      onError(e.message);
    } finally {
      setBusy(false);
    }
    api.scheduleDrafts.getDayZones(draftId, day.date)
      .then((z) => setZoneOptions(z.list))
      .catch(() => {});
  }

  return (
    <div className="card">
      <div className="card-head">
        <h2>
          <span style={{ whiteSpace: 'nowrap' }}>
            {formatDate(day.date)}
            {day.zone && (
              <>
                {' · '}
                {zoneOptions ? (
                  <InlineDropdown
                    value={day.zone}
                    options={zoneOptions}
                    onChange={selectZone}
                    disabled={busy}
                    title="Pick a different area for this day and re-pack it with those stops"
                  />
                ) : day.zone}
              </>
            )}
          </span>
        </h2>
        <div className="row" style={{ flex: 'unset', alignItems: 'center', gap: 8 }}>
          {everEdited && day.stops.length >= 2 && (
            <Button
              size="small"
              variant="secondary"
              onClick={reoptimize}
              disabled={busy || !needsReoptimize}
              title={needsReoptimize ? "Re-sequence this day's stops for the shortest real drive route" : 'Already optimized - edit the day to re-enable'}
            >
              Re-optimize route
            </Button>
          )}
          <Button
            size="small"
            variant="danger"
            onClick={discardThisDay}
            disabled={busy || (day.stops.length === 0 && droppedCollisions.length === 0)}
            title="Remove this day's still-open proposal (anything already accepted for this day is untouched)"
            style={{ flex: 'none', minWidth: 0 }}
          >
            Discard proposal
          </Button>
          <Button size="small" onClick={commitThisDay} disabled={busy || day.stops.length === 0} title="Turn this day's proposed visits into real scheduled visits" style={{ flex: 'none', minWidth: 0 }}>
            Accept proposal
          </Button>
        </div>
      </div>
      <div className="card-body">
        <div style={{ marginBottom: 14 }}>
          <div className="progress-total" title="Estimated - based on typical drive times and default visit lengths, not a guarantee of how the day will actually go.">
            ~{formatMinutes(day.totalMinutes)} <span className="muted" style={{ fontWeight: 400 }}>of {formatMinutes(budgetMinutes)}</span>
            {day.overBudget && <span style={{ color: 'var(--mauve)' }}> · {formatMinutes(-day.remainingMinutes)} over</span>}
          </div>
          <div className="progress-bar">
            <div className="fill" style={{ width: `${usedPct}%` }} />
          </div>
          <div className="progress-label">
            {day.stops.length} stop{day.stops.length === 1 ? '' : 's'}
            {!day.overBudget && day.remainingMinutes > 0 ? ` · ${formatMinutes(day.remainingMinutes)} free` : ''}
          </div>
          {/* usedFallback (checkpoint 5): at least one real place-to-place leg
              in this day has no cached real-road distance yet, so its drive
              time is a straight-line estimate instead - never silently
              presented as if it were a measured one. The never-cacheable
              home -> first-stop leg alone does NOT trip this (see
              routeOptimizer.js's realMissingPairs), so this only appears when
              the backfill queue genuinely still has work to do for this day's
              places. */}
          {day.usedFallback && (
            <div className="tiny muted" title="At least one leg of this day doesn't have a real cached road distance yet, so its drive time is estimated from straight-line distance instead. It'll switch to the real distance automatically once the background backfill catches up.">
              Estimated route - some drive times use a straight-line distance, not a real one yet
            </div>
          )}
        </div>

        {/* Stops this day's read just removed, because a real visit has since
            landed on the same place+date (services/scheduleDraft.js's
            partitionSameDateDrops). Sits directly under the stop count and
            time budget on purpose: those are the numbers the drop just
            changed, and without this a day quietly reads as shorter - or
            empty - with nothing saying why. Recomputed on every read rather
            than fired once, same as the per-stop conflict badges below: the
            underlying draft row is still there, so this stays true until the
            day is committed or discarded. */}
        {droppedCollisions.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 14 }}>
            {droppedCollisions.map((d) => (
              <div
                key={d.place_id}
                className="tiny"
                style={{ color: 'var(--mauve)', background: 'var(--mauve-tint-1)', padding: '2px 8px', borderRadius: 'var(--radius-sm)', alignSelf: 'flex-start', fontWeight: 600 }}
              >
                {droppedStopMessage(d, userId)}
              </div>
            ))}
          </div>
        )}

        {day.committed.length > 0 && (
          /* Hairline between the two lists when both are present. They read
             as one continuous run of rows otherwise - same row style, only
             the small uppercase headers telling them apart - and they're
             different kinds of thing: real visits above, a still-editable
             proposal below. */
          <div
            style={{
              marginBottom: day.stops.length > 0 ? 16 : 0,
              paddingBottom: day.stops.length > 0 ? 16 : 0,
              borderBottom: day.stops.length > 0 ? '1px solid var(--border)' : 'none',
            }}
          >
            <div className="tiny muted" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.02em', marginBottom: 4 }}>
              Planned
            </div>
            <ul className="list">
              {day.committed.map((v) => (
                <li
                  key={v.visit_id}
                  /* Unlike a proposed stop (a place that isn't a visit yet),
                     this row IS a real planned visit, so the row click opens
                     the visit and a separate "View place" button is the way
                     into PlaceDetail - the same split PlannedDayModal uses
                     on the Calendar, deliberately the inverse of the
                     proposed rows below. */
                  className="stop hover-row"
                  style={{ alignItems: 'center', paddingLeft: day.stops.length > 0 ? PLANNED_ROW_INDENT : 0 }}
                  title="View this visit's details"
                  onClick={() => setViewingVisit(v)}
                >
                  <div className="main">
                    {/* Same head as a proposed stop below - name and its two
                        chips on one line, address underneath - so the two
                        lists read as one kind of row rather than two. */}
                    <div className="tag-list" style={{ alignItems: 'center' }}>
                      <div className="name">{v.place_name}</div>
                      {v.category && <CategoryChip category={v.category} />}
                      {v.capacity_level && <CapacityChip level={v.capacity_level} />}
                    </div>
                    <div className="meta">
                      {v.address ? `${v.address}, ` : ''}{v.city} {v.zip}
                    </div>
                    <div className="tiny muted" style={{ marginTop: 4 }}>
                      {VISIT_TYPE_LABELS[v.visit_type] || 'Visit'}
                      {/* Manual Visit Planning spec §5/§7.3 - one marker, only
                          on a manually-planned row; a normal
                          planner-committed stop shows nothing extra here.
                          Who planned it is part of the same phrase rather
                          than a second chip beside it - see api.js's
                          manualPlanNote, which also owns the when-to-name-them
                          rule this used to get wrong. Rendered as the same
                          blue phrase after a ' · ' that PlannedDayModal uses
                          on the Calendar, so the fact looks identical
                          wherever a rep meets it. */}
                      {manualPlanNote(v) && (
                        <>
                          {' · '}
                          <span style={{ color: 'var(--blue-dark)', fontWeight: 600 }}>
                            {capitalize(manualPlanNote(v))}
                          </span>
                        </>
                      )}
                    </div>
                    {/* checkpoint 6: a committed visit carries no
                        conflictDetection.js Conflict[] (nothing has ever
                        needed one here), only the one finding
                        attachStaleAddressFinding attaches server-side - but
                        this matters MORE on a committed row than a proposed
                        one: the rep is actually driving there. Same badge
                        style/message function as the proposed list below, on
                        purpose - one visual vocabulary for "here's a fact
                        about this stop," not a second one. */}
                    {v.conflicts && v.conflicts.length > 0 && primaryConflict(v.conflicts) && (
                      <div
                        className="tiny"
                        style={{ color: 'var(--mauve)', background: 'var(--mauve-tint-1)', padding: '2px 8px', borderRadius: 'var(--radius-sm)', display: 'inline-block', marginTop: 4, fontWeight: 600 }}
                      >
                        {stopConflictMessage(primaryConflict(v.conflicts), userId)}
                      </div>
                    )}
                  </div>
                  <div className="actions" style={{ alignItems: 'center', gap: 12, flexWrap: 'nowrap', marginRight: 12 }}>
                    {/* stopPropagation: the row's own click opens the VISIT,
                        and this button is the one thing on it that shouldn't.
                        Guarded on place_id - a visit whose place was detached
                        keeps only the place_name snapshot (see
                        scheduleDraft.js's committedVisitsQuery) and has no
                        detail to open; same guard PlannedDayModal's own
                        "View place" carries. */}
                    {v.place_id && (
                      <Button
                        variant="secondary"
                        size="small"
                        title="View this place's details"
                        onClick={(e) => { e.stopPropagation(); setViewingPlaceId(v.place_id); }}
                        style={{ flex: 'none', minWidth: 0 }}
                      >
                        View place
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {day.stops.length > 0 && day.committed.length > 0 && (
          <div className="tiny muted" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.02em', marginBottom: 4 }}>
            Proposed
          </div>
        )}

        {day.stops.length === 0 ? null : (
          <ul className="list">
            {day.stops.map((stop, i) => {
              const rowBusy = busy || pendingPlaceId === stop.place_id;
              // Computed once and reused below: alreadyVisitedToday's badge
              // is suppressed when this is FLOOR_COMPLETED, since whenever
              // a visit was completed literally today it's necessarily the
              // MOST RECENT completed visit (today can't be beaten by an
              // earlier date) - so FLOOR_COMPLETED, when present alongside
              // alreadyVisitedToday, is always describing that exact same
              // visit, just relative to this stop's own target date instead
              // of real-world today ("Visited by Bede on 8/22 - 3 days prior"
              // vs "Already visited today"). Not suppressed for any OTHER
              // conflict type (SAME_DATE_VISIT/DRAFT_ELSEWHERE/FLOOR_PLANNED)
              // - those are genuinely unrelated facts about the target date
              // itself, not a restatement of today's visit.
              const primaryStopConflict = stop.conflicts && stop.conflicts.length > 0 ? primaryConflict(stop.conflicts) : null;
              return (
                <li
                  key={stop.place_id}
                  className={`stop hover-row ${stop.overBudget || stop.alreadyVisitedToday ? 'attention-flag' : ''} ${overIndex === i ? 'drag-over' : ''} ${dragIndex === i ? 'dragging' : ''}`}
                  draggable={!rowBusy}
                  onDragStart={() => { dragIndexRef.current = i; setDragIndex(i); }}
                  onDragOver={(e) => { e.preventDefault(); setOverIndex(i); }}
                  onDragLeave={() => setOverIndex((o) => (o === i ? null : o))}
                  onDrop={() => onDrop(i)}
                  onDragEnd={() => { dragIndexRef.current = null; setDragIndex(null); setOverIndex(null); }}
                  title="View place details"
                  onClick={() => setViewingPlaceId(stop.place_id)}
                >
                  {/* The reorder controls, the visit-type <select> and the
                      remove button all sit INSIDE the row's own click target
                      now, so each stops propagation - nudging a stop up a
                      slot or picking a visit type shouldn't also open the
                      place. Same rule the commitment badge's action buttons
                      below already follow. */}
                  <div className="reorder" onClick={(e) => e.stopPropagation()}>
                    <span className="drag-handle" title="Drag to reorder">⠿</span>
                    <button onClick={() => move(i, -1)} disabled={rowBusy || i === 0} title="Move up">▲</button>
                    <button onClick={() => move(i, 1)} disabled={rowBusy || i === day.stops.length - 1} title="Move down">▼</button>
                  </div>
                  <div className="order">{i + 1}</div>
                  <div className="main">
                    <div className="tag-list" style={{ alignItems: 'center' }}>
                      <div className="name">{stop.place_name}</div>
                      {stop.explain?.allStar && <span title="All-star: one of our prized places">⭐</span>}
                      <DueChip band={stop.explain?.band} />
                      <CategoryChip category={stop.category} />
                      <CapacityChip level={stop.capacity_level} />
                    </div>
                    <div className="meta">
                      {stop.address ? `${stop.address}, ` : ''}{stop.city} {stop.zip}
                    </div>
                    {/* Why this stop is on the day, and what to do there
                        (rotation-spec.md §3.9, copy in rotation.js). The
                        promise note rides on the commitment badge below, so
                        the what-line only repeats it when there is no badge
                        to carry it. */}
                    {stop.explain && (
                      <>
                        <div className="rotation-why">{whyLine(stop.explain)}</div>
                        <div className="rotation-what">{whatLine(stop.explain, { commitmentNote: stop.commitment?.note })}</div>
                      </>
                    )}
                    {/* Informational only - doesn't block reorder/remove/commit,
                        just flags that a real visit already happened today for
                        this place (routes/scheduleDraft.js's alreadyVisitedTodayPlaceIds).
                        Narrower and older than the stop.conflicts detector
                        badge below (exact-today only, any status) - kept
                        separate rather than folded in since it usually
                        answers a different question ("did this already
                        happen today") than the detector's ("does this
                        collide"). Suppressed specifically when the detector's
                        own badge is FLOOR_COMPLETED, since that's always the
                        exact same today's-visit fact restated relative to
                        this stop's target date instead - see
                        primaryStopConflict's own comment above. */}
                    {stop.alreadyVisitedToday && primaryStopConflict?.type !== 'FLOOR_COMPLETED' && (
                      <div
                        className="tiny"
                        style={{ color: 'var(--mauve)', background: 'var(--mauve-tint-1)', padding: '2px 8px', borderRadius: 'var(--radius-sm)', display: 'inline-block', marginTop: 4, fontWeight: 600 }}
                      >
                        Already visited today
                      </div>
                    )}
                    {/* Same cross-rep hard-floor warning shown on already-committed
                        visits (PlaceDetail/VisitDetailModal/PlannedDayModal/
                        CompletedVisitsModal) - surfaced here too so a rep can pick
                        a different stop BEFORE committing, not just find out after.
                        Suppressed when stop.conflicts already names the same
                        underlying visit (matched by id, not just name/date) -
                        crossRepFloorWarning and FLOOR_COMPLETED/FLOOR_PLANNED
                        are two independently-computed views of the same fact
                        for a different rep, and rendering both stacked the
                        identical name+date twice under different wording. */}
                    {stop.crossRepFloorWarning && !(stop.conflicts || []).some(
                      (c) => c.sourceKind === 'visit' && c.sourceId === stop.crossRepFloorWarning.visitId
                    ) && (
                      <div
                        className="tiny"
                        style={{ color: 'var(--mauve)', background: 'var(--mauve-tint-1)', padding: '2px 8px', borderRadius: 'var(--radius-sm)', display: 'inline-block', marginTop: 4, fontWeight: 600 }}
                      >
                        {crossRepFloorWarningText(stop.crossRepFloorWarning)}
                      </div>
                    )}
                    {/* The shared detector, re-run fresh every time this day is
                        loaded (services/scheduleDraft.js's loadDraftView/
                        loadDraftDayView) - not just at the moment this stop
                        was added. Another rep can commit a colliding visit at
                        any point after that, and this is what catches it: a
                        stop sitting in a Thursday draft that someone else's
                        Tuesday commit has since invalidated. Everything that
                        reaches here is informational: addStop rejects only a
                        SAME_DATE_VISIT, and a stop that acquires one LATER is
                        pulled out of the day by partitionSameDateDrops and
                        reported as a droppedCollision above instead - so that
                        one type never renders through this badge at all (see
                        stopConflictMessage's own note on its arm). A floor
                        conflict, another rep's draft entry and a do-not-visit
                        mark are all allowed through by design. A stop can
                        genuinely carry more than one true finding at once -
                        primaryConflict picks the single most-certain one to
                        show, same "one line, not a pile-on" rule as
                        VisitLogModal.jsx/PlanVisitModal.jsx's own notices. */}
                    {primaryStopConflict && (
                      <div
                        className="tiny"
                        style={{ color: 'var(--mauve)', background: 'var(--mauve-tint-1)', padding: '2px 8px', borderRadius: 'var(--radius-sm)', display: 'inline-block', marginTop: 4, fontWeight: 600 }}
                      >
                        {stopConflictMessage(primaryStopConflict, userId)}
                      </div>
                    )}
                    {/* Place Commitments badge (spec §6.1) - a due commitment
                        is exactly why this place jumped to the top of the
                        proposal, so the badge is what explains the ranking,
                        not just decorates it. stopPropagation throughout:
                        the whole row's own onClick opens PlaceDetail, and
                        none of these clicks should. */}
                    {stop.commitment && (
                      <div style={{ marginTop: 4 }} onClick={(e) => e.stopPropagation()}>
                        <div
                          className="tiny"
                          style={{ color: 'var(--blue-dark)', background: 'var(--blue-tint-3)', padding: '2px 8px', borderRadius: 'var(--radius-sm)', display: 'inline-block', fontWeight: 600 }}
                          title={stop.commitment.note || undefined}
                        >
                          ⚑ {commitmentBadgeText(stop.commitment)}
                        </div>
                        {commitmentActionPlaceId === stop.place_id ? (
                          commitmentActionMode === 'reschedule' ? (
                            <div className="tag-list" style={{ marginTop: 4, alignItems: 'center' }}>
                              <input
                                type="date"
                                value={commitmentDraftDate}
                                onChange={(e) => setCommitmentDraftDate(e.target.value)}
                                disabled={commitmentActionBusy}
                              />
                              <Button
                                size="small"
                                onClick={() => submitCommitmentReschedule(stop.commitment.id)}
                                disabled={commitmentActionBusy || !commitmentDraftDate}
                              >
                                {commitmentActionBusy ? 'Saving…' : 'Save'}
                              </Button>
                              <Button variant="secondary" size="small" onClick={closeCommitmentAction} disabled={commitmentActionBusy}>
                                Cancel
                              </Button>
                            </div>
                          ) : (
                            <div className="tag-list" style={{ marginTop: 4, alignItems: 'center' }}>
                              <input
                                type="text"
                                placeholder="Reason (optional)"
                                value={commitmentWaiveNote}
                                onChange={(e) => setCommitmentWaiveNote(e.target.value)}
                                disabled={commitmentActionBusy}
                                style={{ flex: 1, minWidth: 100 }}
                              />
                              <Button
                                variant="danger"
                                size="small"
                                onClick={() => submitCommitmentWaive(stop.commitment.id)}
                                disabled={commitmentActionBusy}
                              >
                                {commitmentActionBusy ? 'Waiving…' : 'Confirm waive'}
                              </Button>
                              <Button variant="secondary" size="small" onClick={closeCommitmentAction} disabled={commitmentActionBusy}>
                                Cancel
                              </Button>
                            </div>
                          )
                        ) : (
                          <div className="tag-list" style={{ marginTop: 2 }}>
                            <Button variant="secondary" size="small" onClick={() => openCommitmentReschedule(stop.place_id)}>Reschedule</Button>
                            <Button variant="secondary" size="small" onClick={() => openCommitmentWaive(stop.place_id)}>Waive</Button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="actions" style={{ alignItems: 'center', gap: 14 }}>
                    <select
                      value={stop.visitType}
                      onChange={(e) => changeVisitType(stop, e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      disabled={rowBusy}
                      style={{ width: 190, flex: 'none' }}
                    >
                      {Object.entries(VISIT_TYPE_LABELS).map(([key, label]) => (
                        <option key={key} value={key}>{label}</option>
                      ))}
                    </select>
                    <div
                      className="tiny muted"
                      style={{ whiteSpace: 'nowrap', textAlign: 'right', width: 90, flex: 'none' }}
                      title={`Estimated: drive ${stop.driveMinutes}m + visit ${stop.visitMinutes}m + prep ${stop.prepMinutes}m + data entry ${stop.dataEntryMinutes}m`}
                    >
                      ~{formatMinutes(stop.blockMinutes)}
                      {stop.overBudget && <div style={{ color: 'var(--mauve)', fontWeight: 600 }}>Over budget</div>}
                    </div>
                    <Button variant="danger" size="small" onClick={(e) => { e.stopPropagation(); removeStop(stop); }} disabled={rowBusy} title="Remove from this day">✕</Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div style={{ marginTop: 14, paddingTop: day.stops.length > 0 ? 14 : 0, borderTop: day.stops.length > 0 ? '1px solid var(--border)' : 'none' }}>
          {addError && (
            addError.conflict
              ? <div className="tiny" style={{ color: 'var(--mauve)', marginBottom: 8 }}>{addError.message}</div>
              : <div className="error-banner" style={{ marginBottom: 8 }}>{addError.message}</div>
          )}
          {addingOpen ? (
            <div className="row" style={{ alignItems: 'center' }}>
              <PlacePicker placeholder="Add a stop to this day…" onPick={addStop} excludeIds={draftPlaceIds} />
              <Button variant="secondary" size="small" onClick={() => { setAddingOpen(false); setAddError(null); }} style={{ flex: 'none', minWidth: 0 }}>Cancel</Button>
            </div>
          ) : suggestionsOpen ? (
            <div className="row" style={{ flex: 'unset', gap: 8, justifyContent: 'flex-end' }}>
              <Button variant="ghost" size="small" onClick={toggleSuggestions} disabled={busy} style={{ flex: 'none', minWidth: 0 }}>Hide suggestions</Button>
            </div>
          ) : (
            <div className="row" style={{ flex: 'unset', gap: 8, justifyContent: 'flex-end' }}>
              <Button variant="secondary" size="small" onClick={() => { setAddingOpen(true); setAddError(null); }} disabled={busy} style={{ flex: 'none', minWidth: 0 }}>+ Add a stop</Button>
              <Button
                variant="ghost"
                size="small"
                onClick={toggleSuggestions}
                disabled={busy || !canSuggest}
                title={canSuggest ? undefined : 'No time left in this day to suggest another stop'}
                style={{ flex: 'none', minWidth: 0 }}
              >
                Suggest a stop
              </Button>
            </div>
          )}
        </div>

        {suggestionsOpen && (
          <div className="stack" style={{ marginTop: 10, gap: 6 }}>
            {suggestLoading ? (
              <div className="tiny muted">Finding nearby places…</div>
            ) : suggestions.length === 0 ? (
              <div className="tiny muted">No eligible nearby places right now.</div>
            ) : (
              suggestions.map((s) => (
                <div
                  key={s.place_id}
                  className="row"
                  style={{ alignItems: 'center', justifyContent: 'space-between', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: '6px 10px' }}
                >
                  <div>
                    <div className="tag-list" style={{ alignItems: 'center', gap: 6 }}>
                      <strong>{s.name}</strong>
                      {s.explain?.allStar && <span title="All-star: one of our prized places">⭐</span>}
                      <DueChip band={s.explain?.band} />
                    </div>
                    <div className="tiny muted">{s.category ? `${s.category} · ` : ''}{s.city}{s.region ? ` · ${s.region}` : ''}</div>
                    {s.explain && <div className="rotation-why">{whyLine(s.explain)}</div>}
                    {s.crossRepFloorWarning && (
                      <div
                        className="tiny"
                        style={{ color: 'var(--mauve)', background: 'var(--mauve-tint-1)', padding: '2px 8px', borderRadius: 'var(--radius-sm)', display: 'inline-block', marginTop: 4, fontWeight: 600 }}
                      >
                        {crossRepFloorWarningText(s.crossRepFloorWarning)}
                      </div>
                    )}
                    {/* Display only here (no reschedule/waive) - those act on
                        a real draft stop or PlaceDetail's own Commitments
                        panel; this row is still just a candidate, not yet
                        added. */}
                    {s.commitment && (
                      <div
                        className="tiny"
                        style={{ color: 'var(--blue-dark)', background: 'var(--blue-tint-3)', padding: '2px 8px', borderRadius: 'var(--radius-sm)', display: 'inline-block', marginTop: 4, fontWeight: 600 }}
                        title={s.commitment.note || undefined}
                      >
                        ⚑ {commitmentBadgeText(s.commitment)}
                      </div>
                    )}
                  </div>
                  <Button size="small" onClick={() => addSuggestion(s)} disabled={addingSuggestionId === s.place_id} style={{ flex: 'none', minWidth: 0 }}>Add</Button>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {/* Clicking a proposed stop's name opens its full place detail (same
          modal Places.jsx/People.jsx/Dashboard.jsx use) so a rep can check
          capacity/notes/history/contacts before deciding what visit type
          this stop should be. onChanged/onDeleted both just reload() the
          draft - a deleted place cascades its schedule_draft_stops row
          server-side, so the stop simply disappears from this day on the
          next load, same as removing it here directly. */}
      {viewingPlaceId && (
        <PlaceDetail
          placeId={viewingPlaceId}
          userId={userId}
          onClose={() => setViewingPlaceId(null)}
          onChanged={reload}
          onDeleted={reload}
        />
      )}

      {/* A PLANNED row's own modal - the same one PlaceDetail's "Upcoming
          visits" card and PlannedDayModal open, so Edit/Snooze/Delete/
          Complete behave identically wherever a rep reaches a planned visit
          from. "Complete Visit" hands off to VisitLogModal below; every
          outcome reload()s the whole draft rather than patching this day in
          place, since completing/snoozing/deleting/re-dating a committed
          visit changes the day's committed segment, which is what the
          budget and drive time of every proposed stop under it are
          evaluated against (scheduleDraft.js's evaluateDay). */}
      {viewingVisit && (
        <UpcomingVisitDetailModal
          visit={viewingVisit}
          userId={userId}
          onClose={() => setViewingVisit(null)}
          onComplete={(v) => { setViewingVisit(null); setLoggingVisit(v); }}
          onSnoozed={() => { setViewingVisit(null); reload(); }}
          onDelete={removeVisit}
          onEdited={() => { setViewingVisit(null); reload(); }}
        />
      )}

      {loggingVisit && (
        <VisitLogModal
          visit={loggingVisit}
          userId={userId}
          onClose={() => setLoggingVisit(null)}
          onSaved={reload}
        />
      )}
    </div>
  );
}

// Phase 6 frontend, sub-slice 3: suggestions (the "nearby eligible stop"
// prompt on under-budget days, per DraftDay above) and commit - per-day
// (DraftDay's "Accept proposal" button) and all-remaining-days (this
// component's "Accept all proposals" button). Built on top of sub-slice 2's
// live editing.
export default function RoutePlanner({ userId }) {
  // Editable on the Settings page; falls back to the shipped defaults for the
  // moment before the first fetch lands (see hooks/useTunables.js).
  const tunables = useTunables();
  const maxPlanDates = tunables['planning.MAX_PLAN_DATES'];
  const defaultHoursPerDay = tunables['planning.DEFAULT_HOURS_PER_DAY'];
  const maxDaysAhead = tunables['planning.MAX_DAYS_AHEAD'];

  const [draft, setDraft] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [noticeFading, setNoticeFading] = useState(false);
  const noticeTimers = useRef([]);
  const [generating, setGenerating] = useState(false);
  const [committingAll, setCommittingAll] = useState(false);
  const [discarding, setDiscarding] = useState(false);

  // The dates the rep has picked on the calendar to plan for, each with its
  // own hours budget - [{ date, hoursPerDay }], sorted by date. Seeded from
  // the active draft's own params once (see the effect below) so "Plan
  // again" starts from whatever's already generated; committedDates pulls
  // any date that gets committed back out (see the other effect below) so a
  // day can never be re-selected once it's done - the actual fix for the
  // "still able to plan more visits for an already-committed day" bug.
  const [selectedDays, setSelectedDays] = useState([]);
  // Raw [{ date, count }] from the server - committedDates below is just the
  // date Set derived from it (what the calendar/selection-pruning need);
  // committedSummaries itself is what the "Already committed" snapshot list
  // renders, since it also wants the per-day visit count.
  const [committedSummaries, setCommittedSummaries] = useState([]);
  const committedDates = useMemo(() => new Set(committedSummaries.map((s) => s.date)), [committedSummaries]);
  const [deletingCommittedDate, setDeletingCommittedDate] = useState(null); // which "Already Planned" row's ✕ is in flight
  const [reopeningDate, setReopeningDate] = useState(null); // which "Already Planned" row's Edit is in flight
  const [viewingDate, setViewingDate] = useState(null); // which "Already Planned" row's drill-down modal is open, if any
  const [viewingPlaceId, setViewingPlaceId] = useState(null); // full PlaceDetail opened from within that drill-down, if any
  // Dates already generated into the active draft - once a day's routes
  // have been proposed, it can't be deselected (calendar click or the ✕ in
  // the list below); discarding that day's proposal (or the whole draft) is
  // the only way to free the date back up. See Calendar.jsx's `proposed` prop.
  const proposedDates = useMemo(() => new Set((draft?.days ?? []).map((d) => d.date)), [draft]);
  // Every place already used anywhere in the active draft (any day, not
  // just the one being edited) - addStop rejects these as a 409 regardless
  // of which day you try to add them to, so the ad-hoc "+ Add a stop"
  // picker excludes them up front rather than letting the user pick one and
  // only find out from an error.
  const draftPlaceIds = useMemo(
    () => new Set((draft?.days ?? []).flatMap((d) => d.stops.map((s) => s.place_id))),
    [draft]
  );
  const seededFromDraft = useRef(false);

  // homeBase capture: browser geolocation, or a manually entered address -
  // no rep/user location field exists in the schema yet, so this is asked
  // for at generate time instead. Manual entry is offered as an equal
  // option alongside "Use my current location" (toggled open by its own
  // button), not just shown after geolocation fails - `locationError` still
  // auto-opens it too, since at that point it's the only option left. Manual
  // entry itself is a single Mapbox-backed search box (AddressAutocomplete)
  // that resolves straight to { lat, lng, label } - no separate "look up"
  // step/button, unlike the old 4-field form this replaced.
  const [homeBase, setHomeBase] = useState(null); // { lat, lng, label }
  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState(null);
  const [manualEntryOpen, setManualEntryOpen] = useState(false);

  // Once a draft exists, the starting-point/date-picker setup card collapses
  // to a one-line summary - its full form was previously left permanently
  // interactive even after generating, which invited edits (nudging the
  // calendar, hitting "Change" on the starting point) that silently did
  // nothing to the actual draft until a separate "Regenerate proposal"
  // click, and that click discards whatever in-progress edits the draft
  // itself already had. Collapsing makes "nothing happens until you
  // deliberately reopen setup" visible instead of implied. Stays false
  // (form expanded) whenever there's no draft yet - see showSetupForm below,
  // computed rather than reset via effect so it can't drift out of sync.
  const [editingSetup, setEditingSetup] = useState(false);

  const refreshCommittedDates = useCallback(async () => {
    setCommittedSummaries(await api.scheduleDrafts.committedDates());
  }, []);

  // Undoes a whole day's commit - only the still-open ("planned") visits on
  // that date are removed server-side (see scheduleDraft.deleteCommittedDay);
  // anything already completed/skipped that day survives, so the row can
  // shrink (a lower count) rather than disappear if there's real history left
  // on it. Re-fetches rather than patching locally so the resulting count is
  // always exactly what the server has, not a client-side guess.
  // Returns whether the day was actually removed - callers (e.g. the "already
  // planned" drill-down modal) use this to decide whether to close themselves,
  // since a cancelled confirm or a failed request should leave things as-is.
  async function deleteCommittedDay(date) {
    if (!window.confirm(`Remove the planned visits for ${formatDate(date)}? This can't be undone.`)) return false;
    setError(null);
    setDeletingCommittedDate(date);
    try {
      await api.scheduleDrafts.deleteCommittedDay(date);
      await refreshCommittedDates();
      await load();
      return true;
    } catch (e) {
      setError(e.message);
      return false;
    } finally {
      setDeletingCommittedDate(null);
    }
  }

  // Pulls a committed day's visits back out of `visits` and into a normal
  // editable draft day (see scheduleDraft.reopenCommittedDay) - the response
  // is a full draft view, same shape generate() returns, so it's handled the
  // same way: setDraft AND setSelectedDays together, since the reopened date
  // is now part of draft.params.days and selectedDays needs to match or it
  // silently drifts out of sync (see the seededFromDraft effect above, which
  // only syncs the two once on initial mount).
  // Returns whether the day was actually reopened - see deleteCommittedDay's
  // matching note above.
  async function reopenDay(date) {
    if (!window.confirm(`Edit the planned visits for ${formatDate(date)}? They'll temporarily show as not-yet-scheduled while you make changes - accept the updated proposal again when you're done.`)) return false;
    setError(null);
    setReopeningDate(date);
    try {
      // No starting point picked yet (e.g. a fresh session with nothing
      // generated) - grab the current location automatically instead of
      // blocking the edit on a manual step; also fills in the generate
      // form's own "Starting from" display for consistency.
      let startingPoint = homeBase;
      if (!startingPoint) {
        startingPoint = await getCurrentPosition();
        setHomeBase(startingPoint);
      }
      const next = await api.scheduleDrafts.reopenDay(date, { lat: startingPoint.lat, lng: startingPoint.lng });
      setDraft(next);
      setSelectedDays(next.params.days);
      await refreshCommittedDates();
      return true;
    } catch (e) {
      setError(e.message);
      return false;
    } finally {
      setReopeningDate(null);
    }
  }

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await api.scheduleDrafts.active();
      if (next && openDays(next).length === 0) {
        // Every day in this draft has been fully accepted - there's no open
        // day left to discard/create-another/accept-all for, so the header
        // buttons would otherwise sit there enabled with nothing live left
        // to act on. Clean up the now-inert draft shell server-side and land
        // back in the pre-draft starting state, same end state as a manual
        // "Discard all proposals" (minus the confirm - nothing here is being
        // lost, every stop already became a real visit).
        await api.scheduleDrafts.discard(next.id);
        setDraft(null);
        setSelectedDays([]);
      } else {
        setDraft(next);
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    refreshCommittedDates();
  }, [load, refreshCommittedDates]);

  // Seeds the calendar from the active draft's own selection exactly once
  // (on first load, if there's already a draft) - every later change to
  // `selectedDays` is either the user editing the calendar directly, or an
  // explicit set after a successful generate/regenerate (see generate()
  // below), never an overwrite triggered by an unrelated draft refresh.
  // Seeds homeBase too, same one-time-on-load rule - without this, a draft
  // loaded fresh (e.g. a page reload, since homeBase is deliberately never
  // persisted - see its declaration above) left homeBase null forever,
  // which silently blocked "Regenerate proposal" no matter what got edited
  // in the reopened setup form: canGenerate requires a truthy homeBase, and
  // there was nothing in the UI to explain why the button stayed disabled
  // after editing hours or adding a day. The draft's own params.homeBase has
  // real lat/lng (just no human-readable label - that's never round-tripped
  // through the server), so this only loses the label, not the ability to
  // regenerate; a real "Change" click still overwrites it with a proper one.
  useEffect(() => {
    if (draft && !seededFromDraft.current) {
      seededFromDraft.current = true;
      setSelectedDays(draft.params.days);
      setHomeBase((prev) => prev ?? { lat: draft.params.homeBase.lat, lng: draft.params.homeBase.lng, label: 'Saved starting point' });
    }
  }, [draft]);

  // A date that gains a committed visit (from committing a day, here or in
  // another tab) can never be planned again - see scheduleDraft.js's
  // validateDays, which enforces the same rule server-side. Dropping it here
  // too means a stale selection can't even be submitted to hit that 409.
  useEffect(() => {
    setSelectedDays((prev) => prev.filter((d) => !committedDates.has(d.date)));
  }, [committedDates]);

  // Auto-dismisses the notice banner (the blue "Planned N visits…" message
  // after an accept) ~10s after it appears - fades out over the last half
  // second rather than just vanishing. Runs off `notice` itself, not the
  // setNotice call sites, so it self-resets on every new message (an
  // "Accept all" notice replacing an "Accept day" one gets its own fresh
  // 10s) and does nothing when notice is cleared manually (discard/generate).
  useEffect(() => {
    noticeTimers.current.forEach(clearTimeout);
    noticeTimers.current = [];
    if (!notice) return;
    setNoticeFading(false);
    noticeTimers.current = [
      setTimeout(() => setNoticeFading(true), 9500),
      setTimeout(() => setNotice(null), 10000),
    ];
    return () => noticeTimers.current.forEach(clearTimeout);
  }, [notice]);

  // Replaces one day's slice of the draft with a freshly recalculated day
  // view (the shape every mutation endpoint returns) - never touches any
  // other day, and never re-derives anything client-side.
  function updateDay(dayView) {
    setDraft((prev) => ({ ...prev, days: prev.days.map((d) => (d.date === dayView.date ? dayView : d)) }));
  }

  // selectZone's response IS a day view (same shape reorder/addStop/etc.
  // return, plus droppedCommitments) so this patches this day's slice in
  // place same as updateDay - no full reload. droppedCommitments only gets
  // a notice when it's actually non-empty, same "important-but-non-fatal
  // outcome" banner handleDayCommitted uses for skippedCollisions.
  function handleZoneSelected(result) {
    updateDay(result);
    if (result.droppedCommitments && result.droppedCommitments.length > 0) {
      const names = result.droppedCommitments.map((c) => c.place_name).join(', ');
      setNotice(
        `Switched to a different area for ${formatDate(result.date)} - ${result.droppedCommitments.length} commitment${result.droppedCommitments.length === 1 ? '' : 's'} outside it won't be visited today: ${names}.`
      );
    }
  }

  // commitDay's response isn't a day view (it's { date, committed,
  // skippedCollisions } - the committed stops just became real `visits`
  // rows and are gone from the draft) so, unlike every other mutation here,
  // this reloads the whole draft rather than patching one day's slice.
  function handleDayCommitted(date, result) {
    const parts = [];
    if (result.committed.length > 0) {
      parts.push(`Planned ${result.committed.length} visit${result.committed.length === 1 ? '' : 's'} for ${formatDate(date)}.`);
    }
    if (result.skippedCollisions.length > 0) {
      parts.push(`Skipped ${result.skippedCollisions.length} (already booked elsewhere by then): ${result.skippedCollisions.map((c) => c.place_name).join(', ')}.`);
    }
    // Checked fresh at the actual moment of commit (see commitDay in
    // scheduleDraft.js) - catches a same-window collision even if this
    // screen was loaded before another rep's commit landed, which the
    // draft view's own read-time warning can miss. Per-warning tense
    // (planned vs visited) matters here as much as it does on the
    // crossRepFloorWarning pill elsewhere - this banner used to always say
    // "visited" even when the other rep's visit was only planned.
    if (result.crossRepWarnings.length > 0) {
      const names = result.crossRepWarnings
        .map((w) => `${w.place_name} (${w.warning.status === 'planned' ? 'also planned by' : 'also visited by'} ${w.warning.userName}, ${formatDate(w.warning.scheduledDate)})`)
        .join(', ');
      parts.push(`Heads up - another rep is close in time at: ${names}.`);
    }
    if (parts.length === 0) parts.push(`Nothing to accept for ${formatDate(date)}.`);
    setNotice(parts.join(' '));
    load();
    refreshCommittedDates();
  }

  // "Accept all proposals" commits every remaining day in one call, so unlike
  // handleDayCommitted's single `{ date, committed, skippedCollisions }` this
  // gets one of those per day committed. Same "Planned N visits for <date>"
  // phrasing as the single-day accept, just one comma-separated clause per
  // date instead of one sentence - days with nothing committed (skip-only or
  // already-empty) don't get their own clause. Skipped collisions stay a
  // single rolled-up count rather than per-day, since the day-by-day skip
  // detail (place names) is already visible in each day's card while it's
  // still open.
  function describeCommitAllResults(results) {
    const committedDays = results.filter((r) => r.committed.length > 0);
    const skipped = results.reduce((n, r) => n + r.skippedCollisions.length, 0);
    const parts = [];
    if (committedDays.length > 0) {
      const perDay = committedDays
        .map((r) => `${r.committed.length} visit${r.committed.length === 1 ? '' : 's'} for ${formatDate(r.date)}`)
        .join(', ');
      parts.push(`Planned ${perDay}.`);
    }
    if (skipped > 0) {
      parts.push(`Skipped ${skipped} (already booked elsewhere).`);
    }
    // Same fresh-at-commit check as the single-day accept - rolled up to a
    // count here, same convention `skipped` above uses, since per-day detail
    // isn't available once every card has already closed.
    const crossRepCount = results.reduce((n, r) => n + r.crossRepWarnings.length, 0);
    if (crossRepCount > 0) {
      parts.push(`Heads up - ${crossRepCount} also visited by another rep nearby in time.`);
    }
    if (parts.length === 0) parts.push('Nothing to accept.');
    return parts.join(' ');
  }

  // discardDay's response is the full recalculated draft (its days list just
  // shrank by one) or null if that was the last date - either way, set it
  // directly rather than patching a slice, same as generate()'s result.
  // Also drops the date from selectedDays so the calendar shows it
  // unselected again - the whole point being that discarding a day's
  // proposal leaves things exactly as if that date had never been picked (no
  // notice banner either - the card vanishing and the calendar deselecting
  // are already the confirmation).
  function handleDayDiscarded(date, result) {
    setDraft(result);
    setSelectedDays((prev) => prev.filter((d) => d.date !== date));
  }

  async function commitAllDays() {
    if (!draft) return;
    const totalStops = draft.days.reduce((n, d) => n + d.stops.length, 0);
    if (totalStops === 0) { setError('Nothing to accept yet.'); return; }
    if (!window.confirm(`Accept every remaining proposed visit across all days? This creates real scheduled visits.`)) return;
    setError(null);
    setCommittingAll(true);
    try {
      const results = await api.scheduleDrafts.commitAll(draft.id);
      setNotice(describeCommitAllResults(results));
      await load();
      await refreshCommittedDates();
    } catch (e) {
      setError(e.message);
    } finally {
      setCommittingAll(false);
    }
  }

  // Discards the whole proposal - every day, not just one. Any day already
  // committed is unaffected (its stops left the draft the moment they
  // became real visits), so this only throws away still-uncommitted work.
  // Clears selectedDays too - same "as if it had never been picked" goal as
  // the per-day "Discard proposal" button - so the calendar shows every
  // date unselected again, not just the draft gone. homeBase is deliberately
  // left as-is so a fresh "Plan my visits" doesn't force re-entering a start
  // location.
  async function discardDraft() {
    if (!draft) return;
    const totalStops = draft.days.reduce((n, d) => n + d.stops.length, 0);
    const warning = totalStops > 0
      ? `Discard this proposal? ${totalStops} proposed visit${totalStops === 1 ? '' : 's'} across every day will be lost - this can't be undone.`
      : 'Discard this proposal and start over?';
    if (!window.confirm(warning)) return;
    setError(null);
    setDiscarding(true);
    try {
      await api.scheduleDrafts.discard(draft.id);
      setDraft(null);
      setSelectedDays([]);
      setNotice(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setDiscarding(false);
    }
  }

  function useCurrentLocation() {
    setLocating(true);
    setLocationError(null);
    getCurrentPosition()
      .then(setHomeBase)
      .catch((e) => setLocationError(e.message))
      .finally(() => setLocating(false));
  }

  async function generate(regenerate) {
    if (regenerate && !window.confirm('Regenerate this proposal? Any changes you\'ve made to it will be replaced.')) return;
    setError(null);
    setNotice(null);
    setGenerating(true);
    try {
      const next = await api.scheduleDrafts.generate({
        days: selectedDays.map(({ date, hoursPerDay }) => ({ date, hoursPerDay })),
        homeBase: { lat: homeBase.lat, lng: homeBase.lng },
        regenerate,
      });
      setDraft(next);
      setSelectedDays(next.params.days); // server-normalized (sorted) version of what we just sent
      setEditingSetup(false);
    } catch (e) {
      setError(e.message);
    } finally {
      setGenerating(false);
    }
  }

  function toggleDate(iso) {
    setSelectedDays((prev) => {
      if (prev.some((d) => d.date === iso)) {
        if (proposedDates.has(iso)) return prev; // Calendar already disables this case; guard anyway
        return prev.filter((d) => d.date !== iso);
      }
      if (prev.length >= maxPlanDates) return prev; // Calendar already disables this case; guard anyway
      if (iso < todayISO() || iso > maxPlanDateISO(maxDaysAhead)) return prev; // Calendar already disables this case; guard anyway
      if (isWeekendISO(iso)) return prev; // Calendar already disables this case; guard anyway
      return [...prev, { date: iso, hoursPerDay: defaultHoursPerDay }].sort((a, b) => (a.date < b.date ? -1 : 1));
    });
  }

  function setHoursForDate(iso, hoursPerDay) {
    setSelectedDays((prev) => prev.map((d) => (d.date === iso ? { ...d, hoursPerDay: Number(hoursPerDay) } : d)));
  }

  function removeDate(iso) {
    if (proposedDates.has(iso)) return; // same lock as the calendar - discard the day's proposal instead
    setSelectedDays((prev) => prev.filter((d) => d.date !== iso));
  }

  // Keeps the three header buttons mutually exclusive - any one of them being
  // in flight should block the other two, since they all act on the same
  // draft (e.g. regenerating while "Accept all proposals" is still
  // committing would fire a regenerate against a draft that's mid-commit).
  const busy = generating || committingAll || discarding;
  const canGenerate = !!homeBase && !generating && selectedDays.length > 0;
  // "Regenerate proposal" regenerates the WHOLE draft, so it should only
  // be live when something has actually changed since the last generate -
  // otherwise re-clicking it just re-runs the same generation for no reason.
  // A day already in the draft can't be removed/deselected without going
  // through "Discard proposal" (see proposedDates elsewhere in this file),
  // so the only ways selectedDays can diverge from what's already generated
  // are adding a new date or editing an existing date's hours - both real
  // reasons to regenerate. Comparing against draft.params directly (not some
  // separate "dirty" flag) means this can't drift out of sync with what
  // generate() actually just sent.
  const needsRegenerate = !draft
    || !daysEqual(selectedDays, draft.params.days)
    || !homeBase
    || homeBase.lat !== draft.params.homeBase.lat
    || homeBase.lng !== draft.params.homeBase.lng;

  // The full setup form only has something to collapse away once a draft
  // exists - with no draft yet there's nothing to summarize, so it always
  // shows expanded regardless of editingSetup.
  const showSetupForm = !draft || editingSetup;

  // "...all proposals" only makes sense once there's more than one day's
  // card actually on screen - with a single day, the header-level button and
  // that day's own "Accept/Discard proposal" button act on the exact same
  // thing, so the header wording drops "all" to stop implying a plural that
  // isn't there. Same day count the cards themselves are rendered from (see
  // openDays above), so this can't drift from what's actually on screen.
  const openDayCount = draft ? openDays(draft).length : 0;

  return (
    <div className="grid" style={{ gap: 16 }}>
      {error && <div className="error-banner">{error}</div>}
      {notice && <div className={`notice-banner ${noticeFading ? 'fading' : ''}`.trim()}>{notice}</div>}

      <div className="card">
        <div className="card-head">
          <h2>Route Planner</h2>
          <div className="row" style={{ flex: 'unset', alignItems: 'center', gap: 8 }}>
            {draft ? (
              <>
                {/* With only one day's card on screen, these would just be a
                    second copy of that day's own "Discard/Accept proposal"
                    buttons acting on the exact same thing - redundant, so
                    they only appear once there's more than one day to act
                    on "all" of. "Regenerate proposal" stays regardless:
                    it has no per-day equivalent (it regenerates the whole
                    draft from the current setup). */}
                {openDayCount > 1 && (
                  <Button variant="danger" onClick={discardDraft} disabled={busy} style={{ flex: 'none', minWidth: 0 }}>
                    {discarding ? 'Discarding…' : 'Discard all proposals'}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  onClick={() => generate(true)}
                  disabled={!canGenerate || !needsRegenerate || busy}
                  title={needsRegenerate ? undefined : 'Nothing has changed since the current proposal was generated'}
                  style={{ flex: 'none', minWidth: 0 }}
                >
                  {/* selectedDays.length, not openDayCount - this pluralizes
                      on how many days the click is ABOUT to regenerate
                      (what's currently picked in the reopened setup form),
                      not how many day-cards the last generate produced. */}
                  {selectedDays.length > 1 ? 'Regenerate proposals' : 'Regenerate proposal'}
                </Button>
                {openDayCount > 1 && (
                  <Button onClick={commitAllDays} disabled={busy} style={{ flex: 'none', minWidth: 0 }}>
                    {committingAll ? 'Accepting…' : 'Accept all proposals'}
                  </Button>
                )}
              </>
            ) : (
              <Button onClick={() => generate(false)} disabled={!canGenerate} style={{ flex: 'none', minWidth: 0 }}>
                {selectedDays.length > 1 ? 'Create proposals' : 'Create proposal'}
              </Button>
            )}
          </div>
        </div>
        <div className="card-body">
          {!showSetupForm ? (
            // Collapsed one-line summary of what the active draft was
            // generated with - see editingSetup's declaration above for why
            // this replaces the full form once a draft exists. "Edit setup"
            // is the only way back into the interactive calendar/starting-
            // point form; it doesn't itself change anything, just re-expands.
            <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <div className="tiny muted">
                {homeBase ? (
                  <>Starting from <strong>{homeBase.label}</strong> · </>
                ) : (
                  // homeBase is session-only (never persisted server-side -
                  // see its declaration above), so a fresh page load with an
                  // already-active draft has no label to show here even
                  // though the draft itself has real lat/lng on the server.
                  'Starting point not set this session · '
                )}
                {selectedDays.length} day{selectedDays.length === 1 ? '' : 's'} selected ({selectedDays.map((d) => formatDate(d.date)).join(', ')})
              </div>
              <Button
                variant="ghost"
                size="small"
                onClick={() => setEditingSetup(true)}
                title="Edit setup"
                aria-label="Edit setup"
                style={{ flex: 'none', minWidth: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M6 9l6 6 6-6" />
                </svg>
              </Button>
            </div>
          ) : (
          /* Two columns - starting point on the left, the date picker on
              the right, split by a vertical rule (see .plan-columns) - the
              calendar/date-list content is inherently narrower than the
              card, so stacking them left the card mostly white space.
              Every button/pill in the starting-point rows gets an explicit
              flex:'none' - .row's default (`.row > * { flex: 1; min-width:
              120px }`) is meant for stretchy form-field rows (like the
              manual-address row below, which deliberately keeps the
              default), and otherwise blows a couple of short buttons up
              into oddly wide, far-apart blocks. */
          <div className="plan-columns">
            <div className="plan-col-start">
              <div className="tiny muted" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.02em', marginBottom: 4 }}>
                Starting point
              </div>
              <div className="plan-col-hint">Where you'll begin the day's route.</div>
              {homeBase ? (
                <div className="row" style={{ alignItems: 'center', gap: 10 }}>
                  <span className="tiny" style={{ flex: 'none' }}>Starting from <strong>{homeBase.label}</strong></span>
                  <Button
                    variant="ghost"
                    size="small"
                    style={{ flex: 'none' }}
                    onClick={() => { setHomeBase(null); setLocationError(null); setManualEntryOpen(false); }}
                  >
                    Change
                  </Button>
                </div>
              ) : (
                <div className="stack" style={{ gap: 10 }}>
                  <div className="row" style={{ alignItems: 'center', gap: 8 }}>
                    <Button variant="secondary" size="small" onClick={useCurrentLocation} disabled={locating}>
                      {locating ? 'Finding you…' : 'Use my current location'}
                    </Button>
                    <Button variant="secondary" size="small" onClick={() => setManualEntryOpen((o) => !o)}>
                      {manualEntryOpen ? 'Hide manual entry' : 'Enter address manually'}
                    </Button>
                  </div>
                  {locationError && <div className="tiny muted">{locationError}</div>}
                  {(manualEntryOpen || locationError) && (
                    <AddressAutocomplete
                      onSelect={(next) => { setHomeBase(next); setLocationError(null); }}
                    />
                  )}
                </div>
              )}
            </div>

            <div className="plan-col-dates">
              <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 4 }}>
                <div className="tiny muted" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.02em' }}>
                  Plan for these dates{selectedDays.length > 0 ? ` (${selectedDays.length})` : ''}
                </div>
                {/* Only offered when a draft already exists AND the user got
                    here by clicking "Edit setup" - undoes exactly that,
                    re-collapsing back to the one-line summary. With no draft
                    yet the form has nothing to collapse to (showSetupForm is
                    true unconditionally in that case - see its declaration
                    above), so this stays hidden on the very first,
                    nothing-generated-yet visit. Sits inline with this
                    column's own header (rather than floating alone above
                    both columns) so it has a visual anchor, mirroring how
                    the collapsed "Edit setup" chevron sits right next to the
                    summary text it toggles. */}
                {draft && (
                  <Button
                    variant="ghost"
                    size="small"
                    onClick={() => setEditingSetup(false)}
                    title="Done editing"
                    aria-label="Done editing"
                    style={{ flex: 'none', minWidth: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M6 15l6-6 6 6" />
                    </svg>
                  </Button>
                )}
              </div>
              <div className="plan-col-hint">Pick weekdays up to {maxDaysAhead} days ahead.</div>
              <div className="row" style={{ alignItems: 'flex-start', gap: 24 }}>
                <div style={{ flex: 'none', minWidth: 0 }}>
                  <Calendar
                    selected={new Set(selectedDays.map((d) => d.date))}
                    committed={committedDates}
                    proposed={proposedDates}
                    minDate={todayISO()}
                    maxDate={maxPlanDateISO(maxDaysAhead)}
                    maxSelected={maxPlanDates}
                    onToggle={toggleDate}
                  />
                </div>
                <div className="selected-days-list" style={{ flex: 'none', minWidth: 0 }}>
                  {selectedDays.length > 0 && (
                    selectedDays.map((d) => {
                      const { hours, minutes } = splitHoursPerDay(d.hoursPerDay);
                      const dateLabel = formatDate(d.date);
                      return (
                      <div key={d.date} className="selected-days-row">
                        <span className="date-label">{dateLabel}</span>
                        <div className="duration-picker">
                          <select
                            aria-label={`Hours budgeted for ${dateLabel}`}
                            value={hours}
                            onChange={(e) => setHoursForDate(d.date, Number(e.target.value) + minutes / 60)}
                          >
                            {HOUR_OPTIONS.map((h) => (
                              <option key={h} value={h}>{h} h</option>
                            ))}
                          </select>
                          <span className="duration-sep">:</span>
                          <select
                            aria-label={`Minutes budgeted for ${dateLabel}`}
                            value={minutes}
                            onChange={(e) => setHoursForDate(d.date, hours + Number(e.target.value) / 60)}
                          >
                            {MINUTE_OPTIONS.map((m) => (
                              <option key={m} value={m}>{String(m).padStart(2, '0')} m</option>
                            ))}
                          </select>
                        </div>
                        <Button
                          variant="ghost"
                          size="small"
                          onClick={() => removeDate(d.date)}
                          disabled={proposedDates.has(d.date)}
                          title={proposedDates.has(d.date) ? 'Already proposed - discard the proposal to remove this date' : 'Remove this date'}
                        >
                          ✕
                        </Button>
                      </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          </div>
          )}
        </div>
      </div>

      {committedSummaries.length > 0 && (
        <div className="card">
          <div className="card-head">
            <h2>Already Planned</h2>
          </div>
          <div className="card-body">
            <ul className="list">
              {committedSummaries.map((s) => (
                <li key={s.date} className="stop">
                  <div
                    className="main hover-row"
                    title="View this day's planned visits"
                    onClick={() => setViewingDate(s.date)}
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingRight: 24 }}
                  >
                    <div>
                      <div className="name">{formatDate(s.date)}</div>
                      <div className="meta">{s.count} visit{s.count === 1 ? '' : 's'} planned</div>
                    </div>
                    <span className="tiny" style={{ whiteSpace: 'nowrap', color: 'var(--teal-dark)', fontWeight: 600, flex: 'none' }}>
                      ✓ Planned
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {loading ? (
        <div className="loading">Loading…</div>
      ) : !draft ? (
        committedSummaries.length === 0 && (
          <EmptyState message="No visits planned yet." />
        )
      ) : (
        // A day whose proposal has been fully accepted (no stops left to
        // propose, but it did produce committed visits) drops its card here -
        // it's already reflected in "Already Planned" above, so the card would
        // just be a redundant empty shell. A day with zero stops and nothing
        // committed still shows (the "Nothing planned for this day" case,
        // right after generating), and any day with open stops still shows
        // regardless of committed count (a partial commit - see commitDay's
        // skippedCollisions - leaves a real proposal still active). See
        // openDays() above - load() uses the exact same rule to auto-discard
        // the whole draft once every day's card would drop out here.
        openDays(draft)
          .map((day) => (
            <DraftDay
              key={day.date}
              day={day}
              draftId={draft.id}
              onDayUpdated={updateDay}
              onDayCommitted={handleDayCommitted}
              onDayDiscarded={handleDayDiscarded}
              onZoneSelected={handleZoneSelected}
              onError={setError}
              reload={load}
              userId={userId}
              draftPlaceIds={draftPlaceIds}
            />
          ))
      )}

      {viewingDate && (
        <PlannedDayModal
          date={viewingDate}
          userId={userId}
          onChanged={refreshCommittedDates}
          onClose={() => setViewingDate(null)}
          onViewPlace={setViewingPlaceId}
          onEditDay={async () => { if (await reopenDay(viewingDate)) setViewingDate(null); }}
          editingDay={reopeningDate === viewingDate}
          onDeleteDay={async () => { if (await deleteCommittedDay(viewingDate)) setViewingDate(null); }}
          deletingDay={deletingCommittedDate === viewingDate}
        />
      )}

      {viewingPlaceId && (
        <PlaceDetail
          placeId={viewingPlaceId}
          userId={userId}
          onClose={() => setViewingPlaceId(null)}
          onChanged={refreshCommittedDates}
          onDeleted={refreshCommittedDates}
        />
      )}
    </div>
  );
}
