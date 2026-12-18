import { z } from "zod";
import type {
  RequestOptions,
  ShippingApi,
  ShippingTemplate,
  ShippingTemplateMethod,
  ShippingTemplateSummary,
  ShippingTemplatesPage,
  UpdateShippingTemplateInput,
  UpdateShippingTemplateResult,
} from "../types.js";
import { WalmartApiError, WalmartValidationError } from "../errors/index.js";
import { OPERATIONS } from "../operations.js";
import type { WalmartHttpClient } from "../client/http.js";
import { parseInput } from "../schemas/validate.js";
import { asIsoDate, asList, asNumber, asRecord, asString } from "../schemas/wire.js";

/**
 * Keys Walmart returns on a template read but does not take back on an update. Dropped from
 * every update body (the live ops script that did the same dropped exactly these).
 */
const READ_ONLY_TEMPLATE_KEYS = [
  "createdBy",
  "modifiedBy",
  "createdDate",
  "modifiedDate",
  "isMigrated",
] as const;

const updateMethodSchema = z.looseObject({
  shipMethod: z.string().min(1),
  status: z.string().min(1).optional(),
  configurations: z.array(z.record(z.string(), z.unknown())).min(1),
});

const updateSchema = z.looseObject({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  type: z.enum(["DEFAULT", "CUSTOM"]),
  rateModelType: z.enum(["TIERED_PRICING", "PER_SHIPMENT_PRICING"]),
  status: z.string().min(1).optional(),
  shippingMethods: z.array(updateMethodSchema).min(1),
});

const UPDATE_GUIDANCE =
  "Read the template with shipping.getTemplate to see whether the update landed before sending it again.";

function parseSummary(entry: Record<string, unknown>): ShippingTemplateSummary | undefined {
  const id = asString(entry.id);
  if (id === undefined) return undefined;
  return {
    id,
    name: asString(entry.name),
    type: asString(entry.type),
    rateModelType: asString(entry.rateModelType),
    status: asString(entry.status),
    isMigrated: typeof entry.isMigrated === "boolean" ? entry.isMigrated : undefined,
  };
}

/** Maps a full template payload; `undefined` when it carries no id. */
function parseTemplate(root: Record<string, unknown>): ShippingTemplate | undefined {
  const summary = parseSummary(root);
  if (summary === undefined) return undefined;
  const shippingMethods: ShippingTemplateMethod[] = asList(root.shippingMethods).map((method) => ({
    shipMethod: asString(method.shipMethod),
    status: asString(method.status),
    configurations: asList(method.configurations),
  }));
  return {
    ...summary,
    shippingMethods,
    createdBy: asString(root.createdBy),
    modifiedBy: asString(root.modifiedBy),
    createdAt: asIsoDate(root.createdDate),
    modifiedAt: asIsoDate(root.modifiedDate),
    raw: root,
  };
}

/**
 * Turns a template read with `shipping.getTemplate` into an update body: the template exactly
 * as Walmart sent it, minus the read-only keys. Edit the result (a `transitTime`, a charge) and
 * pass it to `shipping.updateTemplate`; nothing the caller does not touch changes.
 *
 * Throws {@link WalmartValidationError} when the template is too incomplete to send back
 * (missing name, type, rate model or methods).
 */
export function shippingTemplateToUpdateInput(
  template: ShippingTemplate,
): UpdateShippingTemplateInput {
  const body: Record<string, unknown> = { ...template.raw };
  for (const key of READ_ONLY_TEMPLATE_KEYS) delete body[key];
  return parseInput(updateSchema, body, "shippingTemplateToUpdateInput template");
}

export class ShippingApiImpl implements ShippingApi {
  readonly #http: WalmartHttpClient;

  constructor(http: WalmartHttpClient) {
    this.#http = http;
  }

  async listTemplates(options: RequestOptions = {}): Promise<ShippingTemplatesPage> {
    const result = await this.#http.request(
      { operation: OPERATIONS.shippingTemplatesList },
      options,
    );
    const root = asRecord(result.json);
    return {
      totalRecords: asNumber(root.totalRecords),
      templates: asList(root.shippingTemplates).flatMap((entry) => {
        const summary = parseSummary(entry);
        return summary === undefined ? [] : [summary];
      }),
    };
  }

  async getTemplate(templateId: string, options: RequestOptions = {}): Promise<ShippingTemplate> {
    const validId = parseInput(z.string().min(1), templateId, "shipping.getTemplate templateId");
    const result = await this.#http.request(
      { operation: OPERATIONS.shippingTemplatesGet, pathParams: { templateId: validId } },
      options,
    );
    const template = parseTemplate(asRecord(result.json));
    if (template === undefined) {
      throw new WalmartApiError(`Walmart returned no shipping template "${validId}".`, {
        status: result.status,
        body: result.json,
        correlationId: result.correlationId,
      });
    }
    return template;
  }

  async updateTemplate(
    templateId: string,
    input: UpdateShippingTemplateInput,
    options: RequestOptions = {},
  ): Promise<UpdateShippingTemplateResult> {
    const validId = parseInput(z.string().min(1), templateId, "shipping.updateTemplate templateId");
    const parsed = parseInput(updateSchema, input, "shipping.updateTemplate input");
    if (parsed.id !== undefined && parsed.id !== validId) {
      throw new WalmartValidationError(
        `Invalid shipping.updateTemplate input: id "${parsed.id}" does not match templateId "${validId}".`,
        [{ path: "id", message: "must equal the templateId argument" }],
      );
    }
    const body: Record<string, unknown> = { ...parsed, id: validId };
    for (const key of READ_ONLY_TEMPLATE_KEYS) delete body[key];

    const result = await this.#http.requestWrite(
      {
        operation: OPERATIONS.shippingTemplatesUpdate,
        pathParams: { templateId: validId },
        json: body,
      },
      options,
      {
        operation: OPERATIONS.shippingTemplatesUpdate.id,
        target: validId,
        guidance: UPDATE_GUIDANCE,
      },
    );
    // A 2xx means Walmart took the update; an unreadable echo must not look like a failure.
    return {
      templateId: validId,
      status: result.status,
      template: parseTemplate(asRecord(result.json)),
      correlationId: result.correlationId,
      raw: result.json,
    };
  }
}
