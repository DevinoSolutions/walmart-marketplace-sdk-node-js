import { z } from "zod";
import type {
  InsightsApi,
  ListUnpublishedItemsParams,
  RequestOptions,
  UnpublishedItem,
  UnpublishedItemsPage,
  UnpublishedItemsResult,
} from "../types.js";
import {
  WalmartError,
  WalmartPartialResultError,
  WalmartValidationError,
} from "../errors/index.js";
import { OPERATIONS } from "../operations.js";
import { applyCursor, type RequestSpec, type WalmartHttpClient } from "../client/http.js";
import { parseInput } from "../schemas/validate.js";
import { asList, asNumber, asRecord, asString, getField } from "../schemas/wire.js";

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be a YYYY-MM-DD date");

const paramsSchema = z.looseObject({
  fromDate: isoDay,
  toDate: isoDay.optional(),
  unpublishedReasonCode: z.string().min(1).optional(),
  offerLifecycleStatus: z.enum(["ACTIVE", "ARCHIVED", "RETIRED"]).optional(),
  marketTrending: z.boolean().optional(),
  itemsWithInventory: z.boolean().optional(),
  limit: z.number().int().min(1).optional(),
  nextCursor: z.string().min(1).optional(),
});

/** Splits Walmart's reason string; a comma-separated value is read as several codes. */
function splitReasons(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value
    .split(",")
    .map((code) => code.trim())
    .filter((code) => code !== "");
}

function parseItem(entry: Record<string, unknown>): UnpublishedItem | undefined {
  const sku = asString(entry.sku);
  if (sku === undefined) return undefined;
  const price = getField(entry, "price");
  return {
    sku,
    itemId: asString(entry.itemId),
    offerId: asString(entry.offerId),
    productId: asString(entry.productId),
    productName: asString(entry.productName),
    upc: asString(entry.upc),
    gtin: asString(entry.gtin),
    price:
      price === undefined || price === null
        ? undefined
        : {
            currency: asString(getField(price, "currency")),
            amount: asNumber(getField(price, "amount")),
          },
    unpublishedDate: asString(entry.unpublishedDate),
    // Live (2026-12-05) the field is `unpublishReasons`; the reference page names it
    // `unpublishedReasonCode`. Read both.
    reasons: splitReasons(
      asString(entry.unpublishReasons) ?? asString(entry.unpublishedReasonCode),
    ),
    lifecycleStatus: asString(entry.lifecycleStatus),
    customerRating: asNumber(entry.customerRating),
    pageViews: asNumber(entry.pageViews),
    raw: entry,
  };
}

/** Reads `{ payload: [...] }` (observed live) or `{ items: [...] }` (the reference's example). */
function parsePage(json: unknown): UnpublishedItemsPage {
  const root = asRecord(json);
  const meta = asRecord(root.meta);
  const items = asList(root.payload ?? root.items).flatMap((entry) => {
    const item = parseItem(entry);
    return item === undefined ? [] : [item];
  });
  const totalCount = asNumber(root.totalCount ?? meta.totalCount);
  const cursor = asString(root.nextCursor ?? meta.nextCursor);
  const nextCursor = cursor === undefined || cursor === "" ? undefined : cursor;
  return {
    items,
    totalCount,
    nextCursor,
    truncated: nextCursor === undefined && totalCount !== undefined && items.length < totalCount,
  };
}

export class InsightsApiImpl implements InsightsApi {
  readonly #http: WalmartHttpClient;

  constructor(http: WalmartHttpClient) {
    this.#http = http;
  }

  async listUnpublishedItems(
    params: ListUnpublishedItemsParams,
    options: RequestOptions = {},
  ): Promise<UnpublishedItemsPage> {
    const p = parseInput(paramsSchema, params, "insights.listUnpublishedItems parameters");
    let spec: RequestSpec = {
      operation: OPERATIONS.insightsUnpublishedItems,
      query: {
        fromDate: p.fromDate,
        toDate: p.toDate,
        unpublishedReasonCode: p.unpublishedReasonCode,
        offerLifecycleStatus: p.offerLifecycleStatus,
        marketTrending: p.marketTrending,
        itemsWithInventory: p.itemsWithInventory,
        limit: p.limit,
      },
    };
    if (p.nextCursor !== undefined) spec = applyCursor(spec, p.nextCursor);
    const result = await this.#http.request(spec, options);
    return parsePage(result.json);
  }

  async *listAllUnpublishedItems(
    params: ListUnpublishedItemsParams,
    options: RequestOptions = {},
  ): AsyncIterableIterator<UnpublishedItem> {
    const gathered: UnpublishedItem[] = [];
    const seen = new Set<string>();
    let cursor = params.nextCursor;
    for (;;) {
      const page = await this.#fetchPage(params, cursor, options, gathered);
      gathered.push(...page.items);
      yield* page.items;
      const next = continuation(page, seen);
      if (next === undefined) return;
      cursor = next;
    }
  }

  async collectUnpublishedItems(
    params: ListUnpublishedItemsParams,
    options: RequestOptions = {},
  ): Promise<UnpublishedItemsResult> {
    const items: UnpublishedItem[] = [];
    const seen = new Set<string>();
    let cursor = params.nextCursor;
    let totalCount: number | undefined;
    let stoppedEarly = false;
    for (;;) {
      const page = await this.#fetchPage(params, cursor, options, items);
      items.push(...page.items);
      totalCount = page.totalCount ?? totalCount;
      const next = continuation(page, seen);
      if (next === undefined) {
        // A cursor was on offer but the walk refused it (empty page or a repeat).
        stoppedEarly = page.nextCursor !== undefined;
        break;
      }
      cursor = next;
    }
    return {
      items,
      totalCount,
      // `truncated` means the server ended paging with items still unfetched. The count covers
      // the whole list, so it only says anything when the walk began at the first page; from a
      // caller-supplied cursor the earlier pages are legitimately absent from `items`.
      truncated:
        stoppedEarly ||
        (params.nextCursor === undefined && totalCount !== undefined && items.length < totalCount),
    };
  }

  /** One page, with a Walmart failure turned into a resumable {@link WalmartPartialResultError}. */
  async #fetchPage(
    params: ListUnpublishedItemsParams,
    cursor: string | undefined,
    options: RequestOptions,
    gathered: readonly UnpublishedItem[],
  ): Promise<UnpublishedItemsPage> {
    try {
      return await this.listUnpublishedItems({ ...params, nextCursor: cursor }, options);
    } catch (err) {
      const resumable =
        err instanceof WalmartError &&
        !(err instanceof WalmartValidationError) &&
        (gathered.length > 0 || cursor !== undefined);
      if (!resumable) throw err;
      throw new WalmartPartialResultError<UnpublishedItem>(
        `Reading unpublished items failed after ${gathered.length} item(s); resume from ` +
          `resumeCursor (the failure is in cause). ${err.message}`,
        {
          items: [...gathered],
          resumeCursor: cursor,
          truncated: true,
          cause: err,
          correlationId: err.correlationId,
        },
      );
    }
  }
}

/**
 * The cursor to follow after `page`, or `undefined` to stop. No cursor, an empty page and a
 * cursor already used all mean "nothing further to fetch".
 */
function continuation(page: UnpublishedItemsPage, seen: Set<string>): string | undefined {
  const next = page.nextCursor;
  if (next === undefined || page.items.length === 0 || seen.has(next)) return undefined;
  seen.add(next);
  return next;
}
