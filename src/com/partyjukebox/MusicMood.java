package com.partyjukebox;

import java.util.List;
import java.util.Locale;

/**
 * Supported listening moods for Party Jukebox sessions.
 */
public enum MusicMood {
    CHILL_STUDY(
        "Chill Study",
        "Focused acoustic, ambient & calm study beats",
        "70-95 BPM",
        "#38bdf8",
        List.of("Lo-Fi", "Acoustic", "Ambient", "Classical", "Jazz")
    ),
    WORKOUT(
        "Workout",
        "High-energy anthems & relentless cardio tempo",
        "125-150 BPM",
        "#f97316",
        List.of("Electronic", "Hip-Hop", "Rock", "Pop", "EDM")
    ),
    PARTY_HYPE(
        "Party Hype",
        "Crowd-pleasers, dancefloor bangers & party drops",
        "110-135 BPM",
        "#ec4899",
        List.of("Pop", "EDM", "Hip-Hop", "Electronic", "Synthwave")
    ),
    LOFI_NIGHT(
        "Lo-Fi Night",
        "Warm late-night vinyl crackle & mellow grooves",
        "65-85 BPM",
        "#a855f7",
        List.of("Lo-Fi", "Jazz", "Synthwave", "Indie", "Ambient")
    );

    private final String displayName;
    private final String tagline;
    private final String bpmRange;
    private final String accentColor;
    private final List<String> preferredGenres;

    MusicMood(
        String displayName,
        String tagline,
        String bpmRange,
        String accentColor,
        List<String> preferredGenres
    ) {
        this.displayName = displayName;
        this.tagline = tagline;
        this.bpmRange = bpmRange;
        this.accentColor = accentColor;
        this.preferredGenres = preferredGenres;
    }

    public String getDisplayName() {
        return displayName;
    }

    public String getTagline() {
        return tagline;
    }

    public String getBpmRange() {
        return bpmRange;
    }

    public String getAccentColor() {
        return accentColor;
    }

    public List<String> getPreferredGenres() {
        return preferredGenres;
    }

    public boolean matchesGenre(String genre) {
        if (genre == null) {
            return false;
        }
        String normalized = genre.trim().toLowerCase(Locale.ROOT);
        for (String preferred : preferredGenres) {
            if (preferred.toLowerCase(Locale.ROOT).equals(normalized)) {
                return true;
            }
        }
        return false;
    }

    public static MusicMood fromString(String value) {
        if (value == null || value.isBlank()) {
            return PARTY_HYPE;
        }
        String normalized = value.trim().toUpperCase(Locale.ROOT).replace('-', '_').replace(' ', '_');
        for (MusicMood mood : values()) {
            if (mood.name().equals(normalized)) {
                return mood;
            }
        }
        throw new IllegalArgumentException("Unsupported mood: " + value);
    }
}
