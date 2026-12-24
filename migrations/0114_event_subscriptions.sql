-- SPDX-License-Identifier: MPL-2.0
-- Receivers of this instance's events (events/feed.ts). `cursor_seq` is the last
-- audit row the receiver has acknowledged everything up to, so moving it back
-- sends those events again. One server sends for a subscription at a time (lease).
create table event_subscriptions (
  id               text primary key,
  label            text not null,
  url              text not null,
  topics           jsonb not null,
  state            text not null default 'active' check (state in ('active','paused','stopped')),
  cursor_seq       bigint not null,
  failures         integer not null default 0,
  last_error       text,
  last_sent_at     timestamptz,
  next_attempt_at  timestamptz not null default now(),
  lease_owner      text,
  lease_until      timestamptz,
  created_by       text not null,
  created_at       timestamptz not null,
  updated_at       timestamptz not null
);
create index event_subscriptions_due on event_subscriptions (next_attempt_at) where state = 'active';
