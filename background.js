// Background service worker - Bug Reporter Assistant v3.0
// Handles: panel injection, video downloads, clipboard writes.
// Report polishing runs entirely on-device (Chrome's built-in Gemini Nano)
// inside content.js — there is no cloud API call anywhere in this
// extension, so there's nothing here for that.

chrome.runtime.onInstalled.addListener((e) => {
  if (e.reason === "install") console.log("[BugReporter] Extension installed.");
  else if (e.reason === "update") console.log("[BugReporter] Extension updated to", chrome.runtime.getManifest().version);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg?.type) { sendResponse({ ok: false, error: "No message type" }); return false; }

  switch (msg.type) {
    case "PING": {
      sendResponse({ ok: true });
      return false;
    }

    case "OPEN_SETTINGS": {
      chrome.runtime.openOptionsPage();
      sendResponse({ ok: true });
      return false;
    }

    case "INJECT_PANEL": {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs[0];
        if (!tab?.id) { sendResponse({ ok: false, error: "No active tab found." }); return; }
        if (tab.url?.startsWith("chrome://") || tab.url?.startsWith("chrome-extension://") || tab.url?.startsWith("about:")) {
          sendResponse({ ok: false, error: "Cannot inject into Chrome system pages. Please navigate to a regular webpage first." });
          return;
        }
        const tabId = tab.id;
        chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] }, () => {
          if (chrome.runtime.lastError) {
            console.log("[BugReporter] executeScript note:", chrome.runtime.lastError.message);
            sendResponse({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          setTimeout(() => {
            chrome.tabs.sendMessage(tabId, { type: "TOGGLE_PANEL" }, () => {
              chrome.runtime.lastError; // consume
              sendResponse({ ok: true });
            });
          }, 100);
        });
      });
      return true; // async
    }

    case "DOWNLOAD_VIDEO": {
      const { dataUrl, filename } = msg;
      if (!dataUrl || !filename) { sendResponse({ ok: false, error: "Missing dataUrl or filename." }); return false; }
      chrome.downloads.download({ url: dataUrl, filename, saveAs: false }, (downloadId) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          sendResponse({ ok: true, downloadId });
        }
      });
      return true; // async
    }

    case "COPY_TO_CLIPBOARD": {
      const text = msg.text;
      if (!text || !sender.tab?.id) { sendResponse({ ok: false, error: "No text or tab." }); return false; }

      chrome.scripting.executeScript({
        target: { tabId: sender.tab.id },
        func: (textToCopy) => {
          return navigator.clipboard.writeText(textToCopy)
            .then(() => ({ ok: true }))
            .catch(() => {
              const ta = document.createElement("textarea");
              ta.value = textToCopy;
              ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none";
              document.body.appendChild(ta);
              ta.focus(); ta.select();
              const success = document.execCommand("copy");
              document.body.removeChild(ta);
              return { ok: success, error: success ? null : "execCommand failed" };
            });
        },
        args: [text]
      }, (results) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        const result = results?.[0]?.result;
        sendResponse(result ?? { ok: false, error: "Unknown error" });
      });
      return true; // async
    }

    default: {
      sendResponse({ ok: false, error: "Unknown message type" });
      return false;
    }
  }
});
