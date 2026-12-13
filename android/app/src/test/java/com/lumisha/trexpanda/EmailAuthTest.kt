package com.lumisha.trexpanda

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Email sign-in with 6-digit codes: plain-words messages and password rules. */
class EmailAuthTest {
    @Test fun passwordNeedsEightCharacters() {
        assertEquals("Use at least 8 characters for your password.", AuthManager.checkPassword("short"))
        assertNull(AuthManager.checkPassword("long enough"))
    }

    @Test fun expiredCodeReadsClearly() {
        val m = AuthManager.friendlyAuthError(403, "otp_expired", "Token has expired or is invalid", codeStep = true)
        assertTrue(m.contains("15 minutes, once"))
    }

    @Test fun wrongPasswordAndRateLimit() {
        assertEquals("That email and password don't match.", AuthManager.friendlyAuthError(400, "invalid_credentials", "Invalid login credentials"))
        assertEquals("Please wait a minute before trying again.", AuthManager.friendlyAuthError(429, "", "For security purposes, you can only request this after 37 seconds."))
    }

    @Test fun neverShowsRawServerText() {
        val m = AuthManager.friendlyAuthError(500, "unexpected_failure", "supabase gotrue panic")
        assertTrue(!m.contains("supabase", ignoreCase = true) && !m.contains("gotrue", ignoreCase = true))
    }
}
