package com.partyjukebox;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * Self-contained Java verification suite for Party Jukebox core features and concurrency.
 */
public final class PartyJukeboxTest {
    public static void main(String[] args) throws Exception {
        testDuplicatePrevention();
        testPriorityQueueAndGenreVoting();
        testMoodPriorityAndAutoAdvance();
        testConcurrentSubmissionsAndUpvotes();
        System.out.println("ALL JAVA PARTY JUKEBOX TESTS PASSED!");
    }

    private static void assertTrue(boolean cond, String msg) {
        if (!cond) {
            throw new AssertionError("Assertion failed: " + msg);
        }
    }

    private static void testDuplicatePrevention() {
        MusicSession s = new MusicSession("TEST-1", "Test Room", MusicMood.PARTY_HYPE, "u1", "Host", 1L);
        s.addSong("Midnight City", "M83", "Synthwave", MusicMood.PARTY_HYPE, 200, "u1", "Host");
        s.addSong("Starboy", "The Weeknd", "Pop", MusicMood.PARTY_HYPE, 210, "u2", "Friend");

        boolean threw = false;
        try {
            s.addSong("  starboy!! ", "the   weeknd", "Pop", MusicMood.PARTY_HYPE, 210, "u3", "Guest");
        } catch (MusicSession.DuplicateSongException expected) {
            threw = true;
        }
        assertTrue(threw, "Duplicate song with whitespace/case differences must be rejected");
    }

    @SuppressWarnings("unchecked")
    private static void testPriorityQueueAndGenreVoting() {
        MusicSession s = new MusicSession("TEST-2", "Queue Room", MusicMood.PARTY_HYPE, "u1", "Host", 1L);
        s.addSong("First Playing", "Artist A", "Pop", MusicMood.PARTY_HYPE, 120, "u1", "Host");
        SongTrack trackB = s.addSong("Track B", "Artist B", "Rock", MusicMood.WORKOUT, 180, "u1", "Host");
        SongTrack trackC = s.addSong("Track C", "Artist C", "EDM", MusicMood.PARTY_HYPE, 150, "u2", "Friend");

        // Upvote Track B multiple times so it jumps ahead of Track C
        s.toggleSongUpvote(trackB.getId(), "u2");
        s.toggleSongUpvote(trackB.getId(), "u3");
        // Downvote Track C so its net votes drop below Track B
        s.voteSong(trackC.getId(), "u3", -1);
        s.voteGenre("Rock", "u4");
        s.voteGenre("Rock", "u5");

        var detail = s.toDetailMap("u2");
        var queue = (List<java.util.Map<String, Object>>) detail.get("queue");
        assertTrue(queue.size() == 2, "Expected 2 queued songs");
        assertTrue("Track B".equals(queue.get(0).get("title")), "Track B should rank #1 after upvotes + downvote on Track C");
        assertTrue(Integer.valueOf(1).equals(queue.get(1).get("downvotes")), "Track C should record 1 downvote");
        assertTrue(Integer.valueOf(450).equals(detail.get("totalDurationSec")), "Total playlist duration must be 120+180+150=450s");
    }

    private static void testMoodPriorityAndAutoAdvance() {
        MusicSession s = new MusicSession("TEST-3", "Mood Room", MusicMood.CHILL_STUDY, "u1", "Host", 1L);
        s.addSong("Short Intro", "DJ", "Ambient", MusicMood.CHILL_STUDY, 10, "u1", "Host");
        s.addSong("Lo-Fi Rain", "Chillhop", "Lo-Fi", MusicMood.LOFI_NIGHT, 120, "u1", "Host");
        s.setMood(MusicMood.LOFI_NIGHT);

        for (int i = 0; i < 10; i++) {
            s.tickPlaybackOneSecond();
        }
        var detail = s.toDetailMap("u1");
        @SuppressWarnings("unchecked")
        var now = (java.util.Map<String, Object>) detail.get("nowPlaying");
        assertTrue(now != null && "Lo-Fi Rain".equals(now.get("title")), "Player must auto-advance to highest priority queued track");
    }

    private static void testConcurrentSubmissionsAndUpvotes() throws Exception {
        MusicSession s = new MusicSession("TEST-4", "Concurrent Room", MusicMood.WORKOUT, "u0", "Host", 1L);
        int threads = 10;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch startGate = new CountDownLatch(1);
        List<Future<?>> futures = new ArrayList<>();

        for (int i = 0; i < threads; i++) {
            final int idx = i;
            futures.add(pool.submit(() -> {
                startGate.await();
                s.addSong("Track " + idx, "Artist " + idx, "Electronic", MusicMood.WORKOUT, 100 + idx, "u" + idx, "User" + idx);
                // Also try racing duplicate on shared song
                try {
                    s.addSong("Shared Anthem", "BuzzBeat", "EDM", MusicMood.WORKOUT, 180, "u" + idx, "User" + idx);
                } catch (MusicSession.DuplicateSongException ignored) {
                    // Expected for all threads except the first winner
                }
                return null;
            }));
        }
        startGate.countDown();
        for (Future<?> f : futures) {
            f.get();
        }
        pool.shutdown();

        var detail = s.toDetailMap("u0");
        @SuppressWarnings("unchecked")
        var queue = (List<java.util.Map<String, Object>>) detail.get("queue");
        // 10 unique tracks + 1 Shared Anthem = 11 total songs (1 playing + 10 queued)
        assertTrue(queue.size() == 10, "Expected 10 queued tracks after 11 unique songs added concurrently, got " + queue.size());
    }
}
