# Walmart Marketplace Global API — verified wire contracts

**Scope:** the Global Marketplace API as used by **Walmart Canada** sellers (`WM_MARKET: ca`).
Mexico (`mx`) and Chile (`cl`) share the same surface; the US (`us`) differs in several places
and those differences are called out.

**Source:** `developer.walmart.com` → Global Marketplace API reference, read **2026-09-11**.

**Live verification.** Every read the SDK wraps (token, items list/get, inventory get, orders
list/get, feed status) was exercised against the production Walmart Canada account on
**2026-10-10** (GET requests plus the token call only) and is marked **VERIFIED 2026-10-10
(live)** below.

**Write verification (2026-10-10, from past ops writes).** No write was made to verify the
contract. Instead, the request and response of writes the operator had already made (with
authorization) through this SDK and small helper scripts between 2026-09-16 and 2026-10-10 were
compared with the SDK, and rows are marked **VERIFIED 2026-10-10 (from live ops writes, <date
of the write>)**. Verified that way: `feeds.submit` for `MP_ITEM_MATCH` v1.06 and
`MP_ITEM_INTL` v3.16, the `lagtime` feed, and `inventory.update`. `price.update` was exercised
but only ever answered with a failure (`PDR-0016`, §8). `orders.acknowledge` / `ship` / `cancel`
were never called and stay **ASSUMPTION**. The three operations added on 2026-12-18 (§13) are
marked there fact by fact as **DOC-CITED**, **LIVE-OBSERVED** (from a past ops script run by the
owner) or **ASSUMPTION**; none was called while they were built.

**How to read this document.** Anything not explicitly marked **ASSUMPTION** was taken from
that reference. **ASSUMPTION** means the SDK sends a shape that the reference did not fully
specify for Canada: it is the best available reading, it has not been confirmed against a live
CA account, and it is the first thing to check when a call fails. Confirming one is a two-line
change: delete the marker and note the date and the response you saw.

This document is a **binding contract**. Adding an endpoint to the SDK means extending this
document in the same change, citing the reference page and the date.

---

## 1. Origins and versioning

| Environment | Origin                                |
| ----------- | ------------------------------------- |
| Production  | `https://marketplace.walmartapis.com` |
| Sandbox     | `https://sandbox.walmartapis.com`     |

Every path lives under `/v3`. The SDK stores the origin with any trailing slash removed and
joins absolute operation paths onto it (`packages/sdk/src/client/config.ts`).

`WM_MARKET` accepts `us`, `ca`, `mx`, `cl`. The SDK defaults to `ca`.

## 2. Authentication — `POST /v3/token`

Request:

| Part                    | Value                                 |
| ----------------------- | ------------------------------------- |
| Method + path           | `POST /v3/token`                      |
| `Authorization`         | `Basic base64(clientId:clientSecret)` |
| `Content-Type`          | `application/x-www-form-urlencoded`   |
| `Accept`                | `application/json`                    |
| `WM_SVC.NAME`           | your integration name                 |
| `WM_QOS.CORRELATION_ID` | a fresh UUID v4                       |
| `WM_MARKET`             | `ca`                                  |
| Body                    | `grant_type=client_credentials`       |

`WM_GLOBAL_VERSION` is **not** sent on the token call.

Response:

```json
{ "access_token": "…", "token_type": "Bearer", "expires_in": 900 }
```

**VERIFIED 2026-10-10 (live):** `200`, body keys exactly `access_token`, `token_type`
(`Bearer`), `expires_in` (`900`).

`expires_in` is seconds; 900 (15 minutes) in practice. The SDK converts it to an absolute
expiry using the injected clock, caches the token, and refreshes when fewer than 60 s remain
(`TOKEN_REFRESH_SKEW_MS`). Concurrent callers share one in-flight token request — see
[ADR 0002](../adr/0002-token-cache.md).

**Classification: READ.** The call is a POST but mints a short-lived credential and changes
nothing on the seller account. `src/operations.ts` records it as `access: "read"` for exactly
this reason, and the live read-only guard depends on that distinction.

## 3. Headers on every other call

| Header                  | Value                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------- |
| `WM_SEC.ACCESS_TOKEN`   | the bearer token from §2                                                                |
| `WM_QOS.CORRELATION_ID` | a **fresh** UUID v4 per request                                                         |
| `WM_SVC.NAME`           | your integration name                                                                   |
| `WM_MARKET`             | `ca`                                                                                    |
| `WM_GLOBAL_VERSION`     | `3.1`                                                                                   |
| `Accept`                | `application/json`                                                                      |
| `Content-Type`          | `application/json` for JSON bodies; unset for multipart (the boundary is `fetch`'s job) |

Omitting `WM_GLOBAL_VERSION` silently routes the request to the US-shaped contract, which is
why the SDK pins it as a constant rather than an option.

**VERIFIED 2026-10-10 (live), header behaviour on `GET /v3/items`** (the account has a
non-empty catalog, so the difference is visible):

| Variation                     | Result                                                                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| all headers as above          | `200`                                                                                                                                              |
| no `WM_GLOBAL_VERSION`        | `404 CONTENT_NOT_FOUND.GMP_ITEM_QUERY_API` — the request is served by the US contract, which has no items for this seller                          |
| no `WM_SVC.NAME`              | `400`, `{ "error": [{ "code": "400", "field": "WM_SVC.NAME", "description": "WM_SVC.NAME set blank or null", … }] }`                               |
| no `WM_QOS.CORRELATION_ID`    | `200` — not enforced; the SDK still sends a fresh one per request for traceability                                                                 |
| invalid `WM_SEC.ACCESS_TOKEN` | `401`, `{ "error": [{ "code": "UNAUTHORIZED.GMP_GATEWAY_API", "field": "UNAUTHORIZED", "description": "Unauthorized", … }] }` → `WalmartAuthError` |

Responses are `application/json`. No other header was needed for any read below.

## 4. Read / write classification

Classification is by **effect**, not by HTTP verb. This table is mirrored machine-readably in
`packages/sdk/src/operations.ts`, which `scripts/check-live-readonly.ts` imports to derive the
forbidden tokens for the live suite. Change one and the other follows.

| Operation id                    | Method | Path                                           | Access    |
| ------------------------------- | ------ | ---------------------------------------------- | --------- |
| `auth.token`                    | POST   | `/v3/token`                                    | **read**  |
| `items.list`                    | GET    | `/v3/items`                                    | read      |
| `items.get`                     | GET    | `/v3/items/{sku}`                              | read      |
| `feeds.submit`                  | POST   | `/v3/feeds`                                    | **write** |
| `feeds.getStatus`               | GET    | `/v3/feeds/{feedId}`                           | read      |
| `feeds.list`                    | GET    | `/v3/feeds`                                    | read      |
| `lagTime.get`                   | GET    | `/v3/lagtime`                                  | read      |
| `catalog.search`                | GET    | `/v3/items/walmart/search`                     | read      |
| `shipping.listTemplates`        | GET    | `/v3/settings/shipping/templates`              | read      |
| `shipping.getTemplate`          | GET    | `/v3/settings/shipping/templates/{templateId}` | read      |
| `reports.list`                  | GET    | `/v3/reports/reportRequests`                   | read      |
| `reports.get`                   | GET    | `/v3/reports/reportRequests/{requestId}`       | read      |
| `reports.getDownload`           | GET    | `/v3/reports/downloadReport`                   | read      |
| `inventory.get`                 | GET    | `/v3/inventory`                                | read      |
| `inventory.update`              | PUT    | `/v3/inventory`                                | **write** |
| `price.update`                  | POST   | `/v3/price`                                    | **write** |
| `orders.list`                   | GET    | `/v3/orders`                                   | read      |
| `orders.get`                    | GET    | `/v3/orders/{purchaseOrderId}`                 | read      |
| `orders.acknowledge`            | POST   | `/v3/orders/{purchaseOrderId}/acknowledge`     | **write** |
| `orders.ship`                   | POST   | `/v3/orders/{purchaseOrderId}/shipping`        | **write** |
| `orders.cancel`                 | POST   | `/v3/orders/{purchaseOrderId}/cancel`          | **write** |
| `orders.refund`                 | POST   | `/v3/orders/{purchaseOrderId}/refund`          | **write** |
| `shipping.updateTemplate`       | PUT    | `/v3/settings/shipping/templates/{templateId}` | **write** |
| `insights.listUnpublishedItems` | GET    | `/v3/insights/items/unpublished/items`         | read      |

Note the trap: `/v3/inventory` is a read on GET and a write on PUT, and
`/v3/settings/shipping/templates/{templateId}` is a read on GET and a write on PUT. Never classify an
operation here by looking at the URL alone.

## 5. Items — `GET /v3/items`

Query parameters: `nextCursor`, `sku`, `gtin`, `offset`, `limit`, `lifecycleStatus`,
`publishedStatus`. Rate limit 300 TPM.

**VERIFIED 2026-10-10 (live)** — response (values replaced with placeholders):

```json
{
  "totalItems": 45,
  "ItemResponse": [
    {
      "mart": "WALMART_CA",
      "sku": "SKU-1",
      "wpid": "0RCJ4C…",
      "upc": "012345678905",
      "gtin": "00012345678905",
      "productName": "…",
      "shelf": "[\"Root\",\"Electronics\",\"Computer Components\",\"RAM\"]",
      "productType": "RAM Memory",
      "price": { "currency": "CAD", "amount": 19.99 },
      "publishedStatus": "PUBLISHED",
      "lifecycleStatus": "ACTIVE"
    }
  ]
}
```

- `price` is flat `{ currency, amount }` with `amount` a JSON **number**.
- `shelf` is a JSON-encoded array **string**, not an array. `upc` is 11–12 digits, `gtin` 14.
- `mart` is extra (always `WALMART_CA` here); it stays reachable through `raw`.
- There is **no** `nextCursor` key unless the request itself carried a `nextCursor` parameter.
- `lifecycleStatus` is `ACTIVE` | `ARCHIVED` | `RETIRED`; `RETIRED` (and any filter that
  matches nothing) answers the `404` below.

### Pagination — VERIFIED 2026-10-10 (live)

| Style  | Behaviour                                                                                                                                                                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| offset | `limit` + `offset` is stateless and deterministic: with `limit=20`, offsets 0/20/40 returned 20/20/5 distinct items (45 total, `totalItems: 45` on every page). An offset past the end is the `404 CONTENT_NOT_FOUND` below. Default page size with no `limit` is 20.     |
| cursor | `nextCursor=*` requests the first page and the response then carries `nextCursor` — a UUID that is **the same value on every page** and **advances server-side each time it is used** (sending it twice returned two different pages). The last page has no `nextCursor`. |

Consequences, all implemented in `items.listAll`:

- walking by cursor cannot use "I have seen this cursor before" as a stop signal (page 2 repeats
  page 1's cursor), and an uncursored call returns no cursor to follow at all — so `listAll`
  pages by **offset** and stops at `totalItems` (or on the empty-result `404`);
- a cursor-started walk (`nextCursor: "*"`) stops when `nextCursor` disappears, or when a page
  yields no SKU it has not already yielded (a cursor that stopped advancing);
- the cursor is stateful, so two concurrent cursor walks of the same query would steal pages
  from each other. Prefer offsets.

`limit`: `limit=500` was **accepted** (returned all 45). The SDK still rejects `limit > 200`
locally — that is the value the orders API enforces (§9) and a conservative choice here; Walmart's
real ceiling for items is **ASSUMPTION** (not probed beyond 500 on a 45-item catalog).

**VERIFIED 2026-12-25 (live, read-only) — `items.list` is ONE page.** On a 59-60 item catalogue:
an uncursored call with no `limit` returned **20** items with `totalItems` = the whole catalogue;
`limit=200` returned every item in one page; `offset=50` returned the remaining 9-10;
`items.listAll` returned every item (all unique) for `limit` 1 / 20 / 50 / 200 / unset and for a
`nextCursor: "*"` start. A report of "50 of 59 items" therefore came from a single-page read
(`items.list({ limit: 50 })`, or a wrapper that did not page on), not from `listAll`. Nothing in
the walk was wrong; the gap was that a partial page looked identical to a complete one, which
is why `ItemsPage.hasMore` exists (`offset` + rows Walmart actually served `< totalItems`;
`undefined` without `totalItems` or under a cursor). Items now also carry `itemId` (string); it
stays in `raw`.

Official reference, checked 2026-12-25 (https://developer.walmart.com/ca-marketplace/reference/getallitems):
`limit` "Defaults to 20 ... cannot be more than 50" and `offset` "Defaults to 0 ... can only be
used when `includeDetails` is set to true"; `nextCursor` "Defaults to `*` ... used for pagination
when more than 200 items are retrieved". The live behaviour above differs from the reference
(`limit=200` is honoured, `offset` works without `includeDetails`), so the live behaviour is what
the SDK follows. **ASSUMPTION:** the documented 50-item ceiling and `includeDetails` gate may be
enforced on other accounts or later; `listAll` is robust to a server that serves fewer rows than
`limit` (it advances by rows served, not rows requested) and is covered by a mocked test.

**No unpublish-reason field on items.** The `GET /v3/items` entry carries only `mart`, `sku`,
`wpid`, `upc`, `gtin`, `productName`, `shelf`, `productType`, `price`, `publishedStatus`,
`lifecycleStatus` and `itemId`; an `UNPUBLISHED` or `SYSTEM_PROBLEM` item does not say why. The
reason comes from the Insights API (`insights.listUnpublishedItems`).

`publishedStatus` values accepted as filters and returning rows: `PUBLISHED`, `UNPUBLISHED`,
`SYSTEM_PROBLEM`. **ASSUMPTION — full enum:** the set is not exhaustive (the reference does not
list one), so the SDK types it as a free-form string rather than a union that would reject a
value Walmart adds later.

### Cursor form (orders) — VERIFIED 2026-10-10 (live)

Orders hand back `meta.nextCursor` as a ready-made query string
(`?limit=1&hasMoreElements=true&soIndex=…&poIndex=…&orgId=…&partnerId=…`); following it
verbatim returned the next order and the final page had no `nextCursor`. The SDK merges a value
starting with `?` into the URL verbatim and sends anything else as the `nextCursor` parameter
(`applyCursor` in `src/client/http.ts`). It never parses the cursor's contents.

### Empty catalog answers `404`, not an empty list — **VERIFIED 2026-09-16**

A query that matches nothing — including the entirely ordinary case of a seller who has not
listed anything yet — fails with HTTP `404` rather than returning `{"ItemResponse": []}`.
Captured verbatim from production against the Devino CA account:

```json
{
  "error": [
    {
      "code": "CONTENT_NOT_FOUND.GMP_ITEM_QUERY_API",
      "field": "404_NOT_FOUND",
      "description": "No Items found for the input parameters.",
      "info": "Requested content could not be found.",
      "severity": "INFO",
      "category": "APPLICATION",
      "causes": [],
      "errorIdentifiers": {}
    }
  ]
}
```

Note `severity: "INFO"` — Walmart itself does not grade this as an error. `items.list`
therefore maps any `404` whose code starts with `CONTENT_NOT_FOUND` onto an empty page
(`{ items: [], totalItems: 0 }`), and `items.listAll` terminates cleanly on it. Every other
`404` still throws, so a wrong path or a stale cursor is not silently swallowed.

This also fixes the error envelope for the items API: the live shape is `{ "error": [...] }`
(singular `error`). Other APIs use other envelopes — see §10.

**Re-verified 2026-10-10 (live)** on an account that now has a catalog: the same `404` answers
an offset past the end, a `lifecycleStatus=RETIRED` filter with no matches, and
`GET /v3/items/{sku}` for an unknown SKU. For the single-SKU call it is not mapped to an empty
result — `items.get` throws `WalmartApiError` (`status: 404`, `upstreamCode:
CONTENT_NOT_FOUND.GMP_ITEM_QUERY_API`).

`GET /v3/items/{sku}` — **VERIFIED 2026-10-10 (live)** — returns the list envelope with a single
entry: `{ "ItemResponse": [ {…} ], "totalItems": 1 }`. The same holds for `?sku=` and `?gtin=`
filters on the list call. **ASSUMPTION:** some accounts might return the bare item object
instead; that form was never observed, but the SDK still accepts both.

`POST /v3/items/spec` (spec download) is **US-only** and deliberately not implemented.

## 6. Feeds — `POST /v3/feeds`

| Part           | Value                                                   |
| -------------- | ------------------------------------------------------- |
| Method + path  | `POST /v3/feeds?feedType=<type>`                        |
| `Content-Type` | `multipart/form-data` (boundary set by the HTTP client) |
| Body           | one part named **`file`**, holding the JSON feed        |

Limits: 10,000 items and 25 MB per feed.

Feed types valid for Canada:

| Feed type        | Purpose                                  | Markets     |
| ---------------- | ---------------------------------------- | ----------- |
| `MP_ITEM_INTL`   | full item setup                          | CA, MX, CL  |
| `MP_ITEM_MATCH`  | match an existing catalogue item by GTIN | global      |
| `MP_MAINTENANCE` | maintain existing items                  | global      |
| `MP_ITEM`        | full item setup                          | **US only** |

`feeds.submit` rejects `MP_ITEM` locally on a non-US market, because upstream it fails with an
error that does not say why.

Response: `{ "feedId": "…" }`. Nothing else — processing is asynchronous.

**VERIFIED 2026-10-10 (from live ops writes, 2026-09-16 to 2026-10-08) — `POST
/v3/feeds`.** `feeds.submit` with the multipart `file` part was accepted (`200`, body exactly
`{ "feedId": "…" }`, feed id shaped `<hex>@<suffix>`) for `MP_ITEM_MATCH` (many feeds,
one to five items each) and `MP_ITEM_INTL` (single-item feeds). Observed bodies:

`MP_ITEM_MATCH` — the Canadian spec is `CA_MP_ITEM_MATCH` **v1.06**. Every other `version`
value is rejected, and the error echoes the version after a `|`; an empty echo means a header
_shape_ error, a non-empty echo a bad version _value_.

```json
{
  "MPItemFeedHeader": {
    "sellingChannel": "mpsetupbymatch",
    "mart": "WALMART_CA",
    "version": "1.06",
    "processMode": "REPLACE",
    "subset": "EXTERNAL",
    "locale": ["en", "fr"]
  },
  "MPItem": [
    {
      "Item": {
        "sku": "SKU-1",
        "productIdentifiers": { "productIdType": "GTIN", "productId": "00000000000000" },
        "price": 99.99,
        "ShippingWeight": { "measure": 0.5, "unit": "lb" },
        "productTaxCode": 2038710,
        "productCategory": "Computer Components"
      }
    }
  ]
}
```

- `locale` must be an **array** (`["en", "fr"]`). A bare string parses but reports an empty
  version.
- `productTaxCode` is **required** and an integer. `price` is a bare number (no currency).
  `ShippingWeight` is an object (`{ measure, unit }`, `unit: "lb"`); do not copy the US
  v4.2 shape, where it is a bare number. `productId` is the GTIN zero-padded to 14 digits.
- A match feed carries **no quantity** and no `condition`, images, title or description: the
  matched listing inherits Walmart's catalogue content, and the item publishes at
  **quantity 0**. Listing is therefore two steps: the match feed, then `inventory.update` (§7).
- Resending the same feed with a new `price` re-prices the item and leaves quantity alone. This
  is the working fallback while `POST /v3/price` fails (§8).
- The item may show `UNPUBLISHED` or `SYSTEM_PROBLEM` for a while after a successful feed; the
  feed status says `SUCCESS` regardless.

`MP_ITEM_INTL` — creates a new catalogue record. Header `sellingChannel: "marketplace"`,
`version: "3.16"`, `subCategory`, `mart: "WALMART_CA"`, `processMode: "REPLACE"`, `subset:
"EXTERNAL"`, `locale: ["en", "fr"]`, plus `requestId` / `requestBatchId` / `feedDate`. Each
`MPItem[]` entry is `{ "Orderable": {…}, "Visible": { "<product type>": {…} } }` (no inner
`Item` wrapper); `Orderable` carries `sku`, `productIdentifiers`, per-locale `productName`,
`brand`, `price`, `productTaxCode`, `ShippingWeight`, `shortDescription`, `mainImageUrl`,
`countryOfOriginAssembly` and more. The body is large and category-specific, so the SDK passes
it through untouched; take the field list from the `CA_MP_ITEM_INTL_SPEC` file.

**Lag time — `POST /v3/feeds?feedType=lagtime` — VERIFIED 2026-10-10 (from live ops writes,
2026-10-05 to 2026-10-09).** Sets the handling days per SKU. The accepted request is a bare
JSON body with `Content-Type: application/json` (**not** multipart), and `feeds.submit` sends
`feedType: "lagtime"` that way:

```json
{ "LagTimeHeader": { "version": "1.0" }, "lagTime": [{ "sku": "SKU-1", "fulfillmentLagTime": 0 }] }
```

Response `200`, `{ "feedId": "…" }`; `GET /v3/feeds/{feedId}` reports it like any feed. It takes
effect asynchronously: `GET /v3/lagtime?sku=SKU-1` answers `{ "sku": "SKU-1",
"fulfillmentLagTime": 0 }` once applied and `404 { "errors": [ { "code":
"404.CONTENT_NOT_FOUND", "field": "lagtime", … } ] }` before (seen on a SKU still 404 90
seconds after the feed). That read is not wrapped by the SDK. Whether the multipart form is also
accepted for `lagtime` is **ASSUMPTION** (never tried).

### Feed status — `GET /v3/feeds/{feedId}`

Query: `includeDetails` (the SDK defaults it to `true`), `limit`, `offset`.

```json
{
  "feedId": "…",
  "feedStatus": "PROCESSED",
  "itemsReceived": 2,
  "itemsSucceeded": 1,
  "itemsFailed": 1,
  "itemsProcessing": 0,
  "itemDetails": {
    "itemIngestionStatus": [
      { "sku": "SKU-1", "wpid": "…", "index": 0, "ingestionStatus": "SUCCESS" },
      {
        "sku": "SKU-2",
        "index": 1,
        "ingestionStatus": "DATA_ERROR",
        "ingestionErrors": { "ingestionError": [{ "type": "…", "code": "…", "description": "…" }] }
      }
    ]
  }
}
```

`feedStatus`: `RECEIVED` | `INPROGRESS` | `PROCESSED` | `ERROR`.
`ingestionStatus`: `INPROGRESS` | `SUCCESS` | `DATA_ERROR` | `SYSTEM_ERROR` | `TIMEOUT_ERROR`.

Note that `PROCESSED` means _finished_, not _successful_: a feed with
`itemsFailed > 0` still reports `PROCESSED`. Always read the per-item statuses.

**VERIFIED 2026-10-10 (live) — `GET /v3/feeds/{feedId}`.** Read against existing
`MP_ITEM_MATCH` feeds (one fully successful, one with `DATA_ERROR` items). Corrections to the
example above:

```json
{
  "feedId": "…",
  "feedStatus": "PROCESSED",
  "feedSubmissionDate": 1757000000000,
  "itemsReceived": 2,
  "itemsSucceeded": 2,
  "itemsFailed": 0,
  "itemsProcessing": 0,
  "offset": 0,
  "limit": 50,
  "itemDetails": {
    "itemIngestionStatus": [
      {
        "martId": 0,
        "sku": "SKU-1",
        "wpid": "0RCJ4C…",
        "index": 0,
        "itemid": "",
        "productIdentifiers": {},
        "ingestionStatus": "SUCCESS"
      }
    ]
  }
}
```

- There is **no `feedType`** on the status response (it exists only in the feed list below);
  `FeedStatus.feedType` is therefore normally `undefined`. `feedSubmissionDate` is epoch
  milliseconds, exposed as `FeedStatus.submittedAt` (ISO-8601 UTC).
- `offset` / `limit` are echoed; the default `limit` is 50. `includeDetails=false` still sends
  `itemDetails.itemIngestionStatus`, as an **empty array**.
- Observed `feedStatus` values: `PROCESSED` (on the status call), `ERROR` (in the list).
  Observed `ingestionStatus` values: `SUCCESS`, `DATA_ERROR`.
- A failed item adds `ingestionErrors: { "ingestionError": [ { "type": "DATA_ERROR", "code":
"EXT_DATA_ERROR_…", "field": "…", "description": "…" } ] }` — the wrapped-in-
  `ingestionError` array form, exactly as the SDK parses it. The bare-array form was not
  observed (**ASSUMPTION:** it may still occur; the SDK tolerates it, as it does for
  `orderLines` / `orderLineStatuses`, whose wrapped form _is_ verified in §9).
- **`MP_ITEM_INTL` status lists each SKU twice.** One row is the in-flight record
  (`index: 0`, `ingestionStatus: "INPROGRESS"`, empty `itemid` and `productIdentifiers`), the
  other the resolved one (`index: 1`, `SUCCESS`, a non-empty `itemid` and
  `productIdentifiers.productIdentifier[]` listing GTIN and UPC). So a one-item feed reports
  `itemsReceived: 2`, and the feed sits at `feedStatus: "PROCESSED"` with `itemsProcessing: 1`
  (or even `INPROGRESS`) for 20 minutes or more. Poll until `itemsProcessing` is 0, or stop
  waiting on the feed and poll `items.get` for the SKU instead. `MP_ITEM_MATCH` feeds
  resolve to a single row per SKU within about a minute.
- Unknown feed id → `404`, `{ "error": [ { "code": "CONTENT_NOT_FOUND.GMP_DATA_STATUS_API",
"severity": "INFO", … } ] }` → `WalmartApiError`.

**`GET /v3/feeds` (feed list) - `client.feeds.list`, VERIFIED 2026-10-10 (live)** (see §12).
`?limit=` / `?offset=` / `?feedType=` accepted; returns `{ "totalResults", "offset", "limit", "results": { "feed": [ { "feedId",
"feedType", "feedStatus", "feedDate", "modifiedDtm", "itemsReceived", "itemsSucceeded",
"itemsFailed", "itemsProcessing", "fileName", … } ] } }`. Feed types seen: `MP_ITEM_MATCH`,
`MP_ITEM_INTL`, `lagtime`, `PRICE_AND_PROMOTION` (so lag and price feeds appear here, in the
account-wide feed history). The list is the only place `feedType` appears.

## 7. Inventory

Read: `GET /v3/inventory?sku=<sku>`.
Write: `PUT /v3/inventory?sku=<sku>` with

```json
{ "sku": "SKU-1", "quantity": { "unit": "EACH", "amount": 25 } }
```

Both return that same shape. `amount: 0` is the documented way to take a listing out of stock.

**`PUT /v3/inventory` — VERIFIED 2026-10-10 (from live ops writes, 2026-09-20 to
2026-10-09).** `inventory.update` was used many times to set quantities (including `0` and
`1`..`9`). The body above, `sku` repeated in the query string and `unit: "EACH"`, is accepted
(2xx); the response echoes `{ "sku": "SKU-1", "quantity": { "unit": "EACH", "amount": N } }`,
with `amount` the value just sent. Gotchas:

- **It is asynchronous.** The response echoes the _requested_ amount, but `GET /v3/inventory`
  keeps returning the old amount for a while (seen: still old right after the call, new
  after about a minute for most SKUs, still old at 90 seconds for another; operationally allow
  up to about 30 minutes). Read back with a delay before concluding a write was lost, and do
  not resend in a tight loop.
- **A SKU that is not in the catalogue yet answers `404`,
  `CONTENT_NOT_FOUND.GMP_INVENTORY_API`**, even right after its `MP_ITEM_MATCH` /
  `MP_ITEM_INTL` feed reported `SUCCESS`. Retry every few minutes for up to about 30 minutes.
- A newly matched item sits at quantity 0, so this call (not the feed) is what makes it sellable.
- An `UNPUBLISHED` item accepts the call (quantity 1 read back while it was still
  unpublished). Whether an item in `SYSTEM_PROBLEM` does is unknown: the retry helper waited
  for it to leave that state first.

**`GET /v3/inventory` on Canada — VERIFIED 2026-10-10 (live).** Works under
`WM_GLOBAL_VERSION: 3.1` and answers exactly `{ "sku": "SKU-1", "quantity": { "unit": "EACH",
"amount": 0 } }` (`amount` a JSON integer; no other keys). The `PUT` was not called for this read check;
its shape is verified separately from earlier ops writes, above.

Errors (both use the `errors` **array** envelope, see §10):

| Case                          | Result                                                                                                                                                                                                                                              |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SKU not on the account        | `404`, `CONTENT_NOT_FOUND.GMP_INVENTORY_API`, `severity: "INFO"`, description names the SKU and `partnerID - null`                                                                                                                                  |
| `sku` query parameter omitted | `520` (!), `SYSTEM_ERROR.GMP_INVENTORY_API`, "Required request parameter 'sku' … is not present" — a missing parameter surfaces as a 5xx, which the SDK would mark `retryable`; it never sends this because `inventory.get` validates `sku` locally |

## 8. Price — `POST /v3/price`

**VERIFIED 2026-11-05 (live, Canadian account).** The Canadian sync price body is the
`CA-sync price.json` sample from Walmart's pricing spec 5.0.20250801-18_47_55
(`https://developer.walmart.com/file/mp/global/CA-pricing-spec.zip`, fetched 2026-11-05;
reference pages `/global-marketplace/docs/update-pricing-for-a-single-item` and
`/global-marketplace/reference/updateprice`). Each item is wrapped in `Price`, and the header
carries `businessUnit` and `tenant`:

```json
{
  "MPItemFeedHeader": {
    "mart": "WALMART_CA",
    "locale": ["en", "fr"],
    "version": "5.0.20250801-18_47_55-api",
    "businessUnit": "WALMART_CA",
    "tenant": "WALMART_CA"
  },
  "MPItem": [{ "Price": { "sku": "SKU-1", "price": 24.99, "msrp": 29.99 } }]
}
```

Headers are the standard set from §3 (`WM_GLOBAL_VERSION: 3.1`, `WM_MARKET: ca`). The answer is
**synchronous and has no `feedId`**:

```json
{
  "feedStatus": "PROCESSED",
  "feedSubmissionDate": 1793894219643,
  "itemsReceived": 1,
  "itemsSucceeded": 1,
  "itemsFailed": 0,
  "itemsProcessing": 0,
  "itemDetails": {
    "itemIngestionStatus": [{ "martId": 1, "sku": "SKU-1", "ingestionStatus": "SUCCESS" }]
  }
}
```

Two live prices were changed this way on 2026-11-05. `GET /v3/items` still showed the old CAD
amount 45 seconds after the first call and the new one a few minutes later, so the read-back
lags. After one price raise Walmart set the item to `UNPUBLISHED` (its price-reasonableness
check, not a request error); read `publishedStatus` after re-pricing.

**One item per request — VERIFIED.** Two items in one body answered HTTP `520`, "Item(s) Not
Supported more than 1". The SDK's `price.update` therefore sends one request per item,
sequentially and without retries (ADR 0001), and sums the counts into one result;
`PRICE_MAX_ITEMS` is `100` to bound that fan-out. A rejected item in a batch is reported as a
failed `itemDetails` entry and the remaining items are still attempted.

**What did not work (2026-09-26 to 2026-11-05).** The earlier SDK body — header `version: "1.0"`,
`locale: "en"`, flat `MPItem: [{ "sku", "price" }]` — and the single-item
`{ "sku", "pricing": [{ "currentPrice": …, "currentPriceType": "BASE" }] }` body both answered
**HTTP `200` with no `feedId`**, only a top-level

```json
{
  "ingestionErrors": {
    "ingestionError": [
      { "type": "SYSTEM_ERROR", "code": "PDR-0016", "description": "INTERNAL SERVER ERROR" }
    ]
  }
}
```

No price changed. Swapping only the header for the 5.0 values (still the flat item) gave the same
`PDR-0016`, so the `Price` item wrapper is what fixes it. A body the account rejects can still
arrive as this HTTP-level success, so the SDK parses the top-level block into
`PriceUpdateResult.ingestionErrors` (empty when accepted); a single-item call returns the parsed
response as is, and in a batch a response carrying it counts as a failed item.

**Not exercised live (ASSUMPTION).** The bulk route `POST /v3/feeds?feedType=PRICE_AND_PROMOTION`
(plain JSON body, `MPItemFeedHeader` with `subCategory: "price-mp"`, `feedType`,
`processMode: "REPLACE"`, `subset: "EXTERNAL"`, item shape `MPItem: [{ "Price": … }]`, answer
`{ feedId }`) is documented at `/global-marketplace/docs/update-pricing-for-multiple-items-bulk`
but was not called, and is not wrapped by the SDK. The older multipart `feedType=price` is
likewise unverified. `mart` values for `us`/`mx`/`cl` and the `msrp` field are ASSUMPTION; only
`WALMART_CA` with `price` was sent. The `MP_ITEM_MATCH` feed (§6) and the Seller Center price cell
remain alternative ways to re-price.

## 9. Orders

### List — `GET /v3/orders`

Query: `createdStartDate` (ISO-8601 UTC), `createdEndDate`, `status`, `limit` (max 200),
`nextCursor`, `shipNodeType` (e.g. `SellerFulfilled`), `purchaseOrderId`, `customerOrderId`,
`sku`.

`status`: `CREATED` | `ACKNOWLEDGED` | `SHIPPED` | `DELIVERED` | `CANCELLED` | `REFUND`.

**VERIFIED 2026-10-10 (live) — `GET /v3/orders`:**

- All six `status` filter values above were accepted (`200`) — **upper-case**. `Delivered` /
  `Created` (the casing of the order-line status in the _response_) are rejected with
  `400 INVALID_REQUEST_PARAM.GMP_ORDER_API`, `field: "status"`.
- `limit` above 200 → `400 INVALID_REQUEST_PARAM.GMP_ORDER_API`, `field: "limit"`,
  "limit cannot be greater than 200". The SDK enforces the same cap locally.
- `createdStartDate` is **not required**: a call without it returned `200`, but with a
  narrower default window than an explicit 400-day start (1 order vs 2). Pass it explicitly
  whenever the window matters. The exact default is **ASSUMPTION** (not determined).
- `shipNodeType=SellerFulfilled`, `sku`, `purchaseOrderId`, and `createdEndDate` (a recent
  value) were accepted and filtered. A `createdEndDate` far before `createdStartDate`'s
  window answered `400 INVALID_REQUEST_PARAM`; `customerOrderId` was not exercised.
- `meta` is `{ totalCount, limit }`, plus `nextCursor` **only when more pages remain**; the
  cursor is the query-string form described in §5 and is followed verbatim.
- Order-line `status` is **capitalised** on the wire (`Created`, `Acknowledged`, `Shipped`,
  `Delivered`, `Cancelled`; `Delivered` observed) — unlike the upper-case request filter.
- Explicit `null` is common for absent optional fields (`address2`, `cancellationReason`,
  `refund`, `storeId`, `carrier.otherCarrier`, …) and `customerEmailId` is omitted entirely on
  some orders. Every order line also carries `charges.charge[]`, `fulfillment`, `statusDate`
  and (once shipped) `trackingInfo` and `shipmentPackages.shipmentPackage[]`; all of that stays
  in `raw`.
- `orderLines.orderLine[]` and `orderLineStatuses.orderLineStatus[]` arrived as arrays (one
  element each in the sample).
- Unknown purchase order id → `404`, `{ "errors": { "error": [ { "code":
"404.ORDER_SERVICE.ORDER_NOT_FOUND", "description": "Order Not found", "severity": "ERROR",
"category": "REQUEST" } ] } }` (the nested envelope, §10).

```json
{
  "list": {
    "meta": { "totalCount": 1, "limit": 200, "nextCursor": "…" },
    "elements": {
      "order": [
        {
          "purchaseOrderId": "…",
          "customerOrderId": "…",
          "customerEmailId": "…",
          "orderDate": 1757000000000,
          "shippingInfo": { "methodCode": "Standard", "postalAddress": {} },
          "orderLines": {
            "orderLine": [
              {
                "lineNumber": "1",
                "item": { "productName": "…", "sku": "SKU-1" },
                "orderLineQuantity": { "unitOfMeasurement": "EACH", "amount": "2" },
                "orderLineStatuses": { "orderLineStatus": [{ "status": "Created" }] }
              }
            ]
          }
        }
      ]
    }
  }
}
```

`orderDate` is **epoch milliseconds**, not a date string; the SDK normalizes it to ISO-8601
UTC. Quantities arrive quoted (`"2"`), so read them with the coercing helpers.

`GET /v3/orders/{purchaseOrderId}` returns `{ "order": { … } }` — **VERIFIED 2026-10-10
(live)**, same order object as the list element.

### Write — acknowledge

`POST /v3/orders/{purchaseOrderId}/acknowledge`, no request body. Returns the updated order.

### Write — ship

`POST /v3/orders/{purchaseOrderId}/shipping`:

```json
{
  "orderShipment": {
    "orderLines": {
      "orderLine": [
        {
          "lineNumber": "1",
          "shipFromCountry": "CA",
          "orderLineStatuses": {
            "orderLineStatus": [
              {
                "status": "Shipped",
                "statusQuantity": { "unitOfMeasurement": "EACH", "amount": "2" },
                "trackingInfo": {
                  "shipDateTime": "2026-09-11T12:00:00Z",
                  "carrierName": { "carrier": "UPS" },
                  "methodCode": "Standard",
                  "trackingNumber": "1Z999",
                  "trackingURL": "…"
                }
              }
            ]
          }
        }
      ]
    }
  }
}
```

A carrier outside Walmart's list goes in `carrierName.otherCarrier` instead of
`carrierName.carrier`.

**Verified live on Canada (2026-11-19).** The body above, with `carrier: "CPC"` (Canada Post)
and `methodCode: "Standard"`, shipped a real order and the line read back as `Shipped` with the
tracking number. `orderLine.shipFromCountry` is **required** on Canada: without it Walmart
answers `400.INVALID_UPDATE_PAYLOAD` "LineId : 1, Error : Invalid Ship From Country". The SDK
sends the client's market country (`ca` -> `"CA"`) unless the line sets `shipFromCountry`.
Order reads already carry the same field on each line (`orderLine.shipFromCountry`).

**Correcting tracking after ship: NOT available over the API on Canada.** The US API documents
`orderShipment.processMode: "PARTIAL_UPDATE"` (sibling of `orderLines`) to update tracking on a line
that is already `Shipped`, within 24 hours or before the carrier's first scan (Walmart US "Ship an
order" guide and `shippingUpdates` schema, developer.walmart.com/us-marketplace/docs/ship-an-order,
read 2026-11-19). Verified live on Canada 2026-11-19, within both limits: with or without
`processMode`, a second ship update on a shipped line fails with `400.INVALID_UPDATE_PAYLOAD`
"Invalid update quantity, requested : 1, available to ship : 0". The SDK therefore does not expose
`processMode`. On Canada, correct tracking in Seller Center (if offered) or through Partner Support.

### Write — cancel

`POST /v3/orders/{purchaseOrderId}/cancel`:

```json
{
  "orderCancellation": {
    "orderLines": {
      "orderLine": [
        {
          "lineNumber": "1",
          "orderLineStatuses": {
            "orderLineStatus": [{ "status": "Cancelled", "cancellationReason": "CANCEL_BY_SELLER" }]
          }
        }
      ]
    }
  }
}
```

**ASSUMPTION — endpoint, body and reason codes.** All three are inferred from the shipping
shape and the US cancellation contract. `CANCEL_BY_SELLER` is the SDK default and is
overridable.

## 10. Errors

Walmart's documented error body:

```json
{
  "error": [
    {
      "code": "…",
      "field": "…",
      "description": "…",
      "info": "…",
      "severity": "ERROR",
      "category": "DATA"
    }
  ]
}
```

**VERIFIED 2026-10-10 (live):** the envelope depends on the API that answered, and three
forms occur — all parsed (`src/errors/parse-upstream.ts`):

| Envelope                           | Seen on                                                                                 |
| ---------------------------------- | --------------------------------------------------------------------------------------- |
| `{ "error": [ … ] }`               | items (`404`), feeds (`404`), gateway (`401` bad token, `400` missing `WM_SVC.NAME`)    |
| `{ "errors": { "error": [ … ] } }` | orders (`400` bad `status` / `limit`, `404` unknown order)                              |
| `{ "errors": [ … ] }`              | inventory (`404` unknown SKU, `520` missing `sku`) — **a bare array, no inner `error`** |

A single bare `error` object is also accepted (not observed). Entries carry extra keys the SDK
ignores (`causes`, `errorIdentifiers`, `component`, `serviceName`, `gatewayErrorCategory`);
`field` may be `null`. `severity: "INFO"` marks the "no rows" `404`s — Walmart itself does not
treat those as faults. A gateway error may be plain text or HTML instead, in which case the
response text becomes the error message.

SDK mapping:

| Condition                                                           | Error                                                           |
| ------------------------------------------------------------------- | --------------------------------------------------------------- |
| token call fails (any status)                                       | `WalmartAuthError`                                              |
| `401` on any call                                                   | `WalmartAuthError`, and the cached token is dropped             |
| any other non-2xx                                                   | `WalmartApiError` (`retryable` for `429` and `5xx`)             |
| no HTTP response                                                    | `WalmartNetworkError` (`timeout` distinguishes our own timeout) |
| `5xx` / no response on `orders.refund` or `shipping.updateTemplate` | `WalmartIndeterminateWriteError` (§13, ADR 0003)                |
| input rejected locally                                              | `WalmartValidationError`, before anything is sent               |

Response bodies are passed through the secret registry before they reach an error object, so
an echoed credential becomes `[redacted]` rather than an entry in someone's log aggregator.

## 11. Not implemented

| Surface                                             | Why                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------ |
| `POST /v3/items/spec`                               | US-only                                                                  |
| `MP_ITEM` feed on ca/mx/cl                          | US-only; rejected locally                                                |
| Report creation (`POST /v3/reports/reportRequests`) | a POST that starts a server-side job; the SDK wraps only the reads (§12) |
| Item taxonomy / spec (`GET /v3/items/taxonomy`)     | ~1.6 MB research payload, no ops use beyond probes                       |
| Returns (return requests, RMA)                      | not mapped; `orders.refund` (§13) is the only money-back call wrapped    |
| Creating a shipping template                        | not mapped; only the update is wrapped (§13)                             |
| Buy-box and listing-quality insights                | not wrapped, no proven Canada read (§13, "Left out")                     |
| Bulk inventory / quantity feed                      | not wrapped, no proven feed (§13, "Left out")                            |
| Item retirement                                     | not yet mapped; `items.retire` is pre-blocked in the live guard          |
| Promotions, fulfilment centres, rules               | out of scope for 0.1.0                                                   |

Since 2026-10-10 the feed list, the lag-time read, catalog search, shipping templates and the
report-request reads are wrapped; see §12.

## 12. Read endpoints added for the ops scripts — VERIFIED 2026-10-10 (live)

These were being called with raw `fetch` by the owner's ops scripts. Each was re-called
read-only on 2026-10-10 (about 40 calls in all, four of them token mints, spaced >= 0.6 s, no 429) and the shapes below are the observed ones (every value is a placeholder). All use the
standard headers of §3.

### Feed list - `GET /v3/feeds` (`client.feeds.list`)

Shape in §6. Re-called with `limit`, `offset` and `feedType=lagtime`: `200` with `totalResults`,
`offset`, `limit` and `results.feed[]`. Each row also carries `batchId` (the string `"null"`),
`itemDataErrorCount`, `itemSystemErrorCount`, `itemTimeoutErrorCount`, `itemsInReviewCount`,
`channelType`, `orgId`, `partnerId` and `markets: []` - account identifiers, kept in `raw`
only. `feedDate` and `modifiedDtm` are epoch milliseconds **as strings**. A `feedType` filter
that matches nothing answers `200` with `results: {}` (an empty history is not a `404`). The
`limit` maximum is **ASSUMPTION** (the SDK allows 1..1000, as for feed status).

### Lag time - `GET /v3/lagtime?sku=<sku>` (`client.lagTime.get`)

- `200 { "sku": "SKU-1", "fulfillmentLagTime": 0 }` - days between order and shipment, `0` =
  same day. Works for PUBLISHED, SYSTEM_PROBLEM and UNPUBLISHED SKUs alike.
- `404` when no lag time is stored: `{ "status": "NOT_FOUND", "header": { "headerAttributes": {} },
"errors": [ { "code": "404.CONTENT_NOT_FOUND", "field": "lagtime", "description": "No item
found with the given SKU.", "severity": "INFO", … } ] }`. The description is misleading: the
  SKU exists, it just has no stored lag time. This is the ordinary state (4 of 6 SKUs sampled
  across the three statuses), so the SDK resolves it to `null`. Note the body shape differs
  from the `{ "error": [...] }` form other 404s use; the error parser handles both.
- `520 { "status": "FAIL", "errors": [ { "code": "500.SYSTEM_ERROR", … } ] }` for a SKU that is
  not in the catalog at all, and for a call without `sku` (`Required request parameter 'sku'
for method parameter type String is not present`). `gtin=` is not an accepted parameter.
  These surface as `WalmartApiError`.
- Setting a lag time is the `lagtime` feed (§6); the lag feed shows up in the feed list.

### Catalog search - `GET /v3/items/walmart/search` (`client.catalog.search`)

Exactly one of `gtin` (a 14-digit GTIN; zero-pad a 12-digit UPC), `upc` or `query`. Always
`200`; no match is `{ "items": [], "relatedQueries": [] }`, **not** a `404`. A GTIN or UPC hit is
`{ itemId, images: [{ url }], title, brand, productType, properties: { categories: [...] } }`.
A text-query hit also carries `isMarketPlaceItem` (boolean), `customerRating`, `price`
(`{ amount, currency }`), `standardUpc` and `properties.numReviews`; a 3-word query returned 18
hits, all marketplace items with a price. The catalog is Walmart.ca's whole public catalog, so a
hit is not necessarily our own item. Other parameters (paging, filters) are **ASSUMPTION** and
not exposed.

### Shipping templates - `GET /v3/settings/shipping/templates[/{id}]` (`client.shipping`)

- List: `200 { "totalRecords": 1, "shippingTemplates": [ { "id", "name": "Default Template",
"type": "DEFAULT", "rateModelType": "PER_SHIPMENT_PRICING", "status": "ACTIVE",
"isMigrated": true } ] }`.
- Detail: the summary fields plus `shippingMethods[] { shipMethod: "STANDARD", status,
configurations[] }` (ten configurations on the one method seen), `createdBy`, `modifiedBy`,
  `createdDate` / `modifiedDate` (epoch milliseconds, numbers). Each configuration is
  `{ regions[] { regionCode, regionName, subRegions[] { subRegionCode, subRegionName, states[]
{ stateCode, stateName, stateSubregions[] } } }, addressTypes[], transitTime (days),
perShippingCharge { unitOfMeasure, shippingAndHandling, chargePerWeight },
tieredShippingCharges[] }`. The SDK types only the envelope and keeps each configuration as a
  loose object. These are the reads; the update is §13.
- Probed paths that do **not** exist on the CA gateway (`404 CONTENT_NOT_FOUND.GMP_GATEWAY_API`):
  `/v3/settings/shippingtemplates`, `/v3/settings/shipping/{template,nodes,promotions}`,
  `/v3/settings/{lagtime,fulfillment,seller}`, `/v3/fulfillment/centers`.

### Reports, read side - `GET /v3/reports/reportRequests[/{id}]`, `GET /v3/reports/downloadReport` (`client.reports`)

- List: `200 { "page", "totalCount", "limit", "requests": [ { "requestId", "requestStatus":
"READY", "requestSubmissionDate": "2026-01-02T03:04:05Z", "reportType": "BUYBOX" | "ITEM_CA",
"reportVersion": "v1", "reportSummary", "src": "API", "channelType", "payload": {},
"reportGenerationDate"? } ] }`. `reportGenerationDate` is absent on some rows. The
  `reportType` filter is accepted (an unmatched type is `200` with an empty list). The echoed
  `limit` was `0`/the requested value inconsistently, so do not trust it.
- Get: `200`, the same keys without `reportGenerationDate`. An unknown or expired id (or one
  belonging to another seller) answers `404 { "errors": [ { "code": "CONTENT_NOT_FOUND",
"field": "requestId", "severity": "ERROR", "category": "DATA", … } ] }`.
- Download: `200 { requestId, requestStatus, requestSubmissionDate, reportType, reportVersion,
downloadURL, downloadURLExpirationTime }` - a pre-signed link on a `*.walmartapis.com` host
  that stops working at `downloadURLExpirationTime` (ISO-8601 UTC). The SDK returns the link and
  never fetches it; it is a credential, so do not log it. The same unknown-id `404` applies.
- **Creating** a report (`POST /v3/reports/reportRequests?reportType=BUYBOX&reportVersion=v1`
  with `{ rowFilters: [], excludeColumns: [] }`) answered `200 { requestId, requestStatus:
"RECEIVED", requestSubmissionDate, … }` in earlier ops runs, and `reportType=BUY_BOX` was a
  `404`. It starts a server-side job, so it is **not wrapped** and was not re-called.

### Verified absent (no SDK surface to add)

- **No price read endpoint.** The current price is the `price` object on the item payload
  (`items.get` / `items.list`); every price-looking GET probed on the gateway is a `404`.
- **No unpublished-reason field on the item payload.** (Reasons do exist on the Insights API,
  `GET /v3/insights/items/unpublished/items`, found 2026-12-05 and wrapped as
  `insights.listUnpublishedItems`, §13. The legacy-prefixed `/v3/ca/insights/...` paths named
  below are the ones that stay `404`.) Across all 45 items (35 `PUBLISHED`, 4 `SYSTEM_PROBLEM`, 6
  `UNPUBLISHED`) every item had the identical key set `gtin, lifecycleStatus, mart, price,
productName, productType, publishedStatus, shelf, sku, upc, wpid` - no `unpublishedReasons`,
  `unpublishReasons` or similar, whether the item is listed or fetched by SKU, and the
  `publishedStatus` filter returns the same shape. The `/v3/ca/insights/items/*` family
  (`unpublished`, `buybox`, `listingQuality`, `trending`, `competitor`) all answer `404`. The
  reason text for an unpublished or system-problem item is therefore only visible in Walmart
  Seller Center, not through this API (**as of 2026-10-10**).
- `GET /v3/returns/policies` and `/v3/returns` answer `404` on the CA gateway.

## 13. Refund, template update and unpublished-item insights — added 2026-12-18

**How the facts below are marked.** Every fact carries one of three labels.

- **DOC-CITED (URL, read 2026-12-18)** — taken from the Walmart developer reference page named.
- **LIVE-OBSERVED (date)** — seen in a real response, or in a request the owner's own ops
  script sent that Walmart accepted, on that date. Those scripts ran against the production
  Walmart Canada account before these SDK methods existed. **No call was made while the methods
  were built or tested**: the SDK tests are mocked, built from scrubbed fixtures that carry no
  real order number, SKU, name or address.
- **ASSUMPTION** — the SDK sends or reads a shape that no source above confirms. First thing to
  check when a call misbehaves.

All three operations use the standard headers of §3 (`WM_GLOBAL_VERSION: 3.1`, `WM_MARKET: ca`,
a fresh `WM_QOS.CORRELATION_ID`, the bearer in `WM_SEC.ACCESS_TOKEN`) and the Global
(non-`/v3/ca/`) paths.

The two writes are **not retried and not idempotent**; see
[ADR 0003](../adr/0003-indeterminate-writes.md) and the next subsection.

### Write outcome (applies to `orders.refund` and `shipping.updateTemplate`)

The SDK sends the request exactly once (ADR 0001) and classifies what happened, so a caller
never has to guess whether the money or the template moved:

| What happened                                                      | Thrown                                     | Meaning                               |
| ------------------------------------------------------------------ | ------------------------------------------ | ------------------------------------- |
| bad input                                                          | `WalmartValidationError`                   | nothing was sent                      |
| token call failed (network or `401`)                               | `WalmartAuthError` / `WalmartNetworkError` | nothing was sent                      |
| signal already aborted                                             | the abort `DOMException`                   | nothing was sent                      |
| `4xx` (incl. `401`, `429`)                                         | `WalmartApiError` / `WalmartAuthError`     | Walmart refused; nothing changed      |
| `408`, `5xx`, network error, timeout, abort after send, a redirect | `WalmartIndeterminateWriteError`           | **UNKNOWN**: it may have been applied |

`WalmartIndeterminateWriteError` has `code: "indeterminate"`, `retryable: false`, the
`operation`, the `target` (purchase order id or template id), `submittedAt`, the HTTP `status`
and Walmart's `upstreamCode` when there was a response, the original error as `cause`, and a
`guidance` sentence naming the read to do first. **No error these two writes throw ever has
`retryable: true`**: a `429` is rethrown as a `WalmartApiError` with `retryable: false` and a
message that says not to resend blindly (reads keep `retryable: true` for `429`/`5xx`).
**Redirects are never followed** (`redirect: "error"`, every request including the token call):
a `307`/`308` would replay the body and carry `WM_SEC.ACCESS_TOKEN` to another host. A redirect surfaces as a
`WalmartNetworkError`, which on these writes means an indeterminate outcome. **ASSUMPTION:** that a `429` is a definite
refusal (Walmart throttles at the gateway before the service sees the call), and that a `5xx`
from this gateway may still have been applied (the cautious reading, not an observation).

### `orders.refund` — `POST /v3/orders/{purchaseOrderId}/refund`

- **Endpoint.** Global path `/v3/orders/{purchaseOrderId}/refund`: DOC-CITED
  (https://developer.walmart.com/us-marketplace/docs/refund-orders and
  https://developer.walmart.com/global-marketplace/docs/refund-orders-lines). The Canada
  reference page (https://developer.walmart.com/ca-marketplace/reference/refundorderlinesca)
  still documents the legacy `/v3/ca/orders/{id}/refund` path with an XML example; the SDK uses
  the Global path with JSON, which is what the owner's script used: LIVE-OBSERVED 2026-12-03.
- **Body.** LIVE-OBSERVED 2026-12-03 (one refund of a Delivered line, `200`); structure
  DOC-CITED from the pages above:

  ```json
  {
    "orderRefund": {
      "purchaseOrderId": "PO-1",
      "orderLines": {
        "orderLine": [
          {
            "lineNumber": "1",
            "isFullRefund": false,
            "refunds": {
              "refund": [
                {
                  "refundComments": "optional free text",
                  "refundCharges": {
                    "refundCharge": [
                      {
                        "refundReason": "ItemNotReceivedByCustomer",
                        "charge": {
                          "chargeType": "PRODUCT",
                          "chargeName": "ItemPrice",
                          "chargeAmount": { "currency": "CAD", "amount": -100 },
                          "tax": {
                            "taxName": "TAX",
                            "taxAmount": { "currency": "CAD", "amount": -5 }
                          }
                        }
                      }
                    ]
                  }
                }
              ]
            }
          }
        ]
      }
    }
  }
  ```

- **Amounts are NEGATIVE** on the wire. DOC-CITED (CA reference: "The value for the amount
  element in the refund must be negative. The magnitude of the amount specified as the refund
  cannot be greater than the original amount that was charged for the line"). The SDK input
  takes positive amounts and negates them; a zero, negative or sub-cent input is rejected before
  anything is sent.
- **What to refund.** LIVE-OBSERVED 2026-12-03: refund the `ItemPrice` charge with its
  **embedded** `tax` (the item price plus the tax object on that charge). The order read also
  lists separate `TAX` and `ITEM_PRICE_AFTER_DISCOUNT` rows; refunding those too double-counts.
  `orders.buildFullRefund` follows this rule. A `SHIPPING` charge is refunded the same way
  (`chargeName: "Shipping"`): ASSUMPTION (same shape as the product charge; the owner's script
  never refunded shipping).
- **`tax.taxName`** defaults to `"TAX"`, the value the order read carried on the charge:
  LIVE-OBSERVED 2026-12-03. A zero tax is omitted from the body: ASSUMPTION.
- **`refundReason` values.** DOC-CITED (US and Global refund pages): `BillingError`,
  `TaxExemptCustomer`, `ItemNotAsAdvertised`, `IncorrectItemReceived`, `CancelledYetShipped`,
  `ItemNotReceivedByCustomer`, `IncorrectShippingPrice`, `DamagedItem`, `DefectiveItem`,
  `CustomerChangedMind`, `CustomerReceivedItemLate`. Only `ItemNotReceivedByCustomer` is
  LIVE-OBSERVED on Canada; whether Canada accepts the other ten is **ASSUMPTION**. `Others` is
  not offered.
- **`refundId` / `isFullRefund`.** The CA reference lists `refundId` as required; the live call
  omitted it and succeeded (LIVE-OBSERVED 2026-12-03), so the SDK omits it. `isFullRefund` is
  always `false` (explicit amounts), as in the live call.
- **Eligible lines.** The CA reference says only a `Shipped` line can be refunded (DOC-CITED);
  the live refund worked on a line whose status was **Delivered** (LIVE-OBSERVED 2026-12-03).
- **Response.** LIVE-OBSERVED 2026-12-03: `200` with the order, every line still showing
  `refund: null`. The refund is therefore **not provable from the POST answer**. The SDK result
  reports `status: 200`, the parsed order and `requestedTotal`; the way to prove it is
  `orders.get` and a look at each line's `refunds`. After the refund the order read carries
  `refund.refundCharges.refundCharge[].charge{ chargeType, chargeAmount{ amount < 0 }, tax }`:
  LIVE-OBSERVED 2026-12-03 as to the key paths (the owner's read-back), with the exact charge
  names and `refundReason` echo **ASSUMPTION**. The SDK parses this defensively and keeps `raw`.
- **Input checks done locally, before anything is sent** (SDK rules, not Walmart's): every amount
  and tax must be finite and a whole number of cents (a sub-cent value that would round to 0 is
  refused); `input.purchaseOrderId` (set by `buildFullRefund`) must equal the order id being
  refunded; `options.maxAmount` caps amounts plus tax; and when the caller passes
  `options.order` (the order read with `orders.get`) the SDK also checks it is the same order,
  that each line and charge exists, that no charge or tax exceeds what was charged **less what
  was already refunded for that charge type**, and that the line's total including refunds
  already recorded does not exceed what was charged. A refund already recorded on the line that
  cannot be read exactly (no amount, unknown charge type, sub-cent value) is refused as
  unreadable history; it is never counted as zero.
  The order binding needs `purchaseOrderId` on the input and the amount rails need
  `options.order`; without them nothing about the order is checked, and the line-level ceiling
  is left to Walmart (DOC-CITED).
- **Errors.** Not observed for this endpoint. A `4xx` is mapped through the §10 envelopes. The
  likely business refusals (refund exceeds the original charge, unknown order, a suspended
  partner's `403 FORBIDDEN.GMP_GATEWAY_API`) are ASSUMPTION as to wording and code.

### `shipping.updateTemplate` — `PUT /v3/settings/shipping/templates/{templateId}`

- **Endpoint and body.** Path DOC-CITED
  (https://developer.walmart.com/ca-marketplace/reference/updateshippingtemplates, which shows
  the legacy `/v3/ca/settings/...` prefix; the SDK uses the Global path like the template reads
  of §12, as the owner's scripts did). Required body keys DOC-CITED: `name`, `id`, `type`
  (`DEFAULT` | `CUSTOM`), `rateModelType` (`TIERED_PRICING` | `PER_SHIPMENT_PRICING`),
  `shippingMethods[]`. The reference's per-method fields (`methodCode`, `shippingTime`,
  `handlingTime`, ...) are the **US/Global shape**; the Canada template returned by the read
  (§12) uses `shipMethod`, `status`, `configurations[]` instead. The SDK therefore sends the
  template **as it was read**, edited, and does not reshape it: ASSUMPTION that Canada accepts
  its own read shape back.
- **Read-only keys dropped.** `createdBy`, `modifiedBy`, `createdDate`, `modifiedDate` and
  `isMigrated` are removed from every update body: LIVE-OBSERVED (the owner's 2026-10-05 and
  2026-11-27 scripts stripped exactly these before sending).
  `shippingTemplateToUpdateInput(template)` does it for a template read with
  `shipping.getTemplate`.
- **Name rules.** DOC-CITED (https://developer.walmart.com/us-marketplace/docs/create-a-shipping-template):
  alphanumerics and spaces, at most 25 characters, unique per seller and case-insensitive. The
  `type` cannot change after creation (DOC-CITED, the Mexico template page). The SDK does not
  enforce these locally.
- **NEVER OBSERVED SUCCEEDING.** No successful PUT was ever recorded. The attempts on record:
  `403 FORBIDDEN.GMP_GATEWAY_API` "Partner is SUSPENDED, can't access API: v3/settings for PUT"
  while the account was suspended (LIVE-OBSERVED 2026-11-27); then
  `400 INVALID_REQUEST_CONTENT.GMP_SHIPPING_TEMPLATE_API` with `field: "name"` and "This template
  name is already being used by another template on your profile" (LIVE-OBSERVED 2026-11-29),
  returned when the update sent the template's own name back. The 2026-10-05 script's response
  was not kept, and that day's template changes were made in Seller Center; the owner's own note
  of 2026-11-29 reads "API path does not work; UI save OK". Both errors above are mapped to
  `WalmartApiError` (the tests use these bodies, scrubbed). Whether any PUT can succeed on
  Canada is **ASSUMPTION**. Treat this method as "implemented per the reference, unproven".
- **Response.** DOC-CITED: `200 "Successful Operation"`, no body shape given. The SDK returns
  `{ templateId, status, template?, correlationId, raw }`; `template` is filled only if the body
  parses as a template.

### `insights.listUnpublishedItems` — `GET /v3/insights/items/unpublished/items`

- **Endpoint and query.** DOC-CITED
  (https://developer.walmart.com/global-marketplace/reference/getunpublisheditems): `fromDate`
  (required), `unpublishedReasonCode`, `limit` (default 20), `offerLifecycleStatus` (`ACTIVE`,
  `ARCHIVED`, `RETIRED`), `marketTrending` (default true), `itemsWithInventory` (default true);
  `WM_MARKET` may be `ca`. The call answered `200` on Canada: LIVE-OBSERVED 2026-12-05. `toDate`
  is **ASSUMPTION** (sent when set; the reference does not list it). Mind the defaults: with
  `marketTrending` and `itemsWithInventory` unset Walmart filters to trending items that have
  inventory, so pass `false` explicitly to see everything.
- **Response.** LIVE-OBSERVED 2026-12-05: `{ "payload": [ item, ... ] }`; each item carries
  `sku`, `itemId`, `offerId`, `productId`, `productName`, `upc`, `gtin`, `price { amount,
currency }`, `customerRating`, `pageViews`, `lifecycleStatus`, `unpublishedDate`
  (`YYYY-MM-DD`) and `unpublishReasons`, plus nulls, quoted numbers (`"4.9"`, `"43"`, a string
  `price.amount`) and the string `"null"` for `conversionRate`. Observed reason code:
  `REASONABLE_PRICE_NOT_SATISFIED`. The reference page's example differs
  (`{ "items": [ { itemId, itemName, unpublishedReasonCode, unpublishedDate } ] }`) and its text
  mentions `totalCount`; the SDK reads `payload` first and `items` second, the reason from
  `unpublishReasons` first and `unpublishedReasonCode` second, and splits a comma-separated
  string into `reasons[]` (the comma form is ASSUMPTION: only a single reason per item was seen).
- **Pagination.** **ASSUMPTION.** The live response carried neither cursor nor count. The SDK
  reads `nextCursor` and `totalCount` from the body (top level or a `meta` object) when present,
  and `listAllUnpublishedItems` follows `nextCursor` (as a query string or a bare token, like
  `orders.listAll`); it stops on no cursor, an empty page, or a repeated cursor. When Walmart
  reports a `totalCount` larger than the items returned and gives no cursor, the page has
  `truncated: true`: narrow `fromDate`/`toDate` or filter by reason rather than trust the list.
  `limit` has no documented maximum (ASSUMPTION; the owner's script used 200).
  `collectUnpublishedItems` returns `{ items, totalCount, truncated }` (the iterator cannot carry
  the flag). `truncated` means the server ended paging with items still unfetched; when the walk
  starts from a caller-supplied `nextCursor` the count (which covers the whole list) is not compared
  with the items gathered, because the earlier pages are legitimately absent. A page failing mid-walk throws `WalmartPartialResultError` with the `items` gathered
  so far and the `resumeCursor` of the page that failed (reads are safe to repeat).

### Left out, and why

- **Buy-box data.** LIVE-OBSERVED 2026-10-07 (read-only probe): the legacy-prefixed
  `GET /v3/ca/insights/items/buybox` answered `404`, and a `BUYBOX` report request was accepted
  (`200`, `RECEIVED`) but the finished report said "No data available". The report route is
  already readable with `reports.list/get/getDownload` (§12); creating a report is a server-side
  job and stays unwrapped (§11). No unprefixed Insights buy-box path was ever tried on Canada,
  so there is no proven read to wrap.
- **Listing quality.** DOC-CITED (https://developer.walmart.com/global-marketplace/docs/rate-limiting
  and the `listingQuality` reference): `POST /v3/insights/items/listingQuality/items`, plus
  `GET .../listingQuality/count` and `.../score`; the reference lists `WM_MARKET` as `mx` only
  for the POST, and the legacy `/v3/ca/insights/items/listingQuality/items` answered `404`
  (LIVE-OBSERVED 2026-10-07 and 2026-10-10, §12). No Canada call was ever seen working.
- **Bulk inventory / quantity update.** Not added. The SDK already has `inventory.update`
  (`PUT /v3/inventory`, one SKU per call, §7) and `feeds.submit` accepts `MP_MAINTENANCE`; no
  raw script was found that proves a bulk quantity feed against Canada (the audit itself records
  "Bulk quantity upload: not done"). The "bulk qty" gap is therefore a workflow gap (loop
  `inventory.update`), not a missing, proven endpoint.
