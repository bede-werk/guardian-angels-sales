// Thin fetch wrapper around the backend API. All calls go through the Vite proxy
// (/api -> localhost:4000 in dev; same-origin in production).
// Every component in the app imports `api` from here rather than calling
// fetch() directly, so auth headers/error handling stay in one place.
const BASE = '/api';
const TOKEN_KEY = 'ga_auth_token'; // localStorage key the session token is saved under

// Read/write/clear the saved login token. Login.jsx calls setToken() on
// success; App.jsx calls getToken() on load to check if there's a saved
// session; logout (and a 401 response, see below) calls clearToken().
export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (token) => localStorage.setItem(TOKEN_KEY, token);
export const clearToken = () => localStorage.removeItem(TOKEN_KEY);

// The one function that actually calls fetch(). Every method in `api` below
// is a small wrapper around this. Automatically attaches the saved auth
// token (if any) and turns a JSON `body` option into a real request body.
async function request(path, options = {}) {
  const token = getToken();
  const res = await fetch(BASE + path, {
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (!res.ok) {
    // Try to pull the backend's { error: "..." } message out of the response;
    // fall back to the plain HTTP status text if the body isn't JSON.
    let msg = res.statusText;
    let code;
    let conflicts;
    try {
      const j = await res.json();
      msg = j.error || msg;
      code = j.code;
      // Structured, named/dated collision detail (see
      // server/src/services/conflictDetection.js's Conflict shape) - carried
      // by addStop/POST-visits 409s so a caller can render every applicable
      // notice instead of just the one summary string in `error`.
      conflicts = j.conflicts;
    } catch (_) {
      /* ignore */
    }
    if (res.status === 401) {
      // The token is missing/invalid/expired - clear it and tell App.jsx to
      // drop back to the login screen (it listens for this event).
      clearToken();
      window.dispatchEvent(new Event('ga:unauthorized'));
    }
    const err = new Error(msg);
    if (code) err.code = code;
    if (conflicts) err.conflicts = conflicts;
    throw err;
  }
  if (res.status === 204) return null; // no body (e.g. a successful DELETE)
  return res.json();
}

// Every function below is grouped by the backend route file it talks to
// (see server/src/routes/*.js) and just builds the URL/body for `request()`.
export const api = {
  // Places - server/src/routes/places.js
  places: (params = {}) => {
    // Turns { search: 'foo', capacity: 'high' } into
    // "?search=foo&capacity=high", dropping any empty/undefined filter so it
    // doesn't get sent at all.
    const q = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== '' && v != null)
    ).toString();
    return request(`/places${q ? `?${q}` : ''}`);
  },
  place: (id) => request(`/places/${id}`),
  filters: () => request('/places/meta/filters'), // distinct categories/regions for the filter dropdowns
  checkAddress: (params = {}) => {
    const q = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== '' && v != null)
    ).toString();
    return request(`/places/check-address${q ? `?${q}` : ''}`);
  },
  checkDuplicatePlace: (params = {}) => {
    const q = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== '' && v != null)
    ).toString();
    return request(`/places/check-duplicate${q ? `?${q}` : ''}`);
  },
  // Bulk capacity rating (the "Rate capacity" screen). entries:
  // [{ place_id, seed?, refers_to_homecare? }] - a null seed clears that
  // place's rating; an omitted key leaves that field alone.
  rateCapacity: (entries) => request('/places/rate-capacity', { method: 'POST', body: entries }),
  createPlace: (body) => request('/places', { method: 'POST', body }),
  updatePlace: (id, body) => request(`/places/${id}`, { method: 'PATCH', body }),
  deletePlace: (id) => request(`/places/${id}`, { method: 'DELETE' }),
  // Appends a new capacity_observations row (capacity-computation-spec.md
  // §5/§11) - never overwrites a column. body: { monthly_referrals, note }.
  addCapacityObservation: (id, body) => request(`/places/${id}/capacity-observations`, { method: 'POST', body }),
  // Undoes a mis-entered observation. Doesn't touch exploration_eligible_since
  // even if this row stamped it - see that route's own comment.
  deleteCapacityObservation: (placeId, observationId) =>
    request(`/places/${placeId}/capacity-observations/${observationId}`, { method: 'DELETE' }),
  // Lifts an active snooze early - the visit that set it keeps its own
  // 'snoozed' record; this only clears the place-level suppression.
  unsnoozePlace: (id) => request(`/places/${id}/snooze`, { method: 'DELETE' }),
  // Place Commitments (server/src/services/placeCommitments.js) - a dated
  // promise to return, replacing visits.next_visit_date. body: {
  // promised_date, person_id?, note? }. GET /places/:id already includes
  // `commitments: { outstanding, discharged }`, so there's no separate list call.
  addCommitment: (id, body) => request(`/places/${id}/commitments`, { method: 'POST', body }),
  // Discharges the original as superseded, creates a new outstanding
  // commitment for the new date. body: { promised_date, person_id?, note? }.
  rescheduleCommitment: (placeId, commitmentId, body) =>
    request(`/places/${placeId}/commitments/${commitmentId}/reschedule`, { method: 'POST', body }),
  // Discharges as waived - the place falls back to normal cadence. body: { note? }.
  waiveCommitment: (placeId, commitmentId, body) =>
    request(`/places/${placeId}/commitments/${commitmentId}/waive`, { method: 'POST', body }),
  // Hard-deletes a discharged commitment - history cleanup only, rejected
  // server-side if the commitment is still outstanding.
  deleteCommitment: (placeId, commitmentId) =>
    request(`/places/${placeId}/commitments/${commitmentId}`, { method: 'DELETE' }),

  // Visits (logging a call) - server/src/routes/visits.js
  // A visit is a TRIP (place, date, rep, notes); who was met lives in its
  // `encounters` array. List endpoints return a lightweight summary of that
  // array; `visit(id)` is the only call that returns every encounter in full.
  visit: (id) => request(`/visits/${id}`),
  createVisit: (body) => request('/visits', { method: 'POST', body }),
  updateVisit: (id, body) => request(`/visits/${id}`, { method: 'PATCH', body }),
  deleteVisit: (id) => request(`/visits/${id}`, { method: 'DELETE' }),
  // Manual Visit Planning (server/src/routes/visits.js's POST /manual) -
  // plans a still-open, future visit directly, without a route-planner
  // draft. body: { place_id, scheduled_date, user_id?, force? }. A 200 with
  // no visit (just `{ warnings }`) means a §4.2 warning fired and nothing
  // was written yet - resend with `force: true` once the user confirms; a
  // thrown error (409, `err.conflicts` set) means a §4.1 hard block, no
  // override possible.
  planVisit: (body) => request('/visits/manual', { method: 'POST', body }),
  // Changes a still-planned visit's date and/or notes - works on a
  // planner-committed visit too, promoting it to manually-planned the
  // moment it's saved (see services/manualVisits.js's editVisit). A date
  // change re-runs the same §4 checks planVisit does against it; a
  // notes-only edit skips that. Same warn-then-force response shape as
  // planVisit. body: { scheduled_date?, notes?, force? }.
  editVisit: (id, body) => request(`/visits/${id}/edit`, { method: 'PATCH', body }),
  // Explicit deferral of a still-planned visit. body: { snoozed_until, force? }.
  // A 409 (code: 'SNOOZE_SWALLOWS_COMMITMENT') means the chosen date would
  // suppress a follow-up the place is already owed - re-send with
  // `force: true` once the caller has confirmed that's intentional.
  snoozeVisit: (id, body) => request(`/visits/${id}/snooze`, { method: 'POST', body }),
  // Removes ONE person/category from a trip. If it was the last encounter on
  // a completed trip the server deletes the trip too - callers must confirm
  // that with the user first (see VisitDetailModal).
  deleteVisitEncounter: (visitId, encounterId) =>
    request(`/visits/${visitId}/encounters/${encounterId}`, { method: 'DELETE' }),
  visitsCalendar: (month, userId) => request(`/visits/calendar?month=${month}${userId ? `&userId=${userId}` : ''}`),
  // The Visits tab's search/filter/paginate call (server/src/routes/
  // visits.js's GET /). Unlike every other list call in this file (places(),
  // people.list(), ...), the response is NOT a bare array - it's an envelope
  // `{ visits, total, limit, offset, summary }` - because visits are the one
  // table that grows without bound, so this endpoint paginates rather than
  // returning everything at once. Same "drop empty/undefined params" query-
  // string building as api.places()/api.people.list().
  visits: {
    list: (params = {}) => {
      const q = new URLSearchParams(
        Object.entries(params).filter(([, v]) => v !== '' && v != null)
      ).toString();
      return request(`/visits${q ? `?${q}` : ''}`);
    },
  },

  // Dashboard rollup - server/src/routes/dashboard.js
  dashboard: (userId, date) =>
    request(`/dashboard?${userId ? `userId=${userId}&` : ''}${date ? `date=${date}` : ''}`),

  // People - server/src/routes/people.js
  people: {
    // Cross-place People directory tab. params: search, placeId, category, sort
    list: (params = {}) => {
      const q = new URLSearchParams(
        Object.entries(params).filter(([, v]) => v !== '' && v != null)
      ).toString();
      return request(`/people${q ? `?${q}` : ''}`);
    },
    get: (id) => request(`/people/${id}`), // a person + their place + full visit history
    listForPlace: (placeId) => request(`/places/${placeId}/people`),
    checkDuplicate: (name) => request(`/people/check-duplicate?name=${encodeURIComponent(name)}`),
    create: (body) => request('/people', { method: 'POST', body }), // place_id in body is optional
    update: (id, body) => request(`/people/${id}`, { method: 'PATCH', body }),
    remove: (id) => request(`/people/${id}`, { method: 'DELETE' }),
    birthdays: (month) => request(`/people/birthdays?month=${month}`), // month is 1-12; Calendar tab's birthday badges
    // One-time relationship seeding (see the Seed Relationships screen).
    // Body: [{ person_id, seed }] - a null/'' seed clears that person's.
    // All-or-nothing server-side; re-runnable (re-seeding resets the decay clock).
    seedRelationships: (entries) => request('/people/seed-relationships', { method: 'POST', body: entries }),
  },

  // Referrals - server/src/routes/referrals.js
  referrals: {
    // Payer sources already on file - the log form's suggestion list, not a
    // whitelist (see server/src/routes/referrals.js).
    classes: () => request('/referrals/classes'),
    create: (body) => request('/referrals', { method: 'POST', body }),
    update: (id, body) => request(`/referrals/${id}`, { method: 'PATCH', body }),
    remove: (id) => request(`/referrals/${id}`, { method: 'DELETE' }),
  },

  // Route planner draft/commit lifecycle - server/src/routes/scheduleDrafts.js
  scheduleDrafts: {
    generate: (body) => request('/schedule-drafts/generate', { method: 'POST', body }),
    active: () => request('/schedule-drafts/active'),
    committedDates: () => request('/schedule-drafts/committed-dates'),
    committedDayVisits: (date) => request(`/schedule-drafts/committed-dates/${date}/visits`),
    deleteCommittedDay: (date) => request(`/schedule-drafts/committed-dates/${date}`, { method: 'DELETE' }),
    discard: (draftId) => request(`/schedule-drafts/${draftId}`, { method: 'DELETE' }),
    discardDay: (draftId, date) => request(`/schedule-drafts/${draftId}/days/${date}`, { method: 'DELETE' }),
    reorderDay: (draftId, date, placeIds) =>
      request(`/schedule-drafts/${draftId}/days/${date}/reorder`, { method: 'PATCH', body: { placeIds } }),
    addStop: (draftId, date, placeId, visitType) =>
      request(`/schedule-drafts/${draftId}/days/${date}/stops`, { method: 'POST', body: { placeId, visitType } }),
    removeStop: (draftId, date, placeId) =>
      request(`/schedule-drafts/${draftId}/days/${date}/stops/${placeId}`, { method: 'DELETE' }),
    setVisitType: (draftId, date, placeId, visitType) =>
      request(`/schedule-drafts/${draftId}/days/${date}/stops/${placeId}`, { method: 'PATCH', body: { visitType } }),
    reoptimizeDay: (draftId, date) =>
      request(`/schedule-drafts/${draftId}/days/${date}/reoptimize`, { method: 'POST' }),
    getDayZones: (draftId, date) =>
      request(`/schedule-drafts/${draftId}/days/${date}/zones`),
    selectZone: (draftId, date, zone) =>
      request(`/schedule-drafts/${draftId}/days/${date}/zone`, { method: 'POST', body: { zone } }),
    getSuggestions: (draftId, date) =>
      request(`/schedule-drafts/${draftId}/days/${date}/suggestions`),
    commitDay: (draftId, date) =>
      request(`/schedule-drafts/${draftId}/days/${date}/commit`, { method: 'POST' }),
    commitAll: (draftId) =>
      request(`/schedule-drafts/${draftId}/commit`, { method: 'POST' }),
    reopenDay: (date, homeBase) =>
      request(`/schedule-drafts/days/${date}/reopen`, { method: 'POST', body: { homeBase } }),
  },

  // Categories (add/rename/retire a place category) - server/src/routes/categories.js
  categories: {
    list: () => request('/categories'), // [{ id, name, place_count }], alphabetical
    create: (name) => request('/categories', { method: 'POST', body: { name } }),
    rename: (id, name) => request(`/categories/${id}`, { method: 'PATCH', body: { name } }),
    remove: (id) => request(`/categories/${id}`, { method: 'DELETE' }), // { deleted, affectedPlaces }
  },

  // Tunable algorithm constants (the Settings page) - server/src/routes/settings.js.
  // `view` is the whole catalogue - sections, help text, bounds, the value in
  // effect for each tunable, its shipped default, and who last changed it -
  // and is only needed by Settings.jsx itself. `values` is the same numbers
  // without the catalogue, for screens that merely need to respect a setting
  // rather than explain it (see hooks/useTunables.js).
  settings: {
    view: () => request('/settings'),
    values: () => request('/settings/values'),
    // Body is only the keys that actually changed. Validated as a batch
    // server-side, so cross-field rules are checked against the resulting
    // state; a single bad value rejects the whole save and writes nothing.
    save: (values) => request('/settings', { method: 'PUT', body: { values } }),
    // No keys (or an empty array) resets every tunable.
    reset: (keys = []) => request('/settings/reset', { method: 'POST', body: { keys } }),
    // Read-only diagnostic (checkpoint 5): how complete the real-road
    // distance cache is, and the incremental backfill queue's own health.
    // Not part of the tunable catalogue above - nothing here has a value to
    // save.
    distanceCache: () => request('/settings/distance-cache'),
    // Run the backfill now rather than waiting for the background worker, and
    // put permanently-failed places back in the queue once whatever blocked
    // them is fixed. See server/src/routes/settings.js.
    runBackfill: () => request('/settings/distance-cache/backfill', { method: 'POST' }),
    requeueFailed: () => request('/settings/distance-cache/requeue', { method: 'POST' }),
  },

  // Focus lists - server/src/routes/focus.js (focus-lists-spec.md §5). Any
  // rep may read or edit any rep's list.
  focus: {
    list: (userId) => request(`/focus${userId ? `?user_id=${userId}` : ''}`),
    // { place_id, user_id?, move? } - move: true takes it off another rep's list.
    add: (body) => request('/focus', { method: 'POST', body }),
    setCadence: (entryId, cadenceDays) => request(`/focus/${entryId}`, { method: 'PATCH', body: { cadence_days: cadenceDays } }),
    remove: (entryId) => request(`/focus/${entryId}`, { method: 'DELETE' }),
    forPlace: (placeId) => request(`/focus/place/${placeId}`), // { focus: { entry_id, user_id, user_name, cadence_days } | null }
  },

  // Team members - server/src/routes/users.js
  users: {
    list: () => request('/users'),
  },

  // Auth (login/logout/password) - server/src/routes/auth.js
  auth: {
    users: () => request('/auth/users'), // list for the login picker (name + hasPassword only)
    setPassword: (userId, newPassword) =>
      request('/auth/set-password', { method: 'POST', body: { userId, newPassword } }),
    login: (userId, password) =>
      request('/auth/login', { method: 'POST', body: { userId, password } }),
    me: () => request('/auth/me'), // restores a session from a saved token on app load
    changePassword: (currentPassword, newPassword) =>
      request('/auth/change-password', { method: 'POST', body: { currentPassword, newPassword } }),
    logout: () => request('/auth/logout', { method: 'POST' }),
  },
};

// Display labels for the visit outcome enum (server/src/routes/visits.js's
// OUTCOMES). These six replaced the original evaluative set
// (interested/not_ready/follow_up/no_answer/left_materials) - they describe
// what OBSERVABLY happened rather than how it felt, which is what makes them
// safe to score a relationship against without inflating over time.
// Ordered strongest-signal-first, which is also the order they're offered in
// the picker.
export const OUTCOME_LABELS = {
  substantive: 'Substantive conversation',
  introduced_new: 'Introduced to someone new',
  brief: 'Brief exchange',
  materials_only: 'Left materials only',
  unavailable: 'They were unavailable',
  declined: 'Not interested right now',
};

// Any outcome string not in the map above is a pre-cutover value still on an
// old row. Rendered as-is (prettified) rather than blank, so historical
// visits stay readable instead of looking corrupted.
export function outcomeLabel(outcome) {
  if (!outcome) return null;
  return OUTCOME_LABELS[outcome] || String(outcome).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

// Who the rep actually spoke to (server/src/routes/visits.js's MET_WITH_TYPES).
// The single biggest input to relationship scoring - only 'named_person'
// builds an individual's score, so this is deliberately asked as a required
// question rather than inferred from whether a person happened to be picked.
export const MET_WITH_LABELS = {
  named_person: 'A specific person',
  staff: 'A staff member (name unknown)',
  receptionist: 'Receptionist or front desk',
  // Just 'Nobody', not 'Nobody - drop-off': meeting no one doesn't mean
  // materials got left. Whether it did is its own question - see
  // VisitLogModal.jsx's NOBODY_OUTCOME_LABELS picker.
  nobody: 'Nobody',
};

// Display labels for a visit's status (server/src/routes/visits.js's
// STATUSES). Two of these are easy to confuse: 'skipped' is a PASSIVE lapse,
// stamped automatically by services/visitLifecycle.js's sweep once a planned
// date passes without being logged; 'snoozed' is a DELIBERATE rep deferral
// (POST /visits/:id/snooze) that also sets the place's own snooze_until,
// suppressing it from route-planner generation for the whole snooze window.
// Both are terminal - neither writes lastVisitedAt/urgency the way
// 'completed' does.
export const VISIT_STATUS_LABELS = {
  planned: 'Planned',
  completed: 'Completed',
  skipped: 'Skipped',
  snoozed: 'Snoozed',
};

// One phrase for a manually-planned stop, "manually planned by Lisa Marks" or
// plain "manually planned" (null when the visit wasn't manually planned at
// all). Both callers - RoutePlanner's PLANNED list and PlannedDayModal's stop
// lines - used to render this as two adjacent pieces, which read as "manually
// planned planned by Lisa Marks" (Bede, 2026-08-25).
//
// The name shows when the CREATOR isn't the ASSIGNEE - a fact about the visit,
// not about who's looking at it. RoutePlanner used to compare the creator
// against the VIEWER instead, so a stop one rep planned for another showed the
// name in PlannedDayModal and hid it in RoutePlanner; centralizing the rule
// here is what settles that.
export function manualPlanNote(visit) {
  if (!visit || !visit.planned_manually) return null;
  // Both ids required: a row that didn't select user_id would otherwise
  // compare against undefined and name the planner on every manual stop,
  // self-planned ones included. Falling back to the plain phrase keeps a
  // missing field from inventing an attribution.
  const plannedByOther =
    visit.created_by_user_id != null && visit.user_id != null && visit.created_by_user_id !== visit.user_id;
  if (!plannedByOther) return 'manually planned';
  return `manually planned by ${visit.created_by_name || 'another rep'}`;
}

// Display labels for a computed relationship level (services/relationship.js).
export const RELATIONSHIP_LABELS = {
  strong: 'Strong',
  medium: 'Medium',
  weak: 'Weak',
};

// Display labels for a computed capacity level (services/capacity.js).
// Referral payer sources, in value order (rotation-spec.md §3.7). The keys
// are what the server stores and validates; server/src/config/referrals.js
// is the source of truth and GET /api/referrals/classes serves the same list.
export const REFERRAL_CLASS_LABELS = {
  private_pay: 'Private pay',
  va: 'VA',
  medicaid_waiver: 'Medicaid waiver',
};

export const CAPACITY_LABELS = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

// The four choices the capacity rating screen offers, in the order they're
// shown (biggest first). The KEYS are the durable identity; the numbers each
// one is worth live in server config/scheduling.js's CAPACITY_SEED_VALUES and
// are Settings-editable, which is exactly why nothing here hardcodes them.
//
// Renamed and re-spaced 2026-09-02 (was major/strong/steady/occasional). The
// old set had two choices that both read as praise and between them held 97
// of 268 places, which is how the middle of the book inflated; these are
// deliberately more conservative words for the same shelf.
export const CAPACITY_RATING_LABELS = {
  major: 'Major',
  average: 'Average',
  occasional: 'Occasional',
  never: 'Never',
};

// THE THREE THAT ARE RATES. `never` is not on this list on purpose - it has
// no entry in CAPACITY_SEED_VALUES because it is not a number of referrals
// per month, it is an answer to a different question ("do they refer to
// homecare at all?"). Anything reading or writing a seed VALUE iterates this;
// anything rendering the screen iterates CAPACITY_RATING_KEYS below.
export const CAPACITY_RATE_KEYS = ['major', 'average', 'occasional'];

export const CAPACITY_RATING_KEYS = [...CAPACITY_RATE_KEYS, 'never'];

// One-line description of what each rating means, shown under its label on
// the rating screen. Phrased as what the rep OBSERVES, not as a number - the
// number is the implementation, the observation is the question being asked.
export const CAPACITY_RATING_HINTS = {
  major: 'One of my biggest sources. I would protect this one above almost anything.',
  average: 'Sends business regularly, but is not one of the places I build the week around.',
  occasional: 'Refers, but less than once a month - a few a year.',
  never: 'Does not refer to homecare at all. Drops out of the route planner.',
};

// Pulls the RATE values out of a useTunables() map into the { major, average,
// occasional } shape capacityRatingKey wants. The hook returns one flat key
// per setting, so without this every caller rebuilds the same object.
export function capacitySeedChoices(tunables) {
  return Object.fromEntries(CAPACITY_RATE_KEYS.map((k) => [k, tunables[`scheduling.CAPACITY_SEED_VALUES.${k}`]]));
}

// Which rating a place currently carries, given the CURRENT values from the
// server (settings.values()).
//
// `refersToHomecare === false` short-circuits to 'never' BEFORE the number is
// consulted, and that ordering is the whole point: `never` and `occasional`
// both store a seed of 0, so the number alone cannot tell them apart. Reading
// the seed first would render every disqualified place as "Occasional".
//
// Returns null when the stored number matches no current choice - a real
// state, not an error: the rate values are Settings-editable, so retuning one
// strands every place rated at the old number until it is rated again.
// Callers should render that as "needs re-rating" rather than a missing value.
export function capacityRatingKey(seed, seedValues, refersToHomecare = null) {
  if (refersToHomecare === false) return 'never';
  if (seed == null || !seedValues) return null;
  const hit = CAPACITY_RATE_KEYS.find((k) => seedValues[k] === seed);
  return hit || null;
}




// Display labels for a draft stop's visit type (server/src/config/visitTypes.js's VISIT_TYPES).
export const VISIT_TYPE_LABELS = {
  drop_in: 'Drop-in',
  check_in: 'Check-in',
  working_visit: 'Working visit',
  presentation: 'Presentation / in-service',
  pre_qualification: 'Pre-qualification',
};

// A MIRROR of server/src/config/visitTypes.js's DEFAULT_VISIT_TYPE - same
// small-duplication tradeoff as VISIT_TYPE_LABELS/VISIT_TYPE_MINUTES above,
// but pulled into one named constant rather than left as a bare 'drop_in'
// literal repeated at each call site: PlanVisitModal.jsx's new-visit form
// and UpcomingVisitDetailModal.jsx's edit panel both need "always show a
// real type, never blank" fallback, and a literal copied into two places
// is exactly the kind of thing that quietly drifts if the server's default
// ever changes and only one call site gets updated.
export const DEFAULT_VISIT_TYPE = 'drop_in';

// Planned minutes per visit type - a MIRROR of server/src/config/visitTypes.js's
// VISIT_TYPES[*].minutes, used only to prefill the "how long did it actually
// take?" field so the rep is correcting a sensible number instead of typing
// into a blank. Keep in sync with that file (same standing arrangement as
// VISIT_TYPE_LABELS mirroring its keys). Nothing is computed from this
// client-side - the server never reads it back.
export const VISIT_TYPE_MINUTES = {
  drop_in: 7,
  check_in: 18,
  working_visit: 30,
  presentation: 60,
  pre_qualification: 15,
};

// Today's local date as 'YYYY-MM-DD', matching how dates are stored/compared
// everywhere else. Built from local Date getters rather than
// `new Date().toISOString().slice(0, 10)` - toISOString() converts to UTC
// first, which rolls this over to tomorrow's date for the whole
// early-evening-through-midnight stretch in any timezone behind UTC (this
// org runs on US Central, UTC-5/-6) - a rep logging a visit at 7pm would
// silently get it dated a day ahead, corrupting cadence/relationship/
// dashboard math that all key off this value. Same local-getters pattern as
// RoutePlanner.jsx's isoDate/todayISO and ui/Calendar.jsx / ui/MonthCalendar.jsx's
// toISODate - keep this in sync with those if the approach ever changes.
export function today() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// A place-level snooze/do-not-visit never gets cleared automatically once it
// lapses (same convention as the server's schedulingEngine.js eligibility()
// guard) - every reader does its own live >= today() compare instead. These
// three helpers are that one compare, shared so PlaceDetail's own card,
// CapacityDetail's zero-capacity suggestion, and the "Next visit" annotation
// on VisitDetailModal/PersonDetail can't drift out of sync with each other
// or with the server's own rule.
export function isSnoozeActive(place) {
  return !!(place && place.snooze_until && place.snooze_until >= today());
}

export function isDoNotVisitActive(place) {
  return !!(place && place.do_not_visit && (!place.do_not_visit_until || place.do_not_visit_until >= today()));
}

// Suffix for a bare "Next visit: {date}" line - that promise sits unacted on
// while either suppression is active. '' (not null) so it's always safe to
// interpolate directly.
export function suppressionNote(place) {
  if (isDoNotVisitActive(place)) return ' (this place is marked do-not-visit)';
  if (isSnoozeActive(place)) return ' (deferred by an active snooze)';
  return '';
}

// Month names for the birthday picker (PersonModal.jsx/PersonDetail.jsx) and
// the Calendar tab's birthday badges - a separate array from
// ui/MonthCalendar.jsx's own internal one rather than a refactor of that
// working file, same small-duplication tradeoff as VISIT_TYPE_LABELS above.
export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// Birthdays have no year on file (often unknown), so this is generic per
// month rather than leap-year-aware for a specific year - February is
// capped at 29 so a leap-day birthday can still be entered.
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
export function daysInMonth(month) {
  return DAYS_IN_MONTH[month - 1] || 31;
}

// Formats a 'YYYY-MM-DD' date string as 'M/D/YYYY' for display (no leading
// zeros on month/day). Dates are stored/compared as 'YYYY-MM-DD' throughout
// the app (see today() above) - this is only for rendering, never for
// <input type="date"> values.
export function formatDate(dateStr) {
  if (!dateStr) return dateStr;
  const [year, month, day] = dateStr.slice(0, 10).split('-');
  if (!year || !month || !day) return dateStr;
  return `${Number(month)}/${Number(day)}/${year}`;
}

// Phrases a `crossRepFloorWarning` ({ userName, scheduledDate, status }) -
// shared by every surface that renders one (PlaceDetail, VisitDetailModal,
// PlannedDayModal, CompletedVisitsModal, UpcomingVisitDetailModal,
// RoutePlanner) so the tense always matches reality: a completed visit is a
// past fact ("visited... on"), a planned one is still upcoming
// ("planned... for") - using one sentence for both misrepresents whichever
// one it doesn't match.
export function crossRepFloorWarningText(warning) {
  if (!warning) return '';
  return warning.status === 'planned'
    ? `Also planned by ${warning.userName} for ${formatDate(warning.scheduledDate)}`
    : `Also visited by ${warning.userName} on ${formatDate(warning.scheduledDate)}`;
}

// Shared by Login.jsx (first-time password setup) and ChangePassword.jsx.
// Returns an error string, or null if the new/confirm pair is valid.
export const MIN_PASSWORD_LENGTH = 6;
export function passwordError(newPassword, confirmPassword, label = 'Password') {
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return `${label} must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  if (newPassword !== confirmPassword) {
    return `${label}s do not match`;
  }
  return null;
}

function addressOf(place) {
  return [place.address, place.city, place.state, place.zip].filter(Boolean).join(', ');
}

// A Google Maps directions link, so "Navigate" hands off to Apple/Google Maps.
export function navigateUrl(place) {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(addressOf(place))}`;
}

// Google Maps's own consumer web product caps intermediate waypoints on a
// single directions link - stops beyond this many (between the first and
// last) can't be included. This is that product's limit, not something the
// app can raise; Dashboard.jsx tells the rep when a day's route ran into it.
export const MAX_ROUTE_WAYPOINTS = 9;

// A single Google Maps directions link for a whole day's route, stops in
// the exact order they're given (the order the Route Planner already
// packed them in) - not left for Maps to re-optimize, since that ordering
// already accounts for real drive time, not just this link's guess. No
// origin on purpose, same as navigateUrl above: leaving it blank lets Maps
// fill in wherever the phone actually opening the link is, which is truer
// than anything guessable server-side (this app never persists a rep's
// starting point - see RoutePlanner.jsx's own homeBase for why).
//
// A stop with no usable address (a detached visit, or a place missing one)
// is dropped rather than breaking the whole link. Returns null if nothing
// usable remains.
//
// THE TWO REASONS A STOP GETS LEFT OUT ARE REPORTED SEPARATELY, and that is
// the point of this shape. They used to share one `dropped` total, which
// made the only caller's caveat line say "didn't fit in one Maps trip" for
// a stop that was actually missing an address - a false claim on a 3-stop
// day that never went near the cap, and one that buried the only part a
// rep can do something about (go add the address). They are different
// facts: `overCap` is Google's limit and there is nothing to be done about
// it, `noAddressStops` is a data gap on our side.
//
// `noAddressStops` hands back the STOPS, not a count, so the caller can name
// them and link to them - the count is just its length. Keeping it here
// rather than letting the caller re-filter means "has a usable address"
// stays defined in exactly one place (addressOf, above); a caller with its
// own copy of that test would eventually disagree with the link itself
// about which stops made it in.
export function navigateRouteUrl(stops) {
  const all = stops || [];
  const usable = all.filter((s) => addressOf(s));
  if (usable.length === 0) return null;

  const noAddressStops = all.filter((s) => !addressOf(s));
  if (usable.length === 1) return { url: navigateUrl(usable[0]), included: 1, overCap: 0, noAddressStops };

  const included = usable.slice(0, MAX_ROUTE_WAYPOINTS + 1); // + 1: the last of these is the destination, not a waypoint
  const destination = included[included.length - 1];
  const waypoints = included.slice(0, -1);

  const params = new URLSearchParams({ api: '1', destination: addressOf(destination), travelmode: 'driving' });
  if (waypoints.length) params.set('waypoints', waypoints.map(addressOf).join('|'));

  return {
    url: `https://www.google.com/maps/dir/?${params.toString()}`,
    included: included.length,
    // Measured against `usable`, not against every stop: the cap only ever
    // applied to the stops that could have been routed in the first place.
    overCap: usable.length - included.length,
    noAddressStops,
  };
}
