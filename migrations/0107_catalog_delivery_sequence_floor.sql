-- Monotonic floor for catalog_delivery_sequence so even an explicit DELETE or
-- manual downward UPDATE cannot restart seq at 1 below client watermarks.
create table if not exists catalog_delivery_floor (
  singleton boolean primary key default true check (singleton),
  max_seq bigint not null check (max_seq >= 0 and max_seq <= 9007199254740991)
);

insert into catalog_delivery_floor (singleton, max_seq)
select true, coalesce((select max(seq) from catalog_delivery_sequence), 0)
on conflict (singleton) do update
  set max_seq = greatest(catalog_delivery_floor.max_seq, excluded.max_seq);

create or replace function enforce_catalog_delivery_sequence_floor()
returns trigger
language plpgsql
as $$
declare
  prev_max bigint;
begin
  -- Serialize sequence/floor lock acquisition in one fixed order across all
  -- replicas and acceptCatalogDeliveryPublication (advisory key 3000067).
  perform pg_advisory_xact_lock(3000067);
  if tg_op = 'INSERT' then
    -- Row-level BEFORE INSERT runs before ON CONFLICT arbitration; only apply
    -- the floor bump when the singleton row is genuinely absent so conflicting
    -- no-op reads do not advance seq.
    if not exists (select 1 from catalog_delivery_sequence where singleton = true) then
      select max_seq into prev_max
        from catalog_delivery_floor
       where singleton = true;
      new.seq := greatest(new.seq, coalesce(prev_max, 0) + 1);
    end if;
  else
    select max_seq into prev_max
      from catalog_delivery_floor
     where singleton = true;
    new.seq := greatest(new.seq, old.seq, coalesce(prev_max, 0));
  end if;
  return new;
end;
$$;

create or replace function record_catalog_delivery_sequence_floor()
returns trigger
language plpgsql
as $$
begin
  insert into catalog_delivery_floor (singleton, max_seq)
  values (true, new.seq)
  on conflict (singleton) do update
    set max_seq = greatest(catalog_delivery_floor.max_seq, excluded.max_seq);
  return null;
end;
$$;

drop trigger if exists catalog_delivery_sequence_floor_guard on catalog_delivery_sequence;
create trigger catalog_delivery_sequence_floor_guard
  before insert or update on catalog_delivery_sequence
  for each row
  execute function enforce_catalog_delivery_sequence_floor();

drop trigger if exists catalog_delivery_sequence_floor_record on catalog_delivery_sequence;
create trigger catalog_delivery_sequence_floor_record
  after insert or update on catalog_delivery_sequence
  for each row
  execute function record_catalog_delivery_sequence_floor();
