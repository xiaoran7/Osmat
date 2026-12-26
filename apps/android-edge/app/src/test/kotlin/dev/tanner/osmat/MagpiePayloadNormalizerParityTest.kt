package dev.tanner.osmat

import dev.tanner.osmat.magpie.MagpiePayloadNormalizer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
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
}
