const fs = require("fs");
const path = require("path");
const vm = require("vm");

let failures = 0;
function assert(cond, msg) {
  if (!cond) { failures++; console.error("FAIL:", msg); }
  else console.log("PASS:", msg);
}

function loadBackground({ downloadImpl, execScriptImpl, tabsQueryImpl, openOptionsImpl } = {}) {
  const listeners = [];
  const sandbox = {
    console,
    setTimeout,
    fetch: async () => { throw new Error("background.js should never call fetch — there is no cloud AI call anymore"); },
    chrome: {
      runtime: {
        onInstalled: { addListener: () => {} },
        onMessage: { addListener: (fn) => listeners.push(fn) },
        openOptionsPage: openOptionsImpl || (() => {}),
        lastError: undefined
      },
      tabs: {
        query: tabsQueryImpl || ((opts, cb) => cb([{ id: 1, url: "https://example.com" }])),
        sendMessage: (tabId, msg, cb) => cb && cb({ ok: true })
      },
      scripting: { executeScript: execScriptImpl || ((opts, cb) => cb && cb([{ result: undefined }])) },
      downloads: { download: downloadImpl || ((opts, cb) => cb(1)) }
    }
  };
  const context = vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(__dirname, "background.js"), "utf8");
  vm.runInContext(code, context, { filename: "background.js" });
  return { listener: listeners[0], sandbox };
}

function dispatch(listener, msg, sender = {}) {
  return new Promise((resolve) => {
    const isAsync = listener(msg, sender, resolve);
    if (!isAsync) resolve(undefined);
  });
}

async function main() {
  // --- No cloud AI plumbing left at all ---
  {
    const { listener } = loadBackground();
    const resp = await dispatch(listener, { type: "GENERATE_BUG_REPORT", transcript: "some bug" });
    assert(resp.ok === false, "GENERATE_BUG_REPORT is no longer a recognized message type — AI now runs entirely on-device in content.js");
  }

  // --- PING ---
  {
    const { listener } = loadBackground();
    const resp = await dispatch(listener, { type: "PING" });
    assert(resp.ok === true, "PING responds ok");
  }

  // --- OPEN_SETTINGS ---
  {
    let opened = false;
    const { listener } = loadBackground({ openOptionsImpl: () => { opened = true; } });
    const resp = await dispatch(listener, { type: "OPEN_SETTINGS" });
    assert(opened === true && resp.ok === true, "OPEN_SETTINGS calls chrome.runtime.openOptionsPage");
  }

  // --- DOWNLOAD_VIDEO ---
  {
    let captured;
    const { listener } = loadBackground({
      downloadImpl: (opts, cb) => { captured = opts; cb(42); }
    });
    const resp = await dispatch(listener, { type: "DOWNLOAD_VIDEO", dataUrl: "data:video/webm;base64,AAAA", filename: "bug-1.webm" });
    assert(resp.ok === true && resp.downloadId === 42, "DOWNLOAD_VIDEO triggers chrome.downloads.download and returns the download id");
    assert(captured.filename === "bug-1.webm" && captured.saveAs === false, "download is triggered with the given filename and no save-as prompt");
  }

  // --- DOWNLOAD_VIDEO missing args ---
  {
    const { listener } = loadBackground();
    const resp = await dispatch(listener, { type: "DOWNLOAD_VIDEO" });
    assert(resp.ok === false, "DOWNLOAD_VIDEO rejects a request with no dataUrl/filename");
  }

  // --- Unknown message type ---
  {
    const { listener } = loadBackground();
    const resp = await dispatch(listener, { type: "SOMETHING_UNKNOWN" });
    assert(resp.ok === false, "unknown message types are rejected gracefully");
  }

  // --- No message type at all ---
  {
    const { listener } = loadBackground();
    const resp = await dispatch(listener, {});
    assert(resp.ok === false, "a message with no type is rejected gracefully");
  }

  console.log(failures === 0 ? "\nALL BACKGROUND.JS UNIT TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => { console.error("Test harness crashed:", err); process.exit(1); });
