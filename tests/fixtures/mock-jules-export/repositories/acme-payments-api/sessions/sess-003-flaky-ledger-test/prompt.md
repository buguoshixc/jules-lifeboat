# Prompt

Investigate the intermittent ledger balance test failure. The test observes a stale balance when transactions run in parallel. Fix the test isolation without weakening production invariants.

Do not change the append-only ledger invariant. If the production code is correct, repair only test isolation and add a regression assertion for compensating entries.
