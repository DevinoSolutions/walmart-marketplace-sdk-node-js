// Enforces the repository rule that the live test suite is READ-ONLY.
//
// The live tests in packages/sdk/test/live/ hit the REAL Walmart seller account; they must
// never mutate it. This guard fails CI when a live file gains a mutating SDK call, a raw
// write-shaped request, an ungated describe block, or when the guard itself would pass
// vacuously (no files found).
//
// The forbidden list is DERIVED, not hand-maintained: it loads packages/sdk/src/operations.ts
// and turns every `access: "write"` entry into a forbidden token. Adding a mutating operation
// to the SDK therefore extends this guard automatically. A handful of not-yet-implemented
// write surface (item retirement) is listed explicitly so it is blocked the day someone adds it.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { OperationSpec } from "../packages/sdk/src/operations.js";
import { buildRules, scanSource, selfTest } from "./live-readonly-rules.js";

const root = resolve(import.meta.dirname, "..");
const liveDir = join(root, "packages", "sdk", "test", "live");
const operationsFile = join(root, "packages", "sdk", "src", "operations.ts");

let failures = 0;
const fail = (msg: string): void => {
  failures += 1;
  console.error(`FAIL ${msg}`);
};

// Write surfaces the SDK does not implement yet. Listed so that the day `items.retire` lands, a
// live test that calls it is rejected before the account is touched. (`orders.refund` and
// `shipping.updateTemplate` left this list when they were implemented: they are now in
// operations.ts as writes, so the guard derives them.)
const FUTURE_WRITE_IDS = ["items.retire"] as const;

const operationsModule = (await import(pathToFileURL(operationsFile).href)) as {
  OPERATIONS?: Record<string, OperationSpec>;
};
const operations = Object.values(operationsModule.OPERATIONS ?? {});
if (operations.length === 0) {
  fail(`no operations loaded from ${relative(root, operationsFile)} — guard cannot derive rules`);
}

const writeIds = [
  ...operations.filter((op) => op.access === "write").map((op) => op.id),
  ...FUTURE_WRITE_IDS,
];
if (writeIds.length === 0) {
  fail("operation table declares no write operations — the derived guard would be empty");
}

const rules = buildRules(writeIds);

// The guard proves itself before it judges anyone: every dangerous call shape must still be
// caught (aliases, optional chains, bracket keys, destructuring, multi-line chains) and a
// read-only suite must still pass. A weakened rule fails here, not silently in review.
for (const problem of selfTest(rules)) fail(`guard self-test: ${problem}`);

let files: string[] = [];
try {
  files = readdirSync(liveDir).filter((f) => f.endsWith(".ts"));
} catch {
  fail(`live test directory missing at ${liveDir} — guard cannot verify anything`);
}
if (files.length === 0 && failures === 0) {
  fail("no live test files found — guard would pass vacuously; fix the path or the suite");
}

for (const file of files) {
  const path = join(liveDir, file);
  const rel = relative(root, path).replaceAll("\\", "/");
  const source = readFileSync(path, "utf8");
  const lines = source.split(/\r?\n/);
  const isTestFile = file.endsWith(".live.test.ts");
  for (const { line, why } of scanSource(source, rules)) {
    fail(`${rel}:${line} ${why} — the live suite is read-only`);
  }
  if (isTestFile && !lines.some((l) => l.includes("describe.skipIf(!liveEnabled)"))) {
    fail(`${rel} missing the describe.skipIf(!liveEnabled) gate`);
  }
}

if (failures > 0) {
  console.error(`\n${failures} read-only guard check(s) failed`);
  process.exit(1);
}
console.log(
  `Live suite read-only guard passed (${files.length} file(s) scanned, ` +
    `${writeIds.length} write operation(s) blocked)`,
);
