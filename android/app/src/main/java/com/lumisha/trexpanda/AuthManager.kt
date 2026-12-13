package com.lumisha.trexpanda

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.browser.customtabs.CustomTabsIntent
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import android.util.Base64

/**
 * Google sign-in through Supabase GoTrue using the OAuth 2.0 PKCE flow.
 *
 * Flow:
 *   1. [startGoogleSignIn] generates a PKCE verifier/challenge, opens the
 *      provider's authorize URL in a Chrome Custom Tab.
 *   2. GoTrue redirects back to `trexpanda://auth?code=...`, caught by
 *      [AuthRedirectActivity], which calls [completeSignIn].
 *   3. [completeSignIn] exchanges the code for a session (access + refresh
 *      tokens) and stores it.
 *
 * Tokens are kept in SharedPreferences. For production, swap this for
 * EncryptedSharedPreferences (androidx.security-crypto) — kept as plain prefs
 * here to keep the dependency surface small; see README.
 */
class AuthManager(private val context: Context) {

    private val prefs = context.getSharedPreferences("trexpanda_auth", Context.MODE_PRIVATE)
    private val http = OkHttpClient()

    val isSignedIn: Boolean get() = accessToken != null && userId != null

    val accessToken: String? get() = prefs.getString(KEY_ACCESS, null)
    val refreshToken: String? get() = prefs.getString(KEY_REFRESH, null)
    val userId: String? get() = prefs.getString(KEY_USER_ID, null)
    val userEmail: String? get() = prefs.getString(KEY_EMAIL, null)
    private val expiresAt: Long get() = prefs.getLong(KEY_EXPIRES_AT, 0L)

    /** Build the authorize URL, stash the verifier, and launch a Custom Tab. */
    fun startGoogleSignIn() {
        val verifier = randomUrlSafe(64)
        prefs.edit().putString(KEY_VERIFIER, verifier).apply()
        val challenge = codeChallenge(verifier)

        val authorize = Uri.parse(SupabaseConfig.authUrl("authorize")).buildUpon()
            .appendQueryParameter("provider", "google")
            .appendQueryParameter("redirect_to", SupabaseConfig.REDIRECT_URI)
            .appendQueryParameter("code_challenge", challenge)
            .appendQueryParameter("code_challenge_method", "s256")
            .build()

        val tab = CustomTabsIntent.Builder().build()
        tab.intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            tab.launchUrl(context, authorize)
        } catch (_: android.content.ActivityNotFoundException) {
            // No browser that supports Custom Tabs: fall back to any browser.
            context.startActivity(Intent(Intent.ACTION_VIEW, authorize).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    /** Exchange the `?code=` from the redirect for a session. Returns true on success. */
    fun completeSignIn(redirect: Uri): Boolean {
        val code = redirect.getQueryParameter("code") ?: return false
        val verifier = prefs.getString(KEY_VERIFIER, null) ?: return false

        val body = JSONObject()
            .put("auth_code", code)
            .put("code_verifier", verifier)
            .toString()
            .toRequestBody(JSON)

        val req = Request.Builder()
            .url(SupabaseConfig.authUrl("token?grant_type=pkce"))
            .addHeader("apikey", SupabaseConfig.anonKey)
            .addHeader("Content-Type", "application/json")
            .post(body)
            .build()

        http.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return false
            val json = JSONObject(resp.body?.string() ?: return false)
            storeSession(json)
        }
        prefs.edit().remove(KEY_VERIFIER).apply()
        return true
    }

    /** A valid access token, refreshing first if it is near expiry. Null if signed out. */
    fun freshAccessToken(): String? = synchronized(REFRESH_LOCK) {
        // One lock for the whole process, not per instance: the sync thread, the
        // realtime client and a recreated activity each hold their own
        // AuthManager, and two of them refreshing at once spend the same
        // single-use refresh token, which can end in a 400 and a forced sign-out.
        when {
            !isSignedIn -> null
            System.currentTimeMillis() < expiresAt - 60_000 -> accessToken
            refresh() -> accessToken
            else -> null
        }
    }

    private fun refresh(): Boolean {
        val rt = refreshToken ?: return false
        val body = JSONObject().put("refresh_token", rt).toString().toRequestBody(JSON)
        val req = Request.Builder()
            .url(SupabaseConfig.authUrl("token?grant_type=refresh_token"))
            .addHeader("apikey", SupabaseConfig.anonKey)
            .addHeader("Content-Type", "application/json")
            .post(body)
            .build()
        return try {
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    // Revoked/expired refresh token: drop the dead session so the app
                    // shows "Not signed in" instead of failing every sync.
                    if (resp.code == 400 || resp.code == 401) signOut()
                    return false
                }
                storeSession(JSONObject(resp.body?.string() ?: return false))
                true
            }
        } catch (_: Exception) {
            false
        }
    }

    fun signOut() {
        prefs.edit().clear().apply()
    }

    // ---- email sign-in with 6-digit codes ----------------------------------
    // Sign-up and forgot password send a 6-digit code (15 minutes, once) that is
    // typed into the app. Never a link. Same templates as the desktop app.
    // These block on the network: call them off the main thread.

    sealed class EmailResult {
        object SignedIn : EmailResult()
        object NeedsCode : EmailResult()
        data class Error(val message: String) : EmailResult()
    }

    /** Create an account. Usually returns [EmailResult.NeedsCode]: the code is in their email. */
    fun signUpWithEmail(email: String, password: String): EmailResult {
        checkPassword(password)?.let { return EmailResult.Error(it) }
        val (code, json) = call("signup", JSONObject().put("email", email.trim()).put("password", password)
            .put("data", JSONObject().put("signup_platform", "android")))
        if (code !in 200..299) return EmailResult.Error(friendlyAuthError(code, json.optString("error_code"), json.optString("msg", json.optString("message"))))
        return if (json.has("access_token")) { storeSession(json); EmailResult.SignedIn } else EmailResult.NeedsCode
    }

    /** Sign in with email + password. If the email isn't confirmed yet, a new code is sent. */
    fun signInWithEmail(email: String, password: String): EmailResult {
        val (code, json) = call("token?grant_type=password", JSONObject().put("email", email.trim()).put("password", password))
        if (code in 200..299) { storeSession(json); return EmailResult.SignedIn }
        val errCode = json.optString("error_code")
        val msg = json.optString("msg", json.optString("error_description", json.optString("message")))
        if (errCode == "email_not_confirmed" || msg.contains("not confirmed", ignoreCase = true)) {
            resendSignupCode(email)
            return EmailResult.NeedsCode
        }
        return EmailResult.Error(friendlyAuthError(code, errCode, msg))
    }

    /** Finish sign-up with the code from the email. */
    fun verifySignupCode(email: String, code: String): EmailResult = verify("signup", email, code)

    fun resendSignupCode(email: String): String? {
        val (code, json) = call("resend", JSONObject().put("type", "signup").put("email", email.trim()))
        return if (code in 200..299) null else friendlyAuthError(code, json.optString("error_code"), json.optString("msg"))
    }

    /** Forgot password, step 1. Same answer whether or not the account exists. */
    fun requestPasswordReset(email: String) {
        try { call("recover", JSONObject().put("email", email.trim())) } catch (_: Exception) { }
    }

    /** Forgot password, step 2: check the code (signs in), then save the new password. */
    fun resetPasswordWithCode(email: String, code: String, newPassword: String): EmailResult {
        checkPassword(newPassword)?.let { return EmailResult.Error(it) }
        when (val r = verify("recovery", email, code)) {
            is EmailResult.SignedIn -> {}
            else -> return r
        }
        val token = accessToken ?: return EmailResult.Error("Couldn't sign in. Try again.")
        val (status, json) = call("user", JSONObject().put("password", newPassword), bearer = token, method = "PUT")
        if (status !in 200..299) return EmailResult.Error(friendlyAuthError(status, json.optString("error_code"), json.optString("msg")))
        return EmailResult.SignedIn
    }

    private fun verify(type: String, email: String, code: String): EmailResult {
        val token = code.filter { it.isDigit() }
        if (token.length != 6) return EmailResult.Error("Enter the 6-digit code from the email.")
        val (status, json) = call("verify", JSONObject().put("type", type).put("email", email.trim()).put("token", token))
        if (status !in 200..299 || !json.has("access_token")) {
            return EmailResult.Error(friendlyAuthError(status, json.optString("error_code"), json.optString("msg"), codeStep = true))
        }
        storeSession(json)
        return EmailResult.SignedIn
    }

    private fun call(path: String, body: JSONObject, bearer: String? = null, method: String = "POST"): Pair<Int, JSONObject> {
        val rb = body.toString().toRequestBody(JSON)
        val req = Request.Builder()
            .url(SupabaseConfig.authUrl(path))
            .addHeader("apikey", SupabaseConfig.anonKey)
            .addHeader("Content-Type", "application/json")
            .apply { if (bearer != null) addHeader("Authorization", "Bearer $bearer") }
            .method(method, rb)
            .build()
        http.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            val json = try { JSONObject(text.ifBlank { "{}" }) } catch (_: Exception) { JSONObject() }
            return resp.code to json
        }
    }

    private fun storeSession(json: JSONObject) {
        val access = json.optString("access_token", "")
        val refresh = json.optString("refresh_token", "")
        val expiresIn = json.optLong("expires_in", 3600L)
        val user = json.optJSONObject("user")
        prefs.edit()
            .putString(KEY_ACCESS, access)
            .putString(KEY_REFRESH, refresh)
            .putLong(KEY_EXPIRES_AT, System.currentTimeMillis() + expiresIn * 1000L)
            .apply {
                if (user != null) {
                    putString(KEY_USER_ID, user.optString("id", null))
                    putString(KEY_EMAIL, user.optString("email", null))
                }
            }
            .apply()
    }

    // ---- PKCE helpers --------------------------------------------------------

    private fun randomUrlSafe(bytes: Int): String {
        val b = ByteArray(bytes)
        SecureRandom().nextBytes(b)
        return Base64.encodeToString(b, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    }

    private fun codeChallenge(verifier: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII))
        return Base64.encodeToString(digest, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    }

    companion object {
        /** Null when the password is OK, otherwise what to fix. */
        fun checkPassword(p: String): String? = when {
            p.length < 8 -> "Use at least 8 characters for your password."
            p.length > 72 -> "Use at most 72 characters."
            else -> null
        }

        /** Server answers in plain words. Never shows provider names or raw errors. */
        fun friendlyAuthError(status: Int, errorCode: String, message: String, codeStep: Boolean = false): String {
            val m = message.lowercase()
            return when {
                codeStep && (status == 403 || "expired" in m || "invalid" in m || errorCode == "otp_expired") ->
                    "That code didn't work. It may have expired: codes work for 15 minutes, once. Send a new code and try again."
                errorCode == "invalid_credentials" || "invalid login" in m -> "That email and password don't match."
                errorCode == "user_already_exists" || "already registered" in m -> "There's already an account with this email. Sign in instead."
                errorCode == "weak_password" || "weak" in m -> "That password is too easy to guess. Try a longer one."
                status == 429 || "rate" in m || "seconds" in m -> "Please wait a minute before trying again."
                "valid email" in m || errorCode == "email_address_invalid" -> "Enter a valid email address."
                status == 0 || status >= 500 -> "Couldn't reach Trexpanda. Check your connection and try again."
                else -> "Something went wrong. Please try again."
            }
        }

        private val REFRESH_LOCK = Any()
        private val JSON = "application/json".toMediaType()
        private const val KEY_ACCESS = "access_token"
        private const val KEY_REFRESH = "refresh_token"
        private const val KEY_EXPIRES_AT = "expires_at"
        private const val KEY_USER_ID = "user_id"
        private const val KEY_EMAIL = "email"
        private const val KEY_VERIFIER = "pkce_verifier"
    }
}
