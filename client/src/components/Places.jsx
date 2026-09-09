import React, { useEffect, useState, useCallback, useRef } from 'react';
import { api, formatDate, CAPACITY_LABELS } from '../api';
import { CapacityChip, CategoryChip, KeyAccountChip } from './ui/Chip';
import Button from './ui/Button';
import EmptyState from './ui/EmptyState';
import PlaceDetail from './PlaceDetail';
import PlaceModal from './PlaceModal';
import CategoriesModal from './CategoriesModal';
import RateCapacityModal from './RateCapacityModal';

// Searchable / filterable place directory with last-visit + contact info.
// Clicking any row opens that place's full detail (PlaceDetail.jsx).
export default function Places({ userId }) {
  const [filters, setFilters] = useState({ categories: [], allCategories: [], regions: [], capacityLevels: [], keyAccountCount: 0, keyAccountTarget: 0 }); // dropdown options, loaded once
  const [q, setQ] = useState({ search: '', category: '', capacity: '', keyAccount: '', region: '', sort: '' }); // current filter values
  const [rows, setRows] = useState([]); // the filtered place list from the API
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(null); // place id whose detail modal is open, if any
  const [adding, setAdding] = useState(false); // whether the Add Place modal is open
  const [rating, setRating] = useState(false); // the bulk capacity-rating screen
  const [managingCategories, setManagingCategories] = useState(false);
  // Bumped on every load() call; a response only gets applied if it's still
  // the most recent request when it resolves - guards against a slower
  // earlier keystroke's response overwriting a faster later one.
  const requestIdRef = useRef(0);

  // Load the filter dropdown options (distinct categories/regions, plus the
  // fixed capacity levels).
  // Re-run via `refresh` (not just on mount) whenever a place create/edit/
  // delete could have introduced or removed a region - otherwise a value
  // added while this tab stays mounted won't show up in the dropdown until
  // the tab unmounts and remounts (e.g. by navigating away and back).
  const loadFilters = useCallback(() => {
    api.filters().then(setFilters).catch(() => {});
  }, []);

  useEffect(() => {
    loadFilters();
  }, [loadFilters]);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await api.places(q);
      if (requestIdRef.current === requestId) setRows(data);
    } catch (e) {
      if (requestIdRef.current === requestId) setError(e.message);
    } finally {
      if (requestIdRef.current === requestId) setLoading(false);
    }
  }, [q]);

  // Debounce so typing in search doesn't hammer the API on every keystroke -
  // waits 200ms after the last change to `q` before actually fetching.
  useEffect(() => {
    const t = setTimeout(load, 200);
    return () => clearTimeout(t);
  }, [load]);

  // Refreshes both the row list and the filter dropdown options - used after
  // any create/edit/delete, since either can change what regions exist.
  const refresh = useCallback(() => {
    load();
    loadFilters();
  }, [load, loadFilters]);

  // Shorthand for wiring an <input>/<select> straight into the `q` filter state.
  const set = (k) => (e) => setQ((s) => ({ ...s, [k]: e.target.value }));

  // Sentinel for the key account entry in the Capacity dropdown - picking it sets
  // the separate `keyAccount` param and clears `capacity`, since the two filters
  // answer different questions and stacking them would be confusing.
  const KEY_ACCOUNT_OPTION = '__key_account__';
  const handleCapacityChange = (e) => {
    const v = e.target.value;
    setQ((s) => (v === KEY_ACCOUNT_OPTION ? { ...s, capacity: '', keyAccount: '1' } : { ...s, capacity: v, keyAccount: '' }));
  };

  // The category dropdown's last option is a sentinel that opens the manage-
  // categories modal instead of actually filtering - picking it never
  // touches q.category, so the select just reverts to showing whatever was
  // already selected once the modal closes.
  const MANAGE_CATEGORIES_OPTION = '__manage_categories__';
  const handleCategoryChange = (e) => {
    if (e.target.value === MANAGE_CATEGORIES_OPTION) { setManagingCategories(true); return; }
    setQ((s) => ({ ...s, category: e.target.value }));
  };

  // The "Last visit" column shows whichever date the active sort is actually
  // ordering by - team-wide by default, or just this rep's own visits when
  // one of the "by me" sorts is picked, so the sort order and the visible
  // column never disagree. Same logic as People.jsx's sortingByMe.
  const sortingByMe = q.sort === 'my_last_visited_desc' || q.sort === 'my_last_visited_asc';

  return (
    <div className="grid" style={{ gap: 16 }}>
      {error && <div className="error-banner">{error}</div>}

      {/* Filter bar: search box + category/capacity/region dropdowns + sort. */}
      <div className="card">
        <div className="card-body">
          <div className="row">
            <div style={{ flex: 2 }}>
              <label className="field">Search</label>
              <input placeholder="Name, address, category…" value={q.search} onChange={set('search')} />
            </div>
            <div>
              <label className="field">Category</label>
              <select value={q.category} onChange={handleCategoryChange}>
                <option value="">All</option>
                <option value={MANAGE_CATEGORIES_OPTION}>Manage categories…</option>
                <option disabled>──────────</option>
                {filters.categories.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label className="field">Capacity</label>
              {/* One dropdown for the user, two params for the server:
                  key account is orthogonal to the level (a low-capacity key account
                  is the entire point of the flag), so it can't just be a
                  fourth capacity value - but it belongs in the same "how much
                  does this place matter" control rather than a sixth filter. */}
              <select value={q.keyAccount === '1' ? KEY_ACCOUNT_OPTION : q.capacity} onChange={handleCapacityChange}>
                <option value="">All</option>
                {filters.capacityLevels.map((l) => <option key={l} value={l}>{CAPACITY_LABELS[l]}</option>)}
                <option disabled>──────────</option>
                <option value={KEY_ACCOUNT_OPTION}>★ Key accounts{filters.keyAccountCount ? ` (${filters.keyAccountCount})` : ''}</option>
                {/* Not a fourth level - it is the absence of one. Sits below
                    the separator with key accounts because both answer "how much
                    does this place matter" without being a rung on the scale.
                    This is the only way to audit what has been disqualified. */}
                <option value="not_qualified">Not qualified</option>
              </select>
            </div>
            <div>
              <label className="field">Region</label>
              <select value={q.region} onChange={set('region')}>
                <option value="">All</option>
                {filters.regions.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </div>
            <div>
              <label className="field">Sort by</label>
              <select value={q.sort} onChange={set('sort')}>
                {/* The empty value is the server's default order
                    (key accounts first, then capacity high -> low, A-Z within
                    each) - named here rather than left blank so the list's
                    resting order isn't a mystery. */}
                <option value="">Default (★, then capacity)</option>
                <option value="name_asc">Name (A-Z)</option>
                <option value="last_visited_desc">Last visited (newest first)</option>
                <option value="last_visited_asc">Last visited (oldest/never first)</option>
                <option value="my_last_visited_desc">Last visited by me (newest first)</option>
                <option value="my_last_visited_asc">Last visited by me (oldest/never first)</option>
                <option value="referrals_desc">Referrals (most first)</option>
                <option value="referrals_asc">Referrals (fewest first)</option>
                <option value="last_referral_desc">Last referral (newest first)</option>
                <option value="last_referral_asc">Last referral (oldest/never first)</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      {/* Results table. Each row is clickable and opens PlaceDetail. */}
      <div className="card">
        <div className="card-head">
          <h2>{loading ? 'Loading…' : `${rows.length} Places`}</h2>
          <div className="tag-list" style={{ flex: 'unset' }}>
            {/* Same placement rationale as People's "Rate relationships":
                an occasional, re-runnable bulk task over exactly this list,
                not somewhere anyone needs to go day to day. */}
            <Button
              variant="secondary"
              size="small"
              title="Estimate how much business each place could send, so the planner isn't guessing from the category name"
              onClick={() => setRating(true)}
            >
              Rate capacity
            </Button>
            <Button variant="secondary" size="small" title="Create a brand-new place" onClick={() => setAdding(true)}>+ Add place</Button>
          </div>
        </div>
        <div className="card-body table-scroll" style={{ padding: 0 }}>
          <table>
            <thead>
              <tr>
                <th>Organization</th>
                <th aria-label="Key account" />
                <th>Category</th>
                <th>Capacity</th>
                <th>Region</th>
                <th>Referrals</th>
                <th>{sortingByMe ? 'Last visit (you)' : 'Last visit'}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id} onClick={() => setSelected(p.id)}>
                  <td><strong>{p.name}</strong></td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}><KeyAccountChip isKeyAccount={p.is_key_account} /></td>
                  <td><CategoryChip category={p.category} /></td>
                  {/* capacity_qualified is the COMPUTED answer (declared +
                      seed + measured), not the raw refers_to_homecare seed
                      column - a place disqualified through a real pre-qual
                      conversation (capacity_observations) carries a null
                      seed and would not show here on the raw column alone. */}
                  <td><CapacityChip level={p.capacity_level} notQualified={p.capacity_qualified === false} /></td>
                  <td className="muted tiny">{p.region}</td>
                  <td className="tiny">
                    {p.referral_metrics.lifetime_referrals > 0 ? (
                      <>
                        <strong style={{ color: 'var(--teal-dark)', fontSize: 16 }}>{p.referral_metrics.lifetime_referrals}</strong>
                        {' '}· last {formatDate(p.referral_metrics.last_referral_date)}
                      </>
                    ) : (
                      <span className="muted">None yet</span>
                    )}
                  </td>
                  <td className="tiny">
                    {(() => {
                      const date = sortingByMe ? p.my_last_visit_date : p.last_visit_date;
                      return date ? formatDate(date) : <span className="muted">-</span>;
                    })()}
                  </td>
                </tr>
              ))}
              {!loading && rows.length === 0 && (
                <tr><td colSpan={7}><EmptyState message="No places match those filters." /></td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {selected && (
        <PlaceDetail placeId={selected} userId={userId} onClose={() => setSelected(null)} onChanged={refresh} onDeleted={refresh} />
      )}

      {adding && (
        <PlaceModal
          categories={filters.allCategories}
          onClose={() => setAdding(false)}
          onSaved={refresh}
          onCategoriesChanged={loadFilters}
        />
      )}

      {rating && (
        <RateCapacityModal onClose={() => setRating(false)} onSaved={refresh} />
      )}

      {managingCategories && (
        <CategoriesModal onClose={() => setManagingCategories(false)} onChanged={loadFilters} />
      )}
    </div>
  );
}
