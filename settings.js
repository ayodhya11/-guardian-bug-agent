const SETTINGS_KEY = "bugReporterSettings";
const DEFAULT_SETTINGS = {
  language: "auto",
  environment: "",
  appName: "",
};

const fields = {
  language: document.getElementById("language"),
  environment: document.getElementById("environment"),
  appName: document.getElementById("appName"),
};
const saveBtn = document.getElementById("save");
const saveStatus = document.getElementById("saveStatus");

function loadSettings() {
  chrome.storage.sync.get(SETTINGS_KEY, (result) => {
    const settings = { ...DEFAULT_SETTINGS, ...(result[SETTINGS_KEY] || {}) };
    fields.language.value = settings.language;
    fields.environment.value = settings.environment;
    fields.appName.value = settings.appName;
  });
}

function saveSettings() {
  const settings = {
    language: fields.language.value,
    environment: fields.environment.value.trim(),
    appName: fields.appName.value.trim(),
  };

  saveBtn.disabled = true;
  chrome.storage.sync.set({ [SETTINGS_KEY]: settings }, () => {
    saveBtn.disabled = false;
    if (chrome.runtime.lastError) {
      saveStatus.style.color = "#B91C1C";
      saveStatus.textContent = "Failed to save: " + chrome.runtime.lastError.message;
      return;
    }
    saveStatus.style.color = "#15803D";
    saveStatus.textContent = "Saved ✓";
    setTimeout(() => { saveStatus.textContent = ""; }, 2000);
  });
}

document.addEventListener("DOMContentLoaded", loadSettings);
saveBtn.addEventListener("click", saveSettings);
