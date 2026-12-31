-- Reconciliation lease for mutual exclusion and destructive-write fencing.
--
-- `lease_holder` / `lease_expires_at` serialize reconciliation runs so only one
-- run mutates the search index at a time. A run must hold the active lease to
-- index, delete, or publish sync metadata; the lease is asserted before every
-- destructive write and renewed for long-running runs.
--
-- `lease_expires_at` enables crash recovery: a holder that crashes without
-- releasing never blocks forever, because the lease expires and a later run can
-- claim it. A run whose lease expires mid-operation is fenced on its next
-- ownership assertion and must abort.
--
-- `generation` remains the completion counter (advanced only by a successful
-- checkpoint promotion CAS). It is decoupled from lease ownership: claiming the
-- lease does not bump generation, so a stale run cannot complete merely by
-- claiming a higher generation.
ALTER TABLE reconciliation_state ADD COLUMN lease_holder TEXT;
ALTER TABLE reconciliation_state ADD COLUMN lease_expires_at TEXT;

CREATE INDEX IF NOT EXISTS idx_reconciliation_state_lease
  ON reconciliation_state(lease_expires_at);
