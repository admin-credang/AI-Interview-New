import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SILENCE_SECONDS,
  VAD_ONLY_ENDPOINT_MS,
} from "../src/config/interviewTiming.js";
import { createQuestionAudioPrefetchCache } from "../src/services/questionAudioPrefetch.js";

test("prefetched audio is matched to both question ID and question text", async () => {
  const expectedAudio = new Blob(["question audio"], { type: "audio/mpeg" });
  let fetchCount = 0;
  const cache = createQuestionAudioPrefetchCache(async () => {
    fetchCount += 1;
    return expectedAudio;
  });
  const question = { id: "question-2", question: "Explain caching." };

  await cache.prefetch(question);
  assert.equal(fetchCount, 1);
  assert.equal(
    await cache.getAudio(
      { id: "question-3", question: question.question },
      () => true,
    ),
    null,
  );
  assert.equal(
    await cache.getAudio(
      { id: question.id, question: "Explain queues." },
      () => true,
    ),
    null,
  );
  assert.equal(
    await cache.getAudio(question, () => false),
    null,
  );
  const requestsBeforeCachedLookup = fetchCount;
  assert.equal(await cache.getAudio(question, () => true), expectedAudio);
  assert.equal(await cache.getCachedAudio(question), expectedAudio);
  assert.equal(fetchCount, requestsBeforeCachedLookup);
});

test("cached-only lookup does not wait for or fetch missing audio", async () => {
  let resolveAudio;
  const cache = createQuestionAudioPrefetchCache(
    () =>
      new Promise((resolve) => {
        resolveAudio = resolve;
      }),
  );
  const question = { id: "question-4", question: "Explain queues." };

  const pending = cache.prefetch(question);
  assert.equal(await cache.getCachedAudio(question), null);
  assert.equal(
    await cache.getCachedAudio({
      id: "question-missing",
      question: "Missing audio.",
    }),
    null,
  );
  resolveAudio(new Blob(["audio"], { type: "audio/mpeg" }));
  await pending;
  assert.ok(await cache.getCachedAudio(question));
});

test("non-waiting audio lookup returns while prefetch is still pending", async () => {
  let resolveAudio;
  const cache = createQuestionAudioPrefetchCache(
    () =>
      new Promise((resolve) => {
        resolveAudio = resolve;
      }),
  );
  const question = { id: "question-5", question: "Explain indexing." };

  const pending = cache.prefetch(question);
  assert.equal(
    await cache.getAudio(question, () => true, { waitForPending: false }),
    null,
  );
  resolveAudio(new Blob(["audio"], { type: "audio/mpeg" }));
  await pending;
  assert.ok(await cache.getAudio(question, () => true));
});

test("transition audio has a distinct cache identity from the raw question", async () => {
  const requests = [];
  const cache = createQuestionAudioPrefetchCache(async (question) => {
    requests.push(question.question);
    return new Blob([question.question], { type: "audio/mpeg" });
  });
  const question = { id: "question-6", question: "Explain indexing." };
  const transitionText = "Let's move on. Explain indexing.";

  await cache.prefetch(question);
  await cache.prefetch(question, transitionText);

  assert.deepEqual(requests, [question.question, transitionText]);
  assert.equal(
    await (await cache.getCachedAudio(question)).text(),
    question.question,
  );
  assert.equal(
    await (await cache.getCachedAudio(question, transitionText)).text(),
    transitionText,
  );
});

test("silence configuration keeps existing adaptive wait and VAD-only fallback", () => {
  assert.equal(SILENCE_SECONDS, 7);
  assert.equal(VAD_ONLY_ENDPOINT_MS, 2200);
});
