package dev.bilbo.economy

import dev.bilbo.domain.DopamineBudget
import dev.bilbo.domain.EnforcementMode
import dev.bilbo.domain.FPEconomy
import dev.bilbo.property.forAll
import kotlinx.datetime.DateTimeUnit
import kotlinx.datetime.LocalDate
import kotlinx.datetime.TimeZone
import kotlinx.datetime.daysUntil
import kotlinx.datetime.plus
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlin.time.Clock
import kotlin.time.Instant

/**
 * Property-based tests for the budget enforcement gate.
 *
 * A fixed clock makes every generated case fully deterministic.
 */
class BudgetEnforcerPropertyTest {

    private val zone: TimeZone = TimeZone.UTC

    private class FixedClock(var nowValue: Instant) : Clock {
        override fun now(): Instant = nowValue
    }

    private val today: LocalDate = LocalDate.parse("2026-01-15")
    private val clock = FixedClock(Instant.parse("2026-01-15T12:00:00Z"))
    private val engine = FocusPointsEngine()
    private val enforcer = BudgetEnforcer(engine, clock)

    private fun budget(
        date: LocalDate = today,
        earned: Int = 0,
        spent: Int = 0,
        bonus: Int = 0,
        rolloverIn: Int = 0,
        rolloverOut: Int = 0,
    ) = DopamineBudget(
        date = date,
        fpEarned = earned,
        fpSpent = spent,
        fpBonus = bonus,
        fpRolloverIn = rolloverIn,
        fpRolloverOut = rolloverOut,
        nutritiveMinutes = 0,
        emptyCalorieMinutes = 0,
        neutralMinutes = 0,
    )

    // P1: a strictly positive balance always permits access, in every mode.
    @Test
    fun positiveBalanceIsAlwaysPermitted() = forAll("P1 balance > 0 ⇒ Permitted (any mode)") {
        val earned = int(1, FPEconomy.DAILY_EARN_CAP)
        val bonus = int(0, 40)
        val rolloverIn = int(0, 40)
        // Spend strictly less than baseline + earned + bonus + rollover so the
        // balance is guaranteed positive.
        val b = budget(
            earned = earned,
            spent = int(0, FPEconomy.DAILY_BASELINE + earned + bonus + rolloverIn - 1),
            bonus = bonus,
            rolloverIn = rolloverIn,
        )
        val mode = choice(EnforcementMode.NUDGE, EnforcementMode.HARD_LOCK)
        assertTrue(engine.getBalance(b) > 0, "earned=${b.fpEarned} spent=${b.fpSpent}")

        val gate = enforcer.evaluateGate(b, mode, zone)
        assertIs<BudgetEnforcer.EnforcementGate.Permitted>(gate, "balance=${engine.getBalance(b)} mode=$mode")
    }

    // P2: a depleted budget hard-blocks in HARD_LOCK and only warns otherwise,
    // and the reported balance matches the engine's balance exactly.
    @Test
    fun depletedBudgetGatesAccordingToMode() = forAll("P2 balance ≤ 0 ⇒ HardBlocked|LowBalance by mode") {
        // Spend past the baseline so the balance is ≤ 0.
        val spent = FPEconomy.DAILY_BASELINE + int(0, 80)
        val bonus = int(0, 10)
        val rolloverIn = int(0, 10)
        val b = budget(spent = spent, bonus = bonus, rolloverIn = rolloverIn)
        assertTrue(engine.getBalance(b) <= 0)

        val balance = engine.getBalance(b)
        when (choice(EnforcementMode.NUDGE, EnforcementMode.HARD_LOCK)) {
            EnforcementMode.HARD_LOCK -> {
                val gate = enforcer.evaluateGate(b, EnforcementMode.HARD_LOCK, zone)
                val blocked = assertIs<BudgetEnforcer.EnforcementGate.HardBlocked>(gate)
                assertEquals(balance, blocked.balance)
            }
            EnforcementMode.NUDGE -> {
                val gate = enforcer.evaluateGate(b, EnforcementMode.NUDGE, zone)
                val low = assertIs<BudgetEnforcer.EnforcementGate.LowBalance>(gate)
                assertEquals(balance, low.balance)
            }
        }
    }

    // P3: a stale (non-today) budget never permits — no matter how rich.
    @Test
    fun staleBudgetNeverPermits() = forAll("P3 stale budget ⇒ NoBudgetForToday") {
        val offset = int(-365, -1)
        val staleDate = today.plus(offset, DateTimeUnit.DAY)
        val b = budget(
            date = staleDate,
            earned = int(0, FPEconomy.DAILY_EARN_CAP),
            bonus = int(0, 50),
            rolloverIn = int(0, 50),
        )
        val mode = choice(EnforcementMode.NUDGE, EnforcementMode.HARD_LOCK)

        val gate = enforcer.evaluateGate(b, mode, zone)
        assertIs<BudgetEnforcer.EnforcementGate.NoBudgetForToday>(gate)
    }

    // P4: ensureTodayBudget is idempotent, always lands on today, and carries
    // exactly the rollover of whatever budget preceded it.
    @Test
    fun ensureTodayBudgetIsIdempotentAndCarriesRollover() = forAll("P4 ensureTodayBudget contract") {
        val staleBy = int(1, 60)
        val previous = budget(
            date = today.plus(-staleBy, DateTimeUnit.DAY),
            earned = int(0, FPEconomy.DAILY_EARN_CAP),
            spent = int(0, 150),
            bonus = int(0, 30),
            rolloverIn = int(0, 25),
        )

        val ensured = enforcer.ensureTodayBudget(previous, zone)
        assertEquals(today, ensured.date)
        assertEquals(0, ensured.fpEarned)
        assertEquals(0, ensured.fpSpent)
        assertEquals(0, ensured.fpBonus)
        assertEquals(engine.calculateRollover(previous), ensured.fpRolloverIn)

        // Idempotent: a second call over today's budget returns it unchanged.
        assertEquals(ensured, enforcer.ensureTodayBudget(ensured, zone))
    }

    // P5: finalizeDayBudget only sets the projected rollover-out field.
    @Test
    fun finalizeOnlySetsProjectedRollover() = forAll("P5 finalize ⇒ copy with rolloverOut") {
        val b = budget(
            earned = int(0, FPEconomy.DAILY_EARN_CAP),
            spent = int(0, 150),
            bonus = int(0, 30),
            rolloverIn = int(0, 25),
        )

        val finalized = enforcer.finalizeDayBudget(b)

        assertEquals(engine.calculateRollover(b), finalized.fpRolloverOut)
        assertEquals(b.copy(fpRolloverOut = engine.calculateRollover(b)), finalized)
    }

    // P6: fillMissingDays returns exactly one budget per day in [from, to],
    // ascending, and preserves every in-range input budget by identity.
    @Test
    fun fillMissingDaysIsCompleteOrderedAndPreserving() = forAll("P6 fillMissingDays completeness") {
        val from = LocalDate.parse("2026-02-01").plus(int(0, 20), DateTimeUnit.DAY)
        val span = int(1, 14)
        val to = from.plus(span, DateTimeUnit.DAY)

        // Random subset of days in range carries a real budget.
        val dayCount = from.daysUntil(to) + 1
        val realBudgets = (0 until dayCount)
            .filter { boolean() }
            .map { offset -> budget(date = from.plus(offset, DateTimeUnit.DAY)) }

        val filled = enforcer.fillMissingDays(realBudgets, from, to)

        assertEquals(dayCount, filled.size, "from=$from to=$to real=${realBudgets.size}")
        assertEquals(
            (0 until dayCount).map { from.plus(it, DateTimeUnit.DAY) },
            filled.map { it.date },
            "must cover every day ascending",
        )
        // Every real budget for an in-range date is preserved by identity.
        realBudgets.forEach { original ->
            assertEquals(original, filled.first { it.date == original.date })
        }
        // Empty input stays empty (documented behavior).
        assertTrue(enforcer.fillMissingDays(emptyList(), from, to).isEmpty())
    }

    // P7: the daily summary mirrors the budget exactly, including cap math.
    @Test
    fun dailySummaryMirrorsBudget() = forAll("P7 summary consistency") {
        val b = budget(
            earned = int(0, 90),
            spent = int(0, 150),
            bonus = int(0, 30),
            rolloverIn = int(0, 25),
        )

        val summary = enforcer.getDailySummary(b)

        assertEquals(b.date, summary.date)
        assertEquals(engine.getBalance(b), summary.balance)
        assertEquals(b.fpEarned, summary.fpEarned)
        assertEquals(b.fpSpent, summary.fpSpent)
        assertEquals(b.fpBonus, summary.fpBonus)
        assertEquals(b.fpRolloverIn, summary.fpRolloverIn)
        assertEquals(engine.calculateRollover(b), summary.projectedRolloverOut)
        assertEquals(maxOf(0, FPEconomy.DAILY_EARN_CAP - b.fpEarned), summary.earnCapRemaining)
        assertEquals(b.fpEarned >= FPEconomy.DAILY_EARN_CAP, summary.isEarnCapHit)
    }
}
