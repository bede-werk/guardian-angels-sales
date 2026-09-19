# Rotation - the beginning state (cold start)

Date: **2026-09-18**
Status: **Design discussion only. Nothing built, nothing decided, no code touched.**
Measurements below taken **2026-09-11** against the live book (`server/data/app.db`).
Companion to: rotation-spec.md (§3.2 anchor, §3.3 bands, §3.4 zone, §8 UI) - all four of which this would change.

## 0. How we got here

The question started as "can we reset the due-ness of all the places?" and turned into a
bigger one halfway through: **what is the beginning state of this app for a company that
has never used it?** Bede's framing: "when I'm thinking about giving this to other
companies, they have to start somewhere. Maybe we have it so that the cadence doesn't
start until after the first time a place is visited?"

That reframing is what killed the original question. See §3.

## 1. What "due-ness" actually is today

There is **no due-date column**. `standing()` in `server/src/services/schedulingEngine.js:149`
derives everything from one anchor:

```
anchor = last completed visit  ??  places.created_at      // schedulingEngine.js:152
since  = daysSince(anchor, today)
u      = since / effectiveCadence                          // >= 1 means due
dueIn  = effectiveCadence - since
```

The live book has **zero completed visits, ever**. So every place is anchored on its
import day, and due-ness today is **one column, `places.created_at`, and nothing else.**

Places by created date:

| Date | Places |
|---|---|
| 2026-07-06 | 259 |
| 2026-07-07 | 1 |
| 2026-08-18 | 2 |
| 2026-08-28 | 6 |
| **Total** | **268** |

## 2. Measured state of the book (as of 2026-09-11)

268 places, 265 eligible (2 `do_not_visit`, 1 `internal`). 49 due, 216 not due.

| Cadence | Due | Not due | Most overdue |
|---|---|---|---|
| Weekly (7d) | 22 | 0 | 9.6x |
| Every 2 weeks (14d) | 1 | 0 | 4.8x |
| Every 3 weeks (21d) | 25 | 0 | 3.2x |
| Every 2 months (60d) | 1 | 0 | 1.1x |
| Quarterly (90d) | 0 | 216 | due 2026-10-04 |

**The cliff: all 216 Quarterly places come due on the same day, 2026-10-04.** That is the
bulk import showing through. rotation-spec.md §3.2's claim that "the rotation staggers
itself out of the arithmetic" only holds for a book that accumulated over time; a book
that landed in one day comes due in one day.

### Two side-checks that came back clean

- **Capacity floor is safe** from moving `created_at` forward: its exposure anchor is the
  *earlier* of first-referral-date and `created_at` (`services/capacity.js:342`), and
  **zero** places have all their referrals after the import date, so `min()` keeps the
  referral date in every case.
- **Re-import won't undo it**: `scripts/import-excel.js:150` updates with the spreadsheet
  row only; it never writes `created_at` on an existing place.

## 3. Why the "reset" question went away

If the cadence starts at the first visit, then **a fresh import IS the beginning state**,
and the live book is already sitting in it: 265 eligible places, zero visits, nothing due.
The 22 Weekly places at 9.6x overdue are not a state that needs resetting - they are an
artifact of anchoring on `created_at`. Change the anchor rule and they are gone, for this
book and for every company after it.

**So: no reset button, no `rotation_anchor` column, no staggering script.** All of that was
scaffolding for a problem the anchor rule creates.

For the record, the two reset shapes that were on the table before the reframe (both now
moot, both simulated 2026-09-11):

- *Anchor everything to today* - just moves the lumps: 22 due Sep 18, 25 due Oct 2, and all
  216 Quarterly still arrive together on Dec 10.
- *Stagger each cadence group evenly* - would have worked (steady 6.8 arrivals/day, max 7 on
  any day, cliff dissolved) but it invents fake history to do it.

## 4. The hole in "cadence starts at the first visit"

On day one, for a new company, **nothing has been visited, so nothing has a cadence, so
nothing is due and the planner has nothing to propose.** The proposal answers day 30 and
leaves day 1 empty. The design has to be two-part.

## 5. Proposed shape - a fourth band, below Fill

```
0 Promise   a human is expecting you
1 Due       u >= 1
2 Fill      u < 1, nearest-to-due
3 Intake    never visited - no cadence, no due date, no overdue ratio
```

Never-visited places leave the due/overdue math entirely (Bede's instinct), and land in a
band that sorts **below** everything with a clock. That one choice is what makes it work at
both ends:

- **Day one, new company:** bands 0-2 are empty. The day is built 100% from Intake. The rep
  walks into a full schedule of first visits - which is what week one of a new territory is.
- **Month six:** the rotation is full; Intake fills only the gaps a light due-day leaves.
  Prospecting recedes on its own.

No cap, no tuning, no "exploration budget" setting. The ratio of servicing to prospecting is
an **output** of how much of the book is live, not a number anyone picks.

### This is not EXPLORATION coming back

That tier's defect was **direction** - it outranked MAINTENANCE, so 265 unknowns buried the
22 accounts that actually pay, forever. Intake sits at the **bottom**. Unknowns can only ever
have the time the rotation doesn't want. Same population, inverted precedence, opposite
failure mode.

### What it costs (small, mostly deletions)

- `standing()` returns no `u`/`dueIn` when there is no last visit - the `created_at` fallback
  at `schedulingEngine.js:152` goes away, and with it the "counting from Jul 6" story in
  rotation-spec.md §3.2 and in PlaceDetail's copy.
- `rankKey` grows band 3. `compareRankKeys` untouched.
- `explain` gains `band: 'intake'`; `client/src/rotation.js` gains two copy lines - the why
  is `Never visited · Weekly once we start`, the what is already written (the
  pre-qualification prompt, rotation-spec.md §3.5).
- Unchanged: eligibility, the hard floor, fatigue, promises, and `capacityConfidence`
  driving the `pre_qualification` visit type.

## 6. Two things that break at cold start

**Zone selection silently degrades.** `orderedZones` scores regions by summing over band-1
candidates only (`services/scheduleGenerator.js:149`). With no due places, every region
scores 0 and the sort falls through to `firstSeen` - the region of the top-ranked candidate.
It does not crash; it reverts to **zone-by-top-candidate, the exact behaviour §3.4 was
written to replace**. Day one of every new company would run on the old algorithm.
Fix: Intake contributes zone weight too. A flat weight per place is enough - they have no
cadence to weight by, and "where are the most unvisited places" is the right question on
day one anyway.

**Starvation at the other end.** A place that never gets visited never enters the rotation,
so under a full book it can sit in band 3 forever. Bounded fix: **reserve one Intake stop
per day while any remain.** 265 places clear in a year of working days, and unlike the old
aging guard it cannot grow to outrank the book.

## 7. The migration seam

Worth building at the same time - it is the difference between a demo and a rollout. A
company arriving with history (Guardian Angels from eRSP, someone else from their CRM)
should be able to import a **last-visit date per place**:

- place **with** a last-visit date -> enters the rotation directly, anchored on the real date
- place **without** one -> starts in Intake

That single optional column is what lets a company land somewhere other than day one, and it
is the honest version of the original "reset": seed real dates, never invent staggered fake
ones.

## 8. Open decision (Bede's call, nothing proceeds without it)

**How does Intake order itself?** Overdue-ness is meaningless there, so what makes an
unvisited place worth walking into first?

- **Recommended - by value:** key account first, then estimated capacity desc, then id. Let
  the existing router handle geography. This mirrors bands 1 and 2: the rank key says *who
  matters*, the zone picker and packer say *in what order we drive*.
- **By waiting time:** fair-feeling, but it is the aging bias §3.2 deliberately killed - and
  on a bulk import every place has waited exactly the same length of time anyway.
- **By zone density:** clear a neighbourhood at a time. Largely redundant, since zone
  selection plus the packer already produce this.

## 9. Next step when this is picked up again

Spec first, code second. This changes rotation-spec.md **§3.2 (anchor), §3.3 (bands),
§3.4 (zone weight) and §8 (UI copy)**, so those sections should be rewritten and reviewed
before anything in `schedulingEngine.js` moves.
