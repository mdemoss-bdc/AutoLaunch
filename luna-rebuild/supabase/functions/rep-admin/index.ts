// rep-admin: owner-only operations for the Sales Rep Program.
//
// CANDIDATE (rep-program-build). Ship steps: deploy beside the other
// functions and set REP_PII_KEY and OWNER_USER_ID secrets.
//
// Mirrors the owner-grant pattern: the caller's JWT is verified, the
// caller must be the owner, and only then does the function act with
// the service role key. Every list it returns is masked by the
// database functions themselves (last 4 only). The single "reveal"
// action returns full tax and bank values for issuing a payment or
// preparing a 1099; it is owner only, needs the key, and the Owner
// tab does not call it during normal review.
//
// Actions: list_applications, list_reps, list_contracts,
// set_application_status, create_contract, delete_test_record,
// payout_calc, reveal, contract_confirm_link,
// set_contract_confirmation.
//
// CANDIDATE (rep-confirm-build): adds the dealer-confirmation owner
// actions. contract_confirm_link returns one contract's confirmation
// URL for the Owner tab's copy/resend buttons (the token is a
// capability, so it is fetched per contract, never listed).
// set_contract_confirmation is the owner override: the database
// function requires a note and records who, when, and the note on
// the contract row.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const ownerId = Deno.env.get("OWNER_USER_ID");
  const piiKey = Deno.env.get("REP_PII_KEY");
  if (!ownerId) return json({ ok: false, error: "server not configured" }, 500);

  const authHeader = req.headers.get("Authorization") || "";
  const userClient = createClient(url, anon, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) return json({ ok: false, error: "not signed in" }, 401);
  if (userData.user.id !== ownerId) return json({ ok: false, error: "owner only" }, 403);

  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }
  const action = String(b["action"] || "");
  const sb = createClient(url, service);

  const call = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await sb.rpc(fn, args);
    if (error) return json({ ok: false, error: error.message }, 400);
    return json({ ok: true, data });
  };

  switch (action) {
    case "list_applications":
      return call("rep_owner_list_applications", {});
    case "list_reps":
      return call("rep_owner_list_reps", {});
    case "list_contracts":
      return call("rep_owner_list_contracts", {});
    case "set_application_status":
      return call("rep_owner_set_application_status", {
        p_id: b["id"], p_status: b["status"],
      });
    case "create_contract":
      return call("rep_create_contract", {
        p_rep_id: b["rep_id"],
        p_dealer_user_id: b["dealer_user_id"],
        p_dealer_name: b["dealer_name"],
        p_dealer_registered_at: b["dealer_registered_at"],
        p_is_test: b["is_test"] === true,
        p_contract_ts: null,
      });
    case "contract_confirm_link":
      return call("rep_owner_contract_confirm_token", {
        p_contract_id: b["id"],
      });
    case "set_contract_confirmation":
      return call("rep_owner_set_confirmation", {
        p_contract_id: b["id"],
        p_decision: b["decision"],
        p_note: b["note"],
        p_owner_id: userData.user.id,
      });
    case "delete_test_record":
      return call("rep_delete_test_record", { p_kind: b["kind"], p_id: b["id"] });
    case "payout_calc":
      return call("rep_payout_calc", {
        p_rep_gross: b["rep_gross"],
        p_total_gross: b["total_gross"],
        p_total_costs: b["total_costs"],
        p_paying_accounts: b["paying_accounts"],
        p_rate: b["rate"],
      });
    case "reveal": {
      if (!piiKey) return json({ ok: false, error: "server not configured" }, 500);
      return call("rep_owner_reveal_application", { p_id: b["id"], p_key: piiKey });
    }
    default:
      return json({ ok: false, error: "unknown action" }, 400);
  }
});
