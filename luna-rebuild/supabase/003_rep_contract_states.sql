-- =====================================================================
-- AutoLaunch Sales Rep Program: contract state stamps (CANDIDATE,
-- not applied to production). Ship step: run this file once against
-- the production database AFTER 002_rep_confirmation.sql (the shipped
-- file at repo HEAD, which this delta preserves and builds on).
--
-- Two state layers are added on top of the shipped record. Neither
-- rewrites the lifecycle `status` or `confirmation_status`, and
-- neither deletes anything (the delete-refusal triggers from 001
-- are untouched and still bind every role):
--
--  * DISCARDED. When a new contract is created for a dealership,
--    every earlier contract for that dealership is stamped
--    discarded in the same transaction, with the replacement's
--    identity (id, verification code, and, through the id, its
--    verification token and link). A discarded contract is not
--    active and credits nobody. Its verification page shows the
--    discarded state, the date it was replaced, and a working link
--    to the replacing contract's verification page. A discarded
--    contract's confirmation token can no longer confirm or
--    decline it, and the owner override refuses it too.
--
--  * ENDED (payment lapse). Agreement section 5: if a subscriber
--    stops paying for more than 30 days, the rep's pay on that
--    account ends for good on that contract; a restart pays only
--    under a new contract. The ending is recorded on the contract
--    itself: ended_at (server clock), ended_reason, ended_by and
--    ended_source. An ended contract is excluded from the credited
--    list payouts are built from, so it earns nothing for periods
--    after the stamp; amounts already paid for earlier periods are
--    untouched (past statements were issued from the credited list
--    as it stood then, and rep_payout_calc is unchanged). An ended
--    confirmed contract also frees the dealership's slot, so the
--    restart contract can be created under the existing rules; the
--    creation then stamps the ended contract discarded as well, so
--    the old contract carries both marks: ended (why commission
--    stopped) and discarded (what replaced it).
--
-- The ending can be set two ways, both server-timestamped:
-- rep_owner_end_contract (owner route, this file) today, and a
-- future automatic detector writing the same fields with
-- ended_source = 'system' (spec in BUILD-REPORT.md; not built here).
-- =====================================================================

-- ---------------------------------------------------------------------
-- Columns. Additive only; existing rows keep nulls and behave
-- exactly as before.
-- ---------------------------------------------------------------------

alter table public.rep_contracts
  add column if not exists discarded_at timestamptz,
  add column if not exists superseded_by_contract_id uuid
    references public.rep_contracts(id),
  add column if not exists superseded_by_code text,
  add column if not exists ended_at timestamptz,
  add column if not exists ended_reason text,
  add column if not exists ended_by uuid,
  add column if not exists ended_source text;

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'rep_contracts_ended_reason_vocabulary') then
    alter table public.rep_contracts
      add constraint rep_contracts_ended_reason_vocabulary
      check (ended_reason is null
             or ended_reason in ('payment_lapse_over_30_days'));
  end if;
  if not exists (select 1 from pg_constraint
                 where conname = 'rep_contracts_ended_source_vocabulary') then
    alter table public.rep_contracts
      add constraint rep_contracts_ended_source_vocabulary
      check (ended_source is null or ended_source in ('owner','system'));
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- One LIVE contract per dealership. The shipped partial index
-- covered pending and confirmed rows; an ended row must free the
-- slot or the section 5 restart could never be created, so the
-- predicate gains `ended_at is null`. Discarded rows need no term:
-- a discarded row is always declined, expired, or confirmed-and-
-- ended (discarding only ever happens to a row that is already not
-- live), so the other terms already exclude every discarded row.
-- ---------------------------------------------------------------------

drop index if exists public.rep_contracts_one_live_per_dealer;

create unique index rep_contracts_one_live_per_dealer
  on public.rep_contracts (dealer_user_id)
  where confirmation_status in ('pending_confirmation','confirmed')
    and ended_at is null;

-- ---------------------------------------------------------------------
-- Creation core. Same shipped body with three changes:
--   1. the live-row check ignores ended rows (they freed the slot);
--   2. the unique-violation race recovery does the same;
--   3. after a successful insert, in the same transaction, every
--      earlier contract for the dealership that is not already
--      discarded is stamped discarded with the new contract's
--      identity. Failed outcomes (pending_exists, already_credited,
--      outside_window, rep problems) mark nothing: the update sits
--      after the insert on the created path only.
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
     and ended_at is null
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
       and ended_at is null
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
  -- dealership is now discarded, pointing at this one. discarded_at
  -- is the new contract's own timestamp, so "replaced on" and the
  -- replacement's contract date are the same moment by construction.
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

-- ---------------------------------------------------------------------
-- Owner route for the ended stamp. Only a confirmed contract can be
-- marked ended (pay was actually flowing on it). The reason
-- vocabulary is the one value agreement section 5 defines today;
-- the table check above enforces the same list, and a future delta
-- can widen both together. The stamp is final: an already-ended
-- contract refuses a second stamp, so the recorded moment and
-- reason can never be quietly rewritten.
-- ---------------------------------------------------------------------

create or replace function public.rep_owner_end_contract(
  p_contract_id uuid,
  p_reason      text,
  p_owner_id    uuid
) returns table (ended_at timestamptz, ended_reason text)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_c public.rep_contracts%rowtype;
  v_now timestamptz := now();
begin
  if p_reason is null
     or p_reason not in ('payment_lapse_over_30_days') then
    raise exception 'a supported end reason is required';
  end if;
  select * into v_c from public.rep_contracts where id = p_contract_id;
  if not found then
    raise exception 'contract not found';
  end if;
  if v_c.ended_at is not null then
    raise exception 'this contract is already marked ended';
  end if;
  if v_c.confirmation_status <> 'confirmed' then
    raise exception 'only a confirmed contract can be marked ended';
  end if;
  update public.rep_contracts
     set ended_at = v_now,
         ended_reason = p_reason,
         ended_by = p_owner_id,
         ended_source = 'owner'
   where id = p_contract_id;
  return query select v_now, p_reason;
end;
$$;

-- ---------------------------------------------------------------------
-- Dealer confirmation by link. The preview gains the discarded
-- stamp so the page can say the contract was replaced instead of
-- offering buttons; the decision function refuses a discarded
-- contract outright, so an old confirmation link in a dealer's
-- inbox is dead even if the page is bypassed. Return type grows:
-- drop and recreate.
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
           c.confirm_expires_at,
           c.discarded_at, c.superseded_by_code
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
  if v_c.discarded_at is not null then
    raise exception 'this contract has been replaced by a newer contract and can no longer be confirmed or declined';
  end if;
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
-- Owner override gains the same discarded guard: a discarded
-- contract can no longer be settled by anyone.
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

-- ---------------------------------------------------------------------
-- Owner contract list gains both stamps (appended; existing column
-- order preserved). Return type grows: drop and recreate.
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
  ended_at timestamptz, ended_reason text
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
         c.ended_at, c.ended_reason
  from public.rep_contracts c
  join public.reps r on r.id = c.rep_id
  order by c.created_at desc;
$$;

-- ---------------------------------------------------------------------
-- Credited accounts for one rep: confirmed, live contracts only.
-- An ended contract earns nothing further and a discarded contract
-- credits nobody, so both stamps exclude the row here. This is the
-- list payout statements are built from; statements already issued
-- for earlier periods are not recomputed by this change.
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
   order by created_at;
$$;

-- ---------------------------------------------------------------------
-- Public verification gains both stamps, so the verify page and the
-- printed contract tell the same story as the record. The
-- replacement's verification token is returned so the page can link
-- straight to the replacing contract's verification page (the same
-- token the replacement's own QR encodes). A chain resolves one hop
-- at a time: if the replacement is itself discarded, its own page
-- links onward. Return type grows: drop and recreate.
-- ---------------------------------------------------------------------

drop function if exists public.rep_verify_contract(text);

create or replace function public.rep_verify_contract(p_token text)
returns table (
  verification_code text, rep_name text, dealer_name text,
  contract_created_at timestamptz, dealer_registered_at timestamptz,
  status text, confirmation_status text,
  discarded_at timestamptz, superseded_by_code text,
  superseded_by_token text, superseded_created_at timestamptz,
  ended_at timestamptz, ended_reason text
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
         c.ended_at, c.ended_reason
  from public.rep_contracts c
  join public.reps r on r.id = c.rep_id
  left join public.rep_contracts s on s.id = c.superseded_by_contract_id
  where c.verification_token = p_token;
$$;

-- ---------------------------------------------------------------------
-- Grants. Same posture as 001 and 002: EXECUTE is revoked from
-- PUBLIC on everything touched, anon and authenticated keep only
-- the genuinely public functions (verify, confirm preview and
-- decision), and owner / service functions are service_role only,
-- with the explicit anon and authenticated revokes the production
-- default privileges require. Dropped-and-recreated functions lose
-- their grants at the drop, so theirs are restated in full.
-- ---------------------------------------------------------------------

revoke execute on function public.rep_contract_create_core(uuid, uuid, text, timestamptz, boolean, timestamptz) from public;
revoke execute on function public.rep_owner_end_contract(uuid, text, uuid) from public;
revoke execute on function public.rep_confirm_preview(text) from public;
revoke execute on function public.rep_confirm_contract(text, text) from public;
revoke execute on function public.rep_owner_set_confirmation(uuid, text, text, uuid) from public;
revoke execute on function public.rep_owner_list_contracts() from public;
revoke execute on function public.rep_rep_credited_contracts(uuid) from public;
revoke execute on function public.rep_verify_contract(text) from public;

grant execute on function public.rep_confirm_preview(text) to anon, authenticated;
grant execute on function public.rep_confirm_contract(text, text) to anon, authenticated;
grant execute on function public.rep_verify_contract(text) to anon, authenticated;
grant execute on function public.rep_contract_create_core(uuid, uuid, text, timestamptz, boolean, timestamptz) to service_role;
grant execute on function public.rep_owner_end_contract(uuid, text, uuid) to service_role;
grant execute on function public.rep_owner_set_confirmation(uuid, text, text, uuid) to service_role;
grant execute on function public.rep_owner_list_contracts() to service_role;
grant execute on function public.rep_rep_credited_contracts(uuid) to service_role;

revoke execute on function public.rep_contract_create_core(uuid, uuid, text, timestamptz, boolean, timestamptz) from anon, authenticated;
revoke execute on function public.rep_owner_end_contract(uuid, text, uuid) from anon, authenticated;
revoke execute on function public.rep_owner_set_confirmation(uuid, text, text, uuid) from anon, authenticated;
revoke execute on function public.rep_owner_list_contracts() from anon, authenticated;
revoke execute on function public.rep_rep_credited_contracts(uuid) from anon, authenticated;
