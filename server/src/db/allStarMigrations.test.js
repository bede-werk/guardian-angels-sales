// focus-lists-spec.md test 13: migrations F (20261210000000, rename
// is_key_account -> is_all_star) and G (20261210010000, clear is_all_star).
//
// Lives here rather than beside the migrations because knex loads every .js
// file in src/migrations as a migration.
//
// Same approach as relationship.test.js's visit/encounter split test:
// migrate to latest, step back one migration at a time until the pre-F
// schema is in place, seed it, then step forward one migration at a time and
// check what each step did.
//
// The counts-and-links checks are the dropColumn-hazard guard
// (reference_sqlite_dropcolumn_hazard): people, referrals and visits all
// reference places ON DELETE SET NULL, so a migration that rebuilt the places
// table would null every one of those links even though the row counts stayed
// the same. RENAME COLUMN does not rebuild, and this proves it on real FKs.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const knexLib = require('knex');

function memoryDb() {
  return knexLib({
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
}

const PLACES = [
  { id: 1, name: 'Aging Partners', category: 'Community Partners', flagged: true },
  { id: 2, name: 'Bryan Medical Center West Campus', category: 'Hospitals', flagged: true },
  { id: 3, name: 'Gateway Vista', category: 'Assisted Living', flagged: true },
  { id: 4, name: 'Bridge to Better Living', category: 'Assisted Living', flagged: false },
  { id: 5, name: 'Oasis', category: 'Assisted Living', flagged: false },
];
const FLAGGED_IDS = PLACES.filter((p) => p.flagged).map((p) => p.id);

async function counts(db) {
  const n = async (table) => Number((await db(table).count({ n: '*' }).first()).n);
  return { places: await n('places'), people: await n('people'), referrals: await n('referrals'), visits: await n('visits') };
}

// Every child row's place_id, keyed by its own id. Equal before and after
// means no link was nulled or moved.
async function placeLinks(db) {
  const out = {};
  for (const table of ['people', 'referrals', 'visits']) {
    out[table] = await db(table).select('id', 'place_id').orderBy('id');
  }
  return out;
}

async function flaggedIds(db, column) {
  return (await db('places').where(column, true).orderBy('id').pluck('id')).map(Number);
}

// Runs one migrate.up() and returns whatever it console.logged.
async function upCapturingLog(db) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await db.migrate.up();
  } finally {
    console.log = original;
  }
  return lines;
}

describe('migrations F and G - Key account becomes an empty All-star flag', () => {
  let db;
  let before0;
  let links0;

  before(async () => {
    db = memoryDb();
    await db.migrate.latest();
    // Step back until F is undone. A loop rather than a fixed count of
    // down() calls, so it stays correct when later migrations land after G.
    for (let i = 0; i < 20 && !(await db.schema.hasColumn('places', 'is_key_account')); i++) {
      await db.migrate.down();
    }
    assert.equal(await db.schema.hasColumn('places', 'is_key_account'), true, 'must be sitting on the pre-F schema');
    assert.equal(await db.schema.hasColumn('places', 'is_all_star'), false);

    await db('users').insert({ id: 1, name: 'Test Rep', email: 'rep@test.local' });
    await db('places').insert(PLACES.map(({ flagged, ...p }) => ({ ...p, is_key_account: flagged })));
    await db('people').insert([
      { id: 10, name: 'Person at Aging Partners', place_id: 1 },
      { id: 11, name: 'Person at Bridge', place_id: 4 },
      { id: 12, name: 'Person at Oasis', place_id: 5 },
    ]);
    await db('referrals').insert([
      { id: 20, place_id: 1, person_id: 10, user_id: 1, referral_date: '2026-11-01' },
      { id: 21, place_id: 4, person_id: 11, user_id: 1, referral_date: '2026-11-02' },
      { id: 22, place_id: 5, person_id: 12, user_id: 1, referral_date: '2026-11-03' },
      { id: 23, place_id: 2, person_id: null, user_id: 1, referral_date: '2026-11-04' },
    ]);
    await db('visits').insert([
      { id: 30, place_id: 1, user_id: 1, status: 'completed', scheduled_date: '2026-11-05' },
      { id: 31, place_id: 3, user_id: 1, status: 'completed', scheduled_date: '2026-11-06' },
      { id: 32, place_id: 4, user_id: 1, status: 'planned', scheduled_date: '2026-12-15' },
    ]);

    before0 = await counts(db);
    links0 = await placeLinks(db);
    assert.deepEqual(await flaggedIds(db, 'is_key_account'), FLAGGED_IDS);
  });

  after(async () => {
    await db.destroy();
  });

  describe('F - rename', () => {
    let log;
    before(async () => {
      log = await upCapturingLog(db);
    });

    test('the column is renamed, not added beside the old one', async () => {
      assert.equal(await db.schema.hasColumn('places', 'is_all_star'), true);
      assert.equal(await db.schema.hasColumn('places', 'is_key_account'), false);
    });

    test('every value is kept: the same places carry the flag under the new name', async () => {
      assert.deepEqual(await flaggedIds(db, 'is_all_star'), FLAGGED_IDS);
      assert.ok(log.some((l) => l.includes('20261210000000') && l.includes(`${FLAGGED_IDS.length} place(s)`)), log.join('\n'));
    });

    test('places, people, referrals and visits counts unchanged, and no place link nulled', async () => {
      assert.deepEqual(await counts(db), before0);
      assert.deepEqual(await placeLinks(db), links0);
    });
  });

  describe('G - clear', () => {
    let log;
    before(async () => {
      log = await upCapturingLog(db);
    });

    test('every row is cleared', async () => {
      assert.deepEqual(await flaggedIds(db, 'is_all_star'), []);
    });

    test('each row it changed is logged by id and name, and no other row is', () => {
      for (const p of PLACES) {
        const logged = log.some((l) => l.includes(`place ${p.id} ${p.name}`));
        assert.equal(logged, p.flagged, `${p.name}: logged=${logged}, flagged=${p.flagged}`);
      }
      assert.ok(log.some((l) => l.includes(`cleared is_all_star on ${FLAGGED_IDS.length} place(s)`)), log.join('\n'));
    });

    test('places, people, referrals and visits counts unchanged, and no place link nulled', async () => {
      assert.deepEqual(await counts(db), before0);
      assert.deepEqual(await placeLinks(db), links0);
    });
  });

  describe('down', () => {
    test("G's down is a no-op: the old list does not come back", async () => {
      await db.migrate.down();
      assert.equal(await db.schema.hasColumn('places', 'is_all_star'), true);
      assert.deepEqual(await flaggedIds(db, 'is_all_star'), []);
    });

    test("F's down renames back, keeping the (now cleared) values and every link", async () => {
      await db.migrate.down();
      assert.equal(await db.schema.hasColumn('places', 'is_key_account'), true);
      assert.equal(await db.schema.hasColumn('places', 'is_all_star'), false);
      assert.deepEqual(await flaggedIds(db, 'is_key_account'), []);
      assert.deepEqual(await counts(db), before0);
      assert.deepEqual(await placeLinks(db), links0);
    });
  });
});
