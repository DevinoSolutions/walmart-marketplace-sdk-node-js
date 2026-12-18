import type { RequestOptions } from "../types.js";
import type { OperationSpec } from "../operations.js";
import type { ResolvedConfig } from "./config.js";
import type { TokenCache } from "../auth/index.js";
import {
  WalmartApiError,
  WalmartConfigurationError,
  WalmartIndeterminateWriteError,
  WalmartNetworkError,
} from "../errors/index.js";
import { isAbortError } from "../util.js";
import { parseJsonSafe, toUpstreamError } from "../errors/parse-upstream.js";
import { buildApiHeaders } from "./headers.js";
import { sendRaw, type RequestBody } from "./transport.js";

/** Query values the SDK knows how to serialize; `undefined` entries are dropped. */
export type QueryValue = string | number | boolean | undefined;

/** One outbound call, described in terms of the operation table. */
export interface RequestSpec {
  operation: OperationSpec;
  /** Values for the `{placeholders}` in {@link OperationSpec.path}. */
  pathParams?: Record<string, string>;
  query?: Record<string, QueryValue>;
  /** JSON request body. Mutually exclusive with `form`. */
  json?: unknown;
  /** `multipart/form-data` body. `Content-Type` is left to `fetch` so the boundary is correct. */
  form?: FormData;
  /** Raw query string appended verbatim — used for opaque `nextCursor` values. */
  rawQuery?: string;
}

/** Describes a write that must never be repeated blind; see `WalmartHttpClient.requestWrite`. */
interface WriteContext {
  /** Dotted operation id, e.g. `orders.refund`. */
  operation: string;
  /** The purchase-order or template id the write targets. */
  target?: string;
  /** What the caller should read before resending. */
  guidance: string;
}

/** A completed 2xx response. */
interface HttpResult {
  status: number;
  json: unknown;
  correlationId: string;
}

/** Fills `{placeholders}` in an operation path, URL-encoding each value. */
function operationPath(op: OperationSpec, params: Record<string, string> = {}): string {
  return op.path.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const value = params[key];
    if (value === undefined || value === "") {
      throw new WalmartConfigurationError(
        `Operation ${op.id} requires a non-empty "${key}" path parameter.`,
      );
    }
    return encodeURIComponent(value);
  });
}

/**
 * Applies an opaque pagination cursor.
 *
 * Walmart returns `nextCursor` in two observed forms: a bare token, and a ready-made query
 * string (`?limit=20&offset=20`). Both are passed back untouched — the first as the
 * `nextCursor` parameter, the second appended verbatim — so the SDK never has to understand
 * the cursor's contents.
 */
export function applyCursor(spec: RequestSpec, cursor: string): RequestSpec {
  if (cursor.startsWith("?")) return { ...spec, rawQuery: cursor.slice(1) };
  return { ...spec, query: { ...spec.query, nextCursor: cursor } };
}

/**
 * HTTP core: URL and header construction, token injection, and error mapping.
 *
 * Deliberately thin (ADR 0001) — one `fetch` per call, no retries, no rate-limit modelling.
 * Credentials only ever appear in outbound headers; response bodies are redacted before they
 * can reach an error object.
 */
export class WalmartHttpClient {
  readonly config: ResolvedConfig;
  readonly #tokens: TokenCache;

  constructor(config: ResolvedConfig, tokens: TokenCache) {
    this.config = config;
    this.#tokens = tokens;
  }

  buildUrl(spec: RequestSpec): URL {
    const url = new URL(`${this.config.baseUrl}${operationPath(spec.operation, spec.pathParams)}`);
    for (const [key, value] of Object.entries(spec.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    if (spec.rawQuery !== undefined && spec.rawQuery !== "") {
      for (const [key, value] of new URLSearchParams(spec.rawQuery)) {
        url.searchParams.set(key, value);
      }
    }
    return url;
  }

  async request(spec: RequestSpec, options: RequestOptions = {}): Promise<HttpResult> {
    const token = await this.#tokens.get(options);
    return this.#send(spec, options, token.accessToken, this.config.correlationId());
  }

  /**
   * One dispatch of a write whose outcome must never be guessed (`orders.refund`,
   * `shipping.updateTemplate`).
   *
   * Identical to {@link request} on success and on a definite refusal (`4xx`, including `429`
   * and `401`, which Walmart rejects before applying anything). Once the request has been
   * dispatched, a transport failure, a timeout, a caller abort or a `5xx` answer leaves the
   * outcome unknown, so they surface as {@link WalmartIndeterminateWriteError} instead of a
   * retry-looking network or API error. Failing to obtain the access token happens BEFORE
   * dispatch, so it surfaces unchanged: nothing was sent.
   */
  async requestWrite(
    spec: RequestSpec,
    options: RequestOptions,
    ctx: WriteContext,
  ): Promise<HttpResult> {
    const token = await this.#tokens.get(options);
    const correlationId = this.config.correlationId();
    const submittedAt = new Date(this.config.now()).toISOString();
    const abortedBeforeSend = options.signal?.aborted === true;
    try {
      return await this.#send(spec, options, token.accessToken, correlationId);
    } catch (err) {
      const transport = err instanceof WalmartNetworkError || isAbortError(err);
      // A caller abort that was already in force never reached the wire.
      if (transport && !abortedBeforeSend) {
        const reason = err instanceof Error ? err.message : "transport failure";
        throw new WalmartIndeterminateWriteError(
          `The ${ctx.operation} request was dispatched but its outcome is unknown (${reason}). ${ctx.guidance}`,
          {
            operation: ctx.operation,
            target: ctx.target,
            submittedAt,
            correlationId: err instanceof WalmartNetworkError ? err.correlationId : correlationId,
            cause: err,
            guidance: ctx.guidance,
          },
        );
      }
      if (err instanceof WalmartApiError && (err.status >= 500 || err.status === 408)) {
        throw new WalmartIndeterminateWriteError(
          `Walmart answered HTTP ${err.status} to ${ctx.operation}, so the write may or may not have been applied. ${ctx.guidance}`,
          {
            operation: ctx.operation,
            target: ctx.target,
            submittedAt,
            status: err.status,
            upstreamCode: err.upstreamCode,
            correlationId: err.correlationId,
            cause: err,
            guidance: ctx.guidance,
          },
        );
      }
      // A definite refusal (4xx). It stays a WalmartApiError, but a money-moving write must never
      // advertise `retryable: true`: a 429 resend without a read-back is how a refund is paid twice.
      if (err instanceof WalmartApiError && err.retryable) {
        throw new WalmartApiError(`${err.message} Do not resend blindly. ${ctx.guidance}`, {
          status: err.status,
          upstreamCode: err.upstreamCode,
          body: err.body,
          errors: err.errors,
          retryable: false,
          correlationId: err.correlationId,
          cause: err,
        });
      }
      throw err;
    }
  }

  async #send(
    spec: RequestSpec,
    options: RequestOptions,
    accessToken: string,
    correlationId: string,
  ): Promise<HttpResult> {
    const headers = buildApiHeaders(this.config, correlationId, accessToken);

    let body: RequestBody | undefined;
    if (spec.form !== undefined) {
      body = spec.form;
    } else if (spec.json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(spec.json);
    }

    const response = await sendRaw({
      url: this.buildUrl(spec),
      method: spec.operation.method,
      headers,
      body,
      timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
      signal: options.signal,
      fetch: this.config.fetch,
      correlationId,
    });

    const bodyText = this.config.secrets.redact(response.bodyText);

    if (response.status < 200 || response.status >= 300) {
      // A 401 means the cached token is no longer honoured; drop it so the next call re-mints
      // instead of replaying a dead credential for the rest of its nominal lifetime.
      if (response.status === 401) this.#tokens.clear();
      throw toUpstreamError({
        status: response.status,
        bodyText,
        correlationId,
        operationId: spec.operation.id,
      });
    }

    return { status: response.status, json: parseJsonSafe(bodyText), correlationId };
  }
}
