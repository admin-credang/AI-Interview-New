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

  const keyFor = async (question) =>
    `${question.id}:${await hashQuestionText(question.question)}`;

  const prefetch = async (question) => {
    if (!question?.id || !question?.question) {
      return null;
    }

    const key = await keyFor(question);
    const existing = entries.get(key);
    if (existing) {
      return existing.promise;
    }

    const entry = {
      questionId: question.id,
      promise: null,
    };
    entry.promise = Promise.resolve(fetchAudio(question))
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

  const getAudio = async (question, isCurrentQuestion) => {
    if (
      !question?.id ||
      !question?.question ||
      !isCurrentQuestion?.()
    ) {
      return null;
    }

    const key = await keyFor(question);
    const entry = entries.get(key);
    if (!entry || entry.questionId !== question.id) {
      return null;
    }

    const audio = entry.audio || (await entry.promise);
    if (
      !audio ||
      entries.get(key) !== entry ||
      !isCurrentQuestion()
    ) {
      return null;
    }
    return audio;
  };

  return {
    clear: () => entries.clear(),
    getAudio,
    prefetch,
  };
}
