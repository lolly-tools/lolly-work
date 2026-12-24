-- SPDX-License-Identifier: MPL-2.0
-- When a finished delivery's own copy of the file was removed
-- (policy.retention.deliveryFileDays). The record and its receipt stay.
alter table deliveries add column source_removed_at timestamptz;
