import { act, renderHook } from "@testing-library/react";
import AppProviders from "../contexts/AppProviders";
import { useTransactions } from "../contexts/TransactionsContext";
import { demoBooks } from "../devSeed";
import { snapshotScope } from "../storage";
import { applyBookChanges } from "./applyChanges";

/**
 * A change from the connector lands in the live stores the way another tab's
 * edit does, so what the household sees updates at once and the store's own
 * effect carries it on (to the account, when signed in).
 */

function seed(documents) {
  localStorage.clear();
  for (const [key, value] of Object.entries(documents)) localStorage.setItem(key, JSON.stringify(value));
}

const wrapper = ({ children }) => <AppProviders>{children}</AppProviders>;

test("a change reaches the store that is already mounted", () => {
  const documents = demoBooks();
  seed(documents);
  const { result } = renderHook(() => useTransactions(), { wrapper });
  const expected = snapshotScope(null);
  const next = [...expected.transactions, { ...expected.transactions[0], id: "from-claude", description: "From Claude" }];

  let outcome;
  act(() => {
    outcome = applyBookChanges({ transactions: next }, expected);
  });

  expect(outcome).toEqual({ ok: true });
  expect(result.current.transactions.some((t) => t.id === "from-claude")).toBe(true);
  expect(JSON.parse(localStorage.getItem("transactions")).some((t) => t.id === "from-claude")).toBe(true);
});

test("nothing is applied when the books moved since the change was worked out", () => {
  seed(demoBooks());
  const expected = snapshotScope(null);
  localStorage.setItem("transactions", JSON.stringify([]));
  const outcome = applyBookChanges({ transactions: [{ id: "x" }] }, expected);
  expect(outcome).toMatchObject({ ok: false, error: expect.stringMatching(/changed/) });
  expect(localStorage.getItem("transactions")).toBe("[]");
});

test("only the books are ever written", () => {
  seed(demoBooks());
  const outcome = applyBookChanges({ booksKey: "nope" }, {});
  expect(outcome.ok).toBe(false);
  expect(localStorage.getItem("booksKey")).toBeNull();
});
