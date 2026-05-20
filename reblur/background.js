// ==================================================
// reBlur background service worker
// ==================================================

// When the popup sends start_ai / stop_ai, broadcast to ALL frames of the tab.
// This is what makes it work inside cross-origin iframes (e.g. 123movies player).
// Chrome injects the content script into every frame when all_frames=true in manifest,
// so each frame receives the message and checks if it has a video.

// ==================================================
// reBlur background service worker
// ==================================================

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {

    // --------------------------------------------------
    // ANALYZE — proxy fetch to localhost on behalf of content script.
    // Content scripts inside HTTPS iframes can't fetch localhost directly
    // due to Chrome's Private Network Access policy. Background scripts can.
    // --------------------------------------------------
    if (msg.action === "analyze") {
      chrome.storage.local.get(['session_id'], (res) => {
        const payload = msg.payload;
        payload.stream_id = res.session_id || "unknown";
        
        fetch("http://localhost:8000/analyze", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        })
          .then(res => res.json())
          .then(data => sendResponse(data))
          .catch(err => {
            console.error("reBlur: backend fetch failed", err.message);
            sendResponse({ risk: "low", error: err.message });
          });
      });
  
      return true; // keeps the message channel open for async sendResponse
    }
  
    // --------------------------------------------------
    // BROADCAST — forward start_ai / stop_ai to all frames
    // --------------------------------------------------
    if (msg.action === "start_ai" || msg.action === "stop_ai" ||
        msg.action === "blur_on"  || msg.action === "blur_off") {
  
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (!tabs[0]) return;
        const tabId = tabs[0].id;
  
        chrome.webNavigation.getAllFrames({ tabId }, (frames) => {
          if (!frames) return;
  
          console.log(`reBlur: broadcasting '${msg.action}' to ${frames.length} frames`);
  
          for (const frame of frames) {
            chrome.tabs.sendMessage(tabId, msg, { frameId: frame.frameId }, () => {
              if (chrome.runtime.lastError) {}
            });
          }
        });
      });
    }
  
    // An iframe found a video
    if (msg.action === "iframe_has_video") {
      console.log("reBlur: iframe contains video →", msg.url);
    }
  });