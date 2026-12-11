// focus-lists-spec.md test 11 (DB): the Route Planner, run as a rep, never
// proposes another rep's focus places and leads with the rep's own; a manual
// plan or a Log a Visit at another rep's focus place still goes through and
// comes back carrying the informational "On Lisa's focus list" tag.
//
// Real HTTP through the real routers (same require-cache substitution as
// routes/focus.test.js). Generation runs the real optimizer path, which only
// reads the local distance cache (empty here, so haversine estimates) - no
// network.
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

const scheduleDraftsRouter = require('./scheduleDrafts');
const visitsRouter = require('./visits');

const NIKKI = 2;
const LISA = 3;
// A Monday well after the real org-today, so the manual-plan date checks and
// the planned-visit sweep leave these rows alone.
const PLAN_DATE = '2027-01-04';
const HOME = { lat: 40.8136, lng: -96.7026 };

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
  app.use('/api/schedule-drafts', scheduleDraftsRouter);
  app.use('/api/visits', visitsRouter);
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

// Every place in one region, all long overdue (created months before
// PLAN_DATE, never visited), so the only thing deciding who gets proposed
// what is the focus rule.
const P = {};
async function place(key, i) {
  const [row] = await testKnex('places').insert({
    name: `${key} place`,
    category: 'Hospice',
    region: 'Central',
    lat: HOME.lat + i * 0.002,
    lng: HOME.lng + i * 0.002,
    created_at: '2026-06-01 12:00:00',
  }).returning('id');
  P[key] = testKnex.extractId(row);
}

async function focus(placeKey, userId) {
  await testKnex('focus_list_entries').insert({ place_id: P[placeKey], place_name: `${placeKey} place`, user_id: userId, added_by: userId });
}

async function generate(userId) {
  const res = await call(userId, 'POST', '/api/schedule-drafts/generate', {
    today: PLAN_DATE,
    days: [{ date: PLAN_DATE, hoursPerDay: 8 }],
    homeBase: HOME,
    regenerate: true,
  });
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

before(async () => {
  await testKnex.migrate.latest();
  await testKnex('users').insert([
    { id: NIKKI, name: 'Nikki Shasserre', email: 'nikki@test.local' },
    { id: LISA, name: 'Lisa Marks', email: 'lisa@test.local' },
  ]);
  let i = 0;
  for (const key of ['lisaA', 'lisaB', 'nikkiA', 'pool1', 'pool2', 'pool3', 'lisaPlan', 'lisaLog']) await place(key, i++);
  await focus('lisaA', LISA);
  await focus('lisaB', LISA);
  await focus('nikkiA', NIKKI);
  await focus('lisaPlan', LISA);
  await focus('lisaLog', LISA);

  server = buildApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await testKnex.destroy();
});

describe('test 11 - Route Planner as a rep', () => {
  test('generate as Nikki never proposes Lisa\'s focus places, and explains Nikki\'s own as focus', async () => {
    const draft = await generate(NIKKI);
    const stops = draft.days[0].stops;
    const ids = stops.map((s) => s.place_id);
    for (const key of ['lisaA', 'lisaB', 'lisaPlan', 'lisaLog']) assert.ok(!ids.includes(P[key]), `${key} must not be proposed to Nikki`);
    assert.ok(ids.includes(P.pool1) && ids.includes(P.pool2) && ids.includes(P.pool3), 'the pool is still worked');
    assert.equal(stops.find((s) => s.place_id === P.nikkiA).explain.band, 'focus', 'the stored stop explains as focus for its owner');
    assert.equal(stops.find((s) => s.place_id === P.pool1).explain.band, 'due');
    assert.equal(stops.find((s) => s.place_id === P.nikkiA).explain.focus.mine, true);
  });

  test('suggestions for Nikki\'s day never offer Lisa\'s focus places either', async () => {
    const draft = await generate(NIKKI);
    // Free the day up so there is something to suggest.
    await testKnex('schedule_draft_stops').where({ draft_id: draft.id }).del();
    const res = await call(NIKKI, 'GET', `/api/schedule-drafts/${draft.id}/days/${PLAN_DATE}/suggestions?limit=20`);
    assert.equal(res.status, 200);
    const body = await res.json();
    const list = Array.isArray(body) ? body : body.suggestions;
    const ids = list.map((s) => s.place_id);
    assert.ok(ids.length > 0);
    for (const key of ['lisaA', 'lisaB', 'lisaPlan', 'lisaLog']) assert.ok(!ids.includes(P[key]), `${key} must not be suggested to Nikki`);
    assert.equal(list[0].place_id, P.nikkiA, 'my due focus place tops the suggestions');
  });

  test('generate as Lisa proposes Lisa\'s places and never Nikki\'s', async () => {
    const draft = await generate(LISA);
    const stops = draft.days[0].stops;
    const ids = stops.map((s) => s.place_id);
    assert.ok(!ids.includes(P.nikkiA));
    for (const key of ['lisaA', 'lisaB']) assert.ok(ids.includes(P[key]), `${key} should be proposed to Lisa`);
    assert.equal(stops.filter((s) => s.explain.band === 'focus').length, 4, 'all four of Lisa\'s due focus places, each explained as focus');
    assert.ok(ids.includes(P.pool1), 'and the pool fills the rest of the day');
  });
});

describe('test 11 - manual plan and Log a Visit at another rep\'s focus place', () => {
  test('a manual plan by Nikki at Lisa\'s place succeeds and carries the tag', async () => {
    const res = await call(NIKKI, 'POST', '/api/visits/manual', { place_id: P.lisaPlan, scheduled_date: '2027-01-06' });
    assert.equal(res.status, 201, await res.clone().text());
    const visit = await res.json();
    assert.equal(visit.user_id, NIKKI);
    assert.deepEqual(visit.focusOwnerWarning, { userId: LISA, userName: 'Lisa Marks' });
  });

  test('a Log a Visit by Nikki at Lisa\'s place succeeds and carries the tag', async () => {
    const res = await call(NIKKI, 'POST', '/api/visits', {
      place_id: P.lisaLog,
      user_id: NIKKI,
      scheduled_date: '2026-12-01',
      status: 'completed',
      encounters: [{ met_with_type: 'receptionist', outcome: 'materials_only' }],
    });
    assert.equal(res.status, 201, await res.clone().text());
    const visit = await res.json();
    assert.equal(visit.status, 'completed');
    assert.deepEqual(visit.focusOwnerWarning, { userId: LISA, userName: 'Lisa Marks' });
  });

  test('Lisa\'s own visit at her place carries no tag, and neither does a pool place', async () => {
    const own = await call(LISA, 'POST', '/api/visits/manual', { place_id: P.lisaB, scheduled_date: '2027-01-07' });
    assert.equal(own.status, 201, await own.clone().text());
    assert.equal((await own.json()).focusOwnerWarning, null);

    const pool = await call(NIKKI, 'POST', '/api/visits/manual', { place_id: P.pool3, scheduled_date: '2027-01-08' });
    assert.equal(pool.status, 201, await pool.clone().text());
    assert.equal((await pool.json()).focusOwnerWarning, null);
  });

  test('GET /api/visits/:id carries it too, so the visit opens with it', async () => {
    const row = await testKnex('visits').where({ place_id: P.lisaPlan }).first();
    const res = await call(NIKKI, 'GET', `/api/visits/${row.id}`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).focusOwnerWarning.userName, 'Lisa Marks');
  });
});
