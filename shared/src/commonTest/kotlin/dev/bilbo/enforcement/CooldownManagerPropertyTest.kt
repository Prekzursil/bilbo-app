package dev.bilbo.enforcement

import dev.bilbo.property.forAll
import kotlin.test.Test
import kotlin.time.Clock
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Property-based tests for the enforcement/cooldown engine.
 *
 * Each `forAll` block is a named invariant that must hold for EVERY generated
 * input; failures are reproducible via the printed seed:
 * `BILBO_PROPERTY_ITERATIONS=<n> ./gradlew :shared:allTests`.
 */
class CooldownManagerPropertyTest {

    /** In-memory fake mirroring the persistence contract. */
    private class RecordingPersistence : CooldownPersistence {
        val store = mutableMapOf<String, Long>()
        override fun save(packageName: String, expiryEpochSeconds: Long) {
            store[packageName] = expiryEpochSeconds
        }

        override fun clear(packageName: String) {
            store.remove(packageName)
        }

        override fun loadAll(): Map<String, Long> = store.toMap()
    }

    // P1: a positive-duration lock always makes the app locked, with a
    // remaining time bounded by the requested duration.
    @Test
    fun lockPositiveDurationAlwaysLocksApp() = forAll("P1 lock ⇒ isLocked, remaining ≤ duration") {
        val pkg = packageName()
        val minutes = int(1, 90)
        val persistence = RecordingPersistence()
        val manager = CooldownManager(persistence)

        manager.lockApp(pkg, minutes)

        assertTrue(manager.isLocked(pkg), "pkg=$pkg minutes=$minutes")
        val remaining = manager.getRemainingSeconds(pkg)
        assertNotNull(remaining, "pkg=$pkg minutes=$minutes")
        assertTrue(remaining in 1..(minutes * 60L), "remaining=$remaining minutes=$minutes")
        assertTrue(manager.getRemainingMinutes(pkg) in 1..minutes, "pkg=$pkg minutes=$minutes")
    }

    // P2: re-locking never shortens a cooldown (monotonic expiry).
    @Test
    fun relockNeverShortensCooldown() = forAll("P2 re-lock expiry is monotonic") {
        val pkg = packageName()
        val persistence = RecordingPersistence()
        val manager = CooldownManager(persistence)

        manager.lockApp(pkg, int(1, 90))
        val firstExpiry = manager.getExpiryEpoch(pkg)!!

        manager.lockApp(pkg, int(1, 90))
        val secondExpiry = manager.getExpiryEpoch(pkg)!!

        assertTrue(secondExpiry >= firstExpiry, "first=$firstExpiry second=$secondExpiry")
        assertEquals(secondExpiry, persistence.store[pkg], "persistence must mirror final expiry")
    }

    // P3: cooldowns of distinct packages are fully independent.
    @Test
    fun cooldownsAreIsolatedPerPackage() = forAll("P3 locking A never affects B") {
        val a = packageName()
        val b = packageName()
        if (a == b) return@forAll // same-package samples are covered by P2

        val manager = CooldownManager()
        manager.lockApp(a, int(1, 90))

        assertFalse(manager.isLocked(b), "a=$a b=$b")
        assertNull(manager.getRemainingSeconds(b), "a=$a b=$b")
        assertTrue(manager.isLocked(a), "a=$a b=$b")
        assertEquals(listOf(a), manager.getAllLockedApps().sorted(), "a=$a b=$b")
    }

    // P4: zero or negative durations expire immediately — never lock.
    @Test
    fun nonPositiveDurationNeverLocks() = forAll("P4 duration ≤ 0 ⇒ not locked") {
        val pkg = packageName()
        val manager = CooldownManager(RecordingPersistence())

        manager.lockApp(pkg, int(-120, 0))

        assertFalse(manager.isLocked(pkg))
        assertNull(manager.getRemainingSeconds(pkg))
        assertNull(manager.getExpiryEpoch(pkg))
    }

    // P5: unlock fully clears state and persistence.
    @Test
    fun unlockClearsStateAndPersistence() = forAll("P5 unlock ⇒ cleared everywhere") {
        val pkg = packageName()
        val persistence = RecordingPersistence()
        val manager = CooldownManager(persistence)
        manager.lockApp(pkg, int(1, 90))
        assertTrue(persistence.store.containsKey(pkg))

        manager.unlockApp(pkg)

        assertFalse(manager.isLocked(pkg))
        assertNull(manager.getExpiryEpoch(pkg))
        assertFalse(persistence.store.containsKey(pkg), "persistence must be cleared")
    }

    // P6: remaining time never increases while locked (countdown monotonicity).
    @Test
    fun remainingTimeIsMonotonicallyNonIncreasing() = forAll("P6 countdown never runs backwards") {
        val pkg = packageName()
        val manager = CooldownManager()
        manager.lockApp(pkg, int(2, 90))
        val first = manager.getRemainingSeconds(pkg)!!
        val second = manager.getRemainingSeconds(pkg)!!

        assertTrue(second <= first + 1L, "first=$first second=$second (tolerance 1s clock read)")
    }

    // P7: getAllLockedApps is exactly the set of live locks after arbitrary
    // lock/unlock sequences.
    @Test
    fun allLockedAppsIsExactlyTheLiveLockSet() = forAll("P7 getAllLockedApps == live locks") {
        val names = List(int(1, 6)) { packageName() }.distinct()
        val persistence = RecordingPersistence()
        val manager = CooldownManager(persistence)

        val locked = mutableSetOf<String>()
        names.forEach { pkg ->
            if (boolean()) {
                manager.lockApp(pkg, int(1, 90))
                locked += pkg
            }
        }
        assertEquals(locked.sorted(), manager.getAllLockedApps().sorted(), "after locks: $names")

        val unlocked = locked.filter { boolean() }
        unlocked.forEach(manager::unlockApp)
        locked -= unlocked.toSet()

        assertEquals(locked.sorted(), manager.getAllLockedApps().sorted(), "after unlocks: $unlocked")
    }

    // P8: restoreFromPersistence resurrects exactly the still-unexpired
    // entries and drops expired ones (survives process death).
    @Test
    fun restoreResurrectsOnlyUnexpiredEntries() = forAll("P8 restore keeps future, drops expired") {
        val pkgFuture = packageName()
        val pkgExpired = packageName()
        val now = Clock.System.now().epochSeconds
        val persistence = RecordingPersistence()
        persistence.store[pkgFuture] = now + long(1, 3600)
        persistence.store[pkgExpired] = now - long(1, 3600)

        val restored = CooldownManager(persistence)
        restored.restoreFromPersistence()

        assertTrue(restored.isLocked(pkgFuture), "future pkg must be restored")
        assertFalse(restored.isLocked(pkgExpired), "expired pkg must stay dropped")
        // The expired entry is actively cleaned from persistence, not just ignored.
        assertFalse(persistence.store.containsKey(pkgExpired))
    }

    // P9: the persistence adapter always mirrors the live expiry for locked apps.
    @Test
    fun persistenceMirrorsLiveExpiry() = forAll("P9 persistence mirrors expiry") {
        val names = List(int(1, 5)) { packageName() }.distinct()
        val persistence = RecordingPersistence()
        val manager = CooldownManager(persistence)

        names.forEach { pkg -> manager.lockApp(pkg, int(1, 90)) }

        names.forEach { pkg ->
            assertEquals(
                manager.getExpiryEpoch(pkg),
                persistence.store[pkg],
                "pkg=$pkg",
            )
        }
    }
}
