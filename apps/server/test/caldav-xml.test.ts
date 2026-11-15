import { describe, expect, it } from "vitest";
import {
  componentFilters,
  extractHrefs,
  reportKind,
  syncTokenFromBody,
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
