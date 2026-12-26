package dev.tanner.osmat

import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.magpie.MagpiePayloadNormalizer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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
    fun explicitlyInclusiveCacheAccountingPreservesReportedInput() {
        val inclusive = buildJsonObject { put("separate_cache", false) }
        val camel = buildJsonObject { put("separateCache", false) }
        val exclusive = buildJsonObject { put("separate_cache", true) }
        val explicitTotal = buildJsonObject { put("separate_cache", false); put("total_tokens", 123) }
        assertEquals(120.0, MagpiePayloadNormalizer.resolveUsageTotalTokens(inclusive, 100.0, 20.0, 40.0, 30.0), 0.0001)
        assertEquals(60.0, MagpiePayloadNormalizer.resolveUsageTotalTokens(camel, 0.0, 20.0, 40.0, 30.0), 0.0001)
        assertEquals(190.0, MagpiePayloadNormalizer.resolveUsageTotalTokens(exclusive, 100.0, 20.0, 40.0, 30.0), 0.0001)
        assertEquals(123.0, MagpiePayloadNormalizer.resolveUsageTotalTokens(explicitTotal, 100.0, 20.0, 40.0, 30.0), 0.0001)
    }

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

    @Test
    fun normalizeUsageSummary_aggregatesWindowedModelProviderAndAccountBucketsWithout30dLeak() {
        val nowMs = Instant.parse("2026-12-23T12:00:00Z").toEpochMilli()
        val raw = buildJsonObject {
            put(
                "by_account",
                buildJsonObject {
                    put(
                        "stale-30d-acct",
                        buildJsonObject {
                            put("label", "Stale 30d Account")
                            put("requests", 99)
                            put("total_tokens", 999999)
                            put("cost_usd", 42.0)
                        },
                    )
                },
            )
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", "2026-12-10T00:00:00Z")
                            put("calls", 50)
                            put("input", 50000)
                            put("output", 5000)
                            put(
                                "by",
                                buildJsonObject {
                                    put(
                                        "account",
                                        buildJsonObject {
                                            put(
                                                "old-acct",
                                                buildJsonObject {
                                                    put("calls", 50)
                                                    put("input", 50000)
                                                    put("output", 5000)
                                                },
                                            )
                                        },
                                    )
                                },
                            )
                        },
                    )
                    add(
                        buildJsonObject {
                            put("time", "2026-12-20T00:00:00Z")
                            put("calls", 2)
                            put("input", 1000)
                            put("output", 200)
                            put("cache_read", 400)
                            put("cost", 0.5)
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
                                                    put("label", "GPT-5")
                                                    put("calls", 2)
                                                    put("input", 1000)
                                                    put("output", 200)
                                                    put("cache_read", 400)
                                                    put("cost", 0.5)
                                                    put("errors", 1)
                                                },
                                            )
                                        },
                                    )
                                    put(
                                        "provider",
                                        buildJsonObject {
                                            put(
                                                "openai",
                                                buildJsonObject {
                                                    put("name", "OpenAI")
                                                    put("requests", 2)
                                                    put("input_tokens", 1000)
                                                    put("output_tokens", 200)
                                                    put("cache_read_tokens", 400)
                                                    put("cost_usd", 0.5)
                                                    put("errors", 1)
                                                },
                                            )
                                        },
                                    )
                                    put(
                                        "account",
                                        buildJsonObject {
                                            put(
                                                "acct-main",
                                                buildJsonObject {
                                                    put("label", "Main Account")
                                                    put("calls", 2)
                                                    put("input", 1000)
                                                    put("output", 200)
                                                    put("cache_read", 400)
                                                    put("cost", 0.5)
                                                    put("errors", 1)
                                                },
                                            )
                                        },
                                    )
                                },
                            )
                        },
                    )
                    add(
                        buildJsonObject {
                            put("time", "2026-12-23T00:00:00Z")
                            put("calls", 3)
                            put("input", 500)
                            put("output", 300)
                            put("cache_read", 250)
                            put("cache_write", 50)
                            put("cost", 0.75)
                            put("errors", 2)
                            put(
                                "by",
                                buildJsonObject {
                                    put(
                                        "model",
                                        buildJsonObject {
                                            put(
                                                "gpt-5",
                                                buildJsonObject {
                                                    put("calls", 1)
                                                    put("input", 200)
                                                    put("output", 100)
                                                    put("cache_read", 150)
                                                    put("cache_write", 50)
                                                    put("cost", 0.25)
                                                    put("errors", 2)
                                                },
                                            )
                                            put(
                                                "claude-sonnet",
                                                buildJsonObject {
                                                    put("name", "Claude Sonnet")
                                                    put("calls", 2)
                                                    put("input", 300)
                                                    put("output", 200)
                                                    put("cache_read", 100)
                                                    put("cost", 0.50)
                                                },
                                            )
                                        },
                                    )
                                    put(
                                        "provider",
                                        buildJsonObject {
                                            put(
                                                "openai",
                                                buildJsonObject {
                                                    put("calls", 1)
                                                    put("input", 200)
                                                    put("output", 100)
                                                    put("cache_read", 150)
                                                    put("cache_write", 50)
                                                    put("cost", 0.25)
                                                    put("errors", 2)
                                                },
                                            )
                                            put(
                                                "anthropic",
                                                buildJsonObject {
                                                    put("calls", 2)
                                                    put("input", 300)
                                                    put("output", 200)
                                                    put("cache_read", 100)
                                                    put("cost", 0.50)
                                                },
                                            )
                                        },
                                    )
                                    put(
                                        "account",
                                        buildJsonObject {
                                            put(
                                                "acct-main",
                                                buildJsonObject {
                                                    put("calls", 3)
                                                    put("input", 500)
                                                    put("output", 300)
                                                    put("cache_read", 250)
                                                    put("cache_write", 50)
                                                    put("cost", 0.75)
                                                    put("errors", 2)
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

        val summary7d = MagpiePayloadNormalizer.normalizeUsageSummary(raw, window = "7d", nowMs = nowMs)
        val models7d = summary7d["byModel"]!!.jsonArray
        assertEquals(2, models7d.size)
        val gpt5 = models7d[0].jsonObject
        assertEquals("gpt-5", gpt5["key"]!!.jsonPrimitive.content)
        assertEquals("GPT-5", gpt5["label"]!!.jsonPrimitive.content)
        assertEquals(3L, gpt5["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(1200L, gpt5["inputTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(300L, gpt5["outputTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(550L, gpt5["cacheReadTokens"]!!.jsonPrimitive.longOrNull)
        // Day1 inclusive: 1000+200=1200; Day2 inclusive gpt-5 (cache_write ignored): 200+100=300 => 1500
        assertEquals(1500L, gpt5["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(0.75, gpt5["costUsd"]!!.jsonPrimitive.doubleOrNull!!, 0.0001)
        assertEquals(3L, gpt5["errors"]!!.jsonPrimitive.longOrNull)

        val claude = models7d[1].jsonObject
        assertEquals("claude-sonnet", claude["key"]!!.jsonPrimitive.content)
        assertEquals("Claude Sonnet", claude["label"]!!.jsonPrimitive.content)
        // Exclusive claude-sonnet warm cache read: 300+200+100=600
        assertEquals(600L, claude["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertNull(claude["errors"])

        val providers7d = summary7d["byProvider"]!!.jsonArray
        assertEquals(2, providers7d.size)
        assertEquals("openai", providers7d[0].jsonObject["key"]!!.jsonPrimitive.content)
        assertEquals("OpenAI", providers7d[0].jsonObject["label"]!!.jsonPrimitive.content)
        assertEquals(1500L, providers7d[0].jsonObject["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(3L, providers7d[0].jsonObject["errors"]!!.jsonPrimitive.longOrNull)

        val accounts7d = summary7d["byAccount"]!!.jsonArray
        assertEquals(1, accounts7d.size)
        val acct7d = accounts7d[0].jsonObject
        assertEquals("acct-main", acct7d["key"]!!.jsonPrimitive.content)
        assertEquals("Main Account", acct7d["label"]!!.jsonPrimitive.content)
        assertEquals(5L, acct7d["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(1500L, acct7d["inputTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(500L, acct7d["outputTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(650L, acct7d["cacheReadTokens"]!!.jsonPrimitive.longOrNull)
        // Day1: 1200 + Day2: 500+300+250+50=1100 => 2300
        assertEquals(2300L, acct7d["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(1.25, acct7d["costUsd"]!!.jsonPrimitive.doubleOrNull!!, 0.0001)
        assertEquals(3L, acct7d["errors"]!!.jsonPrimitive.longOrNull)

        val summary24h = MagpiePayloadNormalizer.normalizeUsageSummary(raw, window = "24h", nowMs = nowMs)
        val accounts24h = summary24h["byAccount"]!!.jsonArray
        assertEquals(1, accounts24h.size)
        assertEquals("acct-main", accounts24h[0].jsonObject["key"]!!.jsonPrimitive.content)
        assertEquals(1100L, accounts24h[0].jsonObject["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(2L, accounts24h[0].jsonObject["errors"]!!.jsonPrimitive.longOrNull)
    }

    @Test
    fun normalizeUsageSummary_fallsBackToTotalsWhenSeriesTimestampsAreUnparseable() {
        val nowMs = Instant.parse("2026-12-23T12:00:00Z").toEpochMilli()
        val raw = buildJsonObject {
            put(
                "totals",
                buildJsonObject {
                    put("requests", 7)
                    put("input_tokens", 2000)
                    put("output_tokens", 500)
                    put("cost_usd", 1.1)
                },
            )
            put(
                "by_account",
                buildJsonObject {
                    put(
                        "fallback-acct",
                        buildJsonObject {
                            put("requests", 7)
                            put("total_tokens", 2500)
                        },
                    )
                },
            )
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", "not-a-timestamp")
                            put("calls", 1)
                            put("input", 10)
                        },
                    )
                    add(
                        buildJsonObject {
                            put("time", "")
                            put("calls", 2)
                            put("input", 20)
                        },
                    )
                },
            )
        }

        val summary = MagpiePayloadNormalizer.normalizeUsageSummary(raw, window = "24h", nowMs = nowMs)
        assertEquals(7L, summary["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(2500L, summary["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals(1, summary["byAccount"]!!.jsonArray.size)
        assertEquals("fallback-acct", summary["byAccount"]!!.jsonArray[0].jsonObject["key"]!!.jsonPrimitive.content)
    }

    @Test
    fun parseMcpRpcEnvelope_joinsMultiLineSseAndFiltersByExpectedId() {
        val json = Json { ignoreUnknownKeys = true }
        val multiLineSse = listOf(
            "event: message",
            "data: {",
            "data:   \"jsonrpc\": \"2.0\",",
            "data:   \"method\": \"notifications/progress\",",
            "data:   \"params\": {\"progress\": 1}",
            "data: }",
            "",
            "event: message",
            "data: {",
            "data:   \"jsonrpc\": \"2.0\",",
            "data:   \"id\": \"req_target\",",
            "data:   \"result\": {",
            "data:     \"tools\": [{\"name\": \"search_docs\"}]",
            "data:   }",
            "data: }",
            "",
            "event: message",
            "data: {",
            "data:   \"jsonrpc\": \"2.0\",",
            "data:   \"id\": \"req_other\",",
            "data:   \"result\": {",
            "data:     \"tools\": [{\"name\": \"wrong_tool\"}]",
            "data:   }",
            "data: }",
            "",
            "event: message",
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/done\"}",
        ).joinToString("\r\n")

        val matched = MagpiePayloadNormalizer.parseMcpRpcEnvelope(json, multiLineSse, expectedId = "req_target")
        assertNotNull(matched)
        assertEquals("req_target", matched!!["id"]!!.jsonPrimitive.content)
        val matchedTools = matched["result"]!!.jsonObject["tools"]!!.jsonArray
        assertEquals("search_docs", matchedTools[0].jsonObject["name"]!!.jsonPrimitive.content)

        val mismatched = MagpiePayloadNormalizer.parseMcpRpcEnvelope(json, multiLineSse, expectedId = "req_missing")
        assertNull(mismatched)

        val compactSse = listOf(
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/log\"}",
            "data: {\"jsonrpc\":\"2.0\",\"id\":\"req_compact\",\"result\":{\"ok\":true}}",
            "data: {\"jsonrpc\":\"2.0\",\"id\":\"req_other\",\"result\":{\"ok\":false}}",
        ).joinToString("\n")
        val compactMatched = MagpiePayloadNormalizer.parseMcpRpcEnvelope(json, compactSse, expectedId = "req_compact")
        assertNotNull(compactMatched)
        assertEquals("req_compact", compactMatched!!["id"]!!.jsonPrimitive.content)
    }

    @Test
    fun normalizeMcpToolsResult_validatesExpectedIdOnMultiLineSse() {
        val json = Json { ignoreUnknownKeys = true }
        val sseRaw = listOf(
            "data: {",
            "data:   \"jsonrpc\": \"2.0\",",
            "data:   \"id\": \"osmat_list_123\",",
            "data:   \"result\": {\"tools\": [{\"name\": \"read_file\"}]}",
            "data: }",
            "",
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{}}",
        ).joinToString("\n")

        val okRes = MagpieCloudGatewayClient.GatewayCallResult(
            ok = true,
            status = 200,
            bodyJson = sseRaw,
            rawText = sseRaw,
        )
        val normalizedOk = MagpiePayloadNormalizer.normalizeMcpToolsResult(
            json = json,
            server = "docs",
            res = okRes,
            expectedId = "osmat_list_123",
        )
        assertTrue(normalizedOk.ok)
        assertEquals(200, normalizedOk.status)
        val okBody = json.parseToJsonElement(normalizedOk.bodyJson).jsonObject
        assertEquals("read_file", okBody["tools"]!!.jsonArray[0].jsonObject["name"]!!.jsonPrimitive.content)

        val normalizedMismatch = MagpiePayloadNormalizer.normalizeMcpToolsResult(
            json = json,
            server = "docs",
            res = okRes,
            expectedId = "osmat_list_999",
        )
        assertFalse(normalizedMismatch.ok)
        assertEquals(502, normalizedMismatch.status)
        assertEquals("MAGPIE_INVALID_RESPONSE", normalizedMismatch.errorCode)
    }

    @Test
    fun normalizeUsageSummary_preservesNullForOmittedMetricsAndReadsExplicitZeroAndCostUsd() {
        val nowMs = Instant.parse("2026-12-23T12:00:00Z").toEpochMilli()
        val directRaw = buildJsonObject {
            put("totals", buildJsonObject { put("requests", 0); put("costUsd", 0.25) })
            put("by_model", buildJsonObject { put("gpt-5", buildJsonObject { put("requests", 0) }) })
        }
        val direct = MagpiePayloadNormalizer.normalizeUsageSummary(directRaw, window = "30d")
        assertEquals(0L, direct["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(0.25, direct["costUsd"]!!.jsonPrimitive.doubleOrNull!!, 0.0001)
        for (k in listOf("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens", "errors")) {
            assertEquals("direct $k should be null", JsonNull, direct[k])
        }
        val directBucket = direct["byModel"]!!.jsonArray[0].jsonObject
        assertEquals(0L, directBucket["requests"]!!.jsonPrimitive.longOrNull)
        assertEquals(JsonNull, directBucket["totalTokens"])
        assertEquals(JsonNull, directBucket["costUsd"])

        val seriesRaw = buildJsonObject {
            put(
                "series",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("time", "2026-12-23T00:00:00Z")
                            put("costUsd", 0.75)
                            put(
                                "by",
                                buildJsonObject {
                                    put(
                                        "model",
                                        buildJsonObject {
                                            put("unknown-tok", buildJsonObject { put("calls", 1) })
                                            put("zero-tok", buildJsonObject { put("calls", 1); put("totalTokens", 0) })
                                        },
                                    )
                                },
                            )
                        },
                    )
                },
            )
        }
        val windowed = MagpiePayloadNormalizer.normalizeUsageSummary(seriesRaw, window = "24h", nowMs = nowMs)
        assertEquals(0.75, windowed["costUsd"]!!.jsonPrimitive.doubleOrNull!!, 0.0001)
        assertEquals(JsonNull, windowed["requests"])
        assertEquals(JsonNull, windowed["totalTokens"])
        assertEquals(JsonNull, windowed["errors"])
        val models = windowed["byModel"]!!.jsonArray
        assertEquals("zero-tok", models[0].jsonObject["key"]!!.jsonPrimitive.content)
        assertEquals(0L, models[0].jsonObject["totalTokens"]!!.jsonPrimitive.longOrNull)
        assertEquals("unknown-tok", models[1].jsonObject["key"]!!.jsonPrimitive.content)
        assertEquals(JsonNull, models[1].jsonObject["totalTokens"])
    }

    @Test
    fun validateSuccessBody_andNormalizeStatuslinePayload_handlePlainTextAndRejectHtml() {
        val json = Json { ignoreUnknownKeys = true }
        val longLine = "opus 42% | today \$1.23 | 12345678901234567890123456789012345678901234567890"
        assertNull(MagpiePayloadNormalizer.validateSuccessBody(json, longLine, "text/plain; charset=utf-8", false, allowPlainText = true))
        assertNotNull(MagpiePayloadNormalizer.validateSuccessBody(json, longLine, "text/plain", false, allowPlainText = false))
        assertNotNull(MagpiePayloadNormalizer.validateSuccessBody(json, "   ", "text/plain", false, allowPlainText = true))
        assertNotNull(MagpiePayloadNormalizer.validateSuccessBody(json, "<html>err</html>", "text/html", false, allowPlainText = true))
        assertNotNull(MagpiePayloadNormalizer.validateSuccessBody(json, "<!DOCTYPE html><html></html>", "text/plain", false, allowPlainText = true))

        val plainNorm = MagpiePayloadNormalizer.normalizeStatuslinePayload(json, longLine)
        assertEquals(true, plainNorm["ok"]!!.jsonPrimitive.booleanOrNull)
        assertEquals(longLine, plainNorm["text"]!!.jsonPrimitive.content)
        assertEquals(longLine.take(64), plainNorm["compact"]!!.jsonPrimitive.content)
    }

    @Test
    fun buildDashboardSnapshot_countsAccountsConcurrencyAndTraceInAnyOk() {
        val json = Json { ignoreUnknownKeys = true }
        val fail = MagpieCloudGatewayClient.GatewayCallResult(false, 503, """{"ok":false}""", errorCode = "HTTP_503")
        val okJson = MagpieCloudGatewayClient.GatewayCallResult(true, 200, """{"ok":true}""", rawText = """{"ok":true}""")
        val keys = listOf("hello", "limit", "statusline", "quotas", "accounts", "usage", "usage_requests", "concurrency", "trace", "mcp")
        for (onlyOk in listOf("accounts", "concurrency", "trace")) {
            val resMap = keys.associateWith { if (it == onlyOk) okJson else fail }
            val (res, anyOk) = MagpiePayloadNormalizer.buildDashboardSnapshot(json, resMap, "http://127.0.0.1:3425", true, "24h")
            assertTrue("expected anyOk=true when only $onlyOk succeeds", anyOk)
            val snap = json.parseToJsonElement(res.bodyJson).jsonObject
            assertEquals(true, snap["ok"]!!.jsonPrimitive.booleanOrNull)
            assertEquals(9, snap["degradedEndpoints"]!!.jsonArray.size)
            assertFalse(snap["degradedEndpoints"]!!.jsonArray.any { it.jsonPrimitive.content == onlyOk })
        }
    }

    @Test
    fun normalizeMcpResults_propagateMessagelessJsonRpcErrorsWith502() {
        val json = Json { ignoreUnknownKeys = true }
        val errFieldBody = """{"jsonrpc":"2.0","id":"1","error":{"code":-32601,"error":"Method not found"}}"""
        val codeOnlyBody = """{"jsonrpc":"2.0","id":"1","error":{"code":-32000}}"""
        for ((body, expectedErr) in listOf(errFieldBody to "Method not found", codeOnlyBody to "MCP tools/list error")) {
            val rawRes = MagpieCloudGatewayClient.GatewayCallResult(true, 200, body, rawText = body)
            val toolsRes = MagpiePayloadNormalizer.normalizeMcpToolsResult(json, "srv", rawRes, "1")
            assertFalse(toolsRes.ok)
            assertEquals(502, toolsRes.status)
            assertEquals("MCP_RPC_ERROR", toolsRes.errorCode)
            assertEquals(expectedErr, json.parseToJsonElement(toolsRes.bodyJson).jsonObject["error"]!!.jsonPrimitive.content)
        }
        for ((body, expectedErr) in listOf(errFieldBody to "Method not found", codeOnlyBody to "MCP error")) {
            val rpcObj = json.parseToJsonElement(body).jsonObject
            val callRes = MagpiePayloadNormalizer.normalizeMcpCallResult("srv", "ping", rpcObj, body)
            assertFalse(callRes.ok)
            assertEquals(502, callRes.status)
            assertEquals("MCP_RPC_ERROR", callRes.errorCode)
            assertEquals(expectedErr, json.parseToJsonElement(callRes.bodyJson).jsonObject["error"]!!.jsonPrimitive.content)
        }
        val nullErrObj = json.parseToJsonElement("""{"jsonrpc":"2.0","id":"1","error":null,"result":{"content":[{"type":"text","text":"OK"}]}}""").jsonObject
        val okCall = MagpiePayloadNormalizer.normalizeMcpCallResult("srv", "ping", nullErrObj, "")
        assertTrue(okCall.ok)
        assertEquals(200, okCall.status)
    }
}
