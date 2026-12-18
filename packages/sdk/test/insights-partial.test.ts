import { describe, expect, it } from "vitest";
import {
  WalmartApiError,
  WalmartNetworkError,
  WalmartPartialResultError,
  type UnpublishedItem,
} from "../src/index.js";
import type { MockRoute } from "../src/testing/index.js";
import { apiCalls, createHarness } from "./helpers.js";

const PATH = "/v3/insights/items/unpublished/items";
const item = (sku: string) => ({ sku, unpublishReasons: "X" });
const params = { fromDate: "2026-09-01" } as const;

type Reply = { status: number; body: unknown } | "network";

/** Serves pages keyed by the `nextCursor` query value ("" = first page). */
function pages(table: Record<string, Reply>, seen: string[] = []): MockRoute {
  return {
    method: "GET",
    pathPattern: PATH,
    reply: (req) => {
      const cursor = req.url.searchParams.get("nextCursor") ?? "";
      seen.push(cursor);
      const reply = table[cursor];
      if (reply === "network") throw new TypeError("fetch failed");
      return reply ?? { status: 200, body: { payload: [] } };
    },
  };
}

const ok = (skus: string[], extra: Record<string, unknown> = {}): Reply => ({
  status: 200,
  body: { payload: skus.map(item), ...extra },
});

describe("insights.collectUnpublishedItems", () => {
  it("returns every item with truncated false when the walk completes", async () => {
    const { client } = createHarness([
      pages({
        "": ok(["A", "B"], { nextCursor: "c2", totalCount: 3 }),
        c2: ok(["C"], { totalCount: 3 }),
      }),
    ]);
    const result = await client.insights.collectUnpublishedItems(params);
    expect(result.items.map((i) => i.sku)).toEqual(["A", "B", "C"]);
    expect(result.totalCount).toBe(3);
    expect(result.truncated).toBe(false);
  });

  it("flags truncated when Walmart counts more than it returned and offers no cursor", async () => {
    const { client } = createHarness([pages({ "": ok(["A", "B"], { totalCount: 57 }) })]);
    const result = await client.insights.collectUnpublishedItems(params);
    expect(result.items).toHaveLength(2);
    expect(result.totalCount).toBe(57);
    expect(result.truncated).toBe(true);
  });

  it("flags truncated when the walk stops on a repeated cursor", async () => {
    const { client } = createHarness([
      pages({ "": ok(["A"], { nextCursor: "same" }), same: ok(["B"], { nextCursor: "same" }) }),
    ]);
    const result = await client.insights.collectUnpublishedItems(params);
    expect(result.items.map((i) => i.sku)).toEqual(["A", "B"]);
    expect(result.truncated).toBe(true);
  });

  it("flags truncated when an empty page still offers a cursor", async () => {
    const { client } = createHarness([
      pages({ "": ok(["A"], { nextCursor: "c2" }), c2: ok([], { nextCursor: "c3" }) }),
    ]);
    const result = await client.insights.collectUnpublishedItems(params);
    expect(result.items.map((i) => i.sku)).toEqual(["A"]);
    expect(result.truncated).toBe(true);
  });

  it("is not truncated merely because the walk started from a caller-supplied cursor", async () => {
    // totalCount covers the whole list; the pages before c5 were never asked for.
    const { client } = createHarness([
      pages({
        c5: ok(["E", "F"], { nextCursor: "c6", totalCount: 57 }),
        c6: ok(["G"], { totalCount: 57 }),
      }),
    ]);
    const result = await client.insights.collectUnpublishedItems({ ...params, nextCursor: "c5" });
    expect(result.items.map((i) => i.sku)).toEqual(["E", "F", "G"]);
    expect(result.totalCount).toBe(57);
    expect(result.truncated).toBe(false);
  });

  it("still flags truncated from a supplied cursor when paging ends on an unused cursor", async () => {
    const { client } = createHarness([
      pages({
        c5: ok(["E"], { nextCursor: "c6", totalCount: 57 }),
        c6: ok([], { nextCursor: "c7" }),
      }),
    ]);
    const result = await client.insights.collectUnpublishedItems({ ...params, nextCursor: "c5" });
    expect(result.items.map((i) => i.sku)).toEqual(["E"]);
    expect(result.truncated).toBe(true);
  });

  it("is not truncated for a single complete page with no count", async () => {
    const { client } = createHarness([pages({ "": ok(["A"]) })]);
    expect((await client.insights.collectUnpublishedItems(params)).truncated).toBe(false);
  });

  it("a mid-walk failure throws a partial error with the items so far and the cursor to resume", async () => {
    const seen: string[] = [];
    const { client } = createHarness([
      pages(
        {
          "": ok(["A", "B"], { nextCursor: "c2" }),
          c2: ok(["C"], { nextCursor: "c3" }),
          c3: { status: 503, body: { error: [{ code: "500.SYSTEM_ERROR", description: "boom" }] } },
        },
        seen,
      ),
    ]);
    const error = await client.insights.collectUnpublishedItems(params).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartPartialResultError);
    const partial = error as WalmartPartialResultError<UnpublishedItem>;
    expect(partial.items.map((i) => i.sku)).toEqual(["A", "B", "C"]);
    expect(partial.resumeCursor).toBe("c3");
    expect(partial.truncated).toBe(true);
    expect(partial.code).toBe("partial");
    expect(partial.cause).toBeInstanceOf(WalmartApiError);
    expect(partial.message).toMatch(/after 3 item\(s\)/);
    expect(seen).toEqual(["", "c2", "c3"]);
    expect(partial.toJSON()).toMatchObject({ itemCount: 3, resumeCursor: "c3" });
  });

  it("resuming from resumeCursor continues exactly where it stopped", async () => {
    const table: Record<string, Reply> = {
      "": ok(["A"], { nextCursor: "c2" }),
      c2: { status: 503, body: "" },
      c3: ok(["D"]),
    };
    const seen: string[] = [];
    const { client } = createHarness([pages(table, seen)]);
    const error = (await client.insights
      .collectUnpublishedItems(params)
      .catch((e: unknown) => e)) as WalmartPartialResultError<UnpublishedItem>;
    expect(error.resumeCursor).toBe("c2");

    table.c2 = ok(["B", "C"], { nextCursor: "c3" });
    const rest = await client.insights.collectUnpublishedItems({
      ...params,
      nextCursor: error.resumeCursor,
    });
    expect([...error.items, ...rest.items].map((i) => i.sku)).toEqual(["A", "B", "C", "D"]);
  });

  it("a network failure mid-walk is wrapped the same way", async () => {
    const { client } = createHarness([
      pages({ "": ok(["A"], { nextCursor: "c2" }), c2: "network" }),
    ]);
    const error = (await client.insights
      .collectUnpublishedItems(params)
      .catch((e: unknown) => e)) as WalmartPartialResultError<UnpublishedItem>;
    expect(error).toBeInstanceOf(WalmartPartialResultError);
    expect(error.cause).toBeInstanceOf(WalmartNetworkError);
    expect(error.resumeCursor).toBe("c2");
    expect(error.items.map((i) => i.sku)).toEqual(["A"]);
  });

  it("a failure on the very first page, with nothing gathered, is the plain error", async () => {
    const { client } = createHarness([pages({ "": { status: 503, body: "" } })]);
    const error = await client.insights.collectUnpublishedItems(params).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalmartApiError);
    expect(error).not.toBeInstanceOf(WalmartPartialResultError);
  });

  it("a failure on the first page of a resumed walk still carries the cursor", async () => {
    const { client } = createHarness([pages({ resume: { status: 503, body: "" } })]);
    const error = (await client.insights
      .collectUnpublishedItems({ ...params, nextCursor: "resume" })
      .catch((e: unknown) => e)) as WalmartPartialResultError<UnpublishedItem>;
    expect(error).toBeInstanceOf(WalmartPartialResultError);
    expect(error.resumeCursor).toBe("resume");
    expect(error.items).toEqual([]);
  });

  it("a bad parameter is a validation error, not a partial result", async () => {
    const { client, calls } = createHarness([pages({})]);
    await expect(
      client.insights.collectUnpublishedItems({ fromDate: "nope" }),
    ).rejects.toMatchObject({ code: "validation" });
    expect(apiCalls(calls)).toHaveLength(0);
  });
});

describe("insights.listAllUnpublishedItems failure", () => {
  it("yields what it had, then throws a partial error with the items and the resume cursor", async () => {
    const { client } = createHarness([
      pages({
        "": ok(["A", "B"], { nextCursor: "c2" }),
        c2: { status: 503, body: "" },
      }),
    ]);
    const got: string[] = [];
    let thrown: unknown;
    try {
      for await (const i of client.insights.listAllUnpublishedItems(params)) got.push(i.sku);
    } catch (err) {
      thrown = err;
    }
    expect(got).toEqual(["A", "B"]);
    expect(thrown).toBeInstanceOf(WalmartPartialResultError);
    const partial = thrown as WalmartPartialResultError<UnpublishedItem>;
    expect(partial.items.map((i) => i.sku)).toEqual(["A", "B"]);
    expect(partial.resumeCursor).toBe("c2");
  });
});
