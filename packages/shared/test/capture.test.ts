import { describe, expect, it } from "vitest";
import { parseCapture } from "../src/capture.js";

// Wednesday 2026-11-04 10:00 UTC — pins weekday/date expectations.
const NOW = new Date("2026-11-04T10:00:00.000Z");

describe("parseCapture — preserved pins", () => {
  it("parses 'tomorrow 9am' as a timed task", () => {
    const out = parseCapture("Buy milk tomorrow 9am", "UTC", NOW);
    expect(out.title).toBe("Buy milk");
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.dueDate).toBeNull();
    expect(out.allDay).toBe(false);
    expect(out.remindAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.rrule).toBeNull();
    expect(out.confidence).toBeGreaterThan(0.6);
  });

  it("resolves a bare weekday to its date (all-day)", () => {
    const out = parseCapture("Water the plants Fri", "UTC", NOW);
    expect(out.title).toBe("Water the plants");
    expect(out.dueDate).toBe("2026-11-06");
    expect(out.allDay).toBe(true);
    expect(out.reminderTimeLocal).toBe("09:00:00");
  });

  it("resolves a bare same-weekday to today", () => {
    const out = parseCapture("Gym Wed", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-04");
  });

  it("parses relative 'in 2h' as timed", () => {
    const out = parseCapture("Call mom in 2h", "UTC", NOW);
    expect(out.title).toBe("Call mom");
    expect(out.dueAt).toBe("2026-11-04T12:00:00.000Z");
    expect(out.allDay).toBe(false);
  });

  it("parses 'everyday' as a daily series anchored today", () => {
    const out = parseCapture("Standup everyday", "UTC", NOW);
    expect(out.title).toBe("Standup");
    expect(out.rrule).toBe("RRULE:FREQ=DAILY");
    expect(out.dtstartLocal).toBe("2026-11-04T09:00:00");
    expect(out.dueDate).toBe("2026-11-04");
    expect(out.allDay).toBe(true);
  });

  it("anchors 'every Mon' on the coming Monday, not today", () => {
    const out = parseCapture("Gym every Mon", "UTC", NOW);
    expect(out.title).toBe("Gym");
    expect(out.rrule).toBe("RRULE:FREQ=WEEKLY;BYDAY=MO");
    expect(out.dueDate).toBe("2026-11-09");
    expect(out.dtstartLocal).toBe("2026-11-09T09:00:00");
  });

  it("extracts priority #p1, list @name, and a null reminder offset", () => {
    const out = parseCapture("Read #p1 @home", "UTC", NOW);
    expect(out.title).toBe("Read");
    expect(out.priority).toBe(4);
    expect(out.listName).toBe("home");
    expect(out.dueAt).toBeNull();
    expect(out.dueDate).toBeNull();
    expect(out.remindOffsetMinutes).toBeNull();
  });

  it("keeps a one-digit minute out of the time parse", () => {
    const out = parseCapture("call at 9:5pm", "UTC", NOW);
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("call at 9:5pm");
  });

  it("parses an ISO date-time", () => {
    const out = parseCapture("Review 2026-12-10T14:30", "UTC", NOW);
    expect(out.dueAt).toBe("2026-12-10T14:30:00.000Z");
    expect(out.title).toBe("Review");
  });

  it("ignores an over-limit relative duration", () => {
    const out = parseCapture("later in 999999999999999 minutes", "UTC", NOW);
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("later in 999999999999999 minutes");
  });

  it("rolls a passed every-weekday 9am to the next weekday", () => {
    const wednesdayNoon = new Date("2026-11-18T12:00:00.000Z");
    const out = parseCapture("standup every weekday 9am", "UTC", wednesdayNoon);
    expect(out.rrule).toBe("RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR");
    expect(out.dueAt).toBe("2026-11-19T09:00:00.000Z");
  });

  it("rejects NUL byte input", () => {
    expect(() => parseCapture("buy\u0000milk", "UTC", NOW)).toThrow(RangeError);
    expect(() => parseCapture("buy\u0000milk", "UTC", NOW)).toThrow(/NUL/);
  });
});

describe("parseCapture — negation (HIGH-1)", () => {
  it("lets a positive dayword win over an earlier negated one", () => {
    const out = parseCapture("not tomorrow, today buy milk", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-04");
    expect(out.title).toBe("buy milk");
  });

  it("lets a positive dayword win over a later negated one", () => {
    const out = parseCapture("buy milk not tomorrow today", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-04");
    expect(out.title).toBe("buy milk");
  });

  it("sets no date when only a negated date is present", () => {
    const out = parseCapture("not tomorrow buy milk", "UTC", NOW);
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("buy milk");
  });

  it("handles don't + negated weekday with a positive trailing date", () => {
    const out = parseCapture("don't Friday buy milk tomorrow", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.title).toBe("buy milk");
  });

  it("sets no date for a lone negated weekday", () => {
    const out = parseCapture("not Friday buy milk", "UTC", NOW);
    expect(out.dueDate).toBeNull();
    expect(out.title).toBe("buy milk");
  });
});

describe("parseCapture — recurrence UNTIL (HIGH-2)", () => {
  it("starts every-day series today and bounds it at the ISO until date", () => {
    const out = parseCapture(
      "Take medicine every day until 2026-12-31",
      "UTC",
      NOW,
    );
    expect(out.title).toBe("Take medicine");
    expect(out.rrule).toBe("RRULE:FREQ=DAILY;UNTIL=20261231T235959");
    expect(out.dtstartLocal).toBe("2026-11-04T09:00:00");
    expect(out.dueDate).toBe("2026-11-04");
  });

  it("bounds an every-day series at tomorrow, starting today", () => {
    const out = parseCapture("Stretch every day until tomorrow", "UTC", NOW);
    expect(out.title).toBe("Stretch");
    expect(out.rrule).toBe("RRULE:FREQ=DAILY;UNTIL=20261105T235959");
    expect(out.dtstartLocal).toBe("2026-11-04T09:00:00");
  });

  it("honours an explicit from-start before the until clause", () => {
    const out = parseCapture(
      "Stretch every day from tomorrow until December 31",
      "UTC",
      NOW,
    );
    expect(out.title).toBe("Stretch");
    expect(out.rrule).toBe("RRULE:FREQ=DAILY;UNTIL=20261231T235959");
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.dtstartLocal).toBe("2026-11-05T09:00:00");
  });

  it("rolls a no-year month-name until date into next year", () => {
    const out = parseCapture("Report every week until Jan 1", "UTC", NOW);
    expect(out.rrule).toBe("RRULE:FREQ=WEEKLY;UNTIL=20270101T235959");
    expect(out.title).toBe("Report");
  });
});

describe("parseCapture — next/last weekday semantics (MED-1, MED-5)", () => {
  // Changed pin: `next <weekday>` used to add 7 days to the upcoming
  // occurrence; it now means days-until-that-weekday (1-6), so from
  // Wednesday `next Fri` is the Friday two days away, not nine.
  it("resolves next Fri from Wednesday to the Friday 2 days away", () => {
    const out = parseCapture("Pay rent next Fri", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-06");
    expect(out.title).toBe("Pay rent");
  });

  it("keeps +7 when next <weekday> is today (unchanged pin)", () => {
    const out = parseCapture("Standup next Wed", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-11");
  });

  it("resolves last Fri to the most recent past Friday", () => {
    const out = parseCapture("Submit report last Fri", "UTC", NOW);
    expect(out.dueDate).toBe("2026-10-30");
    expect(out.title).toBe("Submit report");
  });

  it("resolves last Wed on a Wednesday to 7 days ago", () => {
    const out = parseCapture("Submit report last Wed", "UTC", NOW);
    expect(out.dueDate).toBe("2026-10-28");
    expect(out.title).toBe("Submit report");
  });
});

describe("parseCapture — month-name dates (MED-2)", () => {
  it("parses abbreviated Month D without a year in the current year", () => {
    const out = parseCapture("Buy turkey Dec 25", "UTC", NOW);
    expect(out.dueDate).toBe("2026-12-25");
    expect(out.title).toBe("Buy turkey");
  });

  it("parses a full month name with an explicit year", () => {
    const out = parseCapture("Buy turkey December 25 2026", "UTC", NOW);
    expect(out.dueDate).toBe("2026-12-25");
    expect(out.title).toBe("Buy turkey");
  });

  it("parses D Month without a year", () => {
    const out = parseCapture("Buy turkey 25 Dec", "UTC", NOW);
    expect(out.dueDate).toBe("2026-12-25");
    expect(out.title).toBe("Buy turkey");
  });

  it("parses D Month with an explicit year", () => {
    const out = parseCapture("Buy turkey 25 December 2026", "UTC", NOW);
    expect(out.dueDate).toBe("2026-12-25");
    expect(out.title).toBe("Buy turkey");
  });

  it("rolls a no-year month-name date that already passed to next year", () => {
    const out = parseCapture("Party Nov 3", "UTC", NOW);
    expect(out.dueDate).toBe("2027-11-03");
    expect(out.title).toBe("Party");
  });

  it("safe-fails an impossible calendar date (Feb 30)", () => {
    const out = parseCapture("Party Feb 30", "UTC", NOW);
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("Party Feb 30");
  });
});

describe("parseCapture — zones and precedence (MED-3)", () => {
  it("parses a leading date+time zone", () => {
    const out = parseCapture("tomorrow 9am buy milk", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.title).toBe("buy milk");
  });

  it("parses time-before-date at the end", () => {
    const out = parseCapture("Call mom 9am tomorrow", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.title).toBe("Call mom");
  });

  it("leaves a mid-sentence weekday in the title (about Friday)", () => {
    const out = parseCapture("Watch a movie about Friday night", "UTC", NOW);
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("Watch a movie about Friday night");
  });

  it("leaves a weekday range in the title (from Friday to Saturday)", () => {
    const out = parseCapture("Trip from Friday to Saturday", "UTC", NOW);
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("Trip from Friday to Saturday");
  });

  it("prefers an explicit ISO date over a named day and strips both", () => {
    const out = parseCapture("Buy milk tomorrow 2026-12-25", "UTC", NOW);
    expect(out.dueDate).toBe("2026-12-25");
    expect(out.title).toBe("Buy milk");
  });

  it("prefers a month-name date over a weekday and strips both", () => {
    const out = parseCapture("Buy milk Fri Dec 25", "UTC", NOW);
    expect(out.dueDate).toBe("2026-12-25");
    expect(out.title).toBe("Buy milk");
  });

  it("prefers a relative named day over a weekday and strips both", () => {
    const out = parseCapture("Buy milk Fri tomorrow", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.title).toBe("Buy milk");
  });
});

describe("parseCapture — bare hour and tonight (MED-4)", () => {
  it("defaults tonight to 21:00 with no explicit time", () => {
    const out = parseCapture("Buy milk tonight", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-04T21:00:00.000Z");
    expect(out.title).toBe("Buy milk");
  });

  it("lets an explicit bare hour override the tonight default", () => {
    const out = parseCapture("Buy milk tonight at 8", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-04T08:00:00.000Z");
    expect(out.title).toBe("Buy milk");
  });

  it("rolls a bare hour without a date to tomorrow when it has passed", () => {
    const out = parseCapture("Call mom at 9", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.title).toBe("Call mom");
  });

  it("composes a bare hour with an explicit date", () => {
    const out = parseCapture("Buy milk tomorrow at 9", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.title).toBe("Buy milk");
  });
});

describe("parseCapture — reminder offsets (MED-6)", () => {
  it("parses 'remind me 15m before' into a negative offset, due unchanged", () => {
    const out = parseCapture(
      "Buy milk tomorrow 9am remind me 15m before",
      "UTC",
      NOW,
    );
    expect(out.title).toBe("Buy milk");
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.remindOffsetMinutes).toBe(-15);
    expect(out.remindAt).toBe("2026-11-05T08:45:00.000Z");
  });

  it("parses a bare '<duration> before' suffix", () => {
    const out = parseCapture("Call mom tomorrow 9am 30 minutes before", "UTC", NOW);
    expect(out.title).toBe("Call mom");
    expect(out.remindOffsetMinutes).toBe(-30);
    expect(out.remindAt).toBe("2026-11-05T08:30:00.000Z");
  });

  it("parses a leading 'remind me 1 hour before'", () => {
    const out = parseCapture(
      "Remind me 1 hour before buy milk tomorrow 9am",
      "UTC",
      NOW,
    );
    expect(out.title).toBe("buy milk");
    expect(out.remindOffsetMinutes).toBe(-60);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.remindAt).toBe("2026-11-05T08:00:00.000Z");
  });

  it("carries a day-scale offset on an all-day task", () => {
    const out = parseCapture("Pay rent tomorrow 1 day before", "UTC", NOW);
    expect(out.title).toBe("Pay rent");
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.remindOffsetMinutes).toBe(-1440);
    expect(out.remindAt).toBeNull();
    expect(out.reminderTimeLocal).toBe("09:00:00");
  });
});

describe("parseCapture — every month on the Nth (MED-7)", () => {
  it("anchors on the 1st of next month when this month's 1st has passed", () => {
    const out = parseCapture("Rent every month on the 1st", "UTC", NOW);
    expect(out.title).toBe("Rent");
    expect(out.rrule).toBe("RRULE:FREQ=MONTHLY;BYMONTHDAY=1");
    expect(out.dueDate).toBe("2026-12-01");
    expect(out.dtstartLocal).toBe("2026-12-01T09:00:00");
  });

  it("anchors on the 15th of this month when it is still ahead", () => {
    const out = parseCapture("Payroll every month on the 15th", "UTC", NOW);
    expect(out.title).toBe("Payroll");
    expect(out.rrule).toBe("RRULE:FREQ=MONTHLY;BYMONTHDAY=15");
    expect(out.dueDate).toBe("2026-11-15");
  });

  it("skips months without a 31st (Nov 31 does not exist)", () => {
    const out = parseCapture("Lease every month on the 31st", "UTC", NOW);
    expect(out.title).toBe("Lease");
    expect(out.rrule).toBe("RRULE:FREQ=MONTHLY;BYMONTHDAY=31");
    expect(out.dueDate).toBe("2026-12-31");
  });

  it("composes the monthly anchor with an explicit time", () => {
    const out = parseCapture("Rent every month on the 1st 9am", "UTC", NOW);
    expect(out.title).toBe("Rent");
    expect(out.dueAt).toBe("2026-12-01T09:00:00.000Z");
    expect(out.dtstartLocal).toBe("2026-12-01T09:00:00");
  });
});

describe("parseCapture — low additions", () => {
  it("sums a compound relative duration 'in 1h 30m'", () => {
    const out = parseCapture("Call mom in 1h 30m", "UTC", NOW);
    expect(out.title).toBe("Call mom");
    expect(out.dueAt).toBe("2026-11-04T11:30:00.000Z");
  });

  it("treats 'daily' as every day", () => {
    const out = parseCapture("Vitamins daily", "UTC", NOW);
    expect(out.title).toBe("Vitamins");
    expect(out.rrule).toBe("RRULE:FREQ=DAILY");
    expect(out.dtstartLocal).toBe("2026-11-04T09:00:00");
    expect(out.dueDate).toBe("2026-11-04");
  });

  it("anchors 'every weekend' on the coming Saturday", () => {
    const out = parseCapture("Gym every weekend", "UTC", NOW);
    expect(out.title).toBe("Gym");
    expect(out.rrule).toBe("RRULE:FREQ=WEEKLY;BYDAY=SA,SU");
    expect(out.dueDate).toBe("2026-11-07");
    expect(out.dtstartLocal).toBe("2026-11-07T09:00:00");
  });

  it("treats 'every other week' as biweekly", () => {
    const out = parseCapture("Laundry every other week", "UTC", NOW);
    expect(out.title).toBe("Laundry");
    expect(out.rrule).toBe("RRULE:FREQ=WEEKLY;INTERVAL=2");
    expect(out.dtstartLocal).toBe("2026-11-04T09:00:00");
  });

  it("parses 'every N days' with an interval, starting today", () => {
    const out = parseCapture("Water plants every 3 days", "UTC", NOW);
    expect(out.title).toBe("Water plants");
    expect(out.rrule).toBe("RRULE:FREQ=DAILY;INTERVAL=3");
    expect(out.dtstartLocal).toBe("2026-11-04T09:00:00");
  });

  it("parses 'every N weeks' and 'every N months' intervals", () => {
    const weeks = parseCapture("Report every 2 weeks", "UTC", NOW);
    expect(weeks.rrule).toBe("RRULE:FREQ=WEEKLY;INTERVAL=2");
    const months = parseCapture("Audit every 6 months", "UTC", NOW);
    expect(months.rrule).toBe("RRULE:FREQ=MONTHLY;INTERVAL=6");
  });

  it("lets an explicit trailing date start an 'every N days' series", () => {
    const out = parseCapture("Water plants every 3 days tomorrow", "UTC", NOW);
    expect(out.title).toBe("Water plants");
    expect(out.rrule).toBe("RRULE:FREQ=DAILY;INTERVAL=3");
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.dtstartLocal).toBe("2026-11-05T09:00:00");
  });
});

describe("parseCapture — partial-tolerant end zone (trailing junk token)", () => {
  // The trailing token used to poison the whole end zone (all-or-nothing
  // anchored peeling): every case below returned null dates with the full
  // phrase left in the title. Reverting partial tolerance fails all of these.
  it("harvests 'tomorrow' before a trailing daypart and strips the daypart", () => {
    const out = parseCapture("Buy milk tomorrow morning", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(true);
    expect(out.title).toBe("Buy milk");
  });

  it("harvests a weekday before a trailing 'evening'", () => {
    const out = parseCapture("Gym Friday evening", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-06");
    expect(out.title).toBe("Gym");
  });

  it("consumes a trailing EST abbreviation and applies its fixed -05:00 offset", () => {
    // Changed pin (Phase-3 B2): EST used to be consumed without applying
    // its offset (09:00Z). Fixed-offset abbreviations are now applied,
    // so 9am EST is 14:00Z.
    const out = parseCapture("Call tomorrow 9am EST", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T14:00:00.000Z");
    expect(out.title).toBe("Call");
  });

  it("consumes a trailing UTC abbreviation", () => {
    const out = parseCapture("Call tomorrow 9am UTC", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.title).toBe("Call");
  });

  it("harvests a time before an unrecognized trailing word, left in the title", () => {
    const out = parseCapture("Buy milk tomorrow at 9am sharp", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    // `sharp` is unrecognized grammar: partial tolerance leaves it in the
    // title rather than discarding it or rejecting the whole zone.
    expect(out.title).toBe("Buy milk sharp");
  });

  it("harvests time-before-date with a trailing daypart", () => {
    const out = parseCapture("Call at 9am tomorrow morning", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.title).toBe("Call");
  });

  it("harvests a date whose daypart sits between date and time", () => {
    const out = parseCapture("Buy milk tomorrow morning 9am", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.title).toBe("Buy milk");
  });

  it("harvests a leading date/daypart/time sequence", () => {
    const out = parseCapture("tomorrow morning 9am buy milk", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.title).toBe("buy milk");
  });

  it("still fails safe on an invalid date before a trailing daypart (Feb 30)", () => {
    const out = parseCapture("Buy milk Feb 30 morning", "UTC", NOW);
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("Buy milk Feb 30 morning");
  });

  it("still fails safe on a malformed clock token (25:00)", () => {
    const out = parseCapture("Call tomorrow 25:00", "UTC", NOW);
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("Call tomorrow 25:00");
  });

  it("still fails safe when a block word governs the date before a daypart", () => {
    const out = parseCapture("Watch a movie about Friday evening", "UTC", NOW);
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("Watch a movie about Friday evening");
  });
});

describe("parseCapture — duplicate reminder offsets", () => {
  // Both offset phrases are recognized grammar, so both are stripped. The
  // first (leftmost) phrase wins, consistent with first-wins elsewhere;
  // peeling used to stop at the duplicate and lose the date/time entirely.
  it("lets the first offset win, strips both, and still harvests date+time", () => {
    const out = parseCapture(
      "Call mom tomorrow 9am remind me 15m before 30 minutes before",
      "UTC",
      NOW,
    );
    expect(out.title).toBe("Call mom");
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.remindOffsetMinutes).toBe(-15);
    expect(out.remindAt).toBe("2026-11-05T08:45:00.000Z");
  });

  it("lets the first offset win when the larger offset comes first", () => {
    const out = parseCapture(
      "Call mom tomorrow 9am 30 minutes before 15m before",
      "UTC",
      NOW,
    );
    expect(out.title).toBe("Call mom");
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.remindOffsetMinutes).toBe(-30);
    expect(out.remindAt).toBe("2026-11-05T08:30:00.000Z");
  });
});

describe("parseCapture — Feb 29 without a year", () => {
  it("scans forward to the next leap year (Month D form)", () => {
    const out = parseCapture("Party Feb 29", "UTC", NOW);
    expect(out.dueDate).toBe("2028-02-29");
    expect(out.title).toBe("Party");
  });

  it("scans forward to the next leap year (D Month form)", () => {
    const out = parseCapture("Party 29 Feb", "UTC", NOW);
    expect(out.dueDate).toBe("2028-02-29");
    expect(out.title).toBe("Party");
  });

  it("still safe-fails an explicit-year Feb 29 in a non-leap year", () => {
    const out = parseCapture("Party Feb 29 2026", "UTC", NOW);
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("Party Feb 29 2026");
  });

  it("still parses an explicit-year Feb 29 in a leap year", () => {
    const out = parseCapture("Party Feb 29 2028", "UTC", NOW);
    expect(out.dueDate).toBe("2028-02-29");
    expect(out.title).toBe("Party");
  });
});

describe("parseCapture — last weekday of the month", () => {
  it("parses a trailing 'last Friday of the month' to this month's last Friday", () => {
    const out = parseCapture("Pay last Friday of the month", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-27");
    expect(out.title).toBe("Pay");
  });

  it("parses the leading form instead of silently using the past 'last Friday'", () => {
    const out = parseCapture("Last Friday of the month pay rent", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-27");
    expect(out.title).toBe("pay rent");
  });

  it("resolves another weekday to its last occurrence this month", () => {
    const out = parseCapture("Pay last Monday of the month", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-30");
    expect(out.title).toBe("Pay");
  });

  it("keeps plain 'last Friday' meaning the most recent past Friday", () => {
    const out = parseCapture("Pay last Friday", "UTC", NOW);
    expect(out.dueDate).toBe("2026-10-30");
    expect(out.title).toBe("Pay");
  });
});

describe("parseCapture — signed numeric offset suffix", () => {
  it("never parses '+02:00' as a clock time; it stays in the title at plain 9am", () => {
    // The grammar has no numeric-offset support elsewhere (ISO datetimes
    // accept only a trailing Z), so the suffix is an unrecognized trailing
    // token: left in the title, wall time read in the parse timezone.
    const out = parseCapture("Call tomorrow 9am +02:00", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.title).toBe("Call +02:00");
  });
});

describe("parseCapture — end-of-day deadlines (EOD / midnight)", () => {
  const expectAllDay = (
    text: string,
    dueDate: string,
    title = "Submit report",
  ): void => {
    const out = parseCapture(text, "UTC", NOW);
    expect(out.title).toBe(title);
    expect(out.dueDate).toBe(dueDate);
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(true);
  };

  it.each([
    "Submit report by end of day",
    "Submit report end of day",
    "Submit report EOD",
    "Submit report by EOD",
    "Submit report due EOD",
    "Submit report by end of today",
    "Submit report end of today",
    "Submit report today EOD",
    "Submit report EOD today",
    "Submit report end of day today",
  ])("parses %s as today all-day with a clean title", (text) => {
    expectAllDay(text, "2026-11-04");
  });

  it.each([
    "Submit report by midnight",
    "Submit report before midnight",
    "Submit report today midnight",
    // Bare `midnight`: no pin existed for it in this file, so it takes
    // the same deadline reading — today all-day, not tomorrow 00:00.
    "Submit report midnight",
  ])("parses %s as today all-day (end-of-day), never 00:00 timed", (text) => {
    expectAllDay(text, "2026-11-04");
  });

  it("keeps 'at midnight' on the documented time-only roll", () => {
    // `at midnight` has no deadline qualifier: after 10:00 the time-only
    // compose rolls to tomorrow 00:00, as before this change.
    const out = parseCapture("Call at midnight", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T00:00:00.000Z");
    expect(out.dueDate).toBeNull();
    expect(out.allDay).toBe(false);
  });

  it.each([
    ["Submit report end of tomorrow", "2026-11-05"],
    ["Submit report end of Friday", "2026-11-06"],
    ["Submit report end of Dec 25", "2026-12-25"],
    ["Submit report by end of tomorrow", "2026-11-05"],
  ])("parses generalized %s as %s all-day with a clean title", (text, dueDate) => {
    expectAllDay(text, dueDate);
  });

  it.each([
    ["Submit report by today", "2026-11-04"],
    ["Submit report due today", "2026-11-04"],
    ["Submit report by tomorrow", "2026-11-05"],
    ["Submit report before Friday", "2026-11-06"],
  ])("consumes the adjacent deadline prefix in %s", (text, dueDate) => {
    expectAllDay(text, dueDate);
  });

  it("consumes 'by' before tonight but keeps the 21:00 timed pin", () => {
    const out = parseCapture("Submit report by tonight", "UTC", NOW);
    expect(out.title).toBe("Submit report");
    expect(out.dueAt).toBe("2026-11-04T21:00:00.000Z");
    expect(out.dueDate).toBeNull();
    expect(out.allDay).toBe(false);
  });

  it("does not consume a non-adjacent 'by' (Stand by me tomorrow)", () => {
    const out = parseCapture("Stand by me tomorrow", "UTC", NOW);
    expect(out.title).toBe("Stand by me");
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(true);
  });

  it("does not consume a non-adjacent 'due' (due diligence tomorrow)", () => {
    const out = parseCapture("Submit report due diligence tomorrow", "UTC", NOW);
    expect(out.title).toBe("Submit report due diligence");
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(true);
  });

  it("parses the leading 'By end of day' form with a clean title", () => {
    const out = parseCapture("By end of day submit report", "UTC", NOW);
    expect(out.title).toBe("submit report");
    expect(out.dueDate).toBe("2026-11-04");
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(true);
  });

  it("parses the leading 'EOD:' form with a clean title", () => {
    const out = parseCapture("EOD: submit report", "UTC", NOW);
    expect(out.title).toBe("submit report");
    expect(out.dueDate).toBe("2026-11-04");
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(true);
  });

  it.each([
    ["End of tomorrow submit report", "2026-11-05"],
    ["By tomorrow submit report", "2026-11-05"],
  ])("parses the leading form %s to %s", (text, dueDate) => {
    const out = parseCapture(text, "UTC", NOW);
    expect(out.title).toBe("submit report");
    expect(out.dueDate).toBe(dueDate);
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(true);
  });

  it("lets negation win over 'by EOD'", () => {
    const out = parseCapture("Submit report not by EOD", "UTC", NOW);
    expect(out.title).toBe("Submit report");
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(false);
  });

  it("lets a positive date win over a negated 'by EOD'", () => {
    const out = parseCapture("Submit report not by EOD tomorrow", "UTC", NOW);
    expect(out.title).toBe("Submit report");
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(true);
  });

  it("lets negation win over 'end of tomorrow' and 'by midnight'", () => {
    const endOf = parseCapture("Submit report not end of tomorrow", "UTC", NOW);
    expect(endOf.title).toBe("Submit report");
    expect(endOf.dueDate).toBeNull();
    expect(endOf.dueAt).toBeNull();
    const midnight = parseCapture("Submit report not by midnight", "UTC", NOW);
    expect(midnight.title).toBe("Submit report");
    expect(midnight.dueDate).toBeNull();
    expect(midnight.dueAt).toBeNull();
  });

  it("still fails safe on an invalid generalized end-of date (Feb 30)", () => {
    const out = parseCapture("Submit report end of Feb 30", "UTC", NOW);
    expect(out.title).toBe("Submit report end of Feb 30");
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(false);
  });
});

describe("parseCapture — Phase 3: every-weekend anchor includes today", () => {
  const sunday = new Date("2026-12-13T10:00:00.000Z");
  const saturday = new Date("2026-12-12T10:00:00.000Z");

  it("anchors on today (Sunday) itself, not the next Saturday", () => {
    const out = parseCapture("Gym every weekend", "UTC", sunday);
    expect(out.title).toBe("Gym");
    expect(out.rrule).toBe("RRULE:FREQ=WEEKLY;BYDAY=SA,SU");
    expect(out.dueDate).toBe("2026-12-13");
    expect(out.dtstartLocal).toBe("2026-12-13T09:00:00");
  });

  it("anchors on today (Saturday), unchanged", () => {
    const out = parseCapture("Gym every weekend", "UTC", saturday);
    expect(out.dueDate).toBe("2026-12-12");
    expect(out.dtstartLocal).toBe("2026-12-12T09:00:00");
  });
});

describe("parseCapture — Phase 3: every-weekday no-time weekend snap", () => {
  const saturday = new Date("2026-12-12T10:00:00.000Z");
  const sunday = new Date("2026-12-13T10:00:00.000Z");
  const friday = new Date("2026-11-06T10:00:00.000Z");

  it("advances a no-time weekend start to Monday (Saturday)", () => {
    const out = parseCapture("Standup every weekday", "UTC", saturday);
    expect(out.title).toBe("Standup");
    expect(out.rrule).toBe("RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR");
    expect(out.dueDate).toBe("2026-12-14");
    expect(out.dtstartLocal).toBe("2026-12-14T09:00:00");
    expect(out.allDay).toBe(true);
  });

  it("advances a no-time weekend start to Monday (Sunday)", () => {
    const out = parseCapture("Standup every weekday", "UTC", sunday);
    expect(out.dueDate).toBe("2026-12-14");
    expect(out.dtstartLocal).toBe("2026-12-14T09:00:00");
  });

  it("snaps an explicit no-time Saturday start (tomorrow from Friday) to Monday", () => {
    const out = parseCapture("Standup every weekday tomorrow", "UTC", friday);
    expect(out.dueDate).toBe("2026-11-09");
    expect(out.dtstartLocal).toBe("2026-11-09T09:00:00");
  });

  it("leaves with-time weekend behavior unchanged (timed snap already applied)", () => {
    const out = parseCapture("Standup every weekday 9am", "UTC", saturday);
    expect(out.dueAt).toBe("2026-12-14T09:00:00.000Z");
    expect(out.dtstartLocal).toBe("2026-12-14T09:00:00");
  });

  it("leaves an explicit timed Saturday date unchanged", () => {
    const out = parseCapture(
      "Standup every weekday tomorrow 9am",
      "UTC",
      friday,
    );
    expect(out.dueAt).toBe("2026-11-07T09:00:00.000Z");
    expect(out.dtstartLocal).toBe("2026-11-07T09:00:00");
  });
});

describe("parseCapture — Phase 3: invalid every-month-on Nth fails safe", () => {
  it.each(["32nd", "0th", "99th", "100th"])(
    "harvests no recurrence for the %s and leaves the phrase in the title",
    (nth) => {
      const out = parseCapture(`Rent every month on the ${nth}`, "UTC", NOW);
      expect(out.title).toBe(`Rent every month on the ${nth}`);
      expect(out.rrule).toBeNull();
      expect(out.dtstartLocal).toBeNull();
      expect(out.dueDate).toBeNull();
      expect(out.dueAt).toBeNull();
    },
  );

  it("does not degrade the 32nd to a plain MONTHLY rule", () => {
    const out = parseCapture("Rent every month on the 32nd", "UTC", NOW);
    expect(out.rrule).not.toBe("RRULE:FREQ=MONTHLY");
    expect(out.rrule).toBeNull();
  });

  it("leaves the valid 31st unchanged", () => {
    const out = parseCapture("Rent every month on the 31st", "UTC", NOW);
    expect(out.rrule).toBe("RRULE:FREQ=MONTHLY;BYMONTHDAY=31");
    expect(out.dueDate).toBe("2026-12-31");
    expect(out.title).toBe("Rent");
  });

  it("still harvests another date fragment as a one-off (trailing tomorrow)", () => {
    const out = parseCapture(
      "Rent every month on the 32nd tomorrow",
      "UTC",
      NOW,
    );
    expect(out.rrule).toBeNull();
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.title).toBe("Rent every month on the 32nd");
  });

  it("still harvests another date fragment as a one-off (leading tomorrow)", () => {
    const out = parseCapture(
      "tomorrow Rent every month on the 32nd",
      "UTC",
      NOW,
    );
    expect(out.rrule).toBeNull();
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.title).toBe("Rent every month on the 32nd");
  });
});

describe("parseCapture — Phase 3: UNTIL before series start suppresses recurrence", () => {
  it("suppresses an until-before-today daily series, retaining the text", () => {
    const out = parseCapture(
      "Take medicine every day until 2026-11-01",
      "UTC",
      NOW,
    );
    expect(out.rrule).toBeNull();
    expect(out.dtstartLocal).toBeNull();
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("Take medicine every day until 2026-11-01");
  });

  it("keeps an explicit from-start as a one-off date when UNTIL precedes it", () => {
    // Pinned choice: the `from <date>` fragment is a harvested start
    // date, so it still applies as a single due date; the recurrence
    // and until phrases are retained in the title.
    const out = parseCapture(
      "Stretch every day from tomorrow until 2026-11-01",
      "UTC",
      NOW,
    );
    expect(out.rrule).toBeNull();
    expect(out.dtstartLocal).toBeNull();
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.title).toBe("Stretch every day until 2026-11-01");
  });

  it("keeps a leading zone start as a one-off date when UNTIL precedes it", () => {
    const out = parseCapture(
      "tomorrow Stretch every day until 2026-11-01",
      "UTC",
      NOW,
    );
    expect(out.rrule).toBeNull();
    expect(out.dtstartLocal).toBeNull();
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.title).toBe("Stretch every day until 2026-11-01");
  });

  it("creates no due date from a synthetic anchor start on suppression", () => {
    // `every Mon` anchor (next Monday) is synthesized from the
    // recurrence phrase, not a harvested start fragment.
    const out = parseCapture("Gym every Mon until 2026-11-01", "UTC", NOW);
    expect(out.rrule).toBeNull();
    expect(out.dtstartLocal).toBeNull();
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("Gym every Mon until 2026-11-01");
  });

  it("keeps an until date equal to the start date (inclusive EOD)", () => {
    const out = parseCapture(
      "Stretch every day until 2026-11-04",
      "UTC",
      NOW,
    );
    expect(out.rrule).toBe("RRULE:FREQ=DAILY;UNTIL=20261104T235959");
    expect(out.dueDate).toBe("2026-11-04");
    expect(out.title).toBe("Stretch");
  });

  it("suppresses when an instant UNTIL precedes the from-start", () => {
    const out = parseCapture(
      "Stretch every day from tomorrow until in 2h",
      "UTC",
      NOW,
    );
    expect(out.rrule).toBeNull();
    expect(out.dtstartLocal).toBeNull();
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.title).toBe("Stretch every day until in 2h");
  });
});

describe("parseCapture — Phase 3: UNTIL source kinds", () => {
  it("preserves an instant-relative UNTIL (until in 2h) as a UTC instant", () => {
    const out = parseCapture(
      "Take medicine every day until in 2h",
      "UTC",
      NOW,
    );
    expect(out.rrule).toBe("RRULE:FREQ=DAILY;UNTIL=20261104T120000Z");
    expect(out.title).toBe("Take medicine");
    expect(out.dtstartLocal).toBe("2026-11-04T09:00:00");
  });

  it("preserves an ISO-Z UNTIL as a UTC instant, not end-of-day", () => {
    const out = parseCapture(
      "Take medicine every day until 2026-12-31T05:00:00Z",
      "UTC",
      NOW,
    );
    expect(out.rrule).toBe("RRULE:FREQ=DAILY;UNTIL=20261231T050000Z");
  });

  it("preserves an ISO wall-datetime UNTIL as a local wall time", () => {
    const out = parseCapture(
      "Take medicine every day until 2026-12-31T05:00",
      "UTC",
      NOW,
    );
    expect(out.rrule).toBe("RRULE:FREQ=DAILY;UNTIL=20261231T050000");
  });

  it("keeps an in-N-days UNTIL date-only at end-of-day", () => {
    const out = parseCapture(
      "Take medicine every day until in 3 days",
      "UTC",
      NOW,
    );
    expect(out.rrule).toBe("RRULE:FREQ=DAILY;UNTIL=20261107T235959");
  });
});

describe("parseCapture — Phase 3: title fallback semantics", () => {
  // Chosen semantics (see cleanTitle): stripped remainder (original
  // minus harvested spans/tokens) wins when non-empty, even if it is
  // punctuation-only; only an empty remainder falls back to verbatim.
  it("uses the stripped punctuation remainder for 'tomorrow !!!'", () => {
    const out = parseCapture("tomorrow !!!", "UTC", NOW);
    expect(out.title).toBe("!!!");
    expect(out.dueDate).toBe("2026-11-05");
  });

  it("falls back to verbatim for a bare-date input", () => {
    const out = parseCapture("tomorrow", "UTC", NOW);
    expect(out.title).toBe("tomorrow");
    expect(out.dueDate).toBe("2026-11-05");
  });

  it("falls back to verbatim for '@home #p1' alone, tokens still harvested", () => {
    const out = parseCapture("@home #p1", "UTC", NOW);
    expect(out.title).toBe("@home #p1");
    expect(out.listName).toBe("home");
    expect(out.priority).toBe(4);
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
  });

  it("uses the punctuation remainder after consumed tokens ('@home #p1 !!!')", () => {
    const out = parseCapture("@home #p1 !!!", "UTC", NOW);
    expect(out.title).toBe("!!!");
    expect(out.listName).toBe("home");
    expect(out.priority).toBe(4);
  });
});

describe("parseCapture — Phase 3: colon after a block word", () => {
  it("blocks the date in 'about: Friday' (no date, phrase retained)", () => {
    const out = parseCapture("Watch a movie about: Friday", "UTC", NOW);
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("Watch a movie about: Friday");
  });

  it("still harvests in 'call: Friday' (call is not a block word)", () => {
    const out = parseCapture("Call: Friday", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-06");
    expect(out.title).toBe("Call");
  });
});

describe("parseCapture — Phase 3: instant winner keeps losing time in title", () => {
  // Precedence is pinned: the instant/embedded time wins the due time.
  // The losing explicit time phrase is retained in the title as a
  // visible conflict instead of being silently stripped.
  it("keeps 'at 5pm' in the title when 'in 2h' wins", () => {
    const out = parseCapture("Call mom in 2h at 5pm", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-04T12:00:00.000Z");
    expect(out.title).toBe("Call mom at 5pm");
  });

  it("keeps 'at 5pm' in the title when an ISO-Z instant wins", () => {
    const out = parseCapture("Call mom 2026-12-10T14:30Z at 5pm", "UTC", NOW);
    expect(out.dueAt).toBe("2026-12-10T14:30:00.000Z");
    expect(out.title).toBe("Call mom at 5pm");
  });

  it("keeps 'at 5pm' in the title when an ISO embedded time wins", () => {
    const out = parseCapture("Call mom 2026-12-10T14:30 at 5pm", "UTC", NOW);
    expect(out.dueAt).toBe("2026-12-10T14:30:00.000Z");
    expect(out.title).toBe("Call mom at 5pm");
  });

  it("keeps a leading losing time at the front of the title", () => {
    const out = parseCapture("at 5pm call mom in 2h", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-04T12:00:00.000Z");
    expect(out.title).toBe("at 5pm call mom");
  });

  it("still consumes the winning explicit time in the ordinary date+time case", () => {
    const out = parseCapture("Call mom tomorrow at 5pm", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T17:00:00.000Z");
    expect(out.title).toBe("Call mom");
  });
});

describe("parseCapture — Phase 3: last weekday of month rolls forward", () => {
  const dec26 = new Date("2026-12-26T10:00:00.000Z");

  it("rolls a past this-month result to next month (Dec 26 → Jan 29)", () => {
    const out = parseCapture("Pay last Friday of the month", "UTC", dec26);
    expect(out.dueDate).toBe("2027-01-29");
    expect(out.title).toBe("Pay");
  });

  it("keeps plain 'last Friday' meaning the most recent past Friday", () => {
    const out = parseCapture("Pay last Friday", "UTC", dec26);
    expect(out.dueDate).toBe("2026-12-25");
    expect(out.title).toBe("Pay");
  });
});

describe("parseCapture — Phase 3: negated times and verb-gap limitation", () => {
  it("suppresses the time in 'tomorrow not 9am' (all-day, clean title)", () => {
    const out = parseCapture("call mom tomorrow not 9am", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(true);
    expect(out.title).toBe("call mom");
  });

  it("suppresses a negated bare hour ('tomorrow not at 9')", () => {
    const out = parseCapture("call mom tomorrow not at 9", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("call mom");
  });

  it("suppresses a negated time before the date ('not 9am tomorrow')", () => {
    const out = parseCapture("call mom not 9am tomorrow", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.dueAt).toBeNull();
    expect(out.title).toBe("call mom");
  });

  it("keeps a positive time alongside a negated one ('5pm not 9am')", () => {
    const out = parseCapture("call mom tomorrow 5pm not 9am", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T17:00:00.000Z");
    expect(out.title).toBe("call mom");
  });

  it("pins the verb-gap limitation: 'don't run every day' still harvests daily", () => {
    // Documented limitation: a verb between `don't` and the phrase is
    // not negated (see capture.ts). Do not attempt verb-gap negation.
    const out = parseCapture("don't run every day", "UTC", NOW);
    expect(out.rrule).toBe("RRULE:FREQ=DAILY");
    expect(out.dueDate).toBe("2026-11-04");
    expect(out.title).toBe("don't run");
  });

  it("keeps harvesting after 'don't forget … tomorrow'", () => {
    const out = parseCapture("don't forget buy milk tomorrow", "UTC", NOW);
    expect(out.dueDate).toBe("2026-11-05");
    expect(out.title).toBe("don't forget buy milk");
  });
});

describe("parseCapture — Phase-3 B1: weekday + EOD/tonight binding", () => {
  // NOW is Wednesday 2026-11-04, so Friday is 2026-11-06. Bare
  // EOD/tonight (today) and the already-working `end of Friday` /
  // `Friday midnight` bindings are pinned in the EOD describe above.
  it("binds EOD to the adjacent weekday: 'Friday EOD' is Friday all-day, not today", () => {
    const out = parseCapture("Submit report Friday EOD", "UTC", NOW);
    expect(out.title).toBe("Submit report");
    expect(out.dueDate).toBe("2026-11-06");
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(true);
  });

  it("binds tonight to the adjacent weekday: 'Friday tonight' is Friday 21:00", () => {
    const out = parseCapture("Submit report Friday tonight", "UTC", NOW);
    expect(out.title).toBe("Submit report");
    expect(out.dueAt).toBe("2026-11-06T21:00:00.000Z");
    expect(out.dueDate).toBeNull();
    expect(out.allDay).toBe(false);
  });

  it("keeps the deadline-prefixed trailing form: 'by Friday EOD'", () => {
    const out = parseCapture("Submit report by Friday EOD", "UTC", NOW);
    expect(out.title).toBe("Submit report");
    expect(out.dueDate).toBe("2026-11-06");
    expect(out.allDay).toBe(true);
  });

  it("binds a month-name date too: 'Dec 25 EOD' (control) and 'Dec 25 tonight'", () => {
    const eod = parseCapture("Submit report Dec 25 EOD", "UTC", NOW);
    expect(eod.title).toBe("Submit report");
    expect(eod.dueDate).toBe("2026-12-25");
    expect(eod.allDay).toBe(true);

    const tonight = parseCapture("Submit report Dec 25 tonight", "UTC", NOW);
    expect(tonight.title).toBe("Submit report");
    expect(tonight.dueAt).toBe("2026-12-25T21:00:00.000Z");
    expect(tonight.allDay).toBe(false);
  });

  it("leaves bare EOD/tonight on today (controls)", () => {
    const eod = parseCapture("Submit report EOD", "UTC", NOW);
    expect(eod.dueDate).toBe("2026-11-04");
    expect(eod.allDay).toBe(true);

    const tonight = parseCapture("Submit report tonight", "UTC", NOW);
    expect(tonight.dueAt).toBe("2026-11-04T21:00:00.000Z");
    expect(tonight.allDay).toBe(false);
  });

  it("keeps 'Friday midnight' and 'end of Friday' on Friday (controls)", () => {
    for (const text of [
      "Submit report Friday midnight",
      "Submit report end of Friday",
    ]) {
      const out = parseCapture(text, "UTC", NOW);
      expect(out.title).toBe("Submit report");
      expect(out.dueDate).toBe("2026-11-06");
      expect(out.allDay).toBe(true);
    }
  });

  it("B3: a named daypart still stays all-day ('Friday evening' is pinned grammar, no time applied)", () => {
    const out = parseCapture("Submit report Friday evening", "UTC", NOW);
    expect(out.title).toBe("Submit report");
    expect(out.dueDate).toBe("2026-11-06");
    expect(out.dueAt).toBeNull();
    expect(out.allDay).toBe(true);
  });
});

describe("parseCapture — Phase-3 B4: negation and deadline-prefix zone scope", () => {
  it("preserves arbitrary title text: 'Why not Friday?' keeps the full title and sets no date", () => {
    const out = parseCapture("Why not Friday?", "UTC", NOW);
    expect(out.title).toBe("Why not Friday?");
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
  });

  it("does not harvest a partial-tolerance deadline before title words: 'inspired by Friday painting'", () => {
    const out = parseCapture("inspired by Friday painting", "UTC", NOW);
    expect(out.title).toBe("inspired by Friday painting");
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
  });

  it("does not consume 'by Friday' before arbitrary trailing words", () => {
    const out = parseCapture("Submit report by Friday painting", "UTC", NOW);
    expect(out.title).toBe("Submit report by Friday painting");
    expect(out.dueDate).toBeNull();
    expect(out.dueAt).toBeNull();
  });

  it("still harvests 'by Friday' at end of input and before a daypart", () => {
    const end = parseCapture("Submit report by Friday", "UTC", NOW);
    expect(end.title).toBe("Submit report");
    expect(end.dueDate).toBe("2026-11-06");

    const daypart = parseCapture("Submit report by Friday evening", "UTC", NOW);
    expect(daypart.title).toBe("Submit report");
    expect(daypart.dueDate).toBe("2026-11-06");
    expect(daypart.allDay).toBe(true);
  });

  it("still peels negations in deadline position ('not by EOD', 'not Friday')", () => {
    const eod = parseCapture("Submit report not by EOD", "UTC", NOW);
    expect(eod.title).toBe("Submit report");
    expect(eod.dueDate).toBeNull();
    expect(eod.dueAt).toBeNull();

    const friday = parseCapture("Submit report not Friday", "UTC", NOW);
    expect(friday.title).toBe("Submit report");
    expect(friday.dueDate).toBeNull();
    expect(friday.dueAt).toBeNull();
  });
});

describe("parseCapture — Phase-3 B2: fixed-offset TZ abbreviations", () => {
  it("applies PST (-08:00): 'tomorrow 9am PST' is 17:00Z", () => {
    const out = parseCapture("Call tomorrow 9am PST", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T17:00:00.000Z");
    expect(out.title).toBe("Call");
  });

  it("applies EDT (-04:00) and GMT (0)", () => {
    const edt = parseCapture("Call tomorrow 9am EDT", "UTC", NOW);
    expect(edt.dueAt).toBe("2026-11-05T13:00:00.000Z");
    expect(edt.title).toBe("Call");

    const gmt = parseCapture("Call tomorrow 9am GMT", "UTC", NOW);
    expect(gmt.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(gmt.title).toBe("Call");
  });

  it("applies the offset on the time-only roll: '9am EST' today is 14:00Z", () => {
    const out = parseCapture("Call 9am EST", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-04T14:00:00.000Z");
    expect(out.title).toBe("Call");
  });

  it("applies an abbreviation following a leading-zone time too", () => {
    const out = parseCapture("9am EST tomorrow buy milk", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T14:00:00.000Z");
    expect(out.title).toBe("buy milk");
  });

  it("does not consume unknown abbreviations: '9am XYZ' stays in the title at parse-tz time", () => {
    const out = parseCapture("Call tomorrow 9am XYZ", "UTC", NOW);
    expect(out.dueAt).toBe("2026-11-05T09:00:00.000Z");
    expect(out.title).toBe("Call XYZ");
  });
});

describe("parseCapture — boundary, seconds, noon/midnight fixes", () => {
  it("ignores date/time substrings inside words", () => {
    for (const text of [
      "Meeting in the afternoon",
      "Chat 9",
      "Buy onfriday",
      "Meeting x2026-12-25",
    ]) {
      const out = parseCapture(text, "UTC", NOW);
      expect(out.title).toBe(text);
      expect(out.dueAt).toBeNull();
      expect(out.dueDate).toBeNull();
    }
  });

  it("consumes 'at' with noon and midnight", () => {
    const noon = parseCapture("Call at noon", "UTC", NOW);
    expect(noon.title).toBe("Call");
    expect(noon.dueAt).toBe("2026-11-04T12:00:00.000Z");
    const midnight = parseCapture("Call at midnight", "UTC", NOW);
    expect(midnight.title).toBe("Call");
    expect(midnight.dueAt).toBe("2026-11-05T00:00:00.000Z");
    expect(midnight.allDay).toBe(false);
  });

  it("parses 'at noon' with TZ and word trailers", () => {
    const est = parseCapture("Call tomorrow at noon EST", "UTC", NOW);
    expect(est.title).toBe("Call");
    expect(est.dueAt).toBe("2026-11-05T17:00:00.000Z");
    const plain = parseCapture("Call tomorrow at noon meeting", "UTC", NOW);
    expect(plain.title).toBe("Call meeting");
    expect(plain.dueAt).toBe("2026-11-05T12:00:00.000Z");
  });

  it("keeps seconds for ISO datetimes without Z", () => {
    const out = parseCapture("Call 2026-12-31T05:00:30", "UTC", NOW);
    expect(out.dueAt).toBe("2026-12-31T05:00:30.000Z");
    const series = parseCapture(
      "every day until 2026-12-31T05:00:30",
      "UTC",
      NOW,
    );
    expect(series.rrule).toBe("RRULE:FREQ=DAILY;UNTIL=20261231T050030");
  });

  it("binds bare midnight to an adjacent date on either side", () => {
    for (const [text, expectedDate] of [
      ["Call midnight today", "2026-11-04"],
      ["Call midnight tomorrow", "2026-11-05"],
      ["midnight tomorrow", "2026-11-05"],
    ] as const) {
      const out = parseCapture(text, "UTC", NOW);
      expect(out.dueAt).toBeNull();
      expect(out.allDay).toBe(true);
      expect(out.dueDate).toBe(expectedDate);
    }
  });

describe("parseCapture — audit edge regressions", () => {
  it("suppresses recurrence when an explicit UNTIL is invalid", () => {
    const out = parseCapture("Take medicine every day until Feb 30", "UTC", NOW);
    expect(out.rrule).toBeNull();
    expect(out.dtstartLocal).toBeNull();
    expect(out.title).toBe("Take medicine every day until Feb 30");
  });

  it("rolls fixed-offset time-only tasks using the offset's local date", () => {
    const early = new Date("2026-11-04T01:00:00.000Z");
    const out = parseCapture("Call 9pm EST", "UTC", early);
    expect(out.dueAt).toBe("2026-11-04T02:00:00.000Z");
  });

  it("preserves years 0000-0099 for fixed-offset capture instants", () => {
    const out = parseCapture("Call 9am EST 0099-01-01", "UTC", NOW);
    expect(out.dueAt).toBe("0099-01-01T14:00:00.000Z");
  });
});
});
