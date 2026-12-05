/* DuoLang — Gemini AI Free-talking with Multi-Key Rotation & Context Memory */
window.DL = window.DL || {};

DL.gemini = (function () {
  var MODEL_CANDIDATES = ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-flash-latest"];
  var TTS_MODEL_CANDIDATES = ["gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts"];
  var activeModel = MODEL_CANDIDATES[0];
  var activeTtsModel = TTS_MODEL_CANDIDATES[0];
  var API_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";

  var GEMINI_VOICES = [
    { id: "Kore", label: "Kore · 차분하고 또렷한 여성" },
    { id: "Zephyr", label: "Zephyr · 밝고 경쾌한 여성" },
    { id: "Aoede", label: "Aoede · 따뜻하고 자연스러운 여성" },
    { id: "Puck", label: "Puck · 친근하고 활기찬 남성" },
    { id: "Charon", label: "Charon · 중후하고 안정적인 남성" }
  ];

  var ttsCache = {};
  var ttsInflight = {};
  var ttsCacheOrder = [];
  var TTS_CACHE_LIMIT = 40;

  var activeKeyIndex = 0;
  var keyStats = {}; // { [key]: { calls: 0, tokens: 0, errors: 0, lastUsed: 0 } }

  function getKeys() {
    var raw = (DL.store && DL.store.state.settings.geminiKeys) || [];
    if (typeof raw === "string") {
      return raw.split(/[\n,;]+/).map(function (k) { return k.trim(); }).filter(Boolean);
    }
    return Array.isArray(raw) ? raw.map(function (k) { return String(k).trim(); }).filter(Boolean) : [];
  }

  function hasKey() {
    return getKeys().length > 0;
  }

  function getActiveKey() {
    var keys = getKeys();
    if (!keys.length) return null;
    if (activeKeyIndex >= keys.length) activeKeyIndex = 0;
    return keys[activeKeyIndex];
  }

  function rotateKey() {
    var keys = getKeys();
    if (keys.length <= 1) return null;
    var prev = activeKeyIndex;
    activeKeyIndex = (activeKeyIndex + 1) % keys.length;
    return { prevIndex: prev, newIndex: activeKeyIndex, key: keys[activeKeyIndex] };
  }

  function recordUsage(key, tokenCount, isError) {
    if (!key) return;
    var masked = key.slice(0, 4) + "..." + key.slice(-4);
    if (!keyStats[masked]) {
      keyStats[masked] = { calls: 0, tokens: 0, errors: 0, lastUsed: Date.now() };
    }
    keyStats[masked].calls++;
    keyStats[masked].tokens += (tokenCount || 0);
    keyStats[masked].lastUsed = Date.now();
    if (isError) keyStats[masked].errors++;
  }

  function getStats() {
    return keyStats;
  }

  /* 4-stage Conversation Framework */
  var STAGES = [
    { no: 1, name: "오프닝 & 스몰토크", desc: "편안한 인사와 오늘의 기분, 가벼운 근황 나누기" },
    { no: 2, name: "주제 탐구 & 핵심 대화", desc: "상황에 몰입하여 구체적인 생각과 의견 표현하기" },
    { no: 3, name: "심화 & 돌발 상황", desc: "예상치 못한 질문이나 문제 상황에 유연하게 대처하기" },
    { no: 4, name: "마무리 & 맞춤 피드백", desc: "대화 요약, 칭찬, 더 자연스러운 표현 팁 받기" }
  ];

  var SCENARIOS = [
    {
      id: "daily",
      emoji: "☕",
      title: "자유 일상 & 취미 스몰토크",
      desc: "오늘 하루, 취미, 주말 계획에 대해 친구와 수다 떨듯 대화해요.",
      role: "Friendly American Friend (Emma)",
      stageGoal: "편안하게 감정과 일상 공유하기"
    },
    {
      id: "travel",
      emoji: "✈️",
      title: "해외여행 돌발 상황 해결",
      desc: "공항 수하물 분실, 호텔 룸 체인지 등 여행 중 돌발 상황을 해결해요.",
      role: "Airport/Hotel Staff & Local Guide (Alex)",
      stageGoal: "돌발 상황에서 원하는 바를 정확히 요구하기"
    },
    {
      id: "business",
      emoji: "💼",
      title: "글로벌 비즈니스 & 의견 조율",
      desc: "프로젝트 진행 상황, 일정 조율, 의견 제안을 프로페셔널하게 연습해요.",
      role: "Global Project Manager (David)",
      stageGoal: "격식 있는 어조로 명확하고 정중하게 설득하기"
    },
    {
      id: "interview",
      emoji: "🎯",
      title: "영어 면접 & 자기소개",
      desc: "강점, 경험, 위기 극복 스토리를 조리 있게 답변하는 인터뷰 훈련.",
      role: "Interviewer (Sarah)",
      stageGoal: "핵심 성과와 역량을 자신감 있게 어필하기"
    },
    {
      id: "debate",
      emoji: "🔥",
      title: "찬반 토론 & 생각 표현하기",
      desc: "AI 기술, 원격 근무 등 흥미로운 이슈에 대해 내 주장을 논리적으로 펴요.",
      role: "Debate Partner (Leo)",
      stageGoal: "상대방 의견을 존중하며 근거를 들어 반론하기"
    }
  ];

  function getAdaptiveContext() {
    var level = (DL.store && DL.store.state && DL.store.state.profile && DL.store.state.profile.level) || "beginner";
    var pos = null;
    if (DL.store && DL.store.currentPosition && DL.levelLessons) {
      try { pos = DL.store.currentPosition(level); } catch (e) { pos = null; }
    }
    var unit = pos && pos.unit ? pos.unit : null;

    var unitPatterns = [];
    if (unit) {
      (unit.patterns || []).slice(0, 4).forEach(function (p) {
        if (p && p[0]) unitPatterns.push({ en: p[0], ko: p[1] || "" });
      });
      if (unitPatterns.length < 4) {
        (unit.vocab || []).slice(0, 4 - unitPatterns.length).forEach(function (v) {
          if (v && v.en) unitPatterns.push({ en: v.en, ko: v.ko || "" });
        });
      }
    }

    var reviewTargets = [];
    var seen = {};
    if (DL.store && DL.store.weakWords) {
      DL.store.weakWords(5).forEach(function (w) {
        var k = String(w.en || "").toLowerCase();
        if (k && !seen[k]) { seen[k] = 1; reviewTargets.push({ en: w.en, ko: w.ko || "" }); }
      });
    }
    if (DL.store && DL.store.dueWords) {
      DL.store.dueWords(6).forEach(function (w) {
        var k = String(w.en || "").toLowerCase();
        if (k && !seen[k] && reviewTargets.length < 6) {
          seen[k] = 1;
          reviewTargets.push({ en: w.en, ko: w.ko || "" });
        }
      });
    }

    return {
      level: level,
      unit: unit,
      unitPatterns: unitPatterns,
      reviewTargets: reviewTargets
    };
  }

  function createAdaptiveScenario(mode) {
    var ctx = getAdaptiveContext();
    var unitTitle = ctx.unit ? ("Unit " + ctx.unit.no + " · " + ctx.unit.title) : "현재 학습 유닛";

    if (mode === "review-focus") {
      var targets = ctx.reviewTargets.length ? ctx.reviewTargets : ctx.unitPatterns;
      return {
        id: "review-focus",
        emoji: "🔁",
        title: "복습 · 약점 표현 실전 회화",
        desc: ctx.reviewTargets.length
          ? "오늘 복습이 필요하거나 자주 틀린 표현 " + targets.length + "개를 실제 대화로 복습해요."
          : "아직 오답이 없어 현재 유닛의 핵심 표현으로 실전 복습을 진행해요.",
        role: "Adaptive Review Coach (Claire)",
        stageGoal: "복습/약점 표현을 자연스러운 문장 속에서 직접 말해 보기",
        targetExpressions: targets.slice(0, 5)
      };
    }

    return {
      id: "unit-focus",
      emoji: "🎯",
      title: unitTitle + " 맞춤 회화",
      desc: "지금 배우고 있는 과정(" + unitTitle + ")의 핵심 패턴을 AI와 바로 연습해요.",
      role: "Curriculum Conversation Coach (Emma) for " + unitTitle,
      stageGoal: "현재 유닛의 핵심 패턴을 대화에 자연스럽게 적용하기",
      targetExpressions: ctx.unitPatterns.slice(0, 5)
    };
  }

  function buildSystemInstruction(scenario, level, tutorMode) {
    var lvlDesc = level === "beginner" ? "A1-A2 (Use simple, clear sentences with friendly vocabulary. Keep responses under 2-3 sentences.)"
      : level === "intermediate" ? "B1-B2 (Use natural conversational idioms and compound sentences. 3-4 sentences.)"
      : "C1 (Use sophisticated vocabulary, natural transitions, and authentic nuances.)";

    var ctx = getAdaptiveContext();
    var targets = (scenario.targetExpressions && scenario.targetExpressions.length)
      ? scenario.targetExpressions
      : ctx.unitPatterns.slice(0, 3);

    var targetBlock = targets.length
      ? "\nTARGET EXPRESSIONS FOR THIS LEARNER (Weave situations where the learner can naturally practice these, and gently praise or reinforce when they use them):\n" +
        targets.map(function (t) { return "- \"" + t.en + "\"" + (t.ko ? " (" + t.ko + ")" : ""); }).join("\n") + "\n"
      : "";

    var unitNote = ctx.unit
      ? "Current Curriculum Unit: Unit " + ctx.unit.no + " (" + ctx.unit.title + ", " + (ctx.unit.cefr || "") + ").\n"
      : "";

    var isTutor = tutorMode !== false;
    var roleIntro = isTutor
      ? "You are DuoLang 1:1 English Teacher, a warm and skilled bilingual (Korean-English) personal speaking coach. " +
        "Act as a real 1:1 tutor leading the conversation in '" + scenario.title + "' (Character: " + scenario.role + "). " +
        "In every turn, teach one bite-sized grammar rule or sentence pattern in Korean inside 'coachKo' and specifically invite the learner to try using it in their next English reply."
      : "You are DuoLang AI Tutor, an encouraging and world-class English conversation partner. " +
        "Role: " + scenario.role + " in topic '" + scenario.title + "'.";

    var coachRule = isTutor
      ? '  "coachKo": "1:1 강사의 자연스러운 한국어 구어체 음성 코칭 (이모지·기호 없이 1~2문장: 지금 대화에 쓸 핵심 문법 규칙이나 어순을 친절하게 설명하고, 이번 턴에 그 패턴으로 영어로 말해 보도록 제안)",\n'
      : '  "coachKo": null,\n';

    return roleIntro + "\n" +
      "Learner's English Level: " + lvlDesc + ".\n" +
      unitNote + targetBlock + "\n" +
      "CRITICAL RESPONSE FORMAT RULES (Follow STRICTLY):\n" +
      "1. 'en' MUST contain ONLY natural spoken English matching the learner's level (no Korean, no markdown, suitable for direct TTS playback).\n" +
      "2. Advance the conversation according to the current stage (1: Warmup -> 2: Topic -> 3: Twist/Challenge -> 4: Wrap-up).\n" +
      "3. If the user made grammar/vocabulary mistakes or could say something much more naturally, explain gently in Korean in 'correction'.\n" +
      (isTutor ? "4. In 'coachKo', clearly explain one useful grammar rule/pattern in Korean and suggest a specific way for the learner to reply using it. Make 'suggestedReplies' match that grammar rule.\n" : "") +
      "5. Format your entire output as valid JSON:\n" +
      "{\n" +
      '  "en": "Your spoken English reply here",\n' +
      '  "ko": "자연스러운 한국어 번역",\n' +
      coachRule +
      '  "correction": "사용자가 말한 문장에 대한 팁 (있을 경우: 더 자연스러운 표현 / 문법 교정, 없을 경우 null)",\n' +
      '  "suggestedReplies": ["방금 설명한 패턴을 활용한 추천 답변 1", "추천 답변 2"],\n' +
      '  "stage": 1 to 4\n' +
      "}";
  }

  function extractErrorMessage(res) {
    return res.json()
      .then(function (body) {
        var msg = body && body.error && body.error.message;
        return msg ? ("HTTP " + res.status + " (" + msg + ")") : ("HTTP " + res.status);
      })
      .catch(function () {
        return "HTTP " + res.status;
      });
  }

  function discoverFlashModel(key) {
    var url = "https://generativelanguage.googleapis.com/v1beta/models?key=" + encodeURIComponent(key);
    return fetch(url)
      .then(function (res) {
        if (!res.ok) return null;
        return res.json();
      })
      .then(function (data) {
        if (!data || !Array.isArray(data.models)) return null;
        var candidates = data.models.filter(function (m) {
          var methods = m.supportedGenerationMethods || [];
          return methods.indexOf("generateContent") >= 0 && m.name;
        }).map(function (m) {
          return m.name.replace(/^models\//, "");
        });
        if (!candidates.length) return null;
        var preferred = candidates.filter(function (n) { return /flash-lite/i.test(n); })[0]
          || candidates.filter(function (n) { return /flash/i.test(n); })[0]
          || candidates.filter(function (n) { return /^gemini-/i.test(n); })[0]
          || candidates[0];
        return preferred || null;
      })
      .catch(function () { return null; });
  }

  function requestGenerate(key, model, payload) {
    var url = API_BASE + encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(key);
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      if (res.ok) return res.json();
      return extractErrorMessage(res).then(function (msg) {
        var err = new Error(msg);
        err.status = res.status;
        throw err;
      });
    });
  }

  /* Core API Request with Auto-rotation & Model Fallback */
  function generateReply(session, userMessage, cb) {
    var keys = getKeys();
    if (!keys.length) {
      if (cb) cb({ error: "no_keys", message: "Gemini API 키를 먼저 등록해 주세요." });
      return;
    }

    var level = (DL.store && DL.store.state.profile.level) || "beginner";
    var systemPrompt = buildSystemInstruction(session.scenario, level, session.tutorMode !== false);

    var recentHistory = session.history.slice(-10);
    var contents = recentHistory.map(function (h) {
      return {
        role: h.role === "user" ? "user" : "model",
        parts: h.parts
      };
    });
    contents.push({ role: "user", parts: [{ text: userMessage }] });

    var useCompactConfig = true;
    function buildPayload() {
      var genCfg = {
        temperature: 0.7,
        responseMimeType: "application/json"
      };
      if (useCompactConfig) {
        genCfg.maxOutputTokens = 380;
      }
      return {
        contents: contents,
        systemInstruction: {
          parts: [{ text: systemPrompt }]
        },
        generationConfig: genCfg
      };
    }

    var keyAttempts = 0;
    var maxKeyAttempts = keys.length;
    var modelQueue = [activeModel].concat(MODEL_CANDIDATES.filter(function (m) { return m !== activeModel; }));
    var modelIdx = 0;
    var discoveredTried = false;

    function trySend() {
      var currentKey = getActiveKey();
      var currentModel = modelQueue[modelIdx] || activeModel;

      requestGenerate(currentKey, currentModel, buildPayload())
        .then(function (data) {
          activeModel = currentModel;
          var tokenCount = data.usageMetadata ? data.usageMetadata.totalTokenCount : 0;
          recordUsage(currentKey, tokenCount, false);

          var candidate = data.candidates && data.candidates[0];
          var text = candidate && candidate.content && candidate.content.parts && candidate.content.parts[0] && candidate.content.parts[0].text;
          if (!text) throw new Error("Gemini로부터 응답을 받지 못했습니다.");

          var parsed;
          try {
            parsed = JSON.parse(text);
          } catch (e) {
            parsed = {
              en: text,
              ko: "번역을 생성하지 못했습니다.",
              coachKo: null,
              correction: null,
              suggestedReplies: [],
              stage: session.stage || 1
            };
          }

          // Commit compact turns (English reply only) to keep input tokens small & fast
          session.history.push({ role: "user", parts: [{ text: userMessage }] });
          session.history.push({ role: "model", parts: [{ text: parsed.en || text }] });
          if (session.history.length > 16) session.history = session.history.slice(-16);
          if (parsed.stage) session.stage = Math.max(session.stage || 1, parsed.stage);

          if (cb) cb({ ok: true, data: parsed, tokenCount: tokenCount, keyIndex: activeKeyIndex, model: currentModel });
        })
        .catch(function (err) {
          var status = err && err.status;

          // If a model rejects optional config fields with HTTP 400, retry once with minimal config
          if (status === 400 && useCompactConfig) {
            useCompactConfig = false;
            trySend();
            return;
          }

          // 404: Model not found -> try next fallback model or discover active model
          if (status === 404) {
            if (modelIdx + 1 < modelQueue.length) {
              modelIdx++;
              trySend();
              return;
            }
            if (!discoveredTried) {
              discoveredTried = true;
              discoverFlashModel(currentKey).then(function (found) {
                if (found && modelQueue.indexOf(found) === -1) {
                  modelQueue.push(found);
                  modelIdx = modelQueue.length - 1;
                  trySend();
                } else {
                  recordUsage(currentKey, 0, true);
                  if (cb) cb({ error: "model_not_found", message: "사용 가능한 Gemini 모델을 찾지 못했습니다: " + err.message });
                }
              });
              return;
            }
          }

          recordUsage(currentKey, 0, true);
          keyAttempts++;
          if (keyAttempts < maxKeyAttempts && keys.length > 1) {
            var rot = rotateKey();
            if (rot && DL.toast) {
              var reason = (status === 429 || status === 403) ? "쿼터/권한 문제" : "오류 발생";
              DL.toast("⚡ API 키 #" + (rot.prevIndex + 1) + " " + reason + " → #" + (rot.newIndex + 1) + "키로 자동 전환!");
            }
            trySend();
            return;
          }

          var finalMsg = (status === 429 || status === 403)
            ? "모든 API 키의 쿼터가 소진되었거나 유효하지 않습니다."
            : (err && err.message ? "Gemini API 오류 (" + err.message + ")" : "요청에 실패했습니다.");
          if (cb) cb({ error: "request_failed", message: finalMsg });
        });
    }

    trySend();
  }

  /* Test a single API key (with automatic 404 model fallback) */
  function testKey(key, cb) {
    if (!key) { if (cb) cb(false, "키를 입력해 주세요."); return; }
    var testPayload = {
      contents: [{ role: "user", parts: [{ text: "Hello! Answer with 'OK' only." }] }]
    };
    var queue = [activeModel].concat(MODEL_CANDIDATES.filter(function (m) { return m !== activeModel; }));
    var idx = 0;
    var discovered = false;

    function attempt() {
      var model = queue[idx];
      requestGenerate(key, model, testPayload)
        .then(function () {
          activeModel = model;
          if (cb) cb(true, "유효한 API 키입니다! (" + model + ")", model);
        })
        .catch(function (err) {
          if (err && err.status === 404) {
            if (idx + 1 < queue.length) {
              idx++;
              attempt();
              return;
            }
            if (!discovered) {
              discovered = true;
              discoverFlashModel(key).then(function (found) {
                if (found && queue.indexOf(found) === -1) {
                  queue.push(found);
                  idx = queue.length - 1;
                  attempt();
                } else {
                  if (cb) cb(false, "키 확인 실패: " + (err.message || "HTTP 404"));
                }
              });
              return;
            }
          }
          if (cb) cb(false, "키 확인 실패: " + (err && err.message ? err.message : "요청 실패"));
        });
    }

    attempt();
  }

  /* Test multiple API keys sequentially */
  function testAllKeys(keys, cb) {
    var list = Array.isArray(keys) ? keys.filter(Boolean) : [];
    if (!list.length) { if (cb) cb([]); return; }
    var results = [];
    var i = 0;
    function next() {
      if (i >= list.length) {
        if (cb) cb(results);
        return;
      }
      var k = list[i];
      var masked = k.length > 8 ? (k.slice(0, 4) + "..." + k.slice(-4)) : k;
      testKey(k, function (ok, msg, model) {
        results.push({ index: i, masked: masked, ok: ok, message: msg, model: model || null });
        i++;
        next();
      });
    }
    next();
  }

  function createCustomScenario(topic) {
    var clean = String(topic || "").trim() || "자유 영어 회화";
    return {
      id: "custom-" + Date.now().toString(36),
      emoji: "✨",
      title: clean,
      desc: "사용자가 직접 지정한 맞춤 주제 프리토킹",
      role: "Native English Tutor & Roleplay Partner (Mia) tailored to: " + clean,
      stageGoal: clean + " 상황에서 자연스럽게 의사소통하기"
    };
  }

  function pcmBase64ToWavDataUri(base64Pcm, sampleRate) {
    sampleRate = sampleRate || 24000;
    var bin = atob(base64Pcm);
    var pcmLen = bin.length;
    var buf = new ArrayBuffer(44 + pcmLen);
    var view = new DataView(buf);
    function writeStr(offset, str) {
      for (var i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    }
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + pcmLen, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, pcmLen, true);
    var bytes = new Uint8Array(buf, 44);
    for (var j = 0; j < pcmLen; j++) bytes[j] = bin.charCodeAt(j);
    var wavBytes = new Uint8Array(buf);
    var out = "";
    for (var k = 0; k < wavBytes.length; k += 8192) {
      out += String.fromCharCode.apply(null, wavBytes.subarray(k, k + 8192));
    }
    return "data:audio/wav;base64," + btoa(out);
  }

  /* Synthesize natural studio speech using Gemini TTS models */
  function synthesizeSpeech(text, opts, cb) {
    if (typeof opts === "function") { cb = opts; opts = {}; }
    opts = opts || {};
    var clean = String(text || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, 750);
    if (!clean) { if (cb) cb({ ok: false, error: "empty" }); return; }

    var keys = getKeys();
    if (!keys.length) { if (cb) cb({ ok: false, error: "no_keys" }); return; }

    var voice = opts.voice || (DL.store && DL.store.state && DL.store.state.settings && DL.store.state.settings.geminiVoice) || "Kore";
    var cacheKey = voice + "|" + clean;
    if (ttsCache[cacheKey]) {
      if (cb) cb({ ok: true, dataUri: ttsCache[cacheKey], cached: true, voice: voice });
      return;
    }
    if (ttsInflight[cacheKey]) {
      if (cb) ttsInflight[cacheKey].push(cb);
      return;
    }
    ttsInflight[cacheKey] = cb ? [cb] : [];

    function finishTts(result) {
      var waiters = ttsInflight[cacheKey] || [];
      delete ttsInflight[cacheKey];
      waiters.forEach(function (fn) {
        try { fn(result); } catch (e) {}
      });
    }

    var keyAttempts = 0;
    var maxKeyAttempts = keys.length;
    var modelQueue = [activeTtsModel].concat(TTS_MODEL_CANDIDATES.filter(function (m) { return m !== activeTtsModel; }));
    var modelIdx = 0;

    function buildPayload(includeFormat) {
      var cfg = {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: voice }
          }
        }
      };
      if (includeFormat) {
        cfg.responseFormat = { audio: { mimeType: "AUDIO_WAV" } };
      }
      return {
        contents: [{ role: "user", parts: [{ text: clean }] }],
        generationConfig: cfg
      };
    }

    var useFormatField = true;

    function tryTts() {
      var currentKey = getActiveKey();
      var currentModel = modelQueue[modelIdx] || activeTtsModel;
      requestGenerate(currentKey, currentModel, buildPayload(useFormatField))
        .then(function (data) {
          activeTtsModel = currentModel;
          var tokenCount = data.usageMetadata ? data.usageMetadata.totalTokenCount : 0;
          recordUsage(currentKey, tokenCount, false);

          var parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
          var audioPart = parts && parts.filter(function (p) { return p && p.inlineData && p.inlineData.data; })[0];
          if (!audioPart) throw new Error("오디오 응답 데이터가 없습니다.");

          var mime = String(audioPart.inlineData.mimeType || "audio/wav");
          var b64 = audioPart.inlineData.data;
          var dataUri;
          if (/pcm|l16/i.test(mime) && typeof atob === "function" && typeof btoa === "function") {
            var rateMatch = mime.match(/rate=(\d+)/i);
            dataUri = pcmBase64ToWavDataUri(b64, rateMatch ? +rateMatch[1] : 24000);
          } else {
            dataUri = "data:" + (/^audio\//i.test(mime) ? mime : "audio/wav") + ";base64," + b64;
          }

          if (ttsCacheOrder.length >= TTS_CACHE_LIMIT) {
            var oldest = ttsCacheOrder.shift();
            delete ttsCache[oldest];
          }
          ttsCache[cacheKey] = dataUri;
          ttsCacheOrder.push(cacheKey);

          finishTts({ ok: true, dataUri: dataUri, voice: voice, model: currentModel });
        })
        .catch(function (err) {
          var status = err && err.status;
          if (status === 400 && useFormatField) {
            useFormatField = false;
            tryTts();
            return;
          }
          if (status === 404 && modelIdx + 1 < modelQueue.length) {
            modelIdx++;
            tryTts();
            return;
          }
          recordUsage(currentKey, 0, true);
          keyAttempts++;
          if (keyAttempts < maxKeyAttempts && keys.length > 1) {
            rotateKey();
            tryTts();
            return;
          }
          if (status === 429 && modelIdx + 1 < modelQueue.length) {
            modelIdx++;
            keyAttempts = 0;
            tryTts();
            return;
          }
          finishTts({ ok: false, error: err && err.message ? err.message : "TTS failed" });
        });
    }

    tryTts();
  }

  return {
    getKeys: getKeys,
    hasKey: hasKey,
    getActiveKey: getActiveKey,
    getActiveModel: function () { return activeModel; },
    getActiveTtsModel: function () { return activeTtsModel; },
    GEMINI_VOICES: GEMINI_VOICES,
    rotateKey: rotateKey,
    getStats: getStats,
    STAGES: STAGES,
    SCENARIOS: SCENARIOS,
    getAdaptiveContext: getAdaptiveContext,
    createAdaptiveScenario: createAdaptiveScenario,
    createCustomScenario: createCustomScenario,
    buildSystemInstruction: buildSystemInstruction,
    generateReply: generateReply,
    synthesizeSpeech: synthesizeSpeech,
    testKey: testKey,
    testAllKeys: testAllKeys
  };
})();
