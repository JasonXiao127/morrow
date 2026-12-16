import { describe, expect, it } from "vitest";
import {
  generateOccurrences,
  nextOccurrenceAfter,
  type RecurrenceInput,
} from "../src/index.js";

// Differential battery for the arithmetic seek + chunked-continuation
// fix. EXPECTED tuples ([index, local, wall, instantIso, occurrenceKey,
// allDay]) were captured from the pre-fix implementation (which
// enumerated from DTSTART and resolved every candidate) for cases
// whose pre-fix scan stayed below the old 20k cap and was therefore
// correct. Seek-enabled results must be byte-identical. Cases where
// the pre-fix code was wrong (hourly series older than ~2.3 years,
// which hit the cap and returned null) are asserted arithmetically
// below instead. Shapes excluded from arithmetic seek (negative
// BYSETPOS, BYWEEKNO, BYYEARDAY, weekly BYSETPOS, MONTHLY/YEARLY
// counting) are covered here too via the chunked-restart path.

const NOW = "2026-06-01T12:00:00.000Z";
type Tuple = [number, string, string, string, string, boolean];
const tuple = (o: {
  index: number;
  local: string;
  wall: string;
  instantIso: string;
  occurrenceKey: string;
  allDay: boolean;
}): Tuple => [o.index, o.local, o.wall, o.instantIso, o.occurrenceKey, o.allDay];

interface BatteryCase {
  name: string;
  input: RecurrenceInput;
  queries: { after?: string; upTo?: string; limit?: number }[];
}

const EXPECTED: Record<string, Tuple[][]> = {
 "daily-2000": [
  [
   [
    9649,
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00.000Z",
    "2026-06-02T09:00:00.000Z",
    false
   ],
   [
    9650,
    "2026-06-03T09:00:00",
    "2026-06-03T09:00:00",
    "2026-06-03T09:00:00.000Z",
    "2026-06-03T09:00:00.000Z",
    false
   ],
   [
    9651,
    "2026-06-04T09:00:00",
    "2026-06-04T09:00:00",
    "2026-06-04T09:00:00.000Z",
    "2026-06-04T09:00:00.000Z",
    false
   ]
  ]
 ],
 "weekly-2000": [
  [
   [
    1379,
    "2026-06-08T09:00:00",
    "2026-06-08T09:00:00",
    "2026-06-08T09:00:00.000Z",
    "2026-06-08T09:00:00.000Z",
    false
   ],
   [
    1380,
    "2026-06-15T09:00:00",
    "2026-06-15T09:00:00",
    "2026-06-15T09:00:00.000Z",
    "2026-06-15T09:00:00.000Z",
    false
   ]
  ]
 ],
 "weekly-byday-wkst-su": [
  [
   [
    1378,
    "2026-05-31T09:00:00",
    "2026-05-31T09:00:00",
    "2026-05-31T09:00:00.000Z",
    "2026-05-31T09:00:00.000Z",
    false
   ],
   [
    1379,
    "2026-06-01T09:00:00",
    "2026-06-01T09:00:00",
    "2026-06-01T09:00:00.000Z",
    "2026-06-01T09:00:00.000Z",
    false
   ],
   [
    1380,
    "2026-06-14T09:00:00",
    "2026-06-14T09:00:00",
    "2026-06-14T09:00:00.000Z",
    "2026-06-14T09:00:00.000Z",
    false
   ],
   [
    1381,
    "2026-06-15T09:00:00",
    "2026-06-15T09:00:00",
    "2026-06-15T09:00:00.000Z",
    "2026-06-15T09:00:00.000Z",
    false
   ]
  ]
 ],
 "weekly-byday-wkst-mo": [
  [
   [
    1378,
    "2026-05-31T09:00:00",
    "2026-05-31T09:00:00",
    "2026-05-31T09:00:00.000Z",
    "2026-05-31T09:00:00.000Z",
    false
   ],
   [
    1379,
    "2026-06-08T09:00:00",
    "2026-06-08T09:00:00",
    "2026-06-08T09:00:00.000Z",
    "2026-06-08T09:00:00.000Z",
    false
   ],
   [
    1380,
    "2026-06-14T09:00:00",
    "2026-06-14T09:00:00",
    "2026-06-14T09:00:00.000Z",
    "2026-06-14T09:00:00.000Z",
    false
   ],
   [
    1381,
    "2026-06-22T09:00:00",
    "2026-06-22T09:00:00",
    "2026-06-22T09:00:00.000Z",
    "2026-06-22T09:00:00.000Z",
    false
   ]
  ]
 ],
 "weekly-byday-default-wkst": [
  [
   [
    1378,
    "2026-05-31T09:00:00",
    "2026-05-31T09:00:00",
    "2026-05-31T09:00:00.000Z",
    "2026-05-31T09:00:00.000Z",
    false
   ],
   [
    1379,
    "2026-06-08T09:00:00",
    "2026-06-08T09:00:00",
    "2026-06-08T09:00:00.000Z",
    "2026-06-08T09:00:00.000Z",
    false
   ],
   [
    1380,
    "2026-06-14T09:00:00",
    "2026-06-14T09:00:00",
    "2026-06-14T09:00:00.000Z",
    "2026-06-14T09:00:00.000Z",
    false
   ],
   [
    1381,
    "2026-06-22T09:00:00",
    "2026-06-22T09:00:00",
    "2026-06-22T09:00:00.000Z",
    "2026-06-22T09:00:00.000Z",
    false
   ]
  ]
 ],
 "daily-byhour-count-crossing": [
  [
   [
    19297,
    "2026-06-01T17:00:00",
    "2026-06-01T17:00:00",
    "2026-06-01T17:00:00.000Z",
    "2026-06-01T17:00:00.000Z",
    false
   ],
   [
    19298,
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00.000Z",
    "2026-06-02T09:00:00.000Z",
    false
   ]
  ]
 ],
 "daily-byhour-count-ended": [
  []
 ],
 "hourly-byminute-bysetpos1": [
  [
   [
    8773,
    "2026-06-01T13:00:00",
    "2026-06-01T13:00:00",
    "2026-06-01T13:00:00.000Z",
    "2026-06-01T13:00:00.000Z",
    false
   ],
   [
    8774,
    "2026-06-01T14:00:00",
    "2026-06-01T14:00:00",
    "2026-06-01T14:00:00.000Z",
    "2026-06-01T14:00:00.000Z",
    false
   ]
  ]
 ],
 "daily-feb29-sunday": [
  [
   [
    2,
    "2032-02-29T09:00:00",
    "2032-02-29T09:00:00",
    "2032-02-29T09:00:00.000Z",
    "2032-02-29T09:00:00.000Z",
    false
   ],
   [
    3,
    "2060-02-29T09:00:00",
    "2060-02-29T09:00:00",
    "2060-02-29T09:00:00.000Z",
    "2060-02-29T09:00:00.000Z",
    false
   ]
  ]
 ],
 "daily-interval3-count": [
  [
   [
    3217,
    "2026-06-04T09:00:00",
    "2026-06-04T09:00:00",
    "2026-06-04T09:00:00.000Z",
    "2026-06-04T09:00:00.000Z",
    false
   ],
   [
    3218,
    "2026-06-07T09:00:00",
    "2026-06-07T09:00:00",
    "2026-06-07T09:00:00.000Z",
    "2026-06-07T09:00:00.000Z",
    false
   ]
  ]
 ],
 "hourly-until-local-mid": [
  [
   [
    2893,
    "2025-05-01T13:00:00",
    "2025-05-01T13:00:00",
    "2025-05-01T13:00:00.000Z",
    "2025-05-01T13:00:00.000Z",
    false
   ],
   [
    2894,
    "2025-05-01T14:00:00",
    "2025-05-01T14:00:00",
    "2025-05-01T14:00:00.000Z",
    "2025-05-01T14:00:00.000Z",
    false
   ]
  ]
 ],
 "dst-gap-daily-old": [
  [
   [
    2198,
    "2026-03-08T02:30:00",
    "2026-03-08T03:30:00",
    "2026-03-08T07:30:00.000Z",
    "2026-03-08T07:30:00.000Z",
    false
   ],
   [
    2199,
    "2026-03-09T02:30:00",
    "2026-03-09T02:30:00",
    "2026-03-09T06:30:00.000Z",
    "2026-03-09T06:30:00.000Z",
    false
   ],
   [
    2200,
    "2026-03-10T02:30:00",
    "2026-03-10T02:30:00",
    "2026-03-10T06:30:00.000Z",
    "2026-03-10T06:30:00.000Z",
    false
   ]
  ]
 ],
 "dst-gap-hourly-count": [
  [
   [
    4,
    "2026-03-08T04:30:00",
    "2026-03-08T04:30:00",
    "2026-03-08T08:30:00.000Z",
    "2026-03-08T08:30:00.000Z",
    false
   ]
  ]
 ],
 "apia-hourly-crossing": [
  [
   [
    17631,
    "2012-01-05T15:00:00",
    "2012-01-05T15:00:00",
    "2012-01-05T01:00:00.000Z",
    "2012-01-05T01:00:00.000Z",
    false
   ],
   [
    17632,
    "2012-01-05T16:00:00",
    "2012-01-05T16:00:00",
    "2012-01-05T02:00:00.000Z",
    "2012-01-05T02:00:00.000Z",
    false
   ],
   [
    17633,
    "2012-01-05T17:00:00",
    "2012-01-05T17:00:00",
    "2012-01-05T03:00:00.000Z",
    "2012-01-05T03:00:00.000Z",
    false
   ]
  ]
 ],
 "apia-daily-old": [
  [
   [
    4536,
    "2012-06-02T09:00:00",
    "2012-06-02T09:00:00",
    "2012-06-01T20:00:00.000Z",
    "2012-06-01T20:00:00.000Z",
    false
   ],
   [
    4537,
    "2012-06-03T09:00:00",
    "2012-06-03T09:00:00",
    "2012-06-02T20:00:00.000Z",
    "2012-06-02T20:00:00.000Z",
    false
   ]
  ]
 ],
 "monthly-clamp31": [
  [
   [
    317,
    "2026-06-30T09:00:00",
    "2026-06-30T09:00:00",
    "2026-06-30T13:00:00.000Z",
    "2026-06-30T13:00:00.000Z",
    false
   ],
   [
    318,
    "2026-07-31T09:00:00",
    "2026-07-31T09:00:00",
    "2026-07-31T13:00:00.000Z",
    "2026-07-31T13:00:00.000Z",
    false
   ],
   [
    319,
    "2026-08-31T09:00:00",
    "2026-08-31T09:00:00",
    "2026-08-31T13:00:00.000Z",
    "2026-08-31T13:00:00.000Z",
    false
   ]
  ]
 ],
 "monthly-byday-ordinal": [
  [
   [
    636,
    "2026-06-28T09:00:00",
    "2026-06-28T09:00:00",
    "2026-06-28T09:00:00.000Z",
    "2026-06-28T09:00:00.000Z",
    false
   ],
   [
    637,
    "2026-07-06T09:00:00",
    "2026-07-06T09:00:00",
    "2026-07-06T09:00:00.000Z",
    "2026-07-06T09:00:00.000Z",
    false
   ],
   [
    638,
    "2026-07-26T09:00:00",
    "2026-07-26T09:00:00",
    "2026-07-26T09:00:00.000Z",
    "2026-07-26T09:00:00.000Z",
    false
   ]
  ]
 ],
 "yearly-feb29-skip": [
  [
   [
    7,
    "2028-02-29T09:00:00",
    "2028-02-29T09:00:00",
    "2028-02-29T09:00:00.000Z",
    "2028-02-29T09:00:00.000Z",
    false
   ],
   [
    8,
    "2032-02-29T09:00:00",
    "2032-02-29T09:00:00",
    "2032-02-29T09:00:00.000Z",
    "2032-02-29T09:00:00.000Z",
    false
   ]
  ]
 ],
 "weekly-bysetpos": [
  [
   [
    335,
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00.000Z",
    "2026-06-02T09:00:00.000Z",
    false
   ],
   [
    336,
    "2026-06-09T09:00:00",
    "2026-06-09T09:00:00",
    "2026-06-09T09:00:00.000Z",
    "2026-06-09T09:00:00.000Z",
    false
   ]
  ]
 ],
 "daily-bysetpos-negative": [
  [
   [
    2344,
    "2026-06-01T17:00:00",
    "2026-06-01T17:00:00",
    "2026-06-01T17:00:00.000Z",
    "2026-06-01T17:00:00.000Z",
    false
   ],
   [
    2345,
    "2026-06-02T17:00:00",
    "2026-06-02T17:00:00",
    "2026-06-02T17:00:00.000Z",
    "2026-06-02T17:00:00.000Z",
    false
   ]
  ]
 ],
 "daily-unsorted-byhour": [
  [
   [
    1032,
    "2026-06-01T17:00:00",
    "2026-06-01T17:00:00",
    "2026-06-01T17:00:00.000Z",
    "2026-06-01T17:00:00.000Z",
    false
   ],
   [
    1034,
    "2026-06-02T17:00:00",
    "2026-06-02T17:00:00",
    "2026-06-02T17:00:00.000Z",
    "2026-06-02T17:00:00.000Z",
    false
   ],
   [
    1035,
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00.000Z",
    "2026-06-02T09:00:00.000Z",
    false
   ],
   [
    1036,
    "2026-06-03T17:00:00",
    "2026-06-03T17:00:00",
    "2026-06-03T17:00:00.000Z",
    "2026-06-03T17:00:00.000Z",
    false
   ]
  ]
 ],
 "allday-daily-old": [
  [
   [
    9648,
    "2026-06-01",
    "2026-06-01T09:00:00",
    "2026-06-01T13:00:00.000Z",
    "2026-06-01",
    true
   ],
   [
    9649,
    "2026-06-02",
    "2026-06-02T09:00:00",
    "2026-06-02T13:00:00.000Z",
    "2026-06-02",
    true
   ]
  ]
 ],
 "weekly-count-crossing": [
  [
   [
    1379,
    "2026-06-08T09:00:00",
    "2026-06-08T09:00:00",
    "2026-06-08T09:00:00.000Z",
    "2026-06-08T09:00:00.000Z",
    false
   ],
   [
    1380,
    "2026-06-15T09:00:00",
    "2026-06-15T09:00:00",
    "2026-06-15T09:00:00.000Z",
    "2026-06-15T09:00:00.000Z",
    false
   ]
  ]
 ],
 "weekly-count-ended": [
  []
 ],
 "hourly-interval6-byhour": [
  [
   [
    9375,
    "2026-06-01T18:00:00",
    "2026-06-01T18:00:00",
    "2026-06-01T18:00:00.000Z",
    "2026-06-01T18:00:00.000Z",
    false
   ],
   [
    9376,
    "2026-06-02T00:00:00",
    "2026-06-02T00:00:00",
    "2026-06-02T00:00:00.000Z",
    "2026-06-02T00:00:00.000Z",
    false
   ]
  ]
 ],
 "daily-byhour-byminute": [
  [
   [
    16678,
    "2026-06-01T17:00:00",
    "2026-06-01T17:00:00",
    "2026-06-01T17:00:00.000Z",
    "2026-06-01T17:00:00.000Z",
    false
   ],
   [
    16679,
    "2026-06-01T17:30:00",
    "2026-06-01T17:30:00",
    "2026-06-01T17:30:00.000Z",
    "2026-06-01T17:30:00.000Z",
    false
   ],
   [
    16680,
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00.000Z",
    "2026-06-02T09:00:00.000Z",
    false
   ]
  ]
 ],
 "dst-fold-daily": [
  [
   [
    2192,
    "2026-11-01T01:30:00",
    "2026-11-01T01:30:00",
    "2026-11-01T05:30:00.000Z",
    "2026-11-01T05:30:00.000Z",
    false
   ],
   [
    2193,
    "2026-11-02T01:30:00",
    "2026-11-02T01:30:00",
    "2026-11-02T06:30:00.000Z",
    "2026-11-02T06:30:00.000Z",
    false
   ]
  ]
 ],
 "monthly-count-clamp": [
  [
   [
    317,
    "2026-06-30T09:00:00",
    "2026-06-30T09:00:00",
    "2026-06-30T09:00:00.000Z",
    "2026-06-30T09:00:00.000Z",
    false
   ],
   [
    318,
    "2026-07-31T09:00:00",
    "2026-07-31T09:00:00",
    "2026-07-31T09:00:00.000Z",
    "2026-07-31T09:00:00.000Z",
    false
   ]
  ]
 ],
 "daily-upto-window-old": [
  [
   [
    9649,
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00",
    "2026-06-02T09:00:00.000Z",
    "2026-06-02T09:00:00.000Z",
    false
   ],
   [
    9650,
    "2026-06-03T09:00:00",
    "2026-06-03T09:00:00",
    "2026-06-03T09:00:00.000Z",
    "2026-06-03T09:00:00.000Z",
    false
   ],
   [
    9651,
    "2026-06-04T09:00:00",
    "2026-06-04T09:00:00",
    "2026-06-04T09:00:00.000Z",
    "2026-06-04T09:00:00.000Z",
    false
   ],
   [
    9652,
    "2026-06-05T09:00:00",
    "2026-06-05T09:00:00",
    "2026-06-05T09:00:00.000Z",
    "2026-06-05T09:00:00.000Z",
    false
   ],
   [
    9653,
    "2026-06-06T09:00:00",
    "2026-06-06T09:00:00",
    "2026-06-06T09:00:00.000Z",
    "2026-06-06T09:00:00.000Z",
    false
   ]
  ]
 ],
 "hourly-count-crossing-2025": [
  []
 ]
};

const CASES: BatteryCase[] = [
  {
    name: "daily-2000",
    input: { rrule: "FREQ=DAILY", dtstartLocal: "2000-01-01T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 3 }],
  },
  {
    name: "weekly-2000",
    input: { rrule: "FREQ=WEEKLY", dtstartLocal: "2000-01-03T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "weekly-byday-wkst-su",
    input: { rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU;WKST=SU", dtstartLocal: "2000-01-02T09:00:00", timezone: "UTC" },
    queries: [{ after: "2026-05-25T12:00:00.000Z", limit: 4 }],
  },
  {
    name: "weekly-byday-wkst-mo",
    input: { rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU;WKST=MO", dtstartLocal: "2000-01-02T09:00:00", timezone: "UTC" },
    queries: [{ after: "2026-05-25T12:00:00.000Z", limit: 4 }],
  },
  {
    name: "weekly-byday-default-wkst",
    input: { rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU", dtstartLocal: "2000-01-02T09:00:00", timezone: "UTC" },
    queries: [{ after: "2026-05-25T12:00:00.000Z", limit: 4 }],
  },
  {
    name: "daily-byhour-count-crossing",
    input: { rrule: "FREQ=DAILY;BYHOUR=9,17;COUNT=20000", dtstartLocal: "2000-01-01T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "daily-byhour-count-ended",
    input: { rrule: "FREQ=DAILY;BYHOUR=9,17;COUNT=19000", dtstartLocal: "2000-01-01T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "hourly-byminute-bysetpos1",
    input: { rrule: "FREQ=HOURLY;BYMINUTE=0,30;BYSETPOS=1", dtstartLocal: "2025-06-01T00:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "daily-feb29-sunday",
    input: { rrule: "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29;BYDAY=SU", dtstartLocal: "2000-01-01T09:00:00", timezone: "UTC" },
    queries: [{ after: "2026-01-01T00:00:00.000Z", limit: 2 }],
  },
  {
    name: "daily-interval3-count",
    input: { rrule: "FREQ=DAILY;INTERVAL=3;COUNT=4000", dtstartLocal: "2000-01-01T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "hourly-until-local-mid",
    input: { rrule: "FREQ=HOURLY;UNTIL=20250601T000000", dtstartLocal: "2025-01-01T00:00:00", timezone: "UTC" },
    queries: [{ after: "2025-05-01T12:00:00.000Z", limit: 2 }],
  },
  {
    name: "dst-gap-daily-old",
    input: { rrule: "FREQ=DAILY", dtstartLocal: "2020-03-01T02:30:00", timezone: "America/New_York" },
    queries: [{ after: "2026-03-08T06:00:00.000Z", limit: 3 }],
  },
  {
    name: "dst-gap-hourly-count",
    input: { rrule: "FREQ=HOURLY;COUNT=5", dtstartLocal: "2026-03-08T00:30:00", timezone: "America/New_York" },
    queries: [{ after: "2026-03-08T07:30:00.000Z", limit: 2 }],
  },
  {
    name: "apia-hourly-crossing",
    input: { rrule: "FREQ=HOURLY", dtstartLocal: "2010-01-01T00:00:00", timezone: "Pacific/Apia" },
    queries: [{ after: "2012-01-05T00:00:00.000Z", limit: 3 }],
  },
  {
    name: "apia-daily-old",
    input: { rrule: "FREQ=DAILY", dtstartLocal: "2000-01-01T09:00:00", timezone: "Pacific/Apia" },
    queries: [{ after: "2012-06-01T00:00:00.000Z", limit: 2 }],
  },
  {
    name: "monthly-clamp31",
    input: { rrule: "FREQ=MONTHLY;BYMONTHDAY=31", dtstartLocal: "2000-01-31T09:00:00", timezone: "America/New_York", clampPolicy: "last-day" },
    queries: [{ after: NOW, limit: 3 }],
  },
  {
    name: "monthly-byday-ordinal",
    input: { rrule: "FREQ=MONTHLY;BYDAY=1MO,-1SU", dtstartLocal: "2000-01-01T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 3 }],
  },
  {
    name: "yearly-feb29-skip",
    input: { rrule: "FREQ=YEARLY", dtstartLocal: "2000-02-29T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "weekly-bysetpos",
    input: { rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=2", dtstartLocal: "2020-01-06T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "daily-bysetpos-negative",
    input: { rrule: "FREQ=DAILY;BYHOUR=9,12,17;BYSETPOS=-1", dtstartLocal: "2020-01-01T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "daily-unsorted-byhour",
    input: { rrule: "FREQ=DAILY;BYHOUR=17,9", dtstartLocal: "2025-01-01T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 4 }],
  },
  {
    name: "allday-daily-old",
    input: { rrule: "FREQ=DAILY", dtstartLocal: "2000-01-01", timezone: "America/New_York", allDay: true, reminderTimeLocal: "09:00" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "weekly-count-crossing",
    input: { rrule: "FREQ=WEEKLY;COUNT=1400", dtstartLocal: "2000-01-03T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "weekly-count-ended",
    input: { rrule: "FREQ=WEEKLY;COUNT=1360", dtstartLocal: "2000-01-03T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "hourly-interval6-byhour",
    input: { rrule: "FREQ=HOURLY;INTERVAL=6;BYHOUR=0,6,12,18", dtstartLocal: "2020-01-01T00:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "daily-byhour-byminute",
    input: { rrule: "FREQ=DAILY;BYHOUR=9,17;BYMINUTE=0,30", dtstartLocal: "2015-01-01T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 3 }],
  },
  {
    name: "dst-fold-daily",
    input: { rrule: "FREQ=DAILY", dtstartLocal: "2020-10-31T01:30:00", timezone: "America/New_York" },
    queries: [{ after: "2026-11-01T05:00:00.000Z", limit: 2 }],
  },
  {
    name: "monthly-count-clamp",
    input: { rrule: "FREQ=MONTHLY;BYMONTHDAY=31;COUNT=320", dtstartLocal: "2000-01-31T09:00:00", timezone: "UTC", clampPolicy: "last-day" },
    queries: [{ after: NOW, limit: 2 }],
  },
  {
    name: "daily-upto-window-old",
    input: { rrule: "FREQ=DAILY", dtstartLocal: "2000-01-01T09:00:00", timezone: "UTC" },
    queries: [{ after: NOW, upTo: "2026-06-10T12:00:00.000Z", limit: 5 }],
  },
  {
    name: "hourly-count-crossing-2025",
    input: { rrule: "FREQ=HOURLY;COUNT=9000", dtstartLocal: "2025-01-01T00:00:00", timezone: "UTC" },
    queries: [{ after: NOW, limit: 2 }],
  },
];

describe("differential battery vs pre-fix enumeration", () => {
  for (const batteryCase of CASES) {
    it(batteryCase.name, () => {
      const expected = EXPECTED[batteryCase.name];
      expect(expected, `missing expected for ${batteryCase.name}`).toBeDefined();
      const got = batteryCase.queries.map((q) =>
        generateOccurrences(batteryCase.input, q).map(tuple),
      );
      expect(got).toEqual(expected);
    });
  }
});

describe("old hourly series no longer falsely ends at the scan cap", () => {
  it("hourly from 2015 returns the arithmetically correct next occurrence", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=HOURLY",
      dtstartLocal: "2015-01-01T09:00:00",
      timezone: "UTC",
    };
    const next = nextOccurrenceAfter(input, NOW);
    expect(next).not.toBeNull();
    expect(next?.local).toBe("2026-06-01T13:00:00");
    expect(next?.instantIso).toBe("2026-06-01T13:00:00.000Z");
    // Independent brute-force index: hourly steps between the two
    // floating times (UTC has no DST/dateline shifts).
    expect(next?.index).toBe(
      (Date.UTC(2026, 5, 1, 13) - Date.UTC(2015, 0, 1, 9)) / 3_600_000,
    );
  });

  it("hourly from 2000 (228k steps) returns the correct next occurrence", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=HOURLY",
      dtstartLocal: "2000-01-01T09:00:00",
      timezone: "UTC",
    };
    const next = nextOccurrenceAfter(input, NOW);
    expect(next?.local).toBe("2026-06-01T13:00:00");
    expect(next?.index).toBe(
      (Date.UTC(2026, 5, 1, 13) - Date.UTC(2000, 0, 1, 9)) / 3_600_000,
    );
  });

  it("COUNT consumed before `after` still ends the series (null)", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=HOURLY;COUNT=100",
      dtstartLocal: "2015-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(nextOccurrenceAfter(input, NOW)).toBeNull();
  });

  it("UNTIL inside the skipped span ends the series (local and UTC)", () => {
    const local: RecurrenceInput = {
      rrule: "FREQ=DAILY;UNTIL=20210101T090000",
      dtstartLocal: "2020-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(generateOccurrences(local, { after: NOW, limit: 1 })).toEqual([]);
    expect(nextOccurrenceAfter(local, NOW)).toBeNull();

    const utc: RecurrenceInput = {
      rrule: "FREQ=DAILY",
      dtstartLocal: "2020-01-01T09:00:00",
      timezone: "UTC",
      untilUtc: "2021-01-01T09:00:00.000Z",
    };
    expect(generateOccurrences(utc, { after: NOW, limit: 1 })).toEqual([]);
    expect(nextOccurrenceAfter(utc, NOW)).toBeNull();
  });
});

describe("seek-excluded shapes stay exact via chunked continuation", () => {
  it("BYSETPOS weekly with a tiny scan cap restarts at period floors", () => {
    // A mid-period restart would let rrule apply BYSETPOS to a partial
    // week and invent candidates; indexes must equal the pre-fix
    // enumeration even when segments are forced tiny.
    const input: RecurrenceInput = {
      rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=2,-1",
      dtstartLocal: "2020-01-06T09:00:00",
      timezone: "UTC",
    };
    const got = generateOccurrences(input, { after: NOW, limit: 4, maxScan: 25 });
    expect(got.map(tuple)).toEqual([
      [669, "2026-06-02T09:00:00", "2026-06-02T09:00:00", "2026-06-02T09:00:00.000Z", "2026-06-02T09:00:00.000Z", false],
      [670, "2026-06-05T09:00:00", "2026-06-05T09:00:00", "2026-06-05T09:00:00.000Z", "2026-06-05T09:00:00.000Z", false],
      [671, "2026-06-09T09:00:00", "2026-06-09T09:00:00", "2026-06-09T09:00:00.000Z", "2026-06-09T09:00:00.000Z", false],
      [672, "2026-06-12T09:00:00", "2026-06-12T09:00:00", "2026-06-12T09:00:00.000Z", "2026-06-12T09:00:00.000Z", false],
    ]);
  });

  it("MONTHLY BYSETPOS=2 with a tiny scan cap matches pre-fix tuples", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=2",
      dtstartLocal: "2020-01-01T09:00:00",
      timezone: "UTC",
    };
    const got = generateOccurrences(input, { after: NOW, limit: 3, maxScan: 25 });
    expect(got.map(tuple)).toEqual([
      [78, "2026-06-02T09:00:00", "2026-06-02T09:00:00", "2026-06-02T09:00:00.000Z", "2026-06-02T09:00:00.000Z", false],
      [79, "2026-07-02T09:00:00", "2026-07-02T09:00:00", "2026-07-02T09:00:00.000Z", "2026-07-02T09:00:00.000Z", false],
      [80, "2026-08-04T09:00:00", "2026-08-04T09:00:00", "2026-08-04T09:00:00.000Z", "2026-08-04T09:00:00.000Z", false],
    ]);
  });

  it("BYYEARDAY is excluded from seek but exact via chunked restart", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYYEARDAY=100,-1",
      dtstartLocal: "2023-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(generateOccurrences(input, { after: NOW, limit: 3 }).map(tuple)).toEqual([
      [8, "2026-12-31T09:00:00", "2026-12-31T09:00:00", "2026-12-31T09:00:00.000Z", "2026-12-31T09:00:00.000Z", false],
      [9, "2027-04-10T09:00:00", "2027-04-10T09:00:00", "2027-04-10T09:00:00.000Z", "2027-04-10T09:00:00.000Z", false],
      [10, "2027-12-31T09:00:00", "2027-12-31T09:00:00", "2027-12-31T09:00:00.000Z", "2027-12-31T09:00:00.000Z", false],
    ]);
  });

  it("BYWEEKNO is excluded from seek but exact", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYWEEKNO=20",
      dtstartLocal: "2025-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(
      generateOccurrences(input, { after: "2025-06-01T12:00:00.000Z", limit: 2 }).map(tuple),
    ).toEqual([
      [8, "2026-05-11T09:00:00", "2026-05-11T09:00:00", "2026-05-11T09:00:00.000Z", "2026-05-11T09:00:00.000Z", false],
      [9, "2026-05-12T09:00:00", "2026-05-12T09:00:00", "2026-05-12T09:00:00.000Z", "2026-05-12T09:00:00.000Z", false],
    ]);
  });
});

describe("old-series seek performance", () => {
  function bestOf3(fn: () => void): number {
    fn(); // warmup
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i += 1) {
      const started = performance.now();
      fn();
      best = Math.min(best, performance.now() - started);
    }
    return best;
  }

  it("daily from 2000 seeks in <200ms (pre-fix ~1400ms)", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY",
      dtstartLocal: "2000-01-01T09:00:00",
      timezone: "UTC",
    };
    const elapsed = bestOf3(() => {
      expect(nextOccurrenceAfter(input, NOW)?.local).toBe("2026-06-02T09:00:00");
    });
    expect(elapsed).toBeLessThan(200);
  }, 5000);

  it("hourly from 2015 seeks in <500ms and is correct (pre-fix null @~2800ms)", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=HOURLY",
      dtstartLocal: "2015-01-01T09:00:00",
      timezone: "UTC",
    };
    const elapsed = bestOf3(() => {
      expect(nextOccurrenceAfter(input, NOW)?.local).toBe("2026-06-01T13:00:00");
    });
    expect(elapsed).toBeLessThan(500);
  }, 5000);

  it("weekly from 2000 seeks in <200ms (pre-fix ~240ms)", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=WEEKLY",
      dtstartLocal: "2000-01-03T09:00:00",
      timezone: "UTC",
    };
    const elapsed = bestOf3(() => {
      expect(nextOccurrenceAfter(input, NOW)?.local).toBe("2026-06-08T09:00:00");
    });
    expect(elapsed).toBeLessThan(200);
  }, 5000);
});

// Phase-3 performance cliffs: expected tuples were captured from the
// pre-fix implementation for every case that completed there (small
// `after` values); year-9999 cases assert the arithmetically exact
// tuple plus a generous timing bound.
describe("phase-3 recurrence performance cliffs", () => {
  function bestOf3(fn: () => void): number {
    fn(); // warmup
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i += 1) {
      const started = performance.now();
      fn();
      best = Math.min(best, performance.now() - started);
    }
    return best;
  }

  it("A: HOURLY BYMONTH=2 seek to 9999 skips excluded months (pre-fix ~5.2s)", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=HOURLY;BYMONTH=2",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    // Pre-fix tuple at a completable after (byte-identical).
    expect(
      generateOccurrences(input, { after: "2030-01-15T00:00:00.000Z", limit: 2 }).map(tuple),
    ).toEqual([
      [2713, "2030-02-01T00:00:00", "2030-02-01T00:00:00", "2030-02-01T00:00:00.000Z", "2030-02-01T00:00:00.000Z", false],
      [2714, "2030-02-01T01:00:00", "2030-02-01T01:00:00", "2030-02-01T01:00:00.000Z", "2030-02-01T01:00:00.000Z", false],
    ]);
    const elapsed = bestOf3(() => {
      expect(tuple(nextOccurrenceAfter(input, "9999-01-01T00:00:00.000Z")!)).toEqual(
        [5404249, "9999-02-01T00:00:00", "9999-02-01T00:00:00", "9999-02-01T00:00:00.000Z", "9999-02-01T00:00:00.000Z", false],
      );
    });
    expect(elapsed).toBeLessThan(500);
  }, 10000);

  it("A: DAILY BYMONTH=2 seek to 9999; BYMONTHDAY=31 stays bounded", () => {
    const feb: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYMONTH=2",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(tuple(nextOccurrenceAfter(feb, "9999-01-01T00:00:00.000Z")!)).toEqual(
      [225178, "9999-02-01T09:00:00", "9999-02-01T09:00:00", "9999-02-01T09:00:00.000Z", "9999-02-01T09:00:00.000Z", false],
    );
    const day31: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYMONTHDAY=31",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    const elapsed = bestOf3(() => {
      expect(tuple(nextOccurrenceAfter(day31, "9999-01-01T00:00:00.000Z")!)).toEqual(
        [55812, "9999-01-31T09:00:00", "9999-01-31T09:00:00", "9999-01-31T09:00:00.000Z", "9999-01-31T09:00:00.000Z", false],
      );
    });
    expect(elapsed).toBeLessThan(2000);
  }, 10000);

  it("B: duplicate BYSETPOS emits once per position, consumes index/COUNT", () => {
    const dailyDup: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYHOUR=9,17;BYSETPOS=1,1",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(generateOccurrences(dailyDup, { limit: 3 }).map(tuple)).toEqual([
      [0, "2026-01-01T09:00:00", "2026-01-01T09:00:00", "2026-01-01T09:00:00.000Z", "2026-01-01T09:00:00.000Z", false],
      [2, "2026-01-02T09:00:00", "2026-01-02T09:00:00", "2026-01-02T09:00:00.000Z", "2026-01-02T09:00:00.000Z", false],
      [4, "2026-01-03T09:00:00", "2026-01-03T09:00:00", "2026-01-03T09:00:00.000Z", "2026-01-03T09:00:00.000Z", false],
    ]);
    // Effective duplicate via a negative position (1,-2 over 2 hours).
    const negDup: RecurrenceInput = { ...dailyDup, rrule: "FREQ=DAILY;BYHOUR=9,17;BYSETPOS=1,-2" };
    expect(generateOccurrences(negDup, { after: "2026-06-01T12:00:00.000Z", limit: 2 }).map(tuple)).toEqual([
      [304, "2026-06-02T09:00:00", "2026-06-02T09:00:00", "2026-06-02T09:00:00.000Z", "2026-06-02T09:00:00.000Z", false],
      [306, "2026-06-03T09:00:00", "2026-06-03T09:00:00", "2026-06-03T09:00:00.000Z", "2026-06-03T09:00:00.000Z", false],
    ]);
    // HOURLY 2,-1 over 2 offsets is an effective duplicate of :30.
    const hourlyDup: RecurrenceInput = {
      rrule: "FREQ=HOURLY;BYMINUTE=0,30;BYSETPOS=2,-1",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(generateOccurrences(hourlyDup, { limit: 3 }).map(tuple)).toEqual([
      [0, "2026-01-01T09:00:00", "2026-01-01T09:00:00", "2026-01-01T09:00:00.000Z", "2026-01-01T09:00:00.000Z", false],
      [1, "2026-01-01T09:30:00", "2026-01-01T09:30:00", "2026-01-01T09:30:00.000Z", "2026-01-01T09:30:00.000Z", false],
      [3, "2026-01-01T10:30:00", "2026-01-01T10:30:00", "2026-01-01T10:30:00.000Z", "2026-01-01T10:30:00.000Z", false],
    ]);
    const elapsed = bestOf3(() => {
      expect(tuple(nextOccurrenceAfter(dailyDup, "9999-01-01T00:00:00.000Z")!)).toEqual(
        [5824156, "9999-01-01T09:00:00", "9999-01-01T09:00:00", "9999-01-01T09:00:00.000Z", "9999-01-01T09:00:00.000Z", false],
      );
    });
    expect(elapsed).toBeLessThan(500);
  }, 10000);

  it("C: YEARLY BYDAY=MO restarts at year floors; seek to 9999 <2s", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=YEARLY;BYDAY=MO",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(generateOccurrences(input, { after: "2076-01-01T00:00:00.000Z", limit: 2 }).map(tuple)).toEqual([
      [2610, "2076-01-06T09:00:00", "2076-01-06T09:00:00", "2076-01-06T09:00:00.000Z", "2076-01-06T09:00:00.000Z", false],
      [2611, "2076-01-13T09:00:00", "2076-01-13T09:00:00", "2076-01-13T09:00:00.000Z", "2076-01-13T09:00:00.000Z", false],
    ]);
    const elapsed = bestOf3(() => {
      expect(tuple(nextOccurrenceAfter(input, "9999-01-01T00:00:00.000Z")!)).toEqual(
        [416012, "9999-01-04T09:00:00", "9999-01-04T09:00:00", "9999-01-04T09:00:00.000Z", "9999-01-04T09:00:00.000Z", false],
      );
    });
    expect(elapsed).toBeLessThan(2000);
    // Tiny scan cap forces a restart inside the first year; BYSETPOS
    // selection must stay the full-year selection (pre-fix tuples).
    const hazard: RecurrenceInput = {
      rrule: "FREQ=YEARLY;BYDAY=MO;BYSETPOS=1",
      dtstartLocal: "2026-06-15T09:00:00",
      timezone: "UTC",
    };
    const expectedHazard = [
      [0, "2026-06-15T09:00:00", "2026-06-15T09:00:00", "2026-06-15T09:00:00.000Z", "2026-06-15T09:00:00.000Z", false],
      [1, "2027-01-04T09:00:00", "2027-01-04T09:00:00", "2027-01-04T09:00:00.000Z", "2027-01-04T09:00:00.000Z", false],
      [2, "2028-01-03T09:00:00", "2028-01-03T09:00:00", "2028-01-03T09:00:00.000Z", "2028-01-03T09:00:00.000Z", false],
    ];
    expect(generateOccurrences(hazard, { limit: 3 }).map(tuple)).toEqual(expectedHazard);
    expect(generateOccurrences(hazard, { limit: 3, maxScan: 5 }).map(tuple)).toEqual(expectedHazard);
  }, 10000);

  it("D: DAILY BYWEEKNO stops at the requested window (pre-fix ~12.6s)", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYWEEKNO=20;BYDAY=MO",
      dtstartLocal: "2024-01-01T09:00:00",
      timezone: "UTC",
    };
    const elapsed = bestOf3(() => {
      expect(
        generateOccurrences(input, { after: "2026-01-01T00:00:00.000Z", limit: 3 }).map(tuple),
      ).toEqual([
        [3, "2026-05-11T09:00:00", "2026-05-11T09:00:00", "2026-05-11T09:00:00.000Z", "2026-05-11T09:00:00.000Z", false],
        [4, "2027-05-17T09:00:00", "2027-05-17T09:00:00", "2027-05-17T09:00:00.000Z", "2027-05-17T09:00:00.000Z", false],
        [5, "2028-05-15T09:00:00", "2028-05-15T09:00:00", "2028-05-15T09:00:00.000Z", "2028-05-15T09:00:00.000Z", false],
      ]);
    });
    expect(elapsed).toBeLessThan(500);
  }, 10000);

  it("E: UTC-UNTIL shapes seek/count in floating space (R14b oracle tuples)", () => {
    const nyDaily: RecurrenceInput = {
      rrule: "FREQ=DAILY;UNTIL=20260603T140000Z",
      dtstartLocal: "2015-01-01T09:00:00",
      timezone: "America/New_York",
    };
    const hourlyUtc: RecurrenceInput = {
      rrule: "FREQ=HOURLY",
      dtstartLocal: "2024-01-01T00:30:00",
      timezone: "UTC",
      untilUtc: "2026-06-01T10:30:00.000Z",
    };
    const beforeAfter: RecurrenceInput = {
      rrule: "FREQ=HOURLY;UNTIL=20250101T000000Z",
      dtstartLocal: "2024-01-01T00:30:00",
      timezone: "UTC",
    };
    const apia: RecurrenceInput = {
      rrule: "FREQ=DAILY;UNTIL=20111230T190000Z",
      dtstartLocal: "2011-12-27T09:00:00",
      timezone: "Pacific/Apia",
    };
    const elapsed = bestOf3(() => {
      expect(generateOccurrences(nyDaily, { after: "2026-06-01T12:00:00.000Z", limit: 5 }).map(tuple)).toEqual([
        [4169, "2026-06-01T09:00:00", "2026-06-01T09:00:00", "2026-06-01T13:00:00.000Z", "2026-06-01T13:00:00.000Z", false],
        [4170, "2026-06-02T09:00:00", "2026-06-02T09:00:00", "2026-06-02T13:00:00.000Z", "2026-06-02T13:00:00.000Z", false],
        [4171, "2026-06-03T09:00:00", "2026-06-03T09:00:00", "2026-06-03T13:00:00.000Z", "2026-06-03T13:00:00.000Z", false],
      ]);
      expect(generateOccurrences(hourlyUtc, { after: "2026-06-01T08:00:00.000Z", limit: 5 }).map(tuple)).toEqual([
        [21176, "2026-06-01T08:30:00", "2026-06-01T08:30:00", "2026-06-01T08:30:00.000Z", "2026-06-01T08:30:00.000Z", false],
        [21177, "2026-06-01T09:30:00", "2026-06-01T09:30:00", "2026-06-01T09:30:00.000Z", "2026-06-01T09:30:00.000Z", false],
        [21178, "2026-06-01T10:30:00", "2026-06-01T10:30:00", "2026-06-01T10:30:00.000Z", "2026-06-01T10:30:00.000Z", false],
      ]);
      expect(generateOccurrences(beforeAfter, { after: "2026-06-01T12:00:00.000Z", limit: 5 })).toEqual([]);
      expect(generateOccurrences(apia, { after: "2011-12-28T00:00:00.000Z", limit: 6 }).map(tuple)).toEqual([
        [1, "2011-12-28T09:00:00", "2011-12-28T09:00:00", "2011-12-28T19:00:00.000Z", "2011-12-28T19:00:00.000Z", false],
        [2, "2011-12-29T09:00:00", "2011-12-29T09:00:00", "2011-12-29T19:00:00.000Z", "2011-12-29T19:00:00.000Z", false],
        [3, "2011-12-30T09:00:00", "2011-12-31T09:00:00", "2011-12-30T19:00:00.000Z", "2011-12-30T19:00:00.000Z", false],
      ]);
    });
    expect(elapsed).toBeLessThan(500);
  }, 10000);
});

// Phase-3 P1: unsorted time expansions (BYHOUR/BYMINUTE/BYSECOND not
// in chronological order) generate in rrule input order within each
// period. The seek/segment-restart seed (`dropBeforeMs` = the last
// generated candidate), the plan-branch stop model, and the initial
// DTSTART trigger all assumed chronological generation, so they
// duplicated same-period candidates across a restart, flipped the
// COUNT prefix, or stopped at DTSTART. Every case below failed
// before the fix (which routes unsorted shapes to plain rrule-order
// recollection); expected tuples are the rrule generation order.
describe("unsorted time expansions stay in rrule generation order", () => {
  it("A1: DAILY BYHOUR=17,9 with a tiny scan cap does not duplicate Jan 2 17:00 across a segment restart", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYHOUR=17,9",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(
      generateOccurrences(input, {
        after: "2026-01-02T10:00:00.000Z",
        limit: 5,
        maxScan: 4,
      }).map(tuple),
    ).toEqual([
      [2, "2026-01-02T17:00:00", "2026-01-02T17:00:00", "2026-01-02T17:00:00.000Z", "2026-01-02T17:00:00.000Z", false],
      [4, "2026-01-03T17:00:00", "2026-01-03T17:00:00", "2026-01-03T17:00:00.000Z", "2026-01-03T17:00:00.000Z", false],
      [5, "2026-01-03T09:00:00", "2026-01-03T09:00:00", "2026-01-03T09:00:00.000Z", "2026-01-03T09:00:00.000Z", false],
      [6, "2026-01-04T17:00:00", "2026-01-04T17:00:00", "2026-01-04T17:00:00.000Z", "2026-01-04T17:00:00.000Z", false],
      [7, "2026-01-04T09:00:00", "2026-01-04T09:00:00", "2026-01-04T09:00:00.000Z", "2026-01-04T09:00:00.000Z", false],
    ]);
  });

  it("A2: limit 1 with no `after` returns the first generated candidate (Jan 1 17:00), not DTSTART", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYHOUR=17,9",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(generateOccurrences(input, { limit: 1 }).map(tuple)).toEqual([
      [0, "2026-01-01T17:00:00", "2026-01-01T17:00:00", "2026-01-01T17:00:00.000Z", "2026-01-01T17:00:00.000Z", false],
    ]);
  });

  it("A3: DAILY BYMONTHDAY=15 BYHOUR=17,9 COUNT=2 keeps the plan-branch rrule order [17:00, 09:00]", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYMONTHDAY=15;BYHOUR=17,9;COUNT=2",
      dtstartLocal: "2026-01-15T09:00:00",
      timezone: "UTC",
    };
    expect(generateOccurrences(input, { limit: 5 }).map(tuple)).toEqual([
      [0, "2026-01-15T17:00:00", "2026-01-15T17:00:00", "2026-01-15T17:00:00.000Z", "2026-01-15T17:00:00.000Z", false],
      [1, "2026-01-15T09:00:00", "2026-01-15T09:00:00", "2026-01-15T09:00:00.000Z", "2026-01-15T09:00:00.000Z", false],
    ]);
  });

  it("A4: DAILY BYSECOND=30,0 with a tiny scan cap does not skip Jan 2 :00", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYSECOND=30,0",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(
      generateOccurrences(input, {
        after: "2026-01-02T08:00:00.000Z",
        limit: 4,
        maxScan: 3,
      }).map(tuple),
    ).toEqual([
      [2, "2026-01-02T09:00:30", "2026-01-02T09:00:30", "2026-01-02T09:00:30.000Z", "2026-01-02T09:00:30.000Z", false],
      [3, "2026-01-02T09:00:00", "2026-01-02T09:00:00", "2026-01-02T09:00:00.000Z", "2026-01-02T09:00:00.000Z", false],
      [4, "2026-01-03T09:00:30", "2026-01-03T09:00:30", "2026-01-03T09:00:30.000Z", "2026-01-03T09:00:30.000Z", false],
      [5, "2026-01-03T09:00:00", "2026-01-03T09:00:00", "2026-01-03T09:00:00.000Z", "2026-01-03T09:00:00.000Z", false],
    ]);
  });

  it("A5: DAILY BYMINUTE=45,15 with a tiny scan cap keeps indexes aligned after `after`", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYMINUTE=45,15",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    // Valid set: DTSTART insert (09:00, index 0), then per day
    // 09:45, 09:15 in generation order. Both Jan 2 candidates are
    // at or before the `after` anchor, so Jan 3 09:45 is index 5.
    expect(
      generateOccurrences(input, {
        after: "2026-01-02T10:00:00.000Z",
        limit: 5,
        maxScan: 3,
      }).map(tuple),
    ).toEqual([
      [5, "2026-01-03T09:45:00", "2026-01-03T09:45:00", "2026-01-03T09:45:00.000Z", "2026-01-03T09:45:00.000Z", false],
      [6, "2026-01-03T09:15:00", "2026-01-03T09:15:00", "2026-01-03T09:15:00.000Z", "2026-01-03T09:15:00.000Z", false],
      [7, "2026-01-04T09:45:00", "2026-01-04T09:45:00", "2026-01-04T09:45:00.000Z", "2026-01-04T09:45:00.000Z", false],
      [8, "2026-01-04T09:15:00", "2026-01-04T09:15:00", "2026-01-04T09:15:00.000Z", "2026-01-04T09:15:00.000Z", false],
      [9, "2026-01-05T09:45:00", "2026-01-05T09:45:00", "2026-01-05T09:45:00.000Z", "2026-01-05T09:45:00.000Z", false],
    ]);
  });

  it("A5 far-after: BYMINUTE=45,15 index equals the enumerated candidate count (732, not 731/733)", () => {
    // 2024 is a leap year: 366 days x 2 candidates = 732 valid
    // candidates precede 2025-01-01, so its first generated
    // candidate (09:45, generation order) is index 732. The
    // pre-fix segment seed miscounted DTSTART (generated second,
    // at 09:15) and returned 731 under a tiny scan cap.
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYMINUTE=45,15",
      dtstartLocal: "2024-01-01T09:15:00",
      timezone: "UTC",
    };
    expect(
      generateOccurrences(input, {
        after: "2025-01-01T00:00:00.000Z",
        limit: 3,
        maxScan: 3,
      }).map(tuple),
    ).toEqual([
      [732, "2025-01-01T09:45:00", "2025-01-01T09:45:00", "2025-01-01T09:45:00.000Z", "2025-01-01T09:45:00.000Z", false],
      [733, "2025-01-01T09:15:00", "2025-01-01T09:15:00", "2025-01-01T09:15:00.000Z", "2025-01-01T09:15:00.000Z", false],
      [734, "2025-01-02T09:45:00", "2025-01-02T09:45:00", "2025-01-02T09:45:00.000Z", "2025-01-02T09:45:00.000Z", false],
    ]);
  });

  it("control: sorted BYHOUR=9,17 is unchanged (chronological seek path)", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=DAILY;BYHOUR=9,17",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(
      generateOccurrences(input, {
        after: "2026-01-02T10:00:00.000Z",
        limit: 5,
        maxScan: 4,
      }).map(tuple),
    ).toEqual([
      [3, "2026-01-02T17:00:00", "2026-01-02T17:00:00", "2026-01-02T17:00:00.000Z", "2026-01-02T17:00:00.000Z", false],
      [4, "2026-01-03T09:00:00", "2026-01-03T09:00:00", "2026-01-03T09:00:00.000Z", "2026-01-03T09:00:00.000Z", false],
      [5, "2026-01-03T17:00:00", "2026-01-03T17:00:00", "2026-01-03T17:00:00.000Z", "2026-01-03T17:00:00.000Z", false],
      [6, "2026-01-04T09:00:00", "2026-01-04T09:00:00", "2026-01-04T09:00:00.000Z", "2026-01-04T09:00:00.000Z", false],
      [7, "2026-01-04T17:00:00", "2026-01-04T17:00:00", "2026-01-04T17:00:00.000Z", "2026-01-04T17:00:00.000Z", false],
    ]);
  });

  it("control: HOURLY BYMINUTE=45,15 is mask-sorted by rrule and stays correct and fast (exempt)", () => {
    const input: RecurrenceInput = {
      rrule: "FREQ=HOURLY;BYMINUTE=45,15",
      dtstartLocal: "2026-01-01T09:00:00",
      timezone: "UTC",
    };
    expect(
      generateOccurrences(input, {
        after: "2026-01-02T10:00:00.000Z",
        limit: 3,
        maxScan: 3,
      }).map(tuple),
    ).toEqual([
      [51, "2026-01-02T10:15:00", "2026-01-02T10:15:00", "2026-01-02T10:15:00.000Z", "2026-01-02T10:15:00.000Z", false],
      [52, "2026-01-02T10:45:00", "2026-01-02T10:45:00", "2026-01-02T10:45:00.000Z", "2026-01-02T10:45:00.000Z", false],
      [53, "2026-01-02T11:15:00", "2026-01-02T11:15:00", "2026-01-02T11:15:00.000Z", "2026-01-02T11:15:00.000Z", false],
    ]);

    // Far-after seek stays fast on the exempt path: an 11-year-old
    // hourly series must seek, not re-enumerate ~200k candidates.
    // DTSTART (09:00) is not a BYMINUTE candidate, so it is the
    // inserted index 0; each later hour contributes :15 then :45.
    const old: RecurrenceInput = {
      rrule: "FREQ=HOURLY;BYMINUTE=45,15",
      dtstartLocal: "2015-01-01T09:00:00",
      timezone: "UTC",
    };
    const hourIndex =
      (Date.UTC(2026, 5, 1, 12) - Date.UTC(2015, 0, 1, 9)) / 3_600_000;
    const started = performance.now();
    const next = nextOccurrenceAfter(old, NOW);
    const elapsed = performance.now() - started;
    expect(next?.local).toBe("2026-06-01T12:15:00");
    expect(next?.index).toBe(1 + 2 * hourIndex);
    expect(elapsed).toBeLessThan(500);
  }, 5000);
});
