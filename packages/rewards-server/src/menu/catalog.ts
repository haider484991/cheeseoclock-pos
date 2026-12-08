// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
import { isBundledPhotoKey, isLaunchCategory, type BundledPhotoKey, type MenuItem, type MenuSection } from '@cheeseoclock/rewards-shared';

/**
 * How the app shows the till's items: the photo bundled in the app, the short name used in sentences, the sections.
 * Names and prices always come from the till's published menu (through ShopPolicy); this only adds what the till does
 * not have. A photo is only ever one of BUNDLED_PHOTO_KEYS (shared/photos.ts) or null: never a different dish.
 * Keyed by the till's item name, folded (case, dashes and spaces), as the shop's matchHomeItem finds home items.
 */
export interface ItemDisplay {
  name: string;
  shortName: string;
  image: BundledPhotoKey;
  imageAlt: string;
  imageFit: MenuItem['imageFit'];
  /** Place in the Popular row (1 first); absent = not popular. */
  popular?: number;
}

export function foldName(name: string): string {
  return name
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\s*[—–-]\s*/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function show(name: string, shortName: string, image: BundledPhotoKey, imageAlt: string, imageFit: MenuItem['imageFit'], popular?: number): ItemDisplay {
  return { name, shortName, image, imageAlt, imageFit, ...(popular === undefined ? {} : { popular }) };
}

/** Items with their own words (and the Popular row). Every other item gets its photo from PHOTO_BY_BASE below. */
const DISPLAY: Record<string, ItemDisplay> = {
  'crown crust - large': show('Crown Crust', 'Crown Crust', 'menu/crown-crust.jpg', 'Crown Crust pizza', 'contain', 1),
  'nashville authentic (hot)': show('Nashville Authentic', 'Nashville Authentic', 'menu/nashville-authentic-v2.jpg', 'Nashville Authentic burger', 'cover', 2),
  'crispy signature': show('Crispy Signature', 'Crispy Signature', 'menu/crispy-signature-v2.jpg', 'Crispy Signature burger', 'cover', 3),
  'cheesy star - large': show('Cheesy Star', 'Cheesy Star', 'menu/cheesy-star.jpg', 'Cheesy Star pizza cut into a star', 'contain', 4),
  'fajita pizza - large': show('Fajita Pizza, large', 'large Fajita Pizza', 'menu/fajita-pizza.jpg', 'Fajita pizza', 'contain'),
  'classic pepperoni - large': show('Classic Pepperoni, large', 'large Classic Pepperoni', 'menu/classic-pepperoni-v2.jpg', 'Classic Pepperoni pizza', 'contain'),
  'signature cheese dipped': show('Signature Cheese Dipped', 'Signature Cheese Dipped', 'menu/signature-cheese-dipped.jpg', 'Signature Cheese Dipped burger', 'cover'),
  'classic crispy chicken': show('Classic Crispy Chicken', 'Classic Crispy Chicken', 'menu/classic-crispy-chicken.jpg', 'Classic Crispy Chicken burger', 'cover'),
  'cheese partners': show('Cheese Partners', 'Cheese Partners', 'menu/cheese-partners.jpg', 'A medium pizza and two drinks', 'contain'),
  'large & chilled': show('Large & Chilled', 'Large & Chilled', 'menu/large-and-chilled.jpg', 'A large pizza and a 1 litre drink', 'contain'),
  'burger duo': show('Burger Duo', 'Burger Duo', 'menu/burger-duo.jpg', 'Two burgers, fries and two drinks', 'contain'),
  'mega cheese box': show('Mega Cheese Box', 'Mega Cheese Box', 'menu/mega-cheese-box.jpg', 'Two pizzas, two burgers, fries and a drink', 'contain'),
  'fries - large': show('Fries, large', 'large fries', 'menu/fries.jpg', 'Large fries', 'contain'),
  'signature masala fries - large': show('Signature Masala Fries, large', 'large Masala Fries', 'menu/signature-masala-fries.jpg', 'Masala fries in a bowl', 'cover'),
  nuggets: show('Nuggets', 'Nuggets', 'menu/nuggets-v2.jpg', 'Chicken nuggets on a plate', 'cover'),
  'baked wings': show('Baked Wings', 'Baked Wings', 'menu/baked-wings.jpg', 'Baked chicken wings', 'contain'),
  'soft drink - 1 litre': show('Drink, 1 litre', '1 litre drink', 'menu/soft-drink-1-litre.jpg', 'A 1 litre soft drink', 'contain'),
};

export function displayOf(tillName: string): ItemDisplay | undefined {
  return DISPLAY[foldName(tillName)];
}

/**
 * A photo for an item by its name without the size ("Fajita Pizza — Medium" -> "fajita pizza"): the same dish in any
 * size. Only real photos of that dish; anything not listed has no photo (null).
 */
const PHOTO_BY_BASE: Record<string, { image: BundledPhotoKey; fit: MenuItem['imageFit'] }> = {
  'shawarma pizza': { image: 'menu/shawarma-pizza.jpg', fit: 'contain' },
  'meat lovers': { image: 'menu/meat-lovers.jpg', fit: 'contain' },
  cheetos: { image: 'menu/cheetos.jpg', fit: 'contain' },
  'crown crust': { image: 'menu/crown-crust.jpg', fit: 'contain' },
  'cheesy star': { image: 'menu/cheesy-star.jpg', fit: 'contain' },
  'fajita pizza': { image: 'menu/fajita-pizza.jpg', fit: 'contain' },
  'classic pepperoni': { image: 'menu/classic-pepperoni-v2.jpg', fit: 'contain' },
  'classic supreme': { image: 'menu/classic-supreme.jpg', fit: 'contain' },
  'malai supreme': { image: 'menu/malai-supreme-v2.jpg', fit: 'contain' },
  'chicken tikka pizza': { image: 'menu/chicken-tikka-pizza.jpg', fit: 'contain' },
  'chicken tikka malai': { image: 'menu/chicken-tikka-malai.jpg', fit: 'contain' },
  cheesalious: { image: 'menu/cheesalious.jpg', fit: 'contain' },
  'veggie lovers': { image: 'menu/veggie-lovers.jpg', fit: 'contain' },
  'double large': { image: 'menu/double-large.jpg', fit: 'contain' },
  'pizzas & nuggets': { image: 'menu/pizzas-and-nuggets.jpg', fit: 'contain' },
  'loaded combo': { image: 'menu/loaded-combo.jpg', fit: 'contain' },
  'classic crispy deal': { image: 'menu/classic-crispy.jpg', fit: 'contain' },
  'signature crispy deal': { image: 'menu/signature-crispy.jpg', fit: 'contain' },
  'cheese dipped deal': { image: 'menu/cheese-dipped.jpg', fit: 'contain' },
  'large + free burger or side': { image: 'menu/large-free-burger.jpg', fit: 'contain' },
  'large + free medium': { image: 'menu/buy-1-get-1.jpg', fit: 'contain' },
  'medium + free side': { image: 'menu/medium-free-side.jpg', fit: 'contain' },
  fries: { image: 'menu/fries.jpg', fit: 'contain' },
  'signature masala fries': { image: 'menu/signature-masala-fries.jpg', fit: 'cover' },
  'signature mayo masala fries': { image: 'menu/signature-mayo-masala-fries.jpg', fit: 'cover' },
  'signature loaded fries': { image: 'menu/signature-loaded-fries.jpg', fit: 'cover' },
  'soft drink - 345 ml': { image: 'menu/soft-drink-345-ml.jpg', fit: 'contain' },
};

/** "Fajita Pizza — Medium" -> "fajita pizza"; drinks keep their size (the photo is of that bottle). */
function baseOf(tillName: string): string {
  const folded = foldName(tillName);
  if (/^soft drink - /.test(folded)) return folded;
  return folded.replace(/ - [^-]+$/, '');
}

/** The bundled photo for an item, or null (the app then shows none). Dips share one photo of the dips. */
export function photoOf(tillName: string): { image: BundledPhotoKey; fit: MenuItem['imageFit'] } | null {
  const own = displayOf(tillName);
  if (own) return { image: own.image, fit: own.imageFit };
  const byBase = PHOTO_BY_BASE[baseOf(tillName)];
  if (byBase) return byBase;
  if (/\bdip\b/i.test(tillName)) return { image: 'menu/dips.jpg', fit: 'contain' };
  return null;
}

/** Only a key the app bundles ever leaves the server (a stored order from before keeps its photo only if still bundled). */
export function bundledOrNull(image: string | null | undefined): BundledPhotoKey | null {
  return typeof image === 'string' && isBundledPhotoKey(image) ? image : null;
}

type SectionTile = Omit<MenuSection, 'itemIds'>;

/** The app's menu tabs, in order. Popular is filled from `popular` above, the rest by the till's category. */
export const SECTIONS: readonly SectionTile[] = [
  { id: 'popular', title: 'Popular', image: null, imageFit: 'cover' },
  { id: 'pizza', title: 'Pizza', image: 'menu/cheesy-star.jpg', imageFit: 'cover' },
  { id: 'burgers', title: 'Burgers', image: 'menu/signature-cheese-dipped.jpg', imageFit: 'cover' },
  { id: 'deals', title: 'Deals', image: 'menu/large-and-chilled.jpg', imageFit: 'contain' },
  { id: 'sides', title: 'Sides', image: 'menu/fries.jpg', imageFit: 'cover' },
];

/** The Buy 1 Get 1 category, as the shop's shared-types isBuy1Get1Category reads it (BUY_1_GET_1_NAME_RE). */
export function isBuy1Get1Category(name: string): boolean {
  return /\bbuy\s*(?:1|one)\s*get\s*(?:1|one)\b/i.test(name);
}

/** "App Launch Deals" says "Deals" but is never a Value Deal: its items are the launch offer's (kind 'launch'). */
export function isValueDealsCategory(name: string): boolean {
  return /\bdeals?\b/i.test(name) && !isBuy1Get1Category(name) && !isLaunchCategory(name);
}

export function isDeliveryChargeName(name: string): boolean {
  return /^delivery charges?\b/i.test(name.trim());
}

/**
 * The app tab a till category's items go on (dips and drinks go on none: the canvas keeps them off the tabs). The
 * launch offer's items go on none either: only MenuResponse.launchItems carries them.
 */
export function sectionOfCategory(name: string): string | null {
  if (isLaunchCategory(name)) return null;
  if (isBuy1Get1Category(name) || isValueDealsCategory(name)) return 'deals';
  if (/pizza/i.test(name)) return 'pizza';
  if (/burger/i.test(name)) return 'burgers';
  if (/fries|sides?\b/i.test(name)) return 'sides';
  return null;
}
