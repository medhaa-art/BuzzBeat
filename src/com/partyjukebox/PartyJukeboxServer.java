package com.partyjukebox;

import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Pure Java HTTP + SSE server powering Party Jukebox.
 * Handles concurrent music sessions, priority scheduling, duplicate prevention,
 * genre voting, playlist duration calculation, and Firebase ID token verification.
 */
public final class PartyJukeboxServer {
    private static final int DEFAULT_PORT = 8080;
    // Public Firebase Web API Key for project buzzbeat-db81e (used to verify ID tokens via accounts:lookup)
    private static final String DEFAULT_FIREBASE_API_KEY = "AIzaSyBXZ-PqADAFo9WYQctMiMI4glRn_Rg9rgc";

    private final Path webRoot;
    private final FirebaseTokenVerifier tokenVerifier;
    private final ConcurrentHashMap<String, MusicSession> sessions = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, CopyOnWriteArrayList<SseClient>> sseClientsBySession = new ConcurrentHashMap<>();
    private final ScheduledExecutorService playbackScheduler = Executors.newScheduledThreadPool(2, r -> {
        Thread t = new Thread(r, "jukebox-playback-worker");
        t.setDaemon(true);
        return t;
    });

    private record SseClient(HttpExchange exchange, OutputStream out, String viewerUid) {}

    public PartyJukeboxServer(Path webRoot, String firebaseApiKey) {
        this.webRoot = webRoot;
        this.tokenVerifier = new FirebaseTokenVerifier(firebaseApiKey);
        seedStarterSessions();
    }

    private void seedStarterSessions() {
        MusicSession mainRoom = createSessionInternal(
            "BUZZ-101",
            "Main Floor Jukebox",
            MusicMood.PARTY_HYPE,
            "system",
            "BuzzBeat DJ"
        );
        mainRoom.addSong("Midnight City", "M83", "Synthwave", MusicMood.PARTY_HYPE, 243, "seed-1", "Aria");
        mainRoom.addSong("Levitating", "Dua Lipa", "Pop", MusicMood.PARTY_HYPE, 203, "seed-2", "Leo");
        mainRoom.addSong("Blinding Lights", "The Weeknd", "Synthwave", MusicMood.WORKOUT, 200, "seed-3", "Maya");

        MusicSession studyRoom = createSessionInternal(
            "LOFI-202",
            "Late Night Study Lounge",
            MusicMood.LOFI_NIGHT,
            "system",
            "BuzzBeat DJ"
        );
        studyRoom.addSong("Snowfall", "Oneheart", "Lo-Fi", MusicMood.LOFI_NIGHT, 138, "seed-4", "Sam");
        studyRoom.addSong("Weightless", "Marconi Union", "Ambient", MusicMood.CHILL_STUDY, 195, "seed-5", "Nina");
    }

    private MusicSession createSessionInternal(
        String sessionId,
        String name,
        MusicMood mood,
        String hostUid,
        String hostName
    ) {
        String cleanId = sessionId.trim().toUpperCase(Locale.ROOT).replaceAll("[^A-Z0-9_-]", "");
        if (cleanId.length() < 3 || cleanId.length() > 32) {
            throw new IllegalArgumentException("Session code must be 3-32 alphanumeric characters.");
        }
        MusicSession session = new MusicSession(cleanId, name.trim(), mood, hostUid, hostName, System.currentTimeMillis());
        MusicSession existing = sessions.putIfAbsent(cleanId, session);
        if (existing != null) {
            throw new IllegalArgumentException("Session code '" + cleanId + "' already exists.");
        }
        session.addListener(this::broadcastSessionEvent);
        return session;
    }

    private void broadcastSessionEvent(MusicSession session, String eventType) {
        CopyOnWriteArrayList<SseClient> clients = sseClientsBySession.get(session.getSessionId());
        if (clients == null || clients.isEmpty()) {
            return;
        }
        List<SseClient> disconnected = new ArrayList<>();
        for (SseClient client : clients) {
            try {
                Map<String, Object> payload = session.toDetailMap(client.viewerUid());
                payload.put("eventType", eventType);
                String sseFrame = "event: session\ndata: " + JsonUtil.stringify(payload) + "\n\n";
                client.out().write(sseFrame.getBytes(StandardCharsets.UTF_8));
                client.out().flush();
            } catch (IOException e) {
                disconnected.add(client);
            }
        }
        if (!disconnected.isEmpty()) {
            clients.removeAll(disconnected);
        }
    }

    public void start(int port) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress(port), 0);
        server.setExecutor(Executors.newFixedThreadPool(16));
        server.createContext("/api/", this::handleApi);
        server.createContext("/", this::handleStatic);

        // Background multithreaded player ticker: advances every active session concurrently once per second.
        playbackScheduler.scheduleAtFixedRate(() -> {
            for (MusicSession session : sessions.values()) {
                try {
                    session.tickPlaybackOneSecond();
                } catch (Exception ignored) {
                    // Isolate per-session ticks.
                }
            }
        }, 1, 1, TimeUnit.SECONDS);

        server.start();
        System.out.println("BuzzBeat Java Server running at http://localhost:" + port);
    }

    private void handleStatic(HttpExchange exchange) throws IOException {
        if (!"GET".equalsIgnoreCase(exchange.getRequestMethod())) {
            sendJson(exchange, 405, Map.of("error", "Method not allowed"));
            return;
        }

        String rawPath = exchange.getRequestURI().getPath();
        String relPath = rawPath.equals("/") ? "index.html" : rawPath.replaceFirst("^/+", "");
        Path target = webRoot.resolve(relPath).normalize();
        if (!target.startsWith(webRoot) || !Files.exists(target) || Files.isDirectory(target)) {
            target = webRoot.resolve("index.html");
        }

        byte[] content = Files.readAllBytes(target);
        Headers headers = exchange.getResponseHeaders();
        headers.set("Content-Type", detectMimeType(target.getFileName().toString()));
        headers.set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(200, content.length);
        try (OutputStream out = exchange.getResponseBody()) {
            out.write(content);
        }
    }

    private void handleApi(HttpExchange exchange) throws IOException {
        Headers headers = exchange.getResponseHeaders();
        headers.set("Access-Control-Allow-Origin", "*");
        headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
        headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");

        String method = exchange.getRequestMethod().toUpperCase(Locale.ROOT);
        if ("OPTIONS".equals(method)) {
            exchange.sendResponseHeaders(204, -1);
            return;
        }

        String path = exchange.getRequestURI().getPath();
        try {
            if ("GET".equals(method) && "/api/health".equals(path)) {
                sendJson(exchange, 200, Map.of(
                    "status", "UP",
                    "engine", "Java " + System.getProperty("java.version"),
                    "sessions", sessions.size(),
                    "projectId", "buzzbeat-db81e"
                ));
                return;
            }

            if ("GET".equals(method) && "/api/events".equals(path)) {
                handleSseStream(exchange);
                return;
            }

            if ("GET".equals(method) && "/api/sessions".equals(path)) {
                List<Map<String, Object>> list = sessions.values().stream()
                    .sorted(Comparator.comparing(MusicSession::getSessionId))
                    .map(MusicSession::toSummaryMap)
                    .toList();
                sendJson(exchange, 200, Map.of("sessions", list));
                return;
            }

            if ("POST".equals(method) && "/api/sessions".equals(path)) {
                FirebaseTokenVerifier.VerifiedUser user = requireAuth(exchange);
                Map<String, Object> body = readJsonBody(exchange);
                String name = JsonUtil.getString(body, "name");
                if (name == null || name.isBlank()) {
                    throw new IllegalArgumentException("Session name is required.");
                }
                MusicMood mood = MusicMood.fromString(JsonUtil.getString(body, "mood"));
                String requestedCode = JsonUtil.getString(body, "sessionId");
                String code = (requestedCode == null || requestedCode.isBlank())
                    ? "ROOM-" + UUID.randomUUID().toString().substring(0, 4).toUpperCase(Locale.ROOT)
                    : requestedCode;
                MusicSession created = createSessionInternal(code, name, mood, user.uid(), user.displayName());
                sendJson(exchange, 201, created.toDetailMap(user.uid()));
                return;
            }

            // Session-scoped routes: /api/sessions/{sessionId}/...
            String prefix = "/api/sessions/";
            if (path.startsWith(prefix)) {
                String remainder = path.substring(prefix.length());
                String[] parts = remainder.split("/");
                if (parts.length >= 1 && !parts[0].isBlank()) {
                    String sessionId = parts[0].toUpperCase(Locale.ROOT);
                    MusicSession session = sessions.get(sessionId);
                    if (session == null) {
                        sendJson(exchange, 404, Map.of("error", "Session '" + sessionId + "' not found."));
                        return;
                    }

                    if ("GET".equals(method) && parts.length == 1) {
                        String viewerUid = optionalUid(exchange);
                        sendJson(exchange, 200, session.toDetailMap(viewerUid));
                        return;
                    }

                    if ("DELETE".equals(method) && parts.length == 1) {
                        FirebaseTokenVerifier.VerifiedUser user = requireAuth(exchange);
                        if (!"system".equals(session.getHostUid()) && !user.uid().equals(session.getHostUid())) {
                            sendJson(exchange, 403, Map.of("error", "Only the room host can delete this room."));
                            return;
                        }
                        sessions.remove(sessionId);
                        sseClientsBySession.remove(sessionId);
                        sendJson(exchange, 200, Map.of("deleted", sessionId));
                        return;
                    }

                    if ("POST".equals(method) && parts.length == 2) {
                        FirebaseTokenVerifier.VerifiedUser user = requireAuth(exchange);
                        Map<String, Object> body = readJsonBody(exchange);
                        switch (parts[1]) {
                            case "songs" -> {
                                String title = JsonUtil.getString(body, "title");
                                String artist = JsonUtil.getString(body, "artist");
                                String genre = JsonUtil.getString(body, "genre");
                                MusicMood mood = MusicMood.fromString(JsonUtil.getString(body, "mood"));
                                int durationSec = JsonUtil.getInt(body, "durationSec", 180);
                                SongTrack added = session.addSong(
                                    title,
                                    artist,
                                    genre,
                                    mood,
                                    durationSec,
                                    user.uid(),
                                    user.displayName()
                                );
                                Map<String, Object> resp = new LinkedHashMap<>();
                                resp.put("added", added.toMap(user.uid()));
                                resp.put("session", session.toDetailMap(user.uid()));
                                sendJson(exchange, 201, resp);
                                return;
                            }
                            case "upvote", "vote" -> {
                                String songId = JsonUtil.getString(body, "songId");
                                int direction = JsonUtil.getInt(body, "direction", 1);
                                int viewerVote = session.voteSong(songId, user.uid(), direction);
                                sendJson(exchange, 200, Map.of(
                                    "voted", viewerVote == 1,
                                    "viewerVote", viewerVote,
                                    "session", session.toDetailMap(user.uid())
                                ));
                                return;
                            }
                            case "genre-vote" -> {
                                String genre = JsonUtil.getString(body, "genre");
                                int totalGenreVotes = session.voteGenre(genre, user.uid());
                                sendJson(exchange, 200, Map.of(
                                    "genre", genre,
                                    "votes", totalGenreVotes,
                                    "session", session.toDetailMap(user.uid())
                                ));
                                return;
                            }
                            case "mood" -> {
                                MusicMood newMood = MusicMood.fromString(JsonUtil.getString(body, "mood"));
                                session.setMood(newMood);
                                sendJson(exchange, 200, session.toDetailMap(user.uid()));
                                return;
                            }
                            case "player" -> {
                                if (!"system".equals(session.getHostUid()) && !user.uid().equals(session.getHostUid())) {
                                    sendJson(exchange, 403, Map.of("error", "Only the room host can play, pause, or skip tracks."));
                                    return;
                                }
                                String action = JsonUtil.getString(body, "action");
                                if ("next".equalsIgnoreCase(action)) {
                                    session.skipToNext();
                                } else {
                                    session.togglePlayback();
                                }
                                sendJson(exchange, 200, session.toDetailMap(user.uid()));
                                return;
                            }
                            default -> {}
                        }
                    }
                }
            }

            sendJson(exchange, 404, Map.of("error", "API endpoint not found: " + path));
        } catch (SecurityException se) {
            sendJson(exchange, 401, Map.of("error", se.getMessage()));
        } catch (MusicSession.DuplicateSongException dse) {
            sendJson(exchange, 409, Map.of("error", dse.getMessage(), "duplicate", true));
        } catch (IllegalArgumentException | IllegalStateException bad) {
            sendJson(exchange, 400, Map.of("error", bad.getMessage()));
        } catch (Exception ex) {
            sendJson(exchange, 500, Map.of("error", "Internal server error: " + ex.getMessage()));
        }
    }

    private void handleSseStream(HttpExchange exchange) throws IOException {
        Map<String, String> query = parseQuery(exchange.getRequestURI().getRawQuery());
        String sessionId = query.getOrDefault("sessionId", "BUZZ-101").toUpperCase(Locale.ROOT);
        String viewerUid = query.getOrDefault("uid", "");
        MusicSession session = sessions.get(sessionId);
        if (session == null) {
            sendJson(exchange, 404, Map.of("error", "Session not found."));
            return;
        }

        Headers headers = exchange.getResponseHeaders();
        headers.set("Content-Type", "text/event-stream; charset=utf-8");
        headers.set("Cache-Control", "no-cache");
        headers.set("Connection", "keep-alive");
        exchange.sendResponseHeaders(200, 0);

        OutputStream out = exchange.getResponseBody();
        SseClient client = new SseClient(exchange, out, viewerUid);
        sseClientsBySession.computeIfAbsent(sessionId, k -> new CopyOnWriteArrayList<>()).add(client);

        // Send initial snapshot immediately.
        Map<String, Object> initial = session.toDetailMap(viewerUid);
        initial.put("eventType", "CONNECTED");
        String frame = "event: session\ndata: " + JsonUtil.stringify(initial) + "\n\n";
        out.write(frame.getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private FirebaseTokenVerifier.VerifiedUser requireAuth(HttpExchange exchange) throws Exception {
        String authHeader = exchange.getRequestHeaders().getFirst("Authorization");
        return tokenVerifier.verifyIdToken(authHeader);
    }

    private String optionalUid(HttpExchange exchange) {
        String authHeader = exchange.getRequestHeaders().getFirst("Authorization");
        if (authHeader == null || authHeader.isBlank()) {
            return null;
        }
        try {
            return tokenVerifier.verifyIdToken(authHeader).uid();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static Map<String, Object> readJsonBody(HttpExchange exchange) throws IOException {
        byte[] bytes = exchange.getRequestBody().readAllBytes();
        String text = new String(bytes, StandardCharsets.UTF_8);
        return JsonUtil.parseObject(text);
    }

    private static Map<String, String> parseQuery(String rawQuery) {
        Map<String, String> map = new LinkedHashMap<>();
        if (rawQuery == null || rawQuery.isBlank()) {
            return map;
        }
        for (String pair : rawQuery.split("&")) {
            int idx = pair.indexOf('=');
            if (idx > 0) {
                String k = URLDecoder.decode(pair.substring(0, idx), StandardCharsets.UTF_8);
                String v = URLDecoder.decode(pair.substring(idx + 1), StandardCharsets.UTF_8);
                map.put(k, v);
            }
        }
        return map;
    }

    private static void sendJson(HttpExchange exchange, int status, Object payload) throws IOException {
        byte[] bytes = JsonUtil.stringify(payload).getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(status, bytes.length);
        try (OutputStream out = exchange.getResponseBody()) {
            out.write(bytes);
        }
    }

    private static String detectMimeType(String filename) {
        String lower = filename.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html")) return "text/html; charset=utf-8";
        if (lower.endsWith(".css")) return "text/css; charset=utf-8";
        if (lower.endsWith(".js")) return "application/javascript; charset=utf-8";
        if (lower.endsWith(".json")) return "application/json; charset=utf-8";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        return "application/octet-stream";
    }

    public static void main(String[] args) throws IOException {
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", String.valueOf(DEFAULT_PORT)));
        String apiKey = System.getenv().getOrDefault("FIREBASE_WEB_API_KEY", DEFAULT_FIREBASE_API_KEY);
        Path webRoot = Path.of("web").toAbsolutePath().normalize();
        new PartyJukeboxServer(webRoot, apiKey).start(port);
    }
}
