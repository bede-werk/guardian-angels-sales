import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import EmptyState from './ui/EmptyState';
import Button from './ui/Button';
import InlineDropdown from './ui/InlineDropdown';
import { CategoryChip } from './ui/Chip';
import { whyLine } from '../rotation';
import { cadenceOptions, focusListMeta } from '../focus';
import FocusAddPlaceModal from './FocusAddPlaceModal';

// Dashboard card "Focus List · <Rep Name>" (focus-lists-spec.md §7). Opens on
// the viewer's own list; the rep name in the title is an InlineDropdown that
// switches to any teammate's, which is how Bede sets up the first lists and
// how anyone looks at someone else's. Every action works on whichever list is
// showing - there is no admin role (§0, §11).
//
// One row per place: name (opens PlaceDetail), ⭐ for an all-star, the
// why-line, a cadence dropdown (the Settings default marked "· default";
// picking it sends null so the place keeps following the default), and an
// inline remove. A place that told us it doesn't refer stays on the list
// and keeps being proposed (§0); it gets a mauve "Said they don't refer ·
// remove?" line until the rep decides.
//
// `reloadKey` changes whenever the dashboard reloads (a place edited in
// PlaceDetail, say), so the list re-reads with it; `onChanged` tells the
// dashboard this card changed something its other cards also show.
export default function FocusListCard({ viewerId, reloadKey, onOpenPlace, onChanged }) {
  const [users, setUsers] = useState([]);
  const [repId, setRepId] = useState(viewerId);
  const [list, setList] = useState(null);
  const [error, setError] = useState(null);
  const [busyId, setBusyId] = useState(null); // entry id with a request in flight
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    api.users.list().then(setUsers).catch(() => {});
  }, []);
  useEffect(() => { setRepId(viewerId); }, [viewerId]);

  const load = useCallback(async () => {
    if (!repId) return;
    try {
      setList(await api.focus.list(repId));
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, [repId]);

  useEffect(() => { load(); }, [load, reloadKey]);

  async function act(entryId, fn) {
    setBusyId(entryId);
    setError(null);
    try {
      await fn();
      await load();
      onChanged?.();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyId(null);
    }
  }

  const remove = (entry) => act(entry.id, () => api.focus.remove(entry.id));

  const repName = list?.user_name || users.find((u) => u.id === repId)?.name || '';
  const names = users.map((u) => u.name);
  const meta = list ? focusListMeta(list) : null;
  const cadence = list ? cadenceOptions(list.default_cadence_days) : null;

  return (
    <div className="card">
      <div className="card-head">
        <h2>
          Focus List ·{' '}
          <InlineDropdown
            value={repName}
            options={names}
            title="Show another rep's focus list"
            onChange={(name) => { const u = users.find((x) => x.name === name); if (u) setRepId(u.id); }}
          />
        </h2>
        {meta && <span className={`tiny ${meta.over ? 'focus-warn' : 'muted'}`}>{meta.text}</span>}
      </div>
      <div className="card-body">
        {error && <div className="error-banner">{error}</div>}
        {!list ? (
          <div className="loading">Loading…</div>
        ) : list.entries.length === 0 ? (
          <EmptyState compact message="No places on this list yet. Add the places you're betting on." />
        ) : (
          <ul className="list">
            {list.entries.map((e) => {
              const current = e.cadence_days ?? list.default_cadence_days;
              return (
                <li key={e.id} className="focus-row">
                  <div className="main">
                    <div className="tag-list" style={{ alignItems: 'center' }}>
                      <span
                        className="name"
                        style={{ cursor: e.place_id ? 'pointer' : 'default', fontWeight: 600 }}
                        title={e.place_id ? 'View this place' : undefined}
                        onClick={() => e.place_id && onOpenPlace?.(e.place_id)}
                      >
                        {e.place_name}
                      </span>
                      {e.place?.is_all_star && <span title="All-star: one of our prized places">⭐</span>}
                      {e.place?.category && <CategoryChip category={e.place.category} />}
                    </div>
                    {e.explain && <div className="rotation-why">{whyLine(e.explain)}</div>}
                    {e.said_no_referrals && (
                      <div className="focus-flag">
                        Said they don't refer ·{' '}
                        <button type="button" disabled={busyId === e.id} onClick={() => remove(e)} title="Take this place off the list">remove?</button>
                      </div>
                    )}
                  </div>
                  <div className="actions">
                    <span className="tiny">
                      <InlineDropdown
                        value={cadence.labelFor(current)}
                        options={cadence.options}
                        disabled={busyId === e.id}
                        title="How often this place should be visited while it is on the list"
                        onChange={(label) => {
                          const days = cadence.valueFor(label);
                          if (days == null) return;
                          // The default option means "follow the default", not
                          // "pin today's default": a later Settings change moves it.
                          act(e.id, () => api.focus.setCadence(e.id, days === list.default_cadence_days ? null : days));
                        }}
                      />
                    </span>
                    {/* UI_SPEC Kind 2, as focus-lists-spec.md §7 asks. */}
                    <button className="icon-remove" disabled={busyId === e.id} title="Take off this list (back to the shared pool)" onClick={() => remove(e)}>✕</button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <div style={{ marginTop: 10 }}>
          <Button variant="secondary" size="small" onClick={() => setAdding(true)} disabled={!list}>Add a Place</Button>
        </div>
      </div>
      {adding && (
        <FocusAddPlaceModal
          repId={repId}
          repName={repName}
          onClose={() => setAdding(false)}
          onAdded={() => { load(); onChanged?.(); }}
        />
      )}
    </div>
  );
}
