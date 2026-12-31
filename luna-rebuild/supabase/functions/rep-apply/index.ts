// rep-apply: public intake for Sales Rep Program applications.
//
// CANDIDATE (rep-program-build). Ship steps: deploy beside the other
// functions, set the REP_PII_KEY secret, and point the public page's
// REP_APPLY_URL at this function.
//
// The browser sends the application JSON (including the tax ID and
// bank numbers) over HTTPS to this function only. The function hands
// the values straight to rep_submit_application, which encrypts them
// with REP_PII_KEY before anything is stored. The key lives in this
// function's environment, never in the page, never in the repo, and
// never in the database. Nothing in this function logs the request
// body. The response carries only the new application id.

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

  const key = Deno.env.get("REP_PII_KEY");
  if (!key) return json({ ok: false, error: "server not configured" }, 500);

  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }

  const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string).trim() : "");
  const full_name = str("full_name");
  const mailing_address = str("mailing_address");
  const email = str("email");
  const phone = str("phone");
  const payout_method = str("payout_method");
  const tax_id = str("tax_id");
  if (!full_name || !mailing_address || !email || !phone || !tax_id) {
    return json({ ok: false, error: "missing required fields" }, 400);
  }
  if (!["ach", "check", "paypal"].includes(payout_method)) {
    return json({ ok: false, error: "invalid payout method" }, 400);
  }

  const sb = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );
  const { data, error } = await sb.rpc("rep_submit_application", {
    p_full_name: full_name,
    p_mailing_address: mailing_address,
    p_email: email,
    p_phone: phone,
    p_payout_method: payout_method,
    p_paypal_email: payout_method === "paypal" ? str("paypal_email") || null : null,
    p_tax_id: tax_id,
    p_bank_routing: payout_method === "ach" ? str("bank_routing") || null : null,
    p_bank_account: payout_method === "ach" ? str("bank_account") || null : null,
    p_is_test: b["is_test"] === true,
    p_key: key,
  });
  if (error) return json({ ok: false, error: error.message }, 400);
  return json({ ok: true, id: data });
});
