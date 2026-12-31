-- =====================================================================
-- AutoLaunch Sales Rep Program: additive DDL (CANDIDATE, not applied
-- to production). Ship step: run this file once against the production
-- database, then set the REP_PII_KEY secret on the rep-apply and
-- rep-admin Edge Functions (see BUILD-REPORT.md, ship checklist).
--
-- Design rules baked in here:
--  * Sensitive values (tax ID / SSN, bank routing, bank account) are
--    stored ONLY as pgcrypto symmetric ciphertext (bytea). The key is
--    passed into the functions per call by the Edge Functions from
--    their REP_PII_KEY secret. The key is never stored in the
--    database and never appears in this file or the repo.
--  * Only last-4 fragments are kept in plain columns. Every list or
--    report function returns last-4 only. Full values come out of
--    exactly one function (rep_owner_reveal_application), granted
--    only to service_role, which the owner-only rep-admin Edge
--    Function uses after verifying the caller is the owner (the same
--    pattern as the existing owner-grant function).
--  * anon and authenticated have NO direct table privileges at all.
--    The public application form reaches the database only through
--    rep_submit_application (INSERT semantics, no read back).
--  * Records cannot be deleted. There is no DELETE policy, and a
--    BEFORE DELETE trigger refuses every delete unless the row is
--    flagged is_test. The one sanctioned delete path is
--    rep_delete_test_record, which only deletes test rows. The
--    trigger binds every role, including service_role.
--  * Contract credit is decided by rep_create_contract: the contract
--    timestamp (database clock) must fall on the same
--    America/New_York calendar day as the dealership registration,
--    or the day before. One contract per dealership, ever.
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------

create table if not exists public.rep_applications (
  id                  uuid primary key default gen_random_uuid(),
  created_at          timestamptz not null default now(),
  full_name           text not null,
  mailing_address     text not null,
  email               text not null,
  phone               text not null,
  payout_method       text not null check (payout_method in ('ach','check','paypal')),
  paypal_email        text,
  tax_id_cipher       bytea not null,
  tax_id_last4        text not null,
  bank_routing_cipher bytea,
  bank_account_cipher bytea,
  bank_account_last4  text,
  status              text not null default 'pending'
                      check (status in ('pending','approved','declined')),
  is_test             boolean not null default false,
  reviewed_at         timestamptz,
  rep_id              uuid
);

create table if not exists public.reps (
  id            uuid primary key default gen_random_uuid(),
  created_at    timestamptz not null default now(),
  application_id uuid not null references public.rep_applications(id),
  full_name     text not null,
  email         text not null,
  signup_token  text not null unique,
  status        text not null default 'active' check (status in ('active','ended')),
  is_test       boolean not null default false,
  -- Per-rep split rate. The general program pays 25% of Net Revenue,
  -- so new reps default to 0.25. Avery Ray is grandfathered at 0.50
  -- under his own separate agreement; his row is set to 0.50 by hand
  -- when his rep record is created. Nothing in the general program
  -- materials states or implies 50%.
  commission_rate numeric not null default 0.25
                  check (commission_rate > 0 and commission_rate <= 1)
);

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'rep_applications_rep_id_fk') then
    alter table public.rep_applications
      add constraint rep_applications_rep_id_fk
      foreign key (rep_id) references public.reps(id);
  end if;
end;
$$;

create table if not exists public.rep_contracts (
  id                  uuid primary key default gen_random_uuid(),
  created_at          timestamptz not null default now(),
  rep_id              uuid not null references public.reps(id),
  dealer_user_id      uuid not null,
  dealer_name         text not null,
  dealer_registered_at timestamptz not null,
  verification_token  text not null unique,
  verification_code   text not null unique,
  status              text not null default 'active' check (status in ('active','ended')),
  is_test             boolean not null default false
);

-- One credited contract per dealership, ever. A second rep claiming
-- the same dealership hits this index and is refused.
create unique index if not exists rep_contracts_one_per_dealer
  on public.rep_contracts (dealer_user_id);

-- ---------------------------------------------------------------------
-- Delete enforcement: no delete unless the row is a test row.
-- ---------------------------------------------------------------------

create or replace function public.rep_block_delete()
returns trigger
language plpgsql
as $$
begin
  if coalesce(old.is_test, false) is not true then
    raise exception 'rep program records cannot be deleted (only test records can)';
  end if;
  return old;
end;
$$;

drop trigger if exists rep_applications_block_delete on public.rep_applications;
create trigger rep_applications_block_delete
  before delete on public.rep_applications
  for each row execute function public.rep_block_delete();

drop trigger if exists rep_contracts_block_delete on public.rep_contracts;
create trigger rep_contracts_block_delete
  before delete on public.rep_contracts
  for each row execute function public.rep_block_delete();

drop trigger if exists reps_block_delete on public.reps;
create trigger reps_block_delete
  before delete on public.reps
  for each row execute function public.rep_block_delete();

-- ---------------------------------------------------------------------
-- RLS: on, with no permissive policies for anon/authenticated.
-- All access flows through the security-definer functions below.
-- service_role (used by the owner Edge Functions) bypasses RLS in
-- Supabase, but the delete trigger above still binds it.
-- ---------------------------------------------------------------------

alter table public.rep_applications enable row level security;
alter table public.reps            enable row level security;
alter table public.rep_contracts   enable row level security;

revoke all on public.rep_applications, public.reps, public.rep_contracts
  from anon, authenticated;

-- ---------------------------------------------------------------------
-- Public application intake. Called by the rep-apply Edge Function
-- (or, in this candidate, by the test harness) with the REP_PII_KEY.
-- Encrypts immediately; plaintext never lands in a column or a log
-- this function controls. Returns only the new row id.
-- ---------------------------------------------------------------------

create or replace function public.rep_submit_application(
  p_full_name       text,
  p_mailing_address text,
  p_email           text,
  p_phone           text,
  p_payout_method   text,
  p_paypal_email    text,
  p_tax_id          text,
  p_bank_routing    text,
  p_bank_account    text,
  p_is_test         boolean,
  p_key             text
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tax_id text := regexp_replace(coalesce(p_tax_id, ''), '[^0-9]', '', 'g');
  v_id uuid;
begin
  if length(v_tax_id) < 4 then
    raise exception 'a valid tax ID is required';
  end if;
  if p_payout_method = 'ach' and (p_bank_routing is null or p_bank_account is null) then
    raise exception 'bank routing and account numbers are required for ACH payout';
  end if;
  if p_payout_method = 'paypal' and coalesce(p_paypal_email, '') = '' then
    raise exception 'a PayPal email is required for PayPal payout';
  end if;

  insert into public.rep_applications (
    full_name, mailing_address, email, phone, payout_method, paypal_email,
    tax_id_cipher, tax_id_last4,
    bank_routing_cipher, bank_account_cipher, bank_account_last4,
    is_test
  ) values (
    p_full_name, p_mailing_address, p_email, p_phone, p_payout_method, p_paypal_email,
    pgp_sym_encrypt(v_tax_id, p_key),
    right(v_tax_id, 4),
    case when p_bank_routing is null then null else pgp_sym_encrypt(p_bank_routing, p_key) end,
    case when p_bank_account is null then null else pgp_sym_encrypt(p_bank_account, p_key) end,
    case when p_bank_account is null then null else right(regexp_replace(p_bank_account, '[^0-9]', '', 'g'), 4) end,
    coalesce(p_is_test, false)
  )
  returning id into v_id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------
-- Owner reads. Masked: last-4 only, no ciphertext, no key involved.
-- Granted to service_role only (the rep-admin Edge Function checks
-- the caller is the owner before calling, same as owner-grant).
-- ---------------------------------------------------------------------

create or replace function public.rep_owner_list_applications()
returns table (
  id uuid, created_at timestamptz, full_name text, mailing_address text,
  email text, phone text, payout_method text, paypal_email text,
  tax_id_last4 text, bank_account_last4 text,
  status text, is_test boolean, rep_id uuid
)
language sql
security definer
set search_path = public
as $$
  select id, created_at, full_name, mailing_address, email, phone,
         payout_method, paypal_email, tax_id_last4, bank_account_last4,
         status, is_test, rep_id
  from public.rep_applications
  order by created_at desc;
$$;

create or replace function public.rep_owner_list_contracts()
returns table (
  id uuid, created_at timestamptz, rep_id uuid, rep_name text,
  dealer_user_id uuid, dealer_name text, dealer_registered_at timestamptz,
  verification_code text, status text, is_test boolean
)
language sql
security definer
set search_path = public
as $$
  select c.id, c.created_at, c.rep_id, r.full_name,
         c.dealer_user_id, c.dealer_name, c.dealer_registered_at,
         c.verification_code, c.status, c.is_test
  from public.rep_contracts c
  join public.reps r on r.id = c.rep_id
  order by c.created_at desc;
$$;

create or replace function public.rep_owner_list_reps()
returns table (
  id uuid, created_at timestamptz, full_name text, email text,
  signup_token text, status text, commission_rate numeric, is_test boolean
)
language sql
security definer
set search_path = public
as $$
  select id, created_at, full_name, email, signup_token, status,
         commission_rate, is_test
  from public.reps
  order by created_at desc;
$$;

-- The ONLY function that returns full sensitive values. Owner use:
-- issuing a payment or preparing a 1099. service_role only.
create or replace function public.rep_owner_reveal_application(
  p_id uuid,
  p_key text
) returns table (
  id uuid, full_name text, tax_id text, bank_routing text, bank_account text
)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  select a.id, a.full_name,
         pgp_sym_decrypt(a.tax_id_cipher, p_key),
         case when a.bank_routing_cipher is null then null else pgp_sym_decrypt(a.bank_routing_cipher, p_key) end,
         case when a.bank_account_cipher is null then null else pgp_sym_decrypt(a.bank_account_cipher, p_key) end
  from public.rep_applications a
  where a.id = p_id;
end;
$$;

-- Approve or decline. Approving creates the rep and the signup token.
create or replace function public.rep_owner_set_application_status(
  p_id uuid,
  p_status text
) returns table (application_id uuid, rep_id uuid, signup_token text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_app public.rep_applications%rowtype;
  v_rep_id uuid;
  v_token text;
begin
  if p_status not in ('approved','declined') then
    raise exception 'status must be approved or declined';
  end if;
  select * into v_app from public.rep_applications where id = p_id;
  if not found then
    raise exception 'application not found';
  end if;
  if v_app.status <> 'pending' then
    raise exception 'application has already been reviewed';
  end if;

  if p_status = 'approved' then
    v_token := encode(gen_random_bytes(18), 'hex');
    insert into public.reps (application_id, full_name, email, signup_token, is_test)
    values (v_app.id, v_app.full_name, v_app.email, v_token, v_app.is_test)
    returning id into v_rep_id;
    update public.rep_applications
       set status = 'approved', reviewed_at = now(), rep_id = v_rep_id
     where id = p_id;
  else
    update public.rep_applications
       set status = 'declined', reviewed_at = now()
     where id = p_id;
  end if;
  return query select p_id, v_rep_id, v_token;
end;
$$;

-- ---------------------------------------------------------------------
-- Credit rule. Contract date and registration date are compared as
-- America/New_York calendar days. Same day or the day before counts.
-- Anything else (later, or more than a day earlier) is refused.
-- ---------------------------------------------------------------------

create or replace function public.rep_contract_credit_ok(
  p_contract_ts   timestamptz,
  p_registered_ts timestamptz
) returns boolean
language sql
immutable
as $$
  select (p_contract_ts at time zone 'America/New_York')::date
         in (
           (p_registered_ts at time zone 'America/New_York')::date,
           (p_registered_ts at time zone 'America/New_York')::date - 1
         );
$$;

-- Create a contract. p_contract_ts defaults to the database clock;
-- the parameter exists so the rule can be tested and so a future
-- backfill can be audited. Production callers should pass null.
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
set search_path = public
as $$
declare
  v_rep public.reps%rowtype;
  v_ts timestamptz := coalesce(p_contract_ts, now());
  v_id uuid;
  v_token text;
  v_code text;
begin
  select * into v_rep from public.reps where reps.id = p_rep_id;
  if not found then
    raise exception 'rep not found';
  end if;
  if v_rep.status <> 'active' then
    raise exception 'rep is not active';
  end if;
  if not public.rep_contract_credit_ok(v_ts, p_dealer_registered_at) then
    raise exception 'contract date must be the day of the dealership registration or the day before';
  end if;

  v_id := gen_random_uuid();
  v_token := encode(gen_random_bytes(18), 'hex');
  v_code := 'AL-' || upper(substr(md5(v_id::text), 1, 6));
  begin
    insert into public.rep_contracts (
      id, created_at, rep_id, dealer_user_id, dealer_name,
      dealer_registered_at, verification_token, verification_code, is_test
    ) values (
      v_id, v_ts, p_rep_id, p_dealer_user_id, p_dealer_name,
      p_dealer_registered_at, v_token, v_code, coalesce(p_is_test, false)
    );
  exception when unique_violation then
    raise exception 'this dealership already has a contract with a rep';
  end;
  return query select v_id, v_ts, v_token, v_code;
end;
$$;

-- ---------------------------------------------------------------------
-- Public verification. Anyone with the QR token can confirm the
-- record. Returns record facts only. No sensitive data exists in
-- this table, and none is returned.
-- ---------------------------------------------------------------------

create or replace function public.rep_verify_contract(p_token text)
returns table (
  verification_code text, rep_name text, dealer_name text,
  contract_created_at timestamptz, dealer_registered_at timestamptz,
  status text
)
language sql
security definer
set search_path = public
as $$
  select c.verification_code, r.full_name, c.dealer_name,
         c.created_at, c.dealer_registered_at, c.status
  from public.rep_contracts c
  join public.reps r on r.id = c.rep_id
  where c.verification_token = p_token;
$$;

-- ---------------------------------------------------------------------
-- The only delete path. Refuses anything that is not a test record.
-- ---------------------------------------------------------------------

create or replace function public.rep_delete_test_record(
  p_kind text,
  p_id uuid
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_test boolean;
begin
  if p_kind = 'application' then
    select is_test into v_is_test from public.rep_applications where id = p_id;
    if not found then raise exception 'application not found'; end if;
    if not v_is_test then raise exception 'only test records can be deleted'; end if;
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
    delete from public.reps where id = p_id;
  else
    raise exception 'kind must be application, contract, or rep';
  end if;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- Payout math. The Net Revenue definition follows the Avery
-- agreement section 4 method (pro-rata costs, phased owner fee);
-- the split rate is per rep (reps.commission_rate): 25% for the
-- general program, 0.50 only on Avery Ray's grandfathered row.
-- Inputs are the month's figures; receipts come from Stripe at
-- run time (ship step).
--   cost_share     = total costs x (rep gross / total gross)
--   owner_fee      = phased fee on the total paying account count
--   owner_fee_share= owner fee x (rep gross / total gross)
--   net            = rep gross - cost_share - owner_fee_share
--   rep_pay        = net x the rep's commission_rate
-- ---------------------------------------------------------------------

create or replace function public.rep_owner_fee(p_paying_accounts integer)
returns numeric
language sql
immutable
as $$
  select case
    when p_paying_accounts <= 25 then 500::numeric
    when p_paying_accounts <= 50 then 1000::numeric
    else 1500::numeric + 30::numeric * (p_paying_accounts - 50)
  end;
$$;

create or replace function public.rep_payout_calc(
  p_rep_gross       numeric,
  p_total_gross     numeric,
  p_total_costs     numeric,
  p_paying_accounts integer,
  p_rate            numeric default 0.25
) returns table (
  rep_gross numeric, cost_share numeric, owner_fee numeric,
  owner_fee_share numeric, net numeric, rep_pay numeric
)
language plpgsql
immutable
as $$
declare
  v_share numeric := case when p_total_gross > 0
                          then p_rep_gross / p_total_gross else 0 end;
  v_fee numeric := public.rep_owner_fee(p_paying_accounts);
  v_cost_share numeric := round(p_total_costs * v_share, 2);
  v_fee_share numeric := round(v_fee * v_share, 2);
  v_net numeric := p_rep_gross - v_cost_share - v_fee_share;
begin
  return query select p_rep_gross, v_cost_share, v_fee, v_fee_share,
                      v_net, round(v_net * p_rate, 2);
end;
$$;

-- ---------------------------------------------------------------------
-- Grants. Postgres grants EXECUTE on new functions to PUBLIC by
-- default, so every function is revoked from PUBLIC first. anon may
-- only submit an application and verify a contract. Owner functions
-- are service_role only (rep-admin Edge Function).
-- ---------------------------------------------------------------------

revoke execute on function public.rep_submit_application(text,text,text,text,text,text,text,text,text,boolean,text) from public;
revoke execute on function public.rep_verify_contract(text) from public;
revoke execute on function public.rep_owner_list_applications() from public;
revoke execute on function public.rep_owner_list_reps() from public;
revoke execute on function public.rep_owner_list_contracts() from public;
revoke execute on function public.rep_owner_reveal_application(uuid, text) from public;
revoke execute on function public.rep_owner_set_application_status(uuid, text) from public;
revoke execute on function public.rep_create_contract(uuid, uuid, text, timestamptz, boolean, timestamptz) from public;
revoke execute on function public.rep_delete_test_record(text, uuid) from public;
revoke execute on function public.rep_payout_calc(numeric, numeric, numeric, integer, numeric) from public;
revoke execute on function public.rep_contract_credit_ok(timestamptz, timestamptz) from public;
revoke execute on function public.rep_owner_fee(integer) from public;

grant execute on function public.rep_submit_application(text,text,text,text,text,text,text,text,text,boolean,text)
  to anon, authenticated;
grant execute on function public.rep_verify_contract(text)
  to anon, authenticated;
grant execute on function public.rep_owner_list_applications() to service_role;
grant execute on function public.rep_owner_list_reps()         to service_role;
grant execute on function public.rep_owner_list_contracts()    to service_role;
grant execute on function public.rep_owner_reveal_application(uuid, text) to service_role;
grant execute on function public.rep_owner_set_application_status(uuid, text) to service_role;
grant execute on function public.rep_create_contract(uuid, uuid, text, timestamptz, boolean, timestamptz)
  to service_role;
grant execute on function public.rep_delete_test_record(text, uuid) to service_role;
grant execute on function public.rep_payout_calc(numeric, numeric, numeric, integer, numeric) to service_role;
grant execute on function public.rep_contract_credit_ok(timestamptz, timestamptz) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- SHIP-TIME ADDITION (2026-12-31, applied to production with this file):
-- Supabase's default privileges grant EXECUTE on newly created
-- functions to anon and authenticated at creation time, so the
-- REVOKE ... FROM PUBLIC statements above are not sufficient on the
-- production instance. Owner-only functions are therefore also
-- revoked from anon and authenticated explicitly. Verified live:
-- after these revokes, anon/authenticated retain EXECUTE only on
-- rep_submit_application, rep_verify_contract, and the pure
-- rep_contract_credit_ok, exactly as designed.
-- ---------------------------------------------------------------------

revoke execute on function public.rep_owner_list_applications() from anon, authenticated;
revoke execute on function public.rep_owner_list_reps() from anon, authenticated;
revoke execute on function public.rep_owner_list_contracts() from anon, authenticated;
revoke execute on function public.rep_owner_reveal_application(uuid, text) from anon, authenticated;
revoke execute on function public.rep_owner_set_application_status(uuid, text) from anon, authenticated;
revoke execute on function public.rep_create_contract(uuid, uuid, text, timestamptz, boolean, timestamptz) from anon, authenticated;
revoke execute on function public.rep_delete_test_record(text, uuid) from anon, authenticated;
revoke execute on function public.rep_payout_calc(numeric, numeric, numeric, integer, numeric) from anon, authenticated;
revoke execute on function public.rep_owner_fee(integer) from anon, authenticated;

-- SHIP-TIME ADDITION 2 (2026-12-31): on the production instance
-- pgcrypto lives in the extensions schema, and the database default
-- search_path already includes it. Nine rep functions pin
-- "set search_path = public" in their definitions; as written they
-- could not resolve pgcrypto functions (pgp_sym_encrypt in
-- rep_submit_application, gen_random_bytes in
-- rep_owner_set_application_status and rep_create_contract). Every
-- pinned rep function has its search_path widened to include
-- extensions. Proven live during the ship smoke test.
alter function public.rep_submit_application(text,text,text,text,text,text,text,text,text,boolean,text)
  set search_path = public, extensions;
alter function public.rep_owner_reveal_application(uuid, text)
  set search_path = public, extensions;
alter function public.rep_owner_list_applications() set search_path = public, extensions;
alter function public.rep_owner_list_contracts()    set search_path = public, extensions;
alter function public.rep_owner_list_reps()         set search_path = public, extensions;
alter function public.rep_owner_set_application_status(uuid, text)
  set search_path = public, extensions;
alter function public.rep_create_contract(uuid, uuid, text, timestamptz, boolean, timestamptz)
  set search_path = public, extensions;
alter function public.rep_verify_contract(text)      set search_path = public, extensions;
alter function public.rep_delete_test_record(text, uuid)
  set search_path = public, extensions;
