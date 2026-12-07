// Music Provider Integrations & Host-to-Room Synchronized Playback for BuzzBeat
// Supports:
//  1) Spotify OAuth 2.0 PKCE + Spotify Web Playback SDK (Full tracks with Spotify Premium)
//  2) Apple MusicKit JS (Full tracks with Apple Developer Token + Apple Music subscription)
//  3) YouTube IFrame Player API (Full tracks via YouTube URL/ID)
//  4) Audius Public Catalog (Free full-length streams, no key needed)
//  5) Apple/iTunes Public Catalog (30-second AAC previews — plays once without looping)

const STORAGE_KEYS = {
  spotifyClientId: "buzzbeat_spotify_client_id",
  spotifyToken: "buzzbeat_spotify_token",
  spotifyRefresh: "buzzbeat_spotify_refresh",
  spotifyExpiresAt: "buzzbeat_spotify_expires_at",
  spotifyVerifier: "buzzbeat_spotify_verifier",
  spotifyUser: "buzzbeat_spotify_user",
  appleDevToken: "buzzbeat_apple_dev_token",
  appleAuthorized: "buzzbeat_apple_authorized"
};

function loadScriptOnce(src, globalReadyCheck) {
  return new Promise((resolve, reject) => {
    if (globalReadyCheck && globalReadyCheck()) {
      resolve();
      return;
    }
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error(`Failed to load ${src}`)), { once: true });
      return;
    }
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
}

function base64UrlEncode(bytes) {
  let str = "";
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createPkceChallenge(verifier) {
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return base64UrlEncode(new Uint8Array(digest));
}

function randomVerifier(length = 64) {
  const arr = new Uint8Array(length);
  crypto.getRandomValues(arr);
  return base64UrlEncode(arr).slice(0, length);
}

export function extractYouTubeId(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  if (raw.startsWith("yt:")) return raw.slice(3).trim();
  try {
    const url = new URL(raw);
    if (url.hostname.includes("youtu.be")) {
      return url.pathname.replace(/^\/+/, "").split("/")[0];
    }
    if (url.hostname.includes("youtube.com")) {
      if (url.searchParams.get("v")) return url.searchParams.get("v");
      const parts = url.pathname.split("/").filter(Boolean);
      if ((parts[0] === "embed" || parts[0] === "shorts") && parts[1]) return parts[1];
    }
  } catch (_) {}
  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return raw;
  return "";
}

function isShortPreviewUrl(url) {
  const lower = String(url || "").toLowerCase();
  return lower.includes("mzstatic.com") || lower.includes("itunes.apple.com");
}

// =========================================================================
// Spotify OAuth PKCE + Web Playback SDK
// =========================================================================
export function getSpotifyState() {
  const token = localStorage.getItem(STORAGE_KEYS.spotifyToken) || "";
  const expiresAt = Number(localStorage.getItem(STORAGE_KEYS.spotifyExpiresAt) || 0);
  const clientId = localStorage.getItem(STORAGE_KEYS.spotifyClientId) || "";
  const userJson = localStorage.getItem(STORAGE_KEYS.spotifyUser);
  let user = null;
  try {
    user = userJson ? JSON.parse(userJson) : null;
  } catch (_) {}
  return {
    clientId,
    connected: Boolean(token && expiresAt > Date.now()),
    token,
    user
  };
}

export function saveSpotifyClientId(clientId) {
  localStorage.setItem(STORAGE_KEYS.spotifyClientId, String(clientId || "").trim());
}

export async function startSpotifyConnect(clientId) {
  const cleanId = String(clientId || "").trim();
  if (!cleanId) {
    throw new Error("Enter your Spotify App Client ID from developer.spotify.com/dashboard first.");
  }
  saveSpotifyClientId(cleanId);
  const verifier = randomVerifier(64);
  const challenge = await createPkceChallenge(verifier);
  sessionStorage.setItem(STORAGE_KEYS.spotifyVerifier, verifier);

  const redirectUri = `${window.location.origin}/`;
  const params = new URLSearchParams({
    client_id: cleanId,
    response_type: "code",
    redirect_uri: redirectUri,
    state: "buzzbeat_spotify_pkce",
    scope: "streaming user-read-email user-read-private user-read-playback-state user-modify-playback-state",
    code_challenge_method: "S256",
    code_challenge: challenge
  });
  window.location.assign(`https://accounts.spotify.com/authorize?${params.toString()}`);
}

export async function handleSpotifyOAuthCallbackIfPresent() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  const state = params.get("state");
  if (!code || state !== "buzzbeat_spotify_pkce") {
    return null;
  }

  const clientId = localStorage.getItem(STORAGE_KEYS.spotifyClientId) || "";
  const verifier = sessionStorage.getItem(STORAGE_KEYS.spotifyVerifier) || "";
  window.history.replaceState({}, document.title, window.location.pathname);

  if (!clientId || !verifier) {
    throw new Error("Missing Spotify PKCE verifier or Client ID. Please reconnect Spotify.");
  }

  const resp = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      grant_type: "authorization_code",
      code,
      redirect_uri: `${window.location.origin}/`,
      code_verifier: verifier
    })
  });
  const data = await resp.json();
  if (!resp.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || "Spotify token exchange failed.");
  }

  localStorage.setItem(STORAGE_KEYS.spotifyToken, data.access_token);
  if (data.refresh_token) {
    localStorage.setItem(STORAGE_KEYS.spotifyRefresh, data.refresh_token);
  }
  localStorage.setItem(STORAGE_KEYS.spotifyExpiresAt, String(Date.now() + (data.expires_in || 3600) * 1000));
  sessionStorage.removeItem(STORAGE_KEYS.spotifyVerifier);

  const meResp = await fetch("https://api.spotify.com/v1/me", {
    headers: { Authorization: `Bearer ${data.access_token}` }
  });
  if (meResp.ok) {
    const me = await meResp.json();
    localStorage.setItem(STORAGE_KEYS.spotifyUser, JSON.stringify({
      displayName: me.display_name || me.id,
      product: me.product || "free"
    }));
  }
  return getSpotifyState();
}

export function disconnectSpotify() {
  localStorage.removeItem(STORAGE_KEYS.spotifyToken);
  localStorage.removeItem(STORAGE_KEYS.spotifyRefresh);
  localStorage.removeItem(STORAGE_KEYS.spotifyExpiresAt);
  localStorage.removeItem(STORAGE_KEYS.spotifyUser);
}

// =========================================================================
// Apple MusicKit JS
// =========================================================================
export function getAppleMusicState() {
  const devToken = localStorage.getItem(STORAGE_KEYS.appleDevToken) || "";
  const authorized = localStorage.getItem(STORAGE_KEYS.appleAuthorized) === "1";
  return {
    devToken,
    connected: Boolean(devToken && authorized)
  };
}

export function saveAppleDevToken(token) {
  localStorage.setItem(STORAGE_KEYS.appleDevToken, String(token || "").trim());
}

export async function connectAppleMusic(devToken) {
  const cleanToken = String(devToken || "").trim();
  if (!cleanToken) {
    throw new Error("Enter your Apple Music Developer Token JWT first.");
  }
  saveAppleDevToken(cleanToken);
  await loadScriptOnce("https://js-cdn.music.apple.com/musickit/v3/musickit.js", () => Boolean(window.MusicKit));
  await window.MusicKit.configure({
    developerToken: cleanToken,
    app: { name: "BuzzBeat", build: "1.0.0" }
  });
  const music = window.MusicKit.getInstance();
  await music.authorize();
  localStorage.setItem(STORAGE_KEYS.appleAuthorized, "1");
  return music;
}

export async function disconnectAppleMusic() {
  try {
    if (window.MusicKit) {
      await window.MusicKit.getInstance().unauthorize();
    }
  } catch (_) {}
  localStorage.removeItem(STORAGE_KEYS.appleAuthorized);
}

// =========================================================================
// Catalog Search (Spotify + Audius Full Streams + Apple/iTunes Previews)
// =========================================================================
const resolvedFallbackCache = new Map();

export async function resolveFallbackAudio(title, artist) {
  const key = `${title}__${artist}`.toLowerCase();
  if (resolvedFallbackCache.has(key)) {
    return resolvedFallbackCache.get(key);
  }
  const q = `${title} ${artist}`.trim();

  // Prefer full-length Audius match if available
  try {
    const aResp = await fetch(`https://api.audius.co/v1/tracks/search?query=${encodeURIComponent(q)}&app_name=BuzzBeat`);
    if (aResp.ok) {
      const aData = await aResp.json();
      const match = (aData.data || []).find((t) =>
        t.id &&
        t.duration >= 45 &&
        String(t.title || "").toLowerCase().includes(String(title || "").toLowerCase().slice(0, 6))
      );
      if (match) {
        const found = {
          audioUrl: `https://api.audius.co/v1/tracks/${encodeURIComponent(match.id)}/stream?app_name=BuzzBeat`,
          externalUri: `audius:${match.id}`,
          artworkUrl: match.artwork?.["480x480"] || match.artwork?.["150x150"] || ""
        };
        resolvedFallbackCache.set(key, found);
        return found;
      }
    }
  } catch (_) {}

  // Otherwise fall back to iTunes 30s preview
  try {
    const resp = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&entity=song&limit=1`);
    if (resp.ok) {
      const data = await resp.json();
      const item = data.results?.[0];
      if (item?.previewUrl) {
        const found = {
          audioUrl: item.previewUrl,
          externalUri: "",
          artworkUrl: item.artworkUrl100 ? item.artworkUrl100.replace("100x100", "300x300") : ""
        };
        resolvedFallbackCache.set(key, found);
        return found;
      }
    }
  } catch (_) {}

  resolvedFallbackCache.set(key, null);
  return null;
}

export async function searchCatalogTracks(query) {
  const q = String(query || "").trim();
  if (!q) return [];

  const fullTracks = [];
  const previewTracks = [];

  const spotify = getSpotifyState();
  if (spotify.connected) {
    try {
      const resp = await fetch(
        `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=5`,
        { headers: { Authorization: `Bearer ${spotify.token}` } }
      );
      if (resp.ok) {
        const data = await resp.json();
        for (const t of data.tracks?.items || []) {
          fullTracks.push({
            title: t.name,
            artist: (t.artists || []).map((a) => a.name).join(", "),
            genre: "Pop",
            durationSec: Math.max(10, Math.min(3600, Math.round((t.duration_ms || 180000) / 1000))),
            artworkUrl: t.album?.images?.[0]?.url || "",
            audioUrl: t.preview_url || "",
            externalUri: t.uri || "",
            provider: "SPOTIFY",
            isFullStream: true
          });
        }
      }
    } catch (_) {}
  }

  const audiusPromise = fetch(
    `https://api.audius.co/v1/tracks/search?query=${encodeURIComponent(q)}&app_name=BuzzBeat`
  ).then((r) => (r.ok ? r.json() : null)).catch(() => null);

  const itunesPromise = fetch(
    `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&entity=song&limit=5`
  ).then((r) => (r.ok ? r.json() : null)).catch(() => null);

  const [audiusData, itunesData] = await Promise.all([audiusPromise, itunesPromise]);

  // Put full-length Audius streams ahead of 30s iTunes previews
  if (audiusData?.data) {
    for (const track of audiusData.data.slice(0, 5)) {
      if (!track.id || !track.duration || track.duration < 10 || track.duration > 3600) continue;
      fullTracks.push({
        title: track.title,
        artist: track.user?.name || "Audius Artist",
        genre: track.genre || "Electronic",
        durationSec: Math.round(track.duration),
        artworkUrl: track.artwork?.["480x480"] || track.artwork?.["150x150"] || "",
        audioUrl: `https://api.audius.co/v1/tracks/${encodeURIComponent(track.id)}/stream?app_name=BuzzBeat`,
        externalUri: `audius:${track.id}`,
        provider: "BUZZBEAT_CATALOG",
        isFullStream: true
      });
    }
  }

  if (itunesData?.results) {
    const appleConnected = getAppleMusicState().connected;
    for (const item of itunesData.results) {
      const entry = {
        title: item.trackName,
        artist: item.artistName,
        genre: item.primaryGenreName || "Pop",
        durationSec: Math.max(10, Math.min(3600, Math.round((item.trackTimeMillis || 180000) / 1000))),
        artworkUrl: item.artworkUrl100 ? item.artworkUrl100.replace("100x100", "300x300") : "",
        audioUrl: item.previewUrl || "",
        externalUri: item.trackId ? `apple:${item.trackId}` : "",
        provider: appleConnected ? "APPLE_MUSIC" : "BUZZBEAT_CATALOG",
        isFullStream: appleConnected
      };
      if (appleConnected) {
        fullTracks.push(entry);
      } else {
        previewTracks.push(entry);
      }
    }
  }

  return [...fullTracks, ...previewTracks];
}

// =========================================================================
// Host-to-Room Synchronized Playback Engine
// =========================================================================
export class RoomAudioEngine {
  constructor() {
    this.audio = new Audio();
    this.audio.preload = "auto";
    this.audio.loop = false;
    this.enabled = false;
    this.volume = 0.7;
    this.audio.volume = this.volume;

    this.spotifyPlayer = null;
    this.spotifyDeviceId = null;
    this.ytPlayer = null;
    this.ytReady = false;

    this.currentKey = "";
    this.completedKey = "";
    this.playbackModeNote = "";
    this.onModeUpdate = null;

    // Never restart/loop a finished audio clip from 0:00
    this.audio.addEventListener("ended", () => {
      if (!this.currentKey) return;
      this.completedKey = this.currentKey;
      if (isShortPreviewUrl(this.audio.src) || (Number.isFinite(this.audio.duration) && this.audio.duration <= 35)) {
        this.playbackModeNote = "30s preview ended — connect Spotify Premium / Apple Music, choose a Full Track, or paste a YouTube URL to play full songs";
      } else {
        this.playbackModeNote = "Track playback finished";
      }
      if (this.onModeUpdate) this.onModeUpdate(this.playbackModeNote);
    });

    this.audioCtx = null;
    this.synthTimer = null;
    this.activeMood = "PARTY_HYPE";
  }

  async ensureSpotifyPlayerReady(onStatus) {
    const sp = getSpotifyState();
    if (!sp.connected || this.spotifyPlayer) return;
    try {
      window.onSpotifyWebPlaybackSDKReady = () => {
        const player = new window.Spotify.Player({
          name: "BuzzBeat Room Player",
          getOAuthToken: (cb) => cb(getSpotifyState().token),
          volume: this.volume
        });
        player.addListener("ready", ({ device_id }) => {
          this.spotifyDeviceId = device_id;
          if (onStatus) onStatus("Spotify Web Playback Ready (Full Tracks)");
        });
        player.addListener("not_ready", () => {
          this.spotifyDeviceId = null;
        });
        player.addListener("account_error", () => {
          if (onStatus) onStatus("Spotify Premium required for full browser playback");
        });
        player.connect();
        this.spotifyPlayer = player;
      };
      await loadScriptOnce("https://sdk.scdn.co/spotify-player.js", () => Boolean(window.Spotify));
      if (window.Spotify && !this.spotifyPlayer) {
        window.onSpotifyWebPlaybackSDKReady();
      }
    } catch (_) {}
  }

  async ensureYouTubePlayerReady() {
    if (this.ytPlayer && this.ytReady) return this.ytPlayer;
    const container = document.getElementById("ytPlayerBox");
    if (container) {
      container.classList.remove("hidden");
    }
    await loadScriptOnce("https://www.youtube.com/iframe_api", () => Boolean(window.YT && window.YT.Player));
    if (!window.YT?.Player) {
      await new Promise((resolve) => {
        const prev = window.onYouTubeIframeAPIReady;
        window.onYouTubeIframeAPIReady = () => {
          if (prev) prev();
          resolve();
        };
      });
    }
    if (!this.ytPlayer) {
      await new Promise((resolve) => {
        this.ytPlayer = new window.YT.Player("ytPlayerMount", {
          height: "120",
          width: "214",
          playerVars: { autoplay: 1, controls: 1, playsinline: 1 },
          events: {
            onReady: () => {
              this.ytReady = true;
              this.ytPlayer.setVolume(Math.round(this.volume * 100));
              resolve();
            }
          }
        });
      });
    }
    return this.ytPlayer;
  }

  hideYouTubeBox() {
    const container = document.getElementById("ytPlayerBox");
    if (container) container.classList.add("hidden");
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this.stopAll();
    }
    return this.enabled;
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, Number(vol)));
    this.audio.volume = this.volume;
    try {
      this.spotifyPlayer?.setVolume?.(this.volume);
    } catch (_) {}
    try {
      if (this.ytReady && this.ytPlayer?.setVolume) {
        this.ytPlayer.setVolume(Math.round(this.volume * 100));
      }
    } catch (_) {}
  }

  stopAll() {
    try {
      this.audio.pause();
      this.audio.removeAttribute("src");
    } catch (_) {}
    this.stopSynth();
    try {
      if (this.ytReady && this.ytPlayer?.pauseVideo) {
        this.ytPlayer.pauseVideo();
      }
    } catch (_) {}
    this.hideYouTubeBox();
    const sp = getSpotifyState();
    if (sp.connected && this.spotifyDeviceId) {
      fetch(`https://api.spotify.com/v1/me/player/pause?device_id=${encodeURIComponent(this.spotifyDeviceId)}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${sp.token}` }
      }).catch(() => {});
    }
    try {
      if (window.MusicKit && getAppleMusicState().connected) {
        window.MusicKit.getInstance().pause();
      }
    } catch (_) {}
    this.currentKey = "";
    this.completedKey = "";
    this.playbackModeNote = "";
  }

  stopSynth() {
    clearInterval(this.synthTimer);
    this.synthTimer = null;
  }

  startSynth(mood) {
    this.activeMood = mood || "PARTY_HYPE";
    if (this.synthTimer) return;
    if (!this.audioCtx) {
      this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (this.audioCtx.state === "suspended") {
      this.audioCtx.resume();
    }
    const playBeatNote = () => {
      if (!this.enabled) return;
      const moodFreqs = {
        CHILL_STUDY: [261.63, 329.63, 392.0],
        LOFI_NIGHT: [220.0, 261.63, 311.13, 392.0],
        WORKOUT: [146.83, 220.0, 293.66, 440.0],
        PARTY_HYPE: [261.63, 329.63, 392.0, 523.25]
      };
      const notes = moodFreqs[this.activeMood] || moodFreqs.PARTY_HYPE;
      const freq = notes[Math.floor(Math.random() * notes.length)];
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();
      osc.type = this.activeMood === "LOFI_NIGHT" ? "sine" : "triangle";
      osc.frequency.setValueAtTime(freq, this.audioCtx.currentTime);
      gain.gain.setValueAtTime(0.035 * this.volume, this.audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0008, this.audioCtx.currentTime + 0.45);
      osc.connect(gain);
      gain.connect(this.audioCtx.destination);
      osc.start();
      osc.stop(this.audioCtx.currentTime + 0.46);
    };
    playBeatNote();
    this.synthTimer = setInterval(playBeatNote, 650);
  }

  async syncWithRoom(session, onModeUpdate) {
    this.onModeUpdate = onModeUpdate || this.onModeUpdate;
    if (!this.enabled || !session || !session.nowPlaying || !session.playing) {
      if (this.currentKey) {
        this.stopAll();
      }
      if (this.onModeUpdate) this.onModeUpdate("");
      return;
    }

    const track = session.nowPlaying;
    let extUri = track.externalUri || session.nowPlayingExternalUri || "";
    let audioUrl = track.audioUrl || session.nowPlayingAudioUrl || "";
    const hostElapsedSec = Math.max(0, Number(session.elapsedSec) || 0);
    const trackKey = `${session.sessionId}:${track.id}:${extUri}:${audioUrl}`;

    // If this track's audio already finished playing once, never restart it from 0:00
    if (this.completedKey === trackKey) {
      return;
    }

    // 1. Spotify Web Playback SDK (Full tracks)
    const sp = getSpotifyState();
    if (sp.connected && this.spotifyDeviceId && extUri.startsWith("spotify:track:")) {
      this.hideYouTubeBox();
      if (this.currentKey !== trackKey) {
        this.currentKey = trackKey;
        this.completedKey = "";
        this.audio.pause();
        this.stopSynth();
        this.playbackModeNote = "Streaming full track via Spotify Premium";
        if (this.onModeUpdate) this.onModeUpdate(this.playbackModeNote);
        try {
          await fetch(`https://api.spotify.com/v1/me/player/play?device_id=${encodeURIComponent(this.spotifyDeviceId)}`, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${sp.token}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ uris: [extUri], position_ms: hostElapsedSec * 1000 })
          });
          return;
        } catch (_) {}
      }
      return;
    }

    // 2. Apple MusicKit JS (Full tracks)
    if (getAppleMusicState().connected && extUri.startsWith("apple:") && window.MusicKit) {
      this.hideYouTubeBox();
      if (this.currentKey !== trackKey) {
        this.currentKey = trackKey;
        this.completedKey = "";
        this.audio.pause();
        this.stopSynth();
        this.playbackModeNote = "Streaming full track via Apple Music";
        if (this.onModeUpdate) this.onModeUpdate(this.playbackModeNote);
        try {
          const music = window.MusicKit.getInstance();
          await music.setQueue({ song: extUri.replace("apple:", "") });
          await music.play();
          if (hostElapsedSec > 2) {
            await music.seekToTime(hostElapsedSec);
          }
          return;
        } catch (_) {}
      }
      return;
    }

    // 3. YouTube Full-Track Stream (yt:<videoId> or YouTube URL)
    const ytId = extractYouTubeId(extUri) || extractYouTubeId(audioUrl);
    if (ytId) {
      if (this.currentKey !== trackKey) {
        this.currentKey = trackKey;
        this.completedKey = "";
        this.audio.pause();
        this.stopSynth();
        this.playbackModeNote = "Streaming full track via YouTube";
        if (this.onModeUpdate) this.onModeUpdate(this.playbackModeNote);
        try {
          const player = await this.ensureYouTubePlayerReady();
          player.loadVideoById({ videoId: ytId, startSeconds: hostElapsedSec });
          return;
        } catch (_) {}
      }
      return;
    }

    this.hideYouTubeBox();

    // 4. Auto-resolve catalog audio for seeded/manual tracks without an audioUrl
    if (!audioUrl && this.currentKey !== trackKey) {
      const resolved = await resolveFallbackAudio(track.title, track.artist);
      if (resolved?.audioUrl) {
        audioUrl = resolved.audioUrl;
        if (resolved.externalUri) extUri = resolved.externalUri;
      }
    }

    // 5. HTML5 <audio> (Full Audius/direct streams or single-play 30s iTunes preview)
    if (audioUrl) {
      this.stopSynth();
      if (this.currentKey !== trackKey) {
        this.currentKey = trackKey;
        this.completedKey = "";
        const isPreview = isShortPreviewUrl(audioUrl);
        this.playbackModeNote = isPreview
          ? "Playing 30s catalog preview (connect Spotify Premium / Apple Music, choose a Full Track, or paste a YouTube link for full songs)"
          : "Streaming full-length audio";
        if (this.onModeUpdate) this.onModeUpdate(this.playbackModeNote);

        this.audio.src = audioUrl;
        const seekOnReady = () => {
          if (Number.isFinite(this.audio.duration) && this.audio.duration > 1) {
            if (isPreview && hostElapsedSec >= this.audio.duration) {
              // Don't start halfway through or keep looping if room timer is past 30s; play preview cleanly once from start
              this.audio.currentTime = 0;
            } else {
              this.audio.currentTime = Math.min(hostElapsedSec, Math.max(0, this.audio.duration - 1));
            }
          }
        };
        this.audio.addEventListener("loadedmetadata", seekOnReady, { once: true });
        try {
          await this.audio.play();
        } catch (_) {}
      }
      return;
    }

    // 6. Fallback synced Web Audio synth when no external audio source is found
    this.audio.pause();
    this.currentKey = trackKey;
    this.playbackModeNote = "Playing mood synth (no audio URL attached to this track)";
    if (this.onModeUpdate) this.onModeUpdate(this.playbackModeNote);
    this.startSynth(session.mood);
  }
}
