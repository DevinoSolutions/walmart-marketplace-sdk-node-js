import { describe, expect, it } from "vitest";
import { WalmartApiError, WalmartValidationError } from "../src/index.js";
import type { MockRoute } from "../src/testing/index.js";
import {
  apiCalls,
  createHarness,
  errorRoute,
  jsonRoute,
  loadFixture,
  TEST_ACCESS_TOKEN,
} from "./helpers.js";

const UNPUBLISHED_PATH = "/v3/insights/items/unpublished/items";
const fixture = loadFixture<{ payload: Array<Record<string, unknown>> }>("unpublished-items.json");

describe("insights.listUnpublishedItems", () => {
  it("GETs the Global insights path (not /v3/ca/) with the documented query and headers", async () => {
    const { client, calls } = createHarness([jsonRoute("GET", UNPUBLISHED_PATH, fixture)]);
    await client.insights.listUnpublishedItems({
      fromDate: "2026-09-01",
      toDate: "2026-12-05",
      limit: 200,
    });

    const [call] = apiCalls(calls);
    expect(apiCalls(calls)).toHaveLength(1);
    expect(call?.method).toBe("GET");
    expect(call?.url.pathname).toBe(UNPUBLISHED_PATH);
    expect(call?.url.searchParams.get("fromDate")).toBe("2026-09-01");
    expect(call?.url.searchParams.get("toDate")).toBe("2026-12-05");
    expect(call?.url.searchParams.get("limit")).toBe("200");
    expect(call?.headers.get("WM_MARKET")).toBe("ca");
    expect(call?.headers.get("WM_GLOBAL_VERSION")).toBe("3.1");
    expect(call?.headers.get("WM_SEC.ACCESS_TOKEN")).toBe(TEST_ACCESS_TOKEN);
    expect(call?.bodyText).toBeUndefined();
  });

  it("sends only the filters that were set", async () => {
    const { client, calls } = createHarness([jsonRoute("GET", UNPUBLISHED_PATH, fixture)]);
    await client.insights.listUnpublishedItems({ fromDate: "2026-09-01" });
    const withoutFilters = apiCalls(calls)[0]?.url.searchParams;
    expect([...(withoutFilters?.keys() ?? [])]).toEqual(["fromDate"]);

    await client.insights.listUnpublishedItems({
      fromDate: "2026-09-01",
      unpublishedReasonCode: "REASONABLE_PRICE_NOT_SATISFIED",
      offerLifecycleStatus: "ACTIVE",
      marketTrending: false,
      itemsWithInventory: true,
    });
    const filtered = apiCalls(calls)[1]?.url.searchParams;
    expect(filtered?.get("unpublishedReasonCode")).toBe("REASONABLE_PRICE_NOT_SATISFIED");
    expect(filtered?.get("offerLifecycleStatus")).toBe("ACTIVE");
    expect(filtered?.get("marketTrending")).toBe("false");
    expect(filtered?.get("itemsWithInventory")).toBe("true");
  });

  it("maps the live payload: quoted numbers become numbers, the reason becomes a list", async () => {
    const { client } = createHarness([jsonRoute("GET", UNPUBLISHED_PATH, fixture)]);
    const page = await client.insights.listUnpublishedItems({ fromDate: "2026-09-01" });

    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toMatchObject({
      sku: "SKU-FIXTURE-1",
      itemId: "1000000001",
      gtin: "00000000000001",
      upc: "000000000001",
      price: { amount: 590.99, currency: "CAD" },
      customerRating: 4.9,
      pageViews: 43,
      lifecycleStatus: "ACTIVE",
      unpublishedDate: "2026-11-28",
      reasons: ["REASONABLE_PRICE_NOT_SATISFIED"],
    });
    expect(page.items[0]?.raw).toEqual(fixture.payload[0]);
    expect(page.totalCount).toBeUndefined();
    expect(page.nextCursor).toBeUndefined();
    expect(page.truncated).toBe(false);
  });

  it("splits a comma-separated reason string and also reads the reference page's field name", async () => {
    const { client } = createHarness([
      jsonRoute("GET", UNPUBLISHED_PATH, {
        items: [
          { sku: "A", unpublishReasons: "REASONABLE_PRICE_NOT_SATISFIED, MISSING_IMAGE" },
          { sku: "B", unpublishedReasonCode: "INVALID_ITEM_ID" },
          { sku: "C" },
          { notASku: true },
        ],
      }),
    ]);
    const page = await client.insights.listUnpublishedItems({ fromDate: "2026-09-01" });
    expect(page.items.map((i) => [i.sku, i.reasons])).toEqual([
      ["A", ["REASONABLE_PRICE_NOT_SATISFIED", "MISSING_IMAGE"]],
      ["B", ["INVALID_ITEM_ID"]],
      ["C", []],
    ]);
  });

  it("returns an empty page for an empty payload", async () => {
    const { client } = createHarness([jsonRoute("GET", UNPUBLISHED_PATH, { payload: [] })]);
    const page = await client.insights.listUnpublishedItems({ fromDate: "2026-09-01" });
    expect(page).toEqual({
      items: [],
      totalCount: undefined,
      nextCursor: undefined,
      truncated: false,
    });
  });

  it("flags a truncated page: Walmart counts more items than it returned and gave no cursor", async () => {
    const { client } = createHarness([
      jsonRoute("GET", UNPUBLISHED_PATH, { payload: fixture.payload, totalCount: "57" }),
    ]);
    const page = await client.insights.listUnpublishedItems({ fromDate: "2026-09-01", limit: 2 });
    expect(page.totalCount).toBe(57);
    expect(page.truncated).toBe(true);
  });

  it("is not truncated when the page holds every counted item", async () => {
    const { client } = createHarness([
      jsonRoute("GET", UNPUBLISHED_PATH, { payload: fixture.payload, totalCount: 2 }),
    ]);
    const page = await client.insights.listUnpublishedItems({ fromDate: "2026-09-01" });
    expect(page.truncated).toBe(false);
  });

  it.each([
    ["a missing fromDate (Walmart answers 400)", {} as never],
    ["a malformed fromDate", { fromDate: "12/05/2026" }],
    ["a malformed toDate", { fromDate: "2026-09-01", toDate: "2026-9-1" }],
    ["a zero limit", { fromDate: "2026-09-01", limit: 0 }],
    ["a fractional limit", { fromDate: "2026-09-01", limit: 1.5 }],
    [
      "an unknown lifecycle status",
      { fromDate: "2026-09-01", offerLifecycleStatus: "GONE" as never },
    ],
  ])("rejects %s before sending", async (_name, params) => {
    const { client, calls } = createHarness([jsonRoute("GET", UNPUBLISHED_PATH, fixture)]);
    await expect(client.insights.listUnpublishedItems(params)).rejects.toBeInstanceOf(
      WalmartValidationError,
    );
    expect(calls).toHaveLength(0);
  });

  it("maps Walmart's 400 to WalmartApiError", async () => {
    const { client } = createHarness([
      errorRoute("GET", UNPUBLISHED_PATH, 400, {
        error: [
          { code: "INVALID_REQUEST.GMP_INSIGHTS_API", description: "bad range", severity: "ERROR" },
        ],
      }),
    ]);
    await expect(
      client.insights.listUnpublishedItems({ fromDate: "2026-09-01" }),
    ).rejects.toMatchObject({
      status: 400,
      upstreamCode: "INVALID_REQUEST.GMP_INSIGHTS_API",
      retryable: false,
    });
  });

  it("is a read: it is never sent as anything but GET and a 5xx stays an ordinary retryable error", async () => {
    const { client, calls } = createHarness([errorRoute("GET", UNPUBLISHED_PATH, 503, "")]);
    const error = await client.insights
      .listUnpublishedItems({ fromDate: "2026-09-01" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalmartApiError);
    expect(error).toMatchObject({ status: 503, retryable: true });
    expect(apiCalls(calls).every((c) => c.method === "GET")).toBe(true);
  });
});

describe("insights.listAllUnpublishedItems pagination", () => {
  function pagedRoute(pages: Record<string, unknown>, seenCursors: string[]): MockRoute {
    return {
      method: "GET",
      pathPattern: UNPUBLISHED_PATH,
      reply: (req) => {
        const cursor = req.url.searchParams.get("nextCursor") ?? "";
        seenCursors.push(cursor);
        return { status: 200, body: pages[cursor] ?? { payload: [] } };
      },
    };
  }
  const item = (sku: string) => ({ sku, unpublishReasons: "X" });

  it("follows nextCursor across pages, passing it back untouched", async () => {
    const cursors: string[] = [];
    const { client, calls } = createHarness([
      pagedRoute(
        {
          "": { payload: [item("A"), item("B")], nextCursor: "c2", totalCount: 5 },
          c2: { payload: [item("C"), item("D")], nextCursor: "c3", totalCount: 5 },
          c3: { payload: [item("E")], totalCount: 5 },
        },
        cursors,
      ),
    ]);
    const skus: string[] = [];
    for await (const i of client.insights.listAllUnpublishedItems({
      fromDate: "2026-09-01",
      limit: 2,
    })) {
      skus.push(i.sku);
    }

    expect(skus).toEqual(["A", "B", "C", "D", "E"]);
    expect(cursors).toEqual(["", "c2", "c3"]);
    expect(apiCalls(calls)).toHaveLength(3);
    // Every page keeps the original filters.
    for (const call of apiCalls(calls)) {
      expect(call.url.searchParams.get("fromDate")).toBe("2026-09-01");
      expect(call.url.searchParams.get("limit")).toBe("2");
    }
  });

  it("passes a ready-made query-string cursor back verbatim", async () => {
    const { client, calls } = createHarness([
      {
        method: "GET",
        pathPattern: UNPUBLISHED_PATH,
        reply: (req) =>
          req.url.searchParams.get("offset") === "2"
            ? { status: 200, body: { payload: [item("C")] } }
            : {
                status: 200,
                body: { payload: [item("A"), item("B")], nextCursor: "?limit=2&offset=2" },
              },
      },
    ]);
    const skus: string[] = [];
    for await (const i of client.insights.listAllUnpublishedItems({ fromDate: "2026-09-01" }))
      skus.push(i.sku);

    expect(skus).toEqual(["A", "B", "C"]);
    expect(apiCalls(calls)[1]?.url.searchParams.get("offset")).toBe("2");
    expect(apiCalls(calls)[1]?.url.searchParams.get("limit")).toBe("2");
  });

  it("stops after one page when Walmart sends no cursor", async () => {
    const cursors: string[] = [];
    const { client } = createHarness([pagedRoute({ "": { payload: [item("A")] } }, cursors)]);
    const skus: string[] = [];
    for await (const i of client.insights.listAllUnpublishedItems({ fromDate: "2026-09-01" }))
      skus.push(i.sku);
    expect(skus).toEqual(["A"]);
    expect(cursors).toEqual([""]);
  });

  it("stops on a repeated cursor instead of looping forever", async () => {
    const cursors: string[] = [];
    const { client } = createHarness([
      pagedRoute(
        {
          "": { payload: [item("A")], nextCursor: "same" },
          same: { payload: [item("B")], nextCursor: "same" },
        },
        cursors,
      ),
    ]);
    const skus: string[] = [];
    for await (const i of client.insights.listAllUnpublishedItems({ fromDate: "2026-09-01" }))
      skus.push(i.sku);
    expect(skus).toEqual(["A", "B"]);
    expect(cursors).toEqual(["", "same"]);
  });

  it("stops on an empty page even if a cursor is present", async () => {
    const cursors: string[] = [];
    const { client } = createHarness([
      pagedRoute(
        { "": { payload: [item("A")], nextCursor: "c2" }, c2: { payload: [], nextCursor: "c3" } },
        cursors,
      ),
    ]);
    const skus: string[] = [];
    for await (const i of client.insights.listAllUnpublishedItems({ fromDate: "2026-09-01" }))
      skus.push(i.sku);
    expect(skus).toEqual(["A"]);
    expect(cursors).toEqual(["", "c2"]);
  });

  it("starts from a cursor the caller supplies", async () => {
    const cursors: string[] = [];
    const { client } = createHarness([pagedRoute({ resume: { payload: [item("Z")] } }, cursors)]);
    const skus: string[] = [];
    for await (const i of client.insights.listAllUnpublishedItems({
      fromDate: "2026-09-01",
      nextCursor: "resume",
    })) {
      skus.push(i.sku);
    }
    expect(skus).toEqual(["Z"]);
    expect(cursors).toEqual(["resume"]);
  });
});
