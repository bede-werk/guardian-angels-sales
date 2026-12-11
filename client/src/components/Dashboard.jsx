import React, { useEffect, useState, useCallback } from 'react';
import { api, formatDate, suppressionNote, navigateRouteUrl, VISIT_TYPE_LABELS } from '../api';
import EmptyState from './ui/EmptyState';
import Button from './ui/Button';
import PlaceDetail from './PlaceDetail';
import PersonDetail from './PersonDetail';
import UpcomingVisitDetailModal from './UpcomingVisitDetailModal';
import VisitLogModal from './VisitLogModal';
import PlannedDayModal from './PlannedDayModal';
import CompletedVisitsModal from './CompletedVisitsModal';
import SkippedVisitsModal from './SkippedVisitsModal';
import VisitDetailModal from './VisitDetailModal';
import ResolvedVisitDetailModal from './ResolvedVisitDetailModal';
import ReferralDetailModal from './ReferralDetailModal';
import ReferralModal from './ReferralModal';
import { getCurrentPosition } from '../geolocation';
import { useTunables } from '../hooks/useTunables';
import { DueChip, CategoryChip } from './ui/Chip';
import { whyLine, whatLine } from '../rotation';
import PayerMix from './ui/PayerMix';
import FocusListCard from './FocusListCard';
import { REFERRAL_CLASS_LABELS } from '../api';

// The five things the dashboard answers, in the order it answers them
// (2026-08-18, replacing the old two-card "completed this week + never
// visited" screen):
//
//   1. Today                - what the next few hours look like
//   2. This week            - whether the week is on track
//   3. Commitments due      - promises that are about to come due, or already have
//   4. Recent referrals     - what the work is actually producing
//   5. Top referral partners- who is producing it
//
// One request drives all five: GET /api/dashboard (server/src/routes/
// dashboard.js), which is also where the scoping rules live - 1 and 2 are
// this rep's own day and week, 3, 4 and 5 are org-wide.
//
// Like every other tab, this is a normal, fully-interactive page - nothing
// about being "the dashboard" makes it read-only. The Today card's "View
// all stops" link already opens the same full-featured PlannedDayModal
// VisitsCalendar's own day drill-down uses (log/snooze/edit/delete a visit,
// whole-day Edit/Discard), and there's no reason a future card here
// couldn't do the same. Most rows today just link out to the screen that
// owns the thing they name (PlaceDetail, PersonDetail, the Calendar tab)
// because building each one inline hasn't been worth it yet, not because
// of some rule against it.

// Sun..Sat initials for the week strip - matches the server's calendarWeekDates()
// (dashboardMetrics.js), which returns the days in that order. Single letters,
// because the strip is seven columns inside one card and even "Mon" wraps at
// narrow widths.
const DOW_INITIALS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

// A commitment's due-ness as a short phrase, plus which chip class carries
// it. days_out is signed and comes from the server (negative = overdue) so
// this never re-derives "is it late" from a date compare that could disagree
// with the server's notion of today.
function dueLabel(daysOut) {
  if (daysOut < 0) return { text: daysOut === -1 ? 'Overdue by 1 day' : `Overdue by ${-daysOut} days`, tone: 'overdue' };
  if (daysOut === 0) return { text: 'Due today', tone: 'today' };
  if (daysOut === 1) return { text: 'Tomorrow', tone: 'soon' };
  if (daysOut <= 7) return { text: `In ${daysOut} days`, tone: 'soon' };
  return { text: `In ${daysOut} days`, tone: 'later' };
}

// How many missing-address places the caveat names before it stops listing
// them. The line is one nowrap row in a fixed amount of reserved space (see
// .dash-nav-caveat), and place names here run long ("Homewood at Frederick
// Rehabilitation Center"), so two is where naming them stops being the
// short version and starts being the list. Past that it says how many.
const MAX_NAMED_NO_ADDRESS = 2;

// The caveat under the Navigate button. Two unrelated things can keep a stop
// out of that link, and the line has to name the right one: Google Maps' cap
// on a single link (nothing anyone can do about it) versus a stop with no
// address on file. They used to share one count, so a 3-stop day with one
// address missing claimed the day was too long for Maps.
//
// The missing-address half NAMES the places and links them straight to
// PlaceDetail, because it is the only half a rep can act on and the address
// field is one modal away. Not every such stop is openable: place deletion
// is ON DELETE SET NULL (detach-not-delete), so a planned stop can outlive
// its place - keeping visits.place_name as a snapshot but having no place
// left to open. That is the same split the commitments card below makes
// with its own `openable`, and it renders the same way (plain text, no
// link). A detached stop is in fact the likeliest one to land here at all,
// since every real place currently on file does have an address.
//
// Renders ONE line: .dash-nav-caveat is absolutely positioned into a single
// line's worth of reserved space (styles.css - that reservation is what
// keeps the Navigate button from shifting on days that have a caveat), so
// the rare day that trips both joins them rather than stacking.
function NavCaveat({ nav, onOpenPlace }) {
  const capped = nav.overCap > 0;
  const missing = nav.noAddressStops;
  if (!capped && missing.length === 0) return null;

  const named = missing.slice(0, MAX_NAMED_NO_ADDRESS);
  const unnamed = missing.length - named.length;

  return (
    <div className="muted tiny dash-nav-caveat">
      {capped && <>Only the first {nav.included} of {nav.included + nav.overCap} stops fit in one Maps trip</>}
      {capped && missing.length > 0 && ' · '}
      {missing.length > 0 && (
        <>
          {named.map((stop, i) => (
            <React.Fragment key={stop.visit_id}>
              {i > 0 && ', '}
              {stop.place_id != null ? (
                <button type="button" className="link-button" onClick={() => onOpenPlace(stop.place_id)}>
                  {stop.name}
                </button>
              ) : (
                stop.name || 'A removed place'
              )}
            </React.Fragment>
          ))}
          {unnamed > 0 && ` and ${unnamed} more`}
          {' '}left out. No address on file
        </>
      )}
    </div>
  );
}

// The Today card's "Next visit" - a small card, not a link, since this is
// the single most load-bearing fact on the whole dashboard and it deserves
// more visual weight than a line of underlined text. Shows the visit TYPE
// (what kind of stop this is) rather than the city - the city is already
// implied ("today's route"), where the visit type tells you something you
// don't already know just from the place's name. Clicking it opens the
// VISIT (UpcomingVisitDetailModal), not the place - every stop here always
// has a real visit_id behind it (unlike place_id, which a detach can null
// out), so unlike the old place-opening version this never needs a
// non-interactive fallback card.
function StopLine({ label, stop, onOpenVisit, loading }) {
  if (!stop) return null;
  // A manually-created ad hoc visit can carry no visit_type at all (blank,
  // not just untyped) - falling back to a generic "Visit" (the same word
  // PlannedDayModal and the rest of the app use for an untyped stop) rather
  // than dropping the line entirely, so the card is never silently missing
  // its second line and the two surfaces don't disagree on the same stop.
  const visitType = VISIT_TYPE_LABELS[stop.visit_type] || 'Visit';
  return (
    <div className="dash-next-visit">
      <div className="dash-fact-label">{label}</div>
      <button type="button" className="dash-stop-card" disabled={loading} onClick={() => onOpenVisit(stop.visit_id)}>
        <div className="dash-stop-name">{stop.name}</div>
        <div className="muted tiny">{visitType}</div>
      </button>
    </div>
  );
}

export default function Dashboard({ date, userId, onNavigateToPlanner }) {
  const [data, setData] = useState(null); // the dashboard API response, or null while loading
  const [error, setError] = useState(null);
  const [selectedPlaceId, setSelectedPlaceId] = useState(null); // which place's detail modal is open, if any
  const [selectedPersonId, setSelectedPersonId] = useState(null); // which person's detail modal is open, if any
  const [viewingVisit, setViewingVisit] = useState(null); // the fetched visit open in UpcomingVisitDetailModal, or null
  const [loggingVisit, setLoggingVisit] = useState(null); // a visit handed off to VisitLogModal to complete/edit, or null
  const [plannedDayDate, setPlannedDayDate] = useState(null); // which day's full planned stop list is open in PlannedDayModal ('YYYY-MM-DD'), or null
  const [weekDrill, setWeekDrill] = useState(null); // { date, status: 'completed' | 'skipped' } - which This Week pip's day list is open, or null
  const [viewingWeekVisit, setViewingWeekVisit] = useState(null); // a completed week row open in VisitDetailModal, or null
  const [viewingResolvedVisit, setViewingResolvedVisit] = useState(null); // a skipped week row open in ResolvedVisitDetailModal, or null
  const [viewingReferral, setViewingReferral] = useState(null); // a Recent Referrals row open in ReferralDetailModal, or null
  const [editingReferral, setEditingReferral] = useState(null); // viewingReferral handed off to ReferralModal to edit, or null
  const [visitLoading, setVisitLoading] = useState(false); // true while openVisit's fetch is in flight - blocks a second click firing a second fetch
  const [visitLoadError, setVisitLoadError] = useState(null);
  const [reopeningDay, setReopeningDay] = useState(false); // true while a day's visits are being pulled back into an editable Route Planner draft
  const [deletingDay, setDeletingDay] = useState(false); // true while a day's planned visits are being discarded
  const [todayActionError, setTodayActionError] = useState(null); // inline banner for the Edit/Discard actions below - same shape as VisitsCalendar's actionError
  const [planningToday, setPlanningToday] = useState(false); // true while "Plan Today from Here" is locating + generating
  const tunables = useTunables();
  const defaultHoursPerDay = tunables['planning.DEFAULT_HOURS_PER_DAY'];

  // The Today card's "Next visit" only has a narrow stop shape (see
  // routes/dashboard.js's select) - not the full visit UpcomingVisitDetailModal
  // needs (notes, user_name, crossRepFloorWarning, encounters). Every OTHER
  // place that opens this modal already has the full row in hand from its
  // own broader fetch (PlaceDetail's upcoming_visits, PlannedDayModal's day
  // list); this is the one spot with only an id, so it fetches the one
  // visit it needs via the same GET /api/visits/:id every full visit view
  // in the app is built on, rather than duplicating that shape into the
  // dashboard rollup for a single row.
  async function openVisit(visitId) {
    setVisitLoadError(null);
    setVisitLoading(true);
    try {
      setViewingVisit(await api.visit(visitId));
    } catch (e) {
      setVisitLoadError(e.message);
    } finally {
      setVisitLoading(false);
    }
  }

  // Same confirm+delete+reload shape as PlannedDayModal's own removeVisit -
  // deletes ONE planned visit, called from the Delete button UpcomingVisitDetailModal
  // renders when onDelete is passed.
  async function removeViewingVisit(visit) {
    if (!window.confirm("Delete this planned visit? This can't be undone.")) return;
    try {
      await api.deleteVisit(visit.visit_id ?? visit.id);
      setViewingVisit(null);
      load();
    } catch (e) {
      window.alert(e.message);
    }
  }

  // Deletes one completed or skipped visit outright, from the This Week
  // drill-downs - same confirm/refresh shape as VisitsCalendar's removeVisit.
  async function removeVisit(visit) {
    if (!window.confirm("Delete this visit? This can't be undone.")) return;
    try {
      await api.deleteVisit(visit.id);
      load();
    } catch (e) {
      window.alert(e.message);
    }
  }

  // Deletes a mis-logged referral from the Recent Referrals card - same
  // confirm/refresh shape as PersonDetail's own removeReferral.
  async function removeReferral(referral) {
    if (!window.confirm("Delete this referral? This can't be undone.")) return;
    try {
      await api.referrals.remove(referral.id);
      load();
    } catch (e) {
      window.alert(e.message);
    }
  }

  const load = useCallback(async () => {
    setError(null);
    // Any successful reload redraws the whole Today card from fresh data, so
    // a leftover Edit/Discard error from before is no longer describing what
    // is on screen - drop it rather than let it sit there until the next
    // action happens to clear it.
    setTodayActionError(null);
    try {
      setData(await api.dashboard(userId, date));
    } catch (e) {
      setError(e.message);
    }
  }, [date, userId]);

  // Reload whenever the logged-in user or date changes (date never actually
  // changes today since there's no date picker, but userId can).
  useEffect(() => {
    load();
  }, [load]);

  if (error) return <div className="error-banner">{error}</div>;
  if (!data) return <div className="loading">Loading dashboard…</div>;

  const { today, this_week: week, commitments_due: due, recent_referrals: referrals, top_referral_partners: partners, due_now: dueNow } = data;
  // "Nothing was ever scheduled today" vs "today is finished" are different
  // facts now (rotation-spec.md §8): the first gets the rotation's due count
  // and a way onto the road; the second gets the quiet finished line.
  const nothingPlannedToday = today.total === 0;
  // Not-yet-completed stops, in route order. This is what the count tile
  // and the Navigate link actually track (both 2026-08-18): a stop that's
  // already been logged has nothing left to count or drive to.
  const remainingStops = today.route.filter((s) => s.status === 'planned');
  // Whichever stop is actually next: today.next_stop once the day is
  // underway (the server already nulls it out when it's the same as
  // first_stop, to avoid naming one place twice), falling back to
  // first_stop before anything's been logged. Once every planned stop is
  // done there IS no next one - counts.planned === 0 catches that, so this
  // doesn't fall back to first_stop and misname an already-completed stop
  // as still ahead.
  const upNext = today.counts.planned > 0 ? (today.next_stop || today.first_stop) : null;
  // null when nothing REMAINING has a usable address at all, or nothing is
  // left to drive to (every stop done, or none scheduled) - the button
  // just doesn't render rather than linking to a broken or empty Maps URL.
  const routeNav = navigateRouteUrl(remainingStops);

  // Pulls a committed day's visits back out into an editable Route Planner
  // draft - same endpoint/confirm copy/geolocation dance as VisitsCalendar's
  // own reopenPlannedDay. This screen has no draft workspace of its own to
  // show the result in either, so a successful reopen hands off to the Route
  // Planner tab (onNavigateToPlanner) instead of rendering anything here.
  // `drillDate` is today's date from the Today card, or the day behind a
  // clicked This Week planned pip.
  async function reopenPlannedDay(drillDate) {
    if (!window.confirm(`Edit the planned visits for ${formatDate(drillDate)}? They'll temporarily show as not-yet-scheduled while you make changes - accept the updated proposal again when you're done.`)) return false;
    setTodayActionError(null);
    setReopeningDay(true);
    try {
      const loc = await getCurrentPosition();
      await api.scheduleDrafts.reopenDay(drillDate, { lat: loc.lat, lng: loc.lng });
      return true;
    } catch (e) {
      setTodayActionError(e.message);
      return false;
    } finally {
      setReopeningDay(false);
    }
  }

  // Plan Today from Here (rotation-spec.md §8): current location, today's
  // date, the default hours, generate, and hand off to the Route Planner
  // with the proposal open. If the rep already has a draft in progress it
  // is theirs to finish - hand off without generating, rather than replace
  // a proposal they may have been editing.
  async function planToday() {
    setTodayActionError(null);
    setPlanningToday(true);
    try {
      const existing = await api.scheduleDrafts.active();
      if (!existing) {
        const loc = await getCurrentPosition();
        await api.scheduleDrafts.generate({
          homeBase: { lat: loc.lat, lng: loc.lng },
          days: [{ date: today.date, hoursPerDay: defaultHoursPerDay }],
        });
      }
      onNavigateToPlanner();
    } catch (e) {
      setTodayActionError(e.message);
    } finally {
      setPlanningToday(false);
    }
  }

  // Same endpoint/confirm copy as VisitsCalendar's deletePlannedDay. Reloads
  // the dashboard on success (unlike the reopen path above, which navigates
  // away instead) so the count tile, Next visit card and week strip drop the
  // discarded stops immediately.
  async function deletePlannedDay(drillDate) {
    if (!window.confirm(`Remove the planned visits for ${formatDate(drillDate)}? This can't be undone.`)) return false;
    setTodayActionError(null);
    setDeletingDay(true);
    try {
      await api.scheduleDrafts.deleteCommittedDay(drillDate);
      await load();
      return true;
    } catch (e) {
      setTodayActionError(e.message);
      return false;
    } finally {
      setDeletingDay(false);
    }
  }

  return (
    <div className="grid">

      {/* ------------------------------------------------------ 1. Today */}
      {/* The reason this screen exists: the day's route at a glance, with
          one click out to actual turn-by-turn directions. */}
      <div className="card dash-today">
        <div className="card-head">
          <h2>Today</h2>
          <span className="muted tiny">{formatDate(today.date)}</span>
        </div>
        <div className="card-body dash-today-body">
          <div className="dash-today-facts">
            {/* Count + View button pieced together as one section - a stat
                and the action that belongs to it - separated only by a
                short hairline, much smaller than the full-height divider
                before Next visit (a separate fact). */}
            <div className="dash-today-summary">
              {/* A running tally of what's LEFT, not the day's total (Bede,
                  2026-08-18) - it counts down as each stop gets logged,
                  rather than sitting fixed at the morning's count all day. */}
              <div className="dash-today-count">
                <div className="num">{remainingStops.length}</div>
                <div className="label">{remainingStops.length === 1 ? 'stop' : 'stops'} left today</div>
              </div>
              {remainingStops.length > 0 && (
                <>
                  <span className="dash-summary-divider" aria-hidden="true" />
                  <Button variant="secondary" size="small" className="dash-view-all-link" onClick={() => { setTodayActionError(null); setPlannedDayDate(today.date); }}>
                    {/* "View all 1 stop" reads wrong - "all" implies more than
                        one - so the singular case drops both "all" and the
                        redundant count instead of just fixing the noun's
                        plural. */}
                    {remainingStops.length === 1 ? 'View the stop planned today' : `View all ${remainingStops.length} stops planned today`}
                  </Button>
                </>
              )}
            </div>
            {/* Side by side, not stacked above Next visit - same reasoning
                as dash-next-visit's own row-not-stacked layout below: a
                stack would pull the block's center up with the summary's own
                height, taking Next visit's card off the Today card's true
                vertical center with it. As a separate flex item instead,
                Next visit centers on its own height and the summary centers
                against it, landing lower than a plain top-aligned stack
                would put it. */}
            <div className="dash-today-next">
              {/* One message for both "nothing was ever scheduled" and "it's
                  all done" - from here, they're the same fact (nothing left
                  to do today), and neither has an actual next visit to
                  caption, so the "Next visit" label doesn't show for either. */}
              {upNext ? (
                <StopLine label="Next visit" stop={upNext} onOpenVisit={openVisit} loading={visitLoading} />
              ) : nothingPlannedToday && dueNow ? (
                <div className="dash-nothing-planned">
                  <div className="muted">
                    Nothing planned yet · <strong>{dueNow.due}</strong> {dueNow.due === 1 ? 'place' : 'places'} due
                    {dueNow.promises > 0 && <> · <strong>{dueNow.promises}</strong> {dueNow.promises === 1 ? 'promise' : 'promises'} due</>}
                  </div>
                  <div className="row" style={{ gap: 8, marginTop: 8, alignItems: 'center' }}>
                    <Button onClick={planToday} disabled={planningToday} title="Use your current location, today's date and the default hours to build a proposal, and open it in the Route Planner">
                      {planningToday ? 'Planning…' : 'Plan Today from Here'}
                    </Button>
                    <button type="button" className="link-button tiny" onClick={onNavigateToPlanner}>Plan other days</button>
                  </div>
                </div>
              ) : (
                <div className="muted">Nothing left for today</div>
              )}
              {visitLoadError && <div className="muted tiny dash-visit-error">Couldn&rsquo;t open that visit: {visitLoadError}</div>}
            </div>
          </div>

          <div className="dash-today-action">
            {routeNav && (
              <a
                className="btn"
                href={routeNav.url}
                target="_blank"
                rel="noopener noreferrer"
                title="Open every stop still ahead today as one set of driving directions in Google Maps"
              >
                Navigate today&rsquo;s route ↗
              </a>
            )}
            {/* Why a stop isn't in the link - see NavCaveat above. Neither
                reason is the common case, so most days this renders
                nothing at all. */}
            {routeNav && <NavCaveat nav={routeNav} onOpenPlace={setSelectedPlaceId} />}
          </div>
        </div>
        {/* Edit/Discard failures from the full-day modal below - same inline
            placement/wording pattern as VisitsCalendar's own actionError. */}
        {todayActionError && <div className="error-banner dash-today-action-error">{todayActionError}</div>}
      </div>

      {/* ---------------------------------------------- 1b. Focus list */}
      {/* The viewer's own focus list (focus-lists-spec.md §7) - the places
          their route planner puts first once due. Above Due Now because
          that is the order the planner takes them in. Switchable to any
          rep's list from the title. */}
      <FocusListCard viewerId={userId} reloadKey={data} onOpenPlace={setSelectedPlaceId} onChanged={load} />

      {/* ------------------------------------------------ 1c. Due now */}
      {/* The rotation's own answer to "where should anyone go" - org-wide,
          because the pool is shared (rotation-spec.md §0/§8). Counts are by
          cadence label and never capped; the rows are the first N in the
          exact order the planner would propose them. Quarterly places that
          are not due show as a count with their date, not hidden: there is
          no rescue for them by design, and that should be visible. */}
      {dueNow && (
        <div className="card">
          <div className="card-head">
            <h2>Due Now</h2>
            <span className="muted tiny">every rep · {dueNow.due + dueNow.promises} due · {dueNow.fill} not yet</span>
          </div>
          <div className="card-body">
            {dueNow.promises + dueNow.due === 0 ? (
              <EmptyState compact message="Nothing is due. Every place is inside its cadence." />
            ) : (
              <>
                <div className="dash-week-numbers">
                  {dueNow.promises > 0 && <div><strong>{dueNow.promises}</strong> <span className="muted tiny">{dueNow.promises === 1 ? 'promise' : 'promises'}</span></div>}
                  {dueNow.by_label.map((b) => (
                    <div key={b.label}><strong>{b.count}</strong> <span className="muted tiny">{b.label}</span></div>
                  ))}
                </div>
                <ul className="list dash-due-list">
                  {dueNow.items.map((item) => (
                    <li key={item.place_id} className="hover-row" style={{ cursor: 'pointer' }} title="View this place" onClick={() => setSelectedPlaceId(item.place_id)}>
                      <div className="tag-list" style={{ alignItems: 'center' }}>
                        <div className="name">{item.name}</div>
                        {item.explain?.allStar && <span title="All-star: one of our prized places">⭐</span>}
                        <DueChip band={item.explain?.band} />
                        <CategoryChip category={item.category} />
                        <span className="muted tiny">{item.region}</span>
                      </div>
                      <div className="rotation-why">{whyLine(item.explain)}</div>
                      <div className="rotation-what">{whatLine(item.explain)}</div>
                    </li>
                  ))}
                </ul>
                {dueNow.promises + dueNow.due > dueNow.items.length && (
                  <div className="muted tiny" style={{ marginTop: 6 }}>Showing the first {dueNow.items.length} of {dueNow.promises + dueNow.due}. The Route Planner works through the rest.</div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      <div className="dash-row">

        {/* ------------------------------------------------ 2. This week */}
        <div className="card">
          <div className="card-head">
            <h2>This Week</h2>
            <span className="muted tiny">{formatDate(week.start)} → {formatDate(week.end)}</span>
          </div>
          <div className="card-body">
            <div className="dash-week-numbers">
              <div><strong>{week.completed}</strong> <span className="muted tiny">completed</span></div>
              <div><strong>{week.planned}</strong> <span className="muted tiny">still planned</span></div>
              {week.skipped > 0 && <div><strong>{week.skipped}</strong> <span className="muted tiny">skipped</span></div>}
              <div><strong>{week.places_visited}</strong> <span className="muted tiny">places reached</span></div>
            </div>

            {/* Seven fixed columns, Sunday to Saturday, empty days included -
                the shape of the week is the point, so a quiet Thursday has
                to be visible as a gap rather than closed up. Each non-empty
                pip is a button that opens that day's list for its status:
                completed -> CompletedVisitsModal, skipped ->
                SkippedVisitsModal, planned -> the same PlannedDayModal the
                Today card's "View all stops" opens. */}
            <div className="week-strip">
              {week.days.map((day, i) => (
                <div key={day.date} className={`week-day ${day.date === data.date ? 'is-today' : ''}`}>
                  <div className="week-day-dow">{DOW_INITIALS[i]}</div>
                  <div className="week-day-counts" title={`${formatDate(day.date)}: ${day.completed} completed, ${day.planned} planned${day.skipped ? `, ${day.skipped} skipped` : ''}`}>
                    {day.completed > 0 && (
                      <button
                        type="button"
                        className="week-pip done"
                        title={`View the ${day.completed} completed ${day.completed === 1 ? 'visit' : 'visits'} on ${formatDate(day.date)}`}
                        onClick={() => setWeekDrill({ date: day.date, status: 'completed' })}
                      >
                        {day.completed}
                      </button>
                    )}
                    {day.planned > 0 && (
                      <button
                        type="button"
                        className="week-pip planned"
                        title={`View the ${day.planned} planned ${day.planned === 1 ? 'visit' : 'visits'} on ${formatDate(day.date)}`}
                        onClick={() => { setTodayActionError(null); setPlannedDayDate(day.date); }}
                      >
                        {day.planned}
                      </button>
                    )}
                    {day.skipped > 0 && (
                      <button
                        type="button"
                        className="week-pip skipped"
                        title={`View the ${day.skipped} skipped ${day.skipped === 1 ? 'visit' : 'visits'} on ${formatDate(day.date)}`}
                        onClick={() => setWeekDrill({ date: day.date, status: 'skipped' })}
                      >
                        {day.skipped}
                      </button>
                    )}
                    {day.completed + day.planned + day.skipped === 0 && <span className="week-pip empty">·</span>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* ----------------------------------------- 3. Commitments due */}
        {/* Place-level and cross-rep on purpose (see the route's header): a
            promise the company made shows up here whoever made it. */}
        <div className="card">
          <div className="card-head">
            <h2>Commitments Due</h2>
            <span className="muted tiny">
              next {due.horizon_days} days
              {due.overdue_count > 0 && <> · <span className="dash-overdue-count">{due.overdue_count} overdue</span></>}
            </span>
          </div>
          <div className="card-body">
            {due.items.length === 0 ? (
              <EmptyState compact message="No promises coming due. Nothing owed, nothing late." />
            ) : (
              <ul className="list">
                {due.items.map((c) => {
                  const label = dueLabel(c.days_out);
                  // A commitment outlives its place (detach-not-delete), and
                  // a detached one has no place to open - and no name either,
                  // since place_commitments keeps no name snapshot the way
                  // visits.place_name does.
                  const openable = c.place_id != null;
                  return (
                    <li key={c.id} className={`stop ${openable ? 'hover-row' : ''}`} onClick={openable ? () => setSelectedPlaceId(c.place_id) : undefined}>
                      <div className="main">
                        <div className="name tiny">{c.place_name || 'Place removed'}</div>
                        <div className="meta">
                          {[
                            formatDate(c.promised_date),
                            c.person_name && `promised to ${c.person_name}`,
                            c.city,
                          ].filter(Boolean).join(' · ')}
                          {/* The one genuine contradiction worth surfacing
                              here: a promise to return, sitting on a place
                              the planner is currently forbidden to propose.
                              Same shared rule every other screen uses. */}
                          {suppressionNote(c)}
                        </div>
                        {c.note && <div className="meta">“{c.note}”</div>}
                      </div>
                      <div className="actions">
                        <span className={`due-chip ${label.tone}`}>{label.text}</span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {due.count > due.items.length && (
              <div className="muted tiny" style={{ paddingTop: 10 }}>
                {due.count - due.items.length} more due in this window - see each place for the full list.
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="dash-row">

        {/* ------------------------------------------ 4. Recent referrals */}
        {/* The referrals themselves, most recent first: date + who sent it on
            the left, the note set off in its own column on the right (a
            hairline rule + italic, so it reads as the note rather than more
            of the same grey text). A row opens that referral
            (ReferralDetailModal), the same popup a referral row on a person's
            page opens; the leaderboard card beside this one is the way to a
            partner's full page. */}
        <div className="card">
          <div className="card-head">
            <h2>Recent Referrals</h2>
            {/* Where the recent business actually came from - partners vs our
                own phone (rotation-spec.md §3.8). While call-ins are most of
                it, this is the number worth seeing every day. */}
            <span className="muted tiny">
              {referrals.recent_total > 0
                ? `${referrals.recent_total} in ${referrals.window_days}d · ${referrals.recent_partner} from partners · ${referrals.recent_internal} call-ins`
                : 'most recent first'}
            </span>
          </div>
          <div className="card-body">
            {referrals.items.length === 0 ? (
              <EmptyState compact message="No referrals logged yet." />
            ) : (
              <ul className="list">
                {referrals.items.map((r) => (
                  <li key={r.id} className="stop hover-row" onClick={() => setViewingReferral(r)}>
                    <div className="main" style={{ flex: '1 1 40%' }}>
                      <div className="name tiny">
                        {r.referral_date ? formatDate(r.referral_date) : 'No date'}
                        {r.class && <span className="muted"> · {REFERRAL_CLASS_LABELS[r.class] || r.class}</span>}
                      </div>
                      <div className="meta">
                        {r.internal ? 'Call-in' : `Referred by ${r.person_name || 'a former contact'}`}
                      </div>
                    </div>
                    {r.notes && (
                      <div
                        className="tiny muted"
                        style={{ flex: '1 1 55%', minWidth: 0, alignSelf: 'stretch', paddingLeft: 14, borderLeft: '1px solid var(--border)', fontStyle: 'italic' }}
                      >
                        {r.notes}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* -------------------------------------- 5. Top referrers */}
        <div className="card">
          <div className="card-head">
            <h2>Top Referrers</h2>
            <span className="muted tiny">by referral value, all time</span>
          </div>
          <div className="card-body">
            {partners.items.length === 0 ? (
              <EmptyState compact message="Nobody has sent a referral yet." />
            ) : (
              <ul className="list">
                {partners.items.map((p, i) => (
                  <li key={p.person_id} className="stop hover-row" onClick={() => setSelectedPersonId(p.person_id)}>
                    <div className="order">{i + 1}</div>
                    <div className="main">
                      <div className="name tiny">{p.person_name}</div>
                      <div className="meta">
                        {[p.person_title, p.place_name || 'No place on file', p.city].filter(Boolean).join(' · ')}
                      </div>
                      {/* Two people with the same count are not worth the
                          same; the bar is what shows it. Lifetime mix here,
                          matching the lifetime count beside it. */}
                      <PayerMix compact mix={{ ...p.mix, classified: p.mix.private_pay + p.mix.va + p.mix.medicaid_waiver, unclassified: 0 }} />
                    </div>
                    <div className="actions partner-score">
                      <span className="partner-count">{p.lifetime_referrals}</span>
                      {/* The lifetime number alone can't tell a live partner
                          from one who stopped years ago - the recent figure
                          next to it is what separates them. */}
                      <span className="muted tiny">{p.recent_referrals} in {partners.window_days}d</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {selectedPersonId && (
        <PersonDetail
          personId={selectedPersonId}
          userId={userId}
          onClose={() => setSelectedPersonId(null)}
          onChanged={load}
          onDeleted={load}
          onOpenPlace={(placeId) => setSelectedPlaceId(placeId)}
        />
      )}
      {/* Same log/snooze/edit/delete wiring as PlannedDayModal's own
          viewingVisit below - load() stands in for its reloadOwnVisits+
          onChanged pair, since this card's count/Next-visit both come from
          the one dashboard fetch rather than a separate visits list. */}
      {viewingVisit && (
        <UpcomingVisitDetailModal
          visit={viewingVisit}
          userId={userId}
          onClose={() => setViewingVisit(null)}
          onComplete={(v) => { setViewingVisit(null); setLoggingVisit({ ...v, visit_id: v.id }); }}
          onSnoozed={() => { setViewingVisit(null); load(); }}
          onDelete={removeViewingVisit}
          onEdited={() => { setViewingVisit(null); load(); }}
        />
      )}
      {loggingVisit && (
        <VisitLogModal
          visit={loggingVisit}
          userId={userId}
          onClose={() => setLoggingVisit(null)}
          onSaved={load}
        />
      )}
      {/* Opened by the Today card's "View all stops" (date = today) and by a
          This Week planned pip (date = that day). Logging/snoozing/editing/
          deleting a visit, or editing/discarding the whole day, all work
          exactly as they do from VisitsCalendar's own drill-down - this is
          this rep's own day, so there's no reason any of it should be locked
          down here. onChanged reloads the dashboard so the count tile, Next
          visit card and week strip reflect whatever changed; onEditDay pulls
          the day into a Route Planner draft and hands off there instead (see
          reopenPlannedDay above), same as VisitsCalendar's own Edit. */}
      {plannedDayDate && (
        <PlannedDayModal
          date={plannedDayDate}
          userId={userId}
          onChanged={load}
          onClose={() => setPlannedDayDate(null)}
          onViewPlace={(placeId) => setSelectedPlaceId(placeId)}
          onEditDay={async () => {
            const reopened = await reopenPlannedDay(plannedDayDate);
            if (reopened) {
              setPlannedDayDate(null);
              onNavigateToPlanner?.();
            }
          }}
          editingDay={reopeningDay}
          onDeleteDay={async () => { if (await deletePlannedDay(plannedDayDate)) setPlannedDayDate(null); }}
          deletingDay={deletingDay}
        />
      )}

      {/* This Week pip drill-downs - the same day-list modals the Calendar
          tab opens, fed straight from this_week.visits (filtered to the pip's
          day + status) rather than a separate fetch. Their row clicks open
          the matching per-visit detail modal, exactly as in VisitsCalendar. */}
      {weekDrill?.status === 'completed' && (
        <CompletedVisitsModal
          date={weekDrill.date}
          visits={(week.visits || []).filter((v) => v.scheduled_date === weekDrill.date && v.status === 'completed')}
          onClose={() => setWeekDrill(null)}
          onViewVisit={(v) => setViewingWeekVisit(v)}
          onViewPlace={(placeId) => setSelectedPlaceId(placeId)}
        />
      )}
      {weekDrill?.status === 'skipped' && (
        <SkippedVisitsModal
          date={weekDrill.date}
          visits={(week.visits || []).filter((v) => v.scheduled_date === weekDrill.date && v.status === 'skipped')}
          onClose={() => setWeekDrill(null)}
          onViewVisit={(v) => setViewingResolvedVisit(v)}
          onViewPlace={(placeId) => setSelectedPlaceId(placeId)}
        />
      )}
      {viewingWeekVisit && (
        <VisitDetailModal
          visit={viewingWeekVisit}
          onClose={() => setViewingWeekVisit(null)}
          onEdit={(v) => { setViewingWeekVisit(null); setLoggingVisit({ ...v, visit_id: v.id }); }}
          onDelete={(v) => { setViewingWeekVisit(null); removeVisit(v); }}
          onChanged={load}
        />
      )}
      {viewingResolvedVisit && (
        <ResolvedVisitDetailModal
          visit={viewingResolvedVisit}
          onClose={() => setViewingResolvedVisit(null)}
          onComplete={(v) => { setViewingResolvedVisit(null); setLoggingVisit({ ...v, visit_id: v.id }); }}
          onDelete={(v) => { setViewingResolvedVisit(null); removeVisit(v); }}
        />
      )}

      {/* A Recent Referrals row - the same view/edit/delete popup a referral
          row on a person's page opens (PersonDetail). */}
      {viewingReferral && (
        <ReferralDetailModal
          referral={viewingReferral}
          person={{ name: viewingReferral.person_name, title: viewingReferral.person_title }}
          onClose={() => setViewingReferral(null)}
          onEdit={(r) => { setViewingReferral(null); setEditingReferral(r); }}
          onDelete={(r) => { setViewingReferral(null); removeReferral(r); }}
        />
      )}
      {editingReferral && (
        <ReferralModal
          referral={editingReferral}
          person={{ id: editingReferral.person_id, name: editingReferral.person_name }}
          onClose={() => setEditingReferral(null)}
          onSaved={() => { setEditingReferral(null); load(); }}
        />
      )}

      {/* Opened by a place row/name in the cards above, and by "View place" /
          "open place" inside several of the modals above (PersonDetail,
          PlannedDayModal, CompletedVisitsModal, SkippedVisitsModal). Every
          modal-backdrop shares one z-index, so this has to render LAST to
          stack above whichever one launched it - same reason VisitsCalendar
          keeps its own PlaceDetail last. */}
      {selectedPlaceId && (
        <PlaceDetail placeId={selectedPlaceId} userId={userId} onClose={() => setSelectedPlaceId(null)} onChanged={load} onDeleted={load} />
      )}
    </div>
  );
}
