-- 2026-11-29
-- Console asset files, accessories and a display name.
--
-- consoles.name        human label shown in the admin fleet grid.
-- console_accessories  controllers / cables / extras bundled with a unit.
-- console_media        photos and ownership documents stored in the private
--                      console-assets bucket; downloads use backend-signed URLs.
--
-- The bucket is service-role only (no anon/authenticated policies), matching
-- the kyc-private model: the browser never holds storage credentials, it PUTs
-- to a short-lived signed upload URL issued by the admin API.

alter table public.consoles add column if not exists name text;

create table if not exists public.console_accessories (
  id          uuid primary key default gen_random_uuid(),
  console_id  uuid not null references public.consoles (id) on delete cascade,
  name        text not null,
  quantity    integer not null default 1,
  notes       text,
  created_at  timestamptz not null default now(),
  constraint console_accessories_name_check
    check (char_length(name) between 1 and 80),
  constraint console_accessories_quantity_check
    check (quantity between 1 and 100),
  constraint console_accessories_notes_check
    check (notes is null or char_length(notes) <= 300)
);

create index if not exists console_accessories_console_idx
  on public.console_accessories (console_id);

create table if not exists public.console_media (
  id            uuid primary key default gen_random_uuid(),
  console_id    uuid not null references public.consoles (id) on delete cascade,
  kind          text not null,
  label         text,
  storage_path  text not null unique,
  file_name     text,
  mime_type     text,
  size_bytes    integer,
  uploaded_by   text,
  created_at    timestamptz not null default now(),
  constraint console_media_kind_check check (kind in ('photo', 'document')),
  constraint console_media_label_check check (label is null or char_length(label) <= 120),
  constraint console_media_size_check check (size_bytes is null or size_bytes between 0 and 10485760)
);

create index if not exists console_media_console_idx on public.console_media (console_id);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'console-assets', 'console-assets', false, 10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;