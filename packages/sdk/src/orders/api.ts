import { z } from "zod";
import type {
  CancelOrderInput,
  ListOrdersParams,
  OrderLine,
  OrderLineRefundCharge,
  OrdersApi,
  OrdersPage,
  RefundChargeInput,
  RefundOrderInput,
  RefundOrderResult,
  RefundReason,
  RequestOptions,
  ShipOrderInput,
  WalmartMarket,
  WalmartOrder,
} from "../types.js";
import type { ResolvedConfig } from "../client/config.js";
import { WalmartApiError, WalmartValidationError } from "../errors/index.js";
import { OPERATIONS } from "../operations.js";
import { applyCursor, type RequestSpec, type WalmartHttpClient } from "../client/http.js";
import { parseInput } from "../schemas/validate.js";
import { asIsoDate, asList, asNumber, asRecord, asString, getField } from "../schemas/wire.js";

/** Default cancellation reason when the caller does not supply one. */
export const DEFAULT_CANCELLATION_REASON = "CANCEL_BY_SELLER";

/**
 * The refund reasons the SDK accepts. Walmart's reference lists more free-form values
 * (`Finance -> Goodwill`, `Others`, ...) that appear on order reads; they are not offered for
 * a write, where a typo would be a money error.
 */
export const REFUND_REASONS = [
  "BillingError",
  "TaxExemptCustomer",
  "ItemNotAsAdvertised",
  "IncorrectItemReceived",
  "CancelledYetShipped",
  "ItemNotReceivedByCustomer",
  "IncorrectShippingPrice",
  "DamagedItem",
  "DefectiveItem",
  "CustomerChangedMind",
  "CustomerReceivedItemLate",
] as const satisfies readonly RefundReason[];

const CURRENCY_BY_MARKET: Record<WalmartMarket, string> = {
  ca: "CAD",
  us: "USD",
  mx: "MXN",
  cl: "CLP",
};

const DEFAULT_CHARGE_NAME = { PRODUCT: "ItemPrice", SHIPPING: "Shipping" } as const;
const DEFAULT_TAX_NAME = "TAX";

/** Money in minor units, or `undefined` when the number has more than two decimals. */
function toCents(value: number): number | undefined {
  const cents = Math.round(value * 100);
  return Math.abs(value * 100 - cents) < 1e-6 ? cents : undefined;
}

const twoDecimals = (value: number): boolean => toCents(value) !== undefined;
const fromCents = (cents: number): number => Number((cents / 100).toFixed(2));

const refundChargeSchema = z.looseObject({
  chargeType: z.enum(["PRODUCT", "SHIPPING"]),
  chargeName: z.string().min(1).optional(),
  amount: z.number().positive().refine(twoDecimals, "amount must have at most two decimals"),
  tax: z
    .looseObject({
      taxName: z.string().min(1).optional(),
      amount: z.number().min(0).refine(twoDecimals, "tax amount must have at most two decimals"),
    })
    .optional(),
});

const refundSchema = z.looseObject({
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, "currency must be an upper-case ISO 4217 code")
    .optional(),
  lines: z
    .array(
      z.looseObject({
        lineNumber: z.string().min(1),
        reason: z.enum(REFUND_REASONS),
        comments: z.string().min(1).optional(),
        charges: z.array(refundChargeSchema).min(1),
      }),
    )
    .min(1)
    .refine(
      (lines) => new Set(lines.map((line) => line.lineNumber)).size === lines.length,
      "each lineNumber may appear only once",
    ),
});

const ORDER_STATUSES = [
  "CREATED",
  "ACKNOWLEDGED",
  "SHIPPED",
  "DELIVERED",
  "CANCELLED",
  "REFUND",
] as const;

const listParamsSchema = z.looseObject({
  createdStartDate: z.string().min(1).optional(),
  createdEndDate: z.string().min(1).optional(),
  status: z.enum(ORDER_STATUSES).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  nextCursor: z.string().min(1).optional(),
  shipNodeType: z.string().min(1).optional(),
  purchaseOrderId: z.string().min(1).optional(),
  customerOrderId: z.string().min(1).optional(),
  sku: z.string().min(1).optional(),
});

const shipSchema = z.looseObject({
  lines: z
    .array(
      z.looseObject({
        lineNumber: z.string().min(1),
        quantity: z.number().int().min(1).optional(),
        shipDateTime: z.string().min(1).optional(),
        carrier: z.string().min(1),
        otherCarrier: z.string().min(1).optional(),
        methodCode: z.string().min(1).optional(),
        trackingNumber: z.string().min(1),
        trackingUrl: z.string().min(1).optional(),
        shipFromCountry: z
          .string()
          .regex(/^[A-Z]{2}$/, "shipFromCountry must be an upper-case ISO 3166-1 alpha-2 code")
          .optional(),
      }),
    )
    .min(1),
});

const cancelSchema = z.looseObject({
  lineNumbers: z.array(z.string().min(1)).min(1),
  reason: z.string().min(1).optional(),
});

/**
 * Reads `orderLine.refund.refundCharges.refundCharge[]`. Walmart sends `refund: null` until a
 * refund exists, and (observed live 2026-12-03) leaves `refundReason` off the read-back.
 */
function parseRefundCharges(line: Record<string, unknown>): OrderLineRefundCharge[] {
  const charges: OrderLineRefundCharge[] = [];
  for (const refund of asList(line.refund)) {
    for (const entry of asList(getField(refund, "refundCharges"), "refundCharge")) {
      const charge = getField(entry, "charge");
      const amount = getField(charge, "chargeAmount");
      const tax = getField(charge, "tax");
      charges.push({
        reason: asString(entry.refundReason),
        chargeType: asString(getField(charge, "chargeType")),
        chargeName: asString(getField(charge, "chargeName")),
        currency: asString(getField(amount, "currency")),
        amount: asNumber(getField(amount, "amount")),
        taxName: asString(getField(tax, "taxName")),
        taxAmount: asNumber(getField(getField(tax, "taxAmount"), "amount")),
      });
    }
  }
  return charges;
}

function parseOrderLine(entry: Record<string, unknown>): OrderLine {
  const item = getField(entry, "item");
  const statuses = asList(getField(entry, "orderLineStatuses"), "orderLineStatus");
  return {
    lineNumber: asString(entry.lineNumber),
    sku: asString(getField(item, "sku")),
    productName: asString(getField(item, "productName")),
    quantityAmount: asNumber(getField(getField(entry, "orderLineQuantity"), "amount")),
    status: asString(statuses[0]?.status),
    refunds: parseRefundCharges(entry),
    raw: entry,
  };
}

const REFUND_GUIDANCE =
  "Read the order with orders.get and check the line's refunds before sending another refund; " +
  "a blind resend can refund the buyer twice.";

/**
 * Builds the `orders.buildFullRefund` input for one line. Only the two PRIMARY charges are
 * refunded: `PRODUCT/ItemPrice` (its tax is embedded) and `SHIPPING`. The order also echoes
 * derived rows (`ITEM_PRICE_AFTER_DISCOUNT`, `TAX/TAX`, `TAX/GST`); sending those too would
 * refund the same money twice.
 */
function buildFullRefundInput(
  order: WalmartOrder,
  lineNumber: string,
  reason: RefundReason,
): RefundOrderInput {
  const fail = (path: string, message: string): never => {
    throw new WalmartValidationError(`Invalid orders.buildFullRefund argument: ${message}`, [
      { path, message },
    ]);
  };
  const line = order.orderLines.find((candidate) => candidate.lineNumber === lineNumber);
  if (line === undefined) return fail("lineNumber", `order has no line "${lineNumber}"`);
  if (line.refunds.length > 0) {
    return fail("lineNumber", `line "${lineNumber}" already carries a refund; refusing a second`);
  }
  const statuses = asList(getField(line.raw, "orderLineStatuses"), "orderLineStatus");
  if (statuses.some((s) => /cancel|refund/i.test(asString(s.status) ?? ""))) {
    return fail("lineNumber", `line "${lineNumber}" is cancelled or refunded`);
  }

  const charges: RefundChargeInput[] = [];
  let currency: string | undefined;
  for (const charge of asList(getField(line.raw, "charges"), "charge")) {
    if (charge.isDiscount === true) continue;
    const type = asString(charge.chargeType);
    const name = asString(charge.chargeName);
    const primary = (type === "PRODUCT" && name === "ItemPrice") || type === "SHIPPING";
    if (!primary || (type !== "PRODUCT" && type !== "SHIPPING")) continue;
    const money = getField(charge, "chargeAmount");
    const cents = toCents(asNumber(getField(money, "amount")) ?? Number.NaN);
    if (cents === undefined) return fail("lineNumber", `a ${type} charge has no usable amount`);
    if (cents <= 0) continue;
    currency ??= asString(getField(money, "currency"));
    const tax = getField(charge, "tax");
    const taxCents = toCents(asNumber(getField(getField(tax, "taxAmount"), "amount")) ?? 0) ?? 0;
    charges.push({
      chargeType: type,
      chargeName: name,
      amount: fromCents(cents),
      ...(taxCents > 0
        ? { tax: { taxName: asString(getField(tax, "taxName")), amount: fromCents(taxCents) } }
        : {}),
    });
  }
  if (!charges.some((c) => c.chargeType === "PRODUCT")) {
    return fail("lineNumber", `line "${lineNumber}" has no ItemPrice charge to refund`);
  }
  return {
    ...(currency === undefined ? {} : { currency }),
    lines: [{ lineNumber, reason, charges }],
  };
}

/** Maps one wire order onto {@link WalmartOrder}. */
function parseOrder(value: unknown): WalmartOrder | undefined {
  const root = asRecord(value);
  const purchaseOrderId = asString(root.purchaseOrderId);
  if (purchaseOrderId === undefined) return undefined;
  const shippingInfo = getField(root, "shippingInfo");
  return {
    purchaseOrderId,
    customerOrderId: asString(root.customerOrderId),
    customerEmailId: asString(root.customerEmailId),
    orderDate: asIsoDate(root.orderDate),
    shippingMethod: asString(getField(shippingInfo, "methodCode")),
    orderLines: asList(getField(root, "orderLines"), "orderLine").map(parseOrderLine),
    raw: root,
  };
}

/** Reads the `{ list: { meta: {...}, elements: { order: [...] } } }` envelope. */
function parseOrdersPage(json: unknown): OrdersPage {
  const root = asRecord(json);
  const list = asRecord(root.list);
  const meta = asRecord(list.meta);
  const elements = list.elements ?? root.elements;
  const orders: WalmartOrder[] = [];
  for (const entry of asList(getField(elements, "order") ?? elements, "order")) {
    const order = parseOrder(entry);
    if (order) orders.push(order);
  }
  const nextCursor = asString(meta.nextCursor);
  return {
    orders,
    totalCount: asNumber(meta.totalCount),
    nextCursor: nextCursor === "" ? undefined : nextCursor,
  };
}

/** Reads the single-order `{ order: {...} }` envelope returned by get/acknowledge/ship/cancel. */
function parseSingleOrder(
  json: unknown,
  status: number,
  correlationId: string,
  label: string,
): WalmartOrder {
  const root = asRecord(json);
  const order = parseOrder(root.order) ?? parseOrder(root);
  if (order === undefined) {
    throw new WalmartApiError(`Walmart returned no order for ${label}.`, {
      status,
      body: json,
      correlationId,
    });
  }
  return order;
}

export class OrdersApiImpl implements OrdersApi {
  readonly #http: WalmartHttpClient;
  readonly #config: ResolvedConfig;

  constructor(http: WalmartHttpClient, config: ResolvedConfig) {
    this.#http = http;
    this.#config = config;
  }

  async list(params: ListOrdersParams = {}, options: RequestOptions = {}): Promise<OrdersPage> {
    const p = parseInput(listParamsSchema, params, "orders.list parameters");
    let spec: RequestSpec = {
      operation: OPERATIONS.ordersList,
      query: {
        createdStartDate: p.createdStartDate,
        createdEndDate: p.createdEndDate,
        status: p.status,
        limit: p.limit,
        shipNodeType: p.shipNodeType,
        purchaseOrderId: p.purchaseOrderId,
        customerOrderId: p.customerOrderId,
        sku: p.sku,
      },
    };
    if (p.nextCursor !== undefined) spec = applyCursor(spec, p.nextCursor);
    const result = await this.#http.request(spec, options);
    return parseOrdersPage(result.json);
  }

  async *listAll(
    params: ListOrdersParams = {},
    options: RequestOptions = {},
  ): AsyncIterableIterator<WalmartOrder> {
    let cursor = params.nextCursor;
    const seen = new Set<string>();
    for (;;) {
      const page: OrdersPage = await this.list({ ...params, nextCursor: cursor }, options);
      yield* page.orders;
      const next = page.nextCursor;
      if (next === undefined || page.orders.length === 0 || seen.has(next)) return;
      seen.add(next);
      cursor = next;
    }
  }

  async get(purchaseOrderId: string, options: RequestOptions = {}): Promise<WalmartOrder> {
    const id = parseInput(z.string().min(1), purchaseOrderId, "orders.get purchaseOrderId");
    const result = await this.#http.request(
      { operation: OPERATIONS.ordersGet, pathParams: { purchaseOrderId: id } },
      options,
    );
    return parseSingleOrder(result.json, result.status, result.correlationId, `order ${id}`);
  }

  async acknowledge(purchaseOrderId: string, options: RequestOptions = {}): Promise<WalmartOrder> {
    const id = parseInput(z.string().min(1), purchaseOrderId, "orders.acknowledge purchaseOrderId");
    const result = await this.#http.request(
      { operation: OPERATIONS.ordersAcknowledge, pathParams: { purchaseOrderId: id } },
      options,
    );
    return parseSingleOrder(
      result.json,
      result.status,
      result.correlationId,
      `acknowledged order ${id}`,
    );
  }

  async ship(
    purchaseOrderId: string,
    input: ShipOrderInput,
    options: RequestOptions = {},
  ): Promise<WalmartOrder> {
    const id = parseInput(z.string().min(1), purchaseOrderId, "orders.ship purchaseOrderId");
    const p = parseInput(shipSchema, input, "orders.ship input");
    const shipDefault = new Date().toISOString();
    const countryDefault = this.#config.market.toUpperCase();
    const body = {
      orderShipment: {
        orderLines: {
          orderLine: p.lines.map((line) => ({
            lineNumber: line.lineNumber,
            shipFromCountry: line.shipFromCountry ?? countryDefault,
            orderLineStatuses: {
              orderLineStatus: [
                {
                  status: "Shipped",
                  statusQuantity: {
                    unitOfMeasurement: "EACH",
                    amount: String(line.quantity ?? 1),
                  },
                  trackingInfo: {
                    shipDateTime: line.shipDateTime ?? shipDefault,
                    carrierName:
                      line.otherCarrier === undefined
                        ? { carrier: line.carrier }
                        : { otherCarrier: line.otherCarrier },
                    methodCode: line.methodCode ?? "Standard",
                    trackingNumber: line.trackingNumber,
                    ...(line.trackingUrl === undefined ? {} : { trackingURL: line.trackingUrl }),
                  },
                },
              ],
            },
          })),
        },
      },
    };
    const result = await this.#http.request(
      { operation: OPERATIONS.ordersShip, pathParams: { purchaseOrderId: id }, json: body },
      options,
    );
    return parseSingleOrder(
      result.json,
      result.status,
      result.correlationId,
      `shipped order ${id}`,
    );
  }

  async cancel(
    purchaseOrderId: string,
    input: CancelOrderInput,
    options: RequestOptions = {},
  ): Promise<WalmartOrder> {
    const id = parseInput(z.string().min(1), purchaseOrderId, "orders.cancel purchaseOrderId");
    const p = parseInput(cancelSchema, input, "orders.cancel input");
    const body = {
      orderCancellation: {
        orderLines: {
          orderLine: p.lineNumbers.map((lineNumber) => ({
            lineNumber,
            orderLineStatuses: {
              orderLineStatus: [
                {
                  status: "Cancelled",
                  cancellationReason: p.reason ?? DEFAULT_CANCELLATION_REASON,
                },
              ],
            },
          })),
        },
      },
    };
    const result = await this.#http.request(
      { operation: OPERATIONS.ordersCancel, pathParams: { purchaseOrderId: id }, json: body },
      options,
    );
    return parseSingleOrder(
      result.json,
      result.status,
      result.correlationId,
      `cancelled order ${id}`,
    );
  }

  async refund(
    purchaseOrderId: string,
    input: RefundOrderInput,
    options: RequestOptions = {},
  ): Promise<RefundOrderResult> {
    const id = parseInput(z.string().min(1), purchaseOrderId, "orders.refund purchaseOrderId");
    const p = parseInput(refundSchema, input, "orders.refund input");
    const currency = p.currency ?? CURRENCY_BY_MARKET[this.#config.market];
    const money = (cents: number): { currency: string; amount: number } => ({
      currency,
      amount: -fromCents(cents),
    });
    let totalCents = 0;
    const orderLine = p.lines.map((line) => ({
      lineNumber: line.lineNumber,
      // Explicit charges only: `isFullRefund: true` has never been exercised on Canada.
      isFullRefund: false,
      refunds: {
        refund: [
          {
            ...(line.comments === undefined ? {} : { refundComments: line.comments }),
            refundCharges: {
              refundCharge: line.charges.map((charge) => {
                const cents = toCents(charge.amount) ?? 0;
                const taxCents = charge.tax === undefined ? 0 : (toCents(charge.tax.amount) ?? 0);
                totalCents += cents + taxCents;
                return {
                  refundReason: line.reason,
                  charge: {
                    chargeType: charge.chargeType,
                    chargeName: charge.chargeName ?? DEFAULT_CHARGE_NAME[charge.chargeType],
                    chargeAmount: money(cents),
                    ...(taxCents > 0
                      ? {
                          tax: {
                            taxName: charge.tax?.taxName ?? DEFAULT_TAX_NAME,
                            taxAmount: money(taxCents),
                          },
                        }
                      : {}),
                  },
                };
              }),
            },
          },
        ],
      },
    }));
    const body = {
      orderRefund: { purchaseOrderId: id, orderLines: { orderLine } },
    };
    const result = await this.#http.requestWrite(
      { operation: OPERATIONS.ordersRefund, pathParams: { purchaseOrderId: id }, json: body },
      options,
      { operation: OPERATIONS.ordersRefund.id, target: id, guidance: REFUND_GUIDANCE },
    );
    // A 2xx means Walmart took the refund; never turn an unreadable echo into a failure, or the
    // caller would retry a refund that already happened.
    const root = asRecord(result.json);
    const order = parseOrder(root.order) ?? parseOrder(root);
    return {
      purchaseOrderId: id,
      status: result.status,
      order,
      refundedLines: (order?.orderLines ?? [])
        .filter((line) => line.refunds.length > 0)
        .map((line) => ({ lineNumber: line.lineNumber, refunds: line.refunds })),
      requestedTotal: fromCents(totalCents),
      currency,
      correlationId: result.correlationId,
      raw: result.json,
    };
  }

  buildFullRefund(order: WalmartOrder, lineNumber: string, reason: RefundReason): RefundOrderInput {
    parseInput(z.enum(REFUND_REASONS), reason, "orders.buildFullRefund reason");
    return buildFullRefundInput(order, lineNumber, reason);
  }
}
