import { isRecentBlankStatus, mergeWorkOrders, toItemWorkOrder } from "./status.ts";
const now = Date.parse("2026-10-26T16:00:00Z");
const ago = (h: number) => new Date(now - h * 3600000).toISOString();
function eq(a: unknown, b: unknown, m: string) { if (a !== b) throw new Error(`${m}: got ${a} expected ${b}`); }
Deno.test("blank status updated today counts", () => eq(isRecentBlankStatus({ status: null, updatedDate: ago(6) }, now), true, "recent blank"));
Deno.test("blank status untouched for weeks does not", () => eq(isRecentBlankStatus({ status: null, updatedDate: ago(24 * 20) }, now), false, "old blank"));
Deno.test("blank but has an end date does not", () => eq(isRecentBlankStatus({ status: null, endDate: ago(5), updatedDate: ago(2) }, now), false, "ended"));
Deno.test("real statuses are not this function's job", () => { eq(isRecentBlankStatus({ status: "Open", updatedDate: ago(1) }, now), false, "open"); eq(isRecentBlankStatus({ status: "Complete", updatedDate: ago(1) }, now), false, "complete"); });
Deno.test("missing or bad date does not", () => eq(isRecentBlankStatus({ status: null }, now), false, "no date"));
Deno.test("part-built active order counts only what's left", () => {
  const w = toItemWorkOrder({ number: "3207", status: "Active", quantity: 1500, dueDate: "2026-12-30", workorderDetails: [{ builtQuantity: 300 }] });
  eq(w.status, "Active", "status"); eq(w.qty, 1200, "left"); eq(w.orderedQty, 1500, "ordered"); eq(w.builtQty, 300, "built");
});
Deno.test("open order with nothing built keeps its full quantity", () => eq(toItemWorkOrder({ number: "1", status: "Open", quantity: 800 }).qty, 800, "full"));
Deno.test("overbuilt order never goes negative; blank status shows as open", () => {
  const w = toItemWorkOrder({ number: "1", status: null, quantity: 10, workorderDetails: [{ builtQuantity: 12 }] });
  eq(w.qty, 0, "left"); eq(w.status, "Open", "status");
});
Deno.test("an order in both lists appears once, as active", () => {
  const m = mergeWorkOrders([{ number: "1", status: "Open" }, { number: "2", status: "Open" }], [{ number: "1", status: "Active" }]);
  eq(m.length, 2, "count"); eq(m.find((w) => w.number === "1").status, "Active", "active wins");
});
