// Bug Reporter Assistant - content script (v2.0)
// Plain JS, no build step. Injected on demand by background.js via
// chrome.scripting.executeScript, then toggled with a runtime message.
(function () {
  "use strict";

  const HOST_ID = "bug-reporter-ext-host";

  // If the panel is already on the page, TOGGLE_PANEL should just show/hide
  // it instead of re-creating everything.
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "TOGGLE_PANEL") {
      togglePanel();
      sendResponse({ ok: true });
    }
    return false;
  });

  function togglePanel() {
    const existing = document.getElementById(HOST_ID);
    if (existing) {
      existing.remove();
      return;
    }
    mountPanel();
  }

  // ---------------------------------------------------------------------
  // Language mapping for the Web Speech API
  // ---------------------------------------------------------------------
  const LANG_MAP = { auto: "en-US", english: "en-US", hindi: "hi-IN", marathi: "mr-IN" };

  // ---------------------------------------------------------------------
  // Screen + mic recorder. Records screen video AND the tester's narration
  // together so the downloaded clip actually has the spoken bug description
  // in it, not just silent video.
  // ---------------------------------------------------------------------
  class ScreenRecorder {
    constructor() {
      this.mediaRecorder = null;
      this.chunks = [];
      this.combinedStream = null;
      this.screenStream = null;
      this.micStream = null;
      this.startTime = 0;
    }

    async start() {
      let screenStream;
      try {
        screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      } catch (err) {
        throw new RecorderError("PERMISSION_DENIED", "Screen share was cancelled or denied.");
      }
      this.screenStream = screenStream;

      const videoTracks = screenStream.getVideoTracks();
      if (videoTracks.length === 0) {
        this.stopTracks();
        throw new RecorderError("NO_STREAM", "No video track available from screen share.");
      }

      // Mic audio is best-effort: recording still works without it, it just
      // means the exported video will be silent (transcription is unaffected
      // either way, since that runs off its own SpeechRecognition instance).
      let micTracks = [];
      try {
        this.micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        micTracks = this.micStream.getAudioTracks();
      } catch (err) {
        console.warn("[BugReporter] Mic audio unavailable for recording (video will be silent):", err);
      }

      this.combinedStream = new MediaStream([...videoTracks, ...micTracks]);
      this.chunks = [];

      const mimeType = this.getSupportedMimeType();
      try {
        this.mediaRecorder = new MediaRecorder(this.combinedStream, { mimeType, videoBitsPerSecond: 2_500_000 });
      } catch (err) {
        this.stopTracks();
        throw new RecorderError("RECORDER_FAILED", `MediaRecorder creation failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      this.mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) this.chunks.push(e.data);
      };
      this.mediaRecorder.onerror = (e) => console.error("[BugReporter] MediaRecorder error", e);

      this.startTime = Date.now();
      this.mediaRecorder.start(1000);
    }

    stop() {
      return new Promise((resolve, reject) => {
        if (!this.mediaRecorder) {
          reject(new RecorderError("RECORDER_FAILED", "No active recording."));
          return;
        }
        const durationMs = Date.now() - this.startTime;
        this.mediaRecorder.onstop = () => {
          const blob = new Blob(this.chunks, { type: "video/webm" });
          this.cleanup();
          resolve({ blob, durationMs });
        };
        if (this.mediaRecorder.state !== "inactive") this.mediaRecorder.stop();
        this.stopTracks();
      });
    }

    cancel() {
      if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") this.mediaRecorder.stop();
      this.cleanup();
    }

    stopTracks() {
      this.screenStream?.getTracks().forEach((t) => t.stop());
      this.micStream?.getTracks().forEach((t) => t.stop());
    }

    cleanup() {
      this.stopTracks();
      this.combinedStream = null;
      this.screenStream = null;
      this.micStream = null;
      this.mediaRecorder = null;
      this.chunks = [];
    }

    getSupportedMimeType() {
      const candidates = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm;codecs=h264", "video/webm"];
      for (const c of candidates) if (MediaRecorder.isTypeSupported(c)) return c;
      return "video/webm";
    }
  }

  class RecorderError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
      this.name = "RecorderError";
    }
  }

  // ---------------------------------------------------------------------
  // Live transcription via the Web Speech API
  // ---------------------------------------------------------------------
  class TranscriptionService {
    constructor() {
      this.recognition = null;
      this.transcript = "";
      this.pendingInterim = "";
      this.onInterim = null;
      this.started = false;
    }

    get isSupported() {
      return !!(window.SpeechRecognition || window.webkitSpeechRecognition);
    }

    start(languageKey, onInterim) {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) throw new TranscriptionError("NOT_SUPPORTED", "Speech recognition is not supported in this browser (Chrome desktop only).");

      this.transcript = "";
      this.pendingInterim = "";
      this.onInterim = onInterim;
      this._createRecognizer(languageKey);
      this.recognition.start();
      this.started = true;
    }

    _createRecognizer(languageKey) {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      this.recognition = new SR();
      this.recognition.lang = LANG_MAP[languageKey] || "en-US";
      this.recognition.continuous = true;
      this.recognition.interimResults = true;
      this.recognition.maxAlternatives = 1;

      this.recognition.onresult = (event) => {
        let finalText = "";
        let interimText = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          if (result.isFinal) finalText += result[0].transcript;
          else interimText += result[0].transcript;
        }
        if (finalText) this.transcript += (this.transcript ? " " : "") + finalText.trim();
        // Keep the latest not-yet-finalized text around so it can be
        // rescued if the recognizer ends the session before finalizing it
        // (Chrome frequently does this after a short pause, even single
        // words — without this, that text silently vanishes on restart).
        this.pendingInterim = interimText.trim();
        this.onInterim?.(this._displayText());
      };

      this.recognition.onerror = (event) => {
        if (event.error === "not-allowed" || event.error === "service-not-allowed") {
          this.onInterim?.("[Microphone access denied — transcription unavailable. The video is still recording.]");
        }
      };

      this.recognition.onend = () => {
        // Whatever was still "in progress" when the session ended never got
        // marked final by the browser — commit it now instead of losing it,
        // then restart the recognizer if we're still meant to be listening.
        if (this.pendingInterim) {
          this.transcript += (this.transcript ? " " : "") + this.pendingInterim;
          this.pendingInterim = "";
          this.onInterim?.(this._displayText());
        }
        if (this.started) {
          try { this._createRecognizer(languageKey); this.recognition.start(); } catch { /* already running */ }
        }
      };
    }

    _displayText() {
      return this.transcript + (this.pendingInterim ? ` [${this.pendingInterim}]` : "");
    }

    stop() {
      this.started = false;
      if (this.recognition) {
        // Commit any not-yet-finalized words instead of discarding them —
        // recognition.stop() triggers onend asynchronously, so grab
        // pendingInterim synchronously here rather than racing it.
        if (this.pendingInterim) {
          this.transcript += (this.transcript ? " " : "") + this.pendingInterim;
          this.pendingInterim = "";
        }
        try { this.recognition.onend = null; this.recognition.stop(); } catch { /* noop */ }
        this.recognition = null;
      }
      return this.transcript.trim();
    }
  }

  class TranscriptionError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
      this.name = "TranscriptionError";
    }
  }

  // ---------------------------------------------------------------------
  // Local, non-AI fallback formatter. Used ONLY if the on-device AI model is
  // configured or the API call fails, so the tester always gets *something*
  // back. This does not fix grammar — it just structures the raw transcript.
  // ---------------------------------------------------------------------
  function buildLocalReport(transcript, settings) {
    if (!transcript.trim()) throw new Error("Cannot generate a report from empty transcription.");
    const title = generateFallbackTitle(transcript);

    const report = [
      `**Title:** ${title}`,
      "",
      "**Description:**",
      transcript.trim(),
      "",
      "_Note: this report was auto-formatted locally, without AI grammar cleanup, because Chrome's on-device AI model isn't available yet in this browser. See Settings for how to enable it._",
      "",
      "**Attachments:** [Video recording attached]"
    ].join("\n");

    return { title, report };
  }

  function generateFallbackTitle(transcript) {
    const firstSentence = transcript.split(/[.!?]/)[0]?.trim() || transcript.trim();
    const words = firstSentence.split(/\s+/).slice(0, 10).join(" ");
    return words ? capitalize(words) : `Bug Report – ${new Date().toLocaleDateString()}`;
  }

  function capitalize(s) {
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  }

  function slugify(title) {
    return title.toLowerCase().replace(/[^a-z0-9\s-]/g, "").replace(/\s+/g, "-").replace(/-+/g, "-").slice(0, 60);
  }

  // ---------------------------------------------------------------------
  // IndexedDB: keep the recorded video around locally so it can be
  // downloaded after report generation without re-recording.
  // ---------------------------------------------------------------------
  const DB_NAME = "BugReporterDB";
  const DB_VERSION = 1;
  const STORE = "recordings";

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "metadata.id" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(new Error(`IndexedDB open failed: ${req.error?.message ?? "unknown"}`));
    });
  }

  async function saveRecording(record) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const req = tx.objectStore(STORE).put(record);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(new Error(`Save failed: ${req.error?.message ?? "unknown"}`));
      tx.oncomplete = () => db.close();
    });
  }

  async function getRecording(id) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(new Error(`Get failed: ${req.error?.message ?? "unknown"}`));
      tx.oncomplete = () => db.close();
    });
  }

  function newRecordingId() {
    return `rec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  // ---------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------
  const DEFAULT_SETTINGS = {
    language: "auto",
    environment: "",
    appName: ""
  };
  const SETTINGS_KEY = "bugReporterSettings";

  function loadSettings() {
    return new Promise((resolve) => {
      chrome.storage.sync.get(SETTINGS_KEY, (result) => {
        if (chrome.runtime.lastError) {
          console.warn("[BugReporter] loadSettings error:", chrome.runtime.lastError.message);
          resolve({ ...DEFAULT_SETTINGS });
          return;
        }
        resolve({ ...DEFAULT_SETTINGS, ...(result[SETTINGS_KEY] || {}) });
      });
    });
  }

  // ---------------------------------------------------------------------
  // Messaging helpers to the background service worker
  // ---------------------------------------------------------------------
  function sendMessage(payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response);
      });
    });
  }

  // ---------------------------------------------------------------------
  // Panel UI (built with plain DOM + Shadow DOM, no framework)
  // ---------------------------------------------------------------------
  function mountPanel() {
    const host = document.createElement("div");
    host.id = HOST_ID;
    host.style.cssText = "all: initial; position: fixed; z-index: 2147483647; top: 0; right: 0; pointer-events: none; font-size: 0;";
    document.documentElement.appendChild(host);

    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = PANEL_CSS;
    shadow.appendChild(style);

    const app = new BugReporterApp(shadow, () => host.remove());
    app.init();
  }

  const PANEL_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: 'Inter', ui-sans-serif, system-ui, sans-serif; }
    .wrapper { pointer-events: auto; position: fixed; top: 16px; right: 16px; width: 340px; font-size: 13px; line-height: 1.5; }
    .card { background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 12px; box-shadow: 0 8px 32px rgba(0,0,0,0.18), 0 2px 8px rgba(0,0,0,0.10); overflow: hidden; }
    .header { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px 10px 14px; background: #fff; border-bottom: 1px solid #E2E8F0; }
    .title-group { display: flex; align-items: center; gap: 8px; }
    .title { font-weight: 700; font-size: 13px; color: #0F172A; }
    .dot-wrap { position: relative; display: inline-flex; width: 10px; height: 10px; flex-shrink: 0; }
    .dot-ping { position: absolute; inset: 0; border-radius: 50%; background: #DC2626; opacity: .75; animation: brPing 1s cubic-bezier(0,0,0.2,1) infinite; }
    .dot { position: relative; width: 10px; height: 10px; border-radius: 50%; background: #DC2626; display: inline-flex; }
    @keyframes brPing { 75%, 100% { transform: scale(2); opacity: 0; } }
    .badge { display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px; font-size: 10px; font-weight: 600; border: 1px solid; }
    .icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 5px; border: none; background: transparent; cursor: pointer; color: #64748B; padding: 0; }
    .icon-btn:hover { background: #F1F5F9; }
    .icon-btn.danger { color: #DC2626; }
    .icon-btn.danger:hover { background: #FEE2E2; }
    .body { padding: 12px; display: flex; flex-direction: column; gap: 10px; max-height: calc(100vh - 80px); overflow-y: auto; }
    .saved-at { font-size: 11px; color: #64748B; text-align: right; }
    .hint { background: #EFF6FF; border: 1px solid #BFDBFE; border-radius: 8px; padding: 8px 10px; font-size: 12px; color: #1D4ED8; }
    .recording-banner { background: #FEF2F2; border: 1px solid #FECACA; border-radius: 8px; padding: 8px 10px; font-size: 12px; color: #B91C1C; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .panel-box { background: #fff; border: 1px solid #E2E8F0; border-radius: 10px; padding: 10px; display: flex; flex-direction: column; gap: 7px; }
    .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; width: 100%; padding: 7px 12px; border-radius: 7px; border: 1px solid #E2E8F0; background: #fff; color: #0F172A; font-weight: 600; font-size: 12px; cursor: pointer; }
    .btn.primary { background: #2563EB; color: #fff; border: none; }
    .btn.danger { background: #DC2626; color: #fff; border: none; }
    .btn:disabled { background: #F1F5F9; color: #94A3B8; border: 1px solid #E2E8F0; cursor: not-allowed; }
    .btn-row { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; }
    .copied-note { text-align: center; font-size: 11px; font-weight: 600; color: #1D4ED8; margin: 0; }
    .error-note { margin: 0; padding: 6px 8px; background: #FEF2F2; border: 1px solid #FECACA; border-radius: 6px; font-size: 11px; color: #B91C1C; }
    .divider { height: 1px; background: #E2E8F0; }
    .field { display: flex; flex-direction: column; gap: 4px; }
    .field label { font-size: 12px; font-weight: 600; color: #0F172A; }
    .field textarea { width: 100%; resize: vertical; border-radius: 7px; border: 1px solid #E2E8F0; padding: 7px 9px; font-size: 12px; color: #0F172A; font-family: inherit; box-sizing: border-box; outline: none; line-height: 1.5; }
    .field textarea[readonly] { background: #F8FAFC; }
    .field-footer { display: flex; justify-content: space-between; font-size: 10px; color: #94A3B8; }
    .footnote { text-align: center; font-size: 10px; color: #94A3B8; margin: 0; }
    .spinner { width: 10px; height: 10px; border-radius: 50%; border: 2px solid currentColor; border-top-color: transparent; display: inline-block; animation: brSpin 0.7s linear infinite; flex-shrink: 0; }
    @keyframes brSpin { to { transform: rotate(360deg); } }
  `;

  const STATUS_META = {
    idle: { bg: "#F1F5F9", color: "#475569", border: "#E2E8F0", label: "Idle" },
    recording: { bg: "#FEE2E2", color: "#B91C1C", border: "#FECACA", label: "Recording" },
    processing: { bg: "#FEF3C7", color: "#B45309", border: "#FDE68A", label: "Processing" },
    report_generated: { bg: "#DCFCE7", color: "#15803D", border: "#BBF7D0", label: "Report Ready" },
    copied: { bg: "#DBEAFE", color: "#1D4ED8", border: "#BFDBFE", label: "Copied" },
    error: { bg: "#FEE2E2", color: "#B91C1C", border: "#FECACA", label: "Error" }
  };

  // ---------------------------------------------------------------------
  // On-device AI (Chrome's built-in Gemini Nano). This is the ONLY AI tier
  // in this extension — everything runs locally in the browser, no network
  // call, no API key, no account, no quota, no rate limit, and therefore no
  // "quota exceeded" banner. Availability depends on Chrome version/flags/
  // hardware (see README), so this is always attempted defensively and a
  // plain local template is the fallback if it genuinely isn't available.
  function buildOnDeviceSystemPrompt(settings) {
    const env = settings?.environment?.trim();
    const mod = settings?.appName?.trim();
    const contextLine = env || mod
      ? `Context to help you write an accurate description (do not print this as its own section): environment = "${env || "unspecified"}", module/feature = "${mod || "unspecified"}".`
      : "";
    return [
      "You are a senior QA engineer. Rewrite the following raw, spoken bug transcript into clean, professional English.",
      "Remove filler words (um, uh, basically, like, you know), fix grammar, spelling, capitalization, and sentence structure. Keep every detail — do not summarize away information.",
      contextLine,
      "Respond with ONLY this format, nothing else, no preamble:",
      "**Title:** <max 10 words>",
      "",
      "**Description:**",
      "<well-written paragraph>",
      "",
      "**Attachments:** [Video recording attached]"
    ].filter(Boolean).join("\n");
  }

  async function generateWithOnDeviceAI(transcript, settings) {
    const systemPrompt = buildOnDeviceSystemPrompt(settings);

    // Current API shape (Chrome's Prompt API / "LanguageModel").
    const Modern = window.LanguageModel || self.LanguageModel;
    if (Modern) {
      const availability = await Modern.availability?.().catch(() => "unavailable");
      if (availability && availability !== "unavailable") {
        const session = await Modern.create({
          initialPrompts: [{ role: "system", content: systemPrompt }]
        });
        const text = (await session.prompt(`Raw transcript:\n${transcript}`)).trim();
        session.destroy?.();
        return text;
      }
    }

    // Older/legacy API shape some Chrome builds still expose.
    const legacyAi = window.ai || window.chrome?.aiOriginTrial;
    if (legacyAi?.languageModel) {
      const caps = await legacyAi.languageModel.capabilities?.().catch(() => null);
      if (caps && caps.available !== "no") {
        const session = await legacyAi.languageModel.create({ systemPrompt });
        const text = (await session.prompt(`Raw transcript:\n${transcript}`)).trim();
        session.destroy?.();
        return text;
      }
    }

    throw new Error("Chrome's on-device AI model isn't downloaded/enabled yet. Enable chrome://flags/#optimization-guide-on-device-model, relaunch Chrome, then let the model download at chrome://components — see Settings for details.");
  }

  class BugReporterApp {
    constructor(root, onClose) {
      this.root = root;
      this.onClose = onClose;
      this.recorder = new ScreenRecorder();
      this.transcriber = new TranscriptionService();
      this.settings = { ...DEFAULT_SETTINGS };
      this.state = {
        status: "idle",
        transcription: "",
        report: "",
        error: null,
        savedAt: null,
        minimised: false,
        currentRecordingId: null,
        currentTitle: ""
      };
    }

    async init() {
      this.settings = await loadSettings();
      this.render();
    }

    setState(patch) {
      Object.assign(this.state, patch);
      this.render();
    }

    // -- actions -----------------------------------------------------
    async startRecording() {
      this.setState({ error: null, transcription: "", report: "" });
      try {
        await this.recorder.start();
      } catch (err) {
        this.setState({ status: "error", error: err instanceof Error ? err.message : "Failed to start recording. Check permissions." });
        return;
      }
      try {
        this.transcriber.start(this.settings.language, (text) => this.setState({ transcription: text }));
      } catch (err) {
        console.warn("[BugReporter] Transcription unavailable:", err instanceof Error ? err.message : err);
      }
      this.setState({ status: "recording" });
    }

    async stopRecording() {
      this.setState({ status: "processing" });
      const finalTranscript = this.transcriber.stop();
      this.setState({ transcription: finalTranscript });

      let blob, durationMs;
      try {
        const result = await this.recorder.stop();
        blob = result.blob;
        durationMs = result.durationMs;
      } catch (err) {
        this.setState({ status: "error", error: "Recording stopped with an error. Partial data may be unavailable." });
        return;
      }

      const id = newRecordingId();
      const metadata = { id, createdAt: Date.now(), durationMs, transcription: finalTranscript, bugReport: "", bugTitle: "" };
      try {
        await saveRecording({ metadata, videoBlob: blob });
      } catch (err) {
        console.warn("[BugReporter] IndexedDB save failed:", err);
      }
      this.setState({ currentRecordingId: id, savedAt: nowLabel(), status: "idle" });
    }

    async generateReport() {
      if (!this.state.transcription.trim()) {
        this.setState({ error: "No transcription available. Record a session first." });
        return;
      }
      this.setState({ error: null, status: "processing" });

      let title = "", report = "";
      try {
        const onDeviceText = await generateWithOnDeviceAI(this.state.transcription, this.settings);
        const titleMatch = onDeviceText.match(/\*\*Title:\*\*\s*(.+)/);
        title = titleMatch ? titleMatch[1].trim() : generateFallbackTitle(this.state.transcription);
        report = onDeviceText;
        // Success — no banner. A banner on every successful generation just
        // trains people to ignore it.
      } catch (err) {
        console.warn("[BugReporter] On-device AI unavailable, using local fallback:", err);
        try {
          const fallback = buildLocalReport(this.state.transcription, this.settings);
          title = fallback.title;
          report = fallback.report;
          this.setState({ error: (err instanceof Error ? err.message : "On-device AI isn't available.") });
        } catch (err2) {
          this.setState({ status: "error", error: err2 instanceof Error ? err2.message : "Failed to generate bug report." });
          return;
        }
      }

      this.state.currentTitle = title;
      this.setState({ report, status: "report_generated", savedAt: nowLabel() });

      if (this.state.currentRecordingId) {
        try {
          const existing = await getRecording(this.state.currentRecordingId);
          if (existing) {
            existing.metadata.bugReport = report;
            existing.metadata.bugTitle = title;
            await saveRecording(existing);
          }
        } catch { /* best-effort only */ }
      }
    }

    async copyToSlack() {
      if (!this.state.report) return;
      try {
        const resp = await sendMessage({ type: "COPY_TO_CLIPBOARD", text: this.state.report });
        if (resp?.ok) {
          this.setState({ status: "copied" });
          setTimeout(() => this.setState({ status: "report_generated" }), 1800);
        } else {
          this.setState({ error: resp?.error || "Copy failed." });
        }
      } catch (err) {
        this.setState({ error: err instanceof Error ? err.message : "Copy failed." });
      }
    }

    async downloadVideo() {
      if (!this.state.currentRecordingId) {
        this.setState({ error: "No recording available to download." });
        return;
      }
      let videoBlob;
      try {
        const rec = await getRecording(this.state.currentRecordingId);
        videoBlob = rec?.videoBlob;
      } catch {
        this.setState({ error: "Failed to read recording from local storage." });
        return;
      }
      if (!videoBlob || videoBlob.size === 0) {
        this.setState({ error: "No video data found for this recording." });
        return;
      }

      const filename = this.state.currentTitle ? `${slugify(this.state.currentTitle)}.webm` : `bug-recording-${Date.now()}.webm`;
      const priorStatus = this.state.status;
      this.setState({ status: "processing" });

      try {
        const dataUrl = await blobToDataUrl(videoBlob);
        const resp = await sendMessage({ type: "DOWNLOAD_VIDEO", dataUrl, filename });
        if (!resp?.ok) throw new Error(resp?.error || "Download failed");
        this.setState({ status: priorStatus });
      } catch (err) {
        // Fallback: trigger a same-page download link directly.
        try {
          const url = URL.createObjectURL(videoBlob);
          const a = document.createElement("a");
          a.href = url; a.download = filename; a.style.display = "none";
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 30000);
          this.setState({ status: priorStatus });
        } catch (err2) {
          this.setState({ status: "error", error: "Download failed: " + (err2 instanceof Error ? err2.message : String(err2)) });
        }
      }
    }

    openSettings() {
      chrome.runtime.sendMessage({ type: "OPEN_SETTINGS" });
    }

    close() {
      if (this.state.status === "recording") this.recorder.cancel();
      this.transcriber.stop();
      this.onClose();
    }

    // -- render --------------------------------------------------------
    render() {
      this.root.querySelectorAll(".wrapper").forEach((n) => n.remove());

      const wrapper = el("div", { class: "wrapper" });
      const card = el("div", { class: "card" });
      wrapper.appendChild(card);
      card.appendChild(this.renderHeader());
      if (!this.state.minimised) card.appendChild(this.renderBody());

      this.root.appendChild(wrapper);
    }

    renderHeader() {
      const isRecording = this.state.status === "recording";
      const titleGroup = el("div", { class: "title-group" });
      if (isRecording) {
        titleGroup.appendChild(el("span", { class: "dot-wrap" }, [el("span", { class: "dot-ping" }), el("span", { class: "dot" })]));
      }
      titleGroup.appendChild(el("span", { class: "title" }, "Bug Reporter"));
      titleGroup.appendChild(this.renderBadge());

      const actions = el("div", { style: "display:flex;align-items:center;gap:4px;" }, [
        iconButton("Settings", () => this.openSettings(), gearIcon()),
        iconButton(this.state.minimised ? "Expand" : "Minimise", () => this.setState({ minimised: !this.state.minimised }), this.state.minimised ? chevronDown() : chevronUp()),
        iconButton("Close", () => this.close(), closeIcon(), true)
      ]);

      return el("div", { class: "header" }, [titleGroup, actions]);
    }

    renderBadge() {
      const meta = STATUS_META[this.state.status] || STATUS_META.idle;
      return el("span", { class: "badge", style: `background:${meta.bg};color:${meta.color};border-color:${meta.border};` }, meta.label);
    }

    renderBody() {
      const body = el("div", { class: "body" });
      const isRecording = this.state.status === "recording";
      const isProcessing = this.state.status === "processing";
      const hasReport = ["report_generated", "copied"].includes(this.state.status) || this.state.report.length > 0;

      body.appendChild(el("div", { class: "saved-at" }, this.state.savedAt ? `Last saved · ${this.state.savedAt}` : "Not yet saved"));

      if (this.state.status === "idle" && !this.state.transcription) {
        body.appendChild(el("div", { class: "hint" }, [textNode("Click "), el("strong", {}, "Start Recording"), textNode(" — Chrome will ask you to pick a screen and allow your microphone.")]));
      }

      if (isRecording) {
        body.appendChild(el("div", { class: "recording-banner" }, [el("span", {}, "🔴"), textNode(" Recording — speak your bug description now")]));
      }

      const controls = el("div", { class: "panel-box" });
      const controlsInner = el("div", { style: "display:flex;flex-direction:column;gap:7px;" });

      controlsInner.appendChild(
        isRecording
          ? button("■ Stop Recording", () => this.stopRecording(), { danger: true })
          : button("● Start Recording", () => this.startRecording(), { primary: true, disabled: isProcessing })
      );

      controlsInner.appendChild(button("↓ Download Video", () => this.downloadVideo(), { disabled: !this.state.currentRecordingId || isProcessing || isRecording }));
      controlsInner.appendChild(button("Generate Bug Report", () => this.generateReport(), { primary: true, disabled: isRecording || isProcessing || !this.state.transcription, loading: isProcessing }));
      controlsInner.appendChild(button(this.state.status === "copied" ? "✓ Copied to Clipboard!" : "Copy to Slack", () => this.copyToSlack(), { primary: true, disabled: !hasReport || isProcessing }));

      if (this.state.status === "copied") {
        controlsInner.appendChild(el("p", { class: "copied-note" }, "Paste into Slack now ✓"));
      }
      if (this.state.error) {
        controlsInner.appendChild(el("p", { class: "error-note" }, `⚠ ${this.state.error}`));
      }

      controls.appendChild(controlsInner);
      body.appendChild(controls);
      body.appendChild(el("div", { class: "divider" }));

      const textBox = el("div", { class: "panel-box" });
      const textInner = el("div", { style: "display:flex;flex-direction:column;gap:10px;" });
      textInner.appendChild(this.renderField("Raw Transcription", "Captured live while you spoke.", "Transcription appears here as you speak…", this.state.transcription, true, null));
      textInner.appendChild(this.renderField("Polished Bug Report", "Generated from your transcript — edit before copying to Slack.", "Click Generate Bug Report…", this.state.report, false, (val) => { this.state.report = val; }));
      textBox.appendChild(textInner);
      body.appendChild(textBox);

      body.appendChild(el("p", { class: "footnote" }, "On-device AI · nothing leaves your machine"));
      return body;
    }

    renderField(label, helper, placeholder, value, readOnly, onInput) {
      const field = el("div", { class: "field" });
      field.appendChild(el("label", {}, label));
      const textarea = document.createElement("textarea");
      textarea.rows = 4;
      textarea.placeholder = placeholder;
      textarea.value = value;
      if (readOnly) textarea.readOnly = true;
      if (onInput) textarea.addEventListener("input", (e) => onInput(e.target.value));
      field.appendChild(textarea);
      const footer = el("div", { class: "field-footer" }, [el("span", {}, helper), el("span", {}, `${value.length} chars`)]);
      field.appendChild(footer);
      return field;
    }
  }

  // -- small DOM helpers ----------------------------------------------
  function el(tag, attrs = {}, children) {
    const node = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs || {})) {
      if (key === "style") node.style.cssText = val;
      else node.setAttribute(key, val);
    }
    if (typeof children === "string") {
      node.textContent = children;
    } else if (Array.isArray(children)) {
      children.forEach((c) => node.appendChild(typeof c === "string" ? document.createTextNode(c) : c));
    }
    return node;
  }

  function textNode(text) { return document.createTextNode(text); }

  function button(label, onClick, { primary = false, danger = false, disabled = false, loading = false } = {}) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn" + (primary ? " primary" : "") + (danger ? " danger" : "");
    btn.disabled = disabled || loading;
    if (loading) btn.appendChild(el("span", { class: "spinner" }));
    btn.appendChild(textNode(loading ? "Processing…" : label));
    btn.addEventListener("click", onClick);
    return btn;
  }

  function iconButton(label, onClick, iconSvg, danger = false) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.className = "icon-btn" + (danger ? " danger" : "");
    btn.innerHTML = iconSvg;
    btn.addEventListener("click", onClick);
    return btn;
  }

  function gearIcon() {
    return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>';
  }
  function chevronDown() {
    return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>';
  }
  function chevronUp() {
    return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"></polyline></svg>';
  }
  function closeIcon() {
    return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
  }

  function nowLabel() {
    return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("FileReader failed"));
      reader.readAsDataURL(blob);
    });
  }
})();
