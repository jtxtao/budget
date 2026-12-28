import { ACCOUNT_SCOPES, ACCOUNT_TYPES, ASSET_CLASSES, useAccounts } from "../contexts/AccountsContext";
import { useAssignments } from "../contexts/AssignmentsContext";
import { useBudgets } from "../contexts/BudgetsContext";
import { TO_BE_ASSIGNED, UNCATEGORIZED_BUDGET_ID } from "../contexts/constants";
import { usePayees } from "../contexts/PayeesContext";
import { useSavingsGoalAssignments } from "../contexts/SavingsGoalAssignmentsContext";
import { useSavingsGoals } from "../contexts/SavingsGoalsContext";
import { TRANSACTION_KINDS, useTransactions } from "../contexts/TransactionsContext";
import useEnvelopes from "../hooks/useEnvelopes";
import { STORE_KEYS } from "../storage";
import { isValidISODate, toCents, toPeriod } from "../utils";
import { runMutation, runProbe } from "./headless";
import { present, useNameIndex } from "./present";
import {
  DATE,
  optionalDate,
  optionalEnum,
  optionalMoney,
  optionalPeriod,
  optionalString,
  PERIOD,
  schema,
  ToolInputError,
} from "./tools";

/**
 * The MCP server's write tools: off unless the household turns them on, and
 * every change made by the app's own mutators (see `runMutation` in
 * `headless.js`).
 *
 * A write tool is `{ name, title, description, inputSchema, destructive, plan }`.
 * `plan(context, args)` checks its arguments the way the read tools do — the
 * app's own parsers, a `ToolInputError` with a sentence — and checks that every
 * id it was handed names a live record, then returns the **steps**: calls to
 * the same mutators the app's forms call. It never edits a document itself.
 *
 * Checking ids here is not the app's rule — the stores keep a dangling
 * reference "inert but kept" on purpose — but it is the caller's job, the way a
 * form's select only offers what exists. A model that mistypes an id would
 * otherwise file real money under a category nothing renders.
 *
 * `callWriteTool` runs the steps over a copy of the books and answers with what
 * moved — records added, changed and removed, with names, in dollars — and how
 * the pool and the touched envelopes stand before and after. It **never touches
 * the disk**: what it hands back is the documents to write, and `booksWriter.js`
 * is the only thing that writes them. So a dry run and a real one are the same
 * computation, and the preview is exactly the change.
 *
 * Every tool takes `dryRun`, which previews and writes nothing. The deletes
 * take `confirm` as well, and without it answer with the preview: the model
 * sees what would go before it can make it go.
 */

/** Shown at connection when writes are on, after `SERVER_INSTRUCTIONS`. */
export const WRITE_INSTRUCTIONS = `Writing is switched on: the tools whose names start add_, update_, delete_, set_ and move_ change the household's books.

- Only change the books when the household asks you to. Look first: find ids with list_categories, list_accounts and transactions rather than guessing them.
- Every write tool takes "dryRun": true to preview a change without making it. Use it when the change is large or you are unsure, and show the household what would change.
- delete_ tools need "confirm": true. Without it they only describe what would be removed. Deleting a category moves its spending and funding to another category (Uncategorized unless "reassignToId" says otherwise); it does not delete transactions.
- Amounts are dollars, as numbers or text ("12.50", "1,200"). Dates are "YYYY-MM-DD"; months are "YYYY-MM".
- The app's own rules apply and a refused change comes back as a sentence: an expense needs a category and every transaction needs an account; a split's parts must add up to the whole.
- Every applied change saves a backup copy of the books file first; the result names it. Say what you changed, with the figures from the result.
- The desktop app keeps the books in memory while it is open, so writes are refused until it is closed.`;

const KINDS = Object.values(TRANSACTION_KINDS);
const BOOK_KEYS = new Set(STORE_KEYS);
const SCOPES = Object.values(ACCOUNT_SCOPES);

const DRY_RUN = {
  type: "boolean",
  description: "Preview the change without making it. Defaults to false.",
};
const CONFIRM = {
  type: "boolean",
  description: "Must be true to delete. Without it, the answer describes what would be removed and nothing changes.",
};
const MONEY = { type: ["number", "string"], description: 'Dollars, like 25 or "1,200.50".' };
const SIGNED_MONEY = {
  type: ["number", "string"],
  description: "Dollars. May be negative, to take money back out.",
};
const SPLITS = {
  type: "array",
  description:
    "Divide the amount between categories: two or more parts whose amounts add up to the whole. Pass null on update_transaction to undo a split.",
  items: {
    type: "object",
    properties: { budgetId: { type: "string" }, amount: MONEY },
    required: ["budgetId", "amount"],
    additionalProperties: false,
  },
};

// ---------------------------------------------------------------------------
// Arguments.

function flag(args, key) {
  const value = args[key];
  if (value == null) return false;
  if (typeof value !== "boolean") throw new ToolInputError(`${key} must be true or false.`);
  return value;
}

function optionalFlag(args, key) {
  if (args[key] == null) return undefined;
  return flag(args, key);
}

function required(args, key, read) {
  const value = read(args, key);
  if (value == null) throw new ToolInputError(`${key} is required.`);
  return value;
}

/** Money as the stores take it: a string `toCents` reads, junk refused here. */
function money(args, key) {
  const cents = optionalMoney(args, key);
  return cents == null ? null : cents;
}

function signedMoney(args, key) {
  const value = args[key];
  if (value == null || value === "") return null;
  const cents = toCents(typeof value === "number" ? String(value) : value);
  if (cents == null) {
    throw new ToolInputError(`${key} must be an amount in dollars, like 25, -10 or "1,200.50".`);
  }
  return cents;
}

/** Text that may be deliberately emptied: undefined is "say nothing". */
function optionalText(args, key) {
  if (!(key in args)) return undefined;
  const value = args[key];
  if (value == null) return "";
  if (typeof value !== "string") throw new ToolInputError(`${key} must be text.`);
  return value;
}

function readSplitArgs(args, key) {
  if (!(key in args)) return undefined;
  const value = args[key];
  if (value == null) return null;
  if (!Array.isArray(value)) throw new ToolInputError(`${key} must be a list of parts.`);
  return value.map((part, index) => {
    if (!part || typeof part !== "object") {
      throw new ToolInputError(`Part ${index + 1} of ${key} must be { budgetId, amount }.`);
    }
    const budgetId = optionalString(part, "budgetId");
    if (!budgetId) throw new ToolInputError(`Part ${index + 1} of ${key} needs a budgetId.`);
    const amountCents = optionalMoney(part, "amount");
    if (amountCents == null) throw new ToolInputError(`Part ${index + 1} of ${key} needs an amount.`);
    return { budgetId, amountCents };
  });
}

// ---------------------------------------------------------------------------
// What the books hold, for checking ids before a step names them.

function useLookup() {
  const { transactions } = useTransactions();
  const { budgets, groups } = useBudgets();
  const { accounts } = useAccounts();
  const { goals } = useSavingsGoals();
  const { payees } = usePayees();
  return { transactions, budgets, groups, accounts, goals, payees };
}

function lookup(context) {
  return runProbe(context.documents, useLookup);
}

function mustFind(records, id, what, tool) {
  const found = records.find((record) => record.id === id);
  if (!found) throw new ToolInputError(`No ${what} with id "${id}". Look it up with ${tool}.`);
  return found;
}

function checkBudget(books, id) {
  if (id === UNCATEGORIZED_BUDGET_ID) return;
  mustFind(books.budgets, id, "category", "list_categories");
}

function checkAccount(books, id) {
  mustFind(books.accounts, id, "account", "list_accounts");
}

/** Every store a step can reach, read fresh before each step. */
function useStores() {
  return {
    transactions: useTransactions(),
    budgets: useBudgets(),
    assignments: useAssignments(),
    accounts: useAccounts(),
    payees: usePayees(),
    goals: useSavingsGoals(),
    goalAssignments: useSavingsGoalAssignments(),
  };
}

/**
 * Steps that settle who a payee is before a transaction names them: an
 * existing payee by name, or a new one. The step's result carries `payeeId`,
 * which the transaction's step reads with `payeeFrom`. Undefined says nothing
 * about the payee; "" takes it off.
 */
function payeeSteps(name) {
  if (name === undefined) return [];
  if (name === "") return [() => ({ ok: true, payeeId: null })];
  return [
    (stores) => {
      const existing = stores.payees.findPayeeByName(name);
      if (existing) return { ok: true, payeeId: existing.id };
      const added = stores.payees.addPayee({ name });
      return added.ok ? { ...added, payeeId: added.id } : added;
    },
  ];
}

const payeeFrom = (results) => results.find((result) => "payeeId" in result)?.payeeId;

// ---------------------------------------------------------------------------

const TRANSACTION_FIELDS = {
  kind: { type: "string", enum: KINDS, description: "outflow (spending), inflow (income, or a refund when it names a category) or transfer." },
  date: DATE,
  amount: MONEY,
  accountId: { type: "string", description: "Where the money left (or arrived, for an inflow). From list_accounts." },
  toAccountId: { type: "string", description: "Transfers only: where the money arrived." },
  budgetId: { type: "string", description: 'Category id from list_categories, or "Uncategorized". Required for an outflow; on an inflow it makes the inflow a refund.' },
  payee: { type: "string", description: "Who was paid, by name. An existing payee is reused; a new name adds one." },
  description: { type: "string", description: "A note beside the payee." },
  splits: SPLITS,
};

function checkTransactionRefs(books, fields) {
  if (fields.accountId) checkAccount(books, fields.accountId);
  if (fields.toAccountId) checkAccount(books, fields.toAccountId);
  if (fields.budgetId) checkBudget(books, fields.budgetId);
  for (const part of fields.splits ?? []) checkBudget(books, part.budgetId);
}

export const WRITE_TOOLS = [
  {
    name: "add_transaction",
    title: "Add a transaction",
    description:
      "Record one movement of money: spending, income, a refund or a transfer between two accounts. An outflow needs a category; every transaction needs an account. Splits divide it between categories.",
    inputSchema: schema(
      { ...TRANSACTION_FIELDS, dryRun: DRY_RUN },
      { required: ["kind", "amount", "accountId"] }
    ),
    plan(context, args) {
      const kind = required(args, "kind", (a, k) => optionalEnum(a, k, KINDS, null));
      const amountCents = required(args, "amount", money);
      const date = optionalDate(args, "date") ?? context.today;
      const fields = {
        kind,
        amountCents,
        date,
        accountId: optionalString(args, "accountId"),
        toAccountId: optionalString(args, "toAccountId"),
        budgetId: optionalString(args, "budgetId"),
        description: optionalString(args, "description") ?? "",
        splits: readSplitArgs(args, "splits") ?? null,
      };
      const payee = optionalString(args, "payee");
      checkTransactionRefs(lookup(context), fields);

      return {
        period: toPeriod(date),
        steps: [
          ...payeeSteps(payee ?? undefined),
          (stores, results) =>
            stores.transactions.addTransaction({ ...fields, payeeId: payeeFrom(results) ?? null }),
        ],
      };
    },
  },

  {
    name: "update_transaction",
    title: "Change a transaction",
    description:
      "Correct a transaction in place: any of its kind, date, amount, accounts, category, payee, description or split. Fields left out are left alone; payee \"\" clears it and splits null undoes a split.",
    inputSchema: schema(
      { id: { type: "string", description: "From the transactions tool." }, ...TRANSACTION_FIELDS, dryRun: DRY_RUN },
      { required: ["id"] }
    ),
    plan(context, args) {
      const id = required(args, "id", optionalString);
      const books = lookup(context);
      const current = mustFind(books.transactions, id, "transaction", "transactions");

      const patch = { id };
      if ("kind" in args) patch.kind = required(args, "kind", (a, k) => optionalEnum(a, k, KINDS, null));
      if ("date" in args) patch.date = required(args, "date", optionalDate);
      if ("amount" in args) patch.amountCents = required(args, "amount", money);
      for (const key of ["accountId", "toAccountId", "budgetId"]) {
        if (key in args) patch[key] = optionalString(args, key);
      }
      const description = optionalText(args, "description");
      if (description !== undefined) patch.description = description;
      const splits = readSplitArgs(args, "splits");
      if (splits !== undefined) patch.splits = splits;
      const payee = optionalText(args, "payee");
      checkTransactionRefs(books, patch);

      return {
        period: toPeriod(patch.date ?? current.date) ?? toPeriod(context.today),
        steps: [
          ...payeeSteps(payee === undefined ? undefined : payee.trim()),
          (stores, results) => {
            const payeeId = payeeFrom(results);
            return stores.transactions.updateTransaction(
              payeeId === undefined ? patch : { ...patch, payeeId }
            );
          },
        ],
      };
    },
  },

  {
    name: "delete_transaction",
    title: "Delete a transaction",
    description:
      "Take one transaction off the ledger (and any gift record about it). Needs confirm: true; without it, answers with what would be removed.",
    destructive: true,
    inputSchema: schema(
      { id: { type: "string", description: "From the transactions tool." }, confirm: CONFIRM, dryRun: DRY_RUN },
      { required: ["id"] }
    ),
    plan(context, args) {
      const id = required(args, "id", optionalString);
      const current = mustFind(lookup(context).transactions, id, "transaction", "transactions");
      return {
        period: toPeriod(current.date) ?? toPeriod(context.today),
        steps: [(stores) => stores.transactions.deleteTransaction({ id })],
      };
    },
  },

  {
    name: "add_category",
    title: "Add a category",
    description:
      "Add a budget category (an envelope), with an optional standing monthly estimate, savings goal, group and rollover setting.",
    inputSchema: schema(
      {
        name: { type: "string" },
        planned: { ...MONEY, description: "Standing monthly estimate in dollars. Defaults to 0." },
        goal: { ...MONEY, description: "A balance the category is saving towards, in dollars." },
        groupId: { type: "string", description: "Category group id, from list_categories." },
        rolloverEnabled: { type: "boolean", description: "Whether overspending carries into next month. Defaults to true." },
        dryRun: DRY_RUN,
      },
      { required: ["name"] }
    ),
    plan(context, args) {
      const name = required(args, "name", optionalString);
      const fields = { name };
      const planned = money(args, "planned");
      if (planned != null) fields.plannedCents = planned;
      const goal = money(args, "goal");
      if (goal != null) fields.goalCents = goal;
      const groupId = optionalString(args, "groupId");
      if (groupId) {
        mustFind(lookup(context).groups, groupId, "category group", "list_categories");
        fields.groupId = groupId;
      }
      const rollover = optionalFlag(args, "rolloverEnabled");
      if (rollover !== undefined) fields.rolloverEnabled = rollover;
      return { period: toPeriod(context.today), steps: [(stores) => stores.budgets.addBudget(fields)] };
    },
  },

  {
    name: "update_category",
    title: "Change a category",
    description:
      "Rename a category, restate its monthly estimate or savings goal (goal null removes it), or switch rollover or hidden on or off. Fields left out are left alone.",
    inputSchema: schema(
      {
        id: { type: "string", description: "Category id, from list_categories." },
        name: { type: "string" },
        planned: MONEY,
        goal: { ...MONEY, type: ["number", "string", "null"] },
        rolloverEnabled: { type: "boolean" },
        hidden: { type: "boolean" },
        dryRun: DRY_RUN,
      },
      { required: ["id"] }
    ),
    plan(context, args) {
      const id = required(args, "id", optionalString);
      mustFind(lookup(context).budgets, id, "category", "list_categories");
      const fields = { id };
      if ("name" in args) fields.name = optionalText(args, "name");
      if ("planned" in args) fields.plannedCents = required(args, "planned", money);
      if ("goal" in args) fields.goalCents = args.goal == null ? null : required(args, "goal", money);
      const rollover = optionalFlag(args, "rolloverEnabled");
      if (rollover !== undefined) fields.rolloverEnabled = rollover;
      const hidden = optionalFlag(args, "hidden");
      if (hidden !== undefined) fields.hidden = hidden;
      return { period: toPeriod(context.today), steps: [(stores) => stores.budgets.updateBudget(fields)] };
    },
  },

  {
    name: "delete_category",
    title: "Delete a category",
    description:
      "Remove a category. Its transactions and its funding move to another category (Uncategorized unless reassignToId names one); nothing is deleted from the ledger. Needs confirm: true; without it, answers with what would move.",
    destructive: true,
    inputSchema: schema(
      {
        id: { type: "string", description: "Category id, from list_categories." },
        reassignToId: { type: "string", description: 'Where its spending and funding go. Defaults to "Uncategorized".' },
        confirm: CONFIRM,
        dryRun: DRY_RUN,
      },
      { required: ["id"] }
    ),
    plan(context, args) {
      const id = required(args, "id", optionalString);
      const books = lookup(context);
      mustFind(books.budgets, id, "category", "list_categories");
      const reassignToId = optionalString(args, "reassignToId") ?? UNCATEGORIZED_BUDGET_ID;
      if (reassignToId === id) throw new ToolInputError("reassignToId must be a different category.");
      checkBudget(books, reassignToId);
      return {
        period: toPeriod(context.today),
        touched: [reassignToId],
        steps: [(stores) => stores.budgets.deleteBudget({ id, reassignToId })],
      };
    },
  },

  {
    name: "set_assigned",
    title: "Set a month's assignment",
    description:
      "Set how much is assigned to one category (budgetId) or savings goal (goalId) in one month, replacing what was there. Negative takes money back to the pool. To move money from one category to another, use move_money.",
    inputSchema: schema(
      {
        budgetId: { type: "string", description: "Category id, from list_categories." },
        goalId: { type: "string", description: "Savings goal id, from savings_goals. Give this or budgetId." },
        period: { ...PERIOD, description: "Month to assign in. Defaults to this month." },
        amount: { ...SIGNED_MONEY, description: "The month's whole assignment, in dollars (not an amount to add)." },
        dryRun: DRY_RUN,
      },
      { required: ["amount"] }
    ),
    plan(context, args) {
      const budgetId = optionalString(args, "budgetId");
      const goalId = optionalString(args, "goalId");
      if (!budgetId === !goalId) throw new ToolInputError("Give exactly one of budgetId and goalId.");
      const period = optionalPeriod(args, "period", toPeriod(context.today));
      const amountCents = required(args, "amount", signedMoney);
      const books = lookup(context);
      if (budgetId) {
        checkBudget(books, budgetId);
        return {
          period,
          steps: [(stores) => stores.assignments.setAssignedAmount({ budgetId, period, amountCents })],
        };
      }
      mustFind(books.goals, goalId, "savings goal", "savings_goals");
      return {
        period,
        steps: [(stores) => stores.goalAssignments.setAssignedAmount({ goalId, period, amountCents })],
      };
    },
  },

  {
    name: "move_money",
    title: "Move money between categories",
    description:
      'Move an amount from one category to another within a month, in one change, so "to be assigned" is unchanged. Use "to-be-assigned" as either side to assign from or return to the pool.',
    inputSchema: schema(
      {
        fromBudgetId: { type: "string", description: 'Category id, or "to-be-assigned".' },
        toBudgetId: { type: "string", description: 'Category id, or "to-be-assigned".' },
        period: { ...PERIOD, description: "Defaults to this month." },
        amount: { ...MONEY, description: "A positive amount in dollars." },
        dryRun: DRY_RUN,
      },
      { required: ["fromBudgetId", "toBudgetId", "amount"] }
    ),
    plan(context, args) {
      const fromBudgetId = required(args, "fromBudgetId", optionalString);
      const toBudgetId = required(args, "toBudgetId", optionalString);
      const period = optionalPeriod(args, "period", toPeriod(context.today));
      const amountCents = required(args, "amount", money);
      const books = lookup(context);
      for (const id of [fromBudgetId, toBudgetId]) if (id !== TO_BE_ASSIGNED) checkBudget(books, id);
      return {
        period,
        steps: [
          (stores) =>
            stores.assignments.moveBetweenBudgets({ fromBudgetId, toBudgetId, period, amountCents }),
        ],
      };
    },
  },

  {
    name: "add_account",
    title: "Add an account",
    description:
      "Add an account: on-budget (spent through), credit-card, or off-budget (savings, investments, loans), with an optional starting balance and the date it applies from.",
    inputSchema: schema(
      {
        name: { type: "string" },
        scope: { type: "string", enum: SCOPES, description: "Defaults to on-budget." },
        type: { type: "string", enum: Object.values(ACCOUNT_TYPES), description: "asset or liability. A credit card is a liability. Defaults to asset, or liability for a credit card." },
        assetClass: { type: "string", enum: ASSET_CLASSES },
        opening: { ...SIGNED_MONEY, description: "Starting balance in dollars. For a liability, what is owed." },
        openingDate: { ...DATE, description: "When the starting balance applies. Leave out to count it from the beginning of the books." },
        dryRun: DRY_RUN,
      },
      { required: ["name"] }
    ),
    plan(context, args) {
      const name = required(args, "name", optionalString);
      const scope = optionalEnum(args, "scope", SCOPES, ACCOUNT_SCOPES.ON_BUDGET);
      const type = optionalEnum(
        args,
        "type",
        Object.values(ACCOUNT_TYPES),
        scope === ACCOUNT_SCOPES.CREDIT_CARD ? ACCOUNT_TYPES.LIABILITY : ACCOUNT_TYPES.ASSET
      );
      const fields = { name, scope, type };
      const assetClass = optionalEnum(args, "assetClass", ASSET_CLASSES, null);
      if (assetClass) fields.assetClass = assetClass;
      const opening = signedMoney(args, "opening");
      if (opening != null) fields.openingBalanceCents = opening;
      const openingDate = optionalDate(args, "openingDate");
      if (openingDate) fields.openingDate = openingDate;
      return { period: toPeriod(context.today), steps: [(stores) => stores.accounts.addAccount(fields)] };
    },
  },

  {
    name: "update_account",
    title: "Change an account",
    description:
      "Rename an account, or restate its starting balance or the date that balance applies from. Fields left out are left alone.",
    inputSchema: schema(
      {
        id: { type: "string", description: "Account id, from list_accounts." },
        name: { type: "string" },
        opening: SIGNED_MONEY,
        openingDate: { ...DATE, type: ["string", "null"], description: 'A date "YYYY-MM-DD", or null to count it from the beginning of the books.' },
        dryRun: DRY_RUN,
      },
      { required: ["id"] }
    ),
    plan(context, args) {
      const id = required(args, "id", optionalString);
      checkAccount(lookup(context), id);
      const fields = { id };
      if ("name" in args) fields.name = optionalText(args, "name");
      if ("opening" in args) fields.openingBalanceCents = required(args, "opening", signedMoney);
      if ("openingDate" in args) {
        const date = args.openingDate;
        if (date != null && (typeof date !== "string" || !isValidISODate(date))) {
          throw new ToolInputError('openingDate must be a date written "YYYY-MM-DD", or null.');
        }
        fields.openingDate = date ?? null;
      }
      return { period: toPeriod(context.today), steps: [(stores) => stores.accounts.updateAccount(fields)] };
    },
  },
];

// ---------------------------------------------------------------------------
// Running a plan, and describing what it moved.

/** Records keyed by id, for the documents that are lists of them. */
function byId(value) {
  if (!Array.isArray(value)) return null;
  if (!value.every((record) => record && typeof record === "object" && "id" in record)) return null;
  return new Map(value.map((record) => [record.id, record]));
}

/** At most this many records per list in an answer; the counts are always whole. */
const LIST_LIMIT = 20;

/** The fields of a record that moved, before and after, beside what names it. */
function fieldChange(before, after) {
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (field) => JSON.stringify(before[field]) !== JSON.stringify(after[field])
  );
  const pick = (record) => Object.fromEntries(fields.map((field) => [field, record[field] ?? null]));
  return {
    id: after.id,
    ...(after.name != null ? { name: after.name } : {}),
    ...(after.description ? { description: after.description } : {}),
    before: pick(before),
    after: pick(after),
  };
}

function capped(list) {
  return list.length > LIST_LIMIT ? list.slice(0, LIST_LIMIT) : list;
}

/**
 * What moved in each changed document. `before` is the books as the stores
 * read them before the steps — migrated, so a record the steps never touched
 * cannot show up as "updated" because its stored shape was older.
 */
function diff(before, after, keys) {
  const changes = {};
  for (const key of keys) {
    const was = byId(before[key] ?? []);
    const now = byId(after[key] ?? []);
    if (!was || !now) {
      changes[key] = { changed: true };
      continue;
    }
    const added = [...now.values()].filter((record) => !was.has(record.id));
    const removed = [...was.values()].filter((record) => !now.has(record.id));
    const updated = [...now.values()].filter(
      (record) => was.has(record.id) && JSON.stringify(record) !== JSON.stringify(was.get(record.id))
    );
    changes[key] = {
      counts: { added: added.length, updated: updated.length, removed: removed.length },
      added,
      updated: updated.map((record) => ({ before: was.get(record.id), after: record })),
      removed,
    };
  }
  return changes;
}

/** The same changes, cut down to what a model is shown. */
function shown(changes) {
  const out = {};
  for (const [key, change] of Object.entries(changes)) {
    if (!change.counts) {
      out[key] = change;
      continue;
    }
    const cut = [change.added, change.updated, change.removed].some((list) => list.length > LIST_LIMIT);
    out[key] = {
      counts: change.counts,
      ...(change.added.length ? { added: capped(change.added) } : {}),
      ...(change.updated.length
        ? { updated: capped(change.updated.map(({ before, after }) => fieldChange(before, after))) }
        : {}),
      ...(change.removed.length ? { removed: capped(change.removed) } : {}),
      ...(cut
        ? { note: `Only the first ${LIST_LIMIT} records of each list are shown; the counts are whole.` }
        : {}),
    };
  }
  return out;
}

/** Every category a set of changes put money into or took it out of. */
function touchedBudgets(changes, extra = []) {
  const ids = new Set(extra);
  const visit = (record) => {
    if (!record) return;
    if (record.budgetId) ids.add(record.budgetId);
    for (const part of record.splits ?? []) if (part?.budgetId) ids.add(part.budgetId);
  };
  for (const key of ["transactions", "assignments"]) {
    const change = changes[key];
    if (!change?.added) continue;
    change.added.forEach(visit);
    change.removed.forEach(visit);
    change.updated.forEach(({ before, after }) => {
      visit(before);
      visit(after);
    });
  }
  for (const record of changes.budgets?.removed ?? []) ids.add(record.id);
  ids.delete(TO_BE_ASSIGNED);
  return [...ids];
}

function mergeNames(a, b) {
  const out = {};
  for (const table of Object.keys({ ...a, ...b })) {
    out[table] = new Map([...(a[table] ?? []), ...(b[table] ?? [])]);
  }
  return out;
}

/**
 * Run one write tool over the books in `context.documents`, writing nothing.
 *
 * Returns `{ ok, error }` or `{ ok: true, result, apply, write }`: `result` is
 * what the model is shown, `apply` whether the caller should write (false for a
 * dry run, an unconfirmed delete, or a change that moved nothing), and `write`
 * the changed documents by key — exactly and only what moved.
 */
export function callWriteTool(name, args, context) {
  const tool = WRITE_TOOLS.find((t) => t.name === name);
  if (!tool) return { ok: false, error: `No tool named "${name}".` };
  args = args ?? {};

  try {
    const dryRun = flag(args, "dryRun");
    const confirmed = tool.destructive ? flag(args, "confirm") : true;
    const plan = tool.plan(context, args);

    const outcome = runMutation(context.documents, useStores, plan.steps);
    if (!outcome.ok) return { ok: false, error: `Not changed: ${outcome.error}` };
    // Only the books themselves. Anything else a render wrote is the shell's
    // business (a flag, a cache) and is never written back from here — the
    // allow-list `booksSource.js` reads through, applied on the way out.
    const changedKeys = outcome.changed.filter((key) => BOOK_KEYS.has(key));

    const before = outcome.settled;
    const after = outcome.documents;
    const changes = diff(before, after, changedKeys);
    const names = mergeNames(runProbe(before, useNameIndex), runProbe(after, useNameIndex));

    const period = plan.period ?? toPeriod(context.today);
    const read = (documents) => runProbe(documents, () => useEnvelopes(period));
    const envelopesBefore = read(before);
    const envelopesAfter = read(after);
    const rowOf = (envelopes, id) => envelopes.rows.find((row) => row.budgetId === id);
    const envelopeChanges = touchedBudgets(changes, plan.touched).map((budgetId) => ({
      budgetId,
      availableBeforeCents: rowOf(envelopesBefore, budgetId)?.availableCents ?? null,
      availableAfterCents: rowOf(envelopesAfter, budgetId)?.availableCents ?? null,
    }));

    const moved = changedKeys.length > 0;
    const apply = moved && !dryRun && confirmed;
    const ids = outcome.results.map((result) => result.id).filter(Boolean);

    let status;
    if (!moved) status = "unchanged";
    else if (apply) status = "applied";
    else if (!confirmed) status = "needs confirm";
    else status = "preview";

    const result = present(
      {
        status,
        note:
          status === "unchanged"
            ? "The books already say this; nothing was written."
            : status === "needs confirm"
              ? "Nothing was deleted. Call again with confirm: true to make this change."
              : status === "preview"
                ? "A dry run: nothing was written."
                : undefined,
        ids,
        changes: shown(changes),
        pool: {
          period,
          toBeAssignedBeforeCents: envelopesBefore.toBeAssignedCents,
          toBeAssignedAfterCents: envelopesAfter.toBeAssignedCents,
        },
        envelopes: envelopeChanges,
      },
      names
    );

    const write = {};
    for (const key of changedKeys) write[key] = after[key];
    return { ok: true, result, apply, write };
  } catch (error) {
    if (error instanceof ToolInputError) return { ok: false, error: error.message };
    return { ok: false, error: `Could not change the books: ${error?.message ?? error}` };
  }
}
