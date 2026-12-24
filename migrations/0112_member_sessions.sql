-- SPDX-License-Identifier: MPL-2.0
-- One row for each browser or app a person is signed in with, so one of them
-- can be ended without the others. `key` is the hash the session is refused by
-- (iam/local-logout.ts), never the session itself. `device` is a short name read
-- from the user agent. No address, location or full user agent is kept.
create table member_sessions (
  key           text primary key,
  user_id       text not null references users(id) on delete cascade,
  epoch         integer not null,
  device        text not null,
  started_at    timestamptz not null,
  last_seen_at  timestamptz not null,
  expires_at    timestamptz not null
);
create index member_sessions_by_user on member_sessions (user_id, last_seen_at desc);
