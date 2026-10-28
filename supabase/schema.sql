-- Run this once in Supabase: SQL Editor > New query > paste > Run

create table if not exists leads (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  external_id text not null,
  company text not null default 'Unknown',
  title text not null default '',
  url text,
  description text not null default '',
  posted_at timestamptz,
  score int not null default 0,
  label text not null default 'unscored' check (label in ('unscored','hot','warm','cold')),
  status text not null default 'new'
    check (status in ('new','contacted','replied','meeting','proposal','won','lost')),
  notes text not null default '',
  next_follow_up date,
  created_at timestamptz not null default now(),
  unique (source, external_id)
);

create index if not exists leads_label_score_idx on leads (label, score desc);
create index if not exists leads_status_idx on leads (status);

-- Lock the table: only our backend (service key) can touch it.
alter table leads enable row level security;
