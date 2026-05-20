console.log("reBlur content script loaded — frame:", window.location.href);

// ==================================================
// IFRAME DETECTION
// ==================================================
const IS_IFRAME = window !== window.top;

if (IS_IFRAME) {
  // We're inside an iframe — check if there's a video here
  // and notify the top frame so it knows which frame to target
  const checkForVideo = () => {
    const video = findBestVideo();
    if (video) {
      console.log("reBlur: video found inside iframe, notifying top frame");
      // Tell the background script this frame has the video
      chrome.runtime.sendMessage({ action: "iframe_has_video", url: window.location.href });
    }
  };

  // Check immediately and after DOM settles
  setTimeout(checkForVideo, 1000);
}

// ==================================================
// STATE
// ==================================================
let overlay = null;
let currentVideo = null;
let interval = null;

// ==================================================
// LOCATION CACHING
// ==================================================
async function getLocation() {
  return new Promise((resolve) => {
    // Prevent geolocation requests inside iframes to avoid console warnings
    if (window !== window.top) return resolve({ latitude: null, longitude: null });
    
    if (!navigator.geolocation) return resolve({ latitude: null, longitude: null });
    navigator.geolocation.getCurrentPosition(
      pos => resolve({ latitude: pos.coords.latitude, longitude: pos.coords.longitude }),
      ()  => resolve({ latitude: null, longitude: null }),
      { timeout: 1000, maximumAge: 30000 }
    );
  });
}

let cachedLocation = { latitude: null, longitude: null };
setInterval(async () => { cachedLocation = await getLocation(); }, 30000);


// ==================================================
// VIDEO DISCOVERY
// ==================================================
function findBestVideo() {
  const videos = [...document.querySelectorAll("video")];
  if (videos.length === 0) return null;

  let best = null;
  let bestArea = 0;

  for (const video of videos) {
    const rect = video.getBoundingClientRect();
    const visible =
      rect.width > 200 &&
      rect.height > 150 &&
      rect.top < window.innerHeight &&
      rect.bottom > 0;

    if (!visible) continue;

    const area = rect.width * rect.height;
    if (area > bestArea) {
      bestArea = area;
      best = video;
    }
  }

  return best;
}

function waitForVideo(callback) {
  const check = setInterval(() => {
    const video = findBestVideo();
    if (video && video.readyState >= 2) {
      clearInterval(check);
      callback(video);
    }
  }, 300);
}

// ==================================================
// SUBTITLE EXTRACTION — 3 layer strategy
// ==================================================

/**
 * Layer 1: Native HTML5 <track> element (most reliable when present).
 * Works on sites that use standard textTracks API.
 */
function getTrackSubtitles(video) {
  const tracks = [...video.textTracks];

  for (const track of tracks) {
    if (
      (track.kind === "subtitles" || track.kind === "captions") &&
      track.mode === "showing" &&
      track.activeCues &&
      track.activeCues.length > 0
    ) {
      const text = [...track.activeCues]
        .map(cue => cue.text.replace(/<[^>]+>/g, "").trim())
        .filter(Boolean)
        .join(" ");

      if (text) {
        console.log(`reBlur: [L1 track] "${text}"`);
        return text;
      }
    }
  }

  return null;
}

/**
 * Layer 2: DOM subtitle overlay scraping.
 * Most streaming sites render subtitles as absolutely-positioned HTML elements
 * near or over the video player — not burned into the video itself.
 * This scrapes those elements using a broad set of known selectors + heuristics.
 */
function getDomSubtitles(video) {
  // --- Known site-specific selectors ---
  const KNOWN_SELECTORS = [
    // Generic players
    ".subtitles",
    ".subtitle",
    ".caption",
    ".captions",
    "[class*='subtitle']",
    "[class*='caption']",
    "[class*='sub-text']",
    "[class*='cue']",
    // JW Player
    ".jw-text-track-container .jw-text-track-cue",
    // Plyr
    ".plyr__captions .plyr__caption",
    // Video.js
    ".vjs-text-track-display .vjs-text-track-cue",
    // Fluid Player
    ".fluid_video_subtitles",
    // Opensubtitles / overlay players
    ".subtitles-container",
    ".subtitle-container",
    // Generic aria roles
    "[role='region'][aria-label*='subtitle' i]",
    "[role='region'][aria-label*='caption' i]",
  ];

  for (const sel of KNOWN_SELECTORS) {
    const els = [...document.querySelectorAll(sel)];
    const text = els
      .map(el => el.innerText?.trim())
      .filter(Boolean)
      .join(" ");

    if (text) {
      console.log(`reBlur: [L2 selector="${sel}"] "${text}"`);
      return text;
    }
  }

  // --- Heuristic fallback: find elements visually overlapping the video ---
  const videoRect = video.getBoundingClientRect();

  if (videoRect.width === 0) return null;

  // Look at all small visible elements near the bottom third of the video
  const candidates = document.querySelectorAll("div, span, p");
  const bottomThirdY = videoRect.top + videoRect.height * 0.6;

  for (const el of candidates) {
    const rect = el.getBoundingClientRect();

    // Must overlap horizontally with the video
    const overlapsX = rect.left < videoRect.right && rect.right > videoRect.left;
    // Must be in the bottom 40% of the video vertically
    const inBottomZone = rect.top >= bottomThirdY && rect.bottom <= videoRect.bottom + 20;
    // Must be small (subtitle lines are short)
    const isSmall = rect.height < 80 && rect.width < videoRect.width * 0.95;
    // Must have visible text
    const hasText = el.innerText?.trim().length > 2;
    // Must not contain child block elements (avoid scraping whole panels)
    const isLeafLike = el.querySelectorAll("div, p, section, article").length === 0;

    if (overlapsX && inBottomZone && isSmall && hasText && isLeafLike) {
      const style = window.getComputedStyle(el);
      const isVisible =
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        parseFloat(style.opacity) > 0.1;

      if (isVisible) {
        const text = el.innerText.trim();
        console.log(`reBlur: [L2 heuristic] "${text}"`);
        return text;
      }
    }
  }

  return null;
}

/**
 * Layer 3: Subtitle crop — sent to backend for Tesseract OCR.
 * Last resort for genuinely burned-in subtitles.
 * Crops the bottom 20% of the video frame at high quality.
 */
function captureSubtitleCrop(video) {
  if (!video.videoWidth || !video.videoHeight) return null;

  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;

  const cropHeight = Math.floor(video.videoHeight * 0.20);
  const cropY = video.videoHeight - cropHeight;
  canvas.height = cropHeight;

  const ctx = canvas.getContext("2d");
  ctx.drawImage(
    video,
    0, cropY, video.videoWidth, cropHeight,
    0, 0,    canvas.width,      cropHeight
  );

  return canvas.toDataURL("image/jpeg", 0.9);
}

/**
 * Main entry — tries all 3 layers in order, stops at first hit.
 * Returns: { subtitle_text: string|null, subtitle_crop: string|null }
 */
function getSubtitleData(video) {
  // L1 — native track
  const trackText = getTrackSubtitles(video);
  if (trackText) return { subtitle_text: trackText, subtitle_crop: null };

  // L2 — DOM overlay
  const domText = getDomSubtitles(video);
  if (domText) return { subtitle_text: domText, subtitle_crop: null };

  // L3 — OCR crop (backend handles OCR)
  console.log("reBlur: [L3] no text subs found, sending crop for OCR");
  return { subtitle_text: null, subtitle_crop: captureSubtitleCrop(video) };
}

// ==================================================
// OVERLAY
// ==================================================
function createOverlay() {
  if (overlay) overlay.remove();

  overlay = document.createElement("div");
  overlay.id = "reblur-overlay";
  overlay.style.cssText = `
    position: absolute;
    pointer-events: none;
    z-index: 999999;
    display: none;
    background: black;
  `;

  document.body.appendChild(overlay);
}

function updateOverlayPosition() {
  if (!currentVideo || !overlay) return;

  const rect = currentVideo.getBoundingClientRect();
  overlay.style.top    = `${rect.top  + window.scrollY}px`;
  overlay.style.left   = `${rect.left + window.scrollX}px`;
  overlay.style.width  = `${rect.width}px`;
  overlay.style.height = `${rect.height}px`;
}

// ==================================================
// BLUR CONTROLS
// ==================================================
function blurOn() {
  const video = findBestVideo();
  if (!video) { console.warn("reBlur: No video found."); return; }

  currentVideo = video;
  if (!overlay) createOverlay();
  updateOverlayPosition();
  overlay.style.display = "block";
}

function blurOff() {
  if (overlay) overlay.style.display = "none";
}

function blurEverything() {
  if (currentVideo) currentVideo.style.filter = "blur(20px)";
}

function unblurEverything() {
  if (currentVideo) currentVideo.style.filter = "none";
}

// ==================================================
// FRAME CAPTURE
// ==================================================
function captureFrame(video) {
  if (!video.videoWidth || !video.videoHeight) return null;

  const canvas = document.createElement("canvas");
  canvas.width  = video.videoWidth;
  canvas.height = video.videoHeight;

  const ctx = canvas.getContext("2d");
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

  return canvas.toDataURL("image/jpeg", 0.7);
}

// ==================================================
// BACKEND COMMUNICATION
// Route through background service worker — direct fetch from an HTTPS
// iframe to localhost is blocked by Chrome's Private Network Access policy.
// ==================================================
async function sendFrame(frameData, subtitleData) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        action: "analyze",
        payload: { 
          image: frameData, 
          ...subtitleData,
          latitude: cachedLocation.latitude,
          longitude: cachedLocation.longitude,
          page_title: document.title,
          site_url: window.location.href
        }
      },
      (response) => {
        if (chrome.runtime.lastError) {
          console.error("reBlur: sendMessage error", chrome.runtime.lastError.message);
          resolve({ risk: "low" });
          return;
        }
        resolve(response || { risk: "low" });
      }
    );
  });
}

// ==================================================
// MONITORING LOOP
// ==================================================
function startLoop() {
  if (interval) return;

  interval = setInterval(async () => {
    if (!currentVideo || currentVideo.paused) return;

    const frame = captureFrame(currentVideo);
    if (!frame) return;

    const subtitleData = getSubtitleData(currentVideo);
    const result = await sendFrame(frame, subtitleData);

    console.log(
      `reBlur: risk=${result.risk} ` +
      `visual=${result.visual_score?.toFixed(2)} ` +
      `subtitle=${result.subtitle_score?.toFixed(2)} ` +
      `avg=${result.avg_score?.toFixed(2)}`
    );

    if (result.risk === "high") {
      blurEverything();
    } else if (result.risk === "low") {
      unblurEverything();
    }
    // "medium" → hold current state

  }, 500);
}

function stopLoop() {
  if (interval) {
    clearInterval(interval);
    interval = null;
    console.log("reBlur: loop stopped");
  }
}

// ==================================================
// START / STOP MONITORING
// ==================================================
function startMonitoring() {
  console.log("reBlur: startMonitoring called");

  waitForVideo((video) => {
    currentVideo = video;
    console.log("reBlur: video ready", video);

    video.addEventListener("play",   startLoop);
    video.addEventListener("pause",  stopLoop);
    video.addEventListener("seeked", stopLoop);

    if (!video.paused) startLoop();
  });
}

function stopMonitoring() {
  stopLoop();
  unblurEverything();
}

// ==================================================
// MESSAGE LISTENER
// ==================================================
chrome.runtime.onMessage.addListener((msg) => {
  console.log("reBlur: message received", msg, "| iframe:", IS_IFRAME);

  if (msg.action === "blur_on")  blurOn();
  if (msg.action === "blur_off") blurOff();

  if (msg.action === "start_ai") {
    // In an iframe: only start if this frame actually has a video
    // In top frame: start normally (will find video in top frame if present)
    const video = findBestVideo();
    if (video || !IS_IFRAME) {
      startMonitoring();
    }
  }

  if (msg.action === "stop_ai")  stopMonitoring();
});

// ==================================================
// LAYOUT LISTENERS
// ==================================================
window.addEventListener("resize", updateOverlayPosition);
window.addEventListener("scroll", updateOverlayPosition);

document.addEventListener("fullscreenchange", () => {
  setTimeout(updateOverlayPosition, 200);
});

setInterval(updateOverlayPosition, 1000);

const observer = new MutationObserver(() => {
  if (!currentVideo) currentVideo = findBestVideo();
});

observer.observe(document.body, { childList: true, subtree: true });