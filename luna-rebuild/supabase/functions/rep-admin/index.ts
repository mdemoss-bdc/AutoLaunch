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
// set_contract_confirmation, list_blocked_attempts,
// list_affiliation_approvals, create_affiliation_approval,
// revoke_affiliation_approval, void_contract.
//
// CANDIDATE (wave-books-build): adds the bookkeeping actions
// (books_*), all backed by the rep_books_* database functions in
// 003_rep_books.sql. books_get_month returns one month's figures,
// cost entries, saved statements, Wave summary lines, and contract
// events in a single payload so the Owner tab Books section renders
// from one call. The books tables hold no PII: figures, costs, and
// payment amounts/methods/references only.
//
// CANDIDATE (rep-confirm-build): adds the dealer-confirmation owner
// actions. contract_confirm_link returns one contract's confirmation
// URL for the Owner tab's copy/resend buttons (the token is a
// capability, so it is fetched per contract, never listed).
// set_contract_confirmation is the owner override: the database
// function requires a note and records who, when, and the note on
// the contract row.
//
// CANDIDATE (rep-discard-build): adds end_contract, the owner route
// for the section 5 ended stamp. The database function takes only a
// confirmed contract, validates the reason vocabulary, and records
// the server time, the reason, and the owner on the contract row.
//
// CANDIDATE (rep-promise-build): adds the promise-approval actions
// list_promises and decide_promise (006_rep_promise_approvals.sql).
// The Owner sees the exact submitted words and approves or declines
// them as-is: this function passes only the promise id and the
// decision, never a text, so an approval cannot restate or alter
// the promise. Approval is what writes the words onto the contract
// record (in the database, same transaction, server timestamp).
//
// CANDIDATE (rep-selfdeal-build): adds the self-dealing guard
// actions. create_contract first reads the dealer account's
// verified email from the account record and passes it to the
// database check; when the database refuses a creation or an
// override as self-dealing, this function writes the blocked-
// attempt log row in a follow-up call (the refusal aborts its own
// statement, so a log written inside it would roll back).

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
    case "create_contract": {
      // The dealer account's verified email, from the account
      // record itself, so the database self-dealing check holds
      // the strongest signal even if its own account read is
      // unavailable. A failed lookup just omits the hint.
      let dealerEmail: string | null = null;
      try {
        const { data: du } = await sb.auth.admin.getUserById(String(b["dealer_user_id"] || ""));
        if (du?.user?.email) dealerEmail = du.user.email;
      } catch { /* hint omitted */ }
      const { data, error } = await sb.rpc("rep_create_contract", {
        p_rep_id: b["rep_id"],
        p_dealer_user_id: b["dealer_user_id"],
        p_dealer_name: b["dealer_name"],
        p_dealer_registered_at: b["dealer_registered_at"],
        p_is_test: b["is_test"] === true,
        p_contract_ts: null,
        p_dealer_email: dealerEmail,
      });
      if (error) {
        if (String(error.message || "").includes("cannot be credited on their own account")) {
          try {
            await sb.rpc("rep_log_blocked_attempt", {
              p_rep_id: b["rep_id"],
              p_dealer_user_id: b["dealer_user_id"],
              p_dealer_email: dealerEmail,
              p_dealer_name: b["dealer_name"],
              p_match_reason: "dealer_email_matches_rep",
              p_path: "owner_form",
              p_contract_id: null,
              p_is_test: b["is_test"] === true,
            });
          } catch { /* the refusal itself already stands */ }
        }
        return json({ ok: false, error: error.message }, 400);
      }
      return json({ ok: true, data });
    }
    case "contract_confirm_link":
      return call("rep_owner_contract_confirm_token", {
        p_contract_id: b["id"],
      });
    case "set_contract_confirmation": {
      const { data, error } = await sb.rpc("rep_owner_set_confirmation", {
        p_contract_id: b["id"],
        p_decision: b["decision"],
        p_note: b["note"],
        p_owner_id: userData.user.id,
      });
      if (error) {
        if (String(error.message || "").includes("cannot be confirmed: the dealership account belongs")) {
          try {
            await sb.rpc("rep_log_blocked_attempt_for_contract", {
              p_contract_id: b["id"],
              p_path: "owner_override",
            });
          } catch { /* the refusal itself already stands */ }
        }
        return json({ ok: false, error: error.message }, 400);
      }
      return json({ ok: true, data });
    }
    case "list_blocked_attempts":
      return call("rep_owner_list_blocked_attempts", {});
    case "list_affiliation_approvals":
      return call("rep_owner_list_affiliation_approvals", {});
    case "create_affiliation_approval":
      return call("rep_owner_create_affiliation_approval", {
        p_rep_id: b["rep_id"],
        p_dealer_user_id: b["dealer_user_id"] || null,
        p_dealer_email: b["dealer_email"] || null,
        p_note: b["note"],
        p_owner_id: userData.user.id,
        p_is_test: b["is_test"] === true,
      });
    case "revoke_affiliation_approval":
      return call("rep_owner_revoke_affiliation_approval", {
        p_id: b["id"],
        p_owner_id: userData.user.id,
      });
    case "void_contract":
      return call("rep_owner_void_contract", {
        p_contract_id: b["id"],
        p_note: b["note"],
        p_owner_id: userData.user.id,
      });
    case "books_get_month": {
      const period = String(b["period"] || "");
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
        return json({ ok: false, error: "a month (YYYY-MM) is required" }, 400);
      }
      const parts: Record<string, unknown> = {};
      const grab = async (key: string, fn: string, args: Record<string, unknown>) => {
        const { data, error } = await sb.rpc(fn, args);
        if (error) return error.message;
        parts[key] = data;
        return null;
      };
      const failed =
        (await grab("figures", "rep_books_get_figures", { p_period: period })) ||
        (await grab("costs", "rep_books_list_costs", { p_period: period })) ||
        (await grab("statements", "rep_books_list_statements", { p_period: period })) ||
        (await grab("lines", "rep_books_month_lines", { p_period: period })) ||
        (await grab("events", "rep_books_contract_events", { p_period: period }));
      if (failed) return json({ ok: false, error: failed }, 400);
      return json({ ok: true, data: parts });
    }
    case "books_set_figures":
      return call("rep_books_set_figures", {
        p_period: b["period"],
        p_income_post: b["income_post"],
        p_income_automate: b["income_automate"],
        p_income_group: b["income_group"],
        p_stripe_fees: b["stripe_fees"],
        p_refunds_chargebacks: b["refunds_chargebacks"],
        p_paying_accounts: b["paying_accounts"],
      });
    case "books_add_cost":
      return call("rep_books_add_cost", {
        p_period: b["period"],
        p_category: b["category"],
        p_amount: b["amount"],
        p_entry_date: b["entry_date"] || null,
        p_note: b["note"] || null,
        p_is_test: b["is_test"] === true,
      });
    case "books_delete_cost":
      return call("rep_books_delete_cost", { p_id: b["id"] });
    case "books_save_statement":
      return call("rep_books_save_statement", {
        p_rep_id: b["rep_id"],
        p_period: b["period"],
        p_rep_gross: b["rep_gross"],
      });
    case "books_record_payment":
      return call("rep_books_record_payment", {
        p_statement_id: b["statement_id"],
        p_amount: b["amount"],
        p_paid_on: b["paid_on"] || null,
        p_method: b["method"],
        p_reference: b["reference"] || null,
      });
    case "books_list_payments":
      return call("rep_books_list_payments", { p_statement_id: b["statement_id"] });
    case "books_delete_payment":
      return call("rep_books_delete_payment", { p_id: b["id"] });
    case "books_rep_ytd":
      return call("rep_books_rep_ytd", { p_year: b["year"] });
    case "list_promises":
      return call("rep_owner_list_promises", {});
    case "decide_promise":
      return call("rep_owner_decide_promise", {
        p_id: b["id"],
        p_decision: b["decision"],
        p_owner_id: userData.user.id,
      });
    case "end_contract":
      return call("rep_owner_end_contract", {
        p_contract_id: b["id"],
        p_reason: b["reason"],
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
