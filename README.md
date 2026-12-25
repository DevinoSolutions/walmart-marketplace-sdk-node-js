# Walmart Marketplace SDK (Node.js / TypeScript)

A transport-independent TypeScript SDK for the Walmart Marketplace **Global API**, written for
**Walmart Canada** sellers (`WM_MARKET: ca`) and usable for Mexico, Chile and the US.

- **Package:** `@joinmarka/walmart`
- **Part of [Marka](https://joinmarka.com).** This is an unofficial community SDK and is not affiliated with, endorsed by, or sponsored by Walmart.
- **Node:** >= 22.12 (uses the platform `fetch`, `FormData`, `crypto.randomUUID`)
- **Zero runtime dependencies** other than `zod`
- Strict TypeScript, no `any`, ESM only

> **Documentation:** [https://docs.joinmarka.com/docs/sdks/walmart](https://docs.joinmarka.com/docs/sdks/walmart) · [all Marka SDKs](https://docs.joinmarka.com/docs/sdks)

```bash
npm install @joinmarka/walmart
```

## Quick start

```ts
import { createWalmartClient } from "@joinmarka/walmart";

const client = createWalmartClient({
  clientId: process.env.WALMART_CLIENT_ID!,
  clientSecret: process.env.WALMART_CLIENT_SECRET!,
  market: "ca",
});

// Optional startup preflight: proves the credentials work before real traffic.
await client.auth.getAccessToken();

for await (const item of client.items.listAll({ limit: 200, lifecycleStatus: "ACTIVE" })) {
  console.log(item.sku, item.price?.amount, item.publishedStatus);
}
```

Keep **one long-lived client**. It caches the 15-minute access token and refreshes it for you;
constructing a client per request throws that cache away and doubles your request count.

## What it covers

| Module      | Methods                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------- |
| `auth`      | `getAccessToken` (cached, auto-refreshed)                                                          |
| `items`     | `list`, `listAll`, `get`                                                                           |
| `feeds`     | `submit` (write), `getStatus`                                                                      |
| `inventory` | `get`, `update` (write)                                                                            |
| `price`     | `update` (write)                                                                                   |
| `orders`    | `list`, `listAll`, `get`, `acknowledge` / `ship` / `cancel` / `refund` (writes), `buildFullRefund` |
| `shipping`  | `listTemplates`, `getTemplate`, `updateTemplate` (write)                                           |
| `insights`  | `listUnpublishedItems`, `listAllUnpublishedItems`                                                  |

The full surface, including every exported type and constant, is documented in
[`docs/research/sdk-public-api.md`](https://github.com/DevinoSolutions/walmart-marketplace-sdk-node-js/blob/main/docs/research/sdk-public-api.md). The wire shapes, and
which of them are still **ASSUMPTION**s for Canada, are in
[`docs/research/walmart-api-contracts.md`](https://github.com/DevinoSolutions/walmart-marketplace-sdk-node-js/blob/main/docs/research/walmart-api-contracts.md). Read that
file before debugging a `400`.

## Reading data

```ts
// `items.list` returns ONE page (20 items by default). Items page by offset (Walmart returns
// no cursor unless you start one with `nextCursor: "*"`); `hasMore` / `totalItems` say whether
// the page you got is the whole catalogue. Use `items.listAll` (above) to get everything.
const page = await client.items.list({ limit: 50, offset: 0 });
if (page.hasMore) {
  const next = await client.items.list({ limit: 50, offset: 50 });
}

// Orders from the last 30 days.
const since = new Date(Date.now() - 30 * 864e5).toISOString();
for await (const order of client.orders.listAll({ createdStartDate: since, status: "CREATED" })) {
  console.log(order.purchaseOrderId, order.orderLines.length);
}
```

`orderDate` arrives from Walmart as epoch milliseconds and is normalized to an ISO-8601 UTC
string. Quantities arrive quoted and are coerced to numbers. Every response object keeps the
untouched wire payload in `raw`, so a field the SDK does not model yet is still reachable.

## Writing data

```ts
await client.inventory.update({ sku: "SKU-1", amount: 25 }); // amount: 0 takes it out of stock

await client.price.update({
  items: [{ sku: "SKU-1", price: 24.99, msrp: 29.99 }],
});

const { feedId } = await client.feeds.submit({
  feedType: "MP_ITEM_INTL", // MP_ITEM is US-only and rejected locally on ca/mx/cl
  file: { MPItemFeedHeader: { version: "4.2" }, MPItem: [] },
});
const status = await client.feeds.getStatus(feedId);
```

Two things to know from live use: `inventory.update` echoes the requested amount at once but
the stored quantity catches up over minutes (and answers 404 until a newly fed SKU exists), and
`price.update` sends one request per item, answers with no `feedId`, and can resolve with an
entry in `result.ingestionErrors` (e.g. `PDR-0016`) instead of applying the price. Lag time is `feeds.submit({ feedType: "lagtime", file: { LagTimeHeader: { version:
"1.0" }, lagTime: [{ sku, fulfillmentLagTime: 0 }] } })`, sent as a JSON body.

Feed processing is asynchronous, and `feedStatus: "PROCESSED"` means _finished_, not
_successful_ — a feed with `itemsFailed > 0` still reports `PROCESSED`. Always read
`status.itemDetails[].ingestionStatus`.

## Refunds and shipping templates

`orders.refund` and `shipping.updateTemplate` change money and delivery promises, so they are sent
once, never retried, and an unknown outcome is its own error:

```ts
import { WalmartIndeterminateWriteError } from "@joinmarka/walmart";

const order = await client.orders.get(poId);
const input = client.orders.buildFullRefund(order, "1", "ItemNotReceivedByCustomer");
try {
  // Pass the order and a ceiling: the SDK then refuses anything above what was charged.
  await client.orders.refund(poId, input, { order, maxAmount: 500 });
} catch (err) {
  if (err instanceof WalmartIndeterminateWriteError) {
    // The refund may or may not have gone through. err.guidance says what to do: read the
    // order with orders.get and look at each line's `refunds` BEFORE sending again.
  }
}
// Walmart's answer to the refund still shows `refund: null`; proof is a later orders.get.
```

The safety checks are opt-in by what you pass, so know what each one needs:

- **The order binding** (the input is refused if it was built for another order) needs
  `purchaseOrderId` on the input. `buildFullRefund` sets it; a hand-written input without it is
  not bound to any order.
- **The amount rails** (no charge, tax or line total above what was charged, counting refunds
  the line already carries; the order must be the one being refunded) need `options.order`,
  the order read with `orders.get`. If a refund already recorded on the line cannot be read
  exactly, the call is refused rather than assumed to be zero.
- **`maxAmount`** is a ceiling on amounts plus tax, checked whether or not you pass `order`.
- Without `purchaseOrderId` on the input and without `options.order`, **nothing about the
  order is checked** and the amounts go to Walmart as given.

Always pass `options.order` and `maxAmount`, and build the input with `buildFullRefund` when
you can.

Redirects are never followed (`redirect: "error"`): this applies to every request the client
makes, including the OAuth token call, because a redirect would carry credentials and a write
body to another host. A redirect surfaces as a `WalmartNetworkError`, which on a write means an
indeterminate outcome.

`shipping.updateTemplate` takes the template as read:
`shippingTemplateToUpdateInput(await client.shipping.getTemplate(id))`, edited. It follows
Walmart's reference but has not been seen to succeed against Canada (contracts §13).
`insights.listUnpublishedItems({ fromDate })` returns why items are unpublished.

## Errors and retries

```ts
import { WalmartApiError, WalmartNetworkError } from "@joinmarka/walmart";

try {
  await client.orders.ship(poId, { lines });
} catch (err) {
  if (err instanceof WalmartNetworkError) {
    // No HTTP response came back. On a write this is INDETERMINATE: the request may still
    // have landed. Re-read the order before retrying.
  }
  if (err instanceof WalmartApiError && err.retryable) {
    // 429 or 5xx. `retryable` is advice, not behaviour — the SDK never retries on its own.
  }
}
```

The SDK issues exactly one request per call and never retries. That is deliberate: several
Walmart operations are not idempotent, so an automatic retry on an ambiguous `5xx` can produce
two shipments for one order line. See [ADR 0001](https://github.com/DevinoSolutions/walmart-marketplace-sdk-node-js/blob/main/docs/adr/0001-thin-fetch-client.md).

Every error carries the request's `WM_QOS.CORRELATION_ID`, which is what Walmart support asks
for. Credentials never appear in an error: the client secret, the derived Basic credential and
every minted access token are redacted out of upstream response bodies before those bodies can
reach an error object or a log.

## Testing against the SDK

```ts
import { createMockFetch } from "@joinmarka/walmart/testing";

const { fetch, calls } = createMockFetch([
  {
    method: "GET",
    pathPattern: "/v3/items",
    reply: () => ({ status: 200, body: { ItemResponse: [] } }),
  },
  {
    method: "POST",
    pathPattern: "/v3/token",
    reply: () => ({ status: 200, body: { access_token: "t", expires_in: 900 } }),
  },
]);

const client = createWalmartClient({ clientId: "id", clientSecret: "secret", fetch });
```

`calls` records the URL, headers and body of every request, including the multipart part names
for feed uploads. An unmatched request comes back as `501` in Walmart's error shape, so a
misconfigured test fails loudly instead of hanging.

## Configuration

Copy `.env.example` to `.env` and fill in the key pair from Seller Center → Settings → API Key
Management. `.env` is gitignored and `npm run check:secrets` fails the build if any value from
it appears anywhere in the working tree.

| Variable                                      | Purpose                                         |
| --------------------------------------------- | ----------------------------------------------- |
| `WALMART_CLIENT_ID` / `WALMART_CLIENT_SECRET` | API key pair                                    |
| `WALMART_MARKET`                              | `ca` \| `us` \| `mx` \| `cl`                    |
| `WALMART_BASE_URL`                            | production or `https://sandbox.walmartapis.com` |
| `WALMART_SVC_NAME`                            | sent as `WM_SVC.NAME`                           |
| `WALMART_LIVE_TESTS`                          | `true` to enable the read-only live suite       |
| `WALMART_LIVE_TEST_FEED_ID`                   | optional feed id for the live feed-status read  |

## Development

```bash
npm install
npm run build
npm test                 # mocked tests, no credentials needed
npm run typecheck && npm run lint && npm run format:check
npm run check:secrets && npm run check:live-readonly
npm run check:deadcode && npm run verify:exports && npm run docs:api
```

The live suite in `packages/sdk/test/live/` hits a real seller account and is **read-only by
policy and by gate**: `npm run check:live-readonly` loads the operation table from
`packages/sdk/src/operations.ts`, derives every `access: "write"` operation, and fails the
build if one is referenced there (that includes `orders.refund` and
`shipping.updateTemplate`). It also fails if the directory is empty, so the guard cannot
pass vacuously. Run the suite with:

```bash
WALMART_LIVE_TESTS=true npm run test:live
```

It skips cleanly without credentials and never runs in CI.

Prefer not to write the integration yourself? Marka (https://joinmarka.com) is the hosted product from the same team.

## License

MIT
