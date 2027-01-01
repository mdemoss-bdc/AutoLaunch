-- =====================================================================
-- AutoLaunch Sales Rep Program: IN-APP PROMISE APPROVALS
-- (GATED CANDIDATE, not applied to production. Applies AFTER
-- 001 + 002 + 003_rep_books + 003_rep_contract_states + 004 + 005.)
--
-- Implements agreement section 2, second bullet, electronically
-- only (there is no paper route):
--   * A rep submits a requested side promise, tied to one of their
--     own contracts (a dealership).
--   * The Owner approves or declines it in the Owner tab
--     (rep-admin actions list_promises / decide_promise).
--   * Approval writes the EXACT promise text onto the contract
--     record, with the server timestamp of the approval, and the
--     promise becomes part of that contract; rep-verify.html then
--     shows it as an amendment on the contract's public record.
--   * WORD-FOR-WORD BY CONSTRUCTION: the decide function takes no
--     text parameter at all. The text it stamps onto the contract
--     is read from the submitted row itself, so no approval path
--     can restate, trim, or alter the promise. The submitted text
--     is stored exactly as submitted (only an empty or
--     whitespace-only text is refused).
--   * A promise is not active until the approval lands it on the
--     contract (agreement: "An approval that does not restate the
--     promise on the contract is not complete, and the promise is
--     not active until it appears there."). Pending and declined
--     promises never reach the contract record or the verify page.
--
-- REP IDENTITY (honest design note): reps have NO login in the
-- shipped system. There is no auth.users row for a rep; a rep's
-- only credential is their personal signup_token (reps.signup_token,
-- generated when the Owner approves the application, and already
-- the capability behind the rep's signup link). Submission
-- therefore goes through the new rep-promise Edge Function, which
-- passes the rep's signup_token to rep_submit_promise; the database
-- resolves the rep from the token and refuses any contract that is
-- not that rep's own. Possession of the token IS the identity
-- check, at exactly the same strength as the existing signup link:
-- anyone holding the link could already create contracts naming
-- that rep. The Owner tab is the only approval surface, and it is
-- owner-JWT gated as before.
-- =====================================================================

-- ---------------------------------------------------------------------
-- The contract record gains its approved amendments, on the record
-- itself: a jsonb array of {promise_id, text, approved_at}, appended
-- ONLY by rep_owner_decide_promise, in the same transaction as the
-- decision. Existing rows default to an empty array.
-- ---------------------------------------------------------------------

alter table public.rep_contracts
  add column if not exists approved_promises jsonb
    not null default '[]'::jsonb;

-- ---------------------------------------------------------------------
-- Submissions and decisions. One row per requested promise; the row
-- is the amendment record. Deletes follow the program-wide rule:
-- the shipped rep_block_delete trigger (test rows only), and test
-- cleanup needs no new path because deleting a test contract or rep
-- cascades to its promise rows (which inherit is_test from the
-- contract, so the trigger passes exactly for test fixtures).
-- ---------------------------------------------------------------------

create table if not exists public.rep_contract_promises (
  id            uuid primary key default gen_random_uuid(),
  contract_id   uuid not null references public.rep_contracts(id)
                  on delete cascade,
  rep_id        uuid not null references public.reps(id)
                  on delete cascade,
  dealer_user_id uuid not null,
  promise_text  text not null
                  check (btrim(promise_text) <> '')
                  check (char_length(promise_text) <= 2000),
  status        text not null default 'pending'
                  check (status in ('pending','approved','declined')),
  submitted_at  timestamptz not null default now(),
  submitted_via text not null default 'signup_token',
  decided_by    uuid,
  decided_at    timestamptz,
  is_test       boolean not null default false
);

create index if not exists rep_contract_promises_contract_idx
  on public.rep_contract_promises (contract_id, submitted_at);
create index if not exists rep_contract_promises_status_idx
  on public.rep_contract_promises (status, submitted_at);

drop trigger if exists rep_contract_promises_block_delete
  on public.rep_contract_promises;
create trigger rep_contract_promises_block_delete
  before delete on public.rep_contract_promises
  for each row execute function public.rep_block_delete();

alter table public.rep_contract_promises enable row level security;

revoke all on public.rep_contract_promises from anon, authenticated;

-- ---------------------------------------------------------------------
-- Submission. The rep is resolved from the signup token; the
-- contract must be that rep's own, and must still be a live record
-- to attach a promise to (not voided, discarded, or ended).
-- The text is stored exactly as submitted.
-- ---------------------------------------------------------------------

create or replace function public.rep_submit_promise(
  p_signup_token text,
  p_contract_id  uuid,
  p_promise_text text
) returns table (id uuid, status text, submitted_at timestamptz)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_rep public.reps%rowtype;
  v_c   public.rep_contracts%rowtype;
  v_id  uuid;
  v_now timestamptz := now();
begin
  if p_promise_text is null or btrim(p_promise_text) = '' then
    raise exception 'a promise text is required';
  end if;
  if char_length(p_promise_text) > 2000 then
    raise exception 'the promise text is too long (2000 characters at most)';
  end if;
  select * into v_rep from public.reps r
   where r.signup_token = p_signup_token;
  if not found then
    raise exception 'rep not found for that signup link';
  end if;
  if v_rep.status <> 'active' then
    raise exception 'this rep is not active';
  end if;
  select * into v_c from public.rep_contracts c where c.id = p_contract_id;
  if not found then
    raise exception 'contract not found';
  end if;
  if v_c.rep_id <> v_rep.id then
    raise exception 'that contract belongs to a different rep';
  end if;
  if v_c.voided_at is not null then
    raise exception 'that contract is void, so no promise can attach to it';
  end if;
  if v_c.discarded_at is not null then
    raise exception 'that contract was discarded, so no promise can attach to it';
  end if;
  if v_c.ended_at is not null then
    raise exception 'that contract has ended, so no promise can attach to it';
  end if;
  insert into public.rep_contract_promises
    (contract_id, rep_id, dealer_user_id, promise_text, is_test)
  values
    (v_c.id, v_rep.id, v_c.dealer_user_id, p_promise_text, v_c.is_test)
  returning rep_contract_promises.id into v_id;
  return query select v_id, 'pending'::text, v_now;
end;
$$;

-- ---------------------------------------------------------------------
-- Owner list: every promise with its context, full text included
-- (the Owner must see the exact words they are approving).
-- ---------------------------------------------------------------------

create or replace function public.rep_owner_list_promises()
returns table (
  id uuid, contract_id uuid, rep_id uuid, rep_name text,
  dealer_user_id uuid, dealer_name text, verification_code text,
  promise_text text, status text,
  submitted_at timestamptz, submitted_via text,
  decided_by uuid, decided_at timestamptz, is_test boolean
)
language sql
security definer
set search_path = public, extensions
as $$
  select p.id, p.contract_id, p.rep_id, r.full_name,
         p.dealer_user_id, c.dealer_name, c.verification_code,
         p.promise_text, p.status,
         p.submitted_at, p.submitted_via,
         p.decided_by, p.decided_at, p.is_test
  from public.rep_contract_promises p
  join public.reps r on r.id = p.rep_id
  join public.rep_contracts c on c.id = p.contract_id
  order by (p.status = 'pending') desc, p.submitted_at desc;
$$;

-- ---------------------------------------------------------------------
-- The decision. NO text parameter exists, on purpose: on approval
-- the submitted row's own promise_text is appended, byte for byte,
-- to the contract's approved_promises with the server timestamp of
-- the decision, in the same transaction. A decided promise cannot
-- be decided again, so the recorded words and moment cannot be
-- rewritten.
-- ---------------------------------------------------------------------

create or replace function public.rep_owner_decide_promise(
  p_id       uuid,
  p_decision text,
  p_owner_id uuid
) returns table (
  id uuid, status text, decided_at timestamptz,
  promise_text text, contract_id uuid
)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_p   public.rep_contract_promises%rowtype;
  v_now timestamptz := now();
begin
  if p_decision is null or p_decision not in ('approved','declined') then
    raise exception 'the decision must be approved or declined';
  end if;
  select * into v_p from public.rep_contract_promises pp where pp.id = p_id;
  if not found then
    raise exception 'promise not found';
  end if;
  if v_p.status <> 'pending' then
    raise exception 'this promise was already decided';
  end if;
  update public.rep_contract_promises pp
     set status     = p_decision,
         decided_by = p_owner_id,
         decided_at = v_now
   where pp.id = p_id;
  if p_decision = 'approved' then
    update public.rep_contracts rc
       set approved_promises = rc.approved_promises ||
           jsonb_build_array(jsonb_build_object(
             'promise_id',  v_p.id,
             'text',        v_p.promise_text,
             'approved_at', v_now))
     where rc.id = v_p.contract_id;
  end if;
  return query select v_p.id, p_decision, v_now,
                      v_p.promise_text, v_p.contract_id;
end;
$$;

-- ---------------------------------------------------------------------
-- Owner contract list gains the approved amendments, so the Owner
-- tab contract card shows the same promises the verify page shows.
-- 004 body verbatim except the one appended column (approved_promises
-- last, so every earlier column keeps its position).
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
  affiliation_flag boolean, affiliation_reasons text[],
  approved_promises jsonb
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
         sig.reasons,
         c.approved_promises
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

revoke execute on function public.rep_owner_list_contracts() from public;
grant execute on function public.rep_owner_list_contracts() to service_role;
revoke execute on function public.rep_owner_list_contracts() from anon, authenticated;

-- ---------------------------------------------------------------------
-- Public verification gains the approved amendments (004 shape plus
-- approved_promises appended last, so every earlier column keeps its
-- position). Only APPROVED promises are on the contract record, so
-- only approved promises can ever appear here.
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
  voided_at timestamptz,
  approved_promises jsonb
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
         c.voided_at,
         c.approved_promises
  from public.rep_contracts c
  join public.reps r on r.id = c.rep_id
  left join public.rep_contracts s on s.id = c.superseded_by_contract_id
where c.verification_token = p_token;
$$;

-- ---------------------------------------------------------------------
-- Grants: submission and owner functions are service_role only
-- (reached through the rep-promise and rep-admin Edge Functions,
-- which establish identity first); verify keeps its public grant,
-- restated because the drop above removed it.
-- ---------------------------------------------------------------------

revoke execute on function public.rep_submit_promise(text, uuid, text) from public;
revoke execute on function public.rep_owner_list_promises() from public;
revoke execute on function public.rep_owner_decide_promise(uuid, text, uuid) from public;
revoke execute on function public.rep_verify_contract(text) from public;

grant execute on function public.rep_submit_promise(text, uuid, text) to service_role;
grant execute on function public.rep_owner_list_promises() to service_role;
grant execute on function public.rep_owner_decide_promise(uuid, text, uuid) to service_role;
grant execute on function public.rep_verify_contract(text) to anon, authenticated;

revoke execute on function public.rep_submit_promise(text, uuid, text) from anon, authenticated;
revoke execute on function public.rep_owner_list_promises() from anon, authenticated;
revoke execute on function public.rep_owner_decide_promise(uuid, text, uuid) from anon, authenticated;

notify pgrst, 'reload schema';
