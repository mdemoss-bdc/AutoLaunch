-- =====================================================================
-- AutoLaunch Sales Rep Program: AUTOMATIC LAPSE DETECTOR
-- (GATED CANDIDATE, not applied to production. Applies AFTER
-- 001 + 002 + 003_rep_books + 003_rep_contract_states + 004.)
--
-- Implements route (b) of the section 5 ended stamp, per the spec in
-- rep-discard-build/BUILD-REPORT.md ("Automatic lapse detection:
-- SPEC ONLY"). The owner route (rep_owner_end_contract, 003 states)
-- already exists; this file adds the system route only.
--
-- GROUNDING (verified 2026-12-31 against base code at repo HEAD
-- 716454be and by read-only production schema introspection):
-- the app's per-dealer paid-through date is
--   public.user_settings.current_period_end        (solo accounts,
--     keyed by user_id; written by billing-webhook from Stripe's
--     subscription current_period_end, and by prepaid-term grants)
-- and, for a user who belongs to a dealership (group) account,
--   public.dealership_accounts.current_period_end (keyed by the
--     dealership id reached through
--     public.dealership_account_members.user_id -> dealership_id;
--     the app's resolveDealershipMembership() reads exactly this
--     pair for plan state, index.html at HEAD).
-- rep_contracts.dealer_user_id is the dealer's auth user id, so the
-- solo lookup is a direct key match and the group lookup goes
-- through the membership row. Production at grounding time:
-- user_settings 6 rows (3 with a non-null current_period_end),
-- dealership_accounts 0 rows, rep_contracts 0 rows.
--
-- A NULL paid-through date can NEVER lapse a contract: lifetime and
-- grandfathered rows carry billing_status 'active' with
-- current_period_end NULL forever (billing-webhook header, and the
-- billing_trial migration backfill), so null means "no end on
-- record", not "unpaid". The sweep skips nulls.
--
-- RULE (agreement section 5): for each contract with
-- confirmation_status = 'confirmed', ended_at is null,
-- discarded_at is null, voided_at is null: if the dealer's CURRENT
-- paid-through date is more than 30 days in the past at check time,
-- stamp ended_at = server now, ended_reason =
-- 'payment_lapse_over_30_days', ended_source = 'system',
-- ended_by = null. Because the rule reads the CURRENT paid-through
-- date, a dealer who caught up inside the window (a payment moved
-- the date forward) is never stamped: streak safety by
-- construction. The ended_at-is-null predicate makes re-runs
-- no-ops (idempotent), and no un-ending path exists.
--
-- This file creates NO billing tables: user_settings,
-- dealership_accounts and dealership_account_members already exist
-- in production. The paid-through helper reads them defensively
-- (the same exception-wrapped pattern 004 uses for auth.users), so
-- a missing table degrades to "no paid-through date on record"
-- (never a stamp), never to a false ending.
-- =====================================================================

-- ---------------------------------------------------------------------
-- The dealer's current paid-through date, or null when none is on
-- record. A dealership-account membership governs when one exists
-- (the app gates group members on the dealership's own billing);
-- otherwise the solo user_settings row governs.
-- ---------------------------------------------------------------------

create or replace function public.rep_dealer_paid_through(
  p_dealer_user_id uuid
) returns timestamptz
language plpgsql
security definer
set search_path = public, extensions
stable
as $$
declare
  v_end timestamptz;
  v_found boolean;
begin
  if p_dealer_user_id is null then
    return null;
  end if;
  begin
    select true, da.current_period_end
      into v_found, v_end
      from public.dealership_account_members m
      join public.dealership_accounts da on da.id = m.dealership_id
     where m.user_id = p_dealer_user_id
     limit 1;
    if v_found then
      return v_end;
    end if;
  exception when others then
    -- No dealership-account schema reachable: fall through to the
    -- solo record instead of failing the sweep.
    v_found := false;
  end;
  begin
    select current_period_end into v_end
      from public.user_settings
     where user_id = p_dealer_user_id;
    if found then
      return v_end;
    end if;
  exception when others then
    return null;
  end;
  return null;
end;
$$;

-- ---------------------------------------------------------------------
-- The sweep. service_role only (the box's scheduled run reaches it
-- the same way the other service functions are reached). Returns one
-- row per contract stamped by THIS run, so the run log shows exactly
-- what changed; a no-op run returns zero rows.
-- ---------------------------------------------------------------------

create or replace function public.rep_system_end_lapsed_contracts()
returns table (
  contract_id    uuid,
  dealer_user_id uuid,
  paid_through   timestamptz,
  ended_at       timestamptz
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_now timestamptz := now();
  v_c   public.rep_contracts%rowtype;
  v_pt  timestamptz;
  v_hit boolean;
begin
  for v_c in
    select c.* from public.rep_contracts c
     where c.confirmation_status = 'confirmed'
       and c.ended_at is null
       and c.discarded_at is null
       and c.voided_at is null
     order by c.created_at
  loop
    v_pt := public.rep_dealer_paid_through(v_c.dealer_user_id);
    -- More than 30 days in the past, strictly: exactly 30 days is
    -- still inside the section 5 catch-up window.
    if v_pt is not null and v_pt < v_now - interval '30 days' then
      update public.rep_contracts rc
         set ended_at     = v_now,
             ended_reason = 'payment_lapse_over_30_days',
             ended_by     = null,
             ended_source = 'system'
       where rc.id = v_c.id
         and rc.ended_at is null
      returning true into v_hit;
      if v_hit then
        contract_id    := v_c.id;
        dealer_user_id := v_c.dealer_user_id;
        paid_through   := v_pt;
        ended_at       := v_now;
        return next;
      end if;
    end if;
  end loop;
  return;
end;
$$;

-- ---------------------------------------------------------------------
-- Grants: service_role only, with the explicit anon/authenticated
-- revokes the production default privileges require (001-004
-- posture).
-- ---------------------------------------------------------------------

revoke execute on function public.rep_dealer_paid_through(uuid) from public;
revoke execute on function public.rep_system_end_lapsed_contracts() from public;

grant execute on function public.rep_dealer_paid_through(uuid) to service_role;
grant execute on function public.rep_system_end_lapsed_contracts() to service_role;

revoke execute on function public.rep_dealer_paid_through(uuid) from anon, authenticated;
revoke execute on function public.rep_system_end_lapsed_contracts() from anon, authenticated;

notify pgrst, 'reload schema';
