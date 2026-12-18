# ADR 0003 — Money-moving writes surface an unknown outcome as `WalmartIndeterminateWriteError`

- **Status:** accepted
- **Date:** 2026-12-18

## Context

[ADR 0001](0001-thin-fetch-client.md) fixed the SDK at one request per call and no retries,
and told callers to "re-read the resource before retrying" after a failure with no HTTP
response. That advice was enough while the writes were feeds, inventory, price and order
shipping: a wrong guess costs a duplicate shipment or a re-applied price.

`orders.refund` gives money back to a buyer, and `shipping.updateTemplate` rewrites the
delivery promise of every listing that uses the template. A refund that the caller believes
failed and sends again refunds the buyer twice, and nothing in Walmart's response proves the
first one landed: the refund POST answers `200` with every line still showing `refund: null`
(contracts §13, live 2026-12-03). So for these two operations the failure modes have to be
told apart by the type of error the SDK throws, not by a sentence in a README.

The Newegg SDK solved the same problem with `IndeterminateOrderWriteError` (its ADR 0004), and
the Best Buy SDK's `orders.refund` followed it. This ADR is the Walmart equivalent.

## Decision

A write that goes through `WalmartHttpClient.requestWrite` (today: `orders.refund` and
`shipping.updateTemplate`) is sent **exactly once** and its failure is classified by whether the
request could have reached Walmart's service:

| Failure                                                                        | Thrown                                 | Why                                                |
| ------------------------------------------------------------------------------ | -------------------------------------- | -------------------------------------------------- |
| input rejected locally, token failure, an abort signal that was already firing | as before                              | the request was never dispatched                   |
| `4xx` (including `401` and `429`)                                              | `WalmartApiError` / `WalmartAuthError` | Walmart refused it; nothing changed                |
| `5xx`, network error, our timeout, a caller abort after dispatch               | `WalmartIndeterminateWriteError`       | the service may have applied it before the failure |

`WalmartIndeterminateWriteError` has `code: "indeterminate"` and `retryable: false` as a type
(`false as const`), carries `operation`, `target`, `submittedAt`, `status` and `upstreamCode`
when a response existed, keeps the original error as `cause`, and puts a `guidance` sentence in
its message that names the read to do first (`orders.get` for a refund, `shipping.getTemplate`
for a template).

The error is a **separate class, not a flag on `WalmartApiError`**, so a caller's
`catch (e) { if (e instanceof WalmartApiError && e.retryable) retry() }` can never match it by
accident. The 5xx gets the same treatment as a dropped connection because from the caller's side
they are the same fact: the outcome is unknown.

A `429` is a definite refusal (Walmart throttles at the gateway before the service sees the
call; an **assumption**, contracts §13), so it stays a `WalmartApiError`. But no error thrown by
a money-moving write may advertise `retryable: true`, because a caller's generic retry loop is
how a refund is paid twice. `requestWrite` therefore rethrows a `429` with `retryable: false`
and a message that says not to resend blindly and names the read to do first. `408` is treated
like a `5xx` (the server gave up waiting: unknown outcome). Reads keep `retryable: true`.

Redirects are never followed on any request, the OAuth token call included (`redirect: "error"`): a `307`/`308` would replay
the write body at another URL and every redirect would carry `WM_SEC.ACCESS_TOKEN` along. A
refused redirect is a transport failure, so on a write it is an indeterminate outcome.

`orders.refund` also binds its input to its order (`purchaseOrderId`) and refuses amounts that
are not a whole number of cents, above `maxAmount`, or (given the order) above what was
charged less what each charge type was already refunded; see contracts §13. These checks are
opt-in by input: the binding needs `purchaseOrderId` on the input and the amount rails need
`options.order`; without them nothing about the order is checked, so callers should always pass
`options.order` and `maxAmount`.

## Consequences

- The SDK's no-retry rule is unchanged and is now enforced by tests for these two writes: one
  call reaches `fetch` on `5xx`, `429`, network error, timeout and abort.
- A caller can build a safe loop on the type alone: on `WalmartIndeterminateWriteError`, read
  the order or template, compare, and only then decide to send again. A refund the caller
  resends after a read-back that shows a refunded line is a bug in the caller, and the
  `buildFullRefund` helper refuses a line that already carries a refund to make that harder.
- Follow-up, deliberately not done here: the existing writes (`orders.ship`, `cancel`,
  `acknowledge`, `feeds.submit`, `inventory.update`, `price.update`) still return plain errors
  with `retryable: true` on `429`/`5xx`.
- Other writes (`feeds.submit`, `inventory.update`, `price.update`, order acknowledge, ship and
  cancel) keep their current error behaviour. Moving them onto `requestWrite` is a separate,
  behaviour-changing decision, not done here.
- Adding a third money- or promise-moving write means passing it through `requestWrite` with a
  `guidance` string, not inventing a new error.
