async function hashQuestionText(text) {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle) {
    throw new Error("SHA-256 is unavailable for question audio caching.");
  }
  const digest = await cryptoApi.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function createQuestionAudioPrefetchCache(fetchAudio) {
  const entries = new Map();

  const keyFor = async (question, speechText = question.question) =>
    `${question.id}:${await hashQuestionText(speechText)}`;

  const prefetch = async (question, speechText = question?.question) => {
    if (!question?.id || !question?.question) {
      return null;
    }

    const key = await keyFor(question, speechText);
    const existing = entries.get(key);
    if (existing) {
      return existing.promise;
    }

    const entry = {
      questionId: question.id,
      promise: null,
    };
    entry.promise = Promise.resolve(
      fetchAudio({ ...question, question: speechText }),
    )
      .then((audio) => {
        entry.audio = audio;
        return audio;
      })
      .catch((error) => {
        entries.delete(key);
        throw error;
      });
    entries.set(key, entry);
    return entry.promise;
  };

  const getAudio = async (
    question,
    isCurrentQuestion,
    { waitForPending = true, speechText = question?.question } = {},
  ) => {
    if (
      !question?.id ||
      !question?.question ||
      !isCurrentQuestion?.()
    ) {
      return null;
    }

    const key = await keyFor(question, speechText);
    const entry = entries.get(key);
    if (!entry || entry.questionId !== question.id) {
      return null;
    }

    const audio =
      entry.audio || (waitForPending ? await entry.promise : null);
    if (
      !audio ||
      entries.get(key) !== entry ||
      !isCurrentQuestion()
    ) {
      return null;
    }
    return audio;
  };

  const getCachedAudio = async (question, speechText = question?.question) => {
    if (!question?.id || !question?.question) {
      return null;
    }

    const key = await keyFor(question, speechText);
    const entry = entries.get(key);
    return entry?.questionId === question.id ? entry.audio || null : null;
  };

  return {
    clear: () => entries.clear(),
    getCachedAudio,
    getAudio,
    prefetch,
  };
}
