# Shared-module property suite

The enforcement/cooldown/economy engines in `:shared` are pinned by a
property-based test suite (no external framework — the Kotlin/Native targets
cannot run Hypothesis or fast-check, so `shared/src/commonTest/kotlin/dev/bilbo/property/Property.kt`
provides a seeded generator harness with the same core guarantees: named
invariants, random inputs, reproducible failures).

## Layout

| Suite | Invariants |
| --- | --- |
| `enforcement/CooldownManagerPropertyTest.kt` | P1–P9: lock semantics, monotonic expiry, per-package isolation, non-positive durations, unlock clearing, countdown monotonicity, `getAllLockedApps` exactness, restore-from-persistence, persistence mirroring |
| `economy/FocusPointsEnginePropertyTest.kt` | P1–P6: earn-cap ceiling, balance identity after arbitrary transaction mixes, `earn(0)` identity, rollover = floor(50% of positive balance), fresh-day budget carrying, preset bonus/penalty constants |
| `economy/BudgetEnforcerPropertyTest.kt` | P1–P7: gate transitions (`Permitted`/`HardBlocked`/`LowBalance`/`NoBudgetForToday`), `ensureTodayBudget` idempotence, finalize semantics, `fillMissingDays` completeness/ordering/preservation, daily-summary consistency |

Every property prints its seed on failure, e.g.
`property 'P2 balance identity' falsified at iteration 57 (seed=…)`.

## Iteration budget

- Routine CI (`kmp-gate`, `shared-tests`): **200 iterations per property**
  (default `PROPERTY_ITERATIONS_DEFAULT`).
- Deep exploration: **10,000 iterations per property**, via the
  `BILBO_PROPERTY_ITERATIONS` environment variable (read on JVM/Android via
  `System.getenv`, on iOS via POSIX `getenv`).

Deep-run commands:

```bash
# Local (macOS/Linux hosts that can build the KMP targets):
BILBO_PROPERTY_ITERATIONS=10000 ./gradlew :shared:allTests

# CI (scheduled weekly + manual dispatch, off the PR critical path):
gh workflow run property-deep-run.yml -f iterations=10000
```

## Mutation testing

No mutation-testing tool is wired into this repository's build (no Pitest /
gradle-mutation plugins anywhere in `*.kts`/`*.toml`/workflows), so there is
no mutation score to report for the suite. The 100% line+branch Kover gate on
`:shared` (kmp-gate) remains the enforced coverage floor; the property suite
raises the *behavioral* bar beyond example-based coverage.
