-- SPDX-License-Identifier: MPL-2.0
-- One immutable receipt per command. Only the active projection changes.
create table partner_containment (
  seq bigserial primary key,
  command_key text unique not null,
  request_hash text not null,
  incident text not null,
  scope jsonb not null,
  active boolean not null,
  receipt jsonb not null
);
create unique index partner_containment_active on partner_containment (scope) where active;
