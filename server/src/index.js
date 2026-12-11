// Guardian Angels Homecare - Sales Visit Scheduling API.
// This is the entry point: it wires together the Express app, mounts every
// route module under /api/*, and starts the HTTP server.
require('dotenv').config(); // loads server/.env into process.env
const express = require('express');
const cors = require('cors');
const path = require('path');
const knex = require('./db/knex');
const { importPlaces } = require('./scripts/import-excel');
const { drainQueue } = require('./services/backfillQueue');
const { createRoutingProvider } = require('./services/routingProvider');
const backfillQueueConfig = require('./config/backfillQueue');
const { startWatchdog } = require('./services/eventLoopWatchdog');

// Each of these files is an Express Router handling one resource/area of the API.
const places = require('./routes/places');
const visits = require('./routes/visits');
const scheduleDrafts = require('./routes/scheduleDrafts');
const dashboard = require('./routes/dashboard');
const users = require('./routes/users');
const people = require('./routes/people');
const referrals = require('./routes/referrals');
const categories = require('./routes/categories');
const settings = require('./routes/settings');
const focus = require('./routes/focus');
const auth = require('./routes/auth');
const requireAuth = require('./middleware/requireAuth'); // blocks a request unless it has a valid login token
const { loadSettings } = require('./services/settings'); // overlays the user's tunable overrides onto config/*.js

const app = express();
app.use(cors()); // allow the frontend (different port in dev) to call this API
app.use(express.json()); // parse JSON request bodies into req.body

// Simple health check - used by Railway/Heroku to confirm the server is alive.
app.get('/api/health', (req, res) => res.json({ ok: true, service: 'ga-sales-api' }));

// Auth routes are intentionally NOT behind requireAuth - you need to be able to
// hit /api/auth/login before you have a token to prove who you are.
app.use('/api/auth', auth);

// Every other route below requires a valid login token (see
// middleware/requireAuth.js) - applied once here, globally, rather than
// repeated on each individual mount below. Repeating it per-mount used to run
// it TWICE for any request that falls through one router into another (e.g.
// people.js's bare '/api' mount catching what places.js's '/api/places'
// mount didn't match) - a harmless extra DB lookup, but still wasteful.
app.use('/api', requireAuth);

app.use('/api/places', places);
app.use('/api/visits', visits);
app.use('/api/schedule-drafts', scheduleDrafts);
app.use('/api/dashboard', dashboard);
app.use('/api/users', users);
// people.js defines its own full paths (/places/:id/people, /people, /people/:id),
// so it's mounted at the bare '/api' prefix rather than a single resource prefix.
app.use('/api', people);
app.use('/api/referrals', referrals);
app.use('/api/categories', categories);
app.use('/api/settings', settings);
app.use('/api/focus', focus);

// In production, serve the built React app so a single service can host both.
if (process.env.NODE_ENV === 'production') {
  const clientDist = path.join(__dirname, '..', '..', 'client', 'dist');
  app.use(express.static(clientDist));
  // SPA fallback (Express 5 rejects the bare '*' path string, so use middleware).
  // Any GET that isn't an API call and doesn't match a static file gets index.html,
  // so React Router / client-side navigation works on a hard page refresh.
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

// Centralized error handler. Any route that calls next(err) (see the routes'
// try/catch blocks) ends up here instead of crashing the server.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

const PORT = process.env.PORT || 4000;
const isProd = process.env.NODE_ENV === 'production';

// On first boot with an empty database, load the bundled spreadsheet.
// Runs in the background after the server is already listening, so the app
// comes up immediately and Railway's health check passes.
async function seedIfEmpty() {
  try {
    const { c } = await knex('places').count({ c: '*' }).first();
    if (Number(c) === 0) {
      console.log('Empty database detected - seeding from bundled spreadsheet…');
      await importPlaces();
      console.log('Seeding complete.');
    }
  } catch (err) {
    console.error('Auto-seed failed (server still running):', err.message);
  }
}

// In-process worker for the incremental distance backfill (see
// services/backfillQueue.js and services/localOsrmProvider.js's headers for
// why this is an interval check rather than a standing OSRM process): wakes
// up periodically, and only touches OSRM at all if the queue actually has
// due work. Never throws - a bad OSRM_DATA_PATH or a transient failure must
// log and wait for the next tick, not take the server down (drainQueue
// itself already swallows per-attempt failures into the queue's retry
// bookkeeping; this catch is for anything even drainQueue didn't expect).
const routingProvider = createRoutingProvider();
function startBackfillWorker() {
  const intervalMs = backfillQueueConfig.DRAIN_INTERVAL_MINUTES * 60 * 1000;
  setInterval(async () => {
    try {
      const result = await drainQueue({ db: knex, provider: routingProvider });
      if (result.processed > 0) {
        console.log(`Backfill queue: ${result.succeeded} succeeded, ${result.failed} failed of ${result.processed} processed.`);
      }
    } catch (err) {
      console.error('Backfill queue drain failed (worker still running):', err.message);
    }
  }, intervalMs).unref(); // unref so a pending timer never keeps the process alive on its own
}

// Boots the server: runs migrations (production only), starts listening, then
// kicks off the background auto-seed (production only, and only if empty).
async function start() {
  // In production the database is only reachable at runtime (not during the build),
  // so migrations run here rather than in a build/pre-deploy step.
  if (isProd) {
    console.log('Running database migrations…');
    await knex.migrate.latest();
  }
  // Overlay the user's saved tunables onto the config modules BEFORE the
  // first request can be served, so no request is ever answered with the
  // shipped defaults when the user has overridden them. Failures here are
  // logged and swallowed inside loadSettings - a bad settings row must never
  // be the reason the app won't start.
  const { applied, skipped } = await loadSettings();
  if (applied || skipped) console.log(`Settings: ${applied} override(s) applied${skipped ? `, ${skipped} skipped` : ''}.`);

  app.listen(PORT, () => {
    console.log(`GA Sales API listening on http://localhost:${PORT}`);
    if (isProd) seedIfEmpty();
    startBackfillWorker();
    // Last line of defence, not a fix: if anything ever blocks the event loop
    // for good, kill the process so the supervisor restarts it instead of
    // leaving a listening-but-dead server up. See eventLoopWatchdog.js.
    if (startWatchdog()) console.log('Event-loop watchdog armed.');
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});

module.exports = app; // exported mainly so tests could import the app without starting a real server
