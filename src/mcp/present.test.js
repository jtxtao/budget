import { present } from "./present";

/**
 * The two rewrites every tool result goes through, pinned directly — a units
 * mistake here would be wrong in every tool at once, and quietly.
 */

const names = {
  budgets: new Map([["b1", "Groceries"]]),
  payees: new Map([["p1", "Corner Shop"]]),
  accounts: new Map([["a1", "Checking"]]),
  goals: new Map(),
  recipients: new Map(),
};

test("money becomes dollars under a name that says so, rates become percent", () => {
  expect(present({ spentCents: 123456, rateBps: 575, cents: 5, bps: 190, owedCents: null }, names)).toEqual({
    spentUsd: 1234.56,
    ratePct: 5.75,
    usd: 0.05,
    pct: 1.9,
    owedUsd: null,
  });
});

test("only numbers are converted — a field that merely ends in the unit is left alone", () => {
  const value = { pointsCents: { a: 1 }, byCents: ["x"], label: "Bps", note: "Cents" };
  expect(present(value, names)).toEqual(value);
});

test("ids gain the names they resolve to, and keep the id", () => {
  expect(present({ budgetId: "b1", payeeId: "p1", toAccountId: "a1", budgetIds: ["b1", "gone"] }, names)).toEqual({
    budgetId: "b1",
    budgetName: "Groceries",
    payeeId: "p1",
    payeeName: "Corner Shop",
    toAccountId: "a1",
    toAccountName: "Checking",
    budgetIds: ["b1", "gone"],
    budgetNames: ["Groceries"],
  });
});

test("a dangling id is kept and named nothing — inert but kept", () => {
  expect(present({ budgetId: "gone" }, names)).toEqual({ budgetId: "gone" });
});

test("a record already named for itself is not named twice", () => {
  expect(present({ budgetId: "b1", name: "Groceries" }, names)).toEqual({ budgetId: "b1", name: "Groceries" });
});

test("an embedded account record becomes which account it is", () => {
  const account = { id: "a1", name: "Checking", type: "asset", openingBalanceCents: 100 };
  expect(present({ account, balanceCents: 500 }, names)).toEqual({
    accountId: "a1",
    accountName: "Checking",
    balanceUsd: 5,
  });
});

test("functions are not data, and omitted keys go at any depth", () => {
  expect(
    present({ add: () => {}, rows: [{ days: [1], keep: 1 }], days: [2] }, names, { omit: ["days"] })
  ).toEqual({ rows: [{ keep: 1 }] });
});

test("Maps and Sets come out as plain JSON", () => {
  expect(present({ by: new Map([["k", { totalCents: 100 }]]), ids: new Set(["a"]) }, names)).toEqual({
    by: { k: { totalUsd: 1 } },
    ids: ["a"],
  });
});
