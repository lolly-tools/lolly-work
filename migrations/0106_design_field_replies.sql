-- Each response contains only the fields the guest changed. Keep the decision with the response.
create table design_field_replies (
  id text primary key,
  session_id text not null references sessions(id) on delete cascade,
  link_id text not null references links(id) on delete cascade,
  state text not null check (state in ('pending','applied','declined')),
  payload jsonb not null,
  created_at timestamptz not null,
  decided_at timestamptz
);
create index design_field_pending on design_field_replies(session_id, created_at) where state = 'pending';
