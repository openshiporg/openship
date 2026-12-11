// Run: npx tsx --test tests/openfront-price.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { pickOpenFrontPrice } from "../features/integrations/lib/openfront-price";

const prices = [
  { amount: 3700, currency: { code: "gbp" } },
  { amount: 3900, currency: { code: "usd" } },
  { amount: 3500, currency: { code: "eur" } },
];

test("with no currency the US dollar price is quoted, not the first one listed", () => {
  assert.equal(pickOpenFrontPrice(prices)?.amount, 3900);
});

test("the order's currency is quoted when given, in any letter case", () => {
  assert.equal(pickOpenFrontPrice(prices, "EUR")?.amount, 3500);
  assert.equal(pickOpenFrontPrice(prices, "gbp")?.amount, 3700);
});

test("a variant without that currency falls back to its first price, and none to undefined", () => {
  assert.equal(pickOpenFrontPrice(prices, "jpy")?.amount, 3700);
  assert.equal(pickOpenFrontPrice([]), undefined);
  assert.equal(pickOpenFrontPrice(undefined), undefined);
});
