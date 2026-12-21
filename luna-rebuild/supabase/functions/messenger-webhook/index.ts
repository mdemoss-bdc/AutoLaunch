// =====================================================================
// AutoLaunch — messenger-webhook (rebuild scope) [MSGR-INTAKE]
// Step zero of the Messenger integration: INTAKE ONLY. This receiver
// stores inbound Facebook Page messages so they can later feed the
// existing Luca thread model (closer_messages). It never sends
// anything, never replies, and does not touch the app's Messenger
// capture flag (default OFF — paste-in stays the live flow until a
// later, separately approved step wires this intake into the UI).
//
//   GET  — Meta's verification handshake: echo hub.challenge when
//          hub.mode=subscribe and hub.verify_token matches the
//          MESSENGER_VERIFY_TOKEN secret (never printed anywhere).
//   POST — messaging events for Pages (object == "page"). Each
//          message event is stored in messenger_messages,
//          idempotently (mid is unique — Meta's retries and duplicate
//          deliveries land once). The owning AutoLaunch account is
//          resolved through messenger_connections when a connection
//          exists for the Page; events for Pages with no connection
//          yet are still stored, unattributed (user_id null), so
//          step zero can prove delivery end to end before any Page
//          is connected. (Deliberate divergence from the sibling
//          instagram-webhook, which drops unknown accounts: its
//          table requires an owner; this intake table does not.)
//
// Signature: Meta signs POSTs with X-Hub-Signature-256 (HMAC of the
// raw body under the app secret). When the header is present it is
// verified against META_APP_SECRET and a mismatch is refused. The
// receiver answers 200 for every well-formed delivery — including
// event kinds it doesn't store (read/delivery receipts, postbacks)
// — because a non-200 makes Meta retry deliveries this receiver has
// already handled.
//
// Echoes (message.is_echo — messages the Page itself sent from any
// surface) are stored flagged is_echo with direction "out", never
// as buyer messages, so a later thread view can show the full
// conversation. Tokens never appear here at all: the receiver
// needs none.
// =====================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "apikey, authorization, content-type, x-hub-signature-256",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function serviceClient() {
  return createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } },
  );
}

type Db = ReturnType<typeof serviceClient>;

async function signatureOk(rawBody: string, header: string | null): Promise<boolean> {
  if (!header) return true; // unsigned delivery — Meta always signs; nothing to check against
  const secret = Deno.env.get("META_APP_SECRET") ?? "";
  if (!secret) {
    console.error("messenger-webhook: signature header present but META_APP_SECRET is not set — cannot verify");
    return false;
  }
  const expected = header.replace(/^sha256=/, "").trim().toLowerCase();
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const actual = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

interface StoreResult {
  stored: number;
  skipped: number;
}

async function storeEvent(db: Db, entry: Record<string, unknown>): Promise<StoreResult> {
  const out: StoreResult = { stored: 0, skipped: 0 };
  const pageId = String(entry.id ?? "");
  if (!pageId) return out;
  // Resolve the owning AutoLaunch account once per entry. No
  // connection yet is fine at step zero: the row lands unattributed.
  const { data: conn } = await db
    .from("messenger_connections")
    .select("user_id")
    .eq("page_id", pageId)
    .maybeSingle();
  const ownerId = conn?.user_id ?? null;
  const messaging = Array.isArray(entry.messaging) ? entry.messaging : [];
  for (const rawEv of messaging) {
    const ev = rawEv as Record<string, unknown>;
    const sender = (ev.sender ?? {}) as Record<string, unknown>;
    const recipient = (ev.recipient ?? {}) as Record<string, unknown>;
    const message = (ev.message ?? null) as Record<string, unknown> | null;
    if (!message || typeof message.mid !== "string") {
      out.skipped++; // read/delivery/postback/reaction events — not stored
      continue;
    }
    const isEcho = message.is_echo === true;
    const senderId = String(sender.id ?? "");
    const recipientId = String(recipient.id ?? "");
    // The buyer-side participant is always the non-Page party.
    const participantPsid = isEcho ? recipientId : senderId;
    if (!senderId || !participantPsid) {
      out.skipped++;
      continue;
    }
    const ts = typeof ev.timestamp === "number" ? ev.timestamp : Date.now();
    const row = {
      user_id: ownerId,
      page_id: pageId,
      sender_id: senderId,
      recipient_id: recipientId || null,
      participant_psid: participantPsid,
      direction: isEcho ? "out" : "in",
      is_echo: isEcho,
      text: typeof message.text === "string" ? message.text : null,
      mid: message.mid,
      status: isEcho ? "sent" : "received",
      event_timestamp: new Date(ts).toISOString(),
      raw: ev,
      created_at: new Date(ts).toISOString(),
    };
    const { error } = await db
      .from("messenger_messages")
      .upsert(row, { onConflict: "mid", ignoreDuplicates: true });
    if (error) {
      console.error("messenger-webhook: message store failed: " + error.message);
      out.skipped++;
    } else {
      out.stored++;
    }
  }
  return out;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const url = new URL(req.url);

  if (req.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    const expected = Deno.env.get("MESSENGER_VERIFY_TOKEN") ?? "";
    if (mode === "subscribe" && expected && token === expected && challenge) {
      return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
    }
    return new Response("forbidden", { status: 403, headers: { "Content-Type": "text/plain" } });
  }

  if (req.method === "POST") {
    const raw = await req.text();
    const sigOk = await signatureOk(raw, req.headers.get("x-hub-signature-256"));
    if (!sigOk) return new Response("invalid signature", { status: 401 });
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw);
    } catch {
      return new Response("bad json", { status: 400 });
    }
    if (payload.object !== "page") {
      // Not a Page delivery (e.g. an Instagram object posted to the
      // wrong callback) — acknowledge so Meta does not retry it here.
      return new Response("EVENT_RECEIVED", { status: 200, headers: { "Content-Type": "text/plain" } });
    }
    const db = serviceClient();
    const entries = Array.isArray(payload.entry) ? payload.entry : [];
    for (const entry of entries) {
      try {
        await storeEvent(db, entry as Record<string, unknown>);
      } catch (e) {
        console.error("messenger-webhook: entry processing failed: " + e);
      }
    }
    return new Response("EVENT_RECEIVED", { status: 200, headers: { "Content-Type": "text/plain" } });
  }

  return new Response("method not allowed", { status: 405 });
});
