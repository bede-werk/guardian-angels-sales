// Capacity display for PlaceDetail - capacity-computation-spec.md.
//
// Deliberately more than RelationshipDetail's short version: capacity's
// resolution (declared vs. measured vs. category-seed, override, staleness)
// has more a rep actually needs explained, and an append-only observation
// history to show - nothing here is ever overwritten (see
// capacity_observations' own migration header for why), so "how has this
// grown over time" is a real, answerable question once there's more than
// one row.
//
// All state/handlers live in the parent (PlaceDetail.jsx), same convention
// RelationshipDetail.jsx's PlaceRelationship already uses - this file is
// presentational, driven by callback props.
import React, { useEffect, useState } from 'react';
import { formatDate, today, CAPACITY_LABELS } from '../api';
import Button from './ui/Button';
import { CapacityChip } from './ui/Chip';
import { possessive } from '../focus';

const LEVELS = ['high', 'medium', 'low'];

// obs.source is a raw capacity_observations.source enum value ('prequal' /
// 'manual', see that table's migration) - plain-language stand-ins so the
// history reads like the rest of this app's copy rather than a database
// value. Falls back to the raw value itself for anything not yet mapped.
const OBSERVATION_SOURCE_LABELS = { prequal: 'asked on a visit', manual: 'entered by hand' };

// 'YYYY-MM-DD' -> "3 days ago" / "6 months ago" / "1 year ago" - coarse on
// purpose, this is a "does this feel current" read, not a precise clock.
// PRE-EXISTING BUG, fixed 2026-09-02: this used to diff `dateStr` (a
// calendar date, midnight UTC) against `Date.now()` (a live timestamp), so
// anything observed TODAY read "1 day ago" the moment more than 12 hours
// had elapsed since UTC midnight - which is any afternoon in US Central,
// i.e. nearly all business hours. Surfaced by the new "they don't refer"
// summary line (capacitySummary below), which calls this immediately after
// an observation is recorded and made the wrong answer impossible to miss.
// Fixed the same way schedulingEngine.js/conflictDetection.js's own
// daysSince() does it: diff two calendar dates (both at UTC midnight), not
// a calendar date against a precise instant. Also fixes the pre-existing
// "Last confirmed N months ago" staleness line below, which had the same bug.
function relativeAge(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const then = Date.UTC(y, m - 1, d);
  const [ty, tm, td] = today().split('-').map(Number);
  const now = Date.UTC(ty, tm - 1, td);
  const days = Math.max(0, Math.round((now - then) / 86400000));
  if (days === 0) return 'today';
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;
  if (days < 365) {
    const months = Math.round(days / 30.44);
    return `${months} month${months === 1 ? '' : 's'} ago`;
  }
  const years = Math.round(days / 365.25);
  return `${years} year${years === 1 ? '' : 's'} ago`;
}

// The one-line explanation of WHERE the effective number came from - the
// spec's own worked example ("They reported 4/month; we've received
// 9/month. Using 9.") is the 'measured' case; the other sources each get
// their own equally plain-language line.
function sourceExplanation(capacity) {
  const { levelSource, declared, measuredFloor, effectiveMonthly } = capacity;
  if (levelSource === 'measured') {
    return declared
      ? `They reported ${declared.value}/month; we've received ${measuredFloor}/month. Using ${effectiveMonthly}.`
      : `We've received ${measuredFloor}/month - never directly asked. Using ${effectiveMonthly}.`;
  }
  if (levelSource === 'declared') {
    return 'Reported at pre-qual.'; // the count itself already shows on the chip line (~N/month)
  }
  // Rated on the capacity screen but never pre-qualified. levelSource is
  // 'human_seed', NOT 'category_seed' - the number is the rep's own rating,
  // and the category is never consulted once a seed exists (see capacity.js's
  // computeCapacityPure: the seed short-circuits categorySeedLevel). Without
  // this branch it fell through to the 'estimated from category' line below,
  // which was a plain misattribution.
  if (levelSource === 'human_seed') {
    return 'Never pre-qualified - estimated from your capacity rating.';
  }
  if (levelSource === 'category_seed') {
    return 'Never pre-qualified - estimated from category.';
  }
  return null; // 'override' - the override subtext below covers this instead
}

// The single muted line under the chip - same "one plain-language line, no
// more" shape as RelationshipDetail.jsx's placeSummary, so the two cards
// read the same way at a glance. Folds staleness and the override reason
// into that one line rather than stacking extra lines underneath it (the
// old layout could show "Never pre-qualified - estimated from category."
// AND a separate "Never pre-qualified." line for the same place - this
// replaces both with one sentence per case).
//
// `focus` is the place's focus-list entry, if any (focus-lists-spec.md §3.3):
// a focus place that said it doesn't refer stays in the route planner,
// because the rep chose it, so "out of the route planner" would be false.
function capacitySummary(capacity, focus = null) {
  const { confidence, declared, isOverridden, override, qualified } = capacity;
  // Qualification leads, because it is a bigger fact than the rate: a
  // disqualified place is out of the route planner entirely, and explaining
  // where its ~0/month came from would bury that under an irrelevance.
  if (qualified === false) {
    const asked = declared && declared.refersToHomecare === false && confidence === 'fresh';
    if (focus) {
      const said = asked ? 'They told us they don\'t refer to homecare' : 'Rated as never referring to homecare';
      return `${said}, but it is on ${possessive(focus.user_name)} focus list, so the route planner still proposes it. Remove it from the list to take it out.`;
    }
    return asked
      ? `They told us they don't refer to homecare${declared.observedAt ? ` (${relativeAge(declared.observedAt)})` : ''}. We'll ask again a year on.`
      : "Rated as never referring to homecare - out of the route planner. Re-rate this place to put it back in.";
  }
  if (isOverridden) return `Manually set${override.reason ? ` - ${override.reason}` : ''}`;
  const base = sourceExplanation(capacity) || 'Never pre-qualified - estimated from category.';
  if (confidence === 'stale' && declared) {
    return `${base} Last confirmed ${relativeAge(declared.observedAt)} - worth asking again.`;
  }
  return base;
}

function ObservationRow({ obs, onDelete, deleting }) {
  return (
    <div className="observation-row tiny" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
      <span>
        <strong>{obs.refers_to_homecare === false ? "Doesn't refer to homecare" : `${obs.monthly_referrals}/month`}</strong> · {formatDate(obs.observed_at)}
        {obs.person_name ? ` · ${obs.person_name}` : ''}
      </span>
      <span className="tag-list" style={{ flex: 'unset', alignItems: 'center' }}>
        <span className="muted">{OBSERVATION_SOURCE_LABELS[obs.source] || obs.source}</span>
        <button
          type="button"
          className="icon-remove"
          title="Delete this observation from history"
          onClick={() => onDelete(obs.id)}
          disabled={deleting}
        >
          ✕
        </button>
      </span>
    </div>
  );
}

export function PlaceCapacity({
  place,
  capacity,
  observations,
  onSaveOverride,
  savingOverride,
  onAddObservation,
  savingObservation,
  addingObservation,
  setAddingObservation,
  onEditingOverrideChange,
  onDeleteObservation,
  deletingObservationId,
}) {
  const [editingOverride, setEditingOverride] = useState(false);
  const [overrideDraft, setOverrideDraft] = useState('');
  const [overrideReasonDraft, setOverrideReasonDraft] = useState('');
  const [observationDraft, setObservationDraft] = useState('');

  // The trigger button now lives in PlaceDetail.jsx's card-head, so this
  // component only ever sees addingObservation flip to true - reset the
  // draft on that transition the same way the old inline trigger's onClick
  // used to.
  useEffect(() => {
    if (addingObservation) setObservationDraft('');
  }, [addingObservation]);

  // editingOverride itself stays local (still triggered by clicking the chip,
  // not a header button) - this just lets the header know to hide the
  // pre-qualification trigger while it's open, so that button never sits
  // there looking clickable with nowhere to show its form.
  useEffect(() => {
    onEditingOverrideChange?.(editingOverride);
  }, [editingOverride]);

  if (!capacity) return null;
  const { level, computedLevel, isOverridden, override, effectiveMonthly } = capacity;

  function startOverrideEdit() {
    setOverrideDraft(override?.level || computedLevel || '');
    setOverrideReasonDraft(override?.reason || '');
    setEditingOverride(true);
  }

  async function commitOverride(level) {
    const ok = await onSaveOverride(level, level ? overrideReasonDraft : null);
    if (ok !== false) setEditingOverride(false);
  }

  // `refersToHomecare === false` is the "they don't refer to homecare" answer,
  // which needs no number - hence the separate button beside Save rather than
  // a value typed into the same box. Without this, the only ways to record a
  // disqualifying answer would be to log a whole visit or to use the rating
  // screen's `Never`, and the latter is a SEED: permanent, with no annual
  // re-ask. A phone call that settles the question deserves the real,
  // self-expiring observation.
  async function commitObservation(refersToHomecare = null) {
    const ok = await onAddObservation(observationDraft, refersToHomecare);
    if (ok !== false) {
      setAddingObservation(false);
      setObservationDraft('');
    }
  }

  // Server sends newest-first (see routes/places.js) for a stable API
  // contract; this card is the one place that wants the opposite - a
  // chat-log reading order, oldest at the top, so a fresh entry lands at
  // the bottom next to the rest of the card's content instead of shoving
  // everything else down.
  const observationsOldestFirst = observations ? [...observations].reverse() : observations;

  return (
    <div className="stack" style={{ flex: 1, minHeight: 0 }}>
      <div className="tag-list" style={{ alignItems: 'center' }}>
        <span className="tiny muted">Capacity:</span>
        {editingOverride ? null : (
          <div
            className="hover-row editable-chip"
            title="Click to override the computed capacity level"
            onClick={startOverrideEdit}
            tabIndex={0}
            role="button"
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); startOverrideEdit(); } }}
            style={{ width: 'fit-content' }}
          >
            <CapacityChip level={level} overridden={isOverridden} notQualified={capacity.qualified === false} />
          </div>
        )}
        {effectiveMonthly != null && !editingOverride && <span className="tiny muted">~{effectiveMonthly}/month</span>}
      </div>

      {editingOverride ? (
        <div className="stack">
          <div className="tag-list" style={{ alignItems: 'center' }}>
            <select value={overrideDraft} style={{ width: 120 }} onChange={(e) => setOverrideDraft(e.target.value)} autoFocus>
              {LEVELS.map((l) => (
                <option key={l} value={l}>{CAPACITY_LABELS[l]}</option>
              ))}
            </select>
            <input
              type="text"
              placeholder="Why override? (optional)"
              style={{ flex: 1, minWidth: 140 }}
              value={overrideReasonDraft}
              onChange={(e) => setOverrideReasonDraft(e.target.value)}
            />
          </div>
          <div className="tag-list">
            <Button size="small" title="Override the computed capacity level" onClick={() => commitOverride(overrideDraft)} disabled={savingOverride || !overrideDraft}>
              {savingOverride ? 'Saving…' : 'Save'}
            </Button>
            <Button variant="secondary" size="small" title="Discard without saving" onClick={() => setEditingOverride(false)} disabled={savingOverride}>
              Cancel
            </Button>
            {isOverridden && (
              <Button variant="danger" size="small" title="Remove the manual override and go back to the computed level" onClick={() => commitOverride(null)} disabled={savingOverride}>
                Use computed
              </Button>
            )}
          </div>
          <div className="tiny muted">Computed: {CAPACITY_LABELS[computedLevel]}</div>
        </div>
      ) : (
        <div className="tiny muted">{capacitySummary(capacity, place?.focus)}</div>
      )}

      {!editingOverride && addingObservation && (
        <div className="tag-list" style={{ alignItems: 'center' }}>
          <input
            type="number"
            min="0"
            step="1"
            placeholder="Referrals/month"
            style={{ width: 120 }}
            value={observationDraft}
            onChange={(e) => setObservationDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitObservation(); } }}
            autoFocus
          />
          <Button size="small" title="Record this pre-qualification answer" onClick={() => commitObservation()} disabled={savingObservation || observationDraft === ''}>
            {savingObservation ? 'Saving…' : 'Save'}
          </Button>
          <Button
            size="small"
            variant="secondary"
            title="They don't refer to homecare at all. Takes this place out of the route planner; you can still plan a visit by hand, and we'll ask again in a year."
            onClick={() => commitObservation(false)}
            disabled={savingObservation}
          >
            Doesn&rsquo;t refer
          </Button>
          <Button variant="secondary" size="small" title="Discard without saving" onClick={() => setAddingObservation(false)} disabled={savingObservation}>
            Cancel
          </Button>
        </div>
      )}

      {/* THE ZERO-CAPACITY DO-NOT-VISIT SUGGESTION WAS REMOVED 2026-09-02.
          It fired on `effectiveMonthly === 0` and offered to mark the place
          do-not-visit. That was defensible when 0 was the bottom of a 0-15
          scale and meant "reports no winnable referrals" - but under the
          retuned scale (config/scheduling.js) 0 is the LOW tier: "refers, but
          less than once a month," which is the elder law firm sending four
          cases a year. Those are precisely the places the narrowing strategy
          means to keep, so the prompt had inverted into an offer to delete
          the long tail one place at a time.
          The question it was reaching for - "does this place refer at all?" -
          is now asked directly at pre-qualification and answered by
          places.refers_to_homecare, which excludes from the generator only,
          is reversible, and re-asks itself after a year. Nothing here needs
          to guess it from a number any more. */}

      {observationsOldestFirst && observationsOldestFirst.length > 0 && (
        <div className="stack" style={{ gap: 4, marginTop: 'auto', paddingTop: 8 }}>
          <div className="tiny muted" style={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.02em' }}>History</div>
          {observationsOldestFirst.map((obs) => (
            <ObservationRow key={obs.id} obs={obs} onDelete={onDeleteObservation} deleting={deletingObservationId === obs.id} />
          ))}
        </div>
      )}
    </div>
  );
}
