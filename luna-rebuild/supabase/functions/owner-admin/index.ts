// =====================================================================
// owner-admin — Matthew's destructive owner tools (2026-12-08).
//
// Two actions, both reachable only from Settings -> Owner tab and
// both gated TWICE: the caller's JWT must belong to the platform
// owner AND the request must carry a fresh authenticator (TOTP)
// code, verified server-side through the SAME owner_totp machinery
// the Owner tab unlock uses (public.owner_totp_verify — plus/minus
// one window, replay guard via last_counter, 5 wrong codes = a
// 5-minute lockout). No code, no action; a code is consumed by the
// verify, so every destructive request needs its own fresh code.
//
// Who is "the owner" is grounded in the owner_totp setup itself:
// public.owner_totp holds exactly one enrolled row, and its user_id
// is the owner. A caller whose id is not that row's user_id is
// refused before anything else happens.
//
// Actions:
//   reset_password {target_user_id, new_password, totp_code}
//     Sets the target's password via the GoTrue Admin API. The new
//     password travels only inside this HTTPS request and the
//     Admin API call — it is never logged, never stored, and never
//     echoed back. Owner accounts (below) refuse, as does a target
//     that does not exist.
//   delete_user {target_user_id, totp_code}
//     Permanently deletes the account AND all of its data: every
//     user-keyed public table (enumerated below from the live
//     schema — including the tables with NO cascade from
//     auth.users, e.g. suggestions whose FK is NO ACTION and would
//     otherwise block the auth delete), the user's storage objects
//     (every bucket, under the "<user_id>/" prefix plus the paths
//     recorded on their video rows), and finally the auth user
//     itself via the GoTrue Admin API. Returns a per-table count
//     summary of what was wiped. Refusals: the owner's own
//     account, any owner account, a nonexistent target, and a
//     target who created a team dealership that still has other
//     members (deleting them would take the team down with them).
//
// verify_jwt=false at the platform level; the caller's JWT is
// verified manually (same pattern as owner-grant / trial-start).
// The service role key never leaves this function.
// =====================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "apikey, authorization, content-type, x-client-info, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Owner accounts can never be admin TARGETS (the same two ids the
// app and owner-grant hardcode: they already hold full access, and
// the platform owner must never be deletable from this screen).
const OWNER_USER_IDS = [
  "40a95557-504a-460f-a891-462bb2b4f25c", // Matthew
  "9cdba37e-ac31-464d-92b9-0745772fbf00", // Jourdan
];

// Every public table keyed directly by the account's user id
// (enumerated from information_schema on the production schema,
// 2026-12-08). Each is swept with an exact count so the summary
// shows what was wiped. Tables whose FK to auth.users is CASCADE
// would go with the auth delete anyway; the NO ACTION / no-FK
// tables (suggestions, helper_trace, trial_* claims, run logs…)
// only go because they are swept here, BEFORE the auth delete.
const USER_ID_TABLES = [
  "auto_posting_queue",
  "closer_corrections",
  "closer_messages",
  "closer_profiles",
  "customer_wishlist",
  "customer_wishlists",
  "facebook_ad_feed",
  "helper_trace",
  "instagram_connections",
  "instagram_messages",
  "inventory_facebook_sync",
  "luca_reminders",
  "luna_reminders",
  "luna_repairs",
  "poster_jobs",
  "prospect_tombstones",
  "prospects",
  "public_stats_sold_counted",
  "reconciliation_items",
  "reconciliation_runs",
  "scrape_jobs",
  "scraped_inventory",
  "scraped_inventory_bak_20261124",
  "scraper_playbooks",
  "scraper_run_log",
  "scraper_uncertain",
  "suggestions",
  "support_messages",
  "support_tickets",
  "sync_summaries",
  "terms_acceptances",
  "tiktok_connections",
  "trade_appraisals",
  "trial_dealer_claims",
  "trial_email_claims",
  "trial_ext_claims",
  "trial_ip_claims",
  "trial_queue_tombstones",
  "trial_usage",
  "trial_usage_events",
  "user_intro_videos",
  "user_settings",
  "user_vehicle_videos",
  "vin_reels",
];

// Storage buckets swept for objects under the "<user_id>/" prefix.
const STORAGE_BUCKETS = [
  "branding",
  "feature-videos",
  "intro-videos",
  "inventory-videos",
  "trade-photos",
  "user-videos",
  "vehicle-photos",
  "vin-reels",
];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

function refuse(error: string, message: string, extra: Record<string, unknown> = {}) {
  return json({ ok: false, error, message, ...extra });
}

function serviceClient() {
  return createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  );
}

// Verify the caller's JWT against the Auth API; returns the full
// user object or null (same helper as owner-grant).
async function verifyUser(req: Request): Promise<any | null> {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anon = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!supabaseUrl || !anon || !token) return null;
  try {
    const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { "apikey": anon, "Authorization": `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const user = await res.json();
    return typeof user?.id === "string" ? user : null;
  } catch {
    return null;
  }
}

// The owner, per the owner_totp setup: the user_id of the single
// enrolled row in public.owner_totp. Null when nobody is enrolled
// (fail closed).
async function enrolledOwnerId(svc: any): Promise<string | null> {
  const { data, error } = await svc
    .from("owner_totp")
    .select("user_id")
    .not("enrolled_at", "is", null)
    .limit(2);
  if (error || !data || data.length !== 1) return null;
  return data[0].user_id as string;
}

// Verify a fresh TOTP code through the platform's own machinery:
// owner_totp_verify runs SECURITY DEFINER keyed on auth.uid(), so
// it is called on a client carrying the CALLER's JWT — the replay
// guard and lockout on the owner's row apply exactly as they do
// to the Owner tab unlock. Returns {ok} or {ok:false, message}.
async function verifyTotp(req: Request, code: string): Promise<{ ok: boolean; message?: string }> {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anon = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const auth = req.headers.get("Authorization") ?? "";
  const userClient = createClient(supabaseUrl, anon, {
    global: { headers: { Authorization: auth } },
    auth: { persistSession: false },
  });
  const { data, error } = await userClient.rpc("owner_totp_verify", { p_code: code });
  if (error) return { ok: false, message: "The authenticator check didn't go through — try again." };
  if (data && data.ok === true) return { ok: true };
  return { ok: false, message: (data && data.message) || "That code did not match." };
}

// Audit trail for these tools (public.owner_actions, the same log
// owner-grant writes). Written AFTER a delete sweep on purpose:
// the sweep removes rows keyed to the target, and this record of
// the deletion itself must survive it. Never blocks the action.
async function auditOwnerAction(
  svc: any,
  actorId: string,
  action: string,
  targetId: string | null,
  targetEmail: string | null,
  detail: any,
) {
  try {
    await svc.from("owner_actions").insert({
      actor_user_id: actorId,
      action,
      target_user_id: targetId,
      target_email: targetEmail,
      detail: detail || {},
    });
  } catch (e) {
    console.error("owner_actions audit failed:", e);
  }
}

// Delete one table's rows for the user, returning the exact count.
// A table that errors (renamed away, etc.) reports -1 rather than
// aborting the whole wipe — the auth delete at the end is the
// point of no return, and its own failure surfaces separately.
async function sweepTable(svc: any, table: string, column: string, uid: string): Promise<number> {
  const { count, error } = await svc
    .from(table)
    .delete({ count: "exact" })
    .eq(column, uid);
  if (error) {
    console.error("sweep failed:", table, error.message);
    return -1;
  }
  return count ?? 0;
}

// Recursively list every storage object under a prefix (the list
// API is one level deep; folders come back with id === null).
async function listStorageDeep(svc: any, bucket: string, prefix: string): Promise<string[]> {
  const out: string[] = [];
  const queue: string[] = [prefix];
  while (queue.length) {
    const path = queue.pop() as string;
    const { data, error } = await svc.storage.from(bucket).list(path, { limit: 1000 });
    if (error || !data) continue;
    for (const entry of data) {
      const full = path ? path + "/" + entry.name : entry.name;
      if (entry.id === null || entry.id === undefined) queue.push(full);
      else out.push(full);
    }
  }
  return out;
}

// Remove the user's storage objects: everything under the
// "<user_id>/" prefix in every bucket, plus the explicit paths
// recorded on their video rows (in case a path ever lives outside
// the prefix). Returns the number of objects removed.
async function sweepStorage(svc: any, uid: string, extraPaths: Map<string, string[]>): Promise<number> {
  let removed = 0;
  for (const bucket of STORAGE_BUCKETS) {
    const paths = new Set<string>(await listStorageDeep(svc, bucket, uid));
    for (const p of extraPaths.get(bucket) ?? []) {
      if (p) paths.add(p);
    }
    const list = [...paths];
    for (let i = 0; i < list.length; i += 100) {
      const chunk = list.slice(i, i + 100);
      const { data, error } = await svc.storage.from(bucket).remove(chunk);
      if (!error && Array.isArray(data)) removed += data.length;
    }
  }
  return removed;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);

  const user = await verifyUser(req);
  if (!user) return json({ ok: false, error: "unauthorized" }, 401);
  const callerId = user.id as string;

  const svc = serviceClient();

  // THE WALL: the caller must be the enrolled owner in
  // public.owner_totp — the same identity the authenticator lock
  // protects. Fail closed when the enrollment row is missing.
  const ownerId = await enrolledOwnerId(svc);
  if (!ownerId || callerId !== ownerId) {
    return json({ ok: false, error: "forbidden" }, 403);
  }

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const action = body && typeof body.action === "string" ? body.action : "";
  if (action !== "reset_password" && action !== "delete_user") {
    return json({ ok: false, error: "unknown_action" }, 400);
  }

  // ---- Target guards run BEFORE the TOTP check, so a refused
  // request never burns the owner's one-time code.
  const targetId = typeof body.target_user_id === "string" ? body.target_user_id.trim() : "";
  if (!targetId) return refuse("invalid_target", "Missing the account to act on.");
  if (OWNER_USER_IDS.indexOf(targetId) !== -1 || targetId === callerId) {
    return refuse("owner_account", "Owner accounts can't be deleted or reset from here.");
  }
  let target: any = null;
  try {
    const { data } = await svc.auth.admin.getUserById(targetId);
    target = data?.user ?? null;
  } catch {
    target = null;
  }
  if (!target) {
    return refuse("user_not_found", "No AutoLaunch account has that user ID.");
  }
  const targetEmail = target.email ?? null;

  if (action === "reset_password") {
    const pw = typeof body.new_password === "string" ? body.new_password : "";
    if (pw.length < 8) {
      return refuse("weak_password", "The new password needs at least 8 characters.");
    }
  }

  // Team-dealership guard (delete only): a target who created a
  // dealership account that still has OTHER members keeps the team
  // — refuse rather than take the team down with them.
  let ownedDealershipIds: string[] = [];
  if (action === "delete_user") {
    const { data: shops } = await svc
      .from("dealership_accounts")
      .select("id")
      .eq("created_by", targetId);
    ownedDealershipIds = (shops || []).map((s: any) => s.id);
    for (const shopId of ownedDealershipIds) {
      const { data: members } = await svc
        .from("dealership_account_members")
        .select("user_id")
        .eq("dealership_id", shopId);
      const others = (members || []).filter((m: any) => m.user_id !== targetId);
      if (others.length) {
        return refuse(
          "dealership_has_members",
          "That account runs a team dealership with other members on it — move or remove the team first, then delete.",
        );
      }
    }
  }

  // ---- TOTP gate: a fresh code rides with every destructive
  // request and is consumed by the verify (replay guard), so the
  // code that unlocked the tab can never be reused here.
  const code = typeof body.totp_code === "string" ? body.totp_code.replace(/\D/g, "") : "";
  if (code.length !== 6) {
    return refuse("totp_required", "Enter the 6-digit code from your authenticator app.");
  }
  const totp = await verifyTotp(req, code);
  if (!totp.ok) {
    return refuse("totp_failed", totp.message || "That code did not match.");
  }

  // ------------------------------------------------------ reset_password
  if (action === "reset_password") {
    const { error } = await svc.auth.admin.updateUserById(targetId, {
      password: body.new_password as string,
    });
    if (error) {
      return refuse("reset_failed", "The password didn't change — try again.");
    }
    await auditOwnerAction(svc, callerId, "reset_password", targetId, targetEmail, {});
    return json({ ok: true, target_email: targetEmail });
  }

  // ---------------------------------------------------------- delete_user
  // Explicit video-row storage paths first (read before the rows go).
  const extraPaths = new Map<string, string[]>();
  {
    const { data: vids } = await svc
      .from("user_vehicle_videos")
      .select("raw_path, storage_path")
      .eq("user_id", targetId);
    const paths: string[] = [];
    for (const v of vids || []) {
      if (v.raw_path) paths.push(v.raw_path);
      if (v.storage_path) paths.push(v.storage_path);
    }
    if (paths.length) extraPaths.set("user-videos", paths);
    const { data: intros } = await svc
      .from("user_intro_videos")
      .select("storage_path")
      .eq("user_id", targetId);
    const ipaths: string[] = [];
    for (const v of intros || []) {
      if (v.storage_path) ipaths.push(v.storage_path);
    }
    if (ipaths.length) extraPaths.set("intro-videos", ipaths);
  }
  const storageRemoved = await sweepStorage(svc, targetId, extraPaths);

  // Table sweep: user-keyed tables, then the id-keyed profile row,
  // then the dual-keyed referral/audit references, then any team
  // dealership the target solely ran (members first).
  const counts: Record<string, number> = {};
  for (const table of USER_ID_TABLES) {
    counts[table] = await sweepTable(svc, table, "user_id", targetId);
  }
  counts["profiles"] = await sweepTable(svc, "profiles", "id", targetId);
  counts["dealership_account_members"] = await sweepTable(
    svc, "dealership_account_members", "user_id", targetId,
  );
  counts["referrals"] = await sweepTable(svc, "referrals", "referrer_user_id", targetId);
  counts["referrals"] += await sweepTable(svc, "referrals", "referee_user_id", targetId);
  counts["referral_invoices"] = await sweepTable(svc, "referral_invoices", "referee_user_id", targetId);
  counts["owner_grants"] = await sweepTable(svc, "owner_grants", "target_user_id", targetId);
  counts["owner_actions"] = await sweepTable(svc, "owner_actions", "target_user_id", targetId);
  if (ownedDealershipIds.length) {
    let memberRows = 0;
    let shopRows = 0;
    for (const shopId of ownedDealershipIds) {
      memberRows += await sweepTable(svc, "dealership_account_members", "dealership_id", shopId);
      shopRows += await sweepTable(svc, "dealership_accounts", "id", shopId);
    }
    counts["dealership_account_members"] += memberRows;
    counts["dealership_accounts"] = shopRows;
  }
  counts["storage_objects"] = storageRemoved;

  // Finally the auth user itself. The explicit sweep already
  // cleared the NO ACTION blockers (suggestions); the CASCADE
  // tables were swept above as well, so this delete has a clear
  // run. If it still fails, the data is gone but the login
  // remains — say so plainly rather than claim a clean wipe.
  const { error: delErr } = await svc.auth.admin.deleteUser(targetId);
  if (delErr) {
    await auditOwnerAction(svc, callerId, "delete_user_partial", targetId, targetEmail, { counts });
    return refuse(
      "auth_delete_failed",
      "Their data was deleted, but the login itself didn't delete — tell Luna and she can finish it.",
      { counts },
    );
  }
  await auditOwnerAction(svc, callerId, "delete_user", targetId, targetEmail, { counts });
  return json({ ok: true, target_email: targetEmail, counts });
});
