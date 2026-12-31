// rep-register: signup-completion wiring for the Sales Rep Program.
//
// CANDIDATE (rep-confirm-build). Ship steps: deploy beside the other
// functions. Optional: set RESEND_API_KEY (and REP_CONFIRM_FROM) to
// email the dealer their confirmation link; without the key the
// function returns the link in its response and the Owner tab can
// also produce it, so nothing depends on email being configured.
//
// Called by the app on a dealership's first signed-in load when a
// rep signup token was carried through registration (the ?rep= link
// and the in-app stash). The caller is the dealer themselves, signed
// in: the dealer id comes from their JWT, never from the body. The
// registration timestamp is derived HERE from the account's own
// auth.users creation time (service-role admin read), never from
// the client. The database wrapper (rep_register_contract) resolves
// the rep from the token and returns an outcome; attribution
// problems (bad token, inactive rep, another rep's contract already
// pending, outside the credit window) come back as outcomes with a
// 200, so a rep problem can never break a dealer's registration.
//
// Email note: production mail today is GoTrue custom SMTP (the
// Resend relay) used only for auth messages; no function-usable
// Resend API key exists yet, which is why the send below is gated on
// the secret being set at ship time rather than assumed.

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

const CONFIRM_PAGE = "https://autolaunch.org/rep-confirm.html";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  const authHeader = req.headers.get("Authorization") || "";
  const userClient = createClient(url, anon, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) return json({ ok: false, error: "not signed in" }, 401);
  const user = userData.user;

  let b: Record<string, unknown>;
  try {
    b = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }
  const signupToken = typeof b["signup_token"] === "string" ? b["signup_token"].trim() : "";
  if (!signupToken) return json({ ok: true, outcome: "no_token" });

  const sb = createClient(url, service);

  // Registration timestamp from the account itself. If the admin
  // read fails, fall back to the JWT user's created_at, which comes
  // from the same auth record; never to a client-supplied value.
  let registeredAt = user.created_at;
  try {
    const { data: adminUser } = await sb.auth.admin.getUserById(user.id);
    if (adminUser?.user?.created_at) registeredAt = adminUser.user.created_at;
  } catch {
    // keep the JWT value
  }

  // Dealership name: prefer what the dealer typed at registration
  // (passed from their own stash), then their dealership record.
  let dealerName = typeof b["dealer_name"] === "string" ? b["dealer_name"].trim() : "";
  if (!dealerName) {
    try {
      const { data: mem } = await sb
        .from("dealership_account_members")
        .select("dealership_id")
        .eq("user_id", user.id)
        .limit(1);
      const did = mem && mem[0] ? mem[0].dealership_id : null;
      if (did) {
        const { data: drow } = await sb
          .from("dealership_accounts")
          .select("name")
          .eq("id", did)
          .limit(1);
        if (drow && drow[0] && drow[0].name) dealerName = String(drow[0].name);
      }
    } catch {
      // fall through to the email fallback below
    }
  }
  if (!dealerName) dealerName = user.email || "Dealership";

  // The signed-in dealer's own verified email goes to the
  // database wrapper for its self-dealing check: a rep who
  // registers an account he controls and contracts it to himself
  // gets the outcome "self_dealing_blocked", no contract, and no
  // confirmation link, and the attempt is logged for the owner.
  const { data, error } = await sb.rpc("rep_register_contract", {
    p_dealer_user_id: user.id,
    p_signup_token: signupToken,
    p_dealer_name: dealerName,
    p_dealer_registered_at: registeredAt,
    p_dealer_confirmed: b["dealer_confirmed"] === true,
    p_is_test: false,
    p_dealer_email: user.email || null,
  });
  if (error) return json({ ok: false, outcome: "error", error: error.message }, 200);

  const row = Array.isArray(data) && data.length ? data[0] : {};
  const outcome = String(row.outcome || "error");
  const confirmUrl = outcome === "created" && row.confirm_token
    ? CONFIRM_PAGE + "?t=" + row.confirm_token
    : null;

  // Optional confirmation email. Only when a contract is waiting and
  // the ship-time secret exists; any failure here is swallowed so
  // the registration flow never depends on it.
  if (confirmUrl && user.email) {
    const resendKey = Deno.env.get("RESEND_API_KEY");
    if (resendKey) {
      try {
        await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            "Authorization": "Bearer " + resendKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: Deno.env.get("REP_CONFIRM_FROM") || "AutoLaunch <noreply@autolaunch.org>",
            to: [user.email],
            subject: "Confirm your AutoLaunch sales rep",
            text: "Your AutoLaunch account was registered through a sales rep's link, " +
              "and a contract naming that rep is waiting for your confirmation. " +
              "AutoLaunch credits a rep only when the dealership confirms them. " +
              "Confirm or decline here: " + confirmUrl + " " +
              "The request expires in 7 days. Confirming never changes your price.",
          }),
        });
      } catch {
        // link is still returned below and lives in the Owner tab
      }
    }
  }

  return json({
    ok: true,
    outcome,
    confirm_url: confirmUrl,
    confirm_expires_at: row.confirm_expires_at || null,
  });
});
