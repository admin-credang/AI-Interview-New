import assert from "node:assert/strict";
import { test } from "node:test";
import { SILENCE_SECONDS } from "../src/config/interviewTiming.js";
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
  assert.equal(await cache.getAudio(question, () => true), expectedAudio);
});

test("silence timeout is configured in seconds and keeps the existing value", () => {
  assert.equal(SILENCE_SECONDS, 2);
});
