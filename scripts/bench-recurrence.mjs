#!/usr/bin/env node
/**
 * Morrow recurrence micro-benchmark.
 *
 * Performance guards for the recurrence engine live here instead of in the
 * unit suite, so wall-clock noise cannot flake functional tests. Every case
 * verifies its exact output first, then times batches of calls and compares
 * per-call cost against a fixed reference workload measured in the same
 * process and run. Budgets are dimensionless ratios
 *
 *   casePerCallMs / referenceWorkloadMs
 *
 * so a slow or loaded runner scales numerator and denominator together.
 *
 * The built dist is checked for freshness against the source tree before the
 * run (mtime comparison catches edited/added sources; it cannot detect a
 * deleted source whose stale dist output was not cleaned).
 *
 * Each case runs in a reusable child process so a true synchronous hang can be
 * terminated. The parent enforces a per-case wall-clock deadline and SIGKILLs
 * the worker on timeout, then respawns a fresh worker for subsequent cases.
 * Reference calibration and case timing both run inside that same worker, and
 * correctness is still checked before any timing.
 *
 * The default per-case deadline scales with planned work:
 *   max(30s, (iterations + warmup + 4 calibration calls) * 2.5s)
 * Default 7-iteration runs get 30s per case; higher iteration counts get a
 * proportionally larger bound instead of false-failing. Passing
 * --case-deadline-ms N explicitly overrides the formula. Computed and explicit
 * deadlines are clamped to Node's 32-bit timer ceiling (2147483647ms) so
 * setTimeout never overflows or emits TimeoutOverflowWarning.
 *
 * Usage:
 *   node scripts/bench-recurrence.mjs
 *   node scripts/bench-recurrence.mjs --json
 *   node scripts/bench-recurrence.mjs --iterations 9 --warmup 2
 *   node scripts/bench-recurrence.mjs --iterations 100 --warmup 0
 *   node scripts/bench-recurrence.mjs --case-deadline-ms 45000
 *   node scripts/bench-recurrence.mjs --only huge-count-limit-1,old-daily-seek-2000
 *   node scripts/bench-recurrence.mjs --only a,b --only c
 *
 * JSON output:
 *   Normal run: one "morrow.bench-recurrence.v1" report with environment,
 *   methodology, reference, summary, and cases[].
 *   Top-level failure with --json (bad CLI args, stale build, unknown --only
 *   id, etc.): one JSON error document with schema, generatedAt, gitCommit,
 *   gitDirty, and error { name, message }; summary/cases are absent.
 *
 * Requirements:
 *   pnpm --filter @morrow/shared build
 */
import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const HERE = path.dirname(SCRIPT_PATH);
const ROOT = path.resolve(HERE, "..");
const SHARED_DIR = path.join(ROOT, "packages", "shared");
const SHARED_SRC_DIR = path.join(SHARED_DIR, "src");
const SHARED_ENTRY = path.join(SHARED_DIR, "dist", "index.js");

const DEFAULT_ITERATIONS = 7;
const DEFAULT_WARMUP = 1;
const DEFAULT_CASE_DEADLINE_MS = 30_000;
const CASE_DEADLINE_MS_PER_PLANNED_CALL = 2_500;
const CALIBRATION_PLANNED_CALLS = 4;
const NODE_MAX_TIMER_MS = 2_147_483_647;
const MAX_SCALED_PLANNED_CALLS = Math.floor(
  NODE_MAX_TIMER_MS / CASE_DEADLINE_MS_PER_PLANNED_CALL,
);
const TARGET_SAMPLE_MS = 20;
const MAX_BATCH_REPS = 200;

// Fixed reference workload: 8 wall-time/zone resolutions repeated 32 times
// (256 resolveWallTime calls). It deliberately avoids recurrence seeking and
// counting logic: it tracks Temporal, Intl, and CPU speed without masking a
// regression in the recurrence code under test.
const REFERENCE_REPEATS = 32;
const REFERENCE_POINTS = [
  ["2026-01-15T09:30:00", "America/New_York"],
  ["2026-07-04T12:00:00", "America/New_York"],
  ["2026-03-08T02:30:00", "America/New_York"],
  ["2026-11-01T01:30:00", "America/New_York"],
  ["2026-06-01T09:00:00", "Pacific/Apia"],
  ["2026-06-01T12:00:00", "UTC"],
  ["2026-03-29T02:30:00", "Europe/London"],
  ["2026-10-04T02:30:00", "Australia/Lord_Howe"],
];
const REFERENCE_CALLS = REFERENCE_POINTS.length * REFERENCE_REPEATS;

const NOW = "2026-06-01T12:00:00.000Z";
const YEAR_9999 = "9999-01-01T00:00:00.000Z";

const tuple = (o) => [
  o.index,
  o.local,
  o.wall,
  o.instantIso,
  o.occurrenceKey,
  o.allDay,
];
const tupleList = (list) => list.map(tuple);

const SPARSE_WEEKLY = {
  rrule: "FREQ=WEEKLY;BYMONTHDAY=15;BYDAY=TH,SU,MO;BYHOUR=12;WKST=SU;COUNT=11",
  dtstartLocal: "2026-04-08T01:30:00",
  timezone: "Pacific/Apia",
};
const SPARSE_WEEKLY_LOCALS = [
  "2026-04-08T01:30:00",
  "2026-06-15T12:30:00",
  "2026-10-15T12:30:00",
  "2026-11-15T12:30:00",
  "2027-02-15T12:30:00",
  "2027-03-15T12:30:00",
  "2027-04-15T12:30:00",
  "2027-07-15T12:30:00",
  "2027-08-15T12:30:00",
  "2027-11-15T12:30:00",
  "2028-05-15T12:30:00",
];

const CASES = [
  {
    id: "huge-count-limit-1",
    description:
      "DAILY COUNT=100001 with limit=1 returns the first occurrence without walking COUNT",
    // Baseline ratio ~0.02; pre-fix unbounded COUNT walk was ~10s.
    maxRatio: 0.3,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=DAILY;COUNT=100001",
          dtstartLocal: "2026-01-01T09:00:00",
          timezone: "America/New_York",
        },
        { limit: 1 },
      ),
    check: (occurrences) => {
      assert.equal(occurrences.length, 1);
      assert.equal(occurrences[0]?.local, "2026-01-01T09:00:00");
    },
  },
  {
    id: "count-satisfied-retry-exclusion",
    description:
      "sparse weekly COUNT=11 with limit=61 returns the exact COUNT occurrences without maxScan recollect",
    // Baseline ratio ~0.15; pre-fix maxScan recollect was ~800ms.
    maxRatio: 1.5,
    invoke: (api) => api.generateOccurrences(SPARSE_WEEKLY, { limit: 61 }),
    check: (occurrences, api) => {
      const atCount = api.generateOccurrences(SPARSE_WEEKLY, { limit: 11 });
      assert.deepEqual(
        occurrences.map((o) => o.local),
        SPARSE_WEEKLY_LOCALS,
      );
      assert.deepEqual(
        occurrences.map((o) => o.index),
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      );
      const comparable = (list) =>
        list.map((o) => [o.index, o.local, o.wall, o.instantIso, o.occurrenceKey]);
      assert.deepEqual(comparable(occurrences), comparable(atCount));
    },
  },
  {
    id: "old-daily-seek-2000",
    description: "DAILY from 2000 seeks to 2026-06-02",
    // Baseline ratio ~0.06; pre-fix enumeration was ~1400ms.
    maxRatio: 0.4,
    invoke: (api) =>
      api.nextOccurrenceAfter(
        {
          rrule: "FREQ=DAILY",
          dtstartLocal: "2000-01-01T09:00:00",
          timezone: "UTC",
        },
        NOW,
      ),
    check: (next) => {
      assert.equal(next?.local, "2026-06-02T09:00:00");
    },
  },
  {
    id: "old-hourly-seek-2015",
    description: "HOURLY from 2015 seeks to 2026-06-01T13:00",
    // Baseline ratio ~0.30; pre-fix hit the scan cap and returned null (~2800ms).
    maxRatio: 2,
    invoke: (api) =>
      api.nextOccurrenceAfter(
        {
          rrule: "FREQ=HOURLY",
          dtstartLocal: "2015-01-01T09:00:00",
          timezone: "UTC",
        },
        NOW,
      ),
    check: (next) => {
      assert.equal(next?.local, "2026-06-01T13:00:00");
    },
  },
  {
    id: "old-weekly-seek-2000",
    description: "WEEKLY from 2000 seeks to 2026-06-08",
    // Baseline ratio ~0.05; pre-fix enumeration was ~240ms.
    maxRatio: 0.4,
    invoke: (api) =>
      api.nextOccurrenceAfter(
        {
          rrule: "FREQ=WEEKLY",
          dtstartLocal: "2000-01-03T09:00:00",
          timezone: "UTC",
        },
        NOW,
      ),
    check: (next) => {
      assert.equal(next?.local, "2026-06-08T09:00:00");
    },
  },
  {
    id: "cliff-a-hourly-bymonth-2-seek-9999",
    description: "A: HOURLY BYMONTH=2 seek to year 9999 skips excluded months",
    // Baseline ratio ~0.28; pre-fix was ~5.2s.
    maxRatio: 1.5,
    invoke: (api) =>
      api.nextOccurrenceAfter(
        {
          rrule: "FREQ=HOURLY;BYMONTH=2",
          dtstartLocal: "2026-01-01T09:00:00",
          timezone: "UTC",
        },
        YEAR_9999,
      ),
    check: (next) => {
      assert.ok(next, "expected an occurrence before year 9999");
      assert.deepEqual(tuple(next), [
        5404249,
        "9999-02-01T00:00:00",
        "9999-02-01T00:00:00",
        "9999-02-01T00:00:00.000Z",
        "9999-02-01T00:00:00.000Z",
        false,
      ]);
    },
  },
  {
    id: "cliff-a-daily-bymonthday-31-seek-9999",
    description: "A: DAILY BYMONTHDAY=31 seek to year 9999 stays bounded",
    // Baseline ratio ~25-30; the old 2000ms unit threshold was ratio ~140.
    maxRatio: 120,
    invoke: (api) =>
      api.nextOccurrenceAfter(
        {
          rrule: "FREQ=DAILY;BYMONTHDAY=31",
          dtstartLocal: "2026-01-01T09:00:00",
          timezone: "UTC",
        },
        YEAR_9999,
      ),
    check: (next) => {
      assert.ok(next, "expected an occurrence before year 9999");
      assert.deepEqual(tuple(next), [
        55812,
        "9999-01-31T09:00:00",
        "9999-01-31T09:00:00",
        "9999-01-31T09:00:00.000Z",
        "9999-01-31T09:00:00.000Z",
        false,
      ]);
    },
  },
  {
    id: "cliff-b-dup-bysetpos-seek-9999",
    description:
      "B: duplicate BYSETPOS emits once per position and consumes index/COUNT",
    // Baseline ratio ~0.07.
    maxRatio: 0.4,
    invoke: (api) =>
      api.nextOccurrenceAfter(
        {
          rrule: "FREQ=DAILY;BYHOUR=9,17;BYSETPOS=1,1",
          dtstartLocal: "2026-01-01T09:00:00",
          timezone: "UTC",
        },
        YEAR_9999,
      ),
    check: (next) => {
      assert.ok(next, "expected an occurrence before year 9999");
      assert.deepEqual(tuple(next), [
        5824156,
        "9999-01-01T09:00:00",
        "9999-01-01T09:00:00",
        "9999-01-01T09:00:00.000Z",
        "9999-01-01T09:00:00.000Z",
        false,
      ]);
    },
  },
  {
    id: "cliff-c-yearly-byday-mo-seek-9999",
    description: "C: YEARLY BYDAY=MO restarts at year floors; seek to 9999",
    // Baseline ratio ~23-28; the old 2000ms unit threshold was ratio ~140.
    maxRatio: 120,
    invoke: (api) =>
      api.nextOccurrenceAfter(
        {
          rrule: "FREQ=YEARLY;BYDAY=MO",
          dtstartLocal: "2026-01-01T09:00:00",
          timezone: "UTC",
        },
        YEAR_9999,
      ),
    check: (next) => {
      assert.ok(next, "expected an occurrence before year 9999");
      assert.deepEqual(tuple(next), [
        416012,
        "9999-01-04T09:00:00",
        "9999-01-04T09:00:00",
        "9999-01-04T09:00:00.000Z",
        "9999-01-04T09:00:00.000Z",
        false,
      ]);
    },
  },
  {
    id: "cliff-d-daily-byweekno-window",
    description: "D: DAILY BYWEEKNO stops at the requested window",
    // Baseline ratio ~0.63; pre-fix was ~12.6s.
    maxRatio: 4,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=DAILY;BYWEEKNO=20;BYDAY=MO",
          dtstartLocal: "2024-01-01T09:00:00",
          timezone: "UTC",
        },
        { after: "2026-01-01T00:00:00.000Z", limit: 3 },
      ),
    check: (occurrences) => {
      assert.deepEqual(tupleList(occurrences), [
        [
          3,
          "2026-05-11T09:00:00",
          "2026-05-11T09:00:00",
          "2026-05-11T09:00:00.000Z",
          "2026-05-11T09:00:00.000Z",
          false,
        ],
        [
          4,
          "2027-05-17T09:00:00",
          "2027-05-17T09:00:00",
          "2027-05-17T09:00:00.000Z",
          "2027-05-17T09:00:00.000Z",
          false,
        ],
        [
          5,
          "2028-05-15T09:00:00",
          "2028-05-15T09:00:00",
          "2028-05-15T09:00:00.000Z",
          "2028-05-15T09:00:00.000Z",
          false,
        ],
      ]);
    },
  },
  {
    id: "cliff-e-utc-until-ny-daily",
    description: "E: UTC-UNTIL DAILY in America/New_York seeks exact tuples",
    // Baseline ratio ~0.08.
    maxRatio: 0.5,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=DAILY;UNTIL=20260603T140000Z",
          dtstartLocal: "2015-01-01T09:00:00",
          timezone: "America/New_York",
        },
        { after: "2026-06-01T12:00:00.000Z", limit: 5 },
      ),
    check: (occurrences) => {
      assert.deepEqual(tupleList(occurrences), [
        [
          4169,
          "2026-06-01T09:00:00",
          "2026-06-01T09:00:00",
          "2026-06-01T13:00:00.000Z",
          "2026-06-01T13:00:00.000Z",
          false,
        ],
        [
          4170,
          "2026-06-02T09:00:00",
          "2026-06-02T09:00:00",
          "2026-06-02T13:00:00.000Z",
          "2026-06-02T13:00:00.000Z",
          false,
        ],
        [
          4171,
          "2026-06-03T09:00:00",
          "2026-06-03T09:00:00",
          "2026-06-03T13:00:00.000Z",
          "2026-06-03T13:00:00.000Z",
          false,
        ],
      ]);
    },
  },
  {
    id: "cliff-e-utc-until-hourly-utc",
    description: "E: HOURLY with untilUtc seeks exact tuples",
    // Baseline ratio ~0.37.
    maxRatio: 2.5,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=HOURLY",
          dtstartLocal: "2024-01-01T00:30:00",
          timezone: "UTC",
          untilUtc: "2026-06-01T10:30:00.000Z",
        },
        { after: "2026-06-01T08:00:00.000Z", limit: 5 },
      ),
    check: (occurrences) => {
      assert.deepEqual(tupleList(occurrences), [
        [
          21176,
          "2026-06-01T08:30:00",
          "2026-06-01T08:30:00",
          "2026-06-01T08:30:00.000Z",
          "2026-06-01T08:30:00.000Z",
          false,
        ],
        [
          21177,
          "2026-06-01T09:30:00",
          "2026-06-01T09:30:00",
          "2026-06-01T09:30:00.000Z",
          "2026-06-01T09:30:00.000Z",
          false,
        ],
        [
          21178,
          "2026-06-01T10:30:00",
          "2026-06-01T10:30:00",
          "2026-06-01T10:30:00.000Z",
          "2026-06-01T10:30:00.000Z",
          false,
        ],
      ]);
    },
  },
  {
    id: "cliff-e-utc-until-before-after",
    description: "E: UTC-UNTIL series ended before `after` returns empty",
    // Baseline ratio ~0.025.
    maxRatio: 0.2,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=HOURLY;UNTIL=20250101T000000Z",
          dtstartLocal: "2024-01-01T00:30:00",
          timezone: "UTC",
        },
        { after: "2026-06-01T12:00:00.000Z", limit: 5 },
      ),
    check: (occurrences) => {
      assert.deepEqual(occurrences, []);
    },
  },
  {
    id: "cliff-e-utc-until-apia",
    description: "E: UTC-UNTIL DAILY across Pacific/Apia date-line jump",
    // Baseline ratio ~0.07.
    maxRatio: 0.5,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=DAILY;UNTIL=20111230T190000Z",
          dtstartLocal: "2011-12-27T09:00:00",
          timezone: "Pacific/Apia",
        },
        { after: "2011-12-28T00:00:00.000Z", limit: 6 },
      ),
    check: (occurrences) => {
      assert.deepEqual(tupleList(occurrences), [
        [
          1,
          "2011-12-28T09:00:00",
          "2011-12-28T09:00:00",
          "2011-12-28T19:00:00.000Z",
          "2011-12-28T19:00:00.000Z",
          false,
        ],
        [
          2,
          "2011-12-29T09:00:00",
          "2011-12-29T09:00:00",
          "2011-12-29T19:00:00.000Z",
          "2011-12-29T19:00:00.000Z",
          false,
        ],
        [
          3,
          "2011-12-30T09:00:00",
          "2011-12-31T09:00:00",
          "2011-12-30T19:00:00.000Z",
          "2011-12-30T19:00:00.000Z",
          false,
        ],
      ]);
    },
  },
  {
    id: "unsorted-hourly-byminute-old-series-seek",
    description:
      "unsorted HOURLY BYMINUTE=45,15 exempt path seeks an 11-year-old series",
    // Baseline ratio ~0.53; re-enumerating ~200k candidates blows this up.
    maxRatio: 3,
    invoke: (api) =>
      api.nextOccurrenceAfter(
        {
          rrule: "FREQ=HOURLY;BYMINUTE=45,15",
          dtstartLocal: "2015-01-01T09:00:00",
          timezone: "UTC",
        },
        NOW,
      ),
    check: (next) => {
      const hourIndex =
        (Date.UTC(2026, 5, 1, 12) - Date.UTC(2015, 0, 1, 9)) / 3_600_000;
      assert.equal(next?.local, "2026-06-01T12:15:00");
      assert.equal(next?.index, 1 + 2 * hourIndex);
    },
  },
  {
    id: "unreachable-hourly-interval-2-byhour-count",
    description:
      "HOURLY INTERVAL=2 BYHOUR=1,3 COUNT=5 terminates and returns only DTSTART",
    // Baseline ratio ~0.012; pre-fix walked the rrule iterator toward 9999.
    maxRatio: 0.2,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=HOURLY;INTERVAL=2;BYHOUR=1,3",
          dtstartLocal: "2026-01-01T00:00:00",
          timezone: "UTC",
          count: 5,
        },
        { limit: 5 },
      ),
    check: (occurrences) => {
      assert.deepEqual(
        occurrences.map((o) => o.local),
        ["2026-01-01T00:00:00"],
      );
      assert.deepEqual(
        occurrences.map((o) => o.index),
        [0],
      );
    },
  },
  {
    id: "unreachable-hourly-scheduler-window",
    description:
      "HOURLY unreachable scheduler-shaped after/upTo/limit returns only DTSTART in-window and empty past-series",
    // Baseline ratio ~0.042; pre-fix could hang on the unreachable filter.
    maxRatio: 0.4,
    invoke: (api) => {
      const input = {
        rrule: "FREQ=HOURLY;INTERVAL=2;BYHOUR=1,3",
        dtstartLocal: "2026-01-01T00:00:00",
        timezone: "UTC",
        count: 5,
      };
      const inWindow = api.generateOccurrences(input, {
        after: "2025-12-31T23:00:00.000Z",
        upTo: "2026-01-03T00:00:00.000Z",
        limit: 500,
      });
      const pastSeries = api.generateOccurrences(input, {
        after: "2026-01-02T00:00:00.000Z",
        upTo: "2026-01-03T00:00:00.000Z",
        limit: 500,
      });
      return { inWindow, pastSeries };
    },
    check: ({ inWindow, pastSeries }) => {
      assert.deepEqual(
        inWindow.map((o) => o.local),
        ["2026-01-01T00:00:00"],
      );
      assert.deepEqual(pastSeries, []);
    },
  },
  {
    id: "unreachable-daily-bymonth-2-bymonthday-31",
    description:
      "DAILY BYMONTH=2 BYMONTHDAY=31 COUNT=5 terminates and returns only DTSTART",
    // Baseline ratio ~0.011; pre-fix scanned toward the stepped-period cap.
    maxRatio: 0.2,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=31",
          dtstartLocal: "2026-01-01T00:00:00",
          timezone: "UTC",
          count: 5,
        },
        { limit: 5 },
      ),
    check: (occurrences) => {
      assert.deepEqual(
        occurrences.map((o) => o.local),
        ["2026-01-01T00:00:00"],
      );
      assert.deepEqual(
        occurrences.map((o) => o.index),
        [0],
      );
    },
  },
  {
    id: "unreachable-monthly-bymonth-2-bymonthday-31",
    description:
      "MONTHLY BYMONTH=2 BYMONTHDAY=31 COUNT=5 terminates and returns only DTSTART",
    // Baseline ratio ~0.010; pre-fix scanned toward the stepped-period cap.
    maxRatio: 0.2,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=31",
          dtstartLocal: "2026-01-31T09:00:00",
          timezone: "UTC",
          count: 5,
        },
        { limit: 5 },
      ),
    check: (occurrences) => {
      assert.deepEqual(
        occurrences.map((o) => o.local),
        ["2026-01-31T09:00:00"],
      );
    },
  },
  {
    id: "unreachable-daily-feb29-local-until",
    description:
      "DAILY Feb 29 with a local UNTIL derived stop terminates with both occurrences",
    // Baseline ratio ~0.11.
    maxRatio: 0.75,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29;UNTIL=20240301T000000",
          dtstartLocal: "2023-03-01T09:00:00",
          timezone: "UTC",
        },
        { limit: 10 },
      ),
    check: (occurrences) => {
      assert.deepEqual(
        occurrences.map((o) => o.local),
        ["2023-03-01T09:00:00", "2024-02-29T09:00:00"],
      );
    },
  },
  {
    id: "unreachable-hourly-byyearday-366-bymonth-2",
    description:
      "HOURLY BYYEARDAY=366 with BYMONTH=2 returns only DTSTART via the leap-aware proof",
    // Baseline ratio ~0.012; pre-fix lacked the leap-aware BYYEARDAY x BYMONTH proof.
    maxRatio: 0.2,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=HOURLY;BYYEARDAY=366;BYMONTH=2;BYHOUR=9",
          dtstartLocal: "2026-01-01T09:00:00",
          timezone: "UTC",
        },
        { limit: 2 },
      ),
    check: (occurrences) => {
      assert.deepEqual(
        occurrences.map((o) => o.local),
        ["2026-01-01T09:00:00"],
      );
      assert.deepEqual(
        occurrences.map((o) => o.index),
        [0],
      );
    },
  },
  {
    id: "unreachable-hourly-interval-999-no-match",
    description:
      "HOURLY INTERVAL=999 sparse alignment with no match before year 9999 returns only DTSTART",
    // Baseline ratio ~0.18; pre-fix could walk past representable years.
    maxRatio: 1.25,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule:
            "FREQ=HOURLY;INTERVAL=999;BYMONTH=2;BYMONTHDAY=29;BYDAY=SU;BYHOUR=9",
          dtstartLocal: "2026-01-06T09:00:00",
          timezone: "UTC",
        },
        { limit: 2 },
      ),
    check: (occurrences) => {
      assert.deepEqual(
        occurrences.map((o) => o.local),
        ["2026-01-06T09:00:00"],
      );
    },
  },
  {
    id: "unreachable-hourly-bysetpos-empty",
    description:
      "HOURLY BYSETPOS selecting nothing from the period returns only DTSTART",
    // Baseline ratio ~0.011; pre-fix selected nothing and kept scanning.
    maxRatio: 0.2,
    invoke: (api) =>
      api.generateOccurrences(
        {
          rrule: "FREQ=HOURLY;BYMINUTE=0,30;BYSETPOS=5;BYMONTH=1",
          dtstartLocal: "2026-01-01T08:00:00",
          timezone: "UTC",
        },
        { limit: 3 },
      ),
    check: (occurrences) => {
      assert.deepEqual(
        occurrences.map((o) => o.local),
        ["2026-01-01T08:00:00"],
      );
      assert.deepEqual(
        occurrences.map((o) => o.index),
        [0],
      );
    },
  },
];

function strictIntegerArg(raw, flag, min) {
  if (raw === undefined) {
    throw new Error(`${flag} requires a value`);
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `invalid ${flag} value: ${JSON.stringify(raw)} (expected an integer)`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${flag} must be an integer >= ${min}`);
  }
  return value;
}

function parseArgs(argv) {
  const opts = {
    json: false,
    iterations: DEFAULT_ITERATIONS,
    warmup: DEFAULT_WARMUP,
    caseDeadlineMs: null,
    only: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--iterations") {
      opts.iterations = strictIntegerArg(argv[++i], "--iterations", 1);
    } else if (arg === "--warmup") {
      opts.warmup = strictIntegerArg(argv[++i], "--warmup", 0);
    } else if (arg === "--case-deadline-ms") {
      opts.caseDeadlineMs = Math.min(
        strictIntegerArg(argv[++i], "--case-deadline-ms", 1),
        NODE_MAX_TIMER_MS,
      );
    } else if (arg === "--only") {
      if (i + 1 >= argv.length) {
        throw new Error("--only requires a comma-separated case id list");
      }
      const raw = argv[++i];
      if (!opts.only) opts.only = new Set();
      for (const id of raw.split(",").map((s) => s.trim())) {
        if (id) opts.only.add(id);
      }
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "node scripts/bench-recurrence.mjs [--json] [--iterations N] [--warmup N] [--case-deadline-ms N] [--only id,id ...]",
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  const plannedCalls =
    opts.iterations + opts.warmup + CALIBRATION_PLANNED_CALLS;
  if (!Number.isSafeInteger(plannedCalls)) {
    throw new Error("--iterations/--warmup are too large");
  }
  const explicit = opts.caseDeadlineMs !== null;
  if (!explicit) {
    const scaledDeadlineMs =
      plannedCalls > MAX_SCALED_PLANNED_CALLS
        ? NODE_MAX_TIMER_MS
        : plannedCalls * CASE_DEADLINE_MS_PER_PLANNED_CALL;
    opts.caseDeadlineMs = Math.min(
      NODE_MAX_TIMER_MS,
      Math.max(DEFAULT_CASE_DEADLINE_MS, scaledDeadlineMs),
    );
  }
  opts.caseDeadlineExplicit = explicit;
  opts.plannedCalls = plannedCalls;
  return opts;
}

function log(msg) {
  process.stderr.write(`[bench] ${msg}\n`);
}

function listFilesRecursive(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFilesRecursive(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

// Freshness uses mtimes: edited/added sources newer than dist/index.js fail.
// A source file deleted after the last build is not detected here because tsc
// does not clean stale dist outputs.
function ensureBuild() {
  if (!fs.existsSync(SHARED_ENTRY)) {
    throw new Error(
      `missing ${path.relative(ROOT, SHARED_ENTRY)}; run "pnpm --filter @morrow/shared build" first`,
    );
  }
  const distMtimeMs = fs.statSync(SHARED_ENTRY).mtimeMs;
  const inputs = listFilesRecursive(SHARED_SRC_DIR);
  for (const extra of [
    path.join(SHARED_DIR, "tsconfig.json"),
    path.join(ROOT, "tsconfig.base.json"),
  ]) {
    if (fs.existsSync(extra)) inputs.push(extra);
  }
  let newest = null;
  for (const file of inputs) {
    const mtimeMs = fs.statSync(file).mtimeMs;
    if (!newest || mtimeMs > newest.mtimeMs) newest = { file, mtimeMs };
  }
  if (newest && newest.mtimeMs > distMtimeMs) {
    throw new Error(
      `stale ${path.relative(ROOT, SHARED_ENTRY)}: ` +
        `${path.relative(ROOT, newest.file)} is newer than the build; ` +
        `run "pnpm --filter @morrow/shared build" first`,
    );
  }
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
  return { best: sorted[0], median, max: sorted[sorted.length - 1] };
}

function makeReference(api) {
  const sanity = api.resolveWallTime("2026-06-01T12:00:00", "UTC");
  assert.equal(sanity.instantIso, "2026-06-01T12:00:00.000Z");
  const run = () => {
    const started = performance.now();
    let last = null;
    for (let repeat = 0; repeat < REFERENCE_REPEATS; repeat += 1) {
      for (const [wall, zone] of REFERENCE_POINTS) {
        last = api.resolveWallTime(wall, zone);
      }
    }
    const elapsed = performance.now() - started;
    if (!last || last.instantIso.length === 0) {
      throw new Error("reference workload did not resolve wall times");
    }
    return elapsed;
  };
  run(); // warmup
  return run;
}

function calibrateReps(fn) {
  // Best of two single calls avoids letting a one-off scheduling spike or GC
  // pause force a fast case down to reps=1 (noisy single-call samples).
  let singleMs = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 2; i += 1) {
    const started = performance.now();
    fn();
    singleMs = Math.min(singleMs, performance.now() - started);
  }
  singleMs = Math.max(singleMs, 0.001);
  let reps = clamp(Math.ceil(TARGET_SAMPLE_MS / singleMs), 1, MAX_BATCH_REPS);
  if (reps > 1) {
    const batchStarted = performance.now();
    for (let i = 0; i < reps; i += 1) fn();
    const batchMs = performance.now() - batchStarted;
    if (batchMs < TARGET_SAMPLE_MS / 2 && reps < MAX_BATCH_REPS) {
      const perCallMs = Math.max(batchMs / reps, 0.001);
      reps = clamp(
        Math.ceil(TARGET_SAMPLE_MS / perCallMs),
        reps + 1,
        MAX_BATCH_REPS,
      );
    }
  }
  return reps;
}

function failureResult(caseDef, failureKind, err, caseDeadlineMs) {
  return {
    id: caseDef.id,
    description: caseDef.description,
    status: "FAIL",
    failureKind,
    budget: { maxRatio: caseDef.maxRatio, caseDeadlineMs },
    measured: null,
    error: err?.message ?? String(err),
  };
}

function measureCase(
  caseDef,
  api,
  { iterations, warmup, referenceRun, caseDeadlineMs },
) {
  try {
    const verified = caseDef.invoke(api);
    caseDef.check(verified, api);
  } catch (err) {
    return failureResult(caseDef, "correctness", err, caseDeadlineMs);
  }

  try {
    for (let i = 0; i < warmup; i += 1) caseDef.invoke(api);
    const reps = calibrateReps(() => caseDef.invoke(api));

    const caseSamples = [];
    const referenceSamples = [];
    const ratioSamples = [];
    for (let i = 0; i < iterations; i += 1) {
      const refBefore = referenceRun();
      const started = performance.now();
      for (let r = 0; r < reps; r += 1) caseDef.invoke(api);
      const batchMs = performance.now() - started;
      const refAfter = referenceRun();
      const casePerOpMs = batchMs / reps;
      const referenceMs = (refBefore + refAfter) / 2;
      caseSamples.push(casePerOpMs);
      referenceSamples.push(referenceMs);
      ratioSamples.push(casePerOpMs / referenceMs);
    }

    const caseStats = summarize(caseSamples);
    const referenceStats = summarize(referenceSamples);
    const ratioStats = summarize(ratioSamples);
    const passed = ratioStats.median <= caseDef.maxRatio;
    return {
      id: caseDef.id,
      description: caseDef.description,
      status: passed ? "PASS" : "FAIL",
      failureKind: passed ? null : "budget",
      budget: { maxRatio: caseDef.maxRatio, caseDeadlineMs },
      measured: {
        iterations,
        batchReps: reps,
        caseMsPerOp: {
          best: round(caseStats.best),
          median: round(caseStats.median),
          max: round(caseStats.max),
        },
        referenceMs: {
          best: round(referenceStats.best),
          median: round(referenceStats.median),
          max: round(referenceStats.max),
        },
        ratio: {
          best: round(ratioStats.best),
          median: round(ratioStats.median),
          max: round(ratioStats.max),
        },
      },
      error: passed ? null : "median ratio above budget",
      _referenceSamples: referenceSamples,
    };
  } catch (err) {
    return failureResult(caseDef, "error", err, caseDeadlineMs);
  }
}

function runInternalWorker() {
  if (typeof process.send !== "function") {
    throw new Error(
      "--internal-worker is an internal mode; run scripts/bench-recurrence.mjs directly",
    );
  }
  let runtimePromise = null;
  const getRuntime = () => {
    if (!runtimePromise) {
      runtimePromise = (async () => {
        const api = await import(pathToFileURL(SHARED_ENTRY).href);
        const referenceRun = makeReference(api);
        return { api, referenceRun };
      })().catch((err) => {
        runtimePromise = null;
        throw err;
      });
    }
    return runtimePromise;
  };
  const send = (payload) => {
    if (process.connected) process.send(payload);
  };
  process.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "shutdown") {
      process.exit(0);
    }
    if (msg.type !== "run" || typeof msg.id !== "string") return;
    void (async () => {
      try {
        const { api, referenceRun } = await getRuntime();
        const caseDef = CASES.find((c) => c.id === msg.id);
        if (!caseDef) {
          send({
            type: "result",
            requestId: msg.requestId,
            result: {
              id: msg.id,
              description: msg.description ?? msg.id,
              status: "FAIL",
              failureKind: "error",
              budget: {
                maxRatio: msg.maxRatio ?? null,
                caseDeadlineMs: msg.caseDeadlineMs,
              },
              measured: null,
              error: `unknown case id: ${msg.id}`,
            },
          });
          return;
        }
        const result = measureCase(caseDef, api, {
          iterations: msg.iterations,
          warmup: msg.warmup,
          referenceRun,
          caseDeadlineMs: msg.caseDeadlineMs,
        });
        send({ type: "result", requestId: msg.requestId, result });
      } catch (err) {
        send({
          type: "result",
          requestId: msg.requestId,
          result: {
            id: msg.id,
            description: msg.description ?? msg.id,
            status: "FAIL",
            failureKind: "error",
            budget: {
              maxRatio: msg.maxRatio ?? null,
              caseDeadlineMs: msg.caseDeadlineMs,
            },
            measured: null,
            error: err?.message ?? String(err),
          },
        });
      }
    })();
  });
}

class CaseWorker {
  constructor() {
    this.child = null;
    this.nextRequestId = 1;
    this.stderr = "";
    this.children = new Set();
  }

  spawnChild() {
    const child = spawn(
      process.execPath,
      [SCRIPT_PATH, "--internal-worker"],
      {
        cwd: ROOT,
        env: process.env,
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      },
    );
    this.children.add(child);
    this.stderr = "";
    child.stderr.on("data", (chunk) => {
      if (this.child === child) {
        this.stderr = (this.stderr + chunk.toString()).slice(-4000);
      }
    });
    child.once("exit", () => {
      this.children.delete(child);
      if (this.child === child) this.child = null;
    });
    this.child = child;
    return child;
  }

  ensureChild() {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    return this.spawnChild();
  }

  runCase(caseDef, { iterations, warmup, caseDeadlineMs }) {
    let child;
    try {
      child = this.ensureChild();
    } catch (err) {
      return Promise.resolve(
        failureResult(caseDef, "error", err, caseDeadlineMs),
      );
    }
    const requestId = this.nextRequestId;
    this.nextRequestId += 1;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (result, kill) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        child.off("error", onError);
        if (kill) {
          if (this.child === child) this.child = null;
          try {
            child.kill("SIGKILL");
          } catch {
            // already gone
          }
        }
        resolve(result);
      };
      const onMessage = (msg) => {
        if (!msg || msg.type !== "result" || msg.requestId !== requestId) {
          return;
        }
        finish(msg.result, false);
      };
      const onExit = (code, signal) => {
        if (settled) return;
        if (this.child === child) this.child = null;
        const detail = this.stderr.trim()
          ? `: ${this.stderr.trim().split("\n").slice(-3).join(" | ")}`
          : "";
        finish(
          failureResult(
            caseDef,
            "error",
            new Error(
              `case worker exited unexpectedly (code=${code}, signal=${signal})${detail}`,
            ),
            caseDeadlineMs,
          ),
          false,
        );
      };
      const onError = (err) => {
        if (settled) return;
        if (this.child === child) this.child = null;
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        finish(
          failureResult(
            caseDef,
            "error",
            new Error(`case worker error: ${err?.message ?? err}`),
            caseDeadlineMs,
          ),
          false,
        );
      };
      timer = setTimeout(() => {
        finish(
          failureResult(
            caseDef,
            "timeout",
            new Error(
              `case exceeded ${caseDeadlineMs}ms deadline; worker terminated`,
            ),
            caseDeadlineMs,
          ),
          true,
        );
      }, caseDeadlineMs);
      child.on("message", onMessage);
      child.on("exit", onExit);
      child.on("error", onError);
      try {
        child.send({
          type: "run",
          requestId,
          id: caseDef.id,
          description: caseDef.description,
          maxRatio: caseDef.maxRatio,
          iterations,
          warmup,
          caseDeadlineMs,
        });
      } catch (err) {
        finish(
          failureResult(
            caseDef,
            "error",
            new Error(`failed to dispatch case to worker: ${err?.message ?? err}`),
            caseDeadlineMs,
          ),
          true,
        );
      }
    });
  }

  async close() {
    const children = [...this.children];
    this.children.clear();
    this.child = null;
    await Promise.all(
      children.map(
        (child) =>
          new Promise((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolve();
              return;
            }
            let done = false;
            let fallback = null;
            const finish = () => {
              if (done) return;
              done = true;
              if (fallback) clearTimeout(fallback);
              resolve();
            };
            fallback = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                // already gone
              }
              finish();
            }, 2000);
            fallback.unref?.();
            child.once("exit", finish);
            try {
              child.kill("SIGKILL");
            } catch {
              finish();
            }
          }),
      ),
    );
  }
}

function gitValue(args) {
  try {
    return execSync(`git ${args.join(" ")}`, {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function gitDirty() {
  try {
    const out = execSync("git status --porcelain", {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim().length > 0;
  } catch {
    return null;
  }
}

function formatCaseLine(result) {
  const prefix = `${result.status} ${result.id}`;
  if (!result.measured) {
    const error = String(result.error).replace(/\s+/g, " ").trim();
    return `${prefix} (${result.failureKind}): ${error}`;
  }
  const { ratio, caseMsPerOp, batchReps } = result.measured;
  return (
    `${prefix} ratio=${ratio.median.toFixed(4)} ` +
    `best=${ratio.best.toFixed(4)} max=${ratio.max.toFixed(4)} ` +
    `budget<=${result.budget.maxRatio} ` +
    `deadline=${result.budget.caseDeadlineMs}ms ` +
    `case=${caseMsPerOp.median.toFixed(4)}ms/op reps=${batchReps}` +
    (result.error ? ` (${result.error})` : "")
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  ensureBuild();
  const startedAt = new Date().toISOString();
  const started = performance.now();

  let selected = CASES;
  if (opts.only) {
    const known = new Set(CASES.map((c) => c.id));
    const unknown = [...opts.only].filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new Error(`unknown case id(s): ${unknown.join(", ")}`);
    }
    selected = CASES.filter((c) => opts.only.has(c.id));
    if (selected.length === 0) {
      throw new Error("--only selected no cases");
    }
  }

  const worker = new CaseWorker();
  const killWorkers = () => {
    for (const child of worker.children) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  };
  process.once("exit", killWorkers);
  const results = [];
  const allReferenceSamples = [];
  try {
    for (const caseDef of selected) {
      const result = await worker.runCase(caseDef, {
        iterations: opts.iterations,
        warmup: opts.warmup,
        caseDeadlineMs: opts.caseDeadlineMs,
      });
      if (result._referenceSamples) {
        allReferenceSamples.push(...result._referenceSamples);
        delete result._referenceSamples;
      }
      results.push(result);
      if (!opts.json) {
        console.log(formatCaseLine(result));
      }
    }
  } finally {
    process.off("exit", killWorkers);
    await worker.close();
  }

  const durationMs = performance.now() - started;
  const correctnessFailures = results.filter(
    (r) => r.failureKind === "correctness",
  ).length;
  const budgetFailures = results.filter((r) => r.failureKind === "budget").length;
  const timeoutFailures = results.filter((r) => r.failureKind === "timeout").length;
  const errorFailures = results.filter((r) => r.failureKind === "error").length;
  const failed = results.filter((r) => r.status !== "PASS").length;
  const referenceStats =
    allReferenceSamples.length > 0 ? summarize(allReferenceSamples) : null;

  const report = {
    schema: "morrow.bench-recurrence.v1",
    generatedAt: new Date().toISOString(),
    startedAt,
    gitCommit: gitValue(["rev-parse", "--short", "HEAD"]),
    gitDirty: gitDirty(),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      totalMemoryMiB: Math.round(os.totalmem() / (1024 * 1024)),
    },
    methodology: {
      metric: "casePerCallMs / referenceWorkloadMs",
      statistic:
        "median of per-round ratios; reference workload measured immediately before and after each case batch",
      reference: `${REFERENCE_CALLS} resolveWallTime calls (${REFERENCE_POINTS.length} fixed wall/zone points x ${REFERENCE_REPEATS} repeats)`,
      iterations: opts.iterations,
      warmup: opts.warmup,
      plannedCaseCalls: opts.plannedCalls,
      caseDeadlineMs: opts.caseDeadlineMs,
      caseDeadlineSource: opts.caseDeadlineExplicit ? "explicit" : "scaled-default",
      caseDeadlineFormula: opts.caseDeadlineExplicit
        ? `explicit --case-deadline-ms override (clamped to ${NODE_MAX_TIMER_MS}ms)`
        : `clamp(${NODE_MAX_TIMER_MS}, max(30000, (iterations + warmup + 4 calibration calls) * 2500)) ms`,
      deadlineEnforcement:
        "each case runs in a reusable child process; the parent enforces the per-case wall-clock deadline and SIGKILLs the worker on timeout, respawning for subsequent cases",
      targetSampleMs: TARGET_SAMPLE_MS,
      maxBatchReps: MAX_BATCH_REPS,
    },
    reference: {
      calls: REFERENCE_CALLS,
      repeats: REFERENCE_REPEATS,
      medianMs: referenceStats ? round(referenceStats.median) : null,
    },
    summary: {
      total: results.length,
      passed: results.length - failed,
      failed,
      correctnessFailures,
      budgetFailures,
      timeoutFailures,
      errorFailures,
      durationMs: round(durationMs, 1),
    },
    cases: results,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    if (referenceStats) {
      console.log(
        `reference: ${REFERENCE_CALLS} resolveWallTime calls, median ${referenceStats.median.toFixed(2)}ms`,
      );
    }
    console.log(
      `Summary: ${report.summary.passed}/${report.summary.total} passed, ` +
        `${failed} failed (${durationMs.toFixed(1)}ms)`,
    );
  }
  if (failed > 0) process.exitCode = 1;
}

if (process.argv.includes("--internal-worker")) {
  try {
    runInternalWorker();
  } catch (err) {
    process.stderr.write(`[bench-worker] ${err?.stack ?? err}\n`);
    process.exit(1);
  }
} else {
  main().catch((err) => {
    if (process.argv.slice(2).includes("--json")) {
      const payload = {
        schema: "morrow.bench-recurrence.v1",
        generatedAt: new Date().toISOString(),
        gitCommit: gitValue(["rev-parse", "--short", "HEAD"]),
        gitDirty: gitDirty(),
        error: {
          name: err?.name ?? "Error",
          message: err?.message ?? String(err),
        },
      };
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      log(`failed: ${err?.stack ?? err}`);
    }
    process.exitCode = 1;
  });
}
