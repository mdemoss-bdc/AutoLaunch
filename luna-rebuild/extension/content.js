// AutoLaunch Vehicle Assistant — Marketplace form filler (v3)
//
// Phase 3 changes vs the original:
//  1. REACT-SAFE VALUES: the old code set element.value directly, which
//     React controlled inputs ignore. This version uses the native
//     prototype value setter + input/change events React actually tracks.
//  2. MORE FIELDS: year, make, model, trim (title), price, mileage,
//     condition, fuel, transmission, body style and description — matched
//     by label/aria text, with a combobox path for Facebook's dropdown
//     style fields. The old code filled price, mileage and one textarea.
//  3. PHOTOS ARE CHECKED: an upload that does not produce a preview is a
//     loud failure (banner + job marked failed), never a silent continue.
//  4. POSTED MEANS POSTED: the old code waited a fixed 2 seconds and then
//     wrote "completed" no matter what happened. This version NEVER marks
//     posted on a timer. It reports POSTED only after detecting a real
//     success state on Facebook (listing URL or "your listing is live"
//     style confirmation). Anything else — timeout, checkpoint, missing
//     Publish button — reports FAILED with a reason.
//  5. CONFIRM MODE (default ON): fill everything, then stop and let the
//     human review and click Publish. Detection keeps watching, so the
//     human click still produces a real posted confirmation. Turn it off
//     in chrome.storage (autolaunch_confirm_mode = false) for full-auto.
//     Since v2.1.4 the user-facing switch is the app's Settings →
//     Automation → "Full Auto posting" toggle, which reaches this
//     script as job.fullAuto (header note 14); the storage flag
//     remains only as a local override when the setting is off.
//     Confirm mode still advances "Next" steps itself — navigation is
//     not publishing; it stops only before the actual Publish button.
//  6. CHECKPOINTS STOP THE JOB: a Facebook login wall or identity
//     checkpoint fails the job immediately. Never type into one.
//  7. PHOTO FETCH GOES AROUND CORS: this script runs on facebook.com, so
//     a direct fetch of a dealer photo URL is cross-origin — and dealer
//     photo servers send no Access-Control-Allow-Origin, so the fetch
//     died and every job failed with photo_download_failed (proven in
//     the first live test). Photos are now fetched two ways, in order:
//     (a) relayed through the background worker (extension fetches are
//     not page-CORS-bound; bytes come back base64), then (b) the
//     photo-proxy Edge Function, which returns CORS *. Only if BOTH fail
//     does the job fail honestly — a photoless car is never posted.
//  8. VERIFY-OR-REPORT (second live test): photos, description, location
//     and transmission filled fine, but Year/Make/Model/Price were left
//     EMPTY while the banner claimed "Everything is filled in". Never
//     again: after filling, every required field is READ BACK from the
//     DOM and compared to the payload; a mismatch gets one re-fill and a
//     re-verify; anything still wrong fails the job with reason
//     fields_unfilled:<list> and a banner naming the fields. The banner
//     may only claim "everything is filled" when verification passed.
//  9. MULTI-STEP FORM + THE VIN TRAP: Facebook's vehicle flow is now
//     stepped (step 1: VIN, vehicle type, photos, year/make/model,
//     price, description; step 2: body style, colors, condition, fuel,
//     transmission, clean title, and a SECOND description box that
//     starts empty). The filler walks the steps itself. And entering a
//     VIN makes Facebook auto-populate from its decoder — observed live
//     rewriting a 2016 Hyundai Tucson as a "2020 Honda Accord" — so the
//     VIN goes in FIRST, the decoder is given time to settle, and every
//     other field is then set from the payload and verified against it.
// 10. ESCALATION LADDER + DIAGNOSTICS (third live test): verify-or-
//     report worked exactly as designed — the photos (12) and the rich
//     description landed, and the job FAILED honestly because Year,
//     Make, Model and Price STILL would not stick: Facebook commits
//     those four only through its suggestion-listbox selection /
//     trusted input pipeline, and React resets DOM-set values. Those
//     fields now climb a ladder until a read-back matches — rung 1: the
//     v2 native-setter / combobox logic; rung 2: synthetic keyboard
//     (select-all + Delete, execCommand insertText, then a per-character
//     keydown/keypress/beforeinput/input/keyup flurry, with comboboxes
//     committed by clicking the exact-match suggestion option); rung 3:
//     CDP trusted input driven by the background worker
//     (chrome.debugger: real mouse clicks, Input.insertText, real key
//     events). Verify-or-report remains the final arbiter after the
//     ladder. A field that defeats all three rungs leaves a forensic
//     record — element tag/type/role/aria-label + outerHTML head, the
//     rungs attempted, the value read back — in autolaunch_failure_log
//     (via AUTOLAUNCH_FIELD_DIAG), so a fourth failure can never be
//     blind. While rung 3 is attached, Chrome shows a "…is debugging
//     this browser" infobar; it disappears on detach, which happens
//     when the fill sequence ends or the job finishes/fails.
// 11. DIAG-TO-DB + SINGLE-SHOT PHOTOS (v3.1, fourth live test): run 4
//     proved the installed build really was 2.1.0 (extensions card) and
//     the honesty layer held — yet the field_diag records NEVER
//     surfaced in autolaunch_failure_log where Matthew went to read
//     them (two bare {at, queueId, reason} entries, no diag extras),
//     so the failure stayed blind. The records now also ride the
//     AUTOLAUNCH_JOB_FAILED message itself, and the worker writes them
//     into the queue row's error_message column — evidence readable
//     straight from the database, no console archaeology. Each record
//     is also printed as ONE JSON line to this page's console:
//     "[AutoLaunch] field_diag {...}".
// 12. FIELD LOCATION + NEVER-EMPTY DIAGNOSTICS (v3.2, fifth live test):
//     run 5 was the giveaway — error_message stayed NULL under a
//     working diag-to-DB, meaning jobDiags was EMPTY: the ladder and
//     its forensics never ran at all. Root cause: fieldLabel() only
//     read an element's OWN aria-label / placeholder / label[for], and
//     Facebook's current variant carries the labels ("Year", "Make",
//     "Model", "Price") as sibling text inside a container div — the
//     controls themselves are bare. findAnyField therefore returned
//     null for exactly those four fields: fieldPresent was false, the
//     fillers skipped them, requiredSpecForStep excluded them, and
//     the aggregation failed them honestly with nothing to report.
//     (The fields that always worked — Location, Description,
//     Transmission — are the ones locatable by own attributes or a
//     fallback.) Location now also scores CONTAINER label text: an
//     ancestor's leading text segment or label-ish child, matched
//     exactly or as a prefix, among VISIBLE candidates — tried only
//     AFTER the own-label match, so nothing that located before moves.
//     Clickable divs ([role="button"], [aria-haspopup]) join the
//     candidate set for the select-like fields (the Year control in
//     this variant is a chevron div). And the diagnostics can no
//     longer be empty: a required field that fails WITHOUT ever being
//     located gets a synthesized record (note "field_not_located")
//     plus ONE "form_map" record — the first ~12 visible controls on
//     the failing step with their computed container labels — so any
//     future Facebook label change is visible in the DB on the first
//     failed run, not the fifth.
//     And the photo step (also v3.1) had a multiplication bug:
//     Facebook MERGES every input.files assignment
//     into its uploader's internal list, and the old code assigned a
//     GROWING DataTransfer once per photo — 1+2+…+12 ≈ 70 photos —
//     compounded by dedupe treating the same image at width=500
//     (image_url) and width=1600 (photos[]) as two different photos.
//     Photos are now deduped by normalized URL (the width parameter is
//     ignored; the widest variant wins), all bytes are fetched first,
//     and the finished set is assigned EXACTLY ONCE. The preview count
//     is verified afterwards: more previews than intended is a banner
//     warning, not a failure; past Facebook's 20-photo ceiling the
//     filler removes extras via the tiles' remove buttons, or fails
//     honestly with photo_overflow.
// 13. STEP-2 COLORS + CLEAN TITLE (v2.1.3 / filler v3.3, sixth live
//     test — the FIRST SUCCESSFUL POST): the Tucson went live, but
//     Matthew had to pick the colors by hand and the clean-title box
//     stayed unchecked. Root causes, all in the old step-2 code: the
//     color fillers received the RAW dealer string ("Mojave Sand") as
//     the only candidate and matched it literally against Facebook's
//     fixed option list — a name that isn't verbatim in the list can
//     never match; the listbox path clicked with a bare .click() and
//     a fixed wait; the combobox fallback only locates <input>s; and
//     the result was discarded with no read-back, so the misses were
//     silent by construction. Colors now go through a dedicated path:
//     the string is normalized against the options ACTUALLY offered
//     at runtime (a synonym table ranks candidates — sand/tan/khaki/
//     mojave/desert → Beige/Tan, graphite/granite/charcoal → Gray,
//     pearl-with-a-hue → the hue), the dropdown is opened with the
//     realistic-click machinery (CDP click fallback), options are
//     collected document-wide (they render in a portal), the pick is
//     READ BACK from the trigger, and a miss retries once with the
//     next-best candidate. Clean title: the locator now also accepts
//     the labelled clickable row (this variant's control is a custom
//     div), clicks with the same machinery, and verifies the checked
//     state. Step-2 fields stay best-effort — they can never fail a
//     job — but every outcome is now recorded as a non-fatal step
//     note on the diagnostic channel (field name, note code, the
//     requested/chosen values in `detail`, the read-back), so a
//     silent miss is impossible from here on.
// 14. FULL AUTO VIA SETTING + DELETE JOBS (v2.1.4): two features ride
//     this script now, routed by the job payload the worker builds at
//     claim time. (a) FULL AUTO: Matthew asked for hands-free posting
//     — user_settings.full_auto_enabled is read by the worker and
//     carried as job.fullAuto; when true, confirm mode is OFF and,
//     after the verify gate passes, this script clicks through any
//     remaining Next steps and clicks Publish itself, then demands
//     the SAME success detection confirm mode uses before reporting
//     posted. Absent/false keeps the long-standing default (confirm
//     mode, human clicks Publish). (b) DELETE JOBS (job.action ===
//     "delete", from the app's "Remove from Facebook"): the script
//     now also runs on marketplace/you/selling, where a dedicated
//     routine finds the ONE listing card matching the car's
//     year/make/model AND price (strict — both required; zero or
//     multiple matches delete NOTHING and fail honestly), deletes it
//     through its ⋯ menu + Facebook's confirmation dialog, and only
//     reports AUTOLAUNCH_JOB_DELETED after the card is verifiably
//     gone. URL guards route the two routines: a post job never runs
//     off the create pages, a delete job never runs off the selling
//     pages.
// 15. PREVIEW-PANEL EXCLUSION (v2.1.4 — from the 2.1.3 live repost):
//     the Tucson filled PERFECTLY (both colors color_set on the real
//     step-2 comboboxes) and then FAILED on the final audience step:
//     the per-step scan matched elements inside Facebook's PREVIEW
//     pane — its description text contains "Price: $11,327" and
//     "Exterior color: Beige", and the nearest clickable is the
//     description's "See less" expander — so Price was laddered
//     against a div[role=button] reading back "See less", a phantom
//     field. Matthew had to click Publish himself on a perfect form.
//     Field location and verification now consider the FORM REGION
//     ONLY: isInPreview walks a candidate's ancestors and rejects it
//     when the chain passes through the preview pane (a container
//     labelled "Preview" by its leading text, an aria-label, or a
//     direct "Preview" heading child), and a generic clickable whose
//     whole text is a UI chrome word ("See less", "See more",
//     "Learn more", …) is treated as not-a-field at all. The
//     audience step presents NO required fields in the form region,
//     so required-spec construction finds nothing there and the step
//     is simply complete — fields verified on earlier steps stay
//     verified; nothing is resurrected from preview text. The same
//     region discipline applies to the nearby-text fallback: it
//     stops climbing at the first ancestor that CONTAINS the preview
//     pane, because a shared ancestor's aggregated text spans both
//     regions — the v2.1.4 harness caught the audience step's own
//     Publish button being "located" as Price through exactly that
//     bleed and laddered (it survived only because read-back kept
//     failing honestly).
// 16. STRUCTURAL FIELD GATING (v2.1.5 — the ghost's third mask, the
//     2.1.4 Full Auto live run): the form filled perfectly AGAIN
//     (both colors color_set), reached the audience step — and
//     failed on the preview AGAIN, wearing a new face. This time the
//     matched element was the preview card's LOCATION-MAP button
//     (div[role=button], aria-label "View listing location"): the
//     diag shows ExteriorColor attempted against it
//     (color_options_never_opened) and Price laddered through all
//     three rungs against it, expected "11327", readBack "". Why
//     note 15's defenses missed: on the live page the "Preview"
//     heading is a small label rendered ABOVE the card — a SIBLING
//     of the card, not an ancestor of its contents — and the card
//     is nested too deep for the 8-level ancestor climb to reach
//     any "Preview"-labelled container; the card's own leading text
//     is the car title. nearbyText then aggregated the card's prose
//     (it contains "Exterior color: Beige" and the description's
//     "Price: $11,327") and landed on the map button, and the
//     chrome guard only checked the element's OWN text ("See less")
//     — the map button's own text is EMPTY, so the guard passed it.
//     (The 2.1.4 harness passed because its stub modelled the pane
//     as a text-labelled ancestor container; live structure
//     differs.) Text heuristics are therefore DEMOTED to backstops.
//     The primary defenses are now structural:
//       (1) REAL-CONTROL GATING: a step's field spec — and ALL
//           field location — only exists when the step contains at
//           least one REAL form control (input / textarea / select
//           / [role=combobox] / [role=textbox] / a listbox dropdown
//           trigger / [contenteditable])
//           in the form region. The audience step has none (its
//           left column is checkboxes and buttons), so its spec is
//           EMPTY BY CONSTRUCTION: no location runs, nothing can be
//           resurrected, the step completes, and Full Auto clicks
//           Publish. Clickable divs are eligible as select-like
//           fields only on steps where real controls exist.
//       (2) MEDIA/CHROME EXCLUSION: an element is never a field
//           when its aria-label starts with "View " (View listing
//           location, View photo, …), when its own text OR
//           aria-label is a known chrome phrase, or when its
//           subtree contains media (an <img>, a <canvas>, or an
//           <svg> with a declared size of 48px or more — maps and
//           photos, not 16px chevron icons).
//       (3) PREVIEW BY STRUCTURE: the pane is identified ONCE per
//           step by what it IS, not by its label — the card is the
//           smallest ancestor of the "Seller information" block
//           whose subtree also carries the car's static formatted
//           price AND a photo <img>. Candidates inside a tagged
//           card are excluded everywhere; the nearby-text climb
//           also stops at any ancestor containing a tagged card.
// 17. THE VIN HELP MODAL (v2.1.6 — the 2.1.5 live run's papercut):
//     the first fully-clean run (everything set, both colors, the
//     audience step walked with no phantom) still needed Matthew's
//     hand: Facebook's "Finding your vehicle's VIN" informational
//     modal — a heading, a paragraph about dashboards and door
//     jambs, a blue Close button and an X — kept popping up over
//     the form around the VIN step, and he closed it himself every
//     time. On an unattended Full Auto run that modal would sit
//     over the form intercepting clicks. Two changes: (a) the VIN
//     fill now targets the input element itself, never the labelled
//     wrapper that carries the ⓘ help icon — poking the container
//     is what summons the modal; (b) a modal swatter —
//     dismissInfoModals() — runs before each step's fill, right
//     after the VIN fill + decoder settle, and once more before
//     the final verify/Publish phase. It dismisses ONLY whitelisted
//     informational dialogs: the text must match a known pattern
//     ("Finding your vehicle…"), the dialog must contain no form
//     inputs, and none of its buttons may be a primary or
//     destructive action (Publish / Delete / Confirm / …). Unknown
//     dialogs are never touched — the delete flow's confirmation
//     dialog fails every gate and is left exactly alone. Each
//     dismissal is recorded as a non-fatal step note
//     (info_modal_dismissed, the heading in `detail`).
// 18. ACTIVE POST-PUBLISH VERIFICATION + GOAL-ACHIEVED DELETES
//     (v2.1.7 — two live lessons from 2026-10-22 evening):
//     (a) THE BLIND DETECTOR (the first true Full Auto run, 19:04):
//     the filler filled everything, clicked Publish ITSELF, and
//     Facebook DID post the car (live, "in review") — but the
//     passive success detector never saw a state it knew within
//     2 minutes, so the job was marked FAILED and Luna reconciled
//     the record by hand; the banner's "Check Marketplace drafts"
//     was wrong on top of it (the car was live, not drafted). In
//     confirm mode the same passive vocabulary HAS worked live —
//     post-publish screens evidently vary by path and timing, so a
//     fixed vocabulary is the wrong arbiter. Posted is now decided
//     ACTIVELY: when the passive signals don't fire within a short
//     window (~60s after a Publish click in Full Auto; on expiry
//     of the confirm watch when a click evidently happened), the
//     tab navigates to the Selling page and the DELETE flow's
//     strict matcher (year/make/model AND price, note 14) scans
//     for the listing, read-only. Found (≥1) → posted through the
//     normal completion path (note posted_verified_on_selling_
//     page). Absent → up to 2 rescans ~30s apart (a fresh listing
//     can lag in review); still absent → honest fail with reason
//     publish_unverified and copy that no longer mentions drafts.
//     The continuation rides the stored job (verifyPublished
//     {tries, startedAt}) across the navigation; a 4-minute
//     wall-clock cap makes a reload loop impossible.
//     (b) GOAL-ACHIEVED DELETES (19:07): Matthew deleted the live
//     listing BY HAND, then the queued Remove ran — the scan found
//     zero matches and the job FAILED listing_not_found, leaving
//     marketplace_posted_at set for Luna to clear by hand. But
//     the desired end state — no live listing — was TRUE. A delete
//     scan that ran on a demonstrably-rendered Selling page and
//     found zero strict matches AND zero title-only matches now
//     finishes exactly like a verified delete (JOB_DELETED →
//     completed + stamp cleared; note delete_already_gone). The
//     title-only guard matters: a card carrying this car's title
//     at a DIFFERENT price means the car is still live at another
//     price — that stays an honest listing_not_found failure and
//     the stamp stays set. A page that never rendered its
//     listings region (no markers) proves nothing and also stays
//     a failure, as do login walls and ambiguous matches.
// 19. DELETE STAGE DIAGNOSTICS + CLICK LADDER + EMPTY-STATE FIX
//     (v2.1.9 — two live lessons from 2026-10-22 evening):
//     (a) THE BLIND DELETE (twice, same evening): the delete flow
//     found exactly 1 strict match, then failed with NOTHING in the
//     queue diag past delete_match_scan — every post-scan stage
//     (menu button, menu open, item click, confirm, verify) wrote
//     no step notes, so a failure there was invisible by
//     construction. It succeeded on another machine; the card's
//     ⋯ menu DOES contain "Delete listing" (screenshot-verified:
//     Mark as pending / View listing / List in more places / Edit
//     listing / Delete listing / View messages). The post-scan
//     section now records a step note at EVERY stage —
//     menu_button_found (+ ancestor depth and the matched
//     aria/text descriptor, element snapshot attached) /
//     menu_button_not_found, menu_opened (winning strategy +
//     poll time) / menu_never_opened, menu_items_seen (the actual
//     visible item texts), delete_item_clicked (strategy),
//     confirm_found / confirm_clicked / confirm_dialog_dump (the
//     dialogs that DO exist when the confirm never appears), and
//     verify_passes (one per pass, remaining strict count). A
//     menu that opens without a Delete entry now fails with the
//     NEW reason delete_item_not_found (the dumped item texts
//     ride the diag) instead of the misleading
//     delete_menu_not_found. The interaction is hardened to
//     match: the card is scrolled into view with a settle before
//     its menu is touched; the menu opens via a strategy ladder
//     — realisticClick, cdpClickEl, then a NEW CDP mouse
//     sequence (clickSeq: mouseMoved/mousePressed/pause/
//     mouseReleased via cdpMouseSeqClickEl) — POLLING up to ~3s
//     after EACH rung for a visible [role="menu"] or a found
//     delete item instead of the old fixed 1.2s sleeps; the
//     Delete item gets realisticClick first, a ~2s confirm poll,
//     one cdpClickEl fallback, then a ~4s confirm poll. Strict
//     matching, goal-achieved semantics, the price guard, the
//     checkpoint guard and the verify loop's shape (8 × ~1.5s)
//     are unchanged.
//     (b) THE EMPTY-STATE FALSE FAILURE (~21:03 EDT): Matthew
//     deleted a listing BY HAND, then a cleanup delete job ran on
//     the now-EMPTY selling page and FAILED listing_not_found
//     instead of completing delete_already_gone — even though the
//     page showed the zero-listings empty state ("When you start
//     selling, your listings will appear here.") with the Selling
//     sidebar fully rendered. Root cause (code-provable): the
//     rendered guard was NOT the blocker — that empty-state text
//     matches the pre-existing "when you start selling" signal.
//     The OTHER conjunct failed: the title-only scan counted a
//     hit, and the only element GUARANTEED to carry the car's
//     full title on an empty page is this script's OWN banner —
//     say() had just set it to "Looking for your 2021 Chevrolet
//     Silverado 1500 listing…", the banner is a visible <div>,
//     and listingCardsIn scans every div in the document, so the
//     banner satisfied listingTitleMatches and vetoed
//     goal-achieved. Fixes: the banner carries an id and
//     listingCardsIn excludes it (both scans — a banner that
//     ever named a price could poison the strict scan too);
//     sellingPageRendered() is rebuilt on an explicit signal set
//     (sellingChromeSignals: sidebar/heading labels + listings
//     search + empty-state text variants) so the empty state is
//     POSITIVELY a rendered page while a bare loading page still
//     proves nothing; and the zero-match branch records a
//     delete_zero_match_probe note (strict count, title count,
//     which signals fired, final verdict) BEFORE deciding, so
//     the branch decision itself is diagnosable from
//     error_message alone if it ever misjudges again.
// 26. OUTCOME TRUTH (v2.52 — the 2026-10-28 Passport incident):
//     a post job's recorded outcome disagreed with Facebook three
//     times in three days (failed-but-live Bronco and Passport,
//     orphaned-but-live Prius), and the Passport was then posted
//     TWICE more into "Needs attention" duplicate shells, which
//     the old existence scan cheerfully verified as "posted".
//     Four repairs: (a) verification is STATUS-AWARE — strict-
//     match cards are classified live vs shell (listingCardIs
//     Shell), only a live card satisfies posted, shells alone
//     fail honestly as duplicate_rejected; (b) a persisted
//     publishAttemptedAt marker is stamped before the first
//     Publish click — any flow re-entry with it set skips the
//     fill and goes straight to Selling-page verification, so
//     one job can never submit twice; (c) the Full Auto CDP
//     retry click now requires positive evidence the first
//     click did not submit (publishRetryEvidence: button idle,
//     no navigation, no dialog) — "button still present" alone
//     no longer earns a second click; (d) this same scan serves
//     the worker's orphan recovery (verifyPublished carries
//     orphanRecovery): its "not there" outcomes collapse back
//     to job_orphaned, shells stay duplicate_rejected, and a
//     live card posts the job truthfully.
// 27. INTRO VIDEO ATTACH (v2.1.53 — Intro Video Phase 4;
//     background.js header note 27 carries the claim side):
//     when the job carries a resolved introVideo (the worker
//     looked it up in settings at claim time — nothing was
//     added to queue rows), the fill attaches it AFTER the
//     photos, through the composer's dedicated video input
//     ("Add video", 1 max, 60 seconds max — proven on
//     Matthew's account 2026-10-28), and waits for Facebook's
//     processing to finish before the step walk continues.
//     The clip's duration is probed from the downloaded bytes
//     when the browser will say; over 60s is a skip, not a
//     gamble. STRICTLY FAIL-OPEN: every failure — no input,
//     download failure, over-length, processing timeout —
//     logs a named intro_* skip and the post proceeds exactly
//     as before this version; a stalled processing state is
//     REMOVED first, because the form will not proceed while
//     a video is still loading.
// 28. BOUNDED VIDEO FETCH + JOB LIVENESS (v2.54 — the
//     2026-10-28 Accord wedge): the first live 2.53 post
//     stalled forever at the note-27 attach. The clip download
//     had NO time limit at any layer — the worker relay's bare
//     fetch could hang unsettled, the content-side relay wait
//     inherited the hang, and the banner only changed AFTER
//     the download returned, so the wedge sat silently under
//     "Uploading 20 photo(s)…" for ~55 minutes while the form
//     looked like a photo problem. Three repairs, all
//     fail-open: (a) every stage of the clip download is now
//     bounded — the worker aborts its fetch at 30s (header
//     note 28 there), this script races the relay answer at
//     35s and bounds its direct-fetch fallback at 30s, and
//     the duration probe gives up at 10s (unreadable = proceed,
//     as before); a dead download lands in the EXISTING
//     intro_video_download_failed skip and the post continues
//     without the clip. (b) The banner and console announce
//     "Adding your intro video…" BEFORE the download starts,
//     so any future stall is visibly a video stall. (c) JOB
//     LIVENESS: a tab can outlive its job — the same incident
//     re-drove this fill from the stored job after the worker
//     had already failed the row, because the fill never
//     re-checked anything. Before filling, this script now
//     asks the worker (AUTOLAUNCH_JOB_LIVENESS) whether its
//     stored job is still the live one; ONLY a definitive
//     "no" (the slot moved on, or the queue row is already
//     settled) aborts the fill with a banner note. Any error,
//     timeout or ambiguity proceeds exactly as before.
// 29. SHARE TO FEED (v2.1.55 — Matthew's spec, 2026-10-29;
//     background.js header note 29 carries the worker side):
//     a job with action 'share' runs ONLY on the Selling page
//     and reuses the delete flow's machinery wholesale — the
//     same strict title+price matcher (findListingCards), the
//     same settled-list scan, the same card-menu ladder, the
//     same click-target audit before the confirming click, the
//     same recordStepNote evidence trail (field "Share"). The
//     share itself: open the matched card's menu, click its
//     Share entry, drive Facebook's share dialog — choosing
//     the FEED destination when the dialog offers destinations
//     (a submenu-style feed entry gets the same treatment) —
//     and confirm with the dialog's Post / Share now / Share
//     button. The honest success signal is DIALOG COMPLETION:
//     the dialog must close after the confirm; a dialog still
//     open when the bounded wait ends is share_unverified,
//     never a claimed share. A menu offering no Share entry
//     fails share_item_not_found with menu_items_seen as the
//     evidence — the listing itself is never touched, and the
//     car's posted stamp is never this job's business.
// 30. SHARE HARDENING (v2.1.56 — the 2026-10-29 live proof of
//     note 29 failed two ways; both are fixed here):
//     (a) WRONG LISTING SHARED. Matthew queued a share for a
//     2014 Beetle; his feed received a 2022 Sentra. The strict
//     card match was not the hole — everything after it was:
//     listingMenuButton climbs ancestors, and its per-level
//     trust check counts cards matching THIS job's car, not
//     cards in total, so a wrapper holding several listings
//     passes with the target's neighbours inside it, and the
//     first menu-ish button in document order at that level
//     can be a NEIGHBOUR's ⋯. findShareMenuItem then searches
//     the whole document unanchored, and the share dialog's
//     listing identity was never read at all — "dialog
//     closed" proved A share happened, never WHICH listing
//     was shared. Two gates now stand in the way: before the
//     Share entry is clicked, the strict scan is re-run and
//     the menu button must re-resolve, from the freshly
//     matched card, to the very element this run clicked
//     (menu_anchor_recheck); and inside the dialog phase
//     (driveShareDialog), the identity the dialog itself
//     presents — title tokens + price — is compared with the
//     job's stamped year/make/model + price BEFORE any
//     destination or confirm click, and again on the dialog
//     that reaches the confirm. ANY readable mismatch aborts
//     with share_target_mismatch, the dialog closed
//     unconfirmed. A dialog presenting no readable identity
//     is recorded (share_identity_unreadable) and the share
//     rides on the pre-dialog anchor gate alone — the honest
//     boundary of the guarantee.
//     (b) NO DETAILS IN THE FEED POST. The shared post carried
//     only the listing attachment (photos, price, city,
//     title). The share row now carries the listing's
//     description text (auto_posting_queue.share_text,
//     stamped by both producers from the same builder inputs
//     the posting composer uses), the worker carries it on
//     the job as shareText, and the dialog phase places it in
//     the share composer's text field BEFORE any destination
//     or confirm click, verified by read-back. No text on the
//     job, no field in the dialog, or a failed read-back
//     fails the share share_text_unplaced — a bare share is
//     the bug, never a fallback. The submenu variant (the
//     Share entry opening destination entries directly — no
//     dialog, no identity to verify, no composer) can no
//     longer complete a share, for the same reason.
// 31. SHARE ENTRY + COMPOSER HUNT (v2.1.57 — the 2.1.56
//     live proof failed a second time, and the failed
//     row's own field_diag trail named both causes):
//     (a) THE MENU IS THE WRONG TREE FOR SHARING. The
//     strict match found the Beetle's card and the anchor
//     gate passed on the Beetle's own ⋯ button — but the
//     Beetle's menu contains NO Share entry (its items:
//     Mark as pending / View listing / List in more places
//     / Edit listing / Delete listing / View messages),
//     its item texts were not even readable to the finder,
//     and the document-wide Share search then clicked the
//     dedicated per-card Share button of the Sentra card
//     sitting above it in DOM order ("Share 2022 Nissan
//     Sentra"). Every Selling-page card carries that
//     button, and its aria-label NAMES its listing.
//     runShareListing now clicks the matched card's own
//     Share button: found inside the card (climbing only
//     single-strict-match wrappers, the listingMenuButton
//     discipline), and label-verified against the job
//     before the click — a label carrying the job's year +
//     make + model proceeds, a bare "Share" inside the
//     card proceeds on containment, a label naming a
//     different car aborts share_target_mismatch with the
//     label recorded as evidence. The menu-open ladder and
//     the document-wide share-item search are GONE from
//     the share path. The delete path keeps its menu
//     choreography untouched: "Delete listing" really does
//     live in the menu. Identity assurance now rests on,
//     in order: the strict card match → the label-verified
//     in-card Share click → the dialog identity gate
//     (note 30, unchanged: a readable mismatch still
//     aborts; an identity-free dialog is still recorded
//     share_identity_unreadable and proceeds ONLY because
//     the click that opened it was verified in-card).
//     (b) THE COMPOSER HUNT LOOKED IN ONE DIALOG. After
//     the (wrong) feed destination was clicked, the run
//     found no text field: placeShareText only ever
//     searched the FIRST dialog. The hunt now polls the
//     whole open-dialog stack (bounded settle window),
//     topmost dialog first — Facebook stacks the post
//     composer over the share sheet — accepting textarea /
//     any-contenteditable / textbox fields under a wider
//     hint set, and re-runs after a destination transition
//     (only a placement in the CURRENT stack counts). The
//     confirm is likewise sought in the composer's dialog
//     first. And share_text_unplaced's evidence now
//     carries the topmost dialog's own text (≤600 chars)
//     plus an inventory of every candidate field in the
//     stack, so a further live miss is diagnosable in one
//     round. The mandatory-text rule is unchanged — no
//     placed text, no share — and it is what stopped the
//     2.1.56 incident from becoming a second wrong-car
//     share: the job failed with the Sentra unshared.
// 32. COMPOSER PLACEMENT, ROUND THREE (v2.1.58 — the
//     2.1.57 live proof of note 31 got the BUTTON right:
//     share_button_found recorded "Share 2014 Volkswagen
//     Beetle", verdict match, and that button was clicked.
//     The dialog that opened carried the caption placeholder
//     in its own text — "Share Matthew DeMoss Feed Public
//     Say something about this... Share now Send in
//     Messenger ..." — yet placeShareText found nothing
//     placeable and the job failed share_text_unplaced
//     again, safely, nothing shared. Two defects, both
//     fixed here):
//     (a) THE FINDER ONLY RECOGNISED LIVE EDITORS. The
//     caption surface in this dialog variant is a
//     placeholder shell: an element carrying the hint in
//     an aria-placeholder / data-placeholder attribute
//     (or wearing the placeholder line as its own text)
//     that is NOT yet an editable — Facebook's Lexical
//     editor wakes on a click, or the editable root is
//     the shell's ancestor with the placeholder rendered
//     inside it. The candidate selector now includes
//     placeholder-attribute bearers, and the finder
//     separates INVITING from EDITABLE: an inviting
//     element that is not editable is an ACTIVATION
//     target, never an insert target (writing textContent
//     into a shell would read back as placed while
//     nothing real happened — a false placement, worse
//     than an honest failure). placeShareText's new
//     activation arm resolves the placeholder's editable
//     host (the element itself, else the nearest editable
//     ancestor) and places the text there directly; with
//     no host it clicks the placeholder realistically and
//     re-polls (≤1.5s) for an editable — or the element
//     the click focused — to take the text. And the
//     contenteditable INSERT gains the posting ladder's
//     rung-2 edit: when a raw textContent assignment does
//     not read back (a React/Lexical editor can reconcile
//     it away), the text goes in through execCommand
//     insertText, the browser's real editing pipeline.
//     Read-back still decides every rung.
//     (b) THE 2.1.57 EVIDENCE DIED IN COMPACTION.
//     shareComposerDiag packed the dialog excerpt (≤600
//     chars) and the field inventory into ONE ~1100-char
//     step-note detail, excerpt first — but the worker's
//     compactDiagError slices every record's detail at
//     200 chars, so the stored row kept the excerpt's
//     first ~187 chars and the inventory after them was
//     amputated whole. The diag is now emitted as step
//     notes chunked to ≤185 chars per record (dialog text
//     chunks, then candidate-field chunks), each safely
//     inside the per-record budget; the placeholder
//     element and the post-click focused element join the
//     inventory. The compaction budget is a global
//     contract the other flows' diagnostics are tuned
//     around, so the fix lives here at the producer, not
//     in the worker — the control delta stays content.js
//     + manifest.
//
// 33. DEALERSHIP @MENTION TAG ON FEED SHARES (v2.1.59 —
//     Matthew approved 2026-10-29, after 2.1.58 live-
//     proved the details text): with the proven details
//     text placed and read back, driveShareDialog makes
//     ONE best-effort attempt to append a REAL Facebook
//     mention of the user's dealership Page as the
//     composer's final line, so the shared post carries
//     a clickable tag, not plain text. The name needs no
//     new plumbing: the worker has always carried
//     user_settings.dealership_name on EVERY claimed job
//     (job.dealershipName, line ~1463 — the description's
//     closing block reads it), so share jobs from both
//     producers arrive with it; an empty name means NO
//     tag attempt and a byte-identical 2.1.58 share.
//     Mechanics: the composer field already holding the
//     details text is re-located by content, then the
//     mention line is TYPED through the trusted CDP key
//     pipeline (Ctrl+End, Enter, then "@" + name one real
//     key event per character) — Facebook's mention
//     typeahead only wakes for genuinely typed input,
//     never for whole-value assignment. The typeahead is
//     polled for up to ~2.5s; an option is clicked ONLY
//     when its visible name (its own text or any
//     descendant's, whitespace-normalized, case-
//     insensitive) is an EXACT full-name match — a near
//     match like "Moses Honda" for "Moses Auto Group" is
//     never clicked. The options seen ride the step
//     notes either way. Conversion is verified honestly:
//     a mention/link-marked element inside the composer
//     whose whole text is the name (mention_node), or —
//     the honest fallback for an editor that hides the
//     node shape — the name occurring once MORE than the
//     details text alone contains it, with no raw
//     "@name" residue and the typeahead closed
//     (text_state). Anything else — no typeahead, no
//     exact match, a failed click, unverifiable
//     conversion, trusted typing unavailable, any
//     exception — restores the composer to exactly the
//     proven details text (insertShareTextIntoField
//     gains an optional force flag that skips its
//     already-placed early exit) and the share confirms
//     untagged, exactly like 2.1.58. The tag is garnish:
//     tryShareDealershipTag NEVER calls fail/report, is
//     fully fail-open, and the share's outcome never
//     depends on it. Notes: share_tag_placed /
//     share_tag_option_clicked / share_tag_unmatched /
//     share_tag_skipped, details ≤185 chars like the
//     2.1.58 diag chunks. CDP attach discipline: the
//     attempt detaches only a session it attached.
//
// 34. CARFAX REPORT LINE IN THE DESCRIPTION (v2.1.61 —
//     Matthew's ask, CARFAX phase 2, 2026-10-29): the
//     production scraper now captures each Used/Certified
//     car's published CARFAX report link from its VDP
//     badge into the inventory row's carfax_url (the
//     shadow trial measured 95.5% coverage of Matthew's
//     used fleet; a wrong-VIN badge link is refused
//     scraper-side and never stored). buildDescription
//     gains ONE conditional line — "CARFAX report: <url>"
//     — in the facts block directly under the stock line,
//     above the dealership closing, present only when the
//     car row carries a non-blank link. No plumbing was
//     needed: the claim-time inventory fetch is a select-*
//     read, so carfax_url rides the job's car row like
//     every other fact. The two mirrors (the app's
//     buildShareDetailsText and the worker's
//     buildShareTextForCar) gained the identical line, so
//     a feed share's details text still matches the
//     listing's description byte for byte. No link, no
//     line — every other description is byte-identical
//     to 2.1.60.
//
// 35. LISTING PRICE SYNC — THE EDITOR (v2.1.62 — Matthew,
//     2026-11-03; background.js header note 34 carries the
//     worker's side): a price-update job (job.action ===
//     "update_price") edits this car's live listing so its
//     price follows the dealer's. The job carries
//     updateFromPrice (the price the listing still shows —
//     the strict-match target) and updateToPrice (the price
//     to set). runUpdatePriceListing finds the card with
//     the delete flow's strict matcher AT THE FROM PRICE,
//     opens the card's own ⋯ menu, and clicks its Edit
//     listing entry; runUpdatePriceEditor then drives
//     whatever edit UI Facebook presents (an in-page editor
//     or the /marketplace/edit page — the manifest now
//     injects there too, and the phase marker on the stored
//     job carries the flow across the navigation): the
//     price field must READ BACK the FROM price before it
//     is touched (a field showing anything else is the
//     wrong listing — abort, change nothing), then takes
//     the NEW price and must read THAT back before Save is
//     clicked. Success is never claimed from the Save
//     click: the flow returns to the Selling page and
//     runUpdatePriceVerify settles the verdict on a fresh
//     scan — exactly one strict match at the NEW price and
//     none at the FROM price — before reporting
//     AUTOLAUNCH_JOB_PRICE_UPDATED. Every ambiguity (0 or
//     >1 strict matches, no Edit entry, no editable price
//     field, a field not showing the FROM price, a missing
//     Save control, a read-back mismatch) fails the job
//     with field_diag notes in the delete flow's style and
//     changes NOTHING on Facebook. A price update is not a
//     post: nothing here touches the car's posted stamp.
//
// 36. HONEST SCAN VERDICTS — LIST_NEVER_GREW (v2.1.76 —
//     Matthew, 2026-11-05; background.js header note 35
//     carries the worker's side): the Selling scans now
//     sample document.visibilityState across every
//     settleSellingList, and the latest sample rides the
//     scan step notes (price_match_scan, price_verify_scan,
//     delete_match_scan, share_match_scan). A scan that
//     ends not-found after a settle that sampled the tab
//     hidden fails as list_never_grew, not
//     listing_not_found: on a hidden page Facebook never
//     paginates past the first chunk of cards, so "not
//     found" would accuse a listing the scan never had
//     the chance to see. Match semantics are unchanged —
//     a small list on a visible tab still reads
//     listing_not_found exactly as before.
//
// 38. SEARCH-ASSIST FOR SELLING SCANS (v2.1.78 — Matthew,
//     2026-11-05; background.js header note 39 carries the
//     worker's side): the foreground experiments are over.
//     Fronting the job tab in the user's window (v2.1.76)
//     stole his typing focus; the dedicated helper window
//     (v2.1.77) stayed hidden under his maximized window
//     (uniform cards:5 vis:hidden, live the same day). Both
//     mechanisms are removed worker-side, and scan jobs are
//     back in plain inactive tabs — because a scan no
//     longer needs the whole list rendered at all. Before
//     its settle, every Selling scan (price match + verify,
//     delete match + both proofs, share match) now asks
//     Facebook's own "Search your listings" box to render
//     the target card into the DOM: the job's stock number
//     first (listing descriptions carry "Stock #:" and the
//     seller search may index it), then the car's
//     year/make/model. Query text goes in through the
//     established typing rungs (execCommand insertText,
//     per-character typing, CDP insertText); after each
//     query the UNCHANGED strict matcher is polled against
//     a wall-clock deadline — hidden tabs throttle timers,
//     so no wait is ever a tick count. Which attempt
//     produced the scan rides its step note (search:stock
//     / search:title / search:none, beside the vis: sample
//     of note 36). A fruitless assist clears the box and
//     the settle runs exactly as before — match semantics,
//     goal-achieved delete semantics, and proof semantics
//     never relax: a same-title card at the wrong price
//     does not match, by search or by scroll. The box is
//     also cleared at every flow end (report/fail), so a
//     job never leaves the tab filtered.
// 40. SEARCH-ASSIST HARDENING + NAMED BANNERS (v2.1.79 —
//     Matthew, 2026-11-05): the 2.1.78 live proof came back
//     search:none on eight straight scans, and the watched
//     diagnostic (2023 Outback HA4229) failed search:none /
//     cards:5 with the search box plainly on screen and
//     EMPTY in every frame of the user's recording. The
//     audit of the assist found the likeliest hole first:
//     searchAssistRender probed for the box exactly ONCE,
//     the moment the flow arrived — and the price flow
//     arrives with no render wait at all, while the box
//     mounts with the list app. A one-shot probe against a
//     still-booting page reads "no box" forever. Three
//     fixes, all inside the scan machinery:
//     (1) INPUT WAIT: the assist now polls for the box on
//     a 10s wall-clock budget before concluding no-input.
//     (2) BREADCRUMBS: the assist records the furthest it
//     got — assist:noinput / found-notyped /
//     typed-norender / typed-nomatch / matched — beside
//     search:/vis: in the scan notes, so the next live
//     failure names its own stage instead of needing
//     another watched diagnostic. typed-norender vs
//     typed-nomatch is decided by a page-text fingerprint:
//     if the DOM never changed while the matcher polled,
//     the search never ran; if it changed without a
//     match, Facebook answered with other cards.
//     (3) PAGE PREP: before searching, the assist dismisses
//     Facebook's "Keep your listings up to date" promo
//     card when it is up — Matthew proved by hand that
//     with the card up, typing in the search box does
//     nothing at all until the card is closed. The prep
//     is best-effort (absence is normal) and its outcome
//     rides the notes as card:dismissed / present /
//     absent. The settle/scroll machinery is deliberately
//     UNTOUCHED: the audit found no evidence its window
//     scroll target is wrong (it is the only mechanism
//     that has ever read the full census), and the
//     breadcrumbs now exist to convict or clear it with
//     data instead of theory.
//     And the banners name the car: fail()'s red banner
//     and every flow's opening banner carry the stock
//     number + year/make/model ("HA4229 · 2023 Subaru
//     Outback"), because a stack of failure tabs that
//     don't say which car failed is a guessing game
//     (Matthew, 2026-11-05).
// 41. REEL ATTACH VERIFICATION + ONE RETRY (v2.1.86 —
//     Matthew, 2026-11-06; background.js header note 41
//     carries the worker side): the 2.85 desk test posted
//     three cars whose reels were resolved at claim; only
//     one listing actually carried its video, and nothing
//     on this side recorded the difference — attachIntroVideo
//     returned a verdict its caller discarded. Now the
//     attach READS BACK the composer's Videos counter after
//     Facebook finishes processing: a processed signature
//     with a counter still at 0 is NOT an attach. A missed
//     read-back retries the attach ONCE with the same
//     downloaded clip (no second download), and the final
//     outcome — verified or not, attempts, download state,
//     clip size, last read-back — rides the posted report
//     (reelAttach) so the worker can gate reel consumption
//     and the queue row's truth on it. Still strictly
//     fail-open: an unverified video never blocks the post;
//     it only stops being invisible.
// 42. ATTACH MECHANISM: COUNTER-REQUIRED DONE, SIZE-SCALED
//     WAIT, BINDING PRE-PUBLISH VERDICT (v2.1.87 — Matthew,
//     2026-11-06): the 2.86 Wrangler desk run read the
//     mechanism's mail. Its reel downloaded fine, showed
//     Videos 1/1 mid-form, and still was not on the listing —
//     while the attach had reported its attempts against a
//     verdict that never required the counter at all:
//     introProcessingVerdict called "done" on the Remove-
//     button + notice-gone signature, which for a 20 MB clip
//     fires minutes before Facebook's ingest flips the
//     counter. The flat 120s budget then expired against a
//     healthy upload, the timeout path CLICKED REMOVE —
//     deleting the very clip it was waiting for — and the
//     retry re-set input.files, which Facebook merges into
//     its uploader (a duplicate racing the original). And
//     nothing re-checked the video in the minutes between
//     attach and Publish. Now: (a) "done" REQUIRES THE
//     VIDEOS COUNTER >= 1 — signature without the counter is
//     still waiting; (b) the per-attempt budget scales with
//     the clip's size (120s + 10s/MB, cap 360s) and a timeout
//     NEVER removes the clip — a slow upload is left in
//     place to finish during the step walk; (c) the early
//     retry survives only for the clean miss ("rejected");
//     while a clip may still be ingesting it is never
//     re-set; (d) the BINDING verdict is taken after the
//     final field verify, immediately before the Publish
//     phase: re-read the counter, wait out a bounded 120s
//     for an in-flight ingest, or spend ONE repair attach
//     with the same bytes — and that verdict, overriding
//     the early one in both directions, is what rides the
//     posted report. Per-attempt verdicts and a compact
//     counter trace ride the outcome so the next failure
//     explains itself. Still strictly fail-open throughout.
// 43. EDIT-FLOW VIDEO ATTACH (v2.1.88 — Matthew, 2026-11-06;
//     background.js header note 43 carries the worker's
//     side): the create-flow attach of notes 41-42 is
//     structurally beaten — the watched Colorado run read
//     the counter 1/1 in 7s, survived the VIN auto-fill
//     settle, and lost the clip at the "Next" step
//     transition (trace: drops:next); the final step has
//     no video input, so no in-flow repair can exist. The
//     attach therefore ALSO runs as its own job on the
//     surface that keeps videos — the listing's Edit form,
//     where Matthew's hand upload of the same file stuck
//     at once. An attach_video job mirrors the price
//     update's state machine: a strict Selling-page match
//     at the POSTED price (title + price, the delete /
//     price discipline — ambiguity or absence fails closed
//     having touched nothing), the card's ⋯ → Edit entry,
//     an editor phase whose identity gate is the editor's
//     own price field reading back the posted price, the
//     note-42 attach machinery aimed at the edit form
//     (counter-required done, size-scaled budget, never a
//     Remove click, one retry only on a clean miss), Save,
//     and a verify phase that REOPENS the editor and reads
//     the counter back — only that post-save read reports
//     AUTOLAUNCH_JOB_VIDEO_ATTACHED. An editor that
//     already shows a video is a no-op success (nothing is
//     saved; the verify phase re-reads before reporting).
//     Any failure exits without saving if Save was not yet
//     clicked; a saved-but-unproven attach fails with the
//     reel_attach diag on the job row and consumes
//     nothing.
// 44. EDITOR ATTACH: CDP FILE INJECTION + SETTLE BEAT
//     (v2.1.89 — Matthew, 2026-11-06; background.js header
//     note 44 carries the worker's side): the 2.88 desk
//     proof ran the editor attach end to end — the clip
//     verified in the form (done/ever), Update was
//     clicked, and the reopened editor read the counter
//     back at 0 (saved_unproven). A page-level
//     DataTransfer set produces a preview Facebook never
//     turns into a durable upload — photos survive the
//     same mechanism because their pipeline binds each
//     file to a server asset on selection; the video
//     pipeline does not, so the preview dies at the save
//     exactly as it died at the composer's transitions.
//     Matthew's own picker upload of the same file
//     through the same editor persisted at once. So the
//     EDITOR attach (only) now hands the file to the
//     input the way the picker does: the worker saves
//     the reel to a real on-disk path (chrome.downloads)
//     and injects it with DOM.setFileInputFiles over the
//     existing CDP session; the input is marked with a
//     temporary attribute so the worker finds the exact
//     node, and the marker comes off whatever happens.
//     Any failure in that chain falls back to the
//     DataTransfer set for the attempt — fail-open — and
//     the attempt record + the reel_attach diag state
//     which mechanism ran ("mech") and why CDP did not.
//     And before Save may be clicked, a verified attach
//     must now survive a SETTLE BEAT: the counter is
//     polled for a further ~10s and must read >= 1 on
//     every sample (decideAttachSettle) — a clip that
//     drops inside the window is unverified and exits
//     WITHOUT saving, the note-43 rule unchanged. The
//     create-flow attach is byte-untouched: still
//     DataTransfer, still the note-42 discipline.
// 45. CONTACT LINE + CARD-AS-LAST-PHOTO (v2.1.90 — Matthew,
//     2026-11-06; background.js header note 45 carries the
//     worker's side): (a) buildDescription appends the
//     rep's "Call or text {name} · {phone}" as the closing
//     line after the dealership block, through the same
//     pure formatter the worker and the app share — both
//     values on the job or the description is byte-
//     identical to 2.89. (b) When the claim resolved a
//     ready reel whose row carries a card_url, the reel's
//     end-card still joins the listing as its LAST photo:
//     planPhotoAttach caps the dealer photos at 19 so the
//     card never pushes the listing past Facebook's 20,
//     and under 20 it simply appends. The dealer photos
//     attach through the unchanged path and earn photoOk
//     exactly as before; the card attaches AFTERWARDS,
//     strictly fail-open (download or attach failure posts
//     without it), and never counts toward the Photos
//     gate — a car with no dealer photos gains nothing
//     from its card and fails the gate exactly as today.
// 46. EDITOR ATTACH: INGEST DWELL + WATCHDOG TRUCE
//     (v2.1.93 — Matthew, 2026-11-09): on 2026-11-08/09
//     every edit-flow attach failed while listings posted
//     fine. Two witnesses: one clip read counter 1 through
//     the whole settle beat, was saved, and the reopened
//     editor read 0; another sat visibly in the editor
//     while its verdict timed out. Matthew's hand upload
//     of the same file through the same editor stuck and
//     played — the file, the editor, and the save are all
//     fine; the helper was saving while Facebook was
//     still ingesting the upload, and a save raced
//     against ingest drops the clip. And the editor
//     watchdog (120s) was shorter than the attempt's own
//     size-scaled budget (151s+), so healthy attempts were
//     crash-reported mid-poll while their bodies ran on
//     detached. Three changes, attach flow only: (a) the
//     watchdog rises to 560s, above the body's worst-case
//     legitimate wait; (b) the settle beat becomes an
//     INGEST DWELL — Save requires 20 consecutive ~1s
//     samples with counter >= 1, the Remove-video control
//     present, and no loading notice (decideAttachDwell),
//     bounded at 150s, failing WITHOUT saving when the
//     clip drops or the dwell never turns clean; (c) the
//     verify phase gives the reopened editor's counter
//     30s (was 10s) to read back. The create-flow attach
//     is byte-untouched.
// 47. EDITOR ATTACH: THE LONG LEASH (v2.1.94 — Matthew,
//     2026-11-09): the 2.93 drain proved the dwell right
//     and the attempt budget wrong. Of 23 re-queued
//     attaches, the 4 whose ingest finished inside the
//     budget completed end-to-end (2.6-4.7 MB alike); the
//     rest — 1.9 MB clips included — all died on the
//     SAME verdict: timeout, the full 139-172s spent
//     without Facebook finishing the ingest. Size is
//     exonerated; Facebook's ingest latency is simply
//     bursty, and a save (or an exit) before it lands
//     loses the clip — so the editor attempt now waits
//     it out: editAttachBudgetMs gives the EDIT flow
//     300s + 30s/MB capped at 900s (the create flow
//     keeps reelProcessBudgetMs untouched), the editor
//     watchdog rises to 1200s to stay above it, and the
//     attempt poll records its observations (attach_poll)
//     on change and every 30s, so the next slow ingest
//     shows exactly which witness lagged instead of
//     leaving a bare "timeout".
// 48. THE WATCHDOG TRUCE, CORRECTED (v2.1.95 — Matthew,
//     2026-11-09): the long leash collided with an older
//     watchdog. Background slot reconciliation fails a
//     "processing" row once it passes its stale limit —
//     and attach_video was classed with price updates at
//     8 minutes, a limit written when attaches ran ~3.
//     A 2.1.94 attach running its legitimate ~10 minutes
//     (PT10582, 2026-11-09) crossed it mid-flight and was
//     orphan-failed under its own working editor. The
//     fix is in background.js: attach_video now takes
//     the generic 45-minute stale limit it shares with
//     posts (two full editor incarnations worst-case
//     ~42 min); price updates keep their 8 minutes.
//     Nothing in the attach flow itself changed.
// 49. EDITOR ATTACH: THE NO-TAKE WINDOW (v2.1.96 — Matthew,
//     2026-11-10): the WT70017B proof under 2.95 recorded
//     its attempt poll every ~30s for the full ~390s run —
//     count 0, no Remove control, no loading notice, ever.
//     The injected file never registered in the editor at
//     all: a silent no-take, and no budget out-waits it.
//     (TC70045A the same night attached start to finish —
//     the build works when the injection takes.) The edit
//     attempt now watches each injection through a 60s
//     no-take window (decideAttachNoTake): if nothing has
//     EVER attached when the window closes, the file is
//     re-injected ONCE through the alternate mechanism
//     (alternateAttachMech: cdp -> DataTransfer,
//     DataTransfer -> cdp) inside the same attempt and
//     the same budget, with attach_no_take /
//     attach_reinject step notes recording the sequence.
//     A second silent window ends the attempt on a
//     distinct "no_take" verdict instead of "timeout" —
//     fail fast, witness intact; decideReelVerify already
//     retries only "rejected", so a no-take earns no
//     third set. The same day's other suspected failure
//     was re-proven by its own diag: GT26507B's scan FOUND
//     its card (strict:1 via the title search assist,
//     hidden tab and all) and died one step later — the
//     opened menu carried no Edit entry
//     (attach_edit_item_not_found). The scan is therefore
//     untouched in this build; the menu step is the open
//     defect. Dwell, budgets, watchdog, the posting flow,
//     price updates and background.js are all unchanged.
// 50. EDITOR ATTACH: THE MENU LADDER (v2.1.97 — Matthew,
//     2026-11-10): the open defect note 49 named, proven
//     twice from the jobs' own field_diag — GT26507B and
//     FT60111A. In both, the scan FOUND the card (strict:1),
//     the menu click worked, attach_menu_items recorded
//     "Mark as pending | Mark as sold | See details |
//     Report buyer" — and findEditMenuItem found no Edit
//     entry, because the opened menu is a reduced variant
//     (nothing to edit from that surface). openAttachEditor
//     no longer fails on the first empty read: the decision
//     (decideAttachMenuEscalation) walks bounded rungs —
//     RE-READ the open menu for up to ~12s (menus can
//     populate in stages), REOPEN ONCE (Escape, then the
//     same click ladder), then a FALLBACK ENTRY: the
//     stored listing-ID memory's editor URL when one is
//     known for this car, else the card's own
//     /marketplace/item/<id> link — each landing handed to
//     the editor phase, whose identity gates (the price
//     field must read back the POSTED price) stay the only
//     authority; a landing the gate cannot verify fails
//     attach_editor_fallback_unverified rather than
//     proceeding on a guess. Only when every rung comes up
//     empty does the old attach_edit_item_not_found fire,
//     now carrying every rung's observed item list
//     (attach_menu_rungs). The price update's identical
//     first-read fail, the delete flow, the scan, and
//     background.js are all unchanged.

// 51. RICH DESCRIPTIONS (v2.1.98 — Matthew, 2026-11-10;
//     promoted from the rebuild, commit bde99546, into
//     this desk build at his direction — the desk
//     lineage's notes 46-50 are the attach builds, so
//     the feature takes note 51 in both files): the
//     plain one-template description gains
//     the rich emoji format competitor posters use — an
//     emoji spec header, a one-line intro, a HIGHLIGHTS
//     block (scraped claims, then factory packages), and
//     categorized feature sections — fed ONLY by the car's
//     scraped VDP payload (scraped_inventory.vdp_features,
//     captured by the rebuild scraper from the dealer's own
//     vehicle page: its Highlighted Features shortlist, its
//     factory package list, exact-phrase claims matched in
//     the page's own description prose, and the most
//     specific engine/transmission strings the page
//     publishes). GROUNDING RULE: nothing renders that is
//     not in the payload — no invented features, no
//     inferred claims, no fact-asserting blurbs; feature
//     names print plain. The account switch
//     (user_settings.rich_descriptions, default OFF) rides
//     the job as job.richDesc exactly like include_stock;
//     OFF — or ON with no usable payload — and
//     buildDescription's plain path runs BYTE-IDENTICAL to
//     before this feature existed: the rich branch only
//     ever REPLACES the plain text wholesale, it never
//     edits it. Package dollar values are factory OPTION
//     prices, never the car's: packages print as names
//     only, and the pure renderer's final guard refuses
//     the rich text outright if any $ figure other than
//     the advertised price survives. A car whose price
//     state is the dealer's own "call"/"none" (or a
//     non-positive stored price) renders NO Price line at
//     all — the plain template's unconditional "$0" is a
//     plain-path wart the rich path does not repeat. The
//     Mileage / Price / VIN / Stock / CARFAX facts and the
//     mileage-default disclosure print verbatim from the
//     same rows the plain path reads; the contact line
//     keeps the note-45 both-required rule. The renderer
//     is the [PURE-RICHDESC] block below — one text shared
//     byte-for-byte with the worker's share builder and
//     the app's share text, so the three description
//     surfaces can never drift.
// 53. PRICE-UPDATE COMMIT: TRUSTED INPUT (v2.1.100 —
//     Matthew, 2026-11-12): the price editor set the
//     field synthetically (native setter + input/change
//     events) and clicked Save the same way. On the
//     current editor variant that DISPLAYS the new price
//     without Facebook's form state ever adopting it —
//     proven twice on HT70070A (2026-11-11 under 2.98,
//     2026-11-12 under 2.99, the second run watched):
//     the post-save settle read showed the TO price both
//     times while fresh Selling-page loads 25+ minutes
//     later still showed the FROM price, and a hand edit
//     of the same listing committed instantly. The whole
//     price path was audited byte-identical back to
//     2.1.91 (whose editor committed OW26668 live), so
//     the variant moved, not the code. The editor now
//     commits through the trusted CDP pipeline FIRST
//     when the debugger session attaches: a real click
//     into the identity-gated field, select-all +
//     Backspace, Input.insertText of the digits (the
//     rung-3 sequence, aimed at the already-located
//     field — the ladder's own locator early-returns on
//     edit pages), and the save click through the CDP
//     mouse sequence. Attach refused or a read-back miss
//     falls back to the EXACT pre-3.00 sequence (native
//     setter, the escalation ladder, the realistic save
//     click), so variants that commit synthetically keep
//     their path. Nothing else moves: the identity gate,
//     the settle, and the strike-aware grid verify are
//     byte-identical, and only the verify can ever
//     declare the edit applied — a commit that does not
//     land still fails the job, now with a
//     price_commit_path breadcrumb (cdp+cdp /
//     synthetic+realistic) naming the path that ran.
//     The path choice is the pure priceCommitPath in
//     [PURE-PRICE-COMMIT] below.
//
// 54. §4E IDENTITY FOR PRICE + DELETE (v2.1.130 —
//     Matthew, 2026-11-16; failure-recovery spec §4E,
//     decided 2026-11-15): identity is the car's VIN
//     or stock number, never the price it happens to
//     show. PRICE: the editor gate no longer demands
//     the field read back the FROM price — that gate
//     false-failed every listing whose price had
//     already moved (the Crosstrek, the Sentra,
//     FT60541A). The editor must now prove it is THIS
//     car — the VIN or stock number in the listing's
//     own description text (listingIdentityInText) —
//     and then takes the TO price whatever the field
//     currently reads. No readable identity aborts
//     (price_identity_unreadable) unless the editor
//     was reached through the VIN's own listing-
//     address memory; a proven DIFFERENT car aborts
//     as price_update_wrong_listing, as before. The
//     listing phase runs the search assist
//     stock-first (the spec's locator order: memory
//     → stock → title → settled scan) and narrows
//     twin ambiguity by the memory ID before
//     failing. The verify keeps its strict fast path
//     and gains an identity verdict behind it: this
//     car's own card (memory ID, or the unique title
//     card under the stock render) reading the TO
//     price settles success even when a twin keeps
//     the FROM count non-zero. DELETE: the strict
//     title+price match is now a fast path, not the
//     identity — when it does not return exactly one
//     card, deleteIdentityResolve aims by the memory
//     ID or by a unique title card under the stock-
//     filtered render (the Nautilus case: price
//     moved, one car, delete it); the goal-achieved
//     branch is untouched, and a job with no price,
//     VIN, stock or memory still deletes nothing.
//     The guardrail survives both flows: identity
//     unreadable and no saved address means fail
//     safe, change nothing.
//
// 55. CUSTOM PHOTOS LEAD (v2.1.131 — Matthew,
//     2026-11-16): photoUrls() emits the rep's own
//     custom_photo_urls FIRST, ahead of the dealer
//     feed's photos. A dealer's feed often carries
//     only factory stock art (e.g. /assets/stock/
//     renders) — usable, but not the actual vehicle.
//     When the rep has added real photos, the first
//     one becomes the listing's cover and the real
//     photos lead; dealer photos follow in their
//     original order. Dedupe and the 20-photo cap
//     are unchanged, and cars without custom photos
//     produce the exact list they did before.


(async function () {
  const stored = await chrome.storage.local.get([
    "current_posting_job", "autolaunch_confirm_mode", "al_sweep390_job"
  ]);
  const job = stored.current_posting_job;
  // Job heartbeat FIRST (v2.1.206, background header note
  // 112): installed here, immediately after the slot read —
  // before the reconcile / verify / sweep / locator hooks,
  // the car guard and the page guards below — so EVERY
  // incarnation that finds a live job in the slot stamps
  // lastAliveAt while it works, including incarnations the
  // hooks consume (a locator read on an item page) and
  // ones standing on off-Selling pages the guards would
  // have turned away. In 2.1.205 the beat installed only
  // past the routing guards, and the sweep hook sat above
  // even that: an armed sweep token ate the incarnation
  // before the beat existed, the run never stamped itself
  // alive, and the watchdog orphaned it on claim age
  // alone. The beat's discipline is unchanged from note
  // 111: it only MUTATES the slot that is still there and
  // still this job — never resurrecting a cleared or
  // superseded slot — and the first beat that finds the
  // slot gone or moved on clears the timer, so the
  // heartbeat dies with the job. The immediate first beat
  // also covers short runs: a script alive at all has
  // stamped itself before any watchdog cycle can judge it.
  const heartbeatQueueId406 = job && job.queueId ? job.queueId : null;
  let heartbeat406 = null;
  if (heartbeatQueueId406) {
    // Progress layer (v2.1.207, background header note
    // 113): the beat also maintains job.lastProgressAt,
    // the stamp the watchdog's new progress clock reads.
    // The flows already persist every genuine step into
    // the slot itself — the priceUpdate / attachVideo
    // stageAt stamps, the post flow's verifyPublished
    // tries, locator phases, nav-recovery counters — so
    // the slot's flow-owned state changing IS the run
    // advancing, and a slot that never changes belongs
    // to a wedged run however healthy its heartbeat
    // looks. The snapshot excludes the beat's own stamps
    // and the worker's bookkeeping (orphanRecovery,
    // phase reloads), and the baseline rides its own
    // storage key so it survives incarnations: a tab
    // reload that changes nothing stamps nothing.
    const PROGRESS_SNAP_SKIP407 = ["lastAliveAt", "lastProgressAt",
      "orphanRecovery", "phaseReloads", "phaseReloadStage"];
    const progressSnap407 = slot => {
      try {
        const keys = Object.keys(slot || {})
          .filter(k => PROGRESS_SNAP_SKIP407.indexOf(k) === -1).sort();
        const out = {};
        for (const k of keys) out[k] = slot[k];
        return JSON.stringify(out);
      } catch (e) { return null; }
    };
    const beat406 = () => {
      try {
        chrome.storage.local.get(["current_posting_job"], stored406 => {
          try {
            if (chrome.runtime.lastError) { clearInterval(heartbeat406); return; }
            const slot406 = stored406 && stored406.current_posting_job;
            if (!slot406 || slot406.queueId !== heartbeatQueueId406) {
              clearInterval(heartbeat406);
              try { chrome.storage.local.remove(["al_progress_base407"]); } catch (e) {}
              return;
            }
            slot406.lastAliveAt = new Date().toISOString();
            // Progress bookkeeping rides the same beat:
            // compare the slot's flow-owned snapshot with
            // the stored baseline — a difference, or a
            // baseline belonging to another job (a fresh
            // claim baselines as progress zero), stamps
            // lastProgressAt and re-baselines. Fail-open
            // throughout: on any error the liveness stamp
            // still lands, exactly as .206.
            const writeSlot406 = () => {
              chrome.storage.local.set({ current_posting_job: slot406 }, () => {
                void chrome.runtime.lastError;
              });
            };
            try {
              chrome.storage.local.get(["al_progress_base407"], baseRes407 => {
                try {
                  if (!chrome.runtime.lastError) {
                    const base407 = baseRes407 && baseRes407.al_progress_base407;
                    const snap407 = progressSnap407(slot406);
                    if (snap407 !== null &&
                        (!base407 || base407.queueId !== heartbeatQueueId406 ||
                         base407.snap !== snap407)) {
                      slot406.lastProgressAt = new Date().toISOString();
                      chrome.storage.local.set({
                        al_progress_base407: { queueId: heartbeatQueueId406, snap: snap407 }
                      }, () => { void chrome.runtime.lastError; });
                    }
                  }
                } catch (e) { /* fail-open: liveness still lands below */ }
                writeSlot406();
              });
            } catch (e) { writeSlot406(); }
          } catch (e) { clearInterval(heartbeat406); }
        });
      } catch (e) { clearInterval(heartbeat406); }
    };
    heartbeat406 = setInterval(beat406, 60 * 1000);
    beat406();
  }
  // [RECONCILE-336-HOOK-BEGIN] — reconciliation sweep
  // (v2.1.136, header note 86): a sweep job carries no
  // car, so it is routed BEFORE the car guard below and
  // runs entirely inside runReconcileSweep336 (this
  // file) — scroll, open, read; never a click on any
  // control, never a stamp touched.
  if (job && job.action === "reconcile") {
    await runReconcileSweep336(job);
    return;
  }
  // [RECONCILE-336-HOOK-END]
  // [VERIFY-342-HOOK-BEGIN] — verify_listing
  // (v2.1.142, header note 92): Luna Repairs' read-only
  // ground-truth job carries a car identity but no
  // posting intent, so it routes beside reconcile,
  // before the car guard below, and runs entirely
  // inside runVerifyListing342 — locate, VIN-confirm,
  // read; never a click on any control.
  if (job && job.action === "verify_listing") {
    await runVerifyListing342(job);
    return;
  }
  // [VERIFY-342-HOOK-END]
  // [SWEEP-390-HOOK-BEGIN] — Marketplace reconciliation
  // sweep (v2.1.190, header note 99): the worker arms a
  // sweep by writing al_sweep390_job — never the job
  // slot, because a sweep is not a queue job and must
  // never hold one — and this tab's incarnations run it
  // phase by phase. Read-only: walk, read, report.
  // (v2.1.206, background header note 112): the hook now
  // stands down twice. An arm whose startedAt is older
  // than the TTL is ignored — a leftover from a runner
  // that died without a finish; on 2026-12-14 one sat
  // armed for ~37 hours and ate every incarnation on
  // every Facebook tab, jobs and orphan-recovery scans
  // alike. (The worker clears stale arms in its poll
  // cycle too; this check keeps one inert between
  // cycles.) And the sweep yields to a live job: when
  // the slot holds a queue job, this incarnation is the
  // job's and the routing below decides its work — the
  // sweep waits for an incarnation of its own.
  const SWEEP390_TOKEN_TTL_MS406 = 15 * 60 * 1000;
  const sweepJob406 = stored.al_sweep390_job;
  const sweepFresh406 = !!(sweepJob406 && sweepJob406.token &&
    typeof sweepJob406.startedAt === "number" &&
    Date.now() - sweepJob406.startedAt < SWEEP390_TOKEN_TTL_MS406);
  if (sweepFresh406 && !(job && job.queueId)) {
    await runMarketplaceSweep390(sweepJob406);
    return;
  }
  // [SWEEP-390-HOOK-END]
  // [LOCATOR-354-HOOK-BEGIN] — the fallback locator's
  // read steps (v2.1.154, header note 94): a locator
  // state in "read" phase owns this incarnation — read
  // the candidate's VIN, advance, and when the outcome
  // is filed navigate back to Selling, where the owning
  // flow's own hook consumes it. A filed outcome caught
  // off the Selling/edit surfaces (the tab was left on
  // a candidate page) routes home so the flow's routing
  // can proceed. Delete and price jobs only; verify
  // keeps its own runner.
  if (job && (job.action === "delete" || job.action === "update_price")) {
    const loc354 = await locator354StateFor(job);
    if (loc354 && loc354.phase === "read") {
      if (await runLocator354Read(loc354, job)) return;
    } else if (loc354 && loc354.phase === "done" &&
        !/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href) &&
        !/facebook\.com\/(marketplace\/edit|edit\/listing)/.test(window.location.href)) {
      try { window.location.href = "https://www.facebook.com/marketplace/you/selling"; } catch (e) {}
      return;
    }
  }
  // [LOCATOR-354-HOOK-END]
  if (!job || !job.car) return;

  const { queueId, car } = job;

  // Dealership identity for the description's closing block
  // (v2.1.42): the worker reads user_settings.dealership_name /
  // dealership_address at claim time and carries both on the job
  // payload, exactly like fullAuto below. Either may be empty —
  // buildDescription appends whatever exists and never blocks the
  // post on a missing identity.
  const dealershipName = typeof job.dealershipName === "string" ? job.dealershipName.trim() : "";
  const dealershipAddress = typeof job.dealershipAddress === "string" ? job.dealershipAddress.trim() : "";
  // Listing-ID presence for the menu ladder (v2.1.97,
  // header note 50): unpacked beside listingMemory (line
  // ~1119) but consumed up here — const hoisting (TDZ)
  // would throw if the ladder read listingMemory across
  // its declaration, so the boolean is bound early from
  // the job payload directly.
  const hasListingId = !!(job.listingMemory &&
    typeof job.listingMemory.listingId === "string" && job.listingMemory.listingId);

  // Rep contact pair (v2.1.90, header note 45): the worker
  // reads user_settings.rep_display_name / rep_phone at claim
  // time and carries both on the job payload, exactly like
  // the dealership identity above. buildDescription appends
  // the "Call or text" closing line only when BOTH are
  // present; blank is the pre-feature behavior.
  const repName = typeof job.repName === "string" ? job.repName.trim() : "";
  const repPhone = typeof job.repPhone === "string" ? job.repPhone.trim() : "";
  // WHY BUY bullets (v2.1.194, JT format): the worker reads
  // user_settings.why_buy_bullets at claim time and carries
  // them on the job payload, exactly like the rep pair above.
  const whyBuyBullets = Array.isArray(job.whyBuyBullets) ? job.whyBuyBullets : [];

  // Stock-number preference (v2.1.43): the worker reads
  // user_settings.include_stock at claim time and carries it on the
  // job payload, exactly like the dealership identity above. On,
  // buildDescription adds a "Stock #:" line under the VIN; off (or
  // absent on an older job), the description is unchanged.
  const includeStock = job.includeStock === true;
  // Rich descriptions (v2.1.98, header note 51): the
  // account switch, carried exactly like include_stock.
  const richDesc = job.richDesc === true;

  // Intro video (v2.1.53, header note 27): the worker resolved
  // the user's preference at claim time and carried the clip on
  // the job payload, exactly like the dealership identity above.
  // Absent (preference off, library empty, lookup failed) means
  // the fill below never touches the video control — the post is
  // byte-identical to before this version.
  const introVideo = (job.introVideo && typeof job.introVideo.url === "string" &&
    job.introVideo.url) ? job.introVideo : null;

  // Card-as-last-photo (v2.1.90, header note 45): when the
  // claim resolved a poster reel, the worker rides its
  // record on the job — and since 2.90 the record carries
  // the reel's end-card still URL (qa.card_url at render
  // time). The post flow appends it as the listing's last
  // photo; absent (no reel, or a reel rendered before
  // cards existed) the photo set is exactly the dealer set.
  const reelCardUrl = (job.reel && typeof job.reel.cardUrl === "string" &&
    job.reel.cardUrl.trim()) ? job.reel.cardUrl.trim() : "";

  // Ready-only gate (v2.1.118, background note 69): the
  // worker marks a flagged job whose poster reel rides
  // with job.reelGate; this fill enforces the same rule —
  // the clip must verifiably land or the post never
  // submits. Ungated jobs never read the flag.
  const reelGate = job.reelGate === true && !!job.reel &&
    job.reel.source === "poster";

  // Post-with-video (v2.1.148, header note 95): the
  // worker staged this job's media and suppressed the
  // introVideo slot — the create flow below feeds the
  // staged photos + reel through the composer's own
  // controls and waits out the video gate before the
  // step walk. Absent = the flow is exactly .147's.
  // [PWV348-UNPACK-BEGIN]
  const pwv348 = (job.postWithVideo && job.postWithVideo.staged === true &&
    job.reel) ? job.postWithVideo : null;
  let pwv348PhotosDone = false;
  // [PWV348-UNPACK-END]

  // Share details text (v2.1.56, header note 30): the worker
  // carries the queue row's share_text on share jobs, and the
  // share flow must place it in the share composer before
  // confirming. Absent (a row queued before the column
  // existed, or a producer that could not build it) the share
  // fails honestly rather than posting a bare listing.
  const shareText = typeof job.shareText === "string" ? job.shareText : "";

  // Price update (v2.1.62, header note 35): the worker carries
  // the FROM price (what the listing still shows) and the TO
  // price (what the editor sets) on update_price jobs only.
  const updateFromPrice = job.updateFromPrice != null ? Number(job.updateFromPrice) : null;
  const updateToPrice = job.updateToPrice != null ? Number(job.updateToPrice) : null;

  // Edit-flow video attach (v2.1.88, header note 43): the
  // worker carries the POSTED price (the strict matcher's
  // target) and the resolved poster reel on attach_video
  // jobs only.
  const attachPostedPrice = job.attachPostedPrice != null ? Number(job.attachPostedPrice) : null;
  const attachReel = (job.attachReel && typeof job.attachReel.url === "string" &&
    job.attachReel.url) ? job.attachReel : null;

  // Listing-ID memory (2.91 build, Design A): the worker
  // resolved the stored Facebook listing ID for this car at
  // claim time and carried it on update_price / attach_video
  // jobs. When an editor-URL pattern rides along, the
  // listing phases may navigate straight to the editor
  // instead of scanning the Selling list. Absent (never
  // harvested, or cleared after a failed attempt) the job
  // runs exactly as before.
  const listingMemory = (job.listingMemory &&
    typeof job.listingMemory.listingId === "string" && job.listingMemory.listingId)
    ? job.listingMemory : null;

  // ---- job routing (v2.1.4, header notes 14–15) -----------------------
  // This script is injected on BOTH the create pages and the selling
  // page now. A delete job runs only on the selling page; a post job
  // runs only on the create pages. Without the guards, a leftover job
  // of one kind would fire its routine on the other kind's page.
  const jobAction = job.action === "delete" ? "delete"
    : job.action === "share" ? "share"
    : job.action === "update_price" ? "update_price"
    : job.action === "attach_video" ? "attach_video" : "post";
  const pageUrl = window.location.href;
  if ((jobAction === "delete" || jobAction === "share") &&
      !/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(pageUrl)) return;
  // A price-update job lives on the Selling page AND on the
  // listing edit page (v2.1.62): the ⋯ menu's Edit entry may
  // navigate, and the stored job's phase marker carries the
  // flow across. Anywhere else is not this job's room.
  // 3.21 (background note 72): ONE more room — a gate-chain
  // attach mid-listing-check belongs on the live listing
  // page (/marketplace/item/<id>), where its verdict is read.
  if ((jobAction === "update_price" || jobAction === "attach_video") &&
      !/facebook\.com\/marketplace\/(you\/(selling|dashboard)|edit)/.test(pageUrl) &&
      !(jobAction === "attach_video" && job.gateChain === true &&
        job.attachVideo && job.attachVideo.listingCheck === "pending" &&
        (/facebook\.com\/marketplace\/item\//.test(pageUrl) ||
         !!job.attachVideo.listingId))) return;
  // A post job normally lives only on the create pages — EXCEPT a
  // job in post-publish verification (v2.1.7, header note 18): its
  // tab was navigated to the Selling page to settle posted-vs-not
  // actively, and this script must be allowed to run there (and on
  // the create pages, where the verify routine routes it back).
  if (jobAction === "post" && !job.verifyPublished &&
      !/facebook\.com\/marketplace\/create\//.test(pageUrl)) return;

  // Job heartbeat: installed at the TOP of this IIFE,
  // immediately after the slot read (v2.1.206, background
  // header note 112) — by the time routing reaches this
  // point the beat is already running. There is
  // deliberately no second install here: exactly one
  // heartbeat per incarnation.

  // Full Auto (v2.1.4): job.fullAuto is the user's
  // user_settings.full_auto_enabled, read by the worker at claim time.
  // True turns confirm mode OFF — the filler clicks Publish itself.
  // Absent/false keeps the long-standing default: confirm mode unless
  // the chrome.storage override says otherwise.
  const fullAuto = job.fullAuto === true;
  const confirmMode = !fullAuto && stored.autolaunch_confirm_mode !== false; // default ON

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const humanPause = () => sleep(900 + Math.random() * 1600);

  // ---- visible status banner -------------------------------------------
  const banner = document.createElement("div");
  // The id matters beyond styling (v2.1.9, header note 19b): the
  // banner's own text names the car ("Looking for your <title>
  // listing…"), and listingCardsIn excludes this element by id —
  // otherwise the title-only scan matches OUR OWN banner on an
  // empty selling page and vetoes the goal-achieved delete.
  banner.id = "autolaunch-status-banner";
  banner.style.cssText =
    "position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#1d4ed8;" +
    "color:#fff;font:600 14px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;" +
    "padding:10px 16px;text-align:center;box-shadow:0 2px 12px rgba(0,0,0,.3)";
  document.documentElement.appendChild(banner);
  const say = (text, color) => {
    banner.textContent = "AutoLaunch: " + text;
    if (color) banner.style.background = color;
  };

  // The car's banner identity (v2.1.79, header note 40):
  // the failure banner and every flow's opening banner
  // name the car — stock number + year/make/model — so a
  // screenshot of a stopped tab says WHICH car stopped
  // (Matthew, 2026-11-05, over a stack of identical
  // failure tabs: "i dont know what vehicle it was").
  const carBannerLabel = (() => {
    const stockRaw = car && (car.stock_num != null && String(car.stock_num).trim()
      ? car.stock_num : car.stock_number);
    const stock = stockRaw != null ? String(stockRaw).trim() : "";
    const title = `${(car && car.year) || ""} ${(car && car.make) || ""} ${(car && car.model) || ""}`.trim();
    return [stock, title].filter(Boolean).join(" · ");
  })();
  const sayJobStart = text =>
    say(text + (carBannerLabel ? " — " + carBannerLabel : "") + "…");

  const report = async (type, payload) => {
    // Search-assist hygiene (v2.1.78, header note 38): every
    // flow ends here — fail() reports through this too — and
    // no flow may leave the Selling list filtered by its own
    // search. Best-effort and DOM-only; on pages without the
    // listings search box (create, edit) it is a no-op.
    await clearListingsSearch();
    // The video attach verdict rides every posted report
    // (v2.1.86, header note 41): the worker gates reel
    // consumption on it. Absent (the attach never ran, or a
    // non-post report) the payload is exactly as before.
    const outPayload = (type === "AUTOLAUNCH_JOB_POSTED" && reelAttachOutcome)
      ? Object.assign({}, payload || {}, { reelAttach: reelAttachOutcome })
      : (payload || {});
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(Object.assign({ type, queueId }, outPayload), () => {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch (e) { resolve(); }
    });
  };
  // fail(bannerText) or fail(bannerText, storedReason) — the stored
  // reason defaults to the banner text, but machine-readable reasons
  // (fields_unfilled:…) can differ from the human wording.
  const fail = async (bannerText, storedReason, failDetail) => {
    // Listing-memory editor fallback (2.91 build, Design A):
    // a job that reached the editor via the stored listing
    // ID and failed THERE is not failed yet — the memory is
    // cleared and the flow restarts at the listing phase,
    // once. Scoped to the editor phase exactly (the stage
    // marker still reads "edit"); listing and verify
    // failures, and every non-memory job, fall through to
    // the ordinary failure below, unchanged.
    if (await tryListingMemoryFallback()) return;
    // [PRICE-RECOVERY-338-HOOK-BEGIN] — escalation ladder
    // (v2.1.138, header note 88): a final-attempt price
    // failure with the old price proven live converts to
    // the VIN-verified delete + fresh repost instead of
    // failing. Inert for every other job, every non-final
    // failure, and every failure without identity-grade
    // proof of the old price.
    if (await tryPriceEscalation338(bannerText)) return;
    // [PRICE-RECOVERY-338-HOOK-END]
    await cdpDetach(); // a trusted-input session never outlives its job
    // [PWV350-BANNER-BEGIN] — the finish banner follows
    // the real settle outcome (v2.1.150). A pwv gate
    // abort's projected settle rides the job record
    // (gateSettle350, written at claim from the row's
    // abort count via the worker's own settle rule): a
    // re-hold says held-and-retry, a final retry says
    // FAILED. Every other stop keeps its exact sentence.
    const gateAbort350 = job && job.pwvGate348 === true &&
      typeof storedReason === "string" &&
      storedReason.indexOf("reel_gate_abort") === 0;
    // [DELETE-BANNER-354-BEGIN] — the delete path
    // joins the banner-truth rule (v2.1.154, header
    // note 94): a delete whose row the worker will
    // settle back to pending (env-deferred, or the one
    // list_never_grew retry) is NOT a failure, and the
    // banner says so — on 2026-11-18 a delete that had
    // deferred announced "marked FAILED" and the owner
    // went hunting for a failure that never happened.
    // The projection is the pure decider over the facts
    // held here: a corroborated starvation note in this
    // run's own diagnostics, the stored reason, and the
    // worker's retry eligibility projected at claim
    // time (deleteSettle354). Every other action keeps
    // its exact sentence.
    const deleteBanner354 = jobAction === "delete"
      ? decideDeleteBanner354({
          starved: jobDiags.some(d => d && d.field === "env_starvation" &&
            typeof d.note === "string" && d.note.indexOf("env_starved:") === 0),
          reason: typeof storedReason === "string" ? storedReason : "",
          neverGrewRetry: !!(job && job.deleteSettle354 === "retry")
        })
      : null;
    // [DELETE-BANNER-354-END]
    const stopSuffix350 = jobAction === "attach_video"
      ? " The listing itself is live — only the video attach was marked FAILED in your queue."
      : deleteBanner354
        ? deleteBanner354.suffix
        : gateAbort350
          ? (job.gateSettle350 === "failed"
            ? " This car was marked FAILED in your queue, not posted."
            : " The car stays held and will retry (post-with-video rule).")
          : " This car was marked FAILED in your queue, not posted.";
    say("Stopped — " + (carBannerLabel ? carBannerLabel + " — " : "") +
      bannerText + stopSuffix350, "#b91c1c");
    // [PWV350-BANNER-END]
    // The per-field forensic records ride THIS message (v3.1): the
    // worker writes them into the queue row's error_message, where
    // they can be read from the database. jobDiags is declared with
    // the ladder state below and filled by recordFieldDiagnostic —
    // fail() only ever runs after those declarations execute.
    // Cross-phase records (2.91 build): breadcrumbs an earlier
    // incarnation of THIS job stashed on the stored job (the
    // price editor's save evidence) ride in front, de-duplicated
    // against this incarnation's own array — a failure that
    // surfaces in the verify phase must not lose what the
    // editor phase already proved.
    const crossDiags = Array.isArray(job.crossPhaseDiags) ? job.crossPhaseDiags : [];
    const ownKeys = new Set(jobDiags.map(d =>
      [d && d.field, d && d.note, d && d.readBack].join("|")));
    const mergedDiags = crossDiags.filter(d => d &&
      !ownKeys.has([d.field, d.note, d.readBack].join("|")))
      .concat(jobDiags.slice());
    // [PRICE-DIAG-391-BEGIN] — when a caller supplies
    // the failure detail (the price/attach editor flows
    // always do), it rides the diags as its own record —
    // banner (the specific reason) + stage + detail — so
    // a price failure whose incarnation recorded no step
    // notes can no longer land with an EMPTY
    // error_message (PT10576 / FT70002B, 2026-12-04).
    const failDiag391 = (typeof failDetail === "string" && failDetail)
      ? [{ field: typeof storedReason === "string" ? storedReason : "fail",
           element: null, rungsAttempted: [], readBack: "",
           expected: null, cdpError: null,
           note: String(bannerText || "").slice(0, 160),
           detail: failDetail.slice(0, 200) }]
      : [];
    const mergedDiags391 = failDiag391.concat(mergedDiags);
    // [PRICE-DIAG-391-END]
    await report("AUTOLAUNCH_JOB_FAILED", {
      reason: storedReason || bannerText,
      diags: mergedDiags391
    });
  };
  // [PWV380-DEFERFN-BEGIN] — the fronting
  // deferral's content side (v2.1.180): the idle
  // gate closed at the video step, so this post
  // does not run now. This is NOT a failure — no
  // fail(), no banner of failure, no stored
  // reason. A calm note on the tab, the CDP
  // session ends with the job as always, and a
  // dedicated report lets the worker settle the
  // row back to pending untouched (status-only:
  // no abort counter, no hold text, no error).
  const deferFront380 = async (outcome380) => {
    await cdpDetach();
    say("Postponed — " + (carBannerLabel ? carBannerLabel + " — " : "") +
      "you're working at this desk, so the video post waits. It runs on its own when the desk is idle or you're on Facebook.", "#b45309");
    await report("AUTOLAUNCH_JOB_DEFERRED380", {
      policy: (outcome380 && outcome380.frontPolicy380) || null
    });
  };
  // [PWV380-DEFERFN-END]
  const failUnfilled = async names => {
    await fail(
      "could not fill: " + names.join(", ") + ".",
      "fields_unfilled:" + names.join(",")
    );
  };

  // ---- pure verification helpers ---------------------------------------
  // [PURE-VERIFY-BEGIN] — extracted and unit-exercised by the test
  // harness; keep these free of DOM/chrome references (element-likes in,
  // values out).
  function normText(v) {
    return String(v == null ? "" : v).trim().toLowerCase().replace(/\s+/g, " ");
  }
  function extractValue(el) {
    if (!el) return "";
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "SELECT") {
      const opts = el.options || [];
      for (let i = 0; i < opts.length; i++) {
        if (opts[i].selected) return String(opts[i].text || opts[i].value || "");
      }
      return String(el.value || "");
    }
    if (typeof el.value === "string") return el.value;
    if (typeof el.value === "number") return String(el.value);
    return String(el.textContent || "");
  }
  function moneyNumber(v) {
    const n = parseFloat(String(v == null ? "" : v).replace(/[^0-9.\-]/g, ""));
    return isNaN(n) ? null : n;
  }
  function valueMatches(actual, expected, kind) {
    if (expected == null || expected === "") return true; // nothing to prove
    if (kind === "year") {
      const a = String(actual || "").replace(/\D/g, "");
      const e = String(expected).replace(/\D/g, "");
      return a !== "" && a === e;
    }
    if (kind === "price" || kind === "number") {
      const a = moneyNumber(actual), e = moneyNumber(expected);
      return a !== null && e !== null && a === e;
    }
    if (kind === "contains") {
      return normText(actual).includes(normText(expected));
    }
    const a = normText(actual), e = normText(expected);
    if (!a || !e) return false;
    return a === e || a.includes(e) || e.includes(a);
  }
  // spec: [{ name, kind, expected, read(), refill() }] — read every field;
  // the mismatches get ONE refill each, then a re-read. Resolves to the
  // names still missing/wrong. This is the verify-or-report core.
  async function verifyFieldsWithRefill(spec) {
    const first = {};
    for (const f of spec) {
      try { first[f.name] = f.read(); } catch (e) { first[f.name] = ""; }
    }
    const bad = spec.filter(f => !valueMatches(first[f.name], f.expected, f.kind));
    for (const f of bad) {
      try { await f.refill(); } catch (e) { /* re-read decides */ }
    }
    const missing = [];
    for (const f of bad) {
      let now = "";
      try { now = f.read(); } catch (e) { now = ""; }
      if (!valueMatches(now, f.expected, f.kind)) missing.push(f.name);
    }
    return missing;
  }
  function vehicleTypeCandidates(carLike) {
    const hay = normText(
      (carLike.body_type || carLike.body_style || "") + " " +
      (carLike.make || "") + " " + (carLike.model || ""));
    if (hay.includes("motorcycle")) return ["Motorcycle"];
    if (hay.includes("rv") || hay.includes("camper")) return ["RV/Camper", "RV", "Camper"];
    if (hay.includes("trailer")) return ["Trailer"];
    if (hay.includes("boat")) return ["Boat"];
    // Cars, SUVs and pickups all live under Facebook's Car/Truck type.
    return ["Car/Truck", "Car", "Truck"];
  }
  function bodyStyleCandidates(carLike) {
    const raw = normText(carLike.body_style || carLike.body_type || "");
    const model = normText(carLike.model || "");
    const has = s => raw.includes(s) || model.includes(s);
    if (has("pickup") || has("truck")) return ["Pickup truck", "Truck", "Pickup"];
    if (has("suv") || has("crossover")) return ["SUV", "Crossover"];
    if (has("sedan")) return ["Sedan"];
    if (has("coupe")) return ["Coupe"];
    if (has("hatchback")) return ["Hatchback"];
    if (has("convertible")) return ["Convertible"];
    if (has("minivan")) return ["Minivan", "Van"];
    if (has("van")) return ["Van"];
    if (has("wagon")) return ["Wagon"];
    return raw ? [String(carLike.body_style || carLike.body_type)] : [];
  }
  function cleanTitleWanted(jobLike, carLike) {
    const settings = (jobLike && jobLike.settings) || {};
    if (settings.include_clean_title !== undefined) return !!settings.include_clean_title;
    if (carLike.include_clean_title !== undefined) return !!carLike.include_clean_title;
    if (carLike.clean_title === true) return true;
    if (typeof carLike.title_status === "string" &&
        normText(carLike.title_status).includes("clean")) return true;
    return false;
  }
  // [PURE-VERIFY-END]

  // [PURE-LADDER-BEGIN] — extracted and unit-exercised by the test
  // harness alongside the verify helpers; keep these free of DOM/chrome
  // references (element-likes and plain values in, plain values out).
  function keyEventInitForChar(ch) {
    let code = "";
    if (/[a-zA-Z]/.test(ch)) code = "Key" + ch.toUpperCase();
    else if (/[0-9]/.test(ch)) code = "Digit" + ch;
    else if (ch === " ") code = "Space";
    return { key: ch, code };
  }
  // The per-character event flurry of rung 2, as data: for each char —
  // keydown, keypress, beforeinput, input, keyup (the order a real
  // keystroke produces, and the one per-keystroke validators expect).
  function typingEventPlan(text) {
    const plan = [];
    for (const ch of String(text)) {
      const init = keyEventInitForChar(ch);
      plan.push({ type: "keydown", key: init.key, code: init.code });
      plan.push({ type: "keypress", key: init.key, code: init.code });
      plan.push({ type: "beforeinput", inputType: "insertText", data: ch });
      plan.push({ type: "input", inputType: "insertText", data: ch });
      plan.push({ type: "keyup", key: init.key, code: init.code });
    }
    return plan;
  }
  // Forensic snapshot of a field element for the failure log.
  function describeElement(el) {
    if (!el) return { tag: null, type: null, role: null, ariaLabel: null, outerHTML: null };
    const get = n => (typeof el.getAttribute === "function" ? el.getAttribute(n) : null);
    return {
      tag: String(el.tagName || "").toLowerCase() || null,
      type: get("type"),
      role: get("role"),
      ariaLabel: get("aria-label"),
      outerHTML: String(el.outerHTML || "").slice(0, 200) || null
    };
  }
  // The CDP wire protocol with the background worker, as data.
  function buildCdpAttach() { return { action: "attach" }; }
  function buildCdpDetach() { return { action: "detach" }; }
  function buildCdpClick(x, y) { return { action: "click", x, y }; }
  function buildCdpClickSeq(x, y) { return { action: "clickSeq", x, y }; }
  function buildCdpInsertText(text) { return { action: "insertText", text: String(text) }; }
  function buildCdpKey(key, code, opts) {
    const cmd = { action: "key", key: String(key), code: String(code || key) };
    if (opts && opts.text) cmd.text = String(opts.text);
    if (opts && opts.modifiers) cmd.modifiers = Number(opts.modifiers) || 0;
    return cmd;
  }
  // [PURE-LADDER-END]

  // [PURE-LOCATE-BEGIN] — extracted and unit-exercised by the test
  // harness alongside the verify helpers; keep these free of
  // chrome/fetch references (element-likes in, plain values out —
  // parentElement / childNodes / nodeType / tagName / getAttribute /
  // textContent are the only surface used). See header note 12: on
  // Facebook's current variant the label of Year/Make/Model/Price is
  // SIBLING TEXT inside a container div, not an attribute of the
  // control, so location must be able to read the container.
  // Does a subtree contain a form control? (Manual walk, node-capped,
  // so a label-ish child can be recognised by having none.)
  function subtreeHasFormControl(root, cap) {
    let seen = 0;
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (!n || seen++ > (cap || 250)) continue;
      const tag = String(n.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
      if (typeof n.getAttribute === "function") {
        const role = n.getAttribute("role");
        if (role === "combobox" || role === "textbox" || role === "listbox") return true;
      }
      const kids = n.childNodes || [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return false;
  }
  // The label-ish child of a container: its first element child whose
  // subtree holds NO form control and whose text is short (1..40
  // chars) — Facebook renders field labels as exactly such an
  // element. A control-bearing first element child is decisive: the
  // label is not here (""), never a deeper sibling's text.
  function labelishChildText(container) {
    const kids = (container && container.childNodes) || [];
    for (let i = 0; i < kids.length; i++) {
      const n = kids[i];
      if (!n || n.nodeType !== 1) continue;
      if (subtreeHasFormControl(n)) return "";
      const t = String(n.textContent || "").trim();
      return t.length >= 1 && t.length <= 40 ? t : "";
    }
    return "";
  }
  // A container's leading text: its first non-empty text node, else
  // its label-ish child. Deliberately NOT the container's whole
  // textContent — that would make every ancestor "labelled" with
  // whatever field happens to be listed first inside it.
  function containerLeadingText(container) {
    if (!container) return "";
    const kids = container.childNodes || [];
    for (let i = 0; i < kids.length; i++) {
      const n = kids[i];
      if (!n) continue;
      if (n.nodeType === 3) {
        const t = String(n.nodeValue || "").trim();
        if (t) return t.slice(0, 60);
        continue;
      }
      if (n.nodeType === 1) break; // element children: helper below
    }
    return labelishChildText(container);
  }
  // The label a container gives its field: climb up to 5 ancestors
  // and take the first non-empty leading text. The field's own
  // wrapper is met first, so a shared form-group higher up only
  // labels a field when no closer container does.
  function containerLabel(el) {
    let node = el;
    for (let depth = 0; depth < 5 && node; depth++) {
      node = node.parentElement;
      if (!node) break;
      const t = containerLeadingText(node);
      if (t) return t;
    }
    return "";
  }
  // A container text labels a field when it EQUALS a keyword or
  // STARTS with it at a word boundary ("Price" ✓, "Price in USD" ✓,
  // "Priceless" ✗). Case-insensitive via normText.
  function labelTextMatches(text, keywords) {
    const lt = normText(text);
    if (!lt) return false;
    return (keywords || []).some(k => {
      const nk = normText(k);
      if (!nk) return false;
      if (lt === nk) return true;
      return lt.startsWith(nk) &&
        " :·•-/".includes(lt.charAt(nk.length));
    });
  }
  // [PURE-LOCATE-END]

  // [PURE-COLOR-BEGIN] — extracted and unit-exercised by the test
  // harness alongside the verify helpers; keep these free of
  // DOM/chrome references (strings in, plain values out). See header
  // note 13: dealer color names ("Mojave Sand", "Granite Crystal
  // Metallic") almost never appear verbatim in Facebook's fixed color
  // list, so the ranking runs against the options ACTUALLY offered at
  // runtime — this block only decides the ORDER to try them in.
  // Each rule: dealer tokens -> Facebook standard names in preference
  // order. Tokens match on word boundaries, or as a word PREFIX for
  // tokens of 4+ chars — so "sand" hits "sandstone" but "tan" never
  // hits "titanium". Hue/family rules come first; the finish-only
  // rule (metallic/pearl) is LAST and applies only when NO family
  // rule matched at all — so "Pearl White" ranks White, not Gray,
  // and "Passion Purple Pearl" with no purple on offer ranks nothing
  // (a known hue, honestly unmatched) instead of a wrong Gray.
  const COLOR_RULES = [
    { tokens: ["mojave", "sandstone", "sand", "desert", "khaki", "tan", "beige", "cashmere", "almond", "dune", "sahara", "camel", "parchment"], prefer: ["Beige", "Tan"] },
    { tokens: ["charcoal", "graphite", "granite", "carbon", "slate", "gunmetal", "anthracite", "magnetic", "ash", "stone", "flint", "boulder", "grigio", "pebble"], prefer: ["Gray", "Silver"] },
    { tokens: ["silver", "platinum", "chrome", "steel", "pewter", "tungsten"], prefer: ["Silver", "Gray"] },
    { tokens: ["gray", "grey"], prefer: ["Gray", "Silver"] },
    { tokens: ["white", "ivory", "cream", "arctic", "alpine", "glacier", "snow", "frost", "linen", "bone"], prefer: ["White", "Beige"] },
    { tokens: ["black", "onyx", "ebony", "jet", "obsidian"], prefer: ["Black"] },
    { tokens: ["crimson", "burgundy", "maroon", "ruby", "wine", "cherry", "garnet", "claret", "red"], prefer: ["Red"] },
    { tokens: ["navy", "sapphire", "cobalt", "azure", "aqua", "sky", "royal", "blue"], prefer: ["Blue", "Teal"] },
    { tokens: ["teal"], prefer: ["Teal", "Blue", "Green"] },
    { tokens: ["emerald", "forest", "olive", "sage", "mint", "green"], prefer: ["Green", "Teal"] },
    { tokens: ["chocolate", "espresso", "mocha", "coffee", "walnut", "cocoa", "bronze", "copper", "brown", "cognac", "truffle", "mahogany"], prefer: ["Brown", "Beige"] },
    { tokens: ["champagne", "gold"], prefer: ["Gold", "Beige", "Tan"] },
    { tokens: ["tangerine", "sunset", "orange"], prefer: ["Orange", "Red"] },
    { tokens: ["violet", "plum", "lavender", "eggplant", "purple"], prefer: ["Purple", "Pink"] },
    { tokens: ["magenta", "fuchsia", "rose", "pink"], prefer: ["Pink", "Purple"] },
    { tokens: ["lemon", "yellow"], prefer: ["Yellow", "Gold"] },
    { tokens: ["metallic", "pearl", "pearlescent", "mica", "tricoat", "clearcoat"], prefer: ["Gray", "Silver"], finish: true }
  ];
  function colorTokenHit(rawNorm, token) {
    const tok = normText(token);
    if (!tok || !rawNorm) return false;
    if (tok.includes(" ")) return rawNorm.includes(tok);
    return rawNorm.split(/[^a-z0-9]+/).some(w =>
      w === tok || (tok.length >= 4 && w.startsWith(tok)));
  }
  // Rank the options Facebook is ACTUALLY offering for a dealer color
  // string, best first. Returns option texts verbatim, as offered.
  // Order: (1) an option exactly equal to the raw string; (2) the
  // synonym rules in table order, each preferred standard name matched
  // against the offered options (exact, then containment); (3) an
  // offered option whose name appears as a word inside the raw string
  // (a hue the table missed). Empty array = nothing offered is a
  // defensible match — the caller records that and moves on.
  function rankColorOptions(rawColor, optionTexts) {
    const raw = normText(rawColor);
    if (!raw || !Array.isArray(optionTexts)) return [];
    const offered = [];
    for (const t of optionTexts) {
      const text = String(t == null ? "" : t);
      const norm = normText(text);
      if (norm && !offered.some(o => o.norm === norm)) offered.push({ text, norm });
    }
    const ranked = [];
    const push = text => { if (text && !ranked.includes(text)) ranked.push(text); };
    const exact = offered.find(o => o.norm === raw);
    if (exact) push(exact.text);
    let familyMatched = false;
    for (const rule of COLOR_RULES) {
      if (!rule.tokens.some(tok => colorTokenHit(raw, tok))) continue;
      if (rule.finish) {
        if (familyMatched) continue; // a hue was named; finish can't speak for it
      } else {
        familyMatched = true;
      }
      for (const pref of rule.prefer) {
        const pn = normText(pref);
        const hit = offered.find(o => o.norm === pn) ||
          offered.find(o => o.norm.includes(pn) || pn.includes(o.norm));
        if (hit) push(hit.text);
      }
    }
    const rawWords = raw.split(/[^a-z0-9]+/);
    for (const o of offered) {
      if (rawWords.includes(o.norm)) push(o.text);
    }
    return ranked;
  }
  // v2.1.19 — last-resort coordinating default. rankColorOptions
  // returning [] used to leave the color UNSET, and Facebook keeps
  // the form's Next button disabled while a required color is
  // unset: the 2026-10-23 Focus post filled perfectly, then died
  // at "could not reach the Publish button" because the dealer's
  // interior name ("Medium Light Stone") matched no rule. When the
  // name carries no recognizable hue at all — or the car has NO
  // color recorded — Matthew's call is to default to a coordinating
  // neutral rather than lose the post: Gray when offered, else
  // Charcoal, else the first offered option. The caller records a
  // color_defaulted step note whenever this fires, so a defaulted
  // color is never a silent one.
  function defaultColorOption(optionTexts, prefs) {
    if (!Array.isArray(optionTexts)) return null;
    const offered = [];
    for (const t of optionTexts) {
      const text = String(t == null ? "" : t);
      if (normText(text) && !offered.some(o => normText(o) === normText(text))) offered.push(text);
    }
    if (!offered.length) return null;
    const prefList = (Array.isArray(prefs) && prefs.length) ? prefs : ["gray", "charcoal"];
    for (const pref of prefList) {
      const hit = offered.find(t => normText(t) === pref);
      if (hit) return hit;
    }
    return offered[0];
  }
  // v2.1.83 — the last-resort default is FIELD-aware. The exterior
  // keeps the v2.1.19 chain (Gray, else Charcoal, else first
  // offered); the interior defaults to Black when offered (then the
  // same Gray/Charcoal/first chain), because an interior left blank
  // is the one that strands the form: DealerCenter feeds store no
  // interior color at all, and on 2026-11-05 every such car died at
  // "could not reach the Publish button" even with the color waiver
  // on. The caller still records color_defaulted whenever this
  // fires, so the default is never silent.
  function defaultColorOptionForField(fieldName, optionTexts) {
    if (/interior/i.test(String(fieldName || ""))) {
      return defaultColorOption(optionTexts, ["black", "gray", "charcoal"]);
    }
    return defaultColorOption(optionTexts);
  }
  // v2.1.83 — the combobox trigger's text is the field's LABEL glued
  // to the chosen value ("Exterior colorGray"); an UNSET field shows
  // the label alone ("Interior color"). Return just the value
  // portion ("" when nothing is chosen), longest label first. The
  // old already-set check in fillColorDropdown read the raw trigger
  // text, so an unset field looked "already set" whenever the
  // request was empty and the fill never happened.
  function colorValueFromTriggerText(triggerText, labelTexts) {
    const t = normText(triggerText);
    if (!t) return "";
    const labels = (Array.isArray(labelTexts) ? labelTexts : [labelTexts])
      .map(x => normText(x)).filter(Boolean)
      .sort((a, b) => b.length - a.length);
    for (const lbl of labels) {
      if (t.startsWith(lbl)) return t.slice(lbl.length).trim();
    }
    return t;
  }
  // [PURE-COLOR-END]

  // [PURE-DELETE-BEGIN] — extracted and unit-exercised by the test
  // harness alongside the verify helpers; keep these free of
  // DOM/chrome references (strings/plain values in, plain values
  // out). See header note 14: a "Remove from Facebook" delete job may
  // only ever delete the ONE listing that is certainly the queued
  // car, so the match is STRICT — the card's text must carry the
  // year/make/model AND a dollar amount exactly equal to the car's
  // price. No price on the payload = no match, ever.
  function priceAmountsIn(text) {
    const out = [];
    const re = /\$\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/g;
    let m;
    const s = String(text == null ? "" : text);
    while ((m = re.exec(s)) !== null) {
      const n = moneyNumber(m[1]);
      if (n !== null) out.push(n);
    }
    return out;
  }
  function listingTextMatches(text, carLike) {
    if (!text || !carLike) return false;
    const t = normText(text);
    const year = String(carLike.year || "").replace(/\D/g, "");
    const make = normText(carLike.make);
    const model = normText(carLike.model);
    if (!year || !make || !model) return false;
    const titleOk = titleFormsMatch401(t, carLike, year, make, model);
    if (!titleOk) return false;
    const price = moneyNumber(carLike.price);
    if (price === null || price <= 0) return false; // strict: no price, no match
    return priceAmountsIn(text).some(n => n === price);
  }
  // Title half of the strict match, alone (v2.1.7): used by the
  // delete flow's goal-achieved semantics — a card carrying this
  // car's year/make/model at ANY price proves the car is still
  // listed (at another price), which is NOT the same as gone.
  function listingTitleMatches(text, carLike) {
    if (!text || !carLike) return false;
    const t = normText(text);
    const year = String(carLike.year || "").replace(/\D/g, "");
    const make = normText(carLike.make);
    const model = normText(carLike.model);
    if (!year || !make || !model) return false;
    return titleFormsMatch401(t, carLike, year, make, model);
  }
  // Shell classification (v2.52, header note 26): a strict-match
  // card is NOT necessarily a listing. When Facebook refuses a
  // duplicate submission it still renders a card for the car on
  // the Selling page — under "Needs attention", carrying the
  // banner "This looks like a duplicate so we didn't post it.
  // Delete it and try again." (screenshot-verified 2026-10-28,
  // the Passport incident). The card's own status line still
  // reads "Active · Listed on …", so the rejection wording is
  // the only truthful discriminator. A card is a SHELL when its
  // text carries any of these signals; verification may only
  // ever be satisfied by a NON-shell card.
  const SHELL_TEXT_SIGNALS = [
    "looks like a duplicate",
    "didn't post it",
    "did not post it",
    "delete it and try again",
    "needs attention"
  ];
  function listingCardIsShell(text) {
    if (!text) return false;
    const t = normText(text).replace(/[\u2019\u2018]/g, "'");
    return SHELL_TEXT_SIGNALS.some(sig => t.includes(sig));
  }
  // Split strict-match cards into live listings vs rejected
  // shells (element-likes in, element-likes out; reads only
  // textContent, which the scan already relies on).
  function classifyListingCards(cards) {
    const live = [], shells = [];
    for (const el of cards || []) {
      const text = (el && el.textContent) || "";
      (listingCardIsShell(text) ? shells : live).push(el);
    }
    return { live, shells };
  }
  // [PURE-DELETE-END]
  // [PURE-DELETE-CHAIN-398-BEGIN] — extracted and unit-
  // exercised by the test harness; keep free of
  // DOM/chrome references (plain values in, a plain list
  // out; normText is the one shared helper, as in the
  // [PURE-DELETE] block above). The delete flows' search
  // chain (v2.1.198, header note 104): the order the
  // Selling list's own search is asked to render the
  // target card — (1) the stock number the listing was
  // POSTED under (scraped_inventory.marketplace_posted_
  // stock, stamped at post time), (2) the car's CURRENT
  // stock number, (3) the VIN (every listing description
  // carries a "VIN: <vin>" line, and the list search
  // matches description text), (4) the title, exactly the
  // fallback the pre-2.1.198 assist ended with. Dealers
  // renumber cars after posting (2026-12-08: a Grand
  // Highlander posted as TTP1956, renumbered PFB6044 —
  // the current-stock search rendered nothing for it).
  // The posted rung is offered ONLY when it differs from
  // the current stock: when the two agree, the stock rung
  // already asks that question, and the scan keeps
  // reporting via "stock" — the common path (stock never
  // changed) is the pre-2.1.198 chain, unchanged. Empty
  // values are skipped and a value already asked (the
  // title can equal the stock string) is never asked
  // twice. The chain only decides which searches run;
  // the identity rules downstream (title match required,
  // price never compared, ambiguity refuses) are
  // untouched.
  function deleteSearchChain398(f) {
    const o = f || {};
    const stock = o.stock != null ? String(o.stock).trim() : "";
    const posted = o.posted != null ? String(o.posted).trim() : "";
    const out = [];
    const seen = new Set();
    const push = (via, q) => {
      const query = q != null ? String(q).trim() : "";
      if (!query) return;
      const key = normText(query);
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ via, query });
    };
    if (posted && normText(posted) !== normText(stock)) push("posted", posted);
    push("stock", o.stock);
    push("vin", o.vin);
    push("title", o.title);
    return out;
  }
  // [PURE-DELETE-CHAIN-398-END]
  // [PURE-DELETE-367-BEGIN] — extracted and unit-exercised by
  // the test harness; keep free of DOM/chrome references
  // (plain values in, a plain verdict out). The delayed
  // delete proof's verdict (v2.1.167): "still present" may
  // only be declared on an identity-grade match — a strict
  // (title + exact price) card for THIS car. Title-only
  // cards prove a SAME-TITLE car is listed, not that this
  // car is: when a twin is live (same year/make/model, a
  // different car), the title scan finds the twin forever
  // and a successful delete could never prove itself —
  // PT10534, 2026-11-20: the proof read strict:0 title:1
  // on check 2/2 and failed a delete Facebook's own
  // Selling page showed complete (only the twin FT60269A
  // remained). The table:
  //   strict > 0            -> "present" (the fail-safe is
  //                            unchanged: identity-grade
  //                            presence still fails the
  //                            delete as not removed)
  //   strict = 0, title > 0 -> "twin" on the final check:
  //                            the delete succeeded; the
  //                            title-only card is a twin,
  //                            noted in the proof's diag
  //   strict = 0, title = 0 -> "absent": deleted
  // Before the final check, "present" and "twin" both
  // read "recheck" — the patient second fresh load still
  // runs, so a card that merely rendered late gets its
  // chance to be caught by the identity scan before any
  // verdict is declared.
  function delayedProofVerdict367(strictCount, titleCount, tries) {
    const strict = Number(strictCount) || 0;
    const title = Number(titleCount) || 0;
    const check = Number(tries) || 0;
    if (strict > 0) return check < 2 ? "recheck" : "present";
    if (title > 0) return check < 2 ? "recheck" : "twin";
    return "absent";
  }
  // [PURE-DELETE-367-END]
  // [PURE-TRIMFORMS-401-BEGIN] — extracted and unit-
  // exercised by the test harness; keep free of
  // DOM/chrome references (plain values in, plain values
  // out; normText is the one shared helper, as in the
  // [PURE-DELETE] block above). The both-forms title
  // ruling (v2.1.201, header note 107): the delete and
  // price-edit matchers try BOTH composed forms of the
  // title — with the captured trim, and the pre-trim
  // year/make/model form. A car posted before its trim
  // was captured is live under the plain form, and its
  // record gaining a trim must not orphan the listing
  // (the 2.1.198 lesson, one level up). The parts
  // fallback and every identity rule downstream (price
  // handling, ambiguity refusal) are untouched.
  function listingTitleForms401(carLike) {
    const o = carLike || {};
    const base = `${o.year || ""} ${o.make || ""} ${o.model || ""}`;
    const forms = [];
    const suffix = listingTrim401(o);
    if (suffix) forms.push(normText(`${base} ${suffix}`));
    forms.push(normText(base));
    return forms.filter((f, i) => f && forms.indexOf(f) === i);
  }
  function titleFormsMatch401(t, carLike, year, make, model) {
    const forms = listingTitleForms401(carLike);
    for (const f of forms) {
      if (f && t.includes(f)) return true;
    }
    return t.includes(year) && t.includes(make) &&
      t.includes(model);
  }
  // [PURE-TRIMFORMS-401-END]

  // ---- React-safe value setting -----------------------------------------
  function nativeSetValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    el.focus();
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function fieldLabel(el) {
    const aria = el.getAttribute("aria-label") || "";
    const ph = el.getAttribute("placeholder") || "";
    let lab = "";
    if (el.id) {
      const l = document.querySelector(`label[for="${el.id}"]`);
      if (l) lab = l.textContent || "";
    }
    // aria-labelledby (v2.1.22): Facebook's current dropdown
    // controls are <label role="combobox" aria-labelledby="…">
    // elements whose visible field name ("Exterior color", and by
    // the same pattern "Year") lives in the referenced node — not
    // in aria-label, placeholder, or a label[for]. Without
    // resolving it, the control's own-label strategy is blind and
    // location falls through to weaker strategies.
    let labelledby = "";
    const lb = typeof el.getAttribute === "function"
      ? el.getAttribute("aria-labelledby") : null;
    if (lb) {
      for (const id of String(lb).split(/\s+/)) {
        if (!id) continue;
        const n = document.getElementById ? document.getElementById(id) : null;
        if (n) labelledby += " " + (n.textContent || "");
      }
    }
    return (aria + " " + ph + " " + lab + " " + labelledby).toLowerCase();
  }

  // Does a subtree contain the preview pane? (Node-capped walk; the
  // tests mirror isInPreview's: a "Preview"-labelled container or a
  // whole-text "Preview" heading with no form control inside.)
  function subtreeContainsPreview(root) {
    let seen = 0;
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (!n || seen++ > 400) continue;
      if (n.nodeType === 1) {
        if (normText(n.textContent) === "preview" && !subtreeHasFormControl(n)) return true;
        if (labelTextMatches(containerLeadingText(n), ["preview"])) return true;
      }
      const kids = n.childNodes || [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return false;
  }

  // Wider label context for elements whose label lives in an ancestor
  // (Facebook wraps fields in labelled containers; checkboxes especially).
  function nearbyText(el) {
    let text = fieldLabel(el);
    let node = el;
    for (let i = 0; i < 4 && node; i++) {
      node = node.parentElement;
      if (!node) break;
      // REGION-BLEED STOP (v2.1.4, header note 15): an ancestor that
      // CONTAINS the preview pane aggregates the preview's prose
      // ("Price: $11,327", "Exterior color: Beige") together with the
      // form's text — its text is evidence about the whole page, not
      // about this element. The first harness run proved the bleed is
      // real even for form-region elements: on the audience step the
      // Publish button itself was "located" as Price through a shared
      // ancestor's text and laddered. Stop before such an ancestor;
      // everything above it spans the preview too.
      if (subtreeContainsPreview(node) || containsTaggedPreview(node)) break;
      text += " " + (node.textContent || "").slice(0, 160);
    }
    return text.toLowerCase();
  }

  // Candidate controls for field location (v3.2). The select-like
  // fields add clickable divs — [role="button"] / [aria-haspopup] —
  // because the Year control in Facebook's current variant is a
  // chevron div, not an input or a native select.
  const FIELD_SELECTOR =
    'input, textarea, select, [role="combobox"], [aria-haspopup="listbox"], ' +
    '[role="button"], [aria-haspopup]';

  function isVisibleEl(el) {
    if (!el) return false;
    if (el.offsetParent !== null) return true;
    if (typeof el.getClientRects === "function" && el.getClientRects().length) return true;
    return false;
  }

  // ---- preview identification BY STRUCTURE (v2.1.5, header note 16) -----
  // The live lesson of the 2.1.4 Full Auto run: the "Preview" heading
  // is a SIBLING label above the card, too far up a deep ancestor
  // chain for label-based detection to reach from inside the card.
  // So the pane is found by what it IS: Facebook's preview card
  // always carries a "Seller information" block (seller avatar +
  // name) next to the listing's STATIC title/price and a photo. The
  // card is the smallest ancestor of that block whose subtree also
  // holds the car's formatted price as text AND an <img>. Roots are
  // tagged once per step (cached per URL, re-derived when a cached
  // root leaves the document) and every candidate inside a tagged
  // subtree is excluded from field location.
  function subtreeHasImg(root, cap) {
    let seen = 0;
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (!n || seen++ > (cap || 600)) continue;
      if (n.nodeType === 1 && String(n.tagName || "").toUpperCase() === "IMG") return true;
      const kids = n.childNodes || [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return false;
  }
  function findPreviewRoots() {
    const roots = [];
    const priceText = car && car.price
      ? "$" + Number(car.price).toLocaleString("en-US") : "";
    const labels = Array.from(document.querySelectorAll("div, span, p, h1, h2, h3, h4, h5, li, a"));
    for (const lab of labels) {
      if (normText(containerLeadingText(lab)) !== "seller information") continue;
      let root = null;
      let node = lab;
      for (let depth = 0; depth < 10 && !root; depth++) {
        node = node.parentElement;
        if (!node) break;
        const text = String(node.textContent || "");
        if (subtreeHasImg(node) && (!priceText || text.includes(priceText))) root = node;
      }
      if (!root) {
        // Degraded anchor: the first ancestor holding any photo is
        // still the preview's side of the page, never the form's.
        node = lab;
        for (let depth = 0; depth < 10 && !root; depth++) {
          node = node.parentElement;
          if (!node) break;
          if (subtreeHasImg(node)) root = node;
        }
      }
      if (root && !roots.includes(root)) roots.push(root);
    }
    return roots;
  }
  let previewTagCache = null; // { href, roots } — one tagging per step
  function previewRoots() {
    const href = window.location.href;
    if (previewTagCache && previewTagCache.href === href &&
        previewTagCache.roots.every(r =>
          !document.body || (typeof document.body.contains === "function" &&
            document.body.contains(r)))) {
      return previewTagCache.roots;
    }
    const roots = findPreviewRoots();
    previewTagCache = { href, roots };
    return roots;
  }
  function isInTaggedPreview(el) {
    if (!el) return false;
    return previewRoots().some(r =>
      r === el || (typeof r.contains === "function" && r.contains(el)));
  }
  // For the nearby-text bleed stop: does this ancestor CONTAIN a
  // tagged preview card (making its aggregated text cross-region)?
  function containsTaggedPreview(node) {
    if (!node) return false;
    return previewRoots().some(r =>
      r === node || (typeof node.contains === "function" && node.contains(r)));
  }

  // ---- media exclusion (v2.1.5, header note 16) --------------------------
  // A field never CONTAINS media: the preview's map button wraps a
  // map <img>, photo tiles wrap the photos themselves. Walk the
  // candidate's subtree for an <img> or <canvas> (any size — a real
  // control never holds one) or an <svg> with a DECLARED size of
  // 48px or more (maps/photos; a 16px chevron icon inside a real
  // dropdown trigger declares 16 and stays eligible).
  function subtreeHasMedia(root) {
    let seen = 0;
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (!n || seen++ > 300) continue;
      if (n.nodeType === 1) {
        const tag = String(n.tagName || "").toUpperCase();
        if (tag === "IMG" || tag === "CANVAS") return true;
        if (tag === "SVG" && typeof n.getAttribute === "function") {
          const w = parseInt(n.getAttribute("width") || "", 10);
          const h = parseInt(n.getAttribute("height") || "", 10);
          if ((isFinite(w) && w >= 48) || (isFinite(h) && h >= 48)) return true;
        }
      }
      const kids = n.childNodes || [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return false;
  }
  function isMediaChrome(el) {
    if (!el) return false;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return false;
    return subtreeHasMedia(el);
  }

  // ---- real-control gating (v2.1.5, header note 16) ----------------------
  // THE deterministic kill for the audience-step ghost: field
  // location — and with it spec construction, filling, verification
  // and the ladder — only exists on steps that hold at least one
  // REAL form control in the form region. "Real" = a control that
  // can carry one of our field values: a text-like input (NOT
  // checkbox/radio/file/hidden — a step whose only inputs are group
  // checkboxes has no fields), a textarea, a native select, a
  // combobox/textbox role, a listbox dropdown trigger
  // ([aria-haspopup="listbox"] — a value-carrying control, unlike a
  // plain button), or a contenteditable. The audience step's
  // left column is checkboxes + Previous/Publish buttons: zero real
  // controls, so its spec is empty BY CONSTRUCTION and clickable
  // divs are not eligible as fields there at all.
  const REAL_FIELD_SELECTOR =
    'input, textarea, select, [role="combobox"], [role="textbox"], ' +
    '[aria-haspopup="listbox"], [contenteditable="true"]';
  function isRealFieldControl(el) {
    if (!el) return false;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "INPUT") {
      const t = String(
        typeof el.getAttribute === "function" ? el.getAttribute("type") || "text" : "text"
      ).toLowerCase();
      return !["checkbox", "radio", "file", "hidden", "submit", "button", "image", "reset"]
        .includes(t);
    }
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    const role = typeof el.getAttribute === "function" ? el.getAttribute("role") : null;
    if (role === "combobox" || role === "textbox") return true;
    // A listbox dropdown trigger is a genuine value-carrying
    // control (the step-2 color triggers in some variants are
    // exactly this, with no combobox role and no other control on
    // the step) — distinct from a plain [role="button"], which is
    // eligible as a FIELD only once a real control exists.
    if (typeof el.getAttribute === "function" &&
        el.getAttribute("aria-haspopup") === "listbox") return true;
    const ce = typeof el.getAttribute === "function" ? el.getAttribute("contenteditable") : null;
    return ce === "true" || ce === "";
  }
  function stepHasRealControls() {
    return Array.from(document.querySelectorAll(REAL_FIELD_SELECTOR))
      .some(el => isRealFieldControl(el) && isFormCandidate(el) && isVisibleEl(el));
  }

  // ---- form region vs preview pane (v2.1.4, header note 15) ------------
  // Facebook renders a live PREVIEW of the listing beside the form on
  // every step. The preview is NOT form: its text repeats the values
  // ("Price: $11,327", "Exterior color: Beige") inside prose, and its
  // only clickable is the description's "See less" expander — in the
  // 2.1.3 live repost the scan located BOTH as fields and failed a
  // perfect form on a phantom Price. A candidate is in the preview
  // when an ancestor is the preview pane: labelled "Preview" by its
  // leading text or aria-label, or carrying a direct child whose
  // whole text is the "Preview" heading. The heading checks stay
  // shallow on purpose — a deep descendant search would flag the
  // whole page (form included) as preview, since the page contains
  // the pane.
  function hasPreviewHeadingChild(node) {
    const kids = (node && node.childNodes) || [];
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (!k || k.nodeType !== 1) continue;
      if (normText(k.textContent) === "preview" && !subtreeHasFormControl(k)) return true;
    }
    return false;
  }
  function isInPreview(el) {
    // Structural first (v2.1.5, header note 16): inside a tagged
    // preview card is decisive, wherever the "Preview" label sits.
    if (el && isInTaggedPreview(el)) return true;
    let node = el ? el.parentElement : null;
    for (let depth = 0; depth < 8 && node; depth++) {
      if (labelTextMatches(containerLeadingText(node), ["preview"])) return true;
      const aria = typeof node.getAttribute === "function"
        ? node.getAttribute("aria-label") : null;
      if (aria && normText(aria) === "preview") return true;
      if (hasPreviewHeadingChild(node)) return true;
      node = node.parentElement;
    }
    return false;
  }
  // A generic clickable whose WHOLE text is a UI chrome word is page
  // furniture, never a field — the second half of the run-6 trap (the
  // "See less" expander was laddered as Price). v2.1.5 (note 16): the
  // check now covers the aria-label too, and any "View …" label —
  // the run-7 map button's own text was EMPTY, so the text-only
  // check waved it through while its aria-label announced exactly
  // what it was ("View listing location"). Real inputs, textareas
  // and selects are exempt by tag: their text is their value.
  const UI_CHROME_TEXTS = new Set([
    "see less", "see more", "learn more", "show more", "show less",
    "read more", "view more", "see all"
  ]);
  function isChromeButton(el) {
    const tag = (el && el.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return false;
    const own = normText(el && el.textContent);
    if (UI_CHROME_TEXTS.has(own)) return true;
    if (own.startsWith("view ")) return true;
    const aria = normText(
      el && typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : "");
    if (!aria) return false;
    return UI_CHROME_TEXTS.has(aria) || aria.startsWith("view ");
  }
  // Page chrome is never form (v2.1.21, header note 27): Facebook's
  // top navigation lives in a role="banner" subtree (or a <header>),
  // and on 2026-10-23 the nearby-text strategy located "Year" as the
  // header's notifications button ("Manage … notification
  // settings", aria-haspopup="dialog") — DOM-first, label-plausible
  // through an ancestor's text, and completely outside the form.
  // No field has ever lived in the banner; exclude its whole
  // subtree from candidacy.
  function isInPageChrome(el) {
    let node = el;
    for (let depth = 0; depth < 12 && node; depth++) {
      const tag = String(node.tagName || "").toUpperCase();
      if (tag === "HEADER") return true;
      if (typeof node.getAttribute === "function" &&
          node.getAttribute("role") === "banner") return true;
      node = node.parentElement;
    }
    return false;
  }

  // A control whose popup is a DIALOG or a MENU is page/app
  // chrome, never a form field (v2.1.22): the header notifications
  // button that got laddered as "Year" twice carries
  // aria-haspopup="dialog"; a field's popup is a listbox (or the
  // attribute is absent). Deterministic, shape-based — unlike the
  // banner-ancestor test, it does not depend on how Facebook
  // happens to structure its header.
  function hasNonFieldPopup(el) {
    if (!el || typeof el.getAttribute !== "function") return false;
    const hp = el.getAttribute("aria-haspopup");
    return !!hp && hp !== "listbox";
  }

  // One gate for every field-location candidate (v2.1.4; media
  // exclusion added v2.1.5; page-chrome exclusion v2.1.21;
  // non-field-popup exclusion v2.1.22).
  function isFormCandidate(el) {
    return !!el && !isChromeButton(el) && !isMediaChrome(el) &&
      !isInPreview(el) && !isInPageChrome(el) && !hasNonFieldPopup(el);
  }

  // Locate a field in three tries, in an order that cannot move a
  // field that already located (header note 12):
  //   (a) the element's OWN label — aria-label / placeholder /
  //       label[for] — the v2 behaviour, unchanged winners;
  //   (b) CONTAINER label text among VISIBLE candidates — the v3.2
  //       fix for labels that live as sibling text in a wrapper div;
  //   (c) the wider nearby-text context, as a last resort.
  // Every strategy draws from the FORM REGION only (v2.1.4, header
  // note 15): preview-pane candidates and UI-chrome clickables are
  // filtered out up front, so the audience step — which has no form
  // fields at all — locates nothing instead of resurrecting fields
  // from preview prose.
  // And the structural cap (v2.1.5, header note 16): on a step with
  // NO real form control there is nothing to locate — return null
  // before any strategy runs, whatever the page's prose contains.
  // This one choke point gates the fillers, the spec builders, the
  // ladder rungs and the diagnostic snapshots alike.
  function findAnyField(keywords, selector) {
    if (!stepHasRealControls()) return null;
    const all = Array.from(document.querySelectorAll(selector || FIELD_SELECTOR))
      .filter(isFormCandidate);
    // Tiered search (v2.1.21, header note 27): the label-precise
    // strategies (own label, then container label) run over REAL
    // controls first (inputs, selects, comboboxes, listbox
    // triggers), then over the wider clickable set. The fuzzy
    // nearby-text strategy runs ONLY in the wide tier, after both
    // label strategies there: an ancestor's aggregated text
    // mentions every field on the page, so letting it speak for
    // a real control is how the header's notifications button
    // got laddered as "Year" (and how a Price input could be).
    // A plain [role="button"] whose neighbourhood merely
    // MENTIONS the keyword can no longer beat the form's actual
    // dropdown trigger just by sitting earlier in the DOM.
    const tiers = [all.filter(isRealFieldControl), all];
    for (let t = 0; t < tiers.length; t++) {
      const tier = tiers[t];
      const own = tier.find(el => keywords.some(k => fieldLabel(el).includes(k)));
      if (own) return own;
      const byContainer = tier.filter(isVisibleEl)
        .find(el => labelTextMatches(containerLabel(el), keywords));
      if (byContainer) return byContainer;
      if (t === tiers.length - 1) {
        const near = tier.find(el => keywords.some(k => nearbyText(el).includes(k)));
        if (near) return near;
      }
    }
    return null;
  }

  function findField(keywords, selector) {
    return findAnyField(keywords, selector || 'input, textarea, select');
  }

  function fieldPresent(keywords) {
    return !!findAnyField(keywords);
  }

  function readField(keywords) {
    return extractValue(findAnyField(keywords));
  }

  // ---- fill escalation ladder (v3, see header note 10) ------------------
  // State is per-job: which rungs each stubborn field has climbed, and
  // whether the forensic record for it has already been written.
  const fieldAttempts = {};   // name -> { rungs: [...], cdpError: null }
  const diagRecorded = new Set();
  const jobDiags = [];        // forensic records, sent with JOB_FAILED (v3.1)
  let reelAttachOutcome = null; // video attach verdict, sent with JOB_POSTED (v2.1.86)
  let reelVideoBlob = null;   // the resolved clip's bytes, lifted for the pre-Publish repair attach (v2.1.87, header note 42)
  let reelVideoName = null;   // its file name, same purpose
  let reelTrace = [];         // Videos-counter checkpoints for the compact trace (v2.1.87)
  let reelTraceT0 = 0;        // trace epoch (attach start)
  let reelRepairUsed = false; // the pre-Publish repair attach fires at most once
  let formMapRecorded = false; // the form_map record is one per job (v3.2)
  let cdpAttached = false;

  function attemptsFor(name) {
    return (fieldAttempts[name] = fieldAttempts[name] || { rungs: [], cdpError: null });
  }
  function noteRung(name, rung) {
    const att = attemptsFor(name);
    if (!att.rungs.includes(rung)) att.rungs.push(rung);
  }

  function dispatchKeyboard(el, type, init) {
    el.dispatchEvent(new KeyboardEvent(type, Object.assign(
      { bubbles: true, cancelable: true, composed: true }, init || {})));
  }

  // A bare .click() is easy for React wrappers to shrug off; walk the
  // full pointer/mouse sequence a real press produces.
  function realisticClick(el) {
    try { el.scrollIntoView({ block: "center" }); } catch (e) {}
    const r = el.getBoundingClientRect();
    const init = {
      bubbles: true, cancelable: true, composed: true, button: 0,
      clientX: Math.round(r.left + r.width / 2),
      clientY: Math.round(r.top + r.height / 2)
    };
    try { el.dispatchEvent(new PointerEvent("pointerdown", init)); } catch (e) {}
    el.dispatchEvent(new MouseEvent("mousedown", init));
    try { el.dispatchEvent(new PointerEvent("pointerup", init)); } catch (e) {}
    el.dispatchEvent(new MouseEvent("mouseup", init));
    el.dispatchEvent(new MouseEvent("click", init));
  }

  // The suggestion option Facebook would commit: exact text first,
  // then prefix, then containment.
  function findOptionExact(value) {
    const wanted = normText(value);
    if (!wanted) return null;
    const opts = Array.from(document.querySelectorAll('[role="option"]'))
      .filter(isFormCandidate);
    return opts.find(o => normText(o.textContent) === wanted) ||
      opts.find(o => normText(o.textContent).startsWith(wanted)) ||
      opts.find(o => normText(o.textContent).includes(wanted)) || null;
  }

  // Rung 2's typing engine: follow typingEventPlan literally, committing
  // each character with the native setter between beforeinput and input
  // (synthetic key events alone never mutate a value — but the flurry
  // around the mutation is what per-keystroke validators listen to).
  async function rung2TypeText(el, text) {
    let acc = "";
    try { acc = extractValue(el); } catch (e) { acc = ""; }
    for (const stepEv of typingEventPlan(text)) {
      if (stepEv.type === "keydown" || stepEv.type === "keypress" || stepEv.type === "keyup") {
        dispatchKeyboard(el, stepEv.type, { key: stepEv.key, code: stepEv.code });
      } else {
        if (stepEv.type === "input") {
          acc += stepEv.data;
          const proto = el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
          setter.call(el, acc);
        }
        el.dispatchEvent(new InputEvent(stepEv.type, {
          inputType: stepEv.inputType, data: stepEv.data,
          bubbles: true, cancelable: true, composed: true
        }));
      }
      if (stepEv.type === "keyup") await sleep(30);
    }
  }

  async function rung2Fill(field) {
    const el = findAnyField(field.keywords);
    if (!el) return false;
    const value = String(field.expected);
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "SELECT") {
      // Type-ahead by trusted-looking key flurry; best-effort (the CDP
      // rung is the one with real keys) — read-back decides.
      el.focus();
      for (const ch of value) {
        const init = keyEventInitForChar(ch);
        dispatchKeyboard(el, "keydown", init);
        dispatchKeyboard(el, "keyup", init);
        await sleep(40);
      }
      el.dispatchEvent(new Event("change", { bubbles: true }));
      await sleep(400);
      return true;
    }
    if (tag !== "INPUT" && tag !== "TEXTAREA") {
      // Listbox trigger (a div/button that opens options): open it and
      // pick the exact option — the click is the commit.
      realisticClick(el);
      await sleep(900);
      const opt = findOptionExact(value);
      if (opt) { realisticClick(opt); await sleep(500); }
      return true;
    }
    el.focus();
    // Clear first: select-all + Delete through the keyboard pipeline,
    // with execCommand doing the actual edit where it can.
    dispatchKeyboard(el, "keydown", { key: "a", code: "KeyA", ctrlKey: true });
    try { document.execCommand("selectAll"); } catch (e) {}
    dispatchKeyboard(el, "keyup", { key: "a", code: "KeyA", ctrlKey: true });
    dispatchKeyboard(el, "keydown", { key: "Delete", code: "Delete" });
    try { document.execCommand("delete"); } catch (e) {}
    dispatchKeyboard(el, "keyup", { key: "Delete", code: "Delete" });
    // execCommand insertText performs a REAL edit in Chrome (proper
    // beforeinput/input with inputType=insertText) — try it before the
    // manual per-character climb.
    let inserted = false;
    try { inserted = document.execCommand("insertText", false, value); } catch (e) {}
    if (!inserted || !valueMatches(extractValue(el), field.expected, field.kind)) {
      if (extractValue(el)) { try { nativeSetValue(el, ""); } catch (e) {} }
      await rung2TypeText(el, field.kind === "price" ? value.replace(/\D/g, "") : value);
    }
    await sleep(300);
    // Combobox commit: if a suggestion listbox is open, clicking the
    // exact-match option is what Facebook actually records.
    const opt = findOptionExact(value);
    if (opt) { realisticClick(opt); await sleep(500); }
    return true;
  }

  // ---- rung 3: CDP trusted input via the background worker --------------
  function cdpRequest(payload) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(
          Object.assign({ type: "AUTOLAUNCH_CDP" }, payload),
          resp => {
            void chrome.runtime.lastError;
            resolve(resp && typeof resp === "object" ? resp
              : { ok: false, error: "cdp_no_response" });
          });
      } catch (e) { resolve({ ok: false, error: "cdp_send_failed" }); }
    });
  }

  async function cdpEnsure(fieldName) {
    if (cdpAttached) return true;
    const res = await cdpRequest(buildCdpAttach());
    if (res && res.ok) { cdpAttached = true; return true; }
    // Remember WHY rung 3 could not run — it lands in the diagnostics.
    attemptsFor(fieldName).cdpError = (res && res.error) || "cdp_attach_failed";
    return false;
  }

  async function cdpDetach() {
    if (!cdpAttached) return;
    cdpAttached = false;
    await cdpRequest(buildCdpDetach());
  }

  async function cdpClickEl(el) {
    // The worker refuses click commands on a tab with no debugger
    // session (cdp_not_attached) — the ladder attaches inside rung 3,
    // but direct callers (step-2 color/clean-title fallbacks, v2.1.3)
    // must attach first. cdpEnsure is a no-op when already attached,
    // and the session still ends at the usual detach points.
    if (!(await cdpEnsure("CDP"))) {
      return { ok: false, error: attemptsFor("CDP").cdpError || "cdp_attach_failed" };
    }
    try { el.scrollIntoView({ block: "center" }); } catch (e) {}
    await sleep(150);
    const r = el.getBoundingClientRect();
    return cdpRequest(buildCdpClick(
      Math.round(r.left + r.width / 2),
      Math.round(r.top + r.height / 2)));
  }

  // Trusted mouse SEQUENCE at the element's center (v2.1.9, header
  // note 19): the worker's clickSeq action dispatches mouseMoved,
  // mousePressed, a brief pause, mouseReleased — some Facebook
  // menus arm on hover/press timing that the instantaneous
  // press+release pair in "click" never reproduces. Mirrors
  // cdpClickEl exactly (attach first, scroll into view, center
  // coordinates); the delete flow's menu ladder uses it as rung 3.
  async function cdpMouseSeqClickEl(el) {
    if (!(await cdpEnsure("CDP"))) {
      return { ok: false, error: attemptsFor("CDP").cdpError || "cdp_attach_failed" };
    }
    try { el.scrollIntoView({ block: "center" }); } catch (e) {}
    await sleep(150);
    const r = el.getBoundingClientRect();
    return cdpRequest(buildCdpClickSeq(
      Math.round(r.left + r.width / 2),
      Math.round(r.top + r.height / 2)));
  }

  async function rung3Fill(field) {
    const el = findAnyField(field.keywords);
    if (!el) return false;
    if (!(await cdpEnsure(field.name))) return false;
    const value = String(field.expected);
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "SELECT") {
      // Trusted keys: click to focus/open, type-ahead the digits, Enter.
      await cdpClickEl(el);
      await sleep(300);
      for (const ch of value.replace(/\D/g, "")) {
        await cdpRequest(buildCdpKey(ch, "Digit" + ch, { text: ch }));
        await sleep(60);
      }
      await cdpRequest(buildCdpKey("Enter", "Enter"));
      await sleep(400);
      return true;
    }
    if (tag !== "INPUT" && tag !== "TEXTAREA") {
      // Listbox trigger: trusted click opens it, trusted click commits.
      await cdpClickEl(el);
      await sleep(900);
      const opt = findOptionExact(value);
      if (opt) { await cdpClickEl(opt); await sleep(500); }
      return true;
    }
    // Text/combobox input: trusted click focuses, select-all + delete,
    // then Input.insertText injects the text through the trusted
    // pipeline React actually listens to.
    await cdpClickEl(el);
    await sleep(250);
    await cdpRequest(buildCdpKey("a", "KeyA", { modifiers: 2 })); // Ctrl+A
    await cdpRequest(buildCdpKey("Backspace", "Backspace"));
    await cdpRequest(buildCdpInsertText(
      field.kind === "price" ? value.replace(/\D/g, "") : value));
    await sleep(900); // let a suggestion listbox render, if this field has one
    const opt = findOptionExact(value);
    if (opt) { await cdpClickEl(opt); await sleep(500); }
    else if (el.getAttribute("role") === "combobox") {
      // No clickable option materialised — keyboard commit instead.
      await cdpRequest(buildCdpKey("ArrowDown", "ArrowDown"));
      await cdpRequest(buildCdpKey("Enter", "Enter"));
      await sleep(400);
    }
    return true;
  }

  // [PRICE-COMMIT-CDP-BEGIN]
  // Trusted set of the editor's price field (v2.1.100,
  // header note 53): a CDP click into the field the
  // identity gate already proved, select-all + Backspace
  // through the trusted key pipeline, then
  // Input.insertText with the bare digits — the rung-3
  // sequence, aimed at an element this flow already
  // located (escalatedRefill's rungs re-locate through
  // findAnyField, which early-returns on edit pages, so
  // the ladder cannot be reused for this field). Resolves
  // true when the trusted sequence ran end to end; the
  // caller reads the field back and decides. An attach
  // refusal resolves false — cdpEnsure has already filed
  // the reason on the named attempts record.
  async function cdpPriceFieldType(el, digits) {
    if (!el || !digits) return false;
    if (!(await cdpEnsure("Price"))) return false;
    await cdpClickEl(el);
    await sleep(250);
    await cdpRequest(buildCdpKey("a", "KeyA", { modifiers: 2 })); // Ctrl+A
    await cdpRequest(buildCdpKey("Backspace", "Backspace"));
    await cdpRequest(buildCdpInsertText(digits));
    await sleep(400);
    return true;
  }
  // [PRICE-COMMIT-CDP-END]

  // ---- ladder driver + diagnostics ---------------------------------------
  function recordFieldDiagnostic(field, readBack, note) {
    if (diagRecorded.has(field.name)) return;
    diagRecorded.add(field.name);
    const att = attemptsFor(field.name);
    // The element snapshot: via the field's keywords when it has
    // them; the Description spec carries none — it locates through
    // findDescriptionField instead. A field that was never located
    // snapshots null (describeElement(null) → all-null descriptor),
    // which is exactly the evidence its "field_not_located" note
    // (v3.2) needs next to it.
    let el = null;
    try {
      el = field.keywords ? findAnyField(field.keywords)
        : (field.name === "Description" ? findDescriptionField() : null);
    } catch (e) { el = null; }
    const entry = {
      field: field.name,
      element: describeElement(el),
      rungsAttempted: att.rungs.slice(),
      readBack: String(readBack == null ? "" : readBack).slice(0, 200),
      expected: field.expected == null ? null : String(field.expected),
      cdpError: att.cdpError || null,
      note: note || null
    };
    // Three records of the same evidence (v3.1): (1) ONE JSON line on
    // this page's console, greppable as "field_diag"; (2) the job-level
    // array that rides the AUTOLAUNCH_JOB_FAILED message into the
    // queue row's error_message in the database — the channel that
    // cannot be lost; (3) the storage-log message, kept as before.
    console.log("[AutoLaunch] field_diag " + JSON.stringify(entry));
    jobDiags.push(entry);
    try {
      chrome.runtime.sendMessage(
        { type: "AUTOLAUNCH_FIELD_DIAG", queueId, diag: entry },
        () => { void chrome.runtime.lastError; });
    } catch (e) { /* the console + job-payload records above still stand */ }
  }

  // Non-fatal step notes (v2.1.3): step-2 fields (colors, clean
  // title) are best-effort and never fail a job — but their outcomes
  // are no longer silent. Each one rides the same three channels as a
  // field diagnostic: a console line, the jobDiags array (compacted
  // by the worker into the queue row's error_message if the job
  // fails for any reason), and the FIELD_DIAG storage stream. The
  // specifics (requested value, option chosen, click path) ride in
  // `detail`; `note` is the machine-readable outcome code.
  function recordStepNote(fieldName, note, detail, readBack, el) {
    const entry = {
      field: fieldName,
      element: describeElement(el || null),
      rungsAttempted: [],
      readBack: String(readBack == null ? "" : readBack).slice(0, 200),
      expected: null,
      cdpError: null,
      note: note || null,
      detail: detail || null
    };
    console.log("[AutoLaunch] step_note " + JSON.stringify(entry));
    jobDiags.push(entry);
    try {
      chrome.runtime.sendMessage(
        { type: "AUTOLAUNCH_FIELD_DIAG", queueId, diag: entry },
        () => { void chrome.runtime.lastError; });
    } catch (e) { /* the console + job-payload records above still stand */ }
    // The entry itself (2.91 build): a caller spanning a page
    // navigation (the price editor's save breadcrumbs) can
    // stash the record on the stored job so it survives into
    // a later incarnation's failure report.
    return entry;
  }

  // ---- informational-modal swatter (v2.1.6, header note 17) ----------
  // Facebook hangs an informational modal off the VIN field —
  // "Finding your vehicle's VIN": a heading, a paragraph about
  // dashboards and door jambs, a blue Close button and an X. During
  // the 2.1.5 live run it kept re-appearing over the form and
  // Matthew closed it by hand each time; unattended, it would sit
  // there intercepting clicks. WHITELIST DISCIPLINE: a dialog is
  // dismissed ONLY when (1) it contains no form inputs, (2) none of
  // its buttons is a primary/destructive action, and (3) its
  // heading or opening text matches a known informational pattern.
  // Unknown dialogs are never touched — the delete flow's
  // confirmation dialog (a "Delete" button under a delete heading)
  // fails every gate and is left exactly alone, as is any dialog
  // either flow uses on purpose.
  const INFO_MODAL_PATTERNS = [/finding your vehicle/];
  const PROTECTED_DIALOG_ACTIONS = [
    "publish", "delete", "confirm", "post", "submit", "save",
    "continue", "next", "send", "mark as sold", "mark as pending"
  ];
  function dialogHeadingText(d) {
    try {
      const heads = Array.from(d.querySelectorAll(
        "h1, h2, h3, h4, h5, h6, [role='heading']"));
      for (const h of heads) {
        const t = String(h.textContent || "").trim();
        if (t) return t;
      }
    } catch (e) { /* fall through to the leading-text probe */ }
    const lead = containerLeadingText(d);
    if (lead) return lead;
    return String((d && d.textContent) || "").trim().slice(0, 120);
  }
  // {heading, closeBtn} when d is a dismissible informational
  // dialog, else null. Pure gate-keeping — the caller clicks.
  function infoDialogDismissal(d) {
    if (!d || !isVisibleEl(d)) return null;
    // Gate 1: an informational dialog never asks for input.
    try {
      if (typeof d.querySelector === "function" &&
          d.querySelector('input, textarea, select, [contenteditable="true"]')) {
        return null;
      }
    } catch (e) { return null; }
    const btns = Array.from(typeof d.querySelectorAll === "function"
      ? d.querySelectorAll('[role="button"], button, a') : []);
    // Gate 2: no primary/destructive action among its buttons.
    const btnTexts = btns.map(b => normText(b.textContent));
    if (btnTexts.some(t => PROTECTED_DIALOG_ACTIONS.some(p =>
        t === p || t.startsWith(p + " ")))) return null;
    // Gate 3: the whitelist itself — a known informational pattern
    // in the heading or the dialog's opening text.
    const heading = dialogHeadingText(d);
    const opening = normText(String(d.textContent || "").slice(0, 200));
    if (!INFO_MODAL_PATTERNS.some(re =>
        re.test(normText(heading)) || re.test(opening))) return null;
    // Dismissal control: the "Close" button first, the X (aria-label
    // "Close") second — the two shapes the VIN modal ships.
    const closeBtn = btns.find(b => normText(b.textContent) === "close") ||
      btns.find(b => normText((typeof b.getAttribute === "function" &&
        b.getAttribute("aria-label")) || "") === "close");
    if (!closeBtn) return null;
    return { heading, closeBtn };
  }
  async function dismissInfoModals() {
    let dismissed = 0;
    // A dismissed modal can be replaced by a sibling (Facebook
    // stacks these), so re-scan a few times; the cap keeps a
    // pathological page from looping the filler forever.
    for (let round = 0; round < 3; round++) {
      const dialogs = Array.from(document.querySelectorAll(
        '[role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
      let target = null, info = null;
      for (const d of dialogs) {
        const r = infoDialogDismissal(d);
        if (r) { target = d; info = r; break; }
      }
      if (!target) break;
      realisticClick(info.closeBtn);
      recordStepNote("InfoModal", "info_modal_dismissed",
        info.heading, "", target);
      dismissed++;
      await sleep(500);
    }
    return dismissed;
  }

  // ---- form map (v3.2): the never-empty-diagnostics companion -------
  // When a required field fails without ever being located, a bare
  // "not found" teaches nothing. The form map snapshots the first ~12
  // VISIBLE controls on the failing step — tag / type / role /
  // aria-label plus the container label location computed for each —
  // so the NEXT Facebook label change is legible from the database
  // row of the first failed run. It rides the same three channels as
  // a field diagnostic (console line, JOB_FAILED payload, storage).
  const FORM_MAP_SELECTOR =
    'input, textarea, select, [role="combobox"], [role="button"], ' +
    '[aria-haspopup], [contenteditable="true"]';
  function formMapEntries(limit) {
    // The map is evidence about the FORM — preview-pane controls are
    // excluded (v2.1.4) so a future label change reads cleanly.
    return Array.from(document.querySelectorAll(FORM_MAP_SELECTOR))
      .filter(el => isVisibleEl(el) && isFormCandidate(el))
      .slice(0, limit || 12)
      .map(el => {
        const d = describeElement(el);
        return {
          tag: d.tag, type: d.type, role: d.role, ariaLabel: d.ariaLabel,
          containerLabel: String(containerLabel(el) || "").slice(0, 120)
        };
      });
  }
  function recordFormMap() {
    if (formMapRecorded) return;
    formMapRecorded = true;
    const entry = {
      field: "__form_map__",
      element: null,
      rungsAttempted: [],
      readBack: "",
      expected: null,
      cdpError: null,
      note: "form_map",
      formMap: formMapEntries(12)
    };
    console.log("[AutoLaunch] field_diag " + JSON.stringify(entry));
    jobDiags.push(entry);
    try {
      chrome.runtime.sendMessage(
        { type: "AUTOLAUNCH_FIELD_DIAG", queueId, diag: entry },
        () => { void chrome.runtime.lastError; });
    } catch (e) { /* the console + job-payload records above still stand */ }
  }

  // Climb the ladder for one stubborn field; true only when a READ-BACK
  // matches the payload (verify-or-report stays the arbiter). On total
  // exhaustion the forensic record is written here, once per field.
  async function escalatedRefill(field) {
    const readNow = () => { try { return field.read(); } catch (e) { return ""; } };
    const settled = () => valueMatches(readNow(), field.expected, field.kind);

    noteRung(field.name, "rung1");
    try { await field.rung1(); } catch (e) {}
    if (settled()) return true;

    noteRung(field.name, "rung2");
    try { await rung2Fill(field); } catch (e) {}
    if (settled()) return true;

    noteRung(field.name, "rung3");
    try { await rung3Fill(field); } catch (e) {}
    if (settled()) return true;

    recordFieldDiagnostic(field, readNow());
    return false;
  }

  // Combobox/dropdown-style fields: open, type the value, then click the
  // option that matches. Returns true when an option was picked or the
  // input itself holds the value afterwards.
  async function fillCombobox(keywords, value) {
    const el = findField(keywords, 'input[role="combobox"], input');
    if (!el || !value) return false;
    el.focus();
    el.click();
    nativeSetValue(el, String(value));
    await sleep(1200);
    const wanted = String(value).toLowerCase();
    const options = Array.from(document.querySelectorAll('[role="option"], [role="listbox"] *'));
    const match = options.find(o =>
      (o.textContent || "").trim().toLowerCase() === wanted ||
      (o.textContent || "").trim().toLowerCase().startsWith(wanted));
    if (match) { match.click(); await sleep(500); return true; }
    return normText(el.value) === wanted;
  }

  async function fillSelectOrListbox(keywords, candidates) {
    // Native <select> first — located by its own label, or (v3.2) by
    // container text when the select itself is bare. Form region
    // only (v2.1.4): a <select> rendered inside the preview pane is
    // not a field.
    const sels = Array.from(document.querySelectorAll("select")).filter(isFormCandidate);
    const sel = sels.find(s => keywords.some(k => fieldLabel(s).includes(k))) ||
      sels.find(s => labelTextMatches(containerLabel(s), keywords));
    if (sel) {
      for (const cand of candidates) {
        if (!cand) continue;
        const opt = Array.from(sel.options).find(o =>
          (o.textContent || "").toLowerCase().includes(String(cand).toLowerCase()) ||
          (o.value || "").toLowerCase().includes(String(cand).toLowerCase()));
        if (opt) {
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
          setter.call(sel, opt.value);
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          sel.dispatchEvent(new Event("input", { bubbles: true }));
          return true;
        }
      }
    }
    // Listbox-style (Facebook custom dropdowns): open, then click option
    const trigger = findAnyField(keywords);
    if (trigger) {
      trigger.click();
      await sleep(900);
      for (const cand of candidates) {
        if (!cand) continue;
        const opt = Array.from(document.querySelectorAll('[role="option"]'))
          .filter(isFormCandidate)
          .find(o => (o.textContent || "").toLowerCase().includes(String(cand).toLowerCase()));
        if (opt) { opt.click(); await sleep(400); return true; }
      }
    }
    return false;
  }

  // ---- step-2 colors + clean title (v2.1.3, header note 13) --------------
  // The color options render in a portal listbox OUTSIDE the field's
  // container, so they are collected document-wide, like everywhere
  // else in this file.
  function colorOptionElements() {
    return Array.from(document.querySelectorAll('[role="option"], [role="menuitem"]'))
      .filter(el => isVisibleEl(el) && isFormCandidate(el));
  }
  async function waitForColorOptions(timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 2500);
    let opts = colorOptionElements();
    while (!opts.length && Date.now() < deadline) {
      await sleep(400);
      opts = colorOptionElements();
    }
    return opts;
  }
  function colorReadBackOk(readBack, chosenText) {
    const rb = normText(readBack), ch = normText(chosenText);
    if (!rb || !ch) return false;
    return rb === ch || rb.includes(ch) || ch.includes(rb);
  }

  // Fill one of Facebook's fixed-list color dropdowns. The dealer
  // string is normalized against the options ACTUALLY offered
  // (rankColorOptions); the pick is READ BACK from the trigger and,
  // on a miss, retried once with the next-best candidate. Clicks use
  // the realistic sequence with the trusted CDP click as fallback.
  // Every outcome lands in a step note; returns true only when the
  // read-back shows the intended color. Never throws, never fatal.
  async function fillColorDropdown(fieldName, keywords, rawColor) {
    const requested = String(rawColor || "");
    let trigger = null;
    try {
      trigger = findAnyField(keywords);
      if (!trigger) {
        recordStepNote(fieldName, "color_field_not_present",
          "requested '" + requested + "'", "");
        return false;
      }
      // Native <select> variant: rank against its real options and
      // set it directly (the same native-setter path as rung 1).
      if ((trigger.tagName || "").toUpperCase() === "SELECT") {
        const optTexts = Array.from(trigger.options || [])
          .map(o => String(o.text || o.value || ""));
        let rankedSel = rankColorOptions(requested, optTexts);
        let defaultedSel = false;
        if (!rankedSel.length) {
          const dflt = defaultColorOptionForField(fieldName, optTexts);
          if (dflt) { rankedSel = [dflt]; defaultedSel = true; }
        }
        if (!rankedSel.length) {
          recordStepNote(fieldName, "color_no_option_match",
            "requested '" + requested + "'; options: " + optTexts.join(" / "),
            extractValue(trigger), trigger);
          return false;
        }
        const opt = Array.from(trigger.options || [])
          .find(o => normText(o.text || o.value) === normText(rankedSel[0]));
        if (opt) {
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
          setter.call(trigger, opt.value);
          trigger.dispatchEvent(new Event("change", { bubbles: true }));
          trigger.dispatchEvent(new Event("input", { bubbles: true }));
        }
        const rbSel = extractValue(trigger);
        const goodSel = colorReadBackOk(rbSel, rankedSel[0]);
        recordStepNote(fieldName,
          goodSel && defaultedSel ? "color_defaulted" : (goodSel ? "color_set" : "color_readback_mismatch"),
          "requested '" + requested + "' -> option '" + rankedSel[0] + "'" +
            (defaultedSel ? " (defaulted: no coordinating match)" : ""),
          rbSel, trigger);
        return goodSel;
      }
      // Already showing a defensible color (a re-run, or an earlier
      // step pass set it)? Don't churn the dropdown. v2.1.83: judge
      // by the VALUE portion of the trigger text (label stripped via
      // colorValueFromTriggerText) — an unset field's raw text is
      // just its label ("Interior color"), which the old check
      // mistook for a set color whenever the request was empty, so
      // the dropdown stayed blank and Facebook kept Next disabled.
      const before = extractValue(trigger);
      const beforeValue = colorValueFromTriggerText(before, keywords);
      if (beforeValue && (rankColorOptions(requested, [before]).length || !normText(requested))) {
        recordStepNote(fieldName, "color_already_set",
          "requested '" + requested + "'", before, trigger);
        return true;
      }
      // Open it: realistic click first, trusted CDP click as fallback.
      let options = [];
      realisticClick(trigger);
      options = await waitForColorOptions(2000);
      if (!options.length) {
        await cdpClickEl(trigger);
        options = await waitForColorOptions(2000);
      }
      if (!options.length) {
        recordStepNote(fieldName, "color_options_never_opened",
          "requested '" + requested + "'", extractValue(trigger), trigger);
        return false;
      }
      const ranked = rankColorOptions(requested,
        options.map(o => String(o.textContent || "")));
      let defaulted = false;
      if (!ranked.length) {
        const dflt = defaultColorOptionForField(fieldName,
          options.map(o => String(o.textContent || "")));
        if (dflt) { ranked.push(dflt); defaulted = true; }
      }
      if (!ranked.length) {
        recordStepNote(fieldName, "color_no_option_match",
          "requested '" + requested + "'; options: " +
            options.map(o => String(o.textContent || "").trim()).slice(0, 16).join(" / "),
          extractValue(trigger), trigger);
        try { dispatchKeyboard(trigger, "keydown", { key: "Escape", code: "Escape" }); } catch (e) {}
        return false;
      }
      // Best candidate first; a failed read-back earns ONE retry with
      // the next-best candidate. Per attempt: realistic click, then a
      // trusted CDP click if the option is still on screen and the
      // value still hasn't taken.
      let lastRead = "";
      const attempts = Math.min(2, ranked.length);
      for (let attempt = 0; attempt < attempts; attempt++) {
        const wanted = ranked[attempt];
        let opt = colorOptionElements()
          .find(o => normText(o.textContent) === normText(wanted));
        if (!opt) {
          // The list closed after the previous attempt — reopen it.
          const t2 = findAnyField(keywords);
          if (t2) trigger = t2;
          realisticClick(trigger);
          await waitForColorOptions(2000);
          opt = colorOptionElements()
            .find(o => normText(o.textContent) === normText(wanted));
          if (!opt) continue;
        }
        try { opt.scrollIntoView({ block: "center" }); } catch (e) {}
        await sleep(150);
        realisticClick(opt);
        await sleep(600);
        const t3 = findAnyField(keywords);
        if (t3) trigger = t3;
        lastRead = extractValue(trigger);
        if (colorReadBackOk(lastRead, wanted)) {
          recordStepNote(fieldName, defaulted ? "color_defaulted" : "color_set",
            "requested '" + requested + "' -> option '" + wanted + "'" +
              (defaulted ? " (defaulted: no coordinating match)" : ""),
            lastRead, trigger);
          return true;
        }
        if (isVisibleEl(opt)) {
          await cdpClickEl(opt);
          await sleep(600);
          const t4 = findAnyField(keywords);
          if (t4) trigger = t4;
          lastRead = extractValue(trigger);
          if (colorReadBackOk(lastRead, wanted)) {
            recordStepNote(fieldName, defaulted ? "color_defaulted" : "color_set",
              "requested '" + requested + "' -> option '" + wanted + "' (cdp click)" +
                (defaulted ? " (defaulted: no coordinating match)" : ""),
              lastRead, trigger);
            return true;
          }
        }
      }
      recordStepNote(fieldName, "color_readback_mismatch",
        "requested '" + requested + "'; tried: " + ranked.slice(0, attempts).join(" / "),
        lastRead, trigger);
      return false;
    } catch (e) {
      try {
        recordStepNote(fieldName, "color_error",
          "requested '" + requested + "': " + (e && e.message ? e.message : "unknown"),
          "", trigger);
      } catch (e2) { /* a note about a note — nothing left to do */ }
      return false;
    }
  }

  // Clean title. In Facebook's current variant the control is a
  // custom clickable div — the old locator only knew real inputs and
  // [role="checkbox"], and its bare .click() was never verified, so
  // the box silently stayed unchecked (first successful live run).
  // Locate by checkbox semantics first, then by the labelled row;
  // click with the real machinery (realistic, then CDP); verify the
  // checked state afterwards and record the outcome.
  function findCleanTitleControl() {
    const boxes = Array.from(document.querySelectorAll(
      'input[type="checkbox"], [role="checkbox"]')).filter(isFormCandidate);
    const box = boxes.find(b =>
      nearbyText(b).includes("clean title") || fieldLabel(b).includes("clean"));
    if (box) return { stateEl: box, clickEl: box };
    const labelled = Array.from(document.querySelectorAll("div, label, span"))
      .filter(el => isVisibleEl(el) && isFormCandidate(el))
      .find(elm => {
        if (String(elm.textContent || "").length > 300) return false;
        return normText(containerLeadingText(elm)).includes("clean title") ||
          labelTextMatches(containerLabel(elm), ["clean title"]);
      });
    if (labelled) {
      let inner = null;
      try {
        inner = labelled.querySelector('input[type="checkbox"], [role="checkbox"]');
      } catch (e) { inner = null; }
      return { stateEl: inner || labelled, clickEl: labelled };
    }
    return null;
  }
  function cleanTitleState(el) {
    if (!el) return null;
    if ((el.tagName || "").toUpperCase() === "INPUT") return el.checked === true;
    const aria = typeof el.getAttribute === "function" ? el.getAttribute("aria-checked") : null;
    if (aria === "true") return true;
    if (aria === "false") return false;
    if (el.checked === true) return true;
    return null;
  }
  async function fillCleanTitle() {
    try {
      const found = findCleanTitleControl();
      if (!found) {
        // Nothing to record when this step doesn't even mention a
        // clean title (it lives on step 2; step 1 stays silent) —
        // but a page that TALKS about a clean title without giving
        // us a clickable control is worth a note.
        const pageMentions = normText(
          (document.body && document.body.innerText) || "").includes("clean title");
        if (pageMentions) {
          recordStepNote("CleanTitle", "clean_title_not_found",
            "page mentions clean title; no clickable control resolved", "");
        }
        return false;
      }
      const state0 = cleanTitleState(found.stateEl);
      if (state0 === true) {
        recordStepNote("CleanTitle", "clean_title_already_checked", "", "checked", found.clickEl);
        return true;
      }
      realisticClick(found.clickEl);
      await sleep(500);
      let state = cleanTitleState(found.stateEl);
      if (state === true) {
        recordStepNote("CleanTitle", "clean_title_checked", "via dom click", "checked", found.clickEl);
        return true;
      }
      if (state === null && state0 === null) {
        // The state was never readable — one click is all we dare:
        // a second could toggle an already-checked box back OFF.
        recordStepNote("CleanTitle", "clean_title_state_unreadable",
          "clicked once; checked state could not be read back", "", found.clickEl);
        return false;
      }
      // Readably still unchecked — the trusted click decides.
      await cdpClickEl(found.clickEl);
      await sleep(500);
      state = cleanTitleState(found.stateEl);
      if (state === true) {
        recordStepNote("CleanTitle", "clean_title_checked", "via cdp click", "checked", found.clickEl);
        return true;
      }
      recordStepNote("CleanTitle", "clean_title_still_unchecked",
        "dom + cdp clicks landed; state still reads unchecked", "", found.clickEl);
      return false;
    } catch (e) {
      try {
        recordStepNote("CleanTitle", "clean_title_error",
          (e && e.message) ? e.message : "unknown", "");
      } catch (e2) { /* nothing left to do */ }
      return false;
    }
  }

  // Year/Make/Model are cascading on Facebook: Make options only enable
  // once Year is set, Model once Make is. Poll briefly for the next
  // field to become usable before filling it.
  async function waitForEnabled(keywords, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 4000);
    while (Date.now() < deadline) {
      const el = findAnyField(keywords);
      if (el && !el.disabled && el.getAttribute("aria-disabled") !== "true") return el;
      await sleep(500);
    }
    return findAnyField(keywords);
  }

  async function fillYearMakeModel() {
    if (fieldPresent(["year"]) && car.year) {
      await fillSelectOrListbox(["year"], [String(car.year)]) ||
        await fillCombobox(["year"], car.year);
      await sleep(700);
    }
    if (fieldPresent(["make"]) && car.make) {
      await waitForEnabled(["make"]);
      await fillSelectOrListbox(["make"], [car.make]) ||
        await fillCombobox(["make"], car.make);
      await sleep(700);
    }
    if (fieldPresent(["model"]) && car.model) {
      await waitForEnabled(["model"]);
      await fillSelectOrListbox(["model"], [car.model]) ||
        await fillCombobox(["model"], car.model);
      await sleep(700);
    }
  }

  // ---- photo fetching (see note 7 in the header) -----------------------
  // Same project URL + publishable key the background worker uses; the
  // photo-proxy is an Edge Function on that project that streams dealer
  // photos back with CORS * (built for the web app, reused here).
  const PHOTO_PROXY_URL = "https://api.autolaunch.org/functions/v1/photo-proxy";
  const SUPABASE_ANON_KEY = "sb_publishable_hkEU-TniEPk-ShSxBZQ-kQ_zGrDUC8w";

  function base64ToBlob(base64, contentType) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: contentType || "image/jpeg" });
  }

  function relayPhoto(url) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({ type: "AUTOLAUNCH_FETCH_PHOTO", url }, resp => {
          void chrome.runtime.lastError;
          resolve(resp || null);
        });
      } catch (e) { resolve(null); }
    });
  }

  // One photo, two stages: background relay first (no CORS wall), then
  // the photo-proxy. Throws only when both stages failed, so the caller
  // can skip to the next photo exactly like the old direct fetch did.
  async function fetchPhotoBlob(url) {
    const relayed = await relayPhoto(url);
    if (relayed && relayed.ok && relayed.base64) {
      return base64ToBlob(relayed.base64, relayed.contentType);
    }
    const res = await fetch(PHOTO_PROXY_URL + "?url=" + encodeURIComponent(url), {
      headers: { apikey: SUPABASE_ANON_KEY }
    });
    if (!res.ok) throw new Error("photo_proxy_" + res.status);
    return res.blob();
  }

  // [PURE-PHOTOS-BEGIN] — extracted and unit-exercised by the test
  // harness; keep these free of DOM/chrome references.
  // The same dealer photo arrives at several sizes (image_url is the
  // width=500 variant, photos[] entries are width=1600). The dedupe key
  // therefore ignores the width parameter entirely: origin + pathname
  // (+ any remaining query) identifies the photo; among variants of
  // one photo the WIDEST wins (no width parameter = original = widest).
  function photoUrlKey(u) {
    try {
      const url = new URL(u);
      url.searchParams.delete("width");
      const rest = url.searchParams.toString();
      return url.origin + url.pathname + (rest ? "?" + rest : "");
    } catch (e) {
      return String(u).replace(/([?&])width=\d+/g, "$1").replace(/[?&]$/, "");
    }
  }
  function photoUrlWidth(u) {
    try {
      const w = new URL(u).searchParams.get("width");
      return w == null ? Infinity : (parseInt(w, 10) || 0);
    } catch (e) {
      const m = /[?&]width=(\d+)/.exec(String(u));
      return m ? parseInt(m[1], 10) : Infinity;
    }
  }
  function dedupePhotoUrls(urls, cap) {
    const byKey = new Map(); // key -> best URL, in first-seen order
    for (const u of urls) {
      if (typeof u !== "string" || !u.startsWith("http")) continue;
      const key = photoUrlKey(u);
      const prev = byKey.get(key);
      if (prev === undefined || photoUrlWidth(u) > photoUrlWidth(prev)) {
        byKey.set(key, u);
      }
    }
    return [...byKey.values()].slice(0, cap || 12);
  }

  // Card-as-last-photo plan (v2.1.90, header note 45): the
  // dealer photos attach in order; when the job's reel
  // carries an end-card still, the card rides LAST and the
  // dealer set is capped so dealer + card never exceeds
  // Facebook's 20-photo listing cap — a 20+ dealer set
  // attaches its first 19 + the card, a shorter set
  // attaches whole + the card. No usable card (absent,
  // blank, not a string) returns the dealer list itself,
  // untouched. This plan shapes the ATTACH only: every
  // photo gate keeps reading the dealer list alone.
  function planPhotoAttach(dealerUrls, cardUrl) {
    const dealer = Array.isArray(dealerUrls) ? dealerUrls.slice() : [];
    const card = typeof cardUrl === "string" ? cardUrl.trim() : "";
    if (!card) return dealer;
    return dealer.slice(0, 19).concat([card]);
  }
  // [PURE-PHOTOS-END]

  function photoUrls() {
    const urls = [];
    // 3.31 (header note 55): the rep's own photos lead the listing.
    if (Array.isArray(car.custom_photo_urls)) {
      car.custom_photo_urls.forEach(u => { if (typeof u === "string" && u.startsWith("http")) urls.push(u); });
    }
    if (car.image_url) urls.push(car.image_url);
    for (const key of ["photos", "images", "image_urls", "photo_urls"]) {
      if (Array.isArray(car[key])) {
        car[key].forEach(u => { if (typeof u === "string" && u.startsWith("http")) urls.push(u); });
      }
    }
    // Matthew's target: up to 20 photos per listing — Facebook's
    // ceiling, and what the scraper already stores (raised from 12
    // on 2026-10-23 at his request). Counted AFTER normalization
    // dedupe, so a photo at two sizes counts once (v3.1).
    return dedupePhotoUrls(urls, 20);
  }

  // Preview tiles = the distinct photo previews Facebook rendered.
  // The same object URL is reused across a tile and the big preview,
  // so count distinct srcs, not <img> elements.
  function photoPreviewCount() {
    const srcs = new Set();
    document.querySelectorAll('img[src^="blob:"], img[src^="data:"]')
      .forEach(im => { if (im.src) srcs.add(im.src); });
    return srcs.size;
  }

  // The remove (×) button of the LAST photo tile: a "remove"-labelled
  // button sitting in a container that also holds a blob preview img.
  function lastPhotoRemoveButton() {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(b => {
      const lab = (b.getAttribute("aria-label") || "").toLowerCase();
      if (!lab.includes("remove")) return false;
      let node = b;
      for (let i = 0; i < 6 && node; i++) {
        node = node.parentElement;
        if (node && node.querySelector && node.querySelector('img[src^="blob:"]')) return true;
      }
      return false;
    });
    return btns[btns.length - 1] || null;
  }

  // Facebook caps vehicle listings at 20 photos. If its uploader merged
  // in leftovers (a prior attempt in the same tab), trim back to the cap
  // with the tiles' own remove buttons. False = could not get under it.
  async function trimPhotoPreviews(max) {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (photoPreviewCount() <= max) return true;
      const btn = lastPhotoRemoveButton();
      if (!btn) return false;
      realisticClick(btn);
      await sleep(700);
    }
    return photoPreviewCount() <= max;
  }

  async function attachPhotos(urls) {
    // [PWV348-PHOTOS] (v2.1.148, note 95): the staged
    // batch, when this call is the job's dealer set.
    const pwvRes348 = await tryAttachPhotosStaged348(urls);
    if (pwvRes348) return pwvRes348;
    // [PWV351-CLASSIC-HANDOFF-BEGIN] — the staged
    // fallback cleared the grid and handed the photo
    // step to the classic path: mark the stage on the
    // diag so the handoff is observable (v2.1.151).
    if (pwv351FallbackStage === "classic-pending") {
      pwv351FallbackStage = "classic-running";
      recordStepNote("pwv348_photos",
        "pwv351 fallback stage 3/classic-start: the classic photo path is running");
    }
    // [PWV351-CLASSIC-HANDOFF-END]
    const input = document.querySelector('input[type="file"][accept*="image"], input[type="file"]');
    if (!input) return { ok: false, reason: "photo_input_not_found" };
    const before = photoPreviewCount();
    // Fetch EVERY photo first (relay → photo-proxy per URL; a URL dead
    // both ways costs one skip, exactly as before). A direct fetch of
    // the dealer URL from this page is CORS-blocked by design of the
    // photo servers — never add one back here.
    const files = [];
    for (const url of urls) {
      let blob;
      try { blob = await fetchPhotoBlob(url); } catch (e) { continue; }
      const name = (url.split("/").pop() || `photo-${files.length}.jpg`).split("?")[0];
      files.push(new File([blob], name, { type: blob.type || "image/jpeg" }));
    }
    if (!files.length) return { ok: false, reason: "photo_download_failed" };
    // Assign the finished set EXACTLY ONCE (v3.1): Facebook MERGES
    // every input.files assignment into its uploader's internal list,
    // so the old per-photo cumulative assignment re-added earlier
    // photos on every pass (1+2+…+12 ≈ 70 attachments in run 4).
    const dt = new DataTransfer();
    files.forEach(f => dt.items.add(f));
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    // Verify via preview tiles: wait for the count to show up and
    // settle (two equal reads in a row), capped at ~16s.
    let count = before, stableReads = 0;
    for (let i = 0; i < 20; i++) {
      await sleep(800);
      const now = photoPreviewCount();
      if (now === count && now > before) { stableReads++; if (stableReads >= 2) break; }
      else stableReads = 0;
      count = now;
      if (count - before >= files.length && i >= 2) break;
    }
    const attached = count - before;
    if (attached <= 0) return { ok: false, reason: "photo_preview_never_appeared" };
    if (count > 20) {
      // Over Facebook's hard ceiling — trim, or fail honestly.
      const trimmed = await trimPhotoPreviews(20);
      count = photoPreviewCount();
      if (!trimmed || count > 20) return { ok: false, reason: "photo_overflow" };
    }
    const result = { ok: true, count: Math.max(attached, 0) };
    if (attached > files.length) {
      // Facebook kept extras (merge leftovers) but we are within its
      // limits — a warning for the banner, not a failure.
      result.warning = "photo_overshoot:" + attached + "_of_" + files.length;
      result.shownCount = count;
    }
    return result;
  }

  // [PURE-INTRO-VIDEO-BEGIN] — extracted and unit-exercised by
  // the test harness; keep these free of DOM/chrome references.
  // Intro-video attach decisions (v2.1.53, header note 27).
  // Facebook's vehicle composer caps a listing video at 60
  // seconds; the duration probe answers in float seconds, and
  // only a duration the browser actually reported can convict —
  // an unreadable duration (0/NaN) proceeds and lets Facebook's
  // own processing be the judge, exactly like the app's upload
  // probe treats unreadable as 0.
  const INTRO_VIDEO_MAX_SECONDS = 60;
  function introDurationSkip(durationSec) {
    if (typeof durationSec === "number" && isFinite(durationSec) &&
        durationSec > INTRO_VIDEO_MAX_SECONDS) {
      return "intro_video_too_long";
    }
    return null;
  }
  // One poll of the composer's video area, decided purely:
  // stillLoading = the "must finish loading" notice is up;
  // removePresent = the "Remove video" control exists (the
  // processed state's signature); counterAttached = the Videos
  // counter reads 1/1; count = the counter as a number. Done
  // requires the processed signature AND the loading notice
  // gone AND THE COUNTER ITSELF (v2.1.87, header note 42):
  // the signature fires when Facebook accepts a clip into
  // its pipeline, the counter only when ingest completes —
  // for a 20 MB reel those are minutes apart, and a "done"
  // read against the signature alone is how 2.86 honestly
  // read back 0. Signature without the counter is still
  // waiting. A video that vanishes on its own mid-wait
  // (counter lost, nothing loading, nothing to remove) was
  // rejected by Facebook — a skip, not a timeout.
  function introProcessingVerdict(obs) {
    const o = obs || {};
    const counted = typeof o.count === "number"
      ? o.count >= 1 : o.counterAttached === true;
    if (o.removePresent && !o.stillLoading && counted) return "done";
    if (!o.stillLoading && !o.removePresent && !o.counterAttached &&
        o.everAttached) return "rejected";
    if (o.elapsedMs >= o.timeoutMs) return "timeout";
    return "wait";
  }
  // decideReelVerify (v2.1.86, header note 41; retry gate
  // narrowed v2.1.87, header note 42): after an attach
  // attempt settles, the composer's Videos counter read-back
  // is the only witness that counts. verified = the counter
  // shows the clip (>= 1). retry = a missed read-back earns
  // exactly ONE more attempt with the same downloaded bytes
  // — but ONLY on the clean miss ("rejected": Facebook took
  // the clip off the form, nothing is in flight). After a
  // "timeout" — budget spent, the upload possibly still
  // ingesting — or any other unsettled ending, re-setting
  // input.files would merge a duplicate into Facebook's
  // uploader; the verdict defers to the binding pre-Publish
  // check instead. In doubt, defer.
  function decideReelVerify(attemptsUsed, readBackCount, lastVerdict) {
    const verified = typeof readBackCount === "number" &&
      isFinite(readBackCount) && readBackCount >= 1;
    const retry = !verified && attemptsUsed < 2 &&
      lastVerdict === "rejected";
    const inFlight = !verified && lastVerdict !== "rejected";
    return { verified, retry, inFlight };
  }
  // reelProcessBudgetMs (v2.1.87, header note 42): the
  // per-attempt processing budget scales with the clip's
  // size — 120s base + 10s per MB, capped at 360s. The flat
  // 120s of <=2.86 was sized by the 5 MB intro video; a
  // 20 MB reel's ingest outran it while still healthy.
  function reelProcessBudgetMs(blobSize) {
    const mb = (typeof blobSize === "number" && isFinite(blobSize) &&
      blobSize > 0) ? blobSize / 1000000 : 0;
    return Math.min(360000, Math.round(120000 + mb * 10000));
  }
  // applyPrePublishVerdict (v2.1.87, header note 42): the
  // pre-Publish observation is BINDING in both directions —
  // it can rescue an early unverified outcome (the clip
  // finished ingesting during the step walk — the CR-V
  // pattern) and it can convict an early verified one (the
  // counter read 1 at attach time and 0 at the Publish
  // step). Returns a new outcome; the early outcome is
  // evidence, not the verdict.
  function applyPrePublishVerdict(outcome, late) {
    const o = Object.assign({}, outcome || {});
    const l = late || {};
    const count = typeof l.count === "number" && isFinite(l.count)
      ? l.count : 0;
    o.verified = count >= 1;
    o.readBack = count;
    o.finalStage = l.stage || "prepublish";
    return o;
  }
  // compactReelTrace (v2.1.87, header note 42): crush the
  // counter checkpoints into what the diag can carry —
  // where the counter FIRST read >= 1 (checkpoint name +
  // elapsed seconds), every checkpoint where it DROPPED
  // against the previous one, and the final count. Drops,
  // first-sighting and final win any argument with the
  // char budget.
  function compactReelTrace(points) {
    const pts = Array.isArray(points) ? points : [];
    if (!pts.length) return "";
    let first = null;
    const drops = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i] || {};
      if (first === null && typeof p.count === "number" && p.count >= 1) {
        first = p;
      }
      const prev = i > 0 ? (pts[i - 1] || {}) : {};
      if (i > 0 && typeof p.count === "number" &&
          typeof prev.count === "number" && p.count < prev.count) {
        drops.push(String(p.name || "?"));
      }
    }
    const last = pts[pts.length - 1] || {};
    const parts = [first
      ? `first:${first.name}@${Math.round((first.atMs || 0) / 1000)}s`
      : "first:none"];
    if (drops.length) parts.push("drops:" + drops.join(","));
    parts.push(`final:${last.count != null ? last.count : "?"}`);
    return parts.join(" ");
  }
  // [PURE-INTRO-VIDEO-END]

  // [GATE318-PURE-BEGIN]
  // [PURE-REEL-GATE-C-BEGIN] — extracted and unit-exercised
  // by the test harness; keep these free of DOM/chrome
  // references.
  // decideReelGateContinue (v2.1.118, background note 69):
  // the ready-only gate's read of the UNCHANGED create-flow
  // attach outcome, for a gated poster job. verified
  // proceeds. A named skip (download failed / empty / too
  // long / input not found) aborts — for a flagged car a
  // clip that cannot be included is never a bare post. An
  // attempt history whose LAST verdict is "timeout" with
  // the clip demonstrably registered (everAttached)
  // proceeds on deferral: the form itself refuses to
  // advance while the loading notice is up, and the
  // binding pre-Publish verdict decides. A last verdict of
  // "rejected", a no-input attempt, or an outcome in which
  // nothing ever registered aborts as no_register.
  function decideReelGateContinue(outcome) {
    const o = outcome || {};
    if (o.verified === true) return { proceed: true, stage: "verified" };
    if (typeof o.skip === "string" && o.skip) {
      return { proceed: false, stage: o.skip };
    }
    const log = Array.isArray(o.attemptLog) ? o.attemptLog : [];
    const last = log.length ? log[log.length - 1] : null;
    if (last && last.verdict === "timeout" && o.everAttached === true) {
      return { proceed: true, stage: "ingest_deferred" };
    }
    if (last && last.verdict === "rejected") {
      return { proceed: false, stage: "rejected" };
    }
    if (last && last.verdict === "no_input") {
      return { proceed: false, stage: "reel_input_not_found" };
    }
    if (o.attempted !== true) {
      return { proceed: false, stage: "not_attempted" };
    }
    return { proceed: false, stage: "no_register" };
  }
  // [PURE-REEL-GATE-C-END]
  // [GATE318-PURE-END]

  // [PURE-LIVENESS-BEGIN] — extracted and unit-exercised by
  // the test harness; keep these free of DOM/chrome references.
  // Job-liveness verdict (v2.54, header note 28). The worker
  // answers the AUTOLAUNCH_JOB_LIVENESS ask with { live: true }
  // or { live: false, reason }. ONLY a well-formed, explicit
  // "not live" verdict may abort a fill — a missing, malformed,
  // errored or timed-out answer is uncertainty, and uncertainty
  // always proceeds exactly as the fill did before this check
  // existed. Returns the worker's reason string when the fill
  // must abort, null when it may proceed.
  function livenessAbortReason(resp) {
    if (resp && resp.live === false &&
        typeof resp.reason === "string" && resp.reason) {
      return resp.reason;
    }
    return null;
  }
  // [PURE-LIVENESS-END]

  // Every wait for the worker is raced against a clock
  // (v2.54, header note 28): a service worker that never
  // answers must read as an ordinary failure, never as a hang.
  // The relay gets 35s — just past the worker's own 30s fetch
  // abort, so a healthy-but-slow relay answer still lands.
  const VIDEO_RELAY_TIMEOUT_MS = 35 * 1000;
  const VIDEO_DIRECT_TIMEOUT_MS = 30 * 1000;
  const JOB_LIVENESS_TIMEOUT_MS = 5 * 1000;

  function relayVideo(url) {
    return new Promise(resolve => {
      let settled = false;
      const finish = v => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      const timer = setTimeout(() => finish(null), VIDEO_RELAY_TIMEOUT_MS);
      try {
        chrome.runtime.sendMessage({ type: "AUTOLAUNCH_FETCH_VIDEO", url }, resp => {
          void chrome.runtime.lastError;
          clearTimeout(timer);
          finish(resp || null);
        });
      } catch (e) { clearTimeout(timer); finish(null); }
    });
  }

  // The job-liveness ask (v2.54, header note 28): is the job
  // this tab loaded from storage still the worker's live job?
  // Resolves with the worker's verdict object, or null on any
  // transport failure/timeout — the caller treats null as
  // "unknown", and unknown always proceeds (livenessAbortReason).
  function askJobLiveness(queueId) {
    return new Promise(resolve => {
      let settled = false;
      const finish = v => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      const timer = setTimeout(() => finish(null), JOB_LIVENESS_TIMEOUT_MS);
      try {
        chrome.runtime.sendMessage({ type: "AUTOLAUNCH_JOB_LIVENESS", queueId }, resp => {
          void chrome.runtime.lastError;
          clearTimeout(timer);
          finish(resp || null);
        });
      } catch (e) { clearTimeout(timer); finish(null); }
    });
  }

  // The clip bytes, two stages like the photos: the worker relay
  // first (no CORS wall), then a direct fetch — the intro bucket
  // is our own public storage, the one origin a page fetch may
  // legitimately reach. Throws only when both stages failed.
  // Both stages are time-bounded (v2.54, header note 28): the
  // relay answer is raced at 35s above, and the direct fetch
  // aborts at 30s — a stall in either reads as the ordinary
  // download failure the caller already skips on.
  async function fetchVideoBlob(url) {
    const relayed = await relayVideo(url);
    if (relayed && relayed.ok && relayed.base64) {
      return base64ToBlob(relayed.base64, relayed.contentType || "video/mp4");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try { controller.abort(); } catch (e) { /* no-op */ }
    }, VIDEO_DIRECT_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error("video_direct_" + res.status);
      return await res.blob();
    } finally {
      clearTimeout(timer);
    }
  }

  // Duration probe (mirrors the app's own upload probe): a
  // throwaway <video> reads metadata off an object URL. Answers
  // 0 when the browser won't say — introDurationSkip treats 0
  // as "unproven", never as a conviction. Bounded at 10s
  // (v2.54, header note 28): metadata that never arrives
  // answers 0 (proceed) instead of waiting forever.
  const INTRO_PROBE_TIMEOUT_MS = 10 * 1000;
  function probeVideoDuration(blob) {
    return new Promise(resolve => {
      let url = null;
      let finished = false;
      try {
        url = URL.createObjectURL(blob);
        const probe = document.createElement("video");
        probe.preload = "metadata";
        const done = d => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          if (url) { try { URL.revokeObjectURL(url); } catch (e) { /* no-op */ } }
          resolve(isFinite(d) ? d : 0);
        };
        const timer = setTimeout(() => done(0), INTRO_PROBE_TIMEOUT_MS);
        probe.onloadedmetadata = () => done(probe.duration);
        probe.onerror = () => done(0);
        probe.src = url;
      } catch (e) { resolve(0); }
    });
  }

  // The composer's dedicated video input: an accept that names
  // video wins outright; otherwise any file input whose accept
  // mentions mp4/quicktime/webm, or whose nearby labelling says
  // video.
  function findVideoInput() {
    const direct = document.querySelector('input[type="file"][accept*="video"]');
    if (direct) return direct;
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    return inputs.find(i => {
      const accept = (i.getAttribute("accept") || "").toLowerCase();
      if (accept.includes("mp4") || accept.includes("quicktime") ||
          accept.includes("webm")) return true;
      let node = i;
      for (let d = 0; d < 4 && node; d++) {
        node = node.parentElement;
        const lab = (node && node.getAttribute &&
          node.getAttribute("aria-label")) || "";
        if (/add video|video/i.test(lab)) return true;
      }
      return false;
    }) || null;
  }

  function videoLoadingNotice() {
    const t = (document.body.innerText || "").toLowerCase();
    return t.includes("must finish loading");
  }

  function removeVideoButton() {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
    return btns.find(b => {
      const lab = ((b.getAttribute("aria-label") || "") + " " +
        (b.textContent || "")).toLowerCase();
      return lab.includes("remove") && lab.includes("video");
    }) || null;
  }

  function videoCounterAttached() {
    const t = (document.body.innerText || "");
    return /videos?\s*[·•]\s*1\s*\/\s*1/i.test(t);
  }

  // The composer's Videos counter as a NUMBER (v2.1.86):
  // the attach read-back. 0 when the counter is absent or
  // reads 0 — both mean no clip is on the form.
  function videoAttachedCount() {
    const t = (document.body.innerText || "");
    const m = t.match(/videos?\s*[·•]\s*(\d+)\s*\/\s*1/i);
    return m ? parseInt(m[1], 10) : 0;
  }

  // One Videos-counter checkpoint for the attach trace
  // (v2.1.87, header note 42): recorded as a step note (the
  // established evidence channel) and kept for the compact
  // trace that rides the attach outcome. Read-only; a job
  // with no resolved video records nothing at all.
  function traceReelCount(name) {
    if (!introVideo) return;
    let count = 0;
    try { count = videoAttachedCount(); } catch (e) { count = 0; }
    reelTrace.push({ name, count,
      atMs: reelTraceT0 ? Date.now() - reelTraceT0 : 0 });
    recordStepNote("ReelTrace", name, `videos:${count}`, String(count));
  }

  // [REEL320-BEGIN]
  // Create-flow attach cascade (v2.1.120, background
  // note 71): the diagnosis + live census of Nov 14 —
  // in-page DataTransfer injection for VIDEO went
  // 0-for-3 on real composers while native-pipeline
  // delivery went 2-for-2 on two accounts, flipping
  // the Videos counter instantly. The create attempt
  // is now a cascade over every plausible video
  // input: per candidate, one QUICK DataTransfer set
  // (tile-armed, input + change events), then the
  // trusted CDP set on the same candidate; anything
  // that registers hands over to the classic
  // processing poll. The gate's no_register is only
  // earned when the whole cascade runs silent.

  // [PURE-REEL-CASCADE-BEGIN] — extracted and
  // unit-exercised by the test harness; keep these
  // free of DOM/chrome references (values in,
  // values out).
  // Candidate strength, strongest first: the accept
  // names video; the input is tied to an "Add video"
  // tile (the census's dedicated slot: "Add video or
  // drag and drop", its own hidden input beside the
  // Photos input); the accept names a video codec
  // extension; a video-labelled ancestor. 0 = not a
  // video candidate at all.
  function videoCandidateTier(accept, labels) {
    const a = String(accept || "").toLowerCase();
    if (a.includes("video")) return 1;
    const labs = Array.isArray(labels) ? labels : [];
    for (const lab of labs) {
      if (/add video/i.test(String(lab || ""))) return 2;
    }
    if (a.includes("mp4") || a.includes("quicktime") ||
        a.includes("webm")) return 3;
    for (const lab of labs) {
      if (/video/i.test(String(lab || ""))) return 4;
    }
    return 0;
  }
  // The cascade conductor: steps is the ordered
  // record of what has been tried ({mech, cand,
  // result}); the answer is the next step, "poll"
  // once anything has registered, or "exhausted"
  // when every candidate has seen both mechanisms.
  // Per candidate the order is DataTransfer first
  // (one quick set), then CDP on the SAME candidate
  // — the mechanism is the prime suspect, so it is
  // spent before the candidate is.
  function decideReelCascadeStep(state) {
    const s = state || {};
    const steps = Array.isArray(s.steps) ? s.steps : [];
    const n = (typeof s.candidates === "number" &&
      isFinite(s.candidates) && s.candidates > 0)
      ? Math.floor(s.candidates) : 0;
    if (steps.some(x => x && x.result === "registered")) {
      return { action: "poll" };
    }
    if (n === 0) return { action: "exhausted" };
    const tried = (mech, cand) => steps.some(x => x &&
      x.mech === mech && x.cand === cand);
    for (let i = 0; i < n; i++) {
      if (!tried("dt", i)) return { action: "dt", cand: i };
      if (!tried("cdp", i)) return { action: "cdp", cand: i };
    }
    return { action: "exhausted" };
  }
  // How many cascade steps remain (both mechanisms
  // on every untried candidate).
  function reelCascadeStepsLeft(candidates, steps) {
    const n = (typeof candidates === "number" &&
      isFinite(candidates) && candidates > 0)
      ? Math.floor(candidates) : 0;
    const st = Array.isArray(steps) ? steps : [];
    let left = 0;
    for (let i = 0; i < n; i++) {
      if (!st.some(x => x && x.mech === "dt" &&
          x.cand === i)) left += 1;
      if (!st.some(x => x && x.mech === "cdp" &&
          x.cand === i)) left += 1;
    }
    return left;
  }
  // One step's registration window: the attempt's
  // remaining budget divided over the steps left,
  // capped per mechanism — DataTransfer gets a QUICK
  // window (a live input flips its witnesses
  // immediately; a silent one has never once
  // answered late), CDP gets more room (its set
  // lands through the worker's download + protocol
  // round-trip). Floored so every step gets real
  // polls; 0 when no time or no steps remain.
  function reelCascadeWindowMs(remainingMs, stepsLeft, mech) {
    if (!(typeof remainingMs === "number" &&
          isFinite(remainingMs) && remainingMs > 0) ||
        !(typeof stepsLeft === "number" &&
          isFinite(stepsLeft) && stepsLeft > 0)) return 0;
    const cap = mech === "cdp" ? 20000 : 8000;
    const raw = Math.floor(remainingMs / stepsLeft);
    return Math.max(4000, Math.min(cap, raw));
  }
  // [PURE-REEL-CASCADE-END]

  // Every plausible video input in the composer,
  // ordered by candidate strength (videoCandidateTier),
  // document order inside a tier. A decoy now costs
  // one quick window instead of the whole attempt.
  // Capped at four: a composer with more plausible
  // video inputs than that is a page we do not
  // understand, and the budget matters more.
  const REEL_CASCADE_MAX_CANDIDATES = 4;
  function findVideoInputCandidates() {
    const inputs = Array.from(
      document.querySelectorAll('input[type="file"]'));
    const scored = [];
    inputs.forEach((el, idx) => {
      const labels = [];
      let node = el;
      for (let d = 0; d < 4 && node; d++) {
        node = node.parentElement;
        const lab = (node && node.getAttribute &&
          node.getAttribute("aria-label")) || "";
        if (lab) labels.push(lab);
      }
      const found = findVideoTileFor(el);
      if (found && (found.contains || found.depth <= 3)) {
        const t = ((found.tile.getAttribute &&
          found.tile.getAttribute("aria-label") || "") +
          " " + (found.tile.textContent || "")).trim();
        if (t) labels.push(t);
      }
      const tier = videoCandidateTier(
        el.getAttribute("accept") || "", labels);
      if (tier > 0) scored.push({ el, tier, idx });
    });
    scored.sort((x, y) => (x.tier - y.tier) || (x.idx - y.idx));
    return scored.slice(0, REEL_CASCADE_MAX_CANDIDATES)
      .map(s => s.el);
  }

  // The "Add video" tile a candidate belongs to: the
  // nearest clickable in its ancestor chain whose
  // label or text says add-video (the census's "Add
  // video or drag and drop"). Answers {tile, depth,
  // contains} or null; the hunt never throws.
  function findVideoTileFor(input) {
    try {
      let node = input;
      for (let d = 1; d <= 6 && node; d++) {
        node = node.parentElement;
        if (!node) break;
        if (node.querySelectorAll) {
          const clickables = node.querySelectorAll(
            'button, [role="button"], label, a');
          for (const c of clickables) {
            const lab = ((c.getAttribute &&
              c.getAttribute("aria-label") || "") + " " +
              (c.textContent || "")).toLowerCase();
            if (lab.includes("add video")) {
              return { tile: c, depth: d,
                contains: !!(c.contains && c.contains(input)) };
            }
          }
        }
        const ownTag = node.tagName === "BUTTON" ||
          node.tagName === "LABEL" ||
          (node.getAttribute &&
            node.getAttribute("role") === "button");
        const own = ((node.getAttribute &&
          node.getAttribute("aria-label") || "") + " " +
          (node.textContent || "")).toLowerCase();
        if (ownTag && own.includes("add video")) {
          return { tile: node, depth: d,
            contains: !!(node.contains &&
              node.contains(input)) };
        }
      }
    } catch (e) { /* the tile hunt never breaks the attempt */ }
    return null;
  }

  // Arm a candidate through its tile: some composer
  // variants wire the uploader only when the tile is
  // used. The click is picker-safe — the input's own
  // click() is stubbed for this one interaction, so
  // the tile's handler can arm/mount whatever it
  // arms, but no OS file dialog can open and stall
  // the tab; if the stub cannot be installed, the
  // click is skipped entirely. After a click the
  // candidate list is re-read: an armed composer may
  // have mounted a FRESH input at the same rank, and
  // that fresh element is the one to set.
  async function activateVideoTile(input, candIndex) {
    const out = { clicked: false, input: null };
    try {
      const found = findVideoTileFor(input);
      if (!found || !found.tile) return out;
      let stubbed = false;
      const origClick = input.click;
      try { input.click = function () {}; stubbed = true; }
      catch (e) { stubbed = false; }
      if (!stubbed) return out;
      try { found.tile.click(); out.clicked = true; }
      catch (e) { /* arming is best-effort */ }
      try { input.click = origClick; } catch (e) {}
      if (out.clicked) {
        await sleep(700);
        const fresh = findVideoInputCandidates();
        if (fresh[candIndex] && fresh[candIndex] !== input) {
          out.input = fresh[candIndex];
        }
      }
    } catch (e) { /* activation never breaks the attempt */ }
    return out;
  }

  // The census's loading phase, both texts: the
  // classic "must finish loading" and "Loading
  // video...". Either means the clip is still being
  // ingested and the flow may not proceed.
  function videoLoadingPhase() {
    const t = (document.body.innerText || "").toLowerCase();
    return t.includes("must finish loading") ||
      t.includes("loading video");
  }

  // Attached-evidence the text witnesses can miss:
  // a blob/data media element the composer minted
  // for the clip — a <video> preview anywhere (a
  // composer page has no other blob video), or a
  // blob image tile in the media area (the primary
  // input's own neighbourhood, six ancestors up).
  function videoMediaSignal() {
    try {
      const vids = document.querySelectorAll("video");
      for (const v of vids) {
        const s = v.currentSrc || v.src || "";
        if (s.indexOf("blob:") === 0 ||
            s.indexOf("data:") === 0) return true;
      }
      let node = findVideoInput();
      for (let d = 0; d < 6 && node; d++) {
        node = node.parentElement;
      }
      if (node && node.querySelector &&
          node.querySelector(
            'img[src^="blob:"], img[src^="data:"]')) {
        return true;
      }
    } catch (e) { /* witness reads never break the attempt */ }
    return false;
  }

  // The census's file-name witness: after a native
  // set the composer renders the clip's own file
  // name beside the input; a page that never took
  // the file never shows its name.
  function videoFilenameShown(name) {
    try {
      if (!name) return false;
      return (document.body.innerText || "").includes(name);
    } catch (e) { return false; }
  }

  // The DataTransfer set: BOTH the input and change
  // events fire, in the native order — some composer
  // variants key on input, and 3.19's change-only
  // set is one of the shapes that went silent.
  function setVideoFileViaDataTransfer(input, blob, name) {
    const file = new File([blob], name,
      { type: blob.type || "video/mp4" });
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // Watch for ANY registration witness for up to
  // windowMs: the Videos counter, the Remove
  // control, the loading phase, the rendered file
  // name, a blob media element. The first witness
  // wins and is named; filename/media answers are
  // flagged media (attached-evidence, not the
  // processed signature). Silence is a real answer
  // too — it is what moves the cascade on.
  async function watchReelRegistration(windowMs, name) {
    const startedAt = Date.now();
    for (;;) {
      let count = 0;
      try { count = videoAttachedCount(); } catch (e) { count = 0; }
      if (count >= 1) {
        return { seen: true, witness: "counter", media: false };
      }
      if (removeVideoButton()) {
        return { seen: true, witness: "remove", media: false };
      }
      if (videoLoadingPhase()) {
        return { seen: true, witness: "loading", media: false };
      }
      if (videoFilenameShown(name)) {
        return { seen: true, witness: "filename", media: true };
      }
      if (videoMediaSignal()) {
        return { seen: true, witness: "media", media: true };
      }
      if (Date.now() - startedAt >= windowMs) {
        return { seen: false, witness: null, media: false };
      }
      await sleep(1500);
    }
  }
  // [REEL320-END]

  // [PURE-PWV-348-C-BEGIN] — extracted and
  // unit-exercised by harness_helper_348.js; keep pure.
  //
  // Post-with-video gate-wait (v2.1.148, header note
  // 95): after the staged reel is set on the "Add
  // video" input, the composer shows Facebook's own
  // gate — "Your video must finish loading before
  // proceeding." + "Loading video..." + "Videos · 1/1"
  // (Nov 18 walkthrough). The post may proceed only
  // when the gate has CLEARED: no loading phase, no
  // gate text, the Videos counter reading 1, and the
  // video sitting in grid slot #1. A clip that
  // registered and then vanished (counter back to 0
  // with the gate gone, past a grace window) is a
  // rejection; the size-scaled budget expiring is a
  // timeout. Both abort — never a bare publish.
  function decidePwvGate348(obs) {
    const o = obs || {};
    const counter = typeof o.counter === "number" ? o.counter : 0;
    if (!o.loading && !o.gateText && counter >= 1 && o.firstTileVideo) {
      return { state: "cleared" };
    }
    if (o.everRegistered && !o.loading && !o.gateText &&
        counter === 0 && o.elapsedMs >= 10000) {
      return { state: "rejected" };
    }
    if (o.elapsedMs >= o.budgetMs) return { state: "timeout" };
    return { state: "wait" };
  }
  // [PURE-PWV-348-C-END]

// [PURE-PWV-350-C-BEGIN] — progress-aware staged-photo settle
// (v2.1.150, pure: no DOM/chrome references). The .148/.149
// settle loop broke after two equal reads (~1.6s flat) and
// called a still-climbing batch partial — the live RAV4 and
// Tacoma runs showed previews arriving for many seconds
// after the staged set. The decider runs on each poll: it
// completes only on a confirmed full count, and names a
// partial only after a true stall (no progress for the
// stall window) or a blown overall budget (scaled to the
// batch size). Zero previews at the decision point is
// "none" — the classic path's business, as before.
const PWV350_PHOTO_STALL_MS = 20000;
function pwv350PhotoBudgetMs(expected) {
  const n = Math.max(1, expected || 1);
  return 60000 + 15000 * n; // 15 photos -> 285s of patience
}
function decidePwvPhotoSettle350(obs) {
  const o = obs || {};
  const attached = o.attached || 0;
  const expected = o.expected || 0;
  if (expected > 0 && attached >= expected && (o.fullReads || 0) >= 2) {
    return { state: "complete" };
  }
  const stalled = (o.sinceProgressMs || 0) >=
    (o.stallMs || PWV350_PHOTO_STALL_MS);
  const expired = (o.elapsedMs || 0) >=
    (o.budgetMs || pwv350PhotoBudgetMs(expected));
  if (!stalled && !expired) return { state: "wait" };
  if (attached <= 0) return { state: "none" };
  return { state: "partial" };
}
// [PURE-PWV-350-C-END]

// [PURE-PWV-351-C-BEGIN] — the staged-photo settle's
// signal selection (v2.1.151, pure: no DOM/chrome
// references). .150 fed its (sound) settle decider the
// WRONG count: photoPreviewCount() tallies distinct
// blob:/data: <img> srcs document-wide, and in the
// current create composer that set holds exactly ONE
// member — the big Preview's selected-photo image —
// while the media grid carries every tile (proven
// live twice: the counter pinned at 1 through the
// full patient wait while Facebook's own header read
// "Photos · 8 / 20" and "Photos · 15 / 20" over full
// grids, and the recordings show the grid full with
// the header at the full count). The classic path
// never exposed the divergence: it accepts any
// preview count above zero and never asked the
// counter for the full batch, so a count of 1 sailed
// through it for years. The staged settle was the
// first consumer to demand equality with the batch
// size — the first code the counter could veto.
// This selector takes the attached count from the
// composer's own authoritative state: its header
// counter first ("Photos · N / 20", the same page-
// text family the proven Videos-counter read-back
// uses), the grid's tile count second, and the
// legacy blob delta only as a last resort for a
// composer variant that exposes neither. When an
// authoritative signal is readable the blob count is
// never consulted, so it cannot veto a complete
// grid.
function pwv351EffectiveAttached(now, base) {
  const n = now || {}, b = base || {};
  if (n.header != null) {
    return { attached: Math.max(0,
      n.header - (b.header != null ? b.header : 0)), signal: "header" };
  }
  if (n.tiles != null) {
    return { attached: Math.max(0,
      n.tiles - (b.tiles != null ? b.tiles : 0)), signal: "tiles" };
  }
  return { attached: Math.max(0, (n.blob || 0) - (b.blob || 0)),
           signal: "legacy" };
}
// [PURE-PWV-351-C-END]

// [PURE-PWV-353-C-BEGIN] — the video gate names its
// failing condition, and its patience runs on
// gate-local clocks (v2.1.153, pure: no DOM or
// chrome references). The .148-.152 gate loop fed
// the 348 decider an elapsedMs measured from the
// top of the attach: candidate arming plus the 20s
// registration watch had already spent the
// decider's 10s "vanished" grace before the gate's
// first poll, so a single counter-0 read — the
// Videos header renders seconds after the loading
// text clears — convicted a healthy upload. Four
// Nov 18 runs died there (Frontier, Tacoma,
// Bronco, 4Runner), interleaved with three clean
// passes under identical code, and every one wore
// the same generic stage, so the row could not say
// WHICH condition failed. This decider takes the
// gate's own tracked state: vanishMs is the
// CONTINUOUS stretch the gate itself has watched
// the counter read 0 with no loading phase and no
// gate text (any movement resets it), everCounter
// remembers the counter ever reading 1 inside the
// gate, and totalElapsedMs is still bounded by
// the size-scaled budget. A rejection returns the
// condition token that names it; the caller shapes
// the terminal stage pwv348_gate_rejected:<token>.
// Cleared is the 348 condition verbatim — quiet,
// counter at 1, video in the lead tile — and an
// unverified video still aborts before Publish:
// patience never becomes a pass.
// [PWV355-NOTE-BEGIN] — the vanish line widens
// (v2.1.155, header note 96): on the evening of
// 2026-11-18 seven posts aborted
// pwv348_gate_rejected:counter_vanished with the
// counter-0 stretch tripping at 16-17s against
// the 15s line, inside a ~154s budget, while
// interleaved attempts under identical code
// posted fine — the video signal was registering
// just after the line. The conviction threshold
// is now 60 continuous gate-observed seconds at
// zero, still well inside the size-scaled budget
// (120s base + 10s per MB, unchanged); if a
// budget ever expires first the decider still
// aborts with a named condition — patience never
// becomes a pass, and a video that registers at
// any point still clears the gate on that very
// poll. The gate's step note renders this
// constant, so the row now names the 60s line
// it was judged against.
// [PWV355-NOTE-END]
const PWV353_VANISH_MS = 60000;
function decidePwvGate353(obs) {
  const o = obs || {};
  const counter = typeof o.counter === "number" ? o.counter : 0;
  if (!o.loading && !o.gateText && counter >= 1 && o.firstTileVideo) {
    return { state: "cleared", condition: null };
  }
  if (o.everRegistered && counter === 0 && !o.loading &&
      !o.gateText && (o.vanishMs || 0) >= PWV353_VANISH_MS) {
    return { state: "reject", condition: "counter_vanished" };
  }
  const budget353 = (typeof o.budgetMs === "number" &&
    isFinite(o.budgetMs) && o.budgetMs > 0) ? o.budgetMs : Infinity;
  if ((o.totalElapsedMs || 0) >= budget353) {
    if (o.loading || o.gateText) {
      return { state: "reject", condition: "loading_stuck" };
    }
    if (counter < 1) {
      return { state: "reject",
        condition: o.everCounter ? "counter_vanished"
                                 : "counter_unconfirmed" };
    }
    if (!o.firstTileVideo) {
      return { state: "reject", condition: "not_first_slot" };
    }
    return { state: "reject", condition: "gate_unsettled" };
  }
  return { state: "wait", condition: null };
}
// pwv353SetFailureCondition: the candidate loop's
// failure, named. A set that landed but never
// registered is never_registered; a set that never
// landed names why, off the last set error, in the
// worker's own vocabulary (the 348 staging record,
// the 349 on-disk existence proof, the 350 size
// proof). Anything else a set can die of is
// set_failed, with the error itself riding the
// step note.
function pwv353SetFailureCondition(lastError, anySetOk) {
  if (anySetOk) return "never_registered";
  const err = String(lastError || "");
  if (err.indexOf("pwv350_staged_size_mismatch") === 0) {
    return "size_mismatch";
  }
  if (err.indexOf("pwv348_no_stage_record") === 0 ||
      err.indexOf("pwv348_no_staged_files") === 0 ||
      err.indexOf("pwv349_staged_file_missing") === 0) {
    return "stage_missing";
  }
  return "set_failed";
}
// [PURE-PWV-353-C-END]
  // [PWV348-CONTENT-BEGIN] — post-with-video create
  // flow (v2.1.148, header note 95): the staged-media
  // counterpart of the cascade. The worker staged this
  // car's photos + reel under Downloads/AutoLaunch/
  // <stock_number>/; here the files are set on the
  // composer's own controls through the CDP file-input
  // machinery (note 44's picker-equivalent — the
  // walkthrough's Windows file pickers were never
  // observed, and a page-level DataTransfer set of a
  // video does not become a durable upload, note 44).

  // Is the composer's first media tile the video? The
  // walkthrough: the clip takes grid slot #1 on its
  // own. The media container is found from the photos
  // input; the first media element in document order
  // decides — a <video>, or a tile carrying a duration
  // badge (the 0:36-style overlay).
  function pwv348FirstTileIsVideo() {
    try {
      const input = document.querySelector(
        'input[type="file"][accept*="image"], input[type="file"]');
      let container = input;
      for (let d = 0; d < 6 && container; d++) {
        container = container.parentElement;
        if (container && container.querySelector &&
            container.querySelectorAll("video, img").length >= 2) break;
      }
      if (!container) container = document.body;
      const media = container.querySelectorAll(
        'video, img[src^="blob:"], img[src^="data:"]');
      if (!media.length) return false;
      const first = media[0];
      if (first.tagName === "VIDEO") return true;
      let node = first;
      for (let d = 0; d < 3 && node; d++) {
        node = node.parentElement;
        if (node && /\b\d{1,2}:\d{2}\b/.test(node.textContent || "")) {
          return true;
        }
      }
      return false;
    } catch (e) { return false; }
  }

  // Set staged files on one composer input through
  // the worker (the paths never cross to the page —
  // the worker reads its own staging record).
  async function pwv348SetStaged(input, kind) {
    if (!input) return { ok: false, error: "pwv348_input_missing" };
    // [PWV349-FIX-BEGIN] — cdpEnsure returns a BOOLEAN
    // (its definition, and the proven editor path
    // cdpSetReelFile, both treat it as one). The .148
    // guard read it as an object: true.ok is undefined,
    // so the guard always fired, this function returned
    // the boolean itself, and the setStaged348 request
    // below was NEVER SENT — for photos or video. The
    // callers then read .ok off the boolean (undefined)
    // and reported a refusal with no error to name:
    // the Nov 18 live signature, "staged set refused
    // (unknown)" + pwv348_never_registered, with the
    // debugger attached the whole time. Read the
    // boolean as a boolean; a real attach failure
    // surfaces its recorded reason, exactly as the
    // editor path surfaces it.
    const ensured349 = await cdpEnsure(
      kind === "video" ? "reel" : "photos");
    if (!ensured349) {
      return { ok: false,
        error: attemptsFor(kind === "video" ? "reel" : "photos")
          .cdpError || "cdp_attach_failed" };
    }
    if (input.isConnected === false) {
      return { ok: false, error: "pwv349_input_detached" };
    }
    // [PWV349-FIX-END]
    input.setAttribute("data-autolaunch-cdp-target", "1");
    try {
      const res = await cdpRequest({
        action: "setStaged348", kind,
        queueId: (job && job.queueId) || null,
        selector: 'input[type="file"][data-autolaunch-cdp-target="1"]'
      });
      // [PWV349-DIAG-BEGIN] — a refused set records its
      // real error on the step's diag slot before the
      // reply travels (the .148 run's cdpError read null
      // and its notes could only say "unknown").
      const out349 = res && res.ok ? { ok: true }
        : (res || { ok: false, error: "pwv348_no_response" });
      if (!out349.ok) {
        try {
          attemptsFor(kind === "video"
            ? "pwv348_video" : "pwv348_photos").cdpError =
            out349.error || "pwv348_set_failed";
        } catch (e) {}
      }
      return out349;
      // [PWV349-DIAG-END]
    } finally {
      try { input.removeAttribute("data-autolaunch-cdp-target"); } catch (e) {}
    }
  }

  // [PWV351-HELPERS-BEGIN] — the staged photo step's
  // authoritative signals (v2.1.151). The header
  // reader mirrors videoAttachedCount (v2.1.86):
  // Facebook's own "Photos · N / 20" caption IS the
  // composer's state, read off the page text — the
  // recordings show it at the true count in every
  // run, including both runs where the blob counter
  // sat at 1. The tile count is the media grid's own
  // remove buttons — one per tile (visible in the
  // walkthrough frames) — counted inside the media
  // container climbed from the photos input, WITHOUT
  // the blob-img ancestor condition
  // lastPhotoRemoveButton carries: that condition
  // keys on the same broken signal as the old
  // counter, and it is why .150's fallback trim could
  // never find a tile to remove (its re-read also
  // used the blob count, so the grid could never
  // read as cleared either).
  let pwv351FallbackStage = null;
  function pwv351PhotoHeaderCount() {
    try {
      const t = (document.body && document.body.innerText) || "";
      const m = t.match(/photos?\s*[·•]\s*(\d+)\s*\/\s*(\d+)/i);
      return m ? parseInt(m[1], 10) : null;
    } catch (e) { return null; }
  }
  function pwv351MediaContainer() {
    try {
      const input = document.querySelector(
        'input[type="file"][accept*="image"], input[type="file"]');
      if (!input) return null;
      let node = input, firstMedia = null, last = null;
      for (let d = 0; d < 6 && node; d++) {
        node = node.parentElement;
        if (!node || !node.querySelectorAll) break;
        last = node;
        const btns = node.querySelectorAll('button, [role="button"]');
        for (const b of btns) {
          if (((b.getAttribute && b.getAttribute("aria-label")) || "")
              .toLowerCase().includes("remove")) return node;
        }
        if (!firstMedia &&
            node.querySelectorAll("video, img").length >= 2) {
          firstMedia = node;
        }
      }
      return firstMedia || last;
    } catch (e) { return null; }
  }
  // The grid's tile remove buttons, or null when the
  // media container cannot be found at all (the tile
  // signal is then unreadable, not zero).
  function pwv351TileRemoveButtons() {
    const container = pwv351MediaContainer();
    if (!container || !container.querySelectorAll) return null;
    return Array.from(container.querySelectorAll('button, [role="button"]'))
      .filter(b => (((b.getAttribute && b.getAttribute("aria-label")) || "")
        .toLowerCase().includes("remove")));
  }
  function pwv351PhotoSignals() {
    let tiles = null;
    try {
      const btns = pwv351TileRemoveButtons();
      tiles = btns ? btns.length : null;
    } catch (e) { tiles = null; }
    let blob = 0;
    try { blob = photoPreviewCount(); } catch (e) { blob = 0; }
    return { header: pwv351PhotoHeaderCount(), tiles, blob };
  }
  // Remove ONE staged tile (the grid's last) through
  // its own × button; false when no tile button can
  // be found.
  function pwv351RemoveLastTile() {
    try {
      const btns = pwv351TileRemoveButtons();
      if (!btns || !btns.length) return false;
      realisticClick(btns[btns.length - 1]);
      return true;
    } catch (e) { return false; }
  }
  // [PWV351-HELPERS-END]
  // The staged photo batch: one CDP set of every
  // staged photo on the photos input, verified by the
  // same preview count the classic path trusts.
  // Returns null when the set plainly never landed
  // (zero previews, or the worker refused) — the
  // caller then runs the classic fetch-and-set path
  // unchanged. A partial landing is an honest failure:
  // the listing must carry the full set.
  async function tryAttachPhotosStaged348(urls) {
    if (!pwv348 || pwv348PhotosDone) return null;
    if (!Array.isArray(urls) || urls.length !== pwv348.photoCount) {
      return null;
    }
    pwv348PhotosDone = true;
    const input = document.querySelector(
      'input[type="file"][accept*="image"], input[type="file"]');
    if (!input) return null;
    const before = photoPreviewCount();
    // [PWV351-BASELINE] — the authoritative
    // signals' pre-set baseline (v2.1.151),
    // read before the set is sent, exactly
    // as `before` is for the legacy counter.
    const sigBefore351 = pwv351PhotoSignals();
    const res = await pwv348SetStaged(input, "photos");
    if (!res.ok) {
      recordStepNote("pwv348_photos", "staged set refused (" + (res.error || "unknown") + ") — classic photo path runs");
      return null;
    }
    // [PWV351-SETTLE-BEGIN] — the settle now reads
    // the composer's own state (v2.1.151): .150's
    // decider and its patient-wait semantics are
    // unchanged, but the count fed to it comes from
    // pwv351EffectiveAttached over the header / tile
    // / legacy signals instead of the blob counter
    // alone (see [PURE-PWV-351-C]). The header is
    // latched once seen, so a transient unreadable
    // poll cannot switch the yardstick mid-wait. The
    // decision note records all three raw signals,
    // so a future divergence is visible on the row
    // instead of inferred from a bare partial code.
    let lastCount351 = 0;
    let lastProgressAt351 = Date.now();
    let fullReads351 = 0;
    const settleStart351 = Date.now();
    const settleBudget351 = pwv350PhotoBudgetMs(urls.length);
    let verdict351 = { state: "wait" };
    let sigNow351 = sigBefore351;
    let latchHeader351 = sigBefore351.header;
    let eff351 = pwv351EffectiveAttached(sigBefore351, sigBefore351);
    let count = before;
    for (;;) {
      await sleep(1000);
      sigNow351 = pwv351PhotoSignals();
      if (sigNow351.header != null) latchHeader351 = sigNow351.header;
      eff351 = pwv351EffectiveAttached(
        { header: latchHeader351, tiles: sigNow351.tiles,
          blob: sigNow351.blob }, sigBefore351);
      if (eff351.attached !== lastCount351) {
        lastProgressAt351 = Date.now();
        lastCount351 = eff351.attached;
      }
      count = before + eff351.attached;
      if (eff351.attached >= urls.length) fullReads351++;
      else fullReads351 = 0;
      verdict351 = decidePwvPhotoSettle350({
        attached: eff351.attached, expected: urls.length,
        fullReads: fullReads351,
        elapsedMs: Date.now() - settleStart351,
        sinceProgressMs: Date.now() - lastProgressAt351,
        budgetMs: settleBudget351
      });
      if (verdict351.state !== "wait") break;
    }
    const attached = eff351.attached;
    recordStepNote("pwv348_photos", "pwv351 settle decision (" +
      verdict351.state + "): header=" +
      (latchHeader351 == null ? "unreadable" : latchHeader351) +
      " tiles=" + (sigNow351.tiles == null ? "unreadable" : sigNow351.tiles) +
      " blob=" + sigNow351.blob + " — decided by " + eff351.signal);
    if (verdict351.state === "complete") {
      recordStepNote("pwv348_photos", "staged photos set via CDP (" + attached + ")");
      return { ok: true, count };
    }
    if (verdict351.state === "none") {
      recordStepNote("pwv348_photos", "staged set showed no previews — classic photo path runs");
      return null;
    }
    // [PWV351-SETTLE-END]
    // [PWV351-FALLBACK-BEGIN] — a partial staged set
    // clears the grid and hands the step to the
    // classic path, as in .150 — but every stage now
    // records its own diag entry, the clear is
    // measured by the authoritative signals (the
    // blob count could never read a full grid as
    // cleared, and its remove-button finder could
    // never find a tile: .150's fallback was
    // unreachable in this composer and its outcome
    // was unrecorded), and a fallback that dies
    // names ITSELF in the terminal reason instead of
    // re-issuing the partial code. The VIDEO step
    // still has no fallback — an unverified video
    // aborts before Publish.
    recordStepNote("pwv348_photos", "pwv351 fallback stage 1/trim: staged set partial (" +
      attached + " of " + urls.length + " by " + eff351.signal +
      ") — clearing the grid for the classic path");
    try { dismissInfoModals(); } catch (e) {}
    let cleared351 = false;
    let lastAtt351 = attached;
    for (let attempt351 = 0; attempt351 < 2 && !cleared351; attempt351++) {
      let clicks351 = 0;
      for (let c351 = 0; c351 < urls.length + 2; c351++) {
        const sigC351 = pwv351PhotoSignals();
        if (pwv351EffectiveAttached(sigC351, sigBefore351).attached <= 0) break;
        if (!pwv351RemoveLastTile()) break;
        clicks351++;
        await sleep(700);
      }
      await sleep(1500);
      const sigR351 = pwv351PhotoSignals();
      lastAtt351 = pwv351EffectiveAttached(sigR351, sigBefore351).attached;
      cleared351 = lastAtt351 <= 0;
      recordStepNote("pwv348_photos", "pwv351 fallback stage 2/re-read: attempt " +
        (attempt351 + 1) + " removed " + clicks351 + " tile(s); the grid reads " +
        lastAtt351 + " over the pre-set count — " +
        (cleared351 ? "cleared" : "NOT cleared"));
    }
    if (cleared351) {
      pwv351FallbackStage = "classic-pending";
      return null;
    }
    return { ok: false,
      reason: "pwv351_fallback_grid_not_cleared:" + lastAtt351 + "_of_" + urls.length };
    // [PWV351-FALLBACK-END]
  }

  // [GATEDIAG368-BEGIN] — video-gate diagnostics
  // (v2.1.168, DIAGNOSTICS ONLY). This build changes
  // NOTHING about posting: same staging, same waits,
  // same thresholds, same verdicts, same pacing. It
  // only OBSERVES the pwv348 video gate while the gate
  // decides and records what the composer actually
  // showed, into public.helper_trace under the stage
  // prefix "gate_diag:" (via the AUTOLAUNCH_TRACE
  // route; the worker passes gate_diag stages through
  // verbatim and flushes the batch on the verdict
  // row). Why: on 2026-11-21 the gate rejected 18 of
  // 18 attempts counter_vanished under code
  // byte-identical to the build that went 6-for-6 on
  // Nov 19 — the suspicion is a Facebook-side composer
  // change the gate's text witnesses no longer see,
  // and the gate's own notes cannot say which DOM
  // signals were present. Every read here is passive:
  // no clicks, no inserted waits (the +2s read-back
  // rides a fire-and-forget timer inside the
  // registration watch the flow already waits out),
  // and every helper is fail-silent — a diagnostic
  // error can never reach the flow.
  // [PURE-GATEDIAG368-BEGIN] — values in, values out;
  // exercised by the harness. gateDiagBranch368 names
  // WHICH decision path produced a gate verdict, from
  // the same tracked state the decider consumed:
  // counter_vanished off the 60s vanish line is a
  // different animal from counter_vanished named at
  // budget expiry, and the row could not tell them
  // apart before.
  function gateDiagBranch368(state, condition, vanishMs,
      vanishLineMs, everRegistered) {
    if (state === "cleared") return "cleared";
    if (condition === "counter_vanished") {
      return (everRegistered && (vanishMs || 0) >= (vanishLineMs || 0))
        ? "reject:vanish_line" : "reject:budget_expiry";
    }
    if (condition === "loading_stuck") return "reject:budget_loading";
    if (condition === "counter_unconfirmed") return "reject:budget_no_counter";
    if (condition === "not_first_slot") return "reject:budget_not_first";
    if (condition === "gate_unsettled") return "reject:budget_unsettled";
    return "reject:" + (condition || "unknown");
  }
  function gateDiagSnapText368(s) {
    const o = s || {};
    const yn = b => b ? "y" : "n";
    return "t" + (o.tGateS || 0) + "s" +
      " ctr:" + (o.counter == null ? "?" : o.counter) +
      " ctrTxt:" + (o.counterText
        ? "\"" + String(o.counterText).slice(0, 24) + "\"" : "none") +
      " vidTxt:" + yn(o.videosText) +
      " vidEl:" + yn(o.videoEl) +
      " load:" + yn(o.loading) +
      " gateTxt:" + yn(o.gateText) +
      " vanish:" + (o.vanishS || 0) + "s" +
      " file0:" + (o.file0 || "none");
  }
  // [PURE-GATEDIAG368-END]
  function gateDiagTrace368(kind, detail) {
    try {
      // [GATEDIAG376-FUNNEL-BEGIN] — round-2
      // enrichment (v2.1.176): the new witnesses
      // ride the SAME rows, merged here at the
      // funnel so every record kind carries them.
      // The enrichment guards itself; a failure
      // leaves the row exactly as .175 wrote it.
      const d376 = detail || {};
      try { gateDiagEnrich376(kind, d376); } catch (e) {}
      chrome.runtime.sendMessage(
        { type: "AUTOLAUNCH_TRACE", stage: "gate_diag:" + kind,
          threadRef: null, detail: d376 },
        () => { void chrome.runtime.lastError; });
      // [GATEDIAG376-FUNNEL-END]
    } catch (e) { /* diagnostics never break the flow */ }
  }
  function gateDiagFile0368(input) {
    try {
      if (!input || !input.files || !input.files.length) return "none";
      const f = input.files[0];
      return String(f.name || "?").slice(0, 40) + ":" + (f.size || 0);
    } catch (e) { return "unreadable"; }
  }
  function gateDiagSnapshot368(input) {
    const snap = { counter: null, counterText: null,
      videosText: false, videoEl: false, loading: false,
      gateText: false, file0: "none" };
    try { snap.counter = videoAttachedCount(); } catch (e) {}
    try {
      const t = document.body.innerText || "";
      const m = t.match(/videos?\s*[·•]\s*\d+\s*\/\s*1/i);
      snap.counterText = m ? m[0] : null;
      snap.videosText = /videos?\s*[·•]/i.test(t);
    } catch (e) {}
    try { snap.videoEl = !!document.querySelector("video"); } catch (e) {}
    try { snap.loading = !!videoLoadingPhase(); } catch (e) {}
    try { snap.gateText = !!videoLoadingNotice(); } catch (e) {}
    snap.file0 = gateDiagFile0368(input);
    return snap;
  }
  // [GATEDIAG368-END]
  // [GATEDIAG376-BEGIN] — video-gate diagnostics,
  // round 2 (v2.1.176, DIAGNOSTICS ONLY — the 368
  // discipline, unchanged: nothing here can alter
  // a verdict, a wait, a threshold, or a byte of
  // the post). Why: the 2026-11-30 forensics
  // (gate-forensics-2026-11-30.md) compared the
  // day's 2 cleared gates against 11
  // counter_vanished rejects and found the
  // helper's procedure byte-identical in both
  // groups. The one delivery witness, the set
  // readback's file0, reads "none" even on the
  // runs that CLEARED — a trusted drag never parks
  // the file in the candidate input that readback
  // inspects, so the instrumentation was blind at
  // exactly the point that mattered. This round
  // records the witnesses that split the two
  // surviving theories — "the drop never landed"
  // vs "it landed and the page discarded it" —
  // on the SAME gate_diag rows, merged at the
  // trace funnel just before the send:
  //  - every file input's real files.length
  //    (inN / inTot / inList) at set, at the +2s
  //    read-back, at each snap and at verdict;
  //  - the media tray's census (trayN / trayV /
  //    trayI / trayO / traySeq) at the same
  //    points — the tray at t0 vs at verdict says
  //    whether anything ever appeared in it;
  //  - the tab's visibility and focus at the
  //    moment of the set (vis / foc): synthetic
  //    drags are known to fail on backgrounded or
  //    occluded tabs, and nothing recorded it;
  //  - at verdict only, the upload-ish resource
  //    traffic since the set (upN / upPats),
  //    sampled passively from the performance
  //    timeline. No request is intercepted,
  //    patched, wrapped, or delayed.
  // Every read sits behind its own guard: a
  // witness that cannot be read is absent from
  // the row — never a null dressed as a
  // measurement, never an exception that reaches
  // the funnel.
  // [PURE-GATEDIAG376-BEGIN] — values in, values
  // out; exercised by the harness.
  // Per-input file counts -> the compact census:
  // how many file inputs the page holds, how many
  // files they hold between them, and the counts
  // themselves (first 12 ride the row — a page
  // with more file inputs than that is a page we
  // do not understand, and the row stays small).
  function gateDiagInputsSummary376(counts) {
    const list = (Array.isArray(counts) ? counts : [])
      .map(c => (typeof c === "number" && isFinite(c) && c > 0)
        ? Math.floor(c) : 0);
    let tot = 0;
    for (const c of list) tot += c;
    return { inN: list.length, inTot: tot,
      inList: list.slice(0, 12) };
  }
  // Media-tray child kinds ("v" video-ish, "i"
  // image-ish, "o" other, in document order) ->
  // the census: totals by kind plus the kind
  // sequence itself (capped at 40), so a t0 vs
  // verdict pair shows not just THAT the tray
  // changed but HOW.
  function gateDiagTraySummary376(kinds) {
    const ks = (Array.isArray(kinds) ? kinds : [])
      .map(k => (k === "v" || k === "i" || k === "o")
        ? k : "o");
    let v = 0, im = 0, o = 0;
    for (const k of ks) {
      if (k === "v") v++;
      else if (k === "i") im++;
      else o++;
    }
    return { trayN: ks.length, trayV: v, trayI: im,
      trayO: o, traySeq: ks.join("").slice(0, 40) };
  }
  // One resource entry's endpoint pattern: host
  // plus the first two path segments, query
  // stripped — enough to recognise an upload
  // endpoint's shape, never a full URL (query
  // strings can carry signatures).
  function gateDiagUpPattern376(name) {
    let s = String(name || "");
    const q = s.indexOf("?");
    if (q >= 0) s = s.slice(0, q);
    const proto = s.indexOf("://");
    if (proto >= 0) s = s.slice(proto + 3);
    const parts = s.split("/").filter(x => x);
    return parts.slice(0, 3).join("/").slice(0, 48);
  }
  // Resource entries since the set -> the upload
  // census: how many upload-ish requests fired
  // (upload / graphql / media / video in the URL)
  // and up to four distinct endpoint patterns.
  function gateDiagUploadSummary376(entries, sinceMs) {
    const since = (typeof sinceMs === "number" &&
      isFinite(sinceMs)) ? sinceMs : 0;
    const pats = [];
    let n = 0;
    const list = Array.isArray(entries) ? entries : [];
    for (const e of list) {
      if (!e || typeof e.startTime !== "number" ||
          e.startTime < since) continue;
      const name = String(e.name || "");
      if (!/upload|graphql|media|video/i.test(name)) {
        continue;
      }
      n++;
      const p = gateDiagUpPattern376(name);
      if (p && pats.indexOf(p) === -1 && pats.length < 4) {
        pats.push(p);
      }
    }
    return { upN: n, upPats: pats };
  }
  // [PURE-GATEDIAG376-END]
  // The set clock for the upload census: the
  // performance-timeline position of the most
  // recent set record. A verdict with no set
  // behind it (no_video_input) carries no census.
  let gateDiagSetPerf376 = null;
  function gateDiagReadInputs376() {
    try {
      const counts = [];
      const inputs = document.querySelectorAll(
        'input[type="file"]');
      for (const el of inputs) {
        let n = 0;
        try { n = (el.files && el.files.length) || 0; }
        catch (e) { n = 0; }
        counts.push(n);
      }
      return gateDiagInputsSummary376(counts);
    } catch (e) { return null; }
  }
  // One tray child's kind, by the same witnesses
  // the gate itself trusts: a video element (the
  // child or inside it), else a duration badge
  // (the 0:36-style overlay a video tile carries),
  // else an image, else other.
  function gateDiagClassifyTrayChild376(child) {
    try {
      if (!child) return "o";
      if (child.tagName === "VIDEO") return "v";
      if (child.querySelector &&
          child.querySelector("video")) return "v";
      if (/\b\d{1,2}:\d{2}\b/.test(child.textContent || "")) {
        return "v";
      }
      if (child.tagName === "IMG") return "i";
      if (child.querySelector &&
          child.querySelector("img")) return "i";
      return "o";
    } catch (e) { return "o"; }
  }
  function gateDiagReadTray376() {
    try {
      const container = pwv351MediaContainer();
      if (!container || !container.children) return null;
      const kinds = [];
      const kids = container.children;
      const cap = Math.min(kids.length, 40);
      for (let i = 0; i < cap; i++) {
        kinds.push(gateDiagClassifyTrayChild376(kids[i]));
      }
      return gateDiagTraySummary376(kinds);
    } catch (e) { return null; }
  }
  function gateDiagReadUploads376() {
    try {
      if (gateDiagSetPerf376 == null) return null;
      if (typeof performance === "undefined" ||
          !performance.getEntriesByType) return null;
      const raw = performance.getEntriesByType("resource") || [];
      const entries = [];
      for (const e of raw) {
        entries.push({ name: e && e.name,
          startTime: e && e.startTime });
      }
      return gateDiagUploadSummary376(entries,
        gateDiagSetPerf376);
    } catch (e) { return null; }
  }
  // Merge the round-2 witnesses into one gate_diag
  // detail, in place, by record kind. Called from
  // the trace funnel behind its own guard; the
  // outer guard here is the second fence — a
  // diagnostic that throws is a diagnostic that
  // never happened.
  function gateDiagEnrich376(kind, detail) {
    try {
      if (!detail || typeof detail !== "object") return;
      if (kind === "set") {
        try {
          gateDiagSetPerf376 =
            (typeof performance !== "undefined" &&
             performance.now) ? performance.now() : null;
        } catch (e) { gateDiagSetPerf376 = null; }
        try {
          detail.vis = String(document.visibilityState || "");
        } catch (e) {}
        try {
          detail.foc = document.hasFocus
            ? !!document.hasFocus() : null;
        } catch (e) {}
      }
      const ins = gateDiagReadInputs376();
      if (ins) {
        detail.inN = ins.inN;
        detail.inTot = ins.inTot;
        detail.inList = ins.inList;
      }
      const tray = gateDiagReadTray376();
      if (tray) {
        detail.trayN = tray.trayN;
        detail.trayV = tray.trayV;
        detail.trayI = tray.trayI;
        detail.trayO = tray.trayO;
        detail.traySeq = tray.traySeq;
      }
      if (kind === "verdict") {
        const up = gateDiagReadUploads376();
        if (up) {
          detail.upN = up.upN;
          detail.upPats = up.upPats;
        }
      }
    } catch (e) { /* diagnostics never break the flow */ }
  }
  // [GATEDIAG376-END]
  // The staged video: candidates in the cascade's own
  // tier order; per candidate, arm the "Add video"
  // tile and set the staged reel; then wait out
  // Facebook's loading gate under the pure decider.
  // The outcome mirrors attachIntroVideo's shape so
  // the finish bookkeeping is the existing one.
  // [PWV369-BEGIN] — the drag-and-drop attach rung
  // (v2.1.169). Why: the .168 gate_diag trace of the
  // Nov 21 Prelude run is decisive — the CDP staged
  // set lands (the +2s read-back proves the input
  // holds HC70005-reel.mp4, byte-exact), the composer
  // shows "Videos · 0 / 1" from the first snapshot,
  // and then NOTHING ever happens: no loading phase,
  // no <video> preview, the counter never moves, for
  // the whole gate window. Facebook takes the file
  // into the input and never starts its uploader.
  // The same CDP set registers PHOTOS fine in the
  // same run (header=13 tiles=13) — the photo pipeline
  // answers an input set; the current composer's
  // VIDEO uploader does not. Its own tile advertises
  // the gesture it is built for: "Add video or drag
  // and drop". So rung 1 for each candidate is now a
  // TRUSTED drag-and-drop: the worker dispatches CDP
  // Input.dispatchDragEvent with the staged file's
  // real path over the composer's drop zone, so the
  // file arrives exactly the way a user's own drag
  // delivers it and the composer's drop handler —
  // the uploader's front door — does the rest. The
  // paths never cross to the page (the pwv348
  // discipline): the page names a marked target, the
  // worker reads its own staging record. Rung 2 is
  // the .148-.168 CDP set, byte-unchanged, spent only
  // when the drop was refused or stayed silent. The
  // pwv348 gate behind the ladder is untouched: same
  // decider, same 60s vanish line, same budgets, same
  // abort accounting — an unverified video still
  // aborts before Publish.
  // [PURE-PWV369-BEGIN] — values in, values out;
  // exercised by the harness.
  // The drag rung's registration watch: long enough
  // for a taken drop to show its first witness (a
  // live drop flips the counter / loading phase at
  // once), short enough that a silent drop cannot
  // starve the proven rung or the gate. 0 = do not
  // spend a drag on this candidate at all: with less
  // than 40s of attach budget left, the CDP rung and
  // the gate need the room more than the experiment
  // does.
  function pwv369DragWatchMs(remainingMs) {
    if (!(typeof remainingMs === "number" &&
        isFinite(remainingMs) && remainingMs >= 40000)) return 0;
    return Math.min(12000, Math.floor(remainingMs / 4));
  }
  // Which element the drop lands on: the candidate's
  // own "Add video" tile when the tile hunt finds one
  // (the advertised drop zone), else the input itself
  // (the worker names a boxless target and the ladder
  // moves on — the CDP rung does not need the tile).
  function pwv369DragTargetKind(hasTile) {
    return hasTile ? "tile" : "input";
  }
  // [PURE-PWV369-END]
  // One trusted drag of the staged reel onto the
  // marked target, through the worker (mirrors
  // pwv348SetStaged's shape and its PWV349 lessons:
  // cdpEnsure returns a BOOLEAN — read it as one —
  // and a refused drag records its real error on the
  // step's diag slot before the reply travels).
  async function pwv369DragStaged(input) {
    if (!input) return { ok: false, error: "pwv369_input_missing" };
    const ensured369 = await cdpEnsure("reel");
    if (!ensured369) {
      return { ok: false,
        error: attemptsFor("reel").cdpError || "cdp_attach_failed" };
    }
    let target = input;
    try {
      const found369 = findVideoTileFor(input);
      if (found369 && found369.tile) target = found369.tile;
    } catch (e) { /* the input itself is the fallback target */ }
    const targetKind369 = pwv369DragTargetKind(target !== input);
    try { target.scrollIntoView({ block: "center" }); } catch (e) {}
    await sleep(150);
    target.setAttribute("data-autolaunch-cdp-target", "1");
    try {
      const res = await cdpRequest({
        action: "dragStaged369", kind: "video",
        queueId: (job && job.queueId) || null,
        selector: '[data-autolaunch-cdp-target="1"]'
      });
      const out369 = res && res.ok ? { ok: true, target: targetKind369 }
        : (res || { ok: false, error: "pwv369_no_response" });
      if (!out369.ok) {
        try {
          attemptsFor("pwv348_video").cdpError =
            out369.error || "pwv369_drag_failed";
        } catch (e) {}
      }
      return out369;
    } finally {
      try { target.removeAttribute("data-autolaunch-cdp-target"); } catch (e) {}
    }
  }
  // [PWV369-END]
  async function attachVideoStaged348() {
    const budgetMs = reelProcessBudgetMs(pwv348.reelBytes || 0);
    const outcome = {
      attempted: true, verified: false, attempts: 0,
      downloaded: true, blobSize: pwv348.reelBytes || 0,
      readBack: null, skip: null, everAttached: false,
      attemptLog: [], finalStage: null, budgetMs,
      trace: [], cascadeLog: []
    };
    const startedAt = Date.now();
    let everRegistered = false;
    // [GATEDIAG368-CALL] observer state (v2.1.168;
    // inert — written only by the diagnostics).
    let diagInput368 = null;
    let diagLastSnap368 = -10000;
    const candidates = findVideoInputCandidates();
    if (!candidates.length) {
      // [PWV353-NOCAND-BEGIN] — every rejection out
      // of the video step names its condition in
      // the terminal stage (v2.1.153):
      // pwv348_gate_rejected:<condition>.
      outcome.skip = "pwv348_gate_rejected:no_video_input";
      outcome.finalStage = outcome.skip;
      recordStepNote("pwv348_video", "video gate rejected (no_video_input) — no video input candidate on the composer");
      // [GATEDIAG368-CALL]
      gateDiagTrace368("verdict", { branch: "reject:no_video_input",
        folder: String(pwv348.folder || "").slice(0, 40),
        snap: gateDiagSnapText368(gateDiagSnapshot368(null)) });
      return outcome;
      // [PWV353-NOCAND-END]
    }
    // [PWV380-FRONT-BEGIN] — front the window
    // for the video step (v2.1.180). The wake era
    // is closed, and the record is complete:
    // .178's CDP visibility override was refused
    // by Chrome (-32601); .179's main-world spoof
    // verified live in the page on all 3 desk
    // attempts (visOvr=true) and registration
    // still never happened — and neither did it
    // in a covered-but-active window, whose own
    // witnesses read hidden / unfocused (Chrome
    // counts occlusion as hidden). Every success
    // on record is a watched run: the Facebook
    // window truly in front, its tab active. The
    // composer is not checking a flag; a page
    // that is not genuinely rendered never
    // processes the video. So .180 supplies the
    // real thing, briefly: the worker fronts
    // this tab's window (frontStep380) before
    // the candidate loop, the step then waits
    // for the page's own visibility witness to
    // read "visible" before the set, and focus
    // is restored after the verdict — on every
    // exit, the finally at this function's tail
    // included. fronted is set ONLY when the
    // fronting calls succeeded AND that witness
    // read visible; the records carry fronted /
    // frontErr / frontPolicy so the desk proof
    // reads which path each attempt took.
    // Fronting is IDLE-GATED (Matthew's rule): a
    // window already focused fronts freely
    // (already_front — no idle check, the user
    // is on that window anyway); any other
    // window fronts only when chrome.idle reads
    // the desk idle (fronted_idle). An active or
    // locked desk DEFERS the whole job instead:
    // no front, no set, no abort — the outcome
    // below returns marked, the caller settles
    // it back to pending untouched, and a later
    // claim cycle runs it when the desk idles
    // or the user is next on Facebook. A
    // fronting failure that is not a deferral
    // degrades to exact .179 behavior with the
    // failure recorded (front_failed).
    let fronted380 = false;
    let frontErr380 = null;
    let frontPolicy380 = null;
    let frontLive380 = false;
    // Which window this job's tab was created in
    // (the worker's alCreateJobTab380 choice,
    // riding the stored job): "fb_window" when
    // the tab was deliberately placed in the
    // window hosting Facebook, "fallback_active"
    // when no Facebook tab existed and creation
    // behaved exactly as before. Recorded on the
    // set record so a desk proof can verify the
    // tab landed in the intended window — the
    // fronting above fronts this tab's window,
    // so this is the window that will surface.
    const winTarget380 = (job && job.winTarget380) || null;
    const pwv380Front380 = async (phase380, opts380) => {
      try {
        const res380 = await cdpRequest({
          action: "frontStep380", phase: phase380,
          dualTried187: !!(opts380 && opts380.dualTried187)
        });
        if (res380 && res380.ok) return res380;
        return { ok: false,
          error: (res380 && res380.error) ||
            "pwv380_front_failed" };
      } catch (e) {
        return { ok: false, error: "pwv380_front_threw" };
      }
    };
    const restoreFront380 = async () => {
      if (!frontLive380) return;
      frontLive380 = false;
      try { await pwv380Front380("restore"); } catch (e) {}
    };
    // [DUAL187-RESOLVE-BEGIN] — the dual-monitor
    // resolution (v2.1.187). When the worker's front
    // answer is "dual_check187" (the account's Dual
    // monitors switch is on and the worker did the
    // tab half of fronting only — no window was
    // focused), the page's own visibility witness
    // decides, polled exactly as the post-front poll
    // below polls it: visible (the Facebook window
    // sits uncovered on the second screen) → proceed
    // in place under the "dual_visible187" policy.
    // Not visible → the tab-half change is restored
    // and the front re-runs with dualTried187 set,
    // so the worker takes the ordinary idle-gated
    // path — the .186 behavior, untouched. Any other
    // first answer passes through exactly as .186.
    // The front_dual187 trace line is the
    // server-side proof of which way the witness
    // read; the gate_diag front record carries the
    // same answer beside the other front records.
    const dualResolve187 = async (firstFront187) => {
      if (!firstFront187 || !firstFront187.ok ||
          firstFront187.policy !== "dual_check187") {
        return firstFront187;
      }
      let dualVisible187 = false;
      for (let dw187 = 0; dw187 < 10 && !dualVisible187; dw187++) {
        try {
          dualVisible187 = document.visibilityState === "visible";
        } catch (e) { dualVisible187 = false; }
        if (!dualVisible187) await sleep(250);
      }
      try {
        chrome.runtime.sendMessage(
          { type: "AUTOLAUNCH_TRACE", stage: "front_dual187",
            threadRef: null,
            detail: { witness: dualVisible187 ? "visible" : "hidden",
              visible: dualVisible187,
              queueId: (job && job.queueId) || null,
              vin: (job && job.car && job.car.vin) || null,
              stock: (job && job.car &&
                (job.car.stock_num || job.car.stock_number)) || null,
              winTarget: winTarget380 } },
          () => { void chrome.runtime.lastError; });
      } catch (e) { /* tracing never breaks the flow */ }
      gateDiagTrace368("front", {
        frontPolicy: dualVisible187
          ? "dual_visible187" : "dual_hidden187",
        fronted: dualVisible187, frontErr: null,
        winTarget: winTarget380,
        folder: String(pwv348.folder || "").slice(0, 40),
        queueId: (job && job.queueId) || null
      });
      if (dualVisible187) {
        recordStepNote("pwv348_video", "dual monitors: the Facebook page reads visible on its own screen — posting proceeds there without taking focus");
        return { ok: true, policy: "dual_visible187",
          changed: firstFront187.changed === true };
      }
      try { await pwv380Front380("restore"); } catch (e) {}
      return pwv380Front380("front", { dualTried187: true });
    };
    // [DUAL187-RESOLVE-END]
    const front380 = await dualResolve187(await pwv380Front380("front"));
    if (front380.ok &&
        (front380.policy === "deferred_active" ||
         front380.policy === "deferred_locked")) {
      frontPolicy380 = front380.policy;
      outcome.frontDeferred380 = true;
      outcome.frontPolicy380 = front380.policy;
      outcome.finalStage = "pwv380_" + front380.policy;
      gateDiagTrace368("front", {
        frontPolicy: frontPolicy380, fronted: false,
        frontErr: null, winTarget: winTarget380,
        folder: String(pwv348.folder || "").slice(0, 40),
        queueId: (job && job.queueId) || null
      });
      recordStepNote("pwv348_video", "pwv380 fronting deferred (" + front380.policy + ") — the desk is in use; the video post waits for an idle moment or a Facebook visit");
      return outcome;
    }
    if (front380.ok) {
      frontPolicy380 = front380.policy || null;
      frontLive380 = front380.changed === true;
      for (let w380 = 0; w380 < 10 && !fronted380; w380++) {
        try {
          fronted380 = document.visibilityState === "visible";
        } catch (e) { fronted380 = false; }
        if (!fronted380) await sleep(250);
      }
      if (!fronted380) frontErr380 = "pwv380_still_hidden";
    } else {
      frontPolicy380 = "front_failed";
      frontErr380 = front380.error || "pwv380_front_failed";
    }
    if (fronted380) {
      recordStepNote("pwv348_video", "pwv380 window fronted (" + (frontPolicy380 || "?") + ") — the page is genuinely rendered for the video step; focus returns after the verdict");
    } else if (frontPolicy380 === "front_failed") {
      recordStepNote("pwv348_video", "pwv380 fronting failed (" + (frontErr380 || "unknown") + ") — proceeding exactly as .179");
    } else {
      recordStepNote("pwv348_video", "pwv380 fronted (" + (frontPolicy380 || "?") + ") but the page still does not read visible — proceeding; the gate decides");
    }
    // [PWV380-FRONT-END]
    try { // [PWV380-TRY]
    let setOk = false;
    // [PWV353-TRACK-BEGIN] — the candidate loop's
    // failure bookkeeping (v2.1.153): the last set
    // error and whether any set landed, so a loop
    // that never registers can name why (the pure
    // set-failure mapper reads these).
    let lastSetError353 = null;
    let anySetOk353 = false;
    // [PWV353-TRACK-END]
    for (let ci = 0; ci < candidates.length && !setOk; ci++) {
      outcome.attempts++;
      let input = candidates[ci];
      try {
        const armed = await activateVideoTile(input, ci);
        if (armed && armed.input) input = armed.input;
      } catch (e) { /* arming is best-effort */ }
      // [PWV349-FRESH-BEGIN] — note 77's lesson in the
      // create flow: the photo upload re-renders the
      // media grid continuously (Nov 18 Tundra
      // recording), so a candidate chosen before it can
      // be a dead node by set time. A detached candidate
      // is re-read at the same rank before the set; the
      // set's own guard names the case if the fresh read
      // is detached too.
      if (input && input.isConnected === false) {
        try {
          const fresh349 = findVideoInputCandidates();
          if (fresh349[ci]) input = fresh349[ci];
        } catch (e) { /* the set's guard names it */ }
      }
      // [PWV349-FRESH-END]
      // [PWV377-LADDER-BEGIN] — the video delivery is
      // the CDP staged set, ALONE (v2.1.177). The
      // .169-.176 ladder led each candidate with a
      // trusted drag (rung 1, [PWV369]) and spent
      // this set only when the drop did not
      // register. The .176 witnesses settled what
      // that order cost: on 2026-11-30, in a hidden,
      // unfocused composer tab, the drag was
      // silently ignored on 3 of 3 attempts — the
      // video input never gained the file (inList
      // frozen), the tray never showed a video
      // (trayV 0), no upload request fired (upN 0),
      // vis "hidden" / foc false at every drop —
      // while the day's two clears ran with the tab
      // visible. The staged CDP set
      // (DOM.setFileInputFiles on the marked input,
      // paths from the worker's staging record) is
      // the delivery that lands the photos in any
      // tab state, so it is now the ONLY delivery:
      // no drag is spent on the video in this flow,
      // and there is no second mechanism behind it.
      // A refused set keeps its name in the
      // bookkeeping below and the attempt proceeds
      // to the gate exactly as a silent drop did —
      // the gate, its verdicts and its budgets are
      // unchanged, and the .176 witnesses ride the
      // set record (mech "cdp377") so the first
      // background batch reads clean.
      const res = await pwv348SetStaged(input, "video");
      outcome.cascadeLog.push({
        cand: ci, mech: "cdp380",
        set: res.ok ? "ok" : (res.error || "fail")
      });
      // [PWV353-LASTERR-BEGIN] — a refused set keeps
      // its error and a landed set is remembered
      // (v2.1.153; the failure naming below reads
      // both).
      if (!res.ok) {
        lastSetError353 = res.error || "pwv348_set_failed";
        continue;
      }
      anySetOk353 = true;
      // [PWV353-LASTERR-END]
      // [GATEDIAG368-CALL] record the set, and a +2s
      // files[0] read-back on a fire-and-forget timer —
      // the flow does not wait for it; it lands inside
      // the registration watch below (v2.1.168).
      diagInput368 = input;
      gateDiagTrace368("set", {
        file: "reel.mp4", mech: "cdp380",
        fronted: fronted380, frontErr: frontErr380, frontPolicy: frontPolicy380, winTarget: winTarget380, // [PWV380-SETREC]
        folder: String(pwv348.folder || "").slice(0, 40),
        bytes: pwv348.reelBytes || 0, cand: ci,
        queueId: (job && job.queueId) || null
      });
      try {
        const diagInputAtSet368 = input;
        setTimeout(() => {
          gateDiagTrace368("set_readback", {
            folder: String(pwv348.folder || "").slice(0, 40),
            file0: gateDiagFile0368(diagInputAtSet368)
          });
        }, 2000);
      } catch (e) { /* diagnostics never break the flow */ }
      const reg = await watchReelRegistration(20000, "reel.mp4")
        .catch(() => ({ seen: false }));
      if (reg && reg.seen) { everRegistered = true; setOk = true; }
      // [PWV377-LADDER-END]
    }
    if (!setOk && !everRegistered) {
      // [PWV353-SETFAIL-BEGIN] — the failure names
      // its condition (v2.1.153): a set that never
      // landed is not "never registered" — the pure
      // mapper reads the loop's bookkeeping (a size
      // refusal, a missing stage, a dead set), and
      // a landed-but-silent set keeps
      // never_registered.
      const cond353 = pwv353SetFailureCondition(
        lastSetError353, anySetOk353);
      outcome.skip = "pwv348_gate_rejected:" + cond353;
      outcome.finalStage = outcome.skip;
      recordStepNote("pwv348_video",
        "video gate rejected (" + cond353 + ") — " +
        (anySetOk353
          ? "the staged reel was set but never registered on any candidate"
          : "the staged reel could not be set on any candidate (last error: " +
            (lastSetError353 || "unknown") + ")"));
      // [GATEDIAG368-CALL]
      gateDiagTrace368("verdict", { branch: "reject:set_failure",
        condition: cond353,
        fronted: fronted380, frontErr: frontErr380, frontPolicy: frontPolicy380, // [PWV380-VSETFAIL]
        folder: String(pwv348.folder || "").slice(0, 40),
        snap: gateDiagSnapText368(gateDiagSnapshot368(diagInput368)) });
      await restoreFront380(); // [PWV380-C1]
      return outcome;
      // [PWV353-SETFAIL-END]
    }
    outcome.everAttached = true;
    // [PWV353-GATE-BEGIN] — the gate waits on its
    // own clocks, and names its condition
    // (v2.1.153). The .148-.152 loop fed the pure
    // decider an elapsedMs measured from the top
    // of this function: candidate arming plus the
    // 20s registration watch had already spent the
    // decider's 10s vanished grace before the
    // gate's first poll, so a single counter-0
    // read — the Videos header renders seconds
    // after the loading text clears — convicted a
    // healthy upload, and the conviction wore the
    // one generic stage that could not say which
    // condition failed. Four Nov 18 runs died
    // there, interleaved with three clean passes
    // under identical code. The gate now tracks
    // its own state: vanishMs is the CONTINUOUS
    // stretch the gate itself has watched the
    // counter read 0 with no loading phase and no
    // gate text (any movement resets it), the
    // size-scaled budget still bounds the whole
    // attach, and a rejection names its condition
    // in the step note, the outcome stage, and so
    // the row's terminal code
    // (reel_gate_abort:pwv348_gate_rejected:<condition>).
    // An unverified video still aborts BEFORE
    // Publish — patience never becomes a pass.
    const gateStartedAt353 = Date.now();
    let vanishSince353 = null;
    let everCounter353 = false;
    for (;;) {
      const obs = {
        loading: false, gateText: false, counter: 0,
        firstTileVideo: false, everRegistered,
        elapsedMs: Date.now() - startedAt, budgetMs
      };
      try { obs.loading = !!videoLoadingPhase(); } catch (e) {}
      try { obs.gateText = !!videoLoadingNotice(); } catch (e) {}
      try { obs.counter = videoAttachedCount() || 0; } catch (e) {}
      try { obs.firstTileVideo = pwv348FirstTileIsVideo(); } catch (e) {}
      if (obs.counter >= 1) everCounter353 = true;
      if (obs.counter === 0 && !obs.loading && !obs.gateText) {
        if (vanishSince353 == null) vanishSince353 = Date.now();
      } else {
        vanishSince353 = null;
      }
      const verdict353 = decidePwvGate353({
        loading: obs.loading, gateText: obs.gateText,
        counter: obs.counter,
        firstTileVideo: obs.firstTileVideo,
        everRegistered, everCounter: everCounter353,
        vanishMs: vanishSince353 == null ? 0 :
          Date.now() - vanishSince353,
        totalElapsedMs: obs.elapsedMs, budgetMs
      });
      outcome.trace.push({
        t: Math.round(obs.elapsedMs / 1000),
        loading: obs.loading, counter: obs.counter,
        first: obs.firstTileVideo, state: verdict353.state,
        condition: verdict353.condition || null,
        vanishS: vanishSince353 == null ? 0 :
          Math.round((Date.now() - vanishSince353) / 1000)
      });
      // [GATEDIAG368-CALL] a composer snapshot every
      // ~5s of gate time — passive reads riding the
      // gate's own 2s poll; no new waits (v2.1.168).
      if (Date.now() - gateStartedAt353 - diagLastSnap368 >= 5000) {
        diagLastSnap368 = Date.now() - gateStartedAt353;
        const snap368 = gateDiagSnapshot368(diagInput368);
        snap368.tGateS = Math.round(diagLastSnap368 / 1000);
        snap368.vanishS = vanishSince353 == null ? 0 :
          Math.round((Date.now() - vanishSince353) / 1000);
        gateDiagTrace368("snap", {
          folder: String(pwv348.folder || "").slice(0, 40),
          state: verdict353.state,
          tGateS: snap368.tGateS, counter: snap368.counter,
          counterText: snap368.counterText,
          videosText: snap368.videosText, videoEl: snap368.videoEl,
          loading: snap368.loading, gateText: snap368.gateText,
          vanishS: snap368.vanishS, file0: snap368.file0,
          text: gateDiagSnapText368(snap368)
        });
      }
      if (verdict353.state === "cleared") {
        outcome.verified = true;
        outcome.readBack = obs.counter;
        outcome.finalStage = "pwv348_gate_cleared";
        recordStepNote("pwv348_video", "video gate cleared — Videos · " + obs.counter + "/1, lead tile verified");
        // [GATEDIAG368-CALL]
        gateDiagTrace368("verdict", {
          branch: gateDiagBranch368("cleared", null, 0,
            PWV353_VANISH_MS, everRegistered),
          condition: null, finalCounter: obs.counter,
          fronted: fronted380, frontErr: frontErr380, frontPolicy: frontPolicy380, // [PWV380-VCLEAR]
          folder: String(pwv348.folder || "").slice(0, 40),
          snap: gateDiagSnapText368(gateDiagSnapshot368(diagInput368))
        });
        await restoreFront380(); // [PWV380-C2]
        return outcome;
      }
      if (verdict353.state !== "wait") {
        outcome.skip = "pwv348_gate_rejected:" + verdict353.condition;
        outcome.finalStage = outcome.skip;
        recordStepNote("pwv348_video",
          "video gate rejected (" + verdict353.condition +
          ") — counter " + obs.counter +
          ", loading " + (obs.loading ? "yes" : "no") +
          ", gate text " + (obs.gateText ? "yes" : "no") +
          ", lead tile " +
          (obs.firstTileVideo ? "video" : "not video") +
          ", counter-0 stretch " +
          (vanishSince353 == null ? 0 :
            Math.round((Date.now() - vanishSince353) / 1000)) +
          "s (vanish line " +
          Math.round(PWV353_VANISH_MS / 1000) +
          "s), gate " +
          Math.round((Date.now() - gateStartedAt353) / 1000) +
          "s into a " + Math.round(budgetMs / 1000) +
          "s budget — the post aborts rather than publish bare");
        // [GATEDIAG368-CALL]
        gateDiagTrace368("verdict", {
          branch: gateDiagBranch368(verdict353.state,
            verdict353.condition,
            vanishSince353 == null ? 0 : Date.now() - vanishSince353,
            PWV353_VANISH_MS, everRegistered),
          condition: verdict353.condition, finalCounter: obs.counter,
          fronted: fronted380, frontErr: frontErr380, frontPolicy: frontPolicy380, // [PWV380-VREJ]
          folder: String(pwv348.folder || "").slice(0, 40),
          snap: gateDiagSnapText368(gateDiagSnapshot368(diagInput368))
        });
        await restoreFront380(); // [PWV380-C3]
        return outcome;
      }
      await sleep(2000);
    }
    // [PWV353-GATE-END]
    } finally { await restoreFront380(); } // [PWV380-FINALLY]
  }
  // [PWV348-CONTENT-END]

  // Attach the job's intro video (v2.1.53; outcome + read-back
  // + one retry since v2.1.86, header note 41; mechanism
  // reworked v2.1.87, header note 42). Returns the attach
  // outcome; verified only when the clip is on the listing,
  // processed, AND the Videos counter reads it back. Every
  // skip names itself in the console. The caller continues
  // the post identically either way.
  // One attach attempt (v2.1.87, header note 42;
  // cascade v2.1.120, background note 71): register the
  // clip on the composer, then poll the processing
  // verdict until it settles or the size-scaled budget
  // expires. NEVER removes the clip: a timeout leaves a
  // slow-but-healthy upload in place — it may finish
  // during the step walk, and the pre-Publish check is
  // the authority on whether it did. (<=2.86 clicked
  // Remove on a timeout, deleting uploads that were
  // merely slow.) Returns the attempt record the outcome
  // logs — since 3.20 with the cascade record and the
  // media-evidence latch.
  // Registration is the cascade above: candidates in
  // strength order; per candidate a tile-armed QUICK
  // DataTransfer set, then the trusted CDP set on the
  // same candidate (cdpSetReelFile — the editor flow's
  // own machinery, note 44). A step that registers
  // hands over to the processing poll, whose discipline
  // is 3.19's exactly (the loading phase must CLEAR
  // before "done" — the census's gate). Total silence
  // across the whole cascade, plus one final sweep, is
  // the only road to the timeout record below — and
  // through it, to the gate's no_register.
  async function runAttachAttempt(blob, name, budgetMs, label, videoUrl) {
    const candidates = findVideoInputCandidates();
    if (!candidates.length) {
      return { verdict: "no_input", everAttached: false,
        signature: false, elapsedMs: 0, budgetMs, readBack: 0,
        mediaSeen: false, cascade: [] };
    }
    const startedAt = Date.now();
    const cascade = [];
    let mediaSeen = false;
    let registered = false;
    for (;;) {
      const step = decideReelCascadeStep(
        { candidates: candidates.length, steps: cascade });
      if (step.action === "poll") { registered = true; break; }
      if (step.action === "exhausted") break;
      if (Date.now() - startedAt >= budgetMs) break;
      const windowMs = reelCascadeWindowMs(
        budgetMs - (Date.now() - startedAt),
        reelCascadeStepsLeft(candidates.length, cascade),
        step.action);
      let input = candidates[step.cand];
      if (step.action === "dt") {
        const arm = await activateVideoTile(input, step.cand);
        if (arm.input) input = arm.input;
        setVideoFileViaDataTransfer(input, blob, name);
        traceReelCount("set:" + label + ":c" + step.cand + "dt");
        const w = await watchReelRegistration(windowMs, name);
        if (w.media) mediaSeen = true;
        cascade.push({ mech: "dt", cand: step.cand,
          result: w.seen ? "registered" : "silent",
          witness: w.witness, tile: arm.clicked === true });
        recordStepNote("reel_cascade",
          "dt c" + step.cand + (w.seen ? " registered" : " silent") +
            (w.witness ? " via:" + w.witness : ""),
          "tile:" + (arm.clicked === true) +
            " window_s:" + Math.round(windowMs / 1000));
      } else {
        const res = videoUrl
          ? await cdpSetReelFile(input, videoUrl, name)
          : { ok: false, error: "cdp_no_url" };
        const pick = decideEditAttachMech(res);
        if (pick.mech !== "cdp") {
          cascade.push({ mech: "cdp", cand: step.cand,
            result: "error", witness: null, error: pick.reason });
          recordStepNote("reel_cascade",
            "cdp c" + step.cand + " error",
            "reason:" + (pick.reason || "cdp_unavailable"));
          continue;
        }
        const w = await watchReelRegistration(windowMs, name);
        if (w.media) mediaSeen = true;
        cascade.push({ mech: "cdp", cand: step.cand,
          result: w.seen ? "registered" : "silent",
          witness: w.witness });
        recordStepNote("reel_cascade",
          "cdp c" + step.cand + (w.seen ? " registered" : " silent") +
            (w.witness ? " via:" + w.witness : ""),
          "window_s:" + Math.round(windowMs / 1000));
      }
    }
    if (!registered) {
      // One final sweep before the silence is believed:
      // a set that landed just after its window closed
      // still counts as registered.
      const w = await watchReelRegistration(5000, name);
      if (w.media) mediaSeen = true;
      if (w.seen) {
        cascade.push({ mech: "sweep", cand: -1,
          result: "registered", witness: w.witness });
        registered = true;
      }
    }
    if (!registered) {
      const rec = { verdict: "timeout", everAttached: false,
        signature: false, elapsedMs: Date.now() - startedAt,
        budgetMs, readBack: 0, mediaSeen, cascade };
      traceReelCount("exit:" + label + ":timeout");
      return rec;
    }
    traceReelCount("set:" + label);
    // Wait for Facebook to take it, then to finish processing
    // it: the form refuses to proceed while a video loads, so
    // Publish must never race a half-processed clip.
    let everAttached = false;
    let signature = false;
    let verdict = "wait";
    for (;;) {
      await sleep(1500);
      const count = videoAttachedCount();
      const obs = {
        stillLoading: videoLoadingPhase(),
        removePresent: !!removeVideoButton(),
        counterAttached: videoCounterAttached(),
        count,
        everAttached,
        elapsedMs: Date.now() - startedAt,
        timeoutMs: budgetMs
      };
      if (obs.removePresent || obs.counterAttached || obs.stillLoading) {
        everAttached = true;
        obs.everAttached = true;
      }
      if (obs.removePresent && !obs.stillLoading && count < 1) {
        signature = true; // processed signature up, counter not yet flipped
      }
      verdict = introProcessingVerdict(obs);
      if (verdict !== "wait") break;
    }
    const rec = { verdict, everAttached, signature,
      elapsedMs: Date.now() - startedAt, budgetMs,
      readBack: verdict === "rejected" ? 0 : videoAttachedCount(),
      mediaSeen, cascade };
    traceReelCount("exit:" + label + ":" + verdict);
    return rec;
  }

  async function attachIntroVideo() {
    // v2.1.86 (header note 41): the return is an OUTCOME, not
    // a boolean — { attempted, verified, attempts, downloaded,
    // blobSize, readBack, skip } — and the caller keeps it for
    // the posted report. v2.1.87 (header note 42) adds the
    // per-attempt log (verdict, everAttached, elapsed, budget),
    // the wait budget used, and the compact counter trace.
    // Every skip still names itself in the console, and the
    // post continues identically either way.
    const outcome = { attempted: false, verified: false, attempts: 0,
      downloaded: false, blobSize: 0, readBack: 0, skip: null,
      everAttached: false, attemptLog: [], finalStage: null,
      budgetMs: 0, trace: "", cascadeLog: [] };
    if (!introVideo) return outcome;
    outcome.attempted = true;
    reelTraceT0 = Date.now();
    // Announce BEFORE the download (v2.54, header note 28):
    // in 2.53 the banner only changed after the fetch
    // returned, so a stalled download sat silently under the
    // photo banner and looked like a photo-upload hang.
    say("Adding your intro video…");
    console.log("[AutoLaunch] Intro video: downloading the clip…");
    let input = findVideoInput();
    if (!input) {
      console.log("[AutoLaunch] Intro video skipped (intro_video_input_not_found).");
      outcome.skip = "intro_video_input_not_found";
      return outcome;
    }
    let blob;
    try {
      blob = await fetchVideoBlob(introVideo.url);
    } catch (e) {
      console.log("[AutoLaunch] Intro video skipped (intro_video_download_failed).");
      outcome.skip = "intro_video_download_failed";
      return outcome;
    }
    if (!blob || !blob.size) {
      console.log("[AutoLaunch] Intro video skipped (intro_video_empty).");
      outcome.skip = "intro_video_empty";
      return outcome;
    }
    outcome.downloaded = true;
    outcome.blobSize = blob.size;
    const duration = await probeVideoDuration(blob);
    const durSkip = introDurationSkip(duration);
    if (durSkip) {
      console.log(`[AutoLaunch] Intro video skipped (${durSkip}: ${Math.round(duration)}s > ${INTRO_VIDEO_MAX_SECONDS}s).`);
      outcome.skip = durSkip;
      return outcome;
    }
    // (The banner already reads "Adding your intro video…" —
    // it was set before the download, v2.54 header note 28.)
    const name = (introVideo.url.split("/").pop() || "intro.mp4").split("?")[0];
    // Attach, then READ BACK (v2.1.86, header note 41;
    // mechanism v2.1.87, header note 42): "done" now
    // requires the counter itself, the wait scales with
    // the clip's size, a timeout NEVER removes the clip,
    // and a missed read-back retries ONCE only on the
    // clean miss — an unsettled upload is left alone for
    // the binding pre-Publish check. The downloaded bytes
    // are lifted onto the job closure first, so that late
    // check can spend its one repair attach on them.
    reelVideoBlob = blob;
    reelVideoName = name;
    const budgetMs = reelProcessBudgetMs(blob.size);
    outcome.budgetMs = budgetMs;
    while (outcome.attempts < 2) {
      outcome.attempts += 1;
      if (outcome.attempts > 1) {
        console.log("[AutoLaunch] Intro video: clean miss — retrying the attach once with the same clip.");
        say("Adding your intro video…");
      }
      const rec = await runAttachAttempt(blob, name, budgetMs,
        "a" + outcome.attempts, introVideo.url);
      outcome.attemptLog.push(Object.assign(
        { stage: "early", n: outcome.attempts }, rec));
      if (rec.everAttached || rec.mediaSeen) {
        outcome.everAttached = true;
      }
      if (Array.isArray(rec.cascade)) {
        outcome.cascadeLog = outcome.cascadeLog.concat(rec.cascade);
      }
      outcome.readBack = rec.readBack;
      if (rec.verdict === "no_input") {
        outcome.skip = "intro_video_input_not_found";
        break;
      }
      if (rec.verdict === "done" && rec.readBack >= 1) {
        console.log("[AutoLaunch] Intro video attached and processed.");
        outcome.verified = true;
        break;
      }
      if (rec.verdict === "rejected") {
        console.log("[AutoLaunch] Intro video skipped (intro_video_rejected).");
      } else if (rec.verdict === "timeout") {
        console.log("[AutoLaunch] Intro video still processing when its wait expired — leaving the clip in place; the pre-Publish check will judge it.");
      } else if (rec.verdict === "done") {
        console.log(`[AutoLaunch] Intro video processed, but the Videos counter reads ${rec.readBack} — attach NOT verified.`);
      }
      const gate = decideReelVerify(outcome.attempts,
        outcome.readBack, rec.verdict);
      if (!gate.retry) {
        if (gate.inFlight) {
          console.log("[AutoLaunch] Intro video: not re-setting the file — the clip may still be ingesting; the pre-Publish check is binding.");
        }
        break;
      }
    }
    traceReelCount("attach-return");
    outcome.trace = compactReelTrace(reelTrace);
    return outcome;
  }

  // The BINDING attach verdict (v2.1.87, header note 42):
  // taken after the final field verify, immediately before
  // the Publish phase, because the early verdict is minutes
  // old by then and was read against an ingest that may
  // still have been running. Overrides the early outcome in
  // BOTH directions via applyPrePublishVerdict. One repair
  // attach, with the same lifted bytes, when nothing is in
  // flight and the counter still reads 0. Strictly
  // fail-open: any surprise leaves the early outcome
  // untouched and the post proceeds.
  const PRE_PUBLISH_INGEST_WAIT_MS = 120 * 1000;
  async function finalizeReelAttachBeforePublish() {
    if (!introVideo || !reelAttachOutcome ||
        !reelAttachOutcome.attempted) return;
    try {
      let count = videoAttachedCount();
      traceReelCount("final-verify");
      if (count >= 1) {
        reelAttachOutcome = applyPrePublishVerdict(reelAttachOutcome,
          { count, stage: "prepublish" });
        reelAttachOutcome.trace = compactReelTrace(reelTrace);
        return;
      }
      if (!!removeVideoButton() || videoLoadingNotice()) {
        // A clip is still ingesting: give the counter the
        // bounded wait to flip before judging it.
        const waitStart = Date.now();
        while (count < 1 &&
               Date.now() - waitStart < PRE_PUBLISH_INGEST_WAIT_MS) {
          await sleep(1500);
          count = videoAttachedCount();
        }
        traceReelCount("prepublish-after-wait");
        if (count >= 1 ||
            !!removeVideoButton() || videoLoadingNotice()) {
          // Flipped — or still in flight after its wait, in
          // which case there is nothing honest left to do:
          // a repair on top of a live upload is the
          // duplicate-merge trap. The count is the verdict.
          reelAttachOutcome = applyPrePublishVerdict(reelAttachOutcome,
            { count, stage: "prepublish_wait" });
          reelAttachOutcome.trace = compactReelTrace(reelTrace);
          return;
        }
        // It slipped out of flight during the wait with the
        // counter still at 0 — fall through to the repair.
      }
      if (reelVideoBlob && !reelRepairUsed) {
        // Nothing in flight and the counter is 0: ONE late
        // attach with the same bytes — the form has long
        // settled, which is exactly the condition the early
        // attach never enjoyed.
        reelRepairUsed = true;
        say("Adding your intro video…");
        const rec = await runAttachAttempt(reelVideoBlob,
          reelVideoName || "intro.mp4",
          reelProcessBudgetMs(reelVideoBlob.size), "repair",
          introVideo.url);
        reelAttachOutcome.attemptLog.push(Object.assign(
          { stage: "repair", n: 1 }, rec));
        if (rec.everAttached || rec.mediaSeen) {
          reelAttachOutcome.everAttached = true;
        }
        count = videoAttachedCount();
        reelAttachOutcome = applyPrePublishVerdict(reelAttachOutcome,
          { count, stage: "repair" });
      } else {
        reelAttachOutcome = applyPrePublishVerdict(reelAttachOutcome,
          { count, stage: "prepublish" });
      }
      traceReelCount("prepublish-final");
      reelAttachOutcome.trace = compactReelTrace(reelTrace);
    } catch (e) {
      console.log("[AutoLaunch] Pre-publish video check failed (non-fatal): " +
        (e && e.message ? e.message : e));
    }
  }

  function publishButton() {
    const btns = Array.from(document.querySelectorAll('[role="button"], button'));
    return btns.find(b => {
      const t = (b.textContent || "").trim().toLowerCase();
      return t === "publish" || t === "post" || t.startsWith("publish");
    }) || null;
  }

  // May the Full Auto tail click Publish a SECOND time? (v2.52,
  // header note 26). The old rule — "the button is still there"
  // — clicked again even when Facebook had accepted the first
  // click and was merely still rendering it, manufacturing the
  // duplicate shells of 2026-10-28. A retry now requires
  // POSITIVE evidence the first click never submitted: the page
  // never navigated, the button is enabled and carries no busy
  // state or spinner, and no dialog is up. Anything unknown
  // answers no — the Selling-page verification is the arbiter,
  // never a second blind click.
  function publishRetryEvidence(urlBefore, btn) {
    try {
      if (!btn) return false;
      if (window.location.href !== urlBefore) return false;
      if (btn.disabled) return false;
      if (typeof btn.getAttribute === "function") {
        if (btn.getAttribute("aria-disabled") === "true") return false;
        if (btn.getAttribute("aria-busy") === "true") return false;
      }
      if (typeof btn.querySelector === "function" &&
          btn.querySelector('[role="progressbar"], [aria-busy="true"]')) return false;
      const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
      if (dialog && isVisibleEl(dialog)) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function nextButton() {
    const btns = Array.from(document.querySelectorAll('[role="button"], button'));
    return btns.find(b => {
      const t = (b.textContent || "").trim().toLowerCase();
      if (t !== "next") return false;
      if (b.disabled || b.getAttribute("aria-disabled") === "true") return false;
      return true;
    }) || null;
  }

  // [PURE-PUBLISH-HIT-381-BEGIN] — extracted and
  // unit-exercised by the test harness; keep free of
  // DOM/chrome references (a URL string in, a plain
  // verdict out). The publish-hit ruling (v2.1.181):
  // a passive detectPublished hit whose URL is the
  // Selling page (or a commerce listing page) is NOT
  // proof the listing is live — it proves only that
  // the flow ARRIVED at the surface where Facebook
  // parks refused submissions: a duplicate it holds
  // unpublished renders there as a card under "Needs
  // attention" (header note 26), and the passive
  // detector never looks at the card. Such a hit must
  // be settled by the Selling-page scan
  // (runVerifyPublished: strict match, shells split
  // from live) before anything is reported posted.
  // The Tahoe NT6927A, 2026-11-30: posted with
  // video, "Listing confirmed live" — Facebook had
  // held the listing unpublished as a duplicate
  // (item 1710734920551983) and Matthew removed it
  // by hand. Item-page hits and the success-text
  // vocabulary keep confirming directly, exactly as
  // since v2.1.7: no evidence ties them to a held
  // duplicate. The URL test mirrors detectPublished's
  // own selling/commerce clause, so the two can
  // never disagree about which hits are landings.
  function publishHitNeedsScan381(hitUrl) {
    if (!hitUrl) return false;
    return /marketplace\/you\/selling|commerce\/listing/.test(String(hitUrl));
  }
  // [PURE-PUBLISH-HIT-381-END]

  function detectPublished() {
    const url = window.location.href;
    if (/facebook\.com\/marketplace\/item\//.test(url)) return url;
    if (/marketplace\/you\/selling|commerce\/listing/.test(url)) return url;
    const text = (document.body.innerText || "").toLowerCase();
    if (text.includes("your listing is now live") ||
        text.includes("your listing has been published") ||
        text.includes("listed on marketplace")) {
      return url;
    }
    return null;
  }

  async function watchForPublish(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = detectPublished();
      if (hit) return hit;
      await sleep(3000);
    }
    return null;
  }

  // Confirm-mode watch (v2.1.7): same passive detection, but it
  // also tracks whether the human evidently clicked Publish — the
  // button disappearing (the flow navigated, or Facebook replaced
  // it with a progress state) or the URL moving. Expiry then forks:
  // clicked-but-unconfirmed escalates to active Selling-page
  // verification instead of a blind failure; never-clicked keeps
  // the long-standing honest failure.
  async function watchForPublishClick(timeoutMs) {
    const startUrl = window.location.href;
    const deadline = Date.now() + timeoutMs;
    let clickLikely = false;
    while (Date.now() < deadline) {
      const hit = detectPublished();
      if (hit) return { hit, clickLikely: true };
      if (!publishButton()) clickLikely = true;
      if (window.location.href !== startUrl) clickLikely = true;
      await sleep(3000);
    }
    return { hit: null, clickLikely };
  }

  function checkpointShowing() {
    const t = (document.body.innerText || "").toLowerCase();
    return t.includes("checkpoint") || t.includes("confirm your identity");
  }

  // ---- listing mileage (Matthew, 2026-10-23; floor generalized
  // v2.1.23) -------------------------------------------------------
  // Facebook's vehicle form refuses mileage under 300 — a form
  // carrying 0 (or an empty mileage) keeps its Next button
  // disabled, so the job can fill and verify every required field
  // and still never reach Publish. That is exactly what stopped
  // the 2027 Sentra on 2.1.22: stored miles 0, everything else
  // perfect, Next greyed. The original rule covered NEW cars
  // (brand-new cars legitimately have almost no miles; the
  // scraper defaults unpublished new-car miles to 1,000).
  // v2.1.23 generalizes the floor to ANY car: stored miles missing
  // or under 300 → the form gets 1,000 and the description
  // discloses the default (the brand-new wording for new cars, an
  // ask-us wording otherwise). Real published miles (300+) always
  // post as-is; a stored 1,000 on a NEW car is the scraper's own
  // default, so its disclosure still applies.
  function listingMileage() {
    const stored = car.mileage != null && car.mileage !== "" ? Number(car.mileage) : null;
    const isNew = /^new$/i.test(String(car.condition || "").trim());
    if (stored !== null && stored >= 300) {
      return { miles: stored, defaulted: isNew && stored === 1000, isNew };
    }
    return { miles: 1000, defaulted: true, isNew };
  }

  // ---- description ------------------------------------------------------
  // [PURE-RICHDESC-BEGIN] — extracted and unit-exercised by
  // the test harness; keep free of DOM/chrome references.
  // Rich listing descriptions (REBUILD, 2026-11-10 —
  // Matthew's build; header note 46 in the content
  // script and the worker). LAYOUT (JT format,
  // 2026-12-06): the emoji-section structure Matthew
  // picked from Jeffery Turley's listings — a 🔥 title
  // line, the sourced spec header (color / interior /
  // miles / engine | transmission), the per-body-type
  // hook sentence, ✨ VEHICLE HIGHLIGHTS ✨ (sourced
  // CARFAX claim findings, the drivetrain fact, then
  // any feature that fits no section), the feature
  // sections (👑 COMFORT & CONVENIENCE, 📶 TECH &
  // SAFETY, ⚡ CAPABILITY — each printing only when
  // the car carries a feature for it), the account's
  // own 🤝 WHY BUY block (per-account configured
  // bullets only; unconfigured accounts omit it), and
  // the 📍 LOCATION & CONTACT block, closing with
  // Stock # + VIN exactly as before. Supersedes the
  // Shane Cook layout (v2.1.182, 2026-12-01). Fed
  // ONLY by the car's scraped VDP payload
  // (scraped_inventory.vdp_features — highlights,
  // factory packages, exact-phrase claims, engine
  // specs / strings, drivetrain — captured by the
  // scraper from the dealer's own vehicle page) plus
  // the account's configured identity strings.
  // GROUNDING RULE: nothing renders that is not in
  // the payload or the account's own configuration —
  // no invented features, no inferred claims, no
  // fact-asserting blurbs; a missing field drops its
  // line cleanly. Section bucketing only REORDERS
  // the sourced feature set the composer has always
  // printed (same caps, same dedupe, same polish):
  // every feature in that set lands in a section or
  // in HIGHLIGHTS — bucketing itself drops nothing.
  // When the account's rich_descriptions setting is
  // off the composers never call this; when it is on
  // but the car carries no usable payload,
  // buildRichDescription returns "" and every composer
  // falls back to the plain template BYTE-IDENTICAL
  // to before this feature existed. CARFAX RULE: the
  // payload's claims are exact-phrase flags
  // (one_owner, no_accidents) — a sourced claim
  // prints as a ✅ finding; no sourced claim, no
  // CARFAX bullet. The raw CARFAX URL never prints:
  // links in Facebook post text are not clickable
  // (dead weight). No "$ below CARFAX Value" badge
  // exists in the payload — none is invented. PRICE
  // RULE: the format carries no price line (the price
  // lives in Facebook's own field); package dollar
  // values are factory OPTION prices, not the car's
  // price — a package prints as its name only
  // (richPackageName strips the value tail), and a
  // final guard refuses the rich text outright when
  // any $ figure other than the advertised price
  // itself survives. The city in the contact line is
  // tail-parsed from the dealership address
  // (richCityState) and omitted when the parse fails
  // — never guessed.
  function richPackageName(pkg) {
    // "Spray-In Bed Liner ($595 value)" → "Spray-In Bed
    // Liner": only a parenthetical carrying a $ figure is
    // stripped, so a real name parenthetical survives.
    return String(pkg == null ? "" : pkg)
      .replace(/\s*\([^)]*\$[^)]*\)\s*$/, "")
      .trim();
  }
  function richTrimDisplay(car) {
    // The stored trim is slug-corrupted on most rows — the
    // VDP URL slug glued to the VIN ("SE-1FADP3KE3GL273598",
    // "HYBRID-RX-350h-LUXURY-AWD-<VIN>"). Repair ONLY that
    // exact shape: strip the "-<VIN>" tail and un-slug the
    // remainder ("Black-Edition" → "Black Edition"). A clean
    // stored trim passes through untouched.
    let t = String((car && car.trim) || "").trim();
    const vin = String((car && car.vin) || "").trim();
    if (t && vin &&
        t.toUpperCase().endsWith("-" + vin.toUpperCase())) {
      t = t.slice(0, t.length - vin.length - 1)
        .replace(/-/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    }
    return t;
  }
  function richCleanFeedString(s) {
    // Polish (2.99): the dealer feed's raw "-inc:" artifact
    // prints as ", incl. " - the FIRST occurrence only, words
    // after it verbatim; a string ending right at the
    // fragment drops it. Punctuation only (no-invention
    // rule); a string without the artifact passes through
    // untouched, so unaffected cars render byte-identical.
    const t = String(s == null ? "" : s);
    const frag = " -inc: ";
    const i = t.indexOf(frag);
    if (i >= 0) return t.slice(0, i) + ", incl. " + t.slice(i + frag.length);
    const tail = " -inc:";
    if (t.endsWith(tail)) return t.slice(0, t.length - tail.length).trimEnd();
    return t;
  }
  function richEngineSpecsLine(vf) {
    // Engine specs (2026-11-13): the scraper stores
    // vf.engine_specs = { disp_l, hp, cyl, fuel } — page
    // parse first, NHTSA vPIC fallback; HP is vPIC-only
    // and stored null for hybrids (engine-only figure).
    // Matt's priority (2026-11-13): size + fuel lead,
    // HP is the optional tail — "3.5L Gas, 6 cylinder,
    // 285 HP". Returns "" when no usable spec exists so
    // the caller falls back to the raw engine string
    // byte-identically. Never guesses: a missing part is
    // omitted, never placeholdered.
    const es = (vf && typeof vf.engine_specs === "object" &&
      vf.engine_specs) ? vf.engine_specs : null;
    if (!es) return "";
    const num = (v) => {
      const n = (v != null && v !== "") ? Number(v) : NaN;
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const disp = num(es.disp_l);
    const hp = num(es.hp);
    const cylN = num(es.cyl);
    const cyl = cylN != null ? Math.round(cylN) : null;
    const fuel = typeof es.fuel === "string"
      ? es.fuel.trim() : "";
    if (fuel === "Electric" && disp == null && cyl == null) {
      return hp != null
        ? `Electric, ${Math.round(hp)} HP` : "Electric";
    }
    const parts = [];
    let head = "";
    if (disp != null) {
      head = `${(Math.round(disp * 10) / 10).toFixed(1)}L`;
    }
    if (fuel) head = head ? `${head} ${fuel}` : fuel;
    if (head) parts.push(head);
    if (cyl != null) parts.push(`${cyl} cylinder`);
    if (hp != null) parts.push(`${Math.round(hp)} HP`);
    return parts.join(", ");
  }
  function richCityState(addr) {
    // "3315 US Route 60, Huntington, WV 25705" →
    // "Huntington, WV": the contact line's city segment,
    // tail-parsed from the account's dealership
    // address. Conservative — it needs the full
    // ", City, ST" tail (ZIP optional); anything else
    // returns "" and the segment is omitted, never
    // guessed.
    const m = /,\s*([^,]{2,}),\s*([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?\s*$/
      .exec(String(addr || "").trim());
    return m ? `${m[1].trim()}, ${m[2]}` : "";
  }
  // JT format (2026-12-06): the feature-section
  // bucketer. Keyword buckets over the polished
  // feature name, first match wins, in the order
  // capability → comfort → tech & safety; a name
  // matching nothing returns "" and the caller files
  // it under ✨ VEHICLE HIGHLIGHTS — never dropped.
  // The lists are deliberately plain substrings of
  // the dealer feed's own vocabulary.
  const RICH_JT_CAPABILITY = ["tow", "trailer",
    "hitch", "off-road", "off road", "skid", "locking",
    "limited slip", "differential", "axle", "crawl",
    "terrain", "hill descent", "roof rack",
    "running board", "exhaust", "winch", "lift kit",
    "bed liner", "payload"];
  const RICH_JT_COMFORT = ["leather", "heated",
    "ventilated", "cooled", "remote start", "cruise",
    "seat", "liftgate", "tailgate", "keyless",
    "sunroof", "moonroof", "climate",
    "air conditioning", "memory", "lumbar", "power",
    "armrest"];
  const RICH_JT_TECHSAFETY = ["bluetooth", "carplay",
    "android auto", "navigation", "wi-fi", "wifi",
    "hotspot", "wireless", "charging", "aux", "radio",
    "sound", "audio", "speaker", "camera",
    "blind spot", "lane", "brake", "collision",
    "high beam", "parking", "sensor", "monitor",
    "alert", "warning", "display", "screen", "usb",
    "airbag", "stability", "traction control",
    "safety", "assist"];
  function richJtBucket(name) {
    const n = String(name || "").toLowerCase();
    if (!n) return "";
    for (const k of RICH_JT_CAPABILITY) {
      if (n.includes(k)) return "capability";
    }
    for (const k of RICH_JT_COMFORT) {
      if (n.includes(k)) return "comfort";
    }
    for (const k of RICH_JT_TECHSAFETY) {
      if (n.includes(k)) return "techsafety";
    }
    return "";
  }
  // The per-feature emoji: first keyword match wins;
  // the default is the ✅ the highlights have always
  // carried. Presentation only — the feature name
  // itself prints exactly as stored (polished).
  const RICH_JT_EMOJI = [
    ["remote start", "🔑"], ["keyless", "🔓"],
    ["leather", "💺"], ["heated", "🔥"],
    ["cruise", "🚗"], ["bluetooth", "📲"],
    ["carplay", "📲"], ["android auto", "📲"],
    ["navigation", "🗺️"], ["wi-fi", "🌐"],
    ["wifi", "🌐"], ["hotspot", "🌐"],
    ["camera", "📷"], ["high beam", "💡"],
    ["brake", "🛡️"], ["blind spot", "🛡️"],
    ["lane", "🛡️"], ["collision", "🛡️"],
    ["parking", "🅿️"], ["monitor", "🛡️"],
    ["warning", "🛡️"], ["assist", "🛡️"],
    ["sunroof", "☀️"], ["moonroof", "☀️"],
    ["climate", "❄️"], ["charging", "🔋"],
    ["seat", "💺"], ["radio", "🎶"], ["sound", "🎶"],
    ["audio", "🎶"], ["aux", "🎶"], ["tow", "🚛"],
    ["trailer", "🚛"], ["display", "🖥️"],
    ["screen", "🖥️"]];
  function richJtEmoji(name) {
    const n = String(name || "").toLowerCase();
    for (const pair of RICH_JT_EMOJI) {
      if (n.includes(pair[0])) return pair[1];
    }
    return "✅";
  }
  // A highlight that IS a drivetrain fact (the dealer
  // feed lists "4WD/AWD" as a feature string): it is
  // consumed as the HIGHLIGHTS drivetrain line rather
  // than filed in a section, so the fact prints once.
  function richJtDriveToken(name) {
    const n = String(name || "").trim().toLowerCase();
    return /^(4wd|awd|fwd|rwd|4x4)(\s*\/\s*(4wd|awd))?$/.test(n) ||
      /^(four|all|front|rear)-wheel drive$/.test(n);
  }
  // The HIGHLIGHTS drivetrain line: the resolved
  // drivetrain (vf.drivetrain — the scraper stores it
  // dealer-first) wins; a consumed feature token is
  // the fallback source. 4WD / AWD earn the traction
  // line Matthew approved in the mock; FWD / RWD
  // print as plain expanded facts; any other sourced
  // string prints as stored. No drivetrain sourced,
  // no line.
  function richJtDriveLine(driveVal, tokenText) {
    const src = String(driveVal || tokenText || "").trim();
    if (!src) return "";
    const u = src.toUpperCase();
    if (/\b(4WD|AWD|4X4)\b/.test(u) ||
        /ALL-WHEEL|FOUR-WHEEL/.test(u)) {
      return `✅ ${src}, traction for our hills and winter roads`;
    }
    if (u === "FWD" || /FRONT-WHEEL/.test(u)) {
      return "✅ Front-Wheel Drive";
    }
    if (u === "RWD" || /REAR-WHEEL/.test(u)) {
      return "✅ Rear-Wheel Drive";
    }
    return `✅ ${src}`;
  }
  // [PURE-TRIM-401-BEGIN] — extracted and unit-exercised by
  // the test harness; keep free of DOM/chrome references
  // (plain values in, plain values out). Vehicle trim
  // (v2.1.201, header note 107 — Matthew, 2026-12-08): the
  // scraper captures the car's trim into vdp_features.trim
  // (the VDP's own name first, the vPIC decode as fallback,
  // conflicts left unset — never guessed); the claim-time
  // inventory fetch is select-*, so the payload rides the
  // job's car row with no new plumbing. These functions
  // decide what the listing carries:
  //   listingTrim401 — the trim suffix for a composed
  //     title: the captured trim with any leading tokens
  //     the model already ends with dropped ("Silverado
  //     1500" + "1500 RST" -> "RST"), and "" when the
  //     model already carries the whole trim or no trim
  //     was captured.
  //   listingTitleTrimSlot401 — the plain title's trim
  //     slot: a captured trim governs the slot (even when
  //     its suffix resolves to ""); no captured trim and
  //     the slot is exactly the pre-2.1.201 value (the
  //     raw stored car.trim), so an uncaptured car
  //     composes byte-identically to 2.1.200.
  //   richTitleTrimSlot401 — the rich header's slot: the
  //     same governing rule over richTrimDisplay, the
  //     repaired stored trim the header already prints.
  function trimKey401(s) {
    return String(s == null ? "" : s).toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
  }
  function listingTrim401(car) {
    const vf = (car && typeof car.vdp_features === "object" &&
      car.vdp_features) ? car.vdp_features : null;
    const raw = (vf && typeof vf.trim === "string")
      ? vf.trim.trim().replace(/\s+/g, " ") : "";
    if (!raw) return "";
    const model = String((car && car.model) || "").trim()
      .replace(/\s+/g, " ");
    if (!model) return raw;
    const mKeys = model.split(" ").map(trimKey401).filter(Boolean);
    const tToks = raw.split(" ");
    const tKeys = tToks.map(trimKey401);
    if (!mKeys.length || tKeys.some(k => !k)) return raw;
    const joined = " " + mKeys.join(" ") + " ";
    if (joined.includes(" " + tKeys.join(" ") + " ")) return "";
    let overlap = 0;
    const maxOv = Math.min(mKeys.length, tKeys.length - 1);
    for (let k = maxOv; k > 0; k--) {
      let same = true;
      for (let i = 0; i < k; i++) {
        if (mKeys[mKeys.length - k + i] !== tKeys[i]) {
          same = false;
          break;
        }
      }
      if (same) { overlap = k; break; }
    }
    return tToks.slice(overlap).join(" ");
  }
  function trimCaptured401(car) {
    const vf = (car && typeof car.vdp_features === "object" &&
      car.vdp_features) ? car.vdp_features : null;
    return !!(vf && typeof vf.trim === "string" && vf.trim.trim());
  }
  function listingTitleTrimSlot401(car) {
    return trimCaptured401(car)
      ? listingTrim401(car)
      : String((car && car.trim) || "");
  }
  function richTitleTrimSlot401(car) {
    return trimCaptured401(car)
      ? listingTrim401(car)
      : richTrimDisplay(car);
  }
  // [PURE-TRIM-401-END]

  function buildRichDescription(car, settings) {
    const vf = (car && typeof car.vdp_features === "object" &&
      car.vdp_features) ? car.vdp_features : null;
    if (!vf) return "";
    const s = settings || {};
    const highlights = (Array.isArray(vf.highlights)
      ? vf.highlights : [])
      .map(x => String(x == null ? "" : x).trim())
      .filter(x => x);
    const claims = (vf.claims && typeof vf.claims === "object")
      ? vf.claims : {};
    const packages = (Array.isArray(vf.packages) ? vf.packages : [])
      .map(richPackageName)
      .filter(x => x);
    const anyClaim = claims.one_owner === true ||
      claims.no_accidents === true;
    if (!highlights.length && !packages.length && !anyClaim) {
      return "";
    }
    // Mileage posture: the composer's rules exactly (stored
    // >= 300 wins; an exact stored 1,000 on a New car is the
    // new-car default; below 300 / absent = unproven → the
    // 1,000 working figure with the default disclosure).
    const stored = (car.mileage != null && car.mileage !== "")
      ? Number(car.mileage) : null;
    const isNew = /^new$/i.test(String(car.condition || "").trim());
    const lm = (stored !== null && stored >= 300)
      ? { miles: stored, defaulted: isNew && stored === 1000 }
      : { miles: 1000, defaulted: true };
    const title = (`${car.year || ""} ${car.make || ""} ` +
      `${car.model || "Vehicle"} ${richTitleTrimSlot401(car)}`)
      .trim().replace(/\s+/g, " ");
    const stockRaw = (car.stock_num != null &&
      String(car.stock_num).trim())
      ? car.stock_num : car.stock_number;
    const stock = stockRaw != null ? String(stockRaw).trim() : "";
    const priceStatus = String(car.price_status || "")
      .trim().toLowerCase();
    const priceNum = car.price != null ? Number(car.price) : 0;
    const hasPrice = priceStatus !== "call" &&
      priceStatus !== "none" && priceNum > 0;
    // 1) Header block: the 🔥 title, then the sourced
    // spec lines — color / interior (the "standard"
    // placeholder never prints, as before), miles, and
    // engine | transmission. A field the record does
    // not carry drops its line; the engine line is the
    // structured specs line, else the polished feed
    // string (an EV prints its sourced electric line
    // the same way — no specs, no line).
    const out = [`🔥 ${title} 🔥`];
    if (car.color &&
        String(car.color).trim().toLowerCase() !== "standard") {
      out.push(`🎨 Color: ${String(car.color).trim()}`);
    }
    if (car.interior_color &&
        String(car.interior_color).trim().toLowerCase() !== "standard") {
      out.push(`💺 Interior: ${String(car.interior_color).trim()}`);
    }
    out.push(`🛣️ Miles: ${lm.miles.toLocaleString()}`);
    const eng = richEngineSpecsLine(vf) ||
      richCleanFeedString(typeof vf.engine_detail === "string"
        ? vf.engine_detail.trim() : "");
    const trans = richCleanFeedString(
      typeof vf.transmission_detail === "string"
        ? vf.transmission_detail.trim() : "");
    if (eng && trans) {
      out.push(`⚙️ Engine: ${eng} | ⚙️ Transmission: ${trans}`);
    } else if (eng) {
      out.push(`⚙️ Engine: ${eng}`);
    } else if (trans) {
      out.push(`⚙️ Transmission: ${trans}`);
    }
    out.push("");
    // 2) One human sentence: real attributes only — the
    // body word comes from the car's own scraped
    // body_type, the rest is generic connective
    // phrasing that asserts nothing.
    const bt = String(car.body_type || "").trim().toLowerCase();
    const bodyWord = bt.includes("truck") ? "truck"
      : bt.includes("suv") ? "SUV"
      : bt.includes("van") ? "van"
      : bt.includes("coupe") ? "coupe"
      : bt.includes("convertible") ? "convertible"
      : bt.includes("hatchback") ? "hatchback"
      : bt.includes("sedan") ? "sedan" : "vehicle";
    out.push(`Looking for your next ${bodyWord}? This ${title} is on the lot and ready to go.`, "");
    if (lm.defaulted) {
      out.push(isNew
        ? "Brand new vehicle — the mileage shown is a listing default; actual miles may be less."
        : "Mileage shown is a listing default — exact miles were not published for this vehicle; ask us for the current odometer reading.", "");
    }
    // 3) The sourced feature set, exactly the set the
    // composer has always printed: factory packages by
    // NAME (capped at 8, as before), then the highlights
    // shortlist — deduped case-insensitively, polish
    // applied, capped at 8, as before. One highlight
    // may be consumed as the drivetrain fact (step 4).
    const feats = [];
    for (const p of packages.slice(0, 8)) feats.push(p);
    const seen = new Set();
    let feat = 0;
    let driveToken = "";
    for (const h of highlights) {
      const k = h.toLowerCase();
      if (seen.has(k) || feat >= 8) continue;
      seen.add(k); feat++;
      const clean = richCleanFeedString(h);
      if (!driveToken && richJtDriveToken(clean)) {
        driveToken = clean;
        continue;
      }
      feats.push(clean);
    }
    // 4) ✨ VEHICLE HIGHLIGHTS ✨: the sourced CARFAX
    // findings first (exact-phrase claim flags only —
    // never inferred), then the drivetrain fact, then
    // every feature that fit no section. The CARFAX
    // link never prints.
    const hl = [];
    if (claims.one_owner === true) hl.push("✅ 1-Owner");
    if (claims.no_accidents === true) {
      hl.push("✅ No accidents reported");
    }
    const drive = typeof vf.drivetrain === "string"
      ? vf.drivetrain.trim() : "";
    const driveLine = richJtDriveLine(drive, driveToken);
    if (driveLine) hl.push(driveLine);
    const sections = { comfort: [], techsafety: [], capability: [] };
    for (const f of feats) {
      const bk = richJtBucket(f);
      if (bk) sections[bk].push(`${richJtEmoji(f)} ${f}`);
      else hl.push(`✅ ${f}`);
    }
    if (hl.length) out.push("✨ VEHICLE HIGHLIGHTS ✨", ...hl, "");
    if (sections.comfort.length) {
      out.push("👑 COMFORT & CONVENIENCE 👑", ...sections.comfort, "");
    }
    if (sections.techsafety.length) {
      out.push("📶 TECH & SAFETY 📶", ...sections.techsafety, "");
    }
    if (sections.capability.length) {
      out.push("⚡ CAPABILITY ⚡", ...sections.capability, "");
    }
    // 5) 🤝 WHY BUY: the account's OWN configured
    // bullets (settings.whyBuyBullets — user_settings
    // .why_buy_bullets), headed by the account's
    // dealership name. Unconfigured (no bullets, or
    // no dealership name to head the block) → the
    // block is omitted entirely; nothing is invented
    // for an account that has not written its own.
    const dn = typeof s.dealershipName === "string"
      ? s.dealershipName.trim() : "";
    const bullets = (Array.isArray(s.whyBuyBullets)
      ? s.whyBuyBullets : [])
      .map(x => String(x == null ? "" : x).trim())
      .filter(x => x)
      .slice(0, 6);
    if (bullets.length && dn) {
      out.push(`🤝 WHY BUY FROM ${dn.toUpperCase()}?`);
      for (const b of bullets) out.push(`🔹 ${b}`);
      out.push("");
    }
    // 6) 📍 LOCATION & CONTACT: each line prints only
    // when its value is configured — the dealership +
    // tail-parsed city, the rep name, the rep phone —
    // and the 💥 close rides any contact block that
    // prints at all.
    const rn = typeof s.repName === "string" ? s.repName.trim() : "";
    const rp = typeof s.repPhone === "string" ? s.repPhone.trim() : "";
    const cs = richCityState(s.dealershipAddress);
    const contact = [];
    if (dn && cs) contact.push(`📍 ${dn}, ${cs}`);
    else if (dn) contact.push(`📍 ${dn}`);
    else if (cs) contact.push(`📍 ${cs}`);
    if (rn) contact.push(`👤 Sales Representative: ${rn}`);
    if (rp) contact.push(`📞 Call or Text Me Directly: ${rp}`);
    if (contact.length) {
      out.push("📍 LOCATION & CONTACT", ...contact,
        "💥 Message, call, or text me today to schedule your test drive before this one sells!", "");
    }
    // 7) Stock # — mandatory, unchanged: the helper's
    // delete / price / verify locator reads it from
    // the listing text (still setting-gated, as
    // before) — then the VIN.
    if (s.includeStock === true && stock) {
      out.push(`Stock #${stock}`);
    }
    if (car.vin) out.push(`VIN: ${car.vin}`);
    const desc = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    // PRICE GUARD (unchanged): every $ in the text must
    // be the advertised price itself; anything else
    // refuses the rich text and the composer falls back
    // to the plain template.
    const dollarCount = (desc.match(/\$/g) || []).length;
    const priceCount = hasPrice
      ? desc.split(`$${priceNum.toLocaleString()}`).length - 1
      : 0;
    if (dollarCount !== priceCount) return "";
    return desc;
  }
  // [PURE-RICHDESC-END]

  // [PURE-CONTACT-BEGIN] — extracted and unit-exercised by
  // the test harness; keep free of DOM/chrome references.
  // The rep contact line (v2.1.90, header note 45): the ONE
  // formatter behind all three description mirrors (the
  // listing buildDescription, the worker's
  // buildShareTextForCar, the app's buildShareDetailsText)
  // and the reel end card's text. BOTH values required —
  // either blank (or not a string at all) and the answer is
  // the empty string, which every composer appends as
  // nothing: the description stays byte-identical to before
  // the feature existed.
  function repContactLine(name, phone) {
    const n = typeof name === "string" ? name.trim() : "";
    const p = typeof phone === "string" ? phone.trim() : "";
    if (!n || !p) return "";
    return `Call or text ${n} · ${p}`;
  }
  // [PURE-CONTACT-END]

  // [PURE-DESC-PRICE-402-BEGIN] — extracted and unit-exercised by
  // the test harness; keep free of DOM/chrome references.
  // DESCRIPTION PRICE SYNC (v2.1.202, header note 108 —
  // Matthew, 2026-12-10): a listing's description must
  // never carry a different price than its price field.
  // The proven split (2016 Highlander OX26551B, posted
  // 2026-11-30 at $18,475, the dealer's price later
  // $20,574): the post itself was consistent —
  // buildDescription and the price field both read the
  // one claim-time car object — but a later update_price
  // job edited ONLY the listing's price field, so the
  // description's "Price:" line stayed at the post-time
  // price forever. Two enforcements, one pure core:
  //   descPriceLineInfo402 — locate the description's
  //     own "Price: $X" line (the facts-block line both
  //     description templates emit at line start) and
  //     report its amount; no line, no report.
  //   descPriceLineSync402 — the same text with that
  //     line rewritten to the given price. Byte-identical
  //     output when the line is absent, already carries
  //     the price, or the price is not a positive number
  //     (the dealer's call/none states carry no Price
  //     line and gain none).
  // buildDescription runs every text it returns through
  // the sync, so the pasted description's price IS the
  // price field's price (both read the job's car.price);
  // the price editor runs the same pair against the
  // live listing's description before it saves.
  function descPriceLineInfo402(text) {
    const t = String(text == null ? "" : text);
    const m = t.match(/^Price:[ \t]*\$([0-9][0-9,]*(?:\.[0-9]{2})?)[ \t]*$/m);
    if (!m) return { found: false, amount: null };
    const n = Number(m[1].replace(/,/g, ""));
    return { found: true, amount: isFinite(n) ? n : null };
  }
  function descPriceLineSync402(text, price) {
    const t = String(text == null ? "" : text);
    const n = price != null ? Number(price) : NaN;
    if (!isFinite(n) || n <= 0) return t;
    const info = descPriceLineInfo402(t);
    if (!info.found || info.amount === n) return t;
    return t.replace(/^Price:[ \t]*\$[0-9][0-9,]*(?:\.[0-9]{2})?[ \t]*$/m,
      "Price: $" + n.toLocaleString());
  }
  // [PURE-DESC-PRICE-402-END]

  function buildDescription() {
    // Rich descriptions (v2.1.98, header note 51): ON +
    // a usable scraped payload and the rich composer
    // builds the text; OFF (or no payload) and the plain
    // template below runs BYTE-IDENTICAL to before this
    // feature existed.
    if (richDesc) {
      const rich = buildRichDescription(car, {
        includeStock,
        dealershipName,
        dealershipAddress,
        repName,
        repPhone,
        whyBuyBullets
      });
      if (rich) return descPriceLineSync402(rich, car.price);
    }
    const title = `${car.year || ""} ${car.make || ""} ${car.model || "Vehicle"} ${listingTitleTrimSlot401(car)}`.trim();
    const lm = listingMileage();
    // Stock number (v2.1.43, Matthew's request): with the user's
    // include_stock preference on, the description names the stock
    // number directly under the VIN — the pair a buyer reads off the
    // lot tag. Fail-open both ways: preference off, or no stock
    // number on the car, and the line simply isn't there — the
    // description stays byte-identical to before this change.
    // v2.1.44: the value may arrive as stock_num (queue-row stamp,
    // or the worker's inventory fallback — see background note 21)
    // or as the inventory row's own stock_number; first usable
    // value wins.
    const stockRaw = (car.stock_num != null && String(car.stock_num).trim())
      ? car.stock_num : car.stock_number;
    const stock = stockRaw != null ? String(stockRaw).trim() : "";
    // CARFAX report link (v2.1.61 — header note 34): the car's own
    // published CARFAX report, captured by the scraper from the
    // VDP's "Show Me the CARFAX" badge into the inventory row's
    // carfax_url. It joins the facts block directly under the stock
    // line, above the closing. Fail-open both ways: no stored link
    // (or a blank one) and the line simply isn't there — the
    // description stays byte-identical to 2.1.60.
    const carfax = car.carfax_url != null ? String(car.carfax_url).trim() : "";
    let desc = (
      `${title}\n` +
      `Price: $${(car.price || 0).toLocaleString()}\n` +
      (lm.miles != null ? `Mileage: ${lm.miles.toLocaleString()} miles\n` : "") +
      (car.color && normText(car.color) !== "standard" ? `Exterior: ${car.color}\n` : "") +
      (car.transmission ? `Transmission: ${car.transmission}\n` : "") +
      (car.vin ? `VIN: ${car.vin}\n` : "") +
      (includeStock && stock ? `Stock #: ${stock}\n` : "") +
      (carfax ? `CARFAX report: ${carfax}\n` : "") +
      (lm.defaulted
        ? (lm.isNew
          ? `\nBrand new vehicle — the mileage shown is a listing default; actual miles may be less.`
          : `\nMileage shown is a listing default — exact miles were not published for this vehicle; ask us for the current odometer reading.`)
        : "") +
      `\nInspected and frontline ready. Message to set up a test drive!`
    );
    // Dealership closing block (v2.1.42, Matthew's request): the
    // listing's About text ends with the dealership's name and
    // address on their own lines, so a buyer reading the post knows
    // whose car it is and where it sits. Fail-open: append whichever
    // of name/address the user has saved; when both are empty the
    // description is exactly what it was before this change.
    const dealerLines = [dealershipName, dealershipAddress].filter(s => s);
    if (dealerLines.length) {
      desc += `\n\n${dealerLines.join("\n")}`;
    }
    // Rep contact line (v2.1.90, header note 45): the closing
    // line of the listing, after the dealership block — the
    // same line the worker's share text and the app's share
    // text append, through the same formatter. Both values
    // blank on the job and nothing is appended.
    const contactLine = repContactLine(repName, repPhone);
    if (contactLine) desc += `\n\n${contactLine}`;
    return descPriceLineSync402(desc, car.price);
  }

  function findDescriptionField() {
    // No real controls on the step = no editor exists (v2.1.5).
    if (!stepHasRealControls()) return null;
    // Form region only (v2.1.4): the preview pane repeats the whole
    // description as prose — it is not an editor and must never be
    // "filled" or read back as one.
    const textareas = Array.from(document.querySelectorAll("textarea"))
      .filter(isFormCandidate);
    const byLabel = textareas.find(t => fieldLabel(t).includes("description"));
    if (byLabel) return byLabel;
    const editables = Array.from(document.querySelectorAll('[contenteditable="true"]'))
      .filter(isFormCandidate);
    const ed = editables.find(t => fieldLabel(t).includes("description") || nearbyText(t).includes("description"));
    if (ed) return ed;
    return textareas[0] || null;
  }

  function descriptionExpectedSnippet() {
    const title = `${car.year || ""} ${car.make || ""} ${car.model || "Vehicle"}`.trim();
    return title;
  }

  async function fillDescription() {
    const field = findDescriptionField();
    if (!field) return;
    const want = buildDescription();
    if (normText(extractValue(field)).includes(normText(descriptionExpectedSnippet()))) return;
    if (field.tagName === "TEXTAREA" || field.tagName === "INPUT") {
      nativeSetValue(field, want);
    } else {
      field.focus();
      field.textContent = want;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await humanPause();
  }

  // ---- step field filling ------------------------------------------------
  // Everything here is presence-guarded: Facebook serves layout variants
  // and steps, so each filler only acts when its field is on this step.
  async function fillCurrentStepFields(isFirstStep) {
    // Swat any informational modal Facebook hung over the form (the
    // VIN help modal, v2.1.6 header note 17) BEFORE touching fields —
    // it overlays the form and eats clicks. This runs ahead of the
    // real-controls gate: an overlay matters even on a step with
    // nothing to fill.
    await dismissInfoModals();
    // A step with no real form control has nothing to fill (v2.1.5,
    // header note 16) — the audience step is the case that matters:
    // prose, checkboxes and the preview card, but no fields. Skip
    // the whole pass; the step walker still finds Publish/Next.
    if (!stepHasRealControls()) return;
    // VIN FIRST on step 1, before anything it can corrupt: Facebook's
    // VIN decoder auto-populates (badly, observed live), so give it time
    // to fire and settle, THEN overwrite with payload truth below.
    if (isFirstStep && car.vin && fieldPresent(["vin"])) {
      const vinField = findAnyField(["vin"]);
      // Fill the INPUT element itself, never the labelled wrapper
      // around it: in this variant the wrapper carries the ⓘ help
      // icon, and poking the container is what summons Facebook's
      // "Finding your vehicle's VIN" modal (v2.1.6).
      const vinInput = !vinField ? null
        : (vinField.tagName === "INPUT" || vinField.tagName === "TEXTAREA")
          ? vinField
          : (typeof vinField.querySelector === "function"
              ? vinField.querySelector("input, textarea") : null);
      if (vinInput && !valueMatches(extractValue(vinInput), car.vin, "text")) {
        nativeSetValue(vinInput, String(car.vin));
        say("VIN entered — waiting for Facebook's auto-fill to settle, then setting the real details…");
        await sleep(3000); // decoder settles inside this window
        traceReelCount("vin-settle");
      }
      // The modal typically appears as the decoder engages — clear
      // it before the cascade below starts clicking (v2.1.6).
      await dismissInfoModals();
    }

    // Vehicle type (step 1): Car/Truck for cars/SUVs/pickups.
    if (fieldPresent(["vehicle type"])) {
      await fillSelectOrListbox(["vehicle type"], vehicleTypeCandidates(car));
      await humanPause();
    }

    // Year → Make → Model cascade (payload values overwrite anything
    // the VIN decoder guessed).
    if (fieldPresent(["year"]) || fieldPresent(["make"]) || fieldPresent(["model"])) {
      say("Filling in vehicle details…");
      await fillYearMakeModel();
      await humanPause();
    }

    const priceField = findField(["price"]);
    if (priceField && car.price) { nativeSetValue(priceField, String(car.price)); await humanPause(); }

    const mileageField = findField(["mileage", "odometer"]);
    const lmFill = listingMileage();
    if (mileageField && lmFill.miles != null) { nativeSetValue(mileageField, String(lmFill.miles)); await humanPause(); }

    // Step-2 fields — best-effort, never job-fatal (see verify set).
    const bodyCands = bodyStyleCandidates(car);
    if (bodyCands.length && fieldPresent(["body style", "body type"])) {
      await fillSelectOrListbox(["body style", "body type"], bodyCands);
      await humanPause();
    }
    // Colors (v2.1.3): dealer names are normalized against the
    // options Facebook actually offers, the pick is read back, and
    // the outcome is recorded as a step note. Best-effort still —
    // a color miss never fails the job. "Standard" in the data
    // means "we don't know" — never try to post it as a color.
    // v2.1.26: fill whenever the FIELD is present, even when the car
    // has no color recorded (or only "Standard" = unknown). The
    // v2.1.19 last-resort default inside fillColorDropdown exists for
    // exactly that case, but these callers used to skip the call
    // entirely when the data was missing — leaving a required color
    // unset, Facebook's Next disabled, and the job dead at "could
    // not reach the Publish button" (2026-10-25 HR-V, interior null).
    if (fieldPresent(["exterior color", "exterior"])) {
      await fillColorDropdown("ExteriorColor", ["exterior color", "exterior"], car.color);
      await humanPause();
    }
    if (fieldPresent(["interior color", "interior"])) {
      await fillColorDropdown("InteriorColor", ["interior color", "interior"], car.interior_color);
      await humanPause();
    }

    const conditionMap = {
      "New": ["New"],
      "Certified Pre-Owned": ["Certified pre-owned", "Certified", "Used - Excellent", "Excellent"],
      "Certified": ["Certified pre-owned", "Certified", "Used - Excellent", "Excellent"],
      "Used": ["Used - Good", "Used", "Good"]
    };
    if (fieldPresent(["condition"])) {
      await fillSelectOrListbox(["condition"], conditionMap[car.condition] || ["Used - Good", "Used"]);
      await humanPause();
    }
    if (car.fuel_type && fieldPresent(["fuel"])) {
      await fillSelectOrListbox(["fuel"], [car.fuel_type]);
      await humanPause();
    }
    if (car.transmission && fieldPresent(["transmission"])) {
      await fillSelectOrListbox(["transmission"], [car.transmission]);
      await humanPause();
    }
    if (car.body_type && car.body_type !== "Other" &&
        !fieldPresent(["body style"]) && fieldPresent(["style"])) {
      await fillSelectOrListbox(["style"], bodyStyleCandidates(car));
      await humanPause();
    }

    // Clean title: only when the user's preference or the payload says
    // the title is clean; when in doubt, leave it unchecked. Optional —
    // never part of the required verification set. The click is now
    // verified and the outcome recorded (v2.1.3).
    if (cleanTitleWanted(job, car)) {
      await fillCleanTitle();
    }

    // Description: present on step 1 AND again (empty) on step 2 — fill
    // whichever instance this step shows; verification re-checks it at
    // the final step.
    if (findDescriptionField()) {
      await fillDescription();
    }
  }

  // ---- required-field verification ---------------------------------------
  // Required set (verify-or-report): Photos ≥1, Year, Make, Model,
  // Price, Description. Everything else is best-effort.
  function requiredSpecForStep() {
    // EMPTY BY CONSTRUCTION on a step with no real form control
    // (v2.1.5, header note 16): the audience step can never demand
    // Year/Price from its preview card again. Fields verified on
    // earlier steps stay verified via the flow's verifiedEver set.
    if (!stepHasRealControls()) return [];
    const spec = [];
    // The four stubborn fields (Year/Make/Model/Price) refill via the
    // escalation ladder; their `refill` only reports success when a
    // read-back matches, and verifyFieldsWithRefill re-checks anyway.
    if (fieldPresent(["year"]) && car.year) {
      const f = {
        name: "Year", kind: "year", expected: car.year, keywords: ["year"],
        read: () => readField(["year"]),
        rung1: async () => {
          await fillSelectOrListbox(["year"], [String(car.year)]) ||
            await fillCombobox(["year"], car.year);
          await sleep(600);
        }
      };
      f.refill = () => escalatedRefill(f);
      spec.push(f);
    }
    if (fieldPresent(["make"]) && car.make) {
      const f = {
        name: "Make", kind: "text", expected: car.make, keywords: ["make"],
        read: () => readField(["make"]),
        rung1: async () => {
          await waitForEnabled(["make"]);
          await fillSelectOrListbox(["make"], [car.make]) ||
            await fillCombobox(["make"], car.make);
          await sleep(600);
        }
      };
      f.refill = () => escalatedRefill(f);
      spec.push(f);
    }
    if (fieldPresent(["model"]) && car.model) {
      const f = {
        name: "Model", kind: "text", expected: car.model, keywords: ["model"],
        read: () => readField(["model"]),
        rung1: async () => {
          await waitForEnabled(["model"]);
          await fillSelectOrListbox(["model"], [car.model]) ||
            await fillCombobox(["model"], car.model);
          await sleep(600);
        }
      };
      f.refill = () => escalatedRefill(f);
      spec.push(f);
    }
    if (fieldPresent(["price"]) && car.price) {
      const f = {
        name: "Price", kind: "price", expected: car.price, keywords: ["price"],
        read: () => readField(["price"]),
        rung1: async () => {
          const pf = findField(["price"]);
          if (pf) nativeSetValue(pf, String(car.price));
          await sleep(400);
        }
      };
      f.refill = () => escalatedRefill(f);
      spec.push(f);
    }
    if (findDescriptionField()) {
      spec.push({
        name: "Description", kind: "contains", expected: descriptionExpectedSnippet(),
        read: () => extractValue(findDescriptionField()),
        refill: async () => {
          const f = findDescriptionField();
          if (f) {
            if (f.tagName === "TEXTAREA" || f.tagName === "INPUT") nativeSetValue(f, buildDescription());
            else { f.focus(); f.textContent = buildDescription(); f.dispatchEvent(new Event("input", { bubbles: true })); }
          }
          await sleep(400);
        }
      });
    }
    return spec;
  }

  // For the never-empty diagnostics (v3.2): the location keywords and
  // the payload value per required-field name, so a field that failed
  // WITHOUT ever entering a spec can still get a synthesized record.
  const REQUIRED_FIELD_KEYWORDS = {
    Year: ["year"], Make: ["make"], Model: ["model"], Price: ["price"]
  };
  function expectedForFieldName(name) {
    switch (name) {
      case "Year": return car.year;
      case "Make": return car.make;
      case "Model": return car.model;
      case "Price": return car.price;
      case "Description": return descriptionExpectedSnippet();
      default: return null;
    }
  }
  function locateRequiredField(name) {
    if (name === "Description") return findDescriptionField();
    const kw = REQUIRED_FIELD_KEYWORDS[name];
    return kw ? findAnyField(kw) : null;
  }

  // ---- delete flow (v2.1.4, header note 14) ------------------------------
  // Runs only on the selling page, only for job.action === "delete".
  // The listing card is the SMALLEST visible element whose text
  // strictly matches title + price (listingTextMatches): ancestors
  // aggregate many listings (their price sets would false-match), and
  // a title-only or price-only fragment proves nothing.
  function listingCardsIn(rootEl, matcher) {
    const matches = matcher || listingTextMatches;
    const scope = rootEl
      ? [rootEl].concat(Array.from(
          rootEl.querySelectorAll ? rootEl.querySelectorAll("div, article, li, section") : []))
      : Array.from(document.querySelectorAll("div, article, li, section"));
    const hits = scope.filter(el => {
      if (!isVisibleEl(el)) return false;
      // NEVER our own banner (v2.1.9, header note 19b): its text
      // names the car being looked for, so it satisfies the
      // title-only matcher on ANY page — on an empty selling page
      // it was the ONLY "title card" and vetoed goal-achieved.
      if (el === banner) return false;
      try { if (el.id === "autolaunch-status-banner") return false; } catch (e) {}
      const text = el.textContent || "";
      if (!text || text.length > 1500) return false;
      return matches(text, car);
    });
    // Minimal elements only: a hit that contains another hit is a
    // wrapper (list, column), not the card.
    return hits.filter(el => !hits.some(o =>
      o !== el && typeof el.contains === "function" && el.contains(o)));
  }
  function findListingCards() {
    return listingCardsIn(null);
  }
  // Title-only cards (v2.1.7): same minimal-card discipline, but
  // the matcher ignores price — a hit proves this car is listed at
  // SOME price, which is what separates "already gone" from "live
  // at a different price" in the delete flow's zero-match branch.
  function findListingCardsByTitle() {
    return listingCardsIn(null, listingTitleMatches);
  }
  // Did the Selling page actually render? Goal-achieved delete
  // semantics (note 18) may only conclude "gone" from a page that
  // demonstrably loaded. v2.1.9 (header note 19b): the check is
  // now an explicit SIGNAL SET, so the zero-match branch can log
  // exactly which evidence fired. The routing guard already
  // confines this script to /marketplace/you/selling|dashboard,
  // so page context is given; what must be proven POSITIVELY is
  // selling chrome — sidebar/heading labels or the listings
  // search box (a POPULATED page) — or the zero-listings empty
  // state (an EMPTY page: "When you start selling, your listings
  // will appear here." + Create new listing, with NO listings
  // container at all). The pre-2.1.9 signals ("your listings",
  // "when you start selling", listings search) are all kept. A
  // bare still-loading page carries NONE of these and proves
  // nothing — conservatism preserved.
  function sellingChromeSignals() {
    const text = (document.body.innerText || "")
      .toLowerCase().replace(/[’‘]/g, "'");
    const inputs = Array.from(document.querySelectorAll("input"));
    return {
      yourListings: text.includes("your listings"),
      sellerDashboard: text.includes("seller dashboard"),
      yourPayouts: text.includes("your payouts"),
      createNewListing: text.includes("create new listing"),
      listingsSearch: inputs.some(i =>
        String((typeof i.getAttribute === "function" && i.getAttribute("placeholder")) || "")
          .toLowerCase().includes("listings")),
      emptyStartSelling: text.includes("when you start selling"),
      emptyWillAppear: text.includes("your listings will appear here"),
      emptyDontHave: text.includes("you don't have any listings"),
      emptyNoListingsYet: text.includes("no listings yet")
    };
  }
  function sellingRenderedFromSignals(signals) {
    return Object.keys(signals).some(k => signals[k]);
  }
  function sellingPageRendered() {
    return sellingRenderedFromSignals(sellingChromeSignals());
  }
  // One "Mark as sold" (or "Mark as available") button per listing
  // card — a cheap census of how many cards the page has actually
  // rendered, used to tell a settled list from a still-loading one.
  function countSellingCards() {
    const btns = Array.from(document.querySelectorAll('[role="button"], button'));
    return btns.filter(b => isVisibleEl(b) &&
      /^\s*mark as (sold|available)\b/i.test(b.textContent || "")).length;
  }
  // [SETTLE-VISIBILITY-BEGIN] — extracted and unit-exercised
  // by the settle harness; keep free of chrome references
  // (document is read, nothing else).
  // The latest settle's visibility samples (v2.1.76, header
  // note 36): Facebook paginates the Selling list only on a
  // page the browser is rendering, so a settle served by a
  // hidden tab can end on the boot chunk with the target
  // card never rendered. sawHidden is sticky across one
  // settle's samples; settleSellingList resets both fields
  // (by mutation, never reassignment) at the start of
  // every run.
  let settleVisibility = { state: null, sawHidden: false };
  function sampleSettleVisibility() {
    let v = null;
    try { v = document.visibilityState || null; } catch (e) {}
    if (v) settleVisibility.state = v;
    if (v === "hidden") settleVisibility.sawHidden = true;
  }
  // The honest name for a scan that found nothing: if the
  // settle that served it sampled a hidden tab, the list
  // may simply never have grown.
  function settleNotFoundReason() {
    return settleVisibility.sawHidden ? "list_never_grew" : "listing_not_found";
  }
  // [SETTLE-VISIBILITY-END]
  // [ENV-DEFER-339-BEGIN] — environment starvation
  // evidence (v2.1.139, header note 89). The desk runs
  // of 2026-11-16 evening proved the shape: with the PC
  // asleep/locked in bursts, this tab is hidden/frozen —
  // Facebook renders only the Selling list's boot chunk
  // (~5 cards, however long the settle chases the
  // bottom) and its file uploader never starts (the
  // network witness recorded zero upload POSTs across
  // full attach deliveries that had downloaded fine).
  // Verdicts drawn from such a page prove nothing about
  // any listing, so the flows record ONE extra step
  // note — field "env_starvation" — at the failure
  // sites where a starvation signature is measurable,
  // and the worker's defer settle (background.js, note
  // 89) turns a failure carrying that note into a
  // no-budget-burned defer instead of a terminal FAIL.
  // The note is recorded ONLY on the signatures below:
  // an identity mismatch, an ambiguous scan, an editor
  // that never appears on a rendered page, or a save
  // Facebook drops after a real upload can never
  // produce one.
  // [PURE-ENV-DEFER-339-BEGIN] — extracted and
  // unit-exercised by the test harness; keep free of
  // DOM/chrome references (values in, values out).
  const ENV_STARVE_CENSUS_CEILING_339 = 5;
  // The scan signature: the settle that served the
  // scan sampled a hidden tab (note 36's sticky
  // sawHidden, or the last sample itself), the card
  // census never grew past the boot chunk, and the
  // strict matcher found nothing. Any one of the three
  // failing acquits the environment: a visible tab, a
  // census that grew (the list really rendered — a
  // zero there is an honest not-found), or a scan that
  // matched (the page could work after all).
  function decideScanStarvation339(f) {
    const o = f || {};
    const hidden = o.sawHidden === true || o.vis === "hidden";
    if (!hidden) return { starved: false, why: "tab_visible" };
    if (typeof o.census !== "number" || !isFinite(o.census)) {
      return { starved: false, why: "census_unknown" };
    }
    if (o.census > ENV_STARVE_CENSUS_CEILING_339) {
      return { starved: false, why: "census_grew" };
    }
    if (o.strict !== 0) return { starved: false, why: "scan_matched" };
    return { starved: true, why: "hidden_stalled_census" };
  }
  // The attach signature: a real delivery was attempted
  // (the reel downloaded, at least one attempt ran its
  // delivery) and the network witness recorded ZERO
  // upload POSTs — Facebook's uploader never started.
  // An upload that flowed and failed is a genuine
  // failure (uploads_flowed); no witness at all proves
  // nothing either way (no_witness).
  function decideAttachStarvation339(f) {
    const o = f || {};
    if (o.downloaded !== true) {
      return { starved: false, why: "no_delivery" };
    }
    if (!(typeof o.attempts === "number" && o.attempts >= 1)) {
      return { starved: false, why: "no_attempt" };
    }
    if (typeof o.uploadPosts !== "number" || !isFinite(o.uploadPosts)) {
      return { starved: false, why: "no_witness" };
    }
    if (o.uploadPosts !== 0) {
      return { starved: false, why: "uploads_flowed" };
    }
    return { starved: true, why: "net_silent" };
  }
  // The witness's upload count, read back from the
  // diagnostics this incarnation already recorded (the
  // note-77 summary rides the attach_net_witness step
  // note into jobDiags before any editor exit can
  // fail). Null when no witness note exists.
  function netWitnessUploadPosts339(diags) {
    const list = Array.isArray(diags) ? diags : [];
    let found = null;
    for (const d of list) {
      if (d && d.field === "attach_net_witness") {
        const text = String(d.note || "") + " " + String(d.detail || "");
        const m = text.match(/upload_posts:(\d+)/);
        if (m) found = Number(m[1]);
      }
    }
    return found;
  }
  // [PURE-ENV-DEFER-339-END]
  // The scan hook: evaluate the signature at a
  // zero-match scan failure and, when it holds, record
  // the starvation note the worker's defer settle
  // reads. Returns the verdict for the caller's own
  // logging; the failure itself proceeds exactly as
  // before either way.
  function envStarveScanNote339(facts) {
    const v = decideScanStarvation339(facts || {});
    if (v.starved) {
      const f = facts || {};
      recordStepNote("env_starvation", "env_starved:scan",
        "vis:" + ((f.sawHidden || f.vis === "hidden")
          ? "hidden" : String(f.vis || "unknown")) +
        " census:" + String(f.census) +
        " strict:" + String(f.strict) +
        (typeof f.title === "number" ? " title:" + String(f.title) : ""));
    }
    return v;
  }
  // The attach hook: same shape for an editor attach
  // that ended unverified — the witness count is read
  // from this incarnation's own recorded diagnostics.
  function envStarveAttachNote339(outcome) {
    const o = outcome || {};
    const v = decideAttachStarvation339({
      uploadPosts: netWitnessUploadPosts339(jobDiags),
      downloaded: o.downloaded === true,
      attempts: typeof o.attempts === "number" ? o.attempts : 0
    });
    if (v.starved) {
      recordStepNote("env_starvation", "env_starved:attach_net",
        "upload_posts:0 attempts:" + String(o.attempts || 0) +
        " blob_bytes:" + String(o.blobSize || 0));
    }
    return v;
  }
  // [ENV-DEFER-339-END]
  // [MENU-DEFER-388-BEGIN] — the delete menu signature
  // (v2.1.188): Facebook's popover menu items do not
  // render in a hidden tab — the 2026-12-04 overnight
  // batch clicked a Wrangler's menu button three ways,
  // aria-expanded flipped, and no menu ever appeared
  // (menu_never_opened, vis:hidden in every scan that
  // night). A menu step that fails while the page
  // witness reads hidden proves nothing about the
  // listing, so the failure carries the env_starvation
  // note and the worker's defer settle (background.js)
  // returns the row to pending with NO budget burned;
  // the delete runs for real when the tab reads
  // visible and the claim cycle picks the row up.
  // [PURE-MENU-DEFER-388-BEGIN] — extracted and
  // unit-exercised by the test harness; keep free of
  // DOM/chrome references (values in, values out).
  function decideMenuStarvation388(f) {
    const o = f || {};
    const hidden = o.sawHidden === true || o.vis === "hidden";
    if (!hidden) return { starved: false, why: "tab_visible" };
    return { starved: true, why: "hidden_at_menu" };
  }
  // [PURE-MENU-DEFER-388-END]
  // The menu hook: evaluate the signature at a
  // menu-step failure and, when it holds, record the
  // starvation note the worker's defer settle reads.
  // The witness is the page's own: a fresh
  // visibilityState read, with the settle's sticky
  // sawHidden beside it — the decideScanStarvation339
  // hidden definition. The failure itself proceeds
  // exactly as before either way.
  function envStarveMenuNote388(stage) {
    let vis = null;
    try { vis = document.visibilityState || null; } catch (e) {}
    const v = decideMenuStarvation388({
      vis, sawHidden: settleVisibility.sawHidden });
    if (v.starved) {
      recordStepNote("env_starvation", "env_starved:menu",
        "vis:hidden stage:" + String(stage || "menu"));
    }
    return v;
  }
  // [MENU-DEFER-388-END]
  // Scroll the selling list end to end (bounded) so lazy cards
  // enter the DOM, repeating until the card census is stable across
  // a round. The delete flow's scans are only trustworthy on a
  // settled list (v2.1.13 delete-verification hardening: on
  // 2026-10-23 a delete declared a live, under-review listing
  // "already gone" from one early scan of a still-loading page).
  async function settleSellingList() {
    // Visibility sampling (v2.1.76, header note 36): reset
    // per settle, sampled again on the way out — a scan
    // that finds nothing after this settle reads the
    // samples to name its failure honestly.
    settleVisibility.state = null;
    settleVisibility.sawHidden = false;
    sampleSettleVisibility();
    // Trimmed in v2.1.15: on a long list the original 5 rounds x 16
    // steps scrolled so much the user noticed and worried. Three
    // rounds with an early exit on a stable census settles every
    // list seen so far; the fresh-load proof (note: runDeleteProof)
    // is the real correctness backstop now, not scroll volume.
    let last = -1;
    for (let round = 0; round < 3; round++) {
      const h = Math.max(
        document.body ? document.body.scrollHeight : 0,
        document.documentElement ? document.documentElement.scrollHeight : 0);
      const steps = Math.max(2, Math.min(10, Math.ceil(h / 1100) + 1));
      for (let s = 0; s < steps; s++) {
        try { window.scrollTo(0, Math.floor((h * s) / Math.max(1, steps - 1))); } catch (e) {}
        await sleep(180);
      }
      try { window.scrollTo(0, 0); } catch (e) {}
      await sleep(1100);
      const c = countSellingCards();
      if (c === last) break;
      last = c;
    }
    // v2.1.75 bottom-chase: the rounds above can settle on the
    // first lazy batch alone — live failure 2026-11-03: five
    // price updates died on a 5-card census of a 72-listing
    // page because the target cards were never rendered.
    // Dwell at the true bottom until the census stops growing
    // across two consecutive dwells, so the whole list is in
    // the DOM before any scan runs. Bounded at 12 dwells.
    let chaseLast = countSellingCards();
    let chaseStable = 0;
    for (let i = 0; i < 12 && chaseStable < 2; i++) {
      try {
        window.scrollTo(0, Math.max(
          document.body ? document.body.scrollHeight : 0,
          document.documentElement ? document.documentElement.scrollHeight : 0));
      } catch (e) {}
      await sleep(1300);
      const c = countSellingCards();
      if (c > chaseLast) { chaseLast = c; chaseStable = 0; }
      else chaseStable++;
    }
    try { window.scrollTo(0, 0); } catch (e) {}
    await sleep(600);
    sampleSettleVisibility();
  }
  // [SETTLE-354-BEGIN] — the patient settle (v2.1.154,
  // header note 94): settleSellingList's rounds could
  // settle on a single flat census reading — one quiet
  // sample ended the chase while the virtualized list
  // still had cards to render, and the scan that
  // followed read "not found" off a half-grown list
  // (the list_never_grew deferrals of 2026-11-18). This
  // settle keeps scrolling while the census grows and
  // concludes only under the pure reducer
  // (sellingSettleStep354): a rendered page whose
  // census holds across 3 consecutive unchanged checks,
  // a zero census only on a proven-empty page. The
  // outcome rides sellingSettle354 for the scans that
  // conclude from it; an unsettled outcome forbids any
  // "not found" conclusion — the caller fails honestly
  // instead (list_never_grew on a hidden tab, the
  // env-defer path exactly as before).
  // settleSellingList itself is untouched: the attach
  // listing phase keeps it.
  let sellingSettle354 = { settled: false, ran: false, census: 0, checks: 0, reason: "" };
  async function settleSellingListPatient354() {
    settleVisibility.state = null;
    settleVisibility.sawHidden = false;
    sampleSettleVisibility();
    let state = null;
    let census = 0;
    for (let i = 0; i < 100; i++) {
      const signals = sellingChromeSignals();
      census = countSellingCards();
      state = sellingSettleStep354(state, {
        rendered: sellingRenderedFromSignals(signals),
        emptyProven: signals.emptyStartSelling || signals.emptyWillAppear ||
          signals.emptyDontHave || signals.emptyNoListingsYet,
        census
      });
      if (state.settled) break;
      try {
        const H = Math.max(
          document.body ? document.body.scrollHeight : 0,
          document.documentElement ? document.documentElement.scrollHeight : 0);
        const steps = Math.max(2, Math.min(10, Math.ceil(H / 1100) + 1));
        window.scrollTo(0, Math.floor((H * (i % steps)) / Math.max(1, steps - 1)));
      } catch (e) {}
      await sleep(450);
      try {
        window.scrollTo(0, Math.max(
          document.body ? document.body.scrollHeight : 0,
          document.documentElement ? document.documentElement.scrollHeight : 0));
      } catch (e) {}
      await sleep(1000);
    }
    try { window.scrollTo(0, 0); } catch (e) {}
    await sleep(600);
    sampleSettleVisibility();
    sellingSettle354 = {
      settled: !!(state && state.settled),
      ran: true,
      census,
      checks: state ? state.checks : 0,
      reason: state ? state.reason : "no-checks"
    };
    return sellingSettle354;
  }
  // [SETTLE-354-END]
  // [SEARCH-ASSIST-BEGIN] — extracted and unit-exercised by
  // the search-assist harness; the block leans only on the
  // page primitives the Selling flows already share
  // (document, sleep, the strict matchers, the typing rungs,
  // the CDP rungs, the visibility sampler of note 36).
  // v2.1.79 (header note 40) adds the page prep, the input
  // wait, and the assist/card breadcrumbs inside this same
  // block — no new primitives.
  // Search-assist (v2.1.78, header note 38): a scan that must
  // FIND one card no longer needs the whole list rendered.
  // The Selling page's own search box, given the car's stock
  // number (then its year/make/model), makes Facebook render
  // the matching cards into the DOM — and DOM reads work on
  // a page the browser is not painting, which is the whole
  // point: the job tab stays a plain background tab.
  // scanSearchPath records which attempt produced the most
  // recent scan's world ("stock" | "title" | "none") and
  // rides the scan step notes beside the vis: sample.
  let scanSearchPath = "none";
  // Breadcrumbs (v2.1.79, header note 40): scanAssistStage
  // records the FURTHEST the most recent assist got —
  // "noinput" (the box never appeared inside the wait
  // budget), "found-notyped" (box found, no query ever
  // read back), "typed-norender" (a query landed but the
  // page's DOM never changed — the search did not run),
  // "typed-nomatch" (the search answered with other
  // cards; the strict matcher refused them all),
  // "matched" (the probe saw its target). scanCardState
  // records the page prep's outcome for the "Keep your
  // listings up to date" promo card. Both ride the same
  // step notes as search:/vis: (assist:<stage>
  // card:<state>).
  let scanAssistStage = "noinput";
  let scanCardState = "absent";
  const ASSIST_STAGE_RANK = {
    "noinput": 0, "found-notyped": 1, "typed-norender": 2,
    "typed-nomatch": 3, "matched": 4
  };
  function noteAssistStage(stage) {
    if ((ASSIST_STAGE_RANK[stage] || 0) >
        (ASSIST_STAGE_RANK[scanAssistStage] || 0)) {
      scanAssistStage = stage;
    }
  }
  // A cheap fingerprint of the rendered page — enough to
  // tell "the search re-rendered something" from "nothing
  // on the page moved".
  function searchDomSignature() {
    try {
      const t = (document.body && document.body.innerText) || "";
      let h = 0;
      for (let i = 0; i < t.length; i++) h = ((h * 31) + t.charCodeAt(i)) | 0;
      return t.length + ":" + h;
    } catch (e) { return "sig-unavailable"; }
  }
  // PAGE PREP (v2.1.79, header note 40): dismiss
  // Facebook's "Keep your listings up to date" promo card
  // when it is up. The card is found by its heading text;
  // the dismiss control is the close/dismiss button
  // inside the smallest ancestor that also carries the
  // card's "Learn more" affordance — both must be present
  // before anything is clicked. Returns "dismissed"
  // (clicked, and the heading is gone), "present" (the
  // card is up but no dismiss control was found —
  // nothing clicked), or "absent" (no card; the normal
  // case, returned silently).
  async function dismissListingsPromoCard() {
    const HEADING = "keep your listings up to date";
    const findHeading = () => {
      try {
        const heads = Array.from(document.querySelectorAll(
          "h1, h2, h3, h4, h5, h6, [role='heading']"));
        const hit = heads.find(h =>
          normText(h.textContent).includes(HEADING));
        if (hit) return hit;
        const leaves = Array.from(document.querySelectorAll("span, div"));
        let scanned = 0;
        for (const el of leaves) {
          if (scanned++ > 6000) break;
          const raw = String(el.textContent || "");
          if (raw.length > 200) continue;
          if (normText(raw) !== HEADING) continue;
          // Leaf-most only: a child repeating the text
          // means this element is a wrapper, not the label.
          const kids = typeof el.querySelectorAll === "function"
            ? Array.from(el.querySelectorAll("span, div")) : [];
          if (kids.some(k => normText(k.textContent) === HEADING)) continue;
          return el;
        }
      } catch (e) { /* fall through: no heading */ }
      return null;
    };
    const heading = findHeading();
    if (!heading) return "absent";
    let node = heading;
    for (let depth = 0; depth < 8 && node; depth++) {
      node = node.parentElement || null;
      if (!node || typeof node.querySelectorAll !== "function") continue;
      if (!/learn more/i.test(String(node.textContent || ""))) continue;
      const btns = Array.from(node.querySelectorAll(
        '[role="button"], button, a'));
      const closer = btns.find(b =>
        /^(close|dismiss)$/i.test(normText(
          (typeof b.getAttribute === "function" &&
            b.getAttribute("aria-label")) || "")));
      if (!closer) continue;
      try { realisticClick(closer); } catch (e) {}
      await sleep(500);
      return findHeading() ? "present" : "dismissed";
    }
    return "present";
  }
  function findListingsSearchInput() {
    const inputs = Array.from(document.querySelectorAll("input"));
    if (!inputs.length) return null;
    const label = i =>
      (String((typeof i.getAttribute === "function" && i.getAttribute("placeholder")) || "") +
      " " + String((typeof i.getAttribute === "function" && i.getAttribute("aria-label")) || ""))
        .toLowerCase();
    const pools = [inputs.filter(i => isVisibleEl(i)), inputs];
    for (const pool of pools) {
      // Rung 1: the box names itself — "Search your listings"
      // (the placeholder on the live page).
      let hit = pool.find(i => label(i).includes("search your listings"));
      if (hit) return hit;
      // Rung 2: any search box about listings — the same
      // signal sellingChromeSignals trusts as rendered proof.
      hit = pool.find(i => label(i).includes("search") && label(i).includes("listing"));
      if (hit) return hit;
      // Rung 3: a type=search field with a listings label.
      hit = pool.find(i =>
        String((typeof i.getAttribute === "function" && i.getAttribute("type")) || "")
          .toLowerCase() === "search" && label(i).includes("listing"));
      if (hit) return hit;
    }
    return null;
  }
  // Type into the search box through the established rungs —
  // the field ladder's focus + select-all/Delete +
  // execCommand insertText, the per-character climb, then
  // CDP trusted input mirroring rung3Fill. Returns whether
  // the box reads back the intended value.
  async function typeListingsSearch(input, value, allowCdp) {
    try { realisticClick(input); } catch (e) {}
    try { input.focus(); } catch (e) {}
    await sleep(120);
    dispatchKeyboard(input, "keydown", { key: "a", code: "KeyA", ctrlKey: true });
    try { document.execCommand("selectAll"); } catch (e) {}
    dispatchKeyboard(input, "keyup", { key: "a", code: "KeyA", ctrlKey: true });
    dispatchKeyboard(input, "keydown", { key: "Delete", code: "Delete" });
    try { document.execCommand("delete"); } catch (e) {}
    dispatchKeyboard(input, "keyup", { key: "Delete", code: "Delete" });
    if (value) {
      let inserted = false;
      try { inserted = document.execCommand("insertText", false, value); } catch (e) {}
      if (!inserted || normText(extractValue(input)) !== normText(value)) {
        if (extractValue(input)) { try { nativeSetValue(input, ""); } catch (e) {} }
        await rung2TypeText(input, value);
      }
      if (normText(extractValue(input)) !== normText(value) && allowCdp &&
          await cdpEnsure("Search")) {
        await cdpClickEl(input);
        await sleep(250);
        await cdpRequest(buildCdpKey("a", "KeyA", { modifiers: 2 })); // Ctrl+A
        await cdpRequest(buildCdpKey("Backspace", "Backspace"));
        await cdpRequest(buildCdpInsertText(value));
        await sleep(300);
      }
    }
    return normText(extractValue(input)) === normText(value);
  }
  // Leave the list unfiltered. DOM rungs only and fully
  // guarded: hygiene runs inside report()/fail() and must
  // never become a failure of its own.
  async function clearListingsSearch() {
    try {
      const input = findListingsSearchInput();
      if (!input) return;
      if (!String(input.value || "").trim()) return;
      await typeListingsSearch(input, "", false);
      await sleep(500); // let the un-filtered list start restoring
    } catch (e) { /* best-effort */ }
  }
  // Run the search attempts for one scan. probeFn() must
  // answer "the scan's own matcher can see its target in
  // the DOM now". Resolves to the winning attempt's name
  // ("stock" | "title") or null — in which case the box has
  // been cleared again and the caller runs its settle
  // fallback on the unfiltered list, exactly as before
  // v2.1.78. Every wait is a WALL-CLOCK deadline: hidden
  // tabs throttle timers, so a budget counted in sleeps
  // could stretch far past its intent.
  async function searchAssistRender(probeFn, opts) {
    scanSearchPath = "none";
    scanAssistStage = "noinput";
    scanCardState = "absent";
    sampleSettleVisibility();
    // PAGE PREP (v2.1.79, header note 40): if Facebook's
    // "Keep your listings up to date" promo card is up,
    // dismiss it before anything else — Matthew proved by
    // hand (2026-11-05) that with the card up the page's
    // own search does not respond to typing at all.
    try { scanCardState = await dismissListingsPromoCard(); } catch (e) {}
    // INPUT WAIT (v2.1.79, header note 40): the one-shot
    // probe this replaces read the DOM once, the moment
    // the flow arrived — but the box mounts with the list
    // app, which can lag the content script (the price
    // flow runs this scan with no render wait at all).
    // Poll for the box on a wall-clock budget instead.
    let input = null;
    const inputDeadline = Date.now() + 10000;
    for (;;) {
      try { input = findListingsSearchInput(); } catch (e) { input = null; }
      if (input) break;
      if (Date.now() >= inputDeadline) break;
      await sleep(400);
    }
    if (!input) return null;
    noteAssistStage("found-notyped");
    const stockRaw = (car.stock_num != null && String(car.stock_num).trim())
      ? car.stock_num : car.stock_number;
    const stock = stockRaw != null ? String(stockRaw).trim() : "";
    const title = `${car.year || ""} ${car.make || ""} ${car.model || ""}`.trim();
    // Query order (2.91 build, Design B): stock first by
    // default, exactly as before. The update_price and
    // attach listing phases pass { titleFirst: true } — the
    // title is guaranteed to be the listing's own text,
    // while the stock query can only match listings whose
    // description carries a "Stock #:" line (an opt-in
    // preference), so a stock-first assist can burn its
    // whole budget on a query that can never match.
    const stockAttempt = stock ? { via: "stock", query: stock } : null;
    const titleAttempt = (title && normText(title) !== normText(stock))
      ? { via: "title", query: title } : null;
    const attempts = [];
    if (opts && opts.titleFirst) {
      if (titleAttempt) attempts.push(titleAttempt);
      if (stockAttempt) attempts.push(stockAttempt);
    } else {
      if (stockAttempt) attempts.push(stockAttempt);
      if (titleAttempt) attempts.push(titleAttempt);
    }
    // [DELETE-CHAIN-398] the delete flows search by the
    // posted-as stock first, then the current stock, then
    // the VIN (v2.1.198, header note 104): replace the
    // attempt list with the pure chain's. The chain is a
    // superset of the list above under the same conditions
    // (it ends with the same title attempt), so a caller
    // that passes deleteChain loses no question the old
    // assist asked — it only gains the two identity rungs
    // ahead of them. Every other caller (post, price,
    // share, attach, verify) runs the list above,
    // untouched.
    if (opts && opts.deleteChain) {
      const chain398 = deleteSearchChain398({
        posted: car.marketplace_posted_stock,
        stock, vin: car.vin, title });
      if (chain398.length) {
        attempts.length = 0;
        for (const a398 of chain398) attempts.push(a398);
      }
    }
    if (!attempts.length) return null;
    // A stale filter from an earlier scan in this same tab
    // must not narrow this scan's world before its own
    // attempts run.
    if (String(input.value || "").trim()) {
      await typeListingsSearch(input, "", true);
      await sleep(600);
    }
    for (const att of attempts) {
      // The page's fingerprint before this query: if it
      // never changes while the matcher polls, the search
      // rendered nothing (typed-norender); if it changes
      // without a match, Facebook answered with other
      // cards (typed-nomatch). The distinction is the
      // assist:<stage> breadcrumb in the scan notes.
      const sigBefore = searchDomSignature();
      const typed = await typeListingsSearch(input, att.query, true);
      if (!typed) continue;
      const deadline = Date.now() + 12000;
      let rendered = false;
      for (;;) {
        let hit = false;
        try { hit = !!probeFn(); } catch (e) { hit = false; }
        if (hit) {
          scanSearchPath = att.via;
          noteAssistStage("matched");
          sampleSettleVisibility();
          return att.via;
        }
        if (!rendered && searchDomSignature() !== sigBefore) rendered = true;
        if (Date.now() >= deadline) break;
        await sleep(700);
      }
      noteAssistStage(rendered ? "typed-nomatch" : "typed-norender");
    }
    await typeListingsSearch(input, "", true);
    await sleep(600);
    sampleSettleVisibility();
    return null;
  }
  // [SEARCH-ASSIST-END]
  // The card's ⋯ (options) button. Searched inside the card first,
  // then up the ancestor chain — but a level is only trusted while it
  // still contains exactly ONE matching listing, so a neighbouring
  // card's menu can never be opened by mistake.
  function listingMenuButton(cardEl, guardMatcher) {
    let node = cardEl;
    for (let depth = 0; depth < 6 && node; depth++) {
      if (listingCardsIn(node, guardMatcher).length !== 1) return null;
      const btns = Array.from(
        node.querySelectorAll ? node.querySelectorAll('[role="button"], button') : []);
      const hit = btns.find(b => {
        const lab = ((typeof b.getAttribute === "function" && b.getAttribute("aria-label")) || "") +
          " " + (b.textContent || "");
        const t = lab.trim();
        return /more|options|menu/i.test(lab) || t === "⋯" || t === "..." || t === "•••";
      });
      if (hit) return hit;
      node = node.parentElement;
    }
    return null;
  }
  // Facebook's delete entry, after the card menu opens. Menu/listbox
  // containers are searched before the whole document, so a stray
  // "Delete" elsewhere on the page is never the first resort.
  function findDeleteMenuItem() {
    const inContainers = [];
    for (const c of Array.from(document.querySelectorAll(
        '[role="menu"], [role="listbox"], [role="dialog"]'))) {
      inContainers.push(...Array.from(
        c.querySelectorAll ? c.querySelectorAll('[role="menuitem"], [role="option"], [role="button"], button, a') : []));
    }
    const isDeleteEntry = el => {
      const t = normText(el.textContent);
      return t === "delete" || t.startsWith("delete ") || t.includes("delete listing");
    };
    const scoped = inContainers.filter(el => isVisibleEl(el) && isDeleteEntry(el));
    if (scoped.length) return scoped[0];
    const anywhere = Array.from(document.querySelectorAll(
      '[role="menuitem"], [role="option"], [role="button"], button, a'));
    return anywhere.filter(el => isVisibleEl(el) && isDeleteEntry(el))[0] || null;
  }
  // Facebook's confirmation: a dialog whose button reads exactly
  // "Delete" (the menu entry says "Delete listing" — the exact text
  // is what separates the two steps). No dialog, no click: failing
  // honestly beats guessing at a bare button.
  // A confirm button is only usable when a human could click it
  // (v2.1.17): Facebook keeps hidden, disabled dialog TEMPLATES in
  // the DOM, and the pre-2.1.17 finder returned one of those in
  // ~0ms — the "confirm click" then landed on whatever actually
  // sat at the template's coordinates, the card obligingly
  // vanished from the page, and the server never deleted anything
  // (both 2.1.16 test deletes died exactly there).
  function isUsableConfirmButton(b) {
    if (!b || !isVisibleEl(b)) return false;
    if (b.disabled) return false;
    if (typeof b.getAttribute === "function") {
      if (b.getAttribute("aria-disabled") === "true") return false;
      if (b.getAttribute("aria-hidden") === "true") return false;
    }
    if (typeof b.closest === "function" && b.closest('[aria-hidden="true"]')) return false;
    const r = typeof b.getBoundingClientRect === "function"
      ? b.getBoundingClientRect() : null;
    if (!r || r.width < 4 || r.height < 4) return false;
    return true;
  }

  function findDeleteConfirmButton() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]'));
    for (const d of dialogs) {
      if (!isVisibleEl(d)) continue;
      if (typeof d.getAttribute === "function" &&
          d.getAttribute("aria-hidden") === "true") continue;
      const btns = Array.from(
        d.querySelectorAll ? d.querySelectorAll('[role="button"], button') : []);
      const hit = btns.find(b => normText(b.textContent) === "delete" &&
        isUsableConfirmButton(b));
      if (hit) return hit;
    }
    return null;
  }

  // ---- share-to-feed finders (v2.1.55, header note 29;
  // entry reworked v2.1.57, header note 31) ----------------------------
  // The matched card's OWN Share button: every Selling-page
  // card carries a dedicated Share control whose aria-label
  // NAMES its listing ("Share 2014 Volkswagen Beetle"). The
  // 2.1.56 runner instead opened the card's ⋯ menu — which
  // contains no Share entry at all — and a document-wide
  // "Share" search then clicked the Sentra card's own Share
  // button, first in DOM order. The search is now CONFINED
  // to the strictly matched card (climbing only through
  // wrappers that still hold exactly one strict match, the
  // listingMenuButton discipline), and each candidate's
  // label is verified against the job before any click.
  // Label verdicts: "match" — the label carries the job's
  // year + make + model token; "mismatch" — the label
  // carries A year, and it is not this car's (it names a
  // different listing); "unlabeled" — the label is the bare
  // action ("Share", "Share listing") and names no car.
  function shareButtonLabel(el) {
    const aria = (typeof el.getAttribute === "function" &&
      el.getAttribute("aria-label")) || "";
    return String(aria).trim() || normText(el.textContent);
  }
  function shareLabelVerdict(label) {
    const t = normText(label);
    if (!/^share\b/.test(t)) return null;
    const yearHit = !!car.year && t.includes(String(car.year));
    const makeHit = !!car.make && t.includes(normText(car.make));
    const modelToken = normText(car.model || "").split(" ")[0];
    const modelHit = !!modelToken && t.includes(modelToken);
    if (yearHit && makeHit && modelHit) return "match";
    if (/\b(?:19|20)\d\d\b/.test(t)) return "mismatch";
    return "unlabeled";
  }
  function findCardShareButton(card) {
    if (!card) return null;
    let node = card;
    let firstMismatch = null;
    for (let depth = 0; depth < 6 && node; depth++) {
      // A level is trusted only while it still contains
      // exactly ONE strictly matching listing.
      if (listingCardsIn(node).length !== 1) break;
      const btns = Array.from(
        node.querySelectorAll ? node.querySelectorAll('[role="button"], button, a') : []);
      let inCardUnlabeled = null;
      for (const b of btns) {
        if (!isVisibleEl(b)) continue;
        const verdict = shareLabelVerdict(shareButtonLabel(b));
        if (!verdict) continue;
        const inCard = depth === 0 ||
          (typeof card.contains === "function" && card.contains(b));
        if (verdict === "match") {
          return { el: b, label: shareButtonLabel(b), verdict, depth };
        }
        if (verdict === "unlabeled" && inCard && !inCardUnlabeled) {
          inCardUnlabeled = { el: b, label: shareButtonLabel(b), verdict, depth };
        }
        if (verdict === "mismatch" && !firstMismatch) {
          firstMismatch = { el: b, label: shareButtonLabel(b), verdict, depth };
        }
      }
      if (inCardUnlabeled) return inCardUnlabeled;
      node = node.parentElement;
    }
    // Only different-car candidates (or none): the runner
    // fails share_target_mismatch on a mismatch, or
    // share_item_not_found on null.
    return firstMismatch;
  }
  // Facebook's share dialog: a visible dialog whose text is
  // about sharing to a destination (feed / timeline / story /
  // group) or posting the share. A bare dialog that never
  // mentions any of it is not assumed to be the share sheet.
  function isShareDialogEl(d) {
    if (!isVisibleEl(d)) return false;
    if (typeof d.getAttribute === "function" &&
        d.getAttribute("aria-hidden") === "true") return false;
    const t = normText(d.textContent);
    return t.includes("share") &&
      (t.includes("feed") || t.includes("post") ||
       t.includes("your timeline") || t.includes("story") ||
       t.includes("group"));
  }
  function findShareDialogs() {
    return Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]'))
      .filter(isShareDialogEl);
  }
  function findShareDialog() {
    return findShareDialogs()[0] || null;
  }
  // The TOPMOST share dialog: when Facebook stacks the post
  // composer over the share sheet, the composer dialog is
  // the LAST one in document order — the dialog that
  // reaches the confirm (v2.1.57, header note 31).
  function lastShareDialog() {
    const ds = findShareDialogs();
    return ds.length ? ds[ds.length - 1] : null;
  }
  // Every dialog currently open, share-shaped or not: the
  // composer hunt and the closed-check look at the whole
  // stack, because the post composer a share transitions
  // into need not carry the word "share" at all.
  function openShareDialogs() {
    return Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]'))
      .filter(d => isVisibleEl(d) &&
        !(typeof d.getAttribute === "function" &&
          d.getAttribute("aria-hidden") === "true"));
  }
  async function pollForShareDialog(timeoutMs) {
    const t0 = Date.now();
    for (;;) {
      const d = findShareDialog();
      if (d) return { dialog: d, elapsed: Date.now() - t0 };
      if (Date.now() - t0 >= timeoutMs) return { dialog: null, elapsed: Date.now() - t0 };
      await sleep(300);
    }
  }
  const isFeedDestination = el => {
    const t = normText(el.textContent);
    return t === "your feed" || t === "feed" || t === "share to your feed" ||
      t === "your timeline" || t.startsWith("your feed ");
  };
  // A FEED destination inside the share dialog, when the
  // dialog offers destinations at all. The composer may
  // preselect the feed (then nothing matches and the confirm
  // is the whole flow); a story/group choice is NEVER clicked.
  function findShareFeedOption(dialog) {
    if (!dialog) return null;
    const els = Array.from(dialog.querySelectorAll(
      '[role="radio"], [role="option"], [role="button"], button, label'));
    return els.find(el => isVisibleEl(el) && isFeedDestination(el)) || null;
  }
  // The share dialog's confirm: a usable button whose text is an
  // explicit commit — "Post" (the feed composer's wording),
  // "Share now", or "Share" (the share sheet's), in that
  // preference order, so a stray Share label elsewhere in the
  // dialog never wins over the real commit.
  function findShareConfirmButton(dialog) {
    if (!dialog) return null;
    const btns = Array.from(dialog.querySelectorAll('[role="button"], button'));
    const usable = btns.filter(b => isUsableConfirmButton(b));
    for (const want of ["post", "share now", "share"]) {
      const hit = usable.find(b => normText(b.textContent) === want);
      if (hit) return hit;
    }
    return null;
  }

  // ---- share identity + details-text gates (v2.1.56, note 30) --------
  // The listing identity a share DIALOG presents, read from its
  // own text: every $ amount it shows, whether any year shows,
  // and the normalized text the token checks run against.
  function shareIdentityFromText(rawText) {
    const text = normText(rawText || "");
    const prices = [];
    const re = /\$\s?(\d[\d,]*(?:\.\d{2})?)/g;
    let m;
    while ((m = re.exec(String(rawText || ""))) !== null) {
      const n = moneyNumber(m[1]);
      if (n != null && !prices.includes(n)) prices.push(n);
    }
    return { text, prices, hasYear: /\b(?:19|20)\d\d\b/.test(text) };
  }
  // The verdict on the dialog's identity vs the job's stamped
  // car. "match": the dialog presents this car's year + make +
  // model token + price. "mismatch": the dialog DID present a
  // readable identity (a price, or any year) and it is not this
  // car — the Sentra case; the share aborts before any confirm.
  // "unreadable": no price and no year anywhere — the dialog
  // shows nothing to compare, and the share rides on the
  // pre-dialog anchor gate alone (note 30 states the boundary).
  function shareIdentityVerdict(dialog) {
    const seen = { prices: [], yearHit: false, makeHit: false, modelHit: false, priceHit: false };
    if (!dialog) return { status: "unreadable", seen };
    const info = shareIdentityFromText(dialog.textContent || "");
    seen.prices = info.prices;
    seen.yearHit = !!car.year && info.text.includes(String(car.year));
    seen.makeHit = !!car.make && info.text.includes(normText(car.make));
    const modelToken = normText(car.model || "").split(" ")[0];
    seen.modelHit = !!modelToken && info.text.includes(modelToken);
    const expPrice = car.price != null && car.price !== "" ? Number(car.price) : null;
    seen.priceHit = expPrice != null && info.prices.some(p => Math.abs(p - expPrice) < 1);
    const readable = info.prices.length > 0 || info.hasYear;
    if (!readable) return { status: "unreadable", seen };
    const match = seen.yearHit && seen.makeHit && seen.modelHit &&
      (expPrice == null || seen.priceHit);
    return { status: match ? "match" : "mismatch", seen };
  }
  // Seen-vs-expected, in the field_diag detail style — this is
  // the evidence a share_target_mismatch row carries.
  function shareIdentityDetail(verdict) {
    const exp = `${car.year || ""} ${car.make || ""} ${car.model || ""}`.trim() +
      (car.price != null ? ` @ $${Number(car.price).toLocaleString()}` : "");
    const s = (verdict && verdict.seen) || {};
    const seenPrices = (s.prices || []).map(p => "$" + Number(p).toLocaleString()).join(", ") || "(none)";
    return `expected [${exp}]; dialog showed prices [${seenPrices}], ` +
      `year:${s.yearHit ? "hit" : "miss"} make:${s.makeHit ? "hit" : "miss"} ` +
      `model:${s.modelHit ? "hit" : "miss"} price:${s.priceHit ? "hit" : "miss"}`;
  }
  // Close a dialog WITHOUT confirming (the mismatch / no-text
  // abort): its own Close control when one exists, else an
  // Escape key. Best-effort and never throws — the abort's
  // honesty lives in the failure record, not in whether
  // Facebook tidied up after it.
  function dismissShareDialog(dialog) {
    try {
      if (dialog) {
        const btns = Array.from(dialog.querySelectorAll('[role="button"], button'));
        const close = btns.find(b => isVisibleEl(b) &&
          /^(close|dismiss|cancel)$/i.test(String(
            (typeof b.getAttribute === "function" && b.getAttribute("aria-label")) ||
            b.textContent || "").trim()));
        if (close) { realisticClick(close); return; }
      }
      document.dispatchEvent(new KeyboardEvent("keydown",
        { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    } catch (e) { /* best-effort */ }
  }
  // The caption hints, one matcher (v2.1.58, header note
  // 32): the vocabulary that marks the share composer's
  // caption field — or the placeholder line standing in
  // for it before the editor wakes.
  function shareHintMatches(s) {
    return /say something|write something|what['’]s on your mind|say anything|add a caption|share your thoughts/i
      .test(String(s || ""));
  }
  // Is this element itself a surface the details text may
  // be inserted into? A textarea, or an element Facebook
  // has made editable — a contenteditable attribute with
  // any value but "false" (Facebook ships bare and
  // plaintext-only variants), the textbox role, or the
  // live isContentEditable property. Elements failing this
  // test may still be placeholder shells: ACTIVATION
  // targets (note 32), never insert targets.
  function isShareEditableEl(el) {
    if (!el || typeof el.getAttribute !== "function") return false;
    if (String(el.tagName || "").toUpperCase() === "TEXTAREA") return true;
    const ce = el.getAttribute("contenteditable");
    if (ce !== null && ce !== "false") return true;
    if (el.getAttribute("role") === "textbox") return true;
    if (el.isContentEditable === true) return true;
    return false;
  }
  // The share composer's text field inside ONE dialog,
  // preferring one whose placeholder or label invites the
  // caption ("Say something…"). v2.1.57 (header note 31):
  // the contenteditable arm no longer demands the exact
  // ="true" value, and "What's on your mind" joins the
  // inviting hints. v2.1.58 (header note 32): the
  // candidate selector also admits elements bearing a
  // caption placeholder ATTRIBUTE (aria-placeholder /
  // data-placeholder) with no editor surface at all —
  // the click-to-wake shells — and the priority separates
  // inviting from editable: an inviting EDITABLE wins;
  // an inviting shell comes next (placeShareText routes
  // it to activation, never to insertion); then any
  // editable; invitingOnly still lets the stack-wide
  // search below prefer a caption field over a bare one
  // anywhere.
  function findShareTextField(dialog, invitingOnly) {
    if (!dialog) return null;
    const els = Array.from(dialog.querySelectorAll(
      'textarea, [contenteditable], [contenteditable="true"], [role="textbox"], ' +
      '[aria-placeholder], [data-placeholder]'))
      .filter(isVisibleEl);
    if (!els.length) return null;
    const hintOf = elm => {
      const g = n => (typeof elm.getAttribute === "function" && elm.getAttribute(n)) || "";
      return g("placeholder") + " " + g("aria-label") + " " +
        g("aria-placeholder") + " " + g("data-placeholder") + " " + fieldLabel(elm);
    };
    const inviting = els.filter(elm => shareHintMatches(hintOf(elm)));
    const invitingEditable = inviting.find(isShareEditableEl);
    if (invitingEditable) return invitingEditable;
    if (inviting.length) return inviting[0];
    if (invitingOnly) return null;
    const editable = els.find(isShareEditableEl);
    if (editable) return editable;
    return els[0];
  }
  // The composer may live in ANY open dialog — in the
  // 2026-10-29 v2.1.56 live run the search only ever looked
  // inside the first dialog, while Facebook's post composer
  // is stacked over the share sheet as the TOPMOST dialog.
  // Search the whole stack, topmost first, caption-inviting
  // fields before bare ones. Returns { field, dialog }.
  function findShareComposerField() {
    const stack = openShareDialogs().slice().reverse();
    for (const invitingOnly of [true, false]) {
      for (const d of stack) {
        const f = findShareTextField(d, invitingOnly);
        if (f) return { field: f, dialog: d };
      }
    }
    return null;
  }
  // Insert the details text into a located field with the
  // posting composer's own discipline (fillDescription:
  // whole-value assignment, never per-character typing, so a
  // full description lands in one step). True only when the
  // field reads back carrying the text's opening line.
  // v2.1.58 (header note 32): a contenteditable whose raw
  // textContent assignment does not read back gets a second
  // rung — execCommand insertText, the browser's real
  // editing pipeline (the posting ladder's rung-2 edit) —
  // because a React/Lexical editor can reconcile the raw
  // assignment out of its model while adopting text that
  // arrives as a genuine edit. Read-back decides both rungs.
  function insertShareTextIntoField(field, text, force) {
    if (!field) return false;
    const snippet = normText(String(text).split("\n")[0]);
    const readsBack = () => {
      try { return normText(extractValue(field)).includes(snippet); }
      catch (e) { return false; }
    };
    // force (v2.1.59): the dealership-tag cleanup restores
    // the details text over a field that still CONTAINS
    // it (plus the raw mention tail) — the already-placed
    // early exit would keep the tail, so the tag cleanup
    // passes force to run the real rungs.
    if (!force && readsBack()) return true;
    try {
      if (field.tagName === "TEXTAREA" || field.tagName === "INPUT") {
        nativeSetValue(field, text);
      } else {
        field.focus();
        field.textContent = text;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.dispatchEvent(new Event("change", { bubbles: true }));
      }
    } catch (e) { return false; }
    if (readsBack()) return true;
    try {
      if (field.tagName !== "TEXTAREA" && field.tagName !== "INPUT") {
        field.focus();
        try { document.execCommand("selectAll"); } catch (e) {}
        try { document.execCommand("delete"); } catch (e) {}
        let ok = false;
        try { ok = document.execCommand("insertText", false, text); } catch (e) {}
        if (ok) field.dispatchEvent(new Event("input", { bubbles: true }));
      }
    } catch (e) { /* read-back decides */ }
    return readsBack();
  }
  // The element whose OWN text is the caption placeholder
  // line ("Say something about this...") — the visible
  // shell Facebook renders before (or inside) the real
  // editor (v2.1.58, header note 32). Manual walk over
  // element children: the shortest visible element whose
  // whole text is short and matches a caption hint wins;
  // a large container that merely CONTAINS the line among
  // other text (the whole dialog, an attachment block)
  // never qualifies.
  function findSharePlaceholderEl(dialog) {
    if (!dialog) return null;
    let best = null;
    const walk = (node, depth) => {
      if (!node || depth > 8) return;
      const kids = node.children ? Array.from(node.children) : [];
      for (const k of kids) {
        const t = normText(k.textContent);
        if (t && t.length <= 80 && shareHintMatches(t) && isVisibleEl(k)) {
          if (!best || t.length < best.len) best = { el: k, len: t.length };
        }
        walk(k, depth + 1);
      }
    };
    walk(dialog, 0);
    return best ? best.el : null;
  }
  // The editable host for a placeholder element: itself
  // when editable, else the nearest editable ancestor —
  // the Lexical pattern, the placeholder rendered INSIDE
  // the editor root — else null (a click must wake the
  // editor first).
  function shareEditableHost(ph) {
    if (!ph) return null;
    if (isShareEditableEl(ph)) return ph;
    let node = ph.parentElement;
    for (let i = 0; i < 6 && node; i++) {
      if (isShareEditableEl(node)) return node;
      node = node.parentElement;
    }
    return null;
  }
  function safeActiveElement() {
    try {
      const a = document.activeElement;
      return (a && a !== document.body &&
        typeof a.getAttribute === "function") ? a : null;
    } catch (e) { return null; }
  }
  // PLACEHOLDER ACTIVATION (v2.1.58, header note 32): the
  // dialog shows the caption placeholder but no editable
  // surface. Resolve the placeholder (by its own text, or
  // the finder's non-editable inviting candidate), place
  // the text in its editable HOST when it already has one,
  // else click it realistically and re-poll (≤1.5s) for an
  // editable — or the element the click focused — to take
  // the text. Returns the dialog the text landed in, or
  // null; every step leaves a step note, and the
  // placeholder element / focused element ride the notes'
  // element snapshots into the failure evidence.
  async function trySharePlaceholderActivation(text) {
    let target = null, targetDlg = null;
    const stack = openShareDialogs().slice().reverse();
    for (const d of stack) {
      const ph = findSharePlaceholderEl(d);
      if (ph) { target = ph; targetDlg = d; break; }
    }
    if (!target) {
      const found = findShareComposerField();
      if (found && !isShareEditableEl(found.field)) {
        target = found.field; targetDlg = found.dialog;
      }
    }
    if (!target) return null;
    const phHint = (typeof target.getAttribute === "function" &&
      (target.getAttribute("aria-placeholder") ||
       target.getAttribute("data-placeholder") ||
       target.getAttribute("placeholder"))) ||
      normText(target.textContent).slice(0, 60);
    recordStepNote("Share", "share_placeholder_found",
      `caption placeholder "${String(phHint).slice(0, 60)}" — waking its editor`.slice(0, 200),
      "", target);
    const host = shareEditableHost(target);
    if (host && insertShareTextIntoField(host, text)) {
      recordStepNote("Share", "share_placeholder_host",
        "the placeholder's editable host took the text without a click", "1", host);
      return targetDlg;
    }
    realisticClick(target);
    recordStepNote("Share", "share_placeholder_clicked",
      "clicked the caption placeholder to wake the composer; re-polling for its editor",
      "", target);
    const t0 = Date.now();
    while (Date.now() - t0 < 1500) {
      await sleep(250);
      const f2 = findShareComposerField();
      if (f2 && isShareEditableEl(f2.field) &&
          insertShareTextIntoField(f2.field, text)) {
        recordStepNote("Share", "share_placeholder_activated",
          "an editable composer appeared after the placeholder click and took the text",
          "1", safeActiveElement() || f2.field);
        return f2.dialog;
      }
      const foc = safeActiveElement();
      if (foc && isShareEditableEl(foc) &&
          openShareDialogs().some(d => typeof d.contains === "function" && d.contains(foc)) &&
          insertShareTextIntoField(foc, text)) {
        recordStepNote("Share", "share_placeholder_activated",
          "the element focused by the placeholder click took the text", "1", foc);
        return targetDlg;
      }
    }
    recordStepNote("Share", "share_placeholder_no_editor",
      "no editable composer appeared within 1.5s of the placeholder click",
      "0", safeActiveElement() || target);
    return null;
  }
  // Place the job's details text in the share composer,
  // polling the open-dialog stack for a bounded settle window
  // — the composer can render a beat after the destination
  // click, or inside a dialog stacked over the share sheet.
  // Only an EDITABLE field is ever inserted into (v2.1.58:
  // a non-editable inviting element routes to the
  // activation arm instead — once per call). Returns the
  // dialog the text landed in, or null.
  async function placeShareText(budgetMs) {
    const text = String(shareText || "");
    if (!text.trim()) return null;
    const budget = budgetMs == null ? 3500 : budgetMs;
    const t0 = Date.now();
    let activationTried = false;
    for (;;) {
      const found = findShareComposerField();
      if (found && isShareEditableEl(found.field) &&
          insertShareTextIntoField(found.field, text)) return found.dialog;
      if (!activationTried && Date.now() - t0 < budget) {
        activationTried = true;
        const viaActivation = await trySharePlaceholderActivation(text);
        if (viaActivation) return viaActivation;
      }
      if (Date.now() - t0 >= budget) return null;
      await sleep(300);
    }
  }
  // ---------- dealership @mention tag (v2.1.59) ---------
  // Best-effort garnish on the proven details text (header
  // note 33): append a REAL Facebook mention of the user's
  // dealership Page as the composer's final line. Every
  // failure restores the details-only text and the share
  // proceeds exactly like 2.1.58; nothing in this section
  // may throw out of tryShareDealershipTag, fail the job,
  // or report an outcome.
  //
  // The editable composer field that currently HOLDS the
  // details text: scan the dialog stack topmost-first and
  // require the details text's first line in the field's
  // own value, so the mention is typed into the proven
  // composer and never into some other editor on the page.
  function shareTagFieldHoldingDetails() {
    const snippet = normText(String(shareText || "").split("\n")[0]);
    const stack = openShareDialogs().slice().reverse();
    for (const d of stack) {
      const cands = Array.from(d.querySelectorAll(
        'textarea, [contenteditable], [contenteditable="true"], ' +
        '[role="textbox"], [aria-placeholder], [data-placeholder]'))
        .filter(isVisibleEl).filter(isShareEditableEl);
      for (const f of cands) {
        if (!snippet) return { field: f, dialog: d };
        let v = "";
        try { v = normText(extractValue(f)); } catch (e) {}
        if (v.includes(snippet)) return { field: f, dialog: d };
      }
    }
    const found = findShareComposerField();
    return found && isShareEditableEl(found.field)
      ? { field: found.field, dialog: found.dialog } : null;
  }
  // Every name a typeahead option presents: the option's
  // full text (avatar + name + subtitle aggregated) plus
  // each descendant's own text — the Page name is its own
  // node in the row, and matching runs against all of them.
  function shareTagOptionNames(opt) {
    const names = new Set();
    const add = s => { const n = normText(s); if (n) names.add(n); };
    add(opt && opt.textContent);
    const walk = (node, depth) => {
      if (!node || depth > 5) return;
      const kids = node.children ? Array.from(node.children) : [];
      for (const k of kids) { add(k.textContent); walk(k, depth + 1); }
    };
    walk(opt, 0);
    return names;
  }
  // The name a note reports for an option: its shortest
  // candidate (the name line, not the aggregated row).
  function shareTagOptionDisplayName(opt) {
    const names = Array.from(shareTagOptionNames(opt));
    if (!names.length) return "";
    names.sort((a, b) => a.length - b.length);
    return names[0];
  }
  // Visible mention-typeahead options anywhere on the
  // page: Facebook renders the typeahead as a listbox of
  // option rows, often in a portal outside the dialog.
  function shareTagVisibleOptions() {
    const boxes = Array.from(document.querySelectorAll('[role="listbox"]'))
      .filter(isVisibleEl);
    const out = [];
    for (const b of boxes) {
      const opts = Array.from(b.querySelectorAll('[role="option"]'))
        .filter(isVisibleEl);
      for (const o of opts) out.push(o);
    }
    return out;
  }
  // Poll for the typeahead: exit early only on an EXACT
  // match (results can stream in, so a non-matching first
  // paint is not final); otherwise ride out the window
  // and return the last options seen.
  async function pollShareTagOptions(timeoutMs, wantedNorm) {
    const t0 = Date.now();
    let last = [];
    for (;;) {
      const opts = shareTagVisibleOptions();
      if (opts.length) {
        last = opts;
        if (opts.some(o => shareTagOptionNames(o).has(wantedNorm))) {
          return last;
        }
      }
      if (Date.now() - t0 >= timeoutMs) return last;
      await sleep(200);
    }
  }
  // A CONVERTED mention inside the composer: an element
  // whose whole text is exactly the dealership name and
  // which Facebook marks as a mention or link — an
  // anchor, a link role, an href, or any mention-named
  // attribute. A plain text run of the same words is the
  // details text's own closing block, never a tag.
  function shareTagMentionNode(field, nameNorm) {
    let hit = null;
    const walk = (node, depth) => {
      if (!node || depth > 8 || hit) return;
      const kids = node.children ? Array.from(node.children) : [];
      for (const k of kids) {
        if (normText(k.textContent) === nameNorm) {
          const tag = String(k.tagName || "").toUpperCase();
          let marked = tag === "A";
          if (!marked && typeof k.getAttribute === "function") {
            if (k.getAttribute("role") === "link" ||
                k.getAttribute("href")) {
              marked = true;
            } else if (typeof k.getAttributeNames === "function" &&
                k.getAttributeNames().some(a => /mention/i.test(a))) {
              marked = true;
            } else if (/mention/i.test(k.getAttribute("data-testid") || "")) {
              marked = true;
            }
          }
          if (marked) { hit = k; return; }
        }
        walk(k, depth + 1);
      }
    };
    walk(field, 0);
    return hit;
  }
  function shareTagNameCount(haystackNorm, nameNorm) {
    if (!haystackNorm || !nameNorm) return 0;
    let n = 0, i = haystackNorm.indexOf(nameNorm);
    while (i >= 0) {
      n++;
      i = haystackNorm.indexOf(nameNorm, i + nameNorm.length);
    }
    return n;
  }
  // Conversion verdict, from what the DOM honestly
  // exposes. mention_node: a mention/link-marked element
  // carries the name. text_state fallback: no marked node
  // is visible, but the name occurs once MORE in the
  // composer than the details text alone contains, no
  // raw "@name" residue remains, and the typeahead has
  // closed — the shape of a converted mention whose node
  // the editor does not expose.
  function shareTagConversion(field, name) {
    const nameNorm = normText(name);
    if (shareTagMentionNode(field, nameNorm)) {
      return { converted: true, via: "mention_node" };
    }
    let raw = "";
    try { raw = String(extractValue(field) || ""); } catch (e) {}
    const inComposer = shareTagNameCount(normText(raw), nameNorm);
    const inDetails = shareTagNameCount(
      normText(String(shareText || "")), nameNorm);
    if (inComposer >= inDetails + 1 && !raw.includes("@" + name) &&
        !shareTagVisibleOptions().length) {
      return { converted: true, via: "text_state" };
    }
    return { converted: false, via: "" };
  }
  // Restore the composer to exactly the proven details
  // text (force past the already-placed early exit) and
  // verify: details present, raw mention tail gone.
  async function restoreShareDetailsText(field, name) {
    try {
      insertShareTextIntoField(field, String(shareText || ""), true);
    } catch (e) { /* the read-back below reports the outcome */ }
    let val = "";
    try { val = String(extractValue(field) || ""); } catch (e) {}
    const firstLine = normText(String(shareText || "").split("\n")[0]);
    return !!firstLine && normText(val).includes(firstLine) &&
      !val.includes("@" + name);
  }
  // Type the mention line through the trusted CDP key
  // pipeline: focus the composer, caret to the very end
  // (Ctrl+End, the same rung the poster uses for Ctrl+A),
  // a fresh line, then "@" + name one real key event per
  // character — the only input Facebook's mention
  // typeahead wakes for. Returns false when trusted
  // typing is unavailable or any key is refused.
  async function typeShareTagKeys(field, name) {
    if (!(await cdpEnsure("Share"))) return false;
    try { realisticClick(field); } catch (e) {}
    try { field.focus(); } catch (e) {}
    await sleep(150);
    const endRes = await cdpRequest(
      buildCdpKey("End", "End", { modifiers: 2 }));
    if (!endRes || !endRes.ok) return false;
    const enterRes = await cdpRequest(buildCdpKey("Enter", "Enter"));
    if (!enterRes || !enterRes.ok) return false;
    for (const ch of "@" + name) {
      const init = keyEventInitForChar(ch);
      const r = await cdpRequest(
        buildCdpKey(init.key, init.code, { text: ch }));
      if (!r || !r.ok) return false;
      await sleep(35);
    }
    return true;
  }
  // The one entry point driveShareDialog awaits. NEVER
  // throws, NEVER fails or reports the share; an empty
  // dealership name returns silently so the share is
  // byte-identical to 2.1.58.
  async function tryShareDealershipTag() {
    const name = String(dealershipName || "").trim();
    if (!name) return;
    const wasAttached = cdpAttached;
    let field = null;
    try {
      const loc = shareTagFieldHoldingDetails();
      if (!loc) {
        recordStepNote("Share", "share_tag_skipped",
          "no editable composer field holding the details text could be re-located; share proceeds untagged", "0");
        return;
      }
      field = loc.field;
      const typed = await typeShareTagKeys(field, name);
      if (!typed) {
        const restored = await restoreShareDetailsText(field, name);
        recordStepNote("Share", "share_tag_skipped",
          `trusted typing unavailable for the dealership tag (cdp: ${(attemptsFor("Share").cdpError || "key_failed")}); details-only text ${restored ? "restored" : "NOT restored"}; share proceeds untagged`.slice(0, 185),
          "0", field);
        return;
      }
      const wanted = normText(name);
      const options = await pollShareTagOptions(2500, wanted);
      const seenNames = options.map(shareTagOptionDisplayName)
        .filter(Boolean);
      const seenDetail = `options seen (${options.length}): ${seenNames.join(" | ") || "(none)"}`;
      const matches = options.filter(
        o => shareTagOptionNames(o).has(wanted));
      if (!matches.length) {
        const restored = await restoreShareDetailsText(field, name);
        recordStepNote("Share", "share_tag_unmatched",
          `no exact typeahead match for "${name}"; ${seenDetail}; details-only text ${restored ? "restored" : "NOT restored"}`.slice(0, 185),
          "0", field);
        return;
      }
      realisticClick(matches[0]);
      recordStepNote("Share", "share_tag_option_clicked",
        `exact match "${name}" (${matches.length} exact of ${options.length} options)`.slice(0, 185),
        "", matches[0]);
      await sleep(800);
      let conv = shareTagConversion(field, name);
      if (!conv.converted) {
        await sleep(600);
        conv = shareTagConversion(field, name);
      }
      if (conv.converted) {
        recordStepNote("Share", "share_tag_placed",
          `dealership tag "@${name}" converted (${conv.via}); ${seenDetail}`.slice(0, 185),
          "1", field);
        return;
      }
      const restored = await restoreShareDetailsText(field, name);
      recordStepNote("Share", "share_tag_unmatched",
        `the typeahead pick did not convert to a mention; ${seenDetail}; details-only text ${restored ? "restored" : "NOT restored"}`.slice(0, 185),
        "0", field);
    } catch (err) {
      try {
        if (field) await restoreShareDetailsText(field, name);
      } catch (e) { /* best-effort cleanup; the share proceeds */ }
      try {
        recordStepNote("Share", "share_tag_skipped",
          `dealership tag attempt errored and was skipped: ${err && err.message ? err.message : "unknown"}`.slice(0, 185), "0");
      } catch (e) { /* notes are best-effort too */ }
    } finally {
      if (!wasAttached && cdpAttached) {
        try { await cdpDetach(); } catch (e) {}
      }
    }
  }
  // The share_text_unplaced evidence (v2.1.57 design,
  // v2.1.58 emission — header note 32): when the composer
  // cannot be placed, the failure row must say what the
  // dialog stack actually contained — the topmost dialog's
  // own text plus an inventory of every candidate field in
  // every open dialog (tag, role, contenteditable,
  // aria-label, placeholder) — so the next live miss is
  // diagnosable in ONE round. v2.1.57 returned all of it as
  // ONE detail string (~1100 chars, excerpt first); the
  // worker's compactDiagError slices every record's detail
  // at 200 chars, so the stored row kept the excerpt's
  // opening and the field inventory after it was amputated
  // whole. The parts are therefore emitted as step notes
  // chunked to ≤185 chars per record — each comfortably
  // inside the per-record budget — and the placeholder
  // element plus the post-click focused element join the
  // inventory (v2.1.58).
  function describeShareField(f) {
    const g = n => (typeof f.getAttribute === "function" && f.getAttribute(n)) || "";
    const bits = [String(f.tagName || "?").toLowerCase()];
    if (g("role")) bits.push("role=" + g("role"));
    const ce = typeof f.getAttribute === "function" ? f.getAttribute("contenteditable") : null;
    if (ce !== null && ce !== undefined) bits.push("ce=" + (ce === "" ? "(bare)" : ce));
    if (g("aria-label")) bits.push('aria="' + String(g("aria-label")).slice(0, 40) + '"');
    const ph = g("placeholder") || g("aria-placeholder") || g("data-placeholder");
    if (ph) bits.push('ph="' + String(ph).slice(0, 40) + '"');
    return bits.join(" ");
  }
  function shareComposerDiagParts() {
    const dialogs = openShareDialogs();
    if (!dialogs.length) {
      return { excerpt: "no dialogs open when the composer search gave up", fields: [] };
    }
    const top = dialogs[dialogs.length - 1];
    const excerpt = String(top.innerText || top.textContent || "")
      .replace(/\s+/g, " ").trim().slice(0, 560);
    const fields = [];
    for (const d of dialogs) {
      const els = Array.from(d.querySelectorAll(
        'textarea, input, [contenteditable], [role="textbox"], ' +
        '[aria-placeholder], [data-placeholder]'));
      for (const f of els) fields.push(describeShareField(f));
    }
    for (const d of dialogs) {
      const ph = findSharePlaceholderEl(d);
      if (ph) { fields.push("placeholder " + describeShareField(ph)); break; }
    }
    const foc = safeActiveElement();
    if (foc) fields.push("focused " + describeShareField(foc));
    return { excerpt, fields };
  }
  function recordShareComposerDiag() {
    const { excerpt, fields } = shareComposerDiagParts();
    const bodies = [
      "dialog text: " + (excerpt || "(empty)"),
      `candidate fields (${fields.length}): ` +
        (fields.length ? fields.join(" | ") : "(none)")
    ];
    for (const body of bodies) {
      for (let i = 0; i < body.length; i += 185) {
        recordStepNote("Share", "share_composer_diag",
          body.slice(i, i + 185), "0");
      }
    }
  }

  // ---- delete stage helpers (v2.1.9, header note 19) ---------------------
  // How the menu button was found, for the menu_button_found note:
  // the ancestor depth at which listingMenuButton's search level
  // contains it, plus the aria/text descriptor that matched.
  function menuButtonInfo(cardEl, btn) {
    let depth = -1;
    let node = cardEl;
    for (let d = 0; d < 6 && node; d++) {
      if (node === btn ||
          (typeof node.contains === "function" && node.contains(btn))) { depth = d; break; }
      node = node.parentElement;
    }
    const aria = (typeof btn.getAttribute === "function" && btn.getAttribute("aria-label")) || "";
    const txt = String(btn.textContent || "").trim().replace(/\s+/g, " ");
    const parts = [];
    if (aria) parts.push('aria-label="' + aria + '"');
    if (txt) parts.push('text="' + txt.slice(0, 40) + '"');
    return { depth, descriptor: parts.join(" ") || "(no label)" };
  }
  // A menu counts as OPEN when a [role="menu"] is visible — the
  // delete-item check is the caller's other witness (some variants
  // render the entries in a listbox portal with no menu role).
  function findVisibleMenu() {
    const menus = Array.from(document.querySelectorAll('[role="menu"]'));
    return menus.find(isVisibleEl) || null;
  }
  // The visible menu entries' texts, in document order, deduped —
  // the menu_items_seen evidence (what Facebook actually offered).
  function menuItemTexts() {
    const texts = [];
    const seen = new Set();
    const push = raw => {
      const s = String(raw || "").trim().replace(/\s+/g, " ");
      if (s && !seen.has(s)) { seen.add(s); texts.push(s); }
    };
    const containers = Array.from(
      document.querySelectorAll('[role="menu"], [role="listbox"]')).filter(isVisibleEl);
    for (const c of containers) {
      const els = Array.from(c.querySelectorAll
        ? c.querySelectorAll('[role="menuitem"], [role="option"], [role="button"], button, a') : []);
      for (const e of els) if (isVisibleEl(e)) push(e.textContent);
      if (!texts.length) {
        // Entries rendered as plain children with no item role.
        const kids = c.children ? Array.from(c.children)
          : Array.from(c.childNodes || []).filter(n => n && n.nodeType === 1);
        for (const k of kids) if (isVisibleEl(k)) push(k.textContent);
      }
    }
    return texts;
  }
  // What dialogs EXIST when the delete confirm never appears:
  // "role: first ~80 chars" per dialog — the confirm_dialog_dump
  // evidence, so a renamed/reworded confirm is legible in the DB.
  function describeOpenDialogs() {
    const dialogs = Array.from(
      document.querySelectorAll('[role="dialog"], [role="alertdialog"]'));
    if (!dialogs.length) return "(no dialogs in document)";
    return dialogs.map(d => {
      const role = (typeof d.getAttribute === "function" && d.getAttribute("role")) || "dialog";
      const txt = String(d.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80);
      return role + ": " + txt;
    }).join(" | ").slice(0, 200);
  }
  // Poll (never a fixed sleep) for the card menu to open: a visible
  // [role="menu"] OR a locatable delete item ends the wait.
  async function pollForMenuOpen(timeoutMs) {
    const t0 = Date.now();
    for (;;) {
      const menu = findVisibleMenu();
      const item = findDeleteMenuItem();
      if (menu || item) return { menu, item, elapsed: Date.now() - t0 };
      if (Date.now() - t0 >= timeoutMs) return { menu: null, item: null, elapsed: Date.now() - t0 };
      await sleep(275);
    }
  }
  // Poll for Facebook's delete confirmation button.
  async function pollForDeleteConfirm(timeoutMs) {
    const t0 = Date.now();
    for (;;) {
      const btn = findDeleteConfirmButton();
      if (btn) return { btn, elapsed: Date.now() - t0 };
      if (Date.now() - t0 >= timeoutMs) return { btn: null, elapsed: Date.now() - t0 };
      await sleep(300);
    }
  }

  // ---- delete survey (v2.1.18) -------------------------------------------
  // Facebook's real delete gate is a survey dialog — "Did you sell
  // this item?" with radio answers and a Next button — and only
  // after it does the actual Delete confirmation appear. Every
  // version before this one polled straight for a Delete button
  // and kept finding the final dialog's hidden template instead
  // (the 2026-10-23 saga: three false completions, then honest
  // failures). The neutral answer ("I'd rather not answer") keeps
  // the seller's Facebook stats truthful — the car did not sell
  // just because its listing is being removed.
  function findDeleteSurvey() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]'));
    for (const d of dialogs) {
      if (!isVisibleEl(d)) continue;
      if (!normText(d.textContent).includes("did you sell this item")) continue;
      const candidates = Array.from(
        d.querySelectorAll('[role="radio"], [role="option"], label, div, span'));
      let answer = null;
      for (const el of candidates) {
        // Apostrophe-agnostic: Facebook renders a curly ’ here.
        const t = normText(el.textContent).replace(/['’]/g, "");
        if (t === "id rather not answer" && isVisibleEl(el)) {
          if (!answer || answer.contains(el)) answer = el; // deepest match wins
        }
      }
      const btns = Array.from(d.querySelectorAll('[role="button"], button'));
      const next = btns.find(b => normText(b.textContent) === "next" &&
        isVisibleEl(b)) || null;
      return { dialog: d, answer, next };
    }
    return null;
  }

  // Waits for either the survey or the final confirm, whichever
  // Facebook shows first, and completes the survey if it appears.
  // Returns "handled" (survey answered, Next clicked), "confirm_first"
  // (no survey — the confirm is already up), "absent" (neither showed
  // within the wait), or "unhandled" (survey present but its answer
  // or Next could not be driven).
  async function handleDeleteSurveyIfPresent(timeoutMs) {
    const t0 = Date.now();
    for (;;) {
      const s = findDeleteSurvey();
      if (s) {
        if (!s.answer) {
          recordStepNote("Delete", "delete_survey_unhandled",
            "survey present but the neutral answer was not found", "0");
          return "unhandled";
        }
        realisticClick(s.answer);
        recordStepNote("Delete", "delete_survey_answered",
          "selected the neutral answer (I'd rather not answer)", "", s.answer);
        await sleep(600);
        // Next usually enables only once an answer is selected —
        // poll for it to become usable, re-finding the dialog in
        // case Facebook re-rendered it.
        let nextBtn = null;
        const n0 = Date.now();
        for (;;) {
          const cur = findDeleteSurvey();
          const cand = cur && cur.next;
          if (cand && isUsableConfirmButton(cand)) { nextBtn = cand; break; }
          if (Date.now() - n0 >= 3000) break;
          await sleep(300);
        }
        if (!nextBtn) {
          recordStepNote("Delete", "delete_survey_unhandled",
            "survey answered but Next never became usable", "0");
          return "unhandled";
        }
        realisticClick(nextBtn);
        recordStepNote("Delete", "delete_survey_next",
          "clicked Next after the survey answer", "", nextBtn);
        await sleep(600);
        return "handled";
      }
      if (findDeleteConfirmButton()) return "confirm_first";
      if (Date.now() - t0 >= timeoutMs) return "absent";
      await sleep(300);
    }
  }

  // ---- fresh-load delete proof (v2.1.15) --------------------------------
  // Twice on 2026-10-23 (an F-250, then a Navigator, both on the
  // son's account) a delete reported success while the listing
  // stayed live: both listings were "being reviewed", and on the
  // job's own page the card obligingly vanished and stayed vanished
  // — every same-page check passed — while Facebook's server kept
  // the listing. A Ctrl+F5 on the Selling page told the truth.
  // So a delete may now only be CLAIMED from a fresh page load:
  // when the attempt's local evidence says "gone", the flow arms
  // deleteProof on the stored job and reloads; the reloaded script
  // routes to runDeleteProof, whose settled scan of the fresh page
  // is the verdict. Found + under review -> honest failure naming
  // the review hold. Found otherwise -> ONE genuine second attempt
  // (deleteProofDone makes its success report directly, so the
  // loop always terminates). Absent -> JOB_DELETED, for real.
  // ---- page-identity guard (v2.1.16) -------------------------------------
  // The fresh-load proof was still beaten on its first live test
  // (2026-10-23 ~11:32 EDT, both cars): Facebook is a single-page
  // app, so a stray click during the delete can move the tab to
  // another Facebook page (Matthew watched it land on Friend
  // Requests, green "deleted" banner and all) WITHOUT reloading —
  // the entry guard at the top of this script never re-runs, the
  // async flow keeps living in the drifted document, and every
  // scan there finds zero cards, which the proof read as "gone".
  // So no delete verdict is valid unless the tab is provably on
  // the Selling page AT VERDICT TIME: every claim path re-checks,
  // and a drifted tab is navigated back so the flow restarts on
  // the right page instead of concluding on the wrong one.
  const SELLING_URL_RE = /facebook\.com\/marketplace\/you\/(selling|dashboard)/;
  function onSellingPage() {
    return SELLING_URL_RE.test(window.location.href);
  }
  function sellingPageRendered() {
    // The selling page's own furniture. A page with no cards and
    // no selling chrome has not finished loading — a scan there
    // proves nothing either way.
    if (countSellingCards() > 0) return true;
    const t = (document.body && document.body.innerText) || "";
    return /create new listing/i.test(t) && /your listings|selling/i.test(t);
  }
  // True = caller may proceed. False = the tab had drifted and is
  // being navigated back; the caller must stop NOW (the reloaded
  // script restarts the flow on the right page). Recoveries are
  // counted on the job record; past 3 the job fails honestly
  // instead of looping.
  async function recoverToSellingPage(stage) {
    if (onSellingPage()) return true;
    let n = 0;
    try {
      const cur = await chrome.storage.local.get(["current_posting_job"]);
      const j = cur && cur.current_posting_job;
      if (j && j.queueId === queueId) {
        n = (j.deleteNavRecoveries || 0) + 1;
        j.deleteNavRecoveries = n;
        await chrome.storage.local.set({ current_posting_job: j });
      }
    } catch (e) { /* the counter is best-effort */ }
    recordStepNote("Delete", "delete_wrong_page",
      `stage:${stage} url:${window.location.href.slice(0, 80)} recovery:${n}`, String(n));
    if (n > 3) {
      await fail(
        "The helper's tab kept leaving the Selling page, so the removal was NOT confirmed. The listing may still be live — check your Selling page.",
        "delete_wrong_page");
      return false;
    }
    say("Returning to your Selling page to finish the removal check…");
    await sleep(400);
    try { window.location.href = "https://www.facebook.com/marketplace/you/selling"; } catch (e) { /* no-op */ }
    return false;
  }

  // Real ladder progress in THIS incarnation earns the recovery
  // budget back (v2.1.17): on the 2.1.16 test, restarts from
  // before the attempt had already spent the budget, so when the
  // tab drifted at the finish line the job failed instead of
  // going back to prove the delete.
  async function resetNavRecoveries() {
    try {
      const cur = await chrome.storage.local.get(["current_posting_job"]);
      const j = cur && cur.current_posting_job;
      if (j && j.queueId === queueId && j.deleteNavRecoveries) {
        j.deleteNavRecoveries = 0;
        await chrome.storage.local.set({ current_posting_job: j });
      }
    } catch (e) { /* best-effort */ }
  }

  async function finishDeleteWithFreshProof() {
    // A claim may only leave from the Selling page (v2.1.16): if
    // the tab drifted during the attempt, go back and let the
    // flow restart there instead of arming/reporting here.
    if (!(await recoverToSellingPage("finish"))) return;
    let stored = null;
    try {
      const cur = await chrome.storage.local.get(["current_posting_job"]);
      stored = cur && cur.current_posting_job;
    } catch (e) { /* fall through to arming */ }
    if (stored && stored.queueId === queueId && stored.deleteProofDone) {
      await cdpDetach();
      say("Listing deleted on Facebook ✓", "#15803d");
      await report("AUTOLAUNCH_JOB_DELETED", {});
      return;
    }
    try {
      const cur = await chrome.storage.local.get(["current_posting_job"]);
      const j = cur && cur.current_posting_job;
      if (j && j.queueId === queueId) {
        j.deleteProof = { armedAt: new Date().toISOString() };
        await chrome.storage.local.set({ current_posting_job: j });
      }
    } catch (e) { /* the reload is still the best next step */ }
    sayJobStart("Confirming the removal on a fresh page load");
    await sleep(600);
    try { window.location.reload(); } catch (e) { /* no-op */ }
  }

  // ---- delayed delete proof (v2.1.20) -----------------------------------
  // Armed from runDeleteListing when a genuine confirm click did
  // not clear the card inside the local verify window. Facebook
  // can take minutes to drop a deleted listing server-side (proven
  // 2026-10-23, twice in a row), and this tab's DOM may never
  // re-render the removal — so the verdict moves to fresh page
  // loads on a minutes scale: first check ~75s after the click,
  // one re-check ~75s after that. Delayed proof NEVER runs a
  // second ladder attempt (the click already happened; re-clicking
  // is not evidence) and NEVER fails as blocked_under_review (a
  // deletion may already be in flight whatever the card's text
  // says). Absent on a fresh, rendered Selling page = deleted;
  // still present after the second check = honestly not removed.
  // v2.1.167: "still present" requires an identity-grade
  // (strict) card — title-only cards can be a same-title
  // twin and no longer fail the delete ([PURE-DELETE-367]).
  async function armDelayedDeleteProof() {
    try {
      const cur = await chrome.storage.local.get(["current_posting_job"]);
      const j = cur && cur.current_posting_job;
      if (j && j.queueId === queueId) {
        j.deleteDelayedProof = { armedAt: Date.now(), tries: 0 };
        await chrome.storage.local.set({ current_posting_job: j });
        return true;
      }
    } catch (e) { /* fall through: caller keeps the honest failure */ }
    return false;
  }

  async function runDelayedDeleteProof() {
    try {
      sayJobStart("Re-checking the removal on a fresh page load");
      const dp = (job && job.deleteDelayedProof) || {};
      const armedAt = Number(dp.armedAt) || Date.now();
      const waitMs = Math.max(0, 75000 - (Date.now() - armedAt));
      if (waitMs) await sleep(waitMs);

      const pageText = (document.body.innerText || "").toLowerCase();
      if (window.location.href.includes("/login") ||
          pageText.includes("checkpoint") ||
          pageText.includes("confirm your identity") ||
          pageText.includes("log in to facebook")) {
        await fail(
          "Facebook is asking for login or an identity check — the removal could not be confirmed.",
          "facebook_checkpoint");
        return;
      }

      if (!(await recoverToSellingPage("delayed_proof_start"))) return;

      // Search-assist first (v2.1.78, header note 38): a
      // card the search renders is present, full stop; only
      // the settled scan may still conclude absence.
      await searchAssistRender(() =>
        findListingCards().length > 0 || findListingCardsByTitle().length > 0,
        { deleteChain: true });
      if (scanSearchPath === "none") await settleSellingListPatient354();
      const strict = findListingCards();
      const titleOnly = strict.length ? [] : findListingCardsByTitle();
      const foundCount = strict.length + titleOnly.length;
      const tries = (Number(dp.tries) || 0) + 1;
      recordStepNote("Delete", "delete_delayed_proof",
        `check ${tries}/2 on a fresh page load after a wait: strict:${strict.length} title:${titleOnly.length} search:${scanSearchPath} assist:${scanAssistStage} card:${scanCardState}`,
        String(foundCount));

      // Verdict (v2.1.167): the pure decider holds the
      // table — "still present" only on an identity-grade
      // (strict) card; title-only cards may be a same-title
      // twin and can no longer fail the delete.
      const verdict367 = delayedProofVerdict367(
        strict.length, titleOnly.length, tries);

      if (verdict367 === "absent") {
        if (!(await recoverToSellingPage("delayed_proof_verdict"))) return;
        if (!sellingPageRendered() || !sellingSettle354.settled) { // [LOCATOR-354-PROOF-GATE]
          await fail(
            "The Selling page didn't finish loading, so the removal could not be confirmed. The listing may still be live — try Remove again.",
            "delete_unproven");
          return;
        }
        await cdpDetach();
        say("Listing deleted on Facebook ✓", "#15803d");
        await report("AUTOLAUNCH_JOB_DELETED", {});
        return;
      }

      if (verdict367 === "twin") {
        // The identity scan is clean across the proof's
        // checks and only same-title cards remain: the
        // delete succeeded and the remaining card is a
        // twin. Say so in the diag — never fail this as
        // not removed.
        recordStepNote("Delete", "delete_delayed_proof",
          `check ${tries}/2 verdict: deleted; title-only twin remains (strict:0 title:${titleOnly.length} search:${scanSearchPath} assist:${scanAssistStage} card:${scanCardState})`,
          "0");
        if (!(await recoverToSellingPage("delayed_proof_verdict"))) return;
        await cdpDetach();
        say("Listing deleted on Facebook ✓", "#15803d");
        await report("AUTOLAUNCH_JOB_DELETED", {});
        return;
      }

      if (verdict367 === "recheck") {
        try {
          const cur = await chrome.storage.local.get(["current_posting_job"]);
          const j = cur && cur.current_posting_job;
          if (j && j.queueId === queueId) {
            j.deleteDelayedProof = { armedAt: Date.now(), tries };
            await chrome.storage.local.set({ current_posting_job: j });
          }
        } catch (e) { /* the reload below simply ends this attempt */ }
        say(strict.length
          ? "Still listed — Facebook is taking its time dropping it. One more check in about a minute…"
          : "This listing's card is gone — one more check in about a minute to be certain…");
        await sleep(600);
        try { window.location.reload(); } catch (e) { /* no-op */ }
        return;
      }

      await fail("Clicked Delete and waited, checking twice on fresh page loads — the listing is still on your selling page, NOT removed.",
        "delete_not_verified");
    } catch (err) {
      console.error("[AutoLaunch] delayed delete proof error:", err);
      await fail("Unexpected error while confirming the removal: " + (err && err.message ? err.message : "unknown"));
    }
  }

  async function runDeleteProof() {
    try {
      sayJobStart("Confirming the removal on a fresh page load");
      await sleep(3000); // let the selling page render

      const pageText = (document.body.innerText || "").toLowerCase();
      if (window.location.href.includes("/login") ||
          pageText.includes("checkpoint") ||
          pageText.includes("confirm your identity") ||
          pageText.includes("log in to facebook")) {
        await fail(
          "Facebook is asking for login or an identity check — the removal could not be confirmed.",
          "facebook_checkpoint");
        return;
      }

      if (!(await recoverToSellingPage("proof_start"))) return;

      const title = `${car.year || ""} ${car.make || ""} ${car.model || ""}`.trim() || "vehicle";
      // Search-assist first (v2.1.78, header note 38): a
      // card the search renders is present, full stop; only
      // the settled scan may still conclude absence.
      await searchAssistRender(() =>
        findListingCards().length > 0 || findListingCardsByTitle().length > 0,
        { deleteChain: true });
      if (scanSearchPath === "none") await settleSellingListPatient354();
      const strict = findListingCards();
      const titleOnly = strict.length ? [] : findListingCardsByTitle();
      const found = strict[0] || titleOnly[0] || null;
      recordStepNote("Delete", "delete_fresh_proof",
        `strict:${strict.length} title:${titleOnly.length} on a fresh page load search:${scanSearchPath} assist:${scanAssistStage} card:${scanCardState}`,
        String(strict.length));

      if (!found) {
        // The verdict gate (v2.1.16): "absent" only counts from a
        // Selling page that actually rendered. Drifted tab -> go
        // back and restart; unrendered list -> unproven, not gone.
        if (!(await recoverToSellingPage("proof_verdict"))) return;
        if (!sellingPageRendered() || !sellingSettle354.settled) { // [LOCATOR-354-PROOF-GATE]
          await fail(
            "The Selling page didn't finish loading, so the removal could not be confirmed. The listing may still be live — try Remove again.",
            "delete_unproven");
          return;
        }
        await cdpDetach();
        say("Listing deleted on Facebook ✓", "#15803d");
        await report("AUTOLAUNCH_JOB_DELETED", {});
        return;
      }

      const foundText = (found.textContent || "").toLowerCase();
      if (/being reviewed|under review|in review/.test(foundText)) {
        await fail(
          `Facebook is still reviewing the ${title} listing, and a listing under review can't be removed — it is still live. Try Remove again once the review clears.`,
          "delete_blocked_under_review");
        return;
      }

      // Still listed, no review hold: one genuine second attempt.
      // deleteProofDone makes that attempt's success report
      // directly — no second reload, no loop.
      try {
        const cur = await chrome.storage.local.get(["current_posting_job"]);
        const j = cur && cur.current_posting_job;
        if (j && j.queueId === queueId) {
          j.deleteProofDone = true;
          await chrome.storage.local.set({ current_posting_job: j });
        }
      } catch (e) { /* runDeleteListing's own checks still guard */ }
      recordStepNote("Delete", "delete_second_attempt",
        "listing still present on a fresh load — deleting again", "");
      await runDeleteListing();
    } catch (err) {
      console.error("[AutoLaunch] delete proof error:", err);
      await fail("Unexpected error while confirming the removal: " + (err && err.message ? err.message : "unknown"));
    }
  }

  // Share edition of recoverToSellingPage (v2.1.55): same bounded
  // self-navigation back to the Selling page, share-worded
  // evidence and failure — the delete helper's wording ("the
  // removal was NOT confirmed") would lie about a share.
  async function recoverToSellingPageForShare(stage) {
    if (onSellingPage()) return true;
    let n = 0;
    try {
      const cur = await chrome.storage.local.get(["current_posting_job"]);
      const j = cur && cur.current_posting_job;
      if (j && j.queueId === queueId) {
        n = (j.shareNavRecoveries || 0) + 1;
        j.shareNavRecoveries = n;
        await chrome.storage.local.set({ current_posting_job: j });
      }
    } catch (e) { /* the counter is best-effort */ }
    recordStepNote("Share", "share_wrong_page",
      `stage:${stage} url:${window.location.href.slice(0, 80)} recovery:${n}`, String(n));
    if (n > 3) {
      await fail(
        "The helper's tab kept leaving the Selling page, so the share was NOT confirmed. The listing was not shared — try the Share button again.",
        "share_wrong_page");
      return false;
    }
    say("Returning to your Selling page to finish the share…");
    await sleep(400);
    try { window.location.href = "https://www.facebook.com/marketplace/you/selling"; } catch (e) { /* no-op */ }
    return false;
  }

  // The share DIALOG phase (v2.1.56, header note 30), factored
  // out of runShareListing so the harness can drive it directly:
  // identity gate FIRST, details text SECOND, destination +
  // confirm LAST. No path through here can click a confirm (or
  // a completing destination) before the dialog has proven it
  // is this car's dialog and the details text is sitting in its
  // composer. Returns true when the share completed (reported
  // here), false when the job was failed here.
  async function driveShareDialog(dlg) {
    // Identity gate on the dialog as opened.
    let verdict = shareIdentityVerdict(dlg);
    if (verdict.status === "mismatch") {
      recordStepNote("Share", "share_target_mismatch",
        shareIdentityDetail(verdict).slice(0, 200), "0", dlg);
      dismissShareDialog(dlg);
      await fail(
        "Facebook's share dialog was for a different listing (" +
          shareIdentityDetail(verdict) + ") — nothing was shared.",
        "share_target_mismatch");
      return false;
    }
    recordStepNote("Share",
      verdict.status === "match" ? "share_identity_verified" : "share_identity_unreadable",
      shareIdentityDetail(verdict).slice(0, 200),
      verdict.status === "match" ? "1" : "");

    // Details text: the job must carry it, and the dialog must
    // take it — placed BEFORE any destination click, because a
    // destination click can complete the share on some layouts.
    if (!String(shareText || "").trim()) {
      recordStepNote("Share", "share_text_missing",
        "the queue row carried no share_text — a bare share is not acceptable", "0", dlg);
      dismissShareDialog(dlg);
      await fail(
        "This share carried no vehicle details text, so nothing was shared. Queue the share again from the app to pick up the details.",
        "share_text_unplaced");
      return false;
    }
    let activeDlg = dlg;
    let placedDlg = await placeShareText();
    let textPlaced = !!placedDlg;
    if (textPlaced) {
      activeDlg = placedDlg;
      recordStepNote("Share", "share_text_placed",
        `${String(shareText).length} chars placed in the share composer`, "1");
    }

    // Destination: choose the FEED when the dialog offers a
    // choice. Some share sheets also complete on the
    // destination click itself — dialog gone = shared, but only
    // when the details text was already placed above.
    const feedOpt = findShareFeedOption(dlg);
    if (feedOpt) {
      realisticClick(feedOpt);
      recordStepNote("Share", "share_feed_option_clicked",
        normText(feedOpt.textContent).slice(0, 60), "", feedOpt);
      await sleep(1200);
      if (!findShareDialog() && !openShareDialogs().length) {
        if (checkpointShowing()) {
          await fail("Facebook showed an identity check during the share.",
            "facebook_checkpoint");
          return false;
        }
        if (!textPlaced) {
          // The click closed the share UI with no details in
          // it — never claim that as a good share.
          recordStepNote("Share", "share_text_unplaced",
            "the share UI closed on the destination click before the details text could be placed", "0");
          await fail(
            "Facebook closed the share before the vehicle details could be added, so the share was NOT marked shared. Check your feed, then share again.",
            "share_text_unplaced");
          return false;
        }
        recordStepNote("Share", "share_completed",
          "dialog closed after the feed destination click, details text placed", "1");
        say("Shared to your feed ✓", "#15803d");
        await report("AUTOLAUNCH_JOB_SHARED", {});
        return true;
      }
      // The dialog that reaches the confirm — the same element
      // transitioned to the feed composer, a fresh one, or one
      // STACKED over the share sheet (v2.1.57: the topmost
      // share dialog is the one that counts) — is re-gated, and
      // the details text must be placed in the CURRENT dialog
      // stack: a placement in a composer the transition
      // replaced no longer counts.
      const dlg2 = lastShareDialog() || findShareDialog() || activeDlg;
      verdict = shareIdentityVerdict(dlg2);
      if (verdict.status === "mismatch") {
        recordStepNote("Share", "share_target_mismatch",
          shareIdentityDetail(verdict).slice(0, 200), "0", dlg2);
        dismissShareDialog(dlg2);
        await fail(
          "Facebook's share dialog was for a different listing (" +
            shareIdentityDetail(verdict) + ") — nothing was shared.",
          "share_target_mismatch");
        return false;
      }
      placedDlg = await placeShareText();
      textPlaced = !!placedDlg;
      if (textPlaced) {
        activeDlg = placedDlg;
        recordStepNote("Share", "share_text_placed",
          `${String(shareText).length} chars in the composer at the confirm step`, "1");
      }
      dlg = dlg2;
    }
    if (!textPlaced) {
      recordStepNote("Share", "share_text_unplaced",
        "no editable in the share dialog stack took the details text — " +
        "the stack's contents ride the share_composer_diag notes after this one",
        "0", activeDlg);
      recordShareComposerDiag();
      dismissShareDialog(activeDlg);
      await fail(
        "Facebook's share dialog had nowhere to put the vehicle details, so nothing was shared.",
        "share_text_unplaced");
      return false;
    }

    // Dealership @mention tag (v2.1.59, header note 33):
    // best-effort garnish on the proven details text. The
    // attempt is fully fail-open — every failure inside it
    // restores the details-only text and notes what the
    // typeahead offered — so the confirm below runs on
    // either the tagged or the proven untagged composer,
    // and the share's outcome never depends on the tag.
    await tryShareDealershipTag();

    // The confirm lives in the composer's dialog when the
    // text landed in a stacked one; fall back to the rest of
    // the dialog stack, topmost first.
    let confirmDlg = activeDlg;
    let confirmBtn = findShareConfirmButton(confirmDlg);
    if (!confirmBtn) {
      const stack = openShareDialogs().slice().reverse();
      for (const d of stack) {
        if (d === confirmDlg) continue;
        const b = findShareConfirmButton(d);
        if (b) { confirmBtn = b; confirmDlg = d; break; }
      }
    }
    if (!confirmBtn) {
      recordStepNote("Share", "share_dialog_dump",
        describeOpenDialogs(), "0");
      await fail("Facebook's share dialog offered no Post/Share button to confirm with — the listing was NOT shared.",
        "share_confirm_not_found");
      return false;
    }
    recordStepNote("Share", "share_confirm_found",
      `confirm "${normText(confirmBtn.textContent)}" located`, "", confirmBtn);
    // Click-target audit (the delete confirm's v2.1.17
    // discipline): never fire the confirming click at
    // coordinates whose topmost element is something else.
    const cr = confirmBtn.getBoundingClientRect();
    const cx = Math.round(cr.left + cr.width / 2);
    const cy = Math.round(cr.top + cr.height / 2);
    const topEl = document.elementFromPoint(cx, cy);
    const topOk = !!topEl && (topEl === confirmBtn ||
      (typeof confirmBtn.contains === "function" && confirmBtn.contains(topEl)) ||
      (typeof topEl.contains === "function" && topEl.contains(confirmBtn)));
    recordStepNote("Share", "share_confirm_click_target",
      `at (${cx},${cy}): ${topEl
        ? topEl.tagName + " " + String(topEl.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40)
        : "(nothing)"} — aligned:${topOk}`,
      topOk ? "1" : "0");
    if (!topOk) {
      await fail("Something was covering Facebook's share confirmation, so the click was withheld — the listing was NOT shared.",
        "share_confirm_occluded");
      return false;
    }
    realisticClick(confirmBtn);
    recordStepNote("Share", "share_confirm_clicked",
      "strategy realistic", "", confirmBtn);

    // Honest success signal: DIALOG COMPLETION. The dialog must
    // close after the confirm; one still open when the bounded
    // wait ends means Facebook wants something else (a caption
    // decision, an error) — not a share this helper may claim.
    const t0 = Date.now();
    let closed = false;
    while (Date.now() - t0 < 12000) {
      await sleep(600);
      if (checkpointShowing()) {
        await fail("Facebook showed an identity check during the share.",
          "facebook_checkpoint");
        return false;
      }
      if (!isVisibleEl(confirmDlg) || !findShareDialog()) { closed = true; break; }
    }
    if (!closed) {
      recordStepNote("Share", "share_dialog_dump",
        describeOpenDialogs(), "0");
      await fail("Facebook's share dialog stayed open after confirming — the share was NOT confirmed, so nothing was marked shared.",
        "share_unverified");
      return false;
    }
    recordStepNote("Share", "share_completed",
      "share dialog closed after the confirm click", "1");
    say("Shared to your feed ✓", "#15803d");
    await report("AUTOLAUNCH_JOB_SHARED", {});
    return true;
  }

  // SHARE TO FEED (v2.1.55, header note 29): find this car's
  // listing on the Selling page with the delete flow's strict
  // matcher, click the card's OWN Share button — its label
  // verified against the job before the click (v2.1.57,
  // header note 31) — and share it to the user's personal
  // feed through Facebook's share dialog. Success is
  // reported (AUTOLAUNCH_JOB_SHARED) only when the dialog
  // COMPLETES — closes after the confirming click. The
  // listing itself is never modified and the car's posted
  // stamp is never touched.
  async function runShareListing() {
    try {
      sayJobStart("Sharing your listing to your feed");
      await sleep(3000); // let the selling page render

      const pageText = (document.body.innerText || "").toLowerCase();
      if (window.location.href.includes("/login") ||
          pageText.includes("checkpoint") ||
          pageText.includes("confirm your identity") ||
          pageText.includes("log in to facebook")) {
        await fail(
          "Facebook is asking for login or an identity check — the listing was NOT shared. Sign in normally in this browser, then share it again.",
          "facebook_checkpoint");
        return;
      }

      if (!(await recoverToSellingPageForShare("attempt_start"))) return;

      const title = `${car.year || ""} ${car.make || ""} ${car.model || ""}`.trim() || "vehicle";
      if (!car.price) {
        // Strict matching needs the price — without it there is
        // no safe way to tell this car from a twin. Share nothing.
        recordStepNote("Share", "share_price_unavailable",
          "no price on the job payload — a strict title+price match is impossible", "");
        await fail(
          `Could not verify the exact ${title} listing (no price to match it by) — nothing was shared.`,
          "listing_not_found");
        return;
      }

      say(`Looking for your ${title} listing…`);
      // Search-assist first (v2.1.78, header note 38): the
      // list's own search renders the target card; the settle
      // remains the fallback when search yields nothing.
      await searchAssistRender(() =>
        findListingCards().length > 0 || findListingCardsByTitle().length > 0);
      if (scanSearchPath === "none") await settleSellingList();
      const cards = findListingCards();
      recordStepNote("Share", "share_match_scan",
        `strict matches: ${cards.length} for ${title} @ $${Number(car.price).toLocaleString()} vis:${settleVisibility.state || "unknown"} search:${scanSearchPath} assist:${scanAssistStage} card:${scanCardState}`,
        String(cards.length));
      if (!cards.length) {
        await fail(
          `Could not find the ${title} listing on your selling page — nothing was shared. It may have been removed.`,
          settleNotFoundReason());
        return;
      }
      if (cards.length > 1) {
        await fail(
          `Found ${cards.length} listings matching ${title} at that price — sharing none rather than risk the wrong car. Share the right one from Facebook's Your listings page.`,
          "listing_ambiguous");
        return;
      }

      const card = cards[0];
      say("Found it — opening its share dialog…");
      try { card.scrollIntoView({ block: "center" }); } catch (e) {}
      await sleep(600);
      await humanPause();

      // THE CARD'S OWN SHARE BUTTON (v2.1.57, header note 31):
      // the 2.1.56 runner opened the card's ⋯ menu and clicked
      // the first generic "Share" a document-wide search
      // offered — which was the NEXT card's per-card Share
      // button (the Beetle's menu contains no Share entry at
      // all; every card's dedicated Share button names its own
      // listing in its aria-label). The button is now found
      // inside the strictly matched card — climbing only
      // through wrappers that still hold exactly one strict
      // match, the listingMenuButton discipline — and its
      // label is verified against the job BEFORE anything is
      // clicked: a label naming this car proceeds; a bare
      // "Share" inside the card proceeds on containment; a
      // label naming a DIFFERENT car aborts
      // share_target_mismatch with the label as evidence. The
      // clicked button's label is recorded in share_button_found.
      const found = findCardShareButton(card);
      if (!found) {
        recordStepNote("Share", "share_button_not_found",
          "no Share button in the matched card or its single-listing wrappers", "0", card);
        await fail("Found the listing but not its Share button — nothing was shared.",
          "share_item_not_found");
        return;
      }
      recordStepNote("Share", "share_button_found",
        `aria-label "${found.label}"; verdict ${found.verdict}; depth ${found.depth}`.slice(0, 200),
        "", found.el);
      if (found.verdict === "mismatch") {
        recordStepNote("Share", "share_target_mismatch",
          `the card's Share button names a different listing ("${found.label}") — expected ${title}`.slice(0, 200),
          "0", found.el);
        await fail(
          `The listing card's Share button was for a different vehicle (${found.label}) — nothing was shared.`,
          "share_target_mismatch");
        return;
      }

      say("Sharing the listing to your feed…");
      await humanPause();
      realisticClick(found.el);
      recordStepNote("Share", "share_button_clicked",
        "strategy realistic", "", found.el);
      let dlg = await pollForShareDialog(4000);
      if (!dlg.dialog) {
        await cdpClickEl(found.el); // trusted click fallback, as elsewhere
        recordStepNote("Share", "share_button_clicked",
          "strategy cdpClick (fallback — no dialog after the realistic click)", "", found.el);
        dlg = await pollForShareDialog(5000);
      }
      if (!dlg.dialog) {
        recordStepNote("Share", "share_dialog_dump",
          describeOpenDialogs(), "0");
        await fail("Facebook's share dialog did not appear — the listing was NOT shared.",
          "share_dialog_not_found");
        return;
      }
      recordStepNote("Share", "share_dialog_found",
        `dialog located after poll ${dlg.elapsed}ms`, "");
      // The dialog phase: identity gate, details text,
      // destination, confirm — in that order, and the phase
      // itself reports or fails the job.
      await driveShareDialog(dlg.dialog);
    } catch (err) {
      console.error("[AutoLaunch] share error:", err);
      await fail("Unexpected error while sharing the listing: " + (err && err.message ? err.message : "unknown"), "share_error");
    }
  }

  // ---- price update flow (v2.1.62, header note 35) ------
  // [PURE-PRICE-UPDATE-BEGIN] — extracted and unit-exercised
  // by the test harness; keep free of DOM/chrome references.
  // The price-update plan: validates the job's price payload
  // once, up front, and derives the two strict-match car
  // shapes — the listing as it stands (FROM price) and as it
  // must read after the edit (TO price). Any payload defect
  // fails the plan before anything on the page is touched.
  function priceUpdatePlan(jobLike) {
    const car = (jobLike && jobLike.car) || null;
    const fromRaw = Number(jobLike && jobLike.updateFromPrice);
    const fromPrice = isFinite(fromRaw) && fromRaw > 0 ? fromRaw : null;
    const toPrice = Number(jobLike && jobLike.updateToPrice);
    if (!car || !car.year || !car.make || !car.model) {
      return { ok: false, reason: "price_update_job_incomplete" };
    }
    // §4E (v2.1.130, header note 54): the TO price is the
    // payload; the FROM price is evidence. A missing or
    // already-equal FROM no longer invalidates the job —
    // the listing may read anything when the editor opens
    // it, and identity (VIN/stock), not the price, decides
    // whether it is this car. fromCar keeps a usable shape
    // for the scan probes: the FROM price when there is
    // one, else the TO price (the strict probe then simply
    // reads as the at-target probe).
    if (!isFinite(toPrice) || toPrice <= 0) {
      return { ok: false, reason: "price_update_payload_invalid" };
    }
    return {
      ok: true,
      fromPrice,
      toPrice,
      fromCar: Object.assign({}, car, { price: fromPrice != null ? fromPrice : toPrice }),
      toCar: Object.assign({}, car, { price: toPrice })
    };
  }

  // [PURE-IDENTITY-330-BEGIN] — extracted and unit-exercised
  // by the test harness; keep free of DOM/chrome references.
  // §4E identity (v2.1.130, header note 54): does this text
  // prove it belongs to this car? AutoLaunch descriptions
  // carry the car's own "VIN: …" and "Stock #: …" lines, so
  // a listing's text names its car. Verdicts:
  //   "vin" / "stock" — proven this car, via that anchor;
  //   "wrong"         — a DIFFERENT car's VIN was read, or
  //                     (authoritative text only) a stock
  //                     line naming a different stock;
  //   "unreadable"    — neither anchor present.
  // The price in the text is never consulted.
  function listingIdentityInText(text, carLike, authoritative) {
    const t = String(text == null ? "" : text).toUpperCase();
    const vinWant = String((carLike && carLike.vin) || "")
      .trim().toUpperCase();
    const stockRaw = carLike
      ? (carLike.stock_num != null ? carLike.stock_num : carLike.stock_number)
      : null;
    const stockWant = String(stockRaw == null ? "" : stockRaw)
      .trim().toUpperCase();
    if (vinWant) {
      if (t.includes(vinWant)) return { verdict: "vin", via: "vin" };
      const vinHits = t.match(/\b[A-HJ-NPR-Z0-9]{17}\b/g) || [];
      if (vinHits.length) return { verdict: "wrong", via: "vin" };
    }
    if (stockWant) {
      const stockHits = [];
      const re = /STOCK\s*#?\s*:?\s*([A-Z0-9][A-Z0-9\-]{1,})/g;
      let m;
      while ((m = re.exec(t)) !== null) stockHits.push(m[1]);
      if (stockHits.some(h => h === stockWant)) {
        return { verdict: "stock", via: "stock" };
      }
      if (stockHits.length && authoritative) {
        return { verdict: "wrong", via: "stock" };
      }
      if (stockHits.length && !vinWant) {
        return { verdict: "unreadable", via: null };
      }
    }
    if (!vinWant && !stockWant) return { verdict: "unreadable", via: null };
    if (vinWant && !(t.match(/\b[A-HJ-NPR-Z0-9]{17}\b/g) || []).length) {
      return { verdict: "unreadable", via: null };
    }
    return { verdict: "unreadable", via: null };
  }
  // [PURE-IDENTITY-330-END]
  // [PURE-PRICE-IDENTITY-403-BEGIN] — extracted and
  // unit-exercised by the test harness; keep free of
  // DOM/chrome references (plain values in, plain values
  // out).
  // Price-update identity (v2.1.208; Matthew, 2026-12-28):
  // a price change is aimed the way §4E aims everything
  // else — by the car's identity (vehicle name, VIN, stock
  // number, or the VIN's stored listing ID), NEVER by the
  // price the listing happens to show. A candidate card's
  // price rides these descriptors as evidence only and is
  // never consulted: a listing whose displayed price has
  // drifted from the job's update_from_price is still this
  // car when its identity checks out, and the editor then
  // sets the TO price whatever the field reads (the editor
  // phase's §4E gate has ruled that way since v2.1.130;
  // this block extends the same discipline to the
  // Selling-page scan that finds the card, the way
  // [DELETE-PRICE-FREE-389] did for deletes in v2.1.189).
  // Cards arrive as plain descriptors:
  //   { titleOk, identity, listingId, price }
  // identity is listingIdentityInText's verdict on the
  // card's own text ("vin" | "stock" | "wrong" |
  // "unreadable"). On the Selling page a card's text
  // normally carries neither anchor (cards print no VIN
  // or stock line), so the live narrowing usually rests
  // on the memory ID and the stock-filtered render — this
  // decider rules the cases the text CAN settle and
  // answers "none" for the rest.
  // Rulings:
  //   adopt     — exactly one title card is identity-proven
  //               (the memory ID names it, or exactly one
  //               carries this car's VIN/stock anchor);
  //   ambiguous — two or more title cards carry this car's
  //               own anchor (duplicate posts of one car):
  //               refuse rather than guess, as rung 2's
  //               multiple-VIN-match ruling does;
  //   none      — identity settles nothing here; the caller
  //               tries its next rung (stock render,
  //               locator) or keeps today's outcome.
  function priceIdentityNarrow403(cards, memoryId) {
    const list = Array.isArray(cards) ? cards : [];
    const pool = [];
    list.forEach((c, i) => { if (c && c.titleOk === true) pool.push(i); });
    if (!pool.length) return { kind: "none" };
    const mem = memoryId != null ? String(memoryId) : "";
    if (mem) {
      const byId = pool.filter(i =>
        String(list[i].listingId || "") === mem);
      if (byId.length === 1) {
        return { kind: "adopt", index: byId[0], via: "memory" };
      }
      if (byId.length > 1) return { kind: "ambiguous", via: "memory" };
    }
    const proven = pool.filter(i =>
      list[i].identity === "vin" || list[i].identity === "stock");
    if (proven.length === 1) {
      return { kind: "adopt", index: proven[0], via: list[proven[0]].identity };
    }
    if (proven.length > 1) return { kind: "ambiguous", via: "identity" };
    return { kind: "none" };
  }
  // Rung 2 nomination for the price flow when no FROM
  // price may key it (v2.1.208): title-proven cards with a
  // listing ID, deduped by ID, capped — the
  // locatorCandidates354 shape WITHOUT its price equality,
  // because under Matthew's rule the displayed price is
  // not evidence of identity in either direction. The VIN
  // read (decideLocator354, unchanged) remains the only
  // conviction: nomination never adopts, it only queues a
  // card for its description to be read.
  function locatorCandidatesByTitle403(cards) {
    const seen = new Set();
    const out = [];
    for (const c of Array.isArray(cards) ? cards : []) {
      if (!c || c.titleOk !== true) continue;
      if (typeof c.listingId !== "string" || !c.listingId) continue;
      if (seen.has(c.listingId)) continue;
      seen.add(c.listingId);
      out.push({ listingId: c.listingId, price: null });
      if (out.length >= LOCATOR354_MAX_CANDIDATES) break;
    }
    return out;
  }
  // [PURE-PRICE-IDENTITY-403-END]
  // [PURE-LOCATOR-354-BEGIN] — extracted and unit-exercised
  // by the test harness; keep free of DOM/chrome references
  // (values in, values out).
  // The fallback locator (v2.1.154, header note 94): when
  // the stock-number search (rung 1) finds nothing, the
  // flows collect title+price candidates off the settled
  // Selling list, open each one, and read the VIN in its
  // description. These deciders rule on those reads.
  // Identity is the VIN and only the VIN: a candidate is
  // adopted on exact VIN equality, twins are told apart
  // by it, and a candidate set that yields no VIN
  // evidence fails safe with a named condition — title
  // and price nominate, they never convict.
  const LOCATOR354_MAX_CANDIDATES = 4;
  // Candidate nomination: title-proven cards (titleOk is
  // the caller's listingTitleMatches verdict on the
  // card's text) whose displayed price equals the
  // listing's current known price, deduped by listing
  // ID, capped. No known price nominates nobody — rung
  // 2 cannot form without its price key.
  function locatorCandidates354(cards, knownPrice) {
    const price = Number(knownPrice);
    if (!isFinite(price) || price <= 0) return [];
    const seen = new Set();
    const out = [];
    for (const c of Array.isArray(cards) ? cards : []) {
      if (!c || c.titleOk !== true) continue;
      if (typeof c.listingId !== "string" || !c.listingId) continue;
      if (Number(c.price) !== price) continue;
      if (seen.has(c.listingId)) continue;
      seen.add(c.listingId);
      out.push({ listingId: c.listingId, price: Number(c.price) });
      if (out.length >= LOCATOR354_MAX_CANDIDATES) break;
    }
    return out;
  }
  // The ruling over the candidate reads. reads carry
  // {listingId, readOk, vin} — readOk separates "read,
  // no VIN in the text" from "never read" (the
  // reconcileReadListing336 contract). While reads are
  // outstanding the ruling is "wait": a second listing
  // carrying the same VIN (a duplicate post of the same
  // car) must be able to surface, so adoption waits for
  // the full set to be read.
  function decideLocator354(obs) {
    const o = obs || {};
    const vinWant = String(o.vin || "").trim().toUpperCase();
    const reads = Array.isArray(o.reads) ? o.reads : [];
    const total = Number(o.totalCandidates) || 0;
    if (!vinWant) {
      return { state: "fail", condition: "locator_no_vin_evidence" };
    }
    const matches = reads.filter(r => r && r.readOk === true &&
      r.vin && String(r.vin).trim().toUpperCase() === vinWant);
    if (matches.length >= 2) {
      return { state: "fail", condition: "locator_multiple_vin_matches" };
    }
    if (matches.length === 1 && reads.length >= total) {
      return { state: "act", listingId: matches[0].listingId };
    }
    if (reads.length < total) return { state: "wait" };
    if (total === 0) return { state: "absent" };
    const noEvidence = reads.some(r => !r || r.readOk !== true || !r.vin);
    if (noEvidence) {
      return { state: "fail", condition: "locator_no_vin_evidence" };
    }
    return { state: "fail", condition: "locator_no_vin_match" };
  }
  // Verify's candidate order (v2.1.154): the shared
  // rung-2 price key reaches verify as an ORDER, not a
  // filter — candidates whose card price equals the
  // stamp price are read first, but every title
  // candidate is still read before any absence may be
  // concluded (verify's own rule since v2.1.142: a
  // listing live at a moved price is present, and only
  // a VIN read may rule it out).
  function locatorOrderVerify354(cards, knownPrice) {
    const price = Number(knownPrice);
    const list = Array.isArray(cards) ? cards.slice() : [];
    if (!isFinite(price) || price <= 0) return list.slice(0, 3);
    const hit = list.filter(c => c && Number(c.price) === price);
    const rest = list.filter(c => !(c && Number(c.price) === price));
    return hit.concat(rest).slice(0, 3);
  }
  // The patient settle reducer for the listing flows'
  // own scans (v2.1.154): the reconcile sweep's 337
  // discipline on the flows' card census. One step per
  // scan check, fed {rendered, emptyProven, census}. A
  // check settles the scan only when the page has PROVEN
  // itself rendered and the census then holds across 3
  // consecutive unchanged checks. A zero census settles
  // ONLY on a proven-empty page — an unproven zero never
  // settles, however long it sits there; the driver's
  // bound ends the scan unsettled instead, and an
  // unsettled scan may not conclude "not found".
  function sellingSettleStep354(state, sample) {
    const prev = state || {};
    const smp = sample || {};
    const s = {
      checks: (Number(prev.checks) || 0) + 1,
      stable: 0,
      lastCensus: prev.lastCensus != null ? prev.lastCensus : null,
      settled: false,
      reason: ""
    };
    if (!smp.rendered) { s.reason = "unrendered"; return s; }
    const census = Number(smp.census) || 0;
    if (s.lastCensus !== null && census === s.lastCensus) {
      s.stable = (Number(prev.stable) || 0) + 1;
    } else { s.stable = 0; s.lastCensus = census; }
    const zero = census === 0;
    if (zero && !smp.emptyProven) { s.reason = "zero-unproven"; return s; }
    if (s.stable >= 3) {
      s.settled = true;
      s.reason = zero ? "empty-proven" : "stable";
      return s;
    }
    s.reason = zero ? "empty-stabilizing" : "stabilizing";
    return s;
  }
  // The delete banner's projected settle (v2.1.154):
  // the finish banner must state the row's ACTUAL
  // outcome. The worker's settle order for a delete
  // failure is: env-defer first (a corroborated
  // starvation note — the row returns to pending, no
  // budget burned), then the one list_never_grew
  // auto-retry (its eligibility projected at claim time
  // as deleteSettle354, from the worker's own verdict
  // inputs), then terminal. This decider mirrors that
  // order on the facts the content side holds at fail
  // time; the failed suffix is today's sentence, byte
  // for byte.
  const DELETE_BANNER_FAILED_354 =
    " This car was marked FAILED in your queue, not posted.";
  const DELETE_BANNER_DEFERRED_354 =
    " This car stays in your queue and will retry — it was NOT marked failed.";
  function decideDeleteBanner354(obs) {
    const o = obs || {};
    if (o.starved === true) {
      return { settle: "deferred", suffix: DELETE_BANNER_DEFERRED_354 };
    }
    if (o.reason === "list_never_grew" && o.neverGrewRetry === true) {
      return { settle: "deferred", suffix: DELETE_BANNER_DEFERRED_354 };
    }
    return { settle: "failed", suffix: DELETE_BANNER_FAILED_354 };
  }
  // [PURE-LOCATOR-354-END]

  // A Save control's commit text (v2.1.62): the edit form's
  // commit button reads Save / Update / Done (or carries one
  // of those as its label). Anything else — Cancel, Delete,
  // a bare icon — is not the commit.
  function editSaveButtonTextOk(text) {
    return /^(save|update|done|save changes|update listing)$/i
      .test(String(text || "").trim());
  }
  // [PURE-PRICE-UPDATE-END]

  // [PURE-SAVE-PICK-391-BEGIN] — extracted and unit-
  // exercised by the test harness; keep free of DOM/
  // chrome references. The Save hunt's ruling
  // (v2.1.191, header note 100): through 2.1.190 the
  // probe demanded the v2.1.62 exact label in a single
  // synchronous pass, and Facebook's current edit
  // dialog — whose commit control renders with a
  // longer label ("Save changes to listing" and kin)
  // and enables only after the field change registers
  // — failed every update_price attempt at
  // price_save_button_not_found. The ruling is now
  // tiered over plain descriptors: tier 2 is the exact
  // commit label, tier 1 a commit-word-leading label
  // of sane length; cancel/delete/discard kin are
  // never a commit at any tier. Among matches an
  // ENABLED control beats a disabled one, then the
  // higher tier, then dialog scope over form scope
  // over page scope, then document order.
  function editSaveButtonTier391(text) {
    const t = String(text || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!t) return 0;
    if (/cancel|delete|discard|remove/.test(t)) return 0;
    if (/^(save|update|done|save changes|update listing)$/.test(t)) return 2;
    if (/^(save|update|done)\b/.test(t) && t.length <= 40) return 1;
    return 0;
  }
  function pickEditSaveButton391(cands) {
    const list = Array.isArray(cands) ? cands : [];
    let best = -1, bestScore = null;
    for (let i = 0; i < list.length; i++) {
      const c = list[i] || {};
      const tier = editSaveButtonTier391(c.text);
      if (!tier) continue;
      const score = [
        c.disabled ? 0 : 1,
        tier,
        c.inDialog ? 2 : (c.inForm ? 1 : 0),
        -i
      ];
      if (!bestScore ||
          score[0] > bestScore[0] ||
          (score[0] === bestScore[0] && score[1] > bestScore[1]) ||
          (score[0] === bestScore[0] && score[1] === bestScore[1] &&
           score[2] > bestScore[2]) ||
          (score[0] === bestScore[0] && score[1] === bestScore[1] &&
           score[2] === bestScore[2] && score[3] > bestScore[3])) {
        best = i; bestScore = score;
      }
    }
    return best;
  }
  // [PURE-SAVE-PICK-391-END]
  // [PURE-MODEL-FILL-397-BEGIN] — extracted and unit-
  // exercised by the test harness; keep free of DOM/
  // chrome references. The blank ruling for the price
  // editor's vehicle fields (v2.1.197, header note
  // 103): a field reads BLANK when its read-back —
  // with the field's own label echo stripped —
  // carries no value. Facebook's combobox triggers
  // glue the label to the chosen value ("ModelSanta
  // Cruz"); an unset trigger shows the label alone.
  // A native select shows its placeholder ("Select",
  // "Choose…", "Select year"), a text input shows
  // "". Anything with real content past the label is
  // POPULATED and is never touched by the fill: a
  // present-but-wrong value is the identity gate's
  // business, not this one's.
  function editorFieldBlank397(rawValue, labelWords) {
    let t = normText(rawValue);
    if (!t) return true;
    if (/^(select|choose|pick)\b/.test(t)) return true;
    const labels = (Array.isArray(labelWords) ? labelWords : [labelWords])
      .map(w => normText(w)).filter(Boolean)
      .sort((a, b) => b.length - a.length);
    for (const lbl of labels) {
      if (t === lbl) return true;
      if (t.startsWith(lbl)) {
        t = t.slice(lbl.length).replace(/^[:\s]+/, "");
        break;
      }
    }
    if (!t) return true;
    if (/^(none|--|—|-)$/.test(t)) return true;
    return false;
  }
  // [PURE-MODEL-FILL-397-END]


  // [PURE-PRICE-COMMIT-BEGIN] — extracted and unit-exercised
  // by the test harness; keep free of DOM/chrome references.
  // The price editor's commit path (v2.1.100, header note
  // 53): the trusted CDP pipeline only when the debugger
  // session is live AND the identity-gated field is a real
  // text input — the shape Input.insertText drives exactly
  // like a keyboard. Anything else (no session, a
  // contenteditable, an unknown element) takes the
  // synthetic sequence this flow has always run.
  function priceCommitPath(cdpOk, fieldTag) {
    const tag = String(fieldTag || "").toUpperCase();
    return cdpOk === true && (tag === "INPUT" || tag === "TEXTAREA")
      ? "cdp" : "synthetic";
  }
  // [PURE-PRICE-COMMIT-END]

  // The Edit entry in an open listing menu — the delete
  // entry's twin (findDeleteMenuItem's discipline: menu
  // containers first, shortest label wins).
  function findEditMenuItem() {
    const clickables = Array.from(document.querySelectorAll(
      '[role="menuitem"], [role="option"], a, button, [role="button"], [tabindex]'
    ));
    const matches = clickables.filter(el => {
      if (!isVisibleEl(el)) return false;
      const t = normText(el.getAttribute("aria-label") || el.textContent);
      return /^edit( listing)?$/i.test(t);
    });
    if (!matches.length) return null;
    const inMenu = matches.filter(el =>
      el.closest('[role="menu"], [role="listbox"], [role="dialog"]'));
    return (inMenu.length ? inMenu : matches)
      .sort((a, b) => (a.textContent || "").length - (b.textContent || "").length)[0];
  }

  function priceFieldMeta(el) {
    const parts = [];
    try {
      if (el.id) {
        const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lab) parts.push(lab.textContent || "");
      }
    } catch (_) { /* label hunt is best-effort */ }
    let host = el;
    for (let d = 0; d < 4 && host; d++) {
      host = host.parentElement;
      if (host && /price/i.test(host.textContent || "") &&
          (host.textContent || "").length < 120) {
        parts.push(host.textContent || "");
        break;
      }
    }
    parts.push(el.getAttribute("aria-label") || "",
      el.getAttribute("placeholder") || "", el.name || "", el.id || "");
    return normText(parts.join(" "));
  }

  // The editor's price field: a visible input whose label /
  // aria / placeholder / neighbourhood says "price". Deliberately
  // NOT findAnyField — that helper early-returns on pages
  // without composer controls, and an edit page is exactly such
  // a page.
  function findPriceFieldInEditor(fromPrice) {
    const inputs = Array.from(document.querySelectorAll(
      'input:not([type="hidden"]), textarea, [contenteditable="true"]'
    )).filter(el => isVisibleEl(el));
    // Fast path first (v2.1.72): the price field is the one
    // input already showing the FROM price — a pure string
    // check per input. The label-meta scoring below runs a
    // document-wide label lookup PER INPUT and crawls on
    // Facebook's editor page (a live attempt burned its whole
    // budget inside this hunt, 2026-11-03).
    if (fromPrice) {
      for (const el of inputs) {
        if (moneyNumber(extractValue(el)) === fromPrice) return el;
      }
    }
    const scored = [];
    for (const el of inputs) {
      let score = 0;
      if (/price/i.test(priceFieldMeta(el))) score += 3;
      if (moneyNumber(extractValue(el)) != null) score += 1;
      if (score > 0) scored.push({ el, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.length ? scored[0].el : null;
  }

  function findEditSaveButton() {
    // v2.1.191 (header note 100): the descriptors ride
    // the pure picker — commit-word-leading labels now
    // match, and a not-yet-enabled commit stays
    // returnable with its disabled flag attached, so
    // the price flow's patient wait can watch it
    // enable. Dialog scope still beats form scope
    // beats page scope (the picker's ruling).
    const els = Array.from(document.querySelectorAll(
      'button, [role="button"], a, input[type="submit"]'
    )).filter(el => isVisibleEl(el));
    const cands = els.map(el => ({
      el,
      text: normText(el.getAttribute("aria-label") || el.value || el.textContent),
      disabled: !!el.disabled ||
        el.getAttribute("aria-disabled") === "true",
      inDialog: !!el.closest('[role="dialog"]'),
      inForm: !!el.closest("form")
    }));
    const pick = pickEditSaveButton391(cands);
    if (pick < 0) return null;
    const c = cands[pick];
    return { el: c.el, t: c.text, disabled: c.disabled };
  }
  // The price editor's patient Save hunt (v2.1.191,
  // header note 100): the dialog's commit may render —
  // or enable — only after the field change registers,
  // so the flow polls the picker for up to ~12s. An
  // enabled commit returns at once; on a genuine
  // absence the labels the probe could see ride back
  // with the verdict, so the failure files evidence
  // instead of a bare code.
  async function waitForEditSaveButton391(timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 12000);
    let seenLabels = [];
    for (;;) {
      const save = findEditSaveButton();
      if (save && !save.disabled) return { save, seenLabels };
      seenLabels = Array.from(document.querySelectorAll(
        'button, [role="button"], a, input[type="submit"]'
      )).filter(el => isVisibleEl(el))
        .map(el => normText(el.getAttribute("aria-label") ||
          el.value || el.textContent))
        .filter(Boolean).slice(0, 12);
      if (Date.now() >= deadline) return { save: null, seenLabels };
      await sleep(500);
    }
  }

  // ---- listing-ID memory (2.91 build, Design A) ------------------
  // The worker owns the VIN -> listing-ID map and rides the
  // entry on the job (listingMemory, unpacked at the top).
  // These helpers are the content side of the contract:
  // harvest an ID whenever a flow is provably standing on
  // the right listing, navigate straight to the editor when
  // an entry exists, and abandon the memory — clearing the
  // stored entry and falling back ONCE to the ordinary
  // listing phase — when a memory attempt does not land or
  // the editor phase fails under it. The editor identity
  // gates are untouched and remain the only authority on
  // whether a landed editor is really this car's listing.
  function parseListingIdFromItemHref(href) {
    const m = String(href || "").match(/\/marketplace\/item\/(\d{5,})/);
    return m ? m[1] : null;
  }
  // The editor URL the tab actually landed on: the ID rides
  // the path (…/marketplace/edit/listing/<id> and siblings).
  // The pattern is the same URL with the ID replaced by
  // "{id}" — what a later fast path re-aims at this car's
  // stored ID. A query-carried ID harvests the ID only; no
  // pattern can be built from it honestly.
  function parseEditorUrl(url) {
    const raw = String(url || "");
    const pathPart = raw.split(/[?#]/)[0];
    const m = pathPart.match(/\/(?:marketplace\/)?edit(?:\/listing)?\/(\d{5,})/);
    if (m) {
      const prefix = m[0].slice(0, m[0].length - m[1].length);
      return { id: m[1], pattern: pathPart.replace(m[0], prefix + "{id}") };
    }
    const q = raw.match(/[?&](?:listing_id|listingId|id)=(\d{5,})/);
    if (q) return { id: q[1], pattern: null };
    return null;
  }
  function sendListingId(listingId, editorUrlPattern) {
    try {
      chrome.runtime.sendMessage(
        { type: "AUTOLAUNCH_LISTING_ID", vin: car && car.vin,
          listingId, editorUrlPattern: editorUrlPattern || null },
        () => { void chrome.runtime.lastError; });
    } catch (e) { /* harvest is best-effort, never a gate */ }
  }
  function sendListingIdClear() {
    try {
      chrome.runtime.sendMessage(
        { type: "AUTOLAUNCH_LISTING_ID_CLEAR", vin: car && car.vin },
        () => { void chrome.runtime.lastError; });
    } catch (e) { /* the job-local fallback flag still stands */ }
  }
  // Harvest (b): the top of the editor phases — whatever
  // editor URL this tab landed on is a proven landing, so
  // its ID and pattern refresh the memory.
  function harvestListingIdFromEditorUrl() {
    try {
      const parsed = parseEditorUrl(window.location.href);
      if (parsed && parsed.id) sendListingId(parsed.id, parsed.pattern);
    } catch (e) { /* best-effort */ }
  }
  // Harvest (a): the post flow's Selling-page verify, where
  // the just-posted card was strictly matched — the card's
  // own descendant item link carries the listing ID.
  function noteListingIdFromCard(cardEl) {
    try {
      if (!cardEl || typeof cardEl.querySelector !== "function") return null;
      const a = cardEl.querySelector('a[href*="/marketplace/item/"]');
      if (!a) return null;
      const id = parseListingIdFromItemHref(
        (typeof a.getAttribute === "function" && a.getAttribute("href")) || a.href || "");
      if (id) sendListingId(id, null);
      return id || null;
    } catch (e) { /* best-effort */ return null; }
  }
  // Abandon a memory attempt: the stored entry is cleared
  // (background side) and this job is marked so no second
  // memory attempt ever runs for it; the phase marker is
  // reset so the ordinary listing phase owns the job from
  // here. The caller decides what runs next (the listing
  // body in this incarnation, or a navigation home whose
  // fresh incarnation routes to the listing phase).
  async function abandonListingNav(why) {
    sendListingIdClear();
    try {
      job.listingNav = { via: "memory", fallbackUsed: true };
      if (jobAction === "update_price") await setPriceUpdateStage("");
      else if (jobAction === "attach_video") await setAttachVideoStage("", {});
    } catch (_) { /* the in-memory flag above still stands */ }
    recordStepNote("listing_memory_fallback", why);
  }
  // The fast path, from the top of either listing phase.
  // Resolves true when the editor phase owns the flow (this
  // incarnation drove it after a soft navigation, or a hard
  // navigation destroyed this context and the editor page's
  // own incarnation routes by the armed stage marker);
  // false when the attempt did not land and the caller
  // should run its ordinary listing body.
  async function tryListingMemoryNav(kind) {
    if (!listingMemory || !listingMemory.listingId ||
        !listingMemory.editorUrlPattern) return false;
    if (job.listingNav) return false; // one attempt per job, ever
    const editorUrl = String(listingMemory.editorUrlPattern)
      .replace("{id}", String(listingMemory.listingId));
    if (!editorUrl || editorUrl.indexOf("{id}") >= 0) return false;
    job.listingNav = { via: "memory", at: new Date().toISOString() };
    // Arm the editor phase BEFORE navigating — the price
    // update's own discipline for the Edit click, unchanged.
    if (kind === "price") await setPriceUpdateStage("edit");
    else await setAttachVideoStage("edit", {});
    recordStepNote("listing_memory_nav", editorUrl.slice(0, 120));
    const startHref = window.location.href;
    try { window.location.href = editorUrl; } catch (e) {
      await abandonListingNav("nav_threw");
      return false;
    }
    // Soft-navigation watch (the Edit click's 2026-11-03
    // lesson): on a hard navigation this context is
    // destroyed and the awaits below never resume; if
    // execution continues, where the tab settles decides.
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      const href = window.location.href;
      if (/facebook\.com\/(marketplace\/edit|edit\/listing)/.test(href)) {
        recordStepNote("listing_memory_nav", "landed " + href.slice(0, 100));
        if (kind === "price") await runUpdatePriceEditor();
        else await runAttachVideoEditor();
        return true;
      }
      if (href !== startHref) {
        // The tab went somewhere that is not the editor
        // (a redirect home, a login wall, an error page).
        await abandonListingNav("landed_off_editor");
        return false;
      }
    }
    // The URL never moved at all: the assignment was
    // swallowed, or Facebook bounced straight back here.
    await abandonListingNav("nav_never_landed");
    return false;
  }
  // fail()'s Design A hook: an EDITOR-phase failure under a
  // live memory attempt converts to the one fallback instead
  // of a failed job. Returns true when it handled the
  // failure (the job continues on the Selling page, whose
  // fresh incarnation runs the listing phase with the
  // memory gone); false lets fail() proceed as always.
  async function tryListingMemoryFallback() {
    try {
      if (jobAction !== "update_price" && jobAction !== "attach_video") return false;
      if (!job.listingNav || job.listingNav.via !== "memory" ||
          job.listingNav.fallbackUsed) return false;
      const stage = jobAction === "update_price"
        ? (job.priceUpdate && job.priceUpdate.stage)
        : (job.attachVideo && job.attachVideo.stage);
      if (stage !== "edit") return false;
      recordStepNote("listing_memory_fallback", "editor phase failed via stored id");
      await abandonListingNav("editor_failed");
      try {
        window.location.href = "https://www.facebook.com/marketplace/you/selling";
      } catch (e) { /* the stage reset alone still routes home */ }
      await sleep(8000);
      return true;
    } catch (e) { return false; }
  }

  // Records the flow's phase on the STORED job, so a fresh
  // content-script incarnation (the Edit click may navigate
  // this tab to the edit page) resumes at the right phase.
  async function setPriceUpdateStage(stage) {
    try {
      job.priceUpdate = Object.assign({}, job.priceUpdate || {},
        { stage, stageAt: new Date().toISOString() });
      await chrome.storage.local.set({ current_posting_job: job });
    } catch (_) { /* fail-open: worst case a phase re-runs */ }
  }

  // The delete flow's navigation recovery, price-update twin:
  // a scan attempted off the Selling page reloads to it — the
  // job and its phase marker live in storage, so the fresh
  // incarnation resumes exactly here.
  let priceUpdateNavRecoveries = 0;
  async function recoverToSellingPageForUpdate(reason) {
    if (priceUpdateNavRecoveries >= 2) return false;
    priceUpdateNavRecoveries += 1;
    recordStepNote("price_nav_recover",
      reason + " | " + window.location.href.slice(0, 100));
    window.location.href = "https://www.facebook.com/marketplace/you/selling";
    await sleep(8000);
    return true;
  }

  // §4E (v2.1.130, header note 54): narrow a set of
  // candidate cards by the VIN's listing-address memory —
  // the card whose own item link carries the remembered
  // listing ID is this car, whatever its price reads. No
  // memory (or no card carrying the ID) leaves the set
  // untouched; the caller decides what an unnarrowed set
  // means.
  function identityNarrowCards(cards) {
    if (!listingMemory || !listingMemory.listingId) return cards;
    const byId = (cards || []).filter(c =>
      noteListingIdFromCard(c) === listingMemory.listingId);
    return byId.length === 1 ? byId : cards;
  }

  // [PRICE-FRONT-394] front this tab before the
  // price-edit phases work (v2.1.195; Matthew,
  // 2026-12-06): the worker activates this tab and
  // focuses its window (the frontPriceTab394 route),
  // because the editor does not fully render in a
  // background tab — the 2026-12-05 failures (the
  // price typed, then no enabled Save control in
  // 12s; one scan on a tab that read hidden). The
  // ask is fail-open and the verdict is recorded: a
  // failed front leaves the flow running exactly as
  // .194 ran it. Price-edit phases only — the
  // listing phase and the editor phase ask; the
  // verify scan and every other flow are untouched.
  async function frontPriceTab394(phase394) {
    try {
      const r394 = await cdpRequest({ action: "frontPriceTab394" });
      recordStepNote("price_front394",
        (phase394 || "price") + (r394 && r394.ok
          ? " fronted"
          : " not fronted (" + ((r394 && r394.error) || "no answer") + ")"));
      if (r394 && r394.ok) await sleep(600);
    } catch (e) {
      recordStepNote("price_front394", (phase394 || "price") + " ask threw");
    }
  }

  async function runUpdatePriceListing() {
    sayJobStart("Updating this listing's price");
    await frontPriceTab394("listing");
    if (job.listingCheckpoint && job.listingCheckpoint.stage === "done") {
      // A previous incarnation finished the edit; the verdict
      // still belongs to the verifying scan, never to memory.
      await setPriceUpdateStage("verify");
      await runUpdatePriceVerify();
      return;
    }
    const plan = priceUpdatePlan(job);
    if (!plan.ok) {
      await fail(plan.reason, "price_update_plan",
        JSON.stringify({ from: updateFromPrice, to: updateToPrice }));
      return;
    }
    // Listing-ID fast path (2.91 build, Design A): a stored
    // listing ID + editor-URL pattern sends this tab
    // straight to the editor, skipping the Selling-list
    // scan entirely. A true return means the editor phase
    // owns the flow from here; false (no memory, or the
    // attempt did not land and was abandoned) runs the
    // ordinary scan below, unchanged.
    if (await tryListingMemoryNav("price")) return;
    // Strict match AT THE FROM PRICE — the price the listing
    // still shows. Matching at the current price is the bug
    // this feature exists to fix.
    const fromMatcher = t => listingTextMatches(t, plan.fromCar);
    // Search-assist first (v2.1.78, header note 38): the
    // list's own search renders the target card; the settle
    // remains the fallback when search yields nothing.
    // (§4E, v2.1.130, header note 54: this phase's assists
    // now run in the spec's locator order — stock first,
    // title second, the helper's default — superseding the
    // 2.91 Design B title-first order for price updates:
    // identity, not the title, is what locates the car.)
    await searchAssistRender(() => listingCardsIn(null, fromMatcher).length > 0);
    if (scanSearchPath === "none") await settleSellingListPatient354();
    if (!countSellingCards()) {
      if (await recoverToSellingPageForUpdate("listing_scan")) return;
      const probe = {
        strict: 0,
        title: findListingCardsByTitle(plan.fromCar).length,
        rendered: sellingRenderedFromSignals(sellingChromeSignals()),
        url: window.location.href.slice(0, 100)
      };
      // [ENV-DEFER-339-HOOK-PRICE-1-BEGIN]
      envStarveScanNote339({ vis: settleVisibility.state,
        sawHidden: settleVisibility.sawHidden,
        census: countSellingCards(), strict: 0, title: probe.title });
      // [ENV-DEFER-339-HOOK-PRICE-1-END]
      await fail(settleNotFoundReason(), "price_update_probe", JSON.stringify(probe));
      return;
    }
    let matches = listingCardsIn(null, fromMatcher);
    let titleProbe = listingCardsIn(null, t => listingTitleMatches(t, plan.fromCar));
    // Title-only fallback (2.91 build, Design B): the
    // strict probe can discard the very card the search
    // surfaced when the card's text lacks the exact FROM
    // price (the OW26668 failure: title found it, strict
    // refused it). Run the assist once more probing on
    // title alone; a UNIQUE title hit is enough to open
    // that card — the editor phase's §4E identity gate
    // (the VIN/stock in the listing's own description)
    // remains the authority on whether it is really this
    // listing. 0 title hits keep today's settle+fail
    // outcome; 2+ title hits go to the identity narrowing
    // below ([PRICE-IDENTITY-403], v2.1.208).
    let cardMatcher = fromMatcher;
    let titleHitCount403 = titleProbe.length;
    if (!matches.length) {
      const titleMatcher = t => listingTitleMatches(t, plan.fromCar);
      await searchAssistRender(
        () => listingCardsIn(null, titleMatcher).length > 0);
      const titleHits = listingCardsIn(null, titleMatcher);
      titleHitCount403 = titleHits.length;
      recordStepNote("price_match_title_fallback",
        "title:" + titleHits.length +
        " rendered:" + sellingRenderedFromSignals(sellingChromeSignals()) +
        " cards:" + countSellingCards() +
        " vis:" + (settleVisibility.state || "unknown") +
        " search:" + scanSearchPath +
        " assist:" + scanAssistStage + " card:" + scanCardState);
      if (titleHits.length === 1) {
        matches = titleHits;
        titleProbe = titleHits;
        cardMatcher = titleMatcher;
      } else if (titleHits.length > 1) {
        // [PRICE-IDENTITY-403] (v2.1.208; Matthew,
        // 2026-12-28): title twins the strict probe
        // refused — separate them by IDENTITY, never by
        // price: the stored listing ID, a VIN/stock
        // anchor in a card's own text, or the
        // stock-filtered render (the delete flow's §4E
        // resolve, [DELETE-PRICE-FREE-389], aimed at
        // price updates). The pure decider rules the
        // text-grade evidence; the render is tried when
        // it cannot. A card adopted here is adopted
        // under the title matcher, Design B's own
        // discipline — the editor phase's identity gate
        // still has the final word before anything is
        // set. Two cards carrying this car's own anchor
        // fail ambiguous, exactly as rung 2 refuses
        // multiple VIN matches; identity that settles
        // nothing leaves the locator and the not-found
        // outcome below untouched.
        const descriptors403 = titleHits.map(el => {
          const txt403 = (el && el.textContent) || "";
          const amounts403 = priceAmountsIn(txt403);
          return {
            titleOk: true,
            identity: listingIdentityInText(txt403, car, false).verdict,
            listingId: noteListingIdFromCard(el),
            price: amounts403.length ? amounts403[0] : null
          };
        });
        const narrow403 = priceIdentityNarrow403(descriptors403,
          listingMemory && listingMemory.listingId);
        if (narrow403.kind === "adopt") {
          matches = [titleHits[narrow403.index]];
          cardMatcher = titleMatcher;
          recordStepNote("price_match_identity_narrow",
            narrow403.via + " -> 1 (price not compared)");
        } else if (narrow403.kind === "ambiguous") {
          await fail("listing_ambiguous", "price_update_probe",
            JSON.stringify({ title: titleHits.length,
              via: narrow403.via }));
          return;
        } else {
          await searchAssistRender(
            () => listingCardsIn(null, titleMatcher).length === 1);
          const rendered403 = listingCardsIn(null, titleMatcher);
          if (rendered403.length === 1 && scanSearchPath === "stock") {
            matches = rendered403;
            cardMatcher = titleMatcher;
            recordStepNote("price_match_identity_narrow",
              "stock render -> 1 (price not compared)");
          }
        }
      }
    }
    recordStepNote("price_match_scan",
      "strict:" + matches.length + " title:" + titleProbe.length +
      " rendered:" + sellingRenderedFromSignals(sellingChromeSignals()) +
      " cards:" + countSellingCards() +
      " vis:" + (settleVisibility.state || "unknown") +
      " search:" + scanSearchPath +
      " assist:" + scanAssistStage + " card:" + scanCardState);
    // [LOCATOR-354-PRICE-HOOK-BEGIN] — rung 2
    // (v2.1.154, header note 94): with the strict
    // FROM-price match empty, the fallback locator
    // nominates title+FROM-price candidates and
    // VIN-confirms one before any not-found conclusion.
    // ([PRICE-IDENTITY-403], v2.1.208: when title twins
    // survived the identity narrowing above, the hook is
    // forced title-nominated instead — the price key
    // would nominate nobody when the displayed price has
    // drifted, which is the failure this build removes.)
    // A confirmed card is adopted under the title
    // matcher (Design B's own discipline — the editor
    // phase's identity gate still has the final word);
    // a named condition fails safe; a navigating
    // outcome hands the tab to the locator's read steps
    // (the stage marker set by the hook routes the job
    // back here when the outcome lands). Only when rung
    // 2 also has nothing does the original zero-match
    // outcome below run, byte for byte.
    if (!matches.length) {
      const loc354 = await priceLocatorHook354(plan,
        titleHitCount403 > 1 ? { titleOnly403: true } : undefined);
      if (loc354.kind === "navigating") return;
      if (loc354.kind === "fail") {
        await fail(loc354.text, loc354.condition);
        return;
      }
      if (loc354.kind === "act") {
        matches = [loc354.card];
        cardMatcher = t => listingTitleMatches(t, plan.fromCar);
        recordStepNote("price_match_locator",
          "rung 2 candidate adopted; the editor identity gate still rules");
      }
      if (!matches.length) {
        const probe = {
          strict: 0,
          title: titleProbe.length,
          rendered: sellingRenderedFromSignals(sellingChromeSignals()),
          cards: countSellingCards(),
          samples: findListingCardsByTitle(plan.fromCar)
            .slice(0, 3).map(c => normText(c.textContent).slice(0, 80))
        };
        // [ENV-DEFER-339-HOOK-PRICE-2-BEGIN]
        envStarveScanNote339({ vis: settleVisibility.state,
          sawHidden: settleVisibility.sawHidden,
          census: countSellingCards(), strict: 0,
          title: titleProbe.length });
        // [ENV-DEFER-339-HOOK-PRICE-2-END]
        await fail(settleNotFoundReason(), "price_update_probe", JSON.stringify(probe));
        return;
      }
    }
    // [LOCATOR-354-PRICE-HOOK-END]
    if (matches.length > 1) {
      // §4E narrowing (v2.1.130, header note 54): twins at
      // the same title AND price are told apart by
      // identity, not by giving up — the memory ID names
      // this VIN's card outright, and a stock-filtered
      // re-render keeps only listings whose own text
      // carries this car's stock number.
      const byId = identityNarrowCards(matches);
      if (byId.length === 1) {
        matches = byId;
        recordStepNote("price_match_identity_narrow", "memory id -> 1");
      } else {
        // [PRICE-IDENTITY-403] (v2.1.208): the
        // stock-filtered render is the identity evidence,
        // so the card it isolates is read by TITLE — a
        // twin whose price drifted off the FROM price
        // must still narrow. Adoption requires the
        // winning attempt to be the stock query itself
        // (scanSearchPath === "stock"), the delete
        // resolve's own discipline; the adopted card is
        // re-resolved under the title matcher from here,
        // like every identity adoption in this phase. A
        // render that isolates nothing leaves the strict
        // set standing, and the ambiguous fail below runs
        // exactly as before.
        const titleMatcher403 = t => listingTitleMatches(t, plan.fromCar);
        await searchAssistRender(
          () => listingCardsIn(null, titleMatcher403).length === 1);
        const again = listingCardsIn(null, titleMatcher403);
        if (again.length === 1 && scanSearchPath === "stock") {
          matches = again;
          cardMatcher = titleMatcher403;
          recordStepNote("price_match_identity_narrow",
            "stock render -> 1 (search:" + scanSearchPath +
            ", price not compared)");
        }
      }
    }
    if (matches.length > 1) {
      await fail("listing_ambiguous", "price_update_probe",
        JSON.stringify({ strict: matches.length }));
      return;
    }
    let matchedCard = matches[0];
    // Bring the card on screen and let the scroll settle before
    // looking for its menu button — the delete flow's discipline
    // (v2.1.9): on Facebook's lazy-rendered Selling page an
    // off-viewport card's action row (incl. the menu button) may
    // not be in the DOM yet. Without this, the finder reads a
    // buttonless card and the update dies as price_menu_missing
    // (live E2E 2026-11-03, helper 2.1.65).
    try { matchedCard.scrollIntoView({ block: "center" }); } catch (e) {}
    await sleep(600);
    await humanPause();
    let menuBtn = listingMenuButton(matchedCard, cardMatcher);
    if (!menuBtn) {
      // The scroll may have re-rendered the card — re-resolve it
      // once and look again before giving up. (The re-resolves
      // use cardMatcher: the strict FROM matcher normally, the
      // title matcher when the Design B fallback adopted the
      // card — re-resolving by strict there would lose the
      // very card the fallback just proved unique.)
      const freshAfterScroll = listingCardsIn(null, cardMatcher);
      if (freshAfterScroll.length === 1) {
        matchedCard = freshAfterScroll[0];
        try { matchedCard.scrollIntoView({ block: "center" }); } catch (e) {}
        await sleep(400);
        menuBtn = listingMenuButton(matchedCard, cardMatcher);
      }
    }
    if (!menuBtn) {
      recordStepNote("price_menu_missing",
        menuItemTexts(matchedCard).join(" | ").slice(0, 180));
      await fail("listing_menu_not_found", "price_menu_missing",
        JSON.stringify({ items: menuItemTexts(matchedCard).slice(0, 6) }));
      return;
    }
    // The delete flow's menu ladder, unchanged: realistic
    // click, one re-render re-resolve, then CDP rungs.
    recordStepNote("price_menu_click", "realistic");
    await realisticClick(menuBtn);
    let menuOpen = await pollForMenuOpen(matchedCard, menuBtn);
    if (!menuOpen) {
      const fresh = listingCardsIn(null, cardMatcher);
      const freshBtn = fresh.length === 1 ? listingMenuButton(fresh[0], cardMatcher) : null;
      if (freshBtn && freshBtn !== menuBtn) {
        await realisticClick(freshBtn);
        menuOpen = await pollForMenuOpen(fresh[0], freshBtn);
        if (menuOpen) { matchedCard = fresh[0]; menuBtn = freshBtn; }
      }
    }
    if (!menuOpen) {
      const ok = await cdpClickEl(menuBtn).catch(() => false);
      if (ok) menuOpen = await pollForMenuOpen(matchedCard, menuBtn);
      recordStepNote("price_menu_cdp_click", ok ? "clicked" : "failed");
    }
    if (!menuOpen) {
      const ok = await cdpClickSeq(menuBtn).catch(() => false);
      if (ok) menuOpen = await pollForMenuOpen(matchedCard, menuBtn);
      recordStepNote("price_menu_cdp_seq", ok ? "clicked" : "failed");
    }
    if (!menuOpen) {
      recordStepNote("price_menu_items",
        menuItemTexts(matchedCard).join(" | ").slice(0, 180));
      await fail("listing_menu_not_found", "price_menu_items",
        JSON.stringify({ items: menuItemTexts(matchedCard).slice(0, 6) }));
      return;
    }
    recordStepNote("price_menu_items",
      menuItemTexts(matchedCard).join(" | ").slice(0, 180));
    const editItem = findEditMenuItem();
    if (!editItem) {
      await fail("price_edit_item_not_found", "price_menu_items",
        JSON.stringify({ items: menuItemTexts(matchedCard).slice(0, 6) }));
      return;
    }
    // Arm the editor phase BEFORE the click: the click may
    // navigate this tab, and the next incarnation must know
    // the editor is where the flow resumes.
    await setPriceUpdateStage("edit");
    recordStepNote("price_edit_click", "realistic");
    await realisticClick(editItem);
    let navigated = false;
    let field = null;
    for (let i = 0; i < 24 && !field; i++) {
      await sleep(500);
      if (!/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href)) {
        navigated = true;
        break;
      }
      field = findPriceFieldInEditor(plan.fromPrice);
    }
    if (navigated) {
      // The edit page's own incarnation drives from here.
      recordStepNote("price_editor_open", "navigated");
      return;
    }
    if (!field) {
      const ok = await cdpClickEl(editItem).catch(() => false);
      recordStepNote("price_edit_cdp_click", ok ? "clicked" : "failed");
      for (let i = 0; i < 16 && !field; i++) {
        await sleep(500);
        if (!/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href)) {
          navigated = true;
          break;
        }
        field = findPriceFieldInEditor(plan.fromPrice);
      }
      if (navigated) {
        recordStepNote("price_editor_open", "navigated");
        // Facebook may soft-navigate (SPA pushState) to the
        // editor — /edit/listing — without reloading the page.
        // Then NO fresh content script ever boots there and the
        // stored job wedges (live E2E 2026-11-03: banner frozen
        // on the edit page, row stuck processing). On a HARD
        // navigation this context is destroyed and the awaits
        // below never resume; if execution continues past the
        // wait on an edit surface, this same incarnation must
        // drive the editor itself.
        recordStepNote("price_editor_continuation",
          "href=" + window.location.href.slice(0, 100));
        await sleep(1500);
        recordStepNote("price_editor_continuation",
          "after_wait href=" + window.location.href.slice(0, 100));
        // The stage marker governs: the editor is next no matter
        // which edit surface (or transient URL) this tab landed
        // on. Its own hunt, identity gate and watchdog decide the
        // outcome — never return silently here (a silent return
        // on a URL test wedged a live attempt, 2026-11-03).
        await runUpdatePriceEditor();
        return;
      }
    }
    if (!field) {
      await fail("price_editor_not_found", "price_editor_probe",
        JSON.stringify({ url: window.location.href.slice(0, 100) }));
      return;
    }
    recordStepNote("price_editor_open", "in_page");
    await runUpdatePriceEditor();
  }

  // Watchdog wrapper: no editor attempt may run longer than
  // 120s without settling — a never-resolving await in this
  // phase wedged a live attempt (2026-11-03). The race rejects
  // into the dispatcher's crash trap, which fails the job with
  // the timeout named instead of leaving it processing.
  async function runUpdatePriceEditor() {
    // Listing-memory failed landing (2.91 build, Design A):
    // the stage marker was armed for the editor by a direct
    // navigation, but THIS incarnation is not on an editor
    // page — the stored ID's URL bounced (stale ID, deleted
    // listing, a redirect). Clear the memory and run the
    // listing phase instead of hunting a price field on the
    // wrong page. Inert for every job that did not arrive
    // via the memory (today's flows never set listingNav).
    if (job.listingNav && job.listingNav.via === "memory" &&
        !job.listingNav.fallbackUsed &&
        !/facebook\.com\/(marketplace\/edit|edit\/listing)/.test(window.location.href)) {
      await abandonListingNav("landed_off_editor");
      await runUpdatePriceListing();
      return;
    }
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("price_editor_timeout")), 120000));
    await Promise.race([runUpdatePriceEditorBody(), timeout]);
  }

  // §4E (v2.1.130, header note 54): the identity text of
  // the editor this tab is standing in — the listing's
  // own description field when one is readable
  // (authoritative: AutoLaunch descriptions carry the
  // car's VIN and stock lines), else the page's text
  // (weaker: a foreign stock mention there proves
  // nothing, and listingIdentityInText is told so).
  function editorIdentityText() {
    try {
      const areas = Array.from(document.querySelectorAll("textarea"));
      let best = null;
      for (const a of areas) {
        const v = (a && a.value) || "";
        if (/vin|stock/i.test(v) && (!best || v.length > best.length)) best = v;
      }
      if (best) return { text: best, authoritative: true };
      const body = (document.body && document.body.innerText) || "";
      return { text: body.slice(0, 30000), authoritative: false };
    } catch (e) {
      return { text: "", authoritative: false };
    }
  }

  // [MODEL-FILL-397] the price editor's vehicle
  // fields (v2.1.197, header note 103): on the
  // listings whose Save hunt starved (HA4226,
  // FT70018A, OX26634 — 2026-12-05, and again
  // 2026-12-06 under .195 WITH the tab fronted), the
  // editor's Model field stands blank, and Facebook
  // renders no commit control at all for the invalid
  // form: the probe's visible labels were top-nav
  // only, plus an "exit typeahead" — the vehicle
  // picker itself, sitting open and empty. Matthew
  // confirmed the blank Model in the editor by eye
  // (2026-12-06). So before the Save hunt: inspect
  // Model, Make and Year; a field that reads blank
  // (the pure editorFieldBlank397 ruling) is filled
  // from the car's own record through the composer's
  // escalation ladder — the same spec entries and
  // read-back discipline requiredSpecForStep uses at
  // post time — in cascade order (Make gates Model's
  // option list; Year is independent). Populated
  // fields are left untouched, byte for byte the
  // .196 behavior; a field that cannot be located as
  // a real control is noted and left to the Save
  // hunt, which remains the arbiter on surfaces this
  // check cannot see into. Only Model is fatal: blank
  // and unfillable fails the job as
  // price_edit_model_unfilled (below), with the
  // ladder's own Model field diagnostic on the row.
  function priceEditorVehicleSpec397(def) {
    const f = {
      name: def.name, kind: def.kind, expected: def.expected,
      keywords: def.keywords,
      read: () => readField(def.keywords),
      rung1: async () => {
        if (def.name === "Year") {
          await fillSelectOrListbox(["year"], [String(def.expected)]) ||
            await fillCombobox(["year"], def.expected);
        } else {
          await waitForEnabled(def.keywords);
          await fillSelectOrListbox(def.keywords, [def.expected]) ||
            await fillCombobox(def.keywords, def.expected);
        }
        await sleep(600);
      }
    };
    f.refill = () => escalatedRefill(f);
    return f;
  }

  async function ensurePriceEditorVehicleFields397(plan) {
    const car397 = plan.toCar;
    const defs397 = [
      { name: "Model", kind: "text", keywords: ["model"], expected: car397.model },
      { name: "Make", kind: "text", keywords: ["make"], expected: car397.make },
      { name: "Year", kind: "year", keywords: ["year"], expected: car397.year }
    ];
    const states397 = {};
    for (const d of defs397) {
      let el = null, raw = "";
      try { el = findAnyField(d.keywords); } catch (e) { el = null; }
      if (el && !isRealFieldControl(el)) el = null;
      if (el) { try { raw = extractValue(el); } catch (e) { raw = ""; } }
      states397[d.name] = !el ? "not_located"
        : (editorFieldBlank397(raw, d.keywords) ? "blank" : "populated");
      states397[d.name + "Read"] = String(raw).slice(0, 60);
    }
    const summary397 = () =>
      "model:" + states397.Model + " make:" + states397.Make +
      " year:" + states397.Year;
    if (!defs397.some(d => states397[d.name] === "blank")) {
      recordStepNote("price_vehicle_fields", summary397() + " — no fill needed");
      return { ok: true };
    }
    const filled397 = [];
    for (const name of ["Make", "Model", "Year"]) {
      const d = defs397.find(x => x.name === name);
      if (!d || states397[name] !== "blank") continue;
      if (d.expected == null || String(d.expected).trim() === "") {
        states397[name] = "unfillable";
        continue;
      }
      let okFill = false;
      try { okFill = await escalatedRefill(priceEditorVehicleSpec397(d)); }
      catch (e) { okFill = false; }
      let rawAfter = "";
      try { rawAfter = readField(d.keywords); } catch (e) { rawAfter = ""; }
      states397[name] = okFill ? "filled" : "unfillable";
      states397[name + "Read"] = String(rawAfter).slice(0, 60);
      if (okFill) filled397.push(name);
    }
    recordStepNote("price_vehicle_fields",
      summary397() + (filled397.length
        ? " filled:" + filled397.join(",") : " filled:none"));
    if (states397.Model === "unfillable") {
      return { ok: false, detail: {
        model: car397.model != null ? String(car397.model) : null,
        modelState: states397.Model,
        modelRead: states397.ModelRead || "",
        makeState: states397.Make, yearState: states397.Year,
        url: window.location.href.slice(0, 100) } };
    }
    return { ok: true };
  }

  // [DESC-PRICE-402-BEGIN] — the price editor's
  // description sync (v2.1.202, header note 108): after
  // the price field commits and before the Save hunt,
  // the listing's own description field — located by
  // the car's identity anchors, the §4E standard: the
  // field whose text carries this car's VIN or stock
  // line — has its "Price:" line rewritten to the TO
  // price through the pure sync, and the rewrite must
  // read back before anything saves. A description
  // carrying no Price line (the JT rich format prints
  // none) is left exactly as it stands; a field no
  // identity anchor can locate, or a rewrite that does
  // not read back, fails the job BEFORE Save — the
  // listing keeps its old price in both places and the
  // row says why, rather than the two prices splitting
  // silently (the OX26551B split this build closes).
  function findEditorDescriptionField402() {
    const vin = String((car && car.vin) || "").trim().toUpperCase();
    const stockRaw = car
      ? (car.stock_num != null ? car.stock_num : car.stock_number)
      : null;
    const stock = String(stockRaw == null ? "" : stockRaw)
      .trim().toUpperCase();
    const stockRe = stock
      ? new RegExp("STOCK\\s*#?\\s*:?\\s*" +
          stock.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b")
      : null;
    const anchored = (txt) => {
      const t = String(txt || "").toUpperCase();
      if (vin && t.includes(vin)) return true;
      if (stockRe && stockRe.test(t)) return true;
      return false;
    };
    const areas = Array.from(document.querySelectorAll("textarea"));
    for (const a of areas) {
      if (anchored(a.value)) return a;
    }
    const eds = Array.from(
      document.querySelectorAll('[contenteditable="true"]'));
    for (const e of eds) {
      if (anchored(e.textContent)) return e;
    }
    return null;
  }

  async function syncEditorDescriptionPrice402(plan) {
    const field = findEditorDescriptionField402();
    if (!field) {
      return { ok: false, code: "price_edit_description_unreadable",
        detail: { url: window.location.href.slice(0, 100) } };
    }
    const before = extractValue(field);
    const info = descPriceLineInfo402(before);
    if (!info.found) {
      recordStepNote("price_desc_line", "absent, nothing to sync");
      return { ok: true };
    }
    if (info.amount === plan.toPrice) {
      recordStepNote("price_desc_line",
        "already $" + plan.toPrice.toLocaleString());
      return { ok: true };
    }
    const want = descPriceLineSync402(before, plan.toPrice);
    if (field.tagName === "TEXTAREA" || field.tagName === "INPUT") {
      nativeSetValue(field, want);
    } else {
      field.focus();
      field.textContent = want;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await sleep(400);
    const after = descPriceLineInfo402(extractValue(field));
    if (after.found && after.amount === plan.toPrice) {
      recordStepNote("price_desc_line",
        "synced $" +
        (info.amount != null ? info.amount.toLocaleString() : "?") +
        " -> $" + plan.toPrice.toLocaleString());
      return { ok: true };
    }
    return { ok: false, code: "price_edit_description_unrewritten",
      detail: { from: info.amount, to: plan.toPrice,
        readBack: after.found ? after.amount : null } };
  }
  // [DESC-PRICE-402-END]

  async function runUpdatePriceEditorBody() {
    sayJobStart("Updating this listing's price");
    await frontPriceTab394("editor");
    recordStepNote("price_editor_enter",
      window.location.href.slice(0, 100));
    // Listing-ID harvest (2.91 build, Design A): this tab
    // provably landed on an editor — refresh the memory
    // with the ID (and URL pattern) it landed on.
    harvestListingIdFromEditorUrl();
    const plan = priceUpdatePlan(job);
    if (!plan.ok) {
      await fail(plan.reason, "price_update_plan",
        JSON.stringify({ from: updateFromPrice, to: updateToPrice }));
      return;
    }
    let field = null;
    const huntDeadline = Date.now() + 25000;
    for (let miss = 0; !field && Date.now() < huntDeadline; miss++) {
      field = findPriceFieldInEditor(plan.fromPrice);
      if (!field) {
        if (miss % 10 === 9) {
          recordStepNote("price_editor_hunting", "miss " + (miss + 1));
        }
        if (miss % 8 === 7) { try { window.scrollBy(0, 700); } catch (_) {} }
        await sleep(400);
      }
    }
    if (!field) {
      recordStepNote("price_editor_missing", window.location.href.slice(0, 100));
      await fail("price_editor_not_found", "price_editor_probe",
        JSON.stringify({ url: window.location.href.slice(0, 100) }));
      return;
    }
    // IDENTITY GATE (§4E, v2.1.130, header note 54): this
    // editor must be THIS car's listing — proven by the
    // VIN (or, failing that, the stock number) in the
    // listing's own description text, never by the price
    // it shows. The field's current value is recorded as
    // evidence and then set to the TO price whatever it
    // reads: a moved price is the normal case this job
    // exists for. A proven DIFFERENT car aborts having
    // changed nothing; no readable identity aborts too,
    // unless this editor was reached through the VIN's
    // own listing-address memory — the address itself is
    // the identity there.
    const beforeText = extractValue(field);
    const before = moneyNumber(beforeText);
    recordStepNote("price_field_before",
      String(beforeText).slice(0, 40) + " | queued from " +
      (plan.fromPrice != null ? plan.fromPrice : "unknown") +
      " (3.30: evidence only, not a gate)");
    const idRead = editorIdentityText();
    const idv = listingIdentityInText(idRead.text, car, idRead.authoritative);
    recordStepNote("price_identity_gate",
      idv.verdict + (idv.via ? " via " + idv.via : "") +
      (idRead.authoritative ? " (description)" : " (page text)"));
    if (idv.verdict === "wrong") {
      await fail("price_update_wrong_listing", "price_identity_gate",
        JSON.stringify({ verdict: idv.verdict, via: idv.via || null }));
      return;
    }
    if (idv.verdict === "unreadable" && !listingMemory) {
      await fail("price_identity_unreadable", "price_identity_gate",
        JSON.stringify({ verdict: idv.verdict }));
      return;
    }
    // Commit the value (v2.1.100, header note 53): the
    // trusted CDP pipeline first when the session attaches
    // and the gated field is a real text input (the pure
    // priceCommitPath decides both halves) — a real click
    // into the field, select-all + Backspace,
    // Input.insertText of the bare digits, the rung-3
    // sequence aimed at the field the identity gate just
    // proved. Otherwise — and on any read-back miss after
    // it — the exact pre-3.00 synthetic sequence below
    // runs unchanged.
    const commitDigits = String(plan.toPrice).replace(/\D/g, "");
    let commitPath = "synthetic";
    let setOk = false;
    if (commitDigits &&
        priceCommitPath(true, field.tagName) === "cdp" &&
        priceCommitPath(await cdpEnsure("Price"), field.tagName) === "cdp" &&
        await cdpPriceFieldType(field, commitDigits)) {
      commitPath = "cdp";
      setOk = valueMatches(extractValue(field), String(plan.toPrice), "price");
    }
    if (!setOk) {
      commitPath = "synthetic";
      nativeSetValue(field, String(plan.toPrice));
      await sleep(400);
      setOk = valueMatches(extractValue(field), String(plan.toPrice), "price");
      if (!setOk) {
        const r = await escalatedRefill({
          name: "Price", kind: "price", expected: plan.toPrice,
          keywords: ["price"], el: field,
          read: () => moneyNumber(extractValue(field)),
          rung1: async () => { nativeSetValue(field, String(plan.toPrice)); }
        }).catch(() => false);
        setOk = r === true;
        if (!setOk) {
          const f2 = findPriceFieldInEditor(plan.fromPrice);
          if (f2) setOk = moneyNumber(extractValue(f2)) === plan.toPrice;
        }
      }
    }
    recordStepNote("price_field_after", String(extractValue(field)).slice(0, 40));
    if (!setOk) {
      await fail("price_update_field_unset", "price_field_after",
        JSON.stringify({ shown: extractValue(field), expect: plan.toPrice }));
      return;
    }
    // [DESC-PRICE-402-CALL] the description's own
    // Price line moves with the field (v2.1.202,
    // header note 108): synced and read back here,
    // before the Save hunt — a description that
    // cannot be synced fails the job with nothing
    // saved, so the listing's two prices can never
    // split.
    const descSync402 = await syncEditorDescriptionPrice402(plan);
    if (!descSync402.ok) {
      await fail(descSync402.code, "price_desc_sync",
        JSON.stringify(descSync402.detail));
      return;
    }
    // [MODEL-FILL-397-CALL] repair a blank vehicle
    // field before the Save hunt (v2.1.197, header
    // note 103): a listing whose editor stands with
    // Model blank renders no commit control at all,
    // and the hunt below can only starve. Populated
    // fields are untouched; an unfillable Model
    // fails here with its own code and diagnostic,
    // never as the generic save-button absence.
    const vehicle397 = await ensurePriceEditorVehicleFields397(plan);
    if (!vehicle397.ok) {
      await fail("price_edit_model_unfilled", "price_model_fill",
        JSON.stringify(vehicle397.detail));
      return;
    }
    const saveProbe391 = await waitForEditSaveButton391(12000);
    const save = saveProbe391.save;
    if (!save) {
      recordStepNote("price_save_probe",
        "no enabled commit control after 12s; visible labels: " +
        (saveProbe391.seenLabels.length
          ? saveProbe391.seenLabels.join(" | ") : "(none)"));
      await fail("price_save_button_not_found", "price_save_probe",
        JSON.stringify({ url: window.location.href.slice(0, 100),
          seenLabels: saveProbe391.seenLabels }));
      return;
    }
    const saveClickEntry = recordStepNote("price_save_click", save.t);
    // The save click follows the field's path (note 53):
    // a variant that ignores synthetic input can ignore a
    // synthetic click, and a form that never registered
    // dirty can leave its commit inert — the trusted
    // mouse sequence (hover/press timing included, the
    // menu ladder's rung) is the click a human makes. A
    // refused CDP click degrades to the realistic click.
    let savePath = "realistic";
    if (commitPath === "cdp") {
      const clickResp = await cdpMouseSeqClickEl(save.el).catch(() => null);
      if (clickResp && clickResp.ok) savePath = "cdp";
      else await realisticClick(save.el);
    } else {
      await realisticClick(save.el);
    }
    recordStepNote("price_commit_path", commitPath + "+" + savePath,
      "expect " + plan.toPrice);
    // Wait for the editor to close or the tab to come home;
    // the verdict itself is the verify scan's, never this
    // click's.
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      if (!findPriceFieldInEditor(plan.fromPrice)) break;
      if (/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href)) break;
    }
    // Post-settle re-read (2.91 build, editor hardening):
    // the loop above settles on "the field no longer shows
    // FROM" — which is also what a save Facebook silently
    // refused looks like from inside the editor (the
    // HT70070A failure: this phase believed it had saved;
    // the verify rescan still read the old price). Before
    // leaving, read the price field once more and file the
    // value as a breadcrumb — evidence, never a gate; the
    // verify scan still decides. Both save breadcrumbs are
    // ALSO stashed on the stored job (crossPhaseDiags):
    // when this flow navigates home, the verify phase runs
    // in a fresh incarnation whose jobDiags starts empty,
    // and its failure would otherwise reach the queue row
    // carrying only the verify phase's own entries — the
    // editor's evidence lost exactly when it matters.
    let settleRead = "field_absent";
    try {
      if (/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href)) {
        settleRead = "editor_closed";
      } else {
        const f2 = findPriceFieldInEditor(plan.toPrice) ||
          findPriceFieldInEditor(0);
        if (f2) settleRead = String(extractValue(f2)).slice(0, 40);
      }
    } catch (_) { /* a breadcrumb never gates the flow */ }
    const settleEntry = recordStepNote("price_save_settle_read",
      settleRead, "expect " + plan.toPrice);
    try {
      const keep = [saveClickEntry, settleEntry].filter(Boolean);
      job.crossPhaseDiags =
        (Array.isArray(job.crossPhaseDiags) ? job.crossPhaseDiags : [])
          .concat(keep).slice(-12);
      await chrome.storage.local.set({ current_posting_job: job });
    } catch (_) { /* the in-page jobDiags above still stand */ }
    await setPriceUpdateStage("verify");
    if (!/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href)) {
      window.location.href = "https://www.facebook.com/marketplace/you/selling";
      return; // the fresh incarnation runs the verify phase
    }
    await runUpdatePriceVerify();
  }

  async function runUpdatePriceVerify() {
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("price_verify_timeout")), 120000));
    await Promise.race([runUpdatePriceVerifyBody(), timeout]);
  }

  // §4E (v2.1.130, header note 54): locate THIS car's
  // card for the verify verdict. The memory ID names it
  // outright when a rendered title card carries it; a
  // unique title card is the car when nothing better
  // exists; failing that, one stock-filtered render and
  // the same two questions again. Null means identity
  // could not be resolved on this page — the caller
  // falls back to the strict counts' verdict.
  async function identityCardForVerify(plan, cardTextSansStrike) {
    // v2.1.140 (header note 90): listingCardsIn hands the
    // matcher the card's TEXT (a string) — the same
    // contract every other caller uses. This predicate
    // read .textContent off that string, so it tested ""
    // forever and the §4E identity branch could never
    // resolve a card; verdicts silently fell back to the
    // strict counts the branch exists to overrule.
    const titleOf = t =>
      listingTitleMatches(t || "", plan.toCar);
    const pick = cards => {
      if (listingMemory && listingMemory.listingId) {
        const byId = cards.filter(c =>
          noteListingIdFromCard(c) === listingMemory.listingId);
        if (byId.length === 1) return byId[0];
        if (cards.length) return null;
      }
      return cards.length === 1 ? cards[0] : null;
    };
    let hit = pick(listingCardsIn(null, titleOf));
    if (hit) return hit;
    await searchAssistRender(
      () => listingCardsIn(null, titleOf).length === 1);
    return pick(listingCardsIn(null, titleOf));
  }

  async function runUpdatePriceVerifyBody() {
    const plan = priceUpdatePlan(job);
    if (!plan.ok) {
      await fail(plan.reason, "price_update_plan",
        JSON.stringify({ from: updateFromPrice, to: updateToPrice }));
      return;
    }
    // A price DROP renders on the Selling card as the new price
    // with the old one struck through beside it — the card's raw
    // text contains BOTH prices forever, so a naive FROM match
    // reads "still at old price" eternally (the first live
    // verify, 2026-11-03: new:1 old:1 on a card showing $15,472
    // with $16,308 struck). The FROM count below therefore only
    // counts cards whose old price appears in NON-struck text.
    const cardTextSansStrike = el => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let out = "";
      let n;
      while ((n = walker.nextNode())) {
        let struck = false;
        let p = n.parentElement;
        while (p) {
          try {
            const cs = window.getComputedStyle(p);
            if (cs && /line-through/.test(
              (cs.textDecorationLine || "") + " " + (cs.textDecoration || ""))) {
              struck = true;
            }
          } catch (e) { /* style read is best-effort */ }
          if (struck || p === el) break;
          p = p.parentElement;
        }
        if (!struck) out += (n.nodeValue || "") + " ";
      }
      return out;
    };
    const scan = () => ({
      atNew: listingCardsIn(null, t => listingTextMatches(t, plan.toCar)).length,
      atOld: plan.fromPrice == null ? 0 :
        listingCardsIn(null, t => listingTextMatches(t, plan.fromCar))
          .filter(c => listingTextMatches(cardTextSansStrike(c), plan.fromCar)).length
    });
    // Search-assist first (v2.1.78, header note 38): the
    // list's own search renders the edited card; the settle
    // remains the fallback when search yields nothing.
    await searchAssistRender(() => {
      const s0 = scan();
      return s0.atNew > 0 || s0.atOld > 0;
    });
    if (scanSearchPath === "none") await settleSellingList();
    if (!countSellingCards()) {
      if (await recoverToSellingPageForUpdate("verify_scan")) return;
      // [ENV-DEFER-339-HOOK-PRICE-VERIFY-1-BEGIN]
      envStarveScanNote339({ vis: settleVisibility.state,
        sawHidden: settleVisibility.sawHidden,
        census: countSellingCards(), strict: 0 });
      // [ENV-DEFER-339-HOOK-PRICE-VERIFY-1-END]
      await fail(settleNotFoundReason(), "price_verify_probe",
        JSON.stringify({ reason: "selling_list_never_settled" }));
      return;
    }
    let s = scan();
    recordStepNote("price_verify_scan",
      "new:" + s.atNew + " old:" + s.atOld + " cards:" + countSellingCards() +
      " vis:" + (settleVisibility.state || "unknown") +
      " search:" + scanSearchPath +
      " assist:" + scanAssistStage + " card:" + scanCardState);
    if (s.atOld > 0 && s.atNew <= 1) {
      // Facebook can lag the card paint after an edit; one
      // patient re-look before declaring the edit unproven.
      await sleep(15000);
      await settleSellingList();
      s = scan();
      recordStepNote("price_verify_rescan", "new:" + s.atNew + " old:" + s.atOld);
    }
    if (s.atNew === 1 && s.atOld === 0) {
      try {
        job.listingCheckpoint = { stage: "done", ts: Date.now() };
        await chrome.storage.local.set({ current_posting_job: job });
      } catch (_) { /* the checkpoint is advisory */ }
      recordStepNote("price_update_verified", plan.fromPrice + " -> " + plan.toPrice);
      await report("AUTOLAUNCH_JOB_PRICE_UPDATED", {});
      return;
    }
    // §4E identity verdict (v2.1.130, header note 54): the
    // strict counts can neither prove nor convict when a
    // twin muddies them (a twin at the FROM price keeps
    // atOld > 0 forever; two cars at the TO price make
    // atNew 2). Ask the identity question instead: find
    // THIS car's card — by its memory ID, or as the
    // unique title card under the stock-filtered render —
    // and read the price it shows now.
    const idCard = await identityCardForVerify(plan, cardTextSansStrike);
    if (idCard) {
      const amounts = priceAmountsIn(cardTextSansStrike(idCard));
      const shown = amounts.length ? amounts[0] : null;
      recordStepNote("price_verify_identity",
        "shown:" + shown + " expect:" + plan.toPrice);
      if (shown === plan.toPrice) {
        try {
          job.listingCheckpoint = { stage: "done", ts: Date.now() };
          await chrome.storage.local.set({ current_posting_job: job });
        } catch (_) { /* the checkpoint is advisory */ }
        recordStepNote("price_update_verified",
          plan.fromPrice + " -> " + plan.toPrice + " (identity)");
        await report("AUTOLAUNCH_JOB_PRICE_UPDATED", {});
        return;
      }
      if (shown != null) {
        await fail("price_update_not_applied", "price_verify_identity",
          JSON.stringify({ shown, expect: plan.toPrice }));
        return;
      }
    }
    if (s.atNew > 1) {
      await fail("price_update_ambiguous", "price_verify_scan", JSON.stringify(s));
      return;
    }
    // [ENV-DEFER-339-HOOK-PRICE-VERIFY-2-BEGIN]
    if (s.atNew === 0 && s.atOld === 0) {
      envStarveScanNote339({ vis: settleVisibility.state,
        sawHidden: settleVisibility.sawHidden,
        census: countSellingCards(), strict: 0 });
    }
    // [ENV-DEFER-339-HOOK-PRICE-VERIFY-2-END]
    await fail(s.atOld > 0 ? "price_update_not_applied" : "price_update_unproven",
      "price_verify_scan", JSON.stringify(s));
  }

  // [PRICE-RECOVERY-338-BEGIN] — price-edit escalation
  // ladder (v2.1.138, header note 88). Spec: the
  // failure-recovery spec of 2026-11-15, amendment of
  // 2026-11-16 ("price-edit escalation to delete+repost —
  // APPROVED"). Three pieces, update_price jobs only:
  //   - verify-before-retry (runPricePreverify338): a retry
  //     run reads the listing FIRST, on the Selling page,
  //     with the verify phase's own discipline (search
  //     assist, settle, strike-aware prices). Target price
  //     already live completes the job as success — the
  //     background advances the stamp — with NO editor
  //     hunt. Old price proven live (identity-bound) arms
  //     this run's escalation proof and the edit proceeds.
  //     A listing that cannot be read or identified fails
  //     safe as price_recovery_unverifiable: no edit
  //     attempted, no attempt counted, no escalation.
  //   - the escalation hook (tryPriceEscalation338, called
  //     from fail()): on the FINAL attempt, with the old
  //     price proven live by this run's preverify, the job
  //     does not fail — it opens the listing to prove
  //     identity there (§4E), then converts.
  //   - the identity step (runPriceEscalationIdentity338):
  //     VIN (or stock, or the Design-A address memory)
  //     proven on the listing's own page flips the STORED
  //     job to a delete; the ordinary delete flow performs
  //     the removal and its fresh-load proof, and only its
  //     confirmed finish queues the fresh post (background
  //     settle). Wrong VIN or unverifiable identity stops
  //     everything: no delete, no post, needs-you.
  // [PURE-PRICE-RECOVERY-338-BEGIN] — extracted and
  // unit-exercised by the test harness; keep these free of
  // DOM/chrome references (values in, values out).
  // The preverify verdict. Identity-bound reads decide on
  // the shown price alone; census reads (no identity card)
  // may settle or proceed but NEVER arm escalation proof —
  // provenOldPrice rides only on identity-grade evidence,
  // and "absent" requires the caller's delayed second look.
  function decidePricePreverify338(read) {
    const r = read || {};
    const shown = r.shown == null ? null : r.shown;
    if (r.idResolved && shown != null) {
      if (shown === r.toPrice) {
        return { verdict: "settle", proofGrade: "identity" };
      }
      return { verdict: "proceed", proofGrade: "identity",
        provenOldPrice: shown };
    }
    if (r.titleCount === 1 && r.strictAtNew === 1 && r.strictAtOld === 0) {
      return { verdict: "settle", proofGrade: "census" };
    }
    if (r.titleCount === 1 && r.strictAtOld >= 1 && r.strictAtNew === 0) {
      return { verdict: "proceed", proofGrade: "census",
        provenOldPrice: null };
    }
    if (r.absentProven) return { verdict: "absent" };
    return { verdict: "unverifiable" };
  }
  // Failures that must never escalate: the job pointed at
  // the wrong car or an unreadable one (identity problems
  // are a human's to resolve), the payload itself was
  // invalid, the run crashed, or Facebook interrupted with
  // a checkpoint. Matched as prefixes — the crash and
  // checkpoint banners carry sentences after the stem.
  const PRICE_ESCALATION_EXCLUDED_338 = [
    "price_update_wrong_listing",
    "price_identity_unreadable",
    "price_update_payload_invalid",
    "price_update_job_incomplete",
    "The price update hit an unexpected error",
    "Facebook is asking"
  ];
  // The escalation trigger: the FINAL attempt (attempts
  // spent + this run reaches the budget of 3), the old
  // price proven live by this run's preverify, and a
  // failure the ladder is allowed to answer.
  function decidePriceEscalation338(state) {
    const s = state || {};
    const spent = (typeof s.attemptsSpent === "number" &&
      isFinite(s.attemptsSpent) && s.attemptsSpent > 0)
      ? Math.floor(s.attemptsSpent) : 0;
    if (spent + 1 < 3) return { escalate: false, why: "budget remains" };
    if (s.provenOldPrice == null) {
      return { escalate: false, why: "no proven old price" };
    }
    if (s.toPrice != null && s.provenOldPrice === s.toPrice) {
      return { escalate: false, why: "proven price is the target" };
    }
    const f = String(s.failure || "");
    for (const x of PRICE_ESCALATION_EXCLUDED_338) {
      if (f === x || f.indexOf(x) === 0) {
        return { escalate: false, why: "excluded failure: " + x };
      }
    }
    return { escalate: true,
      why: "final attempt failed with the old price proven live" };
  }
  // The identity step's verdict map (§4E delete identity:
  // car + VIN). A VIN or stock read on the listing converts;
  // a FOREIGN VIN stops everything; an unreadable listing
  // converts only when the Design-A address memory names
  // this listing (the same premise the price editor gate
  // runs on) — otherwise it stops too.
  function decidePriceEscalationIdentity338(read) {
    const r = read || {};
    if (r.verdict === "vin") return { action: "convert", via: "vin" };
    if (r.verdict === "stock") return { action: "convert", via: "stock" };
    if (r.verdict === "wrong") return { action: "stop_wrong" };
    if (r.hasMemory) return { action: "convert", via: "memory" };
    return { action: "stop_unreadable" };
  }
  // [PURE-PRICE-RECOVERY-338-END]

  // The verify phase's strike-aware card text, carried
  // here because the original is local to
  // runUpdatePriceVerifyBody and that flow stays untouched:
  // a price DROP renders the new price with the old one
  // struck through beside it, and only non-struck text may
  // be read as the price a card SHOWS.
  function priceCardTextSansStrike338(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let out = "";
    let n;
    while ((n = walker.nextNode())) {
      let struck = false;
      let p = n.parentElement;
      while (p) {
        try {
          const cs = window.getComputedStyle(p);
          if (cs && /line-through/.test(
            (cs.textDecorationLine || "") + " " + (cs.textDecoration || ""))) {
            struck = true;
          }
        } catch (e) { /* style read is best-effort */ }
        if (struck || p === el) break;
        p = p.parentElement;
      }
      if (!struck) out += (n.nodeValue || "") + " ";
    }
    return out;
  }

  // THIS car's card for the preverify read: the memory ID
  // names it outright when a rendered title card carries
  // it; a unique title card is the car when nothing better
  // exists; failing that, one search-assisted render and
  // the same two questions again. (Written against
  // listingCardsIn's text-matcher convention directly.)
  async function priceIdentityCard338(plan) {
    const titleOf = t => listingTitleMatches(t, plan.toCar);
    const pick = cards => {
      if (listingMemory && listingMemory.listingId) {
        const byId = cards.filter(c =>
          noteListingIdFromCard(c) === listingMemory.listingId);
        if (byId.length === 1) return byId[0];
        if (cards.length) return null;
      }
      return cards.length === 1 ? cards[0] : null;
    };
    let hit = pick(listingCardsIn(null, titleOf));
    if (hit) return hit;
    await searchAssistRender(
      () => listingCardsIn(null, titleOf).length === 1);
    return pick(listingCardsIn(null, titleOf));
  }

  async function stashPriceRecovery338(patch) {
    job.priceRecovery = Object.assign({}, job.priceRecovery || {}, patch);
    try {
      await chrome.storage.local.set({ current_posting_job: job });
    } catch (e) { /* the in-memory job carries it this incarnation */ }
  }

  // The fail-safe exit for an unreadable listing: the
  // stored reason is the ladder's own, so the background
  // re-queues WITHOUT counting an attempt.
  async function failPriceRecoveryUnverifiable338() {
    recordStepNote("price_recovery_preverify",
      "unverifiable — no attempt counted");
    await fail("Price update paused: AutoLaunch could not read this " +
      "listing on Facebook, so this try was not counted as an " +
      "attempt. It will check again automatically.",
      "price_recovery_unverifiable");
  }

  // Verify-before-retry (ladder rung 2): runs on a retry
  // run (attempts already spent) before the listing phase.
  async function runPricePreverify338() {
    const plan = priceUpdatePlan(job);
    if (!plan.ok) {
      await fail(plan.reason, "price_update_plan",
        JSON.stringify({ from: updateFromPrice, to: updateToPrice }));
      return;
    }
    say("Checking the listing's price on Facebook before trying again…",
      "#2563eb");
    if (!onSellingPage()) {
      if (await recoverToSellingPageForUpdate("preverify338")) return;
      window.location.href =
        "https://www.facebook.com/marketplace/you/selling";
      return;
    }
    const cardTextSansStrike = priceCardTextSansStrike338;
    const scan = () => ({
      atNew: listingCardsIn(null,
        t => listingTextMatches(t, plan.toCar)).length,
      atOld: plan.fromPrice == null ? 0 :
        listingCardsIn(null, t => listingTextMatches(t, plan.fromCar))
          .filter(c =>
            listingTextMatches(cardTextSansStrike(c), plan.fromCar)).length
    });
    const titleCount = () =>
      listingCardsIn(null, t => listingTitleMatches(t, plan.toCar)).length;
    // Search-assist first, settle as the fallback — the
    // verify phase's own discipline (header note 38).
    await searchAssistRender(() => {
      const s0 = scan();
      return s0.atNew > 0 || s0.atOld > 0;
    });
    if (scanSearchPath === "none") await settleSellingList();
    if (!countSellingCards()) {
      if (await recoverToSellingPageForUpdate("preverify338")) return;
      await failPriceRecoveryUnverifiable338();
      return;
    }
    let s = scan();
    let idCard = await priceIdentityCard338(plan);
    let shown = null;
    let listingId = null;
    if (idCard) {
      const amounts = priceAmountsIn(cardTextSansStrike(idCard));
      shown = amounts.length ? amounts[0] : null;
      listingId = noteListingIdFromCard(idCard);
    }
    let absentProven = false;
    if (!idCard && titleCount() === 0) {
      // The delete flow's goal-achieved discipline: a
      // delayed second look on the settled list before
      // "gone" may be concluded — and only from a page that
      // demonstrably rendered other cards.
      await sleep(20000);
      await settleSellingList();
      s = scan();
      idCard = await priceIdentityCard338(plan);
      if (idCard) {
        const amounts = priceAmountsIn(cardTextSansStrike(idCard));
        shown = amounts.length ? amounts[0] : null;
        listingId = noteListingIdFromCard(idCard);
      }
      absentProven = !idCard && titleCount() === 0 && countSellingCards() > 0;
    }
    const dec = decidePricePreverify338({
      shown, idResolved: !!idCard, toPrice: plan.toPrice,
      strictAtNew: s.atNew, strictAtOld: s.atOld,
      titleCount: titleCount(), absentProven
    });
    recordStepNote("price_recovery_preverify",
      dec.verdict + " shown:" + shown + " new:" + s.atNew +
      " old:" + s.atOld + " proof:" + (dec.proofGrade || "none"));
    if (dec.verdict === "settle") {
      try {
        job.listingCheckpoint = { stage: "done", ts: Date.now() };
        await chrome.storage.local.set({ current_posting_job: job });
      } catch (_) { /* the checkpoint is advisory */ }
      recordStepNote("price_update_verified",
        plan.fromPrice + " -> " + plan.toPrice + " (preverify)");
      await report("AUTOLAUNCH_JOB_PRICE_UPDATED", {});
      return;
    }
    if (dec.verdict === "proceed") {
      await stashPriceRecovery338({
        preverifyDone: true,
        provenOldPrice: dec.provenOldPrice != null
          ? dec.provenOldPrice : null,
        proofGrade: dec.proofGrade || null,
        listingId: listingId || null
      });
      await runUpdatePriceListing();
      return;
    }
    if (dec.verdict === "absent") {
      await fail("Price update stopped: this car's listing is no " +
        "longer on Facebook, so there is nothing to update — the " +
        "car can be posted again from the app.",
        "price_recovery_listing_gone");
      return;
    }
    await failPriceRecoveryUnverifiable338();
  }

  // The escalation hook, called from fail() after the
  // listing-memory fallback: on the final attempt, with the
  // old price proven live by this run's preverify, arm the
  // identity step and open the listing. Returns true when
  // the failure was converted — fail() then reports
  // nothing. Any doubt returns false and the ordinary
  // failure proceeds (the background settles it: terminal
  // needs-you at budget end).
  async function tryPriceEscalation338(bannerText) {
    try {
      if (jobAction !== "update_price") return false;
      if (!job.priceRecovery) return false;
      if (job.priceEscalation) return false;
      const dec = decidePriceEscalation338({
        attemptsSpent: job.priceRecovery.attempts,
        provenOldPrice: job.priceRecovery.provenOldPrice,
        toPrice: updateToPrice,
        failure: bannerText
      });
      if (!dec.escalate) return false;
      const listingId = job.priceRecovery.listingId ||
        (listingMemory && listingMemory.listingId) || null;
      if (!listingId) return false;
      job.priceEscalation = {
        stage: "identity",
        listingId: String(listingId),
        toPrice: updateToPrice != null ? updateToPrice : null,
        provenOldPrice: job.priceRecovery.provenOldPrice,
        attempts: (job.priceRecovery.attempts || 0) + 1,
        armedAt: new Date().toISOString()
      };
      await chrome.storage.local.set({ current_posting_job: job });
      recordStepNote("price_escalation_armed",
        "attempts exhausted with the old price proven live — " +
        "opening the listing to verify its VIN before removing it");
      window.location.href =
        "https://www.facebook.com/marketplace/item/" +
        job.priceEscalation.listingId;
      await sleep(8000);
      return true;
    } catch (e) { return false; }
  }

  // The identity step's listing read: the seller
  // description is the authoritative scope (§4E reads the
  // description the same way); the whole page text is the
  // weaker fallback, and listingIdentityInText weights it
  // accordingly.
  function priceEscalationIdentityText338() {
    try {
      const els = Array.from(
        document.querySelectorAll("div, section, article"));
      let best = null;
      for (const el of els) {
        const t = String(el.innerText || "").trim();
        if (!t || t.length > 4000) continue;
        if (!/seller'?s description/i.test(t)) continue;
        if (!/(stock|vin)/i.test(t)) continue;
        if (!best || t.length < best.length) best = t;
      }
      if (best) return { text: best, authoritative: true };
    } catch (e) { /* fall through to the page-text read */ }
    let bodyText = "";
    try { bodyText = (document.body && document.body.innerText) || ""; }
    catch (e) { /* unreadable page — the verdict says so */ }
    return { text: bodyText, authoritative: false };
  }

  // The identity step: prove THIS listing is THIS car
  // before anything is removed. Conversion flips the
  // stored job to a delete and hands over to the ordinary
  // delete flow on the Selling page — its strict match,
  // its menu discipline and its fresh-load proof are the
  // removal; there is no second deleter.
  async function runPriceEscalationIdentity338() {
    const esc = job.priceEscalation || {};
    say("Verifying this listing is the right car before removing it…",
      "#2563eb");
    await sleep(4000);
    let read = priceEscalationIdentityText338();
    let idv = listingIdentityInText(read.text, car, read.authoritative);
    if (idv.verdict === "unreadable") {
      await sleep(4000);
      read = priceEscalationIdentityText338();
      idv = listingIdentityInText(read.text, car, read.authoritative);
    }
    const dec = decidePriceEscalationIdentity338(
      { verdict: idv.verdict, hasMemory: !!listingMemory });
    recordStepNote("price_escalation_identity",
      idv.verdict + (idv.via ? " via " + idv.via : "") +
      (read.authoritative ? " (description)" : " (page text)") +
      " -> " + dec.action);
    if (dec.action === "stop_wrong") {
      await fail("Needs you: the listing this price job pointed at " +
        "carries a different car's VIN, so nothing was deleted and " +
        "nothing was reposted. Please check this car on Facebook.",
        "price_escalation_identity");
      return;
    }
    if (dec.action === "stop_unreadable") {
      await fail("Needs you: AutoLaunch could not verify this " +
        "listing's VIN, so nothing was deleted and nothing was " +
        "reposted. Please check this car on Facebook.",
        "price_escalation_identity");
      return;
    }
    job.action = "delete";
    job.priceEscalation = Object.assign({}, esc, {
      stage: "delete", identityVia: dec.via || idv.via || null
    });
    try {
      await chrome.storage.local.set({ current_posting_job: job });
    } catch (e) { /* the navigation below is moot without the write */ }
    recordStepNote("price_escalation_convert",
      "identity proven (" + (dec.via || idv.via || "?") + ") — " +
      "removing the listing; the car posts fresh once the removal " +
      "is proven");
    window.location.href =
      "https://www.facebook.com/marketplace/you/selling";
    await sleep(8000);
  }
  // [PRICE-RECOVERY-338-END]

  // [PURE-ATTACH-FLOW-BEGIN] — extracted and unit-exercised
  // by the test harness; keep free of DOM/chrome references.
  // Edit-flow attach decisions (v2.1.88, header note 43).
  // attachVideoPlan: the job payload's shape gate — the car
  // identity fields, a positive POSTED price (the strict
  // matcher's target), and the resolved reel (URL + id).
  // Anything missing fails the job before a page is touched.
  function attachVideoPlan(jobLike) {
    const car = (jobLike && jobLike.car) || null;
    const postedPrice = Number(jobLike && jobLike.attachPostedPrice);
    const reel = (jobLike && jobLike.attachReel) || null;
    if (!car || !car.year || !car.make || !car.model) {
      return { ok: false, reason: "attach_job_incomplete" };
    }
    if (!isFinite(postedPrice) || postedPrice <= 0) {
      return { ok: false, reason: "attach_payload_invalid" };
    }
    if (!reel || typeof reel.url !== "string" || !reel.url || !reel.reelId) {
      return { ok: false, reason: "attach_reel_missing" };
    }
    return {
      ok: true,
      postedPrice,
      matcherCar: Object.assign({}, car, { price: postedPrice }),
      reelUrl: reel.url,
      reelId: reel.reelId
    };
  }
  // The editor identity gate: the editor's price field must
  // read back the POSTED price. A field showing anything
  // else is a different listing (or a moved price) — abort
  // having changed nothing; no readable value proves
  // nothing.
  function attachEditorIdentityVerdict(shownPrice, postedPrice) {
    if (shownPrice == null || !isFinite(Number(shownPrice))) return "unproven";
    return Number(shownPrice) === Number(postedPrice) ? "ok" : "wrong_listing";
  }
  // Identity-gate stability (v2.1.129, background
  // note 80): when may the editor hunt ACT on a
  // sample's raw verdict? gateIdentityValueShape329
  // classifies the candidate's shown value: a price
  // field shows a price — digits with only money
  // punctuation — while a value carrying letters is
  // some other control (the Nov 15 ZT7042A attempt-1
  // shape: the Selling SEARCH box, whose text
  // moneyNumber strips to a phantom "2027") and is
  // never judged at all. decideGateIdentityAction329
  // then demands the SAME candidate value shown
  // stable for the stability window
  // (GATE_IDENTITY_STABLE_MS329, sampled on the
  // hunt's existing 400ms poll, inside its existing
  // 25s deadline) before the raw verdict — "ok" or
  // "wrong_listing" — may be acted on; anything else
  // waits. A candidate that never stabilizes is
  // never judged: the hunt ends unproven, exactly
  // the fail-safe it has always had.
  const GATE_IDENTITY_STABLE_MS329 = 1500;
  function gateIdentityValueShape329(value) {
    const v = String(value == null ? "" : value).trim();
    if (!v || !/\d/.test(v)) return "text";
    return /^[\d$,.\s-]+$/.test(v) ? "money" : "text";
  }
  function decideGateIdentityAction329(obs) {
    const o = obs || {};
    if (gateIdentityValueShape329(o.value) !== "money") {
      return "wait";
    }
    if ((Number(o.stableMs) || 0) <
        GATE_IDENTITY_STABLE_MS329) {
      return "wait";
    }
    return (o.verdict === "ok" ||
      o.verdict === "wrong_listing")
      ? o.verdict : "wait";
  }
  // The editor phase's next step, from the counter and the
  // attach outcome: a form already carrying a video is the
  // no-op path; a verified attach earns the Save click —
  // and so does a form whose counter reads the clip on a
  // fresh read after an attempt whose own read-back lagged
  // (the counter is the witness; its timing is Facebook's);
  // anything else fails WITHOUT saving.
  function decideAttachEditorNext(obs) {
    const o = obs || {};
    if (!o.outcome && o.counter >= 1) return "already";
    if (o.outcome && (o.outcome.verified === true || o.counter >= 1)) return "save";
    return "fail";
  }
  // The verify phase's verdict: the reopened editor's
  // counter is the only evidence. >= 1 reports the attach;
  // 0 fails it — saved or not, nothing is consumed on a 0.
  function decideAttachVerifyNext(obs) {
    const o = obs || {};
    return o.counter >= 1 ? "report" : "fail";
  }
  // The counter-zero rescue (v2.1.141, header note 91):
  // the editor counter is a caption regex (Videos - N / 1)
  // over the reopened editor's page text - a render
  // artifact, not the listing's media. On 2026-11-17 an
  // adopted attach saved a video that plays on the live
  // listing while the reopened editor never rendered the
  // caption: the counter sat at 0 for the whole patience
  // window and the job failed a success (Tacoma HA4222B).
  // Once a save has landed, the live listing is the only
  // verdict the chain path trusts; a counter of 0 now
  // earns that same listing read instead of an instant
  // failure. This decider only routes - it never reports
  // and never fails by itself: counter >= 1 keeps the
  // existing report path; anything else goes to the
  // listing, whose patient read renders the verdict.
  function decideAttachVerifyRescue341(obs) {
    const o = obs || {};
    return o.counter >= 1 ? "none" : "listing_verify";
  }
  // The settle beat (v2.1.89, header note 44): after a
  // verified editor attach, the counter is polled for the
  // settle window before Save may be clicked. Every
  // sample must read >= 1 — one 0 inside the window means
  // the clip dropped after its verdict, and the attach is
  // unverified (the caller exits without saving).
  const ATTACH_SETTLE_WINDOW_MS = 10000;
  const ATTACH_SETTLE_POLL_MS = 1000;
  function decideAttachSettle(samples) {
    if (!Array.isArray(samples) || !samples.length) return "empty";
    for (const s of samples) {
      if (!(Number(s) >= 1)) return "dropped";
    }
    return "stable";
  }
  // The ingest dwell (v2.1.93, header note 46): the
  // settle beat's successor. Samples are composite — the
  // Videos counter as a number, the Remove-video
  // control's presence, the loading notice — taken ~1s
  // apart after the attach outcome first allows Save.
  // "stable" requires a trailing run of
  // ATTACH_DWELL_CLEAN_SAMPLES consecutive clean samples
  // (counter >= 1, Remove present, nothing loading): the
  // clip must not merely read on the form, it must sit
  // finished. A newest sample with counter < 1 is
  // "dropped" (the clip left the form — the note-44
  // rule). Anything else is "waiting"; the caller bounds
  // the total wait (ATTACH_DWELL_CAP_MS) and fails
  // WITHOUT saving when it expires.
  const ATTACH_DWELL_CLEAN_SAMPLES = 20;
  const ATTACH_DWELL_CAP_MS = 150000;
  // The EDIT flow's processing budget (v2.1.94, header
  // note 47): 300s base + 30s per MB, capped at 900s.
  // Deliberately NOT reelProcessBudgetMs — that formula
  // (120s + 10s/MB) stays the create flow's, sized for
  // the composer's faster ingest; the editor's ingest
  // proved bursty enough to outrun 172s on a 1.9 MB
  // clip while finishing a 4.7 MB clip inside it.
  function editAttachBudgetMs(blobSize) {
    const mb = (typeof blobSize === "number" && isFinite(blobSize) &&
      blobSize > 0) ? blobSize / 1000000 : 0;
    return Math.min(900000, Math.round(300000 + mb * 30000));
  }
  function decideAttachDwell(samples) {
    if (!Array.isArray(samples) || !samples.length) return "waiting";
    const last = samples[samples.length - 1] || {};
    if (!(Number(last.count) >= 1)) return "dropped";
    let run = 0;
    for (let i = samples.length - 1; i >= 0; i--) {
      const s = samples[i] || {};
      if (Number(s.count) >= 1 && s.remove === true &&
          s.loading === false) run += 1;
      else break;
    }
    return run >= ATTACH_DWELL_CLEAN_SAMPLES ? "stable" : "waiting";
  }
  // The editor attempt's mechanism choice (v2.1.89): CDP
  // file injection is primary; ANY CDP/download failure
  // falls back to the DataTransfer set for that attempt,
  // and the reason rides the attempt record into the
  // reel_attach diag.
  function decideEditAttachMech(cdpRes) {
    if (cdpRes && cdpRes.ok === true) return { mech: "cdp", reason: null };
    return { mech: "datatransfer",
      reason: (cdpRes && cdpRes.error) || "cdp_unavailable" };
  }
  // The temp-file name the worker saves the reel under
  // (v2.1.89): the reel's own file name behind a fixed
  // prefix, path-safe — the worker's guard accepts exactly
  // this shape.
  function reelTempFilename(name) {
    const base = String(name || "reel.mp4").split("/").pop().split("?")[0];
    return "autolaunch-reel-" +
      (base.replace(/[^A-Za-z0-9._-]/g, "_") || "reel.mp4");
  }
  // The no-take window (v2.1.96, header note 49): an
  // injection the editor never registers — no Remove
  // control, no counter attach, no loading notice, EVER —
  // cannot be saved by waiting: the WT70017B proof sat at
  // count 0 for its full ~390s run. The attempt polls each
  // injection through one window of ATTACH_NO_TAKE_WINDOW_MS;
  // a window that closes with everAttached still false is
  // a no-take. The caller re-injects ONCE through the
  // alternate mechanism and opens a second window; a
  // second silent window ends the attempt "no_take".
  const ATTACH_NO_TAKE_WINDOW_MS = 60000;
  function decideAttachNoTake(elapsedMs, everAttached) {
    if (everAttached) return false;
    return typeof elapsedMs === "number" && isFinite(elapsedMs) &&
      elapsedMs >= ATTACH_NO_TAKE_WINDOW_MS;
  }
  // The alternate injection mechanism (v2.1.96, header
  // note 49): decideEditAttachMech's mirror — whichever
  // mechanism the attempt did NOT use. The reason marks
  // the switch as the no-take re-injection in the record.
  function alternateAttachMech(mech) {
    return mech === "cdp"
      ? { mech: "datatransfer", reason: "no_take_reinject" }
      : { mech: "cdp", reason: "no_take_reinject" };
  }
  // The ingestion ruling (v2.1.135, note 85): which
  // witness proves the delivered file registered in
  // the editor. "counter" — the Videos counter reads
  // the clip (the note-42 witness; the attempt poll's
  // normal verdict path owns it, unchanged). "tray" —
  // the counter still reads 0, but the editor's media
  // tray itself holds a video item (videoMediaSignal:
  // a blob <video> preview, or a blob tile in the
  // media area — the create flow's attached-evidence):
  // the delivery landed, and judging it by the
  // counter alone is what declared no_take on a
  // landed file and re-injected a second copy into a
  // one-video editor on Nov 16 ("Videos · 2 / 1",
  // verdicts:1:no_take, upload_posts:0). "none" —
  // neither witness: the no-take discipline above
  // decides, exactly as before.
  function decideAttachIngestion(obs) {
    const o = obs || {};
    if (typeof o.count === "number" && o.count >= 1) {
      return "counter";
    }
    if (o.trayVideo === true) return "tray";
    return "none";
  }
  // The menu ladder (v2.1.97, header note 50): the card's
  // menu can open as a reduced variant with no Edit entry
  // at all (GT26507B + FT60111A died there —
  // attach_edit_item_not_found on a menu reading "Mark as
  // pending | Mark as sold | See details | Report buyer").
  // The escalation over the sequence of item lists
  // observed so far: "proceed" the moment any list offers
  // Edit; "reopen" once, after the bounded re-read of the
  // first menu still shows no Edit; "fallback" after the
  // reopened menu also shows none — the memory route when
  // hasListingId, else the details route; "fail" when the
  // fallback route produced no editor either. The details
  // item's own presence is deliberately NOT a decider
  // input: the two proven menus both carried "See
  // details", so its absence from an observed list would
  // be news for the diag, not a gate — the item-page route
  // rests on the card's item link, not on the menu.
  const ATTACH_MENU_REREAD_MS = 12000;
  function attachMenuHasEdit(items) {
    if (!Array.isArray(items)) return false;
    return items.some(t => /^edit( listing)?$/i
      .test(String(t || "").trim().replace(/\s+/g, " ")));
  }
  function decideAttachMenuEscalation(obs) {
    const o = obs || {};
    const seen = Array.isArray(o.seen) ? o.seen : [];
    for (const items of seen) {
      if (attachMenuHasEdit(items)) return "proceed";
    }
    if (seen.length === 0) return "reread";
    if (seen.length === 1) return "reopen";
    if (seen.length === 2) return o.hasListingId ? "memory" : "details";
    return "fail";
  }
  // [PURE-ATTACH-FLOW-END]
  // [REEL326-BEGIN]
  // Editor-attach delivery witnesses + the no-take
  // fix (v2.1.126, background note 77). Three lanes,
  // all fail-open, all riding the existing step-note
  // channel into the queue row's field_diag:
  // (1) the input stability gate + per-rung witness —
  // the attempt waits for the editor's video input
  // to be the SAME connected node across two samples
  // before the first set, and re-resolves the input
  // at the no-take re-injection instead of writing
  // to the node captured at attempt start (a node
  // the editor's re-render replaced is a silent
  // black hole for both mechanisms);
  // (2) a MutationObserver tray watch per rung: did
  // the media tray change AT ALL after the set, and
  // did the input node survive the window;
  // (3) the network witness's content handles — the
  // background watches the tab's Network domain for
  // the delivery window; start/stop here only carry
  // its summary into the step notes.
  function attachInputWitness326(input, marker) {
    try {
      if (!input) return "none";
      const acc = String(input.getAttribute("accept") || "")
        .slice(0, 24);
      return "accept:" + (acc || "-") + " marker:" + marker +
        " conn:" + (input.isConnected ? 1 : 0);
    } catch (e) { return "err"; }
  }
  async function waitForStableVideoInput326(budgetMs) {
    const deadline = Date.now() + budgetMs;
    let prev = null;
    for (;;) {
      const cur = findVideoInput();
      if (cur && prev && cur === prev && cur.isConnected) {
        return { input: cur, stable: true };
      }
      if (cur) prev = cur;
      if (Date.now() >= deadline) {
        return { input: cur || prev, stable: false };
      }
      await sleep(750);
    }
  }
  function startTrayWatch326(input, name) {
    const w = { added: 0, media: 0, obs: null };
    try {
      const mo = new MutationObserver(muts => {
        for (const m of muts) {
          const nodes = m.addedNodes || [];
          for (let i = 0; i < nodes.length; i++) {
            const n = nodes[i];
            w.added += 1;
            try {
              if (n.nodeType === 1 &&
                  (n.tagName === "VIDEO" ||
                   (typeof n.querySelector === "function" &&
                    !!n.querySelector(
                      "video, img[src^='blob:']")) ||
                   (name && String(n.textContent || "")
                     .includes(name)))) {
                w.media += 1;
              }
            } catch (e) { /* a node raced away */ }
          }
        }
      });
      mo.observe(document.body,
        { childList: true, subtree: true });
      w.obs = mo;
    } catch (e) { /* fail-open: no watch, no note */ }
    w.stop = () => {
      try { if (w.obs) w.obs.disconnect(); } catch (e) {}
      return "added:" + w.added + " media:" + w.media +
        " input_gone:" + ((input && !input.isConnected) ? 1 : 0);
    };
    return w;
  }
  async function netWitnessStart326() {
    try { await cdpRequest({ action: "netWitnessStart" }); }
    catch (e) { /* the witness never blocks the attach */ }
  }
  async function netWitnessStop326() {
    try {
      const r = await cdpRequest({ action: "netWitnessStop" });
      if (r && r.summary) {
        recordStepNote("attach_net_witness", r.summary);
      }
    } catch (e) { /* fail-open */ }
  }
  async function netWitnessMark326() {
    try { await cdpRequest({ action: "netWitnessMark" }); }
    catch (e) { /* fail-open */ }
  }
  // [REEL326-END]

  // Records the attach flow's phase on the STORED job, so a
  // fresh content-script incarnation (the Edit click may
  // navigate this tab) resumes at the right phase — the
  // price update's setPriceUpdateStage, twin for twin.
  async function setAttachVideoStage(stage, extra) {
    try {
      job.attachVideo = Object.assign({}, job.attachVideo || {},
        { stage, stageAt: new Date().toISOString() }, extra || {});
      await chrome.storage.local.set({ current_posting_job: job });
    } catch (_) { /* fail-open: worst case a phase re-runs */ }
  }

  // Notes parity (v2.1.124, background note 75): the
  // price flow's crossPhaseDiags treatment (2.91),
  // extended to the attach editor phase — its step
  // records are stashed on the stored job so a failure
  // surfacing in a LATER incarnation (the verify phase,
  // after the save's navigation) still carries the
  // editor's evidence into the queue row. Without it
  // the .123 desk failure reached the row with a
  // single entry: the editor's witnesses died with
  // its tab.
  async function stashAttachCrossPhase324(entries) {
    try {
      const keep = (entries || []).filter(Boolean);
      if (!keep.length) return;
      job.crossPhaseDiags =
        (Array.isArray(job.crossPhaseDiags) ? job.crossPhaseDiags : [])
          .concat(keep).slice(-12);
      await chrome.storage.local.set({ current_posting_job: job });
    } catch (_) { /* the in-page jobDiags above still stand */ }
  }

  // The delete flow's navigation recovery, attach twin.
  let attachVideoNavRecoveries = 0;
  async function recoverToSellingPageForAttach(reason) {
    if (attachVideoNavRecoveries >= 2) return false;
    attachVideoNavRecoveries += 1;
    recordStepNote("attach_nav_recover",
      reason + " | " + window.location.href.slice(0, 100));
    window.location.href = "https://www.facebook.com/marketplace/you/selling";
    await sleep(8000);
    return true;
  }

  // Hand the reel file to the editor's video input the
  // way the picker does (v2.1.89, header note 44): mark
  // the input, ask the worker to inject its on-disk copy
  // with DOM.setFileInputFiles, unmark whatever happens.
  // The reply is the CDP protocol's {ok} / {ok:false,
  // error} — decideEditAttachMech reads it.
  async function cdpSetReelFile(input, reelUrl, name) {
    if (!input) return { ok: false, error: "cdp_no_input" };
    if (!(await cdpEnsure("reel_attach"))) {
      return { ok: false,
        error: attemptsFor("reel_attach").cdpError || "cdp_attach_failed" };
    }
    input.setAttribute("data-autolaunch-cdp-target", "1");
    try {
      return await cdpRequest({
        action: "setFile",
        url: reelUrl,
        filename: reelTempFilename(name),
        selector: 'input[data-autolaunch-cdp-target="1"]',
        queueId: job.queueId || null,
        vin: (job.car && job.car.vin) || null
      });
    } finally {
      try { input.removeAttribute("data-autolaunch-cdp-target"); } catch (e) {}
    }
  }

  // One attach attempt against the EDIT form (v2.1.88;
  // the file set is v2.1.89's, header note 44): the
  // note-42 poll, unchanged in discipline — the done
  // verdict requires the Videos counter itself
  // (introProcessingVerdict), and a timeout NEVER
  // removes the clip. v2.1.96 (header note 49) adds the
  // no-take window inside the same poll: a silent first
  // window re-injects once through the alternate
  // mechanism; a silent second window ends "no_take".
  async function runEditAttachAttempt(blob, name, budgetMs, reelUrl) {
    // v2.1.126 (background note 77): the attempt opens
    // by waiting for the editor's video input to be
    // the SAME connected node across two samples —
    // 3.25 set the file on whatever node the first
    // lookup found, and on the scan -> menu -> Edit
    // route that node can be a pre-hydration instance
    // the editor replaces as its data lands, taking
    // the set with it (the Nov 15 FT60621 no-take:
    // CDP reported ok, no witness ever moved). The
    // gate is fail-open and bounded: an input that
    // never stabilizes is used anyway, as 3.25 did.
    const stab326 = await waitForStableVideoInput326(9000);
    let input = stab326.input;
    if (!input) {
      return { verdict: "no_input", everAttached: false,
        signature: false, elapsedMs: 0, budgetMs, readBack: 0,
        mech: null, mechReason: null };
    }
    recordStepNote("attach_input_stable",
      "stable:" + (stab326.stable ? 1 : 0));
    // The per-rung witness (v2.1.126, note 77): each
    // set stamps the node it is about to use; the
    // note after the set reads back the node's
    // accept, its connectedness, and whether a fresh
    // lookup still returns the SAME node — the three
    // facts whose absence made the Nov 15 no-take
    // undiagnosable from its trace.
    let markerSeq326 = 0;
    const stampInput326 = () => {
      markerSeq326 += 1;
      try {
        input.setAttribute("data-autolaunch-w326",
          "w326-" + markerSeq326);
      } catch (e) { /* a raced node: the witness says so */ }
      return "w326-" + markerSeq326;
    };
    const rungWitness326 = (mech, mark, ev) => {
      recordStepNote("attach_rung_witness",
        "mech:" + mech + " " +
        attachInputWitness326(input, mark) +
        " same:" + (findVideoInput() === input ? 1 : 0) +
        " ev:" + ev);
    };
    // The tray watch (v2.1.126, note 77): one
    // MutationObserver watch per rung — did ANYTHING
    // arrive in the tray after the set, and did the
    // input node survive the window?
    let tray326 = null;
    const armTray326 = () => {
      if (tray326) { try { tray326.stop(); } catch (e) {} }
      tray326 = startTrayWatch326(input, name);
    };
    const noteTray326 = () => {
      if (!tray326) return;
      const s326 = tray326.stop();
      tray326 = null;
      recordStepNote("attach_tray_watch", s326);
    };
    const mark1326 = stampInput326();
    // v2.1.89: CDP injection is the primary set; the
    // DataTransfer set survives as the attempt's fail-open
    // fallback, chosen purely by decideEditAttachMech.
    const mechPick = decideEditAttachMech(
      await cdpSetReelFile(input, reelUrl, name));
    // The DataTransfer set as a callable (v2.1.96): the
    // no-take re-injection below reuses exactly this set.
    const setViaDataTransfer = () => {
      const file = new File([blob], name, { type: blob.type || "video/mp4" });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      // v2.1.126 (background note 77): input then
      // change, the native order the create flow's
      // setVideoFileViaDataTransfer already fires —
      // 3.25's editor set fired change only, one of
      // the shapes the 3.20 diagnosis proved silent.
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      netWitnessMark326();
    };
    if (mechPick.mech === "datatransfer") {
      setViaDataTransfer();
    }
    rungWitness326(mechPick.mech, mark1326,
      mechPick.mech === "datatransfer" ? "input,change" : "-");
    armTray326();
    const startedAt = Date.now();
    // No-take state (v2.1.96, header note 49): the start
    // of the current injection's window, and whether the
    // one re-injection has been spent.
    let windowStart = startedAt;
    let reinjected = false;
    // v2.1.135 (note 85): the tray-proof latch — once
    // the tray itself shows the delivered clip, the
    // attempt is ingested; see decideAttachIngestion.
    let trayProof335 = false;
    let everAttached = false;
    let signature = false;
    let verdict = "wait";
    // Poll witness (v2.1.94, header note 47): the attempt's
    // observations ride the job's step notes — on any
    // change of the observed signature and at least every
    // 30s — so a slow ingest shows WHICH witness lagged
    // (counter, Remove control, loading notice) instead of
    // leaving a bare "timeout" as the only evidence.
    let pollSig = "";
    let pollNoteAt = 0;
    for (;;) {
      await sleep(1500);
      const count = videoAttachedCount();
      const obs = {
        stillLoading: videoLoadingNotice(),
        removePresent: !!removeVideoButton(),
        counterAttached: videoCounterAttached(),
        count,
        everAttached,
        elapsedMs: Date.now() - startedAt,
        timeoutMs: budgetMs
      };
      if (obs.removePresent || obs.counterAttached || obs.stillLoading) {
        everAttached = true;
        obs.everAttached = true;
      }
      if (obs.removePresent && !obs.stillLoading && count < 1) {
        signature = true; // processed signature up, counter not yet flipped
      }
      const sig = count + "|" + (obs.removePresent ? 1 : 0) + "|" +
        (obs.stillLoading ? 1 : 0) + "|" + (everAttached ? 1 : 0);
      if (sig !== pollSig || Date.now() - pollNoteAt >= 30000) {
        pollSig = sig;
        pollNoteAt = Date.now();
        recordStepNote("attach_poll",
          "t:" + Math.round(obs.elapsedMs / 1000) + "s count:" + count +
          " remove:" + (obs.removePresent ? 1 : 0) +
          " loading:" + (obs.stillLoading ? 1 : 0) +
          " ever:" + (everAttached ? 1 : 0));
      }
      verdict = introProcessingVerdict(obs);
      if (verdict !== "wait") break;
      // Tray proof (v2.1.135, note 85): the editor's
      // media tray can hold the delivered clip — the
      // black video tile in the tray, a blob media
      // element (videoMediaSignal, the create flow's
      // attached-evidence) — while the Videos counter
      // still reads 0. Judged on the counter alone,
      // the Nov 16 desk runs declared no_take on a
      // delivery that HAD landed and re-injected a
      // second copy into a one-video editor
      // ("Videos · 2 / 1"). Tray evidence concludes
      // the attempt as ingested: no no_take, no
      // re-injection. The save path's dwell and the
      // post-save verify keep the counter as their
      // own witness, unchanged.
      if (!trayProof335 &&
          decideAttachIngestion({ count,
            trayVideo: videoMediaSignal() }) === "tray") {
        trayProof335 = true;
        everAttached = true;
        recordStepNote("attach_tray_proof",
          "t:" + Math.round((Date.now() - startedAt) / 1000) +
          "s mech:" + mechPick.mech + " count:" + count);
        verdict = "tray";
        break;
      }
      // No-take window (v2.1.96, header note 49): this
      // injection has shown NO sign of registering for a
      // full window. Spend the one re-injection through
      // the alternate mechanism and open a fresh window
      // inside the same attempt + budget; a second silent
      // window ends the attempt "no_take" — fail fast
      // instead of burning the whole budget on a file the
      // editor never took.
      if (decideAttachNoTake(Date.now() - windowStart, everAttached)) {
        if (reinjected) { verdict = "no_take"; break; }
        noteTray326();
        recordStepNote("attach_no_take",
          "t:" + Math.round((Date.now() - startedAt) / 1000) +
          "s mech:" + mechPick.mech);
        const alt = alternateAttachMech(mechPick.mech);
        // v2.1.126 (background note 77): re-resolve
        // before re-injecting — the node captured at
        // attempt start may have been replaced during
        // the silent window, and a set on a detached
        // node can never register.
        const fresh326 = findVideoInput();
        if (fresh326 && fresh326 !== input) {
          recordStepNote("attach_rung_witness",
            "reresolved " +
            attachInputWitness326(fresh326, "w326-r"));
          input = fresh326;
        }
        const markR326 = stampInput326();
        if (alt.mech === "datatransfer") {
          setViaDataTransfer();
          recordStepNote("attach_reinject", "mech:datatransfer");
        } else {
          const r = await cdpSetReelFile(input, reelUrl, name);
          recordStepNote("attach_reinject",
            "mech:cdp" + (r && r.ok === true ? "" :
              " cdp_failed:" + ((r && r.error) || "unknown")));
        }
        rungWitness326(alt.mech, markR326,
          alt.mech === "datatransfer" ? "input,change" : "-");
        armTray326();
        // The record's mech names the mechanism the
        // attempt ends on; the step notes above carry the
        // full sequence.
        mechPick.mech = alt.mech;
        reinjected = true;
        windowStart = Date.now();
        pollSig = "";
      }
    }
    noteTray326();
    // v2.1.135 (note 85): a tray-proven attempt reads
    // back the clip the tray holds (the editor takes
    // exactly one video) even when the counter has
    // not flipped yet; every other verdict reads the
    // counter exactly as before.
    const readBack335 = verdict === "rejected" ? 0 :
      (verdict === "tray"
        ? Math.max(1, videoAttachedCount())
        : videoAttachedCount());
    return { verdict, everAttached, signature,
      elapsedMs: Date.now() - startedAt, budgetMs,
      readBack: readBack335,
      mech: mechPick.mech, mechReason: mechPick.reason };
  }

  // Attach the resolved reel inside the listing's editor
  // (v2.1.88): attachIntroVideo's outcome discipline aimed
  // at the edit form — download (relay then direct), the
  // duration gate, the size-scaled budget, one retry only
  // on the clean miss (decideReelVerify). The caller owns
  // the Save decision: verified is the only outcome that
  // may save.
  async function attachReelInEditor(reelUrl) {
    const outcome = { attempted: false, verified: false, attempts: 0,
      downloaded: false, blobSize: 0, readBack: 0, skip: null,
      attemptLog: [], budgetMs: 0 };
    outcome.attempted = true;
    // v2.1.126 (background note 77): the network
    // witness window opens with the delivery phase;
    // netWitnessStop326 closes it at the verdict.
    await netWitnessStart326();
    say("Adding this listing's video…");
    if (!findVideoInput()) {
      outcome.skip = "attach_video_input_not_found";
      return outcome;
    }
    let blob;
    try {
      blob = await fetchVideoBlob(reelUrl);
    } catch (e) {
      outcome.skip = "attach_video_download_failed";
      return outcome;
    }
    if (!blob || !blob.size) {
      outcome.skip = "attach_video_empty";
      return outcome;
    }
    outcome.downloaded = true;
    outcome.blobSize = blob.size;
    const duration = await probeVideoDuration(blob);
    const durSkip = introDurationSkip(duration);
    if (durSkip) {
      outcome.skip = durSkip;
      return outcome;
    }
    const name = (reelUrl.split("/").pop() || "reel.mp4").split("?")[0];
    const budgetMs = editAttachBudgetMs(blob.size);
    outcome.budgetMs = budgetMs;
    while (outcome.attempts < 2) {
      outcome.attempts += 1;
      if (outcome.attempts > 1) {
        console.log("[AutoLaunch] Edit-flow attach: clean miss — retrying the attach once with the same clip.");
        say("Adding this listing's video…");
      }
      const rec = await runEditAttachAttempt(blob, name, budgetMs, reelUrl);
      outcome.attemptLog.push(Object.assign(
        { stage: "edit", n: outcome.attempts }, rec));
      outcome.readBack = rec.readBack;
      const decision = decideReelVerify(outcome.attempts, rec.readBack, rec.verdict);
      if (decision.verified) { outcome.verified = true; break; }
      if (!decision.retry) break;
    }
    return outcome;
  }

  // The attach outcome's diag record, in the reel_attach
  // shape the create flow files (background.js
  // reelAttachDiagFields): rode out on JOB_FAILED's diags
  // and compacted into the job row's error_message by the
  // worker, exactly like a price update's step notes.
  function recordAttachDiag(outcome, finalStage) {
    const o = outcome || {};
    const verdicts = (Array.isArray(o.attemptLog) ? o.attemptLog : [])
      .map(t => `${(t && t.n) || "?"}:${(t && t.verdict) || "?"}` +
        `${t && t.everAttached ? "/ever" : ""}`).join(",");
    const mechs = (Array.isArray(o.attemptLog) ? o.attemptLog : [])
      .map(t => (t && t.mech) || null).filter(Boolean);
    const mechReason = (Array.isArray(o.attemptLog) ? o.attemptLog : [])
      .map(t => (t && t.mechReason) || null).filter(Boolean)[0] || null;
    recordStepNote("reel_attach",
      `attach_unverified attempts:${o.attempts || 0} skip:${o.skip || "none"}` +
        ` final:${finalStage || "edit"}` +
        (verdicts ? ` verdicts:${verdicts}` : "") +
        (mechs.length ? ` mech:${mechs.join(",")}` : ""),
      `downloaded:${o.downloaded === true} blob_bytes:${o.blobSize || 0}` +
        (o.budgetMs ? ` budget_s:${Math.round(o.budgetMs / 1000)}` : "") +
        (mechReason ? ` mech_fallback:${mechReason}` : ""));
  }

  // Open the matched card's Edit form, the price update's
  // menu ladder unchanged (realistic click, one re-render
  // re-resolve, then CDP rungs). stageOnClick is armed on
  // the stored job BEFORE the Edit click; resume() drives
  // whichever phase the navigation (or lack of it) leaves
  // this flow in. Resolves true when the editor phase owns
  // the flow from here (this incarnation or the next).
  async function openAttachEditor(matchedCard, matcher, plan, stageOnClick, resume) {
    try { matchedCard.scrollIntoView({ block: "center" }); } catch (e) {}
    await sleep(600);
    await humanPause();
    let menuBtn = listingMenuButton(matchedCard, matcher);
    if (!menuBtn) {
      const freshAfterScroll = listingCardsIn(null, matcher);
      if (freshAfterScroll.length === 1) {
        matchedCard = freshAfterScroll[0];
        try { matchedCard.scrollIntoView({ block: "center" }); } catch (e) {}
        await sleep(400);
        menuBtn = listingMenuButton(matchedCard, matcher);
      }
    }
    if (!menuBtn) {
      recordStepNote("attach_menu_missing",
        menuItemTexts(matchedCard).join(" | ").slice(0, 180));
      await fail("The listing's menu could not be opened — nothing was changed.", "attach_menu_not_found");
      return false;
    }
    recordStepNote("attach_menu_click", "realistic");
    await realisticClick(menuBtn);
    let menuOpen = await pollForMenuOpen(matchedCard, menuBtn);
    if (!menuOpen) {
      const fresh = listingCardsIn(null, matcher);
      const freshBtn = fresh.length === 1 ? listingMenuButton(fresh[0], matcher) : null;
      if (freshBtn && freshBtn !== menuBtn) {
        await realisticClick(freshBtn);
        menuOpen = await pollForMenuOpen(fresh[0], freshBtn);
        if (menuOpen) { matchedCard = fresh[0]; menuBtn = freshBtn; }
      }
    }
    if (!menuOpen) {
      const ok = await cdpClickEl(menuBtn).catch(() => false);
      if (ok) menuOpen = await pollForMenuOpen(matchedCard, menuBtn);
      recordStepNote("attach_menu_cdp_click", ok ? "clicked" : "failed");
    }
    if (!menuOpen) {
      const ok = await cdpClickSeq(menuBtn).catch(() => false);
      if (ok) menuOpen = await pollForMenuOpen(matchedCard, menuBtn);
      recordStepNote("attach_menu_cdp_seq", ok ? "clicked" : "failed");
    }
    if (!menuOpen) {
      recordStepNote("attach_menu_items",
        menuItemTexts(matchedCard).join(" | ").slice(0, 180));
      await fail("The listing's menu could not be opened — nothing was changed.", "attach_menu_not_found");
      return false;
    }
    recordStepNote("attach_menu_items",
      menuItemTexts(matchedCard).join(" | ").slice(0, 180));
    // The menu ladder (v2.1.97, header note 50): a menu
    // that opens without an Edit entry is no longer an
    // instant failure — the pure decider in the pure block
    // walks the bounded rungs over the item lists observed
    // so far. The price update's tail below is unchanged
    // once an Edit entry exists (landedEdit) or a fallback
    // route lands the editor (the fallback helper).
    const editItem = await attachMenuEscalation(
      matchedCard, matcher, menuBtn, plan, stageOnClick, resume);
    if (!editItem) return false; // the ladder already failed the job
    return await landedEdit(editItem, plan, stageOnClick, resume);
  }

  // The menu ladder (v2.1.97, header note 50): from an open
  // menu that shows no Edit entry, walk the rungs — re-read
  // the open menu (menus populate in stages), reopen ONCE
  // through the same click ladder that opened it, then a
  // fallback entry that hands the flow to the editor phase
  // under its identity gates. Resolves the Edit element to
  // click, or null after failing the job itself: every rung
  // empty is attach_edit_item_not_found, carrying each
  // rung's observed item list; a fallback landing the
  // identity gate cannot verify is
  // attach_editor_fallback_unverified. The decider is the
  // pure decideAttachMenuEscalation; this walker only
  // gathers observations and follows it.
  async function attachMenuEscalation(matchedCard, matcher, menuBtn, plan, stageOnClick, resume) {
    let editItem = findEditMenuItem();
    if (editItem) return editItem;
    const seen = [menuItemTexts(matchedCard)];
    const rungTrail = "open: " + seen[0].join(" | ");
    // (a) RE-READ: poll the open menu for up to
    // ATTACH_MENU_REREAD_MS — an Edit entry can render in
    // behind the first read.
    if (decideAttachMenuEscalation({ seen, hasListingId }) === "reread") {
      const rereadDeadline = Date.now() + ATTACH_MENU_REREAD_MS;
      while (!editItem && Date.now() < rereadDeadline) {
        await sleep(750);
        editItem = findEditMenuItem();
      }
      recordStepNote("attach_menu_recheck",
        editItem ? "edit appeared" :
          "still none after " + Math.round(ATTACH_MENU_REREAD_MS / 1000) + "s");
      if (editItem) return editItem;
    }
    // (b) REOPEN ONCE: close the menu (Escape — the
    // dispatchKeyboard idiom at note ~2807 and ~4991), then
    // the same click ladder that opened it the first time.
    if (decideAttachMenuEscalation({ seen, hasListingId }) === "reopen") {
      const cardNow = () => {
        const fresh = listingCardsIn(null, matcher);
        return fresh.length === 1 ? fresh[0] : matchedCard;
      };
      try { dispatchKeyboard(cardNow(), "keydown", { key: "Escape", code: "Escape" }); } catch (e) {}
      await sleep(600);
      matchedCard = cardNow();
      let btn = listingMenuButton(matchedCard, matcher);
      if (!btn && matchedCard !== cardNow()) {
        matchedCard = cardNow();
        btn = listingMenuButton(matchedCard, matcher);
      }
      let reopened = false;
      if (btn) {
        await realisticClick(btn);
        reopened = !!(await pollForMenuOpen(matchedCard, btn));
        if (!reopened) {
          const ok = await cdpClickEl(btn).catch(() => false);
          if (ok) reopened = !!(await pollForMenuOpen(matchedCard, btn));
          recordStepNote("attach_menu_reopen_cdp", ok ? "clicked" : "failed");
        }
      }
      seen.push(menuItemTexts(matchedCard));
      recordStepNote("attach_menu_reopen",
        (reopened ? "reopened" : "reopen failed") +
        " | items: " + seen[1].join(" | ").slice(0, 160));
      editItem = findEditMenuItem();
      if (editItem) return editItem;
      matchedCard = cardNow();
    }
    // (c) FALLBACK ENTRY: the decider picks the route —
    // the memory route when a listing ID is known for this
    // car, else the details route through the card's own
    // item page.
    const route = decideAttachMenuEscalation({ seen, hasListingId });
    if (route === "memory" || route === "details") {
      const landed = await attachEditorFallback(route, matchedCard, plan, stageOnClick, resume);
      if (landed) return null; // the editor phase owns the flow
      seen.push([]);
    }
    // (d) Every rung empty: the old failure, now carrying
    // each rung's observed item list so the next diagnosis
    // starts from evidence.
    recordStepNote("attach_menu_rungs",
      (rungTrail + " || reopen: " + (seen[1] || []).join(" | ")).slice(0, 300));
    if (decideAttachMenuEscalation({ seen, hasListingId }) === "fail" &&
        seen.length >= 3) {
      await fail("The listing's menu has no Edit entry — nothing was changed.", "attach_editor_fallback_unverified");
      return null;
    }
    await fail("The listing's menu has no Edit entry — nothing was changed.", "attach_edit_item_not_found");
    return null;
  }

  // Fallback editor entry (v2.1.97, header note 50): the
  // memory route re-aims the stored editor URL pattern at
  // the stored listing ID — the listing phase's fast path
  // with one difference: that path is armed and answered
  // BEFORE the card hunt, so calling it from here (the
  // card already strictly matched, the editor phase not
  // yet armed) is its first run for this job. The details
  // route navigates to the matched card's OWN item page
  // (/marketplace/item/<id>, the harvest (a) link) and
  // clicks the page's Edit affordance when one renders.
  // Either landing is handed to the editor phase, whose
  // identity gates decide — the arrival wait only asks
  // whether an editor-shaped surface or the phase's own
  // editor signal showed up in THIS tab. Resolves true
  // when the editor phase owns the flow (this incarnation
  // drove it, or a hard navigation's fresh incarnation
  // routes there by the armed stage marker); false when
  // nothing editor-shaped landed — the caller then fails
  // attach_editor_fallback_unverified, never proceeding
  // on a guess.
  async function attachEditorFallback(route, matchedCard, plan, stageOnClick, resume) {
    const startHref = window.location.href;
    if (route === "memory") {
      recordStepNote("attach_editor_fallback", "route:memory");
      return await tryListingMemoryNav("attach");
    }
    // Arm the editor phase BEFORE navigating (the Edit
    // click's discipline), so a hard navigation's fresh
    // incarnation routes to the editor phase, whose gates
    // judge whatever page this actually is.
    await setAttachVideoStage(stageOnClick,
      stageOnClick === "edit" ? {} : { outcome: (job.attachVideo && job.attachVideo.outcome) || null });
    let itemUrl = null;
    try {
      const a = matchedCard && typeof matchedCard.querySelector === "function"
        ? matchedCard.querySelector('a[href*="/marketplace/item/"]') : null;
      const href = a && ((typeof a.getAttribute === "function" && a.getAttribute("href")) || a.href);
      if (href) itemUrl = new URL(href, window.location.href).href;
    } catch (e) { /* no usable item link — the route is dead */ }
    recordStepNote("attach_editor_fallback", "route:details" +
      (itemUrl ? " url:" + itemUrl.slice(0, 90) : " url:none"));
    if (!itemUrl) return false;
    try { window.location.href = itemUrl; } catch (e) { return false; }
    const editorSignal = () =>
      findVideoInput() || findPriceFieldInEditor(plan.postedPrice);
    // Ride out the navigation (or the SPA settle): an
    // editor URL, or the phase's own editor signal in this
    // tab, hands the flow to resume(); the item page
    // settling with neither starts the Edit hunt below.
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      const href = window.location.href;
      if (/facebook\.com\/(marketplace\/edit|edit\/listing)/.test(href)) {
        recordStepNote("attach_editor_fallback", "landed editor url");
        await resume();
        return true;
      }
      if (href !== startHref && editorSignal()) {
        recordStepNote("attach_editor_fallback", "landed editor signal");
        await resume();
        return true;
      }
      if (href !== startHref && i >= 8 &&
          /\/marketplace\/item\//.test(href)) break;
    }
    // Not editing yet: the listing page itself may carry
    // the Edit affordance — click it when it renders, then
    // hold the same arrival watch as the Edit click's.
    const affordance = findListingEditAffordance();
    if (!affordance) return false;
    recordStepNote("attach_editor_fallback", "details edit affordance");
    await realisticClick(affordance);
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      const href = window.location.href;
      if (!/\/marketplace\/item\//.test(href)) {
        if (/facebook\.com\/(marketplace\/edit|edit\/listing)/.test(href)) {
          recordStepNote("attach_editor_fallback", "affordance landed editor");
          await resume();
          return true;
        }
        if (editorSignal()) {
          recordStepNote("attach_editor_fallback", "affordance landed signal");
          await resume();
          return true;
        }
        // Off the item page but no editor surface either —
        // a wrong landing; the identity gate never saw it,
        // so this is unverified, not verified-wrong.
        return false;
      }
      if (editorSignal()) {
        recordStepNote("attach_editor_fallback", "affordance editor signal in page");
        await resume();
        return true;
      }
    }
    return false;
  }

  // The listing page's own Edit affordance (v2.1.97):
  // "Edit listing" is the seller surface's label there —
  // deliberately its own finder, not findEditMenuItem: its
  // menu labels ("Edit" / "Edit listing") are not the
  // item page's contract, and this stricter one-way label
  // cannot be tripped by a buyer's "Edit" control.
  function findListingEditAffordance() {
    const clickables = Array.from(document.querySelectorAll(
      'a, button, [role="button"], [role="menuitem"], [tabindex]'
    ));
    const matches = clickables.filter(el => {
      if (!isVisibleEl(el)) return false;
      const t = normText(el.getAttribute("aria-label") || el.textContent);
      return /^edit listing$/i.test(t);
    });
    if (!matches.length) return null;
    return matches
      .sort((a, b) => (a.textContent || "").length - (b.textContent || "").length)[0];
  }

  // The landed-Edit tail (v2.1.97 split): openAttachEditor
  // up through the Edit click's arrival watch — the text
  // 2.96 shipped, moved not modified, so the menu ladder
  // hands over a located Edit entry exactly as the
  // first-read path always consumed it.
  async function landedEdit(editItem, plan, stageOnClick, resume) {
    // Arm the phase BEFORE the click: the click may navigate
    // this tab, and the next incarnation must know where the
    // flow resumes (the price update's discipline).
    await setAttachVideoStage(stageOnClick,
      stageOnClick === "edit" ? {} : { outcome: (job.attachVideo && job.attachVideo.outcome) || null });
    recordStepNote("attach_edit_click", "realistic");
    await realisticClick(editItem);
    const editorSignal = () =>
      findVideoInput() || findPriceFieldInEditor(plan.postedPrice);
    const waitEditor = async tries => {
      for (let i = 0; i < tries; i++) {
        await sleep(500);
        if (!/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href)) {
          return "navigated";
        }
        if (editorSignal()) return "in_page";
      }
      return "";
    };
    let arrived = await waitEditor(24);
    if (!arrived) {
      const ok = await cdpClickEl(editItem).catch(() => false);
      recordStepNote("attach_edit_cdp_click", ok ? "clicked" : "failed");
      arrived = await waitEditor(16);
    }
    if (arrived === "navigated") {
      // A HARD navigation destroyed this context — the
      // awaits above never resume and the edit page's own
      // incarnation drives from the stage marker. Execution
      // continuing here means a SOFT navigation: this same
      // incarnation must drive the phase itself (the price
      // update's 2026-11-03 lesson).
      await sleep(1500);
      recordStepNote("attach_editor_continuation",
        "href=" + window.location.href.slice(0, 100));
      await resume();
      return true;
    }
    if (arrived === "in_page") {
      recordStepNote("attach_editor_open", "in_page");
      await resume();
      return true;
    }
    await fail("The listing's editor did not open — nothing was changed.", "attach_editor_not_found");
    return false;
  }

  // Strict-scan the Selling list for the plan's matcher and
  // return the single matched card, or null after failing
  // the job with the honest verdict (not found / ambiguous /
  // list never settled). Shared by the listing and verify
  // phases; noteField prefixes the step-note names.
  async function findAttachCard(plan, noteField, recover) {
    const matcher = t => listingTextMatches(t, plan.matcherCar);
    // (2.91 build, Design B: this function's assists run
    // title-first — see searchAssistRender.)
    await searchAssistRender(() => listingCardsIn(null, matcher).length > 0,
      { titleFirst: true });
    if (scanSearchPath === "none") await settleSellingList();
    if (!countSellingCards()) {
      if (await recover(noteField)) return null;
      const probe = {
        strict: 0,
        title: findListingCardsByTitle(plan.matcherCar).length,
        rendered: sellingRenderedFromSignals(sellingChromeSignals()),
        url: window.location.href.slice(0, 100)
      };
      recordStepNote(noteField + "_probe", JSON.stringify(probe));
      // [ENV-DEFER-339-HOOK-ATTACH-SCAN-1-BEGIN]
      envStarveScanNote339({ vis: settleVisibility.state,
        sawHidden: settleVisibility.sawHidden,
        census: countSellingCards(), strict: 0,
        title: probe.title });
      // [ENV-DEFER-339-HOOK-ATTACH-SCAN-1-END]
      await fail(settleNotFoundReason(), noteField + "_not_found");
      return null;
    }
    let matches = listingCardsIn(null, matcher);
    let titleProbe = listingCardsIn(null, t => listingTitleMatches(t, plan.matcherCar));
    // Title-only fallback (2.91 build, Design B): the price
    // update's repair, twin for twin — the strict probe can
    // discard the card the search surfaced when its text
    // lacks the exact posted price. One more assist probing
    // on title alone; a UNIQUE title hit is adopted and the
    // matcher that won rides plan.cardMatcher, so the
    // caller's menu ladder re-resolves by the same rule
    // that found the card. The editor phase's identity
    // gate (the field must read back the POSTED price)
    // remains the authority. 0 or 2+ hits keep today's
    // settle+fail outcome.
    plan.cardMatcher = matcher;
    if (!matches.length) {
      const titleMatcher = t => listingTitleMatches(t, plan.matcherCar);
      await searchAssistRender(
        () => listingCardsIn(null, titleMatcher).length > 0,
        { titleFirst: true });
      const titleHits = listingCardsIn(null, titleMatcher);
      recordStepNote(noteField + "_title_fallback",
        "title:" + titleHits.length +
        " rendered:" + sellingRenderedFromSignals(sellingChromeSignals()) +
        " cards:" + countSellingCards() +
        " vis:" + (settleVisibility.state || "unknown") +
        " search:" + scanSearchPath +
        " assist:" + scanAssistStage + " card:" + scanCardState);
      if (titleHits.length === 1) {
        matches = titleHits;
        titleProbe = titleHits;
        plan.cardMatcher = titleMatcher;
      }
    }
    recordStepNote(noteField + "_scan",
      "strict:" + matches.length + " title:" + titleProbe.length +
      " rendered:" + sellingRenderedFromSignals(sellingChromeSignals()) +
      " cards:" + countSellingCards() +
      " vis:" + (settleVisibility.state || "unknown") +
      " search:" + scanSearchPath +
      " assist:" + scanAssistStage + " card:" + scanCardState);
    if (!matches.length) {
      const probe = {
        strict: 0,
        title: titleProbe.length,
        rendered: sellingRenderedFromSignals(sellingChromeSignals()),
        cards: countSellingCards(),
        samples: findListingCardsByTitle(plan.matcherCar)
          .slice(0, 3).map(c => normText(c.textContent).slice(0, 80))
      };
      recordStepNote(noteField + "_probe", JSON.stringify(probe));
      // [ENV-DEFER-339-HOOK-ATTACH-SCAN-2-BEGIN]
      envStarveScanNote339({ vis: settleVisibility.state,
        sawHidden: settleVisibility.sawHidden,
        census: countSellingCards(), strict: 0,
        title: titleProbe.length });
      // [ENV-DEFER-339-HOOK-ATTACH-SCAN-2-END]
      await fail(settleNotFoundReason(), noteField + "_not_found");
      return null;
    }
    if (matches.length > 1) {
      await fail("More than one listing matches this car exactly — nothing was changed.", noteField + "_ambiguous");
      return null;
    }
    return matches[0];
  }

  async function runAttachVideoListing() {
    sayJobStart("Adding this listing's video");
    const plan = attachVideoPlan(job);
    if (!plan.ok) {
      recordStepNote("attach_plan", plan.reason,
        JSON.stringify({ price: attachPostedPrice, reel: !!attachReel }));
      await fail("This video attach job is incomplete — nothing was changed.", plan.reason);
      return;
    }
    // Listing-ID fast path (2.91 build, Design A): the
    // price update's prelude, twin for twin — a stored
    // listing ID + editor-URL pattern sends this tab
    // straight to the editor. True means the editor phase
    // owns the flow; false runs the ordinary scan below.
    if (await tryListingMemoryNav("attach")) return;
    // Strict match AT THE POSTED PRICE — the price the
    // listing shows. That is the whole identity of the job.
    const card = await findAttachCard(plan, "attach_match",
      () => recoverToSellingPageForAttach("listing_scan"));
    if (!card) return;
    const matcher = plan.cardMatcher ||
      (t => listingTextMatches(t, plan.matcherCar));
    await openAttachEditor(card, matcher, plan, "edit",
      () => runAttachVideoEditor());
  }

  // Watchdog wrapper (v2.1.93, header note 46): the bound
  // covers the body's own legitimate waits — the 25s
  // identity hunt, the size-scaled processing budget (up
  // to 900s since v2.1.94, header note 47), and the
  // ingest dwell (up to 150s). At 120s
  // (<=2.92) the race rejected while a healthy attempt
  // was still polling; the body kept running detached and
  // its late verdict raced the crash report. The watchdog
  // now guards only a truly hung body.
  // [REEL321-BEGIN]
  // [PURE-REEL-CHAIN-C-BEGIN] — extracted and
  // unit-exercised by the test harness; keep free of
  // DOM/chrome references.
  // The live-listing video verdict (v2.1.121, background
  // note 72): positive evidence ONLY. A published
  // listing carrying the reel shows at least one of — a
  // <video> element in the listing's media, a media item
  // labelled as a video, a Play affordance. A bare
  // listing shows none (proven Nov 14: the publish
  // test's live listing carried exactly three photo
  // items and no video text anywhere). Duration badges
  // are recorded as corroboration only — a bare
  // "0:36"-shaped string can occur in page furniture,
  // so a badge alone never carries the verdict.
  function decideListingVideoEvidence(obs) {
    const o = obs || {};
    const n = k => (typeof o[k] === "number" && isFinite(o[k]) && o[k] > 0) ? o[k] : 0;
    return (n("videoEls") > 0 || n("labelledItems") > 0 ||
      n("playButtons") > 0) ? "video" : "none";
  }
  // [PURE-REEL-CHAIN-C-END]

  // The listing page's video witnesses (v2.1.121):
  // counted inside the page's main region when one is
  // marked (related-listing furniture lives outside
  // it), else the whole document. Every count is a
  // plain DOM observation — no state is changed here.
  function listingVideoEvidence() {
    const ev = { videoEls: 0, labelledItems: 0,
      playButtons: 0, durationBadges: 0 };
    try {
      const root = document.querySelector('[role="main"]') || document;
      ev.videoEls = root.querySelectorAll("video").length;
      const labelled = root.querySelectorAll("[aria-label]");
      for (const el of labelled) {
        const lab = String(el.getAttribute("aria-label") || "").trim();
        if (/\bvideo\b/i.test(lab)) ev.labelledItems += 1;
        if (/^play\b/i.test(lab)) ev.playButtons += 1;
      }
      const leaves = root.querySelectorAll("span, div");
      for (const el of leaves) {
        if (el.children && el.children.length) continue;
        if (/^\d{1,2}:\d{2}$/.test(String(el.textContent || "").trim())) {
          ev.durationBadges += 1;
        }
        if (ev.durationBadges > 9) break;
      }
    } catch (e) { /* all-zero evidence: the verdict is "none" */ }
    return ev;
  }

  // The editor verify passed (the reopened editor's
  // counter read >= 1 after Save): for a gate-chain
  // attach, that is NOT the verdict — the verdict is
  // the live listing. Divert this tab to the listing
  // page (its id rides the editor's own URL) with the
  // listing check armed on the stored job; the item
  // page's incarnation runs the check. No id — the
  // check cannot be aimed, and the attach fails as a
  // listing-verify failure rather than guessing.
  // v2.1.141 (header note 91): a second caller enters
  // with trigger "counter_zero" - the counter read 0
  // after a landed save, which proves nothing about
  // the listing; the same patient listing read decides.
  async function divertToGateChainListingVerify(trigger341) {
    const parsed = parseEditorUrl(window.location.href);
    const id = parsed && parsed.id;
    // Seeded aim (v2.1.124, background note 75): a job
    // that arrived with its listing id diverts to THAT
    // listing; an editor URL naming a different one is
    // a contradiction, not a retarget.
    const aimId324 = (job.attachVideo &&
      job.attachVideo.listingId) || null;
    // v2.1.125 (background note 76): the contradiction
    // fires only against a SEEDED aim — an adopted
    // scan_editor target is this editor's own id and
    // can never contradict.
    const aimSeeded325 = !!(job.attachVideo &&
      job.attachVideo.aimSeeded324 === true);
    if (aimSeeded325 && aimId324 && id &&
        String(id) !== String(aimId324)) {
      recordStepNote("attach_aim_contradiction",
        "editor:" + id + " aim:" + aimId324);
      await fail("The editor that opened is a different listing than the one this video belongs to — nothing was changed, and the listing was left up for a human to check.", "attach_aim_contradicted");
      return;
    }
    const useId324 = aimId324 || id;
    recordStepNote("attach_listing_verify",
      (trigger341 === "counter_zero"
        ? "editor counter read 0 — the live listing decides "
        : "editor counter verified — diverting to the live listing ") + (useId324 || "(id unreadable)"));
    if (!useId324) {
      await fail("The video saved in the editor, but the live listing's address could not be read — it was NOT counted as attached.", "attach_listing_verify_failed");
      return;
    }
    await setAttachVideoStage("verify",
      { listingCheck: "pending", listingId: useId324 });
    await waitForGateVerifyOpen328();
    window.location.href =
      "https://www.facebook.com/marketplace/item/" + useId324;
  }

  // The gate chain's verdict (v2.1.121): read on a
  // FRESH load of the published listing page itself.
  // Positive video evidence (decideListingVideoEvidence)
  // reports the attach; anything else — no evidence
  // after the bounded wait, the wrong listing, a
  // checkpoint — fails it as a listing-verify failure,
  // and the worker's chain deletes the bare listing.
  // A helper log, the editor's saved state, or a
  // cleared input is never consulted here.
  async function runGateChainListingVerify() {
    sayJobStart("Confirming the video on your live listing");
    // Patient verify (v2.1.122, background note 73):
    // the verdict moved to a grace clock — fresh reads
    // of the live listing at +2/+5 minutes after the
    // save. The single immediate read that followed in
    // 3.21 is superseded below and never runs for a
    // chained job (this function's only callers).
    await runGateChainPatientListingVerify322();
    return;
    await sleep(3000);
    const pageText = (document.body.innerText || "").toLowerCase();
    if (window.location.href.includes("/login") ||
        pageText.includes("checkpoint") ||
        pageText.includes("confirm your identity") ||
        pageText.includes("log in to facebook")) {
      recordStepNote("attach_listing_verify",
        "facebook_checkpoint — no evidence could be read");
      await fail("Facebook is asking for login or an identity check — the video could not be verified on the live listing.", "attach_listing_verify_failed");
      return;
    }
    const wantId = (job.attachVideo && job.attachVideo.listingId) || null;
    const hereId = parseListingIdFromItemHref(window.location.href);
    if (wantId && hereId && String(wantId) !== String(hereId)) {
      recordStepNote("attach_listing_verify",
        "wrong_listing want:" + wantId + " here:" + hereId);
      await fail("This is a different listing than the one the video was attached to — the attach was NOT counted.", "attach_listing_verify_failed");
      return;
    }
    let ev = listingVideoEvidence();
    const deadline = Date.now() + 30000;
    while (decideListingVideoEvidence(ev) !== "video" &&
           Date.now() < deadline) {
      await sleep(1500);
      ev = listingVideoEvidence();
    }
    const verdict = decideListingVideoEvidence(ev);
    recordStepNote("attach_listing_verify",
      "videoEls:" + ev.videoEls + " labelled:" + ev.labelledItems +
      " play:" + ev.playButtons + " duration:" + ev.durationBadges +
      " verdict:" + verdict);
    if (verdict === "video") {
      await setAttachVideoStage("verify", { listingCheck: "passed" });
      await report("AUTOLAUNCH_JOB_VIDEO_ATTACHED", {
        alreadyHadVideo: ((job.attachVideo && job.attachVideo.outcome) || "") === "already",
        listingVerified: true
      });
      return;
    }
    recordAttachDiag({ attempts: 0, skip: "listing_unproven",
      attemptLog: [], downloaded: false, blobSize: 0,
      budgetMs: 0 }, "verify");
    await fail("The video does not show on the live listing — it was NOT counted as attached.", "attach_listing_verify_failed");
  }

  // The divert landed somewhere that is not the item
  // page (a bounce home, an SPA redirect): recover the
  // listing's own address from its strictly matched
  // Selling-page card — the harvest (a) link — and try
  // once more from there. No unique card, no link: the
  // check cannot be aimed and the attach fails as a
  // listing-verify failure.
  // 3.24 (background note 75): this recovery is the
  // NO-AIM last resort only — a pending check with a
  // durable aim re-navigates to the listing instead
  // (the router decides; see
  // decideGateChainPendingRoute324), and this
  // failure's text says the address was never there,
  // distinct from an aimed read that came back
  // negative.
  async function runGateChainListingVerifyRecover() {
    sayJobStart("Confirming the video on your live listing");
    await sleep(3000);
    const plan = attachVideoPlan(job);
    if (!plan.ok) {
      await fail("This video attach job is incomplete — nothing was changed.", plan.reason);
      return;
    }
    const matcher = t => listingTextMatches(t, plan.matcherCar);
    await searchAssistRender(() => listingCardsIn(null, matcher).length > 0,
      { titleFirst: true });
    if (scanSearchPath === "none") await settleSellingList();
    const matches = listingCardsIn(null, matcher);
    let itemUrl = null;
    if (matches.length === 1) {
      try {
        const a = matches[0].querySelector('a[href*="/marketplace/item/"]');
        const href = a && ((typeof a.getAttribute === "function" &&
          a.getAttribute("href")) || a.href);
        if (href) itemUrl = new URL(href, window.location.href).href;
      } catch (e) { /* no usable item link */ }
    }
    recordStepNote("attach_listing_verify",
      "recover matches:" + matches.length + " url:" + (itemUrl ? "yes" : "no"));
    if (!itemUrl) {
      await fail("The video could not be verified: this attach never received the listing's address, and the Selling page could not supply one — it was NOT counted as attached.", "attach_listing_verify_failed");
      return;
    }
    const id = parseListingIdFromItemHref(itemUrl);
    if (id) {
      await setAttachVideoStage("verify",
        { listingCheck: "pending", listingId: id });
    }
    window.location.href = itemUrl;
  }
  // [REEL321-END]
  // [REEL322-BEGIN]
  // PATIENT LISTING VERIFY (v2.1.122, background note
  // 73): the chained verdict is read on the LIVE listing
  // on a grace clock — fresh loads at +2 and +5 minutes
  // after the editor save (the +5 read is final). The
  // 3.21 desk proof's delete fired ~1 min post-save off
  // a stale reopened-editor counter; a lab test proved
  // the video reaches the live listing minutes later.
  // Presence of the video ITEM is the verdict; playback
  // state is recorded at each read and never gates.
  // [PURE-REEL-VERIFY-C-BEGIN]
  const GATE_LISTING_VERIFY_READ_OFFSETS_MS = [120000, 300000];
  // Settle delay (v2.1.128, background note 79):
  // how long after the editor save the patient
  // verify must wait before it may open or read
  // the live listing — Facebook's ingest/bind of
  // the just-saved video needs its minute AFTER
  // the upload, not before the editor opens (the
  // v2.1.127 build put this minute between the
  // post and the attach; Matt moved it here).
  const GATE_CHAIN_VERIFY_SETTLE_DELAY_MS328 = 60000;
  // gateVerifyNotBeforeWaitMs328: the wait read of
  // the verify state's not-before stamp
  // (verifyNotBefore328, stamped at the arm as
  // saveAt + the settle delay). A state written
  // before 3.28 carries no stamp and never waits
  // (fail-open — the v2.1.127 behavior exactly);
  // a passed stamp waits zero.
  function gateVerifyNotBeforeWaitMs328(lv, now) {
    const until = Number(lv && lv.verifyNotBefore328);
    if (!isFinite(until) || until <= 0) return 0;
    const n = Number(now) || 0;
    return n >= until ? 0 : until - n;
  }
  // Early-success exit (v2.1.129, background note
  // 80): when may a read settle the patient verify
  // as a SUCCESS? gateVerifyPlaybackConfirmed329:
  // the recorded playback string proves the video
  // is really there — the player is playing
  // ("playing@Ns"), or it carries the file's real
  // duration ("dur:Ns", N > 0 — loaded and
  // playable; a listing video at rest is paused,
  // not absent). A still-transcoding shell reads
  // "spinner" / "ready_nodur", and label-only
  // evidence reads "no_player": present, but not
  // confirmed. decideGateVerifyReadSettles329: a
  // read settles only on a "video" verdict; the
  // FINAL scheduled read settles on presence alone
  // (the standing rule — presence persisted across
  // two fresh loads minutes apart is the proof),
  // while any earlier read must also carry
  // confirmed playback. An absent read never
  // settles here — the delete direction keeps its
  // own, untouched proofs (both reads, all
  // "none", offsets) in the background's
  // decideGateChainDelete327.
  function gateVerifyPlaybackConfirmed329(playback) {
    const p = String(playback || "");
    if (/^playing@/.test(p)) return true;
    const m = p.match(/^dur:(\d+)s$/);
    return !!m && Number(m[1]) > 0;
  }
  function decideGateVerifyReadSettles329(read, isFinalRead) {
    if (!read || read.verdict !== "video") return false;
    if (isFinalRead) return true;
    return gateVerifyPlaybackConfirmed329(read.playback);
  }
  // decideGateListingVerifyPlan: the whole schedule as
  // a pure function of the persisted state, so every
  // incarnation (first load, own reload, watchdog
  // reload) computes the same next step from saveAt.
  // A read is only ever taken on a page loaded at or
  // after its target (or on the reload persisted for
  // it): a stale document can delay a read, never
  // fake one.
  function decideGateListingVerifyPlan(input) {
    const o = input || {};
    const saveAt = Number(o.saveAt);
    if (!isFinite(saveAt) || saveAt <= 0) {
      return { action: "fail", why: "no_save_clock" };
    }
    const reads = Array.isArray(o.reads) ? o.reads : [];
    if (reads.length >=
        GATE_LISTING_VERIFY_READ_OFFSETS_MS.length) {
      return { action: "fail", why: "reads_exhausted" };
    }
    // Settle delay (v2.1.128, background note 79):
    // a read never executes before the state's
    // not-before stamp either — the effective
    // target is the later of the read's own +2/+5
    // target and the stamp. The stamp (save + 60s)
    // sits below both read targets in the standard
    // shape, so the schedule itself is unchanged;
    // the stamp binds the OPEN, and any state whose
    // stamp outruns a target defers that read to
    // the first fresh load at/after the stamp (its
    // recorded offset only grows — the delete
    // gate's +2/+5 offset proofs still hold).
    const nb328 = Number(o.notBefore);
    const target = Math.max(saveAt +
      GATE_LISTING_VERIFY_READ_OFFSETS_MS[reads.length],
      isFinite(nb328) && nb328 > 0 ? nb328 : 0);
    const now = Number(o.now) || 0;
    if (now < target) {
      return { action: "wait", waitMs: target - now,
        readIndex: reads.length };
    }
    const loadedAt = Number(o.pageLoadedAt) || 0;
    if (loadedAt > 0 && loadedAt < target &&
        o.reloadedForRead !== true) {
      return { action: "reload", readIndex: reads.length };
    }
    return { action: "read", readIndex: reads.length,
      offsetS: Math.max(0, Math.round((now - saveAt) / 1000)) };
  }
  // decideGateChainPendingRoute324: where a pending
  // chained listing check goes from the page it landed
  // on (v2.1.124, background note 75). On the item page
  // the patient verify runs. Anywhere else, a job WITH
  // a durable aim re-navigates to the listing (bounded
  // by the persisted renav counter, reset by every
  // recorded read) — the card scan is demoted to the
  // no-aim case on the Selling page, and an unaimed
  // landing anywhere else fails as before.
  function decideGateChainPendingRoute324(input) {
    const o = input || {};
    if (o.onItem === true) return { action: "verify" };
    const renavs = Number(o.renavs) || 0;
    if (o.hasAim === true) {
      return renavs < 2
        ? { action: "renav", renav: renavs + 1 }
        : { action: "fail", why: "renav_exhausted" };
    }
    if (o.onSelling === true) return { action: "recover" };
    return { action: "fail", why: "unaimed_off_item" };
  }
  // [PURE-REEL-VERIFY-C-END]

  // Playback state on the live listing: recorded in
  // the trace at every read, NEVER a verdict input —
  // a video item can be present while Facebook is
  // still transcoding it (the Nov 14 lab read: item
  // present at +3, still buffering at +10).
  function listingVideoPlaybackState322() {
    try {
      const scope =
        document.querySelector('[role="main"]') || document;
      const v = scope.querySelector("video");
      if (!v) return "no_player";
      const dur = Number(v.duration);
      if (isFinite(dur) && dur > 0) {
        return (!v.paused && v.currentTime > 0)
          ? "playing@" + Math.round(v.currentTime) + "s"
          : "dur:" + Math.round(dur) + "s";
      }
      if (v.readyState >= 2) return "ready_nodur";
      return "spinner";
    } catch (e) {
      return "unknown";
    }
  }

  // Aim the patient verify from the verify phase: the
  // listing's address comes from the id the save path
  // harvested when it could; otherwise the listing's
  // own strictly matched card provides it (the 3.21
  // recovery's harvest). The editor is never reopened.
  async function armGateChainVerifyFromCard322() {
    const av = job.attachVideo || {};
    if (av.listingId) {
      await setAttachVideoStage("verify", {
        listingCheck: "pending",
        listingVerify: av.listingVerify || {
          saveAt: Date.parse(av.stageAt || "") || Date.now(),
          reads: []
        }
      });
      await waitForGateVerifyOpen328();
      window.location.href =
        "https://www.facebook.com/marketplace/item/" +
        av.listingId;
      return;
    }
    await runGateChainListingVerifyRecover();
  }

  // Settle delay (v2.1.128, background note 79):
  // the wait every verify-phase incarnation sits
  // out before it may open, navigate to, or read
  // the live listing. The stamp lives on the
  // persisted verify state, so the hold survives
  // incarnation death: whichever incarnation lands
  // first waits out the remainder in the runner's
  // own chunked-sleep pattern, refreshing the
  // stage marker once (the phase watchdog then
  // costs at most one harmless reload, whose
  // successor waits out what is left). No stamp —
  // a state armed before 3.28, or on a path that
  // never armed one — never waits.
  async function waitForGateVerifyOpen328() {
    const lv = (job.attachVideo &&
      job.attachVideo.listingVerify) || null;
    let waitMs = gateVerifyNotBeforeWaitMs328(lv, Date.now());
    if (waitMs <= 0) return;
    recordStepNote("attach_listing_verify",
      "verify_not_before wait:" +
      Math.ceil(waitMs / 1000) + "s (note 79)");
    await setAttachVideoStage("verify",
      { listingVerify: lv });
    while (waitMs > 0) {
      const chunk = Math.min(waitMs, 20000);
      await sleep(chunk);
      waitMs = gateVerifyNotBeforeWaitMs328(
        (job.attachVideo &&
          job.attachVideo.listingVerify) || null,
        Date.now());
    }
  }

  // The patient listing verify itself. Runs on the
  // live listing page under the listingCheck routing.
  // Waits are wall-clock from saveAt, slept in chunks
  // and ended by a reload, so timer throttling on a
  // background tab can only delay a read, never
  // corrupt one — the plan is recomputed from the
  // persisted state by every incarnation. The stage
  // marker refreshes at arm, at every read, and before
  // every reload, keeping the 150s phase watchdog to
  // at most one harmless extra reload per gap; the
  // job's stale limit is the attach-class 45 minutes,
  // far beyond this ~5.5-minute window.
  async function runGateChainPatientListingVerify322() {
    await sleep(3000);
    const pageText = (document.body.innerText || "").toLowerCase();
    if (window.location.href.includes("/login") ||
        pageText.includes("checkpoint") ||
        pageText.includes("confirm your identity") ||
        pageText.includes("log in to facebook")) {
      recordStepNote("attach_listing_verify",
        "facebook_checkpoint \u2014 no evidence could be read");
      await fail("Facebook is asking for login or an identity check \u2014 the video could not be verified on the live listing.", "attach_listing_verify_failed");
      return;
    }
    const wantId = (job.attachVideo && job.attachVideo.listingId) || null;
    const hereId = parseListingIdFromItemHref(window.location.href);
    if (wantId && hereId && String(wantId) !== String(hereId)) {
      recordStepNote("attach_listing_verify",
        "wrong_listing want:" + wantId + " here:" + hereId);
      await fail("This is a different listing than the one the video was attached to \u2014 the attach was NOT counted.", "attach_listing_verify_failed");
      return;
    }
    let lv = (job.attachVideo && job.attachVideo.listingVerify) || null;
    if (!lv || typeof lv.saveAt !== "number" ||
        !isFinite(lv.saveAt)) {
      lv = {
        saveAt: Date.parse(
          (job.attachVideo && job.attachVideo.stageAt) || "") ||
          Date.now(),
        reads: []
      };
      await setAttachVideoStage("verify", { listingVerify: lv });
    }
    if (!Array.isArray(lv.reads)) lv.reads = [];
    for (;;) {
      const plan = decideGateListingVerifyPlan({
        saveAt: lv.saveAt,
        reads: lv.reads,
        now: Date.now(),
        pageLoadedAt: (window.performance &&
          window.performance.timeOrigin) || 0,
        reloadedForRead: lv.reloadedForRead === true,
        notBefore: lv.verifyNotBefore328
      });
      if (plan.action === "fail") {
        recordAttachDiag({
          attempts: 0, skip: "listing_unproven",
          attemptLog: [], downloaded: false,
          blobSize: 0, budgetMs: 0
        }, "verify");
        await fail("The video does not show on the live listing \u2014 it was NOT counted as attached.", "attach_listing_verify_failed");
        return;
      }
      if (plan.action === "wait" ||
          plan.action === "reload") {
        // Persist the reload marker first: the next
        // incarnation must read, never reload twice
        // for the same read. The write also refreshes
        // the phase watchdog's stage marker.
        lv.reloadedForRead = true;
        await setAttachVideoStage("verify",
          { listingVerify: lv });
        if (plan.action === "wait") {
          let remaining = plan.waitMs;
          while (remaining > 0) {
            const chunk = Math.min(remaining, 20000);
            await sleep(chunk);
            remaining -= chunk;
          }
        }
        window.location.reload();
        return;
      }
      // plan.action === "read": poll the evidence for
      // up to ~30s — materialization can complete
      // mid-read.
      let ev = listingVideoEvidence();
      const readDeadline = Date.now() + 30000;
      while (decideListingVideoEvidence(ev) !== "video" &&
             Date.now() < readDeadline) {
        await sleep(1500);
        ev = listingVideoEvidence();
      }
      const verdict = decideListingVideoEvidence(ev);
      const playback = listingVideoPlaybackState322();
      const readRec = {
        at: new Date().toISOString(),
        offsetS: Math.max(0,
          Math.round((Date.now() - lv.saveAt) / 1000)),
        videoEls: ev.videoEls,
        labelledItems: ev.labelledItems,
        playButtons: ev.playButtons,
        durationBadges: ev.durationBadges,
        playback: playback,
        verdict: verdict
      };
      lv.reads = lv.reads.concat([readRec]);
      lv.reloadedForRead = false;
      recordStepNote("attach_listing_verify",
        "read" + lv.reads.length + " @+" + readRec.offsetS +
        "s videoEls:" + ev.videoEls +
        " labelled:" + ev.labelledItems +
        " play:" + ev.playButtons +
        " duration:" + ev.durationBadges +
        " playback:" + playback +
        " verdict:" + verdict);
      await setAttachVideoStage("verify",
        { listingVerify: lv, verifyRenavs324: 0 });
      // Early-success exit (v2.1.129, background
      // note 80): a NON-final read settles the
      // verify only when the video is present AND
      // its playback is confirmed (decideGate-
      // VerifyReadSettles329) — a present player
      // that is not demonstrably playing (still
      // transcoding: spinner, no duration, no
      // player element yet) holds for the final
      // read as tiebreaker instead of settling.
      // The FINAL read settles on presence exactly
      // as every build before. The empty direction
      // is untouched: an absent read still just
      // loops, and the delete proofs (both reads
      // recorded, all "none", offsets) are exactly
      // 3.27's.
      const finalRead329 = lv.reads.length >=
        GATE_LISTING_VERIFY_READ_OFFSETS_MS.length;
      if (decideGateVerifyReadSettles329(readRec,
          finalRead329)) {
        if (!finalRead329) {
          lv.earlySuccess329 = {
            atRead: lv.reads.length,
            skippedReads:
              GATE_LISTING_VERIFY_READ_OFFSETS_MS.length -
              lv.reads.length
          };
          recordStepNote("attach_listing_verify",
            "early_success read" + lv.reads.length +
            " verdict:video playback:" + playback +
            " — remaining read(s) skipped (note 80)");
          await setAttachVideoStage("verify",
            { listingVerify: lv });
        }
        await setAttachVideoStage("verify",
          { listingCheck: "passed" });
        await report("AUTOLAUNCH_JOB_VIDEO_ATTACHED", {
          alreadyHadVideo: !!(
            job.attachVideo &&
            job.attachVideo.outcome === "already"),
          listingVerified: true
        });
        return;
      }
      if (verdict === "video") {
        recordStepNote("attach_listing_verify",
          "read" + lv.reads.length +
          " present but playback unconfirmed (" +
          playback + ") — holding for the final read (note 80)");
      }
      // Negative (or present-but-unconfirmed) read:
      // loop — the plan now waits for the +5 read
      // or, after it, fails the job into the
      // chain's delete path.
    }
  }
  // [REEL322-END]

  async function runAttachVideoEditor() {
    // Listing-memory failed landing (2.91 build, Design A):
    // the price editor wrapper's guard, twin for twin —
    // armed for the editor by a direct navigation but not
    // on an editor page: clear the memory, run the listing
    // phase. Inert for every non-memory job.
    if (job.listingNav && job.listingNav.via === "memory" &&
        !job.listingNav.fallbackUsed &&
        !/facebook\.com\/(marketplace\/edit|edit\/listing)/.test(window.location.href)) {
      await abandonListingNav("landed_off_editor");
      await runAttachVideoListing();
      return;
    }
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("attach_editor_timeout")), 1200000));
    await Promise.race([runAttachVideoEditorBody(), timeout]);
  }

  async function runAttachVideoEditorBody() {
    sayJobStart("Adding this listing's video");
    const enterEntry324 = recordStepNote("attach_editor_enter",
      window.location.href.slice(0, 100));
    // Listing-ID harvest (2.91 build, Design A): this tab
    // provably landed on an editor — refresh the memory
    // with the ID (and URL pattern) it landed on.
    harvestListingIdFromEditorUrl();
    const plan = attachVideoPlan(job);
    if (!plan.ok) {
      recordStepNote("attach_plan", plan.reason,
        JSON.stringify({ price: attachPostedPrice, reel: !!attachReel }));
      await fail("This video attach job is incomplete — nothing was changed.", plan.reason);
      return;
    }
    // Hunt for the editor, gating on IDENTITY: the editor's
    // price field must read back the POSTED price before
    // anything is attached (a field showing anything else is
    // a different listing — abort having changed nothing).
    // Stability (v2.1.129, background note 80): a verdict —
    // either way — is acted on only once the candidate has
    // shown the SAME money-shaped value for the stability
    // window (decideGateIdentityAction329). The pre-3.29
    // hunt judged the first candidate it found, and on the
    // scan -> menu -> Edit route that candidate can be a
    // not-yet-rendered page's stray control (the Nov 15
    // ZT7042A attempt 1: the Selling search box, whose text
    // reads as a phantom price) — a wrong verdict in ~0s
    // against the right listing. The hunt's own 25s
    // deadline remains the bound: a candidate that never
    // stabilizes is never judged, and the hunt ends
    // unproven exactly as before.
    let field = null;
    let identity = "unproven";
    let sigValue329 = null;
    let sigSince329 = 0;
    let sigNoted329 = false;
    const huntDeadline = Date.now() + 25000;
    for (let miss = 0; identity !== "ok" && Date.now() < huntDeadline; miss++) {
      field = findPriceFieldInEditor(plan.postedPrice);
      if (field) {
        const shown329 = String(extractValue(field));
        if (shown329 !== sigValue329) {
          sigValue329 = shown329;
          sigSince329 = Date.now();
          sigNoted329 = false;
        }
        const action329 = decideGateIdentityAction329({
          value: shown329,
          verdict: attachEditorIdentityVerdict(
            moneyNumber(shown329), plan.postedPrice),
          stableMs: Date.now() - sigSince329
        });
        if (action329 === "wrong_listing") {
          recordStepNote("attach_identity",
            "shown " + shown329.slice(0, 40) +
            " price:" + moneyNumber(shown329) +
            " | expect " + plan.postedPrice);
          await fail("This editor is showing a different listing — nothing was changed.", "attach_wrong_listing");
          return;
        }
        if (action329 === "ok") {
          identity = "ok";
          if (findVideoInput()) break;
        } else if (!sigNoted329 &&
            gateIdentityValueShape329(shown329) !== "money") {
          // No price could be extracted from this
          // candidate: leave its own text in the trace
          // (once per distinct value), so a future trip
          // is diagnosable from the row alone (note 80).
          sigNoted329 = true;
          recordStepNote("attach_identity",
            "shown " + shown329.slice(0, 40) +
            " price:none | expect " + plan.postedPrice);
        }
      } else {
        sigValue329 = null;
        sigSince329 = 0;
      }
      if (miss % 10 === 9) {
        recordStepNote("attach_editor_hunting", "miss " + (miss + 1));
      }
      if (miss % 8 === 7) { try { window.scrollBy(0, 700); } catch (_) {} }
      await sleep(400);
    }
    if (identity !== "ok") {
      recordStepNote("attach_editor_missing", window.location.href.slice(0, 100));
      await fail("The editor's price could not be verified against this listing — nothing was changed.", "attach_editor_identity_unproven");
      return;
    }
    // Gate chain (v2.1.124, background note 75;
    // v2.1.125, background note 76): the editor is
    // proven to be A listing at the posted price —
    // for a SEEDED job it must also be THE listing
    // the aim names. A different listing id in this
    // editor's own URL breaks the chain's premise:
    // hard stop, nothing saved, nothing retargeted;
    // the background settles the parent
    // needs-attention rather than deleting on a
    // corrupted aim. The hard stop fires ONLY
    // against a seeded aim (aimSeeded324 — an aim
    // from this post's confirmation). An UNSEEDED
    // chained job instead ADOPTS this editor's id —
    // the strict scan already proved this editor is
    // this car's listing — as its verify target,
    // persisted on the stored job through the stage
    // write + cross-phase stash, so successor
    // incarnations inherit it; an adopted target
    // can never contradict.
    if (job.gateChain === true && job.attachVideo) {
      const editorId325 =
        (parseEditorUrl(window.location.href) || {}).id;
      if (job.attachVideo.aimSeeded324 === true &&
          job.attachVideo.listingId) {
        if (editorId325 &&
            String(editorId325) !== String(job.attachVideo.listingId)) {
          recordStepNote("attach_aim_contradiction",
            "editor:" + editorId325 +
            " aim:" + job.attachVideo.listingId);
          await fail("The editor that opened is a different listing than the one this video belongs to — nothing was changed, and the listing was left up for a human to check.", "attach_aim_contradicted");
          return;
        }
      } else if (!job.attachVideo.listingId && editorId325) {
        const adoptEntry325 = recordStepNote("attach_listing_verify",
          "adopted id:" + editorId325 + " src:scan_editor");
        await setAttachVideoStage("edit", {
          listingId: editorId325,
          listingUrl: "https://www.facebook.com/marketplace/item/" +
            editorId325,
          aimAdopted325: true
        });
        await stashAttachCrossPhase324(
          [enterEntry324, adoptEntry325]);
      }
    }
    // Already carrying a video: the no-op success path —
    // nothing is attached, nothing is saved; the verify
    // phase re-reads the counter before anything reports.
    const next0 = decideAttachEditorNext(
      { counter: videoAttachedCount(), outcome: null });
    if (next0 === "already") {
      const alreadyEntry324 = recordStepNote("attach_already_present", "counter:" + videoAttachedCount());
      await setAttachVideoStage("verify", { outcome: "already" });
      if (job.gateChain === true) {
        await stashAttachCrossPhase324(
          [enterEntry324, alreadyEntry324]);
      }
      // Gate chain (v2.1.122, background note 73): no
      // save happened on this path, so the patient
      // verify's clock starts at this arming — the
      // verdict is still only ever the live-listing
      // read. Without a harvestable id the job keeps
      // the Selling-page route and the verify phase
      // aims it from the listing's own card.
      if (job.gateChain === true) {
        const idAlready322 =
          (job.attachVideo && job.attachVideo.listingId) ||
          (parseEditorUrl(window.location.href) || {}).id;
        if (idAlready322) {
          await setAttachVideoStage("verify", {
            listingCheck: "pending", listingId: idAlready322,
            listingVerify: { saveAt: Date.now(), reads: [] }
          });
          window.location.href =
            "https://www.facebook.com/marketplace/item/" +
            idAlready322;
          return;
        }
      }
      window.location.href = "https://www.facebook.com/marketplace/you/selling";
      return; // the fresh incarnation runs the verify phase
    }
    if (!findVideoInput()) {
      await fail("The editor has no video control to attach to — nothing was changed.", "attach_video_input_not_found");
      return;
    }
    const outcome = await attachReelInEditor(plan.reelUrl);
    // v2.1.126 (background note 77): the network
    // witness closes with the delivery verdict — its
    // summary is recorded BEFORE the outcome's diag,
    // so both ride the same field_diag on a failure.
    await netWitnessStop326();
    recordAttachDiag(outcome, "edit");
    const next = decideAttachEditorNext(
      { counter: videoAttachedCount(), outcome });
    // Notes parity (v2.1.124, background note 75): the
    // settle record is kept in a named slot so the
    // save path can stash it on the stored job (the
    // crossPhaseDiags write at the arm, below).
    let settleEntry324 = null;
    if (next === "save") {
      // The ingest dwell (v2.1.93, header note 46): the
      // note-44 settle beat widened — before Save may be
      // clicked, the clip must sit FINISHED on the form:
      // ATTACH_DWELL_CLEAN_SAMPLES consecutive ~1s samples
      // with the counter >= 1, the Remove-video control
      // present, and no loading notice (decideAttachDwell).
      // A counter drop inside the dwell is unverified:
      // exit WITHOUT saving, exactly like any other
      // unverified attach. A dwell that never turns clean
      // inside its cap also exits without saving — the
      // upload may still be ingesting, and a save raced
      // against ingest is how 2.88-2.92 lost clips that
      // read 1 in the editor and 0 after the save.
      const samples = [];
      const dwellDeadline = Date.now() + ATTACH_DWELL_CAP_MS;
      let dwellVerdict = "waiting";
      for (;;) {
        samples.push({ count: videoAttachedCount(),
          remove: !!removeVideoButton(),
          loading: videoLoadingNotice() });
        dwellVerdict = decideAttachDwell(samples);
        if (dwellVerdict !== "waiting") break;
        if (Date.now() >= dwellDeadline) break;
        await sleep(ATTACH_SETTLE_POLL_MS);
      }
      settleEntry324 = recordStepNote("attach_settle",
        "dwell:" + dwellVerdict + " samples:" +
        samples.map(s => String(s.count) +
          (s.remove ? "R" : "-") + (s.loading ? "L" : "-")).join(","));
      if (dwellVerdict === "dropped") {
        // [ENV-DEFER-339-HOOK-ATTACH-NET-1-BEGIN]
        envStarveAttachNote339(outcome);
        // [ENV-DEFER-339-HOOK-ATTACH-NET-1-END]
        await fail("The attached video vanished before saving — nothing was saved.", "attach_settle_dropped");
        return;
      }
      if (dwellVerdict !== "stable") {
        // [ENV-DEFER-339-HOOK-ATTACH-NET-2-BEGIN]
        envStarveAttachNote339(outcome);
        // [ENV-DEFER-339-HOOK-ATTACH-NET-2-END]
        await fail("The video was still finishing on Facebook's side when the wait ran out — nothing was saved.", "attach_dwell_unproven");
        return;
      }
    }
    if (next !== "save") {
      // Unverified: exit WITHOUT saving. The reel stays ready;
      // the failure's diagnostics ride the job record, and the
      // background finish closes the editor tab (2.92).
      // [ENV-DEFER-339-HOOK-ATTACH-NET-3-BEGIN]
      envStarveAttachNote339(outcome);
      // [ENV-DEFER-339-HOOK-ATTACH-NET-3-END]
      await fail("The video did not attach in the editor — nothing was saved.", "attach_unverified");
      return;
    }
    const save = findEditSaveButton();
    if (!save) {
      await fail("The editor's Save control could not be found — nothing was saved.", "attach_save_button_not_found");
      return;
    }
    // Gate chain (v2.1.123, background note 74): the
    // listing ID the arm below needs is captured NOW,
    // from the editor URL while the editor is
    // certainly still open — a successful save
    // navigates this tab back to the Selling page,
    // whose URL carries no ID, and the 3.22 arm read
    // the URL only after its leave-the-editor wait
    // loop, when the ID was already gone (the Nov 14
    // 3.22 desk failure: the arm never fired, the
    // verify fell into the card recovery, url:no).
    // Non-chained jobs capture nothing and run
    // exactly as before.
    const idAtSave323 = job.gateChain === true
      ? ((parseEditorUrl(window.location.href) || {}).id || null)
      : null;
    const saveClickEntry324 = recordStepNote("attach_save_click", save.t);
    await realisticClick(save.el);
    const saveAt322 = Date.now();
    // Wait for the editor to close or the tab to come home;
    // the verdict itself is the verify phase's, never this
    // click's.
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      if (!findPriceFieldInEditor(plan.postedPrice)) break;
      if (/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href)) break;
    }
    await setAttachVideoStage("verify", { outcome: "attached" });
    // Gate chain (v2.1.122, background note 73): a
    // chained attach skips the reopened-editor verify
    // whole — the counter there is a stale witness and
    // decides nothing. Arm the patient listing verify
    // with the save's own timestamp and go straight to
    // the live listing. Without a harvestable id the
    // job keeps the Selling-page route below and the
    // verify phase aims it from the listing's card.
    if (job.gateChain === true) {
      // Seeded aim (v2.1.124, background note 75): a
      // job that arrived WITH its listing id is already
      // aimed — the arm confirms the aim and never
      // replaces it with a URL parse (the entry check
      // above has already hard-stopped any editor that
      // contradicts it). No seed: the 3.23 captures
      // decide, exactly as before.
      const aimId324 = (job.attachVideo &&
        job.attachVideo.listingId) || null;
      const idSaved322 = aimId324 || idAtSave323 ||
        (parseEditorUrl(window.location.href) || {}).id;
      if (idSaved322) {
        const armEntry324 = recordStepNote("attach_listing_verify",
          "armed id:" + idSaved322 + " src:" +
          ((job.attachVideo && job.attachVideo.aimSeeded324 === true)
            ? "seeded_aim"
            : ((job.attachVideo && job.attachVideo.aimAdopted325 === true)
              ? "scan_editor"
              : (aimId324 ? "seeded_aim" : (idAtSave323 ? "pre_save_url" : "post_save_url")))));
        await setAttachVideoStage("verify", {
          listingCheck: "pending", listingId: idSaved322,
          listingVerify: { saveAt: saveAt322, reads: [],
            verifyNotBefore328: saveAt322 +
              GATE_CHAIN_VERIFY_SETTLE_DELAY_MS328 }
        });
        await stashAttachCrossPhase324(
          [enterEntry324, settleEntry324,
           saveClickEntry324, armEntry324]);
        // Settle delay (v2.1.128, background note
        // 79): the save has landed — the verify does
        // not open the listing until the stamp on
        // the state just armed has passed.
        await waitForGateVerifyOpen328();
        window.location.href =
          "https://www.facebook.com/marketplace/item/" +
          idSaved322;
        return;
      }
      await stashAttachCrossPhase324(
        [enterEntry324, settleEntry324, saveClickEntry324]);
    }
    if (!/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href)) {
      window.location.href = "https://www.facebook.com/marketplace/you/selling";
      return; // the fresh incarnation runs the verify phase
    }
    await runAttachVideoVerify();
  }

  // The verify phase (v2.1.88): after Save, the verdict is
  // read in a REOPENED editor — the counter there is the
  // only proof the video survived the save. This body runs
  // on the Selling page: strict-scan, reopen the editor,
  // hand off to the verify editor (this incarnation on a
  // soft navigation, the next on a hard one).
  async function runAttachVideoVerify() {
    // Gate chain (v2.1.122, background note 73): a
    // chained attach never reopens the editor to
    // verify — the verdict is the patient live-listing
    // read, aimed from the listing's own card (or its
    // already-harvested id). Non-chained jobs keep the
    // exact race below, byte for byte.
    if (job.gateChain === true) {
      await armGateChainVerifyFromCard322();
      return;
    }
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("attach_verify_timeout")), 120000));
    await Promise.race([runAttachVideoVerifyBody(), timeout]);
  }

  async function runAttachVideoVerifyBody() {
    sayJobStart("Confirming this listing's video");
    const plan = attachVideoPlan(job);
    if (!plan.ok) {
      recordStepNote("attach_plan", plan.reason,
        JSON.stringify({ price: attachPostedPrice, reel: !!attachReel }));
      await fail("This video attach job is incomplete — nothing was changed.", plan.reason);
      return;
    }
    const card = await findAttachCard(plan, "attach_verify",
      () => recoverToSellingPageForAttach("verify_scan"));
    if (!card) return;
    const matcher = plan.cardMatcher ||
      (t => listingTextMatches(t, plan.matcherCar));
    await openAttachEditor(card, matcher, plan, "verify",
      () => runAttachVideoVerifyEditor());
  }

  // The reopened editor, verify side: READ-ONLY — identity
  // gate, then the counter decides. Nothing here may save,
  // set a field, or attach: a 0 fails the job with the
  // reel staying ready and reel_failed staying true.
  async function runAttachVideoVerifyEditor() {
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("attach_verify_editor_timeout")), 120000));
    await Promise.race([runAttachVideoVerifyEditorBody(), timeout]);
  }

  async function runAttachVideoVerifyEditorBody() {
    sayJobStart("Confirming this listing's video");
    recordStepNote("attach_verify_editor_enter",
      window.location.href.slice(0, 100));
    const plan = attachVideoPlan(job);
    if (!plan.ok) {
      recordStepNote("attach_plan", plan.reason,
        JSON.stringify({ price: attachPostedPrice, reel: !!attachReel }));
      await fail("This video attach job is incomplete — nothing was changed.", plan.reason);
      return;
    }
    let field = null;
    let identity = "unproven";
    const huntDeadline = Date.now() + 25000;
    for (let miss = 0; identity !== "ok" && Date.now() < huntDeadline; miss++) {
      field = findPriceFieldInEditor(plan.postedPrice);
      if (field) {
        identity = attachEditorIdentityVerdict(
          moneyNumber(extractValue(field)), plan.postedPrice);
        if (identity === "wrong_listing") {
          recordStepNote("attach_verify_identity",
            "shown " + String(extractValue(field)).slice(0, 40) +
            " | expect " + plan.postedPrice);
          await fail("The reopened editor is showing a different listing — the attach was NOT counted.", "attach_verify_wrong_listing");
          return;
        }
      }
      if (miss % 8 === 7) { try { window.scrollBy(0, 700); } catch (_) {} }
      await sleep(400);
    }
    if (identity !== "ok") {
      await fail("The reopened editor's price could not be verified — the attach was NOT counted.", "attach_verify_identity_unproven");
      return;
    }
    // The counter can lag the form's render by a beat; give
    // it a bounded 30s to read >= 1 before concluding 0
    // (v2.1.93, header note 46: a just-saved video can take
    // longer than the old 10s to read back on the reopened
    // form — the read is read-only, so patience is free).
    let counter = videoAttachedCount();
    for (let i = 0; i < 30 && counter < 1; i++) {
      await sleep(1000);
      counter = videoAttachedCount();
    }
    const outcomeWas = (job.attachVideo && job.attachVideo.outcome) || "";
    recordStepNote("attach_verify_counter",
      "counter:" + counter + " outcome:" + outcomeWas);
    const next = decideAttachVerifyNext({ counter });
    if (next === "report") {
      recordStepNote("attach_verified", "counter:" + counter);
      // Gate chain (v2.1.121, background note 72): the
      // reopened editor's counter is the attach's
      // evidence, not the listing's — a chained attach
      // still owes the live-listing read, and only that
      // read may report. Unchained attach jobs report
      // here exactly as before.
      if (job.gateChain === true) {
        await divertToGateChainListingVerify();
        return;
      }
      await report("AUTOLAUNCH_JOB_VIDEO_ATTACHED",
        { alreadyHadVideo: outcomeWas === "already" });
      return;
    }
    // v2.1.141 (header note 91): a counter of 0 is the
    // editor caption's absence, not the listing's - the
    // live listing renders the verdict through the same
    // patient read the chain path uses. The divert arms
    // the listing check and navigates; the item page's
    // incarnation reports on evidence or fails on
    // completed empty reads. An adopted job carries no
    // chain record, so an empty verdict fails the row
    // and can never escalate to a delete. The pre-141
    // fail stays below as the fail-safe tail should the
    // rescue decider's contract ever change.
    if (decideAttachVerifyRescue341({ counter }) === "listing_verify") {
      recordStepNote("attach_verify_rescue",
        "counter:0 - editor caption absent; the live listing decides");
      await divertToGateChainListingVerify("counter_zero");
      return;
    }
    recordAttachDiag({ attempts: 0, skip: "saved_unproven",
      attemptLog: [], downloaded: false, blobSize: 0, budgetMs: 0 }, "verify");
    await fail("The video was saved but does not show on the listing — it was NOT counted as attached.", "attach_verify_failed");
  }

  // §4E (v2.1.130, header note 54): aim a delete by
  // identity when the strict title+price match cannot.
  // The memory ID names this VIN's card outright (among
  // the strict set when there is one, else among the
  // title matches); under a stock-filtered render
  // (scanSearchPath === "stock") a unique title card is
  // this car, because the stock query only surfaces
  // listings whose own text carries this car's stock
  // number. Returns a one-card array, or null when
  // identity cannot be resolved — the caller keeps
  // today's outcome either way.
  // [MENU-GUARD-388-RESOLVE-BEGIN] — the resolve
  // also reports which matcher produced its card
  // (v2.1.188): a card out of the strict pool keeps
  // the strict menu guard; a card out of the title
  // pool is a title-only element and carries the
  // title guard. Returns { cards, guard } or null.
  function deleteIdentityResolve(strictCards) {
    const titleCards = findListingCardsByTitle();
    if (listingMemory && listingMemory.listingId) {
      const fromStrict = !!(strictCards && strictCards.length);
      const pool = fromStrict ? strictCards : titleCards;
      const byId = pool.filter(c =>
        noteListingIdFromCard(c) === listingMemory.listingId);
      if (byId.length === 1) {
        recordStepNote("Delete", "delete_identity_resolved",
          "memory id match", "1");
        return { cards: byId, guard: fromStrict ? "strict" : "title" };
      }
    }
    if ((!strictCards || !strictCards.length) &&
        scanSearchPath === "stock" && titleCards.length === 1) {
      recordStepNote("Delete", "delete_identity_resolved",
        "unique title card under stock render", "1");
      return { cards: titleCards, guard: "title" };
    }
    return null;
  }
  // [MENU-GUARD-388-RESOLVE-END]

  // [LOCATOR-354-BEGIN] — the fallback locator runner
  // (v2.1.154, header note 94). Rung 1 (the stock-number
  // search + the strict scan + the §4E resolve) stays
  // exactly as it was. When it finds nothing, this
  // runner works rung 2: candidates are collected off
  // the settled Selling list by title + the listing's
  // known price, each is opened in turn, and its
  // description's VIN is read (reconcileReadListing336,
  // the verify runner's own reader). State rides
  // extension storage (locator354_state) across the
  // navigations, exactly like verify_listing_state. The
  // runner NEVER acts: it files an outcome for the
  // owning flow's hook, and only a unique exact-VIN
  // outcome may be adopted — after which the flow's own
  // path (the card menu, the editor identity gate) runs
  // unchanged. Any lesser evidence fails safe with the
  // decider's named condition on the row.
  const LOCATOR354_KEY = "locator354_state";
  const LOCATOR354_SELLING_URL = "https://www.facebook.com/marketplace/you/selling";
  const LOCATOR354_DEADLINE_MS = 6 * 60 * 1000;
  // Whether rung 2 completed its traversal in this
  // incarnation. A delete may conclude "already gone"
  // only over a complete traversal of BOTH rungs; an
  // incomplete rung 2 vetoes the conclusion (the flow
  // then fails honestly, as an unsettled scan does).
  let locatorComplete354 = true;
  async function locator354StateFor(jobLike) {
    try {
      const got = await chrome.storage.local.get([LOCATOR354_KEY]);
      const st = got && got[LOCATOR354_KEY];
      if (st && jobLike && st.queueId === jobLike.queueId) return st;
    } catch (e) { /* no state is a normal read */ }
    return null;
  }
  async function locator354Save(st) {
    try { await chrome.storage.local.set({ [LOCATOR354_KEY]: st }); }
    catch (e) { /* the deadline/bounce guards still bound the run */ }
  }
  async function locator354Clear() {
    try { await chrome.storage.local.remove([LOCATOR354_KEY]); } catch (e) {}
  }
  // Consume a finished locator outcome (the state is
  // cleared exactly once, here).
  async function locator354Consume(st) {
    await locator354Clear();
    return (st && st.outcome) || { kind: "incomplete" };
  }
  function locatorFailText354(condition, verb) {
    const title = `${car.year || ""} ${car.make || ""} ${car.model || ""}`.trim() || "vehicle";
    switch (condition) {
      case "locator_no_vin_evidence":
        return `Found listings matching the ${title}'s title and price, but none of them shows a VIN to prove it is this car — nothing was ${verb}.`;
      case "locator_no_vin_match":
        return `The listings matching the ${title}'s title and price carry other cars' VINs — nothing was ${verb}.`;
      case "locator_multiple_vin_matches":
        return `More than one listing carries this ${title}'s VIN — nothing was ${verb}, rather than risk the wrong one.`;
      case "locator_checkpoint":
        return `Facebook is asking for login or an identity check — nothing was ${verb}. Sign in normally in this browser, then try again.`;
      case "locator_card_lost":
        return `The ${title} listing was VIN-confirmed but its card could not be re-located on your selling page — nothing was ${verb}.`;
      default:
        return `The exact ${title} listing could not be VIN-confirmed — nothing was ${verb}.`;
    }
  }
  // Collect + nominate. Resolves "navigating" (the tab
  // is on its way to the first candidate; this
  // incarnation is done), "absent" (a complete
  // traversal nominated nobody), or "incomplete" (the
  // collection never settled — nothing may be
  // concluded from it).
  async function locator354Start(action, knownPrice, opts) {
    const scan = await verifyCollectCards343();
    if (!scan.settled) return "incomplete";
    const mapped354 = (scan.cards || []).map(c => ({
      listingId: c.listingId, price: c.price,
      titleOk: listingTitleMatches(c.title, car)
    }));
    // [PRICE-IDENTITY-403] (v2.1.208): the price flow may
    // start rung 2 title-nominated (opts.titleOnly403) —
    // nomination then carries no price key at all. Every
    // other caller (the delete hook, and the price hook's
    // own priced path) runs the priced nomination exactly
    // as before.
    const candidates = (opts && opts.titleOnly403)
      ? locatorCandidatesByTitle403(mapped354)
      : locatorCandidates354(mapped354, knownPrice);
    if (!candidates.length) return "absent";
    const st = {
      v: 354, queueId, action, phase: "read", idx: 0,
      candidates, reads: [], startedAt: Date.now(), bounces: 0,
      outcome: null
    };
    await locator354Save(st);
    say(`Checking ${candidates.length} possible listing${candidates.length > 1 ? "s" : ""} by VIN…`);
    try {
      window.location.href = "https://www.facebook.com/marketplace/item/" +
        candidates[0].listingId;
    } catch (e) { /* the read step's bounce guard re-aims */ }
    return "navigating";
  }
  // One read-step incarnation: the tab should be
  // standing on candidates[idx]'s listing page. Reads
  // its VIN, advances, and after the last candidate
  // files the decider's ruling as the outcome and heads
  // back to the Selling page. Returns true when this
  // incarnation is consumed (it read and/or navigated);
  // false when the outcome is filed and the tab is
  // already on the Selling page, so the owning flow's
  // own routing proceeds and its hook consumes the
  // outcome in this same incarnation.
  async function runLocator354Read(st, jobLike) {
    const vin = String((jobLike.car && jobLike.car.vin) || jobLike.vin || "")
      .trim().toUpperCase();
    const onSelling = /\/marketplace\/you\/selling/.test(window.location.href);
    const finishWith = async outcome => {
      st.phase = "done";
      st.outcome = outcome;
      await locator354Save(st);
      if (!onSelling) {
        try { window.location.href = LOCATOR354_SELLING_URL; } catch (e) {}
        return true;
      }
      return false;
    };
    const ruleAndFinish = async () => {
      const ruling = decideLocator354({
        vin, totalCandidates: st.candidates.length, reads: st.reads });
      if (ruling.state === "act") {
        return finishWith({ kind: "act", listingId: ruling.listingId });
      }
      if (ruling.state === "absent") return finishWith({ kind: "absent" });
      return finishWith({ kind: "fail",
        condition: ruling.condition || "locator_no_vin_evidence" });
    };
    if (!vin) {
      return finishWith({ kind: "fail", condition: "locator_no_vin_evidence" });
    }
    if (Date.now() - (Number(st.startedAt) || 0) > LOCATOR354_DEADLINE_MS) {
      return finishWith({ kind: "incomplete" });
    }
    const cand = st.candidates[st.idx];
    if (!cand) return ruleAndFinish();
    const itemIdHere = reconcileListingId336(window.location.href);
    if (!itemIdHere || String(itemIdHere) !== String(cand.listingId)) {
      // Bounced (a dead listing's URL lands back on
      // Selling; a redirect lands elsewhere): re-aim at
      // the current candidate a bounded number of times,
      // then file incomplete rather than rule on a
      // stranger's page.
      if ((Number(st.bounces) || 0) >= 2) {
        return finishWith({ kind: "incomplete" });
      }
      st.bounces = (Number(st.bounces) || 0) + 1;
      await locator354Save(st);
      try {
        window.location.href = "https://www.facebook.com/marketplace/item/" +
          cand.listingId;
      } catch (e) { /* the next incarnation re-aims or gives up */ }
      return true;
    }
    const pageText = (document.body && document.body.innerText) || "";
    if (/\/login|checkpoint/.test(window.location.href) ||
        /confirm your identity|log in to facebook/i.test(pageText)) {
      return finishWith({ kind: "fail", condition: "locator_checkpoint" });
    }
    const read = await reconcileReadListing336();
    st.reads.push({
      listingId: cand.listingId,
      readOk: !!(read && read.readOk),
      vin: read && read.vin ? String(read.vin).toUpperCase() : null
    });
    st.idx += 1;
    if (st.idx < st.candidates.length) {
      await locator354Save(st);
      try {
        window.location.href = "https://www.facebook.com/marketplace/item/" +
          st.candidates[st.idx].listingId;
      } catch (e) { /* the next incarnation re-aims */ }
      return true;
    }
    return ruleAndFinish();
  }
  // The VIN-confirmed candidate's card, back on the
  // Selling page: the title search renders it, the
  // patient settle is the fallback, and the card is the
  // one whose own item link carries the confirmed ID
  // (the §4E memory discipline, aimed by the read
  // instead of the map). From here the owning flow's
  // path is identical to a rung-1 match.
  async function findCardByListingId354(listingId) {
    const id = String(listingId || "");
    if (!id) return null;
    const pool = () => {
      const seenEls = new Set();
      const out = [];
      for (const c of findListingCards().concat(findListingCardsByTitle())) {
        if (seenEls.has(c)) continue;
        seenEls.add(c);
        if (noteListingIdFromCard(c) === id) out.push(c);
      }
      return out;
    };
    await searchAssistRender(() => pool().length > 0, { deleteChain: true });
    if (scanSearchPath === "none") await settleSellingListPatient354();
    const hits = pool();
    return hits.length === 1 ? hits[0] : null;
  }
  // The delete flow's rung-2 hook. Outcomes:
  // "navigating" (the locator owns the tab now), "act"
  // (a VIN-confirmed card to adopt), "fail" (a named
  // condition for the row), "none" (rung 2 has nothing
  // to add — the flow's own outcome stands; an
  // incomplete rung 2 also vetoes the goal-achieved
  // conclusion via locatorComplete354).
  async function deleteLocatorHook354() {
    const st = await locator354StateFor(job);
    if (st && st.phase === "done") {
      const out = await locator354Consume(st);
      if (out.kind === "act") {
        const card = await findCardByListingId354(out.listingId);
        if (card) {
          recordStepNote("Delete", "locator_vin_confirmed",
            "rung 2: title+price candidate VIN-confirmed as listing " +
            String(out.listingId), "1");
          return { kind: "act", card };
        }
        return { kind: "fail", condition: "locator_card_lost",
          text: locatorFailText354("locator_card_lost", "deleted") };
      }
      if (out.kind === "fail") {
        return { kind: "fail", condition: out.condition,
          text: locatorFailText354(out.condition, "deleted") };
      }
      if (out.kind === "incomplete") locatorComplete354 = false;
      return { kind: "none" };
    }
    if (st) return { kind: "none" }; // mid-flight; the read hook owns it
    const knownPrice = moneyNumber(car.price);
    if (knownPrice == null || knownPrice <= 0 || !car.vin) {
      return { kind: "none" }; // rung 2 cannot form; today's flow stands
    }
    const started = await locator354Start("delete", knownPrice);
    if (started === "navigating") return { kind: "navigating" };
    if (started === "incomplete") locatorComplete354 = false;
    return { kind: "none" };
  }
  // The price flow's rung-2 hook: the same contract,
  // aimed by the plan's FROM price (the listing's
  // current known price) — or, since v2.1.208
  // ([PRICE-IDENTITY-403]), title-nominated with no
  // price key when the caller forces it or no FROM
  // price exists — with the stage marker armed
  // before the tab ever leaves — the price dispatcher
  // hands the job back to the listing phase when the
  // locator files its outcome, and this hook consumes
  // it. An adopted card still faces the editor phase's
  // identity gate, exactly like a Design B title
  // adoption.
  async function priceLocatorHook354(plan, opts) {
    const st = await locator354StateFor(job);
    if (st && st.phase === "done") {
      const out = await locator354Consume(st);
      if (out.kind === "act") {
        const card = await findCardByListingId354(out.listingId);
        if (card) {
          recordStepNote("price_match_locator",
            "rung 2: title+price candidate VIN-confirmed as listing " +
            String(out.listingId));
          return { kind: "act", card };
        }
        return { kind: "fail", condition: "locator_card_lost",
          text: locatorFailText354("locator_card_lost", "changed") };
      }
      if (out.kind === "fail") {
        return { kind: "fail", condition: out.condition,
          text: locatorFailText354(out.condition, "changed") };
      }
      return { kind: "none" };
    }
    if (st) return { kind: "none" }; // mid-flight; the read hook owns it
    const knownPrice = plan && plan.fromPrice != null
      ? Number(plan.fromPrice) : null;
    const priced403 = knownPrice != null && isFinite(knownPrice) &&
      knownPrice > 0;
    // [PRICE-IDENTITY-403] (v2.1.208; Matthew, 2026-12-28):
    // rung 2 may also form WITHOUT a price key — when the
    // caller passes opts.titleOnly403 (the scan left two
    // or more title cards identity could not separate),
    // or when the job carries no usable FROM price at all
    // (always legal since §4E made FROM evidence, not
    // payload). Nomination is then by title alone and the
    // VIN read convicts, exactly as it always has; the
    // displayed price is not consulted in either path.
    const titleOnly403 = !!(opts && opts.titleOnly403) || !priced403;
    if (!car.vin) {
      return { kind: "none" }; // rung 2 cannot form; today's flow stands
    }
    await setPriceUpdateStage("locator");
    const started = await locator354Start("update_price",
      titleOnly403 ? null : knownPrice,
      titleOnly403 ? { titleOnly403: true } : undefined);
    if (started === "navigating") return { kind: "navigating" };
    // The locator never left (absent / incomplete): the
    // stage marker returns to the phase-less state and
    // today's outcome proceeds.
    await setPriceUpdateStage("");
    return { kind: "none" };
  }
  // [LOCATOR-354-END]
  async function runDeleteListing() {
    try {
      sayJobStart("Removing your listing from Facebook");
      await sleep(3000); // let the selling page render

      const pageText = (document.body.innerText || "").toLowerCase();
      if (window.location.href.includes("/login") ||
          pageText.includes("checkpoint") ||
          pageText.includes("confirm your identity") ||
          pageText.includes("log in to facebook")) {
        await fail(
          "Facebook is asking for login or an identity check — the listing was NOT removed. Sign in normally in this browser, then remove it again.",
          "facebook_checkpoint");
        return;
      }

      if (!(await recoverToSellingPage("attempt_start"))) return;

      const title = `${car.year || ""} ${car.make || ""} ${car.model || ""}`.trim() || "vehicle";
      if (!car.price && !car.vin &&
          !(car.stock_num || car.stock_number) && !listingMemory) {
        // §4E (v2.1.130, header note 54): a delete is aimed by
        // identity — the VIN, the stock number, or the
        // listing-address memory. With none of those on the
        // payload there is no safe way to tell this car from
        // a twin — delete nothing. (Before §4E this branch
        // demanded the price; the price is no longer the
        // identity, so a price-less job with an anchor runs.)
        recordStepNote("Delete", "delete_identity_unavailable",
          "no price, VIN, stock or listing memory on the job payload", "");
        await fail(
          `Could not verify the exact ${title} listing (nothing to identify it by) — nothing was deleted.`,
          "listing_not_found");
        return;
      }

      say(`Looking for your ${title} listing…`);
      // SETTLED SCAN (v2.1.13 delete-verification hardening): the
      // selling list lazy-loads, and a just-published listing can
      // take a while to appear on it. On 2026-10-23 the delete for
      // a University Ford truck declared "already gone" from one
      // early scan of a still-loading list while the listing sat
      // live (under review) the whole time — the row completed and
      // the posted stamp cleared over a listing that still exists.
      // "Gone" must now survive a SETTLED list (scrolled through,
      // card census stable) AND a delayed second look.
      // Search-assist first (v2.1.78, header note 38): the
      // list's own search renders the target card; the settle
      // remains the fallback when search yields nothing.
      // [DELETE-CHAIN-398-CALL] the delete chain (posted-as
      // stock, current stock, VIN, title) drives this scan.
      await searchAssistRender(() =>
        findListingCards().length > 0 || findListingCardsByTitle().length > 0,
        { deleteChain: true });
      if (scanSearchPath === "none") await settleSellingListPatient354();
      // [DELETE-PRICE-FREE-389-BEGIN] — the primary
      // delete match is the identity chain (v2.1.189;
      // Matthew, 2026-12-04: delete even if the price
      // is wrong, as long as the VIN and the vehicle
      // name match): the stock-filtered search render
      // above, plus the TITLE match. The price is not
      // compared at any stage of the delete match —
      // a listing whose price drifted from the job's
      // price (the $500 gate gap) is still this car.
      // The queue row names the car (stock <-> VIN,
      // 1:1 in inventory); listing cards print no
      // VIN, so the identity here is the stock render
      // plus the vehicle title. The strict title +
      // price scan survives as the resolve's
      // disambiguation pool (below) and in every
      // other flow, untouched.
      let cards = findListingCardsByTitle();
      recordStepNote("Delete", "delete_match_scan",
        `identity matches: ${cards.length} for ${title} (price not compared) vis:${settleVisibility.state || "unknown"} search:${scanSearchPath} assist:${scanAssistStage} card:${scanCardState}`,
        String(cards.length));
      // [DELETE-PRICE-FREE-389-END]
      // [DELETE-PRICE-FREE-389-NOTE-BEGIN]
      // §4E identity resolution (v2.1.130, header note 54),
      // re-aimed by v2.1.189: the identity pool above is
      // the primary match now, so the resolve is the
      // DISAMBIGUATOR. It is called with the strict
      // title+price pool whenever the identity pool does
      // not return exactly one card — twins share the
      // title, or the identity scan found nothing the
      // strict pool can name. The memory ID names this
      // VIN's card outright, in whichever pool carries
      // it, and under the stock-filtered render a unique
      // title card is this car. A resolved card replaces
      // the identity set; an unresolved one leaves the
      // flow untouched — two or more indistinguishable
      // cards still refuse below rather than guess.
      // [DELETE-PRICE-FREE-389-NOTE-END]
      // [MENU-GUARD-388-BEGIN] — which matcher
      // produced the final card (v2.1.188). The
      // strict set keeps the strict guard; a
      // §4E-resolved card carries its pool's guard
      // and a locator-adopted card the title guard,
      // into the menu step below — the price,
      // share and attach flows' own discipline.
      // (Before .188 the delete menu step always
      // guarded strict, so a title-only card
      // counted ZERO strict matches inside itself
      // and its menu could never open:
      // menu_button_not_found on live listings,
      // the 2026-12-04 morning batch.)
      let menuGuard388 = "title";
      // [MENU-GUARD-388-END]
      if (cards.length !== 1) {
        const resolved = deleteIdentityResolve(findListingCards());
        if (resolved) {
          cards = resolved.cards;
          menuGuard388 = resolved.guard;
        }
      }
      if (!cards.length) {
        // [LOCATOR-354-DELETE-HOOK-BEGIN] — rung 2
        // (v2.1.154, header note 94): with rung 1 empty,
        // the fallback locator nominates title+price
        // candidates and VIN-confirms one before
        // anything may be concluded. A confirmed card is
        // adopted into cards[] and the flow below runs
        // exactly as for a rung-1 match; a named
        // condition fails safe; a navigating outcome
        // hands the tab to the locator's read steps.
        let locatorAdopted354 = false;
        const loc354 = await deleteLocatorHook354();
        if (loc354.kind === "navigating") return;
        if (loc354.kind === "fail") {
          await fail(loc354.text, loc354.condition);
          return;
        }
        if (loc354.kind === "act") {
          cards = [loc354.card];
          locatorAdopted354 = true;
          menuGuard388 = "locator";
        }
        // [LOCATOR-354-DELETE-HOOK-END]
        // GOAL-ACHIEVED (v2.1.7, header note 18): the desired end
        // state of a delete job is "this car is not listed". When
        // the scan genuinely ran — the listings region rendered,
        // zero strict matches, and zero TITLE matches at any
        // price — that state is already true (Matthew's case: he
        // had deleted the listing by hand before this job ran).
        // Finish exactly like a verified delete: JOB_DELETED →
        // the worker marks the row completed and clears the car's
        // posted stamp. A title match at another price means the
        // car is still live — NOT achieved, honest failure, stamp
        // untouched. A page whose listings region never rendered
        // proves nothing — also an honest failure. Since v2.1.13
        // the branch additionally requires the delayed second look
        // below before it may conclude anything.
        let titleCards = findListingCardsByTitle();
        // PROBE BEFORE DECIDING (v2.1.9, header note 19b): the
        // branch decision itself is recorded — strict count,
        // title-only count, which rendered signals fired, and the
        // final verdict — so if goal-achieved ever misjudges
        // again, error_message alone explains why.
        const signals = sellingChromeSignals();
        const rendered = sellingRenderedFromSignals(signals);
        const fired = Object.keys(signals).filter(k => signals[k]);
        recordStepNote("Delete", "delete_zero_match_probe",
          (`identity:0 title:${titleCards.length} rendered:${rendered} ` +
           `signals:${fired.length ? fired.join(",") : "none"}`).slice(0, 200),
          String(titleCards.length));
        if (!titleCards.length && rendered && !locatorAdopted354) { // [LOCATOR-354-SKIP]
          // DELAYED SECOND LOOK: give a just-published listing
          // time to reach the selling list, then settle + rescan.
          // If the card shows up, fall through and delete it for
          // real; only a second settled zero earns "already gone".
          await sleep(20000);
          await searchAssistRender(() =>
            findListingCards().length > 0 || findListingCardsByTitle().length > 0,
            { deleteChain: true });
          if (scanSearchPath === "none") await settleSellingListPatient354();
          cards = findListingCardsByTitle();
          titleCards = findListingCardsByTitle();
          recordStepNote("Delete", "delete_zero_match_second_look",
            `identity:${cards.length} title:${titleCards.length} after settle + 20s wait search:${scanSearchPath} assist:${scanAssistStage} card:${scanCardState}`,
            String(cards.length));
          // §4E (v2.1.130, header note 54): a card the second
          // look surfaces at a moved price is identified the
          // same way as on the first look.
          if (cards.length !== 1) {
            const resolved2 = deleteIdentityResolve(findListingCards());
            if (resolved2) {
              cards = resolved2.cards;
              menuGuard388 = resolved2.guard;
            }
          }
        }
        if (!cards.length && !titleCards.length && rendered && sellingSettle354.settled && locatorComplete354) { // [LOCATOR-354-GATE]
          recordStepNote("Delete", "delete_already_gone",
            `no listing for ${title} on the settled selling page after two looks — ` +
            `the removal goal looks met on this page; fresh-load proof decides`, "0");
          await finishDeleteWithFreshProof();
          return;
        }
        if (!cards.length) {
          // [ENV-DEFER-339-HOOK-DELETE-BEGIN]
          envStarveScanNote339({ vis: settleVisibility.state,
            sawHidden: settleVisibility.sawHidden,
            census: countSellingCards(), strict: 0,
            title: titleCards.length });
          // [ENV-DEFER-339-HOOK-DELETE-END]
          await fail(
            `Could not find the ${title} listing on your selling page — nothing was deleted. It may already be gone.`,
            settleNotFoundReason());
          return;
        }
        // The second look FOUND the card — fall through and delete
        // it for real below.
      }
      if (cards.length > 1) {
        await fail(
          `Found ${cards.length} listings matching ${title} — deleting nothing rather than risk the wrong car. Delete the right one from Facebook's Your listings page.`,
          "listing_ambiguous");
        return;
      }

      const card = cards[0];
      say("Found it — opening its menu…");
      // Bring the card on screen and let the scroll settle before
      // touching its menu (v2.1.9): a menu button measured or
      // clicked mid-scroll / off-viewport is a classic silent miss
      // on lazy-rendered selling pages.
      try { card.scrollIntoView({ block: "center" }); } catch (e) {}
      await sleep(600);
      await humanPause();
      // [MENU-GUARD-388-CALL-BEGIN]
      const menuMatcher388 = menuGuard388 === "strict"
        ? listingTextMatches : listingTitleMatches;
      recordStepNote("Delete", "delete_menu_guard",
        `guard:${menuGuard388}`, "");
      const menuBtn = listingMenuButton(card, menuMatcher388);
      // [MENU-GUARD-388-CALL-END]
      if (!menuBtn) {
        recordStepNote("Delete", "menu_button_not_found",
          "listingMenuButton returned null for the matched card", "0", card);
        // [MENU-DEFER-388-HOOK-BUTTON-BEGIN]
        envStarveMenuNote388("menu_button");
        // [MENU-DEFER-388-HOOK-BUTTON-END]
        await fail("Found the listing but not its options (⋯) menu — nothing was deleted.",
          "delete_menu_not_found");
        return;
      }
      const btnInfo = menuButtonInfo(card, menuBtn);
      recordStepNote("Delete", "menu_button_found",
        `ancestor depth ${btnInfo.depth}; ${btnInfo.descriptor}`.slice(0, 200),
        "", menuBtn);

      // Menu-opening ladder (v2.1.9): after EACH strategy, POLL up
      // to ~3s for a visible menu (or a located delete item)
      // before escalating — a slow menu caught by polling must not
      // be re-clicked shut by the next rung, and a menu that is
      // already open stops the ladder wherever it opened.
      const menuStrategies = [
        { name: "realistic", run: async () => { realisticClick(menuBtn); } },
        { name: "cdpClick", run: async () => { await cdpClickEl(menuBtn); } },
        { name: "cdpClickSeq", run: async () => { await cdpMouseSeqClickEl(menuBtn); } }
      ];
      let menuOpenedBy = null;
      let menuPollMs = 0;
      let deleteItem = null;
      for (const strat of menuStrategies) {
        await strat.run();
        const res = await pollForMenuOpen(3000);
        menuPollMs = res.elapsed;
        if (res.menu || res.item) {
          menuOpenedBy = strat.name;
          deleteItem = res.item || findDeleteMenuItem();
          break;
        }
      }
      if (!menuOpenedBy) {
        recordStepNote("Delete", "menu_never_opened",
          "realistic, cdpClick and cdpClickSeq each polled ~3s — no visible menu, no delete item",
          "0", menuBtn);
        // [MENU-DEFER-388-HOOK-OPEN-BEGIN]
        envStarveMenuNote388("menu_open");
        // [MENU-DEFER-388-HOOK-OPEN-END]
        await fail("The listing's menu did not open — nothing was deleted.",
          "delete_menu_not_found");
        return;
      }
      recordStepNote("Delete", "menu_opened",
        `strategy ${menuOpenedBy}; poll ${menuPollMs}ms`, "", menuBtn);
      const itemTexts = menuItemTexts();
      recordStepNote("Delete", "menu_items_seen",
        (itemTexts.length ? itemTexts.join(" | ") : "(no visible item texts)").slice(0, 200),
        String(itemTexts.length));
      if (!deleteItem) deleteItem = findDeleteMenuItem();
      if (!deleteItem) {
        // The menu IS open — it simply offers no Delete entry.
        // That is a different fact from "menu never opened", and
        // it gets its own reason (v2.1.9); the item texts above
        // are the evidence.
        await fail("The listing's menu did not offer a Delete entry — nothing was deleted.",
          "delete_item_not_found");
        return;
      }

      say("Deleting the listing…");
      await humanPause();
      realisticClick(deleteItem);
      recordStepNote("Delete", "delete_item_clicked",
        "strategy realistic", "", deleteItem);
      // The survey gate (v2.1.18): "Did you sell this item?" comes
      // BEFORE the real Delete confirm. Answer it if it appears;
      // an undrivable survey is an honest stop, not a dead end to
      // click through blindly.
      const surveyOutcome = await handleDeleteSurveyIfPresent(5000);
      if (surveyOutcome === "unhandled") {
        recordStepNote("Delete", "confirm_dialog_dump",
          describeOpenDialogs(), "0");
        await fail("Facebook's delete survey (\"Did you sell this item?\") couldn't be completed — the listing was NOT removed.",
          "delete_survey_unhandled");
        return;
      }
      let conf = await pollForDeleteConfirm(2000);
      if (!conf.btn) {
        await cdpClickEl(deleteItem); // trusted click fallback, as elsewhere
        recordStepNote("Delete", "delete_item_clicked",
          "strategy cdpClick (fallback — no confirm after the realistic click)", "", deleteItem);
        // The fallback click can surface the survey late — give it
        // the same chance before the longer confirm poll.
        const lateSurvey = await handleDeleteSurveyIfPresent(3000);
        if (lateSurvey === "unhandled") {
          await fail("Facebook's delete survey (\"Did you sell this item?\") couldn't be completed — the listing was NOT removed.",
            "delete_survey_unhandled");
          return;
        }
        conf = await pollForDeleteConfirm(4000);
      }
      const confirmBtn = conf.btn;
      if (!confirmBtn) {
        recordStepNote("Delete", "confirm_dialog_dump",
          describeOpenDialogs(), "0");
        await fail("Facebook's delete confirmation did not appear — the listing was NOT removed.",
          "delete_confirm_not_found");
        return;
      }
      recordStepNote("Delete", "confirm_found",
        `confirm button located after poll ${conf.elapsed}ms`, "", confirmBtn);
      await resetNavRecoveries();
      // Click-target audit (v2.1.17): never fire the confirm click
      // at coordinates whose topmost element is something else —
      // a covered button means the click would go to the covering
      // element (a header icon, a notification, the page behind).
      const cr = confirmBtn.getBoundingClientRect();
      const cx = Math.round(cr.left + cr.width / 2);
      const cy = Math.round(cr.top + cr.height / 2);
      const topEl = document.elementFromPoint(cx, cy);
      const topOk = !!topEl && (topEl === confirmBtn ||
        (typeof confirmBtn.contains === "function" && confirmBtn.contains(topEl)) ||
        (typeof topEl.contains === "function" && topEl.contains(confirmBtn)));
      recordStepNote("Delete", "confirm_click_target",
        `at (${cx},${cy}): ${topEl
          ? topEl.tagName + " " + String(topEl.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40)
          : "(nothing)"} — aligned:${topOk}`,
        topOk ? "1" : "0");
      if (!topOk) {
        await fail("Something was covering Facebook's delete confirmation, so the click was withheld — the listing was NOT removed.",
          "delete_confirm_occluded");
        return;
      }
      realisticClick(confirmBtn);
      recordStepNote("Delete", "confirm_clicked",
        "strategy realistic", "", confirmBtn);

      // Verify before claiming anything: the card must be GONE.
      let gone = false;
      for (let i = 0; i < 8 && !gone; i++) {
        await sleep(1500);
        if (checkpointShowing()) {
          await fail("Facebook showed an identity check during the removal.",
            "facebook_checkpoint");
          return;
        }
        const remaining = findListingCards().length;
        recordStepNote("Delete", "verify_passes",
          `pass ${i + 1}/8: ${remaining} strict match(es) remaining`,
          String(remaining));
        gone = remaining === 0;
      }
      if (!gone) {
        // v2.1.20: the local verify window is ~12 seconds of
        // same-page DOM, but on 2026-10-23 (Corolla + Focus, back
        // to back) Facebook executed both deletions server-side
        // on a minutes-long delay — the cards never re-rendered
        // away in this tab, the jobs failed as not_verified, and
        // minutes later the seller's own fresh Selling page showed
        // both listings gone. A genuine, audited confirm click
        // has earned a slower verdict: defer to a delayed
        // fresh-load proof (verdict at ~75s, one re-check at
        // ~+75s more) instead of failing here. Only if the
        // delayed proof cannot be armed does the honest failure
        // stand.
        recordStepNote("Delete", "delete_verify_deferred",
          "card still rendered after the local verify window — " +
          "deferring the verdict to a delayed fresh-load proof", "");
        if (await armDelayedDeleteProof()) {
          say("Facebook can take a minute to drop a deleted listing — re-checking on a fresh page shortly…");
          await sleep(600);
          try { window.location.reload(); } catch (e) { /* no-op */ }
          return;
        }
        await fail("Clicked Delete, but the listing is still on your selling page — NOT removed.",
          "delete_not_verified");
        return;
      }
      // The DOM passes above are page-local evidence only: a card
      // can leave this page's DOM while Facebook keeps the listing
      // (proven 2026-10-23, twice — see runDeleteProof). The claim
      // is therefore finished on a FRESH page load, never here.
      recordStepNote("Delete", "listing_deleted",
        `${title} @ $${Number(car.price).toLocaleString()} — card gone from this page; fresh-load proof decides`, "gone");
      await finishDeleteWithFreshProof();
    } catch (err) {
      console.error("[AutoLaunch] delete error:", err);
      await fail("Unexpected error during removal: " + (err && err.message ? err.message : "unknown"));
    }
  }

  // ---- post-publish verification (v2.1.7, header note 18) ----------------
  // The passive success vocabulary (detectPublished) is a hint,
  // not an arbiter: post-publish screens vary by path and timing,
  // and the first Full Auto run posted a car the detector never
  // recognized. When the passive signals stay silent, the tab
  // navigates to the Selling page and the question "is this car
  // listed?" is settled by the delete flow's strict matcher in a
  // read-only scan. The continuation state rides the stored job
  // (verifyPublished {tries, startedAt}) because navigation
  // restarts this script; the finish reports are the ordinary
  // JOB_POSTED / JOB_FAILED the worker already knows.
  const SELLING_PAGE_URL = "https://www.facebook.com/marketplace/you/selling";
  // Stamp the publish attempt on the stored job BEFORE the first
  // Publish click (v2.52, header note 26). The marker is the
  // flow's memory across page lifetimes: any later re-entry of
  // this script for the same job sees it and goes straight to
  // Selling-page verification instead of filling and publishing
  // a second time. Fail-open: if the write is lost, the retry
  // evidence guard (publishRetryEvidence) is still standing.
  async function markPublishAttempted() {
    try {
      const cur = await chrome.storage.local.get(["current_posting_job"]);
      const j = cur && cur.current_posting_job;
      if (j && j.queueId === queueId && !j.publishAttemptedAt) {
        j.publishAttemptedAt = new Date().toISOString();
        await chrome.storage.local.set({ current_posting_job: j });
      }
    } catch (e) { /* the evidence guard still applies */ }
  }

  async function escalateToSellingVerification() {
    recordStepNote("Verify", "posted_verify_escalated",
      "passive success signals did not fire — verifying on the Selling page", "");
    try {
      const cur = await chrome.storage.local.get(["current_posting_job"]);
      const j = cur && cur.current_posting_job;
      if (j && j.queueId === queueId) {
        j.verifyPublished = { tries: 0, startedAt: new Date().toISOString() };
        await chrome.storage.local.set({ current_posting_job: j });
      }
    } catch (e) { /* storage hiccup — the navigation is still the best next step */ }
    say("Confirming the post on your Selling page…");
    await sleep(600);
    try { window.location.href = SELLING_PAGE_URL; } catch (e) { /* no-op */ }
  }

  async function runVerifyPublished() {
    // Orphan recovery (v2.52, header note 26): when the worker
    // armed this scan to settle a stale job, the scan is the
    // same but its "not there" outcomes collapse back to
    // job_orphaned — the failure the watchdog would have
    // written — while a shells-only verdict stays the honest
    // duplicate_rejected in both modes, and a live card posts
    // the job truthfully in both modes.
    const inOrphanRecovery = !!(job.verifyPublished && job.verifyPublished.orphanRecovery);
    const failUnverified = async (bannerText, storedReason) => {
      if (!inOrphanRecovery) { await fail(bannerText, storedReason); return; }
      recordStepNote("Verify", "orphan_recovery_scan_inconclusive",
        `recovery scan ended ${storedReason || "error"} — the orphan failure stands`,
        storedReason || "");
      await fail(
        "An earlier post run was interrupted and its listing could not be verified on the Selling page — marked failed (job_orphaned).",
        "job_orphaned");
    };
    try {
      // Routed here from any page the job's tab sits on; the scan
      // itself only ever runs on the Selling page.
      if (!/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href)) {
        try { window.location.href = SELLING_PAGE_URL; } catch (e) { /* no-op */ }
        return;
      }
      sayJobStart("Checking your Selling page to confirm the listing");
      await sleep(3000); // let the selling page render

      const pageText = (document.body.innerText || "").toLowerCase();
      if (window.location.href.includes("/login") ||
          pageText.includes("checkpoint") ||
          pageText.includes("confirm your identity") ||
          pageText.includes("log in to facebook")) {
        await failUnverified(
          "Facebook is asking for login or an identity check — the post could not be verified.",
          "facebook_checkpoint");
        return;
      }

      const title = `${car.year || ""} ${car.make || ""} ${car.model || ""}`.trim() || "vehicle";
      let cards = findListingCards();
      let scan = classifyListingCards(cards);
      // The selling page lazy-loads its cards; give them a moment
      // (the same patience the delete scan uses). The patience
      // now runs until a LIVE card appears — a shell rendered
      // early must not cut the wait for a live twin still
      // loading (v2.52, header note 26).
      for (let i = 0; i < 4 && !scan.live.length; i++) {
        await sleep(1500);
        cards = findListingCards();
        scan = classifyListingCards(cards);
      }
      recordStepNote("Verify", "posted_verify_scan",
        `strict matches: ${cards.length} (live ${scan.live.length}, shells ${scan.shells.length}) for ${title} @ $${Number(car.price || 0).toLocaleString()}`,
        String(cards.length));
      if (scan.live.length) {
        // Listing-ID harvest (2.91 build, Design A): this
        // card was strictly matched to the car just posted —
        // its own item link teaches the memory the listing
        // ID for every later price update / video attach.
        const confirmId325 = noteListingIdFromCard(scan.live[0]);
        recordStepNote("Verify", "posted_verified_on_selling_page",
          `${title} found live on the Selling page after Publish`,
          String(scan.live.length));
        say("Listing confirmed live ✓", "#15803d");
        // Confirmation harvest (v2.1.125, background
        // note 76): the matched card's own id rides
        // the posted message as the finish's
        // authoritative listingId — the chain seeds
        // from THIS post's confirmation, never from
        // the memory. No item link on the card: no
        // id is sent, and no other source is
        // substituted.
        await report("AUTOLAUNCH_JOB_POSTED",
          Object.assign({ listingUrl: window.location.href },
            confirmId325 ? { listingId: confirmId325 } : {}));
        return;
      }
      if (scan.shells.length) {
        // Facebook's duplicate verdict is definitive for this
        // submission — no rescan patience applies. Fail honestly
        // and DO NOT stamp: a shell is proof the post was
        // REFUSED, never that it landed (v2.52, header note 26).
        recordStepNote("Verify", "posted_verify_shells_only",
          `only duplicate shells found for ${title} — Facebook rejected the submission`,
          String(scan.shells.length));
        await fail(
          "Facebook rejected this post as a duplicate of a listing that is already live — NOT marked posted.",
          "duplicate_rejected");
        return;
      }

      // Absent: a listing this fresh can lag while it sits in
      // review, so the scan retries (2 more, ~30s apart, each on a
      // fresh page load). The startedAt wall-clock cap guarantees
      // the retry loop terminates even if the tries counter could
      // not be persisted.
      const vp = job.verifyPublished || {};
      const tries = vp.tries || 0;
      const startedAtMs = Date.parse(vp.startedAt || "") || Date.now();
      if (tries < 2 && Date.now() - startedAtMs < 4 * 60 * 1000) {
        try {
          const cur = await chrome.storage.local.get(["current_posting_job"]);
          const j = cur && cur.current_posting_job;
          if (j && j.queueId === queueId) {
            j.verifyPublished = Object.assign({}, j.verifyPublished, { tries: tries + 1 });
            await chrome.storage.local.set({ current_posting_job: j });
          }
        } catch (e) { /* the wall-clock cap above still bounds the loop */ }
        say("The listing isn't visible yet — Facebook can take a moment. Rechecking…");
        await sleep(30000);
        try { window.location.reload(); } catch (e) { /* no-op */ }
        return;
      }
      await failUnverified(
        "Publish was clicked but the listing could not be found on your Selling page — NOT marked posted.",
        "publish_unverified");
    } catch (err) {
      console.error("[AutoLaunch] verify error:", err);
      await failUnverified("Unexpected error while verifying the post: " + (err && err.message ? err.message : "unknown"), "verify_error");
    }
  }

  // [ORPHAN-VERIFY-304-BEGIN]
  // Orphan recovery for update_price / delete (v2.1.104,
  // header note 57): until this build the pre-fail
  // Selling-page verification covered orphaned POSTS only —
  // an orphaned price update or delete failed blind
  // (job_orphaned) even when Facebook had already taken
  // the change. The worker now arms the same recovery for
  // those two actions, and the verdict here is a fresh
  // settled scan of the Selling page, run with the same
  // machinery the live flows verify with: for a price
  // update, the strike-aware FROM/TO census of the grid
  // verify (plan from priceUpdatePlan); for a delete, the
  // fresh-proof census (identity-grade strict card
  // only since v2.1.181 — a title-only card is a
  // twin, never presence; the .167 standard).
  // Verified -> the ordinary completion report, and the
  // worker's bookkeeping settles the row (the price stamp
  // advances ONLY on that report, exactly as for a post).
  // Anything else -> the orphan failure stands
  // (job_orphaned) with the scan's evidence in the step
  // notes. This function VERIFIES; it never re-drives the
  // edit or the delete.
  async function runOrphanVerify() {
    const isUpdate = jobAction === "update_price";
    try {
      // Routed here from any page the job's tab sits on; the
      // scan itself only ever runs on the Selling page.
      if (!/facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href)) {
        try { window.location.href = SELLING_PAGE_URL; } catch (e) { /* no-op */ }
        return;
      }
      // Scan start signal (v2.1.205, background header note
      // 111): the scan is genuinely beginning — the watchdog
      // runs the recovery verdict budget from this report,
      // not from when it armed the scan, so a slow-booting
      // background tab no longer burns the budget before the
      // first look. Fire-and-forget: a lost signal degrades
      // to the watchdog's boot window, never a wedged slot.
      try {
        chrome.runtime.sendMessage(
          { type: "AUTOLAUNCH_ORPHAN_SCAN_STARTED", queueId },
          () => { void chrome.runtime.lastError; });
      } catch (e) { /* the boot window covers a lost signal */ }
      sayJobStart(isUpdate
        ? "Confirming the interrupted price update"
        : "Confirming the interrupted removal");
      await sleep(3000); // let the selling page render

      const pageText = (document.body.innerText || "").toLowerCase();
      if (window.location.href.includes("/login") ||
          pageText.includes("checkpoint") ||
          pageText.includes("confirm your identity") ||
          pageText.includes("log in to facebook")) {
        recordStepNote("Verify", "orphan_recovery_scan_inconclusive",
          "facebook checkpoint during the orphan recovery scan",
          "facebook_checkpoint");
        await fail(
          "An earlier run was interrupted and Facebook is asking for login or an identity check — marked failed (job_orphaned).",
          "job_orphaned");
        return;
      }

      if (isUpdate) {
        const uplan = priceUpdatePlan(job);
        if (!uplan.ok) {
          recordStepNote("Verify", "orphan_recovery_scan_inconclusive",
            "price plan unusable: " + uplan.reason, uplan.reason);
          await fail(
            "An earlier price update was interrupted and its target price could not be read — marked failed (job_orphaned).",
            "job_orphaned");
          return;
        }
        // The strike-aware census, mirrored from the grid
        // verify (runUpdatePriceVerifyBody): a price DROP
        // keeps the old price on the card struck through
        // forever, so the FROM count only counts cards
        // whose old price appears in NON-struck text.
        const cardTextSansStrike = el => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let out = "";
          let n;
          while ((n = walker.nextNode())) {
            let struck = false;
            let p = n.parentElement;
            while (p) {
              try {
                const cs = window.getComputedStyle(p);
                if (cs && /line-through/.test(
                  (cs.textDecorationLine || "") + " " + (cs.textDecoration || ""))) {
                  struck = true;
                }
              } catch (e) { /* style read is best-effort */ }
              if (struck || p === el) break;
              p = p.parentElement;
            }
            if (!struck) out += (n.nodeValue || "") + " ";
          }
          return out;
        };
        const scan = () => ({
          atNew: listingCardsIn(null, t => listingTextMatches(t, uplan.toCar)).length,
          atOld: listingCardsIn(null, t => listingTextMatches(t, uplan.fromCar))
            .filter(c => listingTextMatches(cardTextSansStrike(c), uplan.fromCar)).length
        });
        // Search-assist first, exactly like the grid
        // verify; the settle is the fallback.
        await searchAssistRender(() => {
          const s0 = scan();
          return s0.atNew > 0 || s0.atOld > 0;
        });
        if (scanSearchPath === "none") await settleSellingList();
        if (!countSellingCards()) {
          await fail(
            "An earlier price update was interrupted and the Selling page never finished loading — marked failed.",
            settleNotFoundReason());
          return;
        }
        let s = scan();
        recordStepNote("Verify", "orphan_price_verify_scan",
          `new:${s.atNew} old:${s.atOld} cards:${countSellingCards()} search:${scanSearchPath}`,
          "");
        if (s.atOld > 0 && s.atNew <= 1) {
          // Facebook can lag the card paint after an edit;
          // one patient re-look, like the grid verify.
          await sleep(15000);
          await settleSellingList();
          s = scan();
          recordStepNote("Verify", "orphan_price_verify_rescan",
            `new:${s.atNew} old:${s.atOld}`, "");
        }
        if (s.atNew === 1 && s.atOld === 0) {
          recordStepNote("Verify", "orphan_price_update_verified",
            uplan.fromPrice + " -> " + uplan.toPrice);
          say("Price change confirmed on Facebook ✓", "#15803d");
          await report("AUTOLAUNCH_JOB_PRICE_UPDATED", {});
          return;
        }
        recordStepNote("Verify", "orphan_price_update_not_verified",
          `new:${s.atNew} old:${s.atOld}`, "");
        await fail(
          "An earlier price update was interrupted and the new price is not on the listing — marked failed (job_orphaned).",
          "job_orphaned");
        return;
      }

      // Delete: the fresh-proof census (runDeleteProof's
      // own): search-assist, settle, strict card with the
      // Design-B title fallback.
      await searchAssistRender(() =>
        findListingCards().length > 0 || findListingCardsByTitle().length > 0,
        { deleteChain: true });
      if (scanSearchPath === "none") await settleSellingList();
      const strict = findListingCards();
      const titleOnly = strict.length ? [] : findListingCardsByTitle();
      recordStepNote("Verify", "orphan_delete_verify_scan",
        `strict:${strict.length} title:${titleOnly.length} search:${scanSearchPath} card:${scanCardState}`,
        String(strict.length));
      // Verdict (v2.1.181): the .167 standard, held by
      // the same pure decider as the delayed delete
      // proof ([PURE-DELETE-367]) at its final-check
      // row — "still listed" may only be declared on
      // an identity-grade (strict title + exact price)
      // card. This branch used to count a title-only
      // card as presence — strict card, title fallback:
      // the PT10534 bug transplanted — a delete that
      // DID complete could never verify while a
      // same-title twin stayed listed, and the orphan
      // failure stood over a removal Facebook had
      // already taken. A title-only remainder here is
      // a twin: the removal is confirmed below, with
      // the twin named in the notes.
      const orphanVerdict381 = delayedProofVerdict367(
        strict.length, titleOnly.length, 2);
      if (orphanVerdict381 === "present") {
        // Still listed: the removal provably did not
        // complete. (No second attempt — recovery verifies;
        // it does not re-drive the action.)
        await fail(
          "An earlier removal was interrupted and the listing is still live on the Selling page — marked failed (job_orphaned).",
          "job_orphaned");
        return;
      }
      if (orphanVerdict381 === "twin") {
        recordStepNote("Verify", "orphan_delete_verify_twin",
          `identity scan clean; title-only twin remains (strict:0 title:${titleOnly.length}) — the removal itself is confirmed`,
          "0");
      }
      if (!sellingPageRendered()) {
        await fail(
          "An earlier removal was interrupted and the Selling page never finished loading, so the removal could not be confirmed — marked failed.",
          settleNotFoundReason());
        return;
      }
      await cdpDetach();
      say("Listing already gone on Facebook ✓", "#15803d");
      await report("AUTOLAUNCH_JOB_DELETED", {});
    } catch (err) {
      console.error("[AutoLaunch] orphan verify error:", err);
      await fail(
        "Unexpected error while verifying an interrupted run: " +
          (err && err.message ? err.message : "unknown"),
        "job_orphaned");
    }
  }
  // [ORPHAN-VERIFY-304-END]

  // [RECONCILE-YIELD-339-BEGIN] — sweep card-yield
  // instrumentation (v2.1.139, header note 89).
  // [PURE-RECONCILE-YIELD-339-BEGIN] — extracted and
  // unit-exercised by the test harness; keep free of
  // DOM/chrome references. The yield ruling for one
  // rendered card (v2.1.139, header note 89): why the
  // sweep's harvest could not take a listing ID from
  // it. The 337 collector counted every such card as
  // one undifferentiated "unidentified" — on the
  // 2026-11-16 visible-tab run the census grew to 25
  // while ids and anchors read 0 on every check, and
  // the tally could not say whether the cards were
  // never located, located without an item anchor, or
  // anchored with an unparseable href. The three
  // causes have three different fixes, so they are
  // counted apart from here on. (Clean alignment with
  // the delete/price scans was not possible: those
  // flows identify cards by TEXT matching and use the
  // item anchor only as a best-effort memory address —
  // the sweep has no target car to match text against,
  // so the anchor is its only road to an ID. What the
  // sweep can do is say, per card, exactly where that
  // road ended.)
  function reconcileCardYield339(f) {
    const o = f || {};
    if (o.idParsed) return "ok";
    if (!o.cardFound) {
      return "card_not_found:" + String(o.climbExit || "unknown");
    }
    if (!o.anchorFound) return "no_anchor";
    return "bad_href";
  }
  // [PURE-RECONCILE-YIELD-339-END]
  // The climb probe (note 89): reconcileCardFromButton337
  // reports only node-or-null, so when it returns null
  // this probe re-walks the same climb (same DOM, same
  // rules, synchronous — the same exit) purely to NAME
  // the exit: no_parent / too_big / two_buttons /
  // no_price. Diagnostic only; it locates nothing the
  // harvest uses.
  function reconcileCardClimbProbe339(btn) {
    let node = btn;
    for (let depth = 0; depth < 8 && node; depth++) {
      node = node.parentElement;
      if (!node) return "no_parent";
      const text = node.textContent || "";
      if (text.length > 1500) return "too_big";
      const inner = Array.from(node.querySelectorAll('[role="button"], button'))
        .filter(x => /^\s*mark as (sold|available)\b/i.test(x.textContent || ""));
      if (inner.length > 1) return "two_buttons";
      if (inner.length === 1 && /\$/.test(text)) return "found";
    }
    return "no_price";
  }
  // The run's yield tally, reset at the top of every
  // harvest pass (so it describes the final pass, the
  // same page state the unidentified count describes):
  // counts by reason, plus the face (title/price) of
  // the first few cards that yielded no ID — an
  // unidentified card the report can at least describe.
  let reconcileYieldState339 = null;
  function reconcileYieldReset339() {
    reconcileYieldState339 = { byReason: {}, faces: [] };
  }
  function reconcileYieldTally339(reason, face) {
    if (!reconcileYieldState339) reconcileYieldReset339();
    const t = reconcileYieldState339;
    t.byReason[reason] = (t.byReason[reason] || 0) + 1;
    if (face && t.faces.length < 3) {
      t.faces.push({
        title: face.title || "",
        price: face.price != null ? face.price : null
      });
    }
  }
  function reconcileYieldSummary339() {
    const t = reconcileYieldState339;
    if (!t) return null;
    const reasons = Object.keys(t.byReason).sort();
    const unidentified = reasons.reduce(
      (n, k) => n + (k === "ok" ? 0 : t.byReason[k]), 0);
    let summary = reasons.map(k => k + ":" + t.byReason[k]).join(" ");
    if (t.faces.length) {
      summary += " — unseen: " + t.faces.map(f =>
        (f.title ? "\"" + f.title.slice(0, 40) + "\"" : "(untitled)") +
        (f.price != null ? " $" + f.price : "")).join("; ");
    }
    return {
      unidentified, byReason: t.byReason, faces: t.faces,
      summary: summary.slice(0, 260)
    };
  }
  // [RECONCILE-YIELD-339-END]
  // [RECONCILE-336-BEGIN] — reconciliation sweep content
  // side (v2.1.136, header note 86). REPORT-ONLY: this
  // block scrolls the Selling page, opens listings in
  // this job tab, and reads text. It never clicks a
  // control, never submits a form, never edits anything —
  // its only writes are its own scan state in extension
  // storage and the single result message to the worker,
  // which owns every database write. Self-contained on
  // purpose: the sweep entry sits above the shared
  // helpers' initialization, so nothing here references a
  // const declared elsewhere in this file.
  //
  // Note 87 (v2.1.137) — the first desk run's fix round.
  // That run settled in seconds on a page whose list had
  // not rendered and filed 215 phantoms from zero cards:
  // the note-86 collector counted only item anchors and
  // let three unchanged counts declare a settle, so an
  // unrendered page read as an empty one. The collector
  // below is rebuilt on the listing flows' proven
  // discipline (this same file: the note 18/19b rendered
  // gate, the note 36 visibility sampling, the v2.1.75
  // bottom-chase): positive Selling chrome signals
  // before any zero is believed, the per-card "Mark as
  // sold" census as the settle signal, stepped scroll
  // rounds with a bottom dwell, cards enumerated from
  // that census with the item anchor harvested from
  // inside the card (harvest (a)'s shape), and a pure
  // settle reducer that can never settle on an unproven
  // zero. Every run also reports what the scan actually
  // saw — final URL, title, per-check ids/census/
  // anchors, the chrome signals that fired, tab
  // visibility, login suspicion — and the worker files
  // it in the run note, so a bad run diagnoses itself.
  function sleep336(ms) { return new Promise(r => setTimeout(r, ms)); }

  // [PURE-RECONCILE-EXTRACT-336-BEGIN] — extracted and
  // unit-exercised by the test harness; keep free of
  // DOM/chrome references. The identity a listing's own
  // description text carries: the first VIN-shaped token
  // and the first "Stock #:" value — the same shapes the
  // §4E identity gate (listingIdentityInText) trusts,
  // read from the description block the sweep scopes to.
  function reconcileIdentityFromText336(text) {
    const t = String(text == null ? "" : text).toUpperCase();
    const vinMatch = t.match(/\b[A-HJ-NPR-Z0-9]{17}\b/);
    let stock = null;
    const sm = /STOCK\s*#?\s*:?\s*([A-Z0-9][A-Z0-9\-]{1,})/.exec(t);
    if (sm) stock = sm[1];
    return { vin: vinMatch ? vinMatch[0] : null, stock };
  }
  // [PURE-RECONCILE-EXTRACT-336-END]

  function reconcileMoney336(text) {
    const m = String(text || "").match(/\$\s*([0-9][0-9,]*)/);
    if (!m) return null;
    const n = Number(m[1].replace(/,/g, ""));
    return isFinite(n) && n > 0 ? n : null;
  }

  function reconcileListingId336(href) {
    const m = String(href || "").match(/\/marketplace\/item\/(\d+)/);
    return m ? m[1] : null;
  }

  // The description's own text: from the "Seller's
  // description" heading onward (the block AutoLaunch's
  // VIN / Stock lines live in), or the page's head when
  // the heading never renders.
  function reconcileScopeText336(fullText) {
    const t = String(fullText || "");
    const idx = t.search(/seller'?s description/i);
    if (idx >= 0) return t.slice(idx, idx + 15000);
    return t.slice(0, 30000);
  }

  // A Selling-page card's face: climb from the item
  // anchor to the first ancestor whose text carries a
  // price and still reads like a card — its first line
  // is the title, its first $ figure the shown price.
  function reconcileCardMeta336(anchor) {
    let node = anchor;
    for (let depth = 0; depth < 7 && node; depth++) {
      const text = (node.textContent || "").trim();
      if (text && text.length <= 800 && /\$/.test(text)) {
        const lines = text.split(/\n+/).map(s => s.trim()).filter(Boolean);
        return {
          title: lines.length ? lines[0].slice(0, 120) : "",
          price: reconcileMoney336(text)
        };
      }
      node = node.parentElement;
    }
    return { title: "", price: null };
  }

  // [PURE-RECONCILE-SETTLE-337-BEGIN] — extracted and
  // unit-exercised by the test harness; keep free of
  // DOM/chrome references. The settle reducer (v2.1.137,
  // note 87): one step per scan check, fed the check's
  // {rendered, emptyProven, login, ids, census}. A check
  // settles the scan only when the page has PROVEN
  // itself rendered (chrome signals) and the growth key
  // (ids|census) then holds across 3 consecutive
  // unchanged checks. A zero key settles ONLY on a
  // proven-empty page (the empty-state signals) — an
  // unproven zero never settles, however long it sits
  // there; the caller's bound ends the scan incomplete
  // instead. A login-shaped page is terminal at once.
  function reconcileSettleStep337(state, sample) {
    const prev = state || {};
    const smp = sample || {};
    const s = {
      checks: (Number(prev.checks) || 0) + 1,
      stable: 0,
      lastKey: prev.lastKey != null ? prev.lastKey : null,
      settled: false,
      reason: "",
      terminal: false
    };
    if (smp.login) { s.reason = "login"; s.terminal = true; return s; }
    if (!smp.rendered) { s.reason = "unrendered"; return s; }
    const ids = Number(smp.ids) || 0;
    const census = Number(smp.census) || 0;
    const key = ids + "|" + census;
    if (key === s.lastKey) s.stable = (Number(prev.stable) || 0) + 1;
    else { s.stable = 0; s.lastKey = key; }
    const zero = ids === 0 && census === 0;
    if (zero && !smp.emptyProven) { s.reason = "zero-unproven"; return s; }
    if (s.stable >= 3) {
      s.settled = true;
      s.reason = zero ? "empty-proven" : "stable";
      return s;
    }
    s.reason = zero ? "empty-stabilizing" : "stabilizing";
    return s;
  }
  // [PURE-RECONCILE-SETTLE-337-END]

  // The listing flows' visibility test (isVisibleEl),
  // mirrored for this block's self-containment.
  function reconcileVisible337(el) {
    if (!el) return false;
    if (el.offsetParent !== null) return true;
    if (typeof el.getClientRects === "function" && el.getClientRects().length) return true;
    return false;
  }

  // The proven card census (countSellingCards, mirrored):
  // one "Mark as sold / available" button per rendered
  // listing card — the count the listing flows settle by.
  function reconcileCardButtons337() {
    return Array.from(document.querySelectorAll('[role="button"], button'))
      .filter(b => reconcileVisible337(b) &&
        /^\s*mark as (sold|available)\b/i.test(b.textContent || ""));
  }

  // One scan check's raw observation (note 87): where
  // the tab is, what the page calls itself, whether it
  // looks like a login/checkpoint wall, the Selling
  // chrome signals (sellingChromeSignals' set, mirrored)
  // that prove the page rendered, the empty-state
  // signals that prove an empty page, the card census,
  // the raw item-anchor count, and tab visibility.
  function reconcileScanSample337() {
    const url = window.location.href;
    const text = ((document.body && document.body.innerText) || "")
      .toLowerCase().replace(/[’‘]/g, "'");
    const inputs = Array.from(document.querySelectorAll("input"));
    const signals = {
      yourListings: text.includes("your listings"),
      sellerDashboard: text.includes("seller dashboard"),
      yourPayouts: text.includes("your payouts"),
      createNewListing: text.includes("create new listing"),
      listingsSearch: inputs.some(i =>
        String((typeof i.getAttribute === "function" && i.getAttribute("placeholder")) || "")
          .toLowerCase().includes("listings")),
      emptyStartSelling: text.includes("when you start selling"),
      emptyWillAppear: text.includes("your listings will appear here"),
      emptyDontHave: text.includes("you don't have any listings"),
      emptyNoListingsYet: text.includes("no listings yet")
    };
    const rendered = Object.keys(signals).some(k => signals[k]);
    const emptyProven = signals.emptyStartSelling || signals.emptyWillAppear ||
      signals.emptyDontHave || signals.emptyNoListingsYet;
    const login = /\/login/.test(url) ||
      text.includes("log in to facebook") ||
      text.includes("checkpoint") ||
      text.includes("confirm your identity");
    let vis = null;
    try { vis = document.visibilityState || null; } catch (e) {}
    return {
      url, title: document.title || "", login, signals, rendered,
      emptyProven,
      census: reconcileCardButtons337().length,
      anchors: document.querySelectorAll('a[href*="/marketplace/item/"]').length,
      vis
    };
  }

  // The card a census button belongs to: the first
  // ancestor (the listing flows' 1500-char card cap)
  // whose subtree holds exactly that one census button
  // and a price — climbing past the card reaches a
  // wrapper holding a second card's button, which ends
  // the climb unproven rather than misfiling a wrapper.
  function reconcileCardFromButton337(btn) {
    let node = btn;
    for (let depth = 0; depth < 8 && node; depth++) {
      node = node.parentElement;
      if (!node) return null;
      const text = node.textContent || "";
      if (text.length > 1500) return null;
      const inner = Array.from(node.querySelectorAll('[role="button"], button'))
        .filter(x => /^\s*mark as (sold|available)\b/i.test(x.textContent || ""));
      if (inner.length > 1) return null;
      if (inner.length === 1 && /\$/.test(text)) return node;
    }
    return null;
  }

  // Harvest every card the page currently renders into
  // `seen` (listingId -> card). Two passes, both proven
  // shapes: the raw item anchors (note 86's pass, kept),
  // then the census pass — each card located by its own
  // "Mark as sold" button, its listing ID harvested
  // from the item anchor INSIDE the card (harvest (a)).
  // A rendered card that yields no ID either way is
  // counted unidentified: it is a listing the sweep can
  // see but cannot open, so it rides the report as an
  // unread orphan and the run stays incomplete.
  function reconcileHarvestCards337(seen) {
    // [RECONCILE-YIELD-339-HARVEST-0-BEGIN]
    reconcileYieldReset339();
    // [RECONCILE-YIELD-339-HARVEST-0-END]
    document.querySelectorAll('a[href*="/marketplace/item/"]').forEach(a => {
      const id = reconcileListingId336(
        (typeof a.getAttribute === "function" && a.getAttribute("href")) || a.href || "");
      if (id && !seen.has(id)) {
        const meta = reconcileCardMeta336(a);
        seen.set(id, { listingId: id, title: meta.title, price: meta.price });
      }
    });
    let unidentified = 0;
    for (const b of reconcileCardButtons337()) {
      const cardEl = reconcileCardFromButton337(b);
      // [RECONCILE-YIELD-339-HARVEST-1-BEGIN]
      if (!cardEl) {
        reconcileYieldTally339(reconcileCardYield339({
          cardFound: false,
          climbExit: reconcileCardClimbProbe339(b)
        }), null);
      }
      // [RECONCILE-YIELD-339-HARVEST-1-END]
      if (!cardEl) { unidentified++; continue; }
      const a = cardEl.querySelector('a[href*="/marketplace/item/"]');
      const id = a ? reconcileListingId336(
        (typeof a.getAttribute === "function" && a.getAttribute("href")) || a.href || "") : null;
      // [RECONCILE-YIELD-339-HARVEST-2-BEGIN]
      if (!id) {
        const faceText339 = (cardEl.textContent || "").trim();
        const faceLines339 = faceText339.split(/\n+/).map(s => s.trim()).filter(Boolean);
        reconcileYieldTally339(reconcileCardYield339({
          cardFound: true, anchorFound: !!a, idParsed: false
        }), { title: faceLines339.length ? faceLines339[0].slice(0, 120) : "",
              price: reconcileMoney336(faceText339) });
      } else {
        reconcileYieldTally339("ok", null);
      }
      // [RECONCILE-YIELD-339-HARVEST-2-END]
      if (!id) { unidentified++; continue; }
      if (!seen.has(id)) {
        const text = (cardEl.textContent || "").trim();
        const lines = text.split(/\n+/).map(s => s.trim()).filter(Boolean);
        seen.set(id, {
          listingId: id,
          title: lines.length ? lines[0].slice(0, 120) : "",
          price: reconcileMoney336(text)
        });
      }
    }
    return { unidentified };
  }

  // Scroll-settle (note 87, replacing note 86's): the
  // listing flows' settle shape — stepped scrolls
  // through the page height with a dwell at the true
  // bottom each round, the census harvested as it
  // renders, stability ruled by the pure reducer above.
  // Bounded at 110 checks (~3 minutes); a scan that
  // never settles files its phantoms as unconfirmed, by
  // the run note the worker writes. The returned diag is
  // the scan's own flight recorder (note 87).
  async function reconcileCollectCards337() {
    const seen = new Map();
    const trace = [];
    let settle = null;
    let unidentified = 0;
    let lastSample = null;
    let sawHidden = false;
    for (let i = 0; i < 110; i++) {
      const sample = reconcileScanSample337();
      lastSample = sample;
      if (sample.vis === "hidden") sawHidden = true;
      if (sample.login) {
        trace.push(seen.size + "/" + sample.census + "/" + sample.anchors);
        settle = reconcileSettleStep337(settle, sample);
        break;
      }
      unidentified = reconcileHarvestCards337(seen).unidentified;
      trace.push(seen.size + "/" + sample.census + "/" + sample.anchors);
      settle = reconcileSettleStep337(settle, {
        rendered: sample.rendered, emptyProven: sample.emptyProven,
        login: false, ids: seen.size, census: sample.census
      });
      if (settle.settled) break;
      try {
        const H = Math.max(
          document.body ? document.body.scrollHeight : 0,
          document.documentElement ? document.documentElement.scrollHeight : 0);
        const steps = Math.max(2, Math.min(10, Math.ceil(H / 1100) + 1));
        window.scrollTo(0, Math.floor((H * (i % steps)) / Math.max(1, steps - 1)));
      } catch (e) {}
      await sleep336(450);
      try {
        window.scrollTo(0, document.body ? document.body.scrollHeight : 0);
      } catch (e) {}
      await sleep336(1000);
    }
    unidentified = reconcileHarvestCards337(seen).unidentified;
    const s = lastSample || {};
    return {
      cards: Array.from(seen.values()),
      settled: !!(settle && settle.settled),
      unidentified,
      emptyProven: s.emptyProven === true,
      diag: {
        url: s.url || "",
        title: s.title || "",
        login: s.login === true,
        rendered: s.rendered === true,
        signals: s.signals || {},
        vis: s.vis || null,
        sawHidden,
        checks: settle ? settle.checks : 0,
        settleReason: settle ? settle.reason : "no-checks",
        trace: trace.slice(-14)
      }
    };
  }

  // One listing page's read: poll until the description
  // yields an identity, or its scoped text stops growing
  // with the section rendered (a foreign listing — read,
  // simply not one of ours), or the 15s budget ends
  // unread. readOk separates "read, no identity" from
  // "never read" — the decider trusts only the former.
  async function reconcileReadListing336() {
    const deadline = Date.now() + 15000;
    let lastLen = -1;
    while (Date.now() < deadline) {
      const bodyText = (document.body && document.body.innerText) || "";
      const scoped = reconcileScopeText336(bodyText);
      const id = reconcileIdentityFromText336(scoped);
      if (id.vin || id.stock) return { vin: id.vin, stock: id.stock, readOk: true };
      if (/seller'?s description/i.test(bodyText) &&
          scoped.length === lastLen && scoped.length > 80) {
        return { vin: null, stock: null, readOk: true };
      }
      lastLen = scoped.length;
      await sleep336(600);
    }
    return { vin: null, stock: null, readOk: false };
  }

  // [PURE-VERIFY-OUTCOME-342-BEGIN]
  // The verify outcome (v2.1.142, header note 92): a
  // pure ruling on the verify runner's reads. A
  // VIN-confirmed listing IS the car's listing
  // (identity_ok); its video and price ride along. A
  // settled Selling page whose title candidates all
  // VIN-missed (or never appeared) is an honest
  // absence — the collector's settle is the patient
  // standard, so one pass suffices. Anything less
  // (unsettled page, unread listing) composes NO
  // verdict: the runner reports an error instead, and
  // the repair stays unverified rather than guessed.
  function decideVerifyOutcome342(obs) {
    const o = obs || {};
    if (o.found === true) {
      return {
        identity_ok: true,
        listing_present: true,
        video_present: o.videoVerdict === "video",
        live_price: (typeof o.livePrice === "number" && isFinite(o.livePrice)) ? o.livePrice : null
      };
    }
    if (o.settledAbsence === true) {
      return {
        identity_ok: false,
        listing_present: false,
        video_present: false,
        live_price: null
      };
    }
    return null;
  }
  // [PURE-VERIFY-OUTCOME-342-END]

  // [VERIFY-COLLECT-343-BEGIN]
  // Luna's own Selling-page collector (v2.1.144):
  // the verify runner cannot use the sweep's 337
  // collector — its harvest path assigns a state
  // variable declared far below the verify hook, and
  // that declaration never evaluates on the verify
  // path, so every call died on a TDZ ReferenceError
  // (proven live 2026-11-17 on helper 2.1.143:
  // "Cannot access 'reconcileYieldState339' before
  // initialization"). This collector is
  // self-contained: it samples the page with the
  // pure 337 scan sample, harvests listing IDs
  // straight from the item anchors, reads each
  // card's price with the pure 336 money parser,
  // and settles with the pure 337 settle step — the
  // same patient standard, none of the shared
  // mutable state. Read-only, like everything in
  // the verify path.
  async function verifyCollectCards343() {
    const seen = new Map();
    let settle = null;
    let lastSample = null;
    for (let i = 0; i < 80; i++) {
      const sample = reconcileScanSample337();
      lastSample = sample;
      if (sample.login) {
        settle = reconcileSettleStep337(settle, sample);
        break;
      }
      const anchors = document.querySelectorAll('a[href*="/marketplace/item/"]');
      for (const a of Array.from(anchors)) {
        const id = reconcileListingId336(a && a.href);
        if (!id || seen.has(id)) continue;
        let node = a;
        let text = "";
        for (let depth = 0; depth < 8 && node; depth++) {
          node = node.parentElement;
          if (!node) break;
          const t = node.textContent || "";
          if (t.length > 1500) break;
          if (/\$/.test(t)) { text = t; break; }
        }
        if (!text) continue;
        seen.set(id, {
          listingId: id,
          title: text.replace(/\s+/g, " ").trim().slice(0, 300),
          price: reconcileMoney336(text)
        });
      }
      settle = reconcileSettleStep337(settle, {
        rendered: sample.rendered, emptyProven: sample.emptyProven,
        login: false, ids: seen.size, census: sample.census
      });
      if (settle.settled) break;
      try {
        const H = Math.max(
          document.body ? document.body.scrollHeight : 0,
          document.documentElement ? document.documentElement.scrollHeight : 0);
        const steps = Math.max(2, Math.min(10, Math.ceil(H / 1100) + 1));
        window.scrollTo(0, Math.floor((H * (i % steps)) / Math.max(1, steps - 1)));
      } catch (e) {}
      await sleep336(450);
      try {
        window.scrollTo(0, document.body ? document.body.scrollHeight : 0);
      } catch (e) {}
      await sleep336(1000);
    }
    const s = lastSample || {};
    return {
      cards: Array.from(seen.values()),
      settled: !!(settle && settle.settled),
      unidentified: 0,
      emptyProven: s.emptyProven === true,
      diag: { login: s.login === true }
    };
  }
  // [VERIFY-COLLECT-343-END]

  // [VERIFY-ADDR-345-BEGIN]
  // The direct read's live price (v2.1.145, note
  // 93): an address-first candidate carries no
  // Selling-page card, so its price must come from
  // the listing page itself. The price renders in
  // the page's head — title, price, location — well
  // before the "Seller's description" scope the
  // identity reader uses (that scope starts past
  // the price), so the first money amount in the
  // first 2500 chars of body text is the listing's
  // own price, read with the pure 336 money parser.
  // Similar-listing prices live far below the fold
  // of the description and never reach the head.
  function verifyPagePrice345(pageText) {
    return reconcileMoney336(String(pageText || "").slice(0, 2500));
  }
  // [VERIFY-ADDR-345-END]
  // The verify runner (v2.1.142, note 92): Luna
  // Repairs' read-only ground-truth read. State rides
  // extension storage (verify_listing_state) across
  // the tab's navigations: Selling page (collect the
  // census, pick title-matching candidates) -> each
  // candidate listing in turn (VIN-confirm it, read
  // its video) -> one result message. It never clicks
  // a control, never edits, never deletes; the worst
  // it can do is report no verdict. A 6-minute
  // deadline bounds the whole run.
  async function runVerifyListing342(job) {
    const VKEY = "verify_listing_state";
    const SELLING_URL = "https://www.facebook.com/marketplace/you/selling";
    const DEADLINE_MS = 6 * 60 * 1000;
    const sendResult = payload => new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(Object.assign(
          { type: "AUTOLAUNCH_VERIFY_RESULT", queueId: job.queueId },
          payload || {}), () => { void chrome.runtime.lastError; resolve(); });
      } catch (e) { resolve(); }
    });
    const finishWith = async payload => {
      try { await chrome.storage.local.remove([VKEY]); } catch (e) {}
      await sendResult(payload);
    };
    // [VERIFY-ADDR-345-BEGIN]
    // Address-first fallback (v2.1.145): the stored
    // address proved stale — the page at that ID is
    // a different car, carries no identity, never
    // renders, or bounces away. Clear the read-phase
    // state and let the find phase's scan rule,
    // exactly as .144: only a scan miss may conclude
    // the listing is absent.
    const addrFallback345 = async st => {
      st.phase = "find";
      st.candidates = [];
      st.idx = 0;
      await chrome.storage.local.set({ [VKEY]: st });
      window.location.href = SELLING_URL;
    };
    // [VERIFY-ADDR-345-END]
    try {
      const got = await chrome.storage.local.get([VKEY]);
      let state = (got[VKEY] && got[VKEY].queueId === job.queueId) ? got[VKEY] : null;
      if (!state) {
        state = { queueId: job.queueId, phase: "find", idx: 0,
          candidates: [], startedAt: Date.now(), bounces: 0 };
        // [VERIFY-ADDR-345-BEGIN]
        // Address-first seed (v2.1.145): the launch
        // remembered a listing ID for this VIN and
        // opened the tab on it, so the run starts in
        // the read phase aimed at that one candidate
        // (marked direct, no card price — its price
        // is read off the page). Any direct failure
        // falls back to the find phase (addrFallback345).
        if (job.listingId) {
          state.phase = "read";
          state.candidates = [{ listingId: String(job.listingId),
            price: null, direct: true }];
        }
        // [VERIFY-ADDR-345-END]
        await chrome.storage.local.set({ [VKEY]: state });
      }
      if (Date.now() - state.startedAt > DEADLINE_MS) {
        await finishWith({ ok: false, error: "deadline" });
        return;
      }
      const href = window.location.href;
      const onSelling = /\/marketplace\/you\/selling/.test(href);
      const itemIdHere = reconcileListingId336(href);

      if (state.phase === "read" && itemIdHere) {
        const cand = state.candidates[state.idx];
        // [VERIFY-ADDR-345-BEGIN]
        // Landed on a different listing than the
        // stored address promised (a redirect): the
        // address did not deliver its page — fall
        // back to the scan rather than rule on a
        // stranger's listing.
        if (cand && cand.direct &&
            String(cand.listingId) !== String(itemIdHere)) {
          await addrFallback345(state);
          return;
        }
        // [VERIFY-ADDR-345-END]
        if (!cand || String(cand.listingId) !== String(itemIdHere)) {
          if (state.bounces >= 1) {
            await finishWith({ ok: false, error: "unexpected_listing" });
            return;
          }
          state.bounces += 1;
          await chrome.storage.local.set({ [VKEY]: state });
          window.location.href = SELLING_URL;
          return;
        }
        const pageText = (document.body && document.body.innerText) || "";
        if (/\/login|checkpoint/.test(href) ||
            /confirm your identity|log in to facebook/i.test(pageText)) {
          await finishWith({ ok: false, error: "checkpoint" });
          return;
        }
        const idRead = await reconcileReadListing336();
        if (!idRead.readOk) {
          // [VERIFY-ADDR-345-BEGIN]
          // The address page never rendered a readable
          // listing (a deleted listing's shell does
          // this): not a ruling — fall back to the scan.
          if (cand.direct) { await addrFallback345(state); return; }
          // [VERIFY-ADDR-345-END]
          await finishWith({ ok: false, error: "listing_unread" });
          return;
        }
        const vinHit = !!(idRead.vin && job.vin &&
          String(idRead.vin).toUpperCase() === String(job.vin).toUpperCase());
        if (vinHit) {
          let ev = listingVideoEvidence();
          const vDeadline = Date.now() + 30000;
          while (decideListingVideoEvidence(ev) !== "video" &&
                 Date.now() < vDeadline) {
            await sleep336(1500);
            ev = listingVideoEvidence();
          }
          const verdict = decideVerifyOutcome342({
            found: true,
            videoVerdict: decideListingVideoEvidence(ev),
            livePrice: cand.price != null ? cand.price
              : verifyPagePrice345(pageText)
          });
          await finishWith({ ok: true, verdict });
          return;
        }
        // [VERIFY-ADDR-345-BEGIN]
        // The direct read ruled: this address is a
        // different car (or carries no identity) —
        // the address is stale, not the listing
        // absent. Fall back to the scan.
        if (cand.direct) { await addrFallback345(state); return; }
        // [VERIFY-ADDR-345-END]
        // Read fine, wrong car (a twin): move on.
        state.idx += 1;
        state.phase = state.idx < state.candidates.length ? "read" : "exhausted";
        await chrome.storage.local.set({ [VKEY]: state });
        if (state.phase === "read") {
          window.location.href = "https://www.facebook.com/marketplace/item/" +
            state.candidates[state.idx].listingId;
        } else {
          window.location.href = SELLING_URL;
        }
        return;
      }

      if (onSelling) {
        if (state.phase === "exhausted") {
          const verdict = decideVerifyOutcome342({ settledAbsence: true });
          await finishWith({ ok: true, verdict });
          return;
        }
        if (state.phase === "read") {
          // Bounced back mid-read (a redirect): re-aim
          // at the current candidate once, then stop.
          const cand = state.candidates[state.idx];
          if (cand && state.bounces < 1) {
            state.bounces += 1;
            await chrome.storage.local.set({ [VKEY]: state });
            window.location.href = "https://www.facebook.com/marketplace/item/" + cand.listingId;
            return;
          }
          // [VERIFY-ADDR-345-BEGIN]
          // The stored address keeps bouncing back to
          // Selling (a deleted listing's URL does
          // this): fall back to the scan instead of
          // ending the run unruled.
          if (cand && cand.direct) { await addrFallback345(state); return; }
          // [VERIFY-ADDR-345-END]
          await finishWith({ ok: false, error: "bounced" });
          return;
        }
        // phase "find": collect + pick candidates.
        const scan = await verifyCollectCards343();
        if (scan.diag && scan.diag.login) {
          await finishWith({ ok: false, error: "checkpoint" });
          return;
        }
        // [LOCATOR-354-VERIFY-ORDER-BEGIN] — the
        // fallback locator's price key reaches verify
        // as an ORDER (v2.1.154, header note 94):
        // stamp-price candidates are read first, but
        // every title candidate is still read before
        // any absence may be concluded — a listing live
        // at a moved price is present, and only a VIN
        // read may rule it out (verify's rule since
        // v2.1.142, and Luna Repairs acts on these
        // verdicts).
        const cands = locatorOrderVerify354(
          (scan.cards || []).filter(c => listingTitleMatches(c.title, job)),
          job.price);
        // [LOCATOR-354-VERIFY-ORDER-END]
        if (!cands.length) {
          if (scan.settled || scan.emptyProven) {
            const verdict = decideVerifyOutcome342({ settledAbsence: true });
            await finishWith({ ok: true, verdict });
          } else {
            await finishWith({ ok: false, error: "selling_not_settled" });
          }
          return;
        }
        state.candidates = cands.map(c => ({ listingId: c.listingId, price: c.price }));
        state.idx = 0;
        state.phase = "read";
        await chrome.storage.local.set({ [VKEY]: state });
        window.location.href = "https://www.facebook.com/marketplace/item/" + cands[0].listingId;
        return;
      }

      // Neither Selling nor an item page: aim at Selling.
      if (state.bounces >= 1) {
        await finishWith({ ok: false, error: "unexpected_page" });
        return;
      }
      state.bounces += 1;
      await chrome.storage.local.set({ [VKEY]: state });
      window.location.href = SELLING_URL;
    } catch (e) {
      await finishWith({ ok: false, error: "runner_exception:" +
        String((e && e.message) || e || "unknown").replace(/\s+/g, " ").slice(0, 80) });
    }
  }

  // The sweep itself. State rides extension storage
  // (reconcile_scan_state) across the tab's navigations:
  // Selling page (collect cards) -> each listing page in
  // turn (read it) -> one result message. A listing that
  // bounces the tab twice without ever being read is
  // filed unread rather than chased forever, and a
  // 12-minute overall deadline ends the sweep with
  // whatever it holds — partial, and marked incomplete.
  async function runReconcileSweep336(job) {
    const SWEEP_KEY = "reconcile_scan_state";
    const SELLING_URL = "https://www.facebook.com/marketplace/you/selling";
    const DEADLINE_MS = 12 * 60 * 1000;
    const sendResult = payload => new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(Object.assign(
          { type: "AUTOLAUNCH_RECONCILE_RESULT", queueId: job.queueId, runId: job.reconcileRunId || null },
          payload || {}), () => { void chrome.runtime.lastError; resolve(); });
      } catch (e) { resolve(); }
    });
    const finishWith = async (state, complete) => {
      try { await chrome.storage.local.remove([SWEEP_KEY]); } catch (e) {}
      // Cards the census saw but no item anchor could
      // identify (note 87) ride as unread orphans: real
      // listings, unproven identity — never silently
      // dropped from the count, never matched.
      const scanned = state.results.slice();
      for (let u = 0; u < (state.unidentified || 0); u++) {
        scanned.push({ listingId: null, title: "", price: null,
          vin: null, stock: null, readOk: false });
      }
      // [RECONCILE-YIELD-339-FACES-BEGIN]
      try {
        const faces339 = (state.diag && state.diag.yield339 &&
          Array.isArray(state.diag.yield339.faces))
          ? state.diag.yield339.faces : [];
        let fi339 = 0;
        for (const entry339 of scanned) {
          if (fi339 >= faces339.length) break;
          if (entry339 && entry339.listingId === null) {
            entry339.title = faces339[fi339].title || "";
            entry339.price = faces339[fi339].price != null
              ? faces339[fi339].price : null;
            fi339++;
          }
        }
      } catch (e) { /* faces are report garnish, never a gate */ }
      // [RECONCILE-YIELD-339-FACES-END]
      await sendResult({
        ok: true,
        scanComplete: complete === true,
        settled: state.settled === true,
        cardsSeen: state.cards.length + (state.unidentified || 0),
        scanned,
        scanDiag: state.diag || null
      });
    };
    try {
      const got = await chrome.storage.local.get([SWEEP_KEY]);
      let state = got[SWEEP_KEY];
      if (!state || state.queueId !== job.queueId) state = null;
      const onSelling = /facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(window.location.href);
      const onItem = /facebook\.com\/marketplace\/item\//.test(window.location.href);
      if (!state) {
        if (!onSelling) { window.location.href = SELLING_URL; return; }
        const banner336 = document.createElement("div");
        banner336.id = "autolaunch-status-banner";
        banner336.style.cssText =
          "position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#1d4ed8;" +
          "color:#fff;font:600 14px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;" +
          "padding:10px 16px;text-align:center;box-shadow:0 2px 12px rgba(0,0,0,.3)";
        banner336.textContent =
          "AutoLaunch: Checking your listings against the app — read-only, nothing will be changed…";
        document.documentElement.appendChild(banner336);
        const collected = await reconcileCollectCards337();
        // [RECONCILE-YIELD-339-DIAG-BEGIN]
        if (collected.diag) {
          collected.diag.yield339 = reconcileYieldSummary339();
        }
        // [RECONCILE-YIELD-339-DIAG-END]
        state = {
          queueId: job.queueId,
          runId: job.reconcileRunId || null,
          cards: collected.cards,
          settled: collected.settled,
          unidentified: collected.unidentified || 0,
          emptyProven: collected.emptyProven === true,
          diag: collected.diag || null,
          results: [],
          attempted: {},
          startedAt: Date.now()
        };
        await chrome.storage.local.set({ [SWEEP_KEY]: state });
      }
      if (Date.now() - (state.startedAt || 0) > DEADLINE_MS) {
        await finishWith(state, false);
        return;
      }
      const hasResult = id => state.results.some(r => r.listingId === id);
      if (onItem) {
        const listingId = reconcileListingId336(window.location.href);
        const card = state.cards.find(c => c.listingId === listingId);
        if (card && !hasResult(listingId)) {
          await sleep336(900 + Math.random() * 1200);
          const read = await reconcileReadListing336();
          state.results.push({
            listingId, title: card.title, price: card.price,
            vin: read.vin, stock: read.stock, readOk: read.readOk
          });
          await chrome.storage.local.set({ [SWEEP_KEY]: state });
        }
      }
      // A card the tab was sent to twice and never read
      // (its listing bounced the tab away) is filed
      // unread — the sweep moves on instead of looping.
      let settledAttempts = false;
      for (const c of state.cards) {
        if (!hasResult(c.listingId) && (state.attempted[c.listingId] || 0) >= 2) {
          state.results.push({
            listingId: c.listingId, title: c.title, price: c.price,
            vin: null, stock: null, readOk: false
          });
          settledAttempts = true;
        }
      }
      if (settledAttempts) await chrome.storage.local.set({ [SWEEP_KEY]: state });
      const next = state.cards.find(c =>
        !hasResult(c.listingId) && (state.attempted[c.listingId] || 0) < 2);
      if (next) {
        state.attempted[next.listingId] = (state.attempted[next.listingId] || 0) + 1;
        await chrome.storage.local.set({ [SWEEP_KEY]: state });
        await sleep336(800 + Math.random() * 900);
        window.location.href =
          "https://www.facebook.com/marketplace/item/" + next.listingId;
        return;
      }
      // Completeness (note 87): settled, every card
      // read, no unidentified cards — and never vacuous:
      // an empty scan is complete only on a page that
      // proved itself empty. The worker's zero-card
      // guard independently refuses a zero-card complete
      // whenever the app believes cars are posted.
      const complete = state.settled === true &&
        state.results.length === state.cards.length &&
        state.results.every(r => r.readOk) &&
        (state.unidentified || 0) === 0 &&
        (state.cards.length > 0 || state.emptyProven === true);
      await finishWith(state, complete);
    } catch (e) {
      try { await chrome.storage.local.remove([SWEEP_KEY]); } catch (_) {}
      await sendResult({
        ok: false,
        error: "reconcile_content_error: " +
          String((e && e.message) || e || "unknown").slice(0, 200)
      });
    }
  }
  // [RECONCILE-336-END]

  // [SWEEP-390-BEGIN] — Marketplace reconciliation sweep
  // (v2.1.190, header note 99): the scheduled, settings-
  // gated sibling of the 336 sweep. The worker owns the
  // schedule, the believed set, the ruling and every
  // database write; this runner only walks the page —
  // collects the Selling list, reads the listings whose
  // identity the cards cannot prove, confirms absences
  // through the page's own search — and reports what it
  // saw. READ-ONLY like the 336 sweep: it never clicks a
  // listing control, never edits, never deletes; the one
  // field it types in is the listings search box, the
  // same surface the delete flow's search assist uses.
  // Self-contained on purpose (the 343 lesson): the
  // sweep hook routes before the shared helpers'
  // initialization completes, so nothing here touches a
  // let/const declared elsewhere in this file — only
  // function declarations, its own locals, and the
  // 336/337 block's pure readers.
  function sweepNorm390(text) {
    return String(text || "").toLowerCase().replace(/\s+/g, " ").trim();
  }
  // [PACE-391] human pacing (v2.1.191, header note
  // 100): the .190 walk strung its scrolls and
  // targeted searches together at machine tempo, and
  // Facebook answered with a "You're Temporarily
  // Blocked — going too fast" notice on 2026-12-05.
  // Every pause in this runner is now randomized
  // inside its band, so the rhythm is not a
  // metronome either.
  function sweepPaceMs391(minMs, maxMs) {
    const lo = Math.max(0, Number(minMs) || 0);
    const hi = Math.max(lo, Number(maxMs) || lo);
    return lo + Math.floor(Math.random() * (hi - lo + 1));
  }
  async function sweepPaceSleep391(minMs, maxMs) {
    await sleep336(sweepPaceMs391(minMs, maxMs));
  }
  // [WINDOW-391] the off-peak window (v2.1.191,
  // header note 100): a pass may only START between
  // 22:00 and 05:00 local. The worker gates starts;
  // this runner-side copy gates continuations — a
  // pass the window closes on finishes the check in
  // flight, starts no new targeted search, and
  // yields as windowPaused391 so the worker resumes
  // it at the next window.
  function sweepWindowOpen391() {
    const h = new Date().getHours();
    return h >= 22 || h < 5;
  }
  async function sweepYieldWindow391(state, saveState, sendResult) {
    state.windowPaused391 = true;
    state.pausedAt391 = Date.now();
    await saveState(state);
    await sendResult({ ok: false, yielded: true, reason: "window_closed" });
  }
  function sweepFirstLine390(text) {
    const lines = String(text || "").split(/\n+/).map(s => s.trim()).filter(Boolean);
    return lines.length ? lines[0].slice(0, 160) : null;
  }
  function sweepIsShell390(text) {
    // A card whose own text carries a hold/duplicate
    // signal is a needs-attention shell, never a priced
    // listing. The signal list is local to this runner
    // (the shared SHELL_TEXT_SIGNALS const is off-limits
    // from an early hook — TDZ).
    if (!text) return false;
    const t = sweepNorm390(text);
    return [
      "needs attention", "looks like a duplicate",
      "didn't post it", "did not post it",
      "delete it and try again", "wasn't posted", "was not posted"
    ].some(s => t.includes(s));
  }
  function sweepStatusText390(text) {
    if (!text) return null;
    const lines = String(text).split(/\n+/).map(s => s.trim()).filter(Boolean);
    for (const ln of lines) {
      if (sweepIsShell390(ln)) return ln.slice(0, 200);
    }
    return null;
  }
  function sweepCardFace390(anchor) {
    // The 343 climb: the first priced ancestor within
    // seven levels is the card's face.
    let el = anchor, text = "";
    for (let depth = 0; el && depth < 7; depth++) {
      const t = (el.textContent || "").trim();
      if (t && t.length <= 1500) text = t;
      if (t && t.includes("$") && t.length <= 1500) { text = t; break; }
      el = el.parentElement;
    }
    if (!text) return null;
    return {
      title: sweepFirstLine390(text),
      price: reconcileMoney336(text),
      text: text.slice(0, 1500),
      shell: sweepIsShell390(text),
      statusText: sweepStatusText390(text)
    };
  }
  async function sweepCollectCards390() {
    // The 343-shaped collector over the 337 settle
    // machine: stepped scrolls until the shared sample
    // proves the list stopped growing, capturing every
    // card the census sees (precise faces) and then any
    // the item anchors add (shells may carry no census
    // button).
    const seen = new Map();
    let settle = null, lastSample = null, sawHidden = false;
    for (let i = 0; i < 80; i++) {
      const sample = reconcileScanSample337();
      lastSample = sample;
      if (sample.vis === "hidden") sawHidden = true;
      if (sample.login) {
        settle = reconcileSettleStep337(settle, sample);
        break;
      }
      for (const b of reconcileCardButtons337()) {
        const cardEl = reconcileCardFromButton337(b);
        if (!cardEl) continue;
        const a = cardEl.querySelector('a[href*="/marketplace/item/"]');
        const id = a ? reconcileListingId336(
          (typeof a.getAttribute === "function" && a.getAttribute("href")) || a.href || "") : null;
        if (!id || seen.has(id)) continue;
        const text = (cardEl.textContent || "").trim();
        if (!text) continue;
        seen.set(id, {
          listingId: id,
          title: sweepFirstLine390(text),
          price: reconcileMoney336(text),
          text: text.slice(0, 1500),
          shell: sweepIsShell390(text),
          statusText: sweepStatusText390(text)
        });
      }
      document.querySelectorAll('a[href*="/marketplace/item/"]').forEach(a => {
        const id = reconcileListingId336(
          (typeof a.getAttribute === "function" && a.getAttribute("href")) || a.href || "");
        if (!id || seen.has(id)) return;
        const meta = sweepCardFace390(a);
        if (meta) seen.set(id, Object.assign({ listingId: id }, meta));
      });
      settle = reconcileSettleStep337(settle, {
        rendered: sample.rendered, emptyProven: sample.emptyProven,
        login: false, ids: seen.size, census: sample.census
      });
      if (settle.settled) break;
      try {
        const beforeY = window.scrollY;
        const step = Math.max(500, Math.floor(window.innerHeight * 0.85));
        window.scrollBy(0, step);
        await sweepPaceSleep391(500, 900);
        const doc = document.scrollingElement || document.documentElement;
        if (doc && window.scrollY === beforeY) {
          doc.scrollTop = doc.scrollHeight;
        }
      } catch (e) { /* the next sample re-reads reality */ }
      await sweepPaceSleep391(1600, 3000);
    }
    const s = lastSample || {};
    return {
      cards: Array.from(seen.values()),
      settled: !!(settle && settle.settled),
      sawHidden,
      login: s.login === true
    };
  }
  function sweepPlanReads390(cards, believed) {
    // A listing gets opened only when the cards cannot
    // prove its identity: its title matches zero or 2+
    // believed rows, or its uniquely-matched row is also
    // claimed by another card (twins/duplicates — the
    // read's VIN settles which card is which).
    const rows = Array.isArray(believed) ? believed : [];
    const plan = [];
    const claimCount = new Map();
    const cardRows = (Array.isArray(cards) ? cards : []).map(card => {
      const cands = [];
      rows.forEach((r, i) => {
        if (listingTitleMatches(card.text || card.title || "", r)) cands.push(i);
      });
      return cands;
    });
    cardRows.forEach(cands => {
      if (cands.length === 1) {
        claimCount.set(cands[0], (claimCount.get(cands[0]) || 0) + 1);
      }
    });
    (Array.isArray(cards) ? cards : []).forEach((card, ci) => {
      if (!card || card.listingId == null) return;
      const cands = cardRows[ci];
      const contested = cands.length === 1 && claimCount.get(cands[0]) > 1;
      if (cands.length !== 1 || contested) {
        plan.push({ listingId: String(card.listingId) });
      }
    });
    return plan;
  }
  function sweepPlanConfirms390(state, believed) {
    // Rows no card accounted for get a targeted search
    // confirmation before anyone calls them missing.
    // Assignment mirrors the worker's ruling: read
    // identity first, then unique title.
    const rows = Array.isArray(believed) ? believed : [];
    const assigned = new Set();
    const reads = new Map();
    for (const rd of (state.reads || [])) {
      if (rd && rd.listingId != null) reads.set(String(rd.listingId), rd);
    }
    for (const card of (state.cards || [])) {
      if (!card) continue;
      const read = card.listingId != null ? reads.get(String(card.listingId)) : null;
      let done = false;
      if (read && read.readOk !== false) {
        rows.forEach((r, i) => {
          if (done) return;
          const rv = String(read.vin || "").toUpperCase();
          const rs = String(read.stock || "").trim().toUpperCase();
          const rowVin = String(r.vin || "").toUpperCase();
          const rowStock = String(r.stock_number || "").trim().toUpperCase();
          if ((rv && rowVin && rv === rowVin) || (rs && rowStock && rs === rowStock)) {
            assigned.add(i); done = true;
          }
        });
        if (done) continue;
        continue; // read-proven but unmatched: untracked, not a confirm target
      }
      const cands = [];
      rows.forEach((r, i) => {
        if (listingTitleMatches(card.text || card.title || "", r)) cands.push(i);
      });
      if (cands.length === 1) assigned.add(cands[0]);
    }
    const plan = [];
    rows.forEach((r, i) => {
      if (assigned.has(i)) return;
      const stock = String(r.stock_number || "").trim();
      if (stock) {
        plan.push({
          stock_number: stock, vin: r.vin || null,
          year: r.year || null, make: r.make || null, model: r.model || null
        });
      }
    });
    return plan;
  }
  function sweepFindSearchInput390() {
    const inputs = Array.from(document.querySelectorAll(
      'input[type="search"], input[placeholder], input[aria-label]'));
    const byHint = inputs.find(el => {
      const hint = sweepNorm390(
        (el.getAttribute && (el.getAttribute("placeholder") || "")) + " " +
        (el.getAttribute && (el.getAttribute("aria-label") || "")));
      return hint.includes("search your listings") || hint.includes("search listings");
    });
    if (byHint) return byHint;
    const generic = inputs.find(el => {
      const hint = sweepNorm390(
        (el.getAttribute && (el.getAttribute("placeholder") || "")) + " " +
        (el.getAttribute && (el.getAttribute("aria-label") || "")));
      return hint.includes("search");
    });
    return generic || null;
  }
  async function sweepTypeSearch390(input, value) {
    try {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value").set;
      input.focus();
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await sleep336(150);
      return (input.value || "") === value;
    } catch (e) { return false; }
  }
  function sweepDomSignature390() {
    const ids = [];
    document.querySelectorAll('a[href*="/marketplace/item/"]').forEach(a => {
      const id = reconcileListingId336(
        (typeof a.getAttribute === "function" && a.getAttribute("href")) || a.href || "");
      if (id) ids.push(id);
    });
    return ids.length + ":" + ids.slice(0, 6).join(",");
  }
  function sweepProbeTitle390(row) {
    let found = false;
    document.querySelectorAll('a[href*="/marketplace/item/"]').forEach(a => {
      if (found) return;
      const meta = sweepCardFace390(a);
      if (meta && listingTitleMatches(meta.text || "", row)) found = true;
    });
    return found;
  }
  async function sweepSearchConfirm390(cand) {
    // Type the stock into the page's own search and watch
    // what renders. "absent" is earned only when the
    // results demonstrably re-rendered without the car;
    // anything murkier is inconclusive, and inconclusive
    // suppresses the missing report entirely.
    const input = sweepFindSearchInput390();
    if (!input) return "inconclusive";
    const row = { year: cand.year, make: cand.make, model: cand.model };
    const sig0 = sweepDomSignature390();
    const typed = await sweepTypeSearch390(input, cand.stock_number);
    if (!typed) { await sweepTypeSearch390(input, ""); return "inconclusive"; }
    const deadline = Date.now() + 10000;
    let rendered = false;
    while (Date.now() < deadline) {
      if (sweepProbeTitle390(row)) {
        await sweepTypeSearch390(input, "");
        await sleep336(500);
        return "found";
      }
      if (sweepDomSignature390() !== sig0) rendered = true;
      await sleep336(700);
    }
    await sweepTypeSearch390(input, "");
    await sleep336(600);
    return rendered ? "absent" : "inconclusive";
  }
  function sweepBanner390() {
    try {
      let banner = document.getElementById("autolaunch-status-banner");
      if (!banner) {
        banner = document.createElement("div");
        banner.id = "autolaunch-status-banner";
        banner.style.cssText =
          "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:99999;" +
          "background:#1d4ed8;color:#fff;padding:10px 18px;border-radius:10px;" +
          "font:600 14px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35);";
        document.body.appendChild(banner);
      }
      banner.textContent =
        "AutoLaunch: Checking your listings against the app — read-only, nothing will be changed.";
    } catch (e) { /* the banner is a courtesy, never a gate */ }
  }
  async function runMarketplaceSweep390(sweepJob) {
    const SKEY = "al_sweep390_state";
    const AKEY = "al_sweep390_abort";
    const SELLING_URL = "https://www.facebook.com/marketplace/you/selling";
    const token = sweepJob && sweepJob.token;
    if (!token) return;
    const sendResult = payload => new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(Object.assign(
          { type: "AUTOLAUNCH_SWEEP390_RESULT", token }, payload || {}),
          () => { void chrome.runtime.lastError; resolve(); });
      } catch (e) { resolve(); }
    });
    const loadState = async () => {
      try {
        const g = await chrome.storage.local.get([SKEY]);
        return g[SKEY] || null;
      } catch (e) { return null; }
    };
    const saveState = async st => {
      try { await chrome.storage.local.set({ [SKEY]: st }); } catch (e) {}
    };
    const aborted = async () => {
      try {
        const g = await chrome.storage.local.get([AKEY]);
        return g[AKEY] === token;
      } catch (e) { return false; }
    };
    const myTabId = () => new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({ type: "AUTOLAUNCH_SWEEP390_WHOAMI" }, r => {
          void chrome.runtime.lastError;
          resolve(r && typeof r.tabId === "number" ? r.tabId : null);
        });
      } catch (e) { resolve(null); }
    });
    try {
      let state = await loadState();
      if (!state || state.token !== token) {
        // The worker seeds the state before navigating
        // here; without it there is nothing to resume.
        await sendResult({ ok: false, reason: "no_state" });
        return;
      }
      // Tab proof: only the sweep's own tab may walk. A
      // stray Facebook tab that loads while a sweep is
      // armed stays silent.
      const mine = await myTabId();
      if (mine === null || mine !== state.tabId) return;
      const href = window.location.href;
      const onSelling = /facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(href);
      const onItem = /facebook\.com\/marketplace\/item\//.test(href);
      if (Date.now() > (state.deadlineAt || 0)) {
        await sendResult({
          ok: true, complete: false, reason: "deadline",
          cards: state.cards || [], reads: state.reads || [],
          confirms: state.confirms || []
        });
        return;
      }
      if (await aborted()) {
        await sendResult({ ok: false, yielded: true });
        return;
      }
      if (state.phase === "collect") {
        if (!onSelling) { window.location.href = SELLING_URL; return; }
        // The delete flow's rule: a hidden tab proves
        // nothing. Leave silently; the worker backs off
        // and a later idle window retries.
        let vis = null;
        try { vis = document.visibilityState || null; } catch (e) {}
        if (vis === "hidden") {
          await sendResult({ ok: false, reason: "env_hidden" });
          return;
        }
        if (!sweepWindowOpen391()) {
          await sweepYieldWindow391(state, saveState, sendResult);
          return;
        }
        sweepBanner390();
        const collected = await sweepCollectCards390();
        if (collected.login) {
          await sendResult({ ok: false, reason: "checkpoint" });
          return;
        }
        state.cards = collected.cards;
        state.settled = collected.settled;
        state.readPlan = sweepPlanReads390(state.cards, sweepJob.believed || []);
        state.readIdx = 0;
        state.phase = "read";
        await saveState(state);
        // fall through into the read phase in this incarnation
      }
      if (state.phase === "read") {
        if (onItem) {
          const read = await reconcileReadListing336();
          state.reads.push({
            listingId: sweepListingIdFromUrl390(window.location.href),
            vin: read.vin, stock: read.stock, readOk: read.readOk
          });
          state.readIdx += 1;
          state.readAimed = null;
          const nextRead = (state.readPlan || [])[state.readIdx];
          if (nextRead) {
            await saveState(state);
            await sweepPaceSleep391(2000, 4000);
            window.location.href =
              "https://www.facebook.com/marketplace/item/" + nextRead.listingId;
          } else {
            state.phase = "confirm";
            state.confirmPlan = sweepPlanConfirms390(state, sweepJob.believed || []);
            state.confirmIdx = 0;
            await saveState(state);
            window.location.href = SELLING_URL;
          }
          return;
        }
        const nextRead = (state.readPlan || [])[state.readIdx];
        if (nextRead) {
          if (!sweepWindowOpen391()) {
            await sweepYieldWindow391(state, saveState, sendResult);
            return;
          }
          if (!onSelling) { window.location.href = SELLING_URL; return; }
          // A listing that bounces back to the Selling
          // page unread twice is recorded as a failed read
          // (its card falls back to title matching)
          // instead of looping on it forever.
          const aimed = state.readAimed;
          if (aimed && aimed.listingId === nextRead.listingId && aimed.count >= 2) {
            state.reads.push({
              listingId: nextRead.listingId, vin: null, stock: null, readOk: false
            });
            state.readIdx += 1;
            state.readAimed = null;
            await saveState(state);
            window.location.reload();
            return;
          }
          state.readAimed = {
            listingId: nextRead.listingId,
            count: (aimed && aimed.listingId === nextRead.listingId)
              ? aimed.count + 1 : 1
          };
          await saveState(state);
          await sweepPaceSleep391(2000, 4000);
          window.location.href =
            "https://www.facebook.com/marketplace/item/" + nextRead.listingId;
          return;
        }
        state.phase = "confirm";
        state.confirmPlan = sweepPlanConfirms390(state, sweepJob.believed || []);
        state.confirmIdx = 0;
        await saveState(state);
        // fall through into the confirm phase
      }
      if (state.phase === "confirm") {
        if (!onSelling) { window.location.href = SELLING_URL; return; }
        sweepBanner390();
        while (state.confirmIdx < (state.confirmPlan || []).length) {
          if (await aborted()) {
            await sendResult({ ok: false, yielded: true });
            return;
          }
          if (Date.now() > (state.deadlineAt || 0)) break;
          // [PACE-391] the window gate + human pacing
          // between targeted searches (v2.1.191,
          // header note 100): the search in flight
          // when the window closes finishes; no new
          // one starts. Between searches the walk
          // rests 5-10s, and after every third search
          // of the pass it rests 25-45s — the .190
          // back-to-back search string is what
          // Facebook's speed block saw on 2026-12-05.
          if (!sweepWindowOpen391()) {
            await sweepYieldWindow391(state, saveState, sendResult);
            return;
          }
          if (state.confirmIdx > 0) {
            if (state.confirmIdx % 3 === 0) {
              await sweepPaceSleep391(25000, 45000);
            } else {
              await sweepPaceSleep391(5000, 10000);
            }
            if (await aborted()) {
              await sendResult({ ok: false, yielded: true });
              return;
            }
            if (!sweepWindowOpen391()) {
              await sweepYieldWindow391(state, saveState, sendResult);
              return;
            }
            if (Date.now() > (state.deadlineAt || 0)) break;
          }
          const cand = state.confirmPlan[state.confirmIdx];
          const outcome = await sweepSearchConfirm390(cand);
          state.confirms.push({ stock_number: cand.stock_number, outcome });
          state.confirmIdx += 1;
          await saveState(state);
        }
        const complete = state.settled === true &&
          state.confirmIdx >= (state.confirmPlan || []).length;
        await sendResult({
          ok: true, complete,
          reason: complete ? "done" : (state.settled ? "deadline" : "not_settled"),
          cards: state.cards || [], reads: state.reads || [],
          confirms: state.confirms || [],
          sweptAt: new Date().toISOString()
        });
        return;
      }
    } catch (e) {
      await sendResult({
        ok: false,
        reason: "content_error:" +
          String((e && e.message) || e || "unknown").slice(0, 120)
      });
    }
  }
  function sweepListingIdFromUrl390(url) {
    return reconcileListingId336(url || "");
  }
  // [SWEEP-390-END]

  // ---- main flow ----------------------------------------------------------
  // Orphan recovery (v2.1.104, note 57): an update_price
  // or delete job the worker armed with orphanRecovery is
  // settled by the fresh-scan verdict BEFORE any per-action
  // branch can re-drive the action — the interrupted
  // attempt's own stage/proof markers are not evidence.
  if (jobAction !== "post" && job.verifyPublished && job.verifyPublished.orphanRecovery) {
    await runOrphanVerify();
    return;
  }
  if (jobAction === "delete") {
    // A delete whose confirm click may have executed on a delay
    // (v2.1.20) routes to the delayed proof, which only ever
    // re-checks fresh page loads — it never re-runs the ladder.
    if (job.deleteDelayedProof) {
      await runDelayedDeleteProof();
      return;
    }
    // A delete that already made its attempt and reloaded for the
    // fresh-load proof (v2.1.15) routes to the proof, not a blind
    // restart of the whole flow.
    if (job.deleteProof && !job.deleteProofDone) {
      await runDeleteProof();
      return;
    }
    await runDeleteListing();
    return;
  }
  if (jobAction === "share") {
    await runShareListing();
    return;
  }
  if (jobAction === "update_price") {
    // [LOCATOR-354-PRICE-ROUTE-BEGIN] — the fallback
    // locator filed its outcome while the stage marker
    // read "locator" (v2.1.154, header note 94): hand
    // the job back to the listing phase, whose rung-2
    // hook consumes the outcome. Any other stage routes
    // exactly as before.
    try {
      const loc354 = await locator354StateFor(job);
      if (loc354 && loc354.phase === "done" &&
          ((job.priceUpdate || {}).stage || "") === "locator") {
        await setPriceUpdateStage("");
      }
    } catch (e) { /* the listing phase's hook still consumes */ }
    // [LOCATOR-354-PRICE-ROUTE-END]
    // [PRICE-RECOVERY-338-ROUTE-BEGIN] — escalation ladder
    // routing (v2.1.138, header note 88): an armed
    // escalation goes to its VIN-identity step before any
    // price phase; a retry (attempts already spent, no
    // phase in progress) goes to the verify-before-retry
    // read before the listing phase. First attempts and
    // mid-phase resumes route exactly as before.
    try {
      if (job.priceEscalation && job.priceEscalation.stage === "identity") {
        await runPriceEscalationIdentity338();
        return;
      }
      if (job.priceRecovery && Number(job.priceRecovery.attempts) > 0 &&
          !job.priceRecovery.preverifyDone && !job.priceEscalation &&
          (((job.priceUpdate || {}).stage) || "") === "") {
        await runPricePreverify338();
        return;
      }
    } catch (err) {
      await fail("The price update hit an unexpected error (" +
        ((err && err.message) || err || "unknown") +
        ") — the listing was left unchanged.", "price_update_crash",
        JSON.stringify({ phase: "recovery338" })).catch(() => {});
      return;
    }
    // [PRICE-RECOVERY-338-ROUTE-END]
    // Phase routing (v2.1.62, header note 35): the stored job's
    // priceUpdate marker says where the flow left off — the
    // attempt on the Selling page, the editor (this tab may
    // have navigated to the edit page), or the verifying scan.
    const phase = (job.priceUpdate && job.priceUpdate.stage) || "";
    try {
      if (phase === "verify") {
        await runUpdatePriceVerify();
        return;
      }
      if (phase === "edit" || /facebook\.com\/(marketplace\/edit|edit\/listing)/.test(pageUrl)) {
        await runUpdatePriceEditor();
        return;
      }
      await runUpdatePriceListing();
    } catch (e) {
      await fail("The price update hit an unexpected error (" +
        ((e && e.message) || e || "unknown") +
        ") — the listing was left unchanged.", "price_update_crash",
        JSON.stringify({ phase, error: String((e && e.message) || e || "") })
      ).catch(() => {});
    }
    return;
  }
  if (jobAction === "attach_video") {
    // Incarnation breadcrumb (v2.1.124, background note
    // 75): every incarnation that routes a chained
    // attach records where it landed, the phase it
    // found, and whether the job carries its aim — the
    // .123 desk failure was undiagnosable because the
    // witnesses lived only in a dead incarnation's
    // memory. Rides recordStepNote's channels (the
    // job's diags + the FIELD_DIAG stream).
    if (job.gateChain === true) {
      const avBc324 = job.attachVideo || {};
      const pageKind324 =
        /facebook\.com\/marketplace\/item\//.test(pageUrl) ? "item" :
        /facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(pageUrl) ? "selling" :
        /facebook\.com\/(marketplace\/edit|edit\/listing)/.test(pageUrl) ? "edit" : "other";
      recordStepNote("attach_incarnation",
        "page:" + pageKind324 +
        " stage:" + (avBc324.stage || "none") +
        " check:" + (avBc324.listingCheck || "none") +
        " aim:" + (avBc324.listingId ? "yes" : "no"));
    }
    // Gate-chain listing check (v2.1.121, background note
    // 72): the editor verdict is in and the stored job is
    // armed for the live-listing read. On the item page
    // the check runs; on the Selling page (a bounced
    // divert) it recovers the listing's address from its
    // card; anywhere else the check cannot be aimed and
    // the attach fails as a listing-verify failure.
    if (job.gateChain === true && job.attachVideo &&
        job.attachVideo.listingCheck === "pending") {
      try {
        // Settle delay (v2.1.128, background note
        // 79): a verify armed at the editor save
        // carries a not-before stamp (save + 60s) —
        // this landing neither opens, re-navigates
        // to, nor reads the listing until the stamp
        // passes, whichever route below it takes.
        await waitForGateVerifyOpen328();
        // Route decision (v2.1.124, background note 75):
        // a pending check WITH a durable aim re-navigates
        // to the listing when it lands anywhere else
        // (bounded) — the card scan is the no-aim last
        // resort only, never the first move.
        const route324 = decideGateChainPendingRoute324({
          onItem: /facebook\.com\/marketplace\/item\//.test(pageUrl),
          onSelling: /facebook\.com\/marketplace\/you\/(selling|dashboard)/.test(pageUrl),
          hasAim: !!job.attachVideo.listingId,
          renavs: Number(job.attachVideo.verifyRenavs324) || 0
        });
        if (route324.action === "verify") {
          await runGateChainListingVerify();
        } else if (route324.action === "renav") {
          recordStepNote("attach_listing_verify",
            "renav " + route324.renav + "/2 -> item " +
            job.attachVideo.listingId);
          await setAttachVideoStage("verify",
            { verifyRenavs324: route324.renav });
          window.location.href =
            "https://www.facebook.com/marketplace/item/" +
            job.attachVideo.listingId;
        } else if (route324.action === "recover") {
          await runGateChainListingVerifyRecover();
        } else {
          await fail("The live listing page could not be reached to verify the video — it was NOT counted as attached.", "attach_listing_verify_failed");
        }
      } catch (e) {
        await fail("The live-listing video check hit an unexpected error (" +
          ((e && e.message) || e || "unknown") +
          ") — the attach was NOT counted.", "attach_listing_verify_failed"
        ).catch(() => {});
      }
      return;
    }
    // Phase routing (v2.1.88, header note 43): the stored
    // job's attachVideo marker says where the flow left
    // off — the Selling-page attempt, the editor (this tab
    // may have navigated to the edit page), or the post-save
    // verification, which itself spans the Selling page and
    // a reopened editor.
    const phase = (job.attachVideo && job.attachVideo.stage) || "";
    try {
      if (phase === "verify") {
        if (/facebook\.com\/(marketplace\/edit|edit\/listing)/.test(pageUrl)) {
          await runAttachVideoVerifyEditor();
        } else {
          await runAttachVideoVerify();
        }
        return;
      }
      if (phase === "edit" || /facebook\.com\/(marketplace\/edit|edit\/listing)/.test(pageUrl)) {
        await runAttachVideoEditor();
        return;
      }
      await runAttachVideoListing();
    } catch (e) {
      await fail("The video attach hit an unexpected error (" +
        ((e && e.message) || e || "unknown") +
        ") — the listing was left unchanged.", "attach_crash"
      ).catch(() => {});
    }
    return;
  }
  if (jobAction === "post" && job.verifyPublished) {
    await runVerifyPublished();
    return;
  }
  if (jobAction === "post" && job.publishAttemptedAt) {
    // A Publish click already happened for this job in an
    // earlier life of this script (v2.52, header note 26): the
    // page reloaded or navigated mid-verification and the flow
    // would otherwise restart from an empty form and publish
    // AGAIN — the double-submission half of the 2026-10-28
    // Passport incident. Never fill or publish twice for one
    // job: settle it on the Selling page instead.
    await escalateToSellingVerification();
    return;
  }
  // Job liveness (v2.54, header note 28): this tab loaded its
  // job from storage, and a tab can outlive the job — in the
  // 2026-10-28 Accord incident a surviving tab re-drove this
  // fill after the worker had already settled the row. Ask
  // the worker whether this stored job is still the live one.
  // ONLY a definitive "no" aborts; any error, timeout or
  // ambiguity falls through and fills exactly as before.
  const deadReason = livenessAbortReason(await askJobLiveness(queueId));
  if (deadReason) {
    console.log(`[AutoLaunch] Fill skipped — this tab's job is no longer live (${deadReason}).`);
    say("This posting was already settled in your queue — this tab won't post it again.", "#b91c1c");
    return;
  }

  try {
    sayJobStart("Preparing your listing");
    await sleep(3500); // let Facebook render the form

    const pageText = (document.body.innerText || "").toLowerCase();
    if (window.location.href.includes("/login") ||
        pageText.includes("checkpoint") ||
        pageText.includes("confirm your identity") ||
        pageText.includes("log in to facebook")) {
      await fail("Facebook is asking for login or an identity check. Sign in normally in this browser, then re-queue the car.");
      return;
    }

    // Photos first: a listing without photos is not worth posting, and a
    // failed upload must stop the job — not silently continue.
    const dealerPhotos = photoUrls();
    // Card-as-last-photo (v2.1.90, header note 45): when the
    // claim's reel carries an end-card still, planPhotoAttach
    // shapes the attach — the dealer set capped at 19 so the
    // card rides LAST inside Facebook's 20. The split below
    // keeps every gate honest: the dealer photos attach
    // through the unchanged call and earn photoOk exactly as
    // before; the card attaches afterwards through the same
    // path, strictly fail-open. No dealer photos -> no card
    // attach at all, and the Photos gate fails as it always
    // has: the card never counts as a photo.
    const photoPlan = planPhotoAttach(dealerPhotos, reelCardUrl);
    const cardInPlan = reelCardUrl && photoPlan.length &&
      photoPlan[photoPlan.length - 1] === reelCardUrl ? reelCardUrl : null;
    const dealerPlan = cardInPlan ? photoPlan.slice(0, -1) : photoPlan;
    let photoOk = false;
    if (dealerPlan.length) {
      say(`Uploading ${dealerPlan.length} photo(s)…`);
      const res = await attachPhotos(dealerPlan);
      if (!res.ok) {
        // [PWV351-PHOTOFAIL-OUTCOME] — when the classic
        // path ran as the staged fallback's last stage,
        // its outcome closes the stage chain on the diag
        // before the terminal failure is reported
        // (v2.1.151). The stored reason already names
        // this stage: res.reason is the classic path's
        // own, not the staged partial code.
        if (pwv351FallbackStage === "classic-running") {
          recordStepNote("pwv348_photos",
            "pwv351 fallback stage 4/classic-outcome: classic path failed (" +
            res.reason + ") — terminal");
          pwv351FallbackStage = null;
        }
        await fail(`Photo upload failed (${res.reason}).`,
          pwv348 ? "pwv350_photo_failed:" + res.reason : undefined);
        return;
      }
      photoOk = true;
      // [PWV351-CLASSIC-OUTCOME-OK] — the classic path
      // completed as the staged fallback's last stage:
      // close the stage chain on the diag (v2.1.151).
      if (pwv351FallbackStage === "classic-running") {
        recordStepNote("pwv348_photos",
          "pwv351 fallback stage 4/classic-outcome: classic path completed the photo set");
        pwv351FallbackStage = null;
      }
      // [PWV351-CLASSIC-OUTCOME-OK-END]
      if (res.warning) {
        // Soft warning only (v3.1): Facebook is showing more previews
        // than we sent (its uploader merged leftovers), still within
        // its 20-photo limit — say so, then carry on.
        say(`Photos attached — Facebook is showing ${res.shownCount || res.count} (some duplicates from its uploader). Continuing…`);
        await sleep(2000);
      }
      await humanPause();
    }
    if (cardInPlan && photoOk) {
      // Fail-open by construction: attachPhotos never throws,
      // and its verdict is deliberately unread — a card that
      // will not attach (download failed, input gone) posts
      // the listing without it, nothing else changes.
      const cardRes = await attachPhotos([cardInPlan]);
      if (cardRes && cardRes.ok) {
        say("Added the reel's price card as the last photo ✓");
        await humanPause();
      }
    }

    // Intro video (v2.1.53, header note 27): after the photos,
    // before the step walk — and only when the worker resolved
    // one onto this job. Strictly fail-open: any skip leaves
    // the post exactly as it was before this version.
    // 3.21 (background note 72): a GATED job's introVideo
    // slot carries the poster reel, and gated posts no
    // longer attach at creation at all — Facebook drops a
    // create-flow video before the listing ever goes live
    // (proven Nov 14), so the reel now rides the
    // post-then-attach chain through the listing's editor.
    // The block below is skipped whole for gated jobs:
    // the post runs exactly as an unflagged post, and the
    // chain's verdict is read on the live listing. The
    // end-card JPG still rides the photo list above — it
    // is a photo, not the video attach.
    if (reelGate) {
      recordStepNote("reel_chain", "create-flow attach skipped (gated) — the editor chain carries the reel");
    }
    // [PWV348-VIDEO-BEGIN] — post-with-video
    // (v2.1.148, header note 95): the photos are on;
    // now the reel goes through the SEPARATE "Add
    // video" control from the staged file, and
    // Facebook's loading gate must clear before the
    // form walk. A video that cannot land aborts the
    // post BEFORE Publish — never bare. A poster
    // reel's abort routes through the worker's gate
    // settle (re-hold, bounded); a manual reel's abort
    // is terminal with its diagnostic.
    if (pwv348) {
      reelAttachOutcome = await attachVideoStaged348();
      if (reelAttachOutcome.frontDeferred380) { // [PWV380-CALL]
        await deferFront380(reelAttachOutcome); // [PWV380-CALL]
        return; // [PWV380-CALL]
      } // [PWV380-CALL]
      if (!reelAttachOutcome.verified) {
        const pwvStage348 = reelAttachOutcome.finalStage || "pwv348_failed";
        if (job.pwvGate348 === true) {
          // [PWV350-BANNER-TEXT] — the outcome clause lives
          // in fail() now (v2.1.150): it reads the job's
          // projected settle, so this banner cannot claim
          // FAILED on a re-hold, nor held-and-retry on the
          // final retry.
          await fail(
            "The staged reel could not be included (" + pwvStage348 + "), so this post was NOT submitted.",
            "reel_gate_abort:" + pwvStage348);
        } else {
          await fail(
            "The staged reel could not be included (" + pwvStage348 + "), so this post was NOT submitted rather than posted without its video.",
            "pwv348_abort:" + pwvStage348);
        }
        return;
      }
      await humanPause();
    }
    // [PWV348-VIDEO-END]
    if (introVideo && !reelGate) {
      reelAttachOutcome = await attachIntroVideo();
      // Ready-only gate (v2.1.118, background note 69): a
      // GATED poster job whose clip did not register does
      // not post bare — abort BEFORE the step walk; the
      // worker returns the row to held (bounded retries,
      // then needs-attention). A clip that registered but
      // is still ingesting proceeds: the form itself will
      // not advance while it loads, and the binding
      // pre-Publish verdict below decides.
      if (reelGate) {
        const gate = decideReelGateContinue(reelAttachOutcome);
        if (!gate.proceed) {
          await fail(
            "The reel video could not be included (" + gate.stage + "), so this post was NOT submitted — the car stays held and will retry (ready-only rule).",
            "reel_gate_abort:" + gate.stage);
          return;
        }
      }
      await humanPause();
    }

    // [PWV350-WALKSETTLE-BEGIN] — form-walk parity
    // (v2.1.150): the payload the pwv path fills from is
    // the classic payload (same jobCarWithStock assembly;
    // the staged-media conversion never touches the car),
    // but the pwv walk enters on a composer that is still
    // settling after the video ingest, where the classic
    // walk enters a quiet form. Wait for the media state
    // to stop moving before the fill ladder runs, so the
    // fills meet the same settled form the classic path
    // meets — bounded and fail-open (a timeout proceeds).
    // The entry snapshot also records which fields are
    // present, so the next live run's row shows exactly
    // what the walk met.
    if (pwv348) {
      try {
        let lastMedia350 = -1, stableMedia350 = 0;
        for (let i350 = 0; i350 < 16; i350++) {
          const nowMedia350 = photoPreviewCount() * 10 +
            (videoAttachedCount() || 0);
          if (nowMedia350 === lastMedia350 && lastMedia350 >= 0) {
            stableMedia350++;
            if (stableMedia350 >= 2) break;
          } else stableMedia350 = 0;
          lastMedia350 = nowMedia350;
          await sleep(1500);
        }
        recordStepNote("pwv350_walk",
          "walk entry: media settled at " + photoPreviewCount() +
          " photo(s), " + (videoAttachedCount() || 0) +
          " video(s); fields present — year:" + fieldPresent(["year"]) +
          " make:" + fieldPresent(["make"]) +
          " model:" + fieldPresent(["model"]) +
          " price:" + fieldPresent(["price"]) +
          " body:" + fieldPresent(["body style", "body type"]));
      } catch (e) { /* the walk's own verify decides */ }
    }
    // [PWV350-WALKSETTLE-END]
    // Walk the steps: fill + verify each step, then click Next (in BOTH
    // modes — advancing a step is navigation, not publishing; confirm
    // mode stops only at the Publish button, when the form is complete).
    const verifiedEver = new Set();
    let lastStepMissing = [];
    let isFirstStep = true;
    for (let step = 0; step < 6; step++) {
      await fillCurrentStepFields(isFirstStep);
      isFirstStep = false;

      const spec = requiredSpecForStep();
      lastStepMissing = await verifyFieldsWithRefill(spec);
      for (const f of spec) {
        if (!lastStepMissing.includes(f.name)) verifiedEver.add(f.name);
      }
      if (spec.length) {
        say(lastStepMissing.length
          ? `Checking details… still missing: ${lastStepMissing.join(", ")}`
          : "Checking details… this step verified ✓");
      }

      if (publishButton()) break; // final step reached — Publish is here
      const next = nextButton();
      if (!next) break;
      next.click();
      await sleep(2800);
      traceReelCount("next");
      if (checkpointShowing()) {
        await fail("Facebook showed an identity check mid-posting.");
        return;
      }
    }

    // Final verification pass — the LAST thing before confirm-watch, so
    // a mid-fill React re-render (photo attach, step change, VIN decode)
    // that wiped a field is caught here and repaired by the refill.
    // One last modal swat first (v2.1.6): nothing informational may be
    // sitting over the form when the verify/Publish phase begins.
    await dismissInfoModals();
    await sleep(800);
    const finalSpec = requiredSpecForStep();
    const finalMissing = await verifyFieldsWithRefill(finalSpec);
    const missing = new Set(finalMissing);
    for (const f of finalSpec) {
      if (!finalMissing.includes(f.name)) verifiedEver.add(f.name);
    }
    // A required field that is not on the final step only passes if it
    // verified on the step where it lived.
    for (const name of ["Year", "Make", "Model", "Price", "Description"]) {
      const presentNow = finalSpec.some(f => f.name === name);
      if (!presentNow && !verifiedEver.has(name)) {
        const hadExpected =
          (name === "Year" && car.year) || (name === "Make" && car.make) ||
          (name === "Model" && car.model) || (name === "Price" && car.price) ||
          name === "Description";
        if (hadExpected) missing.add(name);
      }
    }
    // Never-empty diagnostics (v3.2): EVERY failed required field
    // leaves a forensic record. Fields the ladder exhausted already
    // have one (diagRecorded). The rest split in two: located but
    // never laddered (e.g. Description) — snapshot the real element;
    // and NEVER LOCATED — no spec ever included them because
    // fieldPresent was false all along (the run-5 failure mode) —
    // synthesize a "field_not_located" record, and map the form ONCE
    // so the shapes Facebook actually served are on the record too.
    for (const name of missing) {
      if (name === "Photos" || diagRecorded.has(name)) continue;
      const specEntry = finalSpec.find(f => f.name === name);
      const kw = REQUIRED_FIELD_KEYWORDS[name];
      if (specEntry) {
        let rb = "";
        try { rb = specEntry.read(); } catch (e) { rb = ""; }
        recordFieldDiagnostic(
          specEntry.keywords ? specEntry
            : Object.assign({}, specEntry, { keywords: kw }),
          rb);
      } else if (!locateRequiredField(name)) {
        recordFieldDiagnostic(
          { name, expected: expectedForFieldName(name), keywords: kw },
          "", "field_not_located");
        recordFormMap();
      } else {
        recordFieldDiagnostic(
          { name, expected: expectedForFieldName(name), keywords: kw }, "");
      }
    }
    if (!photoOk) missing.add("Photos");
    if (missing.size) {
      await failUnfilled([...missing]);
      return;
    }

    // The BINDING video verdict (v2.1.87, header note 42):
    // re-read the Videos counter NOW — after the final
    // verify, before the Publish phase in BOTH modes — with
    // one repair attach in hand if the early attempt's clip
    // never landed. A no-op when the job resolved no video:
    // reelAttachOutcome is null and the step returns at once.
    await finalizeReelAttachBeforePublish();

    // Ready-only binding gate (v2.1.118, background note
    // 69): the pre-Publish verdict is the last word for a
    // gated poster job. If the clip is not verified on
    // the form NOW — dropped at a step transition, ingest
    // never completed — the post does NOT submit in
    // either mode: it aborts back to held instead of
    // reaching Marketplace bare.
    if (reelGate && reelAttachOutcome &&
        reelAttachOutcome.verified !== true) {
      await fail(
        "The reel video is not on the listing form, so this post was NOT submitted — the car stays held and will retry (ready-only rule).",
        "reel_gate_abort:prepublish_unverified");
      return;
    }

    // The fill sequence is over and everything verified — end the
    // trusted-input session (Chrome's debugging infobar goes with it)
    // before the confirm watch / publish step.
    await cdpDetach();

    const already = detectPublished();
    if (already && publishHitNeedsScan381(already)) {
      // (v2.1.181): the tab is sitting on the Selling
      // page — arrival there is not proof of life (a
      // held duplicate parks on that very page). The
      // scan settles it.
      await escalateToSellingVerification();
      return;
    }
    if (already) {
      say("Listing confirmed live ✓", "#15803d");
      await report("AUTOLAUNCH_JOB_POSTED", { listingUrl: already });
      return;
    }

    if (confirmMode) {
      say("Everything is filled in. Review it, then click Publish — AutoLaunch will confirm the post for you.", "#b45309");
      traceReelCount("pre-publish");
      const watch = await watchForPublishClick(10 * 60 * 1000);
      if (watch.hit && publishHitNeedsScan381(watch.hit)) {
        // (v2.1.181): a Selling-page landing is not
        // proof of life — the scan settles it.
        await escalateToSellingVerification();
      } else if (watch.hit) {
        say("Listing confirmed live ✓", "#15803d");
        await report("AUTOLAUNCH_JOB_POSTED", { listingUrl: watch.hit });
      } else if (watch.clickLikely) {
        // The human DID click Publish, but Facebook never showed a
        // state the passive detector knows — the same blindness
        // that failed the first Full Auto run. Settle it actively
        // on the Selling page instead of failing a listing that
        // may well be live (v2.1.7, header note 18).
        await escalateToSellingVerification();
      } else {
        await fail("Publish was not confirmed within 10 minutes (never clicked, or Facebook did not show a success state).");
      }
      return;
    }

    // Full-auto mode (v2.1.4): the verify gate has passed and the
    // user turned Full Auto on, so the filler publishes by itself.
    // Click through any remaining Next steps (human-paced), click
    // Publish with the realistic sequence, and — if the button is
    // still sitting there with no success state after a short watch —
    // retry ONCE with a trusted CDP click. The passive watch after
    // the click is deliberately SHORT (~60s total, v2.1.7): a
    // silent detector no longer fails the job, it escalates to
    // active verification on the Selling page, which settles
    // posted-vs-not with the strict matcher. Posted is reported
    // only on a detected success or a verified live listing.
    say("Full Auto is on — publishing without waiting for a click…");
    let btn = publishButton();
    for (let hop = 0; hop < 4 && !btn; hop++) {
      const next = nextButton();
      if (!next) break;
      await humanPause();
      realisticClick(next);
      await sleep(2800);
      traceReelCount("next-auto");
      if (checkpointShowing()) {
        await fail("Facebook showed an identity check mid-posting.");
        return;
      }
      btn = publishButton();
    }
    if (!btn) {
      await fail(
        "Full Auto could not reach Facebook's Publish button — nothing was published.",
        "publish_button_not_found");
      return;
    }
    await humanPause();
    // The attempt marker lands BEFORE the click (v2.52, header
    // note 26): from this moment, any re-entry of this flow —
    // reload, navigation, crash — verifies on the Selling page
    // instead of ever submitting this job a second time.
    await markPublishAttempted();
    const preClickUrl = window.location.href;
    traceReelCount("pre-publish");
    realisticClick(btn);
    let hit = await watchForPublish(15000);
    if (!hit) {
      const retryBtn = publishButton();
      if (retryBtn && publishRetryEvidence(preClickUrl, retryBtn)) {
        // Positive evidence the first click never submitted
        // (button idle, no navigation, no dialog): the one
        // trusted retry, then the session closes before the
        // watch — the same shape as before, now earned.
        recordStepNote("Publish", "publish_retry_click",
          "first Publish click evidently never submitted — one trusted CDP retry", "");
        await cdpClickEl(retryBtn);
        await cdpDetach();
        hit = await watchForPublish(45000);
      } else if (retryBtn) {
        recordStepNote("Publish", "publish_retry_withheld",
          "Publish button still present but the submission state is ambiguous — no second click; Selling-page verification decides", "");
      }
    }
    if (hit && !publishHitNeedsScan381(hit)) {
      say("Listing confirmed live ✓", "#15803d");
      await report("AUTOLAUNCH_JOB_POSTED", { listingUrl: hit });
    } else {
      // No passive hit — or (v2.1.181) the hit is a
      // Selling-page landing, which is not proof of
      // life: the scan settles posted-vs-held.
      await escalateToSellingVerification();
    }
  } catch (err) {
    console.error("[AutoLaunch] content error:", err);
    await fail("Unexpected error: " + (err && err.message ? err.message : "unknown"));
  }
})();

