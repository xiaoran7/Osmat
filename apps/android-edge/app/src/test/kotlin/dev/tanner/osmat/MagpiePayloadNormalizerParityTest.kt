package dev.tanner.osmat

import dev.tanner.osmat.magpie.MagpiePayloadNormalizer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

/**
 * Parity regression tests for [MagpiePayloadNormalizer]: UTF-8 BOM stripping,
 * provider-aware cache accounting, exact rolling window cutoffs, and missing-input lower bounds.
 *
 * Author: Tanner
 */
class MagpiePayloadNormalizerParityTest {

    @Test
    fun matchesOnlyExplicitMcpJsonIdsWhenExpected() {
        val error = """{"jsonrpc":"2.0","id":0,"error":{"code":-32000}}"""
        assertNull(MagpiePayloadNormalizer.parseMcpRpcEnvelope(Json, error, expectedId = "req"))
        assertEquals(Json.parseToJsonElement(error), MagpiePayloadNormalizer.parseMcpRpcEnvelope(Json, error))
        for (reply in listOf("""{"result":{}}""", """{"id":null,"result":{}}""")) {
            assertEquals(Json.parseToJsonElement(reply), MagpiePayloadNormalizer.parseMcpRpcEnvelope(Json, reply, expectedId = "req"))
        }
    }

    @Test
    fun stripsLeadingUtf8BomForJsonAndSse_readsCamelCaseCostUsd_andMirrorsCacheAndWindowBoundaries() {
        val json = Json { ignoreUnknownKeys = true }

        // 1. UTF-8 BOM before JSON & SSE
        val bomJson = "\uFEFF{\"ok\":true,\"service\":\"magpie\"}"
        assertNull(MagpiePayloadNormalizer.validateSuccessBody(json, bomJson, "application/json", allowMcpSse = false))
        val bomRpcJson = "\uFEFF{\"jsonrpc\":\"2.0\",\"id\":\"req-bom\",\"result\":{\"tools\":[]}}"
        val parsedBomJson = MagpiePayloadNormalizer.parseMcpRpcEnvelope(json, bomRpcJson, expectedId = "req-bom")
        assertNotNull(parsedBomJson)
        assertEquals("req-bom", parsedBomJson!!["id"]!!.jsonPrimitive.content)

        val bomSse = "\uFEFFdata: {\"jsonrpc\":\"2.0\",\"id\":\"req-sse-bom\",\"result\":{\"ok\":true}}\n\n"
        assertNull(MagpiePayloadNormalizer.validateSuccessBody(json, bomSse, "text/event-stream", allowMcpSse = true))
        val parsedBomSse = MagpiePayloadNormalizer.parseMcpRpcEnvelope(json, bomSse, expectedId = "req-sse-bom")
        assertNotNull(parsedBomSse)
        assertEquals("req-sse-bom", parsedBomSse!!["id"]!!.jsonPrimitive.content)

        // 2. Provider-aware cache accounting parity (Anthropic 7500, OpenAI/Gemini 5000)
        assertEquals(
            7500.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(buildJsonObject { put("provider", "anthropic") }, 4000.0, 500.0, 3000.0, 0.0),
            0.0001,
        )
        assertEquals(
            5000.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(buildJsonObject { put("provider", "openai") }, 4000.0, 1000.0, 0.0, 1000.0),
            0.0001,
        )
        assertEquals(
            5000.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(buildJsonObject { put("provider", "gemini") }, 4000.0, 1000.0, 500.0, 1000.0),
            0.0001,
        )

        // 3. Exact 24h/7d cutoffs (no + DAY_MS) and camelCase costUsd in series
        val nowMs = Instant.parse("2026-12-25T12:00:00Z").toEpochMilli()
        val raw = buildJsonObject {
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", "2026-12-18T11:59:59Z")
                            put("calls", 5)
                            put("input", 500)
                            put("output", 50)
                            put("costUsd", 0.5)
                        },
                    )
                    add(
                        buildJsonObject {
                            put("time", "2026-12-18T12:00:00Z")
                            put("calls", 2)
                            put("input", 200)
                            put("output", 20)
                            put("costUsd", 0.2)
                        },
                    )
                    add(
                        buildJsonObject {
                            put("time", "2026-12-24T11:59:59Z")
                            put("calls", 3)
                            put("input", 300)
                            put("output", 30)
                            put("costUsd", 0.3)
                        },
                    )
                    add(
                        buildJsonObject {
                            put("time", "2026-12-24T12:00:00Z")
                            put("calls", 1)
                            put("input", 100)
                            put("output", 10)
                            put("costUsd", 0.1)
                        },
                    )
                },
            )
        }
        val summary24h = MagpiePayloadNormalizer.normalizeUsageSummary(raw, window = "24h", nowMs = nowMs)
        assertEquals(1L, summary24h["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(110L, summary24h["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(0.1, summary24h["costUsd"]!!.jsonPrimitive.doubleOrNull!!, 0.0001)

        val summary7d = MagpiePayloadNormalizer.normalizeUsageSummary(raw, window = "7d", nowMs = nowMs)
        assertEquals(6L, summary7d["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(660L, summary7d["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(0.6, summary7d["costUsd"]!!.jsonPrimitive.doubleOrNull!!, 0.0001)

        // 4. Inclusive provider missing input_tokens preserves verifiable cache lower bound
        assertEquals(200.0, MagpiePayloadNormalizer.resolveUsageTotalTokens(buildJsonObject { put("provider", "openai") }, 0.0, 0.0, 200.0, 0.0), 0.0001)
        assertEquals(230.0, MagpiePayloadNormalizer.resolveUsageTotalTokens(buildJsonObject { put("provider", "openai") }, 0.0, 30.0, 200.0, 0.0), 0.0001)
        assertEquals(150.0, MagpiePayloadNormalizer.resolveUsageTotalTokens(buildJsonObject { put("provider", "gemini") }, 0.0, 0.0, 0.0, 150.0), 0.0001)
        assertEquals(100.0, MagpiePayloadNormalizer.resolveUsageTotalTokens(buildJsonObject { put("provider", "openai") }, 100.0, 0.0, 50.0, 0.0), 0.0001)
        val missingInputBuckets = MagpiePayloadNormalizer.normalizeBucketList(
            buildJsonArray {
                add(
                    buildJsonObject {
                        put("provider", "openai")
                        put("cache_read_tokens", 200)
                    },
                )
                add(
                    buildJsonObject {
                        put("model", "gpt-5")
                        put("output_tokens", 30)
                        put("cache_read_tokens", 200)
                    },
                )
                add(
                    buildJsonObject {
                        put("model", "gemini-2.5-pro")
                        put("input_tokens", 100)
                        put("output_tokens", 30)
                        put("cache_read_tokens", 50)
                    },
                )
            },
        )
        assertEquals(200L, missingInputBuckets[0]["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(230L, missingInputBuckets[1]["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(130L, missingInputBuckets[2]["totalTokens"]!!.jsonPrimitive.longOrNull)

        // 5. Simultaneous separate_cache / separateCache precedence parity with TS & main (true wins over false)
        assertEquals(
            190.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(
                buildJsonObject {
                    put("separate_cache", false)
                    put("separateCache", true)
                },
                100.0,
                20.0,
                40.0,
                30.0,
            ),
            0.0001,
        )
        assertEquals(
            190.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(
                buildJsonObject {
                    put("separate_cache", true)
                    put("separateCache", false)
                },
                100.0,
                20.0,
                40.0,
                30.0,
            ),
            0.0001,
        )
        assertEquals(
            120.0,
            MagpiePayloadNormalizer.resolveUsageTotalTokens(
                buildJsonObject {
                    put("separate_cache", false)
                    put("separateCache", false)
                    put("provider", "anthropic")
                },
                100.0,
                20.0,
                40.0,
                30.0,
            ),
            0.0001,
        )
    }

    @Test
    fun acceptsUtcPlusDateOnlyBucketsUpTo14hAndIsoClockSkewUpTo5mWhileRejectingFarFutureEntries() {
        val utc8MorningNowMs = Instant.parse("2026-12-28T17:00:00Z").toEpochMilli()

        // 1. UTC+8 gateway local morning date-only bucket (2026-12-29 is +7h ahead of 2026-12-28T17:00:00Z)
        val utc8Payload = buildJsonObject {
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", "2026-12-29")
                            put("calls", 10)
                            put("input", 1000)
                            put("output", 200)
                            put("cost", 0.5)
                        },
                    )
                },
            )
        }
        val utc8Summary = MagpiePayloadNormalizer.normalizeUsageSummary(utc8Payload, window = "24h", nowMs = utc8MorningNowMs)
        assertEquals(10L, utc8Summary["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(1200L, utc8Summary["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(0.5, utc8Summary["costUsd"]!!.jsonPrimitive.doubleOrNull!!, 0.0001)

        // 2. UTC+14 exact boundary (+14h accepted, +14h00m01s rejected)
        val utc14BoundaryNowMs = Instant.parse("2026-12-28T10:00:00Z").toEpochMilli()
        val utc14Payload = buildJsonObject {
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", "2026-12-29")
                            put("calls", 4)
                            put("input", 400)
                            put("output", 100)
                            put("cost", 0.2)
                        },
                    )
                },
            )
        }
        val utc14Accepted = MagpiePayloadNormalizer.normalizeUsageSummary(utc14Payload, window = "24h", nowMs = utc14BoundaryNowMs)
        assertEquals(4L, utc14Accepted["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(500L, utc14Accepted["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(0.2, utc14Accepted["costUsd"]!!.jsonPrimitive.doubleOrNull!!, 0.0001)

        val utc14Exceeded = MagpiePayloadNormalizer.normalizeUsageSummary(utc14Payload, window = "24h", nowMs = utc14BoundaryNowMs - 1000L)
        assertEquals(0L, utc14Exceeded["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(0L, utc14Exceeded["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(0.0, utc14Exceeded["costUsd"]!!.jsonPrimitive.doubleOrNull!!, 0.0001)

        // 3. ISO timestamp minor clock lead (+5s and exact +5m accepted, >+5m rejected)
        val isoClockLeadPayload = buildJsonObject {
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", "2026-12-28T17:00:05Z")
                            put("calls", 3)
                            put("input", 300)
                            put("output", 100)
                            put("cost", 0.25)
                        },
                    )
                    add(
                        buildJsonObject {
                            put("time", "2026-12-28T17:05:00Z")
                            put("calls", 2)
                            put("input", 200)
                            put("output", 50)
                            put("cost", 0.125)
                        },
                    )
                    add(
                        buildJsonObject {
                            put("time", "2026-12-28T17:05:01Z")
                            put("calls", 9)
                            put("input", 900)
                            put("output", 100)
                            put("cost", 0.9)
                        },
                    )
                    add(
                        buildJsonObject {
                            put("time", "2026-12-28T17:06:00Z")
                            put("calls", 11)
                            put("input", 1100)
                            put("output", 100)
                            put("cost", 1.1)
                        },
                    )
                },
            )
        }
        val isoSummary = MagpiePayloadNormalizer.normalizeUsageSummary(isoClockLeadPayload, window = "24h", nowMs = utc8MorningNowMs)
        assertEquals(5L, isoSummary["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(650L, isoSummary["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(0.375, isoSummary["costUsd"]!!.jsonPrimitive.doubleOrNull!!, 0.0001)

        // 4. Unparseable-only series still falls back to top-level totals (parseableCount == 0 -> null)
        val unparseableFallbackPayload = buildJsonObject {
            put(
                "totals",
                buildJsonObject {
                    put("requests", 7)
                    put("input_tokens", 500)
                    put("output_tokens", 100)
                },
            )
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", "not-a-date")
                            put("calls", 2)
                            put("input", 100)
                            put("output", 20)
                        },
                    )
                },
            )
        }
        val fallbackSummary = MagpiePayloadNormalizer.normalizeUsageSummary(unparseableFallbackPayload, window = "24h", nowMs = utc8MorningNowMs)
        assertEquals(7L, fallbackSummary["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(600L, fallbackSummary["totalTokens"]!!.jsonPrimitive.longOrNull)
    }

    @Test
    fun infersNestedCacheModeAndSumsMixedProviderTotalsInSummariesAndSeries() {
        val nowMs = Instant.parse("2026-12-25T12:00:00Z").toEpochMilli()
        val recentIso = "2026-12-25T10:00:00Z"

        // 1. Anthropic-only summary without top-level provider/total_tokens infers exclusive mode for total and neutral byAccount
        val anthropicSummaryPayload = buildJsonObject {
            put(
                "totals",
                buildJsonObject {
                    put("requests", 2)
                    put("input_tokens", 1000)
                    put("output_tokens", 200)
                    put("cache_read_tokens", 500)
                },
            )
            put(
                "by_provider",
                buildJsonObject {
                    put(
                        "anthropic",
                        buildJsonObject {
                            put("requests", 2)
                            put("input_tokens", 1000)
                            put("output_tokens", 200)
                            put("cache_read_tokens", 500)
                        },
                    )
                },
            )
            put(
                "by_account",
                buildJsonObject {
                    put(
                        "acct_primary",
                        buildJsonObject {
                            put("requests", 2)
                            put("input_tokens", 1000)
                            put("output_tokens", 200)
                            put("cache_read_tokens", 500)
                        },
                    )
                    put(
                        "acct_explicit_openai",
                        buildJsonObject {
                            put("provider", "openai")
                            put("requests", 1)
                            put("input_tokens", 1000)
                            put("output_tokens", 200)
                            put("cache_read_tokens", 500)
                        },
                    )
                },
            )
        }
        val anthropicSummary = MagpiePayloadNormalizer.normalizeUsageSummary(anthropicSummaryPayload, window = "30d", nowMs = nowMs)
        assertEquals(1700L, anthropicSummary["totalTokens"]!!.jsonPrimitive.longOrNull)
        val anthropicAccounts = anthropicSummary["byAccount"]!!.jsonArray.associate {
            val obj = it.jsonObject
            obj["key"]!!.jsonPrimitive.content to obj["totalTokens"]!!.jsonPrimitive.longOrNull
        }
        assertEquals(1700L, anthropicAccounts["acct_primary"])
        assertEquals(1200L, anthropicAccounts["acct_explicit_openai"])

        // 2. Mixed Anthropic + OpenAI summary without cache_write (1700 + 1100 = 2800)
        val mixedNoCacheWritePayload = buildJsonObject {
            put(
                "totals",
                buildJsonObject {
                    put("requests", 2)
                    put("input_tokens", 2000)
                    put("output_tokens", 300)
                    put("cache_read_tokens", 900)
                },
            )
            put(
                "by_provider",
                buildJsonObject {
                    put(
                        "anthropic",
                        buildJsonObject {
                            put("requests", 1)
                            put("input_tokens", 1000)
                            put("output_tokens", 200)
                            put("cache_read_tokens", 500)
                        },
                    )
                    put(
                        "openai",
                        buildJsonObject {
                            put("requests", 1)
                            put("input_tokens", 1000)
                            put("output_tokens", 100)
                            put("cache_read_tokens", 400)
                        },
                    )
                },
            )
        }
        val mixedNoCacheWrite = MagpiePayloadNormalizer.normalizeUsageSummary(mixedNoCacheWritePayload, window = "30d", nowMs = nowMs)
        assertEquals(2800L, mixedNoCacheWrite["totalTokens"]!!.jsonPrimitive.longOrNull)

        // 3. Mixed Anthropic + OpenAI summary with cache_write (4500 + 1300 = 5800)
        val mixedWithCacheWritePayload = buildJsonObject {
            put(
                "totals",
                buildJsonObject {
                    put("requests", 2)
                    put("input_tokens", 4200)
                    put("output_tokens", 700)
                    put("cache_read_tokens", 3800)
                    put("cache_write_tokens", 100)
                },
            )
            put(
                "by_provider",
                buildJsonObject {
                    put(
                        "openai",
                        buildJsonObject {
                            put("requests", 1)
                            put("input_tokens", 4000)
                            put("output_tokens", 500)
                            put("cache_read_tokens", 3000)
                            put("cache_write_tokens", 0)
                        },
                    )
                    put(
                        "anthropic",
                        buildJsonObject {
                            put("requests", 1)
                            put("input_tokens", 200)
                            put("output_tokens", 200)
                            put("cache_read_tokens", 800)
                            put("cache_write_tokens", 100)
                        },
                    )
                },
            )
        }
        val mixedWithCacheWrite = MagpiePayloadNormalizer.normalizeUsageSummary(mixedWithCacheWritePayload, window = "all", nowMs = nowMs)
        assertEquals(5800L, mixedWithCacheWrite["totalTokens"]!!.jsonPrimitive.longOrNull)

        // 4. Explicit total_tokens still takes precedence over nested bucket summation
        val explicitTotalPayload = buildJsonObject {
            put(
                "totals",
                buildJsonObject {
                    put("requests", 1)
                    put("input_tokens", 4000)
                    put("output_tokens", 500)
                    put("cache_read_tokens", 3000)
                    put("total_tokens", 9999)
                },
            )
            put(
                "by_provider",
                buildJsonObject {
                    put(
                        "anthropic",
                        buildJsonObject {
                            put("requests", 1)
                            put("input_tokens", 4000)
                            put("output_tokens", 500)
                            put("cache_read_tokens", 3000)
                        },
                    )
                },
            )
        }
        val explicitTotal = MagpiePayloadNormalizer.normalizeUsageSummary(explicitTotalPayload, window = "30d", nowMs = nowMs)
        assertEquals(9999L, explicitTotal["totalTokens"]!!.jsonPrimitive.longOrNull)

        // 5. Missing top-level token metrics with mixed by_provider still falls back to series for 30d/all
        val seriesFallbackPayload = buildJsonObject {
            put(
                "by_provider",
                buildJsonObject {
                    put("openai", buildJsonObject { put("input_tokens", 100); put("output_tokens", 50) })
                    put("anthropic", buildJsonObject { put("input_tokens", 100); put("output_tokens", 50) })
                },
            )
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", recentIso)
                            put("calls", 3)
                            put("input", 600)
                            put("output", 150)
                        },
                    )
                },
            )
        }
        val seriesFallback = MagpiePayloadNormalizer.normalizeUsageSummary(seriesFallbackPayload, window = "30d", nowMs = nowMs)
        assertEquals(3L, seriesFallback["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(750L, seriesFallback["totalTokens"]!!.jsonPrimitive.longOrNull)

        // 6. Mixed series (nested `by.provider`) sums per-provider totals (4500 + 1300 = 5800)
        val mixedSeriesPayload = buildJsonObject {
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", recentIso)
                            put("calls", 2)
                            put("input", 4200)
                            put("output", 700)
                            put("cache_read", 3800)
                            put("cache_write", 100)
                            put(
                                "by",
                                buildJsonObject {
                                    put(
                                        "provider",
                                        buildJsonObject {
                                            put(
                                                "openai",
                                                buildJsonObject {
                                                    put("calls", 1)
                                                    put("input", 4000)
                                                    put("output", 500)
                                                    put("cache_read", 3000)
                                                    put("cache_write", 0)
                                                },
                                            )
                                            put(
                                                "anthropic",
                                                buildJsonObject {
                                                    put("calls", 1)
                                                    put("input", 200)
                                                    put("output", 200)
                                                    put("cache_read", 800)
                                                    put("cache_write", 100)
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
        val mixedSeries = MagpiePayloadNormalizer.normalizeUsageSummary(mixedSeriesPayload, window = "7d", nowMs = nowMs)
        assertEquals(5800L, mixedSeries["totalTokens"]!!.jsonPrimitive.longOrNull)
    }

    @Test
    fun supportsFlatSeriesBreakdownKeysWithoutNestedByWrapper() {
        val nowMs = Instant.parse("2026-12-25T12:00:00Z").toEpochMilli()
        val recentIso = "2026-12-25T10:00:00Z"

        // 1. Snake-case flat breakdown keys (`by_model`, `by_provider`, `by_account`)
        val snakeFlatPayload = buildJsonObject {
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", recentIso)
                            put("calls", 1)
                            put("input", 1000)
                            put("output", 200)
                            put("cache_read", 500)
                            put(
                                "by_model",
                                buildJsonObject {
                                    put(
                                        "claude-sonnet-4",
                                        buildJsonObject {
                                            put("calls", 1)
                                            put("input", 1000)
                                            put("output", 200)
                                            put("cache_read", 500)
                                        },
                                    )
                                },
                            )
                            put(
                                "by_provider",
                                buildJsonObject {
                                    put(
                                        "anthropic",
                                        buildJsonObject {
                                            put("calls", 1)
                                            put("input", 1000)
                                            put("output", 200)
                                            put("cache_read", 500)
                                        },
                                    )
                                },
                            )
                            put(
                                "by_account",
                                buildJsonObject {
                                    put(
                                        "acct_primary",
                                        buildJsonObject {
                                            put("calls", 1)
                                            put("input", 1000)
                                            put("output", 200)
                                            put("cache_read", 500)
                                        },
                                    )
                                },
                            )
                        },
                    )
                },
            )
        }
        val snakeFlat = MagpiePayloadNormalizer.normalizeUsageSummary(snakeFlatPayload, window = "24h", nowMs = nowMs)
        assertEquals(1700L, snakeFlat["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(1, snakeFlat["byModel"]!!.jsonArray.size)
        assertEquals("claude-sonnet-4", snakeFlat["byModel"]!!.jsonArray[0].jsonObject["key"]!!.jsonPrimitive.content)
        assertEquals(1700L, snakeFlat["byModel"]!!.jsonArray[0].jsonObject["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(1, snakeFlat["byProvider"]!!.jsonArray.size)
        assertEquals("anthropic", snakeFlat["byProvider"]!!.jsonArray[0].jsonObject["key"]!!.jsonPrimitive.content)
        assertEquals(1700L, snakeFlat["byProvider"]!!.jsonArray[0].jsonObject["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(1, snakeFlat["byAccount"]!!.jsonArray.size)
        assertEquals("acct_primary", snakeFlat["byAccount"]!!.jsonArray[0].jsonObject["key"]!!.jsonPrimitive.content)
        assertEquals(1700L, snakeFlat["byAccount"]!!.jsonArray[0].jsonObject["totalTokens"]!!.jsonPrimitive.longOrNull)

        // 2. Camel-case flat breakdown keys (`byModel`, `byProvider`, `byAccount`)
        val camelFlatPayload = buildJsonObject {
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", recentIso)
                            put("calls", 1)
                            put("input", 1000)
                            put("output", 200)
                            put("cache_read", 500)
                            put(
                                "byModel",
                                buildJsonObject {
                                    put(
                                        "claude-opus-4",
                                        buildJsonObject {
                                            put("calls", 1)
                                            put("input", 1000)
                                            put("output", 200)
                                            put("cache_read", 500)
                                        },
                                    )
                                },
                            )
                            put(
                                "byProvider",
                                buildJsonObject {
                                    put(
                                        "anthropic",
                                        buildJsonObject {
                                            put("calls", 1)
                                            put("input", 1000)
                                            put("output", 200)
                                            put("cache_read", 500)
                                        },
                                    )
                                },
                            )
                            put(
                                "byAccount",
                                buildJsonObject {
                                    put(
                                        "acct_camel",
                                        buildJsonObject {
                                            put("calls", 1)
                                            put("input", 1000)
                                            put("output", 200)
                                            put("cache_read", 500)
                                        },
                                    )
                                },
                            )
                        },
                    )
                },
            )
        }
        val camelFlat = MagpiePayloadNormalizer.normalizeUsageSummary(camelFlatPayload, window = "24h", nowMs = nowMs)
        assertEquals(1700L, camelFlat["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals("claude-opus-4", camelFlat["byModel"]!!.jsonArray[0].jsonObject["key"]!!.jsonPrimitive.content)
        assertEquals("anthropic", camelFlat["byProvider"]!!.jsonArray[0].jsonObject["key"]!!.jsonPrimitive.content)
        assertEquals(1700L, camelFlat["byAccount"]!!.jsonArray[0].jsonObject["totalTokens"]!!.jsonPrimitive.longOrNull)
    }
}
