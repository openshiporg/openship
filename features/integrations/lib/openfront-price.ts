type OpenFrontPrice = { amount: number; currency?: { code?: string | null } | null };

/**
 * An OpenFront variant carries one price per currency. Purchases are placed in the
 * order's currency, or US dollars when the order has none, so quote that same price
 * instead of whichever one happens to be listed first.
 */
export function pickOpenFrontPrice<T extends OpenFrontPrice>(
  prices: T[] | null | undefined,
  currency?: string | null
): T | undefined {
  const list = prices || [];
  const wanted = String(currency || "usd").trim().toLowerCase();
  return (
    list.find((price) => String(price?.currency?.code || "").toLowerCase() === wanted) ||
    list[0]
  );
}
