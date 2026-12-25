/**
 * Public types for `@joinmarka/walmart`. Everything here is re-exported from the
 * package root; `docs/research/sdk-public-api.md` is the binding description of this surface.
 */

/** Value of the `WM_MARKET` header. Canada is the default for this SDK. */
export type WalmartMarket = "ca" | "us" | "mx" | "cl";

/** Options accepted by every SDK method. */
export interface RequestOptions {
  /** Aborts the in-flight request. Independent of the client's own `timeoutMs`. */
  signal?: AbortSignal;
  /** Overrides `timeoutMs` for this call only. */
  timeoutMs?: number;
}

/** Configuration for {@link createWalmartClient}. */
export interface WalmartClientConfig {
  /** API key pair from Seller Center → Settings → API Key Management. */
  clientId: string;
  clientSecret: string;
  /** `WM_MARKET` header value. Defaults to `"ca"`. */
  market?: WalmartMarket;
  /** Defaults to `https://marketplace.walmartapis.com`. Sandbox: `https://sandbox.walmartapis.com`. */
  baseUrl?: string;
  /** `WM_SVC.NAME` header value. Defaults to `"devino-walmart-sdk"`. */
  svcName?: string;
  /** Injectable `fetch` (tests, proxies). Defaults to the global. */
  fetch?: typeof globalThis.fetch;
  /** Per-request timeout in milliseconds. Defaults to 30000. */
  timeoutMs?: number;
  /** Injectable correlation-id factory. Defaults to `crypto.randomUUID()`. */
  correlationId?: () => string;
  /** Injectable clock (epoch ms) used by the token cache. Defaults to `Date.now`. */
  now?: () => number;
}

/** A cached OAuth token. `accessToken` is a bearer credential — never log it. */
export interface AccessToken {
  accessToken: string;
  /** Always `"Bearer"` in practice. */
  tokenType: string;
  /** Absolute expiry (epoch ms), derived from `expires_in` at the time of the token call. */
  expiresAtMs: number;
}

/** Token acquisition. The client calls this for you; it is exposed for preflight checks. */
export interface AuthApi {
  /**
   * Returns a valid access token, minting a new one only when the cached token is missing or
   * within 60 s of expiry. Concurrent callers share a single in-flight token request.
   */
  getAccessToken(options?: RequestOptions): Promise<AccessToken>;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

/** Money as Walmart returns it. */
export interface MoneyAmount {
  currency?: string;
  amount?: number;
}

/** Item lifecycle state. */
export type LifecycleStatus = "ACTIVE" | "ARCHIVED" | "RETIRED";

/** One item from `GET /v3/items`. `raw` carries every field Walmart sent, unmodified. */
export interface WalmartItem {
  sku: string;
  wpid?: string;
  gtin?: string;
  upc?: string;
  productName?: string;
  /** The category path as Walmart sends it: a JSON-encoded array STRING, not an array. */
  shelf?: string;
  productType?: string;
  price?: MoneyAmount;
  /** e.g. `PUBLISHED`, `UNPUBLISHED`, `IN_PROGRESS`. Free-form: Walmart adds values. */
  publishedStatus?: string;
  lifecycleStatus?: string;
  raw: Record<string, unknown>;
}

/** Query parameters for `items.list`. */
export interface ListItemsParams {
  /**
   * Opaque cursor. Pass `*` for the first page, then {@link ItemsPage.nextCursor} straight
   * back. Walmart returns the SAME cursor on every page and advances it server-side per use,
   * and returns no cursor at all on an uncursored call; prefer `offset` + `limit` for paging.
   */
  nextCursor?: string;
  sku?: string;
  gtin?: string;
  offset?: number;
  /** Page size (Walmart defaults to 20). The SDK caps it at 200, as orders enforce upstream. */
  limit?: number;
  lifecycleStatus?: LifecycleStatus;
  /** Observed: `PUBLISHED`, `UNPUBLISHED`, `SYSTEM_PROBLEM`. Free-form: Walmart adds values. */
  publishedStatus?: string;
}

/**
 * One page of items. `items.list` returns exactly ONE page (Walmart CA serves 20 by default,
 * at most 200): a catalogue larger than the page is truncated unless you page on or use
 * `items.listAll`. Check {@link ItemsPage.hasMore} to tell a complete result from a partial one.
 */
export interface ItemsPage {
  items: WalmartItem[];
  /** Total across all pages when Walmart reports it. */
  totalItems?: number;
  /**
   * `true` when more items exist beyond this page, `false` when this page reaches the end.
   * Derived from `offset`, the rows Walmart actually served and `totalItems`, so it stays right
   * when Walmart serves fewer rows than `limit`. `undefined` when it cannot be known: no
   * `totalItems` in the response, or the page was fetched with a `nextCursor` (cursor paging is
   * server-stateful; follow {@link ItemsPage.nextCursor} or use `items.listAll`).
   */
  hasMore?: boolean;
  /** Absent on the last page. */
  nextCursor?: string;
}

export interface ItemsApi {
  /** Fetches ONE page (see {@link ItemsPage}); use `listAll` to get the whole catalogue. */
  list(params?: ListItemsParams, options?: RequestOptions): Promise<ItemsPage>;
  /**
   * Walks every page, yielding items one at a time. Pages by `offset` (stateless; stops at
   * `totalItems`) unless `params.nextCursor` is given, in which case it follows the cursor.
   * `params.limit` only sets the page size, never the number of items returned.
   */
  listAll(params?: ListItemsParams, options?: RequestOptions): AsyncIterableIterator<WalmartItem>;
  get(sku: string, options?: RequestOptions): Promise<WalmartItem>;
}

// ---------------------------------------------------------------------------
// Feeds
// ---------------------------------------------------------------------------

/**
 * Feed types. `MP_ITEM_INTL` (full item setup), `MP_ITEM_MATCH` (match by GTIN) and
 * `MP_MAINTENANCE` are valid for Canada; `MP_ITEM` is US-only and `feeds.submit` rejects it
 * on a non-US market before sending. `lagtime` sets the fulfillment lag time (handling days)
 * and, unlike every other type, is sent as a plain JSON body rather than multipart.
 */
export type WalmartFeedType =
  "MP_ITEM_INTL" | "MP_ITEM_MATCH" | "MP_MAINTENANCE" | "MP_ITEM" | "lagtime";

/** Feed payload: a `Blob`, raw bytes, or a JSON-serializable object/array. */
export type FeedFile = Blob | Uint8Array | Record<string, unknown> | readonly unknown[];

export interface SubmitFeedInput {
  feedType: WalmartFeedType;
  /**
   * Sent as the multipart part named `file`. For `feedType: "lagtime"` it must be a plain
   * object (`{ LagTimeHeader: { version: "1.0" }, lagTime: [{ sku, fulfillmentLagTime }] }`)
   * and is sent as the JSON request body instead.
   */
  file: FeedFile;
  /** Multipart filename. Defaults to `feed.json`. */
  fileName?: string;
}

/** `POST /v3/feeds` acknowledges with a feed id only; processing is asynchronous. */
export interface FeedSubmitResult {
  feedId: string;
}

/** Per-item outcome inside a feed status response. */
export interface ItemIngestionStatus {
  sku?: string;
  wpid?: string;
  index?: number;
  /** `INPROGRESS` | `SUCCESS` | `DATA_ERROR` | `SYSTEM_ERROR` | `TIMEOUT_ERROR`. */
  ingestionStatus?: string;
  ingestionErrors: FeedIngestionError[];
}

export interface FeedIngestionError {
  type?: string;
  code?: string;
  description?: string;
  field?: string;
}

/** Parameters for `feeds.getStatus`. */
export interface FeedStatusParams {
  /** Include per-item `itemDetails`. Defaults to `true`. */
  includeDetails?: boolean;
  offset?: number;
  limit?: number;
}

export interface FeedStatus {
  feedId: string;
  /** `RECEIVED` | `INPROGRESS` | `PROCESSED` | `ERROR`. */
  feedStatus?: string;
  /** Not sent by `GET /v3/feeds/{feedId}` (only by the feed list); usually `undefined`. */
  feedType?: string;
  /** ISO-8601 UTC, from `feedSubmissionDate` (epoch milliseconds on the wire). */
  submittedAt?: string;
  itemsReceived?: number;
  itemsSucceeded?: number;
  itemsFailed?: number;
  itemsProcessing?: number;
  itemDetails: ItemIngestionStatus[];
  raw: Record<string, unknown>;
}

/** Parameters for `feeds.list`. */
export interface ListFeedsParams {
  /** Restricts the history to one feed type, e.g. `lagtime` or `MP_ITEM_MATCH`. */
  feedType?: string;
  offset?: number;
  /** Page size. Walmart's own default applies when omitted. */
  limit?: number;
}

/** One row of the account-wide feed history (`GET /v3/feeds`). */
export interface FeedSummary {
  feedId: string;
  /** The only place `feedType` appears: `MP_ITEM_MATCH`, `MP_ITEM_INTL`, `lagtime`, … */
  feedType?: string;
  /** `RECEIVED` | `INPROGRESS` | `PROCESSED` | `ERROR`. */
  feedStatus?: string;
  /** ISO-8601 UTC, from `feedDate` (epoch milliseconds, as a string, on the wire). */
  submittedAt?: string;
  /** ISO-8601 UTC, from `modifiedDtm`. */
  modifiedAt?: string;
  itemsReceived?: number;
  itemsSucceeded?: number;
  itemsFailed?: number;
  itemsProcessing?: number;
  fileName?: string;
  raw: Record<string, unknown>;
}

/** One page of the feed history. */
export interface FeedsPage {
  feeds: FeedSummary[];
  totalResults?: number;
  offset?: number;
  limit?: number;
}

export interface FeedsApi {
  /**
   * WRITE. Uploads a feed as `multipart/form-data` with a single part named `file` (the
   * `lagtime` feed type is the exception: a plain JSON body).
   */
  submit(input: SubmitFeedInput, options?: RequestOptions): Promise<FeedSubmitResult>;
  getStatus(
    feedId: string,
    params?: FeedStatusParams,
    options?: RequestOptions,
  ): Promise<FeedStatus>;
  /**
   * `GET /v3/feeds`: the account-wide feed history, newest first. An empty history (or a
   * `feedType` that matches nothing) is an empty page, not an error.
   */
  list(params?: ListFeedsParams, options?: RequestOptions): Promise<FeedsPage>;
}

// ---------------------------------------------------------------------------
// Lag time
// ---------------------------------------------------------------------------

/** The stored fulfillment lag time of one SKU. */
export interface LagTimeRecord {
  sku: string;
  /** Days between order and shipment; `0` means same day. */
  fulfillmentLagTime: number;
  raw: Record<string, unknown>;
}

export interface LagTimeApi {
  /**
   * `GET /v3/lagtime?sku=`. Resolves to `null` when Walmart holds no lag time for the SKU (it
   * answers `404 CONTENT_NOT_FOUND`, which is the ordinary state of a SKU whose lag time was
   * never set). A SKU that is not in the catalog at all is NOT that case: Walmart answers
   * `520 500.SYSTEM_ERROR`, which surfaces as a `WalmartApiError`. Setting a lag time is
   * a `feeds.submit` with feed type `lagtime`.
   */
  get(sku: string, options?: RequestOptions): Promise<LagTimeRecord | null>;
}

// ---------------------------------------------------------------------------
// Catalog search
// ---------------------------------------------------------------------------

/** Exactly one of `gtin`, `upc` or `query` is required. */
export interface CatalogSearchParams {
  /** A GTIN-14 (zero-pad a 12-digit UPC to 14 digits). */
  gtin?: string;
  upc?: string;
  /** Free-text search. */
  query?: string;
}

/** One hit from the Walmart.ca catalog (any seller's item, not only ours). */
export interface CatalogItem {
  itemId: string;
  title?: string;
  brand?: string;
  productType?: string;
  /** Present on text-search hits, absent on GTIN / UPC hits. */
  standardUpc?: string;
  /** Present on text-search hits. `true` for a third-party (marketplace) offer. */
  isMarketPlaceItem?: boolean;
  price?: MoneyAmount;
  imageUrls: string[];
  raw: Record<string, unknown>;
}

export interface CatalogSearchResult {
  /** Empty when nothing matches (a `200`, not a `404`). */
  items: CatalogItem[];
  relatedQueries: string[];
}

export interface CatalogApi {
  /** `GET /v3/items/walmart/search`: look a product up in the public catalog. */
  search(params: CatalogSearchParams, options?: RequestOptions): Promise<CatalogSearchResult>;
}

// ---------------------------------------------------------------------------
// Shipping templates
// ---------------------------------------------------------------------------

/** One entry of the shipping-template list. */
export interface ShippingTemplateSummary {
  id: string;
  name?: string;
  /** Seen: `DEFAULT`. */
  type?: string;
  /** Seen: `PER_SHIPMENT_PRICING`. */
  rateModelType?: string;
  /** Seen: `ACTIVE`. */
  status?: string;
  isMigrated?: boolean;
}

export interface ShippingTemplatesPage {
  totalRecords?: number;
  templates: ShippingTemplateSummary[];
}

/** One shipping method of a template, with its per-region configurations. */
export interface ShippingTemplateMethod {
  /** Seen: `STANDARD`. */
  shipMethod?: string;
  status?: string;
  /** Regions, transit times and charges; the tree is deep and left as the wire sends it. */
  configurations: Record<string, unknown>[];
}

/** A full shipping template. */
export interface ShippingTemplate extends ShippingTemplateSummary {
  shippingMethods: ShippingTemplateMethod[];
  createdBy?: string;
  modifiedBy?: string;
  /** ISO-8601 UTC, from epoch milliseconds. */
  createdAt?: string;
  modifiedAt?: string;
  raw: Record<string, unknown>;
}

/** `DEFAULT` cannot be created, deleted or disabled, and a template's type cannot change. */
export type ShippingTemplateType = "DEFAULT" | "CUSTOM";

export type ShippingRateModelType = "TIERED_PRICING" | "PER_SHIPMENT_PRICING";

/**
 * One shipping method in an update body. Keys beyond the three typed here are sent as given, so
 * a method read from Walmart round-trips unchanged.
 */
export interface UpdateShippingTemplateMethod {
  shipMethod: string;
  status?: string;
  /** Regions, transit times and charges, exactly as `getTemplate` returned them. */
  configurations: Record<string, unknown>[];
  [key: string]: unknown;
}

/**
 * Body for `shipping.updateTemplate`. Walmart replaces the whole template, so send the
 * complete template, not a patch: start from `shippingTemplateToUpdateInput`.
 */
export interface UpdateShippingTemplateInput {
  /** Defaults to the `templateId` argument; any other value is rejected locally. */
  id?: string;
  /**
   * Walmart requires template names to be unique per seller (case-insensitive, at most 25
   * letters, digits and spaces). Resending a template's own current name was answered
   * `400 INVALID_REQUEST_CONTENT.GMP_SHIPPING_TEMPLATE_API` ("name already used") on Walmart
   * Canada on 2026-11-29: see `docs/research/walmart-api-contracts.md`.
   */
  name: string;
  type: ShippingTemplateType;
  rateModelType: ShippingRateModelType;
  status?: string;
  shippingMethods: UpdateShippingTemplateMethod[];
}

/** What `shipping.updateTemplate` returns once Walmart accepts the update. */
export interface UpdateShippingTemplateResult {
  templateId: string;
  /** HTTP status, `200`. */
  status: number;
  /** The template as Walmart echoed it, when the response body carried one. */
  template?: ShippingTemplate;
  correlationId: string;
  raw: unknown;
}

export interface ShippingApi {
  /** `GET /v3/settings/shipping/templates`. */
  listTemplates(options?: RequestOptions): Promise<ShippingTemplatesPage>;
  /** `GET /v3/settings/shipping/templates/{templateId}`. */
  getTemplate(templateId: string, options?: RequestOptions): Promise<ShippingTemplate>;
  /**
   * WRITE. `PUT /v3/settings/shipping/templates/{templateId}`: replaces the template. Sent
   * exactly once, never retried. When the outcome is unknown (timeout, dropped connection,
   * `5xx`) it throws `WalmartIndeterminateWriteError`: read the template back with
   * `getTemplate` before sending again. Verify even a `200` by reading the template back.
   */
  updateTemplate(
    templateId: string,
    input: UpdateShippingTemplateInput,
    options?: RequestOptions,
  ): Promise<UpdateShippingTemplateResult>;
}

// ---------------------------------------------------------------------------
// Reports (read side only)
// ---------------------------------------------------------------------------

/** Parameters for `reports.list`. */
export interface ListReportsParams {
  /** e.g. `BUYBOX`, `ITEM_CA`. */
  reportType?: string;
  limit?: number;
  page?: number;
}

/** One report request, as listed or fetched by id. */
export interface ReportRequest {
  requestId: string;
  /** Seen: `READY`. Others are Walmart's (`RECEIVED`, `INPROGRESS`, `ERROR`: **ASSUMPTION**). */
  requestStatus?: string;
  reportType?: string;
  reportVersion?: string;
  /** ISO-8601 UTC, when Walmart sends a parseable date. */
  submittedAt?: string;
  raw: Record<string, unknown>;
}

export interface ReportsPage {
  page?: number;
  totalCount?: number;
  limit?: number;
  requests: ReportRequest[];
}

/** Where a READY report can be downloaded from. */
export interface ReportDownload {
  requestId: string;
  requestStatus?: string;
  /**
   * A short-lived, pre-signed URL. Treat it as a credential: do not log it. This SDK never
   * fetches it for you; a plain `fetch(downloadUrl)` returns the file.
   */
  downloadUrl: string;
  /** ISO-8601 UTC, when the URL stops working. */
  expiresAt?: string;
  raw: Record<string, unknown>;
}

export interface ReportsApi {
  /** `GET /v3/reports/reportRequests`: the report requests the seller has made. */
  list(params?: ListReportsParams, options?: RequestOptions): Promise<ReportsPage>;
  /** `GET /v3/reports/reportRequests/{requestId}`. An unknown or expired id answers `404`. */
  get(requestId: string, options?: RequestOptions): Promise<ReportRequest>;
  /** `GET /v3/reports/downloadReport?requestId=`: the pre-signed download link. */
  getDownload(requestId: string, options?: RequestOptions): Promise<ReportDownload>;
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

export interface InventoryQuantity {
  /** Walmart's unit of measure; `EACH` for everything this SDK supports. */
  unit: string;
  amount: number;
}

export interface InventoryRecord {
  sku: string;
  quantity: InventoryQuantity;
  raw: Record<string, unknown>;
}

export interface UpdateInventoryInput {
  sku: string;
  /** Non-negative integer. */
  amount: number;
  /** Defaults to `EACH`. */
  unit?: string;
}

export interface InventoryApi {
  get(sku: string, options?: RequestOptions): Promise<InventoryRecord>;
  /** WRITE. Sets the on-hand quantity for one SKU. */
  update(input: UpdateInventoryInput, options?: RequestOptions): Promise<InventoryRecord>;
}

// ---------------------------------------------------------------------------
// Price
// ---------------------------------------------------------------------------

/** Header block of the CA/MX/CL price payload. Defaults come from the client's market. */
export interface PriceFeedHeader {
  mart: string;
  /** A language tag or a list of them; the Canadian spec lists `["en", "fr"]`. */
  locale: string | string[];
  version: string;
  businessUnit?: string;
  tenant?: string;
}

export interface PriceUpdateItem {
  sku: string;
  price: number;
  msrp?: number;
}

export interface PriceUpdateInput {
  /** Up to `PRICE_MAX_ITEMS`; sent as one request per item, in order. */
  items: PriceUpdateItem[];
  /** Overrides for the generated {@link PriceFeedHeader}. */
  header?: Partial<PriceFeedHeader>;
}

/**
 * `POST /v3/price` answers synchronously with an ingestion report (`feedStatus`, counts,
 * `itemDetails`); there is no `feedId` to poll. A rejection can still arrive as HTTP 200 with
 * only a top-level `ingestionErrors` block (e.g. `PDR-0016`), so check
 * {@link PriceUpdateResult.ingestionErrors} and {@link PriceUpdateResult.itemsFailed} before
 * assuming the price changed. With several items the counts and `itemDetails` are summed
 * across the per-item requests and `raw` is `{ responses }`.
 */
export interface PriceUpdateResult {
  /** Only ever set by a feed-shaped answer; the single-item endpoint returns none. */
  feedId?: string;
  /** `PROCESSED` for an item the endpoint handled; the last request's value when batched. */
  feedStatus?: string;
  /** Top-level ingestion errors (e.g. `PDR-0016`); empty when the call was accepted. */
  ingestionErrors: FeedIngestionError[];
  itemsReceived?: number;
  itemsSucceeded?: number;
  itemsFailed?: number;
  itemDetails: ItemIngestionStatus[];
  raw: Record<string, unknown>;
}

export interface PriceApi {
  /** WRITE. Sets the price of up to `PRICE_MAX_ITEMS` SKUs, one request per SKU. */
  update(input: PriceUpdateInput, options?: RequestOptions): Promise<PriceUpdateResult>;
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

export type OrderStatus =
  "CREATED" | "ACKNOWLEDGED" | "SHIPPED" | "DELIVERED" | "CANCELLED" | "REFUND";

/** One refund charge on an order line, as an order read reports it. */
export interface OrderLineRefundCharge {
  /** Walmart's refund reason, when the read carries it. */
  reason?: string;
  chargeType?: string;
  chargeName?: string;
  currency?: string;
  /** Signed as Walmart sends it: a refund is negative. */
  amount?: number;
  taxName?: string;
  /** Signed as Walmart sends it: a refund is negative. */
  taxAmount?: number;
}

export interface OrderLine {
  lineNumber?: string;
  sku?: string;
  productName?: string;
  quantityAmount?: number;
  status?: string;
  /**
   * Refund charges recorded on the line; empty when none. Walmart's refund POST answers with
   * `refund: null`, so this fills in only on a later `orders.get`.
   */
  refunds: OrderLineRefundCharge[];
  raw: Record<string, unknown>;
}

export interface WalmartOrder {
  purchaseOrderId: string;
  customerOrderId?: string;
  customerEmailId?: string;
  /** Walmart sends epoch milliseconds; converted to an ISO-8601 UTC string. */
  orderDate?: string;
  shippingMethod?: string;
  orderLines: OrderLine[];
  raw: Record<string, unknown>;
}

export interface ListOrdersParams {
  /**
   * ISO-8601 UTC, e.g. `2026-08-12T00:00:00Z`. Optional: without it Walmart applies its own
   * default window, which returns fewer orders than an explicit wide range.
   */
  createdStartDate?: string;
  createdEndDate?: string;
  status?: OrderStatus;
  /** Walmart caps this at 200. */
  limit?: number;
  nextCursor?: string;
  /** e.g. `SellerFulfilled`. */
  shipNodeType?: string;
  purchaseOrderId?: string;
  customerOrderId?: string;
  sku?: string;
}

export interface OrdersPage {
  orders: WalmartOrder[];
  totalCount?: number;
  nextCursor?: string;
}

/** One tracked package for `orders.ship`. */
export interface ShipmentLine {
  lineNumber: string;
  /** Defaults to the line's ordered quantity when omitted by Walmart. */
  quantity?: number;
  /** ISO-8601 UTC. Defaults to now. */
  shipDateTime?: string;
  carrier: string;
  /** Required when `carrier` is `OTHER`. */
  otherCarrier?: string;
  methodCode?: string;
  trackingNumber: string;
  trackingUrl?: string;
  /**
   * ISO 3166-1 alpha-2 country the package ships from. Walmart Canada rejects a shipment
   * without it (`400.INVALID_UPDATE_PAYLOAD` "Invalid Ship From Country"). Defaults to the
   * client's market country (`ca` -> `"CA"`).
   */
  shipFromCountry?: string;
}

export interface ShipOrderInput {
  lines: ShipmentLine[];
}

export interface CancelOrderInput {
  /** Line numbers to cancel. */
  lineNumbers: string[];
  /** Walmart's cancellation reason code. Defaults to `CANCEL_BY_SELLER`. */
  reason?: string;
}

/**
 * Refund reasons Walmart documents for `orderRefund`. Only `ItemNotReceivedByCustomer` has
 * been exercised against Walmart Canada (2026-12-03); the rest come from the US and Global
 * reference pages.
 */
export type RefundReason =
  | "BillingError"
  | "TaxExemptCustomer"
  | "ItemNotAsAdvertised"
  | "IncorrectItemReceived"
  | "CancelledYetShipped"
  | "ItemNotReceivedByCustomer"
  | "IncorrectShippingPrice"
  | "DamagedItem"
  | "DefectiveItem"
  | "CustomerChangedMind"
  | "CustomerReceivedItemLate";

/** `PRODUCT` refunds the item price; `SHIPPING` refunds the shipping charge. */
export type RefundChargeType = "PRODUCT" | "SHIPPING";

/** The tax that was charged on a refunded charge. */
export interface RefundTaxInput {
  /** Defaults to `TAX`, the name Walmart Canada reports on the order's own charge. */
  taxName?: string;
  /** Tax to give back, as a POSITIVE number (the SDK negates it). `0` omits the tax block. */
  amount: number;
}

/** One charge to give back on a line. */
export interface RefundChargeInput {
  chargeType: RefundChargeType;
  /** Defaults to `ItemPrice` for `PRODUCT` and `Shipping` for `SHIPPING`. */
  chargeName?: string;
  /**
   * Amount to give back, as a POSITIVE number with at most two decimals (the SDK sends it
   * negative, as Walmart requires), and at least one cent. It may not exceed what was charged
   * for the line; the SDK checks that when you pass the order read with `orders.get` as
   * {@link RefundRequestOptions.order}.
   */
  amount: number;
  tax?: RefundTaxInput;
}

export interface RefundLineInput {
  lineNumber: string;
  reason: RefundReason;
  /** Free text recorded with the refund. */
  comments?: string;
  /** At least one charge. Refund `ItemPrice` with its embedded tax; see `buildFullRefund`. */
  charges: RefundChargeInput[];
}

export interface RefundOrderInput {
  /**
   * The purchase order these amounts were built for. `orders.buildFullRefund` always sets it,
   * and `orders.refund` refuses to send when it differs from the order id being refunded, so
   * one order's amounts can never be posted to another. A hand-built input may leave it out,
   * which skips that check.
   */
  purchaseOrderId?: string;
  lines: RefundLineInput[];
  /** ISO 4217 currency of every amount. Defaults to the client market's currency (`ca` -> CAD). */
  currency?: string;
}

/**
 * Walmart accepted the refund (HTTP 200). The response normally still shows `refund: null`
 * on every line, so a 200 is NOT proof the money moved: read the order back with
 * `orders.get` and check each line's `refunds` before telling anyone it is done.
 */
/** Safety rails for `orders.refund`, on top of the usual per-request options. */
export interface RefundRequestOptions extends RequestOptions {
  /**
   * Hard ceiling, in the order currency, on the total (amounts plus tax) this call may give
   * back. A larger request throws `WalmartValidationError` before anything is sent.
   */
  maxAmount?: number;
  /**
   * The order as read with `orders.get`. When given, `orders.refund` verifies it is the same
   * purchase order, that every refunded line exists, and that no charge (amount or tax, plus
   * anything already refunded on the line) exceeds what was charged. Nothing is sent otherwise.
   */
  order?: WalmartOrder;
}

export interface RefundOrderResult {
  purchaseOrderId: string;
  /** HTTP status, `200`. */
  status: number;
  /** The order Walmart echoed back, when the body carried one. */
  order?: WalmartOrder;
  /** Lines whose echoed order already lists refund charges. Normally empty: see above. */
  refundedLines: Array<{ lineNumber?: string; refunds: OrderLineRefundCharge[] }>;
  /** Sum of every amount and tax this call asked Walmart to give back (positive). */
  requestedTotal: number;
  currency: string;
  correlationId: string;
  raw: unknown;
}

export interface OrdersApi {
  list(params?: ListOrdersParams, options?: RequestOptions): Promise<OrdersPage>;
  /** Walks every page via `nextCursor`, yielding orders one at a time. */
  listAll(params?: ListOrdersParams, options?: RequestOptions): AsyncIterableIterator<WalmartOrder>;
  get(purchaseOrderId: string, options?: RequestOptions): Promise<WalmartOrder>;
  /** WRITE. Moves an order from `CREATED` to `ACKNOWLEDGED`. */
  acknowledge(purchaseOrderId: string, options?: RequestOptions): Promise<WalmartOrder>;
  /** WRITE. Attaches tracking and moves lines to `SHIPPED`. */
  ship(
    purchaseOrderId: string,
    input: ShipOrderInput,
    options?: RequestOptions,
  ): Promise<WalmartOrder>;
  /** WRITE. Cancels the given lines. */
  cancel(
    purchaseOrderId: string,
    input: CancelOrderInput,
    options?: RequestOptions,
  ): Promise<WalmartOrder>;
  /**
   * WRITE, MONEY. `POST /v3/orders/{purchaseOrderId}/refund`: gives money back to the buyer.
   * Irreversible. Sent exactly once and never retried, whatever the failure. When the outcome
   * is unknown (timeout, dropped connection, caller abort, `5xx`) it throws
   * `WalmartIndeterminateWriteError`: read the order with `orders.get` and look at each
   * line's `refunds` BEFORE sending again, or the buyer is refunded twice. No error it throws
   * ever has `retryable: true`.
   */
  refund(
    purchaseOrderId: string,
    input: RefundOrderInput,
    options?: RefundRequestOptions,
  ): Promise<RefundOrderResult>;
  /**
   * PURE (no request). Builds the `refund` input that gives back one whole line of an order
   * read with `orders.get`: its `ItemPrice` charge with the embedded tax, plus the
   * `SHIPPING` charge when the line has one. It refuses a line that already carries a refund
   * or is cancelled, and ignores the derived echo rows (`ITEM_PRICE_AFTER_DISCOUNT`, `TAX`)
   * that would double the refund if sent.
   */
  buildFullRefund(order: WalmartOrder, lineNumber: string, reason: RefundReason): RefundOrderInput;
}

// ---------------------------------------------------------------------------
// Insights (read side)
// ---------------------------------------------------------------------------

/** Parameters for `insights.listUnpublishedItems`. */
export interface ListUnpublishedItemsParams {
  /** `YYYY-MM-DD`. Required by Walmart: without a date range the call answers `400`. */
  fromDate: string;
  /** `YYYY-MM-DD`. */
  toDate?: string;
  /** Only items unpublished for this reason (e.g. `REASONABLE_PRICE_NOT_SATISFIED`). */
  unpublishedReasonCode?: string;
  offerLifecycleStatus?: LifecycleStatus;
  /** Walmart documents a default of `true` for this filter. Sent only when set. */
  marketTrending?: boolean;
  /** Walmart documents a default of `true` for this filter. Sent only when set. */
  itemsWithInventory?: boolean;
  /** Page size. Walmart's default is 20; `200` was accepted live. */
  limit?: number;
  /** Opaque cursor from a previous page's `nextCursor`. */
  nextCursor?: string;
}

/** One unpublished item and why Walmart pulled it. */
export interface UnpublishedItem {
  sku: string;
  itemId?: string;
  offerId?: string;
  productId?: string;
  productName?: string;
  upc?: string;
  gtin?: string;
  price?: MoneyAmount;
  /** `YYYY-MM-DD`. */
  unpublishedDate?: string;
  /**
   * Reason codes (e.g. `REASONABLE_PRICE_NOT_SATISFIED`). Walmart sends one string
   * (`unpublishReasons`); a comma-separated string is split into several codes.
   */
  reasons: string[];
  lifecycleStatus?: string;
  customerRating?: number;
  pageViews?: number;
  raw: Record<string, unknown>;
}

export interface UnpublishedItemsPage {
  items: UnpublishedItem[];
  /** Total unpublished items matching the filters, when Walmart reports it. */
  totalCount?: number;
  /** Present only when Walmart returned a cursor for a further page. */
  nextCursor?: string;
  /**
   * True when Walmart reports more items than this page holds but sent no cursor to reach
   * them: raise `limit` (or narrow the date range) rather than assume the list is complete.
   */
  truncated: boolean;
}

/** Everything `insights.collectUnpublishedItems` gathered. */
export interface UnpublishedItemsResult {
  items: UnpublishedItem[];
  /** Total Walmart reported for the filters, when it reported one. */
  totalCount?: number;
  /**
   * True when the list is known to be incomplete: Walmart counted more items than were
   * gathered, or the walk had to stop on an empty page or a repeated cursor while Walmart was
   * still offering one. Narrow the date range or filter by reason, then collect again.
   */
  truncated: boolean;
}

export interface InsightsApi {
  /**
   * `GET /v3/insights/items/unpublished/items`: why each unpublished item was pulled. The Items
   * API does not carry this on Walmart Canada.
   */
  listUnpublishedItems(
    params: ListUnpublishedItemsParams,
    options?: RequestOptions,
  ): Promise<UnpublishedItemsPage>;
  /**
   * Walks every page via `nextCursor`, yielding items one at a time. If a page fails it throws
   * `WalmartPartialResultError` carrying the items gathered so far and the cursor to resume
   * from. It cannot report `truncated` (an iterator has no result slot); use
   * {@link InsightsApi.collectUnpublishedItems} when completeness matters.
   */
  listAllUnpublishedItems(
    params: ListUnpublishedItemsParams,
    options?: RequestOptions,
  ): AsyncIterableIterator<UnpublishedItem>;
  /**
   * Walks every page and returns the whole list with its `truncated` flag. A failure part-way
   * throws `WalmartPartialResultError` with the items so far and `resumeCursor`.
   */
  collectUnpublishedItems(
    params: ListUnpublishedItemsParams,
    options?: RequestOptions,
  ): Promise<UnpublishedItemsResult>;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/** The object returned by {@link createWalmartClient}. */
export interface WalmartClient {
  readonly market: WalmartMarket;
  readonly auth: AuthApi;
  readonly items: ItemsApi;
  readonly feeds: FeedsApi;
  readonly inventory: InventoryApi;
  readonly price: PriceApi;
  readonly orders: OrdersApi;
  readonly lagTime: LagTimeApi;
  readonly catalog: CatalogApi;
  readonly shipping: ShippingApi;
  readonly reports: ReportsApi;
  readonly insights: InsightsApi;
}
