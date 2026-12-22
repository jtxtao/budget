import { demoBooks } from "../devSeed";
import { todayISO } from "../utils";
import { answerRequest } from "./answer";

/**
 * The tab's answer to one request: the desktop server's tools over the books
 * the tab holds, with the household's two switches in front of every change.
 */

const context = (overrides = {}) => ({
  documents: demoBooks(),
  today: todayISO(),
  allowWrites: true,
  canWrite: true,
  books: "Home",
  ...overrides,
});

const add = (documents) => ({
  name: "add_transaction",
  arguments: {
    kind: "outflow",
    amount: "9.99",
    accountId: documents.accounts.find((a) => a.scope === "on-budget").id,
    budgetId: documents.budgets[0].id,
  },
});

test("a read tool answers with the same JSON the desktop server would", () => {
  const answer = answerRequest({ name: "books_overview", arguments: { books: "ignored" } }, context());
  expect(answer.ok).toBe(true);
  expect(answer.write).toBeNull();
  const result = JSON.parse(answer.text);
  expect(result.counts.transactions).toBe(demoBooks().transactions.length);
  expect(result.source).toMatchObject({ books: "Home" });
});

test("a change comes back as the documents to apply, and touches nothing itself", () => {
  const ctx = context();
  const before = JSON.stringify(ctx.documents);
  const answer = answerRequest(add(ctx.documents), ctx);
  expect(answer.ok).toBe(true);
  expect(JSON.parse(answer.text).status).toBe("applied");
  expect(Object.keys(answer.write)).toEqual(["transactions"]);
  expect(JSON.stringify(ctx.documents)).toBe(before);
});

test("a dry run hands back nothing to apply", () => {
  const ctx = context();
  const request = add(ctx.documents);
  const answer = answerRequest({ ...request, arguments: { ...request.arguments, dryRun: true } }, ctx);
  expect(answer.ok).toBe(true);
  expect(answer.write).toBeNull();
});

test("with changes switched off, a write tool is refused and says where to switch them on", () => {
  const ctx = context({ allowWrites: false });
  const answer = answerRequest(add(ctx.documents), ctx);
  expect(answer).toMatchObject({ ok: false, write: null });
  expect(answer.text).toMatch(/Let Claude make changes/);
  // Reading still works.
  expect(answerRequest({ name: "list_accounts" }, ctx).ok).toBe(true);
});

test("a viewer of a shared household cannot change it", () => {
  const ctx = context({ canWrite: false });
  expect(answerRequest(add(ctx.documents), ctx)).toMatchObject({ ok: false, text: expect.stringMatching(/viewer/) });
});

test("the app's own refusals and unknown tools come back as sentences", () => {
  const ctx = context();
  const request = add(ctx.documents);
  const { budgetId, ...noCategory } = request.arguments;
  expect(answerRequest({ ...request, arguments: noCategory }, ctx)).toMatchObject({ ok: false, text: expect.stringMatching(/^Not changed: /) });
  expect(answerRequest({ name: "drop_tables" }, ctx)).toMatchObject({ ok: false, text: 'No tool named "drop_tables".' });
});
