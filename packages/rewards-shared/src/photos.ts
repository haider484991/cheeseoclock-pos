// Synced from cheeseoclock-rewards-app by scripts/sync-to-site.mjs. Edit it there, not here.
/**
 * The photos the app bundles (app/assets/photos), by key. The server only ever names one of these for an item (or
 * null: the app then shows no photo, never a different dish). The app's require map is typed against this list
 * (`satisfies Record<BundledPhotoKey, number>`), so a key the server can send always has a file.
 */
export const BUNDLED_PHOTO_KEYS = [
  // Signature pizzas
  'menu/crown-crust.jpg',
  'menu/cheesy-star.jpg',
  'menu/shawarma-pizza.jpg',
  'menu/meat-lovers.jpg',
  'menu/cheetos.jpg',
  // Pizza
  'menu/fajita-pizza.jpg',
  'menu/classic-pepperoni-v2.jpg',
  'menu/classic-supreme.jpg',
  'menu/malai-supreme-v2.jpg',
  'menu/chicken-tikka-pizza.jpg',
  'menu/chicken-tikka-malai.jpg',
  'menu/cheesalious.jpg',
  'menu/veggie-lovers.jpg',
  // Burgers
  'menu/nashville-authentic-v2.jpg',
  'menu/crispy-signature-v2.jpg',
  'menu/signature-cheese-dipped.jpg',
  'menu/classic-crispy-chicken.jpg',
  // Value Deals
  'menu/cheese-partners.jpg',
  'menu/large-and-chilled.jpg',
  'menu/burger-duo.jpg',
  'menu/mega-cheese-box.jpg',
  'menu/double-large.jpg',
  'menu/pizzas-and-nuggets.jpg',
  'menu/loaded-combo.jpg',
  'menu/classic-crispy.jpg',
  'menu/signature-crispy.jpg',
  'menu/cheese-dipped.jpg',
  // Buy 1 Get 1
  'menu/buy-1-get-1.jpg',
  'menu/large-free-burger.jpg',
  'menu/medium-free-side.jpg',
  // Sides
  'menu/fries.jpg',
  'menu/signature-masala-fries.jpg',
  'menu/signature-mayo-masala-fries.jpg',
  'menu/signature-loaded-fries.jpg',
  'menu/nuggets-v2.jpg',
  'menu/baked-wings.jpg',
  // Dips and drinks
  'menu/dips.jpg',
  'menu/soft-drink-345-ml.jpg',
  'menu/soft-drink-1-litre.jpg',
  // The welcome (sign-in) photo
  'hero/spread-dark.webp',
] as const;

export type BundledPhotoKey = (typeof BUNDLED_PHOTO_KEYS)[number];

const KEYS: ReadonlySet<string> = new Set(BUNDLED_PHOTO_KEYS);

export function isBundledPhotoKey(value: string): value is BundledPhotoKey {
  return KEYS.has(value);
}
