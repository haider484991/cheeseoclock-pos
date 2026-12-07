import { useRef, useState, type KeyboardEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Button, cn, NumberPad } from '@cheeseoclock/ui';
import { APP_CREDIT_LABEL, appCreditOf, formatCents, settleLegs } from '@cheeseoclock/pos-domain';
import { FOODPANDA_ORDER_CODE_MAX } from '@cheeseoclock/shared-types';
import { askConfirm } from '../../components/confirm/ConfirmHost';
import { useCheckoutRules } from '../settings/shop-rules/useShopSetting';
import { useCheckoutStore } from '../../stores/checkoutStore';
import type { OrderSnapshot, PaymentMethod } from '@cheeseoclock/shared-types';
import { Banknote, CreditCard, Smartphone, Building, X } from 'lucide-react';
import { quickCashRupees } from './tenderAmounts';
import { ownsEnter } from './keys';
import { foodpandaDealLine } from './foodpandaDealLine';
import { offerOnOrder, payDiscountLabel, severalOffersOn } from './discountWords';
import { foodpandaPayStep } from './tabletAtPay';
import { billFor, billsLine, dependsOnWay, quoteOf, wayRateNote } from './billByWay';

interface Props {
  snapshot: OrderSnapshot;
  onClose: () => void;
  onPaid: () => void;
}

const METHODS: Array<{
  id: PaymentMethod;
  label: string;
  icon: typeof Banknote;
  showTendered: boolean;
}> = [
  { id: 'cash', label: 'Cash', icon: Banknote, showTendered: true },
  { id: 'card', label: 'Card', icon: CreditCard, showTendered: false },
  { id: 'easypaisa', label: 'EasyPaisa', icon: Smartphone, showTendered: false },
  { id: 'jazzcash', label: 'JazzCash', icon: Smartphone, showTendered: false },
  { id: 'bank_transfer', label: 'Bank', icon: Building, showTendered: false },
  // Settled by the platform, never drawer cash — and the only way a foodpanda order is paid.
  { id: 'foodpanda', label: 'Foodpanda', icon: Smartphone, showTendered: false },
];

/** The ways the card part of a split sale is paid: everything but cash and foodpanda. */
const SPLIT_METHODS = METHODS.filter((m) => m.id !== 'cash' && m.id !== 'foodpanda');

/**
 * Payment. Opens on Cash with "Exact" already chosen, so the usual sale is
 * Pay → Enter. Typing on the keyboard or the pad starts a cash amount (the
 * change shows as you type); a quick-note button fills in a round note.
 * Enter confirms from anywhere in the dialog except Cancel / Close.
 *
 * The card rate (0052): an order whose lines charge less by card, wallet or
 * bank (Menu → Tax) carries its bill by card beside its total. Card, the
 * wallets and Bank charge that bill; "Card + cash" takes a part on the card
 * and works out the cash due from it — the card part at the card rate, the
 * cash part at the cash rate (pos-domain settleLegs, the rule the till
 * applies). Since 0.7.45 each way of paying may have its own rate: each
 * button shows what the bill comes to that way, and that is what it charges.
 * An order with no card rate pays its total however it is paid, exactly as
 * before.
 */
export function TenderDialog({ snapshot, onClose, onPaid }: Props) {
  // Cheese Cash (app) on the order (0058): the till settles it itself; the customer pays the rest.
  const credit = Math.min(appCreditOf(snapshot.order), snapshot.order.totalCents);
  const total = snapshot.order.totalCents - credit;
  // A foodpanda order is paid through Foodpanda only (it used to default to Cash and inflate the
  // drawer's expected cash every night); every other order can't use that method.
  const isFoodpanda = snapshot.order.mode === 'foodpanda';
  // The bill by each way of paying: its lines at that way's rates — the total
  // itself when the order has no card rate, or is foodpanda's.
  const quote = quoteOf(snapshot.order);
  const byWay = dependsOnWay(quote, isFoodpanda);
  const netCents = quote.netCents;
  const methods = METHODS.filter((m) => (m.id === 'foodpanda') === isFoodpanda);
  const [method, setMethod] = useState<PaymentMethod>(isFoodpanda ? 'foodpanda' : 'cash');
  // Card + cash: the card amount typed, the cash due worked out from it; the
  // pad types into one of the two.
  const [split, setSplit] = useState(false);
  const [splitMethod, setSplitMethod] = useState<PaymentMethod>('card');
  const [onCard, setOnCard] = useState('');
  const [padField, setPadField] = useState<'card' | 'cash'>('card');
  const [tendered, setTendered] = useState('');
  // "Exact" tenders the bill to the paisa. The pad only types whole rupees, so
  // a Rs 1,234.50 bill could not be paid with exactly Rs 1,234.50 in cash.
  // It is the starting choice: most customers hand over the bill amount or
  // the cashier types what they gave.
  const [exact, setExact] = useState(!isFoodpanda && total > 0);
  const [error, setError] = useState<string | null>(null);
  // foodpanda's order number and the tablet's total (Settings → foodpanda → checks).
  const rules = useCheckoutRules();
  const checks = rules.data?.foodpanda.checks ?? { orderCode: 'optional', tabletTotal: 'optional' };
  const [fpCode, setFpCode] = useState('');
  const [fpTablet, setFpTablet] = useState('');
  const deal = snapshot.discounts.find((d) => d.source === 'foodpanda') ?? null;
  const dealLine = deal ? foodpandaDealLine(deal, snapshot.order.subtotalCents) : null;
  // One of the owner's automatic offers: Pay says its name, as the bill prints it.
  const offerOn = offerOnOrder(snapshot.discounts[snapshot.discounts.length - 1]);
  const offerLabel = offerOn && !offerOn.declined ? offerOn.name : null;
  const tender = useCheckoutStore((s) => s.tender);
  const busy = useCheckoutStore((s) => s.busy);
  const contentRef = useRef<HTMLDivElement>(null);

  const methodSpec = methods.find((m) => m.id === method) ?? methods[0]!;
  const splitSpec = SPLIT_METHODS.find((m) => m.id === splitMethod) ?? SPLIT_METHODS[0]!;
  const onCardCents = split ? parseTenderedCents(onCard) : 0;
  // The bill as it is being settled: the split's card part at its way's rate
  // and its cash part at the cash rate — the one rule the till applies too.
  const settlement = split ? settleLegs(quote, [{ method: splitMethod, amountCents: onCardCents }]) : null;
  // What the chosen way charges for the whole bill.
  const chargeCents = billFor(quote, method, isFoodpanda);
  const splitProblem = settlement && !settlement.ok ? settlement.reason : null;
  // What is collected in cash: the whole bill (Cash), or the cash part of a split.
  const cashDue = split ? (settlement?.ok ? settlement.cashDueCents : 0) : methodSpec.showTendered ? total : 0;
  const due =
    split && settlement?.ok
      ? { totalCents: settlement.totalCents, taxCents: settlement.taxCents }
      : !split && !methodSpec.showTendered
        ? { totalCents: chargeCents, taxCents: chargeCents - netCents }
        : { totalCents: total, taxCents: credit > 0 ? total - netCents : snapshot.order.taxCents };
  // The bill as the summary shows it: the whole bill, then the Cheese Cash and what is left to pay.
  const billShown =
    credit > 0
      ? {
          totalCents: due.totalCents + credit,
          taxCents: due.totalCents + credit - (snapshot.order.subtotalCents - snapshot.order.discountCents),
        }
      : due;
  const collectsCash = split ? cashDue > 0 : methodSpec.showTendered;
  const tenderedCents = exact ? cashDue : parseTenderedCents(tendered);
  const exactLabel = (cashDue / 100).toFixed(cashDue % 100 === 0 ? 0 : 2);
  const quickRupees = quickCashRupees(cashDue);
  // A 100%-discounted order has nothing to collect — no payment leg at all.
  const nothingToPay = total === 0;
  // For cash: tendered must be >= what is due in cash. For others: amount = the bill exactly.
  const enough =
    nothingToPay ||
    (split ? splitProblem === null && (!collectsCash || tenderedCents >= cashDue) : methodSpec.showTendered ? tenderedCents >= total : true);
  const changeCents = collectsCash && tenderedCents >= cashDue ? tenderedCents - cashDue : 0;
  const shortCents = collectsCash && !enough && splitProblem === null ? cashDue - tenderedCents : 0;

  function typeAmount(next: string) {
    setError(null);
    if (split && padField === 'card') {
      setOnCard(next.replace(/^0+/, '').slice(0, 8));
      return;
    }
    if (exact) {
      // Typing after Exact starts a fresh amount; backspace clears it.
      setExact(false);
      setTendered(next.length > exactLabel.length ? next.slice(exactLabel.length) : '');
      return;
    }
    setTendered(next.replace(/^0+/, '').slice(0, 8));
  }

  function startSplit() {
    setSplit(true);
    setPadField('card');
    setOnCard('');
    setTendered('');
    setExact(total > 0);
    setError(null);
  }

  async function submit() {
    // The number pad's Enter bypasses the disabled button: a double Enter sent
    // a second tender, refused, with a "Payment failed" after a good payment.
    if (busy || !enough) return;
    setError(null);
    let tabletTotalCents: number | null = null;
    if (isFoodpanda) {
      // The owner's checks, and the tablet against the till's total at foodpanda's prices (the listing
      // may be dearer) within the owner's tolerance — the value and rule Reports use: decided in one place.
      const step = foodpandaPayStep(rules.data?.foodpanda, total, fpCode, fpTablet);
      if (step.kind === 'refuse') {
        setError(step.message);
        return;
      }
      if (step.kind === 'ask') {
        // A warning to read: Enter (or a held key) lands on "Go back", never on paying anyway.
        const payAnyway = await askConfirm(step.question, { safeDefault: true, yesLabel: 'Pay anyway', noLabel: 'Go back' });
        if (!payAnyway) return;
      }
      tabletTotalCents = step.tabletTotalCents;
    }
    // The legs: the card part and the cash due of a split (a part of Rs 0 is
    // no leg), else the one method — Cash the total, the others their own bill.
    const legs = nothingToPay
      ? []
      : split
        ? [
            ...(onCardCents > 0 ? [{ method: splitMethod, amountCents: onCardCents, tenderedCents: null }] : []),
            ...(cashDue > 0 ? [{ method: 'cash' as PaymentMethod, amountCents: cashDue, tenderedCents }] : []),
          ]
        : [
            {
              method,
              amountCents: methodSpec.showTendered ? total : chargeCents,
              tenderedCents: methodSpec.showTendered ? tenderedCents : null,
              ...(isFoodpanda ? { referenceNo: fpCode.trim() || null } : {}),
            },
          ];
    try {
      await tender(legs, isFoodpanda ? { tabletTotalCents } : undefined);
      onPaid();
    } catch (e) {
      setError(`Payment not taken: ${e instanceof Error ? e.message : 'Unknown error'}`);
    }
  }

  // The keyboard works like the pad: digits, Backspace, Enter to confirm.
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === 'Enter') {
      // Cancel / Close keep their Enter, as does any button reached with Tab.
      if (target.dataset['nativeEnter'] !== undefined || (target.tagName === 'BUTTON' && ownsEnter(target))) return;
      e.preventDefault();
      void submit();
      return;
    }
    if (!split && !methodSpec.showTendered) return;
    const shown = split && padField === 'card' ? onCard : exact ? exactLabel : tendered;
    if (/^\d$/.test(e.key)) {
      e.preventDefault();
      typeAmount(shown + e.key);
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      typeAmount(shown.slice(0, -1));
    }
  }

  const chosen = 'border-amber-500 bg-amber-50 dark:bg-amber-950';
  const unchosen = 'border-stone-200 hover:border-stone-300 dark:border-stone-700';

  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm" />
        <Dialog.Content
          ref={contentRef}
          onKeyDown={onKeyDown}
          // Not the Close button (Radix's default): Enter there would close
          // the dialog instead of taking the payment.
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            contentRef.current?.focus();
          }}
          aria-describedby={undefined}
          className="fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100dvh-24px)] w-[720px] max-w-[calc(100vw-24px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-y-auto rounded-xl bg-white shadow-xl outline-none dark:bg-stone-900 dark:text-stone-100"
        >
          <header className="flex items-center justify-between border-b border-stone-200 px-5 py-3 dark:border-stone-800">
            <Dialog.Title className="text-xl font-bold">
              Payment <span className="ml-2 font-mono text-stone-500">{formatCents(due.totalCents)}</span>
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                data-native-enter=""
                aria-label="Close"
                className="grid h-10 w-10 place-items-center rounded-lg text-stone-500 hover:bg-stone-100 dark:hover:bg-stone-800"
              >
                <X className="h-5 w-5" />
              </button>
            </Dialog.Close>
          </header>

          <div className="grid grid-cols-2 gap-5 p-5">
            <div>
              <div className="mb-2 text-xs uppercase tracking-wider text-stone-500">Method</div>
              <div className="grid grid-cols-2 gap-2">
                {methods.map((m) => {
                  const Icon = m.icon;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      aria-pressed={!split && method === m.id}
                      onClick={() => {
                        setMethod(m.id);
                        setSplit(false);
                        setError(null);
                        if (!m.showTendered) {
                          setTendered('');
                          setExact(false);
                        } else if (!tendered) {
                          setExact(total > 0);
                        }
                      }}
                      className={cn(
                        'flex min-h-[64px] flex-col items-center justify-center gap-1 rounded-lg border-2 p-2 transition-colors',
                        !split && method === m.id ? chosen : unchosen,
                      )}
                    >
                      <Icon className="h-6 w-6" />
                      <span className="text-sm font-semibold">{m.label}</span>
                      {/* What the bill comes to this way, when that depends on the way (0.7.45). */}
                      {byWay && <span className="font-mono text-xs text-stone-500">{formatCents(billFor(quote, m.id))}</span>}
                    </button>
                  );
                })}
                {!isFoodpanda && !nothingToPay && (
                  <button
                    type="button"
                    aria-pressed={split}
                    onClick={startSplit}
                    className={cn(
                      'flex min-h-[64px] flex-col items-center justify-center gap-1 rounded-lg border-2 p-2 transition-colors',
                      split ? chosen : unchosen,
                    )}
                  >
                    <span className="flex items-center gap-1">
                      <CreditCard className="h-5 w-5" />
                      <span className="text-xs">+</span>
                      <Banknote className="h-5 w-5" />
                    </span>
                    <span className="text-sm font-semibold">Card + cash</span>
                  </button>
                )}
              </div>

              <div className="mt-4 rounded-lg bg-stone-100 p-4 dark:bg-stone-800">
                <dl className="space-y-1 text-sm">
                  <div className="flex justify-between">
                    <dt>Subtotal</dt>
                    <dd className="font-mono">{formatCents(snapshot.order.subtotalCents)}</dd>
                  </div>
                  {/* Several offers (0.7.44): one line each, as the bill prints them. */}
                  {severalOffersOn(snapshot.discounts)
                    ?.filter((d) => d.amountCents > 0)
                    .map((d) => (
                      <div key={d.id} className="flex justify-between text-emerald-700 dark:text-emerald-300">
                        <dt>{d.reason ?? 'Automatic offer'}</dt>
                        <dd className="font-mono">−{formatCents(d.amountCents)}</dd>
                      </div>
                    ))}
                  {!severalOffersOn(snapshot.discounts) && (snapshot.order.discountCents > 0 || dealLine) && (
                    <div className="flex justify-between text-emerald-700 dark:text-emerald-300">
                      <dt>
                        {/* "(food only)" when the discount's own frozen rule left the delivery charge alone. */}
                        {payDiscountLabel(
                          dealLine?.label ?? offerLabel,
                          snapshot.discounts[snapshot.discounts.length - 1],
                          snapshot.items,
                          snapshot.order.discountCents,
                        )}
                      </dt>
                      <dd className="font-mono">−{formatCents(snapshot.order.discountCents)}</dd>
                    </div>
                  )}
                  {dealLine?.note && (
                    <div className="flex justify-between text-xs text-stone-500">
                      <dt>{dealLine.note}</dt>
                      <dd />
                    </div>
                  )}
                  <div className="flex justify-between">
                    <dt>Tax</dt>
                    <dd className="font-mono">{formatCents(billShown.taxCents)}</dd>
                  </div>
                  <div className="flex justify-between border-t border-stone-300 pt-1 text-lg font-bold dark:border-stone-600">
                    <dt>Total</dt>
                    <dd className="font-mono">{formatCents(billShown.totalCents)}</dd>
                  </div>
                  {credit > 0 && (
                    <>
                      <div className="flex justify-between text-emerald-700 dark:text-emerald-300" data-testid="app-credit-line">
                        <dt>{APP_CREDIT_LABEL}</dt>
                        <dd className="font-mono">−{formatCents(credit)}</dd>
                      </div>
                      <div className="flex justify-between text-lg font-bold">
                        <dt>To pay</dt>
                        <dd className="font-mono">{formatCents(due.totalCents)}</dd>
                      </div>
                    </>
                  )}
                  {byWay && (
                    // The bills by each way, so the cashier can tell the customer before they choose.
                    <div className="text-xs text-stone-500" data-testid="two-bills">
                      {billsLine(quote)}
                    </div>
                  )}
                </dl>
              </div>
            </div>

            <div>
              {split ? (
                <>
                  <div className="mb-2 text-xs uppercase tracking-wider text-stone-500">Part by card, part in cash</div>
                  <div className="mb-2 grid grid-cols-4 gap-1">
                    {SPLIT_METHODS.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        aria-pressed={splitMethod === m.id}
                        onClick={() => {
                          setSplitMethod(m.id);
                          setError(null);
                        }}
                        className={cn('h-9 rounded-lg border-2 px-1 text-xs font-semibold', splitMethod === m.id ? chosen : unchosen)}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      aria-pressed={padField === 'card'}
                      onClick={() => setPadField('card')}
                      className={cn('rounded-lg border-2 p-3 text-left', padField === 'card' ? chosen : unchosen)}
                    >
                      <div className="text-xs uppercase tracking-wider text-stone-500">On {splitSpec.label}</div>
                      <div className="font-mono text-2xl font-bold" data-testid="on-card">
                        {onCard ? `Rs ${parseInt(onCard, 10).toLocaleString('en-PK')}` : '—'}
                      </div>
                    </button>
                    <button
                      type="button"
                      aria-pressed={padField === 'cash'}
                      onClick={() => setPadField('cash')}
                      disabled={!collectsCash}
                      className={cn('rounded-lg border-2 p-3 text-left disabled:opacity-60', padField === 'cash' ? chosen : unchosen)}
                    >
                      <div className="text-xs uppercase tracking-wider text-stone-500">Cash due</div>
                      <div className="font-mono text-2xl font-bold" data-testid="cash-due">
                        {formatCents(cashDue)}
                      </div>
                    </button>
                  </div>
                  {splitProblem && (
                    <p role="alert" className="mt-2 text-sm font-semibold text-red-700 dark:text-red-300">
                      {splitProblem}
                    </p>
                  )}
                  {collectsCash && (
                    <>
                      <div className="mb-2 mt-3 text-xs uppercase tracking-wider text-stone-500">Cash given</div>
                      <div className="mb-3 grid grid-cols-5 gap-2">
                        <button
                          type="button"
                          aria-pressed={exact}
                          onClick={() => {
                            setPadField('cash');
                            setExact(true);
                            setTendered('');
                            setError(null);
                          }}
                          className={cn('h-12 rounded-lg border-2 px-2 text-sm font-semibold', exact ? chosen : unchosen)}
                        >
                          Exact
                        </button>
                        {quickRupees.map((r) => (
                          <button
                            key={r}
                            type="button"
                            aria-pressed={!exact && tendered === String(r)}
                            onClick={() => {
                              setPadField('cash');
                              setExact(false);
                              setTendered(String(r));
                              setError(null);
                            }}
                            className={cn('h-12 rounded-lg border-2 px-2 font-mono text-sm font-semibold', !exact && tendered === String(r) ? chosen : unchosen)}
                          >
                            {r.toLocaleString('en-PK')}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  <div className={collectsCash ? '' : 'mt-3'}>
                    <NumberPad
                      value={padField === 'card' ? onCard : exact ? exactLabel : tendered}
                      onChange={typeAmount}
                      maxLength={8}
                      onSubmit={() => void submit()}
                    />
                  </div>
                  {collectsCash && (
                    <div
                      className={cn('mt-3 rounded-lg p-3 text-center', enough ? 'bg-emerald-50 dark:bg-emerald-950' : 'bg-red-50 dark:bg-red-950')}
                      aria-live="polite"
                    >
                      <div
                        className={cn(
                          'text-xs uppercase tracking-wider',
                          enough ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300',
                        )}
                      >
                        {enough ? 'Change' : 'Short by'}
                      </div>
                      <div className="font-mono text-3xl font-bold">{formatCents(enough ? changeCents : shortCents)}</div>
                    </div>
                  )}
                </>
              ) : methodSpec.showTendered && !nothingToPay ? (
                <>
                  <div className="mb-2 text-xs uppercase tracking-wider text-stone-500">Cash given</div>
                  <div className="mb-3 grid grid-cols-5 gap-2">
                    <button
                      type="button"
                      aria-pressed={exact}
                      onClick={() => {
                        setExact(true);
                        setTendered('');
                        setError(null);
                      }}
                      className={cn('h-12 rounded-lg border-2 px-2 text-sm font-semibold', exact ? chosen : unchosen)}
                    >
                      Exact
                    </button>
                    {quickRupees.map((r) => (
                      <button
                        key={r}
                        type="button"
                        aria-pressed={!exact && tendered === String(r)}
                        onClick={() => {
                          setExact(false);
                          setTendered(String(r));
                          setError(null);
                        }}
                        className={cn('h-12 rounded-lg border-2 px-2 font-mono text-sm font-semibold', !exact && tendered === String(r) ? chosen : unchosen)}
                      >
                        {r.toLocaleString('en-PK')}
                      </button>
                    ))}
                  </div>
                  <NumberPad value={exact ? exactLabel : tendered} onChange={typeAmount} maxLength={8} onSubmit={() => void submit()} />
                  <div
                    className={cn(
                      'mt-3 rounded-lg p-3 text-center',
                      enough ? 'bg-emerald-50 dark:bg-emerald-950' : 'bg-red-50 dark:bg-red-950',
                    )}
                    aria-live="polite"
                  >
                    <div
                      className={cn(
                        'text-xs uppercase tracking-wider',
                        enough ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300',
                      )}
                    >
                      {enough ? 'Change' : 'Short by'}
                    </div>
                    <div className="font-mono text-3xl font-bold">{formatCents(enough ? changeCents : shortCents)}</div>
                  </div>
                </>
              ) : (
                <>
                  <div className={cn('rounded-lg bg-stone-100 p-6 text-center dark:bg-stone-800', isFoodpanda ? 'mt-0' : 'mt-12')}>
                    <div className="mb-2 text-sm text-stone-500">
                      {nothingToPay ? 'Nothing to collect' : `Charge to ${methodSpec.label}`}
                    </div>
                    <div className="font-mono text-4xl font-bold">{formatCents(chargeCents)}</div>
                    {byWay && !nothingToPay && wayRateNote(quote, method) && (
                      <div className="mt-2 text-xs text-stone-500">{wayRateNote(quote, method)}</div>
                    )}
                  </div>
                  {isFoodpanda && (
                    <div className="mt-4 space-y-3">
                      <label className="block text-sm">
                        <span className="mb-1 block text-xs uppercase tracking-wider text-stone-500">
                          foodpanda order # {checks.orderCode === 'required' ? '(required)' : '(if you have it)'}
                        </span>
                        <input
                          value={fpCode}
                          maxLength={FOODPANDA_ORDER_CODE_MAX}
                          onChange={(e) => {
                            setFpCode(e.target.value);
                            setError(null);
                          }}
                          className="w-full rounded-lg border border-stone-300 px-3 py-2 font-mono dark:border-stone-700 dark:bg-stone-800"
                          placeholder="As on the tablet"
                        />
                      </label>
                      <label className="block text-sm">
                        <span className="mb-1 block text-xs uppercase tracking-wider text-stone-500">
                          Total on the tablet (Rs) {checks.tabletTotal === 'required' ? '(required)' : '(if you have it)'}
                        </span>
                        <input
                          value={fpTablet}
                          inputMode="decimal"
                          onChange={(e) => {
                            setFpTablet(e.target.value.replace(/[^\d.,]/g, '').slice(0, 12));
                            setError(null);
                          }}
                          className="w-full rounded-lg border border-stone-300 px-3 py-2 font-mono dark:border-stone-700 dark:bg-stone-800"
                          // Not the till's total: an empty box must not look filled in and matching.
                          placeholder="Type what the tablet shows"
                        />
                      </label>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {error && (
            <p role="alert" className="mx-5 -mt-2 mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm font-semibold text-red-700 dark:bg-red-950 dark:text-red-300">
              {error}
            </p>
          )}

          <footer className="flex items-center justify-end gap-2 border-t border-stone-200 px-5 py-3 dark:border-stone-800">
            <span className="mr-auto text-xs text-stone-400">
              <kbd className="rounded bg-stone-100 px-1 font-mono dark:bg-stone-800">Enter</kbd> confirm ·{' '}
              <kbd className="rounded bg-stone-100 px-1 font-mono dark:bg-stone-800">Esc</kbd> back
            </span>
            <Button variant="secondary" data-native-enter="" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="success" size="lg" disabled={!enough || busy} onClick={() => void submit()}>
              {busy
                ? 'Processing…'
                : nothingToPay
                  ? 'Nothing to pay — complete order'
                  : collectsCash && changeCents > 0
                    ? `Confirm · change ${formatCents(changeCents)}`
                    : 'Confirm payment'}
            </Button>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function parseTenderedCents(input: string): number {
  if (!input) return 0;
  // Interpret raw input as PKR rupees (no decimals on numpad). User types "1500" → 1500 rupees → 150000 cents.
  const rupees = parseInt(input, 10);
  if (Number.isNaN(rupees)) return 0;
  return rupees * 100;
}
