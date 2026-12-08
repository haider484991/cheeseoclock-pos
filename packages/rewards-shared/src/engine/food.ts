// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { bpsOf } from '../money';
import type { FoodClass, RewardSettings } from '../settings';

/**
 * One priced food line. `unitCostCents` is the owner's food cost for the item (server only, never sent to the app);
 * null means "not costed yet" and uses `defaultFoodCostBps`.
 * Delivery and tax are never food lines.
 */
export interface FoodLine {
  itemId: string;
  foodClass: FoodClass;
  unitPriceCents: number;
  qty: number;
  unitCostCents: number | null;
  /** The line's share of the shop's own offer (the website's %), as the shop priced it. 0 when absent. */
  shopDiscountCents?: number;
  /**
   * Tax already inside a tax-included price (Value Deals, Buy 1 Get 1), after the offer, as the shop priced it. The
   * rules count food before tax (D3), so it comes off too. 0 when absent.
   */
  includedTaxCents?: number;
  /**
   * The part of `unitPriceCents` that is add-ons (choices priced above 0, such as extra cheese; addOnCentsOf). A launch
   * line's cashback leaves them out. 0 when absent.
   */
  addOnCents?: number;
}

export type ClassAmounts = Record<FoodClass, number>;

export function zeroClasses(): ClassAmounts {
  return { regular: 0, value: 0, b1g1: 0, launch: 0 };
}

/** The line at menu prices (before the shop's offer). */
export function lineGrossCents(line: FoodLine): number {
  if (!Number.isSafeInteger(line.qty) || line.qty < 0) throw new RangeError(`Bad quantity for ${line.itemId}`);
  if (!Number.isSafeInteger(line.unitPriceCents) || line.unitPriceCents < 0) {
    throw new RangeError(`Bad price for ${line.itemId}`);
  }
  return line.unitPriceCents * line.qty;
}

/** The line after the shop's offer (what the customer pays for the food, tax inside a tax-included price kept). */
export function lineNetCents(line: FoodLine): number {
  const gross = lineGrossCents(line);
  const off = line.shopDiscountCents ?? 0;
  if (!Number.isSafeInteger(off) || off < 0 || off > gross) throw new RangeError(`Bad shop discount for ${line.itemId}`);
  return gross - off;
}

/** What the rules count (D3): the food after the shop's offer, before tax, never the delivery charge. */
function lineTotal(line: FoodLine): number {
  const net = lineNetCents(line);
  const tax = line.includedTaxCents ?? 0;
  if (!Number.isSafeInteger(tax) || tax < 0 || tax > net) throw new RangeError(`Bad included tax for ${line.itemId}`);
  return net - tax;
}

/** The food at menu prices, before the shop's offer (what the receipt lists). */
export function grossFoodCents(lines: readonly FoodLine[]): number {
  return lines.reduce((sum, line) => sum + lineGrossCents(line), 0);
}

/** The food after the shop's offer (tax inside tax-included prices kept): the food part of the shop's bill. */
export function netFoodCents(lines: readonly FoodLine[]): number {
  return lines.reduce((sum, line) => sum + lineNetCents(line), 0);
}

/** Food per class as the rules count it (D3): after the shop's offer, before tax. */
export function foodByClass(lines: readonly FoodLine[]): ClassAmounts {
  const out = zeroClasses();
  for (const line of lines) out[line.foodClass] += lineTotal(line);
  return out;
}

/** All the food, launch lines included (the Profit Guard counts them in its subtotal: they protect the margin). */
export function sumClasses(amounts: ClassAmounts): number {
  return amounts.regular + amounts.value + amounts.b1g1 + amounts.launch;
}

/** Regular food + Value Deals. Buy 1 Get 1 and launch lines are never eligible for spending credit. */
export function eligibleOf(amounts: ClassAmounts): number {
  return amounts.regular + amounts.value;
}

/**
 * Food cost of the order: the owner's costs, or `defaultFoodCostBps` of the menu price where an item has none (a
 * discount does not make the food cheaper to make).
 */
export function foodCostCents(lines: readonly FoodLine[], settings: RewardSettings): number {
  let total = 0;
  for (const line of lines) {
    total +=
      line.unitCostCents === null
        ? bpsOf(lineGrossCents(line), settings.defaultFoodCostBps)
        : line.unitCostCents * line.qty;
  }
  return total;
}

/**
 * Food actually paid per class: credit is spread pro rata over the eligible lines (regular and Value Deals).
 * Buy 1 Get 1 and launch lines are never paid with credit.
 */
export function foodPaidByClass(food: ClassAmounts, creditUsedCents: number): ClassAmounts {
  const eligible = eligibleOf(food);
  if (creditUsedCents < 0 || creditUsedCents > eligible) {
    throw new RangeError('Credit used must be between 0 and the eligible food');
  }
  if (eligible === 0) return { ...food };
  const product = creditUsedCents * food.regular;
  if (!Number.isSafeInteger(product)) throw new RangeError('Amounts too large');
  const regularShare = Math.floor(product / eligible);
  const valueShare = creditUsedCents - regularShare;
  return { regular: food.regular - regularShare, value: food.value - valueShare, b1g1: food.b1g1, launch: food.launch };
}
