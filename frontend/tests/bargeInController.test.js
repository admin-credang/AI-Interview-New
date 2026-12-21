import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ARMED_PROMPT_TYPES,
  createBargeInController,
  scheduleAnswerAttemptTimeout,
  shouldPreserveInterruptedSpeechActivity,
} from "../src/services/bargeInController.js";

const question = {
  sessionId: "session-1",
  questionId: "question-1",
  promptType: "main-question",
};

async function arm(controller, details = question) {
  const result = await controller.armPrompt({
    ...details,
    startRecorder: async () => true,
    isVadAvailable: () => true,
    cancelRecorder: async () => {},
  });
  assert.equal(result.armed, true);
  assert.equal(controller.transition("speaking", result.token), true);
  return result.token;
}

test("trace a: a normally completed main prompt disarms into listening", async () => {
  const controller = createBargeInController();
  const token = await arm(controller);

  assert.equal(controller.disarmPrompt(token, "listening"), true);
  assert.equal(controller.getState().phase, "listening");
  assert.equal(controller.acceptInterruption(token), false);
  assert.equal(controller.transition("finalizing", token), true);
  assert.equal(controller.transition("transcribing", token), true);
  assert.equal(controller.transition("processing", token), true);
});

test("trace b: a main-question interruption is accepted once", async () => {
  const controller = createBargeInController();
  const token = await arm(controller);

  assert.equal(controller.acceptInterruption(token), true);
  assert.equal(controller.getState().phase, "interrupted");
  assert.equal(controller.getState().interrupted, true);
  assert.equal(controller.acceptInterruption(token), false);
  assert.equal(controller.transition("listening", token), true);
});

test("trace c: a follow-up question uses the same armed prompt lifecycle", async () => {
  const controller = createBargeInController();
  const token = await arm(controller, {
    ...question,
    questionId: "follow-up-1",
    promptType: "follow-up-question",
  });

  assert.equal(controller.acceptInterruption(token), true);
  assert.equal(controller.getState().promptType, "follow-up-question");
});

test("trace d: a recovery prompt can be interrupted and replayed", async () => {
  const controller = createBargeInController();
  const recoveryToken = await arm(controller, {
    ...question,
    promptType: "recovery",
  });

  assert.equal(controller.acceptInterruption(recoveryToken), true);
  assert.equal(controller.transition("listening", recoveryToken), true);
  const replayToken = await arm(controller, {
    ...question,
    promptType: "replay",
  });
  assert.equal(controller.getState().interrupted, false);
  assert.equal(controller.acceptInterruption(replayToken), true);
});

test("trace e: repeated interruptions get fresh prompt tokens", async () => {
  const controller = createBargeInController();
  const firstToken = await arm(controller);
  assert.equal(controller.acceptInterruption(firstToken), true);

  const recoveryToken = await arm(controller, {
    ...question,
    promptType: "recovery",
  });
  assert.equal(controller.acceptInterruption(recoveryToken), true);

  const replayToken = await arm(controller, {
    ...question,
    promptType: "replay",
  });
  assert.notEqual(replayToken, firstToken);
  assert.equal(controller.acceptInterruption(replayToken), true);
});

test("trace f: failed transcription returns to an armed recovery prompt", async () => {
  const controller = createBargeInController();
  const token = await arm(controller);
  controller.acceptInterruption(token);
  controller.transition("listening", token);
  controller.transition("finalizing", token);
  controller.transition("transcribing", token);
  controller.transition("recovery", token);

  const recoveryToken = await arm(controller, {
    ...question,
    promptType: "recovery",
  });
  assert.equal(controller.getState().armed, true);
  assert.equal(controller.acceptInterruption(recoveryToken), true);
});

test("barge-in remains armed and interrupts the next question", async () => {
  const controller = createBargeInController();
  const firstToken = await arm(controller, {
    ...question,
    questionId: "question-1",
  });
  assert.equal(controller.acceptInterruption(firstToken), true);
  assert.equal(controller.transition("listening", firstToken), true);

  const nextToken = await arm(controller, {
    ...question,
    questionId: "question-2",
  });
  assert.equal(controller.getState().questionId, "question-2");
  assert.equal(controller.acceptInterruption(nextToken), true);
});

test("trace g: a Guard non-answer enters recovery without advancing the question", async () => {
  const controller = createBargeInController();
  const token = await arm(controller);
  controller.transition("finalizing", token);
  controller.transition("transcribing", token);
  controller.transition("processing", token);
  controller.transition("recovery", token);

  assert.equal(controller.getState().questionId, question.questionId);
  assert.equal(controller.getState().phase, "recovery");
  const recoveryToken = await arm(controller, {
    ...question,
    promptType: "recovery",
  });
  assert.equal(controller.getState().questionId, question.questionId);
  assert.equal(controller.acceptInterruption(recoveryToken), true);
});

test("follow-up offer is explicitly armed; warm-up, intro and closing are not", async () => {
  assert.deepEqual(ARMED_PROMPT_TYPES, [
    "main-question",
    "follow-up-question",
    "recovery",
    "replay",
    "follow-up-offer",
  ]);
  const controller = createBargeInController();
  const token = await arm(controller, {
    ...question,
    promptType: "follow-up-offer",
  });
  assert.equal(controller.acceptInterruption(token), true);

  await assert.rejects(
    controller.armPrompt({
      ...question,
      promptType: "warm-up",
      startRecorder: async () => true,
      isVadAvailable: () => true,
      cancelRecorder: async () => {},
    }),
    /not barge-in armed/,
  );
});

test("VAD startup retries once, then exposes an unavailable state", async () => {
  const controller = createBargeInController();
  let startCount = 0;
  let cancelCount = 0;
  const result = await controller.armPrompt({
    ...question,
    startRecorder: async () => {
      startCount += 1;
      return true;
    },
    isVadAvailable: () => false,
    cancelRecorder: async () => {
      cancelCount += 1;
    },
  });

  assert.equal(result.armed, false);
  assert.equal(result.attempts, 2);
  assert.equal(startCount, 2);
  assert.equal(cancelCount, 1);
  assert.equal(controller.getState().phase, "unavailable");
  assert.equal(controller.getState().armed, false);
});

test("a stale silence timer does nothing after its answer attempt changes", () => {
  let timerCallback;
  let current = {
    sessionId: "session-1",
    questionId: "question-1",
    generation: 1,
    requestId: "request-1",
  };
  const expected = { ...current };
  let finished = 0;
  const sameAttempt = (first, second) =>
    first.sessionId === second.sessionId &&
    first.questionId === second.questionId &&
    first.generation === second.generation &&
    first.requestId === second.requestId;

  scheduleAnswerAttemptTimeout(
    () => {
      finished += 1;
    },
    7000,
    expected,
    () => current,
    sameAttempt,
    (callback) => {
      timerCallback = callback;
      return 1;
    },
  );
  current = { ...current, questionId: "question-2", generation: 2 };
  timerCallback();

  assert.equal(finished, 0);
});

test("interrupted speech is preserved only for the same question", () => {
  const interruptedState = {
    phase: "listening",
    interrupted: true,
    questionId: "question-1",
  };

  assert.equal(
    shouldPreserveInterruptedSpeechActivity(
      interruptedState,
      "question-1",
    ),
    true,
  );
  assert.equal(
    shouldPreserveInterruptedSpeechActivity(
      interruptedState,
      "question-2",
    ),
    false,
  );
  assert.equal(
    shouldPreserveInterruptedSpeechActivity(
      { ...interruptedState, interrupted: false },
      "question-1",
    ),
    false,
  );
});

test("barge-in remains active during a natural next-question transition", async () => {
  const controller = createBargeInController();
  const token = await arm(controller, {
    sessionId: "session-1",
    questionId: "question-transition",
    promptType: "main-question",
  });

  assert.equal(controller.acceptInterruption(token), true);
  assert.equal(controller.getState().interrupted, true);
  assert.equal(controller.getState().questionId, "question-transition");
});
