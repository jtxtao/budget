import { UNCATEGORIZED_BUDGET_ID, TO_BE_ASSIGNED } from "../contexts/constants";
import { demoBooks } from "../devSeed";
import useEnvelopes from "../hooks/useEnvelopes";
import { currentPeriod, todayISO } from "../utils";
import { runProbe } from "./headless";
import { callTool } from "./tools";
import { callWriteTool, WRITE_INSTRUCTIONS, WRITE_TOOLS } from "./writeTools";

/**
 * The write tools, run over the dev household the way the server runs them —
 * which is to say without a disk: `callWriteTool` answers with what would be
 * written, and `booksWriter.test.js` is where it is written.
 *
 * What is pinned here is the contract with the model and the safety of the
 * change: every tool previews without writing, a delete needs confirming, an id
 * that names nothing is refused before any mutator runs, the app's own refusals
 * come back as its own sentences, only what moved is handed over to write, and
 * the envelope identity still closes over the books afterwards. Whether the
 * mutators do what the app does is `headless.test.js`' parity cases.
 */

const TODAY = todayISO();
const PERIOD = currentPeriod();

const context = (documents) => ({
  documents,
  today: TODAY,
  source: { file: "/books.json", how: "configured", books: "local" },
});

function fixture() {
  const documents = demoBooks();
  return {
    documents,
    account: documents.accounts.find((a) => a.scope === "on-budget"),
    budget: documents.budgets[0],
    other: documents.budgets[1],
    transaction: documents.transactions.find((t) => t.kind === "outflow" && !t.splits),
    goal: documents.savingsGoals[0],
  };
}

/** One valid call per tool, so every one can be run. */
function validArgs(f) {
  return {
    add_transaction: { kind: "outflow", amount: "12.34", accountId: f.account.id, budgetId: f.budget.id, payee: "A New Shop" },
    update_transaction: { id: f.transaction.id, amount: 99, description: "Corrected" },
    delete_transaction: { id: f.transaction.id, confirm: true },
    add_category: { name: "Pet care", planned: 40 },
    update_category: { id: f.budget.id, name: "Renamed", planned: "123.45" },
    delete_category: { id: f.budget.id, reassignToId: f.other.id, confirm: true },
    set_assigned: { budgetId: f.budget.id, period: PERIOD, amount: 321 },
    move_money: { fromBudgetId: f.budget.id, toBudgetId: f.other.id, period: PERIOD, amount: 25 },
    add_account: { name: "Holiday savings", scope: "off-budget", opening: 500 },
    update_account: { id: f.account.id, name: "Main checking" },
  };
}

function apply(name, args, documents) {
  const outcome = callWriteTool(name, args, context(documents));
  if (!outcome.ok) throw new Error(`${name}: ${outcome.error}`);
  return { ...outcome, after: { ...documents, ...outcome.write } };
}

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

/** The tripwire's identity, over whatever the books now say. */
function identityCloses(documents) {
  const e = runProbe(documents, () => useEnvelopes(PERIOD));
  const goals = e.goalRows.reduce((sum, row) => sum + row.availableCents, 0);
  return (
    e.toBeAssignedCents + e.emergencyReservedCents + e.assignedAheadCents + e.totalAvailableCents + goals ===
    e.openingCents + e.cumIncomeCents - e.cumSpentCents
  );
}

test("every write tool declares a strict schema, a dry run, and a description", () => {
  const f = fixture();
  const args = validArgs(f);
  for (const tool of WRITE_TOOLS) {
    expect(tool.name).toMatch(/^(add|update|delete|set|move)_[a-z_]+$/);
    expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(tool.inputSchema.properties.dryRun).toBeDefined();
    expect(tool.description.length).toBeGreaterThan(40);
    expect(args[tool.name]).toBeDefined();
    if (tool.name.startsWith("delete_")) expect(tool.inputSchema.properties.confirm).toBeDefined();
  }
  expect(WRITE_INSTRUCTIONS).toMatch(/dryRun/);
});

describe.each(WRITE_TOOLS.map((tool) => tool.name))("%s", (name) => {
  test("a dry run previews the change, hands over nothing to write, and speaks in dollars", () => {
    const f = fixture();
    const before = JSON.stringify(f.documents);
    const outcome = apply(name, { ...validArgs(f)[name], dryRun: true }, f.documents);

    expect(outcome.apply).toBe(false);
    expect(outcome.result.status).toBe("preview");
    expect(Object.keys(outcome.write).length).toBeGreaterThan(0);
    expect(JSON.stringify(f.documents)).toBe(before);
    const units = [...keysIn(outcome.result)].filter((key) => /(cents|bps)$/i.test(key));
    expect(units).toEqual([]);
  });

  test("applied, it hands over only the documents that moved, and the identity still closes", () => {
    const f = fixture();
    const outcome = apply(name, validArgs(f)[name], f.documents);

    expect(outcome.apply).toBe(true);
    expect(outcome.result.status).toBe("applied");
    for (const [key, value] of Object.entries(outcome.write)) {
      expect(JSON.stringify(value)).not.toBe(JSON.stringify(f.documents[key]));
    }
    expect(identityCloses(outcome.after)).toBe(true);
  });
});

describe("what a change reports", () => {
  test("a new transaction to a new payee adds both, with names beside the ids", () => {
    const f = fixture();
    const { result, after, write } = apply("add_transaction", validArgs(f).add_transaction, f.documents);

    expect(Object.keys(write).sort()).toEqual(["payees", "transactions"]);
    const [added] = result.changes.transactions.added;
    expect(added).toMatchObject({ amountUsd: 12.34, payeeName: "A New Shop", budgetName: f.budget.name, date: TODAY });
    expect(after.payees.filter((p) => p.name === "A New Shop")).toHaveLength(1);
    expect(result.envelopes.find((row) => row.budgetId === f.budget.id)).toMatchObject({
      availableAfterUsd: expect.any(Number),
    });
  });

  test("an existing payee is reused rather than added again", () => {
    const f = fixture();
    const payee = f.documents.payees[0];
    const { write, result } = apply(
      "add_transaction",
      { ...validArgs(f).add_transaction, payee: payee.name.toUpperCase() },
      f.documents
    );
    expect(Object.keys(write)).toEqual(["transactions"]);
    expect(result.changes.transactions.added[0].payeeId).toBe(payee.id);
  });

  test("moving money leaves to be assigned where it was", () => {
    const f = fixture();
    const { result } = apply("move_money", validArgs(f).move_money, f.documents);
    expect(result.pool.toBeAssignedAfterUsd).toBe(result.pool.toBeAssignedBeforeUsd);
    expect(result.envelopes.map((row) => row.budgetId).sort()).toEqual([f.budget.id, f.other.id].sort());
  });

  test("assigning from the pool is a move from to-be-assigned", () => {
    const f = fixture();
    const { result } = apply(
      "move_money",
      { fromBudgetId: TO_BE_ASSIGNED, toBudgetId: f.budget.id, amount: 10 },
      f.documents
    );
    expect(result.pool.toBeAssignedAfterUsd).toBeCloseTo(result.pool.toBeAssignedBeforeUsd - 10, 2);
  });

  test("a savings goal can be assigned to by its own id", () => {
    const f = fixture();
    const { write } = apply("set_assigned", { goalId: f.goal.id, amount: 50 }, f.documents);
    expect(Object.keys(write)).toEqual(["savingsGoalAssignments"]);
  });

  test("a change that moves nothing is reported, and nothing is handed over", () => {
    const f = fixture();
    const outcome = apply("update_category", { id: f.budget.id, name: f.budget.name }, f.documents);
    expect(outcome).toMatchObject({ apply: false, write: {} });
    expect(outcome.result.status).toBe("unchanged");
  });

  test("a long cascade is cut down for the model, with the counts kept whole", () => {
    const f = fixture();
    const { result } = apply("delete_category", { id: f.budget.id, confirm: true }, f.documents);
    const moved = f.documents.transactions.filter((t) => t.budgetId === f.budget.id).length;
    expect(result.changes.transactions.counts.updated).toBe(moved);
    expect(result.changes.transactions.updated.length).toBeLessThanOrEqual(20);
    expect(result.changes.transactions.updated[0].after.budgetId).toBe(UNCATEGORIZED_BUDGET_ID);
  });
});

describe("refusals", () => {
  test("a delete without confirm only describes what it would do", () => {
    const f = fixture();
    for (const name of ["delete_transaction", "delete_category"]) {
      const { confirm, ...args } = validArgs(f)[name];
      const outcome = apply(name, args, f.documents);
      expect(outcome.apply).toBe(false);
      expect(outcome.result.status).toBe("needs confirm");
    }
  });

  test.each([
    ["add_transaction", (f) => ({ kind: "outflow", amount: 5, accountId: "nope", budgetId: f.budget.id }), /No account/],
    ["add_transaction", (f) => ({ kind: "outflow", amount: 5, accountId: f.account.id, budgetId: "nope" }), /No category/],
    ["update_transaction", () => ({ id: "nope", amount: 5 }), /No transaction/],
    ["delete_category", (f) => ({ id: f.budget.id, reassignToId: f.budget.id, confirm: true }), /different category/],
    ["set_assigned", (f) => ({ budgetId: f.budget.id, goalId: f.goal.id, amount: 1 }), /exactly one/],
    ["set_assigned", () => ({ goalId: "nope", amount: 1 }), /No savings goal/],
    ["move_money", (f) => ({ fromBudgetId: f.budget.id, toBudgetId: "nope", amount: 1 }), /No category/],
    ["add_transaction", (f) => ({ kind: "outflow", amount: "lots", accountId: f.account.id }), /amount/],
    ["add_transaction", (f) => ({ kind: "sideways", amount: 1, accountId: f.account.id }), /kind must be/],
    ["update_account", (f) => ({ id: f.account.id, openingDate: "21/12/2026" }), /openingDate/],
  ])("%s refuses a bad argument before any mutator runs", (name, make, message) => {
    const f = fixture();
    const outcome = callWriteTool(name, make(f), context(f.documents));
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(message);
  });

  test.each([
    ["an expense with no category", (f) => ["add_transaction", { kind: "outflow", amount: 5, accountId: f.account.id }]],
    ["a split that does not add up", (f) => [
      "add_transaction",
      {
        kind: "outflow",
        amount: 10,
        accountId: f.account.id,
        splits: [{ budgetId: f.budget.id, amount: 4 }, { budgetId: f.other.id, amount: 5 }],
      },
    ]],
    ["a duplicate category", (f) => ["add_category", { name: f.budget.name }]],
    ["a duplicate account", (f) => ["add_account", { name: f.account.name }]],
  ])("the app's own rule refuses %s, in its own words", (_case, make) => {
    const f = fixture();
    const [name, args] = make(f);
    const outcome = callWriteTool(name, args, context(f.documents));
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/^Not changed: /);
  });

  test("an unknown tool is named", () => {
    expect(callWriteTool("drop_tables", {}, context({}))).toEqual({ ok: false, error: 'No tool named "drop_tables".' });
  });
});

test("a change, once written, is what the read tools then report", () => {
  const f = fixture();
  const { after } = apply("add_transaction", validArgs(f).add_transaction, f.documents);
  const found = callTool("transactions", { payee: "A New Shop" }, context(after));
  expect(found.ok).toBe(true);
  expect(found.result.total).toBe(1);
});
