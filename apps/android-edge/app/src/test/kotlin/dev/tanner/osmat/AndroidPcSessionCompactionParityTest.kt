package dev.tanner.osmat

import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidPcSessionCompactionParityTest {

    private fun pcMsg(json: String) = StoredSessionMessage("tool", json, toolName = "pc_control")

    @Test
    fun mergePcSessionsHandlesWrappedAndFlatPayloadsRootCodeAndWorkspaceId() {
        val acct = AgentHubAccountScope("https://hub.example.test", "fp-acct-a")
        val wrappedIndeterminate = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"ok":false,"code":"COMMAND_OUTCOME_UNKNOWN","data":{"runnerId":"pc-1","hubSessionId":"hub-wrapped","workspaceId":"ws-alpha","cursor":12,"commandId":"cmd-indet","status":"indeterminate"}}""",
            acct,
        )
        val wrappedFollowupRead = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"ok":true,"data":{"runnerId":"pc-1","hubSessionId":"hub-wrapped","cursor":16}}""",
            acct,
        )
        val flatRunning = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"runnerId":"pc-2","hubSessionId":"hub-flat","workspaceId":"ws-flat","cursor":7,"state":"running"}""",
            acct,
        )

        val messages = listOf(pcMsg(wrappedIndeterminate), pcMsg(wrappedFollowupRead), pcMsg(flatRunning))
        assertTrue(PcSessionContextSupport.hasFoldablePcControl(messages, 0, messages.size, activeAccount = acct))

        val merged = PcSessionContextSupport.mergePcSessions(
            seed = emptyList(),
            messages = messages,
            activeAccount = acct,
        )
        assertTrue(merged.sawPcControl)
        assertEquals(2, merged.sessions.size)

        val wrapped = merged.sessions.first { it["hubSessionId"]?.jsonPrimitive?.contentOrNull == "hub-wrapped" }
        assertEquals("ws-alpha", wrapped["workspaceId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("cmd-indet", wrapped["commandId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("indeterminate", wrapped["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("COMMAND_OUTCOME_UNKNOWN", wrapped["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("16", wrapped["after"]?.jsonPrimitive?.contentOrNull)

        val flat = merged.sessions.first { it["hubSessionId"]?.jsonPrimitive?.contentOrNull == "hub-flat" }
        assertEquals("ws-flat", flat["workspaceId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("running", flat["state"]?.jsonPrimitive?.contentOrNull)
        assertEquals("7", flat["after"]?.jsonPrimitive?.contentOrNull)

        // Seed restoration must also preserve workspaceId
        val fromSeed = PcSessionContextSupport.mergePcSessions(
            seed = listOf(
                buildJsonObject {
                    put("runnerId", "pc-seed")
                    put("hubSessionId", "hub-seed")
                    put("workspaceId", "ws-seeded")
                    put("after", 3)
                },
            ),
            messages = listOf(pcMsg("""{"runnerId":"pc-seed","hubSessionId":"hub-seed","cursor":9}""")),
        )
        val seeded = fromSeed.sessions.single()
        assertEquals("ws-seeded", seeded["workspaceId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("9", seeded["after"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun mergePcSessionsClearsStaleIdleStateAndPrioritizesActiveSessionsUnderEightCap() {
        val messages = mutableListOf(
            // Idle session receives newly accepted follow-up command without incoming state
            pcMsg("""{"ok":true,"data":{"runnerId":"pc-1","hubSessionId":"hub-followup","workspaceId":"ws-main","cursor":10,"state":"idle"}}"""),
            pcMsg("""{"ok":true,"data":{"runnerId":"pc-1","hubSessionId":"hub-followup","cursor":11,"commandId":"cmd-new","status":"accepted"}}"""),
            // Completed session receives running status without incoming state
            pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-running-status","cursor":20,"state":"completed"}"""),
            pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-running-status","cursor":21,"status":"running"}"""),
        )
        for (i in 1..8) {
            messages.add(pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-idle-$i","cursor":${30 + i},"state":"idle"}"""))
        }

        val merged = PcSessionContextSupport.mergePcSessions(
            seed = emptyList(),
            messages = messages,
            cap = PcSessionContextSupport.MAX_RETAINED_PC_SESSIONS,
        )
        assertEquals(8, merged.sessions.size)

        val followup = merged.sessions.firstOrNull { it["hubSessionId"]?.jsonPrimitive?.contentOrNull == "hub-followup" }
        assertNotNull("Newly accepted follow-up session must stay prioritized under 8-session cap", followup)
        assertEquals("ws-main", followup!!["workspaceId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("cmd-new", followup["commandId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("accepted", followup["status"]?.jsonPrimitive?.contentOrNull)
        assertNull("Stale idle state must be cleared on newly accepted command", followup["state"])

        val runningStatus = merged.sessions.firstOrNull { it["hubSessionId"]?.jsonPrimitive?.contentOrNull == "hub-running-status" }
        assertNotNull("Active running-status session must stay prioritized under 8-session cap", runningStatus)
        assertEquals("running", runningStatus!!["status"]?.jsonPrimitive?.contentOrNull)
        assertNull("Stale completed state must be cleared on active running status", runningStatus["state"])

        // Same-command resolution on a running local session must preserve state=running
        val sameCmdResolved = PcSessionContextSupport.mergePcSessions(
            seed = emptyList(),
            messages = listOf(
                pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-local","cursor":5,"commandId":"cmd-1","status":"indeterminate","local":true}"""),
                pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-local","cursor":8,"state":"running","local":true}"""),
                pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-local","cursor":10,"commandId":"cmd-1","status":"accepted","local":true}"""),
            ),
        )
        val local = sameCmdResolved.sessions.single()
        assertNull(local["commandId"])
        assertEquals("accepted", local["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("running", local["state"]?.jsonPrimitive?.contentOrNull)
    }
}
