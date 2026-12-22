-- SPDX-License-Identifier: MPL-2.0
-- Latest public totals for one published delivery. Totals only, never people.
create table delivery_results (
  delivery_id    text primary key references deliveries(id) on delete cascade,
  counts         jsonb not null default '{}'::jsonb,
  checked_at     timestamptz,
  next_check_at  timestamptz not null,
  failures       integer not null default 0
);
create index delivery_results_due on delivery_results (next_check_at);
create index deliveries_delivered on deliveries (destination_id, delivered_at) where state = 'delivered';

-- The newest access token for a platform that replaces it on use, sealed with
-- the instance credential key (AES-256-GCM, context delivery-destination:<id>).
-- The fingerprint names the configured secret it came from, so a new secret wins.
create table delivery_credentials (
  destination_id  text primary key,
  ciphertext      bytea not null,
  fingerprint     text not null,
  updated_at      timestamptz not null
);
