-- Prime Games — Phase 5: WhatsApp phone verification + non-destructive identity linking
-- Target: poaxanthiifatydqbnqq.supabase.co (public). Idempotent + reversible.
-- Depends on: 0002 (customers, customer_links), 0013 (outstanding/commitments).
--
-- MODEL
--   * A phone is proven by a one-time code delivered through the official
--     WhatsApp Cloud API (edge function). Only a SHA-256 digest of the code is
--     stored; codes expire, are single-use, attempt-limited and rate-limited.
--   * Verified identity never merges customer rows and never moves bookings,
--     rentals or payments (the ledger is append-only). Instead, guest rows that
--     share a OTP-verified phone are attached to the account through
--     customer_links rows with method 'otp', status 'linked'. Financial history
--     keeps its original IDs; read paths aggregate over the identity group.
--   * Ambiguous groups (multiple different names on one phone) are NOT linked:
--     conflict rows are recorded for manual admin review.
--
-- SECURITY: RPCs are SECURITY INVOKER, pinned search_path, service_role only.

-- ---------------------------------------------------------------------------
-- 1) Verification + event tables
-- ---------------------------------------------------------------------------
create table if not exists public.phone_verifications (
  id            uuid primary key default gen_random_uuid(),
  phone         text not null,
  auth_user_id  uuid not null,
  otp_hash      text not null,
  attempts      integer not null default 0,
  max_attempts  integer not null default 5,
  expires_at    timestamptz not null,
  consumed_at   timestamptz,
  last_sent_at  timestamptz not null default now(),
  created_at    timestamptz not null default now(),
  constraint phone_verifications_phone_check
    check (phone ~ '^255[67][0-9]{8}$'),
  constraint phone_verifications_auth_user_id_fkey
    foreign key (auth_user_id) references auth.users (id) on delete cascade,
  constraint phone_verifications_attempts_check check (attempts >= 0),
  constraint phone_verifications_expiry_check check (expires_at > created_at)
);

create unique index if not exists phone_verifications_active_key
  on public.phone_verifications (phone, auth_user_id)
  where consumed_at is null;
create index if not exists phone_verifications_phone_idx
  on public.phone_verifications (phone);
create index if not exists phone_verifications_auth_idx
  on public.phone_verifications (auth_user_id);

-- Audit trail: never contains the code or its digest.
create table if not exists public.otp_events (
  id           uuid primary key default gen_random_uuid(),
  phone        text not null,
  auth_user_id uuid,
  event        text not null,
  detail       text,
  created_at   timestamptz not null default now(),
  constraint otp_events_event_check
    check (event in ('requested', 'resent', 'send_failed', 'verified', 'failed', 'expired', 'locked'))
);

create index if not exists otp_events_phone_created_idx
  on public.otp_events (phone, created_at);
create index if not exists otp_events_auth_created_idx
  on public.otp_events (auth_user_id, created_at);

alter table public.phone_verifications enable row level security;
alter table public.otp_events enable row level security;
revoke all on public.phone_verifications from anon, authenticated;
revoke all on public.otp_events from anon, authenticated;
grant all on public.phone_verifications to service_role;
grant all on public.otp_events to service_role;

-- ---------------------------------------------------------------------------
-- 2) Identity group helpers (aggregation only; nothing is moved)
-- ---------------------------------------------------------------------------
-- Returns every customer row that belongs to the same verified identity:
-- the auth-linked member row plus guest rows attached via 'linked' links.
create or replace function public.customer_identity_ids(p_customer_id uuid)
returns uuid[]
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_auth uuid;
  v_ids  uuid[];
begin
  select auth_user_id into v_auth from public.customers where id = p_customer_id;
  if v_auth is null then
    select l.auth_user_id into v_auth
    from public.customer_links l
    where l.customer_id = p_customer_id and l.status = 'linked'
    order by l.created_at desc
    limit 1;
  end if;

  if v_auth is null then
    return array[p_customer_id];
  end if;

  select array_agg(distinct c.id) into v_ids
  from public.customers c
  left join public.customer_links l
    on l.customer_id = c.id and l.status = 'linked'
  where c.auth_user_id = v_auth or l.auth_user_id = v_auth;

  return coalesce(v_ids, array[p_customer_id]);
end;
$$;

create or replace function public.customer_group_outstanding(p_customer_id uuid)
returns integer
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(sum(public.customer_outstanding(x)), 0)::integer
  from unnest(public.customer_identity_ids(p_customer_id)) as x
$$;

create or replace function public.customer_group_commitments(p_customer_id uuid)
returns integer
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(sum(public.customer_commitments(x)), 0)::integer
  from unnest(public.customer_identity_ids(p_customer_id)) as x
$$;

-- Credit must be checked against the whole verified identity group so a guest
-- alias cannot be used to evade the limit.
create or replace function public.assert_credit_available(
  p_customer_id uuid,
  p_additional_charge integer default 0
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_limit integer;
  v_status text;
  v_outstanding integer;
begin
  select credit_limit, customer_status
    into v_limit, v_status
  from public.customers
  where id = p_customer_id
  for update;

  if not found then
    raise exception 'customer_not_found' using errcode = 'P0002';
  end if;
  if v_status <> 'active' then
    raise exception 'customer_not_active' using errcode = 'P0001';
  end if;

  v_outstanding := public.customer_group_outstanding(p_customer_id)
                   + coalesce(p_additional_charge, 0);
  if v_outstanding > v_limit then
    raise exception 'credit_limit_exceeded' using errcode = 'P0001';
  end if;
end;
$$;

-- One row per verified identity group for admin dashboards/risk views.
create or replace function public.customer_risk_summary()
returns table (
  customer_id  uuid,
  full_name    text,
  phone        text,
  customer_tier text,
  customer_status text,
  credit_limit integer,
  outstanding  integer,
  commitments  integer,
  alias_count  integer
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with linked as (
    select l.customer_id, m.id as anchor_id
    from public.customer_links l
    join public.customers m on m.auth_user_id = l.auth_user_id
    where l.status = 'linked'
  ),
  base as (
    select c.*, coalesce(linked.anchor_id, c.id) as anchor_id
    from public.customers c
    left join linked on linked.customer_id = c.id
  ),
  grouped as (
    select b.anchor_id, array_agg(b.id) as ids
    from base b
    group by b.anchor_id
  )
  select a.id, a.full_name, a.phone, a.customer_tier, a.customer_status,
         a.credit_limit,
         coalesce((select sum(public.customer_outstanding(x)) from unnest(g.ids) x), 0)::integer,
         coalesce((select sum(public.customer_commitments(x)) from unnest(g.ids) x), 0)::integer,
         coalesce(array_length(g.ids, 1), 1)
  from grouped g
  join public.customers a on a.id = g.anchor_id
  order by 7 desc, a.full_name
$$;

-- ---------------------------------------------------------------------------
-- 3) OTP RPCs
-- ---------------------------------------------------------------------------
create or replace function public.start_phone_verification(
  p_phone           text,
  p_auth_user_id    uuid,
  p_otp_hash        text,
  p_ttl_seconds     integer default 300,
  p_cooldown_seconds integer default 60,
  p_max_per_hour    integer default 5
)
returns table (verification_id uuid, expires_at timestamptz, resend boolean)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_last      timestamptz;
  v_recent    integer;
  v_prior     boolean;
  v_id        uuid;
  v_expires   timestamptz;
begin
  if p_phone is null or p_phone !~ '^255[67][0-9]{8}$' then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_auth_user_id is null then
    raise exception 'unauthorized' using errcode = 'P0001';
  end if;
  if p_otp_hash is null or char_length(p_otp_hash) < 32 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if coalesce(p_ttl_seconds, 0) not between 60 and 900 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  perform pg_advisory_xact_lock(hashtext('otp:' || p_phone));

  select max(e.created_at) into v_last
  from public.otp_events e
  where e.phone = p_phone and e.event in ('requested', 'resent');
  if v_last is not null and v_last > now() - make_interval(secs => greatest(p_cooldown_seconds, 0)) then
    raise exception 'otp_cooldown' using errcode = 'P0001';
  end if;

  select count(*) into v_recent
  from public.otp_events e
  where e.phone = p_phone
    and e.event in ('requested', 'resent')
    and e.created_at > now() - interval '1 hour';
  if v_recent >= greatest(p_max_per_hour, 1) then
    raise exception 'otp_rate_limited' using errcode = 'P0001';
  end if;

  select count(*) into v_recent
  from public.otp_events e
  where e.auth_user_id = p_auth_user_id
    and e.event in ('requested', 'resent')
    and e.created_at > now() - interval '1 hour';
  if v_recent >= greatest(p_max_per_hour, 1) * 2 then
    raise exception 'otp_rate_limited' using errcode = 'P0001';
  end if;

  select exists (
    select 1 from public.otp_events e
    where e.phone = p_phone and e.event in ('requested', 'resent')
  ) into v_prior;

  -- Invalidate any still-active code for this phone/account before issuing one.
  update public.phone_verifications v
     set consumed_at = now()
   where v.phone = p_phone and v.auth_user_id = p_auth_user_id and v.consumed_at is null;

  insert into public.phone_verifications (phone, auth_user_id, otp_hash, expires_at)
  values (p_phone, p_auth_user_id, p_otp_hash, now() + make_interval(secs => p_ttl_seconds))
  returning id, phone_verifications.expires_at into v_id, v_expires;

  insert into public.otp_events (phone, auth_user_id, event)
  values (p_phone, p_auth_user_id, case when v_prior then 'resent' else 'requested' end);

  return query select v_id, v_expires, v_prior;
end;
$$;

drop function if exists public.verify_phone_otp(text, uuid, text);

-- Returns a JSON status instead of raising for business outcomes: an exception
-- would roll back the attempt counter / invalidation it is meant to persist.
create or replace function public.verify_phone_otp(
  p_phone        text,
  p_auth_user_id uuid,
  p_otp_hash     text
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_row public.phone_verifications;
begin
  if p_phone is null or p_auth_user_id is null or p_otp_hash is null then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  perform pg_advisory_xact_lock(hashtext('otp:' || p_phone));

  select * into v_row
  from public.phone_verifications v
  where v.phone = p_phone and v.auth_user_id = p_auth_user_id and v.consumed_at is null
  order by v.created_at desc
  limit 1
  for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_row.expires_at <= now() then
    update public.phone_verifications set consumed_at = now() where id = v_row.id;
    insert into public.otp_events (phone, auth_user_id, event) values (p_phone, p_auth_user_id, 'expired');
    return jsonb_build_object('status', 'expired');
  end if;
  if v_row.attempts >= v_row.max_attempts then
    update public.phone_verifications set consumed_at = now() where id = v_row.id;
    insert into public.otp_events (phone, auth_user_id, event) values (p_phone, p_auth_user_id, 'locked');
    return jsonb_build_object('status', 'locked');
  end if;

  if v_row.otp_hash <> p_otp_hash then
    update public.phone_verifications
       set attempts = attempts + 1,
           consumed_at = case when attempts + 1 >= max_attempts then now() else consumed_at end
     where id = v_row.id;
    insert into public.otp_events (phone, auth_user_id, event) values (p_phone, p_auth_user_id, 'failed');
    return jsonb_build_object('status', 'invalid', 'attempts_left', greatest(v_row.max_attempts - v_row.attempts - 1, 0));
  end if;

  update public.phone_verifications
     set consumed_at = now()
   where id = v_row.id;

  insert into public.otp_events (phone, auth_user_id, event) values (p_phone, p_auth_user_id, 'verified');
  return jsonb_build_object('status', 'ok', 'verification_id', v_row.id, 'expires_at', v_row.expires_at);
end;
$$;

-- ---------------------------------------------------------------------------
-- 4) Attach a verified phone to the authenticated account (no merges)
-- ---------------------------------------------------------------------------
-- p_member_customer_id is the customer row owned by p_auth_user_id. Guest rows
-- with the same phone are attached via customer_links; nothing is moved and no
-- row is deleted. Multiple distinct names on the phone => conflict rows.
create or replace function public.link_verified_phone(
  p_auth_user_id      uuid,
  p_phone             text,
  p_verification_id   uuid,
  p_actor             text default 'system'
)
returns table (linked_customer_ids uuid[], conflict_count integer)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_member   public.customers;
  v_conflict integer := 0;
  v_guests   uuid[];
  v_names    integer;
  v_ids      uuid[] := array[]::uuid[];
  v_guest    uuid;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);
  perform pg_advisory_xact_lock(hashtext('identity:' || p_phone));

  select * into v_member from public.customers
  where auth_user_id = p_auth_user_id
  for update;
  if not found then
    raise exception 'customer_not_found' using errcode = 'P0002';
  end if;

  -- The phone cannot already belong to a different verified identity.
  if exists (
    select 1 from public.customers c
    where c.phone = p_phone
      and c.phone_verified_at is not null
      and (c.auth_user_id is null or c.auth_user_id <> p_auth_user_id)
  ) then
    raise exception 'phone_already_verified' using errcode = 'P0001';
  end if;

  if v_member.phone is distinct from p_phone then
    if v_member.phone_verified_at is not null then
      raise exception 'phone_conflict' using errcode = 'P0001';
    end if;
    update public.customers set phone = p_phone where id = v_member.id;
  end if;
  update public.customers
     set phone_verified_at = coalesce(phone_verified_at, now())
   where id = v_member.id;

  select array_agg(c.id) into v_guests
  from public.customers c
  where c.auth_user_id is null
    and c.phone = p_phone
    and c.id <> v_member.id;

  if v_guests is null then
    return query select v_ids, 0;
    return;
  end if;

  select count(distinct c.full_name) into v_names
  from public.customers c
  where c.id = any(v_guests);

  if v_names > 1 then
    foreach v_guest in array v_guests loop
      if not exists (
        select 1 from public.customer_links l
        where l.customer_id = v_guest and l.auth_user_id = p_auth_user_id
          and l.status in ('linked', 'conflict')
      ) then
        insert into public.customer_links
          (customer_id, auth_user_id, link_method, verified, evidence, status, resolved_at)
        values
          (v_guest, p_auth_user_id, 'otp', true, 'otp:' || p_verification_id::text, 'conflict', now());
      end if;
      v_conflict := v_conflict + 1;
    end loop;
    return query select v_ids, v_conflict;
    return;
  end if;

  foreach v_guest in array v_guests loop
    if not exists (
      select 1 from public.customer_links l
      where l.customer_id = v_guest and l.auth_user_id = p_auth_user_id
        and l.status = 'linked'
    ) then
      insert into public.customer_links
        (customer_id, auth_user_id, link_method, verified, evidence, status, resolved_at)
      values
        (v_guest, p_auth_user_id, 'otp', true, 'otp:' || p_verification_id::text, 'linked', now());
    end if;
    v_ids := array_append(v_ids, v_guest);
  end loop;

  return query select v_ids, v_conflict;
end;
$$;

-- Admin manual resolution of a flagged conflict (link or reject).
create or replace function public.resolve_identity_conflict(
  p_link_id  uuid,
  p_action   text,
  p_actor    text default 'system'
)
returns public.customer_links
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_link public.customer_links;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);
  if p_action not in ('link', 'reject') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  select * into v_link from public.customer_links where id = p_link_id for update;
  if not found then
    raise exception 'link_not_found' using errcode = 'P0002';
  end if;
  if v_link.status <> 'conflict' then
    raise exception 'link_not_conflict' using errcode = 'P0001';
  end if;
  update public.customer_links
     set status = case when p_action = 'link' then 'linked' else 'rejected' end,
         resolved_at = now()
   where id = p_link_id
  returning * into v_link;
  return v_link;
end;
$$;

-- ---------------------------------------------------------------------------
-- 5) Grants
-- ---------------------------------------------------------------------------
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.customer_identity_ids(uuid)',
    'public.customer_group_outstanding(uuid)',
    'public.customer_group_commitments(uuid)',
    'public.assert_credit_available(uuid, integer)',
    'public.customer_risk_summary()',
    'public.start_phone_verification(text, uuid, text, integer, integer, integer)',
    'public.verify_phone_otp(text, uuid, text)',
    'public.link_verified_phone(uuid, text, uuid, text)',
    'public.resolve_identity_conflict(uuid, text, text)'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end $$;
