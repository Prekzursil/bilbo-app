package dev.bilbo.property

/** Android/JVM actual: env var first, then -D system property (Gradle test JVM). */
internal actual fun propertyIterationOverride(): Int? =
    System.getenv("BILBO_PROPERTY_ITERATIONS")?.toIntOrNull()
        ?: System.getProperty("bilbo.property.iterations")?.toIntOrNull()
