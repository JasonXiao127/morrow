/**
 * Multistatus response blocks, DAV error documents, and collection/principal
 * property XML helpers.
 */
import type { FastifyReply } from "fastify";
import { getDb } from "@morrow/db";
import { xmlEscape } from "./caldavXml.js";
import { syncTokenFor } from "./caldavSync.js";
import { resourceHref } from "./caldavCollections.js";
import { changeTokenFor } from "./caldavEtag.js";
import type {
  CalendarUser,
  CalDavCollection,
  CalTask,
} from "./caldavCore.js";

// ---------------------------------------------------------------------------
// DAV XML
// ---------------------------------------------------------------------------

export function responseBlock(href: string, props: string): string {
  return `<d:response><d:href>${xmlEscape(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

export function notFoundBlock(href: string): string {
  return `<d:response><d:href>${xmlEscape(href)}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
}

export function calendarDataBlock(href: string, etag: string, data: string): string {
  return `<d:response><d:href>${xmlEscape(href)}</d:href><d:propstat><d:prop><d:getetag>${xmlEscape(etag)}</d:getetag><cal:calendar-data>${xmlEscape(data)}</cal:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

export function multistatus(blocks: string[], syncToken?: string): string {
  const token = syncToken
    ? `<d:sync-token>${xmlEscape(syncToken)}</d:sync-token>`
    : "";
  return `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ical="http://apple.com/ns/ical/">${blocks.join("")}${token}</d:multistatus>`;
}

export function caldavError(
  reply: FastifyReply,
  status: number,
  precondition: string,
  detail?: string,
): FastifyReply {
  const body = `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><cal:${precondition}/>${
    detail ? `<d:responsedescription>${xmlEscape(detail)}</d:responsedescription>` : ""
  }</d:error>`;
  return reply
    .code(status)
    .header("content-type", "application/xml; charset=utf-8")
    .send(body);
}

/** DAV-namespace error (for example `valid-sync-token`). */
export function davError(
  reply: FastifyReply,
  status: number,
  precondition: string,
  detail?: string,
): FastifyReply {
  const body = `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:"><d:${precondition}/>${
    detail ? `<d:responsedescription>${xmlEscape(detail)}</d:responsedescription>` : ""
  }</d:error>`;
  return reply
    .code(status)
    .header("content-type", "application/xml; charset=utf-8")
    .send(body);
}

export function uidConflict(
  reply: FastifyReply,
  existingHref: string,
): FastifyReply {
  const body = `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><cal:no-uid-conflict><d:href>${xmlEscape(existingHref)}</d:href></cal:no-uid-conflict></d:error>`;
  return reply
    .code(409)
    .header("content-type", "application/xml; charset=utf-8")
    .header("location", existingHref)
    .send(body);
}

export function collectionProps(collection: CalDavCollection): string {
  const props = [
    `<d:displayname>${xmlEscape(collection.name)}</d:displayname>`,
    "<d:resourcetype><d:collection/><cal:calendar/></d:resourcetype>",
    '<cal:supported-calendar-component-set><cal:comp name="VTODO"/></cal:supported-calendar-component-set>',
    '<d:supported-report-set><d:supported-report><d:report><cal:calendar-query/></d:report></d:supported-report><d:supported-report><d:report><cal:calendar-multiget/></d:report></d:supported-report><d:supported-report><d:report><d:sync-collection/></d:report></d:supported-report></d:supported-report-set>',
    `<cs:getctag>${changeTokenFor(collection.viewerId, collection.journalKey)}</cs:getctag>`,
    `<d:sync-token>${xmlEscape(syncTokenFor(getDb(), collection.viewerId, collection.journalKey))}</d:sync-token>`,
    `<cal:calendar-description>${xmlEscape(collection.name)}</cal:calendar-description>`,
  ];
  if (collection.color) {
    props.push(
      `<ical:calendar-color>${xmlEscape(collection.color)}</ical:calendar-color>`,
    );
  }
  return props.join("");
}

export function principalProps(user: CalendarUser, displayName?: string): string {
  return [
    `<d:displayname>${xmlEscape(displayName ?? user.username)}</d:displayname>`,
    "<d:resourcetype><d:collection/><d:principal/></d:resourcetype>",
    "<d:current-user-principal><d:href>/caldav/principal/</d:href></d:current-user-principal>",
    '<cal:calendar-home-set><d:href>/caldav/calendars/</d:href></cal:calendar-home-set>',
    '<cal:calendar-user-address-set><d:href>mailto:morrow@localhost</d:href></cal:calendar-user-address-set>',
  ].join("");
}

export function resourceProps(etag: string): string {
  return `<d:getetag>${xmlEscape(etag)}</d:getetag><d:getcontenttype>text/calendar; component=VTODO</d:getcontenttype><d:resourcetype/>`;
}

export function collectionResourceBlock(
  task: CalTask,
  etag: string,
  collection: CalDavCollection,
): string {
  return responseBlock(resourceHref(collection, task), resourceProps(etag));
}
