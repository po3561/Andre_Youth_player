"use strict";

const apiBase = "/api/christmas";
const byId = (id) => document.getElementById(id);
const screen = byId("screen");
const stage = byId("stage");
const video = byId("broadcast-video");
const audio = byId("idle-music");
const sound = byId("sound");
const fullscreen = byId("fullscreen");
const liveIndicator = byId("live-indicator");
const nowTitle = byId("now-title");
const standbyStatus = byId("standby-status");
const connectionStatus = byId("connection-status");
const chatWindow = byId("chat-window");
const chatList = byId("chat-list");
const trackWindow = byId("playlist-window");
const trackList = byId("track-list");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

let clientId = crypto.randomUUID();
try {
  const navigation = performance.getEntriesByType("navigation")[0];
  if (navigation?.type === "reload") clientId = sessionStorage.getItem("andre-lobby-screen") || clientId;
  sessionStorage.setItem("andre-lobby-screen", clientId);
} catch {
  // The screen can still participate when browser storage is disabled.
}

let current = null;
let currentKey = "";
let sourceVersion = 0;
let loadedUrl = "";
let phase = "idle";
let soundEnabled = false;
let autoplayBlocked = false;
let hls = null;
let hlsLibrary = null;
let lastProgress = 0;
let lastVideoTime = 0;
let lastCheckpoint = 0;
let pendingAdvance = null;
let leaseUntil = 0;
let renewingLease = false;
let localPeer = null;
let endingPeer = null;

let tracks = [];
let trackSignature = "";
let trackIndex = -1;
let audioUrl = "";
let failedTracks = new Set();
let chatSignature = "";
let chatAnimation;
let socket;
let socketVersion = 0;
let reconnectTimer;
let reconnectDelay = 800;
let fetchingState = false;
let lastStateAt = 0;

function mediaUrl(value) {
  if (typeof value !== "string" || !value) return "";
  try {
    const url = new URL(value, location.href);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

async function request(path, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8500);
  try {
    const response = await fetch(apiBase + path, {
      ...(body && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(String(response.status));
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

function updateConnection() {
  connectionStatus.hidden = navigator.onLine && Date.now() - lastStateAt < 18000;
}

function readState(state) {
  if (!state || !Array.isArray(state.chat) || !Array.isArray(state.tracks)) return false;
  lastStateAt = Date.now();
  updateConnection();
  renderChat(state.chat);

  const item = state.current;
  const nextKey = item ? JSON.stringify([item.type, item.id, item.serial]) : "";
  if (nextKey !== currentKey) {
    if (item?.type === "live" && current && current.type !== "live" && !video.ended && video.readyState &&
        Date.now() < leaseUntil) {
      request("/advance", { clientId, serial: current.serial, offset: video.currentTime, reason: "interrupt" })
        .catch(() => {});
    }
    currentKey = nextKey;
    current = item;
    stopMusic();
    loadVideo();
  } else {
    current = item || null;
  }
  renderTracks(state.tracks);
  playMusic();
  return true;
}

async function refreshState() {
  if (fetchingState) return;
  fetchingState = true;
  const version = socketVersion;
  try {
    const state = await request("/state");
    if (version === socketVersion) readState(state);
  } catch {
    updateConnection();
  } finally {
    fetchingState = false;
  }
}

function connectSocket() {
  if (socket && socket.readyState < WebSocket.CLOSING) return;
  const url = new URL(apiBase + "/socket", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const connection = new WebSocket(url);
  socket = connection;
  const connectTimeout = setTimeout(() => {
    if (connection.readyState === WebSocket.CONNECTING) connection.close();
  }, 8000);
  connection.addEventListener("open", () => clearTimeout(connectTimeout));
  connection.addEventListener("message", (event) => {
    if (socket !== connection) return;
    try {
      if (readState(JSON.parse(event.data))) {
        socketVersion++;
        reconnectDelay = 800;
      }
    } catch {
      // Ignore malformed messages and keep the last complete state.
    }
  });
  connection.addEventListener("close", () => {
    clearTimeout(connectTimeout);
    if (socket !== connection) return;
    socket = null;
    refreshState();
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectSocket, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 15000);
  });
}

async function renewLease() {
  if (renewingLease) return;
  renewingLease = true;
  try {
    const result = await request("/screen", { clientId });
    const wasPrimary = Date.now() < leaseUntil;
    leaseUntil = result.primary ? Date.now() + 28000 : 0;
    if (result.primary && !wasPrimary) refreshState();
    syncLocalPeer(result.primary ? result.peer : null);
    submitAdvance();
  } catch {
    // A previous lease remains valid until its local expiration.
  } finally {
    renewingLease = false;
  }
}

function isLocalLive() {
  return current?.type === "live" && current.transport === "lan";
}

function localSignal(id, action, details) {
  return request("/local-screen", { clientId, id, action, ...details });
}

function syncLocalPeer(offer) {
  if (localPeer && localPeer.id !== offer?.id) stopLocalPeer(localPeer, false);
  if (endingPeer && endingPeer.id !== offer?.id) endingPeer = null;
  if (!offer) return;
  if (endingPeer) {
    notifyLocalPeerEnded(endingPeer);
  } else if (localPeer) {
    announceLocalPeer(localPeer);
  } else {
    const peer = { id: offer.id, connection: null, stream: null, answerSent: false, ready: false };
    localPeer = peer;
    answerLocalPeer(peer, offer.offer);
  }
}

function waitForLocalIce(connection) {
  if (connection.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    function complete() {
      clearTimeout(timeout);
      connection.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    }

    function onChange() {
      if (connection.iceGatheringState === "complete") complete();
    }

    const timeout = setTimeout(complete, 3000);
    connection.addEventListener("icegatheringstatechange", onChange);
  });
}

async function answerLocalPeer(peer, offer) {
  try {
    const connection = new RTCPeerConnection({ iceServers: [] });
    peer.connection = connection;
    peer.stream = new MediaStream();
    connection.addEventListener("track", ({ track }) => {
      if (peer !== localPeer) return;
      peer.stream.addTrack(track);
      if (track.kind === "video") {
        track.addEventListener("ended", () => {
          if (!hasLocalVideo(peer)) stopLocalPeer(peer);
        });
      }
      announceLocalPeer(peer);
    });
    connection.addEventListener("connectionstatechange", () => updateLocalConnection(peer));

    await connection.setRemoteDescription(offer);
    if (peer !== localPeer) return;
    const answer = await connection.createAnswer();
    if (peer !== localPeer) return;
    await connection.setLocalDescription(answer);
    await waitForLocalIce(connection);
    if (peer !== localPeer || Date.now() >= leaseUntil) return;
    const { type, sdp } = connection.localDescription;
    await localSignal(peer.id, "answer", { answer: { type, sdp } });
    if (peer !== localPeer) return;
    peer.answerSent = true;
    announceLocalPeer(peer);
  } catch {
    stopLocalPeer(peer);
  }
}

function hasLocalVideo(peer) {
  return peer.stream.getVideoTracks().some((track) => track.readyState === "live");
}

function updateLocalConnection(peer) {
  if (peer !== localPeer) return;
  const state = peer.connection.connectionState;
  if (state === "disconnected") {
    peer.disconnectTimer ||= setTimeout(() => stopLocalPeer(peer), 5000);
    return;
  }

  clearTimeout(peer.disconnectTimer);
  peer.disconnectTimer = null;
  if (state === "failed" || state === "closed") stopLocalPeer(peer);
  else announceLocalPeer(peer);
}

async function announceLocalPeer(peer) {
  if (peer !== localPeer || !peer.answerSent || peer.announcing || peer.announced || Date.now() >= leaseUntil ||
      peer.connection.connectionState !== "connected" || !hasLocalVideo(peer)) return;
  peer.announcing = true;
  peer.ready = true;
  try {
    await localSignal(peer.id, "connected");
    if (peer !== localPeer) return;
    peer.announced = true;
    if (isLocalLive() && current.peerId === peer.id && video.srcObject !== peer.stream) loadVideo();
    refreshState();
  } catch {
    // The next lease renewal can retry the connected signal.
  } finally {
    peer.announcing = false;
  }
}

function stopLocalPeer(peer, notify = true) {
  if (!peer || peer !== localPeer) return;
  localPeer = null;
  clearTimeout(peer.disconnectTimer);
  peer.connection?.close();
  if (peer.stream && video.srcObject === peer.stream) loadVideo();
  if (notify) {
    endingPeer = { id: peer.id, busy: false, notified: false };
    notifyLocalPeerEnded(endingPeer);
  }
}

async function notifyLocalPeerEnded(entry) {
  if (entry.busy || entry.notified || Date.now() >= leaseUntil) return;
  entry.busy = true;
  try {
    await localSignal(entry.id, "ended");
    entry.notified = true;
    if (entry === endingPeer) refreshState();
  } catch {
    // Retry on renewal while this offer still belongs to the primary screen.
  } finally {
    entry.busy = false;
  }
}

function renderChat(items) {
  const messages = items.slice(-18);
  const signature = JSON.stringify(messages);
  if (signature === chatSignature) return;
  chatSignature = signature;

  const previous = new Map(Array.from(chatList.children, (node) => [node.dataset.id, node]));
  const lastMessage = chatList.lastElementChild;
  const lastId = lastMessage?.dataset.id;
  const previousY = lastMessage?.getBoundingClientRect().top;
  const fragment = document.createDocumentFragment();

  for (const item of messages) {
    const id = String(item.id);
    const node = previous.get(id) || byId("chat-template").content.firstElementChild.cloneNode(true);
    node.dataset.id = id;
    node.classList.toggle("system", Boolean(item.system));
    node.querySelector(".chat-name").textContent = item.name || "성탄 인사";
    node.querySelector(".chat-text").textContent = item.text;
    fragment.append(node);
  }
  chatAnimation?.cancel();
  chatList.replaceChildren(fragment);
  byId("chat-empty").hidden = messages.length > 0;
  chatWindow.scrollTop = chatWindow.scrollHeight;

  if (lastId && lastId !== chatList.lastElementChild?.dataset.id && !reducedMotion.matches) {
    const anchor = previous.get(lastId);
    const delta = anchor?.isConnected ? previousY - anchor.getBoundingClientRect().top : 0;
    if (delta > 0 && delta < chatWindow.clientHeight) {
      chatAnimation = chatList.animate(
        [{ transform: "translateY(" + delta + "px)" }, { transform: "translateY(0)" }],
        { duration: 420, easing: "cubic-bezier(.19,.72,.27,1)" },
      );
    } else {
      chatList.lastElementChild?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 350 });
    }
  }
}

function renderTracks(items) {
  const signature = JSON.stringify(items);
  if (signature === trackSignature) return;
  trackSignature = signature;
  const selected = tracks[trackIndex];
  tracks = items;
  trackIndex = selected ? tracks.findIndex((track) => track.id === selected.id) : -1;
  if (mediaUrl(tracks[trackIndex]?.audio) !== audioUrl) stopMusic();
  failedTracks = new Set();

  const fragment = document.createDocumentFragment();
  for (const item of tracks) {
    const node = byId("track-template").content.firstElementChild.cloneNode(true);
    node.querySelector(".track-title").textContent = item.title;
    const artist = node.querySelector(".track-artist");
    artist.textContent = item.artist || "";
    artist.hidden = !item.artist;

    const cover = mediaUrl(item.cover);
    if (cover) {
      const image = document.createElement("img");
      image.loading = "lazy";
      image.alt = "";
      image.addEventListener("error", () => image.remove(), { once: true });
      image.src = cover;
      node.querySelector(".track-art").append(image);
    }
    fragment.append(node);
  }
  trackList.replaceChildren(fragment);
  byId("playlist-empty").hidden = tracks.length > 0;
  highlightTrack();
}

function highlightTrack() {
  const highlighted = !audio.paused && !audio.ended && !current ? trackList.children[trackIndex] : null;
  trackList.querySelector('[aria-current="true"]')?.removeAttribute("aria-current");
  if (!highlighted) return;
  highlighted.setAttribute("aria-current", "true");
  const top = highlighted.offsetTop;
  const bottom = top + highlighted.offsetHeight;
  if (top < trackWindow.scrollTop || bottom > trackWindow.scrollTop + trackWindow.clientHeight) {
    trackWindow.scrollTo({ top: Math.max(0, top - trackWindow.clientHeight / 3), behavior: reducedMotion.matches ? "auto" : "smooth" });
  }
}

function stopMusic() {
  audio.pause();
  highlightTrack();
}

function playMusic() {
  if (current || !soundEnabled || !tracks.length || !audio.paused) return;
  for (let step = 0; step < tracks.length; step++) {
    const index = (Math.max(0, trackIndex) + step) % tracks.length;
    const track = tracks[index];
    const url = mediaUrl(track.audio);
    if (!url || failedTracks.has(track.id)) continue;
    trackIndex = index;
    if (url !== audioUrl) {
      audioUrl = url;
      audio.src = url;
    }
    audio.play().catch((error) => {
      if (error.name === "NotAllowedError" && !current) {
        soundEnabled = false;
        updateSound();
      }
    });
    return;
  }
}

function nextTrack(failed = false) {
  if (current || !audioUrl || trackIndex < 0) return;
  if (failed) failedTracks.add(tracks[trackIndex].id);
  trackIndex = (trackIndex + 1) % tracks.length;
  audioUrl = "";
  playMusic();
}

function setPhase(next) {
  phase = next;
  stage.dataset.mode = next === "playing" ? "video" : "idle";
  liveIndicator.hidden = current?.type !== "live" || next !== "playing";
  if (next === "holding") standbyStatus.textContent = "다음 영상을 준비하고 있습니다";
  else if (current && autoplayBlocked) standbyStatus.textContent = "소리 버튼을 눌러 상영을 시작하세요";
  else if (current?.type === "live") standbyStatus.textContent = "라이브 연결을 기다리는 중입니다";
  else if (current) standbyStatus.textContent = "영상을 준비하고 있습니다";
  else standbyStatus.textContent = "상영을 기다리는 중입니다";
}

function loadHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (!hlsLibrary) {
    hlsLibrary = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/christmas/vendor/hls.min.js";
      script.onload = () => resolve(window.Hls);
      script.onerror = () => {
        script.remove();
        hlsLibrary = null;
        reject(new Error("HLS unavailable"));
      };
      document.head.append(script);
    });
  }
  return hlsLibrary;
}

async function tryVideo() {
  const version = sourceVersion;
  if (!current || phase === "holding" || (!loadedUrl && !video.srcObject)) return;
  video.muted = !soundEnabled;
  try {
    await video.play();
    if (version === sourceVersion) autoplayBlocked = false;
  } catch (error) {
    if (version !== sourceVersion) return;
    if (error.name === "NotAllowedError" && soundEnabled) {
      soundEnabled = false;
      updateSound();
      tryVideo();
    } else if (error.name === "NotAllowedError") {
      autoplayBlocked = true;
      setPhase("loading");
    }
  }
}

async function loadVideo() {
  const version = ++sourceVersion;
  pendingAdvance = null;
  loadedUrl = "";
  autoplayBlocked = false;
  if (hls) {
    hls.destroy();
    hls = null;
  }
  video.pause();
  if (video.srcObject) video.srcObject = null;
  video.removeAttribute("src");
  video.load();

  nowTitle.textContent = current?.title || "";
  nowTitle.hidden = !current?.title;
  nowTitle.title = current?.title || "";
  lastVideoTime = 0;
  lastProgress = Date.now();
  lastCheckpoint = 0;
  setPhase(current ? "loading" : "idle");
  if (!current) return;

  if (isLocalLive()) {
    if (localPeer?.ready && localPeer.id === current.peerId && Date.now() < leaseUntil && hasLocalVideo(localPeer)) {
      video.srcObject = localPeer.stream;
      tryVideo();
    }
    return;
  }

  loadedUrl = mediaUrl(current.url);
  if (!loadedUrl) {
    finish("error");
    return;
  }

  if (!/\.m3u8(?:[?#]|$)/i.test(loadedUrl) || video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = loadedUrl;
    tryVideo();
    return;
  }

  try {
    const Hls = await loadHls();
    if (version !== sourceVersion || phase === "holding") return;
    if (!Hls?.isSupported()) {
      finish("error");
      return;
    }

    hls = new Hls();
    hls.on(Hls.Events.MANIFEST_PARSED, tryVideo);
    hls.on(Hls.Events.ERROR, (_event, error) => {
      if (version === sourceVersion && error.fatal) finish("error");
    });
    hls.loadSource(loadedUrl);
    hls.attachMedia(video);
  } catch {
    if (version === sourceVersion) finish("error");
  }
}

function prepareOffset() {
  if (!current || current.type === "live") return;
  const offset = Number(current.offset);
  if (!(offset > 0)) return;
  const maximum = Number.isFinite(video.duration) ? Math.max(0, video.duration - 0.15) : offset;
  video.currentTime = Math.min(offset, maximum);
  lastVideoTime = video.currentTime;
}

function markMovement() {
  if (!current || phase === "holding" || video.paused || video.seeking || video.readyState < 2) return;
  if (isLocalLive() && !video.srcObject) return;
  if (Math.abs(video.currentTime - lastVideoTime) < .035) return;
  lastVideoTime = video.currentTime;
  lastProgress = Date.now();
  if (phase !== "playing") setPhase("playing");
}

function losePicture() {
  if (current && phase === "playing") setPhase("loading");
}

function finish(reason) {
  if (!current || pendingAdvance) return;
  if (isLocalLive()) {
    if (video.srcObject) stopLocalPeer(localPeer);
    return;
  }
  video.pause();
  setPhase("holding");
  pendingAdvance = { serial: current.serial, reason, at: Date.now(), lastAttempt: 0, busy: false };
  submitAdvance();
}

async function submitAdvance() {
  const entry = pendingAdvance;
  const now = Date.now();
  if (!entry || entry.busy || now >= leaseUntil || now - entry.lastAttempt < 4500) return;
  entry.busy = true;
  entry.lastAttempt = now;
  try {
    await request("/advance", { clientId, serial: entry.serial, reason: entry.reason });
    if (entry === pendingAdvance) refreshState();
  } catch {
    // The next tick retries while this screen still holds the lease.
  } finally {
    entry.busy = false;
  }
}

function sendCheckpoint(leaving = false) {
  const offset = video.currentTime;
  if (!current || current.type === "live" || phase !== "playing" || Date.now() >= leaseUntil || !(offset > 0)) return;
  const body = { clientId, serial: current.serial, offset, reason: "checkpoint" };
  if (leaving) {
    navigator.sendBeacon(apiBase + "/advance", new Blob([JSON.stringify(body)], { type: "application/json" }));
  } else {
    lastCheckpoint = Date.now();
    request("/advance", body).catch(() => {});
  }
}

function watchPlayback() {
  const now = Date.now();
  updateConnection();
  if (localPeer && now >= leaseUntil) stopLocalPeer(localPeer);
  if (!current || (isLocalLive() && !video.srcObject)) return;
  if (pendingAdvance) {
    if (pendingAdvance.reason === "error" && now >= leaseUntil && now - pendingAdvance.at > 12000) {
      loadVideo();
    } else {
      submitAdvance();
    }
    return;
  }
  if (autoplayBlocked) return;

  markMovement();
  const stale = now - lastProgress;
  if (stale > 2600) losePicture();
  if (stale > 16000) {
    if (mediaUrl(current.url) && mediaUrl(current.url) !== loadedUrl) loadVideo();
    else finish("error");
  } else if (now - lastCheckpoint > 5500 && video.currentTime >= 1) {
    sendCheckpoint();
  }
}

function updateSound() {
  video.muted = !soundEnabled;
  sound.classList.toggle("is-on", soundEnabled);
  const label = soundEnabled ? "소리 끄기" : "소리 켜기";
  sound.setAttribute("aria-label", label);
  sound.title = label;
}

sound.addEventListener("click", () => {
  soundEnabled = !soundEnabled;
  updateSound();
  if (!soundEnabled) stopMusic();
  if (current && phase !== "holding") {
    lastProgress = Date.now();
    tryVideo();
  } else {
    playMusic();
  }
});

if (screen.requestFullscreen) {
  fullscreen.addEventListener("click", () => {
    const change = document.fullscreenElement ? document.exitFullscreen() : screen.requestFullscreen();
    change.catch(() => {});
  });
  document.addEventListener("fullscreenchange", () => {
    const on = Boolean(document.fullscreenElement);
    fullscreen.classList.toggle("is-on", on);
    const label = on ? "전체 화면 닫기" : "전체 화면";
    fullscreen.setAttribute("aria-label", label);
    fullscreen.title = label;
  });
} else {
  fullscreen.hidden = true;
}

video.addEventListener("loadedmetadata", prepareOffset);
video.addEventListener("timeupdate", markMovement);
video.addEventListener("waiting", losePicture);
video.addEventListener("pause", losePicture);
video.addEventListener("ended", () => finish("ended"));
video.addEventListener("error", () => {
  if ((loadedUrl || video.srcObject) && video.error) finish("error");
});
audio.addEventListener("playing", highlightTrack);
audio.addEventListener("pause", highlightTrack);
audio.addEventListener("ended", () => nextTrack());
audio.addEventListener("error", () => nextTrack(true));

window.addEventListener("pagehide", () => {
  sendCheckpoint(true);
  if (!localPeer) return;
  if (Date.now() < leaseUntil) {
    const body = { clientId, id: localPeer.id, action: "ended" };
    navigator.sendBeacon(apiBase + "/local-screen", new Blob([JSON.stringify(body)], { type: "application/json" }));
  }
  stopLocalPeer(localPeer, false);
});
window.addEventListener("online", () => {
  refreshState();
  renewLease();
  connectSocket();
});
window.addEventListener("offline", updateConnection);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  refreshState();
  renewLease();
});

function startSnow() {
  const canvas = byId("snow");
  const context = canvas.getContext("2d");
  if (!context) return;
  let width = 0;
  let height = 0;
  let particles = [];
  let lastFrame = 0;
  let animation = 0;

  function resize() {
    width = screen.clientWidth;
    height = screen.clientHeight;
    const density = Math.min(1.35, devicePixelRatio || 1);
    canvas.width = Math.round(width * density);
    canvas.height = Math.round(height * density);
    context.setTransform(density, 0, 0, density, 0, 0);
    const count = Math.round(Math.min(290, Math.max(90, width * .16)));
    particles = Array.from({ length: count }, (_, index) => {
      const near = index % 5 === 0;
      const scale = width / 1600;
      return {
        x: Math.random() * width,
        y: Math.random() * height,
        radius: (near ? 1.2 + Math.random() * 1.9 : .42 + Math.random() * 1.05) * scale,
        speed: (near ? 26 + Math.random() * 20 : 11 + Math.random() * 16) * scale,
        sway: Math.random() * Math.PI * 2,
        opacity: near ? .42 + Math.random() * .52 : .18 + Math.random() * .62,
        near,
      };
    });
    paint(0);
  }

  function paint(seconds) {
    context.clearRect(0, 0, width, height);
    for (const flake of particles) {
      flake.y += flake.speed * seconds;
      flake.sway += seconds * (flake.near ? 1.5 : .7);
      flake.x += (flake.speed * .19 + Math.sin(flake.sway) * (flake.near ? 9 : 3)) * seconds;
      if (flake.y > height + 3) {
        flake.y = -3;
        flake.x = Math.random() * width;
      }
      if (flake.x > width + 3) flake.x = -3;
      if (flake.x < -3) flake.x = width + 3;
      if (flake.y > height * .1 && flake.y < height * .76 && flake.x > width * .021 && flake.x < width * .979) continue;

      context.globalAlpha = flake.opacity;
      context.fillStyle = flake.near ? "#fff8e9" : "#cde5e9";
      context.beginPath();
      context.arc(flake.x, flake.y, flake.radius, 0, Math.PI * 2);
      context.fill();
      if (flake.near) {
        context.globalAlpha = flake.opacity * .15;
        context.beginPath();
        context.arc(flake.x, flake.y, flake.radius * 1.65, 0, Math.PI * 2);
        context.fill();
      }
    }
  }

  function animate(time) {
    if (time - lastFrame >= 33) {
      paint(Math.min((time - lastFrame) / 1000, .07));
      lastFrame = time;
    }
    animation = requestAnimationFrame(animate);
  }

  function updateAnimation() {
    cancelAnimationFrame(animation);
    if (!reducedMotion.matches && !document.hidden) animation = requestAnimationFrame(animate);
  }

  resize();
  updateAnimation();
  window.addEventListener("resize", resize);
  reducedMotion.addEventListener?.("change", updateAnimation);
  document.addEventListener("visibilitychange", updateAnimation);
}

lastStateAt = Date.now() - 9000;
startSnow();
refreshState();
connectSocket();
renewLease();
setInterval(watchPlayback, 1000);
setInterval(renewLease, 10000);
setInterval(() => {
  if (socket?.readyState !== WebSocket.OPEN || Date.now() - lastStateAt > 12000) refreshState();
}, 5000);
