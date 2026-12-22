-- Prime Games — verified-first identity claims and durable SMS outbox
-- Forward-only remediation for 0022/0025/0027. Apply with the matching Edge release.
-- Preflight: duplicate linked customer rows or provider message IDs must be reviewed
-- before creating the unique indexes below; do not delete audit history to bypass them.

alter table public.notification_events alter column rental_id drop not null;
alter table public.notification_events add column if not exists claim_token uuid;
alter table public.notification_events drop constraint if exists notification_events_kind_check;
alter table public.notification_events add constraint notification_events_kind_check
  check (kind in ('booking_confirmed', 'rental_started', 'reminder_24h',
                  'reminder_1h', 'due', 'overdue', 'extension_confirmed',
                  'extension_declined', 'rental_returned', 'emergency_contact',
                  'account_notice'));

update public.notification_events
   set status = case when attempts >= 5 then 'failed' else 'pending' end,
       attempts = attempts + 1,
       next_attempt_at = now(),
       last_error = 'processing_timeout',
       claim_token = null
 where status = 'processing';

create unique index if not exists notification_events_provider_uidx
  on public.notification_events (provider_message_id)
  where provider_message_id is not null;

alter table public.phone_verifications add column if not exists claimed_at timestamptz;
alter table public.otp_events add column if not exists verification_id uuid references public.phone_verifications(id);
alter table public.otp_events add column if not exists quota_released_at timestamptz;
create index if not exists otp_events_verification_idx on public.otp_events (verification_id);

update public.phone_verifications v
   set claimed_at = coalesce(v.claimed_at, now())
 where exists (
   select 1 from public.customer_links l
   where l.link_method = 'otp' and l.evidence = 'otp:' || v.id::text
 );

create unique index if not exists customer_links_one_linked_identity_uidx
  on public.customer_links (customer_id) where status = 'linked';

create or replace function public.link_customer_auth(
  p_customer_id uuid,
  p_auth_user_id uuid,
  p_method text,
  p_evidence text default null
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing uuid;
begin
  if p_method <> 'admin_assisted' then
    raise exception 'unverified_link_method' using errcode = 'P0001';
  end if;
  if p_evidence is null or char_length(btrim(p_evidence)) < 3 then
    raise exception 'link_evidence_required' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtext(p_auth_user_id::text));
  select id into v_existing from public.customers where auth_user_id = p_auth_user_id;
  if v_existing is not null and v_existing <> p_customer_id then
    insert into public.customer_links (customer_id, auth_user_id, link_method, verified, evidence, status, resolved_at)
    values (p_customer_id, p_auth_user_id, p_method, true, p_evidence, 'conflict', now());
    raise exception 'auth_user_already_linked' using errcode = 'P0001';
  end if;
  perform 1 from public.customers where id = p_customer_id for update;
  if not found then
    raise exception 'customer_not_found' using errcode = 'P0002';
  end if;
  update public.customers
     set auth_user_id = p_auth_user_id,
         customer_tier = case when customer_tier = 'basic' then 'standard' else customer_tier end
   where id = p_customer_id;
  insert into public.customer_links (customer_id, auth_user_id, link_method, verified, evidence, status, resolved_at)
  values (p_customer_id, p_auth_user_id, p_method, true, p_evidence, 'linked', now());
  return p_customer_id;
end;
$$;

create or replace function public.link_verified_phone(
  p_auth_user_id uuid,
  p_phone text,
  p_verification_id uuid,
  p_actor text default 'system'
)
returns table (linked_customer_ids uuid[], conflict_count integer)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_member public.customers;
  v_verification public.phone_verifications;
  v_conflict integer := 0;
  v_guests uuid[];
  v_names integer;
  v_ids uuid[] := array[]::uuid[];
  v_guest uuid;
  v_profile_name text;
  v_profile_email text;
begin
  perform set_config('app.actor', coalesce(p_actor, 'system'), true);
  perform pg_advisory_xact_lock(hashtext(p_auth_user_id::text));
  perform pg_advisory_xact_lock(hashtext('identity:' || p_phone));

  select * into v_verification from public.phone_verifications
  where id = p_verification_id for update;
  if not found
     or v_verification.auth_user_id <> p_auth_user_id
     or v_verification.phone <> p_phone
     or v_verification.verified_at is null
     or v_verification.verified_at > now()
     or v_verification.verified_at < now() - interval '15 minutes' then
    raise exception 'verification_invalid' using errcode = 'P0001';
  end if;

  if v_verification.claimed_at is not null then
    select coalesce(array_agg(l.customer_id) filter (where l.status = 'linked'), array[]::uuid[]),
           count(*) filter (where l.status = 'conflict')::integer
      into v_ids, v_conflict
    from public.customer_links l
    join public.customers c on c.id = l.customer_id
    where l.auth_user_id = p_auth_user_id and c.phone = p_phone
      and l.status in ('linked', 'conflict');
    return query select v_ids, v_conflict;
    return;
  end if;

  if exists (
    select 1 from public.customers c
    where c.phone = p_phone and c.phone_verified_at is not null
      and (c.auth_user_id is null or c.auth_user_id <> p_auth_user_id)
  ) then
    raise exception 'phone_already_verified' using errcode = 'P0001';
  end if;

  select * into v_member from public.customers where auth_user_id = p_auth_user_id for update;
  if found and v_member.phone is distinct from p_phone then
    if v_member.phone_verified_at is not null then
      raise exception 'phone_conflict' using errcode = 'P0001';
    end if;
    update public.customers set phone = p_phone where id = v_member.id returning * into v_member;
  end if;

  select array_agg(c.id) into v_guests
  from (
    select id from public.customers
    where auth_user_id is null and phone = p_phone
      and (v_member.id is null or id <> v_member.id)
      and not exists (
        select 1 from public.customer_links l
        where customer_id = id and status = 'linked' and auth_user_id <> p_auth_user_id
      )
    order by created_at, id
    for update
  ) c;

  if v_member.id is null and v_guests is not null then
    select c.* into v_member from public.customers c where c.id = v_guests[1];
    update public.customers
       set auth_user_id = p_auth_user_id,
           customer_tier = case when customer_tier = 'basic' then 'standard' else customer_tier end,
           phone_verified_at = coalesce(phone_verified_at, now())
     where id = v_member.id returning * into v_member;
    insert into public.customer_links
      (customer_id, auth_user_id, link_method, verified, evidence, status, resolved_at)
    values
      (v_member.id, p_auth_user_id, 'otp', true, 'otp:' || p_verification_id::text, 'linked', now());
    v_guests := array_remove(v_guests, v_member.id);
  elsif v_member.id is null then
    select nullif(btrim(p.full_name), ''), nullif(btrim(p.email), '')
      into v_profile_name, v_profile_email
    from public.profiles p where p.id = p_auth_user_id;
    insert into public.customers
      (full_name, phone, email, customer_tier, customer_status, credit_limit, auth_user_id, phone_verified_at)
    values
      (coalesce(v_profile_name, 'Member'), p_phone, v_profile_email, 'standard', 'active', 0, p_auth_user_id, now())
    returning * into v_member;
  else
    update public.customers set phone_verified_at = coalesce(phone_verified_at, now())
    where id = v_member.id returning * into v_member;
  end if;

  if v_guests is not null and array_length(v_guests, 1) > 0 then
    select count(distinct c.full_name) into v_names from public.customers c where c.id = any(v_guests);
    if v_names > 1 then
      foreach v_guest in array v_guests loop
        if not exists (
          select 1 from public.customer_links l
          where l.customer_id = v_guest and l.auth_user_id = p_auth_user_id and l.status in ('linked', 'conflict')
        ) then
          insert into public.customer_links
            (customer_id, auth_user_id, link_method, verified, evidence, status, resolved_at)
          values
            (v_guest, p_auth_user_id, 'otp', true, 'otp:' || p_verification_id::text, 'conflict', now());
        end if;
        v_conflict := v_conflict + 1;
      end loop;
    else
      foreach v_guest in array v_guests loop
        insert into public.customer_links
          (customer_id, auth_user_id, link_method, verified, evidence, status, resolved_at)
        values
          (v_guest, p_auth_user_id, 'otp', true, 'otp:' || p_verification_id::text, 'linked', now())
        on conflict do nothing;
        v_ids := array_append(v_ids, v_guest);
      end loop;
    end if;
  end if;

  update public.phone_verifications set claimed_at = now() where id = p_verification_id;
  return query select v_ids, v_conflict;
end;
$$;

create or replace function public.start_phone_verification(
  p_phone text,
  p_auth_user_id uuid,
  p_otp_hash text,
  p_ttl_seconds integer default 300,
  p_cooldown_seconds integer default 60,
  p_max_per_hour integer default 5
)
returns table (verification_id uuid, expires_at timestamptz, resend boolean)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_last timestamptz;
  v_recent integer;
  v_prior boolean;
  v_id uuid;
  v_expires timestamptz;
begin
  if p_phone is null or p_phone !~ '^255[67][0-9]{8}$' then raise exception 'invalid_input' using errcode = 'P0001'; end if;
  if p_auth_user_id is null then raise exception 'unauthorized' using errcode = 'P0001'; end if;
  if p_otp_hash is null or char_length(p_otp_hash) < 32 then raise exception 'invalid_input' using errcode = 'P0001'; end if;
  if coalesce(p_ttl_seconds, 0) not between 60 and 900 then raise exception 'invalid_input' using errcode = 'P0001'; end if;
  perform pg_advisory_xact_lock(hashtext('otp:' || p_phone));
  select max(e.created_at) into v_last from public.otp_events e
  where e.phone = p_phone and e.event in ('requested', 'resent') and e.quota_released_at is null;
  if v_last is not null and v_last > now() - make_interval(secs => greatest(p_cooldown_seconds, 0)) then
    raise exception 'otp_cooldown' using errcode = 'P0001';
  end if;
  select count(*) into v_recent from public.otp_events e
  where e.phone = p_phone and e.event in ('requested', 'resent') and e.quota_released_at is null
    and e.created_at > now() - interval '1 hour';
  if v_recent >= greatest(p_max_per_hour, 1) then raise exception 'otp_rate_limited' using errcode = 'P0001'; end if;
  select count(*) into v_recent from public.otp_events e
  where e.auth_user_id = p_auth_user_id and e.event in ('requested', 'resent') and e.quota_released_at is null
    and e.created_at > now() - interval '1 hour';
  if v_recent >= greatest(p_max_per_hour, 1) * 2 then raise exception 'otp_rate_limited' using errcode = 'P0001'; end if;
  select exists (
    select 1 from public.otp_events e
    where e.phone = p_phone and e.event in ('requested', 'resent') and e.quota_released_at is null
  ) into v_prior;
  update public.phone_verifications v set consumed_at = now()
  where v.phone = p_phone and v.auth_user_id = p_auth_user_id and v.consumed_at is null;
  insert into public.phone_verifications (phone, auth_user_id, otp_hash, expires_at)
  values (p_phone, p_auth_user_id, p_otp_hash, now() + make_interval(secs => p_ttl_seconds))
  returning id, phone_verifications.expires_at into v_id, v_expires;
  insert into public.otp_events (phone, auth_user_id, event, verification_id)
  values (p_phone, p_auth_user_id, case when v_prior then 'resent' else 'requested' end, v_id);
  return query select v_id, v_expires, v_prior;
end;
$$;

create or replace function public.fail_phone_verification(
  p_verification_id uuid,
  p_auth_user_id uuid,
  p_detail text,
  p_definitive_rejection boolean
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_row public.phone_verifications;
begin
  select phone into v_row.phone from public.phone_verifications where id = p_verification_id;
  if not found then raise exception 'verification_not_found' using errcode = 'P0002'; end if;
  perform pg_advisory_xact_lock(hashtext('otp:' || v_row.phone));
  select * into v_row from public.phone_verifications where id = p_verification_id for update;
  if v_row.auth_user_id <> p_auth_user_id then raise exception 'unauthorized' using errcode = 'P0001'; end if;
  if v_row.verified_at is not null then raise exception 'verification_already_verified' using errcode = 'P0001'; end if;
  if exists (select 1 from public.otp_events where verification_id = p_verification_id and event = 'send_failed') then
    return jsonb_build_object('status', 'already_failed');
  end if;
  update public.phone_verifications set consumed_at = now() where id = p_verification_id;
  insert into public.otp_events (phone, auth_user_id, event, detail, verification_id)
  values (v_row.phone, p_auth_user_id, 'send_failed', left(coalesce(p_detail, 'send_failed'), 200), p_verification_id);
  if p_definitive_rejection then
    update public.otp_events set quota_released_at = now()
    where verification_id = p_verification_id and event in ('requested', 'resent');
  end if;
  return jsonb_build_object('status', 'ok');
end;
$$;

create or replace function public.notify_booking_created()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_customer public.customers;
begin
  select * into v_customer from public.customers where id = new.customer_id;
  insert into public.notification_events
    (event_key, rental_id, booking_id, customer_id, kind, phone, payload)
  values
    ('emergency_contact:' || new.id::text, null, new.id, new.customer_id,
     'emergency_contact', new.ec_phone,
     jsonb_build_object('customer_name', v_customer.full_name, 'booking_ref', new.ref,
                        'start_date', new.start_date));
  if v_customer.auth_user_id is null then
    insert into public.notification_events
      (event_key, rental_id, booking_id, customer_id, kind, phone, payload)
    select 'account_notice:' || new.id::text || ':' || c.id::text, null, new.id, c.id,
           'account_notice', c.phone, jsonb_build_object('booking_ref', new.ref)
    from public.customers c
    where c.phone = v_customer.phone and c.auth_user_id is not null
    on conflict (event_key) do nothing;
  end if;
  return new;
end;
$$;

create or replace function public.notify_booking_confirmed()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rental public.rentals;
  v_phone text;
begin
  if new.status = 'confirmed' and old.status is distinct from 'confirmed' then
    select * into v_rental from public.rentals
    where booking_id = new.id and status in ('scheduled', 'active', 'overdue')
    order by created_at desc limit 1;
    if found then
      select phone into v_phone from public.customers where id = new.customer_id;
      if v_phone is not null then
        insert into public.notification_events
          (event_key, rental_id, booking_id, customer_id, kind, phone, payload)
        values
          ('booking_confirmed:' || new.id::text, v_rental.id, new.id, new.customer_id,
           'booking_confirmed', v_phone,
           jsonb_build_object('due_at', v_rental.expected_return_at, 'start_date', new.start_date,
                              'start_time', new.start_time, 'package_key', new.package_key,
                              'total', new.total, 'booking_ref', new.ref))
        on conflict (event_key) do nothing;
      end if;
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.notify_rental_lifecycle()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_phone text;
begin
  if new.status = 'active' and old.status = 'scheduled' then
    select phone into v_phone from public.customers where id = new.customer_id;
    if v_phone is not null then
      insert into public.notification_events
        (event_key, rental_id, booking_id, customer_id, kind, phone, payload)
      values
        ('rental_started:' || new.id::text, new.id, new.booking_id, new.customer_id,
         'rental_started', v_phone, jsonb_build_object('due_at', new.expected_return_at, 'started_at', new.start_at))
      on conflict (event_key) do nothing;
    end if;
  end if;
  if new.status = 'returned' and old.status is distinct from 'returned' then
    update public.guest_tracking_links
      set expires_at = greatest(coalesce(new.actual_return_at, now()) + interval '3 days', now())
    where rental_id = new.id;
    select phone into v_phone from public.customers where id = new.customer_id;
    if v_phone is not null then
      insert into public.notification_events
        (event_key, rental_id, booking_id, customer_id, kind, phone, payload)
      values
        ('rental_returned:' || new.id::text, new.id, new.booking_id, new.customer_id,
         'rental_returned', v_phone, jsonb_build_object('returned_at', new.actual_return_at, 'late_fee', new.late_fee))
      on conflict (event_key) do nothing;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists bookings_notify_created on public.bookings;
create trigger bookings_notify_created
  after insert on public.bookings
  for each row execute function public.notify_booking_created();

drop trigger if exists bookings_notify_confirmed on public.bookings;
create trigger bookings_notify_confirmed
  after update of status on public.bookings
  for each row execute function public.notify_booking_confirmed();

drop trigger if exists rentals_notify_lifecycle on public.rentals;
create trigger rentals_notify_lifecycle
  after update of status on public.rentals
  for each row execute function public.notify_rental_lifecycle();

revoke all on public.notification_events from anon, authenticated;
grant all on public.notification_events to service_role;

do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.link_customer_auth(uuid, uuid, text, text)',
    'public.link_verified_phone(uuid, text, uuid, text)',
    'public.start_phone_verification(text, uuid, text, integer, integer, integer)',
    'public.fail_phone_verification(uuid, uuid, text, boolean)'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end $$;
