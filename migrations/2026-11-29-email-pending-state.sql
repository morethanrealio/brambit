-- Memory between runs of the awaiting-reply email search routine
-- (web/email-search-routine.mjs). One row per person and search: when the last
-- report was made and which conversations were pending in it (conversation id ->
-- id of its last message; no subject, sender or content). A later run on the
-- same day reports only what changed against it. Server boot NEVER creates this
-- table. Until it exists there is no memory and every run reports the whole
-- list, so deploying the code first is safe. Running it in production requires
-- the operator's separate approval.
BEGIN;
CREATE TABLE mtr_harness.email_pending_state (
 user_id uuid NOT NULL REFERENCES mtr_harness.users(id) ON DELETE CASCADE,
 scope text NOT NULL CHECK(scope<>''),
 reported_at timestamptz NOT NULL,
 threads jsonb NOT NULL,
 PRIMARY KEY (user_id, scope)
);
COMMIT;
