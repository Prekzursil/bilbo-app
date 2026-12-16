package dev.bilbo.property

import kotlinx.cinterop.toKString
import platform.posix.getenv

/** iOS actual: read the env var via POSIX (host launcher passes env through). */
internal actual fun propertyIterationOverride(): Int? =
    getenv("BILBO_PROPERTY_ITERATIONS")?.toKString()?.toIntOrNull()
