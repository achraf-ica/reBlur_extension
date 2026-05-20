async function sendCommand(command) {
  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (!tab?.id) return;

  try {
    chrome.tabs.sendMessage(tab.id, {
      action: command
    }, function(response) {
      if (chrome.runtime.lastError) {
        // Suppress connection error if the tab isn't running our content script
        console.warn("Could not establish connection to the active tab.");
      }
    });
  } catch (e) {
    console.warn("reBlur: Could not send message to tab", e);
  }
}

// existing blur controls
document.getElementById("on").addEventListener("click", () => {
  sendCommand("blur_on");
});

document.getElementById("off").addEventListener("click", () => {
  sendCommand("blur_off");
});


// 🔥 ADD THIS FOR AI
document.getElementById("ai").addEventListener("click", () => {
  sendCommand("start_ai");
});

// Generate a unique session ID if it doesn't exist
chrome.storage.local.get(['session_id'], function(result) {
  let sessionId = result.session_id;
  if (!sessionId) {
    sessionId = 'reblur-' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
    chrome.storage.local.set({session_id: sessionId});
  }
  
  // Show the QR code using the local library
  const qrContainer = document.getElementById("qr-container");
  const qrCodeDiv = document.getElementById("qr-code");
  
  new QRCode(qrCodeDiv, {
    text: sessionId,
    width: 150,
    height: 150
  });
  
  qrContainer.style.display = "block";
});