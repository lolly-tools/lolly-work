-- SPDX-License-Identifier: MPL-2.0
-- One public address for a catalog piece. The record holds what the address
-- shows now; the audit log holds each change. Addresses are never reused.
create table placements (
  id        text primary key,
  revision  integer not null,
  record    jsonb not null
);

-- How often an address was loaded, by the site that showed it. Host names and
-- totals only, never a person, an address or a page. An empty host is a load
-- that named no site.
create table placement_use (
  placement_id  text not null references placements(id) on delete cascade,
  host          text not null,
  loads         bigint not null default 0,
  last_at       timestamptz not null,
  primary key (placement_id, host)
);
