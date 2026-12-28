import { act, renderHook } from "@testing-library/react";
import AppProviders from "../contexts/AppProviders";
import { useAssignments } from "../contexts/AssignmentsContext";
import { useBudgets } from "../contexts/BudgetsContext";
import { useTransactions } from "../contexts/TransactionsContext";
import { demoBooks } from "../devSeed";
import useAccountBalances from "../hooks/useAccountBalances";
import useEnvelopes from "../hooks/useEnvelopes";
import useNetWorth from "../hooks/useNetWorth";
import useSpendingReport from "../hooks/useSpendingReport";
import { getStorageScope } from "../storage";
import { addMonths, currentPeriod, todayISO } from "../utils";
import { runMutation, runProbe } from "./headless";

/**
 * The MCP server's one promise: **its figures are the app's figures.**
 *
 * Asserted from outside, the way the tripwires are — the same books seeded into
 * `localStorage` and rendered under `AppProviders` the way every page reads
 * them, and handed to `runProbe` the way the server reads them, and the two
 * readings compared whole. If the server ever grew its own arithmetic, or the
 * headless path stopped meeting the stores' migrations, this is where it shows.
 */

const PERIOD = currentPeriod();

/**
 * The dev household plus the cases most likely to be counted differently on
 * two paths: a category that does not roll over, a month funded ahead, and a
 * refund. (The seed already carries splits and transfers across the budget
 * boundary.)
 */
function books() {
  const documents = demoBooks();
  const [first] = documents.budgets;
  documents.budgets = documents.budgets.map((budget) =>
    budget.id === first.id ? { ...budget, rolloverEnabled: false } : budget
  );
  documents.assignments = [
    ...documents.assignments,
    { id: "test-ahead", budgetId: first.id, period: addMonths(PERIOD, 1), assignedCents: 12345 },
  ];
  const checking = documents.accounts.find((account) => account.scope === "on-budget");
  documents.transactions = [
    ...documents.transactions,
    {
      id: "test-refund",
      kind: "inflow",
      payeeId: null,
      description: "Returned",
      amountCents: 4200,
      date: todayISO(),
      accountId: checking.id,
      toAccountId: null,
      budgetId: first.id,
      splits: null,
    },
  ];
  return documents;
}

function seed(documents) {
  localStorage.clear();
  for (const [key, value] of Object.entries(documents)) {
    localStorage.setItem(key, JSON.stringify(value));
  }
}

const wrapper = ({ children }) => <AppProviders>{children}</AppProviders>;

/** A value as data — the providers' mutators are functions on both sides. */
const asData = (value) => JSON.parse(JSON.stringify(value));

function inApp(hook) {
  return asData(renderHook(hook, { wrapper }).result.current);
}

describe("the headless reading equals the app's", () => {
  let documents;
  beforeEach(() => {
    documents = books();
    seed(documents);
  });

  test.each([
    ["useEnvelopes", () => useEnvelopes(PERIOD)],
    ["useEnvelopes, a year back", () => useEnvelopes(addMonths(PERIOD, -12))],
    ["useAccountBalances", () => useAccountBalances(PERIOD)],
    ["useSpendingReport", () => useSpendingReport(PERIOD, "12m")],
    ["useNetWorth", () => useNetWorth(PERIOD)],
  ])("%s", (_name, hook) => {
    const app = inApp(hook);
    localStorage.clear(); // the headless path must not be reading the cache
    expect(asData(runProbe(documents, hook))).toEqual(app);
  });
});

describe("runProbe", () => {
  test("writes nothing, and leaves no trace behind it", () => {
    const documents = books();
    const before = JSON.stringify(documents);
    localStorage.clear();

    runProbe(documents, function useReading() {
      return useEnvelopes(PERIOD);
    });

    expect(JSON.stringify(documents)).toBe(before);
    expect(localStorage.length).toBe(0);
    expect(window.__hbDesktop).toBeUndefined();
    expect(getStorageScope()).toBeNull();
  });

  test("the envelope identity holds on what it reads", () => {
    const envelopes = runProbe(books(), function useReading() {
      return useEnvelopes(PERIOD);
    });
    const goalAvailable = envelopes.goalRows.reduce((sum, row) => sum + row.availableCents, 0);
    expect(
      envelopes.toBeAssignedCents +
        envelopes.emergencyReservedCents +
        envelopes.assignedAheadCents +
        envelopes.totalAvailableCents +
        goalAvailable
    ).toBe(envelopes.openingCents + envelopes.cumIncomeCents - envelopes.cumSpentCents);
    expect(envelopes.assignedAheadCents).toBeGreaterThanOrEqual(12345);
  });

  test("each call reads only the books it is handed", () => {
    function useCount() {
      return useAccountBalances(PERIOD).rows.length;
    }
    const full = books();
    expect(runProbe(full, useCount)).toBe(full.accounts.length);
    expect(runProbe({}, useCount)).toBe(0);
    expect(runProbe(full, useCount)).toBe(full.accounts.length);
  });

  test("a hook that throws surfaces as a throw, not as a silent empty answer", () => {
    expect(() =>
      runProbe(books(), () => {
        throw new Error("boom");
      })
    ).toThrow("boom");
  });
});

/**
 * The write half's one promise, asserted the same way: **a change made by
 * `runMutation` is the change the app makes.** The same mutator is called once
 * in the app — `renderHook` under `AppProviders`, persisted to `localStorage`
 * by the stores themselves — and once headless, and the stored documents are
 * compared whole.
 */
describe("runMutation", () => {
  function useStores() {
    return {
      transactions: useTransactions(),
      budgets: useBudgets(),
      assignments: useAssignments(),
    };
  }

  /** The documents the app itself stores after one mutator call. */
  function inAppAfter(documents, step) {
    seed(documents);
    const { result } = renderHook(useStores, { wrapper });
    act(() => {
      step(result.current);
    });
    const stored = {};
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      stored[key] = JSON.parse(localStorage.getItem(key));
    }
    localStorage.clear();
    return stored;
  }

  const cases = [
    [
      "moving money between categories",
      (documents) => (stores) =>
        stores.assignments.moveBetweenBudgets({
          fromBudgetId: documents.budgets[0].id,
          toBudgetId: documents.budgets[1].id,
          period: PERIOD,
          amountCents: 2500,
        }),
    ],
    [
      "deleting a transaction",
      (documents) => (stores) => stores.transactions.deleteTransaction({ id: documents.transactions[3].id }),
    ],
    [
      "renaming a category",
      (documents) => (stores) =>
        stores.budgets.updateBudget({ id: documents.budgets[2].id, name: "Renamed by a test" }),
    ],
  ];

  test.each(cases)("%s stores what the app stores", (_name, make) => {
    const documents = books();
    const step = make(documents);
    const app = inAppAfter(documents, step);

    const outcome = runMutation(documents, useStores, [step]);
    expect(outcome.ok).toBe(true);
    expect(outcome.changed.length).toBeGreaterThan(0);
    for (const key of outcome.changed) expect({ key, value: outcome.documents[key] }).toEqual({ key, value: app[key] });
  });

  test("reports only what the steps moved, not what mount migrated", () => {
    const documents = books();
    const outcome = runMutation(documents, useStores, [
      (stores) => stores.budgets.updateBudget({ id: documents.budgets[0].id, name: "Only this" }),
    ]);
    expect(outcome.changed).toEqual(["budgets"]);
  });

  test("a refused step changes nothing and says why", () => {
    const documents = books();
    const outcome = runMutation(documents, useStores, [
      (stores) => stores.budgets.addBudget({ name: documents.budgets[0].name }),
    ]);
    expect(outcome).toMatchObject({ ok: false, error: expect.stringMatching(/already exists/) });
    expect(outcome.documents).toBeUndefined();
  });

  test("each step reads the books as the last one left them", () => {
    const documents = books();
    const account = documents.accounts.find((a) => a.scope === "on-budget");
    const outcome = runMutation(documents, useStores, [
      (stores) => stores.budgets.addBudget({ name: "Made in step one" }),
      (stores, results) =>
        stores.transactions.addTransaction({
          kind: "outflow",
          amountCents: 999,
          accountId: account.id,
          budgetId: results[0].id,
        }),
    ]);
    expect(outcome.ok).toBe(true);
    const added = outcome.documents.transactions.find((t) => t.id === outcome.results[1].id);
    expect(added.budgetId).toBe(outcome.results[0].id);
    expect(outcome.stores.budgets.budgets.some((b) => b.name === "Made in step one")).toBe(true);
  });

  test("a cascade lands whole: a deleted category's spending and funding move", () => {
    const documents = books();
    const [doomed] = documents.budgets;
    const outcome = runMutation(documents, useStores, [
      (stores) => stores.budgets.deleteBudget({ id: doomed.id }),
    ]);
    expect(outcome.changed.sort()).toEqual(["assignments", "budgets", "transactions"]);
    expect(outcome.documents.transactions.some((t) => t.budgetId === doomed.id)).toBe(false);
    expect(outcome.documents.assignments.some((a) => a.budgetId === doomed.id)).toBe(false);
  });

  test("leaves the handed books, the cache and the shell exactly as it found them", () => {
    const documents = books();
    const before = JSON.stringify(documents);
    localStorage.clear();

    runMutation(documents, useStores, [
      (stores) => stores.transactions.deleteTransaction({ id: documents.transactions[0].id }),
    ]);

    expect(JSON.stringify(documents)).toBe(before);
    expect(localStorage.length).toBe(0);
    expect(window.__hbDesktop).toBeUndefined();
    expect(getStorageScope()).toBeNull();
  });
});
