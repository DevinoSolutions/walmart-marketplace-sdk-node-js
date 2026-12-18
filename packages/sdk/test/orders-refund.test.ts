import { describe, expect, it } from "vitest";
import {
  REFUND_REASONS,
  WalmartApiError,
  WalmartAuthError,
  WalmartIndeterminateWriteError,
  WalmartNetworkError,
  WalmartValidationError,
  type RefundOrderInput,
} from "../src/index.js";
import {
  apiCalls,
  createHangingHarness,
  createHarness,
  errorRoute,
  jsonRoute,
  loadFixture,
  TEST_ACCESS_TOKEN,
  tokenRoute,
} from "./helpers.js";
import type { MockRoute, RecordedCall } from "../src/testing/index.js";

const REFUND_PATH = "/v3/orders/PO-FIXTURE-1/refund";

/**
 * The 2026-12-03 live refund answered 200 with the order exactly as before (`refund: null` on
 * every line), so the "delivered" fixture doubles as the POST response.
 */
const refundResponse = loadFixture("order-delivered.json");
const orderAfterRefund = loadFixture("order-refunded.json");

const input: RefundOrderInput = {
  lines: [
    {
      lineNumber: "1",
      reason: "ItemNotReceivedByCustomer",
      comments: "Buyer reported an empty package; full refund issued.",
      charges: [{ chargeType: "PRODUCT", amount: 100, tax: { amount: 5 } }],
    },
  ],
};

const refundCalls = (calls: RecordedCall[]): RecordedCall[] =>
  apiCalls(calls).filter((c) => c.url.pathname.endsWith("/refund"));

function walmartError(code: string, description: string): unknown {
  return { error: [{ code, description, severity: "ERROR", category: "DATA" }] };
}

describe("orders.refund wire format", () => {
  it("POSTs the live-proven orderRefund body with NEGATIVE amounts", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await client.orders.refund("PO-FIXTURE-1", input);

    const [call] = refundCalls(calls);
    expect(refundCalls(calls)).toHaveLength(1);
    expect(call?.method).toBe("POST");
    expect(call?.url.pathname).toBe(REFUND_PATH);
    expect(call?.url.search).toBe("");
    expect(call?.bodyJson).toEqual({
      orderRefund: {
        purchaseOrderId: "PO-FIXTURE-1",
        orderLines: {
          orderLine: [
            {
              lineNumber: "1",
              isFullRefund: false,
              refunds: {
                refund: [
                  {
                    refundComments: "Buyer reported an empty package; full refund issued.",
                    refundCharges: {
                      refundCharge: [
                        {
                          refundReason: "ItemNotReceivedByCustomer",
                          charge: {
                            chargeType: "PRODUCT",
                            chargeName: "ItemPrice",
                            chargeAmount: { currency: "CAD", amount: -100 },
                            tax: {
                              taxName: "TAX",
                              taxAmount: { currency: "CAD", amount: -5 },
                            },
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    });
  });

  it("sends the Global API headers for Canada", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await client.orders.refund("PO-FIXTURE-1", input);

    const headers = refundCalls(calls)[0]?.headers;
    expect(headers?.get("WM_MARKET")).toBe("ca");
    expect(headers?.get("WM_GLOBAL_VERSION")).toBe("3.1");
    expect(headers?.get("WM_SEC.ACCESS_TOKEN")).toBe(TEST_ACCESS_TOKEN);
    expect(headers?.get("WM_SVC.NAME")).toBe("devino-walmart-sdk");
    expect(headers?.get("WM_QOS.CORRELATION_ID")).toMatch(/^[0-9a-f-]{36}$/i);
    expect(headers?.get("Content-Type")).toBe("application/json");
    expect(headers?.get("Accept")).toBe("application/json");
  });

  it("never targets the legacy /v3/ca/ path", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await client.orders.refund("PO-FIXTURE-1", input);
    expect(refundCalls(calls)[0]?.url.pathname).not.toContain("/v3/ca/");
  });

  it("refunds an item and its shipping in one call, omits a zero tax, and defaults the names", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    const result = await client.orders.refund("PO-FIXTURE-1", {
      lines: [
        {
          lineNumber: "1",
          reason: "DamagedItem",
          charges: [
            { chargeType: "PRODUCT", amount: 99.99, tax: { amount: 13, taxName: "HST" } },
            { chargeType: "SHIPPING", amount: 8.5, tax: { amount: 0 } },
          ],
        },
      ],
    });

    const body = refundCalls(calls)[0]?.bodyJson as {
      orderRefund: {
        orderLines: { orderLine: Array<{ refunds: { refund: Array<Record<string, unknown>> } }> };
      };
    };
    const refund = body.orderRefund.orderLines.orderLine[0]?.refunds.refund[0];
    expect(refund).not.toHaveProperty("refundComments");
    expect(refund).toEqual({
      refundCharges: {
        refundCharge: [
          {
            refundReason: "DamagedItem",
            charge: {
              chargeType: "PRODUCT",
              chargeName: "ItemPrice",
              chargeAmount: { currency: "CAD", amount: -99.99 },
              tax: { taxName: "HST", taxAmount: { currency: "CAD", amount: -13 } },
            },
          },
          {
            refundReason: "DamagedItem",
            charge: {
              chargeType: "SHIPPING",
              chargeName: "Shipping",
              chargeAmount: { currency: "CAD", amount: -8.5 },
            },
          },
        ],
      },
    });
    // 99.99 + 13 + 8.50, summed in cents so float error cannot creep in.
    expect(result.requestedTotal).toBe(121.49);
    expect(result.currency).toBe("CAD");
  });

  it("refunds several lines, each with its own reason", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await client.orders.refund("PO-FIXTURE-1", {
      lines: [
        {
          lineNumber: "1",
          reason: "DamagedItem",
          charges: [{ chargeType: "PRODUCT", amount: 10 }],
        },
        {
          lineNumber: "2",
          reason: "BillingError",
          charges: [{ chargeType: "PRODUCT", amount: 20 }],
        },
      ],
    });
    const body = refundCalls(calls)[0]?.bodyJson as {
      orderRefund: { orderLines: { orderLine: Array<{ lineNumber: string }> } };
    };
    expect(body.orderRefund.orderLines.orderLine.map((l) => l.lineNumber)).toEqual(["1", "2"]);
  });

  it("honours an explicit currency", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await client.orders.refund("PO-FIXTURE-1", {
      currency: "USD",
      lines: [
        {
          lineNumber: "1",
          reason: "BillingError",
          charges: [{ chargeType: "PRODUCT", amount: 1 }],
        },
      ],
    });
    expect(JSON.stringify(refundCalls(calls)[0]?.bodyJson)).toContain('"currency":"USD"');
  });

  it("URL-encodes the purchase order id", async () => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await client.orders.refund("PO/1 2", input);
    expect(refundCalls(calls)[0]?.url.pathname).toBe("/v3/orders/PO%2F1%202/refund");
  });
});

describe("orders.refund result", () => {
  it("reports acceptance but not proof: the POST echo still shows refund: null", async () => {
    const { client } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    const result = await client.orders.refund("PO-FIXTURE-1", input);

    expect(result.status).toBe(200);
    expect(result.purchaseOrderId).toBe("PO-FIXTURE-1");
    expect(result.order?.purchaseOrderId).toBe("PO-FIXTURE-1");
    expect(result.order?.orderLines[0]?.refunds).toEqual([]);
    expect(result.refundedLines).toEqual([]);
    expect(result.requestedTotal).toBe(105);
    expect(result.correlationId).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("surfaces refund charges when the echo already carries them", async () => {
    const { client } = createHarness([jsonRoute("POST", "/refund", orderAfterRefund)]);
    const result = await client.orders.refund("PO-FIXTURE-1", input);
    expect(result.refundedLines).toEqual([
      {
        lineNumber: "1",
        refunds: [
          {
            reason: undefined,
            chargeType: "PRODUCT",
            chargeName: undefined,
            currency: "CAD",
            amount: -100,
            taxName: "GST",
            taxAmount: -5,
          },
        ],
      },
    ]);
  });

  it("reads the refund back from orders.get (the way a refund is verified)", async () => {
    const { client } = createHarness([
      jsonRoute("GET", "/v3/orders/PO-FIXTURE-1", orderAfterRefund),
    ]);
    const order = await client.orders.get("PO-FIXTURE-1");
    expect(order.orderLines[0]?.refunds).toHaveLength(1);
    expect(order.orderLines[0]?.refunds[0]).toMatchObject({ amount: -100, taxAmount: -5 });
  });

  it("still succeeds when a 2xx body is empty: the refund happened, so do not invite a retry", async () => {
    const { client } = createHarness([
      { method: "POST", pathPattern: "/refund", reply: () => ({ status: 200 }) },
    ]);
    const result = await client.orders.refund("PO-FIXTURE-1", input);
    expect(result.status).toBe(200);
    expect(result.order).toBeUndefined();
    expect(result.requestedTotal).toBe(105);
  });
});

describe("orders.refund input validation (nothing is sent)", () => {
  const cases: Array<[string, unknown]> = [
    ["no lines", { lines: [] }],
    ["no charges", { lines: [{ lineNumber: "1", reason: "DamagedItem", charges: [] }] }],
    [
      "a zero amount",
      {
        lines: [
          {
            lineNumber: "1",
            reason: "DamagedItem",
            charges: [{ chargeType: "PRODUCT", amount: 0 }],
          },
        ],
      },
    ],
    [
      "a negative amount (the SDK negates; callers pass positives)",
      {
        lines: [
          {
            lineNumber: "1",
            reason: "DamagedItem",
            charges: [{ chargeType: "PRODUCT", amount: -5 }],
          },
        ],
      },
    ],
    [
      "three decimals",
      {
        lines: [
          {
            lineNumber: "1",
            reason: "DamagedItem",
            charges: [{ chargeType: "PRODUCT", amount: 1.005 }],
          },
        ],
      },
    ],
    [
      "a negative tax",
      {
        lines: [
          {
            lineNumber: "1",
            reason: "DamagedItem",
            charges: [{ chargeType: "PRODUCT", amount: 5, tax: { amount: -1 } }],
          },
        ],
      },
    ],
    [
      "an unknown reason",
      {
        lines: [
          {
            lineNumber: "1",
            reason: "Goodwill",
            charges: [{ chargeType: "PRODUCT", amount: 5 }],
          },
        ],
      },
    ],
    [
      "an unknown charge type",
      {
        lines: [
          { lineNumber: "1", reason: "DamagedItem", charges: [{ chargeType: "TAX", amount: 5 }] },
        ],
      },
    ],
    [
      "a duplicated line number",
      {
        lines: [
          {
            lineNumber: "1",
            reason: "DamagedItem",
            charges: [{ chargeType: "PRODUCT", amount: 5 }],
          },
          {
            lineNumber: "1",
            reason: "DamagedItem",
            charges: [{ chargeType: "PRODUCT", amount: 5 }],
          },
        ],
      },
    ],
    [
      "a lower-case currency",
      {
        currency: "cad",
        lines: [
          {
            lineNumber: "1",
            reason: "DamagedItem",
            charges: [{ chargeType: "PRODUCT", amount: 5 }],
          },
        ],
      },
    ],
  ];

  it.each(cases)("rejects %s", async (_name, bad) => {
    const { client, calls } = createHarness([jsonRoute("POST", "/refund", refundResponse)]);
    await expect(client.orders.refund("PO-FIXTURE-1", bad as never)).rejects.toBeInstanceOf(
      WalmartValidationError,
    );
    expect(calls).toHaveLength(0);
  });

  it("rejects an empty purchase order id", async () => {
    const { client, calls } = createHarness([]);
    await expect(client.orders.refund("", input)).rejects.toBeInstanceOf(WalmartValidationError);
    expect(calls).toHaveLength(0);
  });

  it("offers exactly the documented reasons and none of the free-form ones", () => {
    expect(REFUND_REASONS).toContain("ItemNotReceivedByCustomer");
    expect(REFUND_REASONS).not.toContain("Others");
    expect(REFUND_REASONS.every((r) => /^[A-Za-z]+$/.test(r))).toBe(true);
  });
});

describe("orders.refund is sent exactly once, whatever goes wrong", () => {
  it.each([500, 502, 503, 504, 520])(
    "HTTP %i is not retried and surfaces as an INDETERMINATE outcome",
    async (status) => {
      const { client, calls } = createHarness([
        errorRoute("POST", "/refund", status, walmartError("500.SYSTEM_ERROR", "boom")),
      ]);
      const error = await client.orders.refund("PO-FIXTURE-1", input).catch((e: unknown) => e);

      expect(refundCalls(calls)).toHaveLength(1);
      expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
      expect(error).toMatchObject({
        operation: "orders.refund",
        target: "PO-FIXTURE-1",
        status,
        upstreamCode: "500.SYSTEM_ERROR",
        retryable: false,
        code: "indeterminate",
      });
      expect((error as WalmartIndeterminateWriteError).cause).toBeInstanceOf(WalmartApiError);
    },
  );

  it("HTTP 429 is not retried, is a definite refusal, and never advertises retryable", async () => {
    const { client, calls } = createHarness([
      errorRoute("POST", "/refund", 429, walmartError("REQUEST_THRESHOLD_VIOLATED", "slow down")),
    ]);
    const error = await client.orders.refund("PO-FIXTURE-1", input).catch((e: unknown) => e);

    expect(refundCalls(calls)).toHaveLength(1);
    expect(error).toBeInstanceOf(WalmartApiError);
    expect(error).not.toBeInstanceOf(WalmartIndeterminateWriteError);
    expect(error).toMatchObject({ status: 429, retryable: false });
    expect((error as WalmartApiError).message).toMatch(/Do not resend blindly/);
  });

  it("a network error is not retried and is INDETERMINATE", async () => {
    const dropped: MockRoute = {
      method: "POST",
      pathPattern: "/refund",
      reply: () => {
        throw new TypeError("fetch failed");
      },
    };
    const { client, calls } = createHarness([dropped]);
    const error = await client.orders.refund("PO-FIXTURE-1", input).catch((e: unknown) => e);

    expect(refundCalls(calls)).toHaveLength(1);
    expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
    expect((error as WalmartIndeterminateWriteError).cause).toBeInstanceOf(WalmartNetworkError);
    expect(error).toMatchObject({ operation: "orders.refund", target: "PO-FIXTURE-1" });
  });

  it("a timeout is not retried and is INDETERMINATE", async () => {
    const { client, hits } = createHangingHarness("/refund", { timeoutMs: 25 });
    const error = await client.orders.refund("PO-FIXTURE-1", input).catch((e: unknown) => e);

    expect(hits()).toBe(1);
    expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
    const cause = (error as WalmartIndeterminateWriteError).cause;
    expect(cause).toBeInstanceOf(WalmartNetworkError);
    expect(cause).toMatchObject({ timeout: true });
  });

  it("a caller abort after dispatch is INDETERMINATE too", async () => {
    const { client, hits } = createHangingHarness("/refund");
    const controller = new AbortController();
    const pending = client.orders
      .refund("PO-FIXTURE-1", input, { signal: controller.signal })
      .catch((e: unknown) => e);
    // Let the request reach fetch, then abort mid-flight.
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const error = await pending;

    expect(hits()).toBe(1);
    expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
  });

  it("an abort that was already in force never reached the wire and is NOT indeterminate", async () => {
    const { client, hits } = createHangingHarness("/refund");
    const controller = new AbortController();
    controller.abort();
    const error = await client.orders
      .refund("PO-FIXTURE-1", input, { signal: controller.signal })
      .catch((e: unknown) => e);

    expect(error).not.toBeInstanceOf(WalmartIndeterminateWriteError);
    expect(error).toBeInstanceOf(DOMException);
    expect(hits()).toBe(0);
  });

  it("carries guidance telling the caller to read the order before resending", async () => {
    const { client } = createHarness([errorRoute("POST", "/refund", 504, "")]);
    const error = (await client.orders
      .refund("PO-FIXTURE-1", input)
      .catch((e: unknown) => e)) as WalmartIndeterminateWriteError;

    expect(error.guidance).toMatch(/orders\.get/);
    expect(error.guidance).toMatch(/twice/);
    expect(error.message).toContain(error.guidance);
    expect(error.submittedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(error.toJSON()).toMatchObject({
      code: "indeterminate",
      operation: "orders.refund",
      target: "PO-FIXTURE-1",
      retryable: false,
    });
  });

  it("a token failure happens before dispatch, so nothing was sent and it is NOT indeterminate", async () => {
    const { client, calls } = createHarness([
      tokenRoute({ status: 401, body: walmartError("UNAUTHORIZED", "bad key") }),
      jsonRoute("POST", "/refund", refundResponse),
    ]);
    const error = await client.orders.refund("PO-FIXTURE-1", input).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WalmartAuthError);
    expect(refundCalls(calls)).toHaveLength(0);
  });

  it("a token network failure is not an indeterminate refund either", async () => {
    const downToken: MockRoute = {
      method: "POST",
      pathPattern: "/v3/token",
      reply: () => {
        throw new TypeError("fetch failed");
      },
    };
    const { client, calls } = createHarness([
      downToken,
      jsonRoute("POST", "/refund", refundResponse),
    ]);
    const error = await client.orders.refund("PO-FIXTURE-1", input).catch((e: unknown) => e);

    expect(error).not.toBeInstanceOf(WalmartIndeterminateWriteError);
    expect(refundCalls(calls)).toHaveLength(0);
  });
});

describe("orders.refund error mapping", () => {
  it("maps a 400 rejection to WalmartApiError with Walmart's code, not retryable", async () => {
    const { client, calls } = createHarness([
      errorRoute("POST", "/refund", 400, {
        errors: {
          error: [
            {
              code: "INVALID_REQUEST_CONTENT.GMP_ORDER_API",
              description: "Refund amount exceeds the original charge",
              severity: "ERROR",
              category: "DATA",
            },
          ],
        },
      }),
    ]);
    const error = await client.orders.refund("PO-FIXTURE-1", input).catch((e: unknown) => e);

    expect(refundCalls(calls)).toHaveLength(1);
    expect(error).toBeInstanceOf(WalmartApiError);
    expect(error).toMatchObject({
      status: 400,
      upstreamCode: "INVALID_REQUEST_CONTENT.GMP_ORDER_API",
      retryable: false,
    });
    expect((error as WalmartApiError).message).toContain("exceeds the original charge");
  });

  it("maps a 404 unknown order to WalmartApiError", async () => {
    const { client } = createHarness([
      errorRoute("POST", "/refund", 404, walmartError("CONTENT_NOT_FOUND", "order not found")),
    ]);
    await expect(client.orders.refund("PO-FIXTURE-1", input)).rejects.toMatchObject({
      status: 404,
      upstreamCode: "CONTENT_NOT_FOUND",
    });
  });

  it("maps a 401 to WalmartAuthError, not retried", async () => {
    const { client, calls } = createHarness([
      errorRoute(
        "POST",
        "/refund",
        401,
        walmartError("UNAUTHORIZED.GMP_GATEWAY_API", "Unauthorized"),
      ),
    ]);
    await expect(client.orders.refund("PO-FIXTURE-1", input)).rejects.toBeInstanceOf(
      WalmartAuthError,
    );
    expect(refundCalls(calls)).toHaveLength(1);
  });

  it("maps a 403 (suspended partner) to WalmartApiError", async () => {
    const { client } = createHarness([
      errorRoute(
        "POST",
        "/refund",
        403,
        walmartError("FORBIDDEN.GMP_GATEWAY_API", "Partner is SUSPENDED, can't access API"),
      ),
    ]);
    await expect(client.orders.refund("PO-FIXTURE-1", input)).rejects.toMatchObject({
      status: 403,
      upstreamCode: "FORBIDDEN.GMP_GATEWAY_API",
    });
  });
});

describe("orders.buildFullRefund (pure)", () => {
  it("builds the live-proven input: ItemPrice with embedded tax, never the echo rows", async () => {
    const { client, calls } = createHarness([
      jsonRoute("GET", "/v3/orders/PO-FIXTURE-1", loadFixture("order-delivered.json")),
    ]);
    const order = await client.orders.get("PO-FIXTURE-1");
    const before = calls.length;
    const built = client.orders.buildFullRefund(order, "1", "ItemNotReceivedByCustomer");

    expect(calls).toHaveLength(before); // pure: no request
    expect(built).toEqual({
      purchaseOrderId: "PO-FIXTURE-1",
      currency: "CAD",
      lines: [
        {
          lineNumber: "1",
          reason: "ItemNotReceivedByCustomer",
          charges: [
            {
              chargeType: "PRODUCT",
              chargeName: "ItemPrice",
              amount: 100,
              tax: { taxName: "TAX", amount: 5 },
            },
          ],
        },
      ],
    });
  });

  it("feeds straight into refund and totals exactly the order's price plus tax", async () => {
    const { client, calls } = createHarness([
      jsonRoute("GET", "/v3/orders/PO-FIXTURE-1", loadFixture("order-delivered.json")),
      jsonRoute("POST", "/refund", refundResponse),
    ]);
    const order = await client.orders.get("PO-FIXTURE-1");
    const result = await client.orders.refund(
      order.purchaseOrderId,
      client.orders.buildFullRefund(order, "1", "ItemNotReceivedByCustomer"),
    );
    expect(result.requestedTotal).toBe(105);
    const charges = JSON.stringify(refundCalls(calls)[0]?.bodyJson);
    expect(charges).not.toContain("ITEM_PRICE_AFTER_DISCOUNT");
    expect(charges).not.toContain('"chargeType":"TAX"');
  });

  it("includes the shipping charge when the line has one", async () => {
    const withShipping = structuredClone(
      loadFixture<{ order: Record<string, unknown> }>("order-delivered.json"),
    );
    const line = (
      withShipping.order.orderLines as { orderLine: Array<{ charges: { charge: unknown[] } }> }
    ).orderLine[0];
    line?.charges.charge.push({
      chargeType: "SHIPPING",
      chargeName: "Shipping",
      chargeAmount: { currency: "CAD", amount: 8.5 },
      tax: { taxName: "TAX", taxAmount: { currency: "CAD", amount: 1.11 } },
    });
    const { client } = createHarness([jsonRoute("GET", "/v3/orders/PO-FIXTURE-1", withShipping)]);
    const order = await client.orders.get("PO-FIXTURE-1");
    const built = client.orders.buildFullRefund(order, "1", "DamagedItem");

    expect(built.lines[0]?.charges).toEqual([
      {
        chargeType: "PRODUCT",
        chargeName: "ItemPrice",
        amount: 100,
        tax: { taxName: "TAX", amount: 5 },
      },
      {
        chargeType: "SHIPPING",
        chargeName: "Shipping",
        amount: 8.5,
        tax: { taxName: "TAX", amount: 1.11 },
      },
    ]);
  });

  it("refuses a line that already carries a refund", async () => {
    const { client } = createHarness([
      jsonRoute("GET", "/v3/orders/PO-FIXTURE-1", orderAfterRefund),
    ]);
    const order = await client.orders.get("PO-FIXTURE-1");
    expect(() => client.orders.buildFullRefund(order, "1", "DamagedItem")).toThrow(
      /already carries a refund/,
    );
  });

  it("refuses a cancelled line, an unknown line and an unknown reason", async () => {
    const cancelled = structuredClone(
      loadFixture<{ order: Record<string, unknown> }>("order-delivered.json"),
    );
    (
      cancelled.order.orderLines as {
        orderLine: Array<{ orderLineStatuses: { orderLineStatus: Array<{ status: string }> } }>;
      }
    ).orderLine[0]!.orderLineStatuses.orderLineStatus[0]!.status = "Cancelled";
    const { client } = createHarness([
      jsonRoute("GET", "/v3/orders/PO-CANCELLED", cancelled),
      jsonRoute("GET", "/v3/orders/PO-FIXTURE-1", loadFixture("order-delivered.json")),
    ]);
    const cancelledOrder = await client.orders.get("PO-CANCELLED");
    const order = await client.orders.get("PO-FIXTURE-1");

    expect(() => client.orders.buildFullRefund(cancelledOrder, "1", "DamagedItem")).toThrow(
      /cancelled or refunded/,
    );
    expect(() => client.orders.buildFullRefund(order, "9", "DamagedItem")).toThrow(/no line "9"/);
    expect(() => client.orders.buildFullRefund(order, "1", "Nope" as never)).toThrow(
      WalmartValidationError,
    );
  });
});
