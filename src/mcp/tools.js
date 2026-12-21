import { insideBudget, isOffBudget, useAccounts } from "../contexts/AccountsContext";
import { useBudgets } from "../contexts/BudgetsContext";
import { usePayees } from "../contexts/PayeesContext";
import { useSavingsGoals } from "../contexts/SavingsGoalsContext";
import { useSchedules } from "../contexts/SchedulesContext";
import { budgetLegs, isSplit, TRANSACTION_KINDS, useTransactions } from "../contexts/TransactionsContext";
import { matchPayees } from "../domain/payeeSearch";
import useAccountBalances from "../hooks/useAccountBalances";
import useCardOffers from "../hooks/useCardOffers";
import useCardValue from "../hooks/useCardValue";
import useEmergencyFund from "../hooks/useEmergencyFund";
import useEnvelopes from "../hooks/useEnvelopes";
import useGiving from "../hooks/useGiving";
import useLoans from "../hooks/useLoans";
import useNetWorth, { CHANGE_RANGES, DEFAULT_CHANGE_RANGE } from "../hooks/useNetWorth";
import useRetirementProjection from "../hooks/useRetirementProjection";
import useSavingsGoalEnvelopes from "../hooks/useSavingsGoalEnvelopes";
import useSpendingReport, {
  CUSTOM_REPORT_RANGE,
  DEFAULT_REPORT_RANGE,
  REPORT_RANGES,
} from "../hooks/useSpendingReport";
import useUpcoming from "../hooks/useUpcoming";
import { UPCOMING_DAYS } from "../domain/recurrence";
import { addMonths, isValidISODate, periodLTE, toCents, toPeriod } from "../utils";
import { runProbe } from "./headless";
import { present, useNameIndex } from "./present";

/**
 * The MCP server's tools: every one read-only, every figure from the app's own
 * hooks (see `headless.js`), every answer through `present` (see `present.js`).
 *
 * A tool is `{ name, title, description, inputSchema, run }`. `inputSchema` is
 * plain JSON Schema, which is what MCP carries on the wire; `run(context, args)`
 * validates its own arguments — with the app's own parsers, `toCents` for money
 * and the period helpers for months — and throws `ToolInputError` with a
 * sentence when they are wrong. `context` is
 * `{ documents, today, source }`: the chosen set of books, the date every figure
 * in one call is "as of" (read once, the dashboard's rule), and where the books
 * came from.
 *
 * **Adding a cross-store hook means deciding whether it is a tool.** Not every
 * one is — `useDashboard` is a page's arrangement of figures the tools below
 * already report — but one that owns a definition a household would ask about
 * belongs here, or Claude will be asked the question and answer it by
 * re-deriving the maths by hand.
 */

export class ToolInputError extends Error {}

/** Shown to the model once, at connection — the conventions every tool shares. */
export const SERVER_INSTRUCTIONS = `Read-only access to a household's books in Canopy Budget, an envelope budgeting app. Nothing here can change the books.

Conventions in every result:
- Money is in US dollars as numbers, in fields ending "Usd". Rates end in "Pct" (39.45 means 39.45%).
- Months are "YYYY-MM"; dates are "YYYY-MM-DD". A transaction with date null is "Undated": it counts in every cumulative figure but in no single month.
- Ids are kept beside the names they resolve to ("budgetId" with "budgetName"); pass ids from one tool to another.

How the books work:
- Envelope budgeting. Income without a category goes into one pool, "to be assigned"; the household assigns it to categories (envelopes) month by month. A category's "available" is everything assigned to it minus what was spent from it, carried from month to month (unless the category has rollover off, in which case overspending is forgiven at each month end and charged to the pool instead).
- "activity" is signed: refunds minus spending. An inflow WITH a category is a refund against that category, not income.
- Savings goals draw on the same pool as categories. "reserved" is held back for the emergency fund; "assignedAhead" is money already given to a future month.
- A transfer between two accounts inside the budget (e.g. paying a credit card) moves no budget money. A transfer from a budget account to an off-budget account (e.g. a 401(k)) is spending against its category; the reverse is income.
- Account balances are derived from the ledger; net worth also uses balances the household typed in for off-budget holdings.

How current the books are: every result carries "source.modifiedAt", when the books file was last written. The web version writes its copy whenever the books change and each time the app is opened, so a date well before today means the household has not opened the app, or has not exported, since then. If it is more than a day or two old, say once that the figures are as of that date and may be missing recent activity.

Start with books_overview. Figures come from the app's own calculations, so they match what the household sees on screen; do not recompute them from raw transactions unless asked.`;

/** One MCP prompt, for the review a household would otherwise ask piecemeal. */
export const PROMPTS = [
  {
    name: "monthly_review",
    title: "Monthly budget review",
    description: "Walk through this month's envelopes, spending trends and net worth.",
    arguments: [{ name: "period", description: 'Month to review, "YYYY-MM". Defaults to this month.' }],
    text: ({ period } = {}) =>
      `Review my budget for ${period || "this month"}. Use books_overview first, then envelopes` +
      `${period ? ` for ${period}` : ""}, spending_report over the last 6 months, and net_worth. ` +
      "Tell me: which envelopes are overspent or running low, where spending moved most against " +
      "the recent average, whether income covered spending, how net worth changed, and anything " +
      "upcoming I should fund. Be specific with figures and keep it short.",
  },
];

// ---------------------------------------------------------------------------
// Argument parsing — the app's own parsers, never `parseFloat`.

export const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function optionalPeriod(args, key, fallback) {
  const value = args[key];
  if (value == null || value === "") return fallback;
  if (typeof value !== "string" || !PERIOD_RE.test(value)) {
    throw new ToolInputError(`${key} must be a month written "YYYY-MM", like "2026-03".`);
  }
  return value;
}

export function optionalDate(args, key) {
  const value = args[key];
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !isValidISODate(value)) {
    throw new ToolInputError(`${key} must be a date written "YYYY-MM-DD".`);
  }
  return value;
}

export function optionalInt(args, key, { min, max, fallback }) {
  const value = args[key];
  if (value == null || value === "") return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ToolInputError(`${key} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

export function optionalEnum(args, key, allowed, fallback) {
  const value = args[key];
  if (value == null || value === "") return fallback;
  if (!allowed.includes(value)) {
    throw new ToolInputError(`${key} must be one of: ${allowed.join(", ")}.`);
  }
  return value;
}

export function optionalString(args, key) {
  const value = args[key];
  if (value == null) return null;
  if (typeof value !== "string") throw new ToolInputError(`${key} must be text.`);
  return value.trim() || null;
}

export function optionalMoney(args, key) {
  const value = args[key];
  if (value == null || value === "") return null;
  const cents = toCents(typeof value === "number" ? String(value) : value);
  if (cents == null || cents < 0) {
    throw new ToolInputError(`${key} must be an amount in dollars, like 25 or "1,200.50".`);
  }
  return cents;
}

// JSON Schema fragments, so every tool describes a month the same way.
export const PERIOD = { type: "string", pattern: PERIOD_RE.source, description: 'A month, "YYYY-MM".' };
export const DATE = { type: "string", description: 'A date, "YYYY-MM-DD".' };
export const schema = (properties = {}, extra = {}) => ({
  type: "object",
  properties,
  additionalProperties: false,
  ...extra,
});

// ---------------------------------------------------------------------------

const probe = (context, fn) => runProbe(context.documents, fn);

/** A probe that also returns the names to present its result with. */
const probeNamed = (context, fn) =>
  probe(context, () => ({ value: fn(), names: useNameIndex() }));

function byDateDesc(a, b) {
  // Newest first, undated last — they have nothing to place them by.
  if (a.date === b.date) return 0;
  if (a.date == null) return 1;
  if (b.date == null) return -1;
  return a.date < b.date ? 1 : -1;
}

/** The pieces of one record that land in a category, by category. */
function categoryIdsOf(transaction) {
  if (isSplit(transaction)) return transaction.splits.map((part) => part.budgetId);
  return [transaction.budgetId];
}

export const TOOLS = [
  {
    name: "books_overview",
    title: "Books overview",
    description:
      "Where the books came from, today's date, and what is in them: record counts, the first and last dated transaction, and which sets of books the file holds. Call this first.",
    inputSchema: schema(),
    run(context) {
      const facts = probe(context, () => {
        const { transactions } = useTransactions();
        const { accounts } = useAccounts();
        const { budgets, groups } = useBudgets();
        const { payees } = usePayees();
        const { goals } = useSavingsGoals();
        const { schedules } = useSchedules();
        return { transactions, accounts, budgets, groups, payees, goals, schedules };
      });

      const dated = facts.transactions.filter((t) => t.date != null).map((t) => t.date).sort();
      return {
        today: context.today,
        currentPeriod: toPeriod(context.today),
        source: context.source,
        counts: {
          transactions: facts.transactions.length,
          undatedTransactions: facts.transactions.length - dated.length,
          accounts: facts.accounts.length,
          offBudgetAccounts: facts.accounts.filter(isOffBudget).length,
          categories: facts.budgets.length,
          categoryGroups: facts.groups.length,
          payees: facts.payees.length,
          savingsGoals: facts.goals.length,
          schedules: facts.schedules.length,
        },
        firstTransactionDate: dated[0] ?? null,
        lastTransactionDate: dated[dated.length - 1] ?? null,
      };
    },
  },

  {
    name: "list_accounts",
    title: "Accounts and balances",
    description:
      "Every account with its balance at the end of a month (derived from the ledger), whether it is on or off budget, and totals: net, on-budget, off-budget, owned and owed.",
    inputSchema: schema({ period: { ...PERIOD, description: "Month-end to report. Defaults to this month." } }),
    run(context, args) {
      const period = optionalPeriod(args, "period", toPeriod(context.today));
      const { value, names } = probeNamed(context, () => {
        const balances = useAccountBalances(period);
        return {
          ...balances,
          rows: balances.rows.map((row) => ({
            ...row,
            type: row.account.type,
            scope: row.account.scope,
            offBudget: isOffBudget(row.account),
            assetClass: row.account.assetClass ?? null,
            reconciledOn: row.account.reconciledOn ?? null,
          })),
        };
      });
      return present(value, names);
    },
  },

  {
    name: "list_categories",
    title: "Categories",
    description:
      "The budget's categories (envelopes) under their groups, with each one's standing monthly estimate, savings target, plan bucket and rollover setting.",
    inputSchema: schema(),
    run(context) {
      const { value, names } = probeNamed(context, () => {
        const { budgets, groups, totalPlannedCents } = useBudgets();
        return { budgets, groups, totalPlannedCents };
      });
      const groupName = (id) => names.groups.get(id) ?? null;
      return present(
        {
          totalPlannedMonthlyCents: value.totalPlannedCents,
          groups: value.groups,
          categories: value.budgets.map((budget) => ({
            ...budget,
            groupName: groupName(budget.groupId),
            rolloverEnabled: budget.rolloverEnabled !== false,
          })),
        },
        names
      );
    },
  },

  {
    name: "envelopes",
    title: "Envelopes for a month",
    description:
      "For one month: every category's carried-in, assigned, spent, refunded, activity and available; savings-goal envelopes; and the pool — to be assigned, emergency reserve, assigned ahead, forgiven overspend — plus the month's income and spending totals.",
    inputSchema: schema({ period: { ...PERIOD, description: "Month to report. Defaults to this month." } }),
    run(context, args) {
      const period = optionalPeriod(args, "period", toPeriod(context.today));
      const { value, names } = probeNamed(context, () => useEnvelopes(period));
      return present(value, names);
    },
  },

  {
    name: "transactions",
    title: "Search transactions",
    description:
      "Search the register, newest first. Filters combine: a date range, an account (either side of a transfer), a category (including split parts), a payee by name, a kind, an amount range, and text in the description. Paginate with offset.",
    inputSchema: schema({
      from: { ...DATE, description: "Earliest date, inclusive. Undated records are left out when a date filter is used." },
      to: { ...DATE, description: "Latest date, inclusive." },
      accountId: { type: "string" },
      budgetId: { type: "string", description: "Category id, from list_categories." },
      payee: { type: "string", description: "Payee name or the start of one." },
      kind: { type: "string", enum: Object.values(TRANSACTION_KINDS) },
      minAmount: { type: ["number", "string"], description: "Dollars." },
      maxAmount: { type: ["number", "string"], description: "Dollars." },
      text: { type: "string", description: "Text to find in the description." },
      limit: { type: "integer", minimum: 1, maximum: 500, default: 50 },
      offset: { type: "integer", minimum: 0, default: 0 },
    }),
    run(context, args) {
      const from = optionalDate(args, "from");
      const to = optionalDate(args, "to");
      const accountId = optionalString(args, "accountId");
      const budgetId = optionalString(args, "budgetId");
      const payeeQuery = optionalString(args, "payee");
      const kind = optionalEnum(args, "kind", Object.values(TRANSACTION_KINDS), null);
      const minCents = optionalMoney(args, "minAmount");
      const maxCents = optionalMoney(args, "maxAmount");
      const text = optionalString(args, "text")?.toLowerCase() ?? null;
      const limit = optionalInt(args, "limit", { min: 1, max: 500, fallback: 50 });
      const offset = optionalInt(args, "offset", { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });

      const { value, names } = probeNamed(context, () => {
        const { transactions } = useTransactions();
        const { payees } = usePayees();
        const { accounts } = useAccounts();
        return { transactions, payees, inside: insideBudget(accounts) };
      });

      let payeeIds = null;
      if (payeeQuery) {
        const { matches } = matchPayees(value.payees, payeeQuery, { limit: value.payees.length });
        payeeIds = new Set(matches.map((payee) => payee.id));
      }

      const matching = value.transactions
        .filter((t) => {
          if ((from || to) && t.date == null) return false;
          if (from && t.date < from) return false;
          if (to && t.date > to) return false;
          if (accountId && t.accountId !== accountId && t.toAccountId !== accountId) return false;
          if (budgetId && !categoryIdsOf(t).includes(budgetId)) return false;
          if (payeeIds && !payeeIds.has(t.payeeId)) return false;
          if (kind && t.kind !== kind) return false;
          if (minCents != null && t.amountCents < minCents) return false;
          if (maxCents != null && t.amountCents > maxCents) return false;
          if (text && !(t.description ?? "").toLowerCase().includes(text)) return false;
          return true;
        })
        .sort(byDateDesc);

      const page = matching.slice(offset, offset + limit).map((t) => ({
        ...t,
        // Whether the envelopes see this record at all — false for a transfer
        // that stays on one side of the budget boundary.
        affectsBudget: budgetLegs(t, value.inside).length > 0,
      }));

      return present(
        {
          total: matching.length,
          offset,
          returned: page.length,
          nextOffset: offset + page.length < matching.length ? offset + page.length : null,
          payeesMatched: payeeIds ? [...payeeIds].map((id) => names.payees.get(id)) : undefined,
          transactions: page,
        },
        names
      );
    },
  },

  {
    name: "spending_report",
    title: "Spending report",
    description:
      "Income and spending over a window of months, as the Reports page computes it: totals, monthly averages, savings rate, the plan compared, a month-by-month series, every category ranked by net spend (with its own monthly figures), the plan buckets, and income by payer.",
    inputSchema: schema({
      endPeriod: { ...PERIOD, description: "Last month of the window. Defaults to this month." },
      range: {
        type: "string",
        enum: REPORT_RANGES.map((range) => range.key),
        default: DEFAULT_REPORT_RANGE,
        description: `Window ending at endPeriod. "${CUSTOM_REPORT_RANGE}" uses startPeriod.`,
      },
      startPeriod: { ...PERIOD, description: `First month, for range "${CUSTOM_REPORT_RANGE}".` },
    }),
    run(context, args) {
      const endPeriod = optionalPeriod(args, "endPeriod", toPeriod(context.today));
      const range = optionalEnum(
        args,
        "range",
        REPORT_RANGES.map((r) => r.key),
        DEFAULT_REPORT_RANGE
      );
      const startPeriod = optionalPeriod(args, "startPeriod", null);
      if (range === CUSTOM_REPORT_RANGE && !startPeriod) {
        throw new ToolInputError(`range "${CUSTOM_REPORT_RANGE}" needs a startPeriod.`);
      }
      if (startPeriod && !periodLTE(startPeriod, endPeriod)) {
        throw new ToolInputError("startPeriod must not be after endPeriod.");
      }

      const { value, names } = probeNamed(context, () =>
        useSpendingReport(endPeriod, range, range === CUSTOM_REPORT_RANGE ? startPeriod : null)
      );
      return present(
        {
          ...value,
          range: { key: value.range?.key, name: value.range?.name },
          // The month-by-month line, without the chart's own breakdowns: the
          // window's bucket split is `buckets`, and each category's months are
          // on its row.
          series: value.series.map((month) => ({
            period: month.period,
            incomeCents: month.incomeCents,
            spentCents: month.spentCents,
            refundCents: month.refundCents,
            netSpentCents: month.netSpentCents,
            scheduledNetSpentCents: month.scheduledNetSpentCents,
            netCents: month.netCents,
            plannedCents: month.plannedCents,
          })),
          incomeSources: value.incomeSources.map((source) => ({
            ...source,
            payeeName: names.payees.get(source.payeeId) ?? (source.payeeId ? null : "(no payee)"),
          })),
        },
        names,
        // Per-day and per-transaction detail is what the transactions tool is for.
        { omit: ["days", "transactions"] }
      );
    },
  },

  {
    name: "category_trend",
    title: "Category trend",
    description:
      "One category, or a whole group, month by month: assigned, spent, refunded, activity and available at each month end — the envelope's history. Use it to see whether a category is chronically under-funded or trending up.",
    inputSchema: schema({
      budgetId: { type: "string", description: "Category id, from list_categories." },
      groupId: { type: "string", description: "Group id, from list_categories — sums its categories." },
      months: { type: "integer", minimum: 1, maximum: 36, default: 12 },
      endPeriod: { ...PERIOD, description: "Last month. Defaults to this month." },
    }),
    run(context, args) {
      const budgetId = optionalString(args, "budgetId");
      const groupId = optionalString(args, "groupId");
      if (!budgetId === !groupId) {
        throw new ToolInputError("Give exactly one of budgetId or groupId.");
      }
      const months = optionalInt(args, "months", { min: 1, max: 36, fallback: 12 });
      const endPeriod = optionalPeriod(args, "endPeriod", toPeriod(context.today));

      const { value: budgets, names } = probeNamed(context, () => useBudgets().budgets);
      const ids = budgetId
        ? new Set([budgetId])
        : new Set(budgets.filter((b) => b.groupId === groupId).map((b) => b.id));
      if (groupId && !names.groups.has(groupId)) {
        throw new ToolInputError(`No group with id "${groupId}".`);
      }

      const periods = [];
      for (let i = months - 1; i >= 0; i -= 1) periods.push(addMonths(endPeriod, -i));

      // One render per month: each is a whole, independent reading of the
      // books as of that month, which is exactly what the dashboard would show.
      const series = periods.map((period) => {
        const envelopes = probe(context, () => useEnvelopes(period));
        const total = {
          period,
          carriedInCents: 0,
          assignedCents: 0,
          spentCents: 0,
          refundCents: 0,
          activityCents: 0,
          availableCents: 0,
        };
        for (const row of envelopes.rows) {
          if (!ids.has(row.budgetId)) continue;
          for (const key of Object.keys(total)) if (key !== "period") total[key] += row[key];
        }
        return total;
      });

      const avg = (key) => Math.round(series.reduce((s, m) => s + m[key], 0) / series.length);
      return present(
        {
          budgetId: budgetId ?? undefined,
          groupId: groupId ?? undefined,
          groupName: groupId ? names.groups.get(groupId) : undefined,
          categoryCount: ids.size,
          averages: {
            assignedCents: avg("assignedCents"),
            spentCents: avg("spentCents"),
            activityCents: avg("activityCents"),
          },
          monthsOverspent: series.filter((m) => m.availableCents < 0).map((m) => m.period),
          series,
        },
        names
      );
    },
  },

  {
    name: "payee_summary",
    title: "Spending and income by payee",
    description:
      "Who the money went to and came from over a date range: per payee, spending, refunds and income as the budget sees them (transfers that stay inside the budget are not counted), with transaction counts and the last date. Defaults to the last 12 months.",
    inputSchema: schema({
      from: { ...DATE, description: "Earliest date. Defaults to the start of the month 11 months ago." },
      to: { ...DATE, description: "Latest date. Defaults to today." },
      sortBy: { type: "string", enum: ["spent", "income", "count"], default: "spent" },
      limit: { type: "integer", minimum: 1, maximum: 200, default: 25 },
    }),
    run(context, args) {
      const from = optionalDate(args, "from") ?? `${addMonths(toPeriod(context.today), -11)}-01`;
      const to = optionalDate(args, "to") ?? context.today;
      if (from > to) throw new ToolInputError("from must not be after to.");
      const sortBy = optionalEnum(args, "sortBy", ["spent", "income", "count"], "spent");
      const limit = optionalInt(args, "limit", { min: 1, max: 200, fallback: 25 });

      const { value, names } = probeNamed(context, () => ({
        transactions: useTransactions().transactions,
        inside: insideBudget(useAccounts().accounts),
      }));

      const byPayee = new Map();
      for (const t of value.transactions) {
        if (t.date == null || t.date < from || t.date > to) continue;
        const legs = budgetLegs(t, value.inside);
        if (legs.length === 0) continue;
        const key = t.payeeId ?? null;
        let entry = byPayee.get(key);
        if (!entry) {
          entry = { payeeId: key, spentCents: 0, refundCents: 0, incomeCents: 0, count: 0, lastDate: null };
          byPayee.set(key, entry);
        }
        entry.count += 1;
        if (!entry.lastDate || t.date > entry.lastDate) entry.lastDate = t.date;
        for (const leg of legs) {
          if (leg.kind === TRANSACTION_KINDS.OUTFLOW) entry.spentCents += leg.amountCents;
          else if (leg.budgetId == null) entry.incomeCents += leg.amountCents;
          else entry.refundCents += leg.amountCents;
        }
      }

      const sortKey = { spent: "spentCents", income: "incomeCents", count: "count" }[sortBy];
      const rows = [...byPayee.values()]
        .map((entry) => ({ ...entry, netSpentCents: entry.spentCents - entry.refundCents }))
        .sort((a, b) => b[sortKey] - a[sortKey]);

      return present(
        {
          from,
          to,
          payeeCount: rows.length,
          payees: rows.slice(0, limit).map((row) => ({
            ...row,
            payeeName: row.payeeId == null ? "(no payee)" : names.payees.get(row.payeeId) ?? null,
          })),
        },
        names
      );
    },
  },

  {
    name: "net_worth",
    title: "Net worth",
    description:
      "Net worth at a month end — cash, invested, property, debt — each account's value and whether it is derived or a typed balance (and how stale), the change over standard spans, and the month-by-month history over a chosen span.",
    inputSchema: schema({
      period: { ...PERIOD, description: "Month to report. Defaults to this month." },
      span: {
        type: "string",
        enum: CHANGE_RANGES.map((range) => range.key),
        default: DEFAULT_CHANGE_RANGE,
        description: "How far back the history series reaches.",
      },
    }),
    run(context, args) {
      const period = optionalPeriod(args, "period", toPeriod(context.today));
      const spanKey = optionalEnum(
        args,
        "span",
        CHANGE_RANGES.map((r) => r.key),
        DEFAULT_CHANGE_RANGE
      );
      const { value, names } = probeNamed(context, () => useNetWorth(period, { spanKey }));
      const totalsOf = ({ period: p, cashCents, investedCents, propertyCents, debtCents, assetsCents, netCents }) => ({
        period: p,
        cashCents,
        investedCents,
        propertyCents,
        debtCents,
        assetsCents,
        netCents,
      });
      return present(
        {
          period: value.period,
          current: totalsOf(value.current),
          accounts: value.tracked,
          changes: value.changes,
          history: value.series.map(totalsOf),
          firstPeriod: value.firstPeriod,
        },
        names,
        { omit: ["values", "label"] }
      );
    },
  },

  {
    name: "savings_goals",
    title: "Savings goals",
    description:
      "Each savings goal at a month: target and date, saved so far (assigned from the pool plus any off-budget holdings named for it), spent from it, remaining, and the monthly contribution if one is set.",
    inputSchema: schema({ period: { ...PERIOD, description: "Defaults to this month." } }),
    run(context, args) {
      const period = optionalPeriod(args, "period", toPeriod(context.today));
      const { value, names } = probeNamed(context, () => useSavingsGoalEnvelopes(period));
      return present({ period, goals: value }, names, { omit: ["photo", "envelopeColor"] });
    },
  },

  {
    name: "emergency_fund",
    title: "Emergency fund",
    description:
      "The emergency-fund target (derived from essential categories, or typed), what the chosen accounts hold toward it, how many months of essentials that covers, and how much is reserved out of the pool.",
    inputSchema: schema(),
    run(context) {
      const { value, names } = probeNamed(context, () => useEmergencyFund());
      return present(value, names);
    },
  },

  {
    name: "loans",
    title: "Loans",
    description:
      "Each loan against its liability account: owed now, payment, payoff date, interest paid and still to pay, ahead or behind schedule, equity and loan-to-value where there is collateral — plus totals and the debt-free date.",
    inputSchema: schema(),
    run(context) {
      const { value, names } = probeNamed(context, () => useLoans());
      // The amortisation tables are hundreds of rows each; the summary on each
      // loan is what they add up to.
      return present(value, names, {
        omit: ["contract", "projection", "whatIfProjection", "rateChanges"],
      });
    },
  },

  {
    name: "retirement",
    title: "Retirement projection",
    description:
      "The retirement plan and its projection: the nest egg needed against what is projected, the gap or surplus, the contribution required, the age the money lasts to, and a yearly net-worth path by age.",
    inputSchema: schema(),
    run(context) {
      const { value, names } = probeNamed(context, () => useRetirementProjection());
      const nw = value.netWorth ?? {};
      return present(
        {
          plan: value.plan,
          inputs: value.inputs,
          projection: value.projection,
          debts: value.debtRows,
          accounts: value.accountRows,
          netWorthPath: {
            ready: nw.ready,
            issues: nw.issues,
            warnings: nw.warnings,
            atRetirementCents: nw.atRetirementCents,
            atEndCents: nw.atEndCents,
            shortfallAge: nw.shortfallAge,
            earlyWithdrawalAge: nw.earlyWithdrawalAge,
            byAge: (nw.series ?? []).map(({ age, phase, liquidCents, debtCents, netCents, incomeCents, consumptionCents }) => ({
              age,
              phase,
              liquidCents,
              debtCents,
              netCents,
              incomeCents,
              consumptionCents,
            })),
          },
        },
        names
      );
    },
  },

  {
    name: "giving",
    title: "Charitable giving",
    description:
      "Gifts in a calendar year: total, tax-deductible and not, by recipient, as a share of income, against the giving goal, and gifts still awaiting a receipt.",
    inputSchema: schema({ year: { type: "integer", minimum: 1900, maximum: 2200, description: "Defaults to this year." } }),
    run(context, args) {
      const year = optionalInt(args, "year", {
        min: 1900,
        max: 2200,
        fallback: Number(context.today.slice(0, 4)),
      });
      const { value, names } = probeNamed(context, () => useGiving(year));
      return present(value, names);
    },
  },

  {
    name: "card_rewards",
    title: "Credit card rewards",
    description:
      "Each rewards card's value this fee year — earnings, credits used and left, bonuses, against the annual fee — the best card for each category, and the progress of current card offers.",
    inputSchema: schema(),
    run(context) {
      const { value, names } = probeNamed(context, () => ({
        cards: useCardValue(context.today),
        offers: useCardOffers(context.today),
      }));
      // A program's transfer partners are a static catalogue, repeated on every
      // rate that earns in it; which program a card earns is what matters here.
      return present(value, names, { omit: ["transfers"] });
    },
  },

  {
    name: "upcoming",
    title: "Upcoming scheduled transactions",
    description:
      "Scheduled bills and paycheques due over the next days, and any overdue ones not yet entered: date, payee, amount, account and category.",
    inputSchema: schema({ days: { type: "integer", minimum: 1, maximum: 90, default: UPCOMING_DAYS } }),
    run(context, args) {
      const days = optionalInt(args, "days", { min: 1, max: 90, fallback: UPCOMING_DAYS });
      const { value, names } = probeNamed(context, () => useUpcoming(context.today, { days }));
      const flatten = ({ schedule, ...row }) => ({
        ...row,
        kind: schedule.kind,
        payeeId: schedule.payeeId,
        amountCents: schedule.amountCents,
        accountId: schedule.accountId,
        toAccountId: schedule.toAccountId ?? null,
        budgetId: schedule.budgetId,
        description: schedule.description,
        cadence: schedule.cadence,
      });
      return present(
        { ...value, rows: value.rows.map(flatten), overdueRows: value.overdueRows.map(flatten) },
        names
      );
    },
  },
];

/**
 * Run one tool against one set of books.
 *
 * Returns `{ ok, result, error }` — never throws. A bad argument is the
 * caller's sentence to read back; anything else is reported with its message
 * rather than as a crash, so one odd record cannot take the server down.
 */
export function callTool(name, args, context) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { ok: false, error: `No tool named "${name}".` };
  try {
    return { ok: true, result: tool.run(context, args ?? {}) };
  } catch (error) {
    if (error instanceof ToolInputError) return { ok: false, error: error.message };
    return { ok: false, error: `Could not read the books: ${error?.message ?? error}` };
  }
}
