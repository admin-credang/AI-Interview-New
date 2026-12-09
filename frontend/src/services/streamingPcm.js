function createAbortError() {
  const error = new Error("Audio streaming was cancelled.");
  error.name = "AbortError";
  return error;
}

export async function playPcmStream(
  response,
  {
    signal,
    isCurrent = () => true,
    onPlaybackStart = () => {},
    AudioContextConstructor =
      typeof window !== "undefined"
        ? window.AudioContext || window.webkitAudioContext
        : null,
  } = {},
) {
  if (!response?.ok || !response.body?.getReader) {
    throw new Error("Streaming audio response is not readable.");
  }
  const contentType = response.headers?.get("Content-Type") || "";
  if (!/^audio\/pcm(?:;|$)/i.test(contentType)) {
    throw new Error("Streaming audio format is not supported.");
  }
  if (!AudioContextConstructor) {
    throw new Error("Web Audio is not available.");
  }

  const sampleRate =
    Number(contentType.match(/(?:^|;)\s*rate=(\d+)/i)?.[1]) || 24000;
  const reader = response.body.getReader();
  const audioContext = new AudioContextConstructor();
  const sources = new Set();
  const playbackPromises = [];
  let nextStartTime = 0;
  let playbackStarted = false;
  let cancelled = false;

  const stopSources = () => {
    for (const source of sources) {
      try {
        source.stop();
      } catch {
        // A source can finish between cancellation and stop().
      }
    }
    sources.clear();
  };

  const cancel = () => {
    cancelled = true;
    void reader.cancel().catch(() => {});
    stopSources();
    if (audioContext.state !== "closed") {
      void audioContext.close().catch(() => {});
    }
  };

  const checkCurrent = () => {
    if (signal?.aborted || cancelled || !isCurrent()) {
      if (!cancelled) {
        cancel();
      }
      throw createAbortError();
    }
  };

  signal?.addEventListener("abort", cancel, { once: true });

  try {
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }
    checkCurrent();

    let carry = new Uint8Array(0);
    let receivedSamples = 0;
    while (true) {
      const { done, value } = await reader.read();
      checkCurrent();
      if (done) {
        break;
      }

      const incoming = value || new Uint8Array(0);
      const bytes = new Uint8Array(carry.length + incoming.length);
      bytes.set(carry);
      bytes.set(incoming, carry.length);
      const alignedLength = bytes.length - (bytes.length % 2);
      carry = bytes.slice(alignedLength);
      if (!alignedLength) {
        continue;
      }

      const samples = new Float32Array(alignedLength / 2);
      const dataView = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        alignedLength,
      );
      for (let index = 0; index < samples.length; index += 1) {
        samples[index] = dataView.getInt16(index * 2, true) / 32768;
      }

      checkCurrent();
      const audioBuffer = audioContext.createBuffer(
        1,
        samples.length,
        sampleRate,
      );
      audioBuffer.copyToChannel(samples, 0);
      const source = audioContext.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(audioContext.destination);

      let finishSource;
      const playbackPromise = new Promise((resolve) => {
        finishSource = resolve;
      });
      playbackPromises.push(playbackPromise);
      sources.add(source);
      source.onended = () => {
        sources.delete(source);
        finishSource();
      };

      const startAt = Math.max(
        nextStartTime,
        audioContext.currentTime + 0.025,
      );
      source.start(startAt);
      nextStartTime = startAt + samples.length / sampleRate;
      receivedSamples += samples.length;
      if (!playbackStarted) {
        playbackStarted = true;
        onPlaybackStart();
      }
    }

    if (carry.length || receivedSamples === 0) {
      throw new Error("Streaming audio ended with incomplete PCM samples.");
    }
    await Promise.all(playbackPromises);
    checkCurrent();
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (audioContext.state !== "closed") {
      await audioContext.close();
    }
    try {
      reader.releaseLock();
    } catch {
      // The reader can already be released by a cancelled response.
    }
  }
}
