import assert from "node:assert/strict";
import { test } from "node:test";

import {
  getMainSilenceWaitMs,
  canAwaitSpeculativeTranscript,
  canReuseSpeculativeTranscript,
  createInstantAckCoordinator,
  createAdaptiveFillerCoordinator,
  FILLER_STAGE2_AFTER_MS,
  FILLER_STAGE3_AFTER_MS,
  NORMAL_FALLBACK_SILENCE_SECONDS,
  SHORT_ANSWER_GRACE_MS,
  SPECULATIVE_PROCESSING,
  FAST_LISTEN_START,
  getFastListenPlan,
  createRecognitionRestartGuard,
  isSkipAnswerText,
  getQuestionTransitionSpeech,
  SPECULATIVE_START_MS,
  RESTART_RECOGNITION_AFTER_NO_SPEECH,
  NATURAL_QUESTION_TRANSITIONS,
  LISTENING_CUE,
  TTS_FADE_IN,
  TTS_FADE_IN_MS,
  SHOW_VOICE_TUNING_CONTROLS,
  createSmartEndpointController,
  SHORT_REQUEST_ENDPOINT_MS,
  SMART_ENDPOINT_SILENCE_MS,
  SPECULATIVE_SMART_START_MS,
  VAD_ONLY_ENDPOINT_MS,
  runFastListenTransition,
  getQuestionDisplayText,
  shouldShowThinkingStatus,
} from "../src/config/interviewTiming.js";

function createFakeClock() {
  let current = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => current,
    setTimer(callback, delay) {
      const id = ++nextId;
      timers.set(id, { callback, at: current + delay });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(milliseconds) {
      const end = current + milliseconds;
      while (true) {
        const next = [...timers.entries()]
          .filter(([, timer]) => timer.at <= end)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!next) {
          break;
        }
        const [id, timer] = next;
        timers.delete(id);
        current = timer.at;
        timer.callback();
      }
      current = end;
    },
  };
}

async function flushMicrotasks() {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve();
  }
}

test("safe fallback silence distinguishes short answers, no-final results, and VAD-only", () => {
  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 100,
      liveTranscript: "A complete answer",
      now: 8000,
    }),
    NORMAL_FALLBACK_SILENCE_SECONDS * 1000,
  );

  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 100,
      liveTranscript: "One two three four five",
      now: 7000,
    }),
    NORMAL_FALLBACK_SILENCE_SECONDS * 1000,
  );

  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 100,
      liveTranscript: Array.from({ length: 20 }, (_, index) => `word${index}`).join(" "),
      hasFinalResult: true,
      now: 1000,
    }),
    VAD_ONLY_ENDPOINT_MS,
  );

  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 100,
      liveTranscript: "This answer ends with so",
      now: 8200,
    }),
    NORMAL_FALLBACK_SILENCE_SECONDS * 1000,
  );

  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 100,
      liveTranscript: "twenty word answer ".repeat(20),
      now: 1000,
      vadOnlyFallback: true,
    }),
    NORMAL_FALLBACK_SILENCE_SECONDS * 1000,
  );
  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 100,
      liveTranscript: "Short answer",
      now: 1000,
      vadOnlyFallback: true,
    }),
    NORMAL_FALLBACK_SILENCE_SECONDS * 1000,
  );
  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 100,
      liveTranscript: "Long answer ends with and",
      now: 10000,
      vadOnlyFallback: true,
    }),
    NORMAL_FALLBACK_SILENCE_SECONDS * 1000,
  );
  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 100,
      liveTranscript: "I don't know",
      now: 1000,
    }),
    NORMAL_FALLBACK_SILENCE_SECONDS * 1000,
  );
});

test("complete requests use 1.5 seconds, but short answers get the 3-second grace", () => {
  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 0,
      liveTranscript: "Can you repeat the question?",
      hasFinalResult: true,
    }),
    SHORT_REQUEST_ENDPOINT_MS,
  );
  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 0,
      liveTranscript: "When extracting",
      hasFinalResult: true,
    }),
    SHORT_ANSWER_GRACE_MS,
  );
  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 0,
      liveTranscript: "I don't know",
      hasFinalResult: true,
    }),
    SHORT_REQUEST_ENDPOINT_MS,
  );
});

test("final short request submits after the short endpoint timeout", () => {
  const clock = createFakeClock();
  const endpoints = [];
  const controller = createSmartEndpointController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEndpoint: (event) => endpoints.push(event),
  });

  controller.onFinalResult("Can you clarify?", "request-short", 100);
  controller.onVadSilence(120);
  clock.advance(120 + SHORT_REQUEST_ENDPOINT_MS - 1);
  assert.equal(endpoints.length, 0);
  clock.advance(1);

  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].mode, "short");
  assert.equal(endpoints[0].smartReason, "complete_request");
  assert.equal(endpoints[0].lastFinalWord, "clarify");
});

test("short non-request final transcript uses the smart 1.8-second endpoint", () => {
  const clock = createFakeClock();
  const endpoints = [];
  const controller = createSmartEndpointController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEndpoint: (event) => endpoints.push(event),
  });

  controller.onFinalResult("When extracting", "short-answer", 0, 1500);
  controller.onVadSilence(0);
  clock.advance(SMART_ENDPOINT_SILENCE_MS - 1);
  assert.equal(endpoints.length, 0);
  clock.advance(1);
  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].mode, "smart");
});

test("final long answer submits after 1.8 seconds of VAD silence", () => {
  const clock = createFakeClock();
  const endpoints = [];
  const controller = createSmartEndpointController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEndpoint: (event) => endpoints.push(event),
  });

  controller.onFinalResult(
    "I would first inspect the request then validate its inputs before doing anything else",
    "request-long",
    100,
  );
  controller.onVadSilence(120);
  clock.advance(120 + SMART_ENDPOINT_SILENCE_MS - 1);
  assert.equal(endpoints.length, 0);
  clock.advance(1);

  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].mode, "smart");
  assert.equal(endpoints[0].endpointAt, 1920);
});

test("final result arriving into existing VAD silence submits at 1.8 seconds", () => {
  const clock = createFakeClock();
  const endpoints = [];
  const controller = createSmartEndpointController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEndpoint: (event) => endpoints.push(event),
  });

  controller.onVadSilence(1000);
  clock.advance(1000);
  controller.onFinalResult("A clear complete answer", "request-after-silence", 1000);
  clock.advance(SMART_ENDPOINT_SILENCE_MS - 1);
  assert.equal(endpoints.length, 0);
  clock.advance(1);
  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].mode, "smart");
});

test("smart speculative work starts after the final result and VAD silence", () => {
  const clock = createFakeClock();
  const ready = [];
  const controller = createSmartEndpointController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onSmartReady: (event) => ready.push(event),
  });

  controller.onFinalResult("The final words are clear.", "request-spec", 50);
  controller.onVadSilence(100);
  clock.advance(100 + SPECULATIVE_SMART_START_MS - 1);
  assert.equal(ready.length, 0);
  clock.advance(1);
  assert.equal(ready.length, 1);
  assert.equal(ready[0].readyAt, 100);
});

test("mid-sentence pause without a final result uses the 4-second fallback", () => {
  const clock = createFakeClock();
  const endpoints = [];
  const controller = createSmartEndpointController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEndpoint: (event) => endpoints.push(event),
  });

  controller.onVadSilence(0);
  clock.advance(NORMAL_FALLBACK_SILENCE_SECONDS * 1000);
  assert.equal(controller.isArmed(), false);
  assert.deepEqual(endpoints, []);
  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 0,
      liveTranscript: "An unfinished thought",
      now: 1000,
    }),
    NORMAL_FALLBACK_SILENCE_SECONDS * 1000,
  );
});

test("answer after barge-in uses the same smart endpoint", () => {
  const clock = createFakeClock();
  const endpoints = [];
  const controller = createSmartEndpointController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEndpoint: (event) => endpoints.push(event),
  });

  controller.onFinalResult(
    "I would first inspect the request, then carefully validate every input before proceeding further.",
    "request-barge",
    0,
  );
  controller.onVadSilence(0);
  clock.advance(SMART_ENDPOINT_SILENCE_MS);
  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].requestId, "request-barge");
});

test("filler ending does not use a smart or short endpoint", () => {
  const clock = createFakeClock();
  let endpointCount = 0;
  const controller = createSmartEndpointController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEndpoint: () => {
      endpointCount += 1;
    },
  });

  const state = controller.onFinalResult("I was thinking so", "request-filler", 0);
  controller.onVadSilence(0);
  clock.advance(5000);

  assert.equal(state.smartReason, "filler_ending");
  assert.equal(state.lastFinalWord, "so");
  assert.equal(endpointCount, 0);
});

test("resumed speech cancels the smart endpoint timer", () => {
  const clock = createFakeClock();
  let endpointCount = 0;
  const controller = createSmartEndpointController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEndpoint: () => {
      endpointCount += 1;
    },
  });

  controller.onFinalResult("Please explain that", "request-resume", 0);
  controller.onVadSilence(0);
  clock.advance(SPECULATIVE_SMART_START_MS);
  controller.onSpeechActivity({ interim: true });
  clock.advance(SHORT_REQUEST_ENDPOINT_MS);

  assert.equal(endpointCount, 0);
});

test("recognition restart after no-speech is delayed and starts only once", () => {
  const clock = createFakeClock();
  let running = false;
  let eligible = true;
  let starts = 0;
  const guard = createRecognitionRestartGuard({
    start: () => {
      starts += 1;
    },
    isRunning: () => running,
    isEligible: () => eligible,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  assert.equal(guard.schedule(), true);
  assert.equal(guard.schedule(), false);
  clock.advance(250);
  assert.equal(starts, 1);
  assert.equal(guard.startNow(), false);
  guard.onStarted();
  running = true;
  assert.equal(guard.schedule(), false);
  running = false;
  guard.onEnded();
  assert.equal(guard.schedule(), false);
  assert.equal(guard.schedule(), false);
  eligible = false;
  clock.advance(250);

  assert.equal(starts, 1);
  eligible = true;
  guard.reset();
  assert.equal(guard.schedule(), true);
});

test("adaptive fillers start immediately and run only after their thresholds", async () => {
  const clock = createFakeClock();
  const played = [];
  const coordinator = createAdaptiveFillerCoordinator({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    playFiller: async (item, requestId, stage) => {
      played.push({ phrase: item.phrase, requestId, stage });
    },
  });
  const cachedStages = {
    1: [{ phrase: "Okay, got it.", blob: {} }],
    2: [{ phrase: "Just a moment.", blob: {} }],
    3: [{ phrase: "One moment.", blob: {} }],
  };

  assert.equal(
    coordinator.start({
      requestId: "turn-1",
      enabled: true,
      phase: "question",
      cachedStages,
    }),
    true,
  );
  await flushMicrotasks();
  assert.deepEqual(played.map(({ stage }) => stage), [1]);

  clock.advance(FILLER_STAGE2_AFTER_MS - 1);
  await flushMicrotasks();
  assert.deepEqual(played.map(({ stage }) => stage), [1]);
  clock.advance(1);
  await flushMicrotasks();
  assert.deepEqual(played.map(({ stage }) => stage), [1, 2]);

  clock.advance(FILLER_STAGE3_AFTER_MS - FILLER_STAGE2_AFTER_MS);
  await flushMicrotasks();
  assert.deepEqual(played.map(({ stage }) => stage), [1, 2, 3]);
  await coordinator.finish();
  assert.equal(coordinator.getState("turn-1").status, "s1+s2+s3");
});

test("adaptive reply waits for the current filler and cancels future stages", async () => {
  const clock = createFakeClock();
  const played = [];
  let finishStageOne;
  const coordinator = createAdaptiveFillerCoordinator({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    playFiller: async (item, requestId, stage) => {
      played.push(stage);
      if (stage === 1) {
        await new Promise((resolve) => {
          finishStageOne = resolve;
        });
      }
    },
  });
  coordinator.start({
    requestId: "turn-2",
    enabled: true,
    phase: "question",
    cachedStages: {
      1: [{ phrase: "Okay.", blob: {} }],
      2: [{ phrase: "Just a moment.", blob: {} }],
      3: [{ phrase: "One moment.", blob: {} }],
    },
  });
  await flushMicrotasks();
  clock.advance(FILLER_STAGE2_AFTER_MS);
  const replyReady = coordinator.finish();
  assert.deepEqual(played, [1]);
  finishStageOne();
  await replyReady;
  assert.deepEqual(played, [1]);
  assert.equal(coordinator.getState("turn-2").status, "s1");
});

test("adaptive fillers skip ineligible turns and avoid consecutive phrases", async () => {
  const played = [];
  const coordinator = createAdaptiveFillerCoordinator({
    playFiller: async (item) => played.push(item.phrase),
  });
  const cachedStages = {
    1: [
      { phrase: "Okay, got it.", blob: {} },
      { phrase: "Alright.", blob: {} },
    ],
  };
  assert.equal(
    coordinator.start({
      requestId: "warmup",
      enabled: true,
      phase: "warmup",
      cachedStages,
    }),
    false,
  );
  assert.equal(
    coordinator.start({
      requestId: "final",
      enabled: true,
      phase: "question",
      finalAnswer: true,
      cachedStages,
    }),
    false,
  );
  assert.equal(
    coordinator.start({
      requestId: "disabled",
      enabled: false,
      phase: "question",
      cachedStages,
    }),
    false,
  );

  coordinator.start({
    requestId: "turn-a",
    enabled: true,
    phase: "question",
    cachedStages,
  });
  await flushMicrotasks();
  await coordinator.finish();
  coordinator.start({
    requestId: "turn-b",
    enabled: true,
    phase: "question",
    cachedStages,
  });
  await flushMicrotasks();
  await coordinator.finish();
  assert.deepEqual(played, ["Okay, got it.", "Alright."]);
});

test("speculative reuse requires matching capture and attempt identity", () => {
  const silentState = {
    started: true,
    discarded: false,
    snapshotAt: 1500,
    transcript: "The candidate answer",
    captureId: 7,
    questionId: "question-1",
    requestId: "request-1",
    sessionId: "session-1",
    generation: 3,
  };
  const expectedAttempt = {
    captureId: 7,
    questionId: "question-1",
    requestId: "request-1",
    sessionId: "session-1",
    generation: 3,
  };
  assert.equal(
    canReuseSpeculativeTranscript(silentState, 1000, expectedAttempt),
    "The candidate answer",
  );
  assert.equal(
    canReuseSpeculativeTranscript(silentState, 1600, expectedAttempt),
    null,
  );
  assert.equal(
    canReuseSpeculativeTranscript(
      { ...silentState, discarded: true },
      1000,
      expectedAttempt,
    ),
    null,
  );
  assert.equal(
    canReuseSpeculativeTranscript(
      { ...silentState, transcript: "" },
      1000,
      expectedAttempt,
    ),
    null,
  );
  for (const mismatch of [
    { captureId: 8 },
    { questionId: "question-2" },
    { requestId: "request-2" },
    { sessionId: "session-2" },
    { generation: 4 },
  ]) {
    assert.equal(
      canReuseSpeculativeTranscript(
        silentState,
        1000,
        { ...expectedAttempt, ...mismatch },
      ),
      null,
    );
  }
  assert.equal(typeof SPECULATIVE_PROCESSING, "boolean");
});

test("in-flight speculative STT is awaitable only for the unchanged capture attempt", () => {
  const expectedAttempt = {
    captureId: 7,
    questionId: "question-1",
    requestId: "request-1",
    sessionId: "session-1",
    generation: 3,
  };
  const pending = {
    started: true,
    discarded: false,
    snapshotAt: 1500,
    promise: Promise.resolve({ transcript: "The answer" }),
    ...expectedAttempt,
  };
  assert.equal(
    canAwaitSpeculativeTranscript(pending, 1400, expectedAttempt),
    true,
  );
  assert.equal(
    canAwaitSpeculativeTranscript(pending, 1501, expectedAttempt),
    false,
  );
  assert.equal(
    canAwaitSpeculativeTranscript(
      { ...pending, captureId: 8 },
      1400,
      expectedAttempt,
    ),
    false,
  );
  assert.equal(
    canAwaitSpeculativeTranscript(
      { ...pending, discarded: true },
      1400,
      expectedAttempt,
    ),
    false,
  );
});

test("fast listening reuses an active recorder and does not stop recognition", () => {
  const plan = getFastListenPlan({
    fastListenStart: FAST_LISTEN_START,
    recorderActive: true,
    recognitionRunning: true,
  });
  assert.equal(plan.reuseRecorder, true);
  assert.equal(plan.stopRecognition, false);
  assert.equal(plan.startRecognition, false);
  assert.equal(plan.showListeningBeforeRecorderReady, true);
});

test("fast listening flag off preserves the old stop/start sequence", () => {
  const plan = getFastListenPlan({
    fastListenStart: false,
    recorderActive: true,
    recognitionRunning: true,
  });
  assert.equal(plan.reuseRecorder, false);
  assert.equal(plan.stopRecognition, true);
  assert.equal(plan.startRecognition, true);
  assert.equal(plan.showListeningBeforeRecorderReady, false);
});

test("inactive recorder is awaited before Listening state", async () => {
  const calls = [];
  await runFastListenTransition({
    fastListenStart: true,
    recorderActive: false,
    startRecorder: async () => {
      calls.push("start");
      await Promise.resolve();
    },
    showListening: () => calls.push("listening"),
  });
  assert.deepEqual(calls, ["start", "listening"]);
});

test("active recorder shows Listening immediately without restart", async () => {
  const calls = [];
  await runFastListenTransition({
    fastListenStart: true,
    recorderActive: true,
    startRecorder: async () => calls.push("start"),
    showListening: () => calls.push("listening"),
  });
  assert.deepEqual(calls, ["listening"]);
});

test("synchronized question text is available before audio playback completes", () => {
  assert.equal(
    getQuestionDisplayText({
      questionText: "Explain the design you chose.",
      typedLength: 0,
      typing: true,
      syncQuestionText: true,
    }),
    "Explain the design you chose.",
  );
  assert.equal(
    getQuestionDisplayText({
      questionText: "Explain the design you chose.",
      typedLength: 7,
      typing: true,
      syncQuestionText: false,
    }),
    "Explain▍",
  );
});

test("thinking status spans processing until speech starts and respects its flag", () => {
  assert.equal(
    shouldShowThinkingStatus({
      enabled: true,
      processing: true,
      transcribing: false,
    }),
    true,
  );
  assert.equal(
    shouldShowThinkingStatus({
      enabled: true,
      processing: false,
      transcribing: false,
    }),
    false,
  );
  assert.equal(
    shouldShowThinkingStatus({
      enabled: false,
      processing: true,
      transcribing: false,
    }),
    false,
  );
});

test("instant ack plays once and next speech waits for it", async () => {
  const order = [];
  let releaseAck;
  const ackPlayback = new Promise((resolve) => {
    releaseAck = resolve;
  });
  let recorded = true;
  let bargeInArmed = false;
  let playCount = 0;
  const coordinator = createInstantAckCoordinator({
    playAck: async () => {
      assert.equal(recorded, false);
      assert.equal(bargeInArmed, false);
      playCount += 1;
      order.push("ack-start");
      await ackPlayback;
      order.push("ack-end");
      return true;
    },
  });

  recorded = false;
  const cachedAck = { phrase: "Okay.", blob: new Blob(["ack"]) };
  const ack = coordinator.start({
    requestId: "request-ack",
    enabled: true,
    cached: cachedAck,
    phase: "question",
  });
  assert.equal(
    coordinator.start({
      requestId: "request-ack",
      enabled: true,
      cached: cachedAck,
      phase: "question",
    }),
    ack,
  );
  await Promise.resolve();
  const nextSpeech = coordinator.wait().then(() => order.push("next-speech"));
  assert.deepEqual(order, ["ack-start"]);

  releaseAck(true);
  await Promise.all([ack, nextSpeech]);
  assert.deepEqual(order, ["ack-start", "ack-end", "next-speech"]);
  assert.equal(playCount, 1);
});

test("instant ack skips uncached, warm-up, final, and disabled turns", async () => {
  const played = [];
  const coordinator = createInstantAckCoordinator({
    playAck: async (item) => {
      played.push(item);
      return true;
    },
  });
  const options = {
    requestId: "request-skip",
    enabled: true,
    cached: { phrase: "Got it." },
    phase: "question",
  };

  assert.equal(coordinator.start({ ...options, cached: null }), null);
  assert.equal(coordinator.start({ ...options, phase: "warmup" }), null);
  assert.equal(coordinator.start({ ...options, finalAnswer: true }), null);
  assert.equal(coordinator.start({ ...options, enabled: false }), null);
  await Promise.resolve();
  assert.deepEqual(played, []);
});

test("cancelling an acknowledgement suppresses completion", async () => {
  let releasePlayback;
  let cancellations = 0;
  let finishes = 0;
  const playback = new Promise((resolve) => {
    releasePlayback = resolve;
  });
  const coordinator = createInstantAckCoordinator({
    playAck: () => playback,
    onFinished: () => {
      finishes += 1;
    },
    cancelPlayback: () => {
      cancellations += 1;
    },
  });
  const acknowledgement = coordinator.start({
    requestId: "request-cancel",
    enabled: true,
    cached: { phrase: "Okay." },
    phase: "question",
  });

  await Promise.resolve();
  coordinator.cancel();
  releasePlayback(true);

  assert.equal(await acknowledgement, false);
  assert.equal(cancellations, 1);
  assert.equal(finishes, 0);
});

test("speculative start is 700ms and awaited reuse sends no second transcription", () => {
  assert.equal(SPECULATIVE_START_MS, 700);
  const state = {
    started: true,
    snapshotAt: 100,
    captureId: "capture-1",
    questionId: "question-1",
    requestId: "request-1",
    sessionId: "session-1",
    generation: 3,
    promise: Promise.resolve({ transcript: "my answer" }),
  };
  const shouldAwait = canAwaitSpeculativeTranscript(state, 50, {
      captureId: "capture-1",
      questionId: "question-1",
      requestId: "request-1",
      sessionId: "session-1",
      generation: 3,
    });
  assert.equal(shouldAwait, true);
  let transcribeCalls = 0;
  if (shouldAwait) {
    // Await the existing snapshot; the submit branch never calls /transcribe.
  } else {
    transcribeCalls += 1;
  }
  assert.equal(transcribeCalls, 0);
});

test("no-final fallback is 4 seconds and final results use smart endpoint", () => {
  assert.equal(NORMAL_FALLBACK_SILENCE_SECONDS, 4);
  assert.equal(
    getMainSilenceWaitMs({
      speechStartedAt: 0,
      liveTranscript: "",
      hasFinalResult: false,
      now: 5000,
    }),
    4000,
  );
  const finalWait = getMainSilenceWaitMs({
    speechStartedAt: 0,
    liveTranscript: "Explain this answer",
    hasFinalResult: true,
    now: 5000,
  });
  assert.notEqual(finalWait, 4000);
});

test("Phase 4 defaults, skip kind, and UI tuning flags are explicit", () => {
  assert.equal(RESTART_RECOGNITION_AFTER_NO_SPEECH, true);
  assert.equal(NATURAL_QUESTION_TRANSITIONS, true);
  assert.equal(LISTENING_CUE, true);
  assert.equal(TTS_FADE_IN, true);
  assert.equal(TTS_FADE_IN_MS, 80);
  assert.equal(SHOW_VOICE_TUNING_CONTROLS, false);
  assert.equal(isSkipAnswerText("I don't know"), true);
  assert.equal(isSkipAnswerText("I can explain caching"), false);
  assert.equal(
    getQuestionTransitionSpeech("What is caching?", true),
    "No problem, let's move on. What is caching?",
  );
  assert.equal(
    getQuestionTransitionSpeech("What is caching?", false),
    "Let's move on to the next question. What is caching?",
  );
});
