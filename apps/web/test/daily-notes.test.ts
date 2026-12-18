import { afterEach, describe, expect, it, vi } from "vitest";
import {
  api,
  dailyNotesApi,
  normalizeDailyNote,
  normalizeList,
} from "@/api";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("list contextual fields", () => {
  it("normalizes pinned order, header note, and collapse state", () => {
    expect(
      normalizeList({
        id: "list-1",
        name: "Trip",
        pinned_order: 2,
        header_note: "Ferry at 8",
        header_note_collapsed: 1,
      }),
    ).toMatchObject({
      pinnedOrder: 2,
      headerNote: "Ferry at 8",
      headerNoteCollapsed: true,
    });

    expect(
      normalizeList({
        id: "list-2",
        headerNote: null,
        headerNoteCollapsed: 0,
      }),
    ).toMatchObject({
      pinnedOrder: null,
      headerNote: null,
      headerNoteCollapsed: false,
    });
  });

  it("hydrates daily notes from bootstrap", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          user: { id: "u1" },
          lists: [],
          tasks: [],
          dailyNotes: [
            {
              date: "2026-12-06",
              content: "Morning pages",
              rev: 2,
              updatedAt: "2026-12-06T08:00:00.000Z",
            },
          ],
        }),
      ),
    );

    const result = await api.bootstrap();

    expect(result.dailyNotes).toEqual([
      {
        date: "2026-12-06",
        content: "Morning pages",
        rev: 2,
        updatedAt: "2026-12-06T08:00:00.000Z",
      },
    ]);
  });
});

describe("dailyNotesApi", () => {
  it("normalizes snake_case rows and forwards filters", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        notes: [
          {
            date: "2026-12-06",
            content: "Plan",
            rev: 1,
            updated_at: "2026-12-06T07:00:00.000Z",
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const notes = await dailyNotesApi.list({
      from: "2026-12-01",
      to: "2026-12-07",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/daily-notes?from=2026-12-01&to=2026-12-07",
      expect.objectContaining({ credentials: "same-origin" }),
    );
    expect(notes).toEqual([
      expect.objectContaining({
        date: "2026-12-06",
        content: "Plan",
        rev: 1,
        updatedAt: "2026-12-06T07:00:00.000Z",
      }),
    ]);
  });

  it("reads and saves one date with a JSON body", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          date: "2026-12-06",
          content: "",
          rev: 0,
          updatedAt: null,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          date: "2026-12-06",
          content: "Updated",
          rev: 3,
          updatedAt: "2026-12-06T09:00:00.000Z",
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    expect((await dailyNotesApi.get("2026-12-06")).rev).toBe(0);
    const saved = await dailyNotesApi.save("2026-12-06", "Updated");

    expect(saved.rev).toBe(3);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/daily-notes/2026-12-06",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ content: "Updated" }),
      }),
    );
  });

  it("sends If-Match when a revision is supplied without changing the body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        date: "2026-12-06",
        content: "Cas",
        rev: 4,
        updatedAt: null,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const saved = await dailyNotesApi.save(
      "2026-12-06",
      "Cas",
      undefined,
      3,
    );

    expect(saved.rev).toBe(4);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/daily-notes/2026-12-06",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ content: "Cas" }),
        headers: expect.objectContaining({ "If-Match": '"rev-3"' }),
      }),
    );
  });

  it("normalizes a bare date as an empty note", () => {
    expect(normalizeDailyNote({ date: "2026-12-06" })).toEqual({
      date: "2026-12-06",
      content: "",
      rev: 0,
      updatedAt: null,
    });
  });
});
