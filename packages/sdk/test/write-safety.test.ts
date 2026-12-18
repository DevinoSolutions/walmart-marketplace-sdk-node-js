import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createWalmartClient,
  shippingTemplateToUpdateInput,
  WalmartIndeterminateWriteError,
  WalmartNetworkError,
  type WalmartClient,
} from "../src/index.js";
import { createMockFetch, type MockRoute } from "../src/testing/index.js";
import {
  apiCalls,
  createHarness,
  errorRoute,
  jsonRoute,
  loadFixture,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  tokenRoute,
} from "./helpers.js";

const templateFixture = loadFixture<Record<string, unknown>>("shipping-template-default.json");
const orderFixture = loadFixture("order-delivered.json");

const advertisesRetry = (error: unknown): boolean =>
  (error as { retryable?: unknown }).retryable === true;

describe("no error thrown by shipping.updateTemplate advertises retryable: true", () => {
  async function updateInput() {
    const { client } = createHarness([
      jsonRoute("GET", "/v3/settings/shipping/templates", templateFixture),
    ]);
    return shippingTemplateToUpdateInput(await client.shipping.getTemplate("TEMPLATE-FIXTURE-1"));
  }

  it.each([400, 401, 403, 404, 408, 409, 429, 500, 502, 503, 504])("HTTP %i", async (status) => {
    const { client, calls } = createHarness([
      errorRoute("PUT", "/v3/settings/shipping/templates", status, ""),
    ]);
    const error = await client.shipping
      .updateTemplate("TEMPLATE-FIXTURE-1", await updateInput())
      .catch((e: unknown) => e);
    expect(apiCalls(calls).filter((c) => c.method === "PUT")).toHaveLength(1);
    expect(error).toBeInstanceOf(Error);
    expect(advertisesRetry(error)).toBe(false);
  });

  it("a network error", async () => {
    const dropped: MockRoute = {
      method: "PUT",
      pathPattern: "/v3/settings/shipping/templates",
      reply: () => {
        throw new TypeError("fetch failed");
      },
    };
    const { client } = createHarness([dropped]);
    const error = await client.shipping
      .updateTemplate("TEMPLATE-FIXTURE-1", await updateInput())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
    expect(advertisesRetry(error)).toBe(false);
  });

  it("a 429 says to read the template before sending again", async () => {
    const { client } = createHarness([
      errorRoute("PUT", "/v3/settings/shipping/templates", 429, ""),
    ]);
    const error = await client.shipping
      .updateTemplate("TEMPLATE-FIXTURE-1", await updateInput())
      .catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/Do not resend blindly.*getTemplate/);
  });
});

describe("redirects are never followed", () => {
  it("every request, writes included, is sent with redirect: error", async () => {
    const inits: Array<{ method?: string; redirect?: string }> = [];
    const { fetch } = createMockFetch([
      jsonRoute("POST", "/refund", orderFixture),
      jsonRoute("PUT", "/v3/settings/shipping/templates", templateFixture),
      jsonRoute("GET", "/v3/settings/shipping/templates", templateFixture),
      tokenRoute(),
    ]);
    const spy: typeof globalThis.fetch = (input, init) => {
      inits.push({ method: init?.method, redirect: init?.redirect });
      return fetch(input, init);
    };
    const client = createWalmartClient({
      clientId: TEST_CLIENT_ID,
      clientSecret: TEST_CLIENT_SECRET,
      market: "ca",
      fetch: spy,
    });
    const template = await client.shipping.getTemplate("TEMPLATE-FIXTURE-1");
    await client.shipping.updateTemplate(
      "TEMPLATE-FIXTURE-1",
      shippingTemplateToUpdateInput(template),
    );
    await client.orders.refund("PO-FIXTURE-1", {
      lines: [
        {
          lineNumber: "1",
          reason: "DamagedItem",
          charges: [{ chargeType: "PRODUCT", amount: 1 }],
        },
      ],
    });

    expect(inits.map((i) => i.method)).toEqual(["POST", "GET", "PUT", "POST"]);
    expect(inits.every((i) => i.redirect === "error")).toBe(true);
  });
});

describe("a real 307 can neither replay the POST nor leak the token", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    );
  });

  function listen(
    handler: (
      req: IncomingMessage,
      body: string,
    ) => { status: number; headers?: Record<string, string | undefined>; body?: string },
  ): Promise<{ server: Server; port: number }> {
    return new Promise((resolve) => {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const out = handler(req, Buffer.concat(chunks).toString("utf8"));
          res.writeHead(out.status, out.headers);
          res.end(out.body ?? "");
        });
      });
      servers.push(server);
      server.listen(0, "127.0.0.1", () =>
        resolve({ server, port: (server.address() as AddressInfo).port }),
      );
    });
  }

  async function setup(): Promise<{
    client: WalmartClient;
    primary: string[];
    elsewhere: Array<{ path: string; token?: string }>;
  }> {
    const elsewhere: Array<{ path: string; token?: string }> = [];
    const other = await listen((req) => {
      elsewhere.push({
        path: req.url ?? "",
        token: req.headers["wm_sec.access_token"] as string | undefined,
      });
      return { status: 200, body: "{}" };
    });
    const primary: string[] = [];
    const main = await listen((req) => {
      primary.push(`${req.method} ${req.url}`);
      if (req.url === "/v3/token") {
        return {
          status: 200,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ access_token: "tok", token_type: "Bearer", expires_in: 900 }),
        };
      }
      return { status: 307, headers: { Location: `http://127.0.0.1:${other.port}/stolen` } };
    });
    const client = createWalmartClient({
      clientId: TEST_CLIENT_ID,
      clientSecret: TEST_CLIENT_SECRET,
      market: "ca",
      baseUrl: `http://127.0.0.1:${main.port}`,
    });
    return { client, primary, elsewhere };
  }

  it("a refund answered with 307 is sent once, never followed, and is an unknown outcome", async () => {
    const { client, primary, elsewhere } = await setup();
    const error = await client.orders
      .refund("PO-1", {
        lines: [
          {
            lineNumber: "1",
            reason: "DamagedItem",
            charges: [{ chargeType: "PRODUCT", amount: 1 }],
          },
        ],
      })
      .catch((e: unknown) => e);

    expect(primary.filter((p) => p.startsWith("POST /v3/orders/PO-1/refund"))).toHaveLength(1);
    expect(elsewhere).toEqual([]);
    expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
    expect(advertisesRetry(error)).toBe(false);
  });

  it("a read answered with 307 is not followed either (the token header would travel)", async () => {
    const { client, elsewhere } = await setup();
    const error = await client.orders.get("PO-1").catch((e: unknown) => e);
    expect(elsewhere).toEqual([]);
    expect(error).toBeInstanceOf(WalmartNetworkError);
  });
});
