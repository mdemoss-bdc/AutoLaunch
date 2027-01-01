// rep-promise: rep-side submission of a requested side promise
// (agreement section 2), for the promise-approval flow in
// 006_rep_promise_approvals.sql.
//
// CANDIDATE (rep-promise-build). Ship steps: deploy beside the
// other functions. No new secrets: it uses the same SUPABASE_URL /
// SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY every rep function
// already gets.
//
// REP IDENTITY, stated plainly: reps have no login in this system.
// There is no auth.users row for a rep and no rep password anywhere.
// The rep's only credential is their personal signup_token, the
// capability already printed in their signup link (the link that
// creates contracts naming them). This function therefore takes
// { signup_token, contract_id, promise_text }: the database
// resolves the rep from the token and refuses any contract that is
// not that rep's own. Possession of the token is the identity
// check, at exactly the same strength as the existing signup link.
// The response carries only the new request's id, status, and
// server submission time — never another rep's data.
//
// Approval is NOT here: the Owner decides in the Owner tab through
// rep-admin (list_promises / decide_promise), which is owner-JWT
// gated. The database decide function takes no text, so the words
// approved are the words submitted, byte for byte.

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

  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }
  const signupToken = typeof b["signup_token"] === "string" ? b["signup_token"].trim() : "";
  const contractId = typeof b["contract_id"] === "string" ? b["contract_id"].trim() : "";
  const promiseText = typeof b["promise_text"] === "string" ? b["promise_text"] : "";
  if (!signupToken) return json({ ok: false, error: "your signup link token is required" }, 400);
  if (!contractId) return json({ ok: false, error: "a contract is required" }, 400);
  if (!promiseText.trim()) return json({ ok: false, error: "a promise text is required" }, 400);

  const sb = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );
  const { data, error } = await sb.rpc("rep_submit_promise", {
    p_signup_token: signupToken,
    p_contract_id: contractId,
    p_promise_text: promiseText,
  });
  if (error) return json({ ok: false, error: error.message }, 400);
  const row = Array.isArray(data) && data.length ? data[0] : {};
  return json({
    ok: true,
    id: row.id || null,
    status: row.status || "pending",
    submitted_at: row.submitted_at || null,
  });
});
