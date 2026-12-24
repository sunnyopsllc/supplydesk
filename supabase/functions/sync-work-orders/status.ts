// Deposco briefly (or sometimes for a while) reports a work order with NO status — for example while
// Launch is editing or saving it — and the "status=Open" filter then drops an order that is still
// active. Orders with a blank status that were updated recently and have no end date are treated as
// open; blank-status orders untouched for days are old closed/cancelled ones and stay out.
export const BLANK_STATUS_RECENT_MS = 3 * 24 * 60 * 60 * 1000;

export function isRecentBlankStatus(wo: { status?: string | null; endDate?: string | null; updatedDate?: string | null }, nowMs: number): boolean {
  if (wo.status) return false;
  if (wo.endDate) return false;
  const updated = Date.parse(wo.updatedDate ?? "");
  return Number.isFinite(updated) && nowMs - updated < BLANK_STATUS_RECENT_MS;
}

export type ItemWorkOrder = {
  number: string;
  status: string;
  qty: number; // units still to be built — what every "on the way" calculation should count
  orderedQty: number;
  builtQty: number;
  dueDate: string;
};

// Units already built on a part-finished order are in Deposco's stock figures already, so qty is only
// what's left; counting the full order would count the built units twice.
export function toItemWorkOrder(wo: any): ItemWorkOrder {
  const orderedQty = Number(wo.quantity) || 0;
  const builtQty = (wo.workorderDetails ?? []).reduce((n: number, d: any) => n + (Number(d?.builtQuantity) || 0), 0);
  return {
    number: wo.number,
    status: wo.status || "Open",
    qty: Math.max(0, orderedQty - builtQty),
    orderedQty,
    builtQty,
    dueDate: wo.dueDate,
  };
}

// One entry per order number; the active copy wins if an order appears in both lists.
export function mergeWorkOrders(open: any[], active: any[]): any[] {
  const activeNumbers = new Set(active.map((w) => String(w.number)));
  return [...active, ...open.filter((w) => !activeNumbers.has(String(w.number)))];
}
