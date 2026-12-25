package dev.tanner.osmat

import dev.tanner.osmat.agenthub.CrossDeviceUrlSanitizer
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for Android URL error redaction and cross-device endpoint sanitization.
 *
 * Author: Tanner
 */
class UrlSanitizerHardeningTest {

    @Test
    fun sanitizeUrlForErrorStripsCredentialsQueryAndFragmentForUnderscoreLanHosts() {
        val withFrag = LoopbackHttpSupport.sanitizeUrlForError(
            "https://user:pass@my_gateway:8080/v1#tok",
        )
        assertEquals("https://my_gateway:8080/v1", withFrag)
        assertFalse(withFrag.contains("user"))
        assertFalse(withFrag.contains("pass"))
        assertFalse(withFrag.contains("tok"))

        val withAtInPassword = LoopbackHttpSupport.sanitizeUrlForError(
            "https://user:p@ss@my_gateway:8080/v1?secret=1#tok",
        )
        assertEquals("https://my_gateway:8080/v1", withAtInPassword)
        assertFalse(withAtInPassword.contains("p@ss"))
        assertFalse(withAtInPassword.contains("secret"))
    }

    @Test
    fun sanitizeUrlForErrorStripsCredentialsAndFragmentWhenUriParsingFails() {
        val malformed = LoopbackHttpSupport.sanitizeUrlForError(
            "https://admin:s3cr3t@bad host:8080/api?key=123#fragToken",
        )
        assertEquals("https://bad host:8080/api", malformed)
        assertFalse(malformed.contains("admin"))
        assertFalse(malformed.contains("s3cr3t"))
        assertFalse(malformed.contains("fragToken"))

        val emptyAuthority = LoopbackHttpSupport.sanitizeUrlForError(
            "https://user:pass@/v1#tok",
        )
        assertEquals("<invalid-url>", emptyAuthority)

        val singleSlashCreds = LoopbackHttpSupport.sanitizeUrlForError(
            "https:/user:pass@gateway.example/v1#tok",
        )
        assertEquals("<invalid-url>", singleSlashCreds)
    }

    @Test
    fun sanitizeUrlForErrorPreservesIpv6AndSelfHostedGatewaysWithoutCredentials() {
        assertEquals(
            "wss://[::1]:8443/ws",
            LoopbackHttpSupport.sanitizeUrlForError("wss://[::1]:8443/ws?token=leak#frag"),
        )
        assertEquals(
            "https://hub.selfhosted.example:8443/v1",
            LoopbackHttpSupport.sanitizeUrlForError("https://hub.selfhosted.example:8443/v1"),
        )
    }

    @Test
    fun crossDeviceSanitizerRequiresTlsForDotLocalHosts() {
        assertFalse(CrossDeviceUrlSanitizer.isTailnetOrPrivateHost("workstation.local"))
        assertNull(CrossDeviceUrlSanitizer.sanitizeUrl("http://workstation.local:8080/coord", isRelay = false))
        assertNull(CrossDeviceUrlSanitizer.sanitizeUrl("ws://workstation.local:8080/relay", isRelay = true))

        val httpsLocal = CrossDeviceUrlSanitizer.sanitizeUrl("https://workstation.local:8443/coord/", isRelay = false)
        assertNotNull(httpsLocal)
        assertEquals("https://workstation.local:8443/coord", httpsLocal?.url)
        assertFalse(httpsLocal?.isTailnetOrPrivate == true)

        val wssLocal = CrossDeviceUrlSanitizer.sanitizeUrl("wss://workstation.local:8443/relay/", isRelay = true)
        assertNotNull(wssLocal)
        assertEquals("wss://workstation.local:8443/relay", wssLocal?.url)
        assertFalse(wssLocal?.isTailnetOrPrivate == true)
    }

    @Test
    fun crossDeviceSanitizerRejectsZeroPortAndPreservesValidPortsAndPrivateHosts() {
        assertNull(CrossDeviceUrlSanitizer.sanitizeUrl("https://coord.example.com:0/api", isRelay = false))
        assertNull(CrossDeviceUrlSanitizer.sanitizeUrl("http://100.64.0.10:0/api", isRelay = false))
        assertNull(CrossDeviceUrlSanitizer.sanitizeUrl("wss://[::1]:0/ws", isRelay = true))

        val ipv6 = CrossDeviceUrlSanitizer.sanitizeUrl("wss://[::1]:8443/ws?tok=1#frag", isRelay = true)
        assertNotNull(ipv6)
        assertEquals("wss://[::1]:8443/ws", ipv6?.url)
        assertTrue(ipv6?.isTailnetOrPrivate == true)

        val tailnet = CrossDeviceUrlSanitizer.sanitizeUrl("http://host.my-net.ts.net:3340/", isRelay = false)
        assertNotNull(tailnet)
        assertEquals("http://host.my-net.ts.net:3340", tailnet?.url)
        assertTrue(tailnet?.isTailnetOrPrivate == true)

        val omittedPort = CrossDeviceUrlSanitizer.sanitizeUrl("https://coord.example.com/api", isRelay = false)
        assertNotNull(omittedPort)
        assertEquals("https://coord.example.com/api", omittedPort?.url)
        assertFalse(omittedPort?.isTailnetOrPrivate == true)
    }
}
