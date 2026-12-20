-- A provider may have accepted the write before the connection failed.
alter table deliveries drop constraint deliveries_state_check;
alter table deliveries add constraint deliveries_state_check check
  (state in ('awaiting-approval','queued','delivering','unresolved','delivered','failed','rejected','cancelled'));
