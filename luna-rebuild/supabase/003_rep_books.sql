-- =====================================================================
-- AutoLaunch Rep Program BOOKKEEPING (Owner tab "Books"): additive
-- DDL, CANDIDATE, not applied to production. Depends on
-- 001_rep_program.sql and 002_rep_confirmation.sql (applies after
-- them). Ship step: run this file once against the production
-- database, then deploy the rep-admin candidate that calls it.
--
-- What this adds, and why:
--  * rep_monthly_figures: one row per month holding the month's
--    actuals that the app database does NOT record anywhere today.
--    billing-webhook keeps subscription STATE (plan, status, period
--    end) in user_settings / dealership_accounts, but no amounts:
--    there is no revenue ledger, no Stripe fee figure, and no refund
--    total in the database. So the month's income split, Stripe fees,
--    and refunds/chargebacks are entered here by the owner from the
--    Stripe dashboard (the same hand-entry the payout statement
--    already used, now stored once instead of re-typed per rep).
--  * rep_operating_costs: the owner's own cost entries in the
--    agreement's three remaining cost categories, each mapped to its
--    Wave expense account. Add / list / delete: these are the owner's
--    working papers, correctable by design.
--  * rep_payout_statements: one saved statement per rep per month.
--    The numbers are computed INSIDE rep_books_save_statement by
--    calling the existing public.rep_payout_calc, so a saved
--    statement, the Owner tab statement, and the Wave summary can
--    never disagree: there is exactly one payout calculation.
--  * rep_payments: money actually paid out against a statement.
--    Partial payments are normal: several rows per statement, and a
--    statement's paid total is the sum of its rows. These rows are
--    also the 1099-NEC record (amounts actually paid in the year).
--
-- Access rules match the rest of the program: RLS on, no direct
-- privileges for anon/authenticated, every function security definer
-- and granted to service_role only (the rep-admin Edge Function
-- verifies the caller is the owner first). The program's
-- no-delete triggers are deliberately NOT extended to these tables:
-- bookkeeping entries are the owner's working records and must stay
-- correctable; every write still flows through the owner-gated
-- functions below.
--
-- Contract events (rep_books_contract_events) read only columns that
-- exist at this file's base (001 + 002). The parallel discarded /
-- ended-for-lapse contract-state candidate adds its state columns
-- separately; this function FEATURE-DETECTS discarded_at / ended_at
-- (and ended_reason) at run time and includes those events when the
-- columns are present, so the two candidates compose in either ship
-- order with no change here.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------

create table if not exists public.rep_monthly_figures (
  period              text primary key
                      check (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  income_post         numeric not null default 0 check (income_post >= 0),
  income_automate     numeric not null default 0 check (income_automate >= 0),
  income_group        numeric not null default 0 check (income_group >= 0),
  stripe_fees         numeric not null default 0 check (stripe_fees >= 0),
  refunds_chargebacks numeric not null default 0 check (refunds_chargebacks >= 0),
  paying_accounts     integer not null default 0 check (paying_accounts >= 0),
  updated_at          timestamptz not null default now()
);

create table if not exists public.rep_operating_costs (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  period      text not null check (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  category    text not null check (category in
                ('server_hosting','domains_dns','software')),
  amount      numeric not null check (amount > 0),
  entry_date  date not null,
  note        text,
  is_test     boolean not null default false
);

create index if not exists rep_operating_costs_period_idx
  on public.rep_operating_costs (period);

create table if not exists public.rep_payout_statements (
  id              uuid primary key default gen_random_uuid(),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  rep_id          uuid not null references public.reps(id),
  period          text not null check (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  rep_gross       numeric not null,
  total_gross     numeric not null,
  total_costs     numeric not null,
  paying_accounts integer not null,
  rate            numeric not null,
  cost_share      numeric not null,
  owner_fee       numeric not null,
  owner_fee_share numeric not null,
  net             numeric not null,
  rep_pay         numeric not null,
  is_test         boolean not null default false,
  unique (rep_id, period)
);

create table if not exists public.rep_payments (
  id           uuid primary key default gen_random_uuid(),
  created_at   timestamptz not null default now(),
  statement_id uuid not null references public.rep_payout_statements(id),
  amount       numeric not null check (amount > 0),
  paid_on      date not null,
  method       text not null check (method in ('ach','check','paypal')),
  reference    text,
  is_test      boolean not null default false
);

create index if not exists rep_payments_statement_idx
  on public.rep_payments (statement_id);

alter table public.rep_monthly_figures  enable row level security;
alter table public.rep_operating_costs   enable row level security;
alter table public.rep_payout_statements enable row level security;
alter table public.rep_payments          enable row level security;

revoke all on public.rep_monthly_figures, public.rep_operating_costs,
              public.rep_payout_statements, public.rep_payments
  from anon, authenticated;

-- ---------------------------------------------------------------------
-- Helpers (internal; still service_role only)
-- ---------------------------------------------------------------------

-- The month's total operating costs under the agreement: the three
-- entered categories plus Stripe fees and refunds/chargebacks from
-- the month figures. Test cost rows count only toward a test rep's
-- statement (p_include_test), never toward a real one.
create or replace function public.rep_books_total_costs(
  p_period text,
  p_include_test boolean default false
)
returns numeric
language sql
security definer
set search_path = public, extensions
as $$
  select coalesce((select sum(amount) from public.rep_operating_costs
                    where period = p_period
                      and (p_include_test or not is_test)), 0)
       + coalesce((select stripe_fees + refunds_chargebacks
                     from public.rep_monthly_figures
                    where period = p_period), 0);
$$;

create or replace function public.rep_books_total_gross(p_period text)
returns numeric
language sql
security definer
set search_path = public, extensions
as $$
  select coalesce((select income_post + income_automate + income_group
                     from public.rep_monthly_figures
                    where period = p_period), 0);
$$;

-- ---------------------------------------------------------------------
-- Month figures
-- ---------------------------------------------------------------------

create or replace function public.rep_books_set_figures(
  p_period              text,
  p_income_post         numeric,
  p_income_automate     numeric,
  p_income_group        numeric,
  p_stripe_fees         numeric,
  p_refunds_chargebacks numeric,
  p_paying_accounts     integer
) returns table (
  period text, income_post numeric, income_automate numeric,
  income_group numeric, stripe_fees numeric,
  refunds_chargebacks numeric, paying_accounts integer,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  insert into public.rep_monthly_figures (
    period, income_post, income_automate, income_group,
    stripe_fees, refunds_chargebacks, paying_accounts, updated_at
  ) values (
    p_period, coalesce(p_income_post, 0), coalesce(p_income_automate, 0),
    coalesce(p_income_group, 0), coalesce(p_stripe_fees, 0),
    coalesce(p_refunds_chargebacks, 0), coalesce(p_paying_accounts, 0),
    now()
  )
  on conflict on constraint rep_monthly_figures_pkey do update set
    income_post = excluded.income_post,
    income_automate = excluded.income_automate,
    income_group = excluded.income_group,
    stripe_fees = excluded.stripe_fees,
    refunds_chargebacks = excluded.refunds_chargebacks,
    paying_accounts = excluded.paying_accounts,
    updated_at = now();
  return query
    select f.period, f.income_post, f.income_automate, f.income_group,
           f.stripe_fees, f.refunds_chargebacks, f.paying_accounts,
           f.updated_at
      from public.rep_monthly_figures f
     where f.period = p_period;
end;
$$;

create or replace function public.rep_books_get_figures(p_period text)
returns table (
  period text, income_post numeric, income_automate numeric,
  income_group numeric, stripe_fees numeric,
  refunds_chargebacks numeric, paying_accounts integer,
  updated_at timestamptz
)
language sql
security definer
set search_path = public, extensions
as $$
  select f.period, f.income_post, f.income_automate, f.income_group,
         f.stripe_fees, f.refunds_chargebacks, f.paying_accounts,
         f.updated_at
    from public.rep_monthly_figures f
   where f.period = p_period;
$$;

-- ---------------------------------------------------------------------
-- Operating cost entries
-- ---------------------------------------------------------------------

create or replace function public.rep_books_add_cost(
  p_period   text,
  p_category text,
  p_amount   numeric,
  p_entry_date date,
  p_note     text default null,
  p_is_test  boolean default false
) returns table (
  id uuid, period text, category text, amount numeric,
  entry_date date, note text, is_test boolean
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
begin
  insert into public.rep_operating_costs
    (period, category, amount, entry_date, note, is_test)
  values
    (p_period, p_category, p_amount,
     coalesce(p_entry_date,
              (p_period || '-01')::date),
     nullif(btrim(coalesce(p_note, '')), ''),
     coalesce(p_is_test, false))
  returning rep_operating_costs.id into v_id;
  return query
    select c.id, c.period, c.category, c.amount, c.entry_date,
           c.note, c.is_test
      from public.rep_operating_costs c where c.id = v_id;
end;
$$;

create or replace function public.rep_books_list_costs(p_period text)
returns table (
  id uuid, period text, category text, amount numeric,
  entry_date date, note text, is_test boolean, created_at timestamptz
)
language sql
security definer
set search_path = public, extensions
as $$
  select c.id, c.period, c.category, c.amount, c.entry_date, c.note,
         c.is_test, c.created_at
    from public.rep_operating_costs c
   where c.period = p_period
   order by c.entry_date, c.created_at;
$$;

create or replace function public.rep_books_delete_cost(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  delete from public.rep_operating_costs where id = p_id;
  if not found then
    raise exception 'cost entry not found';
  end if;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- Statements. Saved by calling rep_payout_calc: the one calculation.
-- Re-saving a statement for the same rep and month recomputes it from
-- the current figures and costs (payments already recorded stay
-- attached; the paid total simply compares against the new total).
-- ---------------------------------------------------------------------

create or replace function public.rep_books_save_statement(
  p_rep_id   uuid,
  p_period   text,
  p_rep_gross numeric
) returns table (
  id uuid, rep_id uuid, rep_name text, period text,
  rep_gross numeric, total_gross numeric, total_costs numeric,
  paying_accounts integer, rate numeric, cost_share numeric,
  owner_fee numeric, owner_fee_share numeric, net numeric,
  rep_pay numeric, paid_total numeric, balance_due numeric,
  is_test boolean
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_rep   public.reps%rowtype;
  v_fig   public.rep_monthly_figures%rowtype;
  v_total_gross numeric;
  v_total_costs numeric;
  v_calc  record;
  v_id    uuid;
begin
  select * into v_rep from public.reps where reps.id = p_rep_id;
  if not found then
    raise exception 'rep not found';
  end if;
  select * into v_fig from public.rep_monthly_figures
   where rep_monthly_figures.period = p_period;
  if not found then
    raise exception 'enter the month figures before running statements';
  end if;
  v_total_gross := v_fig.income_post + v_fig.income_automate + v_fig.income_group;
  v_total_costs := public.rep_books_total_costs(p_period, v_rep.is_test);

  select * into v_calc
    from public.rep_payout_calc(
      coalesce(p_rep_gross, 0), v_total_gross, v_total_costs,
      v_fig.paying_accounts, v_rep.commission_rate);

  insert into public.rep_payout_statements (
    rep_id, period, rep_gross, total_gross, total_costs,
    paying_accounts, rate, cost_share, owner_fee, owner_fee_share,
    net, rep_pay, is_test, updated_at
  ) values (
    v_rep.id, p_period, coalesce(p_rep_gross, 0), v_total_gross,
    v_total_costs, v_fig.paying_accounts, v_rep.commission_rate,
    v_calc.cost_share, v_calc.owner_fee, v_calc.owner_fee_share,
    v_calc.net, v_calc.rep_pay, v_rep.is_test, now()
  )
  on conflict on constraint rep_payout_statements_rep_id_period_key do update set
    rep_gross = excluded.rep_gross,
    total_gross = excluded.total_gross,
    total_costs = excluded.total_costs,
    paying_accounts = excluded.paying_accounts,
    rate = excluded.rate,
    cost_share = excluded.cost_share,
    owner_fee = excluded.owner_fee,
    owner_fee_share = excluded.owner_fee_share,
    net = excluded.net,
    rep_pay = excluded.rep_pay,
    updated_at = now()
  returning rep_payout_statements.id into v_id;

  return query
    select s.id, s.rep_id, v_rep.full_name, s.period, s.rep_gross,
           s.total_gross, s.total_costs, s.paying_accounts, s.rate,
           s.cost_share, s.owner_fee, s.owner_fee_share, s.net,
           s.rep_pay,
           coalesce((select sum(p.amount) from public.rep_payments p
                      where p.statement_id = s.id), 0),
           s.rep_pay - coalesce((select sum(p.amount)
                                   from public.rep_payments p
                                  where p.statement_id = s.id), 0),
           s.is_test
      from public.rep_payout_statements s
     where s.id = v_id;
end;
$$;

create or replace function public.rep_books_list_statements(p_period text)
returns table (
  id uuid, rep_id uuid, rep_name text, period text,
  rep_gross numeric, total_gross numeric, total_costs numeric,
  paying_accounts integer, rate numeric, cost_share numeric,
  owner_fee numeric, owner_fee_share numeric, net numeric,
  rep_pay numeric, paid_total numeric, balance_due numeric,
  is_test boolean, updated_at timestamptz
)
language sql
security definer
set search_path = public, extensions
as $$
  select s.id, s.rep_id, r.full_name, s.period, s.rep_gross,
         s.total_gross, s.total_costs, s.paying_accounts, s.rate,
         s.cost_share, s.owner_fee, s.owner_fee_share, s.net, s.rep_pay,
         coalesce((select sum(p.amount) from public.rep_payments p
                    where p.statement_id = s.id), 0),
         s.rep_pay - coalesce((select sum(p.amount)
                                 from public.rep_payments p
                                where p.statement_id = s.id), 0),
         s.is_test, s.updated_at
    from public.rep_payout_statements s
    join public.reps r on r.id = s.rep_id
   where s.period = p_period
   order by r.full_name;
$$;

-- ---------------------------------------------------------------------
-- Payments against a statement
-- ---------------------------------------------------------------------

create or replace function public.rep_books_record_payment(
  p_statement_id uuid,
  p_amount       numeric,
  p_paid_on      date,
  p_method       text,
  p_reference    text default null
) returns table (
  id uuid, statement_id uuid, amount numeric, paid_on date,
  method text, reference text, is_test boolean
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_stmt public.rep_payout_statements%rowtype;
  v_id uuid;
begin
  select * into v_stmt from public.rep_payout_statements
   where rep_payout_statements.id = p_statement_id;
  if not found then
    raise exception 'statement not found';
  end if;
  if p_method not in ('ach','check','paypal') then
    raise exception 'method must be ach, check, or paypal';
  end if;
  insert into public.rep_payments
    (statement_id, amount, paid_on, method, reference, is_test)
  values
    (p_statement_id, p_amount,
     coalesce(p_paid_on, current_date), p_method,
     nullif(btrim(coalesce(p_reference, '')), ''), v_stmt.is_test)
  returning rep_payments.id into v_id;
  return query
    select p.id, p.statement_id, p.amount, p.paid_on, p.method,
           p.reference, p.is_test
      from public.rep_payments p where p.id = v_id;
end;
$$;

create or replace function public.rep_books_list_payments(
  p_statement_id uuid
)
returns table (
  id uuid, statement_id uuid, amount numeric, paid_on date,
  method text, reference text, is_test boolean, created_at timestamptz
)
language sql
security definer
set search_path = public, extensions
as $$
  select p.id, p.statement_id, p.amount, p.paid_on, p.method,
         p.reference, p.is_test, p.created_at
    from public.rep_payments p
   where p.statement_id = p_statement_id
   order by p.paid_on, p.created_at;
$$;

create or replace function public.rep_books_delete_payment(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  delete from public.rep_payments where id = p_id;
  if not found then
    raise exception 'payment not found';
  end if;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- Contract events for a month (informational lines on the summary).
-- Base columns only: contract creation and confirmation decisions
-- (002). Ended-for-lapse and discarded events are added by the
-- parallel contract-state candidate; they are FEATURE-DETECTED here
-- so this function works before and after that candidate ships.
-- ---------------------------------------------------------------------

create or replace function public.rep_books_contract_events(
  p_period text,
  p_include_test boolean default false
)
returns table (
  event_date date, rep_name text, dealer_name text,
  verification_code text, event text, detail text
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_has_ended     boolean;
  v_has_discarded boolean;
  v_has_reason    boolean;
begin
  return query
    select (c.created_at at time zone 'America/New_York')::date,
           r.full_name, c.dealer_name, c.verification_code,
           'contract_created',
           'Contract created (' || c.confirmation_status || ').'
      from public.rep_contracts c
      join public.reps r on r.id = c.rep_id
     where to_char(c.created_at at time zone 'America/New_York',
                   'YYYY-MM') = p_period
       and (p_include_test or not c.is_test)
    union all
    select (c.confirmation_decided_at at time zone 'America/New_York')::date,
           r.full_name, c.dealer_name, c.verification_code,
           'confirmation_' || c.confirmation_status,
           case c.confirmation_channel
             when 'link' then 'Dealership confirmed or declined from the confirmation link.'
             when 'registration' then 'Dealership answered during registration.'
             when 'owner' then 'Decided by owner override; the note is on the contract record.'
             else 'Confirmation decided.'
           end
      from public.rep_contracts c
      join public.reps r on r.id = c.rep_id
     where c.confirmation_decided_at is not null
       and to_char(c.confirmation_decided_at at time zone 'America/New_York',
                   'YYYY-MM') = p_period
       and c.confirmation_status in ('confirmed','declined')
       and (p_include_test or not c.is_test);

  select exists (select 1 from information_schema.columns
                  where table_schema = 'public'
                    and table_name = 'rep_contracts'
                    and column_name = 'ended_at'),
         exists (select 1 from information_schema.columns
                  where table_schema = 'public'
                    and table_name = 'rep_contracts'
                    and column_name = 'discarded_at'),
         exists (select 1 from information_schema.columns
                  where table_schema = 'public'
                    and table_name = 'rep_contracts'
                    and column_name = 'ended_reason')
    into v_has_ended, v_has_discarded, v_has_reason;

  if v_has_ended then
    return query execute
      'select (c.ended_at at time zone ''America/New_York'')::date,
              r.full_name, c.dealer_name, c.verification_code,
              ''contract_ended'',
              ' || case when v_has_reason
                   then '''Contract ended. Reason on the record: '' || coalesce(c.ended_reason, ''not stated'') || ''.'''
                   else '''Contract ended.''' end || '
         from public.rep_contracts c
         join public.reps r on r.id = c.rep_id
        where c.ended_at is not null
          and to_char(c.ended_at at time zone ''America/New_York'',
                      ''YYYY-MM'') = $1
          and ($2 or not c.is_test)'
      using p_period, p_include_test;
  end if;

  if v_has_discarded then
    return query execute
      'select (c.discarded_at at time zone ''America/New_York'')::date,
              r.full_name, c.dealer_name, c.verification_code,
              ''contract_discarded'',
              ''Contract marked discarded (replaced; no longer active).''
         from public.rep_contracts c
         join public.reps r on r.id = c.rep_id
        where c.discarded_at is not null
          and to_char(c.discarded_at at time zone ''America/New_York'',
                      ''YYYY-MM'') = $1
          and ($2 or not c.is_test)'
      using p_period, p_include_test;
  end if;
  return;
end;
$$;

-- ---------------------------------------------------------------------
-- The Wave-ready month lines. One row per line Matt keys into Wave:
-- month-end dated accrual lines (income, fees, cost categories,
-- refunds) plus one line per actual rep payment, dated the day it
-- was paid. Account names are the exact Wave chart strings.
-- Informational contract events ride along with kind = 'info' and
-- no amounts.
-- ---------------------------------------------------------------------

create or replace function public.rep_books_month_lines(
  p_period text,
  p_include_test boolean default false
)
returns table (
  line_date date, wave_account text, debit numeric, credit numeric,
  memo text, kind text, sort integer
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_month_end date := (date_trunc('month',
                        (p_period || '-01')::date)
                      + interval '1 month - 1 day')::date;
  v_month_label text := to_char((p_period || '-01')::date,
                                'FMMonth YYYY');
  v_fig public.rep_monthly_figures%rowtype;
begin
  select * into v_fig from public.rep_monthly_figures
   where rep_monthly_figures.period = p_period;

  if found then
    if v_fig.income_post > 0 then
      return query select v_month_end, 'Subscription Income - Post',
        null::numeric, v_fig.income_post,
        'Subscription income, ' || v_month_label || '.',
        'income', 10;
    end if;
    if v_fig.income_automate > 0 then
      return query select v_month_end, 'Subscription Income - Automate',
        null::numeric, v_fig.income_automate,
        'Subscription income, ' || v_month_label || '.',
        'income', 11;
    end if;
    if v_fig.income_group > 0 then
      return query select v_month_end, 'Subscription Income - Group',
        null::numeric, v_fig.income_group,
        'Subscription income, ' || v_month_label || '.',
        'income', 12;
    end if;
    if v_fig.stripe_fees > 0 then
      return query select v_month_end, 'Stripe Processing Fees',
        v_fig.stripe_fees, null::numeric,
        'Stripe processing fees, ' || v_month_label ||
          ' (from the Stripe dashboard).',
        'expense', 20;
    end if;
    if v_fig.refunds_chargebacks > 0 then
      return query select v_month_end, 'Refunds and Chargebacks',
        v_fig.refunds_chargebacks, null::numeric,
        'Refunds and chargebacks, ' || v_month_label ||
          ' (from the Stripe dashboard).',
        'expense', 21;
    end if;
  end if;

  return query
    select v_month_end,
           case c.category
             when 'server_hosting' then 'Server and Hosting'
             when 'domains_dns' then 'Domains and DNS'
             when 'software' then 'Software Subscriptions'
           end,
           sum(c.amount), null::numeric,
           case c.category
             when 'server_hosting' then 'Server and hosting costs, '
             when 'domains_dns' then 'Domains and DNS costs, '
             when 'software' then 'Software subscription costs, '
           end || v_month_label || ' (' ||
             count(*)::text ||
             case when count(*) = 1 then ' entry' else ' entries' end ||
             ' in the app).',
           'expense',
           case c.category
             when 'server_hosting' then 30
             when 'domains_dns' then 31
             else 32
           end
      from public.rep_operating_costs c
     where c.period = p_period
       and (p_include_test or not c.is_test)
     group by c.category;

  return query
    select p.paid_on, 'Contractor Payments - Sales Reps',
           p.amount, null::numeric,
           'Rep payout to ' || r.full_name || ' for the ' ||
             to_char((s.period || '-01')::date, 'FMMonth YYYY') ||
             ' statement, paid by ' ||
             case p.method
               when 'ach' then 'direct deposit'
               when 'check' then 'mailed check'
               else 'PayPal'
             end ||
             coalesce(' (' || p.reference || ')', '') || '.',
           'payment', 40
      from public.rep_payments p
      join public.rep_payout_statements s on s.id = p.statement_id
      join public.reps r on r.id = s.rep_id
     where s.period = p_period
       and (p_include_test or not p.is_test)
     order by p.paid_on, r.full_name;

  return query
    select e.event_date, null::text, null::numeric, null::numeric,
           'Contract event: ' || e.dealer_name || ' (rep ' ||
             e.rep_name || ', contract ' || e.verification_code ||
             '): ' || e.detail,
           'info', 50
      from public.rep_books_contract_events(p_period, p_include_test) e
     order by e.event_date;
  return;
end;
$$;

-- ---------------------------------------------------------------------
-- Per-rep year to date. The 1099-NEC flag follows what was actually
-- PAID in the calendar year (paid_on), which is what the form
-- reports; statement totals are shown alongside for context.
-- ---------------------------------------------------------------------

create or replace function public.rep_books_rep_ytd(p_year integer)
returns table (
  rep_id uuid, rep_name text, statement_pay_total numeric,
  paid_total numeric, needs_1099 boolean, is_test boolean
)
language sql
security definer
set search_path = public, extensions
as $$
  select r.id, r.full_name,
         coalesce((select sum(s.rep_pay)
                     from public.rep_payout_statements s
                    where s.rep_id = r.id
                      and left(s.period, 4) = p_year::text), 0),
         coalesce((select sum(p.amount)
                     from public.rep_payments p
                     join public.rep_payout_statements s2
                       on s2.id = p.statement_id
                    where s2.rep_id = r.id
                      and extract(year from p.paid_on) = p_year), 0),
         coalesce((select sum(p.amount)
                     from public.rep_payments p
                     join public.rep_payout_statements s2
                       on s2.id = p.statement_id
                    where s2.rep_id = r.id
                      and extract(year from p.paid_on) = p_year), 0)
           >= 600,
         r.is_test
    from public.reps r
   order by r.full_name;
$$;

-- ---------------------------------------------------------------------
-- Test cleanup for the books tables (fixture data only). Statements
-- and payments follow their rep's is_test flag; cost rows carry
-- their own. Figures rows are keyed by period and are removed by
-- period so a fixture month leaves nothing behind.
-- ---------------------------------------------------------------------

create or replace function public.rep_books_delete_test_data(
  p_period text
) returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  delete from public.rep_payments p
   using public.rep_payout_statements s
   where p.statement_id = s.id
     and s.period = p_period and s.is_test;
  delete from public.rep_payments where is_test;
  delete from public.rep_payout_statements
   where period = p_period and is_test;
  delete from public.rep_operating_costs
   where period = p_period and is_test;
  delete from public.rep_monthly_figures where period = p_period;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- Grants: service_role only, with the explicit anon/authenticated
-- revokes baked in (the first rep ship found production default
-- privileges silently granting anon EXECUTE; do not relearn it).
-- ---------------------------------------------------------------------

revoke execute on function public.rep_books_total_costs(text, boolean) from public, anon, authenticated;
revoke execute on function public.rep_books_total_gross(text) from public, anon, authenticated;
revoke execute on function public.rep_books_set_figures(text, numeric, numeric, numeric, numeric, numeric, integer) from public, anon, authenticated;
revoke execute on function public.rep_books_get_figures(text) from public, anon, authenticated;
revoke execute on function public.rep_books_add_cost(text, text, numeric, date, text, boolean) from public, anon, authenticated;
revoke execute on function public.rep_books_list_costs(text) from public, anon, authenticated;
revoke execute on function public.rep_books_delete_cost(uuid) from public, anon, authenticated;
revoke execute on function public.rep_books_save_statement(uuid, text, numeric) from public, anon, authenticated;
revoke execute on function public.rep_books_list_statements(text) from public, anon, authenticated;
revoke execute on function public.rep_books_record_payment(uuid, numeric, date, text, text) from public, anon, authenticated;
revoke execute on function public.rep_books_list_payments(uuid) from public, anon, authenticated;
revoke execute on function public.rep_books_delete_payment(uuid) from public, anon, authenticated;
revoke execute on function public.rep_books_contract_events(text, boolean) from public, anon, authenticated;
revoke execute on function public.rep_books_month_lines(text, boolean) from public, anon, authenticated;
revoke execute on function public.rep_books_rep_ytd(integer) from public, anon, authenticated;
revoke execute on function public.rep_books_delete_test_data(text) from public, anon, authenticated;

grant execute on function public.rep_books_total_costs(text, boolean) to service_role;
grant execute on function public.rep_books_total_gross(text) to service_role;
grant execute on function public.rep_books_set_figures(text, numeric, numeric, numeric, numeric, numeric, integer) to service_role;
grant execute on function public.rep_books_get_figures(text) to service_role;
grant execute on function public.rep_books_add_cost(text, text, numeric, date, text, boolean) to service_role;
grant execute on function public.rep_books_list_costs(text) to service_role;
grant execute on function public.rep_books_delete_cost(uuid) to service_role;
grant execute on function public.rep_books_save_statement(uuid, text, numeric) to service_role;
grant execute on function public.rep_books_list_statements(text) to service_role;
grant execute on function public.rep_books_record_payment(uuid, numeric, date, text, text) to service_role;
grant execute on function public.rep_books_list_payments(uuid) to service_role;
grant execute on function public.rep_books_delete_payment(uuid) to service_role;
grant execute on function public.rep_books_contract_events(text, boolean) to service_role;
grant execute on function public.rep_books_month_lines(text, boolean) to service_role;
grant execute on function public.rep_books_rep_ytd(integer) to service_role;
grant execute on function public.rep_books_delete_test_data(text) to service_role;
