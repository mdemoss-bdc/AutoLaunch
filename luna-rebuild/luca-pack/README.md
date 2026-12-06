# Luca Knowledge Pack — how it integrates

## What this is
Curated drafting knowledge for Luca (the in-app drafting assistant): original
Marketplace-chat word tracks organized by play, plus the store-policy facts
Luca may always state. Built 2026-12-06 from the graded research notes at
`~/workspace/goals/autolaunch-rebuild/files/luca-knowledge-pack-notes-2026-12-06.md`.

## Files
- `runtime-instructions.txt` — the canonical pack text. This exact text is
  what Luca drafts from.
- `plays.md` — the extended human reference (full plays, the follow-up
  cadence, Matt's word tracks verbatim, the audit trail). If the two ever
  disagree, the runtime text is what Luca follows.

## Integration mechanism (least invasive, by design)
No app change. No Edge Function change. No schema change.

`luca-draft` already loads the rep's `closer_profiles.profile` JSON into its
system prompt and already instructs the model to follow the profile's
standing instructions above everything except its hard rules. The app
already round-trips that field through the Luca settings screen ("Teach
Luca — your goals & house rules", `profile.instructions`).

So the pack ships as data: `runtime-instructions.txt` is appended to the
rep's existing `profile.instructions` (their own words stay first, verbatim;
the pack follows after a `PLAYBOOK` header line). It is visible and editable
in the app like any other standing instruction, and it can be removed the
same way — delete the appended block and the account is back to its prior
state. The hard floors in `luca-draft` (no invented price/payment/financing,
hand-back guards, fact guard) are untouched and still dominate.

Per-account by construction: the store facts in this pack are Moses
Honda/Volkswagen facts. Another dealership's account gets its own pack text
with its own store facts; nothing here is global.

## Updating the pack
1. Edit `runtime-instructions.txt` (and `plays.md` to match).
2. Commit the pack folder (this folder, under `luna-rebuild/luca-pack/`).
3. Re-install: replace the appended PLAYBOOK block in the account's
   `profile.instructions` with the new runtime text, preserving whatever
   the rep has written above it.
4. Re-run the E2E probes on the Luna test account before calling it done.

## Rules the pack lives under (Matt, non-negotiable)
- Financing is out entirely. Service is out entirely.
- Draft-only: the pack informs drafts; nothing sends.
- Never invent facts: per-car claims only from the inventory record;
  certified-warranty facts only for cars the record identifies as certified.
- Consent first: the paste-in flow's opt-out handling is unchanged.
