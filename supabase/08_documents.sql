-- Ons Twee: private documents vault (applied 6 Dec 2026)
create table if not exists public.documents (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  category text not null default 'other',
  owner text not null default 'both',          -- profiles.user_id or 'both'
  file_path text, file_name text, mime text, size_bytes bigint,
  expires_on date,
  notes text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
alter table public.documents enable row level security;
drop policy if exists partners on public.documents;
create policy partners on public.documents for all to authenticated using (public.is_partner()) with check (public.is_partner());
alter publication supabase_realtime add table public.documents;

-- private storage bucket: only the two partners can read/write; files are never public (opened via 15-minute signed links)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('documents', 'documents', false, 15728640, array['image/jpeg','image/png','image/heic','image/heif','image/webp','application/pdf'])
on conflict (id) do update set public = false;
create policy "documents partners read"   on storage.objects for select to authenticated using (bucket_id = 'documents' and public.is_partner());
create policy "documents partners write"  on storage.objects for insert to authenticated with check (bucket_id = 'documents' and public.is_partner());
create policy "documents partners update" on storage.objects for update to authenticated using (bucket_id = 'documents' and public.is_partner());
create policy "documents partners delete" on storage.objects for delete to authenticated using (bucket_id = 'documents' and public.is_partner());
