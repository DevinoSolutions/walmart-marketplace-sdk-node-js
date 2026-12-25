# `@joinmarka/walmart` — public API

This document is the **binding** description of the package's public surface. Anything not
listed here is internal and may change without a major version. A future MCP server package
consumes only what is on this page.

Two automated gates hold it honest: `npm run verify:exports` loads the built ESM entry points
and asserts the named exports exist, and `npm run check:deadcode` (knip) treats
`src/index.ts` and `src/testing/index.ts` as the only entry points, so anything unreachable
from them is reported as dead.

---

## Entry points

| Specifier                    | Contents                                                      |
| ---------------------------- | ------------------------------------------------------------- |
| `@joinmarka/walmart`         | the client factory, types, errors, operation table, constants |
| `@joinmarka/walmart/testing` | `createMockFetch` and its types                               |

## Factory

```ts
function createWalmartClient(config: WalmartClientConfig): WalmartClient;
```

Validates configuration eagerly and throws `WalmartConfigurationError` on an invalid field. It
performs no network access, so constructing a client is always safe.

### `WalmartClientConfig`

| Field           | Default                               | Notes                                     |
| --------------- | ------------------------------------- | ----------------------------------------- |
| `clientId`      | required                              |                                           |
| `clientSecret`  | required                              | never logged, never attached to an error  |
| `market`        | `"ca"`                                | `ca` \| `us` \| `mx` \| `cl`              |
| `baseUrl`       | `https://marketplace.walmartapis.com` | https only, except an http loopback host  |
| `svcName`       | `"devino-walmart-sdk"`                | sent as `WM_SVC.NAME`                     |
| `fetch`         | global `fetch`                        | injection point for tests and proxies     |
| `timeoutMs`     | `30000`                               | per request                               |
| `correlationId` | `crypto.randomUUID`                   | injectable for deterministic tests        |
| `now`           | `Date.now`                            | injectable clock, used by the token cache |

Every method also accepts `RequestOptions` (`signal`, `timeoutMs`) as its last argument.

## Modules

```ts
interface WalmartClient {
  readonly market: WalmartMarket;
  readonly auth: AuthApi; // getAccessToken
  readonly items: ItemsApi; // list, listAll, get
  readonly feeds: FeedsApi; // submit (WRITE), getStatus, list
  readonly inventory: InventoryApi; // get, update (WRITE)
  readonly price: PriceApi; // update (WRITE)
  readonly orders: OrdersApi; // list, listAll, get, acknowledge/ship/cancel/refund (WRITE), buildFullRefund (pure)
  readonly lagTime: LagTimeApi; // get
  readonly catalog: CatalogApi; // search
  readonly shipping: ShippingApi; // listTemplates, getTemplate, updateTemplate (WRITE)
  readonly reports: ReportsApi; // list, get, getDownload (no request method on purpose)
  readonly insights: InsightsApi; // listUnpublishedItems, listAllUnpublishedItems
}
```

The last four modules and `feeds.list` are read-only and were added for the ops scripts
(contracts §12):

- `feeds.list({ feedType?, offset?, limit? })` - the account-wide feed history; the only place
  `feedType` appears. An empty history is an empty page.
- `lagTime.get(sku)` - resolves to `null` when Walmart holds no lag time for the SKU (its
  `404 CONTENT_NOT_FOUND`); setting one is a `feeds.submit` of type `lagtime`.
- `catalog.search({ gtin } | { upc } | { query })` - exactly one key; looks a product up in the
  public Walmart.ca catalog (other sellers' items included).
- `shipping.listTemplates()` / `shipping.getTemplate(id)` - read-only shipping templates.
- `reports.list` / `reports.get(id)` / `reports.getDownload(id)` - existing report requests and
  the short-lived pre-signed download URL (never fetched by the SDK; treat it as a credential).

### Refund, template update and unpublished-item insights (contracts §13)

```ts
orders.refund(purchaseOrderId: string, input: RefundOrderInput, options?): Promise<RefundOrderResult>; // WRITE, MONEY
orders.buildFullRefund(order: WalmartOrder, lineNumber: string, reason: RefundReason): RefundOrderInput; // pure
shipping.updateTemplate(templateId: string, input: UpdateShippingTemplateInput, options?): Promise<UpdateShippingTemplateResult>; // WRITE
shippingTemplateToUpdateInput(template: ShippingTemplate): UpdateShippingTemplateInput; // pure
insights.listUnpublishedItems(params: ListUnpublishedItemsParams, options?): Promise<UnpublishedItemsPage>;
insights.listAllUnpublishedItems(params: ListUnpublishedItemsParams, options?): AsyncIterableIterator<UnpublishedItem>;
insights.collectUnpublishedItems(params: ListUnpublishedItemsParams, options?): Promise<UnpublishedItemsResult>;
```

- `orders.refund(po, input, { maxAmount?, order?, signal?, timeoutMs? })` checks before sending:
  amounts finite and at least one cent; `input.purchaseOrderId` (set by `buildFullRefund`) equals
  `po`, so one order's amounts cannot be posted to another; `maxAmount` caps amounts plus tax;
  and with `order` (read via `orders.get`) the same order id, existing lines, and no charge, tax
  or line total above what was charged (counting refunds already recorded, per charge type: a
  fully refunded `PRODUCT` charge cannot be refunded again because `SHIPPING` still has room).
  A refund already recorded on the line that the SDK cannot read exactly (no amount, an unknown
  charge type, a sub-cent value) is refused as unreadable history, never counted as zero.
  **What each check needs:** the order binding needs `purchaseOrderId` on the input (set by
  `buildFullRefund`; absent on a hand-written input); the amount rails need `options.order`;
  without them **nothing about the order is checked**. Always pass `options.order` and
  `maxAmount`.
- `orders.refund` takes **positive** amounts and sends them negated, one `PRODUCT` (`ItemPrice`)
  charge with its tax per line, optionally a `SHIPPING` charge. `reason` is one of
  `REFUND_REASONS` (an enum, no free text). The result says Walmart accepted the call
  (`status: 200`) and reports `requestedTotal`; **it is not proof the buyer was refunded**:
  Walmart's answer still shows `refund: null`. Read the order with `orders.get` and check each
  line's `refunds`. `orders.buildFullRefund(order, lineNumber, reason)` builds the input that
  refunds a whole line (and refuses a cancelled line or one that already carries a refund).
- `shipping.updateTemplate` sends the template as read. Get the input with
  `shippingTemplateToUpdateInput(await shipping.getTemplate(id))`, edit it, pass it back. The
  method is implemented per Walmart's reference but has **never been seen to succeed** against
  Canada (contracts §13).
- Both writes are sent once and never retried. A `5xx`, network error, timeout or abort after
  dispatch throws `WalmartIndeterminateWriteError` (below): the outcome is unknown, so read
  the order or template before sending again. `4xx` and `429` are ordinary errors: Walmart
  refused, nothing changed.
- `listAllUnpublishedItems` throws `WalmartPartialResultError` (`items`, `resumeCursor`) when a
  page fails after the walk began; `collectUnpublishedItems` also returns `truncated`.
- `insights.listUnpublishedItems({ fromDate, ... })` reads the unpublished-item reasons
  (`items[].reasons`) and `listAllUnpublishedItems` follows `nextCursor`. The cursor and count
  are an **ASSUMPTION** (the live answer carried neither); a page with `truncated: true` means
  Walmart counted more items than it returned, so narrow the date range.

`items.listAll` and `orders.listAll` are async iterators over every page.

- `orders.listAll` follows `meta.nextCursor` (a query string) to the last page. It stops on an
  absent cursor, an empty page, or a cursor Walmart has already returned.
- `items.listAll` pages by `offset` and stops at `totalItems`, because Walmart returns no
  cursor on an uncursored call and its item cursor is constant across pages (live-verified
  2026-10-10, contracts §5). If you start it with `nextCursor` (e.g. `"*"`) it follows the
  cursor instead. Either way it stops when a page yields no SKU it has not already yielded, so
  a misbehaving server cannot spin it forever.
- `items.list` returns ONE page (Walmart CA serves 20 by default; live-verified 2026-12-25,
  contracts §5). `ItemsPage.hasMore` is `true` while more items exist past that page, `false` on
  the last page, and `undefined` when it cannot be known (no `totalItems`, or a `nextCursor`
  request). To read the whole catalogue use `items.listAll`; `limit` only sets its page size.

`FeedStatus.submittedAt` (ISO-8601 UTC) is read from `feedSubmissionDate`; `feedType` is not
sent by the status call and is normally `undefined`.

Write methods are marked above and in the operation table. `feeds.submit` takes a `Blob`,
`Uint8Array` or JSON-serializable object and uploads it as the multipart part named `file`.
The one exception is `feedType: "lagtime"`, whose payload must be a plain object
(`{ LagTimeHeader: { version: "1.0" }, lagTime: [{ sku, fulfillmentLagTime }] }`) and is sent as
the JSON request body.

`inventory.update` resolves with the echoed requested amount, but the stored quantity changes
asynchronously (minutes), and the call answers `404` until a newly fed SKU exists in the
catalogue. `price.update` sends one `POST /v3/price` per item (the endpoint refuses more than one), up to
`PRICE_MAX_ITEMS` (100), and answers synchronously with no `feedId`: read `feedStatus`,
`itemsSucceeded`/`itemsFailed` and `itemDetails`. A rejection can still arrive as HTTP 200 with a
non-empty `PriceUpdateResult.ingestionErrors` (e.g. `PDR-0016`); check it before assuming the
price changed. See contracts §6 to §8.

## Errors

All errors extend `WalmartError`, carry a `code` and the request's `correlationId`, and have a
JSON-safe `toJSON()`.

| Class                            | `code`           | Extra fields                                                                                      |
| -------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------- |
| `WalmartConfigurationError`      | `configuration`  |                                                                                                   |
| `WalmartValidationError`         | `validation`     | `issues: { path, message }[]`                                                                     |
| `WalmartAuthError`               | `authentication` | `status?`, `upstreamCode?`, `body?`                                                               |
| `WalmartNetworkError`            | `network`        | `timeout`                                                                                         |
| `WalmartApiError`                | `api`            | `status`, `upstreamCode?`, `body?`, `errors[]`, `retryable`                                       |
| `WalmartPartialResultError`      | `partial`        | `items`, `resumeCursor?`, `truncated`                                                             |
| `WalmartIndeterminateWriteError` | `indeterminate`  | `operation`, `target?`, `submittedAt`, `status?`, `upstreamCode?`, `guidance`, `retryable: false` |

`WalmartUpstreamError` describes one entry of Walmart's `error[]` array.

Every request is sent with `redirect: "error"`, **including the OAuth token call**: a redirect is
never followed (it would replay a POST/PUT body, or the client credentials, and carry the access
token to another host) and surfaces as a `WalmartNetworkError`.

The SDK never retries. `retryable` states whether a retry is _permissible_, and the caller
decides — deliberately, because retrying a write here can double-ship an order. See
[ADR 0001](../adr/0001-thin-fetch-client.md). For the money-moving writes (`orders.refund`,
`shipping.updateTemplate`) an unknown outcome is its own error type,
`WalmartIndeterminateWriteError`, never retryable and never mistaken for a plain `WalmartApiError`;
see [ADR 0003](../adr/0003-indeterminate-writes.md).

## Types

Exported type-only from the root: `WalmartMarket`, `RequestOptions`, `WalmartClientConfig`,
`AccessToken`, `AuthApi`, `MoneyAmount`, `LifecycleStatus`, `WalmartItem`, `ListItemsParams`,
`ItemsPage`, `ItemsApi`, `WalmartFeedType`, `FeedFile`, `SubmitFeedInput`, `FeedSubmitResult`,
`ItemIngestionStatus`, `FeedIngestionError`, `FeedStatusParams`, `FeedStatus`, `FeedsApi`,
`InventoryQuantity`, `InventoryRecord`, `UpdateInventoryInput`, `InventoryApi`,
`PriceFeedHeader`, `PriceUpdateItem`, `PriceUpdateInput`, `PriceUpdateResult`, `PriceApi`,
`OrderStatus`, `OrderLine`, `WalmartOrder`, `ListOrdersParams`, `OrdersPage`, `ShipmentLine`,
`ShipOrderInput`, `CancelOrderInput`, `OrderLineRefundCharge`, `RefundReason`, `RefundChargeType`,
`RefundTaxInput`, `RefundChargeInput`, `RefundLineInput`, `RefundOrderInput`, `RefundOrderResult`,
`OrdersApi`, `ListFeedsParams`, `FeedSummary`,
`FeedsPage`, `LagTimeRecord`, `LagTimeApi`, `CatalogSearchParams`, `CatalogItem`,
`CatalogSearchResult`, `CatalogApi`, `ShippingTemplateSummary`, `ShippingTemplatesPage`,
`ShippingTemplateMethod`, `ShippingTemplate`, `ShippingTemplateType`, `ShippingRateModelType`,
`UpdateShippingTemplateMethod`, `UpdateShippingTemplateInput`, `UpdateShippingTemplateResult`,
`ShippingApi`, `ListUnpublishedItemsParams`, `UnpublishedItem`, `UnpublishedItemsPage`,
`UnpublishedItemsResult`, `InsightsApi`, `RefundRequestOptions`, `ListReportsParams`,
`ReportRequest`, `ReportsPage`, `ReportDownload`, `ReportsApi`, `WalmartClient`.

Every response type carries a `raw` field holding the untouched wire object, so a field the
SDK does not model yet is still reachable without a patch release.

## Operation table

```ts
const OPERATIONS: Record<string, OperationSpec>;
interface OperationSpec {
  readonly id: string;
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly access: "read" | "write";
}
```

This is the machine-readable read/write classification. `scripts/check-live-readonly.ts`
imports it to derive what the live test suite may not call, so it is public on purpose: a
consumer building a permission gate should read it rather than re-deriving the list.

## Constants

| Export                        | Value                                                 |
| ----------------------------- | ----------------------------------------------------- |
| `SDK_VERSION`                 | `"0.1.0"`                                             |
| `WM_GLOBAL_VERSION`           | `"3.1"`                                               |
| `TOKEN_REFRESH_SKEW_MS`       | `60000`                                               |
| `FEED_PART_NAME`              | `"file"`                                              |
| `GLOBAL_FEED_TYPES`           | `["MP_ITEM_INTL", "MP_ITEM_MATCH", "MP_MAINTENANCE"]` |
| `INVENTORY_UNIT`              | `"EACH"`                                              |
| `PRICE_MAX_ITEMS`             | `100`                                                 |
| `DEFAULT_CANCELLATION_REASON` | `"CANCEL_BY_SELLER"`                                  |
| `REFUND_REASONS`              | the eleven documented `refundReason` values           |
| `REDACTED`                    | `"[redacted]"`                                        |

## Testing subpath

```ts
function createMockFetch(routes: MockRoute[]): {
  fetch: typeof globalThis.fetch;
  calls: RecordedCall[];
};
```

Routes match on method plus path pattern. Each `RecordedCall` records the URL, headers, and
either the JSON/text body or the multipart part names and their contents — which is how the
test suite asserts that the feed part is named `file`. An unmatched request returns `501` in
Walmart's error shape so a misconfigured test fails instead of hanging.
