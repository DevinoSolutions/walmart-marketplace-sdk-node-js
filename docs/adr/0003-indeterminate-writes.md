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

`429` stays an ordinary `WalmartApiError` with `retryable: true`. Walmart throttles at the
gateway before the service sees the call, so a `429` is a definite refusal. This is an
**assumption** (contracts §13); the SDK still never retries it itself.

## Consequences

- The SDK's no-retry rule is unchanged and is now enforced by tests for these two writes: one
  call reaches `fetch` on `5xx`, `429`, network error, timeout and abort.
- A caller can build a safe loop on the type alone: on `WalmartIndeterminateWriteError`, read
  the order or template, compare, and only then decide to send again. A refund the caller
  resends after a read-back that shows a refunded line is a bug in the caller, and the
  `buildFullRefund` helper refuses a line that already carries a refund to make that harder.
- Other writes (`feeds.submit`, `inventory.update`, `price.update`, order acknowledge, ship and
  cancel) keep their current error behaviour. Moving them onto `requestWrite` is a separate,
  behaviour-changing decision, not done here.
- Adding a third money- or promise-moving write means passing it through `requestWrite` with a
  `guidance` string, not inventing a new error.
