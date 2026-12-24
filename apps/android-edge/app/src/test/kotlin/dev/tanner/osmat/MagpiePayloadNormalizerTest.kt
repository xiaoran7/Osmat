package dev.tanner.osmat

import dev.tanner.osmat.magpie.MagpiePayloadNormalizer
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/**
 * Unit tests for [MagpiePayloadNormalizer] usage totals and series window filtering parity
 * with `packages/plugins/src/magpie-cloud-normalizers.ts`.
 *
 * Author: Tanner
 */
class MagpiePayloadNormalizerTest {

    @Test
    fun resolveUsageTotalTokens_handlesInclusiveSeparateAndExplicitTotals() {
        val inclusiveRaw = buildJsonObject {
            put("input_tokens", 1000)
            put("output_tokens", 200)
            put("cache_read_tokens", 600)
        }
        assertEquals(
            1200.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(inclusiveRaw, 1000.0, 200.0, 600.0, 0.0),
            0.0001,
        )

        val separateFlagRaw = buildJsonObject {
            put("separate_cache", true)
        }
        assertEquals(
            1800.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(separateFlagRaw, 1000.0, 200.0, 600.0, 0.0),
            0.0001,
        )

        val separateCamelRaw = buildJsonObject {
            put("separateCache", true)
        }
        assertEquals(
            1850.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(separateCamelRaw, 1000.0, 200.0, 600.0, 50.0),
            0.0001,
        )

        val cacheWriteRaw = buildJsonObject {}
        assertEquals(
            1350.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(cacheWriteRaw, 1000.0, 200.0, 100.0, 50.0),
            0.0001,
        )

        val cacheExceedsInputRaw = buildJsonObject {}
        assertEquals(
            1600.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(cacheExceedsInputRaw, 400.0, 200.0, 1000.0, 0.0),
            0.0001,
        )

        val explicitRaw = buildJsonObject {
            put("total_tokens", 999)
        }
        assertEquals(
            999.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(explicitRaw, 1000.0, 200.0, 600.0, 50.0),
            0.0001,
        )
    }

    @Test
    fun normalizeUsageSummary_andBucketsAvoidDoubleCountingInclusiveCache() {
        val raw = buildJsonObject {
            put(
                "totals",
                buildJsonObject {
                    put("requests", 3)
                    put("input_tokens", 1000)
                    put("output_tokens", 250)
                    put("cache_read_tokens", 800)
                    put("cache_write_tokens", 0)
                    put("cost_usd", 0.42)
                },
            )
            put(
                "by_model",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("model", "gpt-5")
                            put("requests", 2)
                            put("input_tokens", 600)
                            put("output_tokens", 150)
                            put("cache_read_tokens", 500)
                        },
                    )
                    add(
                        buildJsonObject {
                            put("model", "claude-sonnet-4-5")
                            put("requests", 1)
                            put("input_tokens", 400)
                            put("output_tokens", 100)
                            put("cache_read_tokens", 300)
                            put("cache_write_tokens", 50)
                        },
                    )
                    add(
                        buildJsonObject {
                            put("model", "explicit-model")
                            put("requests", 1)
                            put("input_tokens", 100)
                            put("output_tokens", 50)
                            put("cache_read_tokens", 80)
                            put("tokens", 321)
                        },
                    )
                },
            )
        }

        val summary = MagpiePayloadNormalizer.normalizeUsageSummary(raw, window = "30d")
        assertEquals(1250L, summary["totalTokens"]!!.jsonPrimitive.longOrNull)
        val byModel = summary["byModel"]!!.jsonArray
        assertEquals(750L, byModel[0].jsonObject["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(850L, byModel[1].jsonObject["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(321L, byModel[2].jsonObject["totalTokens"]!!.jsonPrimitive.longOrNull)
    }

    @Test
    fun normalizeUsageSummary_returnsZerosForEmpty24hAnd7dWindowsInsteadOfStaleSeries() {
        val nowMs = Instant.parse("2026-12-23T12:00:00Z").toEpochMilli()
        val raw = buildJsonObject {
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", "2026-12-01T00:00:00Z")
                            put("calls", 9)
                            put("input", 5000)
                            put("output", 1200)
                            put("cache_read", 3000)
                            put("cost", 1.25)
                            put("errors", 1)
                            put(
                                "by",
                                buildJsonObject {
                                    put(
                                        "model",
                                        buildJsonObject {
                                            put(
                                                "gpt-5",
                                                buildJsonObject {
                                                    put("calls", 9)
                                                    put("tokens", 6200)
                                                    put("cost", 1.25)
                                                },
                                            )
                                        },
                                    )
                                },
                            )
                        },
                    )
                },
            )
        }

        for (win in listOf("24h", "7d")) {
            val summary = MagpiePayloadNormalizer.normalizeUsageSummary(raw, window = win, nowMs = nowMs)
            assertEquals("window=$win requests", 0L, summary["requests"]!!.jsonPrimitive.longOrNull)
            assertEquals("window=$win inputTokens", 0L, summary["inputTokens"]!!.jsonPrimitive.longOrNull)
            assertEquals("window=$win outputTokens", 0L, summary["outputTokens"]!!.jsonPrimitive.longOrNull)
            assertEquals("window=$win cacheReadTokens", 0L, summary["cacheReadTokens"]!!.jsonPrimitive.longOrNull)
            assertEquals("window=$win cacheWriteTokens", 0L, summary["cacheWriteTokens"]!!.jsonPrimitive.longOrNull)
            assertEquals("window=$win totalTokens", 0L, summary["totalTokens"]!!.jsonPrimitive.longOrNull)
            assertEquals("window=$win costUsd", 0.0, summary["costUsd"]!!.jsonPrimitive.doubleOrNull!!, 0.0001)
            assertEquals("window=$win errors", 0L, summary["errors"]!!.jsonPrimitive.longOrNull)
            assertTrue("window=$win byModel empty", summary["byModel"]!!.jsonArray.isEmpty())
            assertTrue("window=$win byProvider empty", summary["byProvider"]!!.jsonArray.isEmpty())
        }
    }

    @Test
    fun normalizeUsageSummary_seriesWindowUsesResolveUsageTotalTokensPerBucket() {
        val nowMs = Instant.parse("2026-12-23T12:00:00Z").toEpochMilli()
        val raw = buildJsonObject {
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", "2026-12-10T00:00:00Z")
                            put("calls", 5)
                            put("input", 9000)
                            put("output", 1000)
                        },
                    )
                    add(
                        buildJsonObject {
                            put("time", "2026-12-22T00:00:00Z")
                            put("calls", 2)
                            put("input", 1000)
                            put("output", 200)
                            put("cache_read", 700)
                        },
                    )
                    add(
                        buildJsonObject {
                            put("time", "2026-12-23T00:00:00Z")
                            put("calls", 1)
                            put("input", 300)
                            put("output", 100)
                            put("cache_read", 200)
                            put("cache_write", 50)
                        },
                    )
                },
            )
        }

        val summary = MagpiePayloadNormalizer.normalizeUsageSummary(raw, window = "7d", nowMs = nowMs)
        assertEquals(3L, summary["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(1300L, summary["inputTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(300L, summary["outputTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(900L, summary["cacheReadTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(50L, summary["cacheWriteTokens"]!!.jsonPrimitive.longOrNull)
        // Day 1 (inclusive): 1000 + 200 = 1200; Day 2 (cache_write > 0): 300 + 100 + 200 + 50 = 650 => 1850
        assertEquals(1850L, summary["totalTokens"]!!.jsonPrimitive.longOrNull)
    }
}
