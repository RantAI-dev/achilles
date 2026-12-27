-- Checks the rows that were there before 20270210090000. VALIDATE takes a lock that lets reads and
-- writes of comment threads go on. One statement, so the table is read once.

-- The timeout of the migration before ended with it. A vacuum or an index build on the table holds
-- the same lock, and the deploy must not wait for one without end: after 5 s nothing is changed, so
-- run `achilles-server migrate` again.
SET LOCAL lock_timeout = '5s';

ALTER TABLE doc_comment_threads
    VALIDATE CONSTRAINT ck_doc_comment_threads_anchor,
    VALIDATE CONSTRAINT ck_doc_comment_threads_anchor_object;
