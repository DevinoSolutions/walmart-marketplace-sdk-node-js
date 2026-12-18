import { describe, expect, it } from "vitest";
import {
  shippingTemplateToUpdateInput,
  WalmartApiError,
  WalmartAuthError,
  WalmartIndeterminateWriteError,
  WalmartNetworkError,
  WalmartValidationError,
  type UpdateShippingTemplateInput,
} from "../src/index.js";
import type { MockRoute, RecordedCall } from "../src/testing/index.js";
import {
  apiCalls,
  createHangingHarness,
  createHarness,
  errorRoute,
  jsonRoute,
  loadFixture,
  TEST_ACCESS_TOKEN,
} from "./helpers.js";

const TEMPLATE_PATH = "/v3/settings/shipping/templates/TEMPLATE-FIXTURE-1";
const templateFixture = loadFixture<Record<string, unknown>>("shipping-template-default.json");

const putCalls = (calls: RecordedCall[]): RecordedCall[] =>
  apiCalls(calls).filter((c) => c.method === "PUT");

/** Reads the fixture template through the SDK, so the update body starts from a real read. */
async function readTemplate() {
  const { client } = createHarness([
    jsonRoute("GET", "/v3/settings/shipping/templates", templateFixture),
  ]);
  return client.shipping.getTemplate("TEMPLATE-FIXTURE-1");
}

function walmartError(code: string, description: string): unknown {
  return { error: [{ code, description, severity: "ERROR", category: "DATA" }] };
}

describe("shippingTemplateToUpdateInput", () => {
  it("is the template as Walmart sent it minus the read-only keys", async () => {
    const template = await readTemplate();
    const input = shippingTemplateToUpdateInput(template);

    const expected: Record<string, unknown> = { ...templateFixture };
    for (const key of ["createdBy", "modifiedBy", "createdDate", "modifiedDate", "isMigrated"]) {
      delete expected[key];
    }
    expect(input).toEqual(expected);
    expect(input).not.toHaveProperty("createdDate");
    expect(input).not.toHaveProperty("isMigrated");
    // The deep region tree survives untouched.
    expect(JSON.stringify(input.shippingMethods)).toBe(JSON.stringify(expected.shippingMethods));
  });

  it("refuses a template too incomplete to send back", async () => {
    const template = await readTemplate();
    const broken = { ...template, raw: { id: "T-1", name: "No methods" } };
    expect(() => shippingTemplateToUpdateInput(broken)).toThrow(WalmartValidationError);
  });
});

describe("shipping.updateTemplate wire format", () => {
  it("PUTs the whole template to the template path with the Global API headers", async () => {
    const { client, calls } = createHarness([
      jsonRoute("PUT", "/v3/settings/shipping/templates", templateFixture),
    ]);
    const input = shippingTemplateToUpdateInput(await readTemplate());
    const method = input.shippingMethods[0];
    const configs = method?.configurations ?? [];
    configs[0] = { ...configs[0], transitTime: 2 };

    const result = await client.shipping.updateTemplate("TEMPLATE-FIXTURE-1", input);

    const [call] = putCalls(calls);
    expect(putCalls(calls)).toHaveLength(1);
    expect(call?.url.pathname).toBe(TEMPLATE_PATH);
    expect(call?.headers.get("WM_MARKET")).toBe("ca");
    expect(call?.headers.get("WM_GLOBAL_VERSION")).toBe("3.1");
    expect(call?.headers.get("WM_SEC.ACCESS_TOKEN")).toBe(TEST_ACCESS_TOKEN);
    expect(call?.headers.get("Content-Type")).toBe("application/json");

    const sent = call?.bodyJson as Record<string, unknown>;
    expect(sent).toMatchObject({
      id: "TEMPLATE-FIXTURE-1",
      name: "Default Template",
      type: "DEFAULT",
      rateModelType: "PER_SHIPMENT_PRICING",
      status: "ACTIVE",
    });
    // Only the one edited transitTime differs from the template that was read.
    const sentConfigs = (
      sent.shippingMethods as Array<{ configurations: Array<{ transitTime: number }> }>
    )[0]?.configurations;
    expect(sentConfigs?.map((c) => c.transitTime)).toEqual([2, 7]);
    for (const key of ["createdBy", "modifiedBy", "createdDate", "modifiedDate", "isMigrated"]) {
      expect(sent).not.toHaveProperty(key);
    }
    expect(result).toMatchObject({ templateId: "TEMPLATE-FIXTURE-1", status: 200 });
    expect(result.template?.id).toBe("TEMPLATE-FIXTURE-1");
  });

  it("sends the body exactly, key for key", async () => {
    const { client, calls } = createHarness([
      jsonRoute("PUT", "/v3/settings/shipping/templates", templateFixture),
    ]);
    const input = shippingTemplateToUpdateInput(await readTemplate());
    await client.shipping.updateTemplate("TEMPLATE-FIXTURE-1", input);

    const expected: Record<string, unknown> = { ...templateFixture };
    for (const key of ["createdBy", "modifiedBy", "createdDate", "modifiedDate", "isMigrated"]) {
      delete expected[key];
    }
    expect(putCalls(calls)[0]?.bodyJson).toEqual(expected);
  });

  it("fills in the id from the path and strips read-only keys a caller left in", async () => {
    const { client, calls } = createHarness([
      jsonRoute("PUT", "/v3/settings/shipping/templates", templateFixture),
    ]);
    const base = shippingTemplateToUpdateInput(await readTemplate());
    const { id: _dropped, ...withoutId } = base;
    await client.shipping.updateTemplate("TEMPLATE-FIXTURE-1", {
      ...withoutId,
      createdDate: 1,
      isMigrated: true,
    } as UpdateShippingTemplateInput);

    const sent = putCalls(calls)[0]?.bodyJson as Record<string, unknown>;
    expect(sent.id).toBe("TEMPLATE-FIXTURE-1");
    expect(sent).not.toHaveProperty("createdDate");
    expect(sent).not.toHaveProperty("isMigrated");
  });

  it("URL-encodes the template id", async () => {
    const { client, calls } = createHarness([
      jsonRoute("PUT", "/v3/settings/shipping/templates", templateFixture),
    ]);
    const base = shippingTemplateToUpdateInput(await readTemplate());
    await client.shipping.updateTemplate("T/1 2", { ...base, id: "T/1 2" });
    expect(putCalls(calls)[0]?.url.pathname).toBe("/v3/settings/shipping/templates/T%2F1%202");
  });

  it("returns a result without a template when the 2xx body is unreadable", async () => {
    const { client } = createHarness([
      {
        method: "PUT",
        pathPattern: "/v3/settings/shipping/templates",
        reply: () => ({ status: 200 }),
      },
    ]);
    const result = await client.shipping.updateTemplate(
      "TEMPLATE-FIXTURE-1",
      shippingTemplateToUpdateInput(await readTemplate()),
    );
    expect(result.status).toBe(200);
    expect(result.template).toBeUndefined();
  });
});

describe("shipping.updateTemplate input validation (nothing is sent)", () => {
  async function valid(): Promise<UpdateShippingTemplateInput> {
    return shippingTemplateToUpdateInput(await readTemplate());
  }

  it("rejects an id that disagrees with the path", async () => {
    const { client, calls } = createHarness([]);
    await expect(
      client.shipping.updateTemplate("TEMPLATE-FIXTURE-1", { ...(await valid()), id: "OTHER" }),
    ).rejects.toBeInstanceOf(WalmartValidationError);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["an empty name", { name: "" }],
    ["an unknown type", { type: "PRIVATE" }],
    ["an unknown rate model", { rateModelType: "FLAT" }],
    ["no shipping methods", { shippingMethods: [] }],
    [
      "a method with no configurations",
      { shippingMethods: [{ shipMethod: "STANDARD", configurations: [] }] },
    ],
    ["a method with no shipMethod", { shippingMethods: [{ configurations: [{}] }] }],
  ])("rejects %s", async (_name, patch) => {
    const { client, calls } = createHarness([]);
    await expect(
      client.shipping.updateTemplate("TEMPLATE-FIXTURE-1", {
        ...(await valid()),
        ...patch,
      } as never),
    ).rejects.toBeInstanceOf(WalmartValidationError);
    expect(calls).toHaveLength(0);
  });

  it("rejects an empty template id", async () => {
    const { client, calls } = createHarness([]);
    await expect(client.shipping.updateTemplate("", await valid())).rejects.toBeInstanceOf(
      WalmartValidationError,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("shipping.updateTemplate is sent exactly once, whatever goes wrong", () => {
  it.each([500, 502, 503, 504, 520])(
    "HTTP %i is not retried and surfaces as an INDETERMINATE outcome",
    async (status) => {
      const { client, calls } = createHarness([
        errorRoute(
          "PUT",
          "/v3/settings/shipping/templates",
          status,
          walmartError("500.SYSTEM_ERROR", "boom"),
        ),
      ]);
      const error = await client.shipping
        .updateTemplate("TEMPLATE-FIXTURE-1", shippingTemplateToUpdateInput(await readTemplate()))
        .catch((e: unknown) => e);

      expect(putCalls(calls)).toHaveLength(1);
      expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
      expect(error).toMatchObject({
        operation: "shipping.updateTemplate",
        target: "TEMPLATE-FIXTURE-1",
        status,
        retryable: false,
      });
      expect((error as WalmartIndeterminateWriteError).guidance).toMatch(/getTemplate/);
    },
  );

  it("HTTP 429 is not retried and stays a plain WalmartApiError that does not advertise retryable", async () => {
    const { client, calls } = createHarness([
      errorRoute(
        "PUT",
        "/v3/settings/shipping/templates",
        429,
        walmartError("REQUEST_THRESHOLD_VIOLATED", "slow"),
      ),
    ]);
    const error = await client.shipping
      .updateTemplate("TEMPLATE-FIXTURE-1", shippingTemplateToUpdateInput(await readTemplate()))
      .catch((e: unknown) => e);

    expect(putCalls(calls)).toHaveLength(1);
    expect(error).toBeInstanceOf(WalmartApiError);
    expect(error).not.toBeInstanceOf(WalmartIndeterminateWriteError);
    expect(error).toMatchObject({ status: 429, retryable: false });
  });

  it("a network error is not retried and is INDETERMINATE", async () => {
    const dropped: MockRoute = {
      method: "PUT",
      pathPattern: "/v3/settings/shipping/templates",
      reply: () => {
        throw new TypeError("fetch failed");
      },
    };
    const { client, calls } = createHarness([dropped]);
    const error = await client.shipping
      .updateTemplate("TEMPLATE-FIXTURE-1", shippingTemplateToUpdateInput(await readTemplate()))
      .catch((e: unknown) => e);

    expect(putCalls(calls)).toHaveLength(1);
    expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
    expect((error as WalmartIndeterminateWriteError).cause).toBeInstanceOf(WalmartNetworkError);
  });

  it("a timeout is not retried and is INDETERMINATE", async () => {
    const { client, hits } = createHangingHarness("/v3/settings/shipping/templates", {
      timeoutMs: 25,
    });
    const error = await client.shipping
      .updateTemplate("TEMPLATE-FIXTURE-1", shippingTemplateToUpdateInput(await readTemplate()))
      .catch((e: unknown) => e);

    expect(hits()).toBe(1);
    expect(error).toBeInstanceOf(WalmartIndeterminateWriteError);
    expect((error as WalmartIndeterminateWriteError).cause).toMatchObject({ timeout: true });
  });
});

describe("shipping.updateTemplate error mapping (live-observed bodies)", () => {
  it("maps the 2026-11-29 'name already used' 400 to WalmartApiError, not retryable", async () => {
    const { client, calls } = createHarness([
      errorRoute("PUT", "/v3/settings/shipping/templates", 400, {
        errors: [
          {
            code: "INVALID_REQUEST_CONTENT.GMP_SHIPPING_TEMPLATE_API",
            field: "name",
            description:
              "This template name is already being used by another template on your profile.  Please choose a different name for your shipping template.",
            severity: "ERROR",
            category: "DATA",
          },
        ],
      }),
    ]);
    const error = await client.shipping
      .updateTemplate("TEMPLATE-FIXTURE-1", shippingTemplateToUpdateInput(await readTemplate()))
      .catch((e: unknown) => e);

    expect(putCalls(calls)).toHaveLength(1);
    expect(error).toBeInstanceOf(WalmartApiError);
    expect(error).toMatchObject({
      status: 400,
      upstreamCode: "INVALID_REQUEST_CONTENT.GMP_SHIPPING_TEMPLATE_API",
      retryable: false,
    });
    expect((error as WalmartApiError).errors[0]?.field).toBe("name");
  });

  it("maps the 2026-11-27 suspended-partner 403 to WalmartApiError", async () => {
    const { client } = createHarness([
      errorRoute(
        "PUT",
        "/v3/settings/shipping/templates",
        403,
        walmartError(
          "FORBIDDEN.GMP_GATEWAY_API",
          "Partner is SUSPENDED, can't access API: v3/settings for PUT",
        ),
      ),
    ]);
    await expect(
      client.shipping.updateTemplate(
        "TEMPLATE-FIXTURE-1",
        shippingTemplateToUpdateInput(await readTemplate()),
      ),
    ).rejects.toMatchObject({ status: 403, upstreamCode: "FORBIDDEN.GMP_GATEWAY_API" });
  });

  it("maps a 401 to WalmartAuthError", async () => {
    const { client } = createHarness([
      errorRoute("PUT", "/v3/settings/shipping/templates", 401, walmartError("UNAUTHORIZED", "no")),
    ]);
    await expect(
      client.shipping.updateTemplate(
        "TEMPLATE-FIXTURE-1",
        shippingTemplateToUpdateInput(await readTemplate()),
      ),
    ).rejects.toBeInstanceOf(WalmartAuthError);
  });
});
