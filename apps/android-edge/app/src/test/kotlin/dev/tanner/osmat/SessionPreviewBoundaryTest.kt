package dev.tanner.osmat

import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionStoreSupport
import org.junit.Assert.assertEquals
import org.junit.Test

class SessionPreviewBoundaryTest {
    private fun preview(content: String): String = SessionStoreSupport.deriveLastPreview(
        SecureConfigStore.StoredSessionRecord(
            id = "example", title = "Example", modelId = "example", createdAt = 1L, updatedAt = 1L,
            messages = listOf(SecureConfigStore.StoredSessionMessage(entryId = "one", role = "assistant", content = content, timestampMs = 1L)),
        ),
    )

    @Test fun previewPreservesValidUnicodeBoundary() {
        assertEquals("a".repeat(139), preview("a".repeat(139) + "😀"))
        assertEquals("a".repeat(138) + "😀", preview("a".repeat(138) + "😀"))
        assertEquals("a".repeat(140), preview("a".repeat(141)))
    }
}
