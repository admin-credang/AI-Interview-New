/*
 * ANSWER TIMING
 *
 * SILENCE_SECONDS: after the candidate has STARTED speaking, this much
 *   silence means "answer finished" -> processing starts. Short pauses
 *   while thinking mid-answer are allowed up to this length.
 * THINK_TIME_SECONDS: before the candidate says the first word, the
 *   interview waits this long (thinking time). The answer is never
 *   submitted just because the candidate has not started yet.
 */
export const SILENCE_SECONDS = 7;
export const QUICK_SILENCE_SECONDS = 3;
export const SAFE_SHORT_ENDPOINT = true;
export const NORMAL_FALLBACK_SILENCE_SECONDS = 4;
export const SHORT_ANSWER_GRACE_MS = 3000;
export const THINK_TIME_SECONDS = 20;
export const DEBUG_BARGEIN = true;
export const SMART_ENDPOINT = true;
export const SMART_ENDPOINT_SILENCE_MS = 1800;
export const SHORT_REQUEST_ENDPOINT_MS = 1500;
export const VAD_ONLY_ENDPOINT_MS = 2200;
export const SPECULATIVE_SMART_START_MS = 700;
export const INSTANT_ACK = true;
export const INSTANT_ACK_PHRASES = ["Okay.", "Alright.", "Got it."];
export const ADAPTIVE_FILLER = true;
export const RESTART_RECOGNITION_AFTER_NO_SPEECH = true;
export const FILLER_STAGE1_PHRASES = [
  "Okay, got it.",
  "Alright.",
  "Got it.",
  "Okay.",
];
export const FILLER_STAGE2_PHRASES = [
  "Just a moment.",
  "Alright, let's see.",
  "One moment.",
];
export const FILLER_STAGE3_PHRASES = [
  "Let me just note that down.",
  "Okay, give me a second.",
];
export const FILLER_STAGE2_AFTER_MS = 1800;
export const FILLER_STAGE3_AFTER_MS = 4500;
export const FAST_REPEAT_REPLAY = true;
export const REPEAT_LEAD_IN = true;
export const SHOW_MIC_LEVEL = true;
export const SHOW_THINKING_STATE = true;
export const NATURAL_QUESTION_TRANSITIONS = true;
export const LISTENING_CUE = true;
export const TTS_FADE_IN = true;
export const TTS_FADE_IN_MS = 80;
export const TTS_FADE_OUT_MS = 150;
export const SHOW_VOICE_TUNING_CONTROLS = false;
export const SYNC_QUESTION_TEXT = true;
export const RESET_CAPTURE_AFTER_AI_SPEECH = true;
export const SPECULATIVE_PROCESSING = true;
export const SPECULATIVE_START_MS = 700;
export const FAST_LISTEN_START = true;
export const LISTEN_TAIL_GUARD_MS = 150;
export const RECOGNITION_RESTART_DELAY_MS = 250;

export function getQuestionDisplayText({
  questionText,
  typedLength,
  typing,
  syncQuestionText,
}) {
  if (syncQuestionText) {
    return questionText;
  }
  return `${questionText.slice(0, typedLength)}${typing ? "▍" : ""}`;
}

export function shouldShowThinkingStatus({
  enabled,
  processing,
  transcribing,
}) {
  return Boolean(enabled && (processing || transcribing));
}

/*
 * VOICE INTERRUPTION while the AI is still reading the question.
 * false = the question is always read completely. The candidate's mic
 * cannot cut it off (laptop speakers often leak the AI's own voice
 * into the mic and stopped the question halfway).
 * true  = the candidate can interrupt the question by speaking.
 */
export const ALLOW_VOICE_INTERRUPTION = true;

export const QUESTION_TRANSITION_PREFIX = "Let's move on to the next question.";
export const SKIP_QUESTION_TRANSITION_PREFIX = "No problem, let's move on.";

const SKIP_ANSWER_PHRASES = new Set([
  "i don't know",
  "i dont know",
  "i do not know",
  "i don't know the answer",
  "i dont know the answer",
  "i do not know the answer",
  "not sure",
  "i am not sure",
  "i'm not sure",
  "im not sure",
  "skip",
  "pass",
  "i can't answer",
  "i cant answer",
  "i cannot answer",
  "no idea",
  "i have no idea",
  "i don't have an answer",
  "i dont have an answer",
  "i do not have an answer",
  "i don't know this",
  "i dont know this",
  "i do not know this",
  "i'm unsure",
  "im unsure",
  "i am unsure",
  "dont know",
  "do not know",
  "not aware",
  "no knowledge",
  "can't answer",
  "cant answer",
  "cannot answer",
  "don't remember",
  "dont remember",
  "don't have any idea",
  "dont have any idea",
  "don't have knowledge",
  "dont have knowledge",
  "i skip",
  "skip this",
  "skip it",
  "next question",
]);
const SKIP_ANSWER_CONTAINS_PHRASES = [
  "don't know",
  "dont know",
  "do not know",
  "no idea",
  "not sure",
  "can't answer",
  "cant answer",
  "cannot answer",
  "not aware",
  "no knowledge",
  "don't remember",
  "dont remember",
  "don't have any idea",
  "dont have any idea",
  "don't have knowledge",
  "dont have knowledge",
  "i skip",
];

export function isSkipAnswerText(answer) {
  let normalized = String(answer || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?,;:]+$/g, "");
  if (!normalized) {
    return false;
  }
  if (SKIP_ANSWER_PHRASES.has(normalized)) {
    return true;
  }
  normalized = normalized.replace(/\u2019/g, "'");
  return (
    normalized.split(/\s+/).length <= 8 &&
    SKIP_ANSWER_CONTAINS_PHRASES.some((phrase) => normalized.includes(phrase))
  );
}

export function getQuestionTransitionSpeech(question, candidateSkipped) {
  const questionText = String(question || "").trim();
  if (!questionText) {
    return "";
  }
  const prefix = candidateSkipped
    ? SKIP_QUESTION_TRANSITION_PREFIX
    : QUESTION_TRANSITION_PREFIX;
  return `${prefix} ${questionText}`;
}

/*
 * SPEED LIMITS for the answer -> transcript step.
 * The server transcription must answer within TRANSCRIBE_TIMEOUT_MS.
 * If it is slower (or fails), the browser's live transcript is used.
 */
export const TRANSCRIBE_TIMEOUT_MS = 75000;
export const RECORDER_STOP_TIMEOUT_MS = 1000;

export const SILENCE_SECONDS_SMART = 3;
export const UNFINISHED_PAUSE_SECONDS = 5;
export const MIN_WORDS_FOR_QUICK_END = 15;
export const NO_TRANSCRIPT_PAUSE_SECONDS = 3.5;

const CONTINUE_WORDS = new Set([
  "and", "or", "but", "so", "because", "cause", "then", "also", "like",
  "the", "a", "an", "to", "of", "in", "on", "for", "with", "my", "our",
  "is", "are", "was", "were", "which", "that", "where", "when", "if",
  "um", "uh", "umm", "uhh", "hmm", "ah", "er", "basically", "actually",
  "means", "mean", "example", "such", "as", "i", "we", "it", "this",
]);

export function silenceSecondsFor(liveText) {
  const words = String(liveText || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return NO_TRANSCRIPT_PAUSE_SECONDS;
  const last = words[words.length - 1].toLowerCase().replace(/[^a-z']/g, "");
  if (words.length < MIN_WORDS_FOR_QUICK_END || CONTINUE_WORDS.has(last)) {
    return UNFINISHED_PAUSE_SECONDS;
  }
  return SILENCE_SECONDS_SMART;
}

export const QUICK_SILENCE_FILLERS = new Set([
  "and",
  "so",
  "um",
  "uh",
  "but",
  "because",
  "like",
  "also",
  "then",
  "or",
]);

export function getMainSilenceWaitMs({
  speechStartedAt,
  liveTranscript,
  vadOnlyFallback = false,
  hasFinalResult = false,
  now = typeof performance !== "undefined" ? performance.now() : Date.now(),
}) {
  if (speechStartedAt === null) {
    return THINK_TIME_SECONDS * 1000;
  }
  const text = String(liveTranscript || "").trim();
  const words = text
    .replace(/[.,!?;:]+$/g, "")
    .split(/\s+/)
    .filter(Boolean);
  const lastWord = (words.at(-1) || "").toLowerCase().replace(/[^a-z]/g, "");
  const substantial = now - speechStartedAt >= 8000 || words.length >= 20;
  const endsWithFiller = QUICK_SILENCE_FILLERS.has(lastWord);
  if (
    SAFE_SHORT_ENDPOINT &&
    hasFinalResult &&
    isCompleteShortRequest(text) &&
    !endsWithFiller
  ) {
    return SHORT_REQUEST_ENDPOINT_MS;
  }
  if (SAFE_SHORT_ENDPOINT && hasFinalResult) {
    if (!substantial) {
      return SHORT_ANSWER_GRACE_MS;
    }
    return VAD_ONLY_ENDPOINT_MS;
  }
  if (!hasFinalResult) {
    return NORMAL_FALLBACK_SILENCE_SECONDS * 1000;
  }
  if (vadOnlyFallback) {
    return VAD_ONLY_ENDPOINT_MS;
  }
  return NORMAL_FALLBACK_SILENCE_SECONDS * 1000;
}

export function isCompleteShortRequest(text) {
  const normalized = String(text || "")
    .trim()
    .toLowerCase();
  if (!normalized) {
    return false;
  }
  return (
    normalized.endsWith("?") ||
    /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:repeat(?: the question)?|say that again|say again|explain(?: the question)?|clarify(?: the question)?|what do you mean(?: by .+)?|skip|next question|i don't know|i do not know|no idea|pass)[.!]*$/.test(
      normalized,
    )
  );
}

export function canReuseSpeculativeTranscript(
  state,
  lastSpeechAt,
  expectedAttempt,
) {
  if (
    !state?.started ||
    state.discarded ||
    state.snapshotAt === null ||
    !String(state.transcript || "").trim() ||
    !expectedAttempt ||
    state.captureId !== expectedAttempt.captureId ||
    state.questionId !== expectedAttempt.questionId ||
    state.requestId !== expectedAttempt.requestId ||
    state.sessionId !== expectedAttempt.sessionId ||
    state.generation !== expectedAttempt.generation
  ) {
    return null;
  }
  if (
    lastSpeechAt !== null &&
    lastSpeechAt !== undefined &&
    lastSpeechAt > state.snapshotAt
  ) {
    return null;
  }
  return String(state.transcript).trim();
}

export function canAwaitSpeculativeTranscript(
  state,
  lastSpeechAt,
  expectedAttempt,
) {
  if (
    !state?.started ||
    state.discarded ||
    state.snapshotAt === null ||
    !state.promise ||
    !expectedAttempt ||
    state.captureId !== expectedAttempt.captureId ||
    state.questionId !== expectedAttempt.questionId ||
    state.requestId !== expectedAttempt.requestId ||
    state.sessionId !== expectedAttempt.sessionId ||
    state.generation !== expectedAttempt.generation
  ) {
    return false;
  }
  return (
    lastSpeechAt === null ||
    lastSpeechAt === undefined ||
    lastSpeechAt <= state.snapshotAt
  );
}

export function createSmartEndpointController({
  silenceMs = SMART_ENDPOINT_SILENCE_MS,
  shortRequestMs = SHORT_REQUEST_ENDPOINT_MS,
  speculativeStartMs = SPECULATIVE_SMART_START_MS,
  now = () => performance.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onSmartReady = () => {},
  onEndpoint = () => {},
} = {}) {
  let finalResultAt = null;
  let fillerEnding = false;
  let vadSilentAt = null;
  let smartTimer = null;
  let requestId = null;
  let finalText = "";
  let lastFinalWord = "";

  const cancelTimer = () => {
    if (smartTimer !== null) {
      clearTimer(smartTimer);
      smartTimer = null;
    }
  };

  const eligible = () =>
    finalResultAt !== null && !fillerEnding && vadSilentAt !== null;

  const schedule = () => {
    if (!eligible() || smartTimer !== null) {
      return;
    }
    const readyAt = Math.max(finalResultAt, vadSilentAt);
    const shortRequest =
      SAFE_SHORT_ENDPOINT && isCompleteShortRequest(finalText);
    const mode = shortRequest ? "short" : "smart";
    const endpointDelay = shortRequest ? shortRequestMs : silenceMs;
    const endpointAt = readyAt + endpointDelay;
    const endpointReason = shortRequest ? "complete_request" : "smart_endpoint";
    const currentRequestId = requestId;
    smartTimer = setTimer(
      () => {
        smartTimer = null;
        if (!eligible() || requestId !== currentRequestId) {
          return;
        }
        onSmartReady({ requestId: currentRequestId, readyAt, mode });
        smartTimer = setTimer(
          () => {
            smartTimer = null;
            if (eligible() && requestId === currentRequestId) {
              onEndpoint({
                requestId: currentRequestId,
                readyAt,
                endpointAt,
                mode,
                smartReason: endpointReason,
                lastFinalWord,
              });
            }
          },
          Math.max(0, endpointAt - now()),
        );
      },
      Math.max(0, readyAt + speculativeStartMs - now()),
    );
  };

  return {
    onFinalResult(text, currentRequestId, at = now()) {
      const words = String(text || "")
        .trim()
        .replace(/[.,!?;:]+$/g, "")
        .split(/\s+/)
        .filter(Boolean);
      const lastWord = (words.at(-1) || "")
        .toLowerCase()
        .replace(/[^a-z]/g, "");
      cancelTimer();
      requestId = currentRequestId;
      finalText = String(text || "").trim();
      lastFinalWord = lastWord;
      finalResultAt = at;
      fillerEnding = QUICK_SILENCE_FILLERS.has(lastWord);
      schedule();
      return {
        eligible: !fillerEnding,
        smartReason: fillerEnding
          ? "filler_ending"
          : SAFE_SHORT_ENDPOINT && isCompleteShortRequest(finalText)
            ? "complete_request"
            : "smart_endpoint",
        lastFinalWord,
        mode:
          SAFE_SHORT_ENDPOINT && isCompleteShortRequest(finalText)
            ? "short"
            : "smart",
      };
    },
    onVadSilence(at = now()) {
      vadSilentAt = at;
      schedule();
    },
    onSpeechActivity() {
      cancelTimer();
      vadSilentAt = null;
    },
    isArmed: eligible,
    cancel: cancelTimer,
    reset() {
      cancelTimer();
      finalResultAt = null;
      finalText = "";
      fillerEnding = false;
      vadSilentAt = null;
      requestId = null;
      lastFinalWord = "";
    },
    getState() {
      return {
        eligible: eligible(),
        lastFinalWord,
        mode:
          SAFE_SHORT_ENDPOINT && isCompleteShortRequest(finalText)
            ? "short"
            : "smart",
        smartReason: fillerEnding
          ? "filler_ending"
          : finalResultAt === null
            ? "no_final_result"
            : SAFE_SHORT_ENDPOINT && isCompleteShortRequest(finalText)
              ? "complete_request"
              : "smart_endpoint",
      };
    },
  };
}

export function createRecognitionRestartGuard({
  start,
  isRunning,
  isEligible,
  delayMs = RECOGNITION_RESTART_DELAY_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onStarting = () => {},
  onError = () => {},
  maxRestartsPerAnswer = 1,
}) {
  let timer = null;
  let pending = false;
  let restartCount = 0;

  const startNow = () => {
    if (pending || isRunning() || restartCount >= maxRestartsPerAnswer) {
      return false;
    }
    pending = true;
    restartCount += 1;
    onStarting();
    try {
      start();
      return true;
    } catch (error) {
      pending = false;
      if (error?.name !== "InvalidStateError") {
        onError(error);
      }
      return false;
    }
  };

  const cancelScheduled = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  return {
    startNow,
    schedule() {
      if (
        timer !== null ||
        pending ||
        isRunning() ||
        restartCount >= maxRestartsPerAnswer ||
        !isEligible()
      ) {
        return false;
      }
      timer = setTimer(() => {
        timer = null;
        if (isEligible()) {
          startNow();
        }
      }, delayMs);
      return true;
    },
    onStarted() {
      pending = false;
    },
    onEnded() {
      pending = false;
    },
    reset() {
      cancelScheduled();
      pending = false;
      restartCount = 0;
    },
    cancelScheduled,
    cancel() {
      cancelScheduled();
      pending = false;
    },
  };
}

export function createInstantAckCoordinator({
  playAck,
  onFinished = () => {},
  cancelPlayback = () => {},
}) {
  let pending = null;
  const claimedRequestIds = new Set();

  const start = ({
    requestId,
    enabled,
    cached,
    phase,
    finalAnswer = false,
    ready = Promise.resolve(true),
    isCurrent = () => true,
  }) => {
    if (
      !enabled ||
      !cached ||
      phase !== "question" ||
      finalAnswer ||
      !requestId ||
      !isCurrent()
    ) {
      return null;
    }
    if (claimedRequestIds.has(requestId)) {
      return pending?.requestId === requestId ? pending.promise : null;
    }
    claimedRequestIds.add(requestId);
    const token = { cancelled: false };
    const promise = Promise.resolve(ready)
      .then((canPlay) => {
        if (!canPlay || token.cancelled || !isCurrent()) {
          return false;
        }
        return playAck(cached, requestId);
      })
      .then((played) => {
        if (played !== false && !token.cancelled && isCurrent()) {
          onFinished();
          return true;
        }
        return false;
      })
      .catch(() => false)
      .finally(() => {
        if (pending?.token === token) {
          pending = null;
        }
      });
    pending = { requestId, promise, token };
    return promise;
  };

  return {
    start,
    wait: () => pending?.promise || Promise.resolve(false),
    isPending: () => pending !== null,
    cancel() {
      if (!pending) {
        return;
      }
      pending.token.cancelled = true;
      cancelPlayback();
      pending = null;
    },
  };
}

export function createAdaptiveFillerCoordinator({
  playFiller,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = () => performance.now(),
  onCancel = () => {},
}) {
  let activeTurn = null;
  let lastTurn = null;
  let previousPhrase = null;
  const phraseIndexes = new Map();

  const clearTimers = (turn) => {
    for (const timer of turn.timers) {
      clearTimer(timer);
    }
    turn.timers = [];
  };

  const scheduleStage = (turn, stage, delayMs) => {
    const timer = setTimer(() => {
      turn.timers = turn.timers.filter((item) => item !== timer);
      if (activeTurn === turn && !turn.replyReady && !turn.cancelled) {
        queueStage(turn, stage);
      }
    }, delayMs);
    turn.timers.push(timer);
  };

  const queueStage = (turn, stage) => {
    if (turn.requestedStages.has(stage)) {
      return;
    }
    turn.requestedStages.add(stage);
    turn.playback = turn.playback.then(async () => {
      if (
        activeTurn !== turn ||
        turn.cancelled ||
        turn.replyReady ||
        !turn.isCurrent()
      ) {
        return;
      }
      const phrases = turn.cachedStages[stage] || [];
      if (!phrases.length) {
        return;
      }
      const startIndex = phraseIndexes.get(stage) || 0;
      let phraseIndex = startIndex % phrases.length;
      if (
        phrases[phraseIndex].phrase === previousPhrase &&
        phrases.length > 1
      ) {
        phraseIndex = (phraseIndex + 1) % phrases.length;
      }
      const item = phrases[phraseIndex];
      phraseIndexes.set(stage, (phraseIndex + 1) % phrases.length);
      previousPhrase = item.phrase;
      turn.playedStages.push(stage);
      const startedAt = now();
      turn.lastPlaybackAt = startedAt;
      try {
        await playFiller(item, turn.requestId, stage);
      } finally {
        turn.playedMs += Math.max(0, now() - startedAt);
        turn.lastPlaybackAt = null;
      }
    });
    turn.playback = turn.playback.catch(() => undefined);
  };

  const stop = ({ requestId, cancelPlayback = false } = {}) => {
    const turn = activeTurn;
    if (!turn || (requestId && turn.requestId !== requestId)) {
      return Promise.resolve();
    }
    turn.replyReady = true;
    clearTimers(turn);
    if (cancelPlayback) {
      turn.cancelled = true;
      if (activeTurn === turn) {
        activeTurn = null;
      }
      onCancel();
      return Promise.resolve();
    }
    return turn.playback.finally(() => {
      if (activeTurn === turn) {
        activeTurn = null;
        lastTurn = turn;
      }
    });
  };

  return {
    start({
      requestId,
      enabled,
      phase,
      finalAnswer = false,
      cachedStages,
      isCurrent = () => true,
      startedAt = now(),
    }) {
      if (
        !enabled ||
        phase !== "question" ||
        finalAnswer ||
        !requestId ||
        !isCurrent()
      ) {
        return false;
      }
      if (activeTurn) {
        void stop({
          requestId: activeTurn.requestId,
          cancelPlayback: true,
        });
      }
      const turn = {
        requestId,
        cachedStages,
        isCurrent,
        timers: [],
        requestedStages: new Set(),
        playedStages: [],
        playedMs: 0,
        playback: Promise.resolve(),
        replyReady: false,
        cancelled: false,
        lastPlaybackAt: null,
      };
      activeTurn = turn;
      queueStage(turn, 1);
      const elapsedMs = Math.max(0, now() - startedAt);
      scheduleStage(turn, 2, Math.max(0, FILLER_STAGE2_AFTER_MS - elapsedMs));
      scheduleStage(turn, 3, Math.max(0, FILLER_STAGE3_AFTER_MS - elapsedMs));
      return true;
    },
    finish(options) {
      return stop(options);
    },
    cancel(options) {
      return stop({ ...options, cancelPlayback: true });
    },
    getState(requestId) {
      const turn = !requestId
        ? activeTurn || lastTurn
        : activeTurn?.requestId === requestId
          ? activeTurn
          : lastTurn?.requestId === requestId
            ? lastTurn
            : null;
      if (!turn || (requestId && turn.requestId !== requestId)) {
        return { stages: [], status: "none", fillerMs: 0 };
      }
      const stages = [...turn.playedStages];
      const fillerMs =
        turn.playedMs +
        (turn.lastPlaybackAt === null
          ? 0
          : Math.max(0, now() - turn.lastPlaybackAt));
      return {
        stages,
        status: stages.map((stage) => `s${stage}`).join("+") || "none",
        fillerMs: Math.round(fillerMs),
        replyReady: turn.replyReady,
      };
    },
  };
}

export function getFastListenPlan({
  fastListenStart,
  recorderActive = false,
  recognitionRunning = false,
}) {
  if (!fastListenStart) {
    return {
      reuseRecorder: false,
      stopRecognition: true,
      startRecognition: true,
      showListeningBeforeRecorderReady: false,
    };
  }
  return {
    reuseRecorder: recorderActive,
    stopRecognition: false,
    startRecognition: !recognitionRunning,
    showListeningBeforeRecorderReady: recorderActive,
  };
}

export async function runFastListenTransition({
  fastListenStart,
  recorderActive,
  startRecorder,
  showListening,
}) {
  if (!fastListenStart) {
    await startRecorder();
    showListening();
    return;
  }
  if (recorderActive) {
    showListening();
    return;
  }
  await startRecorder();
  showListening();
}
