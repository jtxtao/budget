import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import AddTransactionModal from "../components/AddTransactionModal";
import AssignIncomeModal from "../components/AssignIncomeModal";
import PageHeader from "../components/PageHeader";
import PeriodStepper from "../components/PeriodStepper";
import ToBeAssignedBar from "../components/ToBeAssignedBar";
import SplitTransactionModal from "../components/SplitTransactionModal";
import TransactionFilterBar from "../components/TransactionFilterBar";
import TransactionRegister from "../components/TransactionRegister";
import { ACCOUNT_SCOPES, insideBudget, useAccounts } from "../contexts/AccountsContext";
import { useBudgets } from "../contexts/BudgetsContext";
import { usePayees } from "../contexts/PayeesContext";
import { useSavedFilters } from "../contexts/SavedFiltersContext";
import { useTransactions } from "../contexts/TransactionsContext";
import { runningBalances } from "../hooks/useAccountBalances";
import useEnvelopes from "../hooks/useEnvelopes";
import { orderPayeesByUse } from "../domain/payeeSearch";
import { ledgerTags } from "../domain/tags";
import {
  EMPTY_FILTER,
  FILTER_SPANS,
  filterTransactions,
  isFilterActive,
} from "../domain/transactionFilter";
import { currentPeriod } from "../utils";

/**
 * The books, by month or across all dates, with shareable account/category views.
 *
 * This page used to be a grid of envelope cards. What each envelope holds is a
 * question about the *plan*, and it is answered on the dashboard, where the
 * same figures sit in one table beside everything else that is true today. What
 * this page is for is the other job — going through what actually happened,
 * line by line, against a statement — and that job wants rows and columns, with
 * every field reachable where it sits.
 *
 * One figure from the envelope side stays: what is left to assign. It is the
 * reason income is worth logging promptly, it moves as the register is worked
 * through, and the flow it opens has nowhere else to be reached from.
 *
 * **What narrows the register is one filter, and where each part of it lives is
 * decided by whether it can be shared.** The month, how far back the register
 * reaches, the accounts and the categories are in the address — a link from the
 * dashboard or a report lands on exactly the rows it describes, and Back
 * returns to the view just left. The rest (the text, the directions, the tags,
 * the amount range) are views of the moment and are held here. The filter bar
 * sees one object either way; `changeFilter` is where it is split back into the
 * two. A saved search is the whole object, which is why applying one can move
 * both halves at once.
 */
// `""` stands for `null` in the address: the rows that name no category (income
// into the pool) or no account (the legacy ones), which a filter may ask for and
// a uuid never spells.
const toParam = (id) => id ?? "";
const fromParam = (value) => (value === "" ? null : value);

export default function TransactionsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedPeriod = searchParams.get("month");
  const period = /^\d{4}-(0[1-9]|1[0-2])$/.test(requestedPeriod ?? "")
    ? requestedPeriod
    : currentPeriod();
  const allDates = searchParams.get("dates") === "all";
  // The facets that are not in the address. Raw, as the bar handed them over:
  // `matchesFilter` reads through `readFilter` itself, and trimming here would eat
  // the space a person is in the middle of typing.
  const [view, setView] = useState(EMPTY_FILTER);
  const filter = useMemo(
    () => ({
      ...view,
      span: allDates ? FILTER_SPANS.ALL : FILTER_SPANS.MONTH,
      accountIds: searchParams.getAll("account").map(fromParam),
      budgetIds: searchParams.getAll("category").map(fromParam),
    }),
    [view, allDates, searchParams]
  );
  // The span is a choice about what is on screen and not a condition on a row,
  // so a register showing every date is not on that account "filtered".
  const filtered = isFilterActive({ ...filter, span: FILTER_SPANS.MONTH });
  // Said once, where the user is looking, for the one refusal the page can meet:
  // updating a saved search that has been forgotten from another tab.
  const [notice, setNotice] = useState(null);

  function setParam(key, value) {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      if (value) next.set(key, value);
      else next.delete(key);
      return next;
    });
  }

  function changeFilter(next) {
    setNotice(null);
    setView({
      text: next.text,
      kinds: next.kinds,
      tags: next.tags,
      minCents: next.minCents,
      maxCents: next.maxCents,
    });
    setSearchParams((previous) => {
      const params = new URLSearchParams(previous);
      if (next.span === FILTER_SPANS.ALL) params.set("dates", "all");
      else params.delete("dates");
      params.delete("account");
      next.accountIds.forEach((id) => params.append("account", toParam(id)));
      params.delete("category");
      next.budgetIds.forEach((id) => params.append("category", toParam(id)));
      return params;
    });
  }
  const [showAssignModal, setShowAssignModal] = useState(false);
  const [showAddModal, setShowAddModal] = useState(false);
  // The row being divided, held as an **id** rather than as the record: the
  // ledger hands out fresh objects on every write, and the modal has to go on
  // pointing at the same transaction across one.
  const [splitTargetId, setSplitTargetId] = useState(null);

  const { transactions, updateTransaction, deleteTransaction } = useTransactions();
  const { accounts } = useAccounts();
  const orderedAccounts = [...accounts].sort((a, b) => {
    const rank = (account) =>
      account.scope === ACCOUNT_SCOPES.OFF_BUDGET ? 1 : 0;
    return rank(a) - rank(b);
  });
  const { groups, budgets } = useBudgets();
  const { payees, payeeById, addPayee, findPayeeByName } = usePayees();
  const { savedFilters, saveFilter, updateSavedFilter, deleteSavedFilter } = useSavedFilters();
  // Most recently used first, which is the order the register's payee cells offer
  // before a letter is typed. Built off the whole ledger rather than the month on
  // screen: which payees the household deals with is not a fact about March.
  const orderedPayees = useMemo(() => orderPayeesByUse(payees, transactions), [payees, transactions]);

  // Only the pool figures now — the per-category rows this page used to draw
  // are the dashboard's job. Read at the period on screen, so stepping back
  // reports what was unassigned then rather than what is unassigned now.
  const {
    toBeAssignedCents,
    periodIncomeCents,
    periodAssignedCents,
    emergencyReservedCents,
    assignedAheadCents,
    monthsFundedAhead,
  } = useEnvelopes(period);

  // Which rows answer the filter, read through `budgetLegs` so splits and
  // crossing transfers match the category they actually affect, never an inert
  // category left on the record. Undated rows are in every window, the rule the
  // register's own band keeps.
  const inside = useMemo(() => insideBudget(accounts), [accounts]);
  const rows = useMemo(() => {
    const matching = filterTransactions(transactions, filter, { payeeById, period, inside });
    // Stable, so entries sharing a date stay in the order they were logged.
    return [...matching].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  }, [transactions, filter, payeeById, period, inside]);

  // The tags the ledger carries, for the filter bar's picker. Off the whole ledger
  // rather than the rows on screen: a tag the household uses does not stop
  // existing because this month has none of it, and a picker whose options came
  // and went as the filter moved could not be used to move the filter.
  const tags = useMemo(() => ledgerTags(transactions), [transactions]);

  // One account's running balance, where the filter names exactly one. Over the
  // **whole ledger** for that account rather than over the rows on screen, which
  // is what makes it the number the balance sheet shows — see `runningBalances`.
  const onlyAccount =
    filter.accountIds.length === 1
      ? accounts.find((account) => account.id === filter.accountIds[0]) ?? null
      : null;
  const balances = useMemo(
    () => (onlyAccount ? runningBalances(onlyAccount, transactions) : null),
    [onlyAccount, transactions]
  );

  const splitTarget = transactions.find((entry) => entry.id === splitTargetId) ?? null;

  /**
   * A payee named on a register row, created first where it is new.
   *
   * The register cannot do this itself: it is handed its rows as props and has no
   * store. **Creating on blur is the rule here and the opposite of the entry
   * form's**, which holds a typed name as a draft until submit — a cell has no
   * submit to wait for, so the moment the user leaves it is the only moment there
   * is. That does mean a mistyped name becomes a payee, which is exactly what the
   * merge on the plan page is for.
   *
   * The payee is created before the row is repointed, for `AddTransactionModal`'s
   * reason: the row has to be able to name it, and a payee with nothing filed under
   * it yet is a far better residual than a row pointing at nothing.
   */
  function handlePayeeChange(transaction, { payeeId, name }) {
    if (payeeId) return updateTransaction({ id: transaction.id, payeeId });

    const trimmed = (name ?? "").trim();
    if (!trimmed) return updateTransaction({ id: transaction.id, payeeId: null });

    // A payee added on another device since this page rendered is the same payee,
    // not a duplicate to be refused.
    const existing = findPayeeByName(trimmed);
    if (existing) return updateTransaction({ id: transaction.id, payeeId: existing.id });

    const created = addPayee({ name: trimmed });
    if (!created.ok) return created;
    return updateTransaction({ id: transaction.id, payeeId: created.id });
  }

  return (
    <>
      <PageHeader
        title="Transactions"
        // No "Add transaction" of its own: the header carries that door on every
        // page, and a second button with the same label on the same screen makes
        // a reader stop and work out whether the two do the same thing.
        actions={
          !allDates && <PeriodStepper period={period} onChange={(value) => setParam("month", value)} />
        }
      />

      {!allDates && (
        <ToBeAssignedBar
          toBeAssignedCents={toBeAssignedCents}
          periodIncomeCents={periodIncomeCents}
          periodAssignedCents={periodAssignedCents}
          reservedCents={emergencyReservedCents}
          assignedAheadCents={assignedAheadCents}
          monthsFundedAhead={monthsFundedAhead}
          onAssignClick={() => setShowAssignModal(true)}
        />
      )}

      <TransactionFilterBar
        filter={filter}
        onChange={changeFilter}
        groups={groups}
        budgets={budgets}
        accounts={orderedAccounts}
        tags={tags}
        savedFilters={savedFilters}
        onSaveFilter={(name) => saveFilter({ name, filter })}
        onUpdateSavedFilter={(id) => {
          const result = updateSavedFilter({ id, filter });
          if (!result.ok) setNotice(result.error);
        }}
        onDeleteSavedFilter={deleteSavedFilter}
      />

      {filter.budgetIds.length > 0 && (
        <p role="status" className="mb-3 font-sans text-row text-chalk-soft">
          Matching split transactions show their full amount.
        </p>
      )}
      {notice && (
        <p role="alert" className="mb-3 font-sans text-row text-vermilion">
          {notice}
        </p>
      )}

      <TransactionRegister
        period={allDates ? null : period}
        filtered={filtered}
        transactions={rows}
        budgets={budgets}
        accounts={accounts}
        payees={orderedPayees}
        payeeById={payeeById}
        reconciledOn={onlyAccount?.reconciledOn ?? null}
        balances={balances}
        onChange={updateTransaction}
        onPayeeChange={handlePayeeChange}
        onDelete={deleteTransaction}
        onAdd={() => setShowAddModal(true)}
        onSplit={(transaction) => setSplitTargetId(transaction.id)}
      />

      <AssignIncomeModal
        show={showAssignModal}
        period={period}
        handleClose={() => setShowAssignModal(false)}
      />
      <AddTransactionModal show={showAddModal} handleClose={() => setShowAddModal(false)} />
      {/* Shown off the record rather than off the id, so a row deleted while the
          editor is open closes it rather than leaving an empty dialog behind. */}
      <SplitTransactionModal
        show={splitTarget != null}
        transaction={splitTarget}
        handleClose={() => setSplitTargetId(null)}
      />
    </>
  );
}
