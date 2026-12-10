// Route-level test for checkpoint 4's place-lifecycle hook: POST/PATCH must
// invalidate/enqueue the backfill queue (services/backfillQueue.js) exactly
// when the place's coordinates change, and DELETE must cascade to both
// place_distance and backfill_queue. Same require-cache-substitution harness
// as routes/visits.test.js - see that file's header for why it's necessary
// (routes/places.js does `const knex = require('../db/knex')` at module
// load time, no injectable `db` param).
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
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
  // Needed for the DELETE cascade test below - see knexfile.js's own
  // development pool hook, and placeCommitments.test.js's identical setup.
  pool: {
    afterCreate: (conn, done) => {
      conn.pragma('foreign_keys = ON');
      done(null, conn);
    },
  },
});
testKnex.extractId = (row) => (row && row.id ? row.id : row);

require.cache[dbKnexPath] = {
  id: dbKnexPath,
  filename: dbKnexPath,
  loaded: true,
  exports: testKnex,
};

const placesRouter = require('./places');
const { computeCapacityForPlace } = require('../services/capacity');
const schedulingConfig = require('../config/scheduling');

// 'YYYY-MM-DD' n days AFTER `dateStr`, UTC-safe - the mirror of the
// daysBefore helper capacity.test.js and referrals.test.js each keep locally.
// Needed here because the staleness cases have to look FORWARD from an
// observation the server just stamped with its own org-today.
function daysAfter(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(async (req, res, next) => {
    const userId = Number(req.headers['x-test-user-id']);
    if (!Number.isInteger(userId)) return res.status(401).json({ error: 'Not authenticated' });
    const user = await testKnex('users').where({ id: userId }).first();
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    req.user = user;
    next();
  });
  app.use('/api/places', placesRouter);
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    res.status(500).json({ error: err.message || 'Internal server error' });
  });
  return app;
}

let server;
let baseUrl;
const originalFetch = global.fetch;

before(async () => {
  await testKnex.migrate.latest();
  await testKnex('users').insert({ id: 1, name: 'Rep A', email: 'a@test.local' });

  const app = buildApp();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await testKnex.destroy();
});

afterEach(() => {
  global.fetch = originalFetch;
});

function okMatch(lat, lng) {
  return async () => ({ ok: true, json: async () => ({ result: { addressMatches: [{ coordinates: { x: lng, y: lat } }] } }) });
}
function noMatch() {
  return async () => ({ ok: true, json: async () => ({ result: { addressMatches: [] } }) });
}

// Tests below stub global.fetch to fake the server's OUTBOUND call to the
// Census geocoder - but these helpers make the test's OWN inbound call to
// the local test server, over the same global `fetch`. Using the captured
// originalFetch here keeps the two calls from colliding (the stub would
// otherwise intercept the request to our own server too).
function postAs(userId, body) {
  return originalFetch(`${baseUrl}/api/places`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user-id': String(userId) },
    body: JSON.stringify(body),
  });
}
function patchAs(userId, id, body) {
  return originalFetch(`${baseUrl}/api/places/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'x-test-user-id': String(userId) },
    body: JSON.stringify(body),
  });
}
function deleteAs(userId, id) {
  return originalFetch(`${baseUrl}/api/places/${id}`, {
    method: 'DELETE',
    headers: { 'x-test-user-id': String(userId) },
  });
}

// --- the qualification answer (2026-09-02) --------------------------------
//
// places.refers_to_homecare and capacity_observations.refers_to_homecare -
// the field that separates "refers a few times a year" (low capacity, KEPT)
// from "does not refer at all" (out of the route planner). Both store a
// monthly rate of 0, so every test here is really checking that the two never
// get read off the same number.
describe('POST /api/places/rate-capacity - the `Never` rating', () => {
  function rateAs(userId, entries) {
    return originalFetch(`${baseUrl}/api/places/rate-capacity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user-id': String(userId) },
      body: JSON.stringify(entries),
    });
  }

  test('`Never` writes the flag alongside a zero rate', async () => {
    const [id] = await testKnex('places').insert({ name: 'Second Baptist', category: 'Churches' }).returning('id');
    const placeId = testKnex.extractId(id);

    const res = await rateAs(1, [{ place_id: placeId, seed: 0, refers_to_homecare: false }]);
    assert.equal(res.status, 200);

    const row = await testKnex('places').where({ id: placeId }).first();
    assert.equal(row.capacity_seed, 0);
    assert.equal(Boolean(row.refers_to_homecare), false);
    assert.notEqual(row.refers_to_homecare, null, 'a real false, not left unanswered');
    assert.ok(row.capacity_seeded_at, 'rating a place stamps it out of the review queue');
  });

  test('re-rating a `Never` place clears the exclusion', async () => {
    // The failure this guards: if the client sent `seed` without
    // `refers_to_homecare`, the number would move and the place would stay
    // out of the planner forever, with a UI that says "Average". A mistaken
    // Never has to be fixable.
    const [id] = await testKnex('places').insert({ name: 'Recovered Clinic', category: 'Physicians', refers_to_homecare: false, capacity_seed: 0 }).returning('id');
    const placeId = testKnex.extractId(id);

    const res = await rateAs(1, [{ place_id: placeId, seed: 2, refers_to_homecare: null }]);
    assert.equal(res.status, 200);

    const row = await testKnex('places').where({ id: placeId }).first();
    assert.equal(row.capacity_seed, 2);
    assert.equal(row.refers_to_homecare, null, 'back to unasked, which reads as eligible');
  });

  test('a string is rejected rather than coerced', async () => {
    // 'false' is a truthy string. Coercing it would silently QUALIFY a place
    // the caller meant to exclude - the exact wrong direction to fail in.
    const [id] = await testKnex('places').insert({ name: 'Stringly Typed', category: 'Churches' }).returning('id');
    const placeId = testKnex.extractId(id);

    const res = await rateAs(1, [{ place_id: placeId, refers_to_homecare: 'false' }]);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /must be true, false, or null/);

    const row = await testKnex('places').where({ id: placeId }).first();
    assert.equal(row.refers_to_homecare, null, 'nothing written');
  });

  test('the resolved capacity marks it unqualified, and a rated Never never expires', async () => {
    const [id] = await testKnex('places').insert({ name: 'Elmwood Church', category: 'Churches' }).returning('id');
    const placeId = testKnex.extractId(id);
    await rateAs(1, [{ place_id: placeId, seed: 0, refers_to_homecare: false }]);

    const now = await computeCapacityForPlace(testKnex, placeId, { asOf: '2026-09-02' });
    assert.equal(now.qualified, false);
    // Ten years on, still excluded - a SEED has no staleness clock, unlike a
    // declared answer. Deliberate: the point of the rating is to drop places
    // without visiting them to confirm. Visibility is the mitigation, which
    // is why confidence stays 'unknown' and it keeps showing in the
    // needs-pre-qualification queue.
    const later = await computeCapacityForPlace(testKnex, placeId, { asOf: '2036-09-02' });
    assert.equal(later.qualified, false);
    assert.equal(later.confidence, 'unknown');
  });
});

describe('POST /api/places/:id/capacity-observations - a disqualifying answer', () => {
  test('records "does not refer" and expires after the staleness window', async () => {
    const [id] = await testKnex('places').insert({ name: 'Northside Funeral Home', category: 'Funeral Homes' }).returning('id');
    const placeId = testKnex.extractId(id);

    const res = await originalFetch(`${baseUrl}/api/places/${placeId}/capacity-observations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user-id': '1' },
      body: JSON.stringify({ monthly_referrals: 0, refers_to_homecare: false }),
    });
    assert.equal(res.status, 201);
    const observation = await res.json();
    assert.equal(Boolean(observation.refers_to_homecare), false);

    const observedAt = observation.observed_at;
    const fresh = await computeCapacityForPlace(testKnex, placeId, { asOf: observedAt });
    assert.equal(fresh.qualified, false);
    assert.equal(fresh.confidence, 'fresh');

    // THE ANNUAL RE-QUALIFICATION. Once the answer goes stale the exclusion
    // lifts, so the place returns to the exploration tier and can be asked
    // again. If this ever stops being true, one conversation buries a place
    // permanently: excluded -> never proposed -> never visited -> never
    // re-asked.
    const stale = daysAfter(observedAt, schedulingConfig.CAPACITY_STALE_DAYS + 1);
    const later = await computeCapacityForPlace(testKnex, placeId, { asOf: stale });
    assert.equal(later.confidence, 'stale');
    assert.equal(later.qualified, null, 'eligible again, to be re-asked');
  });
});

// --- GET /api/places list - the "Not qualified" filter/chip reads the
// COMPUTED answer, not the raw seed column (2026-09-02, caught in a browser
// pass, not the unit suite - see routes/places.js's own comment on
// capacity_qualified) --------------------------------------------------
describe('GET /api/places - capacity=not_qualified reads the computed answer', () => {
  function getAs(userId, query = '') {
    return originalFetch(`${baseUrl}/api/places${query}`, { headers: { 'x-test-user-id': String(userId) } });
  }

  test('a place disqualified by a DECLARED pre-qual answer shows up too, not only a rated Never', async () => {
    // The exact gap this locks in: places.refers_to_homecare (the seed) is
    // null here - only capacity_observations carries the answer, via the
    // "Add pre-qualification" -> "Doesn't refer" path, not the rating
    // screen's Never. Filtering on the raw column alone would silently drop
    // this place from the audit view.
    const [id] = await testKnex('places').insert({ name: 'GET Filter Declared No', category: 'Churches' }).returning('id');
    const placeId = testKnex.extractId(id);
    await testKnex('capacity_observations').insert({
      place_id: placeId, monthly_referrals: 0, source: 'manual', observed_at: '2026-09-01', refers_to_homecare: false,
    });

    const res = await getAs(1, '?capacity=not_qualified');
    assert.equal(res.status, 200);
    const places = await res.json(); // GET /api/places returns the array directly
    const names = places.map((p) => p.name);
    assert.ok(names.includes('GET Filter Declared No'), 'declared-no place must appear under the Not-qualified filter');

    const row = places.find((p) => p.name === 'GET Filter Declared No');
    assert.equal(row.capacity_qualified, false);
  });

  test('a not-qualified place is excluded from every real capacity-level filter', async () => {
    const [id] = await testKnex('places').insert({ name: 'GET Filter Level Exclusion', category: 'Rehabilitation Centers', capacity_seed: 5 }).returning('id');
    const placeId = testKnex.extractId(id);
    await testKnex('capacity_observations').insert({
      place_id: placeId, monthly_referrals: 0, source: 'manual', observed_at: '2026-09-01', refers_to_homecare: false,
    });

    // It resolves to a real level underneath (high, from the seed) - but a
    // disqualified place must not appear under that level's filter, or the
    // same place would double-count in both "High" and "Not qualified".
    const res = await getAs(1, '?capacity=high');
    const names = (await res.json()).map((p) => p.name);
    assert.ok(!names.includes('GET Filter Level Exclusion'), 'excluded from High even though its resolved level is high');
  });
});

describe('POST /api/places - geocode lifecycle hook', () => {
  beforeEach(async () => {
    await testKnex('backfill_queue').del();
    await testKnex('places').del();
  });

  test('a successfully geocoded address enqueues a fresh backfill_queue entry', async () => {
    global.fetch = okMatch(40.8136, -96.7026);
    const res = await postAs(1, { name: 'New Place', address: '123 O St', city: 'Lincoln', zip: '68508' });
    assert.equal(res.status, 201);
    const place = await res.json();

    const queued = await testKnex('backfill_queue').where({ place_id: place.id }).first();
    assert.ok(queued, 'the new place must be queued for backfill');
    assert.equal(queued.attempts, 0);
  });

  test('a place created with no address at all is never queued', async () => {
    const res = await postAs(1, { name: 'No Address Place' });
    assert.equal(res.status, 201);
    const place = await res.json();

    const queued = await testKnex('backfill_queue').where({ place_id: place.id }).first();
    assert.equal(queued, undefined);
  });

  test('an unrecognized address saved anyway (confirm_address) is not queued - there is no coordinate to backfill from', async () => {
    global.fetch = noMatch();
    const res = await postAs(1, { name: 'Bad Address Place', address: 'nowhere', confirm_address: true });
    assert.equal(res.status, 201);
    const place = await res.json();
    assert.equal(place.lat, null);

    const queued = await testKnex('backfill_queue').where({ place_id: place.id }).first();
    assert.equal(queued, undefined);
  });
});

describe('PATCH /api/places/:id - invalidate + re-enqueue on address change', () => {
  let placeId, otherPlaceId, thirdPlaceId;

  beforeEach(async () => {
    await testKnex('backfill_queue').del();
    await testKnex('place_distance').del();
    await testKnex('places').del();

    [placeId, otherPlaceId, thirdPlaceId] = await Promise.all(
      [
        { name: 'Moving Place', category: 'Hospice', lat: 40.81, lng: -96.70 },
        { name: 'Other Place', category: 'Hospice', lat: 40.82, lng: -96.71 },
        { name: 'Third Place', category: 'Hospice', lat: 40.83, lng: -96.72 },
      ].map(async (p) => {
        const [row] = await testKnex('places').insert(p).returning('id');
        return testKnex.extractId(row);
      })
    );

    // Cached distances touching the place under test (both directions), plus
    // one pair that doesn't involve it at all - the control for "only THIS
    // place's rows get dropped."
    await testKnex('place_distance').insert([
      { from_place_id: placeId, to_place_id: otherPlaceId, meters: 1000, seconds: 100 },
      { from_place_id: otherPlaceId, to_place_id: placeId, meters: 1000, seconds: 100 },
      { from_place_id: otherPlaceId, to_place_id: thirdPlaceId, meters: 2000, seconds: 200 },
    ]);
  });

  test('a successful re-geocode invalidates this place\'s cached rows (only) and enqueues a fresh backfill', async () => {
    global.fetch = okMatch(41.0, -97.0);
    const res = await patchAs(1, placeId, { address: '456 New St', city: 'Lincoln', zip: '68508' });
    assert.equal(res.status, 200);

    const touched = await testKnex('place_distance').where('from_place_id', placeId).orWhere('to_place_id', placeId);
    assert.equal(touched.length, 0, 'both directions involving the moved place must be gone');

    const control = await testKnex('place_distance').where({ from_place_id: otherPlaceId, to_place_id: thirdPlaceId }).first();
    assert.ok(control, 'a pair not involving the moved place must survive untouched');

    const queued = await testKnex('backfill_queue').where({ place_id: placeId }).first();
    assert.ok(queued, 'the place must be re-queued for a fresh backfill');
  });

  // Checkpoint 6 follow-up: address_changed_at (services/staleAddress.js's
  // only reader) must fire only on a genuine change, never on a re-save -
  // that's the whole reason it exists instead of reusing geocoded_at, which
  // bumps unconditionally (see the migration's header).
  test('a genuine address change stamps address_changed_at', async () => {
    global.fetch = okMatch(41.0, -97.0);
    const res = await patchAs(1, placeId, { address: '456 New St', city: 'Lincoln', zip: '68508' });
    assert.equal(res.status, 200);

    const place = await testKnex('places').where({ id: placeId }).first();
    assert.ok(place.address_changed_at, 'the first real address on this place is still a change from nothing');
  });

  test('re-submitting the identical address does not re-stamp address_changed_at', async () => {
    global.fetch = okMatch(41.0, -97.0);
    const first = await patchAs(1, placeId, { address: '456 New St', city: 'Lincoln', zip: '68508' });
    assert.equal(first.status, 200);
    const afterFirst = await testKnex('places').where({ id: placeId }).first();
    assert.ok(afterFirst.address_changed_at);
    const stampedAt = String(afterFirst.address_changed_at);

    const second = await patchAs(1, placeId, { address: '456 New St', city: 'Lincoln', zip: '68508' });
    assert.equal(second.status, 200);
    const afterSecond = await testKnex('places').where({ id: placeId }).first();

    assert.equal(String(afterSecond.address_changed_at), stampedAt, 'resubmitting the same address must not move the flag');
  });

  test('a failed re-geocode (confirm_address) still invalidates cached rows but does not enqueue', async () => {
    global.fetch = noMatch();
    const res = await patchAs(1, placeId, { address: 'nowhere', confirm_address: true });
    assert.equal(res.status, 200);
    const place = await res.json();
    assert.equal(place.lat, null);

    const touched = await testKnex('place_distance').where('from_place_id', placeId).orWhere('to_place_id', placeId);
    assert.equal(touched.length, 0, 'the old cached rows describe a location that no longer applies');

    const queued = await testKnex('backfill_queue').where({ place_id: placeId }).first();
    assert.equal(queued, undefined, 'nothing to backfill without a real coordinate');
  });

  test('patching a field unrelated to address touches neither the cache nor the queue', async () => {
    let fetchCalled = false;
    global.fetch = async () => { fetchCalled = true; return { ok: true, json: async () => ({ result: { addressMatches: [] } }) }; };

    const res = await patchAs(1, placeId, { notes: 'just a note' });
    assert.equal(res.status, 200);
    assert.equal(fetchCalled, false, 'no address field changed, so no re-geocode should happen at all');

    const touched = await testKnex('place_distance').where('from_place_id', placeId).orWhere('to_place_id', placeId);
    assert.equal(touched.length, 2, 'cached rows for this place must be untouched');

    const queued = await testKnex('backfill_queue').where({ place_id: placeId }).first();
    assert.equal(queued, undefined);

    const place = await testKnex('places').where({ id: placeId }).first();
    assert.equal(place.address_changed_at, null);
  });
});

describe('DELETE /api/places/:id - cascades to cached distances and any queued backfill', () => {
  let placeId, otherPlaceId, thirdPlaceId;

  beforeEach(async () => {
    await testKnex('backfill_queue').del();
    await testKnex('place_distance').del();
    await testKnex('places').del();

    [placeId, otherPlaceId, thirdPlaceId] = await Promise.all(
      [
        { name: 'Doomed Place', category: 'Hospice', lat: 40.81, lng: -96.70 },
        { name: 'Other Place', category: 'Hospice', lat: 40.82, lng: -96.71 },
        { name: 'Third Place', category: 'Hospice', lat: 40.83, lng: -96.72 },
      ].map(async (p) => {
        const [row] = await testKnex('places').insert(p).returning('id');
        return testKnex.extractId(row);
      })
    );

    await testKnex('place_distance').insert([
      { from_place_id: placeId, to_place_id: otherPlaceId, meters: 1000, seconds: 100 },
      { from_place_id: otherPlaceId, to_place_id: placeId, meters: 1000, seconds: 100 },
      { from_place_id: otherPlaceId, to_place_id: thirdPlaceId, meters: 2000, seconds: 200 },
    ]);
    await testKnex('backfill_queue').insert({ place_id: placeId });
  });

  test('deleting a place removes its place_distance rows (both directions) and its backfill_queue row, leaving unrelated rows alone', async () => {
    const res = await deleteAs(1, placeId);
    assert.equal(res.status, 204);

    const touched = await testKnex('place_distance').where('from_place_id', placeId).orWhere('to_place_id', placeId);
    assert.equal(touched.length, 0);

    const queued = await testKnex('backfill_queue').where({ place_id: placeId }).first();
    assert.equal(queued, undefined);

    const control = await testKnex('place_distance').where({ from_place_id: otherPlaceId, to_place_id: thirdPlaceId }).first();
    assert.ok(control, 'a pair not involving the deleted place must survive untouched');
  });
});

// --- All-star (focus-lists-spec.md §3.5, Phase 1) -------------------------
//
// is_key_account became is_all_star: same boolean, display only, no target.
// These pin the API side of the rename: the filter param, the default sort,
// the meta endpoint, and the Rate Capacity endpoint no longer taking the flag.
describe('All-star - the renamed flag on the places API', () => {
  function getAs(userId, pathAndQuery) {
    return originalFetch(`${baseUrl}/api/places${pathAndQuery}`, { headers: { 'x-test-user-id': String(userId) } });
  }
  function rateAs(userId, entries) {
    return originalFetch(`${baseUrl}/api/places/rate-capacity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user-id': String(userId) },
      body: JSON.stringify(entries),
    });
  }

  test('create and PATCH set is_all_star', async () => {
    const res = await postAs(1, { name: 'Prized On Create', category: 'Hospice', is_all_star: true });
    assert.equal(res.status, 201);
    const created = await res.json();
    assert.equal(Boolean((await testKnex('places').where({ id: created.id }).first()).is_all_star), true);

    const [id] = await testKnex('places').insert({ name: 'Prized By Patch', category: 'Hospice' }).returning('id');
    const placeId = testKnex.extractId(id);
    const patched = await patchAs(1, placeId, { is_all_star: true });
    assert.equal(patched.status, 200);
    assert.equal(Boolean((await testKnex('places').where({ id: placeId }).first()).is_all_star), true);
  });

  test('?allStar=1 returns only all-stars, and the default order puts them first', async () => {
    const onlyStars = await (await getAs(1, '?allStar=1')).json();
    assert.ok(onlyStars.length >= 2);
    assert.ok(onlyStars.every((p) => p.is_all_star), 'every row is an all-star');

    const all = await (await getAs(1, '')).json();
    const firstPlain = all.findIndex((p) => !p.is_all_star);
    assert.ok(firstPlain > 0, 'at least one all-star sorts ahead of the first plain place');
    assert.ok(all.slice(firstPlain).every((p) => !p.is_all_star), 'no all-star sorts after a plain place');
  });

  test('meta/filters reports allStarCount and no longer sends a target', async () => {
    const f = await (await getAs(1, '/meta/filters')).json();
    const n = Number((await testKnex('places').where({ is_all_star: true }).count({ n: '*' }).first()).n);
    assert.equal(f.allStarCount, n);
    assert.equal('keyAccountTarget' in f, false);
    assert.equal('keyAccountCount' in f, false);
  });

  test('rate-capacity no longer accepts the flag under either name', async () => {
    const [id] = await testKnex('places').insert({ name: 'Not Starred Here', category: 'Hospice' }).returning('id');
    const placeId = testKnex.extractId(id);
    for (const key of ['is_all_star', 'is_key_account']) {
      const res = await rateAs(1, [{ place_id: placeId, [key]: true }]);
      assert.equal(res.status, 400, `${key} alone changes nothing`);
    }
    // Alongside a real rating, the flag is ignored and the rating still lands.
    const res = await rateAs(1, [{ place_id: placeId, seed: 2, refers_to_homecare: null, is_all_star: true }]);
    assert.equal(res.status, 200);
    const row = await testKnex('places').where({ id: placeId }).first();
    assert.equal(row.capacity_seed, 2);
    assert.equal(Boolean(row.is_all_star), false);
  });
});
