package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceFileAndSkillTools
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.FileTime
import java.util.Locale

/**
 * Regression tests for [OnDeviceFileAndSkillTools] in-memory skills cache,
 * fingerprint invalidation, prompt summary caching, and atomic `/v1/skills` routes.
 *
 * Author: Tanner
 */
class OnDeviceSkillsCacheAndRouteTest {

    private fun newStore(prefix: String): Pair<SecureConfigStore, File> {
        val dir = Files.createTempDirectory(prefix).toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
        return store to dir
    }

    private fun callRoute(
        store: SecureConfigStore,
        method: String,
        path: String,
        body: String = "",
    ): Pair<Int, String> {
        var status = 0
        var payload = ""
        val handled = OnDeviceFileAndSkillTools.tryHandleSkillsRoute(store, method, path, body) { st, res ->
            status = st
            payload = res
        }
        assertTrue("Route $method $path must be handled", handled)
        return status to payload
    }

    @Test
    fun cacheHitReusesDecodedListAndPromptAndIsolatesStorageDirs() {
        val (storeA, dirA) = newStore("osmat-skills-cache-a-")
        val (storeB, dirB) = newStore("osmat-skills-cache-b-")
        try {
            OnDeviceFileAndSkillTools.upsertSkill(
                configStore = storeA,
                id = "lint-check",
                name = "Lint Check",
                description = "Run lint rules",
                category = "custom",
                content = "Always run linter.",
                enabled = true,
            )

            val firstList = OnDeviceFileAndSkillTools.listSkills(storeA)
            val secondList = OnDeviceFileAndSkillTools.listSkills(storeA)
            assertSame("Repeated listSkills on unchanged file must return cached list instance", firstList, secondList)

            val firstPrompt = OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(storeA)
            val secondPrompt = OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(storeA)
            assertSame("Repeated renderEnabledSkillsPrompt must return cached prompt instance", firstPrompt, secondPrompt)
            assertTrue(firstPrompt.contains("- lint-check (Lint Check): Run lint rules"))

            // Isolated storageDir must not see storeA's cached skills
            assertTrue(OnDeviceFileAndSkillTools.listSkills(storeB).isEmpty())
            assertEquals("", OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(storeB))

            // Switching back to storeA reloads storeA cleanly
            assertEquals(listOf("lint-check"), OnDeviceFileAndSkillTools.listSkills(storeA).map { it.id })
        } finally {
            dirA.deleteRecursively()
            dirB.deleteRecursively()
        }
    }

    @Test
    fun externalFileEditDeletionAndCorruptJsonRecoveryInvalidateCache() {
        val (store, dir) = newStore("osmat-skills-external-")
        try {
            OnDeviceFileAndSkillTools.upsertSkill(
                configStore = store,
                id = "alpha",
                name = "Alpha",
                description = "Initial",
                category = "custom",
                content = "v1 body",
                enabled = true,
            )
            assertEquals(listOf("alpha"), OnDeviceFileAndSkillTools.listSkills(store).map { it.id })
            assertTrue(OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(store).contains("Initial"))

            val skillsFile = File(dir, "skills.json")

            // 1. Out-of-band external edit invalidates cache without artificial mtime bumping
            val externalJson = """[{"id":"beta","name":"Beta","description":"External edit","category":"custom","content":"v2 body","enabled":true,"builtIn":false,"source":"user","updatedAt":"2026-12-25T00:00:00Z"}]"""
            skillsFile.writeText(externalJson, StandardCharsets.UTF_8)

            val afterExternalEdit = OnDeviceFileAndSkillTools.listSkills(store)
            assertEquals(listOf("beta"), afterExternalEdit.map { it.id })
            val promptAfterExternal = OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(store)
            assertTrue(promptAfterExternal.contains("- beta (Beta): External edit"))
            assertFalse(promptAfterExternal.contains("alpha"))

            // 1b. Same-length atomic replace (mv) invalidates cache via fileKey (inode) on POSIX,
            // or via mtime on filesystems where BasicFileAttributes.fileKey() is null (e.g. Windows NTFS).
            val originalAttrs = Files.readAttributes(skillsFile.toPath(), BasicFileAttributes::class.java)
            val sameLenJson = """[{"id":"zeta","name":"Zeta","description":"External edit","category":"custom","content":"v2 body","enabled":true,"builtIn":false,"source":"user","updatedAt":"2026-12-25T00:00:00Z"}]"""
            assertEquals(externalJson.toByteArray(StandardCharsets.UTF_8).size, sameLenJson.toByteArray(StandardCharsets.UTF_8).size)
            val replacementTmp = File(dir, "skills.external.tmp")
            replacementTmp.writeText(sameLenJson, StandardCharsets.UTF_8)
            val replacementMtime = if (originalAttrs.fileKey() != null) {
                originalAttrs.lastModifiedTime()
            } else {
                FileTime.from(originalAttrs.lastModifiedTime().toInstant().plusSeconds(1))
            }
            Files.setLastModifiedTime(replacementTmp.toPath(), replacementMtime)
            Files.move(replacementTmp.toPath(), skillsFile.toPath(), StandardCopyOption.REPLACE_EXISTING)
            val afterAtomicReplace = OnDeviceFileAndSkillTools.listSkills(store)
            assertEquals(listOf("zeta"), afterAtomicReplace.map { it.id })
            assertTrue(OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(store).contains("- zeta (Zeta): External edit"))

            // 2. Corrupt JSON returns emptyList/"" without caching permanent error state over a later valid write
            skillsFile.writeText("{not-valid-json", StandardCharsets.UTF_8)
            assertTrue(OnDeviceFileAndSkillTools.listSkills(store).isEmpty())
            assertEquals("", OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(store))

            // Even with same length or subsequent repair/write, recovery must succeed immediately
            val repairedJson = """[{"id":"gamma","name":"Gamma","description":"Recovered","category":"custom","content":"ok","enabled":true,"builtIn":false,"source":"user","updatedAt":"2026-12-25T00:01:00Z"}]"""
            skillsFile.writeText(repairedJson, StandardCharsets.UTF_8)
            assertEquals(listOf("gamma"), OnDeviceFileAndSkillTools.listSkills(store).map { it.id })
            assertTrue(OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(store).contains("- gamma (Gamma): Recovered"))

            // 3. Out-of-band file deletion invalidates cache
            assertTrue(skillsFile.delete())
            assertTrue(OnDeviceFileAndSkillTools.listSkills(store).isEmpty())
            assertEquals("", OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(store))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun skillsRoutesAtomicMutationsAndPromptSummaryStayInSync() {
        val (store, dir) = newStore("osmat-skills-routes-")
        try {
            // POST /v1/skills
            val (postStatus, postBody) = callRoute(
                store,
                "POST",
                "/v1/skills",
                """{"id":"code-review","name":"Code Review","description":"Inspect diffs","content":"Check edge cases","enabled":true}""",
            )
            assertEquals(200, postStatus)
            val postObj = Json.parseToJsonElement(postBody).jsonObject
            assertEquals(true, postObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("code-review", postObj["skill"]?.jsonObject?.get("id")?.jsonPrimitive?.contentOrNull)
            assertEquals(1, postObj["skills"]?.jsonArray?.size)
            assertTrue(OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(store).contains("- code-review (Code Review): Inspect diffs"))

            // PATCH /v1/skills/:id (toggle disabled without body content/name)
            val (patchToggleStatus, patchToggleBody) = callRoute(
                store,
                "PATCH",
                "/v1/skills/code-review",
                """{"enabled":false}""",
            )
            assertEquals(200, patchToggleStatus)
            val patchToggleObj = Json.parseToJsonElement(patchToggleBody).jsonObject
            assertEquals(false, patchToggleObj["skill"]?.jsonObject?.get("enabled")?.jsonPrimitive?.booleanOrNull)
            assertEquals(false, patchToggleObj["skills"]?.jsonArray?.single()?.jsonObject?.get("enabled")?.jsonPrimitive?.booleanOrNull)
            assertEquals("", OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(store))

            // PUT /v1/skills/:id (update content & re-enable)
            val (putStatus, putBody) = callRoute(
                store,
                "PUT",
                "/v1/skills/code-review",
                """{"name":"Code Review v2","content":"Updated checklist","enabled":true}""",
            )
            assertEquals(200, putStatus)
            val putObj = Json.parseToJsonElement(putBody).jsonObject
            assertEquals("Code Review v2", putObj["skill"]?.jsonObject?.get("name")?.jsonPrimitive?.contentOrNull)
            assertEquals("Updated checklist", putObj["skill"]?.jsonObject?.get("content")?.jsonPrimitive?.contentOrNull)
            assertTrue(OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(store).contains("- code-review (Code Review v2): Inspect diffs"))

            // skill_view reflects updated cache
            val (viewOk, viewJson) = OnDeviceFileAndSkillTools.executeSkillView(store, buildJsonObject { put("id", "code-review") })
            assertTrue(viewOk)
            assertTrue(viewJson.contains("Updated checklist"))

            // POST /v1/skills/:id on nonexistent skill creates it
            val (postByIdStatus, postByIdBody) = callRoute(
                store,
                "POST",
                "/v1/skills/perf-audit",
                """{"name":"Perf Audit","content":"Profile hot paths"}""",
            )
            assertEquals(200, postByIdStatus)
            val postByIdObj = Json.parseToJsonElement(postByIdBody).jsonObject
            assertEquals(2, postByIdObj["skills"]?.jsonArray?.size)
            assertTrue(OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(store).contains("- perf-audit (Perf Audit): Profile hot paths"))

            // GET /v1/skills returns both skills
            val (getStatus, getBody) = callRoute(store, "GET", "/v1/skills")
            assertEquals(200, getStatus)
            assertEquals(2, Json.parseToJsonElement(getBody).jsonObject["skills"]?.jsonArray?.size)

            // DELETE /v1/skills/:id removes skill and returns updated list; deleting again returns 404
            val (delStatus, delBody) = callRoute(store, "DELETE", "/v1/skills/code-review")
            assertEquals(200, delStatus)
            val delObj = Json.parseToJsonElement(delBody).jsonObject
            assertEquals(true, delObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(listOf("perf-audit"), delObj["skills"]?.jsonArray?.map { it.jsonObject["id"]?.jsonPrimitive?.contentOrNull })
            assertFalse(OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(store).contains("code-review"))

            val (delMissingStatus, delMissingBody) = callRoute(store, "DELETE", "/v1/skills/code-review")
            assertEquals(404, delMissingStatus)
            assertEquals(false, Json.parseToJsonElement(delMissingBody).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull)

            // Validation errors
            assertEquals(400, callRoute(store, "POST", "/v1/skills", "{bad").first)
            assertEquals(400, callRoute(store, "POST", "/v1/skills", """{"description":"no name or id"}""").first)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun maxSkillsTruncationAppliesToPersistedListAndCache() {
        val (store, dir) = newStore("osmat-skills-cap-")
        try {
            for (i in 1..66) {
                OnDeviceFileAndSkillTools.upsertSkill(
                    configStore = store,
                    id = "skill-$i",
                    name = "Skill $i",
                    description = "Desc $i",
                    category = "custom",
                    content = "Body $i",
                    enabled = true,
                )
            }
            val cached = OnDeviceFileAndSkillTools.listSkills(store)
            assertEquals(64, cached.size)
            assertEquals("skill-66", cached.first().id)

            // Verify POST /v1/skills response also honors 64-item cap
            val (status, body) = callRoute(
                store,
                "POST",
                "/v1/skills",
                """{"id":"skill-67","name":"Skill 67","content":"Body 67"}""",
            )
            assertEquals(200, status)
            val skillsArr = Json.parseToJsonElement(body).jsonObject["skills"]!!.jsonArray
            assertEquals(64, skillsArr.size)
            assertEquals("skill-67", skillsArr.first().jsonObject["id"]?.jsonPrimitive?.contentOrNull)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun persistFailureInvalidatesSkillsCache() {
        val (store, dir) = newStore("osmat-skills-write-fail-")
        try {
            OnDeviceFileAndSkillTools.upsertSkill(
                configStore = store,
                id = "alpha",
                name = "Alpha",
                description = "Initial",
                category = "custom",
                content = "v1 body",
                enabled = true,
            )
            val cachedBefore = OnDeviceFileAndSkillTools.listSkills(store)
            assertSame(cachedBefore, OnDeviceFileAndSkillTools.listSkills(store))

            // 1. Cross-platform mandatory check: occupy skills.json.tmp with a directory so FileOutputStream(tmp)
            // throws IOException on all OSes (Windows/Linux/macOS/Android) while skills.json keeps the exact same fingerprint.
            val tmpBlockingDir = File(dir, "skills.json.tmp")
            assertTrue(tmpBlockingDir.mkdir())
            var threwOnTmpDirConflict = false
            try {
                OnDeviceFileAndSkillTools.upsertSkill(
                    configStore = store,
                    id = "beta",
                    name = "Beta",
                    description = "Should fail",
                    category = "custom",
                    content = "fail",
                    enabled = true,
                )
            } catch (_: IOException) {
                threwOnTmpDirConflict = true
            } finally {
                tmpBlockingDir.deleteRecursively()
            }
            assertTrue("Expected IOException when skills.json.tmp is a directory", threwOnTmpDirConflict)

            // Cache must have been cleared even though skills.json on disk has the identical fingerprint
            val reloadedAfterTmpFail = OnDeviceFileAndSkillTools.listSkills(store)
            assertNotSame("skillsCache must be invalidated on persist failure", cachedBefore, reloadedAfterTmpFail)
            assertEquals(listOf("alpha"), reloadedAfterTmpFail.map { it.id })

            // 1b. POSIX-only extra check: make storageDir read-only (Windows NTFS ignores directory read-only bit for child creation)
            val isWindows = System.getProperty("os.name").orEmpty().lowercase(Locale.ROOT).contains("win")
            if (!isWindows && dir.setWritable(false)) {
                var threwOnDirReadOnly = false
                try {
                    OnDeviceFileAndSkillTools.upsertSkill(
                        configStore = store,
                        id = "beta-ro",
                        name = "Beta RO",
                        description = "Should fail",
                        category = "custom",
                        content = "fail",
                        enabled = true,
                    )
                } catch (_: IOException) {
                    threwOnDirReadOnly = true
                } finally {
                    dir.setWritable(true)
                }
                assertTrue("Expected IOException when storageDir is read-only", threwOnDirReadOnly)

                val reloadedAfterReadOnlyFail = OnDeviceFileAndSkillTools.listSkills(store)
                assertNotSame("skillsCache must be invalidated on read-only dir failure", reloadedAfterTmpFail, reloadedAfterReadOnlyFail)
                assertEquals(listOf("alpha"), reloadedAfterReadOnlyFail.map { it.id })
            }

            // 2. Replace target with a directory so tmp.renameTo(target) fails and fallback target.writeBytes throws
            val skillsFile = File(dir, "skills.json")
            assertTrue(skillsFile.delete())
            assertTrue(skillsFile.mkdir())
            var threwOnFallbackWrite = false
            try {
                OnDeviceFileAndSkillTools.upsertSkill(
                    configStore = store,
                    id = "gamma",
                    name = "Gamma",
                    description = "Fallback fail",
                    category = "custom",
                    content = "fail",
                    enabled = true,
                )
            } catch (_: IOException) {
                threwOnFallbackWrite = true
            } finally {
                skillsFile.deleteRecursively()
            }
            assertTrue("Expected IOException on fallback target.writeBytes failure", threwOnFallbackWrite)
            assertTrue(OnDeviceFileAndSkillTools.listSkills(store).isEmpty())
        } finally {
            dir.setWritable(true)
            dir.deleteRecursively()
        }
    }

    @Test
    fun postAndGetSkillsPreserveSummaryAutoLoadAndCanonicalAliases() {
        val (store, dir) = newStore("osmat-skills-contract-")
        try {
            val (postStatus, postBody) = callRoute(
                store,
                "POST",
                "/v1/skills",
                """{"id":"deploy-check","name":"Deploy Check","summary":"Verify release artifacts","category":"devops","content":"Check SHA256","autoLoad":true}""",
            )
            assertEquals(200, postStatus)
            val postSkill = Json.parseToJsonElement(postBody).jsonObject["skill"]!!.jsonObject
            assertEquals("Verify release artifacts", postSkill["summary"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Verify release artifacts", postSkill["description"]?.jsonPrimitive?.contentOrNull)
            assertEquals(false, postSkill["builtin"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(false, postSkill["builtIn"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(true, postSkill["autoLoad"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("devops", postSkill["category"]?.jsonPrimitive?.contentOrNull)

            // Subsequent GET /v1/skills returns the same persisted contract fields
            val (getStatus, getBody) = callRoute(store, "GET", "/v1/skills")
            assertEquals(200, getStatus)
            val getSkill = Json.parseToJsonElement(getBody).jsonObject["skills"]!!.jsonArray.single().jsonObject
            assertEquals("Verify release artifacts", getSkill["summary"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Verify release artifacts", getSkill["description"]?.jsonPrimitive?.contentOrNull)
            assertEquals(false, getSkill["builtin"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(false, getSkill["builtIn"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(true, getSkill["autoLoad"]?.jsonPrimitive?.booleanOrNull)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun legacySkillsJsonWithoutAutoLoadDecodesCleanlyWithDefaults() {
        val (store, dir) = newStore("osmat-skills-legacy-")
        try {
            val legacyJson = """[{"id":"legacy-one","name":"Legacy One","description":"Old desc","category":"custom","content":"Old body","enabled":true,"builtIn":false,"source":"user","updatedAt":"2026-12-20T00:00:00Z"}]"""
            File(dir, "skills.json").writeText(legacyJson, StandardCharsets.UTF_8)

            val loaded = OnDeviceFileAndSkillTools.listSkills(store).single()
            assertEquals("legacy-one", loaded.id)
            assertFalse(loaded.autoLoad)

            val (getStatus, getBody) = callRoute(store, "GET", "/v1/skills")
            assertEquals(200, getStatus)
            val serialized = Json.parseToJsonElement(getBody).jsonObject["skills"]!!.jsonArray.single().jsonObject
            assertEquals("Old desc", serialized["summary"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Old desc", serialized["description"]?.jsonPrimitive?.contentOrNull)
            assertEquals(false, serialized["builtin"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(false, serialized["builtIn"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(false, serialized["autoLoad"]?.jsonPrimitive?.booleanOrNull)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun metadataOnlyPatchPreservesEnabledWhileToggleOnlyPatchToggles() {
        val (store, dir) = newStore("osmat-skills-patch-meta-")
        try {
            callRoute(
                store,
                "POST",
                "/v1/skills",
                """{"id":"meta-skill","name":"Meta Skill","summary":"Initial summary","category":"custom","content":"Body","enabled":false,"autoLoad":false}""",
            )

            // 1. Metadata-only PATCH (summary + category + autoLoad) on disabled skill must keep enabled=false
            val (metaStatus, metaBody) = callRoute(
                store,
                "PATCH",
                "/v1/skills/meta-skill",
                """{"summary":"Updated summary","category":"code","autoLoad":true}""",
            )
            assertEquals(200, metaStatus)
            val metaSkill = Json.parseToJsonElement(metaBody).jsonObject["skill"]!!.jsonObject
            assertEquals("Updated summary", metaSkill["summary"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Updated summary", metaSkill["description"]?.jsonPrimitive?.contentOrNull)
            assertEquals("code", metaSkill["category"]?.jsonPrimitive?.contentOrNull)
            assertEquals(true, metaSkill["autoLoad"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(false, metaSkill["enabled"]?.jsonPrimitive?.booleanOrNull)

            // 2. Toggle-only PATCH enables the skill and preserves autoLoad=true and updated summary
            val (toggleStatus, toggleBody) = callRoute(
                store,
                "PATCH",
                "/v1/skills/meta-skill",
                """{"enabled":true}""",
            )
            assertEquals(200, toggleStatus)
            val toggledSkill = Json.parseToJsonElement(toggleBody).jsonObject["skill"]!!.jsonObject
            assertEquals(true, toggledSkill["enabled"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(true, toggledSkill["autoLoad"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("Updated summary", toggledSkill["summary"]?.jsonPrimitive?.contentOrNull)

            // 3. Metadata-only PATCH on enabled skill (autoLoad only) must keep enabled=true
            val (autoLoadStatus, autoLoadBody) = callRoute(
                store,
                "PATCH",
                "/v1/skills/meta-skill",
                """{"autoLoad":false}""",
            )
            assertEquals(200, autoLoadStatus)
            val autoLoadSkill = Json.parseToJsonElement(autoLoadBody).jsonObject["skill"]!!.jsonObject
            assertEquals(true, autoLoadSkill["enabled"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(false, autoLoadSkill["autoLoad"]?.jsonPrimitive?.booleanOrNull)
        } finally {
            dir.deleteRecursively()
        }
    }
}
