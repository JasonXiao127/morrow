import { describe, expect, it } from "vitest";
import {
  componentFilters,
  extractHrefs,
  isWellFormedXml,
  reportKind,
  syncTokenFromBody,
  timeRangeFromBody,
  unsupportedFilterPrecondition,
  xmlEmptyProperty,
  xmlTextProperty,
} from "../src/caldavXml.js";
import { normalizeCalDavRrule } from "../src/caldav.js";

describe("CalDAV XML scanner", () => {
  it("ignores XML comments and decodes CDATA text", () => {
    const body = `<?xml version="1.0"?>
      <!-- <d:displayname>Commented out</d:displayname> -->
      <d:propfind xmlns:d="DAV:">
        <d:prop>
          <d:displayname><![CDATA[Work & Home]]></d:displayname>
          <d:resourcetype/>
        </d:prop>
      </d:propfind>`;
    expect(xmlTextProperty(body, "displayname")).toBe("Work & Home");
    expect(xmlEmptyProperty(body, "resourcetype")).toBe(true);
    expect(xmlTextProperty(body, "resourcetype")).toBe("");
  });

  it("extracts hrefs without leaking commented resources", () => {
    const body = `
      <!-- <d:href>/caldav/calendars/inbox/hidden.ics</d:href> -->
      <d:calendar-multiget xmlns:d="DAV:">
        <d:href>/caldav/calendars/inbox/a.ics</d:href>
        <d:href><![CDATA[/caldav/calendars/inbox/b.ics]]></d:href>
      </d:calendar-multiget>`;
    expect(extractHrefs(body)).toEqual([
      "/caldav/calendars/inbox/a.ics",
      "/caldav/calendars/inbox/b.ics",
    ]);
    expect(reportKind(body)).toEqual({
      multiget: true,
      query: false,
      sync: false,
    });
  });

  it("extracts hrefs from a large multiget body in linear time", () => {
    const count = 3000;
    const body = `<d:calendar-multiget xmlns:d="DAV:">${'<d:href>/caldav/calendars/inbox/x.ics</d:href>'.repeat(count)}</d:calendar-multiget>`;
    const hrefs = extractHrefs(body);
    expect(hrefs).toHaveLength(count);
    expect(hrefs[0]).toBe("/caldav/calendars/inbox/x.ics");
    expect(hrefs[count - 1]).toBe("/caldav/calendars/inbox/x.ics");
  });

  it("reads component filters and sync tokens from namespaced tags", () => {
    const body = `<d:sync-collection xmlns:d="DAV:">
      <d:sync-token>http://example.test/token/7</d:sync-token>
      <d:prop><d:getetag/></d:prop>
    </d:sync-collection>`;
    expect(syncTokenFromBody(body)).toBe("http://example.test/token/7");
    expect(reportKind(body).sync).toBe(true);
    expect(
      componentFilters(
        '<cal:filter><cal:comp-filter name="VCALENDAR"><cal:comp-filter name="vtodo"/></cal:comp-filter></cal:filter>',
      ),
    ).toEqual(["VCALENDAR", "VTODO"]);
  });
});


describe("CalDAV XML well-formedness and time-range", () => {
  it("accepts balanced single-root documents and rejects malformed ones", () => {
    expect(
      isWellFormedXml(
        '<?xml version="1.0"?><cal:calendar-query xmlns:cal="urn:x"><cal:filter/></cal:calendar-query>',
      ),
    ).toBe(true);
    expect(isWellFormedXml("<d:mkcalendar><d:set>")).toBe(false);
    expect(isWellFormedXml("<a></b>")).toBe(false);
    expect(isWellFormedXml("<a/><b/>")).toBe(false);
    expect(isWellFormedXml("not xml at all")).toBe(false);
    expect(isWellFormedXml("")).toBe(false);
    expect(isWellFormedXml("<a>text")).toBe(false);
  });

  it("parses time-range bounds with open ends, and no longer flags it unsupported", () => {
    const body =
      '<cal:filter><cal:comp-filter name="VTODO"><cal:time-range start="20260110T093000Z"/></cal:comp-filter></cal:filter>';
    expect(timeRangeFromBody(body)).toEqual({
      startMs: Date.UTC(2026, 0, 10, 9, 30, 0),
      endMs: null,
    });
    expect(unsupportedFilterPrecondition(body)).toBeNull();
    expect(timeRangeFromBody("<cal:filter/>")).toBeNull();
    expect(
      timeRangeFromBody('<cal:time-range start="20260115" end="20260116T000000Z"/>'),
    ).toEqual({
      startMs: Date.UTC(2026, 0, 15),
      endMs: Date.UTC(2026, 0, 16),
    });
    // prop-filter stays unsupported.
    expect(
      unsupportedFilterPrecondition(
        '<cal:prop-filter name="SUMMARY"><cal:text-match>x</cal:text-match></cal:prop-filter>',
      ),
    ).toBe("supported-filter");
  });
});

describe("CalDAV RRULE normalization", () => {
  it("moves COUNT and UNTIL into first-class columns", () => {
    expect(
      normalizeCalDavRrule("RRULE:FREQ=DAILY;COUNT=5;UNTIL=20261101T090000Z"),
    ).toEqual({
      rrule: "FREQ=DAILY",
      count: 5,
      untilUtc: "2026-11-01T09:00:00.000Z",
      untilDate: null,
    });
    expect(normalizeCalDavRrule("FREQ=WEEKLY;UNTIL=20261231")).toEqual({
      rrule: "FREQ=WEEKLY",
      count: null,
      untilUtc: null,
      untilDate: "2026-12-31",
    });
  });
});
