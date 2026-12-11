// focus-lists-spec.md §9 tests 7-10 (DB): add / move / remove, the race,
// setCadence's validation, and buildCandidatePool attaching `focus`.
//
// Same require-cache substitution as routes/places.test.js: scheduleDraft.js
// (reached lazily from listForUser) requires ../db/knex at load time, so the
// in-memory test database has to be in the cache first.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const knexLib = require('knex');

const dbKnexPath = require.resolve('../db/knex');
const db = knexLib({
  client: 'better-sqlite3',
  connection: { filename: ':memory:' },
  useNullAsDefault: true,
  migrations: { directory: path.join(__dirname, '..', 'migrations') },
  pool: {
    afterCreate: (conn, done) => {
      conn.pragma('foreign_keys = ON');
      done(null, conn);
    },
  },
});
db.extractId = (row) => (row && row.id ? row.id : row);
require.cache[dbKnexPath] = { id: dbKnexPath, filename: dbKnexPath, loaded: true, exports: db };

const {
  FOCUS_CADENCE_CHOICES,
  activeFocusByPlace,
  listForUser,
  addToList,
  setCadence,
  removeFromList,
} = require('./focusLists');
const { buildCandidatePool } = require('./scheduleDraft');
const schedulingConfig = require('../config/scheduling');

const BEDE = 1;
const NIKKI = 2;
const LISA = 3;
const TODAY = '2026-12-10';

let placeSeq = 100;
async function newPlace(overrides = {}) {
  const id = placeSeq++;
  await db('places').insert({ id, name: `Place ${id}`, category: 'Hospice', ...overrides });
  return id;
}

async function entriesFor(placeId) {
  return db('focus_list_entries').where({ place_id: placeId }).orderBy('id');
}

async function activeCount(placeId) {
  return (await entriesFor(placeId)).filter((e) => !e.removed_at).length;
}

// Resolves to the thrown error, or fails the test if nothing was thrown.
async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected a rejection');
}

before(async () => {
  await db.migrate.latest();
  await db('users').insert([
    { id: BEDE, name: 'Bede Fulton', email: 'bede@test.local' },
    { id: NIKKI, name: 'Nikki Shasserre', email: 'nikki@test.local' },
    { id: LISA, name: 'Lisa Marks', email: 'lisa@test.local' },
  ]);
});

after(async () => {
  await db.destroy();
});

describe('test 7 - addToList / move / removeFromList', () => {
  test('add opens one active entry on the default cadence, recording who added it', async () => {
    const placeId = await newPlace();
    const { entry, created } = await addToList(db, { placeId, userId: NIKKI, byUserId: BEDE });
    assert.equal(created, true);
    assert.equal(entry.user_id, NIKKI);
    assert.equal(entry.user_name, 'Nikki Shasserre');
    assert.equal(entry.cadence_days, null, 'null = FOCUS_DEFAULT_CADENCE_DAYS');
    assert.equal(entry.added_by, BEDE, 'Bede set up Nikki\'s list');
    assert.equal(entry.removed_at, null);
    assert.equal(entry.place_name, `Place ${placeId}`, 'name snapshot taken on add');
    assert.equal(await activeCount(placeId), 1);
  });

  test('adding a place already on the same rep\'s list is a no-op returning the existing entry', async () => {
    const placeId = await newPlace();
    const first = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    const again = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    assert.equal(again.created, false);
    assert.equal(again.entry.id, first.entry.id);
    assert.equal((await entriesFor(placeId)).length, 1);
  });

  test('a second rep\'s add returns 409 with the owner, and writes nothing', async () => {
    const placeId = await newPlace();
    const { entry } = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    const err = await rejection(addToList(db, { placeId, userId: LISA, byUserId: LISA }));
    assert.equal(err.status, 409);
    assert.deepEqual(err.body.owner, { user_id: NIKKI, user_name: 'Nikki Shasserre', entry_id: entry.id });
    assert.match(err.body.error, /Nikki Shasserre/);
    const rows = await entriesFor(placeId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, NIKKI);
  });

  test('move closes the old entry and opens the new one together', async () => {
    const placeId = await newPlace();
    const { entry: old } = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    const moved = await addToList(db, { placeId, userId: LISA, byUserId: BEDE, move: true });
    assert.equal(moved.created, true);
    assert.equal(moved.entry.user_id, LISA);
    assert.deepEqual(moved.moved_from, { user_id: NIKKI, user_name: 'Nikki Shasserre', entry_id: old.id });

    const rows = await entriesFor(placeId);
    assert.equal(rows.length, 2, 'the old entry is kept as history');
    const closed = rows.find((r) => r.id === old.id);
    assert.ok(closed.removed_at, 'old entry closed');
    assert.equal(closed.removed_by, BEDE, 'closed by whoever did the move');
    assert.equal(await activeCount(placeId), 1);
  });

  test('a failed move leaves the old entry open (one transaction)', async () => {
    const placeId = await newPlace();
    const { entry: old } = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    // A rep id that does not exist fails before anything is written.
    const err = await rejection(addToList(db, { placeId, userId: 999, byUserId: BEDE, move: true }));
    assert.equal(err.status, 404);
    const rows = await entriesFor(placeId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, old.id);
    assert.equal(rows[0].removed_at, null);
  });

  test('remove closes the entry and never deletes it; a second remove is a no-op', async () => {
    const placeId = await newPlace();
    const { entry } = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    const closed = await removeFromList(db, entry.id, LISA);
    assert.ok(closed.removed_at);
    assert.equal(closed.removed_by, LISA, 'any rep may edit any list');
    assert.equal((await entriesFor(placeId)).length, 1, 'row still there');
    assert.equal(await activeCount(placeId), 0, 'back in the pool');

    const again = await removeFromList(db, entry.id, BEDE);
    assert.equal(again.removed_by, LISA, 'unchanged by the second remove');
    assert.equal(String(again.removed_at), String(closed.removed_at));
  });

  test('re-adding after removal opens a fresh entry with cadence_days null', async () => {
    const placeId = await newPlace();
    const { entry: first } = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    await setCadence(db, first.id, 14);
    await removeFromList(db, first.id, NIKKI);
    const { entry: second, created } = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    assert.equal(created, true);
    assert.notEqual(second.id, first.id);
    assert.equal(second.cadence_days, null, 'leaving a list clears the manual cadence');
    assert.equal((await entriesFor(placeId)).length, 2);
  });

  test('unknown place or rep is a 404; a malformed id is a 400', async () => {
    assert.equal((await rejection(addToList(db, { placeId: 99999, userId: NIKKI }))).status, 404);
    const placeId = await newPlace();
    assert.equal((await rejection(addToList(db, { placeId, userId: 999 }))).status, 404);
    assert.equal((await rejection(addToList(db, { placeId: 'abc', userId: NIKKI }))).status, 400);
  });
});

describe('test 8 - concurrent adds of the same place', () => {
  test('exactly one succeeds; the other gets the 409, not a 500', async () => {
    const placeId = await newPlace();
    const results = await Promise.allSettled([
      addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI }),
      addToList(db, { placeId, userId: LISA, byUserId: LISA }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    assert.equal(ok.length, 1);
    assert.equal(failed.length, 1);
    assert.equal(failed[0].reason.status, 409);
    assert.equal(failed[0].reason.body.owner.user_id, ok[0].value.entry.user_id);
    assert.equal(await activeCount(placeId), 1);
  });

  test('the database itself refuses a second active entry for a place', async () => {
    const placeId = await newPlace();
    await db('focus_list_entries').insert({ place_id: placeId, place_name: 'x', user_id: NIKKI });
    await assert.rejects(
      db('focus_list_entries').insert({ place_id: placeId, place_name: 'x', user_id: LISA }),
      /UNIQUE constraint failed/
    );
    // A closed entry does not count against it.
    await db('focus_list_entries').where({ place_id: placeId }).update({ removed_at: db.fn.now() });
    await db('focus_list_entries').insert({ place_id: placeId, place_name: 'x', user_id: LISA });
    assert.equal(await activeCount(placeId), 1);
  });

  // The real race: on Postgres both requests can pass the pre-check before
  // either inserts. SQLite's single connection serializes them, so this
  // forces the losing side's pre-check to miss and lets the index catch it,
  // proving the unique violation maps to the same 409 rather than a 500.
  test('when the pre-check misses, the unique index violation still maps to 409 with the owner', async () => {
    const placeId = await newPlace();
    const { entry: winner } = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });

    let blinded = false;
    const racyDb = new Proxy(db, {
      get(target, key) {
        if (key !== 'transaction') return target[key];
        return (fn) => target.transaction((trx) => {
          let missed = false;
          const blind = new Proxy(trx, {
            apply(t, thisArg, args) {
              const qb = t(...args);
              if (!missed && args[0] === 'focus_list_entries as fe') {
                missed = true;
                blinded = true;
                qb.first = async () => undefined;
              }
              return qb;
            },
          });
          return fn(blind);
        });
      },
    });

    const err = await rejection(addToList(racyDb, { placeId, userId: LISA, byUserId: LISA }));
    assert.equal(blinded, true, 'the pre-check really was skipped, so the 409 came from the index');
    assert.equal(err.status, 409);
    assert.deepEqual(err.body.owner, { user_id: NIKKI, user_name: 'Nikki Shasserre', entry_id: winner.id });
    assert.equal(await activeCount(placeId), 1);
    assert.equal((await entriesFor(placeId)).length, 1, 'the losing insert rolled back');
  });
});

describe('test 9 - setCadence', () => {
  test('rejects 10 and 45 with a 400 and leaves the entry alone', async () => {
    const placeId = await newPlace();
    const { entry } = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    for (const bad of [10, 45, '14', 0, -7]) {
      const err = await rejection(setCadence(db, entry.id, bad));
      assert.equal(err.status, 400, `rejects ${JSON.stringify(bad)}`);
    }
    assert.equal((await db('focus_list_entries').where({ id: entry.id }).first()).cadence_days, null);
  });

  test('accepts each choice and null', async () => {
    const placeId = await newPlace();
    const { entry } = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    assert.deepEqual([...FOCUS_CADENCE_CHOICES], [7, 14, 21, 30]);
    for (const choice of FOCUS_CADENCE_CHOICES) {
      assert.equal((await setCadence(db, entry.id, choice)).cadence_days, choice);
    }
    assert.equal((await setCadence(db, entry.id, null)).cadence_days, null);
  });

  test('a missing value is a 400; a missing entry 404; a closed entry 409', async () => {
    const placeId = await newPlace();
    const { entry } = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    assert.equal((await rejection(setCadence(db, entry.id, undefined))).status, 400);
    assert.equal((await rejection(setCadence(db, 999999, 7))).status, 404);
    await removeFromList(db, entry.id, NIKKI);
    assert.equal((await rejection(setCadence(db, entry.id, 7))).status, 409);
  });
});

describe('test 10 - buildCandidatePool with forUserId', () => {
  test('candidates carry focus (whoever owns it) and forUserId; a pool place has focus null', async () => {
    const mine = await newPlace({ name: 'On Nikki\'s list' });
    const lisas = await newPlace({ name: 'On Lisa\'s list' });
    const pool = await newPlace({ name: 'In the pool' });
    const { entry: nikkiEntry } = await addToList(db, { placeId: mine, userId: NIKKI, byUserId: NIKKI });
    const { entry: lisaEntry } = await addToList(db, { placeId: lisas, userId: LISA, byUserId: LISA });
    await setCadence(db, lisaEntry.id, 14);

    const candidates = await buildCandidatePool(db, { today: TODAY, placeIds: [mine, lisas, pool], forUserId: NIKKI });
    const by = new Map(candidates.map((c) => [c.place.id, c]));
    assert.deepEqual(by.get(mine).focus, { entryId: nikkiEntry.id, userId: NIKKI, userName: 'Nikki Shasserre', cadenceDays: null });
    assert.deepEqual(by.get(lisas).focus, { entryId: lisaEntry.id, userId: LISA, userName: 'Lisa Marks', cadenceDays: 14 });
    assert.equal(by.get(pool).focus, null);
    for (const c of candidates) assert.equal(c.forUserId, NIKKI);
  });

  test('without forUserId (org-wide) focus is still attached and forUserId is null', async () => {
    const placeId = await newPlace();
    await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    const [c] = await buildCandidatePool(db, { today: TODAY, placeIds: [placeId] });
    assert.equal(c.focus.userId, NIKKI);
    assert.equal(c.forUserId, null);
  });

  test('a closed entry is not focus', async () => {
    const placeId = await newPlace();
    const { entry } = await addToList(db, { placeId, userId: NIKKI, byUserId: NIKKI });
    await removeFromList(db, entry.id, NIKKI);
    const [c] = await buildCandidatePool(db, { today: TODAY, placeIds: [placeId], forUserId: NIKKI });
    assert.equal(c.focus, null);
    assert.equal((await activeFocusByPlace(db, [placeId])).size, 0);
  });
});

describe('listForUser - the list and its numbers', () => {
  test('count, target, load per week, and the "said they don\'t refer" flag', async () => {
    // Bede's own list, so earlier tests' Nikki/Lisa entries don't leak in.
    const weekly = await newPlace({ name: 'Weekly One' });
    const biweekly = await newPlace({ name: 'Every Two Weeks' });
    const noRefer = await newPlace({ name: 'Says No', capacity_seed: 0, refers_to_homecare: false });
    const a = await addToList(db, { placeId: weekly, userId: BEDE, byUserId: BEDE });
    const b = await addToList(db, { placeId: biweekly, userId: BEDE, byUserId: BEDE });
    await addToList(db, { placeId: noRefer, userId: BEDE, byUserId: BEDE });
    await setCadence(db, b.entry.id, 14);
    // A removed entry is not on the list.
    const gone = await newPlace();
    const g = await addToList(db, { placeId: gone, userId: BEDE, byUserId: BEDE });
    await removeFromList(db, g.entry.id, BEDE);

    const list = await listForUser(db, BEDE, { today: TODAY });
    assert.equal(list.user_name, 'Bede Fulton');
    assert.equal(list.count, 3);
    assert.equal(list.target, schedulingConfig.FOCUS_LIST_TARGET);
    assert.equal(list.over_target, false);
    assert.equal(list.default_cadence_days, schedulingConfig.FOCUS_DEFAULT_CADENCE_DAYS);
    // Two on the default (7) and one on 14: 1 + 1 + 0.5 visits a week.
    assert.equal(list.load_per_week, 7 / 7 + 7 / 14 + 7 / 7);
    assert.equal(list.flagged, 1);
    assert.deepEqual(list.entries.map((e) => e.place_id), [weekly, biweekly, noRefer], 'in the order added');

    const byPlace = new Map(list.entries.map((e) => [e.place_id, e]));
    assert.equal(byPlace.get(weekly).id, a.entry.id);
    assert.equal(byPlace.get(weekly).cadence_is_default, true);
    assert.equal(byPlace.get(biweekly).effective_cadence_days, 14);
    assert.equal(byPlace.get(noRefer).said_no_referrals, true);
    assert.equal(byPlace.get(weekly).said_no_referrals, false);
    assert.ok(byPlace.get(weekly).standing, 'standing attached');
    assert.ok(byPlace.get(weekly).explain, 'explain attached');
  });

  test('the default cadence is read at call time, so a Settings change applies at once', async () => {
    const original = schedulingConfig.FOCUS_DEFAULT_CADENCE_DAYS;
    try {
      schedulingConfig.FOCUS_DEFAULT_CADENCE_DAYS = 14;
      const list = await listForUser(db, BEDE, { today: TODAY });
      const defaults = list.entries.filter((e) => e.cadence_is_default);
      assert.ok(defaults.length > 0);
      for (const e of defaults) assert.equal(e.effective_cadence_days, 14);
    } finally {
      schedulingConfig.FOCUS_DEFAULT_CADENCE_DAYS = original;
    }
  });

  test('an empty list, and an unknown rep', async () => {
    await db('users').insert({ id: 4, name: 'New Rep', email: 'new@test.local' });
    const list = await listForUser(db, 4, { today: TODAY });
    assert.equal(list.count, 0);
    assert.equal(list.load_per_week, 0);
    assert.deepEqual(list.entries, []);
    assert.equal((await rejection(listForUser(db, 999, { today: TODAY }))).status, 404);
  });
});
