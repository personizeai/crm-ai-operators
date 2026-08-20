# Residual fixes from final crmops branch review

Three follow-up items approved for fix. All three implemented, tested, and
verified as described below.

---

## Fix A — `sync-in` watermark not gated on per-record failures

**File:** `src/core/operations/impl/crmops-sync-in.ts`

**Root cause.** `syncInBatch` (per-record try/catch) correctly counts a bad
record in `res.failed` instead of throwing, but the watermark-advance call
site still only looked at `fetchFailed`:

```ts
// before
if (shouldAdvanceWatermark(records.length, limit, fetchFailed)) {
```

So a record that failed to upsert no longer crashed the run, but the
watermark advanced past it anyway — permanently skipping that record's
inbound update.

**Fix.**

```ts
// after
if (shouldAdvanceWatermark(records.length, limit, fetchFailed || res.failed > 0)) {
```

The comment block above the check was extended (not replaced) to explain
that the same "don't advance past what we didn't actually capture" reasoning
now covers a per-record upsert failure, so a future editor doesn't narrow the
condition back to `fetchFailed` alone. The `else` logging branch was also
split so a per-record failure logs its own message (`"one or more records
failed to upsert, watermark not advanced"`) instead of being misreported as
"batch hit the page limit."

**Test.** This codebase's established pattern for this file is "pure helpers
unit-tested, `run()` (I/O) exercised live" — confirmed by the existing test
file, which only imports `syncInBatch`, `upsertRowSql`, `shouldAdvanceWatermark`,
and `shapeRecord`, never `run`/`crmopsSyncIn`. The fixed logic lives entirely
in `run()`'s call-site composition of two already-tested pure functions
(`res.failed` from `syncInBatch`, fed through `fetchFailed || res.failed > 0`
into `shouldAdvanceWatermark`). Rather than force an awkward `run()`-level
unit test against this pattern, I added a new test in
`src/__tests__/crmops-sync-in.test.ts` (`shouldAdvanceWatermark` describe
block) that runs `syncInBatch` with one throwing upsert and one succeeding
upsert, takes the real `result.failed`, and feeds it through the exact
call-site expression (`fetchFailed || result.failed > 0`) into
`shouldAdvanceWatermark`, asserting `false`. This proves the composition the
fix relies on using the real, already-tested production functions — and I
additionally proved it live (below) against the real DB.

## Fix A — live verification: SUCCEEDED

Gateway (`http://localhost:3014/version`) and Postgres
(`postgres://personize:personize@localhost:5458/personize`) were both
reachable.

I wrote a throwaway script (`scratch-live-verify.mts`, deleted after use —
not part of the commit) that exercised the real production pieces directly:
`loadInterchangeManifests`, `syncInBatch`, `upsertRowSql`, `withSuppression`
(the real Postgres pool), `shouldAdvanceWatermark`, and
`readWatermark`/`writeWatermark` against the real `crmops.sync_watermark`
table. The only piece not exercised live was the Personize SDK fetch step
(`fetchUpdatedRecords`) — a two-record array was supplied directly in its
place (one `ai_score: 42`, one pathological `ai_score: "not-a-number"` bound
to the `numeric` column) so a real, deterministic per-record Postgres
failure could be produced without needing to plant bad data through the live
Personize API.

Result:

```
watermark before: 2026-08-19T22:33:29.006Z
...upsert failed for one record, continuing... "invalid input syntax for type numeric: \"not-a-number\""
syncInBatch result: { written: 1, skipped: 0, failed: 1 }
OLD condition (fetchFailed only) would advance watermark: true
NEW condition (fetchFailed || res.failed > 0) would advance watermark: false
watermark after: 2026-08-19T22:33:29.006Z
PASS: watermark did NOT advance, per-record failure correctly gated it.
good record landed: [ { record_key: 'liveverify-good@crmops-test.local', ai_score: '42' } ]
```

This directly demonstrates the bug (old condition would have advanced the
watermark despite the failure) and the fix (new condition correctly holds
it), while also confirming failure isolation still works (the good record
landed). Test rows were deleted after the run; the watermark table was left
untouched (it was never advanced).

---

## Fix B — README.md operation count vs. catalog table

**File:** `README.md`

`crm.sync-import` (`src/core/operations/impl/crm-sync-import.ts`, category
`"sync"`, `status: "live"`) was missing from the `sync`/`crm` row. Added it
next to `crm.sync-core`:

```diff
- | `sync` / `crm` | Mirror + normalize CRM data | `crm.sync-core`, `crm.sync-out`, `crm.sync-schedule`, ... |
+ | `sync` / `crm` | Mirror + normalize CRM data | `crm.sync-core`, `crm.sync-import`, `crm.sync-out`, `crm.sync-schedule`, ... |
```

Recounted every row in the table after the edit: 8 + 5 + 2 + 2 + 5 + 4 + 2 +
2 + 2 + 3 = **35**, matching the "35 operations" claims elsewhere in the
README.

---

## Fix C — docs/CRMOPS.md "ownership rule" section (inbound-only)

**File:** `docs/CRMOPS.md`, "## The ownership rule"

Two changes:

1. Added the outbound half. The section previously described only that
   `sync-in` never writes CRM-owned columns back. Added a paragraph stating
   `sync-out` enforces the mirror-image rule: `rowToProperties()` excludes
   `personizeOwned()` columns from outbound payloads, so a Personize-owned
   value is never pushed back out over a fresher Personize-side value — and
   because `contentHash()` is built on `rowToProperties()`, a Personize-owned
   column's change no longer perturbs the outbound hash either.

2. Corrected the `upsertRowSql()` description. Read the current
   implementation — it builds the `INSERT` column list as `["record_key",
   "origin", manifest.primaryKeyField, ...columns]`, but the `ON CONFLICT
   ... SET` list is built from `columns` only (the `personizeOwned()`-filtered
   set). The old doc sentence ("`upsertRowSql()` builds the column list from
   that filtered set") blurred that distinction. Rewrote it to say the
   `ON CONFLICT` update set is built from the filtered set, and separately
   noted `manifest.primaryKeyField`'s deliberate inclusion in the `INSERT`
   list only (for new-row identity) and exclusion from the update set (so an
   existing row's identity is never overwritten inbound) — matching the code
   comment already above `upsertRowSql()` in `crmops-sync-in.ts`.

Checked the "safe (idempotent upsert, no data corruption, no records
skipped)" sentence near the "No pagination for `sync-in`" known limitation
(around line 307). That sentence is scoped to the page-limit scenario
specifically (watermark doesn't advance when a page comes back at/above
`limit`, so nothing is permanently skipped, only re-fetched) — a different
mechanism from Fix A's per-record-failure gap, and one that was already true
independent of Fix A. No change needed there; verified accurate as-is.

---

## Test run

```
npm test
# tests 327
# suites 62
# pass 321
# fail 0
# cancelled 0
# skipped 6
# todo 0
```

`npx tsc --noEmit` — no output, clean.

---

## Self-review

- Fix A: re-read the final call site — `shouldAdvanceWatermark(records.length,
  limit, fetchFailed || res.failed > 0)` — `res` is `syncInBatch`'s real
  return value in scope at that point; the condition is `false` (blocking
  advance) whenever `res.failed > 0`, regardless of `fetchFailed` or
  `records.length`. Confirmed correct by reading the code and by the live run
  above.
- Fix B: recounted the table row-by-row after editing; total is exactly 35.
- Fix C: read the surrounding doc sections before writing; kept the existing
  backtick-heavy, code-referencing voice and the closing "One column, one
  direction of truth, always" line.
