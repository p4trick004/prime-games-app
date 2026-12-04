-- Prime Games — customer identity claims + canonical unique-customer counting
-- Target: poaxanthiifatydqbnqq.supabase.co (public). Idempotent + reversible.
-- Depends on: 0002 (customers, customer_links), 0013 (aggregates), 0022 (OTP).
--
-- MODEL
--   * An OTP proves the phone; it no longer links by itself. verify_phone_otp
--     stamps verified_at, otp_verify returns a claim preview, and the customer
--     confirms explicitly through claim_guest_history -> link_verified_phone.
--   * link_verified_phone now requires a real verification row (owner, phone,
--     verified within 15 minutes); a bare id string can no longer be replayed.
--   * Unique customers are counted over verified identity groups only. Guest
--     rows attached via 'linked' links collapse into their member anchor;
--     pending/conflict rows stay separate until an admin resolves them.
--   * Admins may only move tiers standard <-> premium. Basic/Guest status is
--     earned by booking/verification and is never assignable by hand.

-- ---------------------------------------------------------------------------
-- 1) Verification binding
-- ---------------------------------------------------------------------------
alter table public.phone_verifications add column if not exists verified_at timestamptz;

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
     set consumed_at = now(), verified_at = now()
   where id = v_row.id;

  insert into public.otp_events (phone, auth_user_id, event) values (p_phone, p_auth_user_id, 'verified');
  return jsonb_build_object('status', 'ok', 'verification_id', v_row.id, 'expires_at', v_row.expires_at);
end;
$$;

-- What would a claim attach? Counts only — no names, phones, refs or amounts.
create or replace function public.customer_claim_preview(
  p_auth_user_id uuid,
  p_phone        text
)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with eligible as (
    select c.id, c.full_name
    from public.customers c
    where c.auth_user_id is null
      and c.phone = p_phone
      and not exists (
        select 1 from public.customer_links l
        where l.customer_id = c.id and l.auth_user_id = p_auth_user_id and l.status = 'linked'
      )
  )
  select jsonb_build_object(
    'records', (select count(*) from eligible),
    'bookings', (select count(*) from public.bookings b where b.customer_id in (select id from eligible)),
    'names_distinct', (select count(distinct full_name) from eligible)
  )
$$;

-- ---------------------------------------------------------------------------
-- 2) Claim: the verification must be owned, matching and fresh
-- ---------------------------------------------------------------------------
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
  v_member       public.customers;
  v_verification public.phone_verifications;
  v_conflict     integer := 0;
  v_guests       uuid[];
  v_names        integer;
  v_ids          uuid[] := array[]::uuid[];
  v_guest        uuid;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);
  perform pg_advisory_xact_lock(hashtext('identity:' || p_phone));

  select * into v_verification
  from public.phone_verifications
  where id = p_verification_id;
  if not found
     or v_verification.auth_user_id <> p_auth_user_id
     or v_verification.phone <> p_phone
     or v_verification.verified_at is null
     or v_verification.verified_at < now() - interval '15 minutes' then
    raise exception 'verification_invalid' using errcode = 'P0001';
  end if;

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

-- ---------------------------------------------------------------------------
-- 3) Canonical counting over verified identity groups
-- ---------------------------------------------------------------------------
create or replace function public.customer_identity_map()
returns table (customer_id uuid, anchor_id uuid, alias_count bigint)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with anchors as (
    select l.customer_id, m.id as anchor_id
    from public.customer_links l
    join public.customers m on m.auth_user_id = l.auth_user_id
    where l.status = 'linked'
  )
  select c.id,
         coalesce(a.anchor_id, c.id) as anchor_id,
         count(*) over (partition by coalesce(a.anchor_id, c.id)) as alias_count
  from public.customers c
  left join anchors a on a.customer_id = c.id
$$;

create or replace function public.customer_identity_stats()
returns table (
  unique_identities bigint,
  total_records     bigint,
  registered        bigint,
  guest             bigint,
  conflicts         bigint
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with mapped as (
    select * from public.customer_identity_map()
  )
  select
    (select count(distinct anchor_id) from mapped),
    (select count(*) from mapped),
    (select count(distinct c.auth_user_id) from public.customers c where c.auth_user_id is not null),
    (select count(*) from public.customers c where c.auth_user_id is null),
    (select count(*) from public.customer_links l where l.status in ('pending', 'conflict'))
$$;

-- ---------------------------------------------------------------------------
-- 4) Admin tier authority: premium <-> standard only
-- ---------------------------------------------------------------------------
create or replace function public.admin_update_customer(
  p_customer_id     uuid,
  p_customer_tier   text default null,
  p_credit_limit    integer default null,
  p_customer_status text default null,
  p_notes           text default null,
  p_clear_notes     boolean default false,
  p_actor           text default 'system'
)
returns public.customers
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_customer public.customers;
  v_tier     text;
  v_limit    integer;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);

  if p_customer_tier is not null and p_customer_tier not in ('basic', 'standard', 'premium') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_customer_status is not null and p_customer_status not in ('active', 'suspended', 'blacklisted') then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_credit_limit is not null and (p_credit_limit < 0 or p_credit_limit > 100000000) then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_notes is not null and char_length(p_notes) > 1000 then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;
  if p_customer_tier is null and p_credit_limit is null and p_customer_status is null
     and p_notes is null and not p_clear_notes then
    raise exception 'invalid_input' using errcode = 'P0001';
  end if;

  select * into v_customer from public.customers where id = p_customer_id for update;
  if not found then
    raise exception 'customer_not_found' using errcode = 'P0002';
  end if;

  -- Basic/Guest is an earned lifecycle state, never an admin decision.
  if p_customer_tier is not null and p_customer_tier <> v_customer.customer_tier
     and (v_customer.customer_tier not in ('standard', 'premium')
          or p_customer_tier not in ('standard', 'premium')) then
    raise exception 'tier_change_not_allowed' using errcode = 'P0001';
  end if;

  v_tier := coalesce(p_customer_tier, v_customer.customer_tier);
  v_limit := coalesce(p_credit_limit, v_customer.credit_limit);
  -- DB CHECK: non-premium must have zero credit. Premium promotion without an
  -- explicit limit keeps 0 until a limit is approved.
  if v_tier <> 'premium' then
    v_limit := 0;
  end if;

  update public.customers
    set customer_tier = v_tier,
        credit_limit = v_limit,
        customer_status = coalesce(p_customer_status, customer_status),
        notes = case when p_clear_notes then null else coalesce(p_notes, notes) end
  where id = p_customer_id
  returning * into v_customer;

  if v_customer.auth_user_id is not null then
    update public.profiles
      set tier = case when v_customer.customer_tier = 'premium' then 'premium' else 'standard' end
    where id = v_customer.auth_user_id;
  end if;
  return v_customer;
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
    'public.verify_phone_otp(text, uuid, text)',
    'public.customer_claim_preview(uuid, text)',
    'public.link_verified_phone(uuid, text, uuid, text)',
    'public.customer_identity_map()',
    'public.customer_identity_stats()',
    'public.admin_update_customer(uuid, text, integer, text, text, boolean, text)'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end $$;
