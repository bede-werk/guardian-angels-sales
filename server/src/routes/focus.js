// /api/focus - per-rep focus lists (focus-lists-spec.md §5). Thin: every rule
// lives in services/focusLists.js, which throws errors carrying the status
// and body to send.
//
// Any rep may read or edit any rep's list (§0, §11: no admin role). That is
// how Bede sets up the first lists. added_by / removed_by record who did it.
const express = require('express');
const knex = require('../db/knex');
const { listForUser, addToList, setCadence, removeFromList, activeFocusByPlace } = require('../services/focusLists');

const router = express.Router();

function send(res, next, err) {
  if (err.status) return res.status(err.status).json(err.body || { error: err.message });
  return next(err);
}

// GET /api/focus?user_id= - one rep's list (default: me), with its load,
// count/target, and how many entries said they don't refer.
router.get('/', async (req, res, next) => {
  try {
    const userId = req.query.user_id !== undefined && req.query.user_id !== '' ? req.query.user_id : req.user.id;
    res.json(await listForUser(knex, userId));
  } catch (err) {
    send(res, next, err);
  }
});

// GET /api/focus/place/:placeId - whose list one place is on, if anyone's:
// { focus: { entry_id, user_id, user_name, cadence_days } | null }. A cheap
// lookup for the forms that plan or log a visit, so they can say "On Lisa's
// focus list" before the rep saves, without loading the whole place.
router.get('/place/:placeId', async (req, res, next) => {
  try {
    const placeId = Number(req.params.placeId);
    if (!Number.isInteger(placeId) || placeId <= 0) return res.status(400).json({ error: 'placeId must be a positive integer' });
    const f = (await activeFocusByPlace(knex, [placeId])).get(placeId);
    res.json({ focus: f ? { entry_id: f.entryId, user_id: f.userId, user_name: f.userName, cadence_days: f.cadenceDays } : null });
  } catch (err) {
    send(res, next, err);
  }
});

// POST /api/focus { place_id, user_id?, move? } - user_id defaults to me.
// 201 when an entry was opened, 200 when the place was already on that list.
// 409 { error, owner } when it is on someone else's list and move isn't set.
router.post('/', async (req, res, next) => {
  try {
    const { place_id, user_id, move } = req.body || {};
    const result = await addToList(knex, {
      placeId: place_id,
      userId: user_id ?? req.user.id,
      byUserId: req.user.id,
      move: move === true,
    });
    res.status(result.created ? 201 : 200).json(result);
  } catch (err) {
    send(res, next, err);
  }
});

// PATCH /api/focus/:id { cadence_days } - one of 7/14/21/30, or null to reset
// to the Settings default.
router.patch('/:id', async (req, res, next) => {
  try {
    const body = req.body || {};
    res.json(await setCadence(knex, req.params.id, 'cadence_days' in body ? body.cadence_days : undefined));
  } catch (err) {
    send(res, next, err);
  }
});

// DELETE /api/focus/:id - closes the entry (the place goes back to the pool).
// Never deletes the row: the history is what lets the team see what came
// off a list and when.
router.delete('/:id', async (req, res, next) => {
  try {
    res.json(await removeFromList(knex, req.params.id, req.user.id));
  } catch (err) {
    send(res, next, err);
  }
});

module.exports = router;
