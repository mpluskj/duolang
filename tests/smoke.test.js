/* DuoLang automated smoke & unit tests using Node built-in test runner */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");

function createBrowserSandbox(fetchMock) {
  const storage = new Map();
  const listeners = {};
  const sandbox = {
    window: null,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    fetch: fetchMock || (() => Promise.reject(new Error("fetch not mocked"))),
    CustomEvent: function (name) { this.type = name; },
    Audio: undefined,
    speechSynthesis: null,
    SpeechRecognition: undefined,
    webkitSpeechRecognition: undefined,
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Error,
    encodeURIComponent,
    decodeURIComponent
  };
  sandbox.window = sandbox;
  sandbox.window.location = { protocol: "http:", hostname: "localhost" };
  sandbox.window.isSecureContext = true;
  sandbox.window.addEventListener = (ev, fn) => { listeners[ev] = fn; };
  sandbox.window.dispatchEvent = () => {};
  vm.createContext(sandbox);
  return sandbox;
}

function loadScript(sandbox, relPath) {
  const code = fs.readFileSync(path.join(root, relPath), "utf8");
  vm.runInContext(code, sandbox, { filename: relPath });
}

test("all core and data scripts load cleanly and build 120 lessons", () => {
  const sb = createBrowserSandbox();
  [
    "js/data/beginner-a.js",
    "js/data/beginner-b.js",
    "js/data/intermediate-a.js",
    "js/data/intermediate-b.js",
    "js/data/advanced-a.js",
    "js/data/advanced-b.js",
    "js/data/situations.js",
    "js/data/course.js",
    "js/core/speech.js",
    "js/core/store.js",
    "js/core/gemini.js",
    "js/core/exercises.js"
  ].forEach((f) => loadScript(sb, f));

  assert.equal(sb.DL.units.length, 24);
  assert.equal(Object.keys(sb.DL.lessonById).length, 120);
  const built = sb.DL.ex.buildLesson(sb.DL.units[0], 0, sb.DL.curriculum.beginner);
  assert.ok(built.exercises.length >= 6);
});

test("store excludes geminiKeys on export by default and preserves keys on import", () => {
  const sb = createBrowserSandbox();
  loadScript(sb, "js/core/store.js");

  sb.DL.store.setSetting("geminiKeys", ["AIzaTestKey123456"]);
  const exportedSafe = sb.DL.store.exportData(false);
  assert.deepEqual(Array.from(exportedSafe.state.settings.geminiKeys), []);

  const exportedWithKeys = sb.DL.store.exportData(true);
  assert.deepEqual(Array.from(exportedWithKeys.state.settings.geminiKeys), ["AIzaTestKey123456"]);

  // Import safe backup should not wipe existing local keys
  assert.equal(sb.DL.store.importData(exportedSafe), true);
  assert.deepEqual(Array.from(sb.DL.store.state.settings.geminiKeys), ["AIzaTestKey123456"]);
});

test("store saveCustomWord and saveAiChatRecord work and cap history at 10", () => {
  const sb = createBrowserSandbox();
  loadScript(sb, "js/core/store.js");

  const word = sb.DL.store.saveCustomWord({
    en: "Could you break that down?",
    ko: "조금 더 풀어서 설명해 주실래요?"
  });
  assert.ok(word && word.id.startsWith("ai-"));
  assert.equal(word.starred, true);
  assert.equal(sb.DL.store.allWordsList().some((w) => w.id === word.id), true);

  for (let i = 0; i < 12; i++) {
    sb.DL.store.saveAiChatRecord({
      scenario: { id: "daily", title: "Topic " + i, emoji: "☕", role: "Emma" },
      stage: 2,
      messages: [{ role: "user", text: "Hi " + i }]
    });
  }
  assert.equal(sb.DL.store.getAiHistory().length, 10);
  assert.equal(sb.DL.store.getAiHistory()[0].title, "Topic 11");
});

test("gemini testKey falls back automatically on HTTP 404 to next active model", async () => {
  const calls = [];
  const fetchMock = async (url) => {
    calls.push(url);
    if (url.includes("gemini-3.5-flash-lite")) {
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: { message: "Model not found" } })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: "OK" }] } }] })
    };
  };

  const sb = createBrowserSandbox(fetchMock);
  loadScript(sb, "js/core/store.js");
  loadScript(sb, "js/core/gemini.js");

  const result = await new Promise((resolve) => {
    sb.DL.gemini.testKey("AIzaFakeKey123456", (ok, msg, model) => resolve({ ok, msg, model }));
  });

  assert.equal(result.ok, true);
  assert.equal(result.model, "gemini-3.8-flash");
  assert.equal(calls.length, 2);
});

test("gemini generateReply rotates key on 429 and only commits history on success", async () => {
  const urls = [];
  const fetchMock = async (url) => {
    urls.push(url);
    if (url.includes("key=KEY1")) {
      return {
        ok: false,
        status: 429,
        json: async () => ({ error: { message: "Quota exceeded" } })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usageMetadata: { totalTokenCount: 42 },
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                en: "Hello there!",
                ko: "안녕하세요!",
                correction: null,
                suggestedReplies: ["Hi!"],
                stage: 1
              })
            }]
          }
        }]
      })
    };
  };

  const sb = createBrowserSandbox(fetchMock);
  loadScript(sb, "js/core/store.js");
  loadScript(sb, "js/core/gemini.js");
  sb.DL.store.setSetting("geminiKeys", ["KEY1", "KEY2"]);

  const session = { scenario: sb.DL.gemini.SCENARIOS[0], stage: 1, history: [] };
  const res = await new Promise((resolve) => {
    sb.DL.gemini.generateReply(session, "Hi!", resolve);
  });

  assert.equal(res.ok, true);
  assert.equal(res.data.en, "Hello there!");
  assert.equal(urls.length, 2);
  assert.equal(session.history.length, 2);
});

test("speech splitTtsChunks splits long sentences and long single sentences cleanly", () => {
  const sb = createBrowserSandbox();
  loadScript(sb, "js/core/speech.js");

  const multi = "First sentence is here. Second sentence is also here! Third sentence? Fourth sentence.";
  const chunks1 = Array.from(sb.DL.speech.splitTtsChunks(multi, 45));
  assert.ok(chunks1.length >= 2);
  assert.ok(chunks1.every((c) => c.length <= 45));

  const longSingle = "word ".repeat(30).trim(); // 149 chars, no punctuation
  const chunks2 = Array.from(sb.DL.speech.splitTtsChunks(longSingle, 40));
  assert.ok(chunks2.length >= 4);
  assert.ok(chunks2.every((c) => c.length <= 40));
});

test("gemini adaptive scenarios reflect current unit progress and weak/review words", () => {
  const sb = createBrowserSandbox();
  [
    "js/data/beginner-a.js",
    "js/data/beginner-b.js",
    "js/data/intermediate-a.js",
    "js/data/intermediate-b.js",
    "js/data/advanced-a.js",
    "js/data/advanced-b.js",
    "js/data/situations.js",
    "js/data/course.js",
    "js/core/store.js",
    "js/core/gemini.js"
  ].forEach((f) => loadScript(sb, f));

  sb.DL.store.setLevel("intermediate");
  sb.DL.store.saveCustomWord({ en: "I'd like to reschedule.", ko: "일정을 변경하고 싶어요." });
  const unitScen = sb.DL.gemini.createAdaptiveScenario("unit-focus");
  const reviewScen = sb.DL.gemini.createAdaptiveScenario("review-focus");

  assert.equal(unitScen.id, "unit-focus");
  assert.ok(unitScen.targetExpressions.length > 0);
  assert.equal(reviewScen.id, "review-focus");
  assert.ok(reviewScen.targetExpressions.some((t) => t.en === "I'd like to reschedule."));

  const prompt = sb.DL.gemini.buildSystemInstruction(reviewScen, "intermediate", true);
  assert.ok(prompt.includes("B1-B2"));
  assert.ok(prompt.includes("I'd like to reschedule."));
  assert.ok(prompt.includes("coachKo"));
  assert.ok(prompt.includes("1:1 English Teacher"));

  const freePrompt = sb.DL.gemini.buildSystemInstruction(reviewScen, "intermediate", false);
  assert.ok(freePrompt.includes('"coachKo": null'));
});

test("gemini synthesizeSpeech returns audio dataUri, rotates on 429, and caches results", async () => {
  let callCount = 0;
  const fetchMock = async (url) => {
    callCount++;
    if (url.includes("key=KEY1")) {
      return {
        ok: false,
        status: 429,
        json: async () => ({ error: { message: "Quota exceeded" } })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usageMetadata: { totalTokenCount: 15 },
        candidates: [{
          content: {
            parts: [{
              inlineData: {
                mimeType: "audio/wav",
                data: "UklGRiQAAABXQVZFZm10"
              }
            }]
          }
        }]
      })
    };
  };

  const sb = createBrowserSandbox(fetchMock);
  loadScript(sb, "js/core/store.js");
  loadScript(sb, "js/core/gemini.js");
  sb.DL.store.setSetting("geminiKeys", ["KEY1", "KEY2"]);
  sb.DL.store.setSetting("geminiVoice", "Puck");

  const res1 = await new Promise((resolve) => {
    sb.DL.gemini.synthesizeSpeech("Hello world!", {}, resolve);
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.voice, "Puck");
  assert.ok(res1.dataUri.startsWith("data:audio/wav;base64,"));
  assert.equal(callCount, 2);

  // Second call for same text+voice should hit memory cache without calling fetch
  const res2 = await new Promise((resolve) => {
    sb.DL.gemini.synthesizeSpeech("Hello world!", {}, resolve);
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.voice, "Puck");
  assert.equal(res2.cached, true);
  assert.equal(callCount, 2);
});

test("all data-action attributes have handlers and sw.js shell files exist", () => {
  const views = fs.readFileSync(path.join(root, "js/views.js"), "utf8");
  const lesson = fs.readFileSync(path.join(root, "js/lesson.js"), "utf8");
  const app = fs.readFileSync(path.join(root, "js/app.js"), "utf8");
  const sw = fs.readFileSync(path.join(root, "sw.js"), "utf8");

  const actions = new Set();
  for (const txt of [views, lesson]) {
    for (const m of txt.matchAll(/data-action="([^"]+)"/g)) {
      if (!m[1].includes("'")) actions.add(m[1]);
    }
  }
  const handled = new Set();
  for (const txt of [app, lesson]) {
    for (const m of txt.matchAll(/case\s+"([^"]+)":/g)) handled.add(m[1]);
  }
  assert.deepEqual([...actions].filter((a) => !handled.has(a)), []);

  const shellFiles = [...sw.matchAll(/"(\.\/[^"]+)"/g)].map((m) => m[1]);
  const missing = shellFiles.filter((p) => p !== "./" && !fs.existsSync(path.join(root, p.slice(2))));
  assert.deepEqual(missing, []);
});
