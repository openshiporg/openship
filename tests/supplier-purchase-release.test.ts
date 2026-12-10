// Run: npx tsx --test tests/supplier-purchase-release.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  releaseSupplierPurchase,
  markSupplierPurchaseUnknown,
} from "../features/keystone/lib/supplierPurchaseClaim";

function fakePrisma(count: number) {
  const calls: any[] = [];
  const tx = { cartItem: { updateMany: async (args: any) => { calls.push(args); return { count }; } } };
  return { calls, prisma: { $transaction: async (fn: any) => fn(tx) } };
}

test("a supplier call that bought nothing returns the items to PENDING with the real cause", async () => {
  const { calls, prisma } = fakePrisma(2);
  await releaseSupplierPurchase(prisma, { attemptKey: "k", cartItemIds: ["a", "b"], error: "token refused" });
  assert.equal(calls[0].data.status, "PENDING");
  assert.equal(calls[0].data.purchaseAttemptKey, null);
  assert.equal(calls[0].data.error, "ORDER_PLACEMENT_ERROR: token refused");
  assert.equal(calls[0].where.purchaseId, "");
  assert.equal(calls[0].where.purchaseAttemptKey, "k");
});

test("release refuses when the claim no longer covers every item", async () => {
  const { prisma } = fakePrisma(1);
  await assert.rejects(releaseSupplierPurchase(prisma, { attemptKey: "k", cartItemIds: ["a", "b"], error: "x" }));
});

test("an uncertain supplier outcome still stays claimed as unknown", async () => {
  const { calls, prisma } = fakePrisma(1);
  await markSupplierPurchaseUnknown(prisma, { attemptKey: "k", cartItemIds: ["a"], error: "timeout" });
  assert.equal(calls[0].data.status, "PURCHASE_OUTCOME_UNKNOWN");
  assert.equal(calls[0].data.purchaseAttemptKey, undefined);
});
