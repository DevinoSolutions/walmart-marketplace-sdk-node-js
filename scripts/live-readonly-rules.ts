// Detection rules for scripts/check-live-readonly.ts, kept here so the guard can test itself.
//
// The scan works on the WHOLE file (comments blanked, strings kept), not line by line, so a
// call split across lines (`client.orders\n  .refund(`), reached through an alias
// (`const o = client.orders; o.refund(...)`), an optional chain (`orders?.refund(`), a
// bracket key (`orders["refund"](`) or a destructure (`const { refund } = client.orders`) is
// caught exactly like the plain form. The rules are receiver-independent on purpose: a live
// test has no business touching a write verb through ANY object.
//
// A computed member whose key is not a plain literal (`o[k]`, `o["re" + "fund"]`,
// `o?.[name](...)`) can reach any method without spelling it, so it is rejected outright: the
// live suite indexes with literals only (`items[0]`, `row["field"]`).

interface Finding {
  line: number;
  why: string;
}

interface Rule {
  re: RegExp;
  why: string;
}

/** Verbs that mutate the seller account, whatever object they hang off. */
const MUTATING_VERBS = [
  "submit",
  "update",
  "retire",
  "acknowledge",
  "ship",
  "cancel",
  "refund",
  "updateTemplate",
] as const;

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Blanks line comments and block comments but keeps string and template literals intact, and
 * keeps every newline so line numbers survive. A `//` inside a string (a URL) is not a comment,
 * so code after it on the same line is still scanned.
 */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i] as string;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      i += 2;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      out += ch;
      i += 1;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === "\\") {
          out += source[i] as string;
          i += 1;
        }
        if (i < source.length) out += source[i] as string;
        i += 1;
      }
      if (i < source.length) out += ch;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** Builds the forbidden-pattern list from the operation ids that are writes. */
export function buildRules(writeIds: readonly string[]): Rule[] {
  const rules: Rule[] = [];
  const verbs = new Set<string>(MUTATING_VERBS);
  for (const id of writeIds) {
    const [module, method] = id.split(".");
    if (module === undefined || method === undefined) continue;
    verbs.add(method);
    rules.push({
      re: new RegExp(`\\b${escape(module)}\\s*(?:\\?\\.|\\.)\\s*${escape(method)}\\b`),
      why: `${id} (write)`,
    });
    rules.push({
      re: new RegExp(`["'\`]${escape(id)}["'\`]`),
      why: `${id} operation id (write)`,
    });
  }
  for (const verb of verbs) {
    const v = escape(verb);
    // Any property access to the verb, whatever the receiver, with or without a call.
    rules.push({
      re: new RegExp(`(?:\\?\\.|\\.)\\s*${v}\\b`),
      why: `property access .${verb} (mutating verb; any receiver, alias or chain)`,
    });
    // Bracket / string key: o["refund"], o?.["refund"].
    rules.push({
      re: new RegExp(`\\[\\s*["'\`]${v}["'\`]\\s*\\]`),
      why: `string key ["${verb}"] (mutating verb)`,
    });
    // Destructuring: const { refund } = client.orders; const { refund: r } = ...
    rules.push({
      re: new RegExp(`\\{[^{}]*\\b${v}\\b[^{}]*\\}\\s*=[^=>]`),
      why: `destructured ${verb} (mutating verb)`,
    });
    // A bare call through a local alias.
    rules.push({
      re: new RegExp(`(?<![A-Za-z0-9_.])${v}\\s*\\(`, "i"),
      why: `unqualified mutating call ${verb}(...)`,
    });
  }
  // Dynamic member access can hide any of the above. A computed key that is not a lone
  // string/number literal (`o[k]`, `o["re" + "fund"]`, `o?.[k]`, `f()[k]`) is rejected on any
  // receiver; keywords before `[` (`return [..]`, `of [..]`) are array literals, not access.
  rules.push({
    re: /(?:\b(?!(?:return|of|in|typeof|await|yield|case|else|void|throw|new|default|extends|as|delete)\b)[A-Za-z_$][\w$]*|[)\]])\s*(?:\?\.\s*)?\[\s*(?!\])(?!(?:\d+|"[^"\n]*"|'[^'\n]*'|`[^`$\n]*`)\s*\])/,
    why: "computed member access with a non-literal key (can reach a write without naming it)",
  });
  rules.push({
    re: /\bReflect\s*\.\s*(get|apply)\b/,
    why: "Reflect member access can hide a write",
  });
  rules.push({ re: /\beval\s*\(|\bnew\s+Function\s*\(/, why: "dynamic code can hide a write" });
  // Raw write-shaped traffic. The only POST the live suite makes is the token call, and that
  // goes through the SDK — a POST/PUT/DELETE spelled out in a live file is always a bug.
  rules.push({
    re: /["'`](POST|PUT|DELETE|PATCH)["'`]/i,
    why: "raw write-verb request (all live traffic must be reads)",
  });
  rules.push({ re: /\/v3\/(feeds|inventory|price)\b/, why: "raw write endpoint path" });
  // Every live call goes through the SDK; no raw network access.
  rules.push({
    re: /\bfetch\s*\(/,
    why: "raw fetch() in the live suite — every live call must go through the SDK",
  });
  return rules;
}

/** Returns one finding per rule per match, with 1-based line numbers. */
export function scanSource(source: string, rules: readonly Rule[]): Finding[] {
  const code = stripComments(source);
  const findings: Finding[] = [];
  for (const { re, why } of rules) {
    const global = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    for (const match of code.matchAll(global)) {
      const line = code.slice(0, match.index).split("\n").length;
      findings.push({ line, why });
    }
  }
  return findings;
}

/** Source that MUST be rejected. */
const MUST_FAIL: Array<[string, string]> = [
  ["plain call", "await client.orders.refund(po, input);"],
  ["template update", "await client.shipping.updateTemplate(id, body);"],
  ["alias then call", "const o = client.orders;\nawait o.refund(po, input);"],
  ["alias of the method", "const f = client.orders.refund;\nawait f(po, input);"],
  ["optional chain", "await client?.orders?.refund(po, input);"],
  ["optional chain on receiver", "const o = client.orders;\nawait o?.refund(po, input);"],
  ["bracket key", 'await client.orders["refund"](po, input);'],
  ["optional bracket key", "await o?.['refund'](po, input);"],
  ["template-literal key", "await o[`updateTemplate`](id, body);"],
  ["split over lines", "await client\n  .orders\n  .refund(po, input);"],
  ["split before the dot", "await client.orders\n    .refund(\n      po,\n    );"],
  ["destructured", "const { refund } = client.orders;\nawait refund(po, input);"],
  ["destructured with rename", "const { refund: r } = client.orders;"],
  ["destructured template update", "const { updateTemplate } = client.shipping;"],
  ["operation id string", 'const op = "orders.refund";'],
  ["ship", "await client.orders.ship(po, input);"],
  ["cancel via alias", "const orders = client.orders;\nawait orders.cancel(po, x);"],
  ["feeds submit", "await client.feeds.submit(x);"],
  ["inventory update", "await client.inventory.update(x);"],
  ["comment does not hide a later call", "/* note */ await client.orders.refund(po, i);"],
  [
    "a URL string does not start a comment",
    'const u = "https://example.invalid"; await client.orders.refund(po, i);',
  ],
  ["raw fetch", "await fetch(url);"],
  ["raw verb", 'await x({ method: "POST" });'],
  ["Reflect", 'Reflect.get(client.orders, "re" + "fund");'],
  ["computed key variable", "const k = name;\nawait o[k](po, input);"],
  ["computed key built from literals", 'await o["re" + "fund"](po, input);'],
  ["computed key on the client", "await client.orders[method](po, input);"],
  ["optional computed key", "await o?.[k](po, input);"],
  ["computed key after a call", "await getOrders()[k](po, input);"],
  ["computed key after an index", "await groups[0][k](po, input);"],
  ["computed key split over lines", "await o[\n  k\n](po, input);"],
  ["computed key read, not called", "const f = o[k];"],
];

/** Source that must NOT be rejected (reads, pure helpers, prose in comments). */
const MUST_PASS: Array<[string, string]> = [
  ["order read", "const order = await client.orders.get(po);"],
  ["orders list", "for await (const o of client.orders.listAll()) void o;"],
  ["insights read", "await client.insights.listUnpublishedItems({ fromDate: d });"],
  ["insights collect", "await client.insights.collectUnpublishedItems({ fromDate: d });"],
  ["template read", "await client.shipping.getTemplate(id);"],
  ["pure refund builder", "client.orders.buildFullRefund(order, '1', 'DamagedItem');"],
  ["pure template helper", "shippingTemplateToUpdateInput(template);"],
  [
    "line comment",
    "// client.orders.refund(po, input) would be a write\nawait client.orders.get(po);",
  ],
  ["block comment", "/*\n * client.orders.refund(po)\n * orders?.refund(\n */\nconst a = 1;"],
  ["field names that merely contain a verb", "const x = row.updatedAt ?? row.shipped;"],
  ["numeric index", "const first = page.items[0];\nconst last = rows[12];"],
  ["literal string key", 'const v = row["field"];\nconst w = row?.["field"];'],
  ["array literals after keywords", "for (const x of [a, b]) void x;\nreturn [1, 2];"],
  ["array literal and type syntax", "const a = [1, 2];\nconst b: string[] = [];"],
];

/**
 * Proves the rules still catch every dangerous shape and still allow a read-only suite.
 * Returns human-readable problems; an empty list means the guard is sound.
 */
export function selfTest(rules: readonly Rule[]): string[] {
  const problems: string[] = [];
  for (const [name, source] of MUST_FAIL) {
    if (scanSource(source, rules).length === 0) problems.push(`not caught: ${name}`);
  }
  for (const [name, source] of MUST_PASS) {
    const found = scanSource(source, rules);
    if (found.length > 0) problems.push(`falsely rejected: ${name} (${found[0]?.why ?? "?"})`);
  }
  return problems;
}
