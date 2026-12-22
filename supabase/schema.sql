-- Database setup (already applied to the simply-closed-training Supabase project).
-- To set up a new project: Dashboard → SQL Editor → New query → paste → Run.

create table if not exists public.profiles (
  id uuid primary key references auth.users on delete cascade,
  full_name text not null default '',
  email text not null default '',
  state text not null default '',
  company text not null default '',
  role text not null default 'learner' check (role in ('learner','admin')),
  created_at timestamptz not null default now()
);
create table if not exists public.quiz_attempts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  video_id text not null,
  video_title text not null default '',
  score int not null default 0,          -- questions right on the first try
  total int not null default 0,
  passed boolean not null default false,
  started_at timestamptz not null default now(),
  completed_at timestamptz
);
create table if not exists public.answers (
  id bigint generated always as identity primary key,
  attempt_id uuid not null references public.quiz_attempts on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  video_id text not null,
  question_id text not null,
  segment_id text not null,
  question text not null default '',
  chosen text not null default '',
  correct boolean not null,
  try_no int not null default 1,
  created_at timestamptz not null default now()
);
create table if not exists public.chat_logs (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users on delete cascade,
  question text not null,
  answered_from text not null default 'videos',   -- 'videos' or 'web'
  created_at timestamptz not null default now()
);
create index if not exists answers_user on public.answers(user_id);
create index if not exists answers_attempt on public.answers(attempt_id);
create index if not exists attempts_user on public.quiz_attempts(user_id);
create index if not exists chat_user on public.chat_logs(user_id);

-- Is the signed-in user an admin? Kept outside the public API schema.
create schema if not exists private;
create or replace function private.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;
revoke all on function private.is_admin() from public, anon;
grant usage on schema private to authenticated;
grant execute on function private.is_admin() to authenticated;

alter table public.profiles enable row level security;
alter table public.quiz_attempts enable row level security;
alter table public.answers enable row level security;
alter table public.chat_logs enable row level security;

-- Learners read/write their own rows; admins read everything.
create policy p_profiles_sel on public.profiles for select using (id = (select auth.uid()) or private.is_admin());
create policy p_profiles_ins on public.profiles for insert with check (id = (select auth.uid()) and role = 'learner');
create policy p_profiles_upd on public.profiles for update using (id = (select auth.uid()))
  with check (id = (select auth.uid()) and role = (select p.role from public.profiles p where p.id = (select auth.uid())));
create policy p_att_sel on public.quiz_attempts for select using (user_id = (select auth.uid()) or private.is_admin());
create policy p_att_ins on public.quiz_attempts for insert with check (user_id = (select auth.uid()));
create policy p_att_upd on public.quiz_attempts for update using (user_id = (select auth.uid()));
create policy p_ans_sel on public.answers for select using (user_id = (select auth.uid()) or private.is_admin());
create policy p_ans_ins on public.answers for insert with check (user_id = (select auth.uid()));
create policy p_chat_sel on public.chat_logs for select using (user_id = (select auth.uid()) or private.is_admin());
create policy p_chat_ins on public.chat_logs for insert with check (user_id = (select auth.uid()));

-- After you sign up in the app with your own email, make yourself admin:
-- update public.profiles set role = 'admin' where email = 'you@example.com';
