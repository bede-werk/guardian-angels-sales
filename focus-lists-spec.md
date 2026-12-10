# Focus Lists and All-Stars - Spec

Target: Guardian Angels Sales Scheduler
Status: **BUILT 2026-12-10, Phases 1-5 of §12** (commits 982e1e8, 6eb19e7, 7d21051, f32ed1a, and the docs). **Not deployed: Phase 6 waits for Bede.** Production is still on `main` from 2026-09-02. What was built differs from this document where it is marked **[as built]**; §13 lists every difference in one place.
Builds on: rotation-spec.md (bands, standing, zone weight, explain). This spec amends rotation-spec.md §0 ("Pool") and §11 ("Per-rep territories or account ownership. Rejected.") and §3.6 (Key account).
Does not depend on: rotation-cold-start-2026-09-18.md (the Intake band). See §10.

## 0. Decisions already made (do not reopen)

Put to Bede on 2026-12-10 and answered. They are constraints on this spec, not options in it.

| Decision | Answer |
|---|---|
| Why | Nobody knows yet which 5-6 places will become the real referral partners. That is found by visiting the likely ones and narrowing down over time. |
| Model | Each rep has a **focus list** of about 10 places, visited first. Leftover time goes to the **shared pool**: every place not on anyone's list, ranked by the rotation as it is today. |
| Ownership | A place is on **at most one** rep's list. |
| Removing | A rep can take a place off their list. It goes back to the pool. `do_not_visit` stays the tool for "nobody should go here." |
| Adding | A rep can put a pool place on their list at any time. |
| Cadence | Each focus place has a cadence the rep can set by hand, from a short list. A place added to a list starts on a default from Settings: **Weekly**. |
| Priority | A rep's due focus places come before everything in the route planner **except a due promise**, which still comes first. A focus place jumps the line only **once it is due**; a not-yet-due focus place waits behind due pool places. (Confirmed 2026-12-10.) |
| Other reps' focus places | The route planner **never proposes** them. Anyone can still plan or log a visit there by hand, with a warning. (Confirmed 2026-12-10.) |
| Focus place says "we don't refer" | **Kept** on the list and still proposed: the rep chose it. **Flagged** on the list and on PlaceDetail as `Said they don't refer · remove?` so the rep decides. (Confirmed 2026-12-10.) |
| List size | Soft limit of 10, from Settings. Warns above it, never blocks. |
| First lists | Bede assigns them. Reps adjust their own after that. No admin role: any rep can edit any list (see §11). |
| All-star | A flag any rep sets by hand: "one of our prized places." **Display only.** No cadence effect. Referrals tracked as always. No computed "made it" rule. |
| The current 22 Key accounts | Cleared. The flag starts empty under its new meaning. |

## 1. Why

Measured 2026-12-10 against a copy of production with the rotation's migrations applied (269 places, 47 completed visits, 75 referrals):

- The top of the book is 22 places, all Weekly, and they are exactly the 22 Key accounts. 17 of them have never sent a referral.
- The places that actually refer sit lower: Bridge to Better Living (15 referrals, 9 private pay) is Monthly; Oasis (12, all private pay) is Every 3 weeks; AseraCare Hospice (7, all private pay) is Quarterly.
- The Key-account flag cannot fix this. It moves a place up one capacity row, and 20 of the 22 are already rated high, so the flag does nothing for them. Taking it away leaves 20 of the 22 at Weekly.
- The book asks for about 47 visits a week. Production saw about 8 a week this fall, almost all from one rep.

The rotation is correct about ordering. What it lacks is a way to say "these are the places *we* are betting on right now," per rep, chosen by a human and easy to change. That is a focus list.

## 2. Definitions (locked)

- **Focus list**: the set of places a rep is currently betting on. Each entry has a place, a rep, a cadence (manual or default), and when it was added.
- **Shared pool**: every eligible place that is not on any rep's focus list.
- **Focus cadence**: the number of days between visits to a focus place. Chosen from `FOCUS_CADENCE_CHOICES` = 7 / 14 / 21 / 30 (Weekly / Every 2 weeks / Every 3 weeks / Monthly). `null` means "use the default," `FOCUS_DEFAULT_CADENCE_DAYS`.
- **All-star**: `places.is_all_star`. A human judgment, set and cleared by hand. Nothing in the ranker reads it.

Consequences that follow directly:

- A focus place's cadence **replaces** the capacity × relationship table for that place. No bumps, no fatigue stretch. The rep said Weekly, so it is Weekly.
- A place's standing (anchor, since, overdue ratio, due-in) works exactly as rotation-spec.md §3.2 says. Only where the cadence comes from changes. The anchor is still the last completed visit **by anyone**: if Lisa visits Nikki's focus place, the clock resets, because the place was visited.
- Leaving a list clears the manual cadence. Back in the pool, the place reads the table again. If it is added again later, it starts on the default.
- Focus is a rule about **proposals**, not a lock. It never blocks a manual plan, a logged visit, or a commit (same principle as `feedback_route_planner_proposals_only`).

### 2.1 How logged work feeds back, before and after

Bede asked for this to be written down, because focus lists change it. Verified against `routes/visits.js`, `config/relationship.js`, `services/capacity.js` and `services/scheduleDraft.js` on 2026-12-10.

What a rep records: on a **visit**, who they met (named person / staff / receptionist / nobody), how it went (substantive / introduced someone new / brief / materials only / unavailable / declined), whether the contact asked us for something, and optionally a pre-qualification answer, a promise to come back on a date, or which outstanding promises this visit kept. **Referrals** are logged separately.

| What's recorded | What it drives today | For a **focus** place after this spec | For a **pool** place after this spec |
|---|---|---|---|
| Any completed visit | Resets the place's clock (the anchor in rotation-spec.md §3.2) | Unchanged | Unchanged |
| Met-with × outcome | Relationship score: per person, rolled up to the place, decaying (half-life 30 days for hospitals, hospice, PT, physicians, rehab, assisted living, community partners, legal; 60 otherwise), thresholds strong 3.4 / medium 1.4. Sets one axis of the cadence table; drives the warming/cooling trend and the what-line | **Shown, no cadence effect.** Relationship chip, trend and what-line still appear | Unchanged |
| Asked us for something; known personal details; has ever referred | Reciprocity multipliers on the relationship score | Shown, no cadence effect | Unchanged |
| Pre-qualification answer | Capacity level (the cadence table's other axis); "don't refer" removes the place from proposals | Capacity shown, no cadence effect; **"don't refer" flags instead of removing** (§3.3) | Unchanged |
| Promise to come back on a date | Band 0, ahead of everything on that date; a visit can discharge it | Unchanged: a promise still beats focus | Unchanged |
| 4+ visit days in 30 | Cadence stretched 1.5× (fatigue) | **No effect**: the rep's cadence is exact | Unchanged |
| Referrals | Raise capacity via the measured floor; mostly-private-pay moves the place up one cadence row; dashboard Top Referrers | **Shown, no cadence effect** | Unchanged |

The short version: for a focus place, logged work stops steering the **schedule** and instead informs the **rep's own decisions** (keep it, drop it, change its cadence, mark it ⭐). Every number is still computed and shown on PlaceDetail, the focus-list row and the stop. For the pool, the automatic loop runs exactly as it does today.

Not in this spec, but worth noting as a likely follow-up: nothing yet *suggests* list changes from that data (for example "8 visits, no referral, relationship still weak · consider removing", or "pool place warming up fast · consider adding"). The data to do it exists once visits are being logged.

## 3. The model

### 3.1 Bands

Four bands, in fixed precedence. `compareRankKeys` is unchanged.

| Band | Membership | Within-band order |
|---|---|---|
| **0 Promise** | binding commitment `promised_date <= date` | days overdue, desc (unchanged) |
| **1 Focus** | on **this rep's** list and `u >= 1` | `cadence` asc, then `u` desc, then `place.id` asc |
| **2 Due** | not on this rep's list and `u >= 1` | unchanged from rotation-spec.md §3.3 |
| **3 Fill** | `u < 1` (focus or not) | unchanged |

```js
const TIERS = { PROMISE: 0, FOCUS: 1, DUE: 2, FILL: 3 };

function rankKey(c) {
  if (c.nextVisitDate && c.nextVisitDate <= c.today) return [TIERS.PROMISE, daysSince(c.nextVisitDate, c.today)];
  const s = standing(c);
  const mine = c.forUserId != null && c.focus?.userId === c.forUserId;
  if (s.u >= 1) return [mine ? TIERS.FOCUS : TIERS.DUE, -s.cadence, s.u, -c.place.id];
  return [TIERS.FILL, -s.dueIn, -s.cadence, -c.place.id];
}
```

A focus place that is **not yet due** is fill like anything else. Leftover time goes to the pool's due places first, which is what "if there's extra time, work the pool" means. A focus place visited early from fill is still serviced: its clock resets.

With no `forUserId` (the org-wide callers in §6), band 1 is always empty and focus places rank in band 2 on their focus cadence. That is the honest org-wide answer: they are due, and someone owns them.

### 3.2 Cadence

```js
function effectiveCadenceDays({ place, focus, recentCompletedCount, relationshipLevel, capacityLevel, privatePayProducer, config }) {
  if (focus) return focus.cadenceDays ?? config.FOCUS_DEFAULT_CADENCE_DAYS;   // no bumps, no fatigue
  const level = bumpCapacityLevel(capacityLevel, { privatePay: privatePayProducer });   // key-account bump removed (§3.5)
  let cadence = targetCadenceDays(level, relationshipLevel, config);
  if (recentCompletedCount >= config.FATIGUE_THRESHOLD) cadence *= config.FATIGUE_MULTIPLIER;
  return cadence;
}
```

`cadenceLabel` is unchanged. 7 / 14 / 21 / 30 label as Weekly / Every 2 weeks / Every 3 weeks / Monthly. `HARD_FLOOR_DAYS` is 5, below the shortest choice, so a Weekly focus cadence can always be honoured.

`focus` is the place's **active** focus entry whoever owns it, not just this rep's. Cadence describes the place, not the viewer.

### 3.3 Eligibility

One new reason, `focus_elsewhere`: the place is on a different rep's active list and `forUserId` is set.

Precedence: directly after `locked_elsewhere`, and like it, **not** bypassed by a due promise. The promise still shows to the rep who owns the place. Absolute reasons (internal, do_not_visit, already_planned_today) still come first.

`eligibility()` is reached only from candidate selection, so this never touches manual planning, Log a Visit, or the Places directory.

**Not-qualified does not exclude a focus place.** Today a place whose pre-qualification answer was "no, they don't refer to homecare" (`capacityQualified === false`) is ineligible unless a promise is due. A place with an active focus entry skips that check: a rep explicitly chose it, and the human choice outranks the answer, the same reasoning that lets a due promise bypass it. The place is flagged instead (§3.6, §7). For a place on **another** rep's list, `focus_elsewhere` already excluded it one step earlier, so in practice this only matters to the owner and to the org-wide callers.

Resulting precedence: internal → do_not_visit → already_planned_today → snoozed → locked_elsewhere → **focus_elsewhere** → (no due promise **and not a focus place**) not_qualified → (no due promise) hard floor.

### 3.4 Zone

rotation-spec.md §3.4 scores each region by `Σ ZONE_WEIGHT_BASE / cadence` over band-1 (due) candidates. That breaks here. A pool place on a high/weak Weekly cadence weighs 12.9, more than a focus place on Every 2 weeks (6.4), so a day could be pulled toward pool places and leave the rep's own list undone.

New rule, lexicographic like the promise override:

1. A due promise still decides the zone (unchanged).
2. Otherwise, if this rep has any band-1 (focus) candidates, the zone is the region with the highest **focus** score (`Σ ZONE_WEIGHT_BASE / cadence` over band 1 only).
3. Otherwise, the zone is the region with the highest **pool due** score (band 2), exactly as today.

Ties break toward the higher band-2 score, then toward the region of the top-ranked candidate. `orderedZones` (the "Somewhere else" menu) sorts by the same pair, focus score then pool score. Once a focus-zone day is packed with its focus stops, it fills with pool due and fill stops **in the same zone**.

**[as built] The packer did need a change.** This section originally said the fill "falls out of the ordering with no packer change". That was wrong. The optimizer is given the top `MAX_OPTIMIZE_STOPS` (18) candidates for a zone, but a 4-hour day holds about 9, and its budget trim kept whatever came first **on the route**, not whatever ranked highest. Measured on the local book: Lisa's due focus place, Bridge to Better Living, sits at the edge of Southeast Lincoln, was routed last, and lost its day to nine pool stops. `fillDayFromZone` now protects band 0 and band 1 stops (due promises and due focus places): if one is cut, it drops the lowest-ranked unprotected stop and re-solves. `topUpDay` rejects any trial that loses a protected stop. Side effect: a due promise is now **kept** in this case. Before, it was cut and only reported in `droppedCommitments`. `droppedCommitments` still reports a promise that loses out to other promises, or that is out of zone.

### 3.5 All-star (replaces Key account)

- Column `places.is_key_account` → `places.is_all_star` (migration F), then every row set false (migration G, §4).
- `bumpCapacityLevel` loses the `keyAccount` input. The private-pay bump stays.
- `KEY_ACCOUNT_TARGET` is removed. No target: Bede chose a plain flag, with no count to hit.
- Chip: `⭐ All-star`, shown on the Places row, the PlaceDetail header, a proposed stop, and a dashboard row. Set or cleared from PlaceDetail and the place form. Any rep.
- Removed from the Rate Capacity modal. It is no longer a capacity input, and the modal is about capacity.
- `routes/places.js` sorting (`a.is_key_account` first, line 54) keeps its behaviour under the new name: all-stars sort first among equals.

Side effect, measured: two of the 22 (Cheney Ridge Family Medical Clinic, Gateway Vista) are medium capacity and move from Weekly to Every 3 weeks when the bump goes. The other 20 stay Weekly in the pool unless they go on a focus list. See §11 on whether the pool table should be retuned.

### 3.6 Explain

`explain` gains:

```js
band: 'promise' | 'focus' | 'due' | 'fill',
focus: { userId, userName, manualCadence: boolean } | null,
allStar: boolean,
saidNoReferrals: boolean,   // capacityQualified === false; only ever true on a stop for a focus place (§3.3)
```

Why line, added rows (rotation-spec.md §3.9's table otherwise unchanged):

| State | Why line |
|---|---|
| focus | `Focus · Weekly · last visit 9 days ago` |
| focus, never visited | `Focus · Weekly · never visited` |
| fill, on my list | `Nearby · Focus · due in 4 days` |

The what-line table is unchanged. It already keys off relationship, capacity and first-visit, which still apply.

## 4. Schema

### Migration E - `focus_list_entries`

History, not a single column, per this project's detach-not-delete rule: removing a place from a list closes the entry, it never deletes it. That keeps "what was on Nikki's list in March, and what came off" answerable later, which matters for narrowing to 5-6.

**[as built] `place_id` is nullable, `ON DELETE SET NULL`, with a `place_name` snapshot (Bede's call, 2026-12-10).** The premise below, that places are never deleted, was wrong: `DELETE /api/places/:id` removes the row and detaches its people and visits. `RESTRICT` would have turned deleting any place that had ever been on a list into a 500. Entries now detach the way visits do, and the delete route closes any active entry and refreshes the snapshot in the same transaction (`detachPlaceFromLists`). A detached entry (NULL `place_id`) never collides in the unique index.

As originally specified:

```
focus_list_entries
  id               integer pk
  place_id         integer not null  -> places.id   (on delete: restrict; places are detached, not deleted)
  user_id          integer not null  -> users.id
  cadence_days     integer null      -- null = FOCUS_DEFAULT_CADENCE_DAYS; else one of FOCUS_CADENCE_CHOICES
  added_at         datetime not null default now
  added_by         integer null      -> users.id  (on delete set null)
  removed_at       datetime null     -- null = active
  removed_by       integer null      -> users.id  (on delete set null)

unique index focus_one_active_per_place on (place_id) where removed_at is null
index on (user_id) where removed_at is null
```

The partial unique index is plain SQL on both engines (`knex.raw`). It is what enforces "at most one rep" at the database, not just in the route.

### Migration F - rename `is_key_account` → `is_all_star`

`RENAME COLUMN`, no table rebuild. `transaction: false` plus the PRAGMA guard for uniformity, same shape as `20260904020000_rename_all_star_to_key_account.js`. Down renames it back.

### Migration G - clear `is_all_star`

`UPDATE places SET is_all_star = false`, logging the id and name of every row it changes. Down is a deliberate no-op: the old list was a different concept and must not come back by accident. The 22 names as of 2026-12-10 are in Appendix A for the record.

### Settings (`config/scheduling.js` + `config/tunables.js`)

New section **Focus Lists**:

| Key | Default | Help (summary) |
|---|---|---|
| `FOCUS_DEFAULT_CADENCE_DAYS` | 7 (Weekly - Bede, 2026-12-10) | The cadence a place starts on when it is added to a focus list. Must be one of the choices. |
| `FOCUS_LIST_TARGET` | 10 | The soft size of a rep's list. Above it, the list warns. Nothing is blocked. |

`FOCUS_CADENCE_CHOICES` (7/14/21/30) is a code constant, **not** a tunable. The labels come from `cadenceLabel`, and a free number would produce labels like "Every 10 days" that no rep picked.

Removed: `KEY_ACCOUNT_TARGET`. The Visit Cadence blurb gains one sentence: "A place on a rep's focus list uses the cadence set there instead of this table."

## 5. Server

### `services/focusLists.js` (new)

- `activeFocusByPlace(db, placeIds?)` → `Map<place_id, { entryId, userId, userName, cadenceDays }>`. One query, batched, for the pool builder.
- `listForUser(db, userId, { today })` → entries with place, standing and explain (including `saidNoReferrals`), plus `loadPerWeek = Σ 7 / effectiveCadence`, `{ count, target }`, and `flagged` (how many entries say they don't refer).
- `addToList(db, { placeId, userId, byUserId, move = false })`. If the place is on another rep's list: `409 { error, owner }` unless `move`, which closes that entry (`removed_by = byUserId`) and opens the new one in one transaction. Adding a place already on this rep's list is a no-op that returns the existing entry.
- `setCadence(db, entryId, cadenceDays | null)`. 400 unless the value is `null` or in `FOCUS_CADENCE_CHOICES`.
- `removeFromList(db, entryId, byUserId)` sets `removed_at` and `removed_by`.

The add and move writes rely on the partial unique index for the race (two reps adding the same place at once). A unique violation maps to the same 409 as the pre-check, same pattern as the double-booking fixes in `project_multiuser_audit`.

### `routes/focus.js` (new, mounted at `/api/focus`)

| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/focus` | `?user_id=` (default: me) | the list, load, count/target |
| POST | `/api/focus` | `{ place_id, user_id?, move? }` | `user_id` defaults to me; any rep may set another rep's list (§0) |
| PATCH | `/api/focus/:id` | `{ cadence_days }` | null resets to default |
| DELETE | `/api/focus/:id` | | closes the entry; never deletes |
| GET | `/api/focus/place/:placeId` | | **[as built]** `{ focus: { entry_id, user_id, user_name, cadence_days } \| null }`, so the plan and log forms can show the warning before saving |

### `services/scheduleDraft.js`

- `buildCandidatePool(db, { today, placeIds, forUserId = null })` attaches `focus` (from `activeFocusByPlace`) and `forUserId` to each candidate.
- `generateAndPersistDraft`, `rankedCandidatesForDay`, `getSuggestions`, `getDayZones` pass the draft owner's id as `forUserId`. Drafts already belong to the rep who generates them (`assertOwnsDraft`).
- `explainForPlaces` (the draft view) passes the draft owner too, so a stored stop shows "Focus" for its owner.
- `commitDay` does **not** re-check `focus_elsewhere`. Focus is a proposal rule, not a lock (§2).

### `services/schedulingEngine.js`

`TIERS`, `rankKey`, `effectiveCadenceDays`, `eligibility` and `explain` change as §3 says. `standing` is unchanged apart from reading the new cadence.

### `services/scheduleGenerator.js`

`orderedZones` / `zoneByDueWeight` per §3.4. Every `TIERS.DUE` check is reviewed. The zone code must count band 1 and band 2 separately, and nothing may assume `DUE === 1` any more.

### `routes/dashboard.js`

`due_now` keeps its org-wide pool numbers and gains `focus` for the requesting rep: `{ due, total, target, load_per_week, items }`, with items in band-1 order. The org-wide part runs with no `forUserId`, as §3.1 describes.

### `routes/places.js`

- `GET /api/places` rows gain `focus: { user_id, user_name, cadence_days } | null`. New filter `focus=mine|any|none|<userId>`. `keyAccount=1` becomes `allStar=1`.
- `GET /api/places/:id` gains the same `focus` object and its entry id, so PlaceDetail can act on it.
- `EDITABLE`: `is_key_account` → `is_all_star`. The bulk rating endpoint stops accepting the flag (§3.5). The meta endpoint drops `keyAccountTarget`.

### Warnings (non-blocking)

`services/manualVisits.js` and the Log a Visit path add an informational tag when the visit's rep is not the focus owner: `On Lisa's focus list`. Same shape and spirit as `crossRepFloorWarning.js`.

**[as built]** The tag is `focusOwnerWarning` on the visit returned by `fetchVisit` (POST `/api/visits`, `/api/visits/manual`, PATCH, GET `/:id`), not in `manualVisits`' `warnings` array. That array is force-gated: anything in it makes the client resend with `force: true`, and this tag must never block. List endpoints do not carry it. In the UI it shows **before** saving, as `FocusOwnerNotice` in Plan a Visit and Log Visit, read from `GET /api/focus/place/:placeId`. The visit detail pop-ups do not show it.

## 6. Who sees what

| Surface | Runs as | Focus band? |
|---|---|---|
| Route Planner generate / suggestions / zone menu | the draft owner | yes |
| Dashboard Due Now, focus part | the viewer | yes |
| Dashboard Due Now, pool part | org-wide | no |
| Places tab standing column | org-wide | no; focus places show their focus cadence and a Focus chip with the owner's name |
| PlaceDetail Rotation row | org-wide standing, plus the focus owner | no band; owner shown |

## 7. UI

### Dashboard: new card `Focus List · <Rep Name>`

- Opens on the viewer's own list. An `InlineDropdown` in the head switches between reps. That is how Bede sets up the first lists and how anyone looks at a teammate's.
- Meta line: `8 places · about 6 visits a week`. Above the target: `11 of 10 · about 8 visits a week`, warning-tinted.
- One row per place: name (opens PlaceDetail), ⭐ if all-star, the why line, a cadence `InlineDropdown` (Weekly / Every 2 weeks / Every 3 weeks / Monthly, with the current default marked `· default`), and an inline remove (UI_SPEC Kind 2).
- A place that said it doesn't refer to homecare gets a warning-tinted line under the why line: `Said they don't refer · remove?`, where `remove?` is the same remove action. It stays on the list and keeps being proposed until the rep acts. The meta line counts them: `8 places · about 8 visits a week · 1 said they don't refer`.
- Footer: `Add a Place`, opening a place-search modal (reuse the search in `AssignPlaceModal.jsx` if it fits). A place on someone else's list shows `On Lisa's list` and asks `Move to <Rep>'s list?` before sending `move: true`.
- Empty: `No places on this list yet. Add the places you're betting on.`

### Route Planner

- `DueChip` gains a fourth value, `focus` → `Focus`. UI_SPEC's decision rule allows extending a family's tints for a new value. The tint is picked at build time and shown to Bede in a screenshot before merge. **[as built]** Solid teal with white text (Due's colour, turned up). Shown to Bede 2026-12-10; sign-off pending.
- ⭐ beside the place name on all-star stops.

### PlaceDetail

- **[as built]** The Rotation row was never built, so there was nothing to extend. The line, its actions and the flag sit at the top of the **Upcoming Visits** card instead, beside snooze and do-not-visit, and the divider above Commitments now always shows.
- The Rotation row (rotation-spec.md §8) gains one line: `On Nikki's focus list · Weekly` or `In the shared pool`. On a focus place that said it doesn't refer, the same `Said they don't refer · remove?` line appears beneath it.
- Actions there: `Add to My Focus List`, or when it is on a list, `Remove from List` and `Move to…`. The cadence dropdown appears here too when the viewer owns the entry.
- Header: ⭐ All-star toggle.

### Places tab

- New filter: Focus · Mine / Anyone's / Not on a list / <each rep>.
- `Focus · Nikki` chip on rows that are on a list. The All-star chip and filter replace Key account.

### Place form, Rate Capacity modal

- Place form: `All-star` checkbox, copy `One of our prized places.`
- Rate Capacity modal: the Key-account toggle and its `n of 6` count are removed.

### Settings

New Focus Lists section (two fields). `KEY_ACCOUNT_TARGET` removed. Visit Cadence blurb sentence added.

### Titles

Per UI_SPEC title rules: `Focus List · Nikki Shasserre`, `Add a Place · Focus List`, `Focus Lists` (Settings section).

## 8. Expected behaviour

There is no simulation yet, because nobody has picked the lists. The arithmetic that sizes them:

| Per rep | Default (all weekly) | If every place is moved to every 2 weeks |
|---|---|---|
| 10 focus places | about 10 visits a week | about 5 visits a week |
| at about 6.5 stops per 4-hour day | about 1.5 days | under one day |

Reference point: production averaged about 8 completed visits a week this fall.

Acceptance check for Phase 3 (§12): once Bede has assigned the first lists, a compare script (extend `scripts/rotation-compare.js`) prints each rep's next five weekdays under the new bands. Bede reads it before Phase 4 starts.

## 9. Tests

All pure unless marked DB.

1. `effectiveCadenceDays`: focus manual cadence wins; focus null uses the default; focus ignores fatigue and both bumps; a non-focus place no longer gets a key-account bump; private-pay bump unchanged.
2. `rankKey`: my due focus beats pool due regardless of cadence (Every 2 weeks focus before Weekly pool); promise beats focus; another rep's due focus place is band 2 when `forUserId` is null; not-yet-due focus is fill.
3. `eligibility`: `focus_elsewhere` excludes another rep's place when `forUserId` is set; a due promise does not bypass it; absent with no `forUserId`; internal / do_not_visit / already_planned_today still win. A focus place with `capacityQualified === false` stays eligible (and the same place off any list is excluded as `not_qualified`, unchanged); its explain carries `saidNoReferrals: true`.
4. Zone: a region with one due focus place beats a region with five due pool Weekly places; with no focus due, pool scoring is exactly today's; a due promise overrides both; `orderedZones` sorts focus score then pool score.
5. `generateDraft` multi-day: day two recomputes the focus score after day one's stops are removed.
6. `explain`: band `focus`, the `focus` object, `allStar`, and the three new why lines.
7. (DB) `addToList` / `move` / `removeFromList`: one active entry per place; a second rep's add returns 409 with the owner; `move` closes the old entry and opens the new one atomically; remove closes and never deletes; re-adding after removal opens a fresh entry with `cadence_days` null.
8. (DB) Concurrent adds of the same place: exactly one succeeds; the other gets the 409, not a 500.
9. (DB) `setCadence`: rejects 10 and 45, accepts null and each choice.
10. (DB) `buildCandidatePool` with `forUserId`: candidates carry `focus`; a place on nobody's list has `focus: null`.
11. (DB) Route Planner generate as Nikki never proposes Lisa's focus places; manual plan and Log a Visit for them succeed and carry the warning tag.
12. (DB) Dashboard: `due_now.focus` matches the ranker for the viewer; the pool counts are unchanged by who is viewing.
13. (DB) Migrations F and G: rename keeps every value, then the clear zeroes it and logs the rows; places, referrals and visits counts unchanged (the dropColumn-hazard check, even though RENAME does not rebuild).
14. (DB) `GET /api/places?focus=…` for each of mine / any / none / a rep id.

## 10. Interaction with the cold-start design

Independent, and it shrinks the problem. With the anchor still on `created_at`, a never-visited focus place is due the moment it is added, which is the right day-one behaviour: a rep's first days go to their own list. The open Intake question (rotation-cold-start-2026-09-18.md §8) now only affects how the **pool** orders never-visited places. It can be decided before or after this ships.

## 11. Explicitly out of scope, and watch items

- **Admin role / permissions.** Any rep can edit any list (§0). `added_by` / `removed_by` record who did what. Revisit only if that is abused.
- **A "why removed" prompt.** Not in v1. One click to remove keeps the list honest. The entry history keeps the fact of removal; a reason field can be added later.
- **Retuning the pool's cadence table.** 20 high/weak pool places stay Weekly in the pool, so the pool's due counts will still look large. That is a Settings change (the high row of `CADENCE_DAYS`), not part of this build. Watch it once lists exist.
- **Full territories** (every place owned). Rejected in favour of focus lists over a shared pool.
- **Computed success ("made it").** Rejected by Bede. All-star is the human version.
- Changes to relationship, capacity, the optimizer, commitments, or the Visits/Calendar tabs.

## 12. Build order

Each phase leaves the app working.

### Which model to use, and when (reminder for Bede)

**Start a fresh Claude Code session for each phase.** Switch the model with `/model` before typing anything, then say: `Build Phase N of focus-lists-spec.md`.

| Phase | Model | Why |
|---|---|---|
| 1 All-star | **Opus 5.5** | Migrations on real data (this project's dropColumn hazard has already wiped referral links once) |
| 2 Focus data and API | **Opus 5.5** | New table, partial unique index, race-safe add/move |
| 3 Ranker | **Opus 5.5** | The subtle part: band order, eligibility precedence, zone scoring |
| 4 UI | **Sonnet 5.5** | Wiring screens to an API that already exists, following UI_SPEC.md. Half the price of Opus |
| 5 Docs | **Sonnet 5.5** | Can run in the same session as Phase 4 |
| 6 Deploy | **Opus 5.5** | Runs the migrations on production |

Keep usage down: **leave fast mode off** (`/fast`; it doubles the price). Don't use Fable 5.2 (twice Opus's price, not needed with this spec), and don't use Haiku 5.5 (too light for this codebase). Skip the multi-agent review (`/code-review ultra`) unless you want a deep audit before Phase 6. A normal review after Phase 3 is enough.

Prices at the time of writing (Anthropic API, per million tokens, list cached 2026-11-03): Fable 5.2 $8 / $40 · Opus 5.5 $4 / $20 · Sonnet 5.5 $2 / $10 · Haiku 5.5 $0.10 / $0.50. Model names and prices change, so check `/model` for what's current when you start.

### Phases

1. **All-star**: migrations F and G, the bump removal, the `KEY_ACCOUNT_TARGET` removal, every UI rename, the Rate Capacity cleanup. Tests 1 (bump part), 13. Small, and it removes the 22-Weekly distortion on its own.
2. **Focus data and API**: migration E, `focusLists.js`, `routes/focus.js`, the places filter and fields. Tests 7-10, 14.
3. **Ranker**: bands, cadence, eligibility, zone, `forUserId` threading, the compare script. Tests 1-6, 11. Done when Bede has read the compare output for real lists.
4. **UI**: the dashboard card, PlaceDetail, the Places filter and chips, the Route Planner chip, warnings, Settings. Test 12.
5. **Docs**: rotation-spec.md §0, §3.6, §11 amended to point here; a HANDOFF.md section; the README's "How the app decides where to go" updated.
6. **Deploy**: production is still on `main` from 2026-09-02, without the rotation. Merge `bede-working` → `main` and redeploy, which runs migrations `20260902000000` through G on production. **Bede's go-ahead required.** Recommended: ship the rotation and this together. The rotation alone would send reps to the 22 Weekly Key accounts until Phase 1 lands.

## 13. As built (2026-12-10)

Phases 1-5 were built on 2026-12-10 against the local database only. Phase 6 (deploy) has not started. Differences from the spec above:

**Changes to the design**

- **[as built] `focus_list_entries.place_id` is nullable, `ON DELETE SET NULL`, with a `place_name` snapshot** (§4). Places can be deleted, so `RESTRICT` would have broken deletion. Bede chose this.
- **[as built] The packer protects due promises and due focus places** (§3.4). The optimizer's budget trim had cut a due focus place from its own day. This also means a due promise is now kept where it used to be cut and reported.
- **[as built] `explain.focus` also carries `mine`** (§3.6). The `Nearby · Focus` why line needs to know whether the place is on the viewer's list, not just whether it is on someone's.
- **[as built] The "On Lisa's focus list" tag is `focusOwnerWarning` on the returned visit**, not an entry in `manualVisits`' force-gated warnings (§5, Warnings). The forms show it before saving via the new `GET /api/focus/place/:placeId`.
- **[as built] The PlaceDetail focus line lives at the top of Upcoming Visits** (§7), because the Rotation row it was meant to join was never built.

**Small additions**

- Settings dropdowns now send their option's own value. They used to send text, so the numeric `FOCUS_DEFAULT_CADENCE_DAYS` was rejected. The "Ships as" line shows the option's label, which also changes how the other dropdown settings read.
- The Capacity card no longer says a "don't refer" place is out of the route planner when it is on a focus list.
- `GET /api/places/:id`'s focus object also carries `default_cadence_days`, so PlaceDetail's cadence dropdown can mark the default.
- `scripts/rotation-compare.js` defaults to a per-rep before/after focus compare. `--lists FILE` adds hypothetical lists in memory; `--legacy` runs the old compare.
- `pg-load-from-sqlite`'s table order includes `focus_list_entries`.

**Waiting on Bede**

- **The Phase 3 acceptance check** (§8): assign the first lists, then read `node src/scripts/rotation-compare.js`.
- **The Focus chip tint**: solid teal.
- **The remove ✕ on the Focus List card**: built as UI_SPEC Kind 2, as §7 asks. UI_SPEC's own rule says a reversible unlink is Kind 4 (the blue outline ✕). Switching is a one-line change.
- **The warning only in the plan and log forms**, not in the visit detail pop-ups.
- **Accepting that due promises are now protected** in packing.
- **Phase 6**: merge `bede-working` into `main` and redeploy. This runs migrations `20260902000000` through `20261210020000` on production.

**Verification.** 840 tests pass, and the client builds. Every action was clicked through in a real browser as Lisa Marks and Nikki Shasserre against the local book with temporary lists, which were then removed.

---

## Appendix A - the 22 places cleared by migration G (as of 2026-12-10, production)

Aging Partners · Ambassador Health of Lincoln · Bryan Medical Center East Campus · Bryan Medical Center West Campus · CHI Health St. Elizabeth · Cheney Ridge Family Medical Clinic · Eastmont · Emerald Nursing & Rehab Brookside · Emerald Nursing & Rehab Lancaster · Eventide Lincoln · Gateway Vista · Heartland Ridge Care Center · Hillcrest Firethorn Rehabilitation · Holmes Lake Family Medicine & Internal Medicine · Holmes Lake Rehabilitation and Care Center · Horisun Hospice · Lincoln Surgical Hospital · Madonna Rehabilitation Hospital - Lincoln · Primary Care Partners · St. Croix Hospice · Southlake Village · Sumner Place Skilled Nursing and Rehab

Only Aging Partners (11), Bryan West (2), CHI St. Elizabeth (1), Madonna (1) and Primary Care Partners (1) have ever referred. These make good candidates for Bede's first focus lists; the flag being cleared does not stop them going on one.
