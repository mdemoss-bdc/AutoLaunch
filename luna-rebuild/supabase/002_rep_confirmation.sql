-- =====================================================================
-- AutoLaunch Sales Rep Program: dealer confirmation (CANDIDATE, not
-- applied to production). Ship step: run this file once against the
-- production database AFTER 001_rep_program.sql (the shipped file at
-- repo HEAD, including its two ship-time additions, which this delta
-- preserves and builds on).
--
-- Why: the QR code and server timestamp prove a contract is authentic
-- and not backdated, but they do not prove WHICH rep made the sale
-- when two reps approach the same dealership. Under the shipped rules
-- the first contract to land wins the slot. This delta makes the
-- dealership itself the confirming party:
--
--  * A created contract starts as pending_confirmation. Credit
--    (payout eligibility) attaches only to confirmed contracts.
--  * The dealer confirms or declines through a public page reached
--    by an unguessable single-purpose confirmation token, or during
--    registration (channel recorded either way).
--  * A pending contract expires 7 days after creation if the dealer
--    never answers. Expiry is evaluated lazily inside the functions
--    that read or create contracts (no cron needed).
--  * One LIVE contract per dealership: pending (not expired) or
--    confirmed. Declined and expired contracts free the store.
--  * A second rep creating while a live pending contract exists gets
--    a distinct pending_exists outcome carrying only the expiry time.
--    Nothing about the other rep is returned.
--  * The owner can override (confirm or decline) from the Owner tab,
--    but only with a note, and the override is recorded on the row.
--
-- Also folded in: rep_delete_test_record now clears the application
-- and rep cross-reference itself, so test cleanup no longer needs a
-- manual UPDATE between sanctioned deletes (ship-report follow-up).
-- =====================================================================

-- ---------------------------------------------------------------------
-- Columns. Existing rows are grandfathered to confirmed: they were
-- credited under the pre-confirmation rules (in production there are
-- no contract rows yet, so this is a formality there, but the delta
-- stays safe to run on any database that has some).
-- ---------------------------------------------------------------------

alter table public.rep_contracts
  add column if not exists confirmation_status text not null
    default 'pending_confirmation'
    check (confirmation_status in ('pending_confirmation','confirmed','declined','expired')),
  add column if not exists confirm_token text unique,
  add column if not exists confirm_expires_at timestamptz,
  add column if not exists confirmation_decided_at timestamptz,
  add column if not exists confirmation_channel text
    check (confirmation_channel in ('link','registration','owner')),
  add column if not exists override_by uuid,
  add column if not exists override_at timestamptz,
  add column if not exists override_note text;

update public.rep_contracts
   set confirmation_status = 'confirmed',
       confirmation_decided_at = created_at
 where confirmation_status = 'pending_confirmation';

update public.rep_contracts
   set confirm_token = encode(gen_random_bytes(24), 'hex')
 where confirm_token is null;

update public.rep_contracts
   set confirm_expires_at = created_at + interval '7 days'
 where confirm_expires_at is null;

-- ---------------------------------------------------------------------
-- One LIVE contract per dealership. The old index covered every row
-- ever; the partial index covers live rows only. A pending row whose
-- expiry has passed still carries the stored value
-- 'pending_confirmation' until something sweeps it, so every create
-- path sweeps the dealership's stale rows before inserting (below).
-- ---------------------------------------------------------------------

drop index if exists public.rep_contracts_one_per_dealer;

create unique index if not exists rep_contracts_one_live_per_dealer
  on public.rep_contracts (dealer_user_id)
  where confirmation_status in ('pending_confirmation','confirmed');

-- ---------------------------------------------------------------------
-- Lazy expiry. Effective status is computed on read so nothing ever
-- displays or pays on a stale pending row, and rep_expire_pending
-- persists the flip wherever a write path touches the dealership.
-- ---------------------------------------------------------------------

create or replace function public.rep_contract_effective_status(
  p_confirmation_status text,
  p_confirm_expires_at  timestamptz
) returns text
language sql
security definer
set search_path = public, extensions
as $$
  select case
    when p_confirmation_status = 'pending_confirmation'
     and p_confirm_expires_at is not null
     and now() > p_confirm_expires_at
    then 'expired'
    else p_confirmation_status
  end;
$$;

create or replace function public.rep_expire_pending(
  p_dealer_user_id uuid default null
) returns integer
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_count integer;
begin
  update public.rep_contracts
     set confirmation_status = 'expired'
   where confirmation_status = 'pending_confirmation'
     and confirm_expires_at is not null
     and now() > confirm_expires_at
     and (p_dealer_user_id is null or dealer_user_id = p_dealer_user_id);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------
-- Creation core. Every creation path (owner form, registration
-- wrapper) funnels through here so the race rules live in one place.
-- Outcomes instead of exceptions, because a failed attribution must
-- never break a dealership's registration:
--   created           a new pending contract exists
--   pending_exists    another live pending contract holds the slot;
--                     existing_expires_at is the only fact returned
--   already_credited  a confirmed contract already holds the slot
--   outside_window    contract date outside the credit window
--   rep_inactive      rep exists but is not active
--   rep_not_found     no such rep
-- ---------------------------------------------------------------------

create or replace function public.rep_contract_create_core(
  p_rep_id               uuid,
  p_dealer_user_id       uuid,
  p_dealer_name          text,
  p_dealer_registered_at timestamptz,
  p_is_test              boolean default false,
  p_contract_ts          timestamptz default null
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

  perform public.rep_expire_pending(p_dealer_user_id);

  select * into v_live from public.rep_contracts
   where dealer_user_id = p_dealer_user_id
     and confirmation_status in ('pending_confirmation','confirmed')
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
      confirmation_status, confirm_token, confirm_expires_at, is_test
    ) values (
      v_id, v_ts, p_rep_id, p_dealer_user_id, p_dealer_name,
      p_dealer_registered_at, v_vtoken, v_code,
      'pending_confirmation', v_ctoken, v_expires,
      coalesce(p_is_test, false)
    );
  exception when unique_violation then
    -- Lost a race between the check above and the insert. Report the
    -- same outcomes the check would have produced.
    select * into v_live from public.rep_contracts
     where dealer_user_id = p_dealer_user_id
       and confirmation_status in ('pending_confirmation','confirmed')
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
  return query select 'created'::text, v_id, v_ts, v_vtoken, v_code,
                      v_ctoken, v_expires, null::timestamptz;
end;
$$;

-- rep_create_contract keeps its shipped signature and its shipped
-- error behavior for the existing callers (Owner tab form, contract
-- generation). The new outcomes become the same refusals those
-- callers already surface.
create or replace function public.rep_create_contract(
  p_rep_id              uuid,
  p_dealer_user_id      uuid,
  p_dealer_name         text,
  p_dealer_registered_at timestamptz,
  p_is_test             boolean default false,
  p_contract_ts         timestamptz default null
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
    p_is_test, p_contract_ts);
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
  else
    raise exception 'this dealership already has a contract with a rep';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Dealer confirmation by link. The confirmation token is the
-- capability: 48 hex characters from gen_random_bytes, single
-- purpose, and the preview returns only what the confirm page shows
-- the dealer about their own contract (rep name, dealership name,
-- contract date, status, expiry). No other record data is exposed.
-- ---------------------------------------------------------------------

create or replace function public.rep_confirm_preview(p_token text)
returns table (
  rep_name text, dealer_name text, contract_created_at timestamptz,
  confirmation_status text, confirm_expires_at timestamptz
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
begin
  select c.id into v_id from public.rep_contracts c
   where c.confirm_token = p_token;
  if not found then
    return;
  end if;
  perform public.rep_expire_pending(
    (select dealer_user_id from public.rep_contracts where id = v_id));
  return query
    select r.full_name, c.dealer_name, c.created_at,
           public.rep_contract_effective_status(
             c.confirmation_status, c.confirm_expires_at),
           c.confirm_expires_at
    from public.rep_contracts c
    join public.reps r on r.id = c.rep_id
    where c.id = v_id;
end;
$$;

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
  if v_c.confirmation_status <> 'pending_confirmation' then
    raise exception 'this contract is no longer awaiting confirmation';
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
-- Registration wrapper support. The rep-register Edge Function
-- derives the registration timestamp from auth.users itself and calls
-- this with the service role; the client never names the timestamp
-- or another dealer's id. Attribution failures return outcomes and
-- never raise, so a bad or stale rep token can never break a
-- dealership's registration.
-- ---------------------------------------------------------------------

create or replace function public.rep_signup_rep_name(p_signup_token text)
returns text
language sql
security definer
set search_path = public, extensions
as $$
  select full_name from public.reps
   where signup_token = p_signup_token and status = 'active'
   limit 1;
$$;

create or replace function public.rep_register_contract(
  p_dealer_user_id       uuid,
  p_signup_token         text,
  p_dealer_name          text,
  p_dealer_registered_at timestamptz,
  p_dealer_confirmed     boolean default false,
  p_is_test              boolean default false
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
    p_is_test, null);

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
-- Owner reads and actions.
-- ---------------------------------------------------------------------

-- Return type grows, so the shipped function is dropped and
-- recreated. Original columns keep their order; confirmation fields
-- are appended. confirmation_status is the EFFECTIVE status (a stale
-- pending row reads as expired even before anything sweeps it).
drop function if exists public.rep_owner_list_contracts();

create or replace function public.rep_owner_list_contracts()
returns table (
  id uuid, created_at timestamptz, rep_id uuid, rep_name text,
  dealer_user_id uuid, dealer_name text, dealer_registered_at timestamptz,
  verification_code text, status text, is_test boolean,
  confirmation_status text, confirm_expires_at timestamptz,
  confirmation_decided_at timestamptz, confirmation_channel text,
  override_by uuid, override_at timestamptz, override_note text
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
         c.override_note
  from public.rep_contracts c
  join public.reps r on r.id = c.rep_id
  order by c.created_at desc;
$$;

-- The confirmation link for one contract, for the Owner tab's copy
-- and resend actions. service_role only: the token is a capability
-- and is never listed in bulk.
create or replace function public.rep_owner_contract_confirm_token(
  p_contract_id uuid
) returns table (
  confirm_token text, confirm_expires_at timestamptz,
  confirmation_status text
)
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  perform public.rep_expire_pending(
    (select dealer_user_id from public.rep_contracts where id = p_contract_id));
  return query
    select c.confirm_token, c.confirm_expires_at,
           public.rep_contract_effective_status(
             c.confirmation_status, c.confirm_expires_at)
    from public.rep_contracts c
    where c.id = p_contract_id;
end;
$$;

-- Owner override. A note is REQUIRED and the override (who, when,
-- note) is recorded on the contract row. Works on a pending contract,
-- including one whose 7 days have run out (the owner is the arbiter
-- of last resort); a contract the dealer already decided is final.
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
  if v_c.confirmation_status not in ('pending_confirmation','expired') then
    raise exception 'this contract is no longer awaiting confirmation';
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

-- Credited accounts for one rep: confirmed contracts on live
-- accounts only. This is the list payout statements are built from;
-- a pending, declined, or expired contract contributes nothing.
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
   order by created_at;
$$;

-- Public verification gains the confirmation status (effective), so
-- the verify page and the printed contract tell the same story.
-- Return type grows: drop and recreate.
drop function if exists public.rep_verify_contract(text);

create or replace function public.rep_verify_contract(p_token text)
returns table (
  verification_code text, rep_name text, dealer_name text,
  contract_created_at timestamptz, dealer_registered_at timestamptz,
  status text, confirmation_status text
)
language sql
security definer
set search_path = public, extensions
as $$
  select c.verification_code, r.full_name, c.dealer_name,
         c.created_at, c.dealer_registered_at, c.status,
         public.rep_contract_effective_status(
           c.confirmation_status, c.confirm_expires_at)
  from public.rep_contracts c
  join public.reps r on r.id = c.rep_id
  where c.verification_token = p_token;
$$;

-- ---------------------------------------------------------------------
-- Test cleanup fix (ship-report follow-up). An approved application
-- and its rep reference each other (reps.application_id and
-- rep_applications.rep_id), so the pair could not be removed by
-- sanctioned deletes alone. The function now clears the
-- cross-reference itself, and deleting a test application takes its
-- test rep with it. Real records are still refused at every step,
-- and contracts must be deleted before their rep, as before.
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
      update public.rep_applications set rep_id = null where id = p_id;
      delete from public.reps where id = v_rep_id;
    end if;
    delete from public.rep_applications where id = p_id;
  elsif p_kind = 'contract' then
    select is_test into v_is_test from public.rep_contracts where id = p_id;
    if not found then raise exception 'contract not found'; end if;
    if not v_is_test then raise exception 'only test records can be deleted'; end if;
    delete from public.rep_contracts where id = p_id;
  elsif p_kind = 'rep' then
    select is_test into v_is_test from public.reps where id = p_id;
    if not found then raise exception 'rep not found'; end if;
    if not v_is_test then raise exception 'only test records can be deleted'; end if;
    if exists (select 1 from public.rep_contracts where rep_id = p_id) then
      raise exception 'delete this rep''s test contracts first';
    end if;
    update public.rep_applications set rep_id = null where rep_id = p_id;
    delete from public.reps where id = p_id;
  else
    raise exception 'kind must be application, contract, or rep';
  end if;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- Grants. Same posture as 001 plus its ship-time additions: EXECUTE
-- is revoked from PUBLIC on everything new, anon and authenticated
-- get only the genuinely public functions, and owner / service
-- functions are service_role only, with the explicit anon and
-- authenticated revokes the production default privileges require.
-- ---------------------------------------------------------------------

revoke execute on function public.rep_contract_effective_status(text, timestamptz) from public;
revoke execute on function public.rep_expire_pending(uuid) from public;
revoke execute on function public.rep_contract_create_core(uuid, uuid, text, timestamptz, boolean, timestamptz) from public;
revoke execute on function public.rep_create_contract(uuid, uuid, text, timestamptz, boolean, timestamptz) from public;
revoke execute on function public.rep_confirm_preview(text) from public;
revoke execute on function public.rep_confirm_contract(text, text) from public;
revoke execute on function public.rep_signup_rep_name(text) from public;
revoke execute on function public.rep_register_contract(uuid, text, text, timestamptz, boolean, boolean) from public;
revoke execute on function public.rep_owner_list_contracts() from public;
revoke execute on function public.rep_owner_contract_confirm_token(uuid) from public;
revoke execute on function public.rep_owner_set_confirmation(uuid, text, text, uuid) from public;
revoke execute on function public.rep_rep_credited_contracts(uuid) from public;
revoke execute on function public.rep_verify_contract(text) from public;
revoke execute on function public.rep_delete_test_record(text, uuid) from public;

grant execute on function public.rep_confirm_preview(text) to anon, authenticated;
grant execute on function public.rep_confirm_contract(text, text) to anon, authenticated;
grant execute on function public.rep_signup_rep_name(text) to anon, authenticated;
grant execute on function public.rep_verify_contract(text) to anon, authenticated;
grant execute on function public.rep_contract_create_core(uuid, uuid, text, timestamptz, boolean, timestamptz) to service_role;
grant execute on function public.rep_register_contract(uuid, text, text, timestamptz, boolean, boolean) to service_role;
grant execute on function public.rep_expire_pending(uuid) to service_role;
grant execute on function public.rep_owner_list_contracts() to service_role;
grant execute on function public.rep_owner_contract_confirm_token(uuid) to service_role;
grant execute on function public.rep_owner_set_confirmation(uuid, text, text, uuid) to service_role;
grant execute on function public.rep_rep_credited_contracts(uuid) to service_role;
grant execute on function public.rep_create_contract(uuid, uuid, text, timestamptz, boolean, timestamptz) to service_role;
grant execute on function public.rep_delete_test_record(text, uuid) to service_role;

revoke execute on function public.rep_contract_create_core(uuid, uuid, text, timestamptz, boolean, timestamptz) from anon, authenticated;
revoke execute on function public.rep_register_contract(uuid, text, text, timestamptz, boolean, boolean) from anon, authenticated;
revoke execute on function public.rep_expire_pending(uuid) from anon, authenticated;
revoke execute on function public.rep_owner_list_contracts() from anon, authenticated;
revoke execute on function public.rep_owner_contract_confirm_token(uuid) from anon, authenticated;
revoke execute on function public.rep_owner_set_confirmation(uuid, text, text, uuid) from anon, authenticated;
revoke execute on function public.rep_rep_credited_contracts(uuid) from anon, authenticated;
revoke execute on function public.rep_create_contract(uuid, uuid, text, timestamptz, boolean, timestamptz) from anon, authenticated;
revoke execute on function public.rep_delete_test_record(text, uuid) from anon, authenticated;
revoke execute on function public.rep_contract_effective_status(text, timestamptz) from anon, authenticated;
