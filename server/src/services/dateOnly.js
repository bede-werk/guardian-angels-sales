// A DB timestamp (string or Date, depending on driver - better-sqlite3 vs pg)
// reduced to a plain 'YYYY-MM-DD' date string, matching every other date
// field in the services.
//
// better-sqlite3 hands back a knex.fn.now()-defaulted timestamp column as a
// raw 'YYYY-MM-DD HH:MM:SS' string with no timezone marker - it's UTC, but
// nothing says so, and a bare `new Date(thatString)` parses it as LOCAL time.
// A place created at 21:12 Central becomes 02:12 the next UTC day, and
// .toISOString().slice(0,10) hands back tomorrow's date. Detecting that shape
// and treating it as the UTC instant it already is fixes it; anything else
// (an ISO string with its own timezone marker, a real Date from a driver that
// returns one) is safe to hand to `new Date` as-is.
//
// Lived inside services/capacity.js until 2026-09-04. The rotation's anchor
// date (schedulingEngine.js's standing()) is the third reader of
// places.created_at after capacity's exposure gate and staleAddress's
// toEpoch, which settled the "should this be shared" question that
// function's comment had left open.
function toDateOnly(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)) {
    return new Date(`${value.replace(' ', 'T')}Z`).toISOString().slice(0, 10);
  }
  return new Date(value).toISOString().slice(0, 10);
}

module.exports = { toDateOnly };
