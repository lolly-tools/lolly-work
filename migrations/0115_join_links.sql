-- SPDX-License-Identifier: MPL-2.0
-- Open invite links: one address many people can join the workspace through
-- (server/src/access/join-links.ts). `max_people` caps the new accounts a link
-- may admit and is null for no cap. `joined` counts them. It is raised in the
-- transaction that writes the person's invitation, under a lock on this row, so
-- two people can never take the last place, and it stays as it was when an
-- account is erased.
--
-- Each person who joins gets an ordinary invitation row, which is what admits
-- them and what an admin revokes. `invitations.join_link_id` names the link it
-- came from. Links are turned off, never deleted, so it carries no foreign key.
--
-- `opens` is where a person lands: null for the workspace, {toolId, params} for a
-- tool shared with its inputs, or {toolId, linkId} for a guest link that also lets
-- visitors create an account (server/src/api/routes/guest-links.ts).
create table join_links (
  id          text primary key,
  name        text,
  groups      jsonb not null default '[]'::jsonb,
  opens       jsonb,
  max_people  integer check (max_people is null or max_people >= 1),
  joined      integer not null default 0 check (joined >= 0),
  expires_at  timestamptz not null,
  created_by  text not null,
  created_at  timestamptz not null,
  revoked_at  timestamptz
);
alter table invitations add column join_link_id text;
