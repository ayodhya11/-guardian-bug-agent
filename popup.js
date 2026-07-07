document.addEventListener("DOMContentLoaded", () => {
  const statusEl = document.getElementById("status");

  document.getElementById("openPanel").addEventListener("click", () => {
    statusEl.textContent = "";
    chrome.runtime.sendMessage({ type: "INJECT_PANEL" }, (resp) => {
      if (chrome.runtime.lastError) {
        statusEl.textContent = chrome.runtime.lastError.message;
        return;
      }
      if (!resp?.ok) {
        statusEl.textContent = resp?.error || "Could not open the panel on this page.";
        return;
      }
      window.close();
    });
  });

  document.getElementById("openSettings").addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "OPEN_SETTINGS" }, () => {
      window.close();
    });
  });
});
