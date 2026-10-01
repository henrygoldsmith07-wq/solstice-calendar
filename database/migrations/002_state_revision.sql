-- Cross-device sync needs a compare-and-swap token that does not depend on clocks.

-- 001 made conflict detection a CLIENT-side "GET updated_at, compare, PUT" dance.
-- That is a TOCTOU race: two devices can both read the same updated_at, both
-- decide "nothing changed", and both PUT - the second silently destroys the
-- first device's newer calendar. updated_at is also an unsafe token on its own:
-- now() is transaction-scoped, so two writes in one transaction share a value,
-- and clients compare a server timestamp rendered through local clocks.

-- revision is a monotonic, server-assigned integer. The client sends the
-- revision it last observed; the server advances it only inside the same
-- statement that checks it, so "check" and "write" are one atomic step.
alter table user_state add column if not exists revision integer not null default 1;

-- Existing rows start at 1, so an older client that recorded a timestamp can
-- still be detected as stale (it sends no revision, and the server refuses).
create index if not exists user_state_revision_idx on user_state (user_id, revision);
