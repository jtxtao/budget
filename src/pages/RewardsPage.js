import { useMemo, useState } from "react";
import AddEarnRateModal from "../components/AddEarnRateModal";
import AddRewardBalanceModal from "../components/AddRewardBalanceModal";
import AddOfferModal from "../components/AddOfferModal";
import AddTripModal from "../components/AddTripModal";
import Button from "../components/Button";
import CardOfferList from "../components/CardOfferList";
import CardValueList, { rateText } from "../components/CardValueList";
import Dialog from "../components/Dialog";
import PageHeader from "../components/PageHeader";
import { useRewards } from "../contexts/RewardsContext";
import useCardOffers from "../hooks/useCardOffers";
import useCardValue from "../hooks/useCardValue";
import {
  CATALOG,
  PROGRAM_KIND_LABELS,
  PROGRAM_KIND_ORDER,
  OFFER_KINDS,
  OFFER_STATUS,
  VALUATION_KIND_ORDER,
  formatPointValue,
  isCashProgram,
  nextOfferWindow,
  programById,
  summariseRewards,
  toPoints,
  valueOfPointsCents,
} from "../domain/rewards";
import { amountAtRest, amountEditing, formatBps, formatCents, formatDateMedium, todayISO } from "../utils";

/**
 * Credit card rewards and the trips they are for.
 *
 * **Valuation leads the page's arithmetic.** A balance of points is a number
 * with no unit until somebody says what a point is worth, and that figure
 * decides everything below it — the total, which program to spend first, and
 * whether a given award is a good use of the points. So every program in the
 * built-in catalog carries a starting value, the household's own figure
 * replaces it wherever they type one, and both are shown side by side.
 *
 * **Nothing here touches the books.** Points are not money until they are
 * redeemed, and a valuation is a judgement — so this page has no month on it,
 * no envelope reads it, and net worth does not count it. The `RetirementContext`
 * split: a store of guesses, read by one page. A balance can also be plain
 * cash back an issuer has not paid out yet — the one program (`"cashback"`)
 * exempt from valuation, since a dollar held is already worth exactly a
 * dollar and asking the household to say so again would be asking a
 * question with one answer.
 *
 * **What the cards do leads the page, ahead of what the points are worth**,
 * because that is the part of it that changes what the household does this
 * week — which card to reach for at dinner, which credit is about to expire,
 * which fee is not earning itself back. Those three panels are the only things
 * here that read the books (through `useCardOffers` and `useCardValue`), and
 * they only read them: the dining out they count is the dining out already on
 * the register, so nothing has to be typed twice into an issuer's tracker that
 * does not exist.
 *
 * **A household holds cashback cards and points cards at once**, so the two are
 * put in one unit — what a card gives back per dollar — and that unit depends
 * on the valuations at the foot of the page. Which is the other reason
 * valuation leads the arithmetic: it decides which card to pay with, not just
 * what a balance is worth.
 *
 * Editing follows the panels elsewhere: the points on a balance and the value
 * of a program commit on **blur**, are keyed on the stored figure so a refused
 * edit re-seeds, and say why under the table rather than beside the cell.
 */

const headCell = "px-3 py-2 text-label uppercase text-chalk";
const numberCell = "whitespace-nowrap px-3 py-2 text-right font-mono text-row tabular-nums";
const inlineInput =
  "w-28 border-0 border-b border-transparent bg-transparent px-0 py-0.5 text-right font-mono text-row tabular-nums text-ink outline-none placeholder:text-ink-soft/50 hover:border-rule focus:border-azure";

const formatPoints = (points) => points.toLocaleString("en-US");

function Panel({ id, title, note, actions, children }) {
  return (
    <section className="overflow-hidden rounded-2xl border border-edge bg-panel" aria-labelledby={id}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2 border-b border-edge px-4 py-3">
        <h2 id={id} className="font-sans text-base font-semibold tracking-tight text-chalk">
          {title}
        </h2>
        <div className="flex flex-wrap items-center gap-3">
          {note && <span className="text-label uppercase text-chalk-soft">{note}</span>}
          {actions}
        </div>
      </div>
      {children}
    </section>
  );
}

function Tile({ label, cents, note, span = "" }) {
  return (
    <div className={`bg-panel px-4 py-3 ${span}`}>
      <dt className="text-label uppercase text-chalk-soft">{label}</dt>
      <dd className="mt-1 font-mono text-figure font-medium text-chalk">{formatCents(cents)}</dd>
      {note && <dd className="mt-0.5 text-label uppercase text-chalk-soft">{note}</dd>}
    </div>
  );
}

function ErrorLine({ message }) {
  if (!message) return null;
  return (
    <p role="alert" className="border-t border-edge px-4 py-3 font-sans text-row text-vermilion">
      {message}
    </p>
  );
}

/** Balances, one row per program per person, grouped by kind. */
function BalancesTable({ balances, valuations, resolve, onPoints, onEdit, onDelete }) {
  const rows = balances
    .map((balance) => ({ balance, program: programById(balance.programId) }))
    .filter((row) => row.program);

  return (
    <div className="relative scroll-x">
      <table className="stack w-full border-collapse">
        <thead>
          <tr className="bg-panel-raised">
            <th scope="col" className={`${headCell} text-left`}>
              Program
            </th>
            <th scope="col" className={`${headCell} text-right`}>
              Points
            </th>
            <th scope="col" className={`${headCell} text-right`}>
              Per point
            </th>
            <th scope="col" className={`${headCell} text-right`}>
              Worth
            </th>
            <th scope="col" className="px-3 py-2">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {PROGRAM_KIND_ORDER.flatMap((kind) => {
            const inKind = rows.filter((row) => row.program.kind === kind);
            if (inKind.length === 0) return [];
            return [
              <tr key={`kind-${kind}`} className="bg-band">
                <th
                  scope="rowgroup"
                  colSpan={5}
                  className="px-3 py-1.5 text-left text-label uppercase text-ink-soft"
                >
                  {PROGRAM_KIND_LABELS[kind]}
                </th>
              </tr>,
              ...inKind.map(({ balance, program }, index) => {
                const per100 = resolve(program.id);
                const label = balance.holder ? `${program.name} (${balance.holder})` : program.name;
                const cash = isCashProgram(program.id);
                return (
                  <tr key={balance.id} className={index % 2 === 0 ? "bg-sheet" : "bg-sheet-alt"}>
                    <th scope="row" className="px-3 py-2 text-left font-sans text-row font-normal text-ink">
                      <div>{program.name}</div>
                      <div className="text-label uppercase text-ink-soft">
                        {[balance.holder, balance.asOf && `as of ${formatDateMedium(balance.asOf)}`]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </th>
                    <td data-label={cash ? "Balance" : "Points"} className={numberCell}>
                      {cash ? (
                        <input
                          key={`points-${balance.id}-${balance.points}`}
                          type="text"
                          inputMode="decimal"
                          aria-label={`${label} balance`}
                          defaultValue={amountAtRest(balance.points)}
                          className={inlineInput}
                          onFocus={(event) => {
                            event.target.value = amountEditing(balance.points);
                            event.target.select();
                          }}
                          onBlur={(event) => {
                            const typed = event.target.value;
                            if (typed.trim() === amountEditing(balance.points)) {
                              event.target.value = amountAtRest(balance.points);
                              return;
                            }
                            onPoints(balance, typed);
                          }}
                        />
                      ) : (
                        <input
                          key={`points-${balance.id}-${balance.points}`}
                          type="text"
                          inputMode="numeric"
                          aria-label={`${label} points`}
                          defaultValue={formatPoints(balance.points)}
                          className={inlineInput}
                          onFocus={(event) => event.target.select()}
                          onBlur={(event) => {
                            const typed = event.target.value;
                            if (toPoints(typed) === balance.points) {
                              event.target.value = formatPoints(balance.points);
                              return;
                            }
                            onPoints(balance, typed);
                          }}
                        />
                      )}
                    </td>
                    <td data-label="Per point" className={`${numberCell} text-ink-soft`}>
                      {/* A dollar's "per point" is always exactly a cent — not
                          an interesting figure, so it is not said twice. */}
                      {cash ? "—" : formatPointValue(per100)}
                      {!cash && valuations[program.id] != null && (
                        <span className="sr-only"> (your value)</span>
                      )}
                    </td>
                    <td data-label="Worth" className={`${numberCell} font-medium text-ink`}>
                      {formatCents(valueOfPointsCents(balance.points, per100))}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      <div className="flex justify-end gap-2">
                        <Button
                          variant="row-action"
                          size="sm"
                          aria-label={`Edit ${label}`}
                          onClick={() => onEdit(balance)}
                        >
                          Edit
                        </Button>
                        <Button
                          variant="row"
                          size="sm"
                          aria-label={`Remove ${label}`}
                          onClick={() => onDelete(balance)}
                        >
                          Remove
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              }),
            ];
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Every program in the catalog, its starting value, and the household's own —
 * except cash back, which has nothing to say here: `VALUATION_KIND_ORDER`
 * leaves it out, since a dollar's value is not a question this table asks.
 */
function ValuationsTable({ valuations, heldPoints, onValue }) {
  return (
    <div className="relative scroll-x">
      <table className="w-full border-collapse">
        <thead>
          <tr className="bg-panel-raised">
            <th scope="col" className={`${headCell} text-left`}>
              Program
            </th>
            {/* Not on a phone: the catalog's figure is already the placeholder
                in the field beside it, and dropping it is what lets this list
                stay one line per program rather than becoming thirty cards. */}
            <th scope="col" className={`${headCell} hidden text-right sm:table-cell`}>
              Catalog value
            </th>
            <th scope="col" className={`${headCell} text-right`}>
              Your value
            </th>
            <th scope="col" className={`${headCell} text-right`}>
              You hold
            </th>
          </tr>
        </thead>
        <tbody>
          {VALUATION_KIND_ORDER.flatMap((kind) => [
            <tr key={`kind-${kind}`} className="bg-band">
              <th
                scope="rowgroup"
                colSpan={4}
                className="px-3 py-1.5 text-left text-label uppercase text-ink-soft"
              >
                {PROGRAM_KIND_LABELS[kind]}
              </th>
            </tr>,
            ...CATALOG.filter((program) => program.kind === kind).map((program, index) => {
              const stored = valuations[program.id];
              const held = heldPoints.get(program.id);
              return (
                <tr key={program.id} className={index % 2 === 0 ? "bg-sheet" : "bg-sheet-alt"}>
                  <th scope="row" className="px-3 py-2 text-left font-sans text-row font-normal text-ink">
                    {program.name}
                  </th>
                  <td className={`${numberCell} hidden text-ink-soft sm:table-cell`}>
                    {formatPointValue(program.valuePer100Cents)}
                  </td>
                  <td className={numberCell}>
                    <input
                      key={`value-${program.id}-${stored ?? ""}`}
                      type="text"
                      inputMode="decimal"
                      aria-label={`Your value for ${program.name}, in cents per point`}
                      placeholder={formatPointValue(program.valuePer100Cents)}
                      defaultValue={stored == null ? "" : formatPointValue(stored)}
                      className={inlineInput}
                      onFocus={(event) => event.target.select()}
                      onBlur={(event) => {
                        const typed = event.target.value;
                        const unchanged =
                          (typed.trim() === "" && stored == null) ||
                          (stored != null && typed === formatPointValue(stored));
                        if (!unchanged) onValue(program, typed);
                      }}
                    />
                  </td>
                  <td className={`${numberCell} ${held ? "text-ink" : "text-ink-soft"}`}>
                    {held ? formatPoints(held) : "—"}
                  </td>
                </tr>
              );
            }),
          ])}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Which card to reach for, one row per kind of spending any card claims.
 *
 * **The comparison is the reason the page values a point at all.** A card
 * paying 2% and a card paying 3× are the same kind of promise only once the
 * points have a price on them, and the figure in the "Earns" column is that
 * arithmetic done: the share of the purchase the card gives back. The
 * runner-up is there because the best card is not always to hand, and because
 * seeing 5.1% against 1.5% is what makes the first one worth the trouble.
 */
function ChoicesTable({ choices }) {
  return (
    <div className="relative scroll-x">
      <table className="stack w-full border-collapse">
        <thead>
          <tr className="bg-panel-raised">
            <th scope="col" className={`${headCell} text-left`}>
              Spending
            </th>
            <th scope="col" className={`${headCell} text-left`}>
              Reach for
            </th>
            <th scope="col" className={`${headCell} text-right`}>
              Earns
            </th>
            <th scope="col" className={`${headCell} text-left`}>
              Next best
            </th>
          </tr>
        </thead>
        <tbody>
          {choices.map((choice, index) => {
            const [best, runnerUp] = choice.ranked;
            return (
              <tr key={choice.key} className={index % 2 === 0 ? "bg-sheet" : "bg-sheet-alt"}>
                <th scope="row" className="px-3 py-2 text-left font-sans text-row font-normal text-ink">
                  <div>{choice.label}</div>
                  {choice.kind === "payee" && (
                    <div className="text-label uppercase text-ink-soft">Payee</div>
                  )}
                </th>
                <td data-label="Reach for" className="px-3 py-2 font-sans text-row text-ink">
                  <div className="font-medium">{best.cardName}</div>
                  <div className="text-label uppercase text-ink-soft">
                    {rateText({ rate: best.rate, program: best.program })}
                  </div>
                </td>
                <td
                  data-label="Earns"
                  className={`${numberCell} font-medium text-ink`}
                  title="What the card gives back, as a share of what you spend"
                >
                  {formatBps(best.bps)}
                </td>
                <td data-label="Next best" className="px-3 py-2 font-sans text-row text-ink-soft">
                  {runnerUp
                    ? `${runnerUp.cardName} — ${formatBps(runnerUp.bps)}`
                    : "No other card claims this"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** How a planned trip would be paid for, in a sentence. */
function fundingSentence(plan) {
  const parts = [];
  if (plan.fromProgram > 0) {
    parts.push(`${formatPoints(plan.fromProgram)} from ${plan.program.name}`);
  }
  for (const transfer of plan.transfers) {
    const source = programById(transfer.programId);
    const ratio =
      transfer.ratio[0] === transfer.ratio[1] ? "" : ` at ${transfer.ratio[0]}:${transfer.ratio[1]}`;
    parts.push(`${formatPoints(transfer.sent)} moved from ${source.name}${ratio}`);
  }
  return parts.join(", ");
}

function TripsTable({ plans, onEdit, onDelete }) {
  return (
    <div className="relative scroll-x">
      <table className="stack w-full border-collapse">
        <thead>
          <tr className="bg-panel-raised">
            <th scope="col" className={`${headCell} text-left`}>
              Trip
            </th>
            <th scope="col" className={`${headCell} text-right`}>
              Points
            </th>
            <th scope="col" className={`${headCell} text-right`}>
              Cash too
            </th>
            <th scope="col" className={`${headCell} text-right`}>
              Per point
            </th>
            <th scope="col" className={`${headCell} text-left`}>
              Paid for by
            </th>
            <th scope="col" className="px-3 py-2">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {plans.map((plan, index) => {
            const { trip, program } = plan;
            return (
              <tr key={trip.id} className={index % 2 === 0 ? "bg-sheet" : "bg-sheet-alt"}>
                <th scope="row" className="px-3 py-2 text-left font-sans text-row font-normal text-ink">
                  <div>{trip.name}</div>
                  <div className="text-label uppercase text-ink-soft">
                    {[program.name, trip.date && formatDateMedium(trip.date)].filter(Boolean).join(" · ")}
                  </div>
                </th>
                <td data-label="Points" className={`${numberCell} text-ink`}>
                  {formatPoints(trip.points)}
                </td>
                <td data-label="Cash too" className={`${numberCell} text-ink`}>
                  {formatCents(trip.taxesCents)}
                </td>
                <td data-label="Per point" className={numberCell}>
                  {plan.achievedPer100Cents == null ? (
                    <span className="text-ink-soft" title="Add the cash price to see what each point is worth on this trip">
                      —
                    </span>
                  ) : (
                    <div>
                      <div className={plan.goodValue ? "font-medium text-verdant" : "text-ink"}>
                        {formatPointValue(plan.achievedPer100Cents)}
                      </div>
                      <div className="text-label uppercase text-ink-soft">
                        {plan.goodValue ? "Beats" : "Under"} your {formatPointValue(plan.valuePer100Cents)}
                      </div>
                    </div>
                  )}
                </td>
                <td data-label="Paid for by" className="px-3 py-2 font-sans text-row text-ink">
                  {plan.covered ? (
                    <span>
                      <span className="font-medium text-verdant">Covered</span>
                      {" — "}
                      {fundingSentence(plan)}
                    </span>
                  ) : (
                    <span>
                      <span className="font-medium text-vermilion-ink">
                        {formatPoints(plan.shortfall)} short
                      </span>
                      {fundingSentence(plan) && <> — {fundingSentence(plan)} so far</>}
                    </span>
                  )}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right">
                  <div className="flex justify-end gap-2">
                    <Button
                      variant="row-action"
                      size="sm"
                      aria-label={`Edit ${trip.name}`}
                      onClick={() => onEdit(trip)}
                    >
                      Edit
                    </Button>
                    <Button
                      variant="row"
                      size="sm"
                      aria-label={`Remove ${trip.name}`}
                      onClick={() => onDelete(trip)}
                    >
                      Remove
                    </Button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function RewardsPage() {
  const {
    balances,
    valuations,
    trips,
    updateBalance,
    deleteBalance,
    deleteTrip,
    deleteOffer,
    updateOffer,
    saveCard,
    deleteEarnRate,
  } = useRewards();
  const today = todayISO();
  const offerRows = useCardOffers(today);
  const cardValue = useCardValue(today);

  const [balanceModal, setBalanceModal] = useState({ show: false, balance: null });
  const [tripModal, setTripModal] = useState({ show: false, trip: null });
  const [offerModal, setOfferModal] = useState({ show: false, offer: null, seed: null });
  const [rateModal, setRateModal] = useState({ show: false, rate: null, accountId: null });
  const [balanceError, setBalanceError] = useState(null);
  const [cardError, setCardError] = useState(null);
  const [offerError, setOfferError] = useState(null);
  const [showValuationsSetup, setShowValuationsSetup] = useState(false);

  function handleBalanceAdded(programId) {
    if (!isCashProgram(programId) && Object.keys(valuations).length === 0) {
      setShowValuationsSetup(true);
    }
  }

  const summary = useMemo(
    () => summariseRewards({ balances, valuations, trips }),
    [balances, valuations, trips]
  );
  const resolve = (programId) =>
    summary.programs.find((row) => row.program.id === programId)?.valuePer100Cents ??
    programById(programId)?.valuePer100Cents ??
    0;

  function handlePoints(balance, typed) {
    const result = updateBalance({ id: balance.id, points: typed });
    setBalanceError(result.ok ? null : result.error);
  }

  /**
   * The fee and the renewal date are one record, so each field states the
   * other's stored value as it commits — a figure typed in one box must not
   * blank the box beside it.
   */
  function handleFee(row, typed) {
    const result = saveCard({ accountId: row.accountId, fee: typed, renewsOn: row.renewsOn });
    setCardError(result.ok ? null : `${row.cardName}: ${result.error}`);
  }

  function handleRenews(row, typed) {
    const result = saveCard({
      accountId: row.accountId,
      fee: row.annualFeeCents,
      renewsOn: typed || null,
    });
    setCardError(result.ok ? null : `${row.cardName}: ${result.error}`);
  }

  const coveredCount = summary.trips.filter((plan) => plan.covered).length;
  const liveOffers = offerRows.filter((row) => row.status === OFFER_STATUS.ACTIVE).length;

  function repeatOffer(offer) {
    // `usedCents` is dropped rather than carried over: a new round of a manual
    // credit starts with nothing used stated, not the last round's figure.
    const { id: _id, usedCents: _usedCents, ...rest } = offer;
    setOfferModal({ show: true, offer: null, seed: { ...rest, ...nextOfferWindow(offer) } });
  }

  /**
   * A manual credit's "used so far", committed from the card's own row —
   * `updateOffer` still wants the whole record, so the rest of it is restated
   * from what is already stored.
   */
  function handleUsed(offer, typed) {
    const result = updateOffer({
      id: offer.id,
      name: offer.name,
      kind: offer.kind,
      accountId: offer.accountId,
      startDate: offer.startDate,
      endDate: offer.endDate,
      limit: offer.limitCents,
      allSpending: offer.allSpending,
      budgetIds: offer.budgetIds,
      payeeIds: offer.payeeIds,
      rate: offer.rateBps,
      bonusPoints: offer.bonusPoints,
      programId: offer.programId,
      progressSource: offer.progressSource,
      used: typed,
    });
    setOfferError(result.ok ? null : `${offer.name}: ${result.error}`);
  }

  return (
    <>
      <PageHeader
        title="Points and miles"
        description="Compare cards, track rewards, and value points for trips. Rewards stay outside your budget and net worth."
        actions={
          <>
            <Button variant="primary" onClick={() => setBalanceModal({ show: true, balance: null })}>
              Add balance
            </Button>
            <Button variant="outline" onClick={() => setTripModal({ show: true, trip: null })}>
              Plan a trip
            </Button>
            <Button
              variant="outline"
              onClick={() => setOfferModal({ show: true, offer: null, seed: null })}
            >
              Track an offer
            </Button>
          </>
        }
      />

      <div className="space-y-6">
        <section aria-label="What your rewards are worth" className="overflow-hidden rounded-2xl border border-edge">
          {/* The total takes two columns so the five kinds divide the rest
              evenly — a sixth kind arriving must not leave a ragged row. */}
          <dl className="grid gap-px bg-edge sm:grid-cols-2 xl:grid-cols-7">
            <Tile
              label="All rewards"
              span="sm:col-span-2"
              cents={summary.totalValueCents}
              note={`${formatPoints(summary.totalPoints)} across ${summary.programs.length} ${
                summary.programs.length === 1 ? "program" : "programs"
              }`}
            />
            {PROGRAM_KIND_ORDER.map((kind) => (
              <Tile key={kind} label={PROGRAM_KIND_LABELS[kind]} cents={summary.valueByKind[kind]} />
            ))}
          </dl>
        </section>

        <Panel
          id="rewards-offers"
          title="Card offers"
          note={offerRows.length > 0 ? `${liveOffers} running` : null}
        >
          {offerRows.length === 0 ? (
            <p className="px-4 py-5 font-sans text-row text-chalk-soft">
              No offers tracked. Add a bonus your card is running — extra back on dining up to a
              limit, a rotating quarter, a sign-up bonus's spending target — map it to your own
              categories, and the spending you already record here counts towards it.
            </p>
          ) : (
            <>
              <CardOfferList
                rows={offerRows}
                onEdit={(offer) => setOfferModal({ show: true, offer, seed: null })}
                onRepeat={repeatOffer}
                onDelete={(offer) => deleteOffer({ id: offer.id })}
                onUse={handleUsed}
              />
              <p className="border-t border-edge px-4 py-3 font-sans text-row text-chalk-soft">
                Counted from your register: purchases on the card, in the offer's dates and the
                categories or payees you mapped it to, less any refunds. Your card decides what
                qualifies by the kind of shop, so treat these as close, not exact. A credit marked
                off by hand instead counts only what you type.
              </p>
            </>
          )}
          <ErrorLine message={offerError} />
        </Panel>

        {cardValue.choices.length > 0 && (
          <Panel
            id="rewards-choices"
            title="Which card to reach for"
            note="What it gives back per dollar"
          >
            <ChoicesTable choices={cardValue.choices} />
            <p className="border-t border-edge px-4 py-3 font-sans text-row text-chalk-soft">
              Cash back counts at face value and points at your own figure for the program, so the
              two are comparable — change a valuation below and this column follows it. A bonus
              with a limit or a deadline is an offer above; this is what each card pays as a matter
              of course.
            </p>
          </Panel>
        )}

        <Panel
          id="rewards-cards"
          title="Cards, fees and credits"
          note={cardValue.rows.length > 0 ? `${cardValue.rows.length} cards` : null}
          actions={
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setRateModal({ show: true, rate: null, accountId: null })}
              >
                Add rates
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  setOfferModal({ show: true, offer: null, seed: null, initialKind: OFFER_KINDS.CREDIT })
                }
              >
                Add a credit
              </Button>
            </>
          }
        >
          {cardValue.rows.length === 0 ? (
            <p className="px-4 py-5 font-sans text-row text-chalk-soft">
              No cards yet. Add your credit cards on the Plan page and they appear here — then say
              what each one earns and what it costs a year, and the spending already on your
              register says whether the fee is earning itself back.
            </p>
          ) : (
            <>
              <CardValueList
                rows={cardValue.rows}
                onFee={handleFee}
                onRenews={handleRenews}
                onAddRate={(row) => setRateModal({ show: true, rate: null, accountId: row.accountId })}
                onEditRate={(rate) => setRateModal({ show: true, rate, accountId: null })}
                onDeleteRate={(rate) => deleteEarnRate({ id: rate.id })}
              />
              <p className="border-t border-edge px-4 py-3 font-sans text-row text-chalk">
                {`Across ${cardValue.rows.length} ${cardValue.rows.length === 1 ? "card" : "cards"}: `}
                {`${formatCents(cardValue.totals.annualFeeCents)} of fees, `}
                {`${formatCents(cardValue.totals.creditsUsedCents)} of credits used`}
                {cardValue.totals.bonusValueCents > 0
                  ? `, ${formatCents(cardValue.totals.earnedValueCents)} of rewards earned and ${formatCents(
                      cardValue.totals.bonusValueCents
                    )} from bonus offers — `
                  : ` and ${formatCents(cardValue.totals.earnedValueCents)} of rewards earned — `}
                <span
                  className={
                    cardValue.totals.netCents >= 0 ? "font-medium text-verdant" : "font-medium text-vermilion-ink"
                  }
                >
                  {`${formatCents(Math.abs(cardValue.totals.netCents))} ${
                    cardValue.totals.netCents >= 0 ? "ahead" : "behind"
                  }`}
                </span>
                .
              </p>
              <p className="border-t border-edge px-4 py-3 font-sans text-row text-chalk-soft">
                Counted over each card's own fee year from your register, at the rates you entered,
                with points valued at your own figure. A bonus offer above adds only what it earns
                over those rates, and a spending target once you have met it. Your card decides what
                qualifies by the kind of shop, so treat these as close, not exact — and a credit you
                have not spent is money the fee already paid for.
              </p>
            </>
          )}
          <ErrorLine message={cardError} />
        </Panel>

        <Panel id="rewards-balances" title="Balances">
          {balances.length === 0 ? (
            <p className="px-4 py-5 font-sans text-row text-chalk-soft">
              No balances yet. Add each card, airline and hotel program you hold, or a cash-back
              balance your issuer hasn't paid out yet — one per person if two of you earn
              separately.
            </p>
          ) : (
            <BalancesTable
              balances={balances}
              valuations={valuations}
              resolve={resolve}
              onPoints={handlePoints}
              onEdit={(balance) => setBalanceModal({ show: true, balance })}
              onDelete={(balance) => deleteBalance({ id: balance.id })}
            />
          )}
          <ErrorLine message={balanceError} />
        </Panel>

        <Panel
          id="rewards-trips"
          title="Trips"
          note={
            summary.trips.length > 0
              ? `${coveredCount} of ${summary.trips.length} covered`
              : null
          }
        >
          {summary.trips.length === 0 ? (
            <p className="px-4 py-5 font-sans text-row text-chalk-soft">
              No trips planned. Add one with its award price and the cash fare for the same trip,
              and this shows whether you have the points — counting what your card points can
              transfer — and what each point is worth on it.
            </p>
          ) : (
            <>
              <TripsTable
                plans={summary.trips}
                onEdit={(trip) => setTripModal({ show: true, trip })}
                onDelete={(trip) => deleteTrip({ id: trip.id })}
              />
              <p className="border-t border-edge px-4 py-3 font-sans text-row text-chalk-soft">
                Trips are funded in date order, from the program's own balance first and then by
                transfer from your card points, largest balance first. Transfer partners and ratios
                change, and a transfer cannot be undone — confirm with the card issuer before moving
                points.
              </p>
            </>
          )}
        </Panel>

      </div>

      <AddRewardBalanceModal
        show={balanceModal.show}
        balance={balanceModal.balance}
        onAdded={handleBalanceAdded}
        handleClose={() => setBalanceModal({ show: false, balance: null })}
      />
      <AddOfferModal
        show={offerModal.show}
        offer={offerModal.offer}
        seed={offerModal.seed}
        initialKind={offerModal.initialKind}
        handleClose={() => setOfferModal({ show: false, offer: null, seed: null })}
      />
      <AddEarnRateModal
        show={rateModal.show}
        rate={rateModal.rate}
        accountId={rateModal.accountId}
        handleClose={() => setRateModal({ show: false, rate: null, accountId: null })}
      />
      <AddTripModal
        show={tripModal.show}
        trip={tripModal.trip}
        handleClose={() => setTripModal({ show: false, trip: null })}
      />
      <SetupValuationsModal
        show={showValuationsSetup}
        handleClose={() => setShowValuationsSetup(false)}
      />
    </>
  );
}

export function RewardsValuationsPanel() {
  const { balances, valuations, trips, setValuation } = useRewards();
  const [error, setError] = useState(null);
  const summary = useMemo(
    () => summariseRewards({ balances, valuations, trips }),
    [balances, valuations, trips]
  );
  const heldPoints = new Map(summary.programs.map((row) => [row.program.id, row.points]));

  function handleValue(program, typed) {
    const result = setValuation({ programId: program.id, value: typed });
    setError(result.ok ? null : `${program.name}: ${result.error}`);
  }

  return (
    <Panel id="rewards-valuations" title="What a point is worth" note="Cents per point">
      <p className="border-b border-edge px-4 py-3 font-sans text-row text-chalk-soft">
        The catalog value is a typical figure for spending points well. Yours is what you
        actually get. Leave it blank to use the catalog's value. A trip that earns more per point
        than your value is a good use of the points.
      </p>
      <ValuationsTable valuations={valuations} heldPoints={heldPoints} onValue={handleValue} />
      <ErrorLine message={error} />
    </Panel>
  );
}

export function SetupValuationsModal({ show, handleClose }) {
  const { balances, valuations, trips, setValuation } = useRewards();
  const [error, setError] = useState(null);
  const summary = useMemo(
    () => summariseRewards({ balances, valuations, trips }),
    [balances, valuations, trips]
  );
  const heldPoints = new Map(summary.programs.map((row) => [row.program.id, row.points]));

  function handleValue(program, typed) {
    const result = setValuation({ programId: program.id, value: typed });
    setError(result.ok ? null : `${program.name}: ${result.error}`);
  }

  return (
    <Dialog show={show} handleClose={handleClose} title="What is a point worth?" wide>
      <p className="mb-4 font-sans text-row text-chalk-soft">
        The catalog value is a typical figure for spending points well. Yours is what you actually
        get. Leave blank to use the catalog's value. You can always change these in Household setup.
      </p>
      <ValuationsTable valuations={valuations} heldPoints={heldPoints} onValue={handleValue} />
      <ErrorLine message={error} />
      <div className="mt-4 flex justify-end">
        <Button variant="primary" onClick={handleClose}>
          Done
        </Button>
      </div>
    </Dialog>
  );
}
