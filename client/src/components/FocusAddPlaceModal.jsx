import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import Button from './ui/Button';
import EmptyState from './ui/EmptyState';
import { AllStarChip } from './ui/Chip';
import useClosingTransition from '../hooks/useClosingTransition';
import { possessive } from '../focus';

// "Add a Place · Focus List" (focus-lists-spec.md §7) - search every place and
// put one on a rep's focus list. Built on AssignPlaceModal's pattern: the
// whole directory loads once (a few hundred rows, A-Z) and filters in the
// browser. Each row already carries `focus` from GET /api/places, so a place
// on someone else's list says so up front, and picking it asks
// "Move to <Rep>'s list?" before anything is sent with move: true. A place
// already on this list is shown but can't be picked.
//
// onAdded() runs after a successful add so the caller can reload.
export default function FocusAddPlaceModal({ repId, repName, onAdded, onClose }) {
  const { closing, requestClose } = useClosingTransition(onClose);
  const [q, setQ] = useState('');
  const [places, setPlaces] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(null); // the place row picked
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const rows = await api.places({ sort: 'name_asc' });
        if (!cancelled) setPlaces(rows);
      } catch (e) {
        if (!cancelled) setError(e.message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return places;
    return places.filter((p) =>
      [p.name, p.city, p.region, p.category].filter(Boolean).some((s) => s.toLowerCase().includes(needle))
    );
  }, [places, q]);

  const onThisList = (p) => p.focus && p.focus.user_id === repId;
  const elsewhere = selected?.focus && selected.focus.user_id !== repId ? selected.focus : null;

  async function add() {
    if (!selected) return;
    setSaving(true);
    setError(null);
    try {
      await api.focus.add({ place_id: selected.id, user_id: repId, move: elsewhere ? true : undefined });
      onAdded?.();
      requestClose();
    } catch (e) {
      // A lost race (someone else listed it a moment ago) comes back as a
      // 409 naming them - the message says whose list it went on.
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={`modal-backdrop${closing ? ' closing' : ''}`} onClick={(e) => { e.stopPropagation(); requestClose(); }}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Add a Place · Focus List</h2>
          <button className="close" title="Close" onClick={requestClose}>×</button>
        </div>
        <div className="modal-body">
          {error && <div className="error-banner">{error}</div>}
          <div className="tiny muted">Adding to {possessive(repName)} list.</div>
          <input
            placeholder="Search by name, city, or category…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            disabled={saving}
            autoFocus
          />
          {loading ? (
            <div className="loading">Loading…</div>
          ) : filtered.length === 0 ? (
            <EmptyState message={q.trim() ? 'No matching places.' : 'No places on file.'} />
          ) : (
            <ul className="list">
              {filtered.map((p) => {
                const mine = onThisList(p);
                return (
                  <li
                    key={p.id}
                    className={`stack hover-row ${selected?.id === p.id ? 'selected' : ''}`}
                    style={{ padding: '8px 0', borderTop: '1px solid var(--border)', opacity: mine ? 0.55 : 1, cursor: mine ? 'default' : 'pointer' }}
                    onClick={() => !saving && !mine && setSelected(p)}
                    title={mine ? 'Already on this list' : `Add ${p.name} to ${possessive(repName)} list`}
                  >
                    <div className="tag-list" style={{ alignItems: 'center' }}>
                      <strong>{p.name}</strong>
                      <AllStarChip isAllStar={p.is_all_star} />
                      {p.category && <span className="tiny muted">· {p.category}</span>}
                    </div>
                    <div className="tiny muted">
                      {[p.city, p.region].filter(Boolean).join(' · ')}
                      {mine && ' · Already on this list'}
                      {!mine && p.focus && <span className="focus-warn"> · On {possessive(p.focus.user_name)} list</span>}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div className="modal-foot">
          {elsewhere && (
            <span className="tiny focus-warn" style={{ marginRight: 'auto' }}>
              On {possessive(elsewhere.user_name)} list. Move to {possessive(repName)} list?
            </span>
          )}
          <Button onClick={add} disabled={!selected || saving}>
            {saving ? 'Adding…' : elsewhere ? 'Move' : 'Add'}
          </Button>
        </div>
      </div>
    </div>
  );
}
