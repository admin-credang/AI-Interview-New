function createAbortError() {
  const error = new Error("Audio streaming was cancelled.");
  error.name = "AbortError";
  return error;
}

export function fadeInAudioElement(
  audio,
  durationMs,
  {
    targetVolume = 1,
    now = () => performance.now(),
    requestFrame = (callback) => requestAnimationFrame(callback),
    cancelFrame = (frame) => cancelAnimationFrame(frame),
  } = {},
) {
  const duration = Math.max(0, Number(durationMs) || 0);
  const target = Math.min(1, Math.max(0, Number(targetVolume) || 0));
  if (!audio || duration === 0) {
    if (audio) {
      audio.volume = target;
    }
    return () => {};
  }

  audio.volume = 0;
  const startedAt = now();
  let frame = null;
  let finished = false;
  const step = () => {
    if (finished) {
      return;
    }
    const progress = Math.min(1, (now() - startedAt) / duration);
    audio.volume = target * progress;
    if (progress >= 1) {
      finished = true;
      frame = null;
      return;
    }
    frame = requestFrame(step);
  };
  frame = requestFrame(step);

  return () => {
    if (frame !== null) {
      cancelFrame(frame);
      frame = null;
    }
    finished = true;
  };
}

export function fadeOutAudioElement(
  audio,
  durationMs,
  {
    now = () => performance.now(),
    requestFrame = (callback) => requestAnimationFrame(callback),
    cancelFrame = (frame) => cancelAnimationFrame(frame),
    onComplete = () => {},
  } = {},
) {
  const duration = Math.max(0, Number(durationMs) || 0);
  if (!audio || duration === 0 || audio.paused) {
    audio?.pause();
    onComplete();
    return () => {};
  }

  const initialVolume = audio.volume;
  const startedAt = now();
  let frame = null;
  let finished = false;
  const finish = () => {
    if (finished) {
      return;
    }
    finished = true;
    audio.volume = 0;
    audio.pause();
    onComplete();
  };
  const step = () => {
    if (audio.paused) {
      finish();
      return;
    }
    const progress = Math.min(1, (now() - startedAt) / duration);
    audio.volume = initialVolume * (1 - progress);
    if (progress >= 1) {
      finish();
      return;
    }
    frame = requestFrame(step);
  };
  frame = requestFrame(step);

  return () => {
    if (frame !== null) {
      cancelFrame(frame);
      frame = null;
    }
  };
}

export async function playPcmStream(
  response,
  {
    signal,
    isCurrent = () => true,
    onPlaybackStart = () => {},
    fadeOutRef = null,
    fadeInMs = 0,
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
  const gainNode = audioContext.createGain();
  gainNode.connect(audioContext.destination);
  if (fadeInMs > 0) {
    const fadeStart = audioContext.currentTime;
    gainNode.gain.setValueAtTime(0, fadeStart);
    gainNode.gain.linearRampToValueAtTime(
      1,
      fadeStart + Math.max(0, Number(fadeInMs)) / 1000,
    );
  }
  const playbackPromises = [];
  let nextStartTime = 0;
  let playbackStarted = false;
  let cancelled = false;
  let requestedFadeMs = 0;
  let fadeCompletion = null;
  const requestFadeOut = (durationMs) => {
    requestedFadeMs = Math.max(
      requestedFadeMs,
      Math.max(0, Number(durationMs) || 0),
    );
  };
  if (fadeOutRef) {
    fadeOutRef.current = requestFadeOut;
  }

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
    if (cancelled) {
      return;
    }
    cancelled = true;
    void reader.cancel().catch(() => {});
    if (requestedFadeMs > 0 && sources.size) {
      const startAt = audioContext.currentTime;
      const endAt = startAt + requestedFadeMs / 1000;
      gainNode.gain.cancelScheduledValues(startAt);
      gainNode.gain.setValueAtTime(gainNode.gain.value, startAt);
      gainNode.gain.linearRampToValueAtTime(0, endAt);
      for (const source of sources) {
        try {
          source.stop(endAt);
        } catch {
          // A source can finish between cancellation and the fade request.
        }
      }
      fadeCompletion = new Promise((resolve) =>
        setTimeout(resolve, requestedFadeMs),
      );
    } else {
      stopSources();
    }
    if (!fadeCompletion && audioContext.state !== "closed") {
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
      source.connect(gainNode);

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
    if (fadeCompletion) {
      await fadeCompletion;
    }
    if (audioContext.state !== "closed") {
      await audioContext.close();
    }
    if (fadeOutRef?.current === requestFadeOut) {
      fadeOutRef.current = null;
    }
    try {
      reader.releaseLock();
    } catch {
      // The reader can already be released by a cancelled response.
    }
  }
}
