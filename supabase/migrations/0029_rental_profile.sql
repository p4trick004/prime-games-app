-- 2026-12-22
-- Profile-first booking: members keep their rental-essential details on their
-- profile (default delivery location + zone, ID, emergency contact) so a
-- booking only asks for the package, payment type and an optional non-default
-- location. Additive and nullable: existing profiles stay valid until the
-- member completes them. Apply before deploying the matching Edge release.
alter table public.profiles add column if not exists zone_key text;
alter table public.profiles add column if not exists ec_name text;
alter table public.profiles add column if not exists ec_phone text;
alter table public.profiles add column if not exists id_type text;
alter table public.profiles add column if not exists id_number text;

comment on column public.profiles.zone_key is 'Default delivery zone key (mirrors the delivery zone fee table).';
comment on column public.profiles.ec_name is 'Emergency contact name used on rentals.';
comment on column public.profiles.ec_phone is 'Emergency contact phone, normalized to 255XXXXXXXXX.';
comment on column public.profiles.id_type is 'Government ID type used for rentals: nida | licence | passport.';
comment on column public.profiles.id_number is 'Government ID number used for rentals (normalized).';
