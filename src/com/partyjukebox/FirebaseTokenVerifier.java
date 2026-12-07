package com.partyjukebox;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Verifies Firebase Authentication ID tokens via the Firebase Identity Toolkit REST API.
 */
public final class FirebaseTokenVerifier {
    public record VerifiedUser(String uid, String email, String displayName, long expiresAtMs) {}

    private final String firebaseWebApiKey;
    private final HttpClient httpClient;
    private final ConcurrentHashMap<String, VerifiedUser> tokenCache = new ConcurrentHashMap<>();

    public FirebaseTokenVerifier(String firebaseWebApiKey) {
        this.firebaseWebApiKey = firebaseWebApiKey;
        this.httpClient = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(8))
            .build();
    }

    @SuppressWarnings("unchecked")
    public VerifiedUser verifyIdToken(String bearerHeader) throws Exception {
        if (bearerHeader == null || !bearerHeader.startsWith("Bearer ")) {
            throw new SecurityException("Missing Authorization: Bearer <Firebase ID Token> header.");
        }
        String idToken = bearerHeader.substring("Bearer ".length()).trim();
        if (idToken.isEmpty()) {
            throw new SecurityException("Empty Firebase ID token.");
        }

        VerifiedUser cached = tokenCache.get(idToken);
        long now = System.currentTimeMillis();
        if (cached != null && cached.expiresAtMs() > now) {
            return cached;
        }

        String endpoint = "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + firebaseWebApiKey;
        String payload = JsonUtil.stringify(Map.of("idToken", idToken));
        HttpRequest request = HttpRequest.newBuilder()
            .uri(URI.create(endpoint))
            .timeout(Duration.ofSeconds(10))
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(payload))
            .build();

        HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() != 200) {
            throw new SecurityException("Invalid or expired Firebase Auth token (HTTP " + response.statusCode() + ").");
        }

        Map<String, Object> body = JsonUtil.parseObject(response.body());
        Object usersObj = body.get("users");
        if (!(usersObj instanceof List<?> users) || users.isEmpty()) {
            throw new SecurityException("Firebase Auth token did not resolve to a user.");
        }
        Map<String, Object> userMap = (Map<String, Object>) users.get(0);
        String uid = JsonUtil.getString(userMap, "localId");
        String email = JsonUtil.getString(userMap, "email");
        String displayName = JsonUtil.getString(userMap, "displayName");
        if (displayName == null || displayName.isBlank()) {
            displayName = email != null && email.contains("@") ? email.substring(0, email.indexOf('@')) : "DJ Friend";
        }
        if (uid == null || uid.isBlank()) {
            throw new SecurityException("Missing localId in Firebase Auth response.");
        }

        VerifiedUser verified = new VerifiedUser(uid, email, displayName, now + 5 * 60_000L);
        tokenCache.put(idToken, verified);
        return verified;
    }
}
