const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error("FAIL:", msg); }
  else console.log("PASS:", msg);
}

// ---------------------------------------------------------------------
// Fake indexedDB (jsdom has none) — minimal in-memory implementation.
// ---------------------------------------------------------------------
function makeFakeIndexedDB() {
  const store = new Map();
  const fakeReqSuccess = (result) => {
    const req = {};
    setTimeout(() => { req.result = result; req.onsuccess && req.onsuccess(); }, 0);
    return req;
  };
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: () => ({
      objectStore: () => ({
        put: (record) => { const req = fakeReqSuccess(undefined); store.set(record.metadata.id, record); return req; },
        get: (id) => fakeReqSuccess(store.get(id))
      }),
      oncomplete: null,
      set oncomplete(fn) { setTimeout(fn, 0); }
    }),
    close: () => {}
  };
  return {
    open: () => {
      const req = { result: db };
      setTimeout(() => { req.onupgradeneeded && req.onupgradeneeded(); req.onsuccess && req.onsuccess(); }, 0);
      return req;
    }
  };
}

// ---------------------------------------------------------------------
// Fake MediaRecorder / getDisplayMedia / getUserMedia / SpeechRecognition
// ---------------------------------------------------------------------
class FakeTrack { stop() {} }
class FakeMediaStream {
  constructor(tracks) { this._tracks = tracks || [new FakeTrack()]; }
  getVideoTracks() { return this._tracks.filter((t) => t.kind !== "audio"); }
  getAudioTracks() { return this._tracks.filter((t) => t.kind === "audio"); }
  getTracks() { return this._tracks; }
}

class FakeMediaRecorder {
  constructor(stream, opts) { this.stream = stream; this.opts = opts; this.state = "inactive"; }
  static isTypeSupported() { return true; }
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    if (this.ondataavailable) this.ondataavailable({ data: { size: 10 } });
    if (this.onstop) this.onstop();
  }
}

class FakeSpeechRecognition {
  constructor() {
    this.continuous = false;
    this.interimResults = false;
    FakeSpeechRecognition.lastInstance = this;
    FakeSpeechRecognition.instances.push(this);
  }
  start() {}
  stop() { this.onend && this.onend(); }
}
FakeSpeechRecognition.instances = [];

class FakeLanguageModel {
  static async availability() { return FakeLanguageModel._availability; }
  static async create() {
    return {
      prompt: async () => FakeLanguageModel._promptResponse,
      destroy() {}
    };
  }
}
FakeLanguageModel._availability = "unavailable"; // default: not available, so existing tests are unaffected
FakeLanguageModel._promptResponse = "";

async function main() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://example.com", runScripts: "dangerously" });
  const { window } = dom;

  // --- chrome mock ---
  let lastRuntimeMessage = null;
  const sentMessageTypes = [];
  let sendMessageHandler = async (msg) => ({ ok: true });
  const chrome = {
    runtime: {
      onMessage: { addListener: (fn) => { chrome.__listener = fn; } },
      sendMessage: (msg, cb) => {
        lastRuntimeMessage = msg;
        sentMessageTypes.push(msg.type);
        Promise.resolve(sendMessageHandler(msg)).then((resp) => cb && cb(resp));
      },
      lastError: undefined
    },
    storage: {
      sync: {
        get: (key, cb) => cb({ bugReporterSettings: { environment: "Staging", appName: "Checkout", language: "auto" } })
      }
    }
  };
  window.chrome = chrome;
  window.indexedDB = makeFakeIndexedDB();
  window.MediaRecorder = FakeMediaRecorder;
  window.MediaStream = FakeMediaStream;
  window.SpeechRecognition = FakeSpeechRecognition;
  window.webkitSpeechRecognition = FakeSpeechRecognition;
  window.LanguageModel = FakeLanguageModel;
  window.navigator.mediaDevices = {
    getDisplayMedia: async () => new FakeMediaStream([Object.assign(new FakeTrack(), { kind: "video" })]),
    getUserMedia: async () => new FakeMediaStream([Object.assign(new FakeTrack(), { kind: "audio" })])
  };

  // Run content.js inside the jsdom window context
  const code = fs.readFileSync(path.join(__dirname, "content.js"), "utf8");
  window.eval(code);

  assert(typeof chrome.__listener === "function", "content.js registered a chrome.runtime.onMessage listener");

  // --- TOGGLE_PANEL mounts the panel ---
  chrome.__listener({ type: "TOGGLE_PANEL" }, {}, () => {});
  await tick();
  const host = window.document.getElementById("bug-reporter-ext-host");
  assert(!!host, "panel host element was mounted on TOGGLE_PANEL");
  assert(!!host.shadowRoot, "panel uses a shadow root");

  const shadow = host.shadowRoot;
  const getButtonByText = (txt) => Array.from(shadow.querySelectorAll("button")).find((b) => b.textContent.includes(txt));

  assert(!!getButtonByText("Start Recording"), "Start Recording button is rendered");
  assert(!!getButtonByText("Generate Bug Report").disabled, "Generate Bug Report is disabled before any transcript exists");

  // --- Start recording ---
  getButtonByText("Start Recording").click();
  await tick();
  assert(!!shadow.querySelector(".recording-banner"), "recording banner shown after starting recording");
  assert(!!FakeSpeechRecognition.lastInstance, "speech recognition instance was started");

  // Simulate speech recognition producing a raw, messy transcript
  let rec = FakeSpeechRecognition.lastInstance;
  rec.onresult({
    resultIndex: 0,
    results: [{ 0: { transcript: "uh so basically when i click checkout button it just, like, freezes" }, isFinal: true }]
  });
  await tick();
  const transcriptBox = shadow.querySelectorAll("textarea")[0];
  assert(transcriptBox.value.includes("checkout button"), "raw transcript textarea reflects live speech result");

  // --- Regression test: reported bug was "each pause erases the previous
  // line instead of appending it". Real cause: Chrome ends a recognition
  // session before an utterance is ever marked final, and that text used to
  // be silently dropped on restart. Simulate exactly that: an interim-only
  // phrase, followed by a spontaneous onend (not a user-triggered stop).
  rec.onresult({ resultIndex: 0, results: [{ 0: { transcript: "in this tab" }, isFinal: false }] });
  await tick();
  assert(shadow.querySelectorAll("textarea")[0].value.includes("in this tab"), "unfinalized phrase shows up live while still interim");

  const instanceCountBefore = FakeSpeechRecognition.instances.length;
  rec.onend(); // simulate Chrome ending the session on its own mid-utterance
  await tick();
  assert(FakeSpeechRecognition.instances.length === instanceCountBefore + 1, "a fresh recognizer instance is created to keep listening after a spontaneous end");
  assert(shadow.querySelectorAll("textarea")[0].value.includes("in this tab"), "BUG FIX: the never-finalized phrase is committed instead of being erased when the session restarts");

  // Continue speaking on the new session — old text must still be there,
  // not replaced by the next line (this was the exact reported symptom).
  rec = FakeSpeechRecognition.lastInstance;
  rec.onresult({ resultIndex: 0, results: [{ 0: { transcript: "UI is mismatching" }, isFinal: true }] });
  await tick();
  const combined = shadow.querySelectorAll("textarea")[0].value;
  assert(combined.includes("in this tab") && combined.includes("UI is mismatching"), "BUG FIX: text from before the restart and after it both survive, concatenated, instead of the later line replacing the earlier one");

  // --- Stop recording ---
  getButtonByText("■ Stop Recording").click();
  await tick(20);
  assert(!getButtonByText("■ Stop Recording"), "stop button is gone after stopping (state back to idle)");
  assert(!!getButtonByText("Generate Bug Report") && !getButtonByText("Generate Bug Report").disabled, "Generate Bug Report enabled once a transcript exists");

  // --- Generate report with on-device AI unavailable (forces the raw local fallback) ---
  FakeLanguageModel._availability = "unavailable";
  getButtonByText("Generate Bug Report").click();
  await tick(20);
  const reportBox = shadow.querySelectorAll("textarea")[1];
  assert(reportBox.value.includes("**Title:**"), "local fallback report contains a Title section");
  assert(reportBox.value.includes("**Description:**"), "local fallback report contains a Description section");
  assert(!reportBox.value.includes("**Environment:**"), "local fallback report no longer includes an Environment section");
  assert(!reportBox.value.includes("Steps to Reproduce"), "local fallback report no longer includes Steps to Reproduce");
  assert(!!shadow.querySelector(".error-note") && shadow.querySelector(".error-note").textContent.includes("on-device AI"), "explains that the on-device model isn't available, so the raw draft is shown");

  // --- Generate report again, this time on-device AI is available: must succeed with NO banner ---
  FakeLanguageModel._availability = "available";
  FakeLanguageModel._promptResponse = "**Title:** Checkout button freezes on click\n\n**Description:**\nClicking checkout freezes the page.\n\n**Attachments:** [Video recording attached]";
  getButtonByText("Generate Bug Report").click();
  await tick(20);
  const reportBox2 = shadow.querySelectorAll("textarea")[1];
  assert(reportBox2.value.includes("Checkout button freezes on click"), "polished on-device report replaces the local fallback text");
  assert(!shadow.querySelector(".error-note"), "REGRESSION CHECK: no alarming banner is shown on a successful generation — it should look identical to any other successful action");

  // --- No cloud calls anywhere: GENERATE_BUG_REPORT should never be sent to background ---
  assert(!sentMessageTypes.includes("GENERATE_BUG_REPORT"), "report generation never round-trips through chrome.runtime.sendMessage — it's fully local/on-device, no background/cloud call involved");

  // --- Copy to Slack ---
  getButtonByText("Copy to Slack").click();
  await tick(20);
  assert(lastRuntimeMessage.type === "COPY_TO_CLIPBOARD" && lastRuntimeMessage.text.includes("Checkout button freezes"), "Copy to Slack sends the currently-displayed report text to background");
  assert(!!getButtonByText("✓ Copied to Clipboard!"), "UI shows copied confirmation state");

  // --- Download video ---
  getButtonByText("↓ Download Video").click();
  await tick(20);
  assert(lastRuntimeMessage.type === "DOWNLOAD_VIDEO" && /\.webm$/.test(lastRuntimeMessage.filename), "Download Video sends a DOWNLOAD_VIDEO message with a .webm filename");

  console.log(failures === 0 ? "\nALL CONTENT.JS INTEGRATION TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

function tick(ms = 5) { return new Promise((r) => setTimeout(r, ms)); }

main().catch((err) => { console.error("Test harness crashed:", err); process.exit(1); });
