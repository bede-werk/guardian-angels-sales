import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import PayerMix from './ui/PayerMix';
import { api, navigateUrl, formatDate, crossRepFloorWarningText, VISIT_TYPE_LABELS, isSnoozeActive, isDoNotVisitActive, suppressionNote } from '../api';
import Button from './ui/Button';
import EmptyState from './ui/EmptyState';
import VisitLogModal from './VisitLogModal';
import PlanVisitModal from './PlanVisitModal';
import PersonModal from './PersonModal';
import PlaceModal from './PlaceModal';
import AssignPersonModal from './AssignPersonModal';
import PersonDetail from './PersonDetail';
import ReferralModal from './ReferralModal';
import VisitDetailModal, { encounterSummary, commitmentMadeText } from './VisitDetailModal';
import UpcomingVisitDetailModal from './UpcomingVisitDetailModal';
import ResolvedVisitDetailModal from './ResolvedVisitDetailModal';
import { PlaceRelationship } from './RelationshipDetail';
import { PlaceCapacity } from './CapacityDetail';
import { PlaceCommitments } from './PlaceCommitments';
import AddCommitmentModal from './AddCommitmentModal';
import DoNotVisitModal from './DoNotVisitModal';
import CommitmentDetailModal from './CommitmentDetailModal';
import useClosingTransition from '../hooks/useClosingTransition';
import InlineDropdown from './ui/InlineDropdown';
import { cadenceOptions, possessive, FOCUS_CADENCE_LABELS } from '../focus';

// The Upcoming Visits card's section break: same margin-top/padding-top/
// border-top rule .day-overview-plan uses in styles.css. Two sections in that
// card need it - Visits always, Commitments only when a snooze or
// do-not-visit line is sitting above it - so it's one object rather than the
// same three properties typed out twice and free to drift apart.
const DIVIDER_ABOVE = {
  marginTop: 'var(--space-3)',
  paddingTop: 'var(--space-3)',
  borderTop: '1px solid var(--border)',
};

// Slide-in modal: place details + people here + full visit history + "log a
// visit" action. Opened from Places.jsx (clicking a row) or Dashboard.jsx
// (clicking any place-linked row/card).
export default function PlaceDetail({ placeId, userId, onClose, onChanged, onDeleted }) {
  const { closing, requestClose } = useClosingTransition(onClose);
  const [data, setData] = useState(null); // GET /api/places/:id response (place + visits + people)
  const [loadError, setLoadError] = useState(null);
  const [categories, setCategories] = useState([]); // known category names, for PlaceModal's autocomplete
  const [editing, setEditing] = useState(false); // whether the Edit place modal is open
  const [logging, setLogging] = useState(false); // whether the Log Visit modal is open
  // Controls the (Create/Edit) person modal: undefined = closed, null =
  // creating a brand-new person, an object = editing that existing person.
  const [editingPerson, setEditingPerson] = useState(undefined);
  const [assigningPerson, setAssigningPerson] = useState(false); // "Assign person" (pick someone already on file) modal
  const [selectedPersonId, setSelectedPersonId] = useState(null); // whose full PersonDetail is open, if any
  const [removingPersonId, setRemovingPersonId] = useState(null); // person currently being detached (disables their row)
  // The People card's "Show all N people" state. A handful of places carry a
  // roster far bigger than the fixed-height card can show (one has 36, where
  // the card fits about three), which turned the only place to see who works
  // somewhere into a 12x-oversized scroll well. Expanded, the card drops that
  // height, takes the full row width, and lists everyone in two columns.
  const [peopleExpanded, setPeopleExpanded] = useState(false);
  // Whether the collapsed list is actually taller than its window. MEASURED,
  // not a headcount threshold: a row is one line or two depending on whether
  // the person has a title, and below 760px the fixed height is dropped
  // entirely (see .detail-card-240 in styles.css) so nothing overflows and
  // the toggle would be offering to fix a problem that isn't there.
  const peopleBodyRef = useRef(null);
  const [peopleOverflows, setPeopleOverflows] = useState(false);
  const [loggingReferral, setLoggingReferral] = useState(false); // whether the Log Referral modal is open
  const [deleting, setDeleting] = useState(false);
  const [removingVisitId, setRemovingVisitId] = useState(null); // visit currently being deleted (disables its row)
  const [viewingVisit, setViewingVisit] = useState(null); // visit whose full detail popup is open, if any
  const [viewingResolvedVisit, setViewingResolvedVisit] = useState(null); // skipped/snoozed visit whose read-only popup is open, if any
  const [viewingUpcomingVisit, setViewingUpcomingVisit] = useState(null); // upcoming (planned) visit whose read-only popup is open, if any
  const [editingVisit, setEditingVisit] = useState(null); // visit currently open in VisitLogModal for editing, if any
  // Durable, org-level notes (separate from any single visit's notes or a
  // person's notes) - editable inline via a small textarea + Save.
  const [editingNotes, setEditingNotes] = useState(false);
  const [notesDraft, setNotesDraft] = useState('');
  const [savingNotes, setSavingNotes] = useState(false);
  const [removingNotes, setRemovingNotes] = useState(false);
  const [liftingSnooze, setLiftingSnooze] = useState(false);
  // Do-not-visit panel on the Upcoming Visits card - same "editor state
  // lives in this component, not the card itself" shape as the snooze flag
  // above, since both act on `data.id` directly with no per-row target.
  const [markingDoNotVisit, setMarkingDoNotVisit] = useState(false);
  const [savingDoNotVisit, setSavingDoNotVisit] = useState(false);
  const [liftingDoNotVisit, setLiftingDoNotVisit] = useState(false);
  // Manual relationship override (see RelationshipDetail.jsx). The editor's
  // own open/closed state lives in that component; only the in-flight save
  // needs to be known here, since this is what triggers the reload.
  const [savingRelationship, setSavingRelationship] = useState(false);
  // Capacity (see CapacityDetail.jsx) - same "editor state lives in the
  // child component" convention as relationship above. Two separate
  // in-flight flags since the override and a fresh observation are two
  // independent actions that can't collide (the child only ever shows one
  // editor open at a time).
  const [savingCapacityOverride, setSavingCapacityOverride] = useState(false);
  const [savingCapacityObservation, setSavingCapacityObservation] = useState(false);
  // Whether the "Add/Update pre-qualification" form is open - the trigger
  // button lives in the card-head (same convention as People/Details'
  // header buttons), so unlike editingOverride (still fully local to
  // CapacityDetail.jsx, triggered by clicking the chip itself) this one
  // piece of editor state has to live up here.
  const [addingCapacityObservation, setAddingCapacityObservation] = useState(false);
  // Which observation row's delete is in flight, if any, so only that row
  // shows a busy state.
  const [deletingObservationId, setDeletingObservationId] = useState(null);
  // Mirrors CapacityDetail.jsx's own editingOverride (still that
  // component's local state) just so the header button above can hide
  // itself while the override editor is open in the body below.
  const [capacityOverrideEditing, setCapacityOverrideEditing] = useState(false);
  // Place Commitments (see PlaceCommitments.jsx / AddCommitmentModal.jsx /
  // CommitmentDetailModal.jsx) - Add and Reschedule/Waive each live in their
  // own modal now (same "Plan a visit" / UpcomingVisitDetailModal split the
  // Upcoming Visits list already uses), so only the open/closed + in-flight
  // save state lives up here. Discharged (fulfilled/rescheduled/waived)
  // commitments show in PlaceCommitments' own collapsible history section -
  // deletingCommitmentId is that section's per-row "cleanup ✕ in flight" flag,
  // same convention as deletingObservationId above.
  const [addingCommitment, setAddingCommitment] = useState(false);
  const [viewingCommitment, setViewingCommitment] = useState(null);
  const [savingCommitment, setSavingCommitment] = useState(false);
  const [reschedulingCommitmentSaving, setReschedulingCommitmentSaving] = useState(false);
  const [waivingCommitment, setWaivingCommitment] = useState(false);
  const [deletingCommitmentId, setDeletingCommitmentId] = useState(null);
  // Manual Visit Planning (see HANDOFF.md §20 §3) - the "Plan a visit"
  // button in the Upcoming Visits card-head, next to Do not visit. Opens
  // PlanVisitModal rather than an inline form (that used to cram date + rep
  // picker + warning text into one card row).
  const [planningVisit, setPlanningVisit] = useState(false);
  const [users, setUsers] = useState([]); // team list, for the assigned-rep picker (cross-rep planning, §5)
  const [focusBusy, setFocusBusy] = useState(false); // a focus-list add/remove/move/cadence request in flight
  const [allStarBusy, setAllStarBusy] = useState(false);

  async function load() {
    try {
      setLoadError(null);
      setData(await api.place(placeId));
    } catch (e) {
      setLoadError(e.message);
    }
  }
  useEffect(() => {
    load();
  }, [placeId]);
  const loadCategories = useCallback(() => {
    api.filters().then((f) => setCategories(f.allCategories)).catch(() => {});
  }, []);
  useEffect(() => {
    loadCategories();
  }, [loadCategories]);
  useEffect(() => {
    api.users.list().then(setUsers).catch(() => {});
  }, []);

  // Re-measures whether the collapsed People list overflows its window.
  // useLayoutEffect, not useEffect - this decides whether a button renders,
  // so doing it before paint keeps the toggle from flickering in on the
  // frame after the roster loads. Only runs while collapsed: expanded, the
  // card has no fixed height, so scrollHeight always equals clientHeight
  // and a measurement there would answer "no overflow" and hide the very
  // button needed to collapse again (hence the `peopleExpanded ||` below).
  // The ResizeObserver catches the modal being resized under a roster that
  // hasn't changed; it can't feed back into itself, since the toggle it
  // controls sits outside the element being observed.
  useLayoutEffect(() => {
    const el = peopleBodyRef.current;
    if (!el || peopleExpanded) return undefined;
    const measure = () => setPeopleOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [data?.people?.length, peopleExpanded]);

  // Permanently removes only the place itself. People who were here are
  // detached (not deleted) and every visit logged here survives, still
  // visible from each person's own page - only this place's own record is
  // gone for good.
  async function deletePlace() {
    if (!window.confirm(`Delete ${data.name}? People who were here will stay on file (just unassigned from this place), and all visit history is preserved. This can't be undone.`)) return;
    setDeleting(true);
    try {
      await api.deletePlace(data.id);
      onDeleted?.();
      requestClose();
    } catch (e) {
      window.alert(e.message);
      setDeleting(false);
    }
  }

  async function saveNotes() {
    setSavingNotes(true);
    try {
      await api.updatePlace(data.id, { notes: notesDraft });
      // Refresh `data.notes` before closing the editor - closing first would
      // let editingNotes flip to false while data.notes was still the stale
      // pre-save value, which briefly renders the "no notes yet" empty state
      // (and its "Add notes" button) for one frame.
      await load();
      onChanged?.();
      setEditingNotes(false);
    } catch (e) {
      window.alert(e.message);
    } finally {
      setSavingNotes(false);
    }
  }

  async function removeNotes() {
    if (!window.confirm("Remove this note? This can't be undone.")) return;
    setRemovingNotes(true);
    try {
      await api.updatePlace(data.id, { notes: null });
      // Same reason as saveNotes above: refresh before closing, so the old
      // note text doesn't flash back for a frame as if it hadn't been deleted.
      await load();
      onChanged?.();
      setEditingNotes(false);
    } catch (e) {
      window.alert(e.message);
    } finally {
      setRemovingNotes(false);
    }
  }

  // Sets (or, with null, clears) the manual relationship override. The
  // server stamps who/when - see routes/places.js - so nothing about the
  // attribution is client-supplied. Returns false on failure so the editor
  // stays open with the user's choice intact rather than silently closing.
  async function saveRelationshipOverride(level) {
    setSavingRelationship(true);
    try {
      await api.updatePlace(data.id, { relationship_level_override: level });
      load();
      onChanged?.();
      return true;
    } catch (e) {
      window.alert(e.message);
      return false;
    } finally {
      setSavingRelationship(false);
    }
  }

  // Same override pattern, capacity's own field pair (level + free-text
  // reason - see 20260807000001_add_place_capacity_override.js). `reason`
  // is only meaningful alongside a real level; clearing (level: null) drops
  // it too, same "stale attribution on a cleared override would be a lie"
  // rule relationship's own override already follows.
  async function saveCapacityOverride(level, reason) {
    setSavingCapacityOverride(true);
    try {
      await api.updatePlace(data.id, { capacity_override_level: level, capacity_override_reason: level ? reason : null });
      load();
      onChanged?.();
      return true;
    } catch (e) {
      window.alert(e.message);
      return false;
    } finally {
      setSavingCapacityOverride(false);
    }
  }

  // Appends a fresh capacity_observations row - never overwrites the
  // previous one (see that table's own migration header). value is
  // whatever raw string the number input held; rounded client-side for the
  // same reason the old pre-qual field used to (a non-integer silently
  // fails the server's own validation rather than producing a useful error).
  // `refersToHomecare` is the qualification answer (2026-09-02): pass false to
  // record "they don't refer to homecare at all", which needs no number and
  // forces 0. null/omitted records a rate only, leaving qualification unasked.
  async function addCapacityObservation(value, refersToHomecare = null) {
    setSavingCapacityObservation(true);
    try {
      const rounded = refersToHomecare === false ? 0 : Math.max(0, Math.round(Number(value)));
      await api.addCapacityObservation(data.id, { monthly_referrals: rounded, refers_to_homecare: refersToHomecare });
      load();
      onChanged?.();
      return true;
    } catch (e) {
      window.alert(e.message);
      return false;
    } finally {
      setSavingCapacityObservation(false);
    }
  }

  // Undoes a mis-entered observation - history cleanup only. Doesn't touch
  // exploration_eligible_since even if this row stamped it (see the route's
  // own comment for why that's fine).
  async function deleteCapacityObservation(observationId) {
    if (!window.confirm("Delete this observation from history? This can't be undone.")) return;
    setDeletingObservationId(observationId);
    try {
      await api.deleteCapacityObservation(data.id, observationId);
      load();
      onChanged?.();
    } catch (e) {
      window.alert(e.message);
    } finally {
      setDeletingObservationId(null);
    }
  }

  // Adds a dated promise directly, no visit involved - PlaceCommitments'
  // own "Add a commitment" control (see services/placeCommitments.js's module header:
  // place-level, cross-rep, more than one outstanding promise is allowed).
  async function addCommitment(promisedDate, personId, note) {
    setSavingCommitment(true);
    try {
      await api.addCommitment(data.id, { promised_date: promisedDate, person_id: personId, note });
      load();
      onChanged?.();
      return true;
    } catch (e) {
      window.alert(e.message);
      return false;
    } finally {
      setSavingCommitment(false);
    }
  }

  // Discharges the original as superseded and creates a new outstanding
  // commitment for the new date (spec §6.2) - the server carries
  // person_id/note forward unless this call overrides them.
  async function rescheduleCommitment(commitmentId, promisedDate, personId, note) {
    setReschedulingCommitmentSaving(true);
    try {
      await api.rescheduleCommitment(data.id, commitmentId, { promised_date: promisedDate, person_id: personId, note });
      load();
      onChanged?.();
      return true;
    } catch (e) {
      window.alert(e.message);
      return false;
    } finally {
      setReschedulingCommitmentSaving(false);
    }
  }

  // Discharges as waived - "not happening; back to normal cadence." The
  // place immediately stops binding to this promise (see getBindingCommitment).
  // The confirm() gate lives in CommitmentDetailModal itself (right before
  // this is called) since that's where the specific promise being waived is
  // in view - this function just does the actual call + reload.
  async function waiveCommitment(commitmentId, note) {
    setWaivingCommitment(true);
    try {
      await api.waiveCommitment(data.id, commitmentId, { note });
      load();
      onChanged?.();
      return true;
    } catch (e) {
      window.alert(e.message);
      return false;
    } finally {
      setWaivingCommitment(false);
    }
  }

  // History cleanup only - only a discharged commitment can be deleted this
  // way (server rejects an outstanding one). Same pattern as
  // deleteCapacityObservation above.
  async function deleteCommitment(commitmentId) {
    if (!window.confirm("Delete this from history? This can't be undone.")) return;
    setDeletingCommitmentId(commitmentId);
    try {
      await api.deleteCommitment(data.id, commitmentId);
      load();
      onChanged?.();
    } catch (e) {
      window.alert(e.message);
    } finally {
      setDeletingCommitmentId(null);
    }
  }

  // Marks (or re-marks) do_not_visit with an explicit until-date - null
  // means indefinite. Always writes do_not_visit and do_not_visit_until
  // together (see places.js's EDITABLE comment): a stale until date left
  // over from an already-lapsed mark must never silently cap a fresh one.
  // Also the dismissible zero-capacity suggestion's action button (see
  // CapacityDetail.jsx) - do_not_visit only ever SKIPS this place in future
  // route proposals, it never deletes or hides anything already on file, so
  // no confirm is needed beyond the modal itself.
  //
  // Reports true/false rather than closing DoNotVisitModal itself, same
  // contract addCommitment above has with AddCommitmentModal: a failed save
  // leaves the modal open on the choice the rep made.
  async function setDoNotVisit(until) {
    setSavingDoNotVisit(true);
    try {
      await api.updatePlace(data.id, { do_not_visit: true, do_not_visit_until: until || null });
      load();
      onChanged?.();
      return true;
    } catch (e) {
      window.alert(e.message);
      return false;
    } finally {
      setSavingDoNotVisit(false);
    }
  }

  async function liftDoNotVisit() {
    setLiftingDoNotVisit(true);
    try {
      await api.updatePlace(data.id, { do_not_visit: false, do_not_visit_until: null });
      load();
      onChanged?.();
    } catch (e) {
      window.alert(e.message);
    } finally {
      setLiftingDoNotVisit(false);
    }
  }

  // Clears the place-level suppression early (POST /api/visits/:id/snooze -
  // fired from UpcomingVisitDetailModal - is the only way it gets set). The
  // visit that set it keeps its own 'snoozed' record; this only undoes what
  // schedulingEngine.js's eligibility() reads.
  async function liftSnooze() {
    setLiftingSnooze(true);
    try {
      await api.unsnoozePlace(data.id);
      load();
      onChanged?.();
    } catch (e) {
      window.alert(e.message);
    } finally {
      setLiftingSnooze(false);
    }
  }

  // Detaches a person from this place (place_id -> null) without deleting
  // them - same as PersonDetail's own "Remove from place", just reachable
  // straight from the list here too.
  async function removePerson(person) {
    if (!window.confirm(`Remove ${person.name} from ${data.name}? Their visit history will stay on file.`)) return;
    setRemovingPersonId(person.id);
    try {
      await api.people.update(person.id, { place_id: null });
      load();
      onChanged?.();
    } catch (e) {
      window.alert(e.message);
    } finally {
      setRemovingPersonId(null);
    }
  }

  // Deletes a whole trip - every encounter on it goes with it (the FK
  // cascades server-side), and it's the same trip PersonDetail reads, so
  // removing it here removes it there on next load too. Dropping only ONE
  // person from a trip is VisitDetailModal's per-encounter ✕, not this.
  // Also reused for a still-planned (status: 'planned') visit via
  // UpcomingVisitDetailModal's own Delete button below - those have no
  // encounters yet, hence the conditional clause.
  async function removeVisit(visit) {
    const warning = visit.encounters?.length ? ' Everyone recorded on it goes with it.' : '';
    if (!window.confirm(`Delete this visit?${warning} This can't be undone.`)) return;
    setRemovingVisitId(visit.id);
    try {
      await api.deleteVisit(visit.id);
      load();
      onChanged?.();
    } catch (e) {
      window.alert(e.message);
    } finally {
      setRemovingVisitId(null);
    }
  }

  // Focus lists (focus-lists-spec.md §7). Every action here works on
  // whichever rep's list the place is on - there is no admin role (§0), the
  // same as the dashboard card - and each one reloads the place and tells
  // the parent, since a list change moves the place in or out of routing.
  async function focusAction(fn) {
    setFocusBusy(true);
    try {
      await fn();
      load();
      onChanged?.();
    } catch (e) {
      window.alert(e.message);
    } finally {
      setFocusBusy(false);
    }
  }
  const addToMyFocusList = () => focusAction(() => api.focus.add({ place_id: data.id, user_id: userId }));
  const removeFromFocusList = () => focusAction(() => api.focus.remove(data.focus.entry_id));
  function moveFocusTo(name) {
    const rep = users.find((u) => u.name === name);
    if (!rep) return;
    if (!window.confirm(`Move ${data.name} to ${possessive(rep.name)} list?`)) return;
    focusAction(() => api.focus.add({ place_id: data.id, user_id: rep.id, move: true }));
  }
  function setFocusCadence(label, cadence) {
    const days = cadence.valueFor(label);
    if (days == null) return;
    // The default option means "follow the default" (null), not "pin it".
    focusAction(() => api.focus.setCadence(data.focus.entry_id, days === data.focus.default_cadence_days ? null : days));
  }

  // The header's All-star toggle (focus-lists-spec.md §3.5). Display only:
  // nothing in the planner reads it, so no confirm.
  async function toggleAllStar() {
    setAllStarBusy(true);
    try {
      await api.updatePlace(data.id, { is_all_star: !data.is_all_star });
      load();
      onChanged?.();
    } catch (e) {
      window.alert(e.message);
    } finally {
      setAllStarBusy(false);
    }
  }

  // Show a lightweight loading modal while the initial fetch is in flight.
  if (!data) {
    return (
      <div className={`modal-backdrop${closing ? ' closing' : ''}`} onClick={(e) => { e.stopPropagation(); requestClose(); }}>
        <div className="modal" onClick={(e) => e.stopPropagation()}>
          {loadError ? (
            <div className="stack" style={{ padding: 20 }}>
              <div className="error-banner">{loadError}</div>
              <Button variant="secondary" onClick={requestClose}>Close</Button>
            </div>
          ) : (
            <div className="loading">Loading…</div>
          )}
        </div>
      </div>
    );
  }

  // Hoisted once now that `data` is known non-null: this drives three separate
  // bits of the Upcoming Visits card (the "Do not visit" button, the mauve
  // status line, and - since 2026-08-28 - the suppression of BOTH "add a
  // commitment" and "plan a visit"), and they must
  // never disagree about whether the flag is live.
  const doNotVisitActive = isDoNotVisitActive(data);
  const focus = data.focus;
  const focusIsMine = !!focus && focus.user_id === userId;
  const focusCadence = focus ? cadenceOptions(focus.default_cadence_days) : null;

  // Clicking the backdrop backs out of an in-progress inline notes edit
  // instead of closing the whole card out from under it - a second backdrop
  // click (with nothing left open) closes the card as normal. stopPropagation
  // so this doesn't bubble up to any ancestor modal-backdrop this card might
  // itself be nested inside.
  function handleBackdropClick(e) {
    e.stopPropagation();
    if (editingNotes) {
      setEditingNotes(false);
    } else {
      requestClose();
    }
  }

  return (
    <div className={`modal-backdrop${closing ? ' closing' : ''}`} onClick={handleBackdropClick}>
      {/* stopPropagation so clicking inside the modal doesn't bubble up to the
          backdrop's onClick (which would close the modal). */}
      <div className="modal" style={{ maxWidth: 1040 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <div className="tag-list" style={{ alignItems: 'center' }}>
              <h2 style={{ fontSize: 22 }}>{data.name}</h2>
              {/* All-star toggle (focus-lists-spec.md §7): the chip itself is
                  the switch - lit when set, a faint outline when not. */}
              <button
                type="button"
                className={`badge ${data.is_all_star ? 'all-star' : 'all-star-off'}`}
                onClick={toggleAllStar}
                disabled={allStarBusy}
                title={data.is_all_star
                  ? 'All-star: one of our prized places. Click to clear. A label only - it does not change how often the place is visited.'
                  : 'Mark as an all-star: one of our prized places. A label only - it does not change how often the place is visited.'}
              >
                {data.is_all_star ? '⭐ All-star' : '☆ All-star'}
              </button>
              <span className="badge" style={{ background: 'var(--teal-tint-2)', color: 'var(--teal-dark)' }}>
                {data.referral_metrics.lifetime_referrals} referral{data.referral_metrics.lifetime_referrals === 1 ? '' : 's'}
              </span>
            </div>
          </div>
          <button className="close" title="Close" onClick={requestClose}>×</button>
        </div>
        <div className="modal-body">
          {loadError && <div className="error-banner">{loadError}</div>}
          {/* Contact Info, Details, and Relationship in one row - Details
              (just standing notes) is the simplest of the three, so it's
              what keeps this row short; People (busier - a scrollable list
              plus header actions) moved down to pair with Capacity instead.
              Contact Info/Relationship stay pinned to a fixed width (wide
              enough that Relationship's status+trend never wraps). No fixed
              height here (unlike the two rows below) - this row's content is
              always short and bounded (address, one notes field, a status
              line), so it can just size to whatever it actually needs. */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'stretch' }}>
            <div className="card" style={{ flex: '1 1 250px', display: 'flex', flexDirection: 'column' }}>
              <div className="card-head"><h2>Contact Info</h2></div>
              <div className="card-body stack" style={{ flex: 1, justifyContent: 'center' }}>
                <div className="tiny">
                  {data.address && <div>{data.address}</div>}
                  <div>{data.city}, {data.state} {data.zip} · <strong>{data.region}</strong></div>
                  {/* Phone itself is the tap/click target (tel: - the field
                      rep is usually looking this up mid-drive) rather than a
                      separate "Call" button next to inert text. */}
                  {data.phone && (
                    <div>
                      <a href={`tel:${data.phone}`} className="link-button" title={`Call ${data.phone}`}>{data.phone}</a>
                    </div>
                  )}
                </div>
                {/* navigateUrl() builds a Google Maps directions link from
                    address/city/state/zip - the single biggest field-usability
                    gap flagged in review: this card used to have a Navigate
                    button (removed by accident in a modal-redesign pass, see
                    git blame on this file), and a rep pulling up a place while
                    already on the road has no other way to get directions from
                    here. Real <a> (not a Button+window.open) so a long-press/
                    right-click "open in new tab" still works, and
                    rel="noopener noreferrer" since it's an external site. */}
                <div className="tag-list">
                  <a
                    className="btn secondary small"
                    href={navigateUrl(data)}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Open directions to this address in Google Maps"
                  >
                    Navigate ↗
                  </a>
                </div>
              </div>
            </div>

            {/* Durable notes about the organization itself - not tied to any one
                visit or person (e.g. "front desk is picky about walk-ins").
                flex-basis 250px (not the bare `flex: 1`/basis-0% this used to
                be) so it actually participates in the row's flex-wrap: wrap -
                a basis-0% item's hypothetical size is 0, so the browser never
                considers it "too big to fit" and it just gets squeezed into
                whatever sliver of space is left on the line instead of
                wrapping, however little room remains. */}
            <div className="card" style={{ flex: '1 1 250px', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
              <div className="card-head">
                <h2>Details</h2>
                <div className="tag-list" style={{ flex: 'unset' }}>
                  {!data.notes && !editingNotes && (
                    <Button
                      variant="secondary"
                      size="small"
                      title="Add a standing note about this place"
                      onClick={() => { setNotesDraft(''); setEditingNotes(true); }}
                    >
                      Add notes
                    </Button>
                  )}
                </div>
              </div>
              <div className="card-body stack" style={{ flex: 1, minHeight: 0 }}>
                {/* Snooze/do-not-visit status + controls moved to the Upcoming
                    Visits card below (2026-08-10) - that's where a rep is
                    already looking to answer "why hasn't this place come up in
                    routing?", and where the do-not-visit action now lives too.
                    Skipped visits used to get their own rollup line here too;
                    they now show as their own rows in Visit History below,
                    tagged "Skipped", instead of a bare count. */}
                {editingNotes ? (
                  <div className="stack" style={{ flex: 1, minHeight: 0 }}>
                    {/* flex: 1 - fills whatever height the Details card
                        already has (set by its taller Contact Info/
                        Relationship siblings) instead of sizing to `rows`,
                        so the field is as big as it can be without the card
                        itself growing any taller than it already is. */}
                    <textarea
                      rows={1}
                      style={{ flex: 1, minHeight: 0 }}
                      value={notesDraft}
                      onChange={(e) => setNotesDraft(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveNotes(); } }}
                      autoFocus
                    />
                    <div className="tag-list" style={{ justifyContent: 'space-between' }}>
                      {data.notes ? (
                        <Button variant="danger" size="small" title="Delete this note - can't be undone" onClick={removeNotes} disabled={removingNotes || savingNotes}>
                          {removingNotes ? 'Deleting…' : 'Delete'}
                        </Button>
                      ) : <span />}
                      <div className="tag-list">
                        <Button variant="secondary" size="small" title="Discard without saving" onClick={() => setEditingNotes(false)} disabled={savingNotes || removingNotes}>
                          Cancel
                        </Button>
                        <Button size="small" title="Save this note" onClick={saveNotes} disabled={savingNotes || removingNotes}>
                          {savingNotes ? 'Saving…' : 'Save'}
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : data.notes ? (
                  <div className="tiny hover-row" style={{ padding: '5px 8px', margin: '-5px -8px', borderRadius: 6, overflowWrap: 'break-word', hyphens: 'auto', maxHeight: 80, overflowY: 'auto' }} title="Click to edit" onClick={() => { setNotesDraft(data.notes || ''); setEditingNotes(true); }}>
                    <strong>Notes:</strong> {data.notes}
                  </div>
                ) : (
                  // Plain small muted line, not the full illustrated EmptyState
                  // (too tall for this compact card, especially now that the
                  // pre-qualification line above already fills the "nothing
                  // set yet" role for this card).
                  <div className="tiny muted">No standing notes about this place yet.</div>
                )}
              </div>
            </div>

            <div className="card" style={{ flex: '1 1 250px' }}>
              <div className="card-head"><h2>Relationship</h2></div>
              <div className="card-body stack">
                <PlaceRelationship
                  relationship={data.relationship}
                  onSave={saveRelationshipOverride}
                  saving={savingRelationship}
                />
              </div>
            </div>
          </div>

          {/* People + Capacity on the next line - both are the denser,
              scrollable cards, same fixed-height/scroll pattern as
              PersonDetail's Details/Referrals row. */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'stretch' }}>
            {/* People here: names, click one to open their full detail
                (PersonDetail) - each person's own referral metrics show in
                their row (the per-person breakdown); the place-level roll-up
                lives up top next to the category/capacity badges, and again below
                as a one-line summary since it's important place-level info. */}
            {/* flex-basis 100% when expanded, so this card claims the whole
                line and Capacity wraps below it rather than staying squeezed
                alongside - the point of expanding is the extra WIDTH (two
                columns of names) as much as the extra height. */}
            <div
              className={`card${peopleExpanded ? '' : ' detail-card-240'}`}
              style={{ flex: peopleExpanded ? '1 1 100%' : '1 1 250px', minWidth: 0, display: 'flex', flexDirection: 'column' }}
            >
              <div className="card-head">
                <h2>People ({data.people.length})</h2>
                <div className="tag-list" style={{ flex: 'unset' }}>
                  <Button variant="secondary" size="small" title="Link an existing person on file to this place" onClick={() => { setEditingNotes(false); setAssigningPerson(true); }}>Assign person</Button>
                  <Button variant="secondary" size="small" title="Create a brand-new person here" onClick={() => { setEditingNotes(false); setEditingPerson(null); }}>New person</Button>
                  <Button size="small" title="Record a referral from someone at this place" onClick={() => { setEditingNotes(false); setLoggingReferral(true); }}>Log a referral</Button>
                </div>
              </div>
              <div
                ref={peopleBodyRef}
                className="card-body stack"
                style={{ flex: 1, minHeight: 0, overflowY: peopleExpanded ? 'visible' : 'auto' }}
              >
                <div className="tiny muted">
                  Last referral: {data.referral_metrics.last_referral_date ? formatDate(data.referral_metrics.last_referral_date) : 'none yet'} · {data.referral_metrics.referrals_last_90_days} in the last 90 days
                </div>
                {/* Payer mix over the trailing year - the same window and the
                    same attribution the cadence bump reads, so what is shown
                    here is what the planner acted on. */}
                <PayerMix mix={data.payer_mix} />
                {data.people.length === 0 ? (
                  <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <EmptyState message="No one on file here yet." compact />
                  </div>
                ) : (
                  <ul className={`list${peopleExpanded ? ' place-people-columns' : ''}`}>
                    {data.people.map((p) => (
                      <li
                        key={p.id}
                        className="stop hover-row"
                        style={{ justifyContent: 'space-between', alignItems: 'center' }}
                        onClick={() => { setEditingNotes(false); setSelectedPersonId(p.id); }}
                      >
                        <div className="main">
                          <div className="name">{p.name}</div>
                          {p.title && <div className="meta">{p.title}</div>}
                        </div>
                        <div className="tag-list" style={{ flex: 'unset' }}>
                          <span className="tiny muted">
                            {p.referral_metrics.lifetime_referrals} referral{p.referral_metrics.lifetime_referrals === 1 ? '' : 's'}
                            {p.referral_metrics.last_referral_date ? ` · last ${formatDate(p.referral_metrics.last_referral_date)}` : ''}
                          </span>
                          <Button
                            variant="ghost"
                            size="small"
                            title="Unassign person - they stay on file, just no longer linked to this place"
                            disabled={removingPersonId === p.id}
                            onClick={(e) => { e.stopPropagation(); removePerson(p); }}
                          >
                            ✕
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {/* Sits outside the scrolling body, so it stays pinned to the
                  bottom of the card instead of scrolling away with the names -
                  and so measuring the body above never sees it. Rendered when
                  the list overflows OR when already expanded, since expanding
                  removes the overflow that justified the button. */}
              {(peopleExpanded || peopleOverflows) && (
                <div className="place-people-toggle">
                  <Button
                    variant="secondary"
                    size="small"
                    title={peopleExpanded ? 'Shrink this card back to its usual size' : 'Show everyone on file here at once, without scrolling'}
                    onClick={() => setPeopleExpanded((v) => !v)}
                  >
                    {peopleExpanded ? 'Show fewer' : `Show all ${data.people.length} people`}
                  </Button>
                </div>
              )}
            </div>

            {/* Capacity (capacity-computation-spec.md) - the OTHER cadence
                axis, has more to explain than Relationship's short version
                (resolution source, staleness, override, observation
                history) - see CapacityDetail.jsx. */}
            <div className="card detail-card-240" style={{ flex: '1 1 250px', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
              <div className="card-head">
                <h2>Capacity</h2>
                <div className="tag-list" style={{ flex: 'unset' }}>
                  {!addingCapacityObservation && !capacityOverrideEditing && (
                    <Button
                      variant="secondary"
                      size="small"
                      title={data.capacity?.declared ? 'Record a fresh pre-qualification answer' : "Record this place's pre-qualification answer"}
                      onClick={() => setAddingCapacityObservation(true)}
                    >
                      {data.capacity?.declared ? 'Update pre-qualification' : 'Add pre-qualification'}
                    </Button>
                  )}
                </div>
              </div>
              <div className="card-body stack" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
                <PlaceCapacity
                  place={data}
                  capacity={data.capacity}
                  observations={data.capacity_observations}
                  onSaveOverride={saveCapacityOverride}
                  savingOverride={savingCapacityOverride}
                  onAddObservation={addCapacityObservation}
                  savingObservation={savingCapacityObservation}
                  addingObservation={addingCapacityObservation}
                  setAddingObservation={setAddingCapacityObservation}
                  onEditingOverrideChange={setCapacityOverrideEditing}
                  onDeleteObservation={deleteCapacityObservation}
                  deletingObservationId={deletingObservationId}
                />
              </div>
            </div>
          </div>

          {/* Upcoming Visits + Visit History on the last line, same
              fixed-height/scroll pattern as the row above. */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'stretch' }}>
          {/* Still-open route-planner-committed visits, soonest first. View
              only for now - editing a planned visit will come later, through
              the same Route Planner/schedule-drafts flow a route's own days
              already use, not this card. */}
          <div className="card detail-card-268" style={{ flex: '1 1 250px', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <div className="card-head">
              <h2>Upcoming Visits</h2>
              <div className="tag-list" style={{ flex: 'unset' }}>
                {!doNotVisitActive && (
                  <Button
                    variant="danger"
                    size="small"
                    title="Stop proposing this place in the route planner"
                    onClick={() => setMarkingDoNotVisit(true)}
                  >
                    Do not visit
                  </Button>
                )}
              </div>
            </div>
            <div className="card-body stack" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
              {/* The only visible answer to "why hasn't this place come up in
                  routing?" - both flags act on the whole place, not any one
                  visit, so they live here rather than inside a specific
                  upcoming visit's own popup. Both are deliberate rep choices
                  rather than problems, so neither gets a warning BANNER - just
                  a line of text and a small secondary action.
                  Snooze stays plain and do-not-visit is mauve, though: a
                  snooze always names the date it lifts itself on, where
                  do-not-visit defaults to indefinite and only ever lapses if
                  someone gave it an until-date. It's the stronger veto, and
                  mauve is this palette's "pay attention" colour (styles.css:
                  --danger is literally var(--mauve)), so it's the one worth
                  catching an eye on the way past. */}
              {/* Focus list (focus-lists-spec.md §7) - first, because it
                  decides whose route this place is on at all. Same shape as
                  the snooze/do-not-visit lines below: a line of text and a
                  small action, no banner. */}
              <div className="tag-list" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <div className="tiny">
                  {!focus ? (
                    'In the shared pool'
                  ) : (
                    <>
                      On {possessive(focus.user_name)} focus list ·{' '}
                      {focusIsMine ? (
                        <InlineDropdown
                          value={focusCadence.labelFor(focus.cadence_days ?? focus.default_cadence_days)}
                          options={focusCadence.options}
                          disabled={focusBusy}
                          title="How often this place should be visited while it is on your list"
                          onChange={(label) => setFocusCadence(label, focusCadence)}
                        />
                      ) : (
                        FOCUS_CADENCE_LABELS[focus.cadence_days ?? focus.default_cadence_days]
                      )}
                    </>
                  )}
                </div>
                <span className="tag-list" style={{ flex: 'unset' }}>
                  {!focus && (
                    <Button variant="secondary" size="small" onClick={addToMyFocusList} disabled={focusBusy} title="Put this place on your focus list - it comes first on your route once due">
                      Add to My Focus List
                    </Button>
                  )}
                  {focus && (
                    <>
                      <Button variant="secondary" size="small" onClick={removeFromFocusList} disabled={focusBusy} title="Take this place off the list - it goes back to the shared pool">
                        Remove from List
                      </Button>
                      <span className="tiny">
                        <InlineDropdown
                          value=""
                          placeholder="Move to…"
                          options={users.filter((u) => u.id !== focus.user_id).map((u) => u.name)}
                          disabled={focusBusy}
                          title="Move this place to another rep's focus list"
                          onChange={moveFocusTo}
                        />
                      </span>
                    </>
                  )}
                </span>
              </div>
              {focus && data.capacity?.qualified === false && (
                <div className="focus-flag">
                  Said they don't refer ·{' '}
                  <button type="button" onClick={removeFromFocusList} disabled={focusBusy} title="Take this place off the list">remove?</button>
                </div>
              )}
              {isSnoozeActive(data) && (
                <div className="tag-list" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <div className="tiny">Snoozed - out of routing until {formatDate(data.snooze_until)}.</div>
                  <Button variant="secondary" size="small" onClick={liftSnooze} disabled={liftingSnooze} title="Make this place eligible for routing again now">
                    {liftingSnooze ? 'Lifting…' : 'Lift snooze'}
                  </Button>
                </div>
              )}
              {doNotVisitActive && (
                <div className="tag-list" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <div className="tiny" style={{ color: 'var(--mauve)' }}>
                    Do not visit - {data.do_not_visit_until ? `until ${formatDate(data.do_not_visit_until)}` : 'indefinitely'}.
                  </div>
                  <span className="tag-list" style={{ flex: 'unset' }}>
                    <Button variant="secondary" size="small" onClick={() => setMarkingDoNotVisit(true)} title="Change the until-date" disabled={liftingDoNotVisit}>
                      Change
                    </Button>
                    <Button variant="secondary" size="small" onClick={liftDoNotVisit} disabled={liftingDoNotVisit} title="Make this place eligible for routing again now">
                      {liftingDoNotVisit ? 'Lifting…' : 'Lift'}
                    </Button>
                  </span>
                </div>
              )}
              {/* Dated promises to return - replaces the old bare
                  visits.next_visit_date line below the Visit History card
                  (see PlaceCommitments.jsx / services/placeCommitments.js).
                  Lives here, not down in Visit History, because a
                  commitment constrains the PLANNER going forward - the same
                  reason snooze/do-not-visit live in this card.

                  The divider above it used to appear only when a snooze or
                  do-not-visit line sat above it (keyed to EITHER flag, Bede
                  2026-08-25, since the two lines are visual siblings). Since
                  focus lists (2026-12-10) the focus line is always above it,
                  so the divider always shows - same rule, now always met. */}
              <div style={DIVIDER_ABOVE}>
                <PlaceCommitments
                  commitments={data.commitments}
                  canAdd={!doNotVisitActive}
                  onAddClick={() => setAddingCommitment(true)}
                  onSelect={setViewingCommitment}
                  onDelete={deleteCommitment}
                  deletingId={deletingCommitmentId}
                />
              </div>

              {/* Labeled to match Commitments' own caption above, plus a full
                  divider (not just the list rows' own thin top-borders) -
                  the two lists used to run together with no boundary between
                  them (both are bold-date rows separated by the same thin
                  top-border), so a plain glance couldn't tell a commitment
                  row from a visit row. DIVIDER_ABOVE is that rule, shared
                  with the one Commitments takes when it follows a
                  do-not-visit line. */}
              <div className="stack" style={{ gap: 6, ...DIVIDER_ABOVE }}>
                <div className="tag-list" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <div className="tiny muted" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.02em' }}>
                    Visits{data.upcoming_visits.length > 0 ? ` (${data.upcoming_visits.length})` : ''}
                  </div>
                  {/* Manual Visit Planning (spec §3) - "I'm going to Tabitha
                      on Thursday," said directly, no route-planner draft
                      involved. Opens PlanVisitModal. Lives on this label row
                      rather than the card-head now, same "Add…" placement
                      Commitments' own label row above uses.

                      Gone entirely under an active do-not-visit, exactly as
                      Commitments' own add button is (canAdd above). Note the
                      server does NOT refuse this write - manualVisits.js's
                      doNotVisitWarning only raises an overridable "Plan
                      anyway?" warning - so this is a deliberate UI veto
                      (Bede, 2026-08-28): while the flag is up, the answer is
                      no here, and the place-level "Lift" is the way to change
                      it. Both affordances come back the moment the flag is
                      lifted or its until-date passes. */}
                  {!doNotVisitActive && (
                    <Button
                      variant="secondary"
                      size="small"
                      title="Schedule a future visit directly, without the route planner"
                      onClick={() => setPlanningVisit(true)}
                    >
                      + Plan a visit
                    </Button>
                  )}
                </div>
                {data.upcoming_visits.length === 0 && <div className="tiny muted">No upcoming visits.</div>}
                {data.upcoming_visits.length > 0 && (
                  <ul className="list">
                    {data.upcoming_visits.map((v) => (
                      <li
                        key={v.id}
                        className="stack hover-row"
                        style={{ padding: '10px 0', borderTop: '1px solid var(--border)' }}
                        onClick={() => { setEditingNotes(false); setViewingUpcomingVisit(v); }}
                      >
                        <div className="tag-list" style={{ justifyContent: 'space-between' }}>
                          <div className="tag-list" style={{ flex: 'unset' }}>
                            <strong className="tiny">{formatDate(v.scheduled_date)}</strong>
                            {/* A planned stop normally has no encounters yet, so
                                this is usually just the rep's name. */}
                            {(v.user_name || v.encounters?.length) && (
                              <span className="tiny muted">
                                · {[v.user_name, encounterSummary(v.encounters)].filter(Boolean).join(' ')}
                              </span>
                            )}
                          </div>
                          <span className="tiny muted" style={{ whiteSpace: 'nowrap' }}>
                            {VISIT_TYPE_LABELS[v.visit_type] || 'Visit'}
                          </span>
                        </div>
                        {v.notes && <div className="tiny">{v.notes}</div>}
                        {v.crossRepFloorWarning && (
                          <div
                            className="tiny"
                            // alignSelf: this row (<li className="stack ...">)
                            // is display:flex;flex-direction:column, so every
                            // direct child stretches to the row's full width
                            // by the flex default (align-items: stretch)
                            // regardless of the pill's own display:inline-block
                            // - that only governs how ITS OWN content lays
                            // out, not how the flex parent sizes it. Without
                            // this the pill's background/border stretched
                            // edge to edge instead of hugging its text - same
                            // fix as UpcomingVisitDetailModal.jsx's own copy
                            // of this exact pill.
                            style={{ color: 'var(--mauve)', background: 'var(--mauve-tint-1)', padding: '2px 8px', borderRadius: 'var(--radius-sm)', display: 'inline-block', alignSelf: 'flex-start', fontWeight: 600 }}
                          >
                            {crossRepFloorWarningText(v.crossRepFloorWarning)}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>

          {/* Every visit ever resolved for this place - completed AND
              skipped, most recent first (routes/places.js). One row per
              TRIP: the server groups the encounters (see routes/visits.js),
              so a visit where three people were met is one entry here listing
              all three, not three entries. Clicking a completed row opens the
              trip, where each person can be opened on their own; a skipped
              row (tagged "Skipped" - no encounters, it never happened) opens
              ResolvedVisitDetailModal instead, same as the Calendar tab's
              skipped-visit popup, with the same "Log this visit" path to turn
              it into a completed one.

              No crossRepFloorWarning pill here (unlike the Upcoming Visits
              card above) - the warning exists to help a rep pick a different
              stop before it happens, and both completed and skipped rows are
              already resolved, so there's nothing left to act on. */}
          <div className="card detail-card-268" style={{ flex: '1 1 250px', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <div className="card-head">
              <h2>Visit History ({data.visits.length})</h2>
              <Button size="small" title="Record a visit to this place" onClick={() => { setEditingNotes(false); setLogging(true); }}>Log a visit</Button>
            </div>
            <div className="card-body" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
              {data.visits.length === 0 ? (
                <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <EmptyState message="No visits logged yet." />
                </div>
              ) : (
                <ul className="list">
                  {data.visits.map((v) => (
                    <li
                      key={v.id}
                      className="hover-row"
                      style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 0', borderTop: '1px solid var(--border)' }}
                      onClick={() => { setEditingNotes(false); if (v.status === 'skipped') setViewingResolvedVisit(v); else setViewingVisit(v); }}
                    >
                      {/* minWidth:0 so a long "with A, B and C" line wraps
                          within its own column instead of pushing the delete
                          button wider. The delete button lives as a sibling of
                          this whole stack (not nested in its first line) so it
                          centers against the full row, notes/next-visit lines
                          included, not just the date line. */}
                      <div className="stack" style={{ minWidth: 0 }}>
                        <div className="tag-list" style={{ minWidth: 0 }}>
                          <strong className="tiny">{v.scheduled_date ? formatDate(v.scheduled_date) : 'unscheduled'}</strong>
                          {/* A skipped row never has encounters (it never
                              happened) - tag it instead of leaving it looking
                              like a quiet completed visit. */}
                          {v.status === 'skipped' && <strong className="tiny">· Skipped</strong>}
                          {/* "Lisa Marks with Flibber Gibblits, New Guy and a
                              staff member" - who visited, then everyone they met. */}
                          {(v.user_name || v.encounters?.length) && (
                            <span className="tiny muted">
                              · {[v.user_name, encounterSummary(v.encounters)].filter(Boolean).join(' ')}
                            </span>
                          )}
                        </div>
                        {v.notes && <div className="tiny">{v.notes}</div>}
                        {/* commitments_made - the promise(s) this visit made
                            (Place Commitments spec §6.3), via source_visit_id;
                            replaces the old bare next_visit_date field. The
                            suppression caveat only applies to a still-
                            OUTSTANDING promise: an active place-level snooze/
                            do-not-visit suppresses this place entirely
                            (schedulingEngine.js's eligibility() does not let a
                            due commitment bypass either), so while one is
                            active, an unresolved promise sits unacted on
                            until it lifts - a promise already fulfilled/
                            rescheduled/waived has nothing left to suppress. */}
                        {v.commitments_made?.map((c) => (
                          <div key={c.id} className="tiny muted">
                            Promised next visit: {commitmentMadeText(c)}
                            {!c.discharged_at && suppressionNote(data)}
                          </div>
                        ))}
                      </div>
                      <Button
                        variant="danger"
                        size="small"
                        title="Delete this whole visit, everyone on it included"
                        disabled={removingVisitId === v.id}
                        onClick={(e) => { e.stopPropagation(); removeVisit(v); }}
                        style={{ flexShrink: 0 }}
                      >
                        ✕
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          </div>
        </div>
        <div className="modal-foot">
          <Button
            variant="danger"
            style={{ marginRight: 'auto' }}
            title="Permanently delete this place - can't be undone. People and visit history stay on file, just no longer linked to it."
            onClick={deletePlace}
            disabled={deleting}
          >
            {deleting ? 'Deleting…' : 'Delete place'}
          </Button>
          <Button variant="secondary" title="Edit this place's details" onClick={() => { setEditingNotes(false); setEditing(true); }}>Edit</Button>
        </div>
      </div>

      {editing && (
        <PlaceModal
          place={data}
          categories={categories}
          onClose={() => setEditing(false)}
          onSaved={() => { load(); onChanged?.(); }}
          onCategoriesChanged={loadCategories}
        />
      )}

      {/* Ad-hoc visit logging - not tied to today's generated route, just this place. */}
      {logging && (
        <VisitLogModal
          placeId={data.id}
          placeName={data.name}
          userId={userId}
          onClose={() => setLogging(false)}
          onSaved={() => { load(); onChanged?.(); }}
        />
      )}

      {/* Create/Edit person modal - only rendered when editingPerson isn't undefined. */}
      {editingPerson !== undefined && (
        <PersonModal
          placeId={data.id}
          placeName={data.name}
          person={editingPerson}
          onClose={() => setEditingPerson(undefined)}
          onSaved={() => { load(); onChanged?.(); }}
        />
      )}

      {/* "Assign person" - assign someone who already exists elsewhere (or is
          unassigned) to this place, instead of creating a new record. */}
      {assigningPerson && (
        <AssignPersonModal
          placeId={data.id}
          placeName={data.name}
          onClose={() => setAssigningPerson(false)}
          onAssigned={() => { load(); onChanged?.(); }}
        />
      )}

      {/* Clicking a name in "People here" opens their full detail on top of
          this one. onOpenPlace just closes it back to this same place. */}
      {selectedPersonId && (
        <PersonDetail
          personId={selectedPersonId}
          userId={userId}
          onClose={() => setSelectedPersonId(null)}
          onChanged={() => { load(); onChanged?.(); }}
          onDeleted={() => { setSelectedPersonId(null); load(); onChanged?.(); }}
          onOpenPlace={() => setSelectedPersonId(null)}
        />
      )}

      {loggingReferral && (
        <ReferralModal
          people={data.people}
          placeName={data.name}
          onClose={() => setLoggingReferral(false)}
          onSaved={() => { load(); onChanged?.(); }}
        />
      )}

      {viewingVisit && (
        <VisitDetailModal
          visit={viewingVisit}
          onClose={() => setViewingVisit(null)}
          /* Removing one person from a trip changes this list (and can delete
             the trip outright), so the history has to be reloaded even though
             nothing here initiated it. */
          onChanged={() => { load(); onChanged?.(); }}
          onEdit={(v) => {
            if (v.user_id != null && v.user_id !== userId && !window.confirm("This visit is logged under a different rep's account. Edit it anyway?")) return;
            setViewingVisit(null);
            setEditingVisit(v);
          }}
          onDelete={(v) => { setViewingVisit(null); removeVisit(v); }}
        />
      )}

      {viewingResolvedVisit && (
        <ResolvedVisitDetailModal
          visit={viewingResolvedVisit}
          onClose={() => setViewingResolvedVisit(null)}
          onComplete={(v) => { setViewingResolvedVisit(null); setEditingVisit(v); }}
          onDelete={(v) => { setViewingResolvedVisit(null); removeVisit(v); }}
        />
      )}

      {viewingUpcomingVisit && (
        <UpcomingVisitDetailModal
          visit={viewingUpcomingVisit}
          userId={userId}
          onClose={() => setViewingUpcomingVisit(null)}
          onComplete={(v) => {
            if (v.user_id != null && v.user_id !== userId && !window.confirm("This visit is logged under a different rep's account. Log it anyway?")) return;
            setViewingUpcomingVisit(null);
            setEditingVisit(v);
          }}
          onSnoozed={() => { setViewingUpcomingVisit(null); load(); }}
          onDelete={(v) => { setViewingUpcomingVisit(null); removeVisit(v); }}
          onEdited={() => { setViewingUpcomingVisit(null); load(); }}
        />
      )}

      {/* VisitLogModal expects `visit_id`, not `id` - map our row's `id` to
          it here so editing an existing visit PATCHes instead of creating a
          new one. */}
      {editingVisit && (
        <VisitLogModal
          visit={{ ...editingVisit, visit_id: editingVisit.id }}
          userId={userId}
          onClose={() => setEditingVisit(null)}
          onSaved={() => { load(); onChanged?.(); }}
        />
      )}

      {planningVisit && (
        <PlanVisitModal
          placeId={data.id}
          placeName={data.name}
          userId={userId}
          users={users}
          onClose={() => setPlanningVisit(false)}
          onSaved={() => { load(); onChanged?.(); }}
        />
      )}

      {markingDoNotVisit && (
        <DoNotVisitModal
          placeName={data.name}
          active={doNotVisitActive}
          until={data.do_not_visit_until}
          onSet={setDoNotVisit}
          saving={savingDoNotVisit}
          onClose={() => setMarkingDoNotVisit(false)}
        />
      )}

      {addingCommitment && (
        <AddCommitmentModal
          people={data.people}
          onAdd={addCommitment}
          saving={savingCommitment}
          onClose={() => setAddingCommitment(false)}
        />
      )}

      {viewingCommitment && (
        <CommitmentDetailModal
          commitment={viewingCommitment}
          people={data.people}
          onReschedule={rescheduleCommitment}
          rescheduling={reschedulingCommitmentSaving}
          onWaive={waiveCommitment}
          waiving={waivingCommitment}
          onClose={() => setViewingCommitment(null)}
        />
      )}
    </div>
  );
}
