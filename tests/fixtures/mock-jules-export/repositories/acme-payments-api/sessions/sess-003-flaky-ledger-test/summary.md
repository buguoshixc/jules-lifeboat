# Session summary

The ledger balance test shared a transaction fixture across parallel Vitest workers. The production ledger path is append-only and correct; the test reused a stale database snapshot.

The patch resets the ledger fixture inside each test and adds an assertion that a balance correction creates a compensating entry rather than mutating history.
