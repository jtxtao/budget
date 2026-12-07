import { demoBooks } from "../devSeed";
import { addMonths, currentPeriod, todayISO } from "../utils";
import { callTool, PROMPTS, SERVER_INSTRUCTIONS, TOOLS } from "./tools";

/**
 * Every tool, run against the dev household the way the server runs it.
 *
 * What is pinned here is the contract with the model rather than the maths —
 * the maths is `headless.test.js`' and the tripwires' — : every tool answers,
 * no figure leaves in cents under a name that says dollars or the other way
 * round, ids carry their names, and a bad argument comes back as a sentence.
 */

const TODAY = todayISO();
const PERIOD = currentPeriod();

const context = (documents = demoBooks()) => ({
  documents,
  today: TODAY,
  source: { file: "/books.json", how: "configured", scope: "local" },
});

/** The one tool with a required argument gets one; every other runs bare. */
const REQUIRED = { category_trend: { budgetId: demoBooks().budgets[0].id } };

function call(name, args = {}, ctx = context()) {
  const outcome = callTool(name, args, ctx);
  if (!outcome.ok) throw new Error(`${name}: ${outcome.error}`);
  return outcome.result;
}

/** Every key anywhere in a value. */
function keysIn(value, found = new Set()) {
  if (Array.isArray(value)) value.forEach((item) => keysIn(item, found));
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      found.add(key);
      keysIn(item, found);
    }
  }
  return found;
}

test("every tool answers over a real household, with no unit left unconverted", () => {
  for (const tool of TOOLS) {
    const result = call(tool.name, REQUIRED[tool.name]);
    const keys = [...keysIn(result)];
    expect({ tool: tool.name, cents: keys.filter((k) => /cents$/i.test(k)) }).toEqual({
      tool: tool.name,
      cents: [],
    });
    expect({ tool: tool.name, bps: keys.filter((k) => /bps$/i.test(k)) }).toEqual({
      tool: tool.name,
      bps: [],
    });
    expect(() => JSON.stringify(result)).not.toThrow();
  }
});

test("every tool declares a JSON Schema object with no stray arguments allowed", () => {
  const names = new Set();
  for (const tool of TOOLS) {
    expect(tool.name).toMatch(/^[a-z_]+$/);
    expect(names.has(tool.name)).toBe(false);
    names.add(tool.name);
    expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(tool.description.length).toBeGreaterThan(40);
  }
  expect(SERVER_INSTRUCTIONS).toMatch(/Usd/);
  expect(PROMPTS[0].text({ period: "2026-03" })).toMatch(/2026-03/);
});

test("envelopes reports dollars that still close the identity, to the cent", () => {
  const e = call("envelopes", { period: PERIOD });
  const cents = (usd) => Math.round(usd * 100);
  const goals = e.goalRows.reduce((sum, row) => sum + cents(row.availableUsd), 0);
  expect(
    cents(e.toBeAssignedUsd) +
      cents(e.emergencyReservedUsd) +
      cents(e.assignedAheadUsd) +
      cents(e.totalAvailableUsd) +
      goals
  ).toBe(cents(e.openingUsd) + cents(e.cumIncomeUsd) - cents(e.cumSpentUsd));
  // An id travels with its name.
  const rent = e.rows.find((row) => row.kind === "category");
  expect(rent.budgetId).toEqual(expect.any(String));
  expect(rent.name).toEqual(expect.any(String));
});

describe("transactions", () => {
  test("filters, sorts newest first, and pages", () => {
    const all = call("transactions", { limit: 500 });
    expect(all.total).toBeGreaterThan(50);
    const dates = all.transactions.map((t) => t.date).filter(Boolean);
    expect([...dates].sort().reverse()).toEqual(dates);

    const page = call("transactions", { limit: 10, offset: 10 });
    expect(page.transactions.map((t) => t.id)).toEqual(all.transactions.slice(10, 20).map((t) => t.id));
    expect(page.nextOffset).toBe(20);
  });

  test("a date range, an amount floor, a kind and a payee narrow it", () => {
    const from = `${addMonths(PERIOD, -2)}-01`;
    const result = call("transactions", { from, to: TODAY, minAmount: "1,000", kind: "outflow" });
    for (const t of result.transactions) {
      expect(t.date >= from && t.date <= TODAY).toBe(true);
      expect(t.amountUsd).toBeGreaterThanOrEqual(1000);
      expect(t.kind).toBe("outflow");
      expect(t).toHaveProperty("accountName");
    }

    const books = demoBooks();
    const payee = books.payees[0];
    const byPayee = call("transactions", { payee: payee.name.slice(0, 4), limit: 500 });
    expect(byPayee.payeesMatched).toContain(payee.name);
    expect(byPayee.transactions.every((t) => byPayee.payeesMatched.includes(t.payeeName))).toBe(true);
  });

  test("a category matches split parts as well as whole records", () => {
    const books = demoBooks();
    const split = books.transactions.find((t) => Array.isArray(t.splits) && t.splits.length > 1);
    expect(split).toBeDefined();
    const partCategory = split.splits[1].budgetId;
    const result = call("transactions", { budgetId: partCategory, limit: 500 });
    expect(result.transactions.map((t) => t.id)).toContain(split.id);
  });
});

test("category_trend sums a category month by month, and a group across its categories", () => {
  const books = demoBooks();
  const budget = books.budgets[0];
  const one = call("category_trend", { budgetId: budget.id, months: 6 });
  expect(one.series.map((m) => m.period)).toEqual(
    [5, 4, 3, 2, 1, 0].map((back) => addMonths(PERIOD, -back))
  );
  const envelopes = call("envelopes", { period: PERIOD });
  const row = envelopes.rows.find((r) => r.budgetId === budget.id);
  expect(one.series[5].availableUsd).toBe(row.availableUsd);

  const group = call("category_trend", { groupId: budget.groupId, months: 3 });
  expect(group.categoryCount).toBe(books.budgets.filter((b) => b.groupId === budget.groupId).length);
});

test("payee_summary counts what the budget counts, and agrees with the report on income", () => {
  const summary = call("payee_summary", { sortBy: "income", limit: 200 });
  const report = call("spending_report", { range: "12m" });
  const total = summary.payees.reduce((sum, p) => sum + Math.round(p.incomeUsd * 100), 0);
  expect(total).toBe(Math.round(report.totalIncomeUsd * 100));
  expect(summary.payees[0].incomeUsd).toBeGreaterThan(0);
});

describe("arguments", () => {
  test.each([
    ["envelopes", { period: "2026-13" }, /YYYY-MM/],
    ["transactions", { from: "yesterday" }, /YYYY-MM-DD/],
    ["transactions", { limit: 501 }, /1 to 500/],
    ["transactions", { minAmount: "lots" }, /amount in dollars/],
    ["transactions", { kind: "refund" }, /one of/],
    ["spending_report", { range: "custom" }, /startPeriod/],
    ["spending_report", { range: "custom", startPeriod: "2030-01", endPeriod: "2029-01" }, /after/],
    ["category_trend", {}, /exactly one/],
    ["category_trend", { budgetId: "a", groupId: "b" }, /exactly one/],
    ["category_trend", { groupId: "no-such-group" }, /No group/],
    ["upcoming", { days: 0 }, /1 to 90/],
  ])("%s %j is refused with a sentence", (name, args, message) => {
    const outcome = callTool(name, args, context());
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(message);
  });

  test("an unknown tool is refused, not thrown", () => {
    expect(callTool("delete_everything", {}, context())).toEqual({
      ok: false,
      error: expect.stringMatching(/No tool/),
    });
  });
});

test("empty books answer every tool without failing", () => {
  for (const tool of TOOLS) {
    const outcome = callTool(tool.name, REQUIRED[tool.name] ?? {}, context({}));
    expect({ tool: tool.name, ok: outcome.ok, error: outcome.error }).toEqual({
      tool: tool.name,
      ok: true,
      error: undefined,
    });
  }
});
