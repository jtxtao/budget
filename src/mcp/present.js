import { useAccounts } from "../contexts/AccountsContext";
import { useBudgets } from "../contexts/BudgetsContext";
import { UNCATEGORIZED_BUDGET_ID } from "../contexts/constants";
import { useDonations } from "../contexts/DonationsContext";
import { usePayees } from "../contexts/PayeesContext";
import { useSavingsGoals } from "../contexts/SavingsGoalsContext";
import { fromCents } from "../utils";

/**
 * What a hook returned, in the form a model reads best.
 *
 * Two rewrites, applied the same way to every tool so no tool can word a unit
 * differently from another:
 *
 *   - **Money becomes dollars, named for it.** Every `…Cents` field is reported
 *     as `…Usd`, a number to the cent. The books stay integer cents — this is
 *     presentation, the same step `formatCents` takes for a person — and a
 *     model asked to add up a column of `2640000`s is a model one slip away
 *     from a figure a hundred times too large. Renaming the key, rather than
 *     converting under the old name, is what makes the unit impossible to
 *     misread. A `…Bps` rate becomes `…Pct` the same way: 3945 → 39.45.
 *   - **An id gains its name.** Beside every `budgetId`, `payeeId`,
 *     `accountId` and the rest, the name it resolves to *now* — and the id is
 *     kept, so one tool's answer can be the next tool's argument. A dangling id
 *     resolves to nothing and gets no name, which is the "inert but kept" rule
 *     read from the other side.
 *
 * Functions are dropped (a context's mutators are not data), and so is any key
 * the caller names in `omit` — chart layout, already-summarised detail.
 */
export function present(value, names, { omit = [] } = {}) {
  const skip = new Set(omit);
  return walk(value, names, skip);
}

const ID_KEYS = {
  budgetId: "budgets",
  payeeId: "payees",
  accountId: "accounts",
  toAccountId: "accounts",
  collateralAccountId: "accounts",
  goalId: "goals",
  recipientId: "recipients",
};

const ID_LIST_KEYS = {
  budgetIds: "budgets",
  payeeIds: "payees",
  accountIds: "accounts",
};

function walk(value, names, skip) {
  if (Array.isArray(value)) return value.map((item) => walk(item, names, skip));
  if (value instanceof Map) return walk(Object.fromEntries(value), names, skip);
  if (value instanceof Set) return walk([...value], names, skip);
  if (!value || typeof value !== "object") return value;

  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "function" || skip.has(key)) continue;

    const numeric = typeof raw === "number" || raw == null;
    const money = numeric ? unitStem(key, "Cents") : null;
    if (money != null) {
      out[`${money}${money ? "Usd" : "usd"}`] = raw == null ? null : fromCents(raw);
      continue;
    }
    const rate = numeric ? unitStem(key, "Bps") : null;
    if (rate != null) {
      out[`${rate}${rate ? "Pct" : "pct"}`] = raw == null ? null : raw / 100;
      continue;
    }

    // An embedded account record is the one whole record hooks hand back
    // routinely; the model needs which account, not its opening balance twice.
    if (key === "account" && raw && typeof raw === "object" && "id" in raw) {
      out.accountId = raw.id;
      out.accountName = raw.name ?? null;
      continue;
    }

    out[key] = walk(raw, names, skip);

    const table = ID_KEYS[key];
    if (table && typeof raw === "string") {
      const nameKey = `${key.slice(0, -"Id".length)}Name`;
      const name = names[table]?.get(raw);
      // Not when the record already carries that name as its own `name` — a
      // report row of one category says "Rent" once, not twice.
      if (name != null && !(nameKey in value) && value.name !== name) out[nameKey] = name;
    }
    const listTable = ID_LIST_KEYS[key];
    if (listTable && Array.isArray(raw)) {
      out[`${key.slice(0, -"Ids".length)}Names`] = raw
        .map((id) => names[listTable]?.get(id))
        .filter((name) => name != null);
    }
  }
  return out;
}

/**
 * `budgetCents` → `"budget"`, a bare `cents` → `""`, anything else → null.
 * The bare form is real: a rate row carries its rate as plain `bps`.
 */
function unitStem(key, unit) {
  if (key === unit.toLowerCase()) return "";
  return key.endsWith(unit) && key.length > unit.length ? key.slice(0, -unit.length) : null;
}

/**
 * Every id the books can name, mapped to the name it carries today.
 *
 * A hook, read inside a probe: the names come from the same render as the
 * figures, so the two cannot describe different versions of the books.
 */
export function useNameIndex() {
  const { budgets, groups } = useBudgets();
  const { payees } = usePayees();
  const { accounts } = useAccounts();
  const { goals } = useSavingsGoals();
  const { recipients } = useDonations();

  const byId = (records) =>
    new Map((records ?? []).filter((r) => r && r.id != null).map((r) => [r.id, r.name]));

  const budgetNames = byId(budgets);
  if (!budgetNames.has(UNCATEGORIZED_BUDGET_ID)) {
    budgetNames.set(UNCATEGORIZED_BUDGET_ID, "Uncategorized");
  }

  return {
    budgets: budgetNames,
    groups: byId(groups),
    payees: byId(payees),
    accounts: byId(accounts),
    goals: byId(goals),
    recipients: byId(recipients),
  };
}
