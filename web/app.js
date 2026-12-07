import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js";
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signInWithPopup,
  GoogleAuthProvider,
  signOut,
  updateProfile,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  collection,
  query,
  where,
  runTransaction,
  writeBatch,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";
import { firebaseConfig } from "/firebase-config.js";
import {
  RoomAudioEngine,
  extractYouTubeId,
  getSpotifyState,
  startSpotifyConnect,
  handleSpotifyOAuthCallbackIfPresent,
  disconnectSpotify,
  getAppleMusicState,
  connectAppleMusic,
  disconnectAppleMusic,
  searchCatalogTracks
} from "/music-providers.js?v=10";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const googleProvider = new GoogleAuthProvider();
const roomAudioEngine = new RoomAudioEngine();

const GENRE_PRESETS = ["Pop", "Synthwave", "Lo-Fi", "Electronic", "EDM", "Hip-Hop", "Rock", "Indie", "Jazz", "Ambient"];

const MOOD_META = {
  CHILL_STUDY: {
    displayName: "Chill Study",
    tagline: "Focused acoustic, ambient & calm study beats",
    bpmRange: "70-95 BPM",
    accentColor: "#38bdf8",
    preferredGenres: ["Lo-Fi", "Acoustic", "Ambient", "Classical", "Jazz"]
  },
  WORKOUT: {
    displayName: "Workout",
    tagline: "High-energy anthems & relentless cardio tempo",
    bpmRange: "125-150 BPM",
    accentColor: "#f97316",
    preferredGenres: ["Electronic", "Hip-Hop", "Rock", "Pop", "EDM"]
  },
  PARTY_HYPE: {
    displayName: "Party Hype",
    tagline: "Crowd-pleasers, dancefloor bangers & party drops",
    bpmRange: "110-135 BPM",
    accentColor: "#ec4899",
    preferredGenres: ["Pop", "EDM", "Hip-Hop", "Electronic", "Synthwave"]
  },
  LOFI_NIGHT: {
    displayName: "Lo-Fi Night",
    tagline: "Warm late-night vinyl crackle & mellow grooves",
    bpmRange: "65-85 BPM",
    accentColor: "#a855f7",
    preferredGenres: ["Lo-Fi", "Jazz", "Synthwave", "Indie", "Ambient"]
  }
};

let backendMode = "detecting"; // "java" | "firebase"
let currentUser = null;
let idToken = null;
let authMode = "signin";
let activeSessionId = "BUZZ-101";
let currentSessionData = null;

// Java SSE handle
let eventSource = null;

// Firestore listeners & cloud state
let sessionsMap = new Map();
let cloudSessionDoc = null;
let cloudSongs = [];
let cloudVotesMap = new Map();
let cloudGenreVotes = new Map();
let cloudFavoritesMap = new Map();
let cloudJoinedRoomsSet = new Set();
let cloudMembers = [];
let cloudFriendships = [];
let friendProfilesMap = new Map();
let lastCatalogResults = [];
let queueFavoritesOnly = false;
let favoritesSearchQuery = "";
let revealedHostCode = "";
let hostCodeVisible = false;
let currentPresenceRoomId = "";
let lastPresenceRefreshMs = 0;

let unsubSessionsList = null;
let unsubSessionDoc = null;
let unsubSongs = null;
let unsubVotes = null;
let unsubGenreVotes = null;
let unsubMembers = null;
let unsubFriendships = null;
let unsubFavorites = null;
let unsubJoinedRooms = null;
let friendProfileUnsubs = new Map();

let cloudTickTimer = null;
let presenceHeartbeatTimer = null;
let advancingTrack = false;
let seedingChecked = false;
let syncUserPromise = null;

const el = (id) => document.getElementById(id);

function showToast(message) {
  const toast = el("toast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => toast.classList.add("hidden"), 3600);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatSec(sec) {
  const safe = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function parseDurationInput(raw) {
  const text = String(raw || "").trim();
  if (/^\d+$/.test(text)) {
    const val = parseInt(text, 10);
    if (val < 10 || val > 3600) {
      throw new Error("Duration must be between 10 and 3600 seconds.");
    }
    return val;
  }
  const parts = text.split(":");
  if (parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
    const val = parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
    if (val < 10 || val > 3600) {
      throw new Error("Duration must be between 10 and 3600 seconds.");
    }
    return val;
  }
  throw new Error("Enter duration as MM:SS (e.g. 03:20) or seconds (e.g. 200).");
}

function slugify(input) {
  return String(input || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizedSongKey(title, artist) {
  return `${slugify(title)}__${slugify(artist)}`;
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function generateOpaqueRoomId() {
  const arr = new Uint8Array(4);
  crypto.getRandomValues(arr);
  const hex = [...arr].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `RM-${hex}`;
}

function generatePrivateJoinCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const arr = new Uint8Array(6);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => alphabet[b % alphabet.length]).join("");
}

function activeMusicProviderKey() {
  if (getSpotifyState().connected) return "SPOTIFY";
  if (getAppleMusicState().connected) return "APPLE_MUSIC";
  return "BUZZBEAT_CATALOG";
}

function providerLabel(key) {
  switch (key) {
    case "SPOTIFY": return "Spotify";
    case "APPLE_MUSIC": return "Apple Music";
    case "BUZZBEAT_CATALOG": return "Catalog Audio";
    default: return "None";
  }
}

function renderMusicProvidersUi() {
  const sp = getSpotifyState();
  const ap = getAppleMusicState();

  el("spotifyClientIdInput").value = sp.clientId;
  if (sp.connected) {
    el("spotifyStatusTag").textContent = sp.user?.displayName ? `Connected (${sp.user.displayName})` : "Connected";
    el("disconnectSpotifyBtn").classList.remove("hidden");
  } else {
    el("spotifyStatusTag").textContent = "Not Connected";
    el("disconnectSpotifyBtn").classList.add("hidden");
  }

  el("appleDevTokenInput").value = ap.devToken;
  if (ap.connected) {
    el("appleStatusTag").textContent = "Connected";
    el("disconnectAppleBtn").classList.remove("hidden");
  } else {
    el("appleStatusTag").textContent = "Not Connected";
    el("disconnectAppleBtn").classList.add("hidden");
  }

  const active = activeMusicProviderKey();
  el("openMusicModalBtn").textContent = `🎵 Music Account: ${providerLabel(active)}`;
  el("spotifyRedirectDisplay").textContent = `${window.location.origin}/`;

  if (sp.connected) {
    roomAudioEngine.ensureSpotifyPlayerReady((msg) => showToast(msg));
  }
}

function computePriority(song, sessionMood, genreVotesMap) {
  const meta = MOOD_META[sessionMood] || MOOD_META.PARTY_HYPE;
  const gVotes = genreVotesMap.get(String(song.genre || "").toLowerCase()) || 0;
  const upvotes = Number(song.upvotes) || 0;
  const downvotes = Number(song.downvotes) || 0;
  const netVotes = upvotes - downvotes;
  const moodBonus = (song.mood === sessionMood ? 40 : 0) +
    (meta.preferredGenres.some((g) => g.toLowerCase() === String(song.genre || "").toLowerCase()) ? 20 : 0);
  return Math.max(0, netVotes * 1000 + upvotes * 10 + gVotes * 5 + moodBonus);
}

async function detectBackendMode() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const resp = await fetch("/api/health", { cache: "no-store", signal: controller.signal });
    clearTimeout(timer);
    const contentType = resp.headers.get("content-type") || "";
    if (resp.ok && contentType.includes("application/json")) {
      const data = await resp.json();
      if (data && data.status === "UP") {
        backendMode = "java";
        el("javaStatusPill").textContent = "☕ Java Engine: Online";
        el("javaStatusPill").className = "pill pill-live";
        return "java";
      }
    }
  } catch (_) {
    clearTimeout(timer);
  }
  backendMode = "firebase";
  el("javaStatusPill").textContent = "☁️ Hosting: BuzzBeat Firebase";
  el("javaStatusPill").className = "pill pill-live";
  return "firebase";
}

// --- Local Java HTTP API helper ---
async function apiFetch(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  if (currentUser) {
    idToken = await currentUser.getIdToken();
    headers["Authorization"] = `Bearer ${idToken}`;
  }
  const resp = await fetch(path, { ...options, headers });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.error || `Request failed (${resp.status})`);
    err.status = resp.status;
    throw err;
  }
  return data;
}

// --- Firestore User Sync ---
async function syncUserToFirestore(user) {
  if (syncUserPromise) {
    await syncUserPromise;
  }
  const run = async () => {
    const pill = el("firestoreStatusPill");
    try {
      const displayName = user.displayName || (user.email ? user.email.split("@")[0] : "Party Friend");
      const activeSess = sessionsMap.get(activeSessionId);
      await setDoc(doc(db, "users_public", user.uid), {
        uid: user.uid,
        displayName,
        photoURL: user.photoURL || "",
        activeSessionId: activeSessionId || "",
        activeSessionName: activeSess?.name || currentSessionData?.name || "",
        musicProvider: activeMusicProviderKey(),
        updatedAt: serverTimestamp()
      }, { merge: true });

      const privateRef = doc(db, "users_private", user.uid);
      await runTransaction(db, async (tx) => {
        const existingPrivate = await tx.get(privateRef);
        if (!existingPrivate.exists()) {
          tx.set(privateRef, {
            uid: user.uid,
            email: user.email || "",
            createdAt: serverTimestamp()
          });
        } else if ((existingPrivate.data()?.email || "") !== (user.email || "")) {
          tx.update(privateRef, { email: user.email || "" });
        }
      });

      pill.textContent = "🔥 Firestore: Connected";
      pill.className = "pill pill-live";
    } catch (err) {
      pill.textContent = `🔥 Firestore: ${err.code || "Pending DB/Rules"}`;
      pill.className = "pill pill-warn";
      console.error("Firestore user sync error:", err.code, err.message);
    }
  };
  syncUserPromise = run();
  try {
    await syncUserPromise;
  } finally {
    syncUserPromise = null;
  }
}

// --- Room Presence & Member Sync ---
async function removeRoomPresence(sessionId, uid = currentUser?.uid) {
  if (!uid || !sessionId || sessionId === "NONE") return;
  try {
    await deleteDoc(doc(db, "sessions", sessionId, "members", uid));
  } catch (_) {}
}

async function upsertRoomPresence(sessionId) {
  if (!currentUser || !sessionId) return;
  try {
    const sessionSnap = await getDoc(doc(db, "sessions", sessionId));
    if (!sessionSnap.exists()) return;
    const sData = sessionSnap.data();
    const role = sData.hostUid === currentUser.uid ? "HOST" : "LISTENER";
    const memberRef = doc(db, "sessions", sessionId, "members", currentUser.uid);
    const displayName = currentUser.displayName || (currentUser.email ? currentUser.email.split("@")[0] : "Party Guest");
    const payload = {
      uid: currentUser.uid,
      displayName,
      photoURL: currentUser.photoURL || "",
      role,
      musicProvider: activeMusicProviderKey(),
      lastSeenAt: serverTimestamp()
    };

    await runTransaction(db, async (tx) => {
      const snap = await tx.get(memberRef);
      if (!snap.exists()) {
        tx.set(memberRef, { ...payload, joinedAt: serverTimestamp() });
      } else {
        tx.update(memberRef, payload);
      }
    });
    currentPresenceRoomId = sessionId;

    await setDoc(doc(db, "users_public", currentUser.uid), {
      uid: currentUser.uid,
      displayName,
      photoURL: currentUser.photoURL || "",
      activeSessionId: sessionId,
      activeSessionName: sData.name || sessionId,
      musicProvider: activeMusicProviderKey(),
      updatedAt: serverTimestamp()
    }, { merge: true });
  } catch (err) {
    console.warn("Presence sync note:", err.message);
  }
}

// --- Java Mode Firestore Mirroring ---
async function syncSessionToFirestore(session) {
  if (!currentUser || !session) return;
  try {
    const sessionRef = doc(db, "sessions", session.sessionId);
    const existing = await getDoc(sessionRef);
    const mutableFields = {
      name: session.name,
      mood: session.mood,
      isActive: true,
      playing: Boolean(session.playing),
      nowPlayingSongId: session.nowPlaying ? session.nowPlaying.id : "",
      nowPlayingTitle: session.nowPlaying ? session.nowPlaying.title : "",
      nowPlayingArtist: session.nowPlaying ? session.nowPlaying.artist : "",
      nowPlayingGenre: session.nowPlaying ? session.nowPlaying.genre : "",
      nowPlayingDurationSec: session.nowPlaying ? session.nowPlaying.durationSec : 0,
      totalDurationSec: session.totalDurationSec || 0,
      updatedAt: serverTimestamp()
    };
    if (existing.exists()) {
      await updateDoc(sessionRef, mutableFields);
    } else {
      await setDoc(sessionRef, {
        sessionId: session.sessionId,
        hostUid: currentUser.uid,
        hostName: session.hostName || currentUser.displayName || "BuzzBeat DJ",
        ...mutableFields
      });
    }
    el("firestoreStatusPill").textContent = "🔥 Firestore: Synced";
    el("firestoreStatusPill").className = "pill pill-live";
  } catch (err) {
    console.warn("Firestore session sync note:", err.message);
  }
}

async function syncSongToFirestore(sessionId, track, isCreate = false) {
  if (!currentUser || !track) return;
  try {
    const songRef = doc(db, "sessions", sessionId, "songs", track.id);
    const existing = isCreate ? null : await getDoc(songRef);
    if (isCreate || (existing && !existing.exists())) {
      await setDoc(songRef, {
        id: track.id,
        title: track.title,
        artist: track.artist,
        genre: track.genre,
        mood: track.mood,
        durationSec: track.durationSec,
        upvotes: track.upvotes,
        priorityScore: track.priorityScore,
        status: track.status,
        addedByUid: currentUser.uid,
        addedByName: track.addedByName || currentUser.displayName || "DJ Friend",
        createdAt: serverTimestamp()
      });
    } else {
      await updateDoc(songRef, {
        upvotes: track.upvotes,
        priorityScore: track.priorityScore,
        status: track.status
      });
    }
  } catch (err) {
    console.warn("Firestore song sync note:", err.message);
  }
}

// --- Firebase Cloud Mode ---
async function seedStarterCloudSessionsIfEmpty(user) {
  if (seedingChecked || !user) return;
  seedingChecked = true;
  try {
    const snap = await getDocs(collection(db, "sessions"));
    if (!snap.empty) return;

    const nowMs = Date.now();
    const displayName = user.displayName || "BuzzBeat DJ";

    const sessionsBatch = writeBatch(db);
    sessionsBatch.set(doc(db, "sessions", "BUZZ-101"), {
      sessionId: "BUZZ-101",
      name: "Main Floor Jukebox",
      mood: "PARTY_HYPE",
      hostUid: user.uid,
      hostName: displayName,
      isActive: true,
      playing: true,
      nowPlayingStartedAtMs: nowMs,
      nowPlayingSongId: "midnight-city__m83",
      nowPlayingTitle: "Midnight City",
      nowPlayingArtist: "M83",
      nowPlayingGenre: "Synthwave",
      nowPlayingDurationSec: 243,
      nowPlayingAudioUrl: "",
      nowPlayingArtworkUrl: "",
      nowPlayingExternalUri: "",
      playbackProvider: "BUZZBEAT_CATALOG",
      playbackUpdatedByUid: user.uid,
      totalDurationSec: 646,
      updatedAt: serverTimestamp()
    });
    sessionsBatch.set(doc(db, "sessions", "LOFI-202"), {
      sessionId: "LOFI-202",
      name: "Late Night Study Lounge",
      mood: "LOFI_NIGHT",
      hostUid: user.uid,
      hostName: displayName,
      isActive: true,
      playing: true,
      nowPlayingStartedAtMs: nowMs,
      nowPlayingSongId: "snowfall__oneheart",
      nowPlayingTitle: "Snowfall",
      nowPlayingArtist: "Oneheart",
      nowPlayingGenre: "Lo-Fi",
      nowPlayingDurationSec: 138,
      nowPlayingAudioUrl: "",
      nowPlayingArtworkUrl: "",
      nowPlayingExternalUri: "",
      playbackProvider: "BUZZBEAT_CATALOG",
      playbackUpdatedByUid: user.uid,
      totalDurationSec: 333,
      updatedAt: serverTimestamp()
    });
    await sessionsBatch.commit();

    const detailsBatch = writeBatch(db);
    const buzzSongs = [
      { id: "midnight-city__m83", title: "Midnight City", artist: "M83", genre: "Synthwave", mood: "PARTY_HYPE", durationSec: 243, upvotes: 1, priorityScore: 210, status: "PLAYING", addedByName: "Aria" },
      { id: "levitating__dua-lipa", title: "Levitating", artist: "Dua Lipa", genre: "Pop", mood: "PARTY_HYPE", durationSec: 203, upvotes: 1, priorityScore: 185, status: "QUEUED", addedByName: "Leo" },
      { id: "blinding-lights__the-weeknd", title: "Blinding Lights", artist: "The Weeknd", genre: "Synthwave", mood: "WORKOUT", durationSec: 200, upvotes: 1, priorityScore: 170, status: "QUEUED", addedByName: "Maya" }
    ];
    for (const s of buzzSongs) {
      detailsBatch.set(doc(db, "sessions", "BUZZ-101", "songs", s.id), {
        ...s,
        addedByUid: user.uid,
        createdAt: serverTimestamp()
      });
    }
    detailsBatch.set(doc(db, "sessions", "BUZZ-101", "genreVotes", "synthwave"), { genre: "Synthwave", votes: 2, updatedAt: serverTimestamp() });
    detailsBatch.set(doc(db, "sessions", "BUZZ-101", "genreVotes", "pop"), { genre: "Pop", votes: 1, updatedAt: serverTimestamp() });

    const lofiSongs = [
      { id: "snowfall__oneheart", title: "Snowfall", artist: "Oneheart", genre: "Lo-Fi", mood: "LOFI_NIGHT", durationSec: 138, upvotes: 1, priorityScore: 185, status: "PLAYING", addedByName: "Sam" },
      { id: "weightless__marconi-union", title: "Weightless", artist: "Marconi Union", genre: "Ambient", mood: "CHILL_STUDY", durationSec: 195, upvotes: 1, priorityScore: 145, status: "QUEUED", addedByName: "Nina" }
    ];
    for (const s of lofiSongs) {
      detailsBatch.set(doc(db, "sessions", "LOFI-202", "songs", s.id), {
        ...s,
        addedByUid: user.uid,
        createdAt: serverTimestamp()
      });
    }
    detailsBatch.set(doc(db, "sessions", "LOFI-202", "genreVotes", "lo-fi"), { genre: "Lo-Fi", votes: 1, updatedAt: serverTimestamp() });
    detailsBatch.set(doc(db, "sessions", "LOFI-202", "genreVotes", "ambient"), { genre: "Ambient", votes: 1, updatedAt: serverTimestamp() });

    await detailsBatch.commit();
  } catch (err) {
    console.error("Firestore starter seed error:", err.code, err.message);
  }
}

function buildCloudSessionView() {
  if (!cloudSessionDoc) return null;
  const mood = cloudSessionDoc.mood || "PARTY_HYPE";
  const meta = MOOD_META[mood] || MOOD_META.PARTY_HYPE;
  const genreLookup = new Map();
  for (const g of cloudGenreVotes.values()) {
    genreLookup.set(g.genre.toLowerCase(), g.votes);
  }

  let nowPlaying = null;
  const queue = [];
  const history = [];

  for (const raw of cloudSongs) {
    const upvotes = Number(raw.upvotes) || 0;
    const downvotes = Number(raw.downvotes) || 0;
    const netVotes = upvotes - downvotes;
    const score = computePriority(raw, mood, genreLookup);
    const createdMs = raw.createdAt?.toMillis ? raw.createdAt.toMillis() : (raw.createdAtMs || 0);
    const viewerVote = cloudVotesMap.get(raw.id) || 0;
    const track = {
      ...raw,
      upvotes,
      downvotes,
      netVotes,
      priorityScore: score,
      createdAtMs: createdMs,
      viewerVote,
      viewerHasVoted: viewerVote === 1
    };
    if (track.status === "PLAYING") {
      nowPlaying = track;
    } else if (track.status === "QUEUED") {
      queue.push(track);
    } else if (track.status === "PLAYED") {
      history.push(track);
    }
  }

  queue.sort((a, b) =>
    (b.netVotes - a.netVotes) ||
    (b.upvotes - a.upvotes) ||
    (b.priorityScore - a.priorityScore) ||
    (a.createdAtMs - b.createdAtMs)
  );
  history.sort((a, b) => b.createdAtMs - a.createdAtMs);

  let elapsedSec = 0;
  if (nowPlaying && cloudSessionDoc.playing && cloudSessionDoc.nowPlayingStartedAtMs) {
    elapsedSec = Math.max(0, Math.floor((Date.now() - cloudSessionDoc.nowPlayingStartedAtMs) / 1000));
    elapsedSec = Math.min(elapsedSec, nowPlaying.durationSec);
  }

  const totalDurationSec = (nowPlaying ? nowPlaying.durationSec : 0) +
    queue.reduce((sum, t) => sum + (Number(t.durationSec) || 0), 0);
  const remainingDurationSec = (nowPlaying ? Math.max(0, nowPlaying.durationSec - elapsedSec) : 0) +
    queue.reduce((sum, t) => sum + (Number(t.durationSec) || 0), 0);

  const genreLeaderboard = [...cloudGenreVotes.values()]
    .sort((a, b) => b.votes - a.votes)
    .map((g) => ({
      genre: g.genre,
      votes: g.votes,
      moodMatch: meta.preferredGenres.some((p) => p.toLowerCase() === g.genre.toLowerCase())
    }));

  return {
    sessionId: cloudSessionDoc.sessionId,
    name: cloudSessionDoc.name,
    mood,
    moodDisplayName: meta.displayName,
    moodTagline: meta.tagline,
    moodBpm: meta.bpmRange,
    moodAccent: meta.accentColor,
    hostUid: cloudSessionDoc.hostUid,
    hostName: cloudSessionDoc.hostName,
    playing: Boolean(cloudSessionDoc.playing),
    elapsedSec,
    nowPlaying,
    nowPlayingAudioUrl: cloudSessionDoc.nowPlayingAudioUrl || nowPlaying?.audioUrl || "",
    nowPlayingArtworkUrl: cloudSessionDoc.nowPlayingArtworkUrl || nowPlaying?.artworkUrl || "",
    nowPlayingExternalUri: cloudSessionDoc.nowPlayingExternalUri || nowPlaying?.externalUri || "",
    playbackProvider: cloudSessionDoc.playbackProvider || nowPlaying?.provider || "BUZZBEAT_CATALOG",
    queue,
    history,
    genreVotes: genreLeaderboard,
    totalDurationSec,
    remainingDurationSec,
    formattedTotalDuration: formatSec(totalDurationSec),
    formattedRemainingDuration: formatSec(remainingDurationSec),
    activePlayerThread: "firestore-realtime"
  };
}

function renderCloudSessionsChips() {
  const visible = [...sessionsMap.values()]
    .filter((s) =>
      !s.isPrivate ||
      (currentUser && s.hostUid === currentUser.uid) ||
      cloudJoinedRoomsSet.has(s.sessionId)
    )
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));

  if (visible.length === 0) {
    el("sessionList").innerHTML = `<p class="muted small">No rooms yet. Create one or enter a private room code to join.</p>`;
    return;
  }

  el("sessionList").innerHTML = visible.map((s) => {
    const meta = MOOD_META[s.mood] || MOOD_META.PARTY_HYPE;
    const isHost = currentUser && s.hostUid === currentUser.uid;
    return `
      <button type="button" class="session-chip ${s.sessionId === activeSessionId ? "active" : ""}" data-session-id="${escapeHtml(s.sessionId)}">
        <div class="chip-title">${s.isPrivate ? "🔒 " : ""}${escapeHtml(s.name)}</div>
        <div class="chip-meta">${isHost ? "Host • " : ""}${escapeHtml(meta.displayName)} • ${formatSec(s.totalDurationSec || 0)}</div>
      </button>
    `;
  }).join("");
}

function updatePlaybackHint(note) {
  const hint = el("playbackModeHint");
  if (!note) {
    hint.textContent = "";
    hint.classList.add("hidden");
  } else {
    hint.textContent = `🎵 ${note}`;
    hint.classList.remove("hidden");
  }
}

function renderCloudView() {
  const view = buildCloudSessionView();
  if (view) {
    renderSession(view);
    roomAudioEngine.syncWithRoom(view, updatePlaybackHint);
  }
}

async function advanceCloudTrackIfNeeded(forceNext = false) {
  if (advancingTrack || !currentUser || !cloudSessionDoc) return;
  if (cloudSessionDoc.hostUid !== currentUser.uid) return;
  const view = buildCloudSessionView();
  if (!view) return;
  const now = view.nowPlaying;
  const finished = now && view.playing && view.elapsedSec >= now.durationSec;
  if (!forceNext && !finished) return;

  advancingTrack = true;
  try {
    const batch = writeBatch(db);
    if (now) {
      batch.update(doc(db, "sessions", activeSessionId, "songs", now.id), {
        status: "PLAYED"
      });
    }
    const next = view.queue[0] || null;
    if (next) {
      batch.update(doc(db, "sessions", activeSessionId, "songs", next.id), {
        status: "PLAYING"
      });
      const remainingTotal = view.queue.reduce((s, t) => s + t.durationSec, 0);
      batch.update(doc(db, "sessions", activeSessionId), {
        playing: true,
        nowPlayingStartedAtMs: Date.now(),
        nowPlayingSongId: next.id,
        nowPlayingTitle: next.title,
        nowPlayingArtist: next.artist,
        nowPlayingGenre: next.genre,
        nowPlayingDurationSec: next.durationSec,
        nowPlayingAudioUrl: next.audioUrl || "",
        nowPlayingArtworkUrl: next.artworkUrl || "",
        nowPlayingExternalUri: next.externalUri || "",
        playbackProvider: next.provider || "BUZZBEAT_CATALOG",
        playbackUpdatedByUid: currentUser.uid,
        totalDurationSec: remainingTotal,
        updatedAt: serverTimestamp()
      });
    } else {
      batch.update(doc(db, "sessions", activeSessionId), {
        playing: false,
        nowPlayingStartedAtMs: 0,
        nowPlayingSongId: "",
        nowPlayingTitle: "",
        nowPlayingArtist: "",
        nowPlayingGenre: "",
        nowPlayingDurationSec: 0,
        nowPlayingAudioUrl: "",
        nowPlayingArtworkUrl: "",
        nowPlayingExternalUri: "",
        playbackProvider: "NONE",
        playbackUpdatedByUid: currentUser.uid,
        totalDurationSec: 0,
        updatedAt: serverTimestamp()
      });
    }
    await batch.commit();
  } catch (err) {
    console.warn("Track advance note:", err.message);
  } finally {
    advancingTrack = false;
  }
}

// --- Friendships & Room Members Rendering ---
function friendshipPairId(uidA, uidB) {
  return [uidA, uidB].sort().join("_");
}

function findFriendshipWith(otherUid) {
  if (!currentUser) return null;
  const pairId = friendshipPairId(currentUser.uid, otherUid);
  return cloudFriendships.find((f) => f.pairId === pairId) || null;
}

const ACTIVE_MEMBER_WINDOW_MS = 90_000;

function isMemberActiveNow(member) {
  if (!member) return false;
  if (currentUser && member.uid === currentUser.uid && activeSessionId && activeSessionId !== "NONE") {
    return true;
  }
  const lastMs = member.lastSeenAt?.toMillis ? member.lastSeenAt.toMillis() : 0;
  if (!lastMs) return true; // Newly written doc awaiting serverTimestamp resolution
  return Date.now() - lastMs <= ACTIVE_MEMBER_WINDOW_MS;
}

function renderRoomMembers() {
  const container = el("roomMembersList");
  const badge = el("roomMembersCount");
  const headerPill = el("activeUsersPill");
  const strip = el("activeUsersStrip");

  if (!currentUser || !activeSessionId || activeSessionId === "NONE") {
    badge.textContent = currentUser ? "0 active" : "Sign in to view";
    headerPill.classList.add("hidden");
    strip.classList.add("hidden");
    strip.innerHTML = "";
    container.innerHTML = currentUser
      ? `<p class="muted small">Join a room to see active listeners.</p>`
      : `<p class="muted small">Sign in to see active users in this room and send friend requests.</p>`;
    return;
  }

  const activeMembers = cloudMembers.filter(isMemberActiveNow);
  const sorted = [...activeMembers].sort((a, b) => {
    if (a.role === "HOST" && b.role !== "HOST") return -1;
    if (b.role === "HOST" && a.role !== "HOST") return 1;
    return String(a.displayName || "").localeCompare(String(b.displayName || ""));
  });

  badge.textContent = `${sorted.length} active`;
  headerPill.textContent = `🟢 ${sorted.length} active`;
  headerPill.classList.remove("hidden");

  if (sorted.length > 0) {
    strip.classList.remove("hidden");
    strip.innerHTML = `<span class="tiny muted">Active now:</span>` + sorted.slice(0, 6).map((m) => `
      <button type="button" class="active-user-chip" data-scroll-members="1">
        <span class="live-dot"></span>
        <span>${escapeHtml(m.displayName)}${m.uid === currentUser.uid ? " (You)" : ""}</span>
      </button>
    `).join("") + (sorted.length > 6 ? `<span class="tiny muted">+${sorted.length - 6} more</span>` : "");
  } else {
    strip.classList.add("hidden");
    strip.innerHTML = "";
  }

  if (sorted.length === 0) {
    container.innerHTML = `<p class="muted small">No active users in this room yet…</p>`;
    return;
  }

  container.innerHTML = sorted.map((m) => {
    const isMe = m.uid === currentUser.uid;
    const friendship = isMe ? null : findFriendshipWith(m.uid);
    const initial = (m.displayName || "?").trim().charAt(0).toUpperCase();
    const avatarHtml = m.photoURL
      ? `<img class="person-avatar" src="${escapeHtml(m.photoURL)}" alt="" />`
      : `<div class="person-avatar">${escapeHtml(initial)}</div>`;

    let actionHtml = `<span class="tag">You</span>`;
    if (!isMe) {
      if (!friendship || friendship.status === "DECLINED") {
        actionHtml = `<button class="btn btn-primary btn-sm" type="button" data-send-friend="${escapeHtml(m.uid)}" data-friend-name="${escapeHtml(m.displayName)}">+ Add Friend</button>`;
      } else if (friendship.status === "PENDING") {
        if (friendship.toUid === currentUser.uid) {
          actionHtml = `
            <button class="btn btn-primary btn-sm" type="button" data-accept-friend="${escapeHtml(friendship.pairId)}">Accept</button>
            <button class="btn btn-ghost btn-sm" type="button" data-decline-friend="${escapeHtml(friendship.pairId)}">Decline</button>
          `;
        } else {
          actionHtml = `<span class="tag">Request Sent</span>`;
        }
      } else if (friendship.status === "ACCEPTED") {
        actionHtml = `<span class="tag">Friends ✓</span>`;
      }
    }

    return `
      <div class="person-row">
        <div class="person-left">
          ${avatarHtml}
          <div class="song-info">
            <div class="song-title"><span class="live-dot" style="margin-right:6px;"></span>${escapeHtml(m.displayName)} ${m.role === "HOST" ? "• Host" : ""}</div>
            <div class="song-sub"><span>Active now</span><span>• ${escapeHtml(providerLabel(m.musicProvider))}</span></div>
          </div>
        </div>
        <div class="person-actions">${actionHtml}</div>
      </div>
    `;
  }).join("");
}

function renderFriendsAndCommonRooms() {
  const reqSection = el("friendRequestsSection");
  const reqList = el("friendRequestsList");
  const friendsList = el("friendsList");
  const countBadge = el("friendsCountBadge");

  if (!currentUser) {
    reqSection.classList.add("hidden");
    countBadge.textContent = "0 friends";
    friendsList.innerHTML = `<p class="muted small">Sign in to manage friend requests and join friends' rooms.</p>`;
    return;
  }

  const pending = cloudFriendships.filter((f) => f.status === "PENDING");
  const accepted = cloudFriendships.filter((f) => f.status === "ACCEPTED");
  countBadge.textContent = `${accepted.length} ${accepted.length === 1 ? "friend" : "friends"}`;

  if (pending.length > 0) {
    reqSection.classList.remove("hidden");
    reqList.innerHTML = pending.map((f) => {
      const incoming = f.toUid === currentUser.uid;
      const otherName = incoming ? f.fromName : f.toName;
      return `
        <div class="person-row">
          <div class="person-left">
            <div class="person-avatar">${escapeHtml((otherName || "?").charAt(0).toUpperCase())}</div>
            <div class="song-info">
              <div class="song-title">${escapeHtml(otherName)}</div>
              <div class="song-sub"><span>${incoming ? `Invited from room ${escapeHtml(f.roomId || "BuzzBeat")}` : "Request pending…"}</span></div>
            </div>
          </div>
          <div class="person-actions">
            ${incoming
              ? `<button class="btn btn-primary btn-sm" type="button" data-accept-friend="${escapeHtml(f.pairId)}">Accept</button>
                 <button class="btn btn-ghost btn-sm" type="button" data-decline-friend="${escapeHtml(f.pairId)}">Decline</button>`
              : `<span class="tag">Pending</span>`}
          </div>
        </div>
      `;
    }).join("");
  } else {
    reqSection.classList.add("hidden");
    reqList.innerHTML = "";
  }

  if (accepted.length === 0) {
    friendsList.innerHTML = `<p class="muted small">No friends yet. Send a friend request to anyone in your room above!</p>`;
    return;
  }

  friendsList.innerHTML = accepted.map((f) => {
    const friendUid = f.fromUid === currentUser.uid ? f.toUid : f.fromUid;
    const fallbackName = f.fromUid === currentUser.uid ? f.toName : f.fromName;
    const profile = friendProfilesMap.get(friendUid);
    const friendName = profile?.displayName || fallbackName;
    const activeRoom = profile?.activeSessionId || f.roomId || "";
    const activeRoomName = profile?.activeSessionName || f.roomName || activeRoom;
    const sameRoom = activeRoom && activeRoom === activeSessionId;

    return `
      <div class="person-row">
        <div class="person-left">
          <div class="person-avatar">${escapeHtml((friendName || "?").charAt(0).toUpperCase())}</div>
          <div class="song-info">
            <div class="song-title">${escapeHtml(friendName)}</div>
            <div class="song-sub">
              <span>${activeRoom ? `In ${escapeHtml(activeRoomName)}` : "Offline"}</span>
              ${profile?.musicProvider ? `<span>• ${escapeHtml(providerLabel(profile.musicProvider))}</span>` : ""}
            </div>
          </div>
        </div>
        <div class="person-actions">
          ${activeRoom && !sameRoom
            ? `<button class="btn btn-secondary btn-sm" type="button" data-join-friend-room="${escapeHtml(activeRoom)}">Join Room</button>`
            : `<span class="tag">${sameRoom ? "In Your Room" : "Connected"}</span>`}
        </div>
      </div>
    `;
  }).join("");
}

function syncFriendProfileSubscriptions() {
  if (!currentUser) return;
  const accepted = cloudFriendships.filter((f) => f.status === "ACCEPTED");
  const neededUids = new Set(accepted.map((f) => (f.fromUid === currentUser.uid ? f.toUid : f.fromUid)));

  for (const [uid, unsub] of friendProfileUnsubs.entries()) {
    if (!neededUids.has(uid)) {
      unsub();
      friendProfileUnsubs.delete(uid);
      friendProfilesMap.delete(uid);
    }
  }

  for (const uid of neededUids) {
    if (!friendProfileUnsubs.has(uid)) {
      const unsub = onSnapshot(
        doc(db, "users_public", uid),
        (snap) => {
          if (snap.exists()) {
            friendProfilesMap.set(uid, snap.data());
            renderFriendsAndCommonRooms();
          }
        },
        () => {}
      );
      friendProfileUnsubs.set(uid, unsub);
    }
  }
}

function clearJoinedRoomsSubscription() {
  if (unsubJoinedRooms) {
    unsubJoinedRooms();
    unsubJoinedRooms = null;
  }
  cloudJoinedRoomsSet.clear();
}

function subscribeJoinedRooms(user) {
  clearJoinedRoomsSubscription();
  if (!user) return;
  unsubJoinedRooms = onSnapshot(
    collection(db, "users_private", user.uid, "joinedRooms"),
    (snap) => {
      const next = new Set();
      snap.forEach((d) => next.add(d.id));
      cloudJoinedRoomsSet = next;
      renderCloudSessionsChips();
    },
    (err) => console.error("Firestore joinedRooms listener error:", err.code, err.message)
  );
}

async function recordJoinedRoom(sessionId, sessionName) {
  if (!currentUser || !sessionId) return;
  try {
    await setDoc(doc(db, "users_private", currentUser.uid, "joinedRooms", sessionId), {
      sessionId,
      name: String(sessionName || sessionId).slice(0, 80),
      joinedAt: serverTimestamp()
    }, { merge: true });
  } catch (_) {}
}

function clearFavoritesSubscription() {
  if (unsubFavorites) {
    unsubFavorites();
    unsubFavorites = null;
  }
  cloudFavoritesMap.clear();
  renderFavorites();
}

function subscribeFavorites(user) {
  clearFavoritesSubscription();
  if (!user) return;
  unsubFavorites = onSnapshot(
    collection(db, "users_private", user.uid, "favorites"),
    (snap) => {
      const next = new Map();
      snap.forEach((d) => next.set(d.id, d.data()));
      cloudFavoritesMap = next;
      renderFavorites();
      if (currentSessionData) {
        renderSession(currentSessionData);
      }
    },
    (err) => console.error("Firestore favorites listener error:", err.code, err.message)
  );
}

function renderFavorites() {
  const listEl = el("favoritesList");
  const badge = el("favoritesCountBadge");
  if (!currentUser) {
    badge.textContent = "0 saved";
    listEl.innerHTML = `<p class="muted small">Sign in to save your favorite songs for quick access.</p>`;
    return;
  }

  const all = [...cloudFavoritesMap.values()].sort((a, b) =>
    String(a.title || "").localeCompare(String(b.title || ""))
  );
  badge.textContent = `${all.length} saved`;

  if (all.length === 0) {
    listEl.innerHTML = `<p class="muted small">Click ☆ on any track to save it to your Favorites.</p>`;
    return;
  }

  const q = favoritesSearchQuery.trim().toLowerCase();
  const filtered = q
    ? all.filter((f) =>
        `${f.title} ${f.artist} ${f.genre}`.toLowerCase().includes(q)
      )
    : all;

  if (filtered.length === 0) {
    listEl.innerHTML = `<p class="muted small">No favorite songs match "${escapeHtml(favoritesSearchQuery)}".</p>`;
    return;
  }

  listEl.innerHTML = filtered.map((fav) => `
    <div class="person-row">
      <div class="person-left">
        ${fav.artworkUrl
          ? `<img class="catalog-art" src="${escapeHtml(fav.artworkUrl)}" alt="" />`
          : `<div class="person-avatar">★</div>`}
        <div class="song-info">
          <div class="song-title">${escapeHtml(fav.title)}</div>
          <div class="song-sub">
            <span>${escapeHtml(fav.artist)}</span>
            <span>• ${escapeHtml(fav.genre)}</span>
            <span>• ${formatSec(fav.durationSec)}</span>
          </div>
        </div>
      </div>
      <div class="person-actions">
        <button class="btn btn-primary btn-sm" type="button" data-queue-fav="${escapeHtml(fav.id)}">+ Queue</button>
        <button class="fav-btn faved" type="button" data-remove-fav="${escapeHtml(fav.id)}" title="Remove from Favorites">★</button>
      </div>
    </div>
  `).join("");
}

async function toggleFavoriteTrack(track) {
  if (!requireSignedIn() || !track) return;
  const favId = track.id || normalizedSongKey(track.title, track.artist);
  const favRef = doc(db, "users_private", currentUser.uid, "favorites", favId);
  try {
    if (cloudFavoritesMap.has(favId)) {
      await deleteDoc(favRef);
      showToast(`Removed "${track.title}" from Favorites`);
    } else {
      await setDoc(favRef, {
        id: favId,
        title: String(track.title || "").slice(0, 120),
        artist: String(track.artist || "").slice(0, 120),
        genre: String(track.genre || "Pop").slice(0, 40),
        mood: MOOD_META[track.mood] ? track.mood : "PARTY_HYPE",
        durationSec: Math.max(10, Math.min(3600, Number(track.durationSec) || 180)),
        provider: String(track.provider || "BUZZBEAT_CATALOG").slice(0, 32),
        audioUrl: String(track.audioUrl || "").slice(0, 500),
        artworkUrl: String(track.artworkUrl || "").slice(0, 500),
        externalUri: String(track.externalUri || "").slice(0, 200),
        createdAt: serverTimestamp()
      });
      showToast(`Saved "${track.title}" to Favorites ★`);
    }
  } catch (err) {
    showToast(err.message);
  }
}

function clearCloudSubscriptions() {
  if (unsubSessionDoc) { unsubSessionDoc(); unsubSessionDoc = null; }
  if (unsubSongs) { unsubSongs(); unsubSongs = null; }
  if (unsubVotes) { unsubVotes(); unsubVotes = null; }
  if (unsubGenreVotes) { unsubGenreVotes(); unsubGenreVotes = null; }
  if (unsubMembers) { unsubMembers(); unsubMembers = null; }
  clearInterval(cloudTickTimer);
  cloudTickTimer = null;
  clearInterval(presenceHeartbeatTimer);
  presenceHeartbeatTimer = null;
}

function clearFriendSubscriptions() {
  if (unsubFriendships) { unsubFriendships(); unsubFriendships = null; }
  for (const unsub of friendProfileUnsubs.values()) {
    unsub();
  }
  friendProfileUnsubs.clear();
  friendProfilesMap.clear();
  cloudFriendships = [];
}

function renderEmptyDeckState() {
  cloudSessionDoc = null;
  cloudSongs = [];
  cloudMembers = [];
  renderRoomMembers();
  renderFriendsAndCommonRooms();
  renderSession({
    sessionId: "NONE",
    name: "No Active Room — Select or join a room above",
    mood: "PARTY_HYPE",
    hostUid: "",
    playing: false,
    elapsedSec: 0,
    nowPlaying: null,
    queue: [],
    history: [],
    genreVotes: [],
    totalDurationSec: 0,
    remainingDurationSec: 0,
    formattedTotalDuration: "00:00",
    formattedRemainingDuration: "00:00",
    activePlayerThread: backendMode === "java" ? "idle" : "firestore-realtime"
  });
}

function subscribeCloudMode(sessionId) {
  const nextId = sessionId ? sessionId.toUpperCase() : "";
  if (currentPresenceRoomId && currentPresenceRoomId !== nextId && currentUser) {
    removeRoomPresence(currentPresenceRoomId, currentUser.uid);
    currentPresenceRoomId = "";
  }
  activeSessionId = nextId;
  cloudMembers = [];
  revealedHostCode = "";
  hostCodeVisible = false;
  el("deleteConfirmWrap").classList.add("hidden");
  el("deleteRoomBtn").classList.remove("hidden");
  clearCloudSubscriptions();

  if (!currentUser) {
    el("firestoreStatusPill").textContent = "🔥 Firestore: Sign in to sync";
    el("firestoreStatusPill").className = "pill pill-muted";
    renderRoomMembers();
    renderFriendsAndCommonRooms();
    return;
  }

  if (!unsubSessionsList) {
    unsubSessionsList = onSnapshot(
      collection(db, "sessions"),
      (snap) => {
        sessionsMap.clear();
        snap.forEach((d) => sessionsMap.set(d.id, d.data()));
        const visible = [...sessionsMap.values()].filter((s) =>
          !s.isPrivate || s.hostUid === currentUser.uid || cloudJoinedRoomsSet.has(s.sessionId)
        );
        if (activeSessionId && !sessionsMap.has(activeSessionId) && visible.length > 0) {
          subscribeCloudMode(visible[0].sessionId);
          return;
        }
        renderCloudSessionsChips();
      },
      (err) => console.error("Firestore sessions list listener error:", err.code, err.message)
    );
  } else {
    renderCloudSessionsChips();
  }

  if (!unsubFriendships) {
    const fq = query(collection(db, "friendships"), where("members", "array-contains", currentUser.uid));
    unsubFriendships = onSnapshot(
      fq,
      (snap) => {
        cloudFriendships = snap.docs.map((d) => d.data());
        syncFriendProfileSubscriptions();
        renderRoomMembers();
        renderFriendsAndCommonRooms();
      },
      (err) => console.error("Firestore friendships listener error:", err.code, err.message)
    );
  }

  if (!activeSessionId) {
    renderEmptyDeckState();
    return;
  }

  unsubSessionDoc = onSnapshot(
    doc(db, "sessions", activeSessionId),
    (snap) => {
      if (snap.exists()) {
        cloudSessionDoc = snap.data();
        el("firestoreStatusPill").textContent = "🔥 Firestore: Live Cloud";
        el("firestoreStatusPill").className = "pill pill-live";
        renderCloudView();
      }
    },
    (err) => {
      el("firestoreStatusPill").textContent = `🔥 Firestore: ${err.code || "Pending DB/Rules"}`;
      el("firestoreStatusPill").className = "pill pill-warn";
      console.error("Firestore session listener error:", err.code, err.message);
    }
  );

  unsubSongs = onSnapshot(
    collection(db, "sessions", activeSessionId, "songs"),
    (snap) => {
      cloudSongs = snap.docs.map((d) => d.data());
      renderCloudView();
    },
    (err) => console.error("Firestore songs listener error:", err.code, err.message)
  );

  unsubVotes = onSnapshot(
    collection(db, "sessions", activeSessionId, "votes"),
    (snap) => {
      const nextVotes = new Map();
      snap.forEach((d) => {
        const data = d.data();
        if (data.uid === currentUser.uid) {
          nextVotes.set(data.songId, data.direction === -1 ? -1 : 1);
        }
      });
      cloudVotesMap = nextVotes;
      renderCloudView();
    },
    (err) => console.error("Firestore votes listener error:", err.code, err.message)
  );

  unsubGenreVotes = onSnapshot(
    collection(db, "sessions", activeSessionId, "genreVotes"),
    (snap) => {
      const nextMap = new Map();
      snap.forEach((d) => nextMap.set(d.id, d.data()));
      cloudGenreVotes = nextMap;
      renderCloudView();
    },
    (err) => console.error("Firestore genreVotes listener error:", err.code, err.message)
  );

  unsubMembers = onSnapshot(
    collection(db, "sessions", activeSessionId, "members"),
    (snap) => {
      cloudMembers = snap.docs.map((d) => d.data());
      renderRoomMembers();
    },
    (err) => console.error("Firestore members listener error:", err.code, err.message)
  );

  upsertRoomPresence(activeSessionId);
  renderRoomMembers();
  renderFriendsAndCommonRooms();
  presenceHeartbeatTimer = setInterval(() => upsertRoomPresence(activeSessionId), 20000);

  cloudTickTimer = setInterval(() => {
    renderCloudView();
    advanceCloudTrackIfNeeded(false);
    if (Date.now() - lastPresenceRefreshMs > 10000) {
      lastPresenceRefreshMs = Date.now();
      renderRoomMembers();
    }
  }, 1000);
}

// --- Shared UI Rendering ---
function renderAuth(user) {
  const authCard = el("authCard");
  const userBadge = el("userBadge");
  const openAuthBtn = el("openAuthBtn");
  const avatar = el("userAvatar");

  if (user) {
    authCard.classList.add("hidden");
    userBadge.classList.remove("hidden");
    openAuthBtn.classList.add("hidden");
    el("userNameLabel").textContent = user.displayName || "Party Guest";
    el("userEmailLabel").textContent = user.email || "";
    if (user.photoURL) {
      avatar.src = user.photoURL;
      avatar.classList.remove("hidden");
    } else {
      avatar.classList.add("hidden");
    }
  } else {
    authCard.classList.remove("hidden");
    userBadge.classList.add("hidden");
    openAuthBtn.classList.remove("hidden");
  }
}

function renderSession(session) {
  if (!session) return;
  currentSessionData = session;
  document.body.dataset.mood = session.mood;

  const inActiveRoom = Boolean(currentUser && session.sessionId && session.sessionId !== "NONE");
  const isHost = Boolean(inActiveRoom && (session.hostUid === currentUser.uid || session.hostUid === "system"));
  const canHostDelete = Boolean(inActiveRoom && session.hostUid === currentUser.uid);

  if (!inActiveRoom && session.sessionId === "NONE") {
    el("sessionCodeLabel").textContent = "NO ACTIVE ROOM";
    el("revealRoomCodeBtn").classList.add("hidden");
    el("copyRoomCodeBtn").classList.add("hidden");
  } else if (isHost) {
    el("sessionCodeLabel").textContent = hostCodeVisible && revealedHostCode
      ? `HOST • PRIVATE CODE: ${revealedHostCode}`
      : "HOST • PRIVATE CODE: ••••••";
    el("revealRoomCodeBtn").textContent = hostCodeVisible ? "🙈 Hide Code" : "👁 Show Code";
    el("revealRoomCodeBtn").classList.remove("hidden");
    el("copyRoomCodeBtn").classList.remove("hidden");
  } else {
    el("sessionCodeLabel").textContent = "PRIVATE ROOM";
    el("revealRoomCodeBtn").classList.add("hidden");
    el("copyRoomCodeBtn").classList.add("hidden");
  }

  el("leaveRoomBtn").classList.toggle("hidden", !inActiveRoom);
  el("deleteRoomControls").classList.toggle("hidden", !canHostDelete);
  el("playPauseBtn").classList.toggle("hidden", !isHost);
  el("skipNextBtn").classList.toggle("hidden", !isHost);
  el("listenerPlaybackHint").classList.toggle("hidden", !inActiveRoom || isHost);

  el("sessionTitleLabel").textContent = session.name;
  el("totalDurationLabel").textContent = session.formattedTotalDuration || formatSec(session.totalDurationSec);
  el("remainingLabel").textContent = `Remaining: ${session.formattedRemainingDuration || formatSec(session.remainingDurationSec)}`;
  el("threadBadge").textContent = backendMode === "java"
    ? `thread: ${session.activePlayerThread}`
    : `sync: ${session.activePlayerThread}`;

  document.querySelectorAll(".mood-pill").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mood === session.mood);
  });

  const vinyl = el("vinylDisc");
  const nowArt = el("nowArtwork");
  const vinylCore = el("vinylCore");
  const providerBadge = el("providerBadge");
  const now = session.nowPlaying;

  if (now) {
    el("playbackBadge").textContent = session.playing ? "NOW PLAYING" : "PAUSED";
    el("nowTitle").textContent = now.title;
    el("nowArtist").textContent = now.artist;
    el("nowGenre").textContent = now.genre;
    el("nowPriority").textContent = `Priority ${now.priorityScore} • ▲ ${now.upvotes}`;
    el("nowAddedBy").textContent = `Added by ${now.addedByName}`;
    el("elapsedLabel").textContent = formatSec(session.elapsedSec);
    el("durationLabel").textContent = formatSec(now.durationSec);
    const pct = Math.min(100, Math.round(((session.elapsedSec || 0) / Math.max(1, now.durationSec)) * 100));
    el("progressFill").style.width = `${pct}%`;
    vinyl.classList.toggle("spinning", Boolean(session.playing));

    const art = now.artworkUrl || session.nowPlayingArtworkUrl || "";
    if (art) {
      nowArt.src = art;
      nowArt.classList.remove("hidden");
      vinylCore.classList.add("hidden");
    } else {
      nowArt.classList.add("hidden");
      vinylCore.classList.remove("hidden");
    }

    const prov = now.provider || session.playbackProvider || "BUZZBEAT_CATALOG";
    providerBadge.textContent = providerLabel(prov);
    providerBadge.classList.remove("hidden");

    const nowFaved = cloudFavoritesMap.has(now.id);
    el("nowFavBtn").textContent = nowFaved ? "★ Favorited" : "☆ Favorite";
    el("nowFavBtn").classList.toggle("btn-fav-active", nowFaved);
  } else {
    el("playbackBadge").textContent = "IDLE";
    el("nowTitle").textContent = "Queue is empty";
    el("nowArtist").textContent = "Submit a song below to kick off playback";
    el("nowGenre").textContent = "—";
    el("nowPriority").textContent = "Priority 0";
    el("nowAddedBy").textContent = "";
    el("elapsedLabel").textContent = "00:00";
    el("durationLabel").textContent = "00:00";
    el("progressFill").style.width = "0%";
    vinyl.classList.remove("spinning");
    nowArt.classList.add("hidden");
    vinylCore.classList.remove("hidden");
    providerBadge.classList.add("hidden");
    el("nowFavBtn").textContent = "☆ Favorite";
    el("nowFavBtn").classList.remove("btn-fav-active");
  }

  const allQueue = session.queue || [];
  const queue = queueFavoritesOnly
    ? allQueue.filter((t) => cloudFavoritesMap.has(t.id))
    : allQueue;
  el("queueCountBadge").textContent = queueFavoritesOnly
    ? `${queue.length}/${allQueue.length} favs`
    : `${allQueue.length} queued`;
  const queueList = el("queueList");
  if (queue.length === 0) {
    queueList.innerHTML = queueFavoritesOnly
      ? `<p class="muted small">No favorite songs currently in this queue. Click ★ Favs Only again to show all.</p>`
      : `<p class="muted small">No upcoming tracks in queue yet. Add a song to vote!</p>`;
  } else {
    queueList.innerHTML = queue.map((track, idx) => {
      const up = Number(track.upvotes) || 0;
      const down = Number(track.downvotes) || 0;
      const net = track.netVotes !== undefined ? Number(track.netVotes) : (up - down);
      const viewerVote = track.viewerVote !== undefined ? track.viewerVote : (track.viewerHasVoted ? 1 : 0);
      const isFav = cloudFavoritesMap.has(track.id);
      return `
      <div class="song-row">
        <div class="song-left">
          <div class="rank-num">#${idx + 1}</div>
          <div class="song-info">
            <div class="song-title">${escapeHtml(track.title)}</div>
            <div class="song-sub">
              <span>${escapeHtml(track.artist)}</span>
              <span>• ${escapeHtml(track.genre)}</span>
              <span>• ${formatSec(track.durationSec)}</span>
              <span>• Net ${net >= 0 ? "+" + net : net} (▲${up} / ▼${down})</span>
              <span>• by ${escapeHtml(track.addedByName)}</span>
            </div>
          </div>
        </div>
        <div class="vote-cluster">
          <button class="fav-btn ${isFav ? "faved" : ""}" data-fav-song="${escapeHtml(track.id)}" type="button" title="${isFav ? "Remove from Favorites" : "Add to Favorites"}">${isFav ? "★" : "☆"}</button>
          <button class="upvote-btn ${viewerVote === 1 ? "voted" : ""}" data-vote-song="${escapeHtml(track.id)}" data-vote-dir="1" type="button" title="Upvote">
            ▲ <span>${up}</span>
          </button>
          <button class="upvote-btn downvote-btn ${viewerVote === -1 ? "voted-down" : ""}" data-vote-song="${escapeHtml(track.id)}" data-vote-dir="-1" type="button" title="Downvote">
            ▼ <span>${down}</span>
          </button>
        </div>
      </div>
    `;
    }).join("");
  }

  const genreVotes = new Map((session.genreVotes || []).map((g) => [g.genre, g.votes]));
  for (const preset of GENRE_PRESETS) {
    if (!genreVotes.has(preset)) genreVotes.set(preset, 0);
  }
  const sortedGenres = [...genreVotes.entries()].sort((a, b) => b[1] - a[1]);
  const maxVotes = Math.max(1, ...sortedGenres.map(([, v]) => v));
  el("genreVoteGrid").innerHTML = sortedGenres.map(([genre, votes]) => `
    <button class="genre-card" data-genre-vote="${escapeHtml(genre)}" type="button">
      <div class="genre-top">
        <span>${escapeHtml(genre)}</span>
        <span class="mono">${votes}</span>
      </div>
      <div class="genre-bar"><span style="width:${Math.round((votes / maxVotes) * 100)}%"></span></div>
    </button>
  `).join("");

  const history = session.history || [];
  el("historyCountBadge").textContent = `${history.length} tracks`;
  el("historyList").innerHTML = history.length === 0
    ? `<p class="muted small">Tracks move here once finished.</p>`
    : history.map((track) => {
      const isFav = cloudFavoritesMap.has(track.id);
      return `
      <div class="song-row">
        <div class="song-info">
          <div class="song-title">${escapeHtml(track.title)}</div>
          <div class="song-sub"><span>${escapeHtml(track.artist)}</span><span>• ${escapeHtml(track.genre)}</span><span>• ▲ ${track.upvotes} / ▼ ${track.downvotes || 0}</span></div>
        </div>
        <div class="vote-cluster">
          <button class="fav-btn ${isFav ? "faved" : ""}" data-fav-song="${escapeHtml(track.id)}" type="button" title="Save to Favorites">${isFav ? "★" : "☆"}</button>
          <span class="tag">Played</span>
        </div>
      </div>
    `;
    }).join("");
}

// --- Java Mode Connection ---
async function loadJavaSessionsList() {
  try {
    const data = await apiFetch("/api/sessions");
    const sessions = data.sessions || [];
    el("sessionList").innerHTML = sessions.map((s) => `
      <button type="button" class="session-chip ${s.sessionId === activeSessionId ? "active" : ""}" data-session-id="${escapeHtml(s.sessionId)}">
        <div class="chip-title">${escapeHtml(s.name)} (${escapeHtml(s.sessionId)})</div>
        <div class="chip-meta">${escapeHtml(s.moodDisplayName)} • ${s.queuedCount} queued • ${escapeHtml(s.formattedTotalDuration)}</div>
      </button>
    `).join("");
    el("javaStatusPill").textContent = "☕ Java Engine: Online";
    el("javaStatusPill").className = "pill pill-live";
  } catch (_) {
    el("javaStatusPill").textContent = "☕ Java Engine: Offline";
    el("javaStatusPill").className = "pill pill-warn";
  }
}

function connectJavaSessionStream(sessionId) {
  activeSessionId = sessionId.toUpperCase();
  if (eventSource) {
    eventSource.close();
  }
  const uidParam = currentUser ? `&uid=${encodeURIComponent(currentUser.uid)}` : "";
  eventSource = new EventSource(`/api/events?sessionId=${encodeURIComponent(activeSessionId)}${uidParam}`);
  eventSource.addEventListener("session", (evt) => {
    const payload = JSON.parse(evt.data);
    renderSession(payload);
    roomAudioEngine.syncWithRoom(payload);
  });
  eventSource.onerror = () => {
    el("javaStatusPill").textContent = "☕ Java Engine: Reconnecting…";
    el("javaStatusPill").className = "pill pill-warn";
  };
  eventSource.onopen = () => {
    el("javaStatusPill").textContent = "☕ Java Engine: Live SSE";
    el("javaStatusPill").className = "pill pill-live";
  };
  loadJavaSessionsList();
}

function connectActiveSession(sessionId) {
  if (backendMode === "java") {
    connectJavaSessionStream(sessionId);
  } else {
    subscribeCloudMode(sessionId);
  }
}

function requireSignedIn() {
  if (!currentUser) {
    showToast("Please sign in first using Email/Password or Google Sign-In.");
    el("authCard").scrollIntoView({ behavior: "smooth" });
    return false;
  }
  return true;
}

// --- Event Bindings ---
el("tabSignIn").addEventListener("click", () => {
  authMode = "signin";
  el("tabSignIn").classList.add("active");
  el("tabSignUp").classList.remove("active");
  el("displayNameField").classList.add("hidden");
  el("emailAuthSubmit").textContent = "Sign In with Email";
});

el("tabSignUp").addEventListener("click", () => {
  authMode = "signup";
  el("tabSignUp").classList.add("active");
  el("tabSignIn").classList.remove("active");
  el("displayNameField").classList.remove("hidden");
  el("emailAuthSubmit").textContent = "Create Account";
});

el("emailAuthForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errBox = el("authError");
  errBox.classList.add("hidden");
  const email = el("authEmail").value.trim();
  const password = el("authPassword").value;
  const displayName = el("authDisplayName").value.trim();

  try {
    if (authMode === "signup") {
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      if (displayName) {
        await updateProfile(cred.user, { displayName });
        renderAuth(cred.user);
        syncUserToFirestore(cred.user);
      }
      showToast(`Welcome, ${displayName || email}!`);
    } else {
      await signInWithEmailAndPassword(auth, email, password);
      showToast("Signed in with Email/Password!");
    }
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove("hidden");
  }
});

el("googleSignInBtn").addEventListener("click", async () => {
  const errBox = el("authError");
  errBox.classList.add("hidden");
  try {
    await signInWithPopup(auth, googleProvider);
    showToast("Signed in with Google!");
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove("hidden");
  }
});

el("signOutBtn").addEventListener("click", async () => {
  roomAudioEngine.setEnabled(false);
  el("audioSynthBtn").textContent = "🔇 Room Audio: Off";
  updatePlaybackHint("");
  if (currentUser && currentPresenceRoomId) {
    const uid = currentUser.uid;
    const prevRoom = currentPresenceRoomId;
    currentPresenceRoomId = "";
    await removeRoomPresence(prevRoom, uid);
    await setDoc(doc(db, "users_public", uid), {
      uid,
      displayName: currentUser.displayName || (currentUser.email ? currentUser.email.split("@")[0] : "Party Friend"),
      photoURL: currentUser.photoURL || "",
      activeSessionId: "",
      activeSessionName: "",
      musicProvider: activeMusicProviderKey(),
      updatedAt: serverTimestamp()
    }, { merge: true }).catch(() => {});
  }
  await signOut(auth);
});

el("activeUsersStrip").addEventListener("click", (e) => {
  if (e.target.closest("[data-scroll-members]")) {
    el("roomMembersCard").scrollIntoView({ behavior: "smooth" });
  }
});

window.addEventListener("pagehide", () => {
  if (currentUser && currentPresenceRoomId) {
    removeRoomPresence(currentPresenceRoomId, currentUser.uid);
  }
});
el("openAuthBtn").addEventListener("click", () => el("authCard").scrollIntoView({ behavior: "smooth" }));

// Music Provider Modal
el("openMusicModalBtn").addEventListener("click", () => {
  renderMusicProvidersUi();
  el("musicModalFeedback").classList.add("hidden");
  el("musicModal").classList.remove("hidden");
});
el("closeMusicModalBtn").addEventListener("click", () => el("musicModal").classList.add("hidden"));
el("musicModal").addEventListener("click", (e) => {
  if (e.target === el("musicModal")) el("musicModal").classList.add("hidden");
});

el("connectSpotifyBtn").addEventListener("click", async () => {
  const fb = el("musicModalFeedback");
  fb.classList.add("hidden");
  try {
    await startSpotifyConnect(el("spotifyClientIdInput").value);
  } catch (err) {
    fb.textContent = err.message;
    fb.className = "feedback error";
    fb.classList.remove("hidden");
  }
});

el("disconnectSpotifyBtn").addEventListener("click", () => {
  disconnectSpotify();
  renderMusicProvidersUi();
  if (currentUser) upsertRoomPresence(activeSessionId);
  showToast("Disconnected Spotify account.");
});

el("connectAppleBtn").addEventListener("click", async () => {
  const fb = el("musicModalFeedback");
  fb.classList.add("hidden");
  try {
    await connectAppleMusic(el("appleDevTokenInput").value);
    renderMusicProvidersUi();
    if (currentUser) upsertRoomPresence(activeSessionId);
    fb.textContent = "Apple Music connected!";
    fb.className = "feedback ok";
    fb.classList.remove("hidden");
  } catch (err) {
    fb.textContent = err.message;
    fb.className = "feedback error";
    fb.classList.remove("hidden");
  }
});

el("disconnectAppleBtn").addEventListener("click", async () => {
  await disconnectAppleMusic();
  renderMusicProvidersUi();
  if (currentUser) upsertRoomPresence(activeSessionId);
  showToast("Disconnected Apple Music.");
});

// Room Audio Toggle & Volume
el("audioSynthBtn").addEventListener("click", () => {
  const next = !roomAudioEngine.enabled;
  roomAudioEngine.setEnabled(next);
  el("audioSynthBtn").textContent = next ? "🔊 Room Audio: Live" : "🔇 Room Audio: Off";
  if (next && currentSessionData) {
    roomAudioEngine.syncWithRoom(currentSessionData, updatePlaybackHint);
    showToast("Synced with host's room audio!");
  } else {
    updatePlaybackHint("");
  }
});

el("roomVolume").addEventListener("input", (e) => {
  roomAudioEngine.setVolume(e.target.value);
});

// Catalog Search
el("catalogSearchForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = el("catalogSearchInput").value.trim();
  if (!q) return;
  const box = el("catalogResults");
  box.innerHTML = `<p class="muted small">Searching Spotify &amp; Apple Music catalog…</p>`;
  box.classList.remove("hidden");

  lastCatalogResults = await searchCatalogTracks(q);
  if (lastCatalogResults.length === 0) {
    box.innerHTML = `<p class="muted small">No matching catalog tracks found. You can still enter song details manually below.</p>`;
    return;
  }

  box.innerHTML = lastCatalogResults.map((item, idx) => `
    <div class="catalog-row">
      <div class="catalog-left">
        <img class="catalog-art" src="${escapeHtml(item.artworkUrl)}" alt="" />
        <div class="song-info">
          <div class="song-title">${escapeHtml(item.title)}</div>
          <div class="song-sub">
            <span>${escapeHtml(item.artist)}</span>
            <span>• ${escapeHtml(item.genre)}</span>
            <span>• ${formatSec(item.durationSec)}</span>
            <span>• ${item.isFullStream ? "Full Track" : "30s Preview"}</span>
          </div>
        </div>
      </div>
      <button class="btn btn-secondary btn-sm" type="button" data-pick-catalog="${idx}">Use Track</button>
    </div>
  `).join("");
});

el("catalogResults").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-pick-catalog]");
  if (!btn) return;
  const item = lastCatalogResults[Number(btn.dataset.pickCatalog)];
  if (!item) return;

  el("songTitle").value = item.title;
  el("songArtist").value = item.artist;
  el("songDuration").value = formatSec(item.durationSec);
  el("songAudioUrl").value = item.audioUrl || "";
  el("songArtworkUrl").value = item.artworkUrl || "";
  el("songExternalUri").value = item.externalUri || "";
  el("songProvider").value = item.provider || "BUZZBEAT_CATALOG";

  const genreSelect = el("songGenre");
  const matchedOption = [...genreSelect.options].find((o) => o.value.toLowerCase() === item.genre.toLowerCase());
  if (matchedOption) genreSelect.value = matchedOption.value;

  el("catalogResults").classList.add("hidden");
  showToast(`Loaded "${item.title}" (${providerLabel(item.provider)}) — click Submit Track!`);
});

// Sessions Create / Join / Reveal / Delete
el("toggleNewSessionBtn").addEventListener("click", () => {
  el("newSessionForm").classList.toggle("hidden");
});

el("toggleJoinCodeBtn").addEventListener("click", () => {
  const inp = el("joinCodeInput");
  inp.type = inp.type === "password" ? "text" : "password";
});

el("revealRoomCodeBtn").addEventListener("click", async () => {
  if (!requireSignedIn() || !currentSessionData) return;
  if (hostCodeVisible) {
    hostCodeVisible = false;
    renderSession(currentSessionData);
    return;
  }
  try {
    if (backendMode === "java") {
      revealedHostCode = currentSessionData.sessionId;
    } else {
      const secretSnap = await getDoc(doc(db, "sessions", activeSessionId, "secrets", "joinCode"));
      revealedHostCode = secretSnap.exists() ? secretSnap.data().code : activeSessionId;
    }
    hostCodeVisible = true;
    renderSession(currentSessionData);
  } catch (err) {
    showToast(err.message);
  }
});

el("copyRoomCodeBtn").addEventListener("click", async () => {
  if (!requireSignedIn() || !currentSessionData) return;
  try {
    if (!revealedHostCode) {
      if (backendMode === "java") {
        revealedHostCode = currentSessionData.sessionId;
      } else {
        const secretSnap = await getDoc(doc(db, "sessions", activeSessionId, "secrets", "joinCode"));
        revealedHostCode = secretSnap.exists() ? secretSnap.data().code : activeSessionId;
      }
    }
    await navigator.clipboard.writeText(revealedHostCode);
    showToast("Private room code copied to clipboard!");
  } catch (err) {
    showToast("Could not copy code automatically.");
  }
});

el("deleteRoomBtn").addEventListener("click", () => {
  el("deleteRoomBtn").classList.add("hidden");
  el("deleteConfirmWrap").classList.remove("hidden");
});

el("cancelDeleteRoomBtn").addEventListener("click", () => {
  el("deleteConfirmWrap").classList.add("hidden");
  el("deleteRoomBtn").classList.remove("hidden");
});

el("leaveRoomBtn").addEventListener("click", async () => {
  if (!requireSignedIn() || !activeSessionId) return;
  const leavingId = activeSessionId;
  const leavingName = currentSessionData?.name || "room";
  const isHostLeaving = currentSessionData?.hostUid === currentUser.uid;
  try {
    roomAudioEngine.setEnabled(false);
    el("audioSynthBtn").textContent = "🔇 Room Audio: Off";
    updatePlaybackHint("");

    if (backendMode === "java") {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      activeSessionId = "";
      renderEmptyDeckState();
    } else {
      await deleteDoc(doc(db, "sessions", leavingId, "members", currentUser.uid)).catch(() => {});
      if (!isHostLeaving) {
        await deleteDoc(doc(db, "users_private", currentUser.uid, "joinedRooms", leavingId)).catch(() => {});
        cloudJoinedRoomsSet.delete(leavingId);
      }
      await setDoc(doc(db, "users_public", currentUser.uid), {
        uid: currentUser.uid,
        displayName: currentUser.displayName || (currentUser.email ? currentUser.email.split("@")[0] : "Party Friend"),
        photoURL: currentUser.photoURL || "",
        activeSessionId: "",
        activeSessionName: "",
        musicProvider: activeMusicProviderKey(),
        updatedAt: serverTimestamp()
      }, { merge: true }).catch(() => {});

      subscribeCloudMode("");
    }
    showToast(`Left "${leavingName}"`);
  } catch (err) {
    showToast(err.message);
  }
});

el("confirmDeleteRoomBtn").addEventListener("click", async () => {
  if (!requireSignedIn() || !currentSessionData) return;
  const targetId = activeSessionId;
  const targetName = currentSessionData.name || "Room";
  try {
    if (backendMode === "java") {
      await apiFetch(`/api/sessions/${encodeURIComponent(targetId)}`, { method: "DELETE" });
      await loadJavaSessionsList();
      const firstChip = document.querySelector("#sessionList [data-session-id]");
      if (firstChip) {
        connectActiveSession(firstChip.dataset.sessionId);
      }
    } else {
      // Delete subcollection documents while parent session still exists for host checks
      const subcollections = ["songs", "votes", "genreVotes", "members", "secrets"];
      for (const sub of subcollections) {
        const snap = await getDocs(collection(db, "sessions", targetId, sub));
        if (!snap.empty) {
          const batch = writeBatch(db);
          snap.forEach((d) => batch.delete(d.ref));
          await batch.commit();
        }
      }
      await deleteDoc(doc(db, "users_private", currentUser.uid, "joinedRooms", targetId)).catch(() => {});
      await deleteDoc(doc(db, "sessions", targetId));

      sessionsMap.delete(targetId);
      cloudJoinedRoomsSet.delete(targetId);

      const nextVisible = [...sessionsMap.values()].filter((s) =>
        !s.isPrivate || s.hostUid === currentUser.uid || cloudJoinedRoomsSet.has(s.sessionId)
      );
      if (nextVisible.length > 0) {
        connectActiveSession(nextVisible[0].sessionId);
      } else {
        subscribeCloudMode("");
      }
    }
    el("deleteConfirmWrap").classList.add("hidden");
    el("deleteRoomBtn").classList.remove("hidden");
    showToast(`Deleted room "${targetName}"`);
  } catch (err) {
    showToast(err.message);
  }
});

el("newSessionForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!requireSignedIn()) return;
  try {
    const name = el("newSessionName").value.trim();
    const rawCode = el("newSessionCode").value.trim();
    const mood = el("newSessionMood").value;
    const isPrivate = el("newSessionPrivate").checked;

    if (backendMode === "java") {
      const created = await apiFetch("/api/sessions", {
        method: "POST",
        body: JSON.stringify({ name, sessionId: rawCode, mood })
      });
      await syncSessionToFirestore(created);
      connectActiveSession(created.sessionId);
      showToast(`Created room "${created.name}"`);
    } else {
      const joinCode = (rawCode || generatePrivateJoinCode())
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, "");
      if (joinCode.length < 3 || joinCode.length > 32) {
        throw new Error("Private room code must be 3-32 alphanumeric characters.");
      }
      const codeHash = await sha256Hex(joinCode);
      const duplicateCheck = await getDocs(query(collection(db, "sessions"), where("codeHash", "==", codeHash)));
      if (!duplicateCheck.empty) {
        throw new Error("That private room code is already in use. Please pick another.");
      }

      const docId = generateOpaqueRoomId();
      await setDoc(doc(db, "sessions", docId), {
        sessionId: docId,
        name,
        mood,
        isPrivate,
        codeHash,
        hostUid: currentUser.uid,
        hostName: currentUser.displayName || "BuzzBeat DJ",
        isActive: true,
        playing: false,
        nowPlayingStartedAtMs: 0,
        nowPlayingSongId: "",
        nowPlayingTitle: "",
        nowPlayingArtist: "",
        nowPlayingGenre: "",
        nowPlayingDurationSec: 0,
        nowPlayingAudioUrl: "",
        nowPlayingArtworkUrl: "",
        nowPlayingExternalUri: "",
        playbackProvider: activeMusicProviderKey(),
        playbackUpdatedByUid: currentUser.uid,
        totalDurationSec: 0,
        updatedAt: serverTimestamp()
      });
      await setDoc(doc(db, "sessions", docId, "secrets", "joinCode"), {
        code: joinCode,
        updatedAt: serverTimestamp()
      });
      await recordJoinedRoom(docId, name);
      revealedHostCode = joinCode;
      hostCodeVisible = false;
      connectActiveSession(docId);
      showToast(`Created ${isPrivate ? "private " : ""}room "${name}"`);
    }
    el("newSessionForm").reset();
    el("newSessionPrivate").checked = true;
    el("newSessionForm").classList.add("hidden");
  } catch (err) {
    showToast(err.message);
  }
});

el("joinSessionBtn").addEventListener("click", async () => {
  const code = el("joinCodeInput").value.trim().toUpperCase();
  if (!code) return;
  try {
    if (backendMode === "java") {
      await apiFetch(`/api/sessions/${encodeURIComponent(code)}`);
      connectActiveSession(code);
      showToast("Joined room!");
    } else {
      if (!requireSignedIn()) return;
      const hash = await sha256Hex(code);
      const qSnap = await getDocs(query(collection(db, "sessions"), where("codeHash", "==", hash)));
      let targetSession = null;
      if (!qSnap.empty) {
        targetSession = qSnap.docs[0].data();
      } else {
        const legacySnap = await getDoc(doc(db, "sessions", code));
        if (legacySnap.exists()) {
          targetSession = legacySnap.data();
        }
      }
      if (!targetSession) {
        throw new Error("Invalid private room code or room no longer exists.");
      }
      await recordJoinedRoom(targetSession.sessionId, targetSession.name);
      el("joinCodeInput").value = "";
      connectActiveSession(targetSession.sessionId);
      showToast(`Joined "${targetSession.name}"!`);
    }
  } catch (err) {
    showToast(err.message);
  }
});

el("sessionList").addEventListener("click", (e) => {
  const chip = e.target.closest("[data-session-id]");
  if (!chip) return;
  connectActiveSession(chip.dataset.sessionId);
});

el("moodButtons").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-mood]");
  if (!btn || !requireSignedIn()) return;
  const newMood = btn.dataset.mood;
  try {
    if (backendMode === "java") {
      const updated = await apiFetch(`/api/sessions/${encodeURIComponent(activeSessionId)}/mood`, {
        method: "POST",
        body: JSON.stringify({ mood: newMood })
      });
      renderSession(updated);
      await syncSessionToFirestore(updated);
      showToast(`Mood switched to ${updated.moodDisplayName}`);
    } else {
      await updateDoc(doc(db, "sessions", activeSessionId), {
        mood: newMood,
        updatedAt: serverTimestamp()
      });
      showToast(`Mood switched to ${(MOOD_META[newMood] || MOOD_META.PARTY_HYPE).displayName}`);
    }
  } catch (err) {
    showToast(err.message);
  }
});

el("playPauseBtn").addEventListener("click", async () => {
  if (!requireSignedIn()) return;
  if (currentSessionData && currentSessionData.hostUid !== "system" && currentSessionData.hostUid !== currentUser.uid) {
    showToast("Only the room host can pause or play tracks.");
    return;
  }
  try {
    if (backendMode === "java") {
      const updated = await apiFetch(`/api/sessions/${encodeURIComponent(activeSessionId)}/player`, {
        method: "POST",
        body: JSON.stringify({ action: "toggle" })
      });
      renderSession(updated);
    } else if (cloudSessionDoc) {
      const view = buildCloudSessionView();
      if (!view?.nowPlaying && view?.queue?.length) {
        await advanceCloudTrackIfNeeded(true);
      } else if (view?.nowPlaying) {
        const nextPlaying = !cloudSessionDoc.playing;
        const nextStartMs = nextPlaying
          ? Date.now() - (view.elapsedSec * 1000)
          : cloudSessionDoc.nowPlayingStartedAtMs;
        await updateDoc(doc(db, "sessions", activeSessionId), {
          playing: nextPlaying,
          nowPlayingStartedAtMs: nextStartMs,
          playbackUpdatedByUid: currentUser.uid,
          updatedAt: serverTimestamp()
        });
      }
    }
  } catch (err) {
    showToast(err.message);
  }
});

el("skipNextBtn").addEventListener("click", async () => {
  if (!requireSignedIn()) return;
  if (currentSessionData && currentSessionData.hostUid !== "system" && currentSessionData.hostUid !== currentUser.uid) {
    showToast("Only the room host can skip or change tracks.");
    return;
  }
  try {
    if (backendMode === "java") {
      const updated = await apiFetch(`/api/sessions/${encodeURIComponent(activeSessionId)}/player`, {
        method: "POST",
        body: JSON.stringify({ action: "next" })
      });
      renderSession(updated);
      await syncSessionToFirestore(updated);
    } else {
      await advanceCloudTrackIfNeeded(true);
    }
  } catch (err) {
    showToast(err.message);
  }
});

// Add Song (shared by form and Favorites + Queue)
el("findOnYouTubeBtn").addEventListener("click", () => {
  const title = el("songTitle").value.trim();
  const artist = el("songArtist").value.trim();
  const q = `${title} ${artist}`.trim() || el("catalogSearchInput").value.trim() || "music";
  window.open(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, "_blank", "noopener");
});

async function submitTrackToActiveSession({
  title,
  artist,
  durationSec,
  genre,
  mood,
  audioUrl = "",
  artworkUrl = "",
  externalUri = "",
  provider = ""
}) {
  const chosenProvider = provider || activeMusicProviderKey();
  if (!activeSessionId || activeSessionId === "NONE") {
    throw new Error("Join or select a room before submitting a song.");
  }
  if (backendMode === "java") {
    const data = await apiFetch(`/api/sessions/${encodeURIComponent(activeSessionId)}/songs`, {
      method: "POST",
      body: JSON.stringify({ title, artist, durationSec, genre, mood })
    });
    renderSession(data.session);
    await syncSessionToFirestore(data.session);
    await syncSongToFirestore(activeSessionId, data.added, true);
    loadJavaSessionsList();
    return;
  }

  const songId = normalizedSongKey(title, artist);
  if (songId.startsWith("__") || songId.endsWith("__")) {
    throw new Error("Song title and artist must include alphanumeric characters.");
  }
  const songRef = doc(db, "sessions", activeSessionId, "songs", songId);
  const genreKey = slugify(genre);
  const genreRef = doc(db, "sessions", activeSessionId, "genreVotes", genreKey);
  const sessionRef = doc(db, "sessions", activeSessionId);

  await runTransaction(db, async (tx) => {
    const existingSong = await tx.get(songRef);
    if (existingSong.exists() && existingSong.data().status !== "PLAYED") {
      const ex = existingSong.data();
      throw new Error(`Duplicate prevented: '${ex.title}' by ${ex.artist} is already in this session.`);
    }
    const sessionSnap = await tx.get(sessionRef);
    if (!sessionSnap.exists()) {
      throw new Error("Session does not exist.");
    }
    const sData = sessionSnap.data();
    const genreSnap = await tx.get(genreRef);
    const nextGenreVotes = (genreSnap.exists() ? (genreSnap.data().votes || 0) : 0) + 1;

    const shouldPlayNow = !sData.nowPlayingSongId && sData.hostUid === currentUser.uid;
    const tempMap = new Map([[genre.toLowerCase(), nextGenreVotes]]);
    const priorityScore = computePriority({ genre, mood, upvotes: 1, downvotes: 0 }, sData.mood, tempMap);

    tx.set(songRef, {
      id: songId,
      title,
      artist,
      genre,
      mood,
      durationSec,
      upvotes: 1,
      downvotes: 0,
      priorityScore,
      status: shouldPlayNow ? "PLAYING" : "QUEUED",
      addedByUid: currentUser.uid,
      addedByName: currentUser.displayName || "DJ Friend",
      provider: chosenProvider,
      audioUrl,
      artworkUrl,
      externalUri,
      createdAt: serverTimestamp()
    });

    tx.set(doc(db, "sessions", activeSessionId, "votes", `${currentUser.uid}_${songId}`), {
      uid: currentUser.uid,
      songId,
      direction: 1,
      createdAt: serverTimestamp()
    });

    tx.set(genreRef, {
      genre,
      votes: nextGenreVotes,
      updatedAt: serverTimestamp()
    });

    const nextTotal = (sData.totalDurationSec || 0) + durationSec;
    if (shouldPlayNow) {
      tx.update(sessionRef, {
        playing: true,
        nowPlayingStartedAtMs: Date.now(),
        nowPlayingSongId: songId,
        nowPlayingTitle: title,
        nowPlayingArtist: artist,
        nowPlayingGenre: genre,
        nowPlayingDurationSec: durationSec,
        nowPlayingAudioUrl: audioUrl,
        nowPlayingArtworkUrl: artworkUrl,
        nowPlayingExternalUri: externalUri,
        playbackProvider: chosenProvider,
        playbackUpdatedByUid: currentUser.uid,
        totalDurationSec: nextTotal,
        updatedAt: serverTimestamp()
      });
    } else {
      tx.update(sessionRef, {
        totalDurationSec: nextTotal,
        updatedAt: serverTimestamp()
      });
    }
  });
}

el("addSongForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!requireSignedIn()) return;
  const feedback = el("songFeedback");
  feedback.classList.add("hidden");
  try {
    const title = el("songTitle").value.trim();
    const artist = el("songArtist").value.trim();
    const durationSec = parseDurationInput(el("songDuration").value);
    const genre = el("songGenre").value;
    const mood = el("songMood").value;
    const mediaUrl = el("songMediaUrl").value.trim();
    let audioUrl = el("songAudioUrl").value.trim();
    const artworkUrl = el("songArtworkUrl").value.trim();
    let externalUri = el("songExternalUri").value.trim();
    const provider = el("songProvider").value || activeMusicProviderKey();

    if (mediaUrl) {
      const ytId = extractYouTubeId(mediaUrl);
      if (ytId) {
        externalUri = `yt:${ytId}`;
      } else if (/^https?:\/\//i.test(mediaUrl)) {
        audioUrl = mediaUrl;
      } else {
        throw new Error("Enter a valid YouTube link or http/https audio URL.");
      }
    }

    await submitTrackToActiveSession({
      title,
      artist,
      durationSec,
      genre,
      mood,
      audioUrl,
      artworkUrl,
      externalUri,
      provider
    });

    el("songTitle").value = "";
    el("songArtist").value = "";
    el("songMediaUrl").value = "";
    el("songAudioUrl").value = "";
    el("songArtworkUrl").value = "";
    el("songExternalUri").value = "";
    feedback.textContent = `Added "${title}" to the room queue!`;
    feedback.className = "feedback ok";
    feedback.classList.remove("hidden");
  } catch (err) {
    feedback.textContent = err.message;
    feedback.className = "feedback error";
    feedback.classList.remove("hidden");
  }
});

// Upvote, Downvote, Favorite & Quick-Filter
el("nowFavBtn").addEventListener("click", () => {
  if (currentSessionData?.nowPlaying) {
    toggleFavoriteTrack(currentSessionData.nowPlaying);
  }
});

el("queueFavFilterBtn").addEventListener("click", () => {
  queueFavoritesOnly = !queueFavoritesOnly;
  el("queueFavFilterBtn").classList.toggle("btn-fav-active", queueFavoritesOnly);
  if (currentSessionData) renderSession(currentSessionData);
});

el("favoritesSearchInput").addEventListener("input", (e) => {
  favoritesSearchQuery = e.target.value;
  renderFavorites();
});

el("favoritesList").addEventListener("click", async (e) => {
  const removeBtn = e.target.closest("[data-remove-fav]");
  if (removeBtn) {
    const fav = cloudFavoritesMap.get(removeBtn.dataset.removeFav);
    if (fav) await toggleFavoriteTrack(fav);
    return;
  }
  const queueBtn = e.target.closest("[data-queue-fav]");
  if (queueBtn && requireSignedIn()) {
    const fav = cloudFavoritesMap.get(queueBtn.dataset.queueFav);
    if (!fav) return;
    try {
      await submitTrackToActiveSession(fav);
      showToast(`Queued favorite "${fav.title}"!`);
    } catch (err) {
      showToast(err.message);
    }
  }
});

el("historyList").addEventListener("click", (e) => {
  const favBtn = e.target.closest("[data-fav-song]");
  if (!favBtn) return;
  const track = (currentSessionData?.history || []).find((t) => t.id === favBtn.dataset.favSong);
  if (track) toggleFavoriteTrack(track);
});

el("queueList").addEventListener("click", async (e) => {
  const favBtn = e.target.closest("[data-fav-song]");
  if (favBtn) {
    const track = (currentSessionData?.queue || []).find((t) => t.id === favBtn.dataset.favSong);
    if (track) await toggleFavoriteTrack(track);
    return;
  }

  const btn = e.target.closest("[data-vote-song]");
  if (!btn || !requireSignedIn()) return;
  const songId = btn.dataset.voteSong;
  const dir = Number(btn.dataset.voteDir || 1) < 0 ? -1 : 1;
  try {
    if (backendMode === "java") {
      const data = await apiFetch(`/api/sessions/${encodeURIComponent(activeSessionId)}/vote`, {
        method: "POST",
        body: JSON.stringify({ songId, direction: dir })
      });
      renderSession(data.session);
      const updatedTrack = (data.session.queue || []).find((t) => t.id === songId);
      if (updatedTrack) {
        await syncSongToFirestore(activeSessionId, updatedTrack);
      }
    } else {
      const voteRef = doc(db, "sessions", activeSessionId, "votes", `${currentUser.uid}_${songId}`);
      const songRef = doc(db, "sessions", activeSessionId, "songs", songId);
      await runTransaction(db, async (tx) => {
        const songSnap = await tx.get(songRef);
        if (!songSnap.exists()) throw new Error("Song not found.");
        const song = songSnap.data();
        const voteSnap = await tx.get(voteRef);
        const prevDir = voteSnap.exists() ? (voteSnap.data().direction === -1 ? -1 : 1) : 0;

        let nextUpvotes = Number(song.upvotes) || 0;
        let nextDownvotes = Number(song.downvotes) || 0;

        if (prevDir === dir) {
          tx.delete(voteRef);
          if (dir === 1) nextUpvotes = Math.max(0, nextUpvotes - 1);
          else nextDownvotes = Math.max(0, nextDownvotes - 1);
        } else if (prevDir === 0) {
          tx.set(voteRef, {
            uid: currentUser.uid,
            songId,
            direction: dir,
            createdAt: serverTimestamp()
          });
          if (dir === 1) nextUpvotes += 1;
          else nextDownvotes += 1;
        } else {
          tx.update(voteRef, { direction: dir });
          if (dir === 1) {
            nextUpvotes += 1;
            nextDownvotes = Math.max(0, nextDownvotes - 1);
          } else {
            nextDownvotes += 1;
            nextUpvotes = Math.max(0, nextUpvotes - 1);
          }
        }

        const gLookup = new Map();
        for (const g of cloudGenreVotes.values()) gLookup.set(g.genre.toLowerCase(), g.votes);
        const nextPriority = computePriority(
          { ...song, upvotes: nextUpvotes, downvotes: nextDownvotes },
          cloudSessionDoc?.mood || "PARTY_HYPE",
          gLookup
        );
        tx.update(songRef, {
          upvotes: nextUpvotes,
          downvotes: nextDownvotes,
          priorityScore: nextPriority
        });
      });
    }
  } catch (err) {
    showToast(err.message);
  }
});

el("genreVoteGrid").addEventListener("click", async (e) => {
  const card = e.target.closest("[data-genre-vote]");
  if (!card || !requireSignedIn()) return;
  const genre = card.dataset.genreVote;
  try {
    if (backendMode === "java") {
      const data = await apiFetch(`/api/sessions/${encodeURIComponent(activeSessionId)}/genre-vote`, {
        method: "POST",
        body: JSON.stringify({ genre })
      });
      renderSession(data.session);
      showToast(`Boosted ${genre} (${data.votes} votes)`);
    } else {
      const genreRef = doc(db, "sessions", activeSessionId, "genreVotes", slugify(genre));
      const nextVotes = await runTransaction(db, async (tx) => {
        const snap = await tx.get(genreRef);
        const updated = (snap.exists() ? (snap.data().votes || 0) : 0) + 1;
        tx.set(genreRef, { genre, votes: updated, updatedAt: serverTimestamp() });
        return updated;
      });
      showToast(`Boosted ${genre} (${nextVotes} votes)`);
    }
  } catch (err) {
    showToast(err.message);
  }
});

// Room Members & Friend Request Actions
async function handleFriendAction(e) {
  const sendBtn = e.target.closest("[data-send-friend]");
  if (sendBtn && requireSignedIn()) {
    const toUid = sendBtn.dataset.sendFriend;
    const toName = sendBtn.dataset.friendName || "Friend";
    const pairId = friendshipPairId(currentUser.uid, toUid);
    const members = [currentUser.uid, toUid].sort();
    const myName = currentUser.displayName || (currentUser.email ? currentUser.email.split("@")[0] : "Party Friend");
    const roomName = currentSessionData?.name || activeSessionId;
    try {
      const ref = doc(db, "friendships", pairId);
      const existing = findFriendshipWith(toUid);
      if (!existing) {
        await setDoc(ref, {
          pairId,
          members,
          fromUid: currentUser.uid,
          toUid,
          fromName: myName,
          toName,
          status: "PENDING",
          roomId: activeSessionId,
          roomName,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
      } else if (existing.status === "DECLINED") {
        await updateDoc(ref, {
          fromUid: currentUser.uid,
          toUid,
          fromName: myName,
          toName,
          status: "PENDING",
          roomId: activeSessionId,
          roomName,
          updatedAt: serverTimestamp()
        });
      }
      showToast(`Friend request sent to ${toName}!`);
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  const acceptBtn = e.target.closest("[data-accept-friend]");
  if (acceptBtn && requireSignedIn()) {
    try {
      await updateDoc(doc(db, "friendships", acceptBtn.dataset.acceptFriend), {
        status: "ACCEPTED",
        updatedAt: serverTimestamp()
      });
      showToast("Friend request accepted!");
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  const declineBtn = e.target.closest("[data-decline-friend]");
  if (declineBtn && requireSignedIn()) {
    try {
      await updateDoc(doc(db, "friendships", declineBtn.dataset.declineFriend), {
        status: "DECLINED",
        updatedAt: serverTimestamp()
      });
      showToast("Friend request declined.");
    } catch (err) {
      showToast(err.message);
    }
    return;
  }

  const joinRoomBtn = e.target.closest("[data-join-friend-room]");
  if (joinRoomBtn && requireSignedIn()) {
    const roomId = joinRoomBtn.dataset.joinFriendRoom;
    await recordJoinedRoom(roomId, sessionsMap.get(roomId)?.name || "Friend's Room");
    connectActiveSession(roomId);
    showToast("Joined friend's room!");
  }
}

el("roomMembersList").addEventListener("click", handleFriendAction);
el("friendRequestsSection").addEventListener("click", handleFriendAction);
el("friendsList").addEventListener("click", handleFriendAction);

(async function init() {
  try {
    const spCallback = await handleSpotifyOAuthCallbackIfPresent();
    if (spCallback?.connected) {
      showToast("Spotify account connected!");
    }
  } catch (err) {
    showToast(err.message);
  }
  renderMusicProvidersUi();

  await detectBackendMode();
  onAuthStateChanged(auth, async (user) => {
    currentUser = user;
    renderAuth(user);
    if (user) {
      await syncUserToFirestore(user);
      subscribeFavorites(user);
      subscribeJoinedRooms(user);
      if (backendMode === "firebase") {
        await seedStarterCloudSessionsIfEmpty(user);
      }
    } else {
      clearFavoritesSubscription();
      clearJoinedRoomsSubscription();
      if (backendMode === "firebase") {
        clearCloudSubscriptions();
        clearFriendSubscriptions();
        if (unsubSessionsList) { unsubSessionsList(); unsubSessionsList = null; }
        seedingChecked = false;
      }
    }
    connectActiveSession(activeSessionId || "BUZZ-101");
  });
})();
