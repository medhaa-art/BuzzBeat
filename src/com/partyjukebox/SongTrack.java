package com.partyjukebox;

import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Thread-safe song entry in a shared Party Jukebox playlist.
 */
public final class SongTrack {
    public enum Status {
        QUEUED,
        PLAYING,
        PLAYED
    }

    private final String id;
    private final String title;
    private final String artist;
    private final String genre;
    private final MusicMood mood;
    private final int durationSec;
    private final String addedByUid;
    private final String addedByName;
    private final long createdAtMs;
    private final AtomicInteger upvotes = new AtomicInteger(1);
    private final AtomicInteger downvotes = new AtomicInteger(0);
    private final AtomicInteger priorityScore = new AtomicInteger(1000);
    private final AtomicReference<Status> status = new AtomicReference<>(Status.QUEUED);
    private final ConcurrentHashMap<String, Integer> userVotes = new ConcurrentHashMap<>();

    public SongTrack(
        String id,
        String title,
        String artist,
        String genre,
        MusicMood mood,
        int durationSec,
        String addedByUid,
        String addedByName,
        long createdAtMs
    ) {
        this.id = id;
        this.title = title;
        this.artist = artist;
        this.genre = genre;
        this.mood = mood;
        this.durationSec = durationSec;
        this.addedByUid = addedByUid;
        this.addedByName = addedByName;
        this.createdAtMs = createdAtMs;
        if (addedByUid != null && !addedByUid.isBlank()) {
            this.userVotes.put(addedByUid, 1);
        }
    }

    /**
     * Generates a canonical duplicate-detection key from song title and artist.
     */
    public static String normalizedKey(String title, String artist) {
        String cleanTitle = slugify(title);
        String cleanArtist = slugify(artist);
        return cleanTitle + "__" + cleanArtist;
    }

    private static String slugify(String input) {
        if (input == null) {
            return "";
        }
        return input.trim()
            .toLowerCase(Locale.ROOT)
            .replaceAll("[^a-z0-9]+", "-")
            .replaceAll("^-+|-+$", "");
    }

    /**
     * Casts or toggles an upvote (1) or downvote (-1) for a user.
     * Returns the resulting vote direction for the user: 1, -1, or 0 (cleared).
     */
    public int castVote(String uid, int direction) {
        if (uid == null || uid.isBlank()) {
            throw new IllegalArgumentException("Authenticated uid is required to vote.");
        }
        int normalizedDir = direction < 0 ? -1 : 1;
        Integer prev = userVotes.get(uid);
        int result;
        if (prev != null && prev == normalizedDir) {
            userVotes.remove(uid);
            result = 0;
        } else {
            userVotes.put(uid, normalizedDir);
            result = normalizedDir;
        }
        recountVotes();
        return result;
    }

    public boolean toggleVote(String uid) {
        return castVote(uid, 1) == 1;
    }

    private void recountVotes() {
        int up = 0;
        int down = 0;
        for (int v : userVotes.values()) {
            if (v > 0) up++;
            else if (v < 0) down++;
        }
        upvotes.set(up);
        downvotes.set(down);
    }

    public int getViewerVote(String uid) {
        if (uid == null) return 0;
        return userVotes.getOrDefault(uid, 0);
    }

    public boolean hasVoted(String uid) {
        return getViewerVote(uid) == 1;
    }

    public int getNetVotes() {
        return upvotes.get() - downvotes.get();
    }

    public int recalculatePriority(MusicMood sessionMood, int genreVoteCount) {
        int net = getNetVotes();
        int genreWeight = genreVoteCount * 5;
        int moodBonus = (mood == sessionMood ? 40 : 0) + (sessionMood.matchesGenre(genre) ? 20 : 0);
        int score = Math.max(0, net * 1000 + upvotes.get() * 10 + genreWeight + moodBonus);
        priorityScore.set(score);
        return score;
    }

    public String getId() {
        return id;
    }

    public String getTitle() {
        return title;
    }

    public String getArtist() {
        return artist;
    }

    public String getGenre() {
        return genre;
    }

    public MusicMood getMood() {
        return mood;
    }

    public int getDurationSec() {
        return durationSec;
    }

    public String getAddedByUid() {
        return addedByUid;
    }

    public String getAddedByName() {
        return addedByName;
    }

    public long getCreatedAtMs() {
        return createdAtMs;
    }

    public int getUpvotes() {
        return upvotes.get();
    }

    public int getDownvotes() {
        return downvotes.get();
    }

    public int getPriorityScore() {
        return priorityScore.get();
    }

    public Status getStatus() {
        return status.get();
    }

    public void setStatus(Status newStatus) {
        status.set(newStatus);
    }

    public Set<String> getVoterUids() {
        return Set.copyOf(userVotes.keySet());
    }

    public Map<String, Object> toMap(String viewerUid) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("id", id);
        map.put("title", title);
        map.put("artist", artist);
        map.put("genre", genre);
        map.put("mood", mood.name());
        map.put("durationSec", durationSec);
        map.put("upvotes", upvotes.get());
        map.put("downvotes", downvotes.get());
        map.put("netVotes", getNetVotes());
        map.put("priorityScore", priorityScore.get());
        map.put("status", status.get().name());
        map.put("addedByUid", addedByUid);
        map.put("addedByName", addedByName);
        map.put("createdAtMs", createdAtMs);
        map.put("viewerVote", getViewerVote(viewerUid));
        map.put("viewerHasVoted", hasVoted(viewerUid));
        map.put("voterCount", userVotes.size());
        return map;
    }
}
