package com.partyjukebox;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.PriorityQueue;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.ReentrantLock;

/**
 * Thread-safe collaborative music session managing a priority queue,
 * genre voting, duplicate prevention, and concurrent playback state.
 */
public final class MusicSession {
    public interface SessionListener {
        void onSessionUpdated(MusicSession session, String eventType);
    }

    private final String sessionId;
    private final String name;
    private final String hostUid;
    private final String hostName;
    private final long createdAtMs;

    private final ReentrantLock stateLock = new ReentrantLock();
    private final ConcurrentHashMap<String, SongTrack> songsById = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, AtomicInteger> genreVotes = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Set<String>> genreVotersByGenre = new ConcurrentHashMap<>();
    private final CopyOnWriteArrayList<SessionListener> listeners = new CopyOnWriteArrayList<>();

    private static final Comparator<SongTrack> PRIORITY_COMPARATOR =
        Comparator.comparingInt(SongTrack::getNetVotes).reversed()
            .thenComparing(Comparator.comparingInt(SongTrack::getUpvotes).reversed())
            .thenComparing(Comparator.comparingInt(SongTrack::getPriorityScore).reversed())
            .thenComparingLong(SongTrack::getCreatedAtMs);

    private final PriorityQueue<SongTrack> smartQueue = new PriorityQueue<>(PRIORITY_COMPARATOR);

    private volatile MusicMood currentMood;
    private volatile SongTrack nowPlaying;
    private volatile boolean playing;
    private volatile int elapsedSec;
    private volatile long lastUpdatedAtMs;

    public MusicSession(
        String sessionId,
        String name,
        MusicMood mood,
        String hostUid,
        String hostName,
        long createdAtMs
    ) {
        this.sessionId = sessionId;
        this.name = name;
        this.currentMood = mood;
        this.hostUid = hostUid;
        this.hostName = hostName;
        this.createdAtMs = createdAtMs;
        this.lastUpdatedAtMs = createdAtMs;
    }

    public void addListener(SessionListener listener) {
        listeners.addIfAbsent(listener);
    }

    public void removeListener(SessionListener listener) {
        listeners.remove(listener);
    }

    private void notifyListeners(String eventType) {
        lastUpdatedAtMs = System.currentTimeMillis();
        for (SessionListener listener : listeners) {
            try {
                listener.onSessionUpdated(this, eventType);
            } catch (Exception ignored) {
                // Keep broadcasting to remaining subscribers.
            }
        }
    }

    /**
     * Adds a song atomically while preventing duplicate title+artist entries in the session.
     */
    public SongTrack addSong(
        String title,
        String artist,
        String genre,
        MusicMood mood,
        int durationSec,
        String addedByUid,
        String addedByName
    ) {
        String cleanTitle = requireText(title, "Song title", 120);
        String cleanArtist = requireText(artist, "Artist name", 120);
        String cleanGenre = requireText(genre, "Genre", 40);
        if (durationSec < 10 || durationSec > 3600) {
            throw new IllegalArgumentException("Duration must be between 10 and 3600 seconds.");
        }

        String songId = SongTrack.normalizedKey(cleanTitle, cleanArtist);
        if (songId.equals("__") || songId.startsWith("__") || songId.endsWith("__")) {
            throw new IllegalArgumentException("Song title and artist must include alphanumeric characters.");
        }

        SongTrack track = new SongTrack(
            songId,
            cleanTitle,
            cleanArtist,
            cleanGenre,
            mood,
            durationSec,
            addedByUid,
            addedByName == null || addedByName.isBlank() ? "Party Guest" : addedByName.trim(),
            System.currentTimeMillis()
        );

        stateLock.lock();
        try {
            SongTrack existing = songsById.get(songId);
            if (existing != null && existing.getStatus() != SongTrack.Status.PLAYED) {
                throw new DuplicateSongException(
                    "Duplicate prevented: '" + existing.getTitle() + "' by " + existing.getArtist() + " is already in this session."
                );
            }

            // Allow re-queueing an old played song with refreshed vote state, or store new entry.
            songsById.put(songId, track);
            incrementGenreVoteInternal(cleanGenre, addedByUid);
            recalculateAllPrioritiesLocked();

            if (nowPlaying == null) {
                track.setStatus(SongTrack.Status.PLAYING);
                nowPlaying = track;
                elapsedSec = 0;
                playing = true;
            } else {
                smartQueue.offer(track);
            }
        } finally {
            stateLock.unlock();
        }

        notifyListeners("SONG_ADDED");
        return track;
    }

    public boolean toggleSongUpvote(String songId, String uid) {
        return voteSong(songId, uid, 1) == 1;
    }

    public int voteSong(String songId, String uid, int direction) {
        int result;
        stateLock.lock();
        try {
            SongTrack track = songsById.get(songId);
            if (track == null) {
                throw new IllegalArgumentException("Song not found in session.");
            }
            if (track.getStatus() == SongTrack.Status.PLAYED) {
                throw new IllegalStateException("Cannot vote on a song that already finished playing.");
            }
            result = track.castVote(uid, direction);
            recalculateAllPrioritiesLocked();
            rebuildQueueLocked();
        } finally {
            stateLock.unlock();
        }
        notifyListeners("SONG_VOTED");
        return result;
    }

    public int voteGenre(String genre, String uid) {
        String cleanGenre = requireText(genre, "Genre", 40);
        int updated;
        stateLock.lock();
        try {
            updated = incrementGenreVoteInternal(cleanGenre, uid);
            recalculateAllPrioritiesLocked();
            rebuildQueueLocked();
        } finally {
            stateLock.unlock();
        }
        notifyListeners("GENRE_VOTED");
        return updated;
    }

    public void setMood(MusicMood newMood) {
        stateLock.lock();
        try {
            this.currentMood = newMood;
            recalculateAllPrioritiesLocked();
            rebuildQueueLocked();
        } finally {
            stateLock.unlock();
        }
        notifyListeners("MOOD_CHANGED");
    }

    public void togglePlayback() {
        stateLock.lock();
        try {
            if (nowPlaying == null && !smartQueue.isEmpty()) {
                advanceToNextSongLocked();
            } else if (nowPlaying != null) {
                playing = !playing;
            }
        } finally {
            stateLock.unlock();
        }
        notifyListeners("PLAYER_TOGGLED");
    }

    public SongTrack skipToNext() {
        SongTrack next;
        stateLock.lock();
        try {
            next = advanceToNextSongLocked();
        } finally {
            stateLock.unlock();
        }
        notifyListeners("TRACK_CHANGED");
        return next;
    }

    /**
     * Called once per second by the background playback scheduler thread.
     */
    public void tickPlaybackOneSecond() {
        boolean changed = false;
        String event = "TICK";
        stateLock.lock();
        try {
            if (playing && nowPlaying != null) {
                elapsedSec++;
                changed = true;
                if (elapsedSec >= nowPlaying.getDurationSec()) {
                    advanceToNextSongLocked();
                    event = "TRACK_ADVANCED";
                }
            }
        } finally {
            stateLock.unlock();
        }
        if (changed) {
            notifyListeners(event);
        }
    }

    private SongTrack advanceToNextSongLocked() {
        if (nowPlaying != null) {
            nowPlaying.setStatus(SongTrack.Status.PLAYED);
        }
        rebuildQueueLocked();
        SongTrack next = smartQueue.poll();
        if (next != null) {
            next.setStatus(SongTrack.Status.PLAYING);
            nowPlaying = next;
            elapsedSec = 0;
            playing = true;
        } else {
            nowPlaying = null;
            elapsedSec = 0;
            playing = false;
        }
        return nowPlaying;
    }

    private int incrementGenreVoteInternal(String genre, String uid) {
        String canonical = normalizeGenreLabel(genre);
        AtomicInteger count = genreVotes.computeIfAbsent(canonical, k -> new AtomicInteger(0));
        if (uid != null && !uid.isBlank()) {
            Set<String> voters = genreVotersByGenre.computeIfAbsent(canonical, k -> ConcurrentHashMap.newKeySet());
            voters.add(uid);
        }
        return count.incrementAndGet();
    }

    private String normalizeGenreLabel(String genre) {
        String trimmed = genre.trim();
        for (String existing : genreVotes.keySet()) {
            if (existing.equalsIgnoreCase(trimmed)) {
                return existing;
            }
        }
        return trimmed;
    }

    private void recalculateAllPrioritiesLocked() {
        for (SongTrack track : songsById.values()) {
            int gVotes = getGenreVotesCount(track.getGenre());
            track.recalculatePriority(currentMood, gVotes);
        }
    }

    private void rebuildQueueLocked() {
        smartQueue.clear();
        for (SongTrack track : songsById.values()) {
            if (track.getStatus() == SongTrack.Status.QUEUED) {
                smartQueue.offer(track);
            }
        }
    }

    private int getGenreVotesCount(String genre) {
        for (Map.Entry<String, AtomicInteger> entry : genreVotes.entrySet()) {
            if (entry.getKey().equalsIgnoreCase(genre)) {
                return entry.getValue().get();
            }
        }
        return 0;
    }

    public int getTotalPlaylistDurationSec() {
        stateLock.lock();
        try {
            int total = 0;
            if (nowPlaying != null) {
                total += Math.max(0, nowPlaying.getDurationSec() - elapsedSec);
            }
            for (SongTrack track : songsById.values()) {
                if (track.getStatus() == SongTrack.Status.QUEUED) {
                    total += track.getDurationSec();
                }
            }
            return total;
        } finally {
            stateLock.unlock();
        }
    }

    public int getFullSessionDurationSec() {
        stateLock.lock();
        try {
            int total = 0;
            for (SongTrack track : songsById.values()) {
                if (track.getStatus() != SongTrack.Status.PLAYED) {
                    total += track.getDurationSec();
                }
            }
            return total;
        } finally {
            stateLock.unlock();
        }
    }

    public static String formatDuration(int totalSeconds) {
        int safe = Math.max(0, totalSeconds);
        int hours = safe / 3600;
        int minutes = (safe % 3600) / 60;
        int seconds = safe % 60;
        if (hours > 0) {
            return String.format(Locale.ROOT, "%d:%02d:%02d", hours, minutes, seconds);
        }
        return String.format(Locale.ROOT, "%02d:%02d", minutes, seconds);
    }

    private static String requireText(String value, String label, int maxLen) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(label + " is required.");
        }
        String trimmed = value.trim();
        if (trimmed.length() > maxLen) {
            throw new IllegalArgumentException(label + " must be at most " + maxLen + " characters.");
        }
        return trimmed;
    }

    public String getSessionId() {
        return sessionId;
    }

    public String getName() {
        return name;
    }

    public String getHostUid() {
        return hostUid;
    }

    public MusicMood getCurrentMood() {
        return currentMood;
    }

    public Map<String, Object> toSummaryMap() {
        stateLock.lock();
        try {
            Map<String, Object> map = new LinkedHashMap<>();
            map.put("sessionId", sessionId);
            map.put("name", name);
            map.put("mood", currentMood.name());
            map.put("moodDisplayName", currentMood.getDisplayName());
            map.put("hostUid", hostUid);
            map.put("hostName", hostName);
            map.put("playing", playing);
            map.put("queuedCount", smartQueue.size());
            map.put("totalDurationSec", getFullSessionDurationSec());
            map.put("remainingDurationSec", getTotalPlaylistDurationSec());
            map.put("formattedTotalDuration", formatDuration(getFullSessionDurationSec()));
            map.put("nowPlayingTitle", nowPlaying != null ? nowPlaying.getTitle() : null);
            map.put("nowPlayingArtist", nowPlaying != null ? nowPlaying.getArtist() : null);
            map.put("createdAtMs", createdAtMs);
            map.put("lastUpdatedAtMs", lastUpdatedAtMs);
            return map;
        } finally {
            stateLock.unlock();
        }
    }

    public Map<String, Object> toDetailMap(String viewerUid) {
        stateLock.lock();
        try {
            List<SongTrack> orderedQueue = new ArrayList<>(smartQueue);
            orderedQueue.sort(PRIORITY_COMPARATOR);

            List<Map<String, Object>> queueList = new ArrayList<>(orderedQueue.size());
            for (SongTrack track : orderedQueue) {
                queueList.add(track.toMap(viewerUid));
            }

            List<SongTrack> playedTracks = new ArrayList<>();
            for (SongTrack track : songsById.values()) {
                if (track.getStatus() == SongTrack.Status.PLAYED) {
                    playedTracks.add(track);
                }
            }
            playedTracks.sort(Comparator.comparingLong(SongTrack::getCreatedAtMs).reversed());

            List<Map<String, Object>> historyList = new ArrayList<>(playedTracks.size());
            for (SongTrack track : playedTracks) {
                historyList.add(track.toMap(viewerUid));
            }

            List<Map<String, Object>> genreLeaderboard = new ArrayList<>();
            genreVotes.entrySet().stream()
                .sorted((a, b) -> Integer.compare(b.getValue().get(), a.getValue().get()))
                .forEach(entry -> {
                    Map<String, Object> item = new LinkedHashMap<>();
                    item.put("genre", entry.getKey());
                    item.put("votes", entry.getValue().get());
                    item.put("moodMatch", currentMood.matchesGenre(entry.getKey()));
                    genreLeaderboard.add(item);
                });

            Map<String, Object> map = new LinkedHashMap<>();
            map.put("sessionId", sessionId);
            map.put("name", name);
            map.put("mood", currentMood.name());
            map.put("moodDisplayName", currentMood.getDisplayName());
            map.put("moodTagline", currentMood.getTagline());
            map.put("moodBpm", currentMood.getBpmRange());
            map.put("moodAccent", currentMood.getAccentColor());
            map.put("hostUid", hostUid);
            map.put("hostName", hostName);
            map.put("playing", playing);
            map.put("elapsedSec", elapsedSec);
            map.put("nowPlaying", nowPlaying != null ? nowPlaying.toMap(viewerUid) : null);
            map.put("queue", queueList);
            map.put("history", historyList);
            map.put("genreVotes", genreLeaderboard);
            map.put("totalDurationSec", getFullSessionDurationSec());
            map.put("remainingDurationSec", getTotalPlaylistDurationSec());
            map.put("formattedTotalDuration", formatDuration(getFullSessionDurationSec()));
            map.put("formattedRemainingDuration", formatDuration(getTotalPlaylistDurationSec()));
            map.put("activePlayerThread", "java-player-" + sessionId);
            map.put("lastUpdatedAtMs", lastUpdatedAtMs);
            return map;
        } finally {
            stateLock.unlock();
        }
    }

    public static final class DuplicateSongException extends RuntimeException {
        public DuplicateSongException(String message) {
            super(message);
        }
    }
}
