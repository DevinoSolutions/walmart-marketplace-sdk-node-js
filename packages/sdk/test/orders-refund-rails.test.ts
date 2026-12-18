import { describe, expect, it } from "vitest";
import {
  WalmartIndeterminateWriteError,
  WalmartValidationError,
  type RefundOrderInput,
} from "../src/index.js";
import type { MockRoute, RecordedCall } from "../src/testing/index.js";
import {
  apiCalls,
  createHangingHarness,
  createHarness,
  errorRoute,
  jsonRoute,
  loadFixture,
} from "./helpers.js";

const refundResponse = loadFixture("order-delivered.json");
const orderAfterRefund = loadFixture("order-refunded.json");
const deliveredOrderFixture = loadFixture<{ order: Record<string, unknown> }>(
  "order-delivered.json",
);

const refundCalls = (calls: RecordedCall[]): RecordedCall[] =>
  apiCalls(calls).filter((c) => c.url.pathname.endsWith("/refund"));

function walmartError(code: string, description: string): unknown {
  return { error: [{ code, description, severity: "ERROR", category: "DATA" }] };
}

/** The delivered fixture re-labelled as another purchase order. */
function otherOrderFixture(id: string): unknown {
  const copy = structuredClone(deliveredOrderFixture);
  copy.order.purchaseOrderId = id;
  return copy;
}

async function readOrder(id = "PO-FIXTURE-1") {
  const body = id === "PO-FIXTURE-1" ? deliveredOrderFixture : otherOrderFixture(id);
  const { client } = createHarness([jsonRoute("GET", `/v3/orders/${id}`, body)]);
  return client.orders.get(id);
}

const productLine = (amount: number, tax?: number): RefundOrderInput => ({
  lines: [
    {
      lineNumber: "1",
      reason: "DamagedItem",
      charges: [
        { chargeType: "PRODUCT", amount, ...(tax === undefined ? {} : { tax: { amount: tax } }) },
      ],
    },
  ],
});

const input = productLine(100, 5);

describe("orders.refund is bound to the order the input was built for", () => {
  it("refuses an input built for order A when it is sent to order B, and sends nothing", async () => {
    const orderA = await readOrder("PO-FIXTURE-1");
    const built = createHarness().client.orders.buildFullRefund(orderA, "1", "DamagedItem");
    expect(built.purchaseOrderId).toBe("PO-FIXTURE-1");

    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    const error = await client.orders.refund("PO-FIXTURE-2", built).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalmartValidationError);
    expect((error as WalmartValidationError).message).toMatch(/built for order PO-FIXTURE-1/);
    expect(calls).toHaveLength(0);
  });

  it("sends a built input to its own order, with that id in path and body", async () => {
    const orderA = await readOrder("PO-FIXTURE-1");
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await client.orders.refund(
      "PO-FIXTURE-1",
      client.orders.buildFullRefund(orderA, "1", "DamagedItem"),
    );
    const [call] = refundCalls(calls);
    expect(call?.url.pathname).toBe("/v3/orders/PO-FIXTURE-1/refund");
    const body = call?.bodyJson as { orderRefund: { purchaseOrderId: string } };
    expect(body.orderRefund.purchaseOrderId).toBe("PO-FIXTURE-1");
  });

  it("lets a hand-built input without a purchaseOrderId through (no binding to check)", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await client.orders.refund("PO-FIXTURE-2", input);
    expect(refundCalls(calls)).toHaveLength(1);
  });

  it("refuses an explicit mismatch on a hand-built input", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await expect(
      client.orders.refund("PO-FIXTURE-2", { ...input, purchaseOrderId: "PO-FIXTURE-1" }),
    ).rejects.toBeInstanceOf(WalmartValidationError);
    expect(calls).toHaveLength(0);
  });

  it("refuses an order object that is not the one being refunded", async () => {
    const orderB = await readOrder("PO-FIXTURE-2");
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await expect(client.orders.refund("PO-FIXTURE-1", input, { order: orderB })).rejects.toThrow(
      /the order passed is PO-FIXTURE-2, not PO-FIXTURE-1/,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("orders.refund amount rails (nothing is sent when one trips)", () => {
  const subCent: Array<[string, RefundOrderInput]> = [
    ["1e-9 (rounds to 0 cents)", productLine(1e-9)],
    ["0.004", productLine(0.004)],
    ["a sub-cent tax", productLine(5, 0.004)],
    ["NaN", productLine(Number.NaN)],
    ["Infinity", productLine(Number.POSITIVE_INFINITY)],
    ["-Infinity", productLine(Number.NEGATIVE_INFINITY)],
    ["NaN tax", productLine(5, Number.NaN)],
    ["Infinity tax", productLine(5, Number.POSITIVE_INFINITY)],
  ];

  it.each(subCent)("rejects %s", async (_name, bad) => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await expect(client.orders.refund("PO-FIXTURE-1", bad)).rejects.toBeInstanceOf(
      WalmartValidationError,
    );
    expect(calls).toHaveLength(0);
  });

  it("accepts exactly one cent and never sends a zero amount", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    const result = await client.orders.refund("PO-FIXTURE-1", productLine(0.01));
    expect(result.requestedTotal).toBe(0.01);
    const body = JSON.stringify(refundCalls(calls)[0]?.bodyJson);
    expect(body).toContain('"amount":-0.01');
    expect(body).not.toMatch(/"amount":-?0[,}]/);
  });

  it("enforces maxAmount over amounts plus tax, and sends at the limit", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await expect(
      client.orders.refund("PO-FIXTURE-1", productLine(100, 5), { maxAmount: 104.99 }),
    ).rejects.toThrow(/totals 105 \(amounts plus tax\), above the maxAmount of 104\.99/);
    expect(calls).toHaveLength(0);

    await client.orders.refund("PO-FIXTURE-1", productLine(100, 5), { maxAmount: 105 });
    expect(refundCalls(calls)).toHaveLength(1);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.005])(
    "rejects an invalid maxAmount (%s)",
    async (maxAmount) => {
      const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
      await expect(
        client.orders.refund("PO-FIXTURE-1", input, { maxAmount }),
      ).rejects.toBeInstanceOf(WalmartValidationError);
      expect(calls).toHaveLength(0);
    },
  );

  it("with the order supplied, rejects a refund above the line's charged amount", async () => {
    const order = await readOrder();
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await expect(
      client.orders.refund("PO-FIXTURE-1", productLine(100.01), { order }),
    ).rejects.toThrow(/PRODUCT refund 100.01 exceeds the 100 charged/);
    await expect(
      client.orders.refund("PO-FIXTURE-1", productLine(100, 5.01), { order }),
    ).rejects.toThrow(/tax refund 5.01 exceeds the 5 tax charged/);
    expect(calls).toHaveLength(0);
  });

  it("with the order supplied, sums several charges of one type against the charged amount", async () => {
    const order = await readOrder();
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await expect(
      client.orders.refund(
        "PO-FIXTURE-1",
        {
          lines: [
            {
              lineNumber: "1",
              reason: "DamagedItem",
              charges: [
                { chargeType: "PRODUCT", amount: 60 },
                { chargeType: "PRODUCT", amount: 60 },
              ],
            },
          ],
        },
        { order },
      ),
    ).rejects.toThrow(/exceeds the 100 charged/);
    expect(calls).toHaveLength(0);
  });

  it("with the order supplied, counts refunds the line already carries", async () => {
    const { client: reader } = createHarness([
      jsonRoute("GET", "/v3/orders/PO-FIXTURE-1", orderAfterRefund),
    ]);
    const refunded = await reader.orders.get("PO-FIXTURE-1");
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    // The refunded fixture already holds a 100 + 5 refund, so one more cent is too much.
    await expect(
      client.orders.refund("PO-FIXTURE-1", productLine(0.01), { order: refunded }),
    ).rejects.toThrow(/already refunded/);
    expect(calls).toHaveLength(0);
  });

  it("with the order supplied, rejects an unknown line, a missing shipping charge and a currency mismatch", async () => {
    const order = await readOrder();
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await expect(
      client.orders.refund(
        "PO-FIXTURE-1",
        {
          lines: [
            {
              lineNumber: "9",
              reason: "DamagedItem",
              charges: [{ chargeType: "PRODUCT", amount: 1 }],
            },
          ],
        },
        { order },
      ),
    ).rejects.toThrow(/no line "9"/);
    await expect(
      client.orders.refund(
        "PO-FIXTURE-1",
        {
          lines: [
            {
              lineNumber: "1",
              reason: "DamagedItem",
              charges: [{ chargeType: "SHIPPING", amount: 1 }],
            },
          ],
        },
        { order },
      ),
    ).rejects.toThrow(/no SHIPPING charge/);
    await expect(
      client.orders.refund("PO-FIXTURE-1", { ...productLine(1), currency: "USD" }, { order }),
    ).rejects.toThrow(/charged in CAD, not USD/);
    expect(calls).toHaveLength(0);
  });

  it("with the order supplied, a refund within the charge is sent, and the rails never reach the wire", async () => {
    const order = await readOrder();
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    const result = await client.orders.refund("PO-FIXTURE-1", productLine(100, 5), {
      order,
      maxAmount: 105,
    });
    expect(result.requestedTotal).toBe(105);
    expect(refundCalls(calls)).toHaveLength(1);
    expect(JSON.stringify(refundCalls(calls)[0]?.bodyJson)).not.toContain("maxAmount");
  });
});

describe("no error thrown by orders.refund advertises retryable: true", () => {
  const advertisesRetry = (error: unknown): boolean =>
    (error as { retryable?: unknown }).retryable === true;

  it.each([400, 401, 403, 404, 408, 409, 422, 429, 500, 502, 503, 504, 520])(
    "HTTP %i",
    async (status) => {
      const { client, calls } = createHarness([
        errorRoute("POST", "/refund", status, walmartError("SOMETHING", "no")),
      ]);
      const error = await client.orders.refund("PO-FIXTURE-1", input).catch((e: unknown) => e);
      expect(refundCalls(calls)).toHaveLength(1);
      expect(error).toBeInstanceOf(Error);
      expect(advertisesRetry(error)).toBe(false);
    },
  );

  it("treats a 408 as an unknown outcome, like a 5xx", async () => {
    const { client } = createHarness([errorRoute("POST", "/refund", 408, "")]);
    const error = await client.orders.refund("PO-FIXTURE-1", input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
  });

  it("a network error", async () => {
    const dropped: MockRoute = {
      method: "POST",
      pathPattern: "/refund",
      reply: () => {
        throw new TypeError("fetch failed");
      },
    };
    const { client } = createHarness([dropped]);
    const error = await client.orders.refund("PO-FIXTURE-1", input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
    expect(advertisesRetry(error)).toBe(false);
  });

  it("a timeout", async () => {
    const { client } = createHangingHarness("/refund", { timeoutMs: 25 });
    const error = await client.orders.refund("PO-FIXTURE-1", input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
    expect(advertisesRetry(error)).toBe(false);
  });

  it("the read-back is still a plain read: orders.get keeps its retryable advice", async () => {
    const { client } = createHarness([errorRoute("GET", "/v3/orders/PO-FIXTURE-1", 503, "")]);
    const error = await client.orders.get("PO-FIXTURE-1").catch((e: unknown) => e);
    expect(advertisesRetry(error)).toBe(true);
  });
});

describe("concurrent orders.refund calls", () => {
  it("each call sends exactly once and shares no state", async () => {
    const hits: Record<string, number> = { "PO-A": 0, "PO-B": 0 };
    const route = (id: string, reply: () => { status: number; body: unknown }): MockRoute => ({
      method: "POST",
      pathPattern: `/v3/orders/${id}/refund`,
      reply: () => {
        hits[id] = (hits[id] ?? 0) + 1;
        return reply();
      },
    });
    const { client, calls } = createHarness([
      route("PO-A", () => ({ status: 200, body: refundResponse })),
      route("PO-B", () => ({ status: 503, body: walmartError("500.SYSTEM_ERROR", "boom") })),
    ]);

    const [a, b] = await Promise.allSettled([
      client.orders.refund("PO-A", productLine(10)),
      client.orders.refund("PO-B", productLine(20)),
    ]);

    expect(a.status).toBe("fulfilled");
    expect(b.status).toBe("rejected");
    expect((b as PromiseRejectedResult).reason).toBeInstanceOf(WalmartIndeterminateWriteError);
    expect(hits).toEqual({ "PO-A": 1, "PO-B": 1 });
    const sent = refundCalls(calls);
    expect(sent).toHaveLength(2);
    const byPath = new Map(sent.map((c) => [c.url.pathname, c]));
    expect(JSON.stringify(byPath.get("/v3/orders/PO-A/refund")?.bodyJson)).toContain(
      '"amount":-10',
    );
    expect(JSON.stringify(byPath.get("/v3/orders/PO-B/refund")?.bodyJson)).toContain(
      '"amount":-20',
    );
    // Each call carries its own correlation id.
    const ids = sent.map((c) => c.headers.get("WM_QOS.CORRELATION_ID"));
    expect(new Set(ids).size).toBe(2);
    // B's failure said nothing about A.
    const fulfilled = a as PromiseFulfilledResult<{ purchaseOrderId: string }>;
    expect(fulfilled.value.purchaseOrderId).toBe("PO-A");
  });

  it("two concurrent refunds of the SAME order are two sends: the SDK does not dedupe or merge", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await Promise.all([
      client.orders.refund("PO-FIXTURE-1", productLine(10)),
      client.orders.refund("PO-FIXTURE-1", productLine(10)),
    ]);
    expect(refundCalls(calls)).toHaveLength(2);
  });

  it("a failure in one concurrent refund does not make a sibling retry", async () => {
    const { client, calls } = createHarness([errorRoute("POST", "/refund", 503, "")]);
    const settled = await Promise.allSettled([
      client.orders.refund("PO-FIXTURE-1", productLine(10)),
      client.orders.refund("PO-FIXTURE-2", productLine(10)),
    ]);
    expect(settled.every((s) => s.status === "rejected")).toBe(true);
    expect(refundCalls(calls)).toHaveLength(2);
  });
});
