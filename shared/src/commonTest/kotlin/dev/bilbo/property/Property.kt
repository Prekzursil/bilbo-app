package dev.bilbo.property

import kotlin.random.Random

/**
 * Minimal property-based testing harness for the shared KMP module.
 *
 * Kotlin/Native targets cannot run Hypothesis or fast-check, so this harness
 * provides the same core properties of a property test:
 *  - named invariants over randomly generated inputs,
 *  - a seeded generator so any falsification is exactly reproducible,
 *  - a configurable iteration count (deep exploration vs. fast CI).
 *
 * Iteration budget:
 *  - routine CI (kmp-gate / shared-tests): [PROPERTY_ITERATIONS_DEFAULT] (200)
 *  - deep exploration: set `BILBO_PROPERTY_ITERATIONS=10000`
 *    (env var, read per platform; see the `property-deep-run` workflow and
 *    docs/testing/property-suite.md)
 */
const val PROPERTY_ITERATIONS_DEFAULT = 200

/** Platform hook: read the `BILBO_PROPERTY_ITERATIONS` override, if present. */
internal expect fun propertyIterationOverride(): Int?

fun propertyIterations(): Int = propertyIterationOverride() ?: PROPERTY_ITERATIONS_DEFAULT

/** Thrown when a property is falsified; carries the seed for reproduction. */
class PropertyFalsified(
    val property: String,
    val seed: Long,
    val iteration: Int,
    cause: Throwable,
) : AssertionError(
    "property '$property' falsified at iteration $iteration (seed=$seed): ${cause.message}",
    cause,
)

/**
 * Runs [check] [iterations] times, each time with fresh random values drawn
 * from the [PropertyContext] generators. Any assertion failure inside [check]
 * is rethrown as [PropertyFalsified] with the seed and iteration attached.
 */
fun forAll(
    property: String,
    iterations: Int = propertyIterations(),
    seed: Long = Random.nextLong(),
    check: PropertyContext.() -> Unit,
) {
    val random = Random(seed)
    for (iteration in 0 until iterations) {
        val context = PropertyContext(random)
        try {
            context.check()
        } catch (t: Throwable) {
            throw PropertyFalsified(property, seed, iteration, t)
        }
    }
}

/** Random value generators shared by the property suites. */
class PropertyContext internal constructor(private val random: Random) {

    fun int(min: Int, max: Int): Int {
        require(min <= max) { "min ($min) must be <= max ($max)" }
        return random.nextInt(min, max + 1)
    }

    fun nonNegativeInt(max: Int): Int = int(0, max)

    fun boolean(): Boolean = random.nextBoolean()

    fun long(min: Long, max: Long): Long = random.nextLong(min, max + 1)

    /** Uniform-length string over a package-name-ish alphabet. */
    fun packageName(maxLength: Int = 12): String {
        val head = "abcdefghijklmnopqrstuvwxyz"
        val tail = "abcdefghijklmnopqrstuvwxyz.0123456789_"
        val length = int(1, maxLength)
        return buildString {
            append(head[random.nextInt(head.length)])
            repeat(length - 1) { append(tail[random.nextInt(tail.length)]) }
        }
    }

    fun <T> choice(vararg options: T): T = options[random.nextInt(options.size)]

    fun <T> list(maxSize: Int = 6, element: () -> T): List<T> =
        List(int(0, maxSize)) { element() }
}
