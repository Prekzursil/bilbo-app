package dev.bilbo.economy

import dev.bilbo.domain.DopamineBudget
import dev.bilbo.domain.FPEconomy
import dev.bilbo.property.forAll
import kotlinx.datetime.LocalDate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Property-based tests for the Focus Points (FP) arithmetic engine. */
class FocusPointsEnginePropertyTest {

    private val engine = FocusPointsEngine()

    private fun budget(
        earned: Int = 0,
        spent: Int = 0,
        bonus: Int = 0,
        rolloverIn: Int = 0,
        date: LocalDate = LocalDate.parse("2026-01-15"),
    ) = DopamineBudget(
        date = date,
        fpEarned = earned,
        fpSpent = spent,
        fpBonus = bonus,
        fpRolloverIn = rolloverIn,
        fpRolloverOut = 0,
        nutritiveMinutes = 0,
        emptyCalorieMinutes = 0,
        neutralMinutes = 0,
    )

    // P1: the daily earn cap is an absolute ceiling under any earn sequence,
    // and awarded FP never exceed the requested amount.
    @Test
    fun earnNeverExceedsDailyCap() = forAll("P1 earned ≤ cap, awarded ≤ requested") {
        var b = budget()
        var cappedCumulative = 0
        repeat(int(1, 8)) {
            val minutes = int(0, 90)
            val (next, awarded) = engine.earnPoints(b, minutes)
            assertTrue(
                awarded <= minutes * FPEconomy.EARN_PER_NUTRITIVE_MINUTE,
                "awarded=$awarded minutes=$minutes",
            )
            cappedCumulative = minOf(FPEconomy.DAILY_EARN_CAP, cappedCumulative + minutes)
            b = next
        }
        assertTrue(b.fpEarned <= FPEconomy.DAILY_EARN_CAP, "fpEarned=${b.fpEarned}")
        assertEquals(cappedCumulative, b.fpEarned)
    }

    // P2: spending is linear in minutes and the balance identity
    // baseline + earned + bonus + rolloverIn − spent holds after any
    // mix of transactions.
    @Test
    fun balanceIdentityHoldsAfterArbitraryTransactions() = forAll("P2 balance identity") {
        var b = budget()
        var expEarned = 0
        var expSpent = 0
        var expBonus = 0

        repeat(int(1, 10)) {
            when (int(0, 3)) {
                0 -> {
                    val minutes = int(0, 45)
                    val (next, awarded) = engine.earnPoints(b, minutes)
                    assertEquals(minOf(FPEconomy.DAILY_EARN_CAP, expEarned + minutes), next.fpEarned)
                    assertTrue(awarded >= 0)
                    expEarned = minOf(FPEconomy.DAILY_EARN_CAP, expEarned + minutes)
                    b = next
                }
                1 -> {
                    val minutes = int(0, 45)
                    b = engine.spendPoints(b, minutes).first
                    expSpent += minutes * FPEconomy.COST_PER_EMPTY_CALORIE_MINUTE
                }
                2 -> {
                    val bonus = int(0, 20)
                    b = engine.applyBonus(b, bonus)
                    expBonus += bonus
                }
                else -> {
                    val penalty = int(0, 20)
                    b = engine.applyPenalty(b, penalty)
                    expSpent += penalty
                }
            }
        }

        assertEquals(expEarned, b.fpEarned, "earned")
        assertEquals(expSpent, b.fpSpent, "spent")
        assertEquals(expBonus, b.fpBonus, "bonus")
        assertEquals(0, b.fpRolloverIn, "rolloverIn untouched by transactions")

        val expectedBalance = FPEconomy.DAILY_BASELINE + expEarned + expBonus + b.fpRolloverIn - expSpent
        assertEquals(expectedBalance, engine.getBalance(b))
    }

    // P3: earning zero minutes is a no-op.
    @Test
    fun earningZeroMinutesChangesNothing() = forAll("P3 earn(0) is identity") {
        val earned = int(0, FPEconomy.DAILY_EARN_CAP)
        val b = budget(earned = earned)
        val (next, awarded) = engine.earnPoints(b, 0)
        assertEquals(b, next)
        assertEquals(0, awarded)
    }

    // P4: rollover is exactly floor(50% of positive balance), never negative,
    // never above the balance; zero balance/debt rolls over nothing.
    @Test
    fun rolloverIsHalfOfPositiveBalance() = forAll("P4 rollover == floor(balance/2) when > 0") {
        val b = budget(
            earned = int(0, 60),
            spent = int(0, 120),
            bonus = int(0, 30),
            rolloverIn = int(0, 25),
        )
        val balance = engine.getBalance(b)
        val rollover = engine.calculateRollover(b)

        val expected = if (balance <= 0) 0 else (balance * FPEconomy.ROLLOVER_PERCENTAGE).toInt()
        assertEquals(expected, rollover)
        assertTrue(rollover >= 0, "rollover=$rollover")
        assertTrue(rollover <= maxOf(balance, 0), "rollover=$rollover balance=$balance")
    }

    // P5: a fresh day budget starts zeroed and carries exactly the previous
    // day's projected rollover.
    @Test
    fun freshDayBudgetCarriesRolloverOnly() = forAll("P5 createDayBudget zeroes and carries") {
        val previous = budget(
            earned = int(0, 60),
            spent = int(0, 120),
            bonus = int(0, 30),
            rolloverIn = int(0, 25),
            date = LocalDate.parse("2026-01-14"),
        )
        val today = LocalDate.parse("2026-01-15")

        val fresh = engine.createDayBudget(today, previous)

        assertEquals(today, fresh.date)
        assertEquals(0, fresh.fpEarned)
        assertEquals(0, fresh.fpSpent)
        assertEquals(0, fresh.fpBonus)
        assertEquals(0, fresh.nutritiveMinutes)
        assertEquals(0, fresh.emptyCalorieMinutes)
        assertEquals(0, fresh.neutralMinutes)
        assertEquals(engine.calculateRollover(previous), fresh.fpRolloverIn)
        // No previous day ⇒ nothing carries in.
        assertEquals(0, engine.createDayBudget(today, null).fpRolloverIn)
    }

    // P6: preset bonuses/penalties apply exactly the documented constants.
    @Test
    fun presetAwardsApplyExactConstants() = forAll("P6 presets add exact FP constants") {
        val b = budget()
        assertEquals(b.fpBonus + FPEconomy.BONUS_BREATHING_EXERCISE, engine.awardBreathingBonus(b).fpBonus)
        assertEquals(b.fpBonus + FPEconomy.BONUS_ANALOG_ACCEPTED, engine.awardAnalogBonus(b).fpBonus)
        assertEquals(b.fpBonus + FPEconomy.BONUS_ACCURATE_INTENT, engine.awardAccurateIntentBonus(b).fpBonus)
        assertEquals(b.fpBonus + FPEconomy.STREAK_BONUS_7_DAY, engine.awardStreakBonus(b).fpBonus)
        assertEquals(b.fpSpent + FPEconomy.PENALTY_HARD_LOCK_OVERRIDE, engine.penalizeHardLockOverride(b).fpSpent)
        assertEquals(b.fpSpent + FPEconomy.PENALTY_NUDGE_IGNORE, engine.penalizeNudgeIgnored(b).fpSpent)
    }
}
