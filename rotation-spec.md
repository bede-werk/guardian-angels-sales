# Rotation - Ranking Spec

Target: Guardian Angels Sales Scheduler
Status: **BUILT 2026-09-04**, all five phases of §12, against the live book. 749 tests passing. Four migrations applied (`20260904000000` internal flag, `…010000` referral classes, `…020000` the Key-account rename, `…030000` dropping `exploration_eligible_since`). What shipped differs from this document in the places marked **[as built]** below; everything else was built as specified.
Companion to: capacity-computation-spec.md (one cadence axis), HANDOFF.md §16 (the other), §11 Place Commitments, §20 Manual Visit Planning
Replaces: the four-tier lexicographic ranker in `services/schedulingEngine.js` (COMMITMENT > ENDANGERED > EXPLORATION > MAINTENANCE), the `Infinity` urgency rule for never-visited places, the EXPLORATION aging guard, and zone-by-top-candidate in `services/scheduleGenerator.js`
Also folds in: referral payer class as a real field, the internal-place flag, the all-star → Key account rename, the dashboard's "what is due" surface
Amended by: **focus-lists-spec.md (built 2026-12-10)**. It adds a fourth band (a rep's due focus places, between Promise and Due), a per-place focus cadence, a new eligibility reason, and a new zone rule, and turns Key account back into a display-only All-star. Sections it changes are marked **[amended]** below; read that spec alongside this one.

## 0. Decisions already made (do not reopen)

Every one of these was put to Bede on 2026-09-03/04 and answered. They are constraints on this spec, not options in it.

| Decision | Answer |
|---|---|
| Model | A rotation of due dates. Commit to it, not a cap-and-see trial. |
| Pool | One shared pool. No per-rep territory or ownership, ever. Any rep goes anywhere that is due. **[amended] Superseded 2026-12-10: each rep has a focus list of about 10 places, visited first, over a shared pool of everything else. Built; see focus-lists-spec.md.** |
| Tier source | Estimated from capacity × relationship until verified, exactly as now. No upfront work for the reps. |
| Tier names | Not A/B/C. The name is the cadence, spelled out from the number (§3.1). |
| Order among due places | Most important cadence first, then most overdue within it. **Not** pure overdue ratio. |
| Low tier | No rescue beyond nearby fill. "If a place doesn't really refer, it should be almost zero priority." |
| The flag | Renamed **Key account**. Roughly six expected, not 25. **[amended] 2026-12-10: renamed again to All-star, display only, no cadence effect, no target; the 22 flagged places were cleared. See focus-lists-spec.md §3.5.** |
| Referral classes | Exactly three payer sources, in value order: Private pay > VA > Medicaid waiver. The four legacy `Med.` rows are waiver. |
| Guardian Angels | Stays in the app, flagged internal. Never proposed, never scored, referrals still tracked. |
| Targets | None. No quotas, no weekly goal, no streaks. The dashboard pulls; it never pushes. |

## 1. Why

Verified against the live book on 2026-09-03 (268 places, 201 people, 75 referrals, **zero** visits, commitments or pre-qualifications ever logged):

- 265 of 268 places sit in the EXPLORATION tier, because nobody has pre-qualified anything and `confidence` is `unknown` everywhere. EXPLORATION outranks MAINTENANCE by construction ("learning beats maintaining during the pre-qualification era" - `schedulingEngine.js` header).
- Simulated: pre-qualify and visit all 22 all-stars, then re-rank 8 days later. They land at queue position **244**, behind 243 unexplored places, until they reach 2× cadence, at which point all 22 jump into ENDANGERED together. The most important places in the book run on a 14-day sawtooth, never on the 7-day cadence the Settings page shows.
- The Settings page's own description of the ranker ("every place is scored on how far past its target cadence it has drifted") is not what happens while EXPLORATION exists, because EXPLORATION ignores drift entirely.
- A never-visited place has `Infinity` urgency. With 246 never-visited places that is a second way for the unknown to outrank the known.
- Nothing on a proposed stop says why it is there. Only a due commitment carries a badge.

The tier design was a reasonable answer to "we know nothing yet." It is the wrong answer to Bede's actual goal, which is the traditional one: service the accounts that pay on a schedule, prospect with what is left over, and let the app tell the rep what to do today.

## 2. Definition (locked)

**The rotation is the set of places that are eligible to be proposed. Every place in it has a cadence and a next-due date. A day is built from what is due, most important first, and topped up with what is nearby.**

Consequences that follow directly and are not up for local reinterpretation:

- A place is never in a "tier" that outranks another tier. There are bands (§3.3), and the bands are about *whether a promise or a due date exists*, not about how much we know.
- Not knowing a place's capacity does not make it more urgent. It makes its first visit a pre-qualification visit (§3.5). That is the whole residue of the old EXPLORATION concept.
- A place that does not refer to homecare is out of the rotation (`refers_to_homecare = false`, already built). A place that refers rarely is in it on a long cadence and will be visited when it is nearby and there is room. It is never *rescued*.
- Cadence is the unit of importance. Two places on the same cadence are equally important regardless of category, rating source, or history; the more overdue one goes first.

## 3. The model

### 3.1 Cadence and its label

Unchanged: `CADENCE_DAYS[capacityLevel][relationshipLevel]`, with the Key-account bump (§3.6) and the payer-mix bump (§3.7) applied to the capacity level first, and the fatigue multiplier applied to the result. This is `targetCadenceDays()` and the cadence half of `urgency()` as they stand.

New: the cadence has a **label**, computed from the number, shown everywhere a rep sees a place's standing:

```js
// services/schedulingEngine.js
function cadenceLabel(days) {
  if (days <= 7) return 'Weekly';
  if (days <= 10) return 'Every 10 days';
  if (days <= 14) return 'Every 2 weeks';
  if (days <= 21) return 'Every 3 weeks';
  if (days <= 30) return 'Monthly';
  if (days <= 60) return 'Every 2 months';
  return 'Quarterly';
}
```

The label is derived, never stored, never a separate naming decision. Retune the table and the labels follow. Fatigue-stretched cadences label as the stretched number (a Weekly place under fatigue reads "Every 10 days"), which is the honest answer to "how often will the planner bring me back here."

### 3.2 Anchor - the end of `Infinity`

```
anchor   = lastVisitDate ?? toDateOnly(place.created_at)
since    = daysSince(anchor, date)
u        = since / effectiveCadence        // overdue ratio, same as today's urgency() once anchored
dueIn    = effectiveCadence - since        // negative when overdue
```

A place that has never been visited counts as last visited on the day it entered the book. For the 268 existing rows that is the import day (2026-07-06 / 07). On 2026-09-04 that makes every Weekly place 8.6× overdue, every Every-3-weeks place 2.8× overdue, and every Quarterly place due on 2026-10-04. The rotation staggers itself out of the arithmetic. No new column: `created_at` already carries the date, and it survives the idempotent Excel upsert.

Use capacity.js's `toDateOnly` for the timestamp (better-sqlite3 returns a bare UTC string; `new Date(bare)` parses it as local - see that helper's own comment). Move it to a shared module while in here; this is the third caller and the open consolidation question in that comment is now answered.

`urgency()` keeps its name and signature. Only the `if (!lastVisitDate) return Infinity` line changes, to the anchor above. Every existing consumer of `urgency()` (relationship.js's cooling trend included) gets a finite number for a never-visited place, which is more honest for them too.

### 3.3 Bands

> **[amended] 2026-12-10:** four bands now: Promise, **Focus** (a due place on this rep's own focus list), Due, Fill. `TIERS = { PROMISE: 0, FOCUS: 1, DUE: 2, FILL: 3 }`. Focus and Due share the within-band key below. A focus place uses the cadence set on its list entry instead of the table, with no bump and no fatigue stretch, and another rep's focus places are never proposed (`focus_elsewhere`). See focus-lists-spec.md §3.1-3.3.

Three, in fixed precedence. Within a band the order is a within-band key; across bands, lower band always wins. `compareRankKeys` stays exactly as it is; only the keys change.

| Band | Membership | Within-band order |
|---|---|---|
| **0 Promise** | binding commitment `promised_date <= date` | days overdue, desc (unchanged from today) |
| **1 Due** | `u >= 1` | `effectiveCadence` asc, then `u` desc, then `place.id` asc |
| **2 Fill** | `u < 1` | `dueIn` asc, then `effectiveCadence` asc, then `place.id` asc |

```js
function rankKey(c) {
  if (c.nextVisitDate && c.nextVisitDate <= today) return [0, daysSince(c.nextVisitDate, today)];
  const { cadence, u, dueIn } = standing(c);         // §3.2
  if (u >= 1) return [1, -cadence, u, -c.place.id];    // negated so the shared higher-first comparator sorts asc
  return [2, -dueIn, -cadence, -c.place.id];
}
```

Band 1's first key is what Bede confirmed: a Weekly place at 1.1× goes before an Every-3-weeks place at 2.8×, which goes before a Quarterly place at 3×. Overdue ratio only orders places that share a cadence.

Band 2 exists so a day with slack is filled by whatever is closest to due, the way a human routes ("I'm on 48th Street anyway"). A fill visit is a real visit and resets the place's clock, which is why fill is safe: a Weekly place picked up three days early comes due again seven days later, not four. There is deliberately **no** window on fill (no "only if due within N days"): a Quarterly place visited 30 days early is not wasted, it is serviced, and it will not be back for another 90.

What is gone: `TIERS.ENDANGERED`, `TIERS.EXPLORATION`, `explorationRank()`, `capacityRank()`, `NEGLECT_MULTIPLIER`, `EXPLORATION_AGING_DAYS`, `places.exploration_eligible_since` and `stampExplorationEligibility()`, and the `Infinity` branch. `TIERS` shrinks to `{ PROMISE: 0, DUE: 1, FILL: 2 }`.

What stays: `eligibility()` and its precedence (do-not-visit → already planned today → due commitment bypasses floor and not-qualified → snooze → locked elsewhere → not qualified → hard floor incl. planned dates), `HARD_FLOOR_DAYS`, the fatigue guard, `capacityConfidence` (it still decides the first visit's type), the commitment bypass, and multi-rep locks.

### 3.4 Zone - by due weight, not by the top candidate

> **[amended] 2026-12-10:** the zone is now chosen by **focus** score first (the same sum over this rep's due focus places only), then by the pool's due score below, then by rank order. A due promise still overrides both. See focus-lists-spec.md §3.4.

Today: the day's zone is the region of `ranked[0]`. Under the rotation that is still right when a promise is due (band 0 wins the zone, as now, and out-of-zone promises are reported as `droppedCommitments`, unchanged). When no promise is due, the zone is the region that has the most due work in it:

```
zoneScore(region) = Σ over band-1 candidates in region of (ZONE_WEIGHT_BASE / effectiveCadence)
```

with `ZONE_WEIGHT_BASE = 90`, so one due Weekly place weighs 12.9, one due Every-3-weeks place 4.3, one due Quarterly place 1. Highest score wins; ties break toward the region of the top-ranked band-1 candidate. A region with a single very overdue Weekly place still loses to a region with three moderately overdue ones, which is the point: a day should reach the most due accounts, not the single most due one.

Measured on 2026-09-04: Southeast Lincoln 131.6, South Lincoln 120.0, East Lincoln 98.6, then a gap to Northeast at 17.1. Day one goes Southeast; after its stops are removed, day two goes South (120.0 vs Southeast's remaining 41.6). The "Somewhere else" per-day override and `orderedZones()` menu stay; the menu is now ordered by zoneScore instead of by first appearance in rank order.

`pickZoneForDay({ explicitZone, algorithmZone })` is unchanged; only how `algorithmZone` is computed changes, in `generateDraft` and `selectDayZone`'s callers.

### 3.5 Pre-qualification is a visit type, not a queue

Unchanged: a place whose `capacityConfidence` is `unknown` gets `pre_qualification` as its default visit type (`defaultVisitTypeForCapacity`), and completing that visit with an answer writes a `capacity_observations` row (`maybeCapturePreQualification`).

Changed: the VisitLogModal's pre-qualification block becomes **required** when the visit type is `pre_qualification` and the place is still `unknown`. Three answers, one of which must be picked:

- Yes, about N a month → observation with N, confidence goes fresh, the place moves onto its real cadence.
- No, they don't refer to homecare → observation with `refers_to_homecare = false`, the place leaves the rotation.
- Couldn't ask → nothing written; the visit still counts (clock resets), and the next visit is a pre-qualification again.

Today, skipping the question leaves the place `unknown` and, because EXPLORATION ignores last-visit, it is back at the top of the queue six days later. Under the rotation it comes back on its cadence like everything else, so the third answer is safe rather than a trap. The requirement exists so "I forgot" is not the silent default.

### 3.6 Key account (the all-star rename)

> **[amended] 2026-12-10: none of this section is current.** The flag is `places.is_all_star` again (migration `20261210000000`), every row was cleared (`20261210010000`), the bump and `KEY_ACCOUNT_TARGET` are gone, and the chip reads `⭐ All-star`. It is display only: nothing in the ranker reads it. The places we are actually betting on go on a rep's focus list instead. See focus-lists-spec.md §3.5. Kept below as the record of what shipped on 2026-09-04.

Same mechanism as today's `bumpCapacityLevel`: move the place up one capacity row before the cadence lookup. High stays high. It is a bump, not a band; a Key account that is not yet due is fill like anything else. What changes is the name, the target, and the copy:

- Column `places.is_all_star` → `places.is_key_account` (migration C, §4).
- `ALL_STAR_TARGET: 25` → `KEY_ACCOUNT_TARGET: 6` in `config/scheduling.js` and `config/tunables.js`. Soft target, live count shown against it, same as now.
- Chip text "All-star" → "Key account". CSS class names follow.
- Copy on the rating screen: "One of the handful of places we have decided to invest in regardless of what the numbers say yet."

Bede will prune the current 22 by hand. The spec does not touch the data.

### 3.7 Referral class and the payer-mix bump

`referrals.class` becomes a constrained field with exactly three values, stored as stable keys, shown as labels:

| Key | Label | Weight (`REFERRAL_CLASS_WEIGHT`) |
|---|---|---|
| `private_pay` | Private pay | 1.0 |
| `va` | VA | 0.6 |
| `medicaid_waiver` | Medicaid waiver | 0.3 |

Weights are Bede's to tune; the defaults encode his ordering, not a measured ratio. Legacy values remap in migration A: `PRIV` → `private_pay`, `MW` → `medicaid_waiver`, `Med.` → `medicaid_waiver` (Bede, 2026-09-04). No `VA` rows exist yet.

**Payer mix** is computed, per place and per person, from referrals in the trailing **365 days** - the measured floor's window, not the dashboard's 90-day `RECENT_WINDOW_DAYS` - so the mix and the floor describe the same year:

```
mix = { private_pay: n, va: n, medicaid_waiver: n, unclassified: n, total: n }
privateShare = private_pay / (total - unclassified)   // null when nothing classified
value = Σ count × weight
```

Computed live in `services/referralMetrics.js` alongside the existing lifetime / last / 90-day numbers. Nothing stored.

**The bump.** In the ranker, a place whose trailing-year `total - unclassified >= MEASURED_MIN_REFERRAL_COUNT` and `privateShare >= PRIVATE_PAY_BUMP_SHARE` (default 0.5) moves up one capacity row, the same way a Key account does. The two bumps stack, capped at high. Capacity itself stays a pure count (capacity-computation-spec.md §2 is untouched); the payer mix changes how *often we go*, not what we say the place *sends*. The bump lives in `schedulingEngine.js` next to `bumpCapacityLevel`, never in `capacity.js`.

**Where it shows.** Top Referrers sorts by `value` and shows the mix as a three-segment bar. Recent Referrals shows the class label on each row. PlaceDetail's People card and PersonDetail's referral log show the mix beside the existing counts. The referral form's Class field becomes three buttons, required on a new referral, optional when editing a legacy row that has none.

### 3.8 Internal places

`places.is_internal` (boolean, default false). Guardian Angels = true in migration B. Effects, every one of them:

- `eligibility()` returns `{ eligible: false, reason: 'internal' }` before anything else, above do-not-visit. It is not a judgment call, it is our own office.
- `services/doNotVisit.js`'s predicate is unchanged; the Places tab, "Log a visit", and manual planning still allow it (a rep may log an office visit if they want). Only *proposing* and *scoring* are blocked.
- Top Referrers excludes people whose current place is internal. Recent Referrals keeps them (they are tracked) but tags them "Call-in".
- `measuredFloorByPlace` and the payer-mix bump skip internal places. Their own capacity number is meaningless (the 2026-09-03 anchor fix made Guardian Angels read Medium off its own call-ins, which is exactly the leak this flag closes).
- Dashboard Recent Referrals head gains one line: `N in the last 90 days · P from partners · C call-ins`. That split is the number Bede actually cares about while call-ins are most of the business.

`do_not_visit` on Guardian Angels becomes redundant. Leave it; it costs nothing and reads as belt-and-braces if anyone ever clears the internal flag by accident.

### 3.9 Explain - the why and the what

Every ranked candidate carries an `explain` object, computed in `rankKey`'s caller and passed through `toPackableStop` so it survives packing, storage, and the draft view:

```js
explain = {
  band: 'promise' | 'due' | 'fill',
  cadenceDays, cadenceLabel,
  anchorKind: 'visit' | 'never',        // never = anchored on created_at
  since, overdueRatio, dueIn,
  promise: { id, promised_date, note } | null,
  firstVisit: boolean,                   // capacityConfidence === 'unknown'
}
```

Rendered as two short lines on a proposed stop (§8), and on the dashboard's due list. The **why** line is mechanical:

| State | Why line |
|---|---|
| promise | `Promised · Sep 2 · "bring the brochure"` |
| due, anchorKind visit | `Due · Weekly · last visit 12 days ago` |
| due, anchorKind never | `Due · Weekly · never visited` |
| fill | `Nearby · Quarterly · due in 30 days` |

The **what** line is derived from state, in this precedence:

| Condition | What line |
|---|---|
| promise | the promise note, or `Keep the promise` |
| firstVisit | `Pre-qualify: do they refer to homecare, and about how often?` |
| relationship weak, capacity high | `Find the decision maker and get a name` |
| relationship weak | `Introduce yourself, leave materials, get a name` |
| relationship cooling (relationship.js trend) | `Re-engage: it has been a while` |
| otherwise | `Check in, keep it warm, ask for a referral` |

Both lines are copy, not data; the table above is the single source and lives in one client module so the planner, the dashboard, and PlaceDetail cannot drift.

Language rule, from the no-targets decision: "Due," never "Overdue by 40 days," for rotation stops. Promises are the one exception and keep their overdue-ness, because a promise is a thing a human said to another human.

## 4. Schema

Four migrations, in this order, none of them blocking the ranker (Phase 1 in §12 ships against the existing schema).

### Migration A - `referrals.class` becomes constrained

Text column stays text (SQLite has no enum, and the existing convention is app-level validation, see `categories`). Data remap in the same migration: `PRIV` → `private_pay`, `MW` → `medicaid_waiver`, `Med.` → `medicaid_waiver`, anything else → `null` with the original value appended to `notes` as `[class: <value>]` so nothing is lost. `routes/referrals.js` rejects any value not in the three keys; `GET /api/referrals/classes` returns the fixed list with labels and stops reading distinct values from the table.

### Migration B - `places.is_internal`

`boolean NOT NULL DEFAULT false`, then `UPDATE places SET is_internal = true WHERE name = 'Guardian Angels'` guarded by an exact-name match and a row count check (exactly one row, else throw - the migration must not guess).

### Migration C - `is_all_star` → `is_key_account`

`ALTER TABLE ... RENAME COLUMN` - native in SQLite ≥ 3.25 and in Postgres, no table rebuild, so the dropColumn FK hazard does not apply. Still `exports.config = { transaction: false }` plus the PRAGMA guard, same shape as `20260901000000_add_sessions_table.js`, for uniformity. Down renames it back.

### Migration D - drop `places.exploration_eligible_since`

A real `dropColumn` on SQLite, so it **does** hit the rebuild hazard (see `reference_sqlite_dropcolumn_hazard` and `20260825000000_drop_retired_place_columns.js`): `transaction: false`, `PRAGMA foreign_keys = OFF` around the alter, re-enable after. Ships last, after every reader is gone (`capacity.js`, `routes/places.js`, `routes/visits.js`, `scripts/import-excel.js`, `api.js`, `PlaceDetail.jsx`).

### Settings (`config/scheduling.js` + `config/tunables.js`)

Removed: `NEGLECT_MULTIPLIER`, `EXPLORATION_AGING_DAYS`. Renamed: `ALL_STAR_TARGET` → `KEY_ACCOUNT_TARGET`, default 25 → 6. Added: `ZONE_WEIGHT_BASE` (90), `PRIVATE_PAY_BUMP_SHARE` (0.5), `REFERRAL_CLASS_WEIGHT.{private_pay,va,medicaid_waiver}` (1.0 / 0.6 / 0.3). The Visit Cadence section blurb is rewritten to describe bands and due dates; the current text describes a ranker that does not exist any more.

## 5. `services/schedulingEngine.js`

- `standing(candidate, { today, config })` - new pure function returning `{ cadence, label, anchor, anchorKind, since, u, dueIn }`. `urgency()` becomes a thin wrapper returning `standing().u` so its existing callers keep working.
- `bumpCapacityLevel(level, { isKeyAccount, privatePayProducer })` - takes both bumps, stacks, caps at high.
- `rankKey` per §3.3. `compareRankKeys`, `compareDesc`, `rankCandidates` unchanged.
- `eligibility` gains the `internal` check at the top.
- `explain(candidate, standing)` per §3.9.
- Deleted: `explorationRank`, `capacityRank`, the EXPLORATION/ENDANGERED branches, `TIERS.ENDANGERED`, `TIERS.EXPLORATION`.

Candidate shape gains two fields from `buildCandidatePool`: `privatePayProducer` (boolean, from the payer mix) and `place.is_internal` / `place.is_key_account` via the row itself.

## 6. `services/scheduleGenerator.js`

- `zoneByDueWeight(ranked, config)` - new, per §3.4. `orderedZones` returns regions sorted by that score (still deduped, still skipping null regions).
- `generateDraft`: `algorithmZone` comes from `zoneByDueWeight`; band-0 presence short-circuits to the top promise's region as today.
- `fillDayFromZone` / `topUpDay`: **no logic change.** They already consume `candidates` in rank order and top up from the same list, so with band 2 sitting after band 1 the fill behaviour falls out of the ordering. `toPackableStop` passes `explain` through.
- `outOfZoneCommitments`, `droppedCommitments`: unchanged.

## 7. Consumers

- `services/scheduleDraft.js`: `buildCandidatePool` attaches the payer mix flag and stops attaching anything exploration-related. `loadDraftView` / `loadDraftDayView` attach `explain` per stop the same way they attach `capacity_level` today (recomputed at view time from a fresh pool for that date, never stored). `getSuggestions` returns `explain` per suggestion and, since it slices the ranked list, naturally offers next-due then fill. `rankedCandidatesForDay`, `selectDayZone`, `getDayZones`: only the zone ordering changes.
- `routes/dashboard.js`: new section **`due_now`** - org-wide, not per rep (the pool is shared): `{ count, by_label: { Weekly: n, ... }, promises_due: n, items: top N by rank with explain }`. Top Referrers per §3.7/§3.8. Recent Referrals gains the partner/call-in split.
- `routes/places.js`: `GET /api/places` gains `standing` per row (`cadenceLabel`, `dueIn`, `band`) and a `sort=due` option (band, then within-band key). `GET /api/places/:id` gains the full `standing` + `explain`. `is_key_account` replaces `is_all_star` in `EDITABLE`, the filter, the rater, and the meta endpoint; `is_internal` joins `EDITABLE`.
- `routes/visits.js`: `maybeCapturePreQualification` unchanged; the requirement in §3.5 is enforced client-side in the form and server-side as a 400 when `visit_type === 'pre_qualification'`, the place is `unknown`, and neither `capacity_refers_to_homecare` nor `capacity_could_not_ask: true` is present.
- `services/relationship.js`: reads `urgency()` for the cooling trend; gets finite numbers now. No other change.
- `services/referralMetrics.js`: adds the payer mix (§3.7) to every metrics object it already returns.

## 8. UI changes

### Dashboard (`Dashboard.jsx`)

- The Today card, when nothing is planned for today, stops saying "Nothing left for today" (that is the *finished* message and it now only shows once every planned stop is done). Instead: `Nothing planned yet · 47 places due · 0 promises due` and one primary button, **Plan Today from Here** - geolocate, today's date, `DEFAULT_HOURS_PER_DAY`, generate, land in the Route Planner with the proposal open. Secondary link: `Plan other days`. The `onNavigateToPlanner` prop that is passed but never called today becomes the hand-off.
- New card **Due Now**, org-wide: the count by cadence label as small stat tiles (Weekly 22 · Every 3 weeks 24 · Monthly 1), then the top N with why-lines, each opening PlaceDetail. Quarterly shows its count too, and `0 due until Oct 4` when that is true - visible, not hidden, per the no-rescue decision.
- Top Referrers → sorted by value, mix bar per row, internal people excluded. Recent Referrals → class label per row, partner/call-in split in the head.
- No week target, no progress bar. The This Week strip stays as history.

### Route Planner (`RoutePlanner.jsx`)

- Each proposed stop gets the why line and the what line under the name, replacing nothing. A new chip family per UI_SPEC's decision rule (a new value set gets its own prefix): `DueChip` → `.badge.due-*` with `promise` / `due` / `fill`, texts `Promise`, `Due`, `Nearby`. The existing commitment badge becomes the promise chip's detail rather than a separate element.
- Cadence label as plain `.tiny` text beside the chip.
- Suggestions list shows the same chip and why line.

### Places / People / PlaceDetail

- Places: new column **Standing** - `Weekly · Due` / `Quarterly · due Oct 4`; new sort **Due first**; "All-star" chip and filter → "Key account". Capacity chip stays (it is a different fact).
- PlaceDetail: the Upcoming Visits card gains a first row, **Rotation**: cadence label, why line, what line, and "Never visited · counting from Jul 6" when anchored on `created_at`. The Capacity card copy "Never pre-qualified - estimated from your capacity rating" stays; it is still true.
- Rate Capacity modal: the All-star toggle → Key account, count `n of 6`.
- Place form: `Internal` checkbox, with copy `Our own office. Never proposed, never scored.`

### Visit log (`VisitLogModal.jsx`)

Per §3.5: when the visit type is pre-qualification and the place is `unknown`, the "Do they refer to homecare?" block is required and gains a third button, `Couldn't ask`. Save is disabled until one is chosen.

### Referral form (`ReferralModal.jsx`)

Class → three buttons (Private pay / VA / Medicaid waiver), required for a new referral.

### Settings

Two tunables removed, four added, one renamed, and the Visit Cadence blurb rewritten. Everything else untouched.

### Titles

Per UI_SPEC.md's title rules: `Due Now`, `Plan Today from Here`, `Rotation`, `Standing`. Raised dots as separators.

## 9. Expected behaviour on the live book (measured 2026-09-04)

Run with the §3 rules against the real pool, haversine packing, four-hour day, city-centre start. Not a prediction; the numbers below came out of the simulation and are the acceptance check for Phase 1.

| | |
|---|---|
| Eligible | 265 (3 do-not-visit excluded, Guardian Angels among them) |
| Due today | 47: Weekly 22, Every 3 weeks 24, Monthly 1 |
| Fill | 218, of which 217 Quarterly, all due 2026-10-04 |
| Day-one zone | Southeast Lincoln (score 131.6) |
| Day one | 7 stops, all Weekly, all pre-qualification, 232 of 240 minutes |
| Day-two zone | South Lincoln (120.0) |

The one Monthly due place is Bridge to Better Living, which the 2026-09-03 anchor fix moved to Medium and whose manually-set Strong relationship gives it the 30-day cell. Under the old ranker it sat at position 56.

Day one looks similar to today's proposal on purpose: the top of the book is the same 22 places either way. The difference starts in week two, when those 22 come back on their cadence instead of falling to position 244.

## 10. Tests

Numbered so the build can tick them off. All pure unless marked DB.

1. `standing`: never-visited anchors on `created_at`, finite `u`; visited anchors on last visit; fatigue stretches cadence; label matches number at each boundary (7, 10, 14, 21, 30, 60, 90, 91).
2. `rankKey`: promise beats due beats fill regardless of ratio; within due, shorter cadence beats larger ratio (Weekly 1.1× before Every-3-weeks 2.8× before Quarterly 3.0×); within a cadence, larger ratio first; id tiebreak deterministic.
3. `rankKey` fill: soonest-due first; a Weekly place due in 3 days sorts before a Quarterly place due in 5.
4. Bumps: Key account moves low→medium, medium→high, high stays; private-pay producer the same; both stack low→high; internal never bumped.
5. `eligibility`: internal is ineligible even with a due promise; everything else unchanged (the existing precedence tests keep passing).
6. `zoneByDueWeight`: one Weekly due (12.9) beats two Every-3-weeks due (8.6); three Every-3-weeks due (12.9) ties one Weekly due and breaks to the top-ranked candidate's region; a due promise overrides the score.
7. `generateDraft` multi-day: day two's zone is recomputed after day one's stops are removed (the measured Southeast → South hand-off).
8. `fillDayFromZone`: a day with slack after all due stops takes fill stops in soonest-due order; a day with more due stops than budget takes none.
9. `explain`: why/what lines for each state in the §3.9 tables, including the anchorKind `never` wording.
10. Payer mix (DB): counts and share over the trailing 365 days; unclassified excluded from the share; `value` uses the weights; internal places skipped.
11. `maybeCapturePreQualification` (DB): `could_not_ask` writes nothing and the visit still completes; the 400 fires only for pre-qualification visits at `unknown` places.
12. Migration A remap (DB): `PRIV`/`MW`/`Med.` land where §3.7 says; an unknown value goes to null and into notes.
13. Dashboard (DB): `due_now` counts match the ranker; Top Referrers excludes internal; the partner/call-in split sums to the recent count.
14. Side-by-side script (`scripts/rotation-compare.js`): prints old vs new first-five-days for the live pool. Not a test, but Phase 1 is not done until Bede has looked at its output.

## 11. Explicitly out of scope

- Per-rep territories or account ownership. Rejected. **[amended] Reopened and built 2026-12-10 as focus lists (about 10 places per rep, over a shared pool), not full territories - see focus-lists-spec.md.**
- Visit or referral targets, quotas, streaks, "on track" language. Rejected.
- Any rescue, aging, or promotion for long-cadence places. Rejected; fill is the mechanism.
- Weighting the capacity *count* by payer class. Capacity's definition is locked; quality changes cadence via the bump, not the number.
- Changes to the relationship model, the drive-time model, the optimizer, commitments, manual planning, or the Visits/Calendar tabs.
- Pruning the current 22 all-stars to ~6. Bede's, by hand, after the rename. **[amended] 2026-12-10: overtaken - all 22 were cleared when the flag became display-only (focus-lists-spec.md Appendix A).**
- A "tracking since" date separate from `created_at`. Not needed until a place enters the book long after we started watching it, which has no current case.

## 12. Build order

Each phase leaves the app working and shippable. Phase 1 is the one that changes what reps are told to do; everything after it is about *explaining* and *feeding* it.

1. **Ranker** - §3.2, §3.3, §5, §6, the internal check with a temporary `name === 'Guardian Angels'` shim until migration B lands, and the compare script (test 14). Done when tests 1-9 pass and Bede has read the side-by-side for the live book.
2. **Explain** - §3.9 through the draft views, the suggestions list, and the Route Planner rows (§8). Done when every proposed stop has a why and a what.
3. **Dashboard** - `due_now`, the empty-Today rewrite, Plan Today from Here (§8). Done when a rep who opens the app on a blank Monday can be on the road in two clicks.
4. **Referral class + payer mix + internal flag** - migrations A and B, §3.7, §3.8, the form and card changes, the required pre-qual answer (§3.5). Done when Top Referrers shows the mix and Guardian Angels has left it.
5. **Rename and cleanup** - migration C, then D last; `KEY_ACCOUNT_TARGET`; Settings edits; delete every exploration reader; the HANDOFF.md §27 write-up and the README's "How the app decides where to go" rewritten to match. Done when `grep -rn exploration server/src client/src` returns only migrations.


---

## 13. As built (2026-09-04)

Every phase of §12 landed the same day. Differences from the spec above, all
small, all deliberate:

- **[as built]** `explain` also carries `capacityLevel` and `relationshipLevel`.
  The what-line (§3.9) is chosen from them client-side, and passing them
  through beat re-deriving a place's levels in the browser.
- **[as built]** `buildCandidatePool` gained a `placeIds` option. The draft
  views need standing for a handful of stops on every reload; computing
  relationship and capacity for all 268 places each time was needless work
  for the same answer.
- **[as built]** The Due Now card's counts come back `by_label` in cadence
  order (shortest first), not alphabetically - "Weekly 22 · Every 3 weeks 24"
  reads as a priority order, which is what it is.
- **[as built]** Top Referrers ranks by payer value with count as the
  tiebreak, and the value expression is TWO functions (one for ORDER BY with
  its `desc`, one for the SELECT alias). Sharing one string put a
  single-referral partner at the top of the leaderboard; `dashboard.test.js`
  now pins the ordering.
- **[as built]** `toDateOnly` moved to `services/dateOnly.js`. The rotation's
  anchor is its third caller, which settled the consolidation question
  `capacity.js` had left open.
- **[as built]** Nothing was built to prune the 22 places still flagged as
  Key accounts down to 6. That is Bede's call, by hand, on the Rate capacity
  screen - the count now reads "22 of 6" and warns.

### Measured on the live book the day it shipped (2026-09-04)

| | |
|---|---|
| Eligible places | 265 of 268 (3 do-not-visit, one of them now internal) |
| Due today | 47: Weekly 22, Every 2 weeks 1, Every 3 weeks 24 |
| Not yet due | 218, of which 217 Quarterly, all due 2026-10-04 |
| Day one | Southeast Lincoln, 9 stops, 3h51m of 4h |
| Private-pay bump earned by | Bridge to Better Living, A Place for Mom |
| Referral classes remapped | 46 private pay, 29 Medicaid waiver, 0 unmapped |
| Recent referrals split | 7 in 90d: 5 from partners, 2 call-ins |

The one "Every 2 weeks" place is Bridge to Better Living: the measured-floor
anchor fix moved it to medium capacity, the private-pay bump moved it to
high, and its Strong relationship puts it on the 14-day cell. Under the old
ranker it sat at position 56 reading "Low, ~0/month".
