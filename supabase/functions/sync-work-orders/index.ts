// Supabase Edge Function: sync-work-orders
//
// Pulls open and active (being built) work orders from Deposco, matches them to Supply Desk SKUs
// (stripping a trailing "-V3"/"v3"/" - V3" off the kit name), and writes
// item.openWorkOrders = [{number, status, qty, orderedQty, builtQty, dueDate}, ...]
// (qty = units still to be built) onto matching items in
// the app_state row — clearing it from any item no longer open. A finished
// SKU can have more than one open work order at once (e.g. one running plus
// a second queued behind it), so this is always an array, never a single
// object — collapsing to one silently dropped whichever WO wasn't last in
// Deposco's response. Mirrors the logic that used to be run from a local
// script.
//
// Deposco credentials come from function secrets (never exposed to the
// client). The Supabase service role key is injected automatically by the
// platform as SUPABASE_SERVICE_ROLE_KEY.
//
// Trigger this by calling the function URL with a valid user JWT (the
// deployed site's "Sync Work Orders" button does this), or on a schedule
// via pg_cron.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { isRecentBlankStatus, mergeWorkOrders, toItemWorkOrder, type ItemWorkOrder } from "./status.ts";

// Without these, the browser's CORS preflight (an OPTIONS request the
// browser sends before the real POST, since it carries an Authorization
// header) gets no response headers it accepts, so it blocks the actual
// response before the page's JS ever sees it — surfaces client-side as a
// generic "Failed to send a request to the Edge Function", even though the
// function itself runs fine (a plain server-to-server call skips CORS
// entirely, which is why this didn't show up in earlier testing).
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const V3_SUFFIX_RE = /[\s-]*v3$/i;

// Variety-pack kit names get ad-hoc suffixes tacked on for internal tracking
// (dates, revision marks, breakdown notes — "-August-1", "-v3.2", ".Sept",
// etc.). Anything after "-VARTY-<number>" is one of those, not part of the
// SKU, so truncate there. Example: "BG-NON-VARTY-30-August-1" -> "BG-NON-VARTY-30".
const VARTY_TRAILING_RE = /^(.*-varty-\d+).*$/i;

function skuFromKitName(name: string | undefined | null): string {
  const trimmed = (name ?? "").trim();
  const vartyMatch = trimmed.match(VARTY_TRAILING_RE);
  if (vartyMatch) return vartyMatch[1];
  return trimmed.replace(V3_SUFFIX_RE, "");
}

async function getDeposcoAccessToken(): Promise<string> {
  const clientId = Deno.env.get("DEPOSCO_CLIENT_ID")!;
  const clientSecret = Deno.env.get("DEPOSCO_CLIENT_SECRET")!;
  const refreshToken = Deno.env.get("DEPOSCO_REFRESH_TOKEN")!;

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  });

  const resp = await fetch("https://auth.deposco.com/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!resp.ok) {
    throw new Error(`Deposco token request failed: ${resp.status} ${await resp.text()}`);
  }
  const data = await resp.json();
  return data.access_token as string;
}

async function getOpenWorkOrders(accessToken: string): Promise<any[]> {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
  const fetchByStatus = async (status: string): Promise<any[]> => {
    const url = "https://api.deposco.com/latest/workOrders?" + new URLSearchParams({
      status,
      businessUnit: "Better Days",
    });
    const resp = await fetch(url, { headers });
    if (!resp.ok) {
      throw new Error(`Deposco workOrders (${status}) request failed: ${resp.status} ${await resp.text()}`);
    }
    return (await resp.json()).data ?? [];
  };
  // An order goes from Open to Active when Launch starts building it. Open is fetched first so an
  // order that changes over between the two calls is still caught by the second one. Either call
  // failing stops the sync, so a partial answer never clears work orders off items.
  const openOrders = await fetchByStatus("Open");
  const activeOrders = await fetchByStatus("Active");
  const open: any[] = mergeWorkOrders(openOrders, activeOrders);

  // Orders Deposco reports with no status that were updated in the last few days are still active
  // (see status.ts). The unfiltered list comes newest first, so two pages cover several days.
  try {
    const seen = new Set(open.map((w) => String(w.number)));
    let next: string | null = "https://api.deposco.com/latest/workOrders?" + new URLSearchParams({
      businessUnit: "Better Days",
      pageSize: "100",
    });
    for (let page = 0; next && page < 2; page++) {
      const r: Response = await fetch(next, { headers });
      if (!r.ok) break;
      const data: any = await r.json();
      for (const wo of data.data ?? []) {
        if (!seen.has(String(wo.number)) && isRecentBlankStatus(wo, Date.now())) {
          open.push(wo);
          seen.add(String(wo.number));
        }
      }
      next = data.complete ? null : ((data.links ?? []).find((l: any) => l.rel === "next")?.href ?? null);
    }
  } catch (e) {
    console.error("blank-status work-order check skipped:", e);
  }
  return open;
}

// The platform's injected SUPABASE_SERVICE_ROLE_KEY is no longer byte-identical
// to the legacy JWT service key the cron job sends from Vault, so a plain string
// compare rejected the scheduled calls (401). Instead: confirm the token claims
// the service_role and prove it by making a call only the service role can make
// (Supabase's auth server verifies the signature, so a forged token fails).
async function isServiceRoleToken(token: string, supabaseUrl: string): Promise<boolean> {
  try {
    const part = token.split(".")[1];
    if (!part) return false;
    const claims = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    if (claims.role !== "service_role") return false;
    const probe = createClient(supabaseUrl, token);
    const { error } = await probe.auth.admin.listUsers({ page: 1, perPage: 1 });
    return !error;
  } catch {
    return false;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    // Require the caller to be a real logged-in Supply Desk user (not just
    // anyone holding the public anon key) — check the bearer token against
    // Auth before doing anything else. Two accepted callers:
    //  - a real logged-in Supply Desk user (the "Sync work orders" button)
    //  - the project's own service role key (the scheduled cron job) — safe
    //    to trust since only this project itself holds that key.
    const authHeader = req.headers.get("Authorization") ?? "";
    const callerToken = authHeader.replace(/^Bearer\s+/i, "");
    const isScheduledCall = callerToken === serviceRoleKey || await isServiceRoleToken(callerToken, supabaseUrl);

    if (!isScheduledCall) {
      const callerClient = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: authHeader } },
      });
      const { data: userData, error: userError } = await callerClient.auth.getUser(callerToken);
      if (userError || !userData?.user) {
        return new Response(JSON.stringify({ ok: false, error: "Not authenticated" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // From here on, use the service role key (server-side only, never sent
    // to the client) to actually read/write app_state.
    const supabase = createClient(supabaseUrl, serviceRoleKey);

    const accessToken = await getDeposcoAccessToken();
    const workOrders = await getOpenWorkOrders(accessToken);

    const woBySku = new Map<string, ItemWorkOrder[]>();
    for (const wo of workOrders) {
      const kitName = wo?.kitHeader?.businessKey?.name;
      const sku = skuFromKitName(kitName);
      if (!sku) continue;
      const key = sku.toLowerCase();
      const list = woBySku.get(key) ?? [];
      list.push(toItemWorkOrder(wo));
      woBySku.set(key, list);
    }

    for (let attempt = 0; attempt < 4; attempt++) {
      const { data: row, error: readError } = await supabase
        .from("app_state")
        .select("data, updated_at")
        .eq("id", 1)
        .single();
      if (readError) throw readError;

      const state = row.data;
      let setCount = 0;
      let clearedCount = 0;
      let pendingResolved = 0;

      for (const item of state.items ?? []) {
        const skuKey = (item.sku ?? "").trim().toLowerCase();
        const matched = woBySku.get(skuKey);
        // Legacy field from before an item could carry more than one open WO — always cleared
        // now that openWorkOrders (plural) is the source of truth.
        if ("openWorkOrder" in item) delete item.openWorkOrder;
        // A work order the user entered in Supply Desk as "requested, not in Deposco yet" is
        // resolved once Deposco shows an open WO that wasn't open when they entered it.
        if (item.pendingWorkOrder) {
          const known = new Set((item.pendingWorkOrder.knownWoNumbers ?? []).map(String));
          if ((matched ?? []).some((w) => !known.has(String(w.number)))) {
            delete item.pendingWorkOrder;
            pendingResolved++;
          }
        }
        if (matched && matched.length) {
          if (JSON.stringify(item.openWorkOrders) !== JSON.stringify(matched)) {
            item.openWorkOrders = matched;
            setCount++;
          }
        } else if ("openWorkOrders" in item) {
          delete item.openWorkOrders;
          clearedCount++;
        }
      }

      const writeTimestamp = new Date().toISOString();
      const { data: savedRows, error: writeError } = await supabase
        .from("app_state")
        .update({ data: state, updated_at: writeTimestamp })
        // Do not let a scheduled work-order refresh overwrite an edit made while it was
        // talking to Deposco. The next hourly run will retry from the newer snapshot.
        .eq("id", 1)
        .eq("updated_at", row.updated_at)
        .select("id");
      if (writeError) throw writeError;
      if (!savedRows || savedRows.length !== 1) {
        // Someone saved while we were working. Re-read the newer data and apply our changes to it again
        // (our changes only set sync-owned fields), instead of giving up for the day.
        if (attempt < 3) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
        return new Response(
          JSON.stringify({ ok: false, conflict: true, error: "Supply Desk changed while the work-order sync was running; no user edits were overwritten. Run the sync again." }),
          { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          ok: true,
          openWorkOrders: workOrders.length,
          activeWorkOrders: workOrders.filter((w) => w.status === "Active").length,
          itemsUpdated: setCount,
          itemsCleared: clearedCount,
          pendingResolved,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    throw new Error("Could not save the work-order sync after several attempts because Supply Desk kept changing.");
  } catch (err) {
    console.error(err);
    return new Response(
      JSON.stringify({ ok: false, error: String((err as Error)?.message ?? err) }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
