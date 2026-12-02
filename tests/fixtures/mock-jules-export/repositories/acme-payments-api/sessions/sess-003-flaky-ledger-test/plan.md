# Plan

1. Reproduce the failing ledger test in repeated parallel runs.
2. Trace shared fixture state in `tests/ledger/balance.test.ts`.
3. Reset the fixture per test while leaving `src/ledger/balance.ts` invariants intact.
4. Run the ledger suite repeatedly to confirm stability.
