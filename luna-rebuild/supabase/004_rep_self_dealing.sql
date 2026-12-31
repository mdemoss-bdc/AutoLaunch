-- =====================================================================
-- AutoLaunch Sales Rep Program: self-dealing guard (CANDIDATE, not
-- applied to production). Ship step: run this file once against the
-- production database AFTER 003_rep_contract_states.sql (the sibling
-- candidate), which itself runs after the shipped 001 + 002. Every
-- function this file replaces is the 003 version of that function
-- with the self-dealing terms added; nothing from 001, 002, or 003
-- is removed or weakened.
--
-- Why: the confirmation system proves the dealership confirmed the
-- rep, but nothing stops the "dealership" being the rep himself: a
-- rep can register a dealer account with an email he controls,
-- contract it to himself through his own signup link, confirm it
-- himself, and collect commission on his own subscription as a
-- backdoor discount. Agreement section 3 (no self-dealing bullet)
-- allows an affiliated account ONLY when the affiliation was
-- disclosed and the Owner approved it electronically BEFORE the
-- contract was made; any other affiliated contract is void.
--
-- What this delta adds:
--
--  * HARD BLOCK at creation. The creation core refuses, with the
--    outcome 'self_dealing_blocked', when the dealer account is the
--    rep himself: the dealer account's email (read from auth.users,
--    or the verified email the calling Edge Function passes in)
--    matches the rep's email or the email on the rep's application,
--    case-insensitively. Both creation paths funnel through the
--    core, so the owner form and the registration flow are covered
--    by the same check. A blocked attempt creates nothing, stamps
--    nothing discarded, and is written to rep_blocked_attempts,
--    which the Owner tab lists.
--
--  * HARD BLOCK at confirmation. A contract that somehow exists
--    (created before this guard, or the match appeared later) can
--    never become creditable while the match stands: the dealer
--    link confirmation and the owner override both refuse a
--    'confirmed' decision on a self-matched contract that no prior
--    affiliation approval covers, and the refusal is logged too.
--    Declining is never blocked.
--
--  * OWNER-APPROVED EXCEPTION. rep_affiliation_approvals records a
--    disclosure the Owner approved (rep + dealer pair, who, when,
--    the disclosure note). Creation checks it before blocking, and
--    a contract created under an approval carries the approval's id
--    on its row. Confirmation requires the approval to PREDATE the
--    contract, per the agreement: an approval recorded after the
--    contract was made does not rescue it; the owner's remedy for
--    such a contract is voiding it (below) and, if the affiliation
--    is legitimate, approving the pair and making a fresh contract.
--
--  * AFFILIATION FLAG. The owner contract list computes, per
--    contract, the weaker signals the held data genuinely supports
--    (dealer name equal to the rep's name; dealer account email
--    equal to the rep's payout PayPal email; the identity email
--    match itself, for rows that predate the block). A flagged
--    contract is one with any of those signals and no covering
--    approval. Same email DOMAIN alone is never used: it is not
--    evidence. Which creation path a contract took is not recorded
--    in the schema, so "registered through the rep's own link" is
--    not a computable flag signal and is not claimed as one.
--
--  * VOID. rep_owner_void_contract stamps a contract voided (who,
--    when, note required), the same orthogonal-stamp pattern as
--    003's discarded and ended stamps: lifecycle status and
--    confirmation status are untouched, the record is kept, and
--    the stamps compose (a voided contract later replaced gains
--    the discarded stamp too). A voided contract is excluded from
--    the credited list payout statements are built from, can no
--    longer be confirmed or settled by override, and frees the
--    dealership's live slot so a proper contract can be made.
-- =====================================================================

-- ---------------------------------------------------------------------
-- New tables. Same posture as the rest of the program: RLS on, no
-- grants for anon/authenticated, and the delete-refusal trigger
-- binds every role, service_role included.
-- ---------------------------------------------------------------------

create table if not exists public.rep_affiliation_approvals (
  id              uuid primary key default gen_random_uuid(),
  created_at      timestamptz not null default now(),
  rep_id          uuid not null references public.reps(id),
  dealer_user_id  uuid,
  dealer_email    text,
  disclosure_note text not null,
  approved_by     uuid not null,
  revoked_at      timestamptz,
  revoked_by      uuid,
  is_test         boolean not null default false,
  constraint rep_affiliation_approvals_target_present
    check (dealer_user_id is not null or dealer_email is not null)
);

create table if not exists public.rep_blocked_attempts (
  id             uuid primary key default gen_random_uuid(),
  created_at     timestamptz not null default now(),
  rep_id         uuid references public.reps(id),
  dealer_user_id uuid,
  dealer_email   text,
  dealer_name    text,
  match_reason   text not null,
  path           text not null
                 check (path in ('owner_form','registration','create_core',
                                 'confirm_link','owner_override')),
  contract_id    uuid references public.rep_contracts(id),
  is_test        boolean not null default false
);

drop trigger if exists rep_affiliation_approvals_block_delete
  on public.rep_affiliation_approvals;
create trigger rep_affiliation_approvals_block_delete
  before delete on public.rep_affiliation_approvals
  for each row execute function public.rep_block_delete();

drop trigger if exists rep_blocked_attempts_block_delete
  on public.rep_blocked_attempts;
create trigger rep_blocked_attempts_block_delete
  before delete on public.rep_blocked_attempts
  for each row execute function public.rep_block_delete();

alter table public.rep_affiliation_approvals enable row level security;
alter table public.rep_blocked_attempts      enable row level security;

revoke all on public.rep_affiliation_approvals, public.rep_blocked_attempts
  from anon, authenticated;

-- ---------------------------------------------------------------------
-- Contract columns. Additive only. voided_* is the third state
-- stamp family beside 003's discarded_* and ended_*; none of the
-- three rewrites the lifecycle or confirmation status.
-- affiliation_approval_id records which owner approval covered the
-- contract at creation (null when none was involved).
-- ---------------------------------------------------------------------

alter table public.rep_contracts
  add column if not exists voided_at timestamptz,
  add column if not exists voided_by uuid,
  add column if not exists void_note text,
  add column if not exists affiliation_approval_id uuid
    references public.rep_affiliation_approvals(id);

-- ---------------------------------------------------------------------
-- One LIVE contract per dealership. 003's predicate gains the void
-- term, following its own replacement pattern: a voided row frees
-- the slot, like an ended row does.
-- ---------------------------------------------------------------------

drop index if exists public.rep_contracts_one_live_per_dealer;

create unique index rep_contracts_one_live_per_dealer
  on public.rep_contracts (dealer_user_id)
  where confirmation_status in ('pending_confirmation','confirmed')
    and ended_at is null
    and voided_at is null;

-- ---------------------------------------------------------------------
-- Identity helpers.
-- ---------------------------------------------------------------------

-- Normalized email for comparison: trimmed, lowercased, null when
-- empty. Every comparison in this file goes through it.
create or replace function public.rep_norm_email(p_email text)
returns text
language sql
immutable
as $$
  select nullif(lower(trim(coalesce(p_email, ''))), '');
$$;

-- Normalized person or store name for the flag comparison: trimmed,
-- lowercased, internal whitespace collapsed.
create or replace function public.rep_norm_name(p_name text)
returns text
language sql
immutable
as $$
  select nullif(regexp_replace(lower(trim(coalesce(p_name, ''))),
                               '\s+', ' ', 'g'), '');
$$;

-- The dealer account's email, from the account record itself. The
-- read is wrapped so that any failure (missing schema, denied
-- permission, unknown id) yields null instead of breaking contract
-- creation: the guard then falls back to the verified email the
-- calling Edge Function passed in, and to the non-email signals.
-- A ship-step probe verifies this read is live on the box.
create or replace function public.rep_dealer_account_email(
  p_user_id uuid
) returns text
language plpgsql
security definer
set search_path = public, extensions
stable
as $$
declare
  v_email text;
begin
  if p_user_id is null then
    return null;
  end if;
  begin
    select email into v_email from auth.users where id = p_user_id;
  exception when others then
    return null;
  end;
  return public.rep_norm_email(v_email);
end;
$$;

-- The effective dealer email for a creation or confirmation:
-- the account record first, the caller-passed verified email second.
create or replace function public.rep_effective_dealer_email(
  p_dealer_user_id uuid,
  p_dealer_email   text
) returns text
language sql
security definer
set search_path = public, extensions
stable
as $$
  select coalesce(public.rep_dealer_account_email(p_dealer_user_id),
                  public.rep_norm_email(p_dealer_email));
$$;

-- The hard identity match. Returns the match reason when the dealer
-- account IS the rep: its email equals the rep's email or the email
-- on the rep's application. Null when there is no identity match
-- (including when no dealer email can be established at all).
create or replace function public.rep_self_dealing_match(
  p_rep_id         uuid,
  p_dealer_user_id uuid,
  p_dealer_email   text default null
) returns text
language plpgsql
security definer
set search_path = public, extensions
stable
as $$
declare
  v_rep public.reps%rowtype;
  v_app_email text;
  v_dealer_email text;
begin
  select * into v_rep from public.reps where id = p_rep_id;
  if not found then
    return null;
  end if;
  v_dealer_email := public.rep_effective_dealer_email(
    p_dealer_user_id, p_dealer_email);
  if v_dealer_email is null then
    return null;
  end if;
  if v_dealer_email = public.rep_norm_email(v_rep.email) then
    return 'dealer_email_matches_rep';
  end if;
  select email into v_app_email from public.rep_applications
   where id = v_rep.application_id;
  if v_dealer_email = public.rep_norm_email(v_app_email) then
    return 'dealer_email_matches_rep';
  end if;
  return null;
end;
$$;

-- A live (not revoked) owner approval for this rep + dealer pair,
-- matched by dealer account id or by normalized dealer email.
-- p_before, when given, requires the approval to have been
-- recorded no later than that moment (the confirmation path passes
-- the contract's own creation time, per the agreement's rule that
-- the approval must predate the contract).
create or replace function public.rep_affiliation_approval_for(
  p_rep_id         uuid,
  p_dealer_user_id uuid,
  p_dealer_email   text default null,
  p_before         timestamptz default null
) returns uuid
language plpgsql
security definer
set search_path = public, extensions
stable
as $$
declare
  v_dealer_email text := public.rep_effective_dealer_email(
    p_dealer_user_id, p_dealer_email);
  v_id uuid;
begin
  select id into v_id from public.rep_affiliation_approvals
   where rep_id = p_rep_id
     and revoked_at is null
     and (p_before is null or created_at <= p_before)
     and (
       (p_dealer_user_id is not null and dealer_user_id = p_dealer_user_id)
       or (v_dealer_email is not null and dealer_email = v_dealer_email)
     )
   order by created_at
   limit 1;
  return v_id;
end;
$$;

-- One blocked-attempt log row. Internal: called by the creation
-- core and by rep-admin / the confirmation preview (see the note
-- on logging below). is_test follows the rep's (or the contract's)
-- own flag so test cleanup can find these rows.
--
-- A NOTE ON LOGGING AND ROLLED BACK STATEMENTS. A plpgsql raise
-- aborts the whole statement, including any log row written earlier
-- in the same statement. So a path that REFUSES BY RAISING cannot
-- log its own refusal: rep_create_contract raises (its shipped
-- behavior), rep_confirm_contract raises, and the owner override
-- raises. The logging for those paths therefore lives one step
-- earlier or one step later, where no raise follows it:
--   registration   the core logs (the wrapper returns the outcome
--                  as data and never raises, so the row persists)
--   owner_form     rep-admin logs after catching the refusal,
--                  in a separate call that commits on its own
--   confirm_link   rep_confirm_preview logs when the page loads
--                  (the page always previews before it can confirm;
--                  the refusal itself needs no second log)
--   owner_override rep-admin logs after catching the refusal,
--                  via rep_log_blocked_attempt_for_contract
-- The block itself never depends on the log: every refusal stands
-- even if a log write were skipped.
create or replace function public.rep_log_blocked_attempt(
  p_rep_id         uuid,
  p_dealer_user_id uuid,
  p_dealer_email   text,
  p_dealer_name    text,
  p_match_reason   text,
  p_path           text,
  p_contract_id    uuid default null,
  p_is_test        boolean default false
) returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
begin
  insert into public.rep_blocked_attempts (
    rep_id, dealer_user_id, dealer_email, dealer_name,
    match_reason, path, contract_id, is_test
  ) values (
    p_rep_id, p_dealer_user_id,
    public.rep_effective_dealer_email(p_dealer_user_id, p_dealer_email),
    p_dealer_name, p_match_reason, p_path, p_contract_id,
    coalesce(p_is_test, false)
  )
  returning id into v_id;
  return v_id;
end;
$$;

-- Log a blocked attempt against an existing contract, deriving
-- every field from the contract row itself. Used by the
-- confirmation preview and by rep-admin after a refused override.
-- Returns null (and logs nothing) when the contract is not found
-- or carries no identity match.
create or replace function public.rep_log_blocked_attempt_for_contract(
  p_contract_id uuid,
  p_path        text
) returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_c public.rep_contracts%rowtype;
  v_match text;
begin
  select * into v_c from public.rep_contracts where id = p_contract_id;
  if not found then
    return null;
  end if;
  v_match := public.rep_self_dealing_match(
    v_c.rep_id, v_c.dealer_user_id, null);
  if v_match is null then
    return null;
  end if;
  return public.rep_log_blocked_attempt(
    v_c.rep_id, v_c.dealer_user_id, null, v_c.dealer_name,
    v_match, p_path, v_c.id, v_c.is_test);
end;
$$;

-- ---------------------------------------------------------------------
-- Creation core. The 003 body with four changes:
--   1. two optional trailing parameters (the verified dealer email
--      the Edge caller holds, and which path is calling) — the
--      6-argument form is dropped; the wrappers below pass all
--      eight, and no other caller exists;
--   2. the self-dealing check, before the slot and window checks:
--      an identity match with no covering affiliation approval is
--      logged and refused with the outcome 'self_dealing_blocked'.
--      The refusal happens before any insert, so — like every
--      other failed outcome — it stamps nothing discarded;
--   3. the live-row checks ignore voided rows (they freed the
--      slot), matching the index predicate above;
--   4. a contract created under an affiliation approval carries
--      the approval's id.
-- ---------------------------------------------------------------------

drop function if exists public.rep_contract_create_core(
  uuid, uuid, text, timestamptz, boolean, timestamptz);

create or replace function public.rep_contract_create_core(
  p_rep_id               uuid,
  p_dealer_user_id       uuid,
  p_dealer_name          text,
  p_dealer_registered_at timestamptz,
  p_is_test              boolean default false,
  p_contract_ts          timestamptz default null,
  p_dealer_email         text default null,
  p_source               text default 'create_core'
) returns table (
  outcome text, id uuid, created_at timestamptz,
  verification_token text, verification_code text,
  confirm_token text, confirm_expires_at timestamptz,
  existing_expires_at timestamptz
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_rep public.reps%rowtype;
  v_ts timestamptz := coalesce(p_contract_ts, now());
  v_live public.rep_contracts%rowtype;
  v_id uuid;
  v_vtoken text;
  v_code text;
  v_ctoken text;
  v_expires timestamptz := v_ts + interval '7 days';
  v_match text;
  v_approval uuid;
begin
  select * into v_rep from public.reps where reps.id = p_rep_id;
  if not found then
    return query select 'rep_not_found'::text, null::uuid, null::timestamptz,
                        null::text, null::text, null::text,
                        null::timestamptz, null::timestamptz;
    return;
  end if;
  if v_rep.status <> 'active' then
    return query select 'rep_inactive'::text, null::uuid, null::timestamptz,
                        null::text, null::text, null::text,
                        null::timestamptz, null::timestamptz;
    return;
  end if;

  -- Self-dealing guard. The approval is looked up for every
  -- creation (it is stamped on the contract when one covers the
  -- pair); the block fires only on an identity match the approval
  -- does not cover.
  v_approval := public.rep_affiliation_approval_for(
    p_rep_id, p_dealer_user_id, p_dealer_email, null);
  v_match := public.rep_self_dealing_match(
    p_rep_id, p_dealer_user_id, p_dealer_email);
  if v_match is not null and v_approval is null then
    perform public.rep_log_blocked_attempt(
      p_rep_id, p_dealer_user_id, p_dealer_email, p_dealer_name,
      v_match, p_source, null, v_rep.is_test);
    return query select 'self_dealing_blocked'::text, null::uuid,
                        null::timestamptz, null::text, null::text,
                        null::text, null::timestamptz, null::timestamptz;
    return;
  end if;

  perform public.rep_expire_pending(p_dealer_user_id);

  select * into v_live from public.rep_contracts
   where dealer_user_id = p_dealer_user_id
     and confirmation_status in ('pending_confirmation','confirmed')
     and ended_at is null
     and voided_at is null
   limit 1;
  if found then
    if v_live.confirmation_status = 'confirmed' then
      return query select 'already_credited'::text, null::uuid,
                          null::timestamptz, null::text, null::text,
                          null::text, null::timestamptz, null::timestamptz;
    else
      return query select 'pending_exists'::text, null::uuid,
                          null::timestamptz, null::text, null::text,
                          null::text, null::timestamptz,
                          v_live.confirm_expires_at;
    end if;
    return;
  end if;

  if not public.rep_contract_credit_ok(v_ts, p_dealer_registered_at) then
    return query select 'outside_window'::text, null::uuid,
                        null::timestamptz, null::text, null::text,
                        null::text, null::timestamptz, null::timestamptz;
    return;
  end if;

  v_id := gen_random_uuid();
  v_vtoken := encode(gen_random_bytes(18), 'hex');
  v_code := 'AL-' || upper(substr(md5(v_id::text), 1, 6));
  v_ctoken := encode(gen_random_bytes(24), 'hex');
  begin
    insert into public.rep_contracts (
      id, created_at, rep_id, dealer_user_id, dealer_name,
      dealer_registered_at, verification_token, verification_code,
      confirmation_status, confirm_token, confirm_expires_at, is_test,
      affiliation_approval_id
    ) values (
      v_id, v_ts, p_rep_id, p_dealer_user_id, p_dealer_name,
      p_dealer_registered_at, v_vtoken, v_code,
      'pending_confirmation', v_ctoken, v_expires,
      coalesce(p_is_test, false), v_approval
    );
  exception when unique_violation then
    -- Lost a race between the check above and the insert. Report the
    -- same outcomes the check would have produced.
    select * into v_live from public.rep_contracts
     where dealer_user_id = p_dealer_user_id
       and confirmation_status in ('pending_confirmation','confirmed')
       and ended_at is null
       and voided_at is null
     limit 1;
    if found and v_live.confirmation_status = 'pending_confirmation' then
      return query select 'pending_exists'::text, null::uuid,
                          null::timestamptz, null::text, null::text,
                          null::text, null::timestamptz,
                          v_live.confirm_expires_at;
    else
      return query select 'already_credited'::text, null::uuid,
                          null::timestamptz, null::text, null::text,
                          null::text, null::timestamptz, null::timestamptz;
    end if;
    return;
  end;

  -- The new contract exists. Every earlier contract for this
  -- dealership is now discarded, pointing at this one. (003's
  -- stamping, unchanged: it sits after the insert, on the created
  -- path only, so the self-dealing refusal above marks nothing.)
  update public.rep_contracts c
     set discarded_at = v_ts,
         superseded_by_contract_id = v_id,
         superseded_by_code = v_code
   where c.dealer_user_id = p_dealer_user_id
     and c.id <> v_id
     and c.discarded_at is null;

  return query select 'created'::text, v_id, v_ts, v_vtoken, v_code,
                      v_ctoken, v_expires, null::timestamptz;
end;
$$;

-- rep_create_contract keeps its shipped error behavior for its
-- existing callers (Owner tab form, contract generation library)
-- and gains one optional trailing parameter, the verified dealer
-- email, which rep-admin supplies from the account record. The new
-- outcome becomes a plain refusal those callers already surface.
drop function if exists public.rep_create_contract(
  uuid, uuid, text, timestamptz, boolean, timestamptz);

create or replace function public.rep_create_contract(
  p_rep_id              uuid,
  p_dealer_user_id      uuid,
  p_dealer_name         text,
  p_dealer_registered_at timestamptz,
  p_is_test             boolean default false,
  p_contract_ts         timestamptz default null,
  p_dealer_email        text default null
) returns table (
  id uuid, created_at timestamptz, verification_token text, verification_code text
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_core record;
begin
  select * into v_core from public.rep_contract_create_core(
    p_rep_id, p_dealer_user_id, p_dealer_name, p_dealer_registered_at,
    p_is_test, p_contract_ts, p_dealer_email, 'owner_form');
  if v_core.outcome = 'created' then
    return query select v_core.id, v_core.created_at,
                        v_core.verification_token, v_core.verification_code;
    return;
  elsif v_core.outcome = 'rep_not_found' then
    raise exception 'rep not found';
  elsif v_core.outcome = 'rep_inactive' then
    raise exception 'rep is not active';
  elsif v_core.outcome = 'outside_window' then
    raise exception 'contract date must be the day of the dealership registration or the day before';
  elsif v_core.outcome = 'pending_exists' then
    raise exception 'this dealership already has a contract awaiting dealer confirmation';
  elsif v_core.outcome = 'self_dealing_blocked' then
    raise exception 'a sales representative cannot be credited on their own account: the dealership account belongs to this rep';
  else
    raise exception 'this dealership already has a contract with a rep';
  end if;
end;
$$;

-- The registration wrapper gains the same optional email (the
-- rep-register Edge Function passes the signed-in dealer's own
-- verified email). The core's outcomes flow through unchanged, so a
-- self-dealing refusal comes back as the outcome
-- 'self_dealing_blocked' with no contract and no confirmation link,
-- and registration itself never breaks.
drop function if exists public.rep_register_contract(
  uuid, text, text, timestamptz, boolean, boolean);

create or replace function public.rep_register_contract(
  p_dealer_user_id       uuid,
  p_signup_token         text,
  p_dealer_name          text,
  p_dealer_registered_at timestamptz,
  p_dealer_confirmed     boolean default false,
  p_is_test              boolean default false,
  p_dealer_email         text default null
) returns table (
  outcome text, contract_id uuid, verification_code text,
  confirm_token text, confirm_expires_at timestamptz
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_rep public.reps%rowtype;
  v_core record;
begin
  select * into v_rep from public.reps
   where signup_token = p_signup_token;
  if not found then
    return query select 'invalid_token'::text, null::uuid, null::text,
                        null::text, null::timestamptz;
    return;
  end if;
  if v_rep.status <> 'active' then
    return query select 'rep_inactive'::text, null::uuid, null::text,
                        null::text, null::timestamptz;
    return;
  end if;

  select * into v_core from public.rep_contract_create_core(
    v_rep.id, p_dealer_user_id, p_dealer_name, p_dealer_registered_at,
    p_is_test, null, p_dealer_email, 'registration');

  if v_core.outcome = 'created' and coalesce(p_dealer_confirmed, false) then
    update public.rep_contracts
       set confirmation_status = 'confirmed',
           confirmation_decided_at = now(),
           confirmation_channel = 'registration'
     where id = v_core.id;
    return query select 'confirmed'::text, v_core.id,
                        v_core.verification_code, v_core.confirm_token,
                        v_core.confirm_expires_at;
    return;
  end if;

  return query select v_core.outcome, v_core.id, v_core.verification_code,
                      v_core.confirm_token,
                      coalesce(v_core.confirm_expires_at,
                               v_core.existing_expires_at);
end;
$$;

-- ---------------------------------------------------------------------
-- Dealer confirmation preview. The 003 body (with its discarded
-- columns) plus one duty: when the page opens on a live pending
-- contract that is self-matched with no covering approval, the
-- attempt is logged here — once per contract — because the
-- confirmation function below refuses by raising, and a raise
-- would roll back any log written in its own statement. The page
-- always previews before it can confirm, so the refusal is always
-- preceded by this record.
-- ---------------------------------------------------------------------

drop function if exists public.rep_confirm_preview(text);

create or replace function public.rep_confirm_preview(p_token text)
returns table (
  rep_name text, dealer_name text, contract_created_at timestamptz,
  confirmation_status text, confirm_expires_at timestamptz,
  discarded_at timestamptz, superseded_by_code text
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
  v_c public.rep_contracts%rowtype;
begin
  select c.id into v_id from public.rep_contracts c
   where c.confirm_token = p_token;
  if not found then
    return;
  end if;
  perform public.rep_expire_pending(
    (select dealer_user_id from public.rep_contracts where id = v_id));
  select * into v_c from public.rep_contracts where id = v_id;
  if public.rep_contract_effective_status(
       v_c.confirmation_status, v_c.confirm_expires_at)
       = 'pending_confirmation'
     and v_c.discarded_at is null
     and v_c.voided_at is null
     and public.rep_self_dealing_match(
           v_c.rep_id, v_c.dealer_user_id, null) is not null
     and public.rep_affiliation_approval_for(
           v_c.rep_id, v_c.dealer_user_id, null, v_c.created_at) is null
     and not exists (
       select 1 from public.rep_blocked_attempts
        where contract_id = v_c.id and path = 'confirm_link') then
    perform public.rep_log_blocked_attempt_for_contract(
      v_c.id, 'confirm_link');
  end if;
  return query
    select r.full_name, v_c.dealer_name, v_c.created_at,
           public.rep_contract_effective_status(
             v_c.confirmation_status, v_c.confirm_expires_at),
           v_c.confirm_expires_at,
           v_c.discarded_at, v_c.superseded_by_code
    from public.reps r
    where r.id = v_c.rep_id;
end;
$$;

-- ---------------------------------------------------------------------
-- Dealer confirmation by link. The 003 body with two guards added
-- after its discarded guard: a voided contract can no longer be
-- decided at all, and a 'confirmed' decision on a contract whose
-- dealer account is the rep himself — with no affiliation approval
-- recorded before the contract was made — is refused and logged.
-- The checks sit after the pending-status check, so they fire only
-- on a live decision moment, never on a stale link.
-- ---------------------------------------------------------------------

create or replace function public.rep_confirm_contract(
  p_token text,
  p_decision text
) returns table (confirmation_status text)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_c public.rep_contracts%rowtype;
  v_match text;
begin
  if p_decision not in ('confirmed','declined') then
    raise exception 'decision must be confirmed or declined';
  end if;
  select * into v_c from public.rep_contracts
   where confirm_token = p_token;
  if not found then
    raise exception 'confirmation link not recognized';
  end if;
  perform public.rep_expire_pending(v_c.dealer_user_id);
  select * into v_c from public.rep_contracts where id = v_c.id;
  if v_c.discarded_at is not null then
    raise exception 'this contract has been replaced by a newer contract and can no longer be confirmed or declined';
  end if;
  if v_c.voided_at is not null then
    raise exception 'this contract has been voided and can no longer be confirmed or declined';
  end if;
  if v_c.confirmation_status <> 'pending_confirmation' then
    raise exception 'this contract is no longer awaiting confirmation';
  end if;
  if p_decision = 'confirmed' then
    v_match := public.rep_self_dealing_match(
      v_c.rep_id, v_c.dealer_user_id, null);
    if v_match is not null
       and public.rep_affiliation_approval_for(
             v_c.rep_id, v_c.dealer_user_id, null, v_c.created_at) is null then
      -- No log write here: this raise would roll it back with the
      -- rest of the statement. rep_confirm_preview already logged
      -- the attempt when the dealer opened this page.
      raise exception 'this contract cannot be confirmed: the dealership account belongs to the sales representative named on it';
    end if;
  end if;
  update public.rep_contracts
     set confirmation_status = p_decision,
         confirmation_decided_at = now(),
         confirmation_channel = 'link'
   where id = v_c.id;
  return query select p_decision;
end;
$$;

-- ---------------------------------------------------------------------
-- Owner override. The 003 body with the same two guards: voided
-- contracts cannot be settled, and an override confirming a
-- self-matched contract with no pre-contract approval is refused
-- and logged. (The agreement makes such a contract void; the
-- owner's tools for it are Void below, plus a fresh contract once
-- the pair is approved.)
-- ---------------------------------------------------------------------

create or replace function public.rep_owner_set_confirmation(
  p_contract_id uuid,
  p_decision text,
  p_note text,
  p_owner_id uuid
) returns table (confirmation_status text)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_c public.rep_contracts%rowtype;
  v_match text;
begin
  if p_decision not in ('confirmed','declined') then
    raise exception 'decision must be confirmed or declined';
  end if;
  if coalesce(trim(p_note), '') = '' then
    raise exception 'a note is required for an owner override';
  end if;
  select * into v_c from public.rep_contracts where id = p_contract_id;
  if not found then
    raise exception 'contract not found';
  end if;
  perform public.rep_expire_pending(v_c.dealer_user_id);
  select * into v_c from public.rep_contracts where id = p_contract_id;
  if v_c.discarded_at is not null then
    raise exception 'this contract has been discarded (replaced by a newer contract) and can no longer be settled';
  end if;
  if v_c.voided_at is not null then
    raise exception 'this contract has been voided and can no longer be settled';
  end if;
  if v_c.confirmation_status not in ('pending_confirmation','expired') then
    raise exception 'this contract is no longer awaiting confirmation';
  end if;
  if p_decision = 'confirmed' then
    v_match := public.rep_self_dealing_match(
      v_c.rep_id, v_c.dealer_user_id, null);
    if v_match is not null
       and public.rep_affiliation_approval_for(
             v_c.rep_id, v_c.dealer_user_id, null, v_c.created_at) is null then
      -- No log write here either (a raise rolls back its own
      -- statement): rep-admin logs the refused override in a
      -- follow-up call, via rep_log_blocked_attempt_for_contract.
      raise exception 'this contract cannot be confirmed: the dealership account belongs to the sales representative named on it. Record an affiliation approval for the pair first, or void this contract.';
    end if;
  end if;
  update public.rep_contracts
     set confirmation_status = p_decision,
         confirmation_decided_at = now(),
         confirmation_channel = 'owner',
         override_by = p_owner_id,
         override_at = now(),
         override_note = trim(p_note)
   where id = p_contract_id;
  return query select p_decision;
end;
$$;

-- ---------------------------------------------------------------------
-- Void. The owner's remedy for a contract that should never pay:
-- a flagged self-dealing contract, or any contract the owner rules
-- void under the agreement. A note is REQUIRED and the stamp
-- (who, when, note) stays on the record. The stamp is final, like
-- 003's ended stamp: an already-voided contract refuses a second
-- stamp. Voiding does not touch the lifecycle or confirmation
-- status, so it composes with the discarded and ended stamps.
-- ---------------------------------------------------------------------

create or replace function public.rep_owner_void_contract(
  p_contract_id uuid,
  p_note        text,
  p_owner_id    uuid
) returns table (voided_at timestamptz)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_c public.rep_contracts%rowtype;
  v_now timestamptz := now();
begin
  if coalesce(trim(p_note), '') = '' then
    raise exception 'a note is required to void a contract';
  end if;
  select * into v_c from public.rep_contracts where id = p_contract_id;
  if not found then
    raise exception 'contract not found';
  end if;
  if v_c.voided_at is not null then
    raise exception 'this contract is already voided';
  end if;
  update public.rep_contracts
     set voided_at = v_now,
         voided_by = p_owner_id,
         void_note = trim(p_note)
   where id = p_contract_id;
  return query select v_now;
end;
$$;

-- ---------------------------------------------------------------------
-- Affiliation approvals: owner writes.
-- ---------------------------------------------------------------------

create or replace function public.rep_owner_create_affiliation_approval(
  p_rep_id         uuid,
  p_dealer_user_id uuid,
  p_dealer_email   text,
  p_note           text,
  p_owner_id       uuid,
  p_is_test        boolean default false
) returns table (id uuid, created_at timestamptz)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
  v_now timestamptz := now();
  v_email text := public.rep_norm_email(p_dealer_email);
begin
  if not exists (select 1 from public.reps where reps.id = p_rep_id) then
    raise exception 'rep not found';
  end if;
  if p_dealer_user_id is null and v_email is null then
    raise exception 'the approval must name the dealership account or its email';
  end if;
  if coalesce(trim(p_note), '') = '' then
    raise exception 'a note describing the disclosed affiliation is required';
  end if;
  insert into public.rep_affiliation_approvals (
    rep_id, dealer_user_id, dealer_email, disclosure_note,
    approved_by, is_test, created_at
  ) values (
    p_rep_id, p_dealer_user_id, v_email, trim(p_note),
    p_owner_id, coalesce(p_is_test, false), v_now
  )
  returning rep_affiliation_approvals.id into v_id;
  return query select v_id, v_now;
end;
$$;

create or replace function public.rep_owner_revoke_affiliation_approval(
  p_id       uuid,
  p_owner_id uuid
) returns table (revoked_at timestamptz)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_now timestamptz := now();
  v_existing timestamptz;
begin
  select appr.revoked_at into v_existing
    from public.rep_affiliation_approvals appr where appr.id = p_id;
  if not found then
    raise exception 'approval not found';
  end if;
  if v_existing is not null then
    raise exception 'this approval is already revoked';
  end if;
  update public.rep_affiliation_approvals
     set revoked_at = v_now, revoked_by = p_owner_id
   where id = p_id;
  return query select v_now;
end;
$$;

-- ---------------------------------------------------------------------
-- Owner reads: blocked attempts and affiliation approvals.
-- ---------------------------------------------------------------------

create or replace function public.rep_owner_list_blocked_attempts()
returns table (
  id uuid, created_at timestamptz, rep_id uuid, rep_name text,
  dealer_user_id uuid, dealer_email text, dealer_name text,
  match_reason text, path text, contract_id uuid, is_test boolean
)
language sql
security definer
set search_path = public, extensions
as $$
  select t.id, t.created_at, t.rep_id, r.full_name,
         t.dealer_user_id, t.dealer_email, t.dealer_name,
         t.match_reason, t.path, t.contract_id, t.is_test
  from public.rep_blocked_attempts t
  left join public.reps r on r.id = t.rep_id
  order by t.created_at desc;
$$;

create or replace function public.rep_owner_list_affiliation_approvals()
returns table (
  id uuid, created_at timestamptz, rep_id uuid, rep_name text,
  dealer_user_id uuid, dealer_email text, disclosure_note text,
  approved_by uuid, revoked_at timestamptz, revoked_by uuid,
  is_test boolean
)
language sql
security definer
set search_path = public, extensions
as $$
  select a.id, a.created_at, a.rep_id, r.full_name,
         a.dealer_user_id, a.dealer_email, a.disclosure_note,
         a.approved_by, a.revoked_at, a.revoked_by, a.is_test
  from public.rep_affiliation_approvals a
  join public.reps r on r.id = a.rep_id
  order by a.created_at desc;
$$;

-- ---------------------------------------------------------------------
-- Owner contract list. The 003 body with the void stamp and the
-- affiliation flag appended (existing column order preserved).
-- The flag is computed from the signals the held data supports:
--   dealer_email_matches_rep          the identity match itself
--                                     (legacy rows, or a match that
--                                     appeared after creation)
--   dealer_name_matches_rep           the dealership name on the
--                                     contract equals the rep's
--                                     own name, normalized
--   dealer_email_matches_rep_payout   the dealer account's email
--                                     equals the payout PayPal
--                                     email on the rep's
--                                     application
-- A covering approval (stamped on the contract at creation, or a
-- live approval for the pair) suppresses the flag: a disclosed,
-- approved affiliation is not a review item. Email domain alone is
-- never a signal.
-- ---------------------------------------------------------------------

drop function if exists public.rep_owner_list_contracts();

create or replace function public.rep_owner_list_contracts()
returns table (
  id uuid, created_at timestamptz, rep_id uuid, rep_name text,
  dealer_user_id uuid, dealer_name text, dealer_registered_at timestamptz,
  verification_code text, status text, is_test boolean,
  confirmation_status text, confirm_expires_at timestamptz,
  confirmation_decided_at timestamptz, confirmation_channel text,
  override_by uuid, override_at timestamptz, override_note text,
  discarded_at timestamptz, superseded_by_code text,
  ended_at timestamptz, ended_reason text,
  voided_at timestamptz, void_note text,
  affiliation_flag boolean, affiliation_reasons text[]
)
language sql
security definer
set search_path = public, extensions
as $$
  select c.id, c.created_at, c.rep_id, r.full_name,
         c.dealer_user_id, c.dealer_name, c.dealer_registered_at,
         c.verification_code, c.status, c.is_test,
         public.rep_contract_effective_status(
           c.confirmation_status, c.confirm_expires_at),
         c.confirm_expires_at, c.confirmation_decided_at,
         c.confirmation_channel, c.override_by, c.override_at,
         c.override_note,
         c.discarded_at, c.superseded_by_code,
         c.ended_at, c.ended_reason,
         c.voided_at, c.void_note,
         (sig.reasons is not null
          and c.affiliation_approval_id is null
          and public.rep_affiliation_approval_for(
                c.rep_id, c.dealer_user_id,
                de.dealer_email, null) is null),
         sig.reasons
  from public.rep_contracts c
  join public.reps r on r.id = c.rep_id
  left join public.rep_applications a on a.id = r.application_id
  cross join lateral (
    select public.rep_dealer_account_email(c.dealer_user_id) as dealer_email
  ) de
  cross join lateral (
    select case when array_length(raw, 1) is null then null else raw end
             as reasons
    from (
      select array_remove(array[
        case when de.dealer_email is not null
                  and (de.dealer_email = public.rep_norm_email(r.email)
                       or de.dealer_email = public.rep_norm_email(a.email))
             then 'dealer_email_matches_rep' end,
        case when public.rep_norm_name(c.dealer_name)
                    = public.rep_norm_name(r.full_name)
             then 'dealer_name_matches_rep' end,
        case when de.dealer_email is not null
                  and de.dealer_email = public.rep_norm_email(a.paypal_email)
             then 'dealer_email_matches_rep_payout' end
      ], null) as raw
    ) parts
  ) sig
  order by c.created_at desc;
$$;

-- ---------------------------------------------------------------------
-- Credited accounts for one rep: the 003 list plus the void term.
-- A voided contract earns nothing, ever; this is the list payout
-- statements are built from, so the exclusion here is the payout
-- exclusion. Statements already issued for earlier periods are not
-- recomputed by this change.
-- ---------------------------------------------------------------------

create or replace function public.rep_rep_credited_contracts(p_rep_id uuid)
returns setof public.rep_contracts
language sql
security definer
set search_path = public, extensions
as $$
  select * from public.rep_contracts
   where rep_id = p_rep_id
     and confirmation_status = 'confirmed'
     and status = 'active'
     and ended_at is null
     and discarded_at is null
     and voided_at is null
   order by created_at;
$$;

-- ---------------------------------------------------------------------
-- Public verification gains the void stamp, so the verify page and
-- the printed contract can tell the same story as the record.
-- (The note itself is owner-side and is not returned here.)
-- Return type grows: drop and recreate from the 003 version.
-- ---------------------------------------------------------------------

drop function if exists public.rep_verify_contract(text);

create or replace function public.rep_verify_contract(p_token text)
returns table (
  verification_code text, rep_name text, dealer_name text,
  contract_created_at timestamptz, dealer_registered_at timestamptz,
  status text, confirmation_status text,
  discarded_at timestamptz, superseded_by_code text,
  superseded_by_token text, superseded_created_at timestamptz,
  ended_at timestamptz, ended_reason text,
  voided_at timestamptz
)
language sql
security definer
set search_path = public, extensions
as $$
  select c.verification_code, r.full_name, c.dealer_name,
         c.created_at, c.dealer_registered_at, c.status,
         public.rep_contract_effective_status(
           c.confirmation_status, c.confirm_expires_at),
         c.discarded_at, c.superseded_by_code,
         s.verification_token, s.created_at,
         c.ended_at, c.ended_reason,
         c.voided_at
  from public.rep_contracts c
  join public.reps r on r.id = c.rep_id
  left join public.rep_contracts s on s.id = c.superseded_by_contract_id
  where c.verification_token = p_token;
$$;

-- ---------------------------------------------------------------------
-- Test cleanup grows two kinds, following the 002 pattern, so the
-- sanctioned delete path alone can remove a test run's guard rows.
-- Deleting a test contract first unlinks any test attempt logged
-- against it; deleting a test rep first removes that rep's test
-- attempts and test approvals. A non-test row at any step refuses,
-- exactly as before.
-- ---------------------------------------------------------------------

create or replace function public.rep_delete_test_record(
  p_kind text,
  p_id uuid
) returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_is_test boolean;
  v_rep_id uuid;
begin
  if p_kind = 'application' then
    select is_test into v_is_test from public.rep_applications where id = p_id;
    if not found then raise exception 'application not found'; end if;
    if not v_is_test then raise exception 'only test records can be deleted'; end if;
    select id into v_rep_id from public.reps where application_id = p_id;
    if v_rep_id is not null then
      if not (select is_test from public.reps where id = v_rep_id) then
        raise exception 'only test records can be deleted';
      end if;
      if exists (select 1 from public.rep_contracts where rep_id = v_rep_id) then
        raise exception 'delete this rep''s test contracts first';
      end if;
      if exists (select 1 from public.rep_blocked_attempts
                  where rep_id = v_rep_id and not is_test) then
        raise exception 'only test records can be deleted';
      end if;
      delete from public.rep_blocked_attempts where rep_id = v_rep_id;
      if exists (select 1 from public.rep_affiliation_approvals
                  where rep_id = v_rep_id and not is_test) then
        raise exception 'only test records can be deleted';
      end if;
      delete from public.rep_affiliation_approvals where rep_id = v_rep_id;
      update public.rep_applications set rep_id = null where id = p_id;
      delete from public.reps where id = v_rep_id;
    end if;
    delete from public.rep_applications where id = p_id;
  elsif p_kind = 'contract' then
    select is_test into v_is_test from public.rep_contracts where id = p_id;
    if not found then raise exception 'contract not found'; end if;
    if not v_is_test then raise exception 'only test records can be deleted'; end if;
    if exists (select 1 from public.rep_blocked_attempts
                where contract_id = p_id and not is_test) then
      raise exception 'only test records can be deleted';
    end if;
    delete from public.rep_blocked_attempts where contract_id = p_id;
    delete from public.rep_contracts where id = p_id;
  elsif p_kind = 'rep' then
    select is_test into v_is_test from public.reps where id = p_id;
    if not found then raise exception 'rep not found'; end if;
    if not v_is_test then raise exception 'only test records can be deleted'; end if;
    if exists (select 1 from public.rep_contracts where rep_id = p_id) then
      raise exception 'delete this rep''s test contracts first';
    end if;
    if exists (select 1 from public.rep_blocked_attempts
                where rep_id = p_id and not is_test) then
      raise exception 'only test records can be deleted';
    end if;
    delete from public.rep_blocked_attempts where rep_id = p_id;
    if exists (select 1 from public.rep_affiliation_approvals
                where rep_id = p_id and not is_test) then
      raise exception 'only test records can be deleted';
    end if;
    delete from public.rep_affiliation_approvals where rep_id = p_id;
    update public.rep_applications set rep_id = null where rep_id = p_id;
    delete from public.reps where id = p_id;
  elsif p_kind = 'approval' then
    select is_test into v_is_test from public.rep_affiliation_approvals
     where id = p_id;
    if not found then raise exception 'approval not found'; end if;
    if not v_is_test then raise exception 'only test records can be deleted'; end if;
    if exists (select 1 from public.rep_contracts
                where affiliation_approval_id = p_id) then
      raise exception 'delete the contracts recorded under this approval first';
    end if;
    delete from public.rep_affiliation_approvals where id = p_id;
  elsif p_kind = 'attempt' then
    select is_test into v_is_test from public.rep_blocked_attempts
     where id = p_id;
    if not found then raise exception 'attempt not found'; end if;
    if not v_is_test then raise exception 'only test records can be deleted'; end if;
    delete from public.rep_blocked_attempts where id = p_id;
  else
    raise exception 'kind must be application, contract, rep, approval, or attempt';
  end if;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- Grants. Same posture as 001, 002, and 003: EXECUTE is revoked
-- from PUBLIC on everything new or touched, anon and authenticated
-- keep only the genuinely public functions (verify, confirm preview
-- and decision), and owner / service functions are service_role
-- only, with the explicit anon and authenticated revokes the
-- production default privileges require. Dropped-and-recreated
-- functions lose their grants at the drop, so theirs are restated
-- in full.
-- ---------------------------------------------------------------------

revoke execute on function public.rep_norm_email(text) from public;
revoke execute on function public.rep_norm_name(text) from public;
revoke execute on function public.rep_dealer_account_email(uuid) from public;
revoke execute on function public.rep_effective_dealer_email(uuid, text) from public;
revoke execute on function public.rep_self_dealing_match(uuid, uuid, text) from public;
revoke execute on function public.rep_affiliation_approval_for(uuid, uuid, text, timestamptz) from public;
revoke execute on function public.rep_log_blocked_attempt(uuid, uuid, text, text, text, text, uuid, boolean) from public;
revoke execute on function public.rep_log_blocked_attempt_for_contract(uuid, text) from public;
revoke execute on function public.rep_confirm_preview(text) from public;
revoke execute on function public.rep_contract_create_core(uuid, uuid, text, timestamptz, boolean, timestamptz, text, text) from public;
revoke execute on function public.rep_create_contract(uuid, uuid, text, timestamptz, boolean, timestamptz, text) from public;
revoke execute on function public.rep_register_contract(uuid, text, text, timestamptz, boolean, boolean, text) from public;
revoke execute on function public.rep_confirm_contract(text, text) from public;
revoke execute on function public.rep_owner_set_confirmation(uuid, text, text, uuid) from public;
revoke execute on function public.rep_owner_void_contract(uuid, text, uuid) from public;
revoke execute on function public.rep_owner_create_affiliation_approval(uuid, uuid, text, text, uuid, boolean) from public;
revoke execute on function public.rep_owner_revoke_affiliation_approval(uuid, uuid) from public;
revoke execute on function public.rep_owner_list_blocked_attempts() from public;
revoke execute on function public.rep_owner_list_affiliation_approvals() from public;
revoke execute on function public.rep_owner_list_contracts() from public;
revoke execute on function public.rep_rep_credited_contracts(uuid) from public;
revoke execute on function public.rep_verify_contract(text) from public;
revoke execute on function public.rep_delete_test_record(text, uuid) from public;

grant execute on function public.rep_confirm_contract(text, text) to anon, authenticated;
grant execute on function public.rep_confirm_preview(text) to anon, authenticated;
grant execute on function public.rep_verify_contract(text) to anon, authenticated;
grant execute on function public.rep_norm_email(text) to service_role;
grant execute on function public.rep_norm_name(text) to service_role;
grant execute on function public.rep_dealer_account_email(uuid) to service_role;
grant execute on function public.rep_effective_dealer_email(uuid, text) to service_role;
grant execute on function public.rep_self_dealing_match(uuid, uuid, text) to service_role;
grant execute on function public.rep_affiliation_approval_for(uuid, uuid, text, timestamptz) to service_role;
grant execute on function public.rep_log_blocked_attempt(uuid, uuid, text, text, text, text, uuid, boolean) to service_role;
grant execute on function public.rep_log_blocked_attempt_for_contract(uuid, text) to service_role;
grant execute on function public.rep_contract_create_core(uuid, uuid, text, timestamptz, boolean, timestamptz, text, text) to service_role;
grant execute on function public.rep_create_contract(uuid, uuid, text, timestamptz, boolean, timestamptz, text) to service_role;
grant execute on function public.rep_register_contract(uuid, text, text, timestamptz, boolean, boolean, text) to service_role;
grant execute on function public.rep_owner_set_confirmation(uuid, text, text, uuid) to service_role;
grant execute on function public.rep_owner_void_contract(uuid, text, uuid) to service_role;
grant execute on function public.rep_owner_create_affiliation_approval(uuid, uuid, text, text, uuid, boolean) to service_role;
grant execute on function public.rep_owner_revoke_affiliation_approval(uuid, uuid) to service_role;
grant execute on function public.rep_owner_list_blocked_attempts() to service_role;
grant execute on function public.rep_owner_list_affiliation_approvals() to service_role;
grant execute on function public.rep_owner_list_contracts() to service_role;
grant execute on function public.rep_rep_credited_contracts(uuid) to service_role;
grant execute on function public.rep_delete_test_record(text, uuid) to service_role;

revoke execute on function public.rep_norm_email(text) from anon, authenticated;
revoke execute on function public.rep_norm_name(text) from anon, authenticated;
revoke execute on function public.rep_dealer_account_email(uuid) from anon, authenticated;
revoke execute on function public.rep_effective_dealer_email(uuid, text) from anon, authenticated;
revoke execute on function public.rep_self_dealing_match(uuid, uuid, text) from anon, authenticated;
revoke execute on function public.rep_affiliation_approval_for(uuid, uuid, text, timestamptz) from anon, authenticated;
revoke execute on function public.rep_log_blocked_attempt(uuid, uuid, text, text, text, text, uuid, boolean) from anon, authenticated;
revoke execute on function public.rep_log_blocked_attempt_for_contract(uuid, text) from anon, authenticated;
revoke execute on function public.rep_contract_create_core(uuid, uuid, text, timestamptz, boolean, timestamptz, text, text) from anon, authenticated;
revoke execute on function public.rep_create_contract(uuid, uuid, text, timestamptz, boolean, timestamptz, text) from anon, authenticated;
revoke execute on function public.rep_register_contract(uuid, text, text, timestamptz, boolean, boolean, text) from anon, authenticated;
revoke execute on function public.rep_owner_set_confirmation(uuid, text, text, uuid) from anon, authenticated;
revoke execute on function public.rep_owner_void_contract(uuid, text, uuid) from anon, authenticated;
revoke execute on function public.rep_owner_create_affiliation_approval(uuid, uuid, text, text, uuid, boolean) from anon, authenticated;
revoke execute on function public.rep_owner_revoke_affiliation_approval(uuid, uuid) from anon, authenticated;
revoke execute on function public.rep_owner_list_blocked_attempts() from anon, authenticated;
revoke execute on function public.rep_owner_list_affiliation_approvals() from anon, authenticated;
revoke execute on function public.rep_owner_list_contracts() from anon, authenticated;
revoke execute on function public.rep_rep_credited_contracts(uuid) from anon, authenticated;
revoke execute on function public.rep_delete_test_record(text, uuid) from anon, authenticated;
