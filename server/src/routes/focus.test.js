// HTTP side of focus lists (focus-lists-spec.md §5): /api/focus, the places
// `focus` filter and field (test 14), and what deleting a place does to its
// focus history. The service rules themselves are covered in
// services/focusLists.test.js; this checks status codes, bodies and wiring.
//
// Same require-cache substitution harness as routes/places.test.js.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const knexLib = require('knex');
const express = require('express');

const dbKnexPath = require.resolve('../db/knex');
const testKnex = knexLib({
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
testKnex.extractId = (row) => (row && row.id ? row.id : row);
require.cache[dbKnexPath] = { id: dbKnexPath, filename: dbKnexPath, loaded: true, exports: testKnex };

const focusRouter = require('./focus');
const placesRouter = require('./places');

const BEDE = 1;
const NIKKI = 2;
const LISA = 3;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(async (req, res, next) => {
    const userId = Number(req.headers['x-test-user-id']);
    const user = Number.isInteger(userId) ? await testKnex('users').where({ id: userId }).first() : null;
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    req.user = user;
    next();
  });
  app.use('/api/focus', focusRouter);
  app.use('/api/places', placesRouter);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(500).json({ error: err.message || 'Internal server error' }));
  return app;
}

let server;
let baseUrl;

function call(userId, method, url, body) {
  return fetch(`${baseUrl}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-test-user-id': String(userId) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

let placeSeq = 500;
async function newPlace(overrides = {}) {
  const id = placeSeq++;
  await testKnex('places').insert({ id, name: `Place ${id}`, category: 'Hospice', ...overrides });
  return id;
}

before(async () => {
  await testKnex.migrate.latest();
  await testKnex('users').insert([
    { id: BEDE, name: 'Bede Fulton', email: 'bede@test.local' },
    { id: NIKKI, name: 'Nikki Shasserre', email: 'nikki@test.local' },
    { id: LISA, name: 'Lisa Marks', email: 'lisa@test.local' },
  ]);
  server = buildApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await testKnex.destroy();
});

describe('GET /api/focus/place/:placeId', () => {
  test('names the owner of a place on a list, and null for a pool place', async () => {
    const onList = await newPlace();
    const pool = await newPlace();
    await call(LISA, 'POST', '/api/focus', { place_id: onList });
    const res = await call(NIKKI, 'GET', `/api/focus/place/${onList}`);
    assert.equal(res.status, 200);
    const { focus } = await res.json();
    assert.equal(focus.user_id, LISA);
    assert.equal(focus.user_name, 'Lisa Marks');
    assert.equal(focus.cadence_days, null);
    assert.ok(focus.entry_id);
    assert.deepEqual(await (await call(NIKKI, 'GET', `/api/focus/place/${pool}`)).json(), { focus: null });
    assert.equal((await call(NIKKI, 'GET', '/api/focus/place/abc')).status, 400);
  });
});

describe('/api/focus', () => {
  test('POST defaults to my own list: 201 when opened, 200 when already there', async () => {
    const placeId = await newPlace();
    const first = await call(NIKKI, 'POST', '/api/focus', { place_id: placeId });
    assert.equal(first.status, 201);
    const body = await first.json();
    assert.equal(body.entry.user_id, NIKKI);
    assert.equal(body.created, true);

    const again = await call(NIKKI, 'POST', '/api/focus', { place_id: placeId });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).entry.id, body.entry.id);
  });

  test('any rep can set another rep\'s list, and added_by records who did', async () => {
    const placeId = await newPlace();
    const res = await call(BEDE, 'POST', '/api/focus', { place_id: placeId, user_id: LISA });
    assert.equal(res.status, 201);
    const { entry } = await res.json();
    assert.equal(entry.user_id, LISA);
    assert.equal(entry.added_by, BEDE);
  });

  test('a place on someone else\'s list: 409 with the owner, then move: true moves it', async () => {
    const placeId = await newPlace();
    await call(NIKKI, 'POST', '/api/focus', { place_id: placeId });

    const conflict = await call(LISA, 'POST', '/api/focus', { place_id: placeId });
    assert.equal(conflict.status, 409);
    const cbody = await conflict.json();
    assert.equal(cbody.owner.user_id, NIKKI);
    assert.equal(cbody.owner.user_name, 'Nikki Shasserre');

    // Only a literal `true` moves; a truthy string does not.
    assert.equal((await call(LISA, 'POST', '/api/focus', { place_id: placeId, move: 'yes' })).status, 409);

    const moved = await call(LISA, 'POST', '/api/focus', { place_id: placeId, move: true });
    assert.equal(moved.status, 201);
    const mbody = await moved.json();
    assert.equal(mbody.entry.user_id, LISA);
    assert.equal(mbody.moved_from.user_id, NIKKI);
  });

  test('POST validation: missing place is 400, unknown place 404', async () => {
    assert.equal((await call(NIKKI, 'POST', '/api/focus', {})).status, 400);
    assert.equal((await call(NIKKI, 'POST', '/api/focus', { place_id: 99999 })).status, 404);
  });

  test('PATCH sets a choice or resets with null; anything else is a 400', async () => {
    const placeId = await newPlace();
    const { entry } = await (await call(NIKKI, 'POST', '/api/focus', { place_id: placeId })).json();
    assert.equal((await call(NIKKI, 'PATCH', `/api/focus/${entry.id}`, { cadence_days: 10 })).status, 400);
    assert.equal((await call(NIKKI, 'PATCH', `/api/focus/${entry.id}`, {})).status, 400, 'cadence_days is required');
    const set = await call(NIKKI, 'PATCH', `/api/focus/${entry.id}`, { cadence_days: 21 });
    assert.equal(set.status, 200);
    assert.equal((await set.json()).cadence_days, 21);
    const reset = await call(NIKKI, 'PATCH', `/api/focus/${entry.id}`, { cadence_days: null });
    assert.equal((await reset.json()).cadence_days, null);
    assert.equal((await call(NIKKI, 'PATCH', '/api/focus/999999', { cadence_days: 7 })).status, 404);
  });

  test('DELETE closes the entry and keeps the row', async () => {
    const placeId = await newPlace();
    const { entry } = await (await call(NIKKI, 'POST', '/api/focus', { place_id: placeId })).json();
    const res = await call(LISA, 'DELETE', `/api/focus/${entry.id}`);
    assert.equal(res.status, 200);
    const closed = await res.json();
    assert.ok(closed.removed_at);
    assert.equal(closed.removed_by, LISA);
    assert.ok(await testKnex('focus_list_entries').where({ id: entry.id }).first(), 'never deleted');
    assert.equal((await call(LISA, 'DELETE', '/api/focus/999999')).status, 404);
  });

  test('GET returns my list by default, or another rep\'s with ?user_id=', async () => {
    const mine = await call(NIKKI, 'GET', '/api/focus');
    assert.equal(mine.status, 200);
    const list = await mine.json();
    assert.equal(list.user_id, NIKKI);
    assert.ok(list.entries.every((e) => typeof e.place_id === 'number'));
    assert.equal(list.count, list.entries.length);

    const lisas = await (await call(NIKKI, 'GET', `/api/focus?user_id=${LISA}`)).json();
    assert.equal(lisas.user_id, LISA);
    assert.equal(lisas.user_name, 'Lisa Marks');

    assert.equal((await call(NIKKI, 'GET', '/api/focus?user_id=999')).status, 404);
    assert.equal((await call(NIKKI, 'GET', '/api/focus?user_id=abc')).status, 400);
  });
});

// Test 14. A fresh set of places with a known layout, matched by name prefix
// so the earlier tests' entries don't matter.
describe('test 14 - GET /api/places?focus=', () => {
  let nikkis;
  let lisas;
  let pooled;
  let removed;

  before(async () => {
    nikkis = await newPlace({ name: 'T14 Nikki' });
    lisas = await newPlace({ name: 'T14 Lisa' });
    pooled = await newPlace({ name: 'T14 Pool' });
    removed = await newPlace({ name: 'T14 Removed' });
    await call(NIKKI, 'POST', '/api/focus', { place_id: nikkis });
    const lisaEntry = (await (await call(LISA, 'POST', '/api/focus', { place_id: lisas })).json()).entry;
    await call(LISA, 'PATCH', `/api/focus/${lisaEntry.id}`, { cadence_days: 14 });
    const gone = (await (await call(NIKKI, 'POST', '/api/focus', { place_id: removed })).json()).entry;
    await call(NIKKI, 'DELETE', `/api/focus/${gone.id}`);
  });

  async function idsFor(userId, focus) {
    const res = await call(userId, 'GET', `/api/places?search=T14&focus=${focus}`);
    assert.equal(res.status, 200);
    return (await res.json()).map((p) => p.id).sort((a, b) => a - b);
  }

  test('mine', async () => {
    assert.deepEqual(await idsFor(NIKKI, 'mine'), [nikkis]);
    assert.deepEqual(await idsFor(LISA, 'mine'), [lisas]);
    assert.deepEqual(await idsFor(BEDE, 'mine'), []);
  });

  test('any', async () => {
    assert.deepEqual(await idsFor(BEDE, 'any'), [nikkis, lisas].sort((a, b) => a - b));
  });

  test('none: the shared pool, including a place whose entry was closed', async () => {
    assert.deepEqual(await idsFor(BEDE, 'none'), [pooled, removed].sort((a, b) => a - b));
  });

  test('a rep id', async () => {
    assert.deepEqual(await idsFor(BEDE, String(LISA)), [lisas]);
    assert.deepEqual(await idsFor(BEDE, String(NIKKI)), [nikkis]);
  });

  test('an unknown value is a 400, not an unfiltered list', async () => {
    assert.equal((await call(BEDE, 'GET', '/api/places?focus=everyone')).status, 400);
  });

  test('every row carries `focus`: owner and cadence, or null', async () => {
    const rows = await (await call(BEDE, 'GET', '/api/places?search=T14')).json();
    const by = new Map(rows.map((p) => [p.id, p]));
    assert.deepEqual(by.get(nikkis).focus, { user_id: NIKKI, user_name: 'Nikki Shasserre', cadence_days: null });
    assert.deepEqual(by.get(lisas).focus, { user_id: LISA, user_name: 'Lisa Marks', cadence_days: 14 });
    assert.equal(by.get(pooled).focus, null);
    assert.equal(by.get(removed).focus, null);
  });

  test('GET /api/places/:id carries focus with its entry id', async () => {
    const detail = await (await call(BEDE, 'GET', `/api/places/${lisas}`)).json();
    const entry = await testKnex('focus_list_entries').where({ place_id: lisas }).whereNull('removed_at').first();
    assert.deepEqual(detail.focus, { user_id: LISA, user_name: 'Lisa Marks', cadence_days: 14, entry_id: entry.id, default_cadence_days: 7 });
    const poolDetail = await (await call(BEDE, 'GET', `/api/places/${pooled}`)).json();
    assert.equal(poolDetail.focus, null);
  });
});

// Bede's call, 2026-12-10: deleting a place detaches its focus history, like
// visits, rather than blocking the delete (the spec's original RESTRICT).
describe('DELETE /api/places/:id with focus history', () => {
  test('closes the active entry, snapshots the current name, and detaches every entry', async () => {
    const placeId = await newPlace({ name: 'Old Name' });
    const old = (await (await call(NIKKI, 'POST', '/api/focus', { place_id: placeId })).json()).entry;
    await call(NIKKI, 'DELETE', `/api/focus/${old.id}`);
    const live = (await (await call(LISA, 'POST', '/api/focus', { place_id: placeId })).json()).entry;
    await testKnex('places').where({ id: placeId }).update({ name: 'Renamed Clinic' });

    const res = await call(BEDE, 'DELETE', `/api/places/${placeId}`);
    assert.equal(res.status, 204);
    assert.equal(await testKnex('places').where({ id: placeId }).first(), undefined);

    const rows = await testKnex('focus_list_entries').whereIn('id', [old.id, live.id]).orderBy('id');
    assert.equal(rows.length, 2, 'history kept');
    for (const r of rows) {
      assert.equal(r.place_id, null, 'detached');
      assert.equal(r.place_name, 'Renamed Clinic', 'snapshot refreshed to the name at deletion');
      assert.ok(r.removed_at, 'closed');
    }
    const closedByDelete = rows.find((r) => r.id === live.id);
    assert.equal(closedByDelete.removed_by, BEDE);

    // Lisa's list no longer shows it.
    const lisas = await (await call(LISA, 'GET', '/api/focus')).json();
    assert.ok(!lisas.entries.some((e) => e.id === live.id));
  });
});
