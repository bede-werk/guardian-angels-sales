// Focus lists (focus-lists-spec.md §5): each rep's ~10 places they are betting
// on right now, over a shared pool of everything else.
//
// Data lives in focus_list_entries (migration 20261210020000). One row is one
// stint of one place on one rep's list; removing closes the row, it never
// deletes it. At most one ACTIVE row per place - enforced by the partial
// unique index focus_one_active_per_place, with the pre-checks here only for
// a friendlier answer in the common case.
//
// Focus is a rule about PROPOSALS, not a lock (§2): nothing in this module is
// consulted by manual planning, Log a Visit, or commitDay. Any rep may edit
// any rep's list (§0 / §11) - there is deliberately no ownership gate.
//
// Errors carry `status` and `body`; routes/focus.js sends them as-is.

const schedulingConfig = require('../config/scheduling');
const { standing, explain } = require('./schedulingEngine');
const { orgToday } = require('./orgDate');

// Code constant, NOT a Settings tunable (§4): the labels come from
// cadenceLabel, and a free number would produce "Every 10 days", a choice no
// rep was offered. Weekly / Every 2 weeks / Every 3 weeks / Monthly.
const FOCUS_CADENCE_CHOICES = Object.freeze([7, 14, 21, 30]);

function focusError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  err.body = { error: message, ...extra };
  return err;
}

// Unique violations only. Narrower than scheduleDraft.js's twin on purpose: a
// SQLITE_CONSTRAINT prefix also matches FOREIGN KEY failures, and a bad
// user_id must not be reported as "on someone else's list".
function isUniqueViolation(err) {
  return err.code === '23505' // Postgres
    || err.code === 'SQLITE_CONSTRAINT_UNIQUE'
    || /unique constraint/i.test(err.message || '');
}

function insertedId(row) {
  return row && typeof row === 'object' ? row.id : row;
}

function toId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// One entry with its rep's name, in the shape the API sends.
async function loadEntry(db, id) {
  return db('focus_list_entries as fe')
    .leftJoin('users as u', 'u.id', 'fe.user_id')
    .where('fe.id', id)
    .first('fe.*', 'u.name as user_name');
}

function ownerConflict(active) {
  const owner = active ? { user_id: active.user_id, user_name: active.user_name, entry_id: active.id } : null;
  const message = owner ? `Already on ${owner.user_name}'s focus list` : 'Already on another rep\'s focus list';
  return focusError(409, message, { owner });
}

async function activeEntryForPlace(db, placeId) {
  return db('focus_list_entries as fe')
    .leftJoin('users as u', 'u.id', 'fe.user_id')
    .where('fe.place_id', placeId)
    .whereNull('fe.removed_at')
    .first('fe.*', 'u.name as user_name');
}

// Map<place_id, { entryId, userId, userName, cadenceDays }> of ACTIVE entries,
// whoever owns them - cadence describes the place, not the viewer (§3.2).
// One query, batched; placeIds null = every place.
async function activeFocusByPlace(db, placeIds = null) {
  const out = new Map();
  if (Array.isArray(placeIds) && placeIds.length === 0) return out;
  const q = db('focus_list_entries as fe')
    .leftJoin('users as u', 'u.id', 'fe.user_id')
    .whereNull('fe.removed_at')
    .whereNotNull('fe.place_id')
    .select('fe.id', 'fe.place_id', 'fe.user_id', 'fe.cadence_days', 'u.name as user_name');
  if (placeIds) q.whereIn('fe.place_id', placeIds);
  for (const r of await q) {
    out.set(r.place_id, { entryId: r.id, userId: r.user_id, userName: r.user_name, cadenceDays: r.cadence_days ?? null });
  }
  return out;
}

// The informational "On Lisa's focus list" tag (focus-lists-spec.md §5,
// Warnings): the visit's place is on an active focus list owned by someone
// OTHER than the visit's rep. Same spirit as crossRepFloorWarning.js - warn,
// never block. Focus only steers proposals (§2), so a manual plan or a
// logged visit there always goes through; the tag is how the rep finds out
// whose place it is. Pure: `focusEntry` is activeFocusByPlace's value for the
// visit's place (or undefined). Returns { userId, userName } or null.
function findFocusOwnerWarning(visit, focusEntry) {
  if (!visit || !focusEntry || visit.status === 'skipped') return null;
  if (visit.user_id != null && focusEntry.userId === visit.user_id) return null;
  return { userId: focusEntry.userId, userName: focusEntry.userName || 'another rep' };
}

// The cadence a focus entry runs on. Read at call time (SETTINGS_PAGE.md's
// one rule) so a Settings change to the default applies immediately.
function entryCadenceDays(cadenceDays) {
  return cadenceDays ?? schedulingConfig.FOCUS_DEFAULT_CADENCE_DAYS;
}

// A rep's list: every active entry with its place, standing and explain, plus
// the list-level numbers the dashboard card shows (§7).
//
// load_per_week is Σ 7 / cadence over the entries' FOCUS cadence, which is by
// definition the effective cadence of a focus place (§3.2).
//
// `standing` and `explain` come straight from the engine, ranked for this rep
// (forUserId), so they read the focus cadence and a due entry explains as
// band 'focus'. A place that is due but excluded today (snoozed, under the
// floor) still explains as where it stands - this list is not filtered by
// eligibility, the same as the draft view's explainForPlaces.
async function listForUser(db, userId, { today = orgToday() } = {}) {
  const id = toId(userId);
  if (!id) throw focusError(400, 'user_id must be a positive integer');
  const user = await db('users').where({ id }).first('id', 'name');
  if (!user) throw focusError(404, 'Rep not found');

  const rows = await db('focus_list_entries')
    .where({ user_id: id })
    .whereNull('removed_at')
    .orderBy('added_at', 'asc')
    .orderBy('id', 'asc');

  // Lazy: scheduleDraft.js requires this module for activeFocusByPlace, so a
  // top-level require here would be circular.
  const { buildCandidatePool } = require('./scheduleDraft');
  const placeIds = rows.map((r) => r.place_id).filter((p) => p != null);
  const pool = placeIds.length ? await buildCandidatePool(db, { today, placeIds, forUserId: id }) : [];
  const byPlace = new Map(pool.map((c) => [c.place.id, c]));

  const entries = rows.map((r) => {
    const c = byPlace.get(r.place_id);
    const effective = entryCadenceDays(r.cadence_days);
    const withDate = c ? { ...c, today, config: schedulingConfig } : null;
    return {
      id: r.id,
      place_id: r.place_id,
      place_name: c ? c.place.name : r.place_name,
      place: c
        ? { id: c.place.id, name: c.place.name, category: c.place.category, region: c.place.region, is_all_star: !!c.place.is_all_star, do_not_visit: !!c.place.do_not_visit }
        : null,
      cadence_days: r.cadence_days ?? null,
      effective_cadence_days: effective,
      cadence_is_default: r.cadence_days == null,
      added_at: r.added_at,
      added_by: r.added_by,
      // "No, they don't refer to homecare" (capacity.js's qualified === false).
      // A focus place stays on the list and stays proposed; the rep decides
      // (§0, §3.3). The dashboard card and PlaceDetail flag it.
      said_no_referrals: c ? c.capacityQualified === false : false,
      standing: withDate ? standing(withDate) : null,
      explain: withDate ? explain(withDate) : null,
    };
  });

  const target = schedulingConfig.FOCUS_LIST_TARGET;
  return {
    user_id: user.id,
    user_name: user.name,
    count: entries.length,
    target,
    over_target: entries.length > target,
    default_cadence_days: schedulingConfig.FOCUS_DEFAULT_CADENCE_DAYS,
    cadence_choices: FOCUS_CADENCE_CHOICES,
    load_per_week: entries.reduce((sum, e) => sum + 7 / e.effective_cadence_days, 0),
    flagged: entries.filter((e) => e.said_no_referrals).length,
    entries,
  };
}

// Put a place on a rep's list.
//
// - Already on THIS rep's list: no-op, returns the existing entry
//   (created: false).
// - On ANOTHER rep's list: 409 { error, owner } unless `move`, which closes
//   that entry (removed_by = byUserId) and opens this one in one transaction.
// - Otherwise opens a fresh entry with cadence_days null (the default).
//
// The race (two reps adding the same place at once) is settled by the
// partial unique index: the loser's insert fails and is reported as the same
// 409 the pre-check gives, never a 500 (same pattern as the double-booking
// fixes in the 2026-08-22 multi-user audit).
async function addToList(db, { placeId, userId, byUserId = null, move = false }) {
  const pid = toId(placeId);
  const uid = toId(userId);
  if (!pid) throw focusError(400, 'place_id must be a positive integer');
  if (!uid) throw focusError(400, 'user_id must be a positive integer');
  const place = await db('places').where({ id: pid }).first('id', 'name');
  if (!place) throw focusError(404, 'Place not found');
  const user = await db('users').where({ id: uid }).first('id');
  if (!user) throw focusError(404, 'Rep not found');

  try {
    return await db.transaction(async (trx) => {
      const active = await activeEntryForPlace(trx, pid);
      if (active && active.user_id === uid) return { entry: active, created: false, moved_from: null };
      if (active && !move) throw ownerConflict(active);
      if (active) {
        await trx('focus_list_entries')
          .where({ id: active.id })
          .whereNull('removed_at')
          .update({ removed_at: trx.fn.now(), removed_by: byUserId });
      }
      const [row] = await trx('focus_list_entries')
        .insert({ place_id: pid, place_name: place.name, user_id: uid, cadence_days: null, added_by: byUserId })
        .returning('id');
      const entry = await loadEntry(trx, insertedId(row));
      return {
        entry,
        created: true,
        moved_from: active ? { user_id: active.user_id, user_name: active.user_name, entry_id: active.id } : null,
      };
    });
  } catch (err) {
    if (err.status) throw err;
    if (isUniqueViolation(err)) throw ownerConflict(await activeEntryForPlace(db, pid));
    throw err;
  }
}

// null resets to the default; anything else must be one of the choices.
async function setCadence(db, entryId, cadenceDays) {
  const id = toId(entryId);
  if (!id) throw focusError(404, 'Focus entry not found');
  if (cadenceDays === undefined) throw focusError(400, 'cadence_days is required (null resets it to the default)');
  if (cadenceDays !== null && !FOCUS_CADENCE_CHOICES.includes(cadenceDays)) {
    throw focusError(400, `cadence_days must be null or one of ${FOCUS_CADENCE_CHOICES.join(', ')}`);
  }
  const entry = await db('focus_list_entries').where({ id }).first();
  if (!entry) throw focusError(404, 'Focus entry not found');
  if (entry.removed_at) throw focusError(409, 'That place is no longer on this list');
  await db('focus_list_entries').where({ id }).update({ cadence_days: cadenceDays });
  return loadEntry(db, id);
}

// Closes the entry; never deletes it. Removing an already-closed entry is a
// no-op that returns it unchanged, so a double click is not an error.
async function removeFromList(db, entryId, byUserId = null) {
  const id = toId(entryId);
  if (!id) throw focusError(404, 'Focus entry not found');
  const entry = await db('focus_list_entries').where({ id }).first();
  if (!entry) throw focusError(404, 'Focus entry not found');
  if (!entry.removed_at) {
    await db('focus_list_entries')
      .where({ id })
      .whereNull('removed_at')
      .update({ removed_at: db.fn.now(), removed_by: byUserId });
  }
  return loadEntry(db, id);
}

// Called by DELETE /api/places/:id inside its transaction, BEFORE the place
// row goes. Refreshes every entry's place_name snapshot to the place's
// current name (the add-time name may be stale) and closes any active entry,
// so the ON DELETE SET NULL that follows leaves readable, closed history and
// never an "active" entry pointing at nothing.
async function detachPlaceFromLists(trx, placeId, byUserId = null) {
  const place = await trx('places').where({ id: placeId }).first('id', 'name');
  if (!place) return;
  await trx('focus_list_entries').where({ place_id: placeId }).update({ place_name: place.name });
  await trx('focus_list_entries')
    .where({ place_id: placeId })
    .whereNull('removed_at')
    .update({ removed_at: trx.fn.now(), removed_by: byUserId });
}

module.exports = {
  FOCUS_CADENCE_CHOICES,
  activeFocusByPlace,
  findFocusOwnerWarning,
  listForUser,
  addToList,
  setCadence,
  removeFromList,
  detachPlaceFromLists,
  entryCadenceDays,
};
