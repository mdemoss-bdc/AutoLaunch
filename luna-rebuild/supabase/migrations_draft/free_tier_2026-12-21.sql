-- FREE TIER (Matthew, 2026-12-21): additive only.
-- Applied to the self-hosted box DB on 2026-12-21 (the hosted
-- project is frozen and is NOT migrated). Mirrors the app
-- constants FREE_TIER_LAUNCH_MS = 2026-12-21T16:30:00Z and the
-- 30-day free window in index.html / luna-rebuild/scraper.py —
-- the launch instant and the window length must match in all
-- three places.
--
-- State model: user_settings.billing_status gains 'free'. The
-- app stamps it (with free_ends_at) the first time it observes a
-- trial that ended on/after the launch instant; until then the
-- free state is DERIVED from (billing_status, trial_ends_at,
-- free_ends_at) by every consumer — free_tier_state() below is
-- the SQL mirror of that derivation.

alter table public.user_settings
  add column if not exists free_ends_at timestamptz,
  add column if not exists free_demo_used_at timestamptz,
  add column if not exists free_demo_stock_number text,
  add column if not exists free_demo_vin text;

-- The free state of an account from its billing facts:
--   'free'         inside the 30-day window
--   'free_expired' the window has run out (inventory frozen)
--   NULL           not a free account at all
create or replace function public.free_tier_state(
  p_billing_status text,
  p_trial_ends_at timestamptz,
  p_free_ends_at timestamptz,
  p_now timestamptz
) returns text
language sql
immutable
as $$
  select case
    when p_billing_status = 'free' then
      case when p_free_ends_at is not null and p_now < p_free_ends_at
        then 'free' else 'free_expired' end
    when p_billing_status = 'trialing'
      and p_trial_ends_at is not null
      and p_now >= p_trial_ends_at
      and p_trial_ends_at >= '2026-12-21T16:30:00Z'::timestamptz
    then
      case when p_now < p_trial_ends_at + interval '30 days'
        then 'free' else 'free_expired' end
    else null
  end;
$$;

-- TRADE TASTE: a free (or free-expired) dealer whose one free
-- appraisal is already in gets no more, until they upgrade
-- (billing_status leaves the free states and this returns false).
create or replace function public.trade_free_closed(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select exists (
    select 1
    from public.user_settings s
    where s.user_id = p_user
      and public.free_tier_state(s.billing_status, s.trial_ends_at, s.free_ends_at, now()) is not null
      and (select count(*) from public.trade_appraisals t where t.user_id = p_user) >= 1
  );
$$;

-- What the public trade page asks on load: is this dealer's page
-- accepting appraisals right now? Bad tokens answer exactly like
-- submit_trade_appraisal's bad_token.
create or replace function public.trade_page_state(p_token text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare v_user uuid;
begin
  if p_token is null or length(p_token) < 8 then
    return jsonb_build_object('ok', false, 'error', 'bad_token');
  end if;
  select user_id into v_user from public.user_settings where trade_token = p_token;
  if v_user is null then
    return jsonb_build_object('ok', false, 'error', 'bad_token');
  end if;
  return jsonb_build_object('ok', true, 'accepting', not public.trade_free_closed(v_user));
end
$function$;

-- Submit-time backstop: if the page state flipped between load
-- and submit, the insert itself refuses with a named exception
-- the trade page maps to its polite not-accepting message.
create or replace function public.trade_appraisal_free_guard()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if public.trade_free_closed(NEW.user_id) then
    raise exception 'trade_free_tier_closed';
  end if;
  return NEW;
end
$function$;

drop trigger if exists trg_trade_free_guard on public.trade_appraisals;
create trigger trg_trade_free_guard
  before insert on public.trade_appraisals
  for each row execute function public.trade_appraisal_free_guard();

-- Only the page-state probe is public API. The rest are internal
-- (the trigger and the definer functions call them as owner).
revoke all on function public.free_tier_state(text, timestamptz, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.trade_free_closed(uuid) from public, anon, authenticated;
revoke all on function public.trade_appraisal_free_guard() from public, anon, authenticated;
grant execute on function public.trade_page_state(text) to anon, authenticated;
