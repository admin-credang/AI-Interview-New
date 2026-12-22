export const ARMED_PROMPT_TYPES = Object.freeze([
  "main-question",
  "follow-up-question",
  "recovery",
  "replay",
  "follow-up-offer",
]);

const FLOW_PHASES = new Set([
  "idle",
  "arming",
  "unavailable",
  "speaking",
  "interrupted",
  "listening",
  "finalizing",
  "transcribing",
  "processing",
  "recovery",
  "replay",
]);

export function scheduleAnswerAttemptTimeout(
  callback,
  delayMs,
  expectedAttempt,
  getCurrentAttempt,
  isCurrentAttempt,
  schedule = setTimeout,
) {
  return schedule(() => {
    if (isCurrentAttempt(expectedAttempt, getCurrentAttempt())) {
      callback();
    }
  }, delayMs);
}

export function shouldPreserveInterruptedSpeechActivity(
  promptState,
  questionId,
) {
  return Boolean(
    promptState?.interrupted &&
      promptState.questionId === questionId,
  );
}

export function createBargeInController(onChange = () => {}) {
  let generation = 0;
  let state = {
    phase: "idle",
    promptType: null,
    sessionId: null,
    questionId: null,
    token: 0,
    armed: false,
    interrupted: false,
  };

  const publish = (next) => {
    state = { ...state, ...next };
    onChange({ ...state });
  };

  const isCurrent = (token) =>
    token === state.token && state.phase !== "idle";

  const transition = (phase, token, changes = {}) => {
    if (!FLOW_PHASES.has(phase)) {
      throw new Error(`Unknown barge-in phase: ${phase}`);
    }
    if (!isCurrent(token)) {
      return false;
    }
    publish({ phase, ...changes });
    return true;
  };

  const armPrompt = async ({
    sessionId,
    questionId,
    promptType,
    startRecorder,
    isVadAvailable,
    cancelRecorder,
  }) => {
    if (!ARMED_PROMPT_TYPES.includes(promptType)) {
      throw new Error(`Prompt type is not barge-in armed: ${promptType}`);
    }

    const token = ++generation;
    publish({
      phase: "arming",
      promptType,
      sessionId,
      questionId,
      token,
      armed: false,
      interrupted: false,
    });

    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let recorderStarted = false;
      try {
        recorderStarted = await startRecorder();
      } catch (error) {
        lastError = error;
      }

      if (!isCurrent(token)) {
        return { token, armed: false, stale: true, error: lastError };
      }

      let vadAvailable = false;
      if (recorderStarted) {
        try {
          vadAvailable = Boolean(isVadAvailable());
        } catch (error) {
          lastError = error;
        }
      }

      if (recorderStarted && vadAvailable) {
        publish({ phase: "arming", armed: true });
        return { token, armed: true, attempts: attempt + 1 };
      }

      if (attempt === 0) {
        try {
          await cancelRecorder();
        } catch (error) {
          lastError = error;
        }
        if (!isCurrent(token)) {
          return { token, armed: false, stale: true, error: lastError };
        }
      }
    }

    publish({ phase: "unavailable", armed: false });
    return {
      token,
      armed: false,
      attempts: 2,
      error: lastError,
    };
  };

  const acceptInterruption = (token) => {
    if (!isCurrent(token) || state.phase !== "speaking" || !state.armed) {
      return false;
    }
    publish({
      phase: "interrupted",
      armed: false,
      interrupted: true,
    });
    return true;
  };

  const disarmPrompt = (token, nextPhase = "listening") =>
    transition(nextPhase, token, { armed: false });

  const invalidate = () => {
    generation += 1;
    publish({
      phase: "idle",
      promptType: null,
      sessionId: null,
      questionId: null,
      token: generation,
      armed: false,
      interrupted: false,
    });
  };

  return {
    acceptInterruption,
    armPrompt,
    disarmPrompt,
    getState: () => ({ ...state }),
    invalidate,
    isCurrent,
    transition,
  };
}
