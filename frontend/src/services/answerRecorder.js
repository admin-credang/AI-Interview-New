/*
 * Records the candidate's whole spoken answer as audio so the server can
 * transcribe it word for word. The browser's live speech recognition is
 * only used for the on-screen preview; the saved answer comes from here.
 */
import api from "../api";
import { voiceStats } from "./voiceAnalyzer";
import {
  DEBUG_BARGEIN,
  RECORDER_STOP_TIMEOUT_MS,
  TRANSCRIBE_TIMEOUT_MS,
} from "../config/interviewTiming";

const MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/mp4",
];

const AUDIO_DEBUG =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("audioDebug") === "1";

const debugBargeIn = (event, details) => {
  if (DEBUG_BARGEIN) {
    console.debug(`[BARGEIN] ${event}`, details);
  }
};

export const ANSWER_VAD_DEFAULTS = Object.freeze({
  // More responsive to normal/soft speaking without relying on energy alone.
  minSpeechRms: 0.008,
  noiseMultiplier: 1.6,
  minSpeechConfidence: 0.62,
  minSpeechSpectralPeaks: 1,
  minSpeechDurationMs: 300,
  silenceHangoverMs: 350,
  activityDebounceMs: 200,
  // Keep enough audio before VAD confirms speech so the first word is retained.
  preRollChunks: 4,
});

export function canRecordAudio() {
  return (
    typeof window !== "undefined" &&
    typeof window.MediaRecorder !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia
  );
}

function pickMimeType() {
  for (const type of MIME_CANDIDATES) {
    try {
      if (window.MediaRecorder.isTypeSupported(type)) {
        return type;
      }
    } catch {
      /* ignore */
    }
  }
  return "";
}

export function createAnswerRecorder() {
  let stream = null;
  let recorder = null;
  let activeCapture = null;
  let captureSequence = 0;
  let trackEndListeners = new Map();
  const failedRecorders = new WeakSet();
  let mimeType = "";
  let starting = null;
  let recordingStartedAt = 0;
  let answerStartedAt = 0;
  let audioContext = null;
  let analyser = null;
  let activityTimer = null;
  let callbacks = {};
  let preRollChunkCount = ANSWER_VAD_DEFAULTS.preRollChunks;
  let resetWaiter = null;
  let vadAvailable = false;
  let startGeneration = 0;
  let stopEventReceived = false;
  let stopOperation = null;
  let rotationOperation = null;
  let reportedActive = false;
  let listenTailGuardUntil = 0;

  const reportActive = (active) => {
    if (reportedActive === active) {
      return;
    }
    reportedActive = active;
    debugBargeIn("recorder state", {
      instanceId: activeCapture?.id ?? null,
      state: recorder?.state || (active ? "starting" : "inactive"),
      active,
      questionId: callbacks.getQuestionId?.() || null,
      phase: callbacks.getAudioFlowState?.() || "unknown",
    });
    callbacks.onStateChange?.(active);
  };

  const getBufferedChunks = (capture = activeCapture) => {
    if (!capture) {
      return [];
    }
    const bodyChunks = capture.answerChunks.length
      ? capture.answerChunks
      : capture.preRollBuffer;
    return [
      capture.headerChunk,
      ...bodyChunks.filter((chunk) => chunk !== capture.headerChunk),
    ].filter((chunk, index, list) => chunk?.size && list.indexOf(chunk) === index);
  };

  const releaseStream = () => {
    voiceStats.detach();
    if (activityTimer) {
      clearInterval(activityTimer);
      activityTimer = null;
    }
    if (audioContext && audioContext.state !== "closed") {
      void audioContext.close();
    }
    audioContext = null;
    analyser = null;
    vadAvailable = false;

    if (stream) {
      stream.getTracks().forEach((track) => {
        const ended = trackEndListeners.get(track);
        if (ended) {
          track.removeEventListener?.("ended", ended);
        }
        try {
          track.stop();
        } catch {
          /* ignore */
        }
      });
      trackEndListeners.clear();
      stream = null;
    }
  };

  const cleanupCapture = (current = recorder, keepStream = false) => {
    if (current) {
      current.ondataavailable = null;
      current.onstop = null;
      current.onerror = null;
      if (recorder === current) {
        recorder = null;
      }
      if (stopOperation?.recorder === current) {
        stopOperation = null;
      }
    }
    if (resetWaiter) {
      finishReset(resetWaiter.capture, null);
    }
    if (!keepStream) {
      releaseStream();
    }
    reportActive(false);
  };

  const isActive = () => !!recorder && recorder.state !== "inactive";

  const handleUnexpectedEnd = (current, generation, reason) => {
    if (
      !current ||
      recorder !== current ||
      generation !== startGeneration ||
      failedRecorders.has(current)
    ) {
      return;
    }

    failedRecorders.add(current);
    stopEventReceived = true;
    if (stopOperation?.recorder === current) {
      const operation = stopOperation;
      operation.finish();
      callbacks.onRecordingInterruption?.(reason);
      return;
    }

    if (current.state !== "inactive") {
      try {
        current.stop();
      } catch {
        /* Cleanup below still releases the microphone resources. */
      }
    }
    cleanupCapture(current);
    callbacks.onRecordingInterruption?.(reason);
  };

  const finishReset = (capture, boundaryChunk) => {
    if (!resetWaiter || resetWaiter.capture !== capture) {
      return;
    }

    const waiter = resetWaiter;
    resetWaiter = null;

    if (capture.speechDetected) {
      if (
        boundaryChunk?.size &&
        boundaryChunk !== capture.headerChunk &&
        !capture.answerChunks.includes(boundaryChunk)
      ) {
        capture.answerChunks.push(boundaryChunk);
      }
      capture.monitorOnly = false;
    } else if (vadAvailable) {
      capture.answerChunks = [];
      capture.preRollBuffer =
        boundaryChunk?.size && boundaryChunk !== capture.headerChunk
          ? [boundaryChunk]
          : [];
      capture.monitorOnly = true;
      capture.speechDetected = false;
      answerStartedAt = performance.now();
    } else {
      capture.answerChunks =
        boundaryChunk?.size && boundaryChunk !== capture.headerChunk
          ? [boundaryChunk]
          : [];
      capture.preRollBuffer = [];
      capture.monitorOnly = false;
      capture.speechDetected = false;
      answerStartedAt = performance.now();
    }

    clearTimeout(waiter.timeout);
    waiter.resolve();
  };

  const startVoiceActivityDetection = async (generation) => {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    const inputStream = stream;
    if (!AudioContext || !inputStream) {
      return false;
    }

    let context = null;
    try {
      context = new AudioContext();
      audioContext = context;
      vadAvailable = false;

      if (context.state !== "running") {
        const resumed = await Promise.race([
          context.resume().then(
            () => context.state === "running",
            () => false,
          ),
          new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
        ]);
        if (!resumed) {
          throw new Error("Audio context did not become active.");
        }
      }

      if (
        generation !== startGeneration ||
        stream !== inputStream ||
        context.state !== "running"
      ) {
        if (context.state !== "closed") {
          await context.close();
        }
        if (audioContext === context) {
          audioContext = null;
          analyser = null;
        }
        return false;
      }

      analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0;
      context.createMediaStreamSource(inputStream).connect(analyser);
      context.addEventListener("statechange", () => {
        if (audioContext === context) {
          vadAvailable = context.state === "running";
        }
      });

      const timeSamples = new Float32Array(analyser.fftSize);
      const frequencySamples = new Float32Array(analyser.frequencyBinCount);
      const frameDurationMs =
        (analyser.fftSize / context.sampleRate) * 1000;
      const vad = {
        ...ANSWER_VAD_DEFAULTS,
        ...(callbacks.vad || {}),
      };
      preRollChunkCount = Math.max(
        1,
        Math.floor(vad.preRollChunks) || ANSWER_VAD_DEFAULTS.preRollChunks,
      );
      let candidateSpeechMs = 0;
      let lastVoiceAt = 0;
      let speechActive = false;
      let lastActivityAt = 0;
      let lastDiagnosticAt = 0;
      let noiseFloor = vad.minSpeechRms;

      activityTimer = setInterval(() => {
        if (!analyser || audioContext?.state !== "running") {
          return;
        }

        const capture = activeCapture;
        if (!capture) {
          return;
        }

        analyser.getFloatTimeDomainData(timeSamples);
        analyser.getFloatFrequencyData(frequencySamples);

        let energy = 0;
        let zeroCrossings = 0;
        for (let index = 0; index < timeSamples.length; index += 1) {
          const sample = timeSamples[index];
          energy += sample * sample;
          if (
            index > 0 &&
            (sample >= 0) !== (timeSamples[index - 1] >= 0)
          ) {
            zeroCrossings += 1;
          }
        }

        const rms = Math.sqrt(energy / timeSamples.length);
        let totalBandEnergy = 0;
        let speechBandEnergy = 0;
        const speechSpectrum = [];
        const binWidth = context.sampleRate / analyser.fftSize;
        for (let index = 1; index < frequencySamples.length; index += 1) {
          const decibels = frequencySamples[index];
          if (!Number.isFinite(decibels)) {
            continue;
          }
          const bandEnergy = 10 ** (decibels / 10);
          const frequency = index * binWidth;
          totalBandEnergy += bandEnergy;
          if (frequency >= 120 && frequency <= 4000) {
            speechBandEnergy += bandEnergy;
            speechSpectrum.push(bandEnergy);
          }
        }

        const speechBandRatio =
          totalBandEnergy > 0 ? speechBandEnergy / totalBandEnergy : 0;
        const zeroCrossingRate = zeroCrossings / timeSamples.length;
        const energyThreshold = Math.max(
          vad.minSpeechRms,
          noiseFloor * vad.noiseMultiplier,
        );
        const energyConfidence = Math.min(rms / energyThreshold, 1);
        const bandConfidence = Math.max(
          0,
          Math.min(1, (speechBandRatio - 0.25) / 0.65),
        );
        const crossingConfidence =
          zeroCrossingRate >= 0.015 && zeroCrossingRate <= 0.4 ? 1 : 0;
        const peakThreshold =
          Math.max(...speechSpectrum) * 0.1;
        let spectralPeaks = 0;
        for (let index = 1; index < speechSpectrum.length - 1; index += 1) {
          if (
            speechSpectrum[index] >= peakThreshold &&
            speechSpectrum[index] > speechSpectrum[index - 1] &&
            speechSpectrum[index] >= speechSpectrum[index + 1]
          ) {
            spectralPeaks += 1;
          }
        }
        const speechConfidence =
          energyConfidence * 0.55 +
          bandConfidence * 0.35 +
          crossingConfidence * 0.1;
        const speechLike =
          rms >= energyThreshold &&
          speechConfidence >= vad.minSpeechConfidence &&
          spectralPeaks >= vad.minSpeechSpectralPeaks;
        const now = performance.now();
        const speechDurationMs = candidateSpeechMs;

        if (DEBUG_BARGEIN && now - lastDiagnosticAt >= 250) {
          lastDiagnosticAt = now;
          debugBargeIn("VAD frame", {
            timestampMs: Math.round(performance.now()),
            rms: Number(rms.toFixed(4)),
            threshold: Number(energyThreshold.toFixed(4)),
            confidence: Number(speechConfidence.toFixed(3)),
            speechBandRatio: Number(speechBandRatio.toFixed(3)),
            spectralPeaks,
            speechDurationMs: Math.round(speechDurationMs),
            speechLike,
            instanceId: capture.id,
            questionId: callbacks.getQuestionId?.() || null,
            phase: callbacks.getAudioFlowState?.() || "unknown",
          });
        }

        const tailGuardActive =
          listenTailGuardUntil &&
          now < listenTailGuardUntil &&
          !capture.speechDetected;
        if (speechLike && !tailGuardActive) {
          candidateSpeechMs = Math.min(
            vad.minSpeechDurationMs,
            candidateSpeechMs + frameDurationMs,
          );
          lastVoiceAt = now;

          if (
            !speechActive &&
            candidateSpeechMs >= vad.minSpeechDurationMs
          ) {
            speechActive = true;
            capture.speechDetected = true;
            capture.monitorOnly = false;
            capture.speechDurationMs += vad.minSpeechDurationMs;
            answerStartedAt = performance.now() -
              vad.minSpeechDurationMs -
              preRollChunkCount * 250;
            capture.answerChunks = [...capture.preRollBuffer];
            capture.preRollBuffer = [];
            debugBargeIn("VAD speech-start", {
              instanceId: capture.id,
              questionId: callbacks.getQuestionId?.() || null,
              rms: Number(rms.toFixed(4)),
              threshold: Number(energyThreshold.toFixed(4)),
              confidence: Number(speechConfidence.toFixed(3)),
              spectralPeaks,
              sustainedMs: Math.round(candidateSpeechMs),
              preRollMs: preRollChunkCount * 250,
              phase: callbacks.getAudioFlowState?.() || "unknown",
            });
            if (callbacks.debugAudio) {
              console.info("[audio-debug] VAD speech confirmed", {
                rms: Number(rms.toFixed(4)),
                threshold: Number(energyThreshold.toFixed(4)),
                confidence: Number(speechConfidence.toFixed(3)),
                speechBandRatio: Number(speechBandRatio.toFixed(3)),
                spectralPeaks,
                sustainedMs: Math.round(candidateSpeechMs),
                preRollMs: preRollChunkCount * 250,
                audioFlowState:
                  callbacks.getAudioFlowState?.() || "unknown",
              });
            }
            callbacks.onSpeechStart?.();
          } else if (capture.speechDetected) {
            capture.speechDurationMs += frameDurationMs;
          }
        } else {
          candidateSpeechMs = Math.max(
            0,
            candidateSpeechMs - frameDurationMs * 2,
          );
        }

        if (
          !speechLike &&
          speechActive &&
          now - lastVoiceAt >= vad.silenceHangoverMs
        ) {
          if (speechActive) {
            speechActive = false;
            callbacks.onSpeechEnd?.();
          }
        }

        if (!speechLike && !speechActive && rms < energyThreshold * 1.5) {
          noiseFloor =
            noiseFloor * 0.95 + Math.min(rms, noiseFloor * 1.5) * 0.05;
        }

        if (
          speechActive &&
          now - lastActivityAt >= vad.activityDebounceMs
        ) {
          lastActivityAt = now;
          callbacks.onVoiceActivity?.();
        }
      }, Math.max(20, Math.min(40, frameDurationMs)));

      vadAvailable = true;
      return true;
    } catch (error) {
      console.warn("Voice activity detection could not start:", error);
      if (audioContext === context) {
        if (context && context.state !== "closed") {
          void context.close();
        }
        audioContext = null;
        analyser = null;
      }
      if (generation === startGeneration) {
        vadAvailable = false;
      }
      return false;
    }
  };

  const start = async (options = {}) => {
    callbacks = { ...callbacks, ...options };

    if (isActive()) {
      return true;
    }
    if (stopOperation) {
      return stopOperation.promise.then(() => start(options));
    }
    if (starting) {
      return starting.promise;
    }

    const generation = ++startGeneration;
    const operation = { generation, promise: null };
    starting = operation;
    operation.promise = (async () => {
      let acquiredStream = null;
      const reusedStream = Boolean(stream);
      let mediaRecorder = null;
      try {
        acquiredStream =
          stream ||
          (await navigator.mediaDevices.getUserMedia({
            audio: {
              channelCount: { ideal: 1 },
              echoCancellation: { ideal: true },
              noiseSuppression: { ideal: true },
              autoGainControl: { ideal: true },
            },
            video: false,
          }));

        if (generation !== startGeneration) {
          if (!reusedStream) {
            acquiredStream.getTracks().forEach((track) => track.stop());
          }
          return false;
        }

        if (!reusedStream) {
          stream = acquiredStream;
        }
        if (!reusedStream && (callbacks.debugAudio || AUDIO_DEBUG)) {
          const audioTrack = acquiredStream.getAudioTracks()[0];
          console.info("[audio-debug] microphone stream active", {
            trackSettings: audioTrack?.getSettings?.() || {},
            requestedConstraints: acquiredStream.getAudioTracks()[0]
              ?.getConstraints?.() || {},
          });
        }
        if (!mimeType) {
          mimeType = pickMimeType();
        }
        recordingStartedAt = performance.now();
        answerStartedAt = recordingStartedAt;
        stopEventReceived = false;

        const capture = createCaptureRecorder(
          acquiredStream,
          generation,
          Boolean(options.monitorOnly),
        );
        mediaRecorder = capture.recorder;

        if (!reusedStream) {
          const onTrackEnded = () => {
            if (recorder) {
              handleUnexpectedEnd(
                recorder,
                activeCapture?.generation ?? generation,
                "track-ended",
              );
            } else {
              releaseStream();
            }
          };
          acquiredStream.getTracks().forEach((track) => {
            track.addEventListener?.("ended", onTrackEnded);
            trackEndListeners.set(track, onTrackEnded);
          });
          voiceStats.attach(stream);
        }

        if (!audioContext || audioContext.state !== "running") {
          vadAvailable = await startVoiceActivityDetection(generation);
        } else {
          vadAvailable = true;
        }

        if (generation !== startGeneration || stream !== acquiredStream) {
          if (mediaRecorder) {
            mediaRecorder.ondataavailable = null;
            mediaRecorder.onstop = null;
            mediaRecorder.onerror = null;
            if (mediaRecorder.state !== "inactive") {
              try {
                mediaRecorder.stop();
              } catch {
                /* The stale capture is released below. */
              }
            }
          }
          if (recorder === mediaRecorder) {
            recorder = null;
          }
          if (activeCapture?.recorder === mediaRecorder) {
            activeCapture = null;
          }
          if (!reusedStream && stream === acquiredStream) {
            releaseStream();
          } else if (!reusedStream) {
            acquiredStream.getTracks().forEach((track) => track.stop());
          }
          return false;
        }

        startCaptureRecorder(capture);
        return true;
      } catch (error) {
        console.warn("Answer recording could not start:", error);
        if (mediaRecorder) {
          mediaRecorder.ondataavailable = null;
          mediaRecorder.onstop = null;
          mediaRecorder.onerror = null;
          if (mediaRecorder.state !== "inactive") {
            try {
              mediaRecorder.stop();
            } catch {
              /* The failed capture is released below. */
            }
          }
          if (recorder === mediaRecorder) {
            recorder = null;
          }
          if (activeCapture?.recorder === mediaRecorder) {
            activeCapture = null;
          }
        }
        if (!reusedStream && stream === acquiredStream) {
          releaseStream();
        }
        reportActive(false);
        return false;
      } finally {
        if (starting === operation) {
          starting = null;
        }
      }
    })();

    return operation.promise;
  };

  const createCaptureRecorder = (inputStream, generation, monitorOnly) => {
    const mediaRecorder = new window.MediaRecorder(
      inputStream,
      mimeType
        ? { mimeType, audioBitsPerSecond: 32000 }
        : { audioBitsPerSecond: 32000 },
    );
    recorder = mediaRecorder;
    const capture = {
      id: ++captureSequence,
      generation,
      recorder: mediaRecorder,
      headerChunk: null,
      answerChunks: [],
      preRollBuffer: [],
      monitorOnly,
      speechDetected: false,
      speechDurationMs: 0,
      mimeType: mediaRecorder.mimeType || mimeType,
    };
    activeCapture = capture;
    reportActive(true);
    mimeType = mediaRecorder.mimeType || mimeType;

    mediaRecorder.ondataavailable = (event) => {
      if (
        recorder !== mediaRecorder ||
        activeCapture !== capture ||
        generation !== startGeneration
      ) {
        return;
      }
      if (event.data?.size && !capture.headerChunk) {
        capture.headerChunk = event.data;
      }
      if (resetWaiter?.capture === capture) {
        finishReset(capture, event.data);
        return;
      }
      if (
        listenTailGuardUntil &&
        performance.now() < listenTailGuardUntil &&
        !capture.speechDetected
      ) {
        return;
      }
      if (event.data && event.data.size > 0) {
        if (capture.monitorOnly && !capture.speechDetected) {
          capture.preRollBuffer.push(event.data);
          if (capture.preRollBuffer.length > preRollChunkCount) {
            capture.preRollBuffer.shift();
          }
          return;
        }
        if (event.data !== capture.headerChunk) {
          capture.answerChunks.push(event.data);
        }
      }
    };
    mediaRecorder.onstop = () => {
      if (rotationOperation?.recorder === mediaRecorder) {
        rotationOperation.finish();
        return;
      }
      if (recorder !== mediaRecorder || generation !== startGeneration) {
        return;
      }
      stopEventReceived = true;
      if (callbacks.debugAudio) {
        console.info("[audio-debug] MediaRecorder stop event", {
          state: mediaRecorder.state || "stopped",
          audioFlowState:
            callbacks.getAudioFlowState?.() || "unknown",
        });
      }
      if (stopOperation?.recorder === mediaRecorder) {
        stopOperation.finish();
      } else {
        handleUnexpectedEnd(mediaRecorder, generation, "stop");
      }
    };
    mediaRecorder.onerror = (event) => {
      if (recorder !== mediaRecorder || generation !== startGeneration) {
        return;
      }
      if (callbacks.debugAudio) {
        console.error("[audio-debug] MediaRecorder error event", {
          state: mediaRecorder.state || "unknown",
          audioFlowState:
            callbacks.getAudioFlowState?.() || "unknown",
          error: event?.error?.name || "unknown",
        });
      }
      handleUnexpectedEnd(mediaRecorder, generation, "error");
    };

    return capture;
  };

  const startCaptureRecorder = (capture) => {
    capture.recorder.start(250);
    debugBargeIn("recorder started", {
      instanceId: capture.id,
      state: capture.recorder.state,
      mimeType: capture.mimeType,
      questionId: callbacks.getQuestionId?.() || null,
      phase: callbacks.getAudioFlowState?.() || "unknown",
    });
  };

  const rotateCaptureRecorder = async (capture) => {
    const current = capture.recorder;
    const currentStream = stream;
    if (!currentStream || !current || recorder !== current) {
      return;
    }

    const generation = startGeneration;
    await new Promise((resolve) => {
      let timeout;
      const finish = () => {
        if (rotationOperation?.recorder !== current) {
          return;
        }
        clearTimeout(timeout);
        rotationOperation = null;
        current.ondataavailable = null;
        current.onstop = null;
        current.onerror = null;
        resolve();
      };
      rotationOperation = { recorder: current, finish };
      timeout = setTimeout(finish, RECORDER_STOP_TIMEOUT_MS);
      try {
        current.stop();
      } catch {
        finish();
      }
    });

    if (generation !== startGeneration || stream !== currentStream) {
      return;
    }

    try {
      const nextCapture = createCaptureRecorder(
        currentStream,
        generation,
        capture.monitorOnly,
      );
      startCaptureRecorder(nextCapture);
      stopEventReceived = false;
    } catch (error) {
      recorder = null;
      activeCapture = null;
      reportActive(false);
      console.warn(
        "Answer recorder could not restart on the current stream:",
        error,
      );
    }

    if (generation !== startGeneration || stream !== currentStream) {
      return;
    }
  };

  const resetForAnswer = async ({ forceRotate = false } = {}) => {
    const capture = activeCapture;
    if (!isActive() || !capture) {
      return;
    }

    if (resetWaiter) {
      resetWaiter.resolve();
      clearTimeout(resetWaiter.timeout);
    }

    let resolveReset;
    const resetPromise = new Promise((resolveResetPromise) => {
      resolveReset = resolveResetPromise;
    });
    const waiter = {
      capture,
      resolve: resolveReset,
      timeout: null,
    };
    resetWaiter = waiter;
    waiter.timeout = setTimeout(() => {
      if (resetWaiter === waiter) {
        finishReset(capture, null);
      }
    }, 750);

    try {
      recorder.requestData();
    } catch {
      finishReset(capture, null);
    }

    await resetPromise;

    if (
      (forceRotate || !capture.speechDetected) &&
      recorder === capture.recorder
    ) {
      await rotateCaptureRecorder(capture);
      if (forceRotate && activeCapture) {
        activeCapture.answerChunks = [];
        activeCapture.preRollBuffer = [];
        activeCapture.speechDetected = false;
        activeCapture.monitorOnly = true;
      }
    }
  };

  const logStopCapture = (capture, finalChunks, blob) => {
    void (async () => {
      const firstFour = blob
        ? new Uint8Array(await blob.slice(0, 4).arrayBuffer())
        : new Uint8Array();
      const hasWebmEbmlHeader =
        firstFour[0] === 0x1a &&
        firstFour[1] === 0x45 &&
        firstFour[2] === 0xdf &&
        firstFour[3] === 0xa3;
      debugBargeIn("recorder stop", {
        instanceId: capture?.id ?? null,
        chunkCount: finalChunks.length,
        firstFourBytesHex: Array.from(firstFour, (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(" "),
        bytes: blob?.size || 0,
        mimeType: blob?.type || capture?.mimeType || "",
        hasWebmEbmlHeader,
        questionId: callbacks.getQuestionId?.() || null,
        phase: callbacks.getAudioFlowState?.() || "unknown",
      });
    })();
  };

  /** Stops recording and returns the audio Blob (or null). */
  const stop = () => {
    if (stopOperation) {
      return stopOperation.promise;
    }

    if (!recorder) {
      if (starting) {
        cancel();
        return Promise.resolve(null);
      }
      const capture = activeCapture;
      const finalChunks = getBufferedChunks(capture);
      const blob = finalChunks.length
        ? new Blob(finalChunks, {
            type: capture?.mimeType || mimeType || "audio/webm",
          })
        : null;
      logStopCapture(capture, finalChunks, blob);
      activeCapture = null;
      releaseStream();
      reportActive(false);
      return Promise.resolve(blob);
    }

    const current = recorder;
    let resolveStop;
    const operation = {
      recorder: current,
      promise: new Promise((resolve) => {
        resolveStop = resolve;
      }),
      finish: null,
    };

    let forceTimer = null;
    const finish = (cancelled = false, forced = false) => {
      if (
        stopOperation !== operation ||
        (!cancelled && !forced && !stopEventReceived)
      ) {
        return;
      }
      if (forceTimer) {
        clearTimeout(forceTimer);
        forceTimer = null;
      }

      const capture = activeCapture?.recorder === current
        ? activeCapture
        : null;
      const type = capture?.mimeType || mimeType || current.mimeType || "audio/webm";
      const finalChunks = cancelled ? [] : getBufferedChunks(capture);
      const blob = finalChunks.length
        ? new Blob(finalChunks, { type })
        : null;
      if (!cancelled) {
        logStopCapture(capture, finalChunks, blob);
      }
      if (blob && (callbacks.debugAudio || AUDIO_DEBUG)) {
        void blob.slice(0, 16).arrayBuffer().then((buffer) => {
          const bytes = new Uint8Array(buffer);
          console.info("[audio-debug] recording finalized", {
            recorderState: current.state,
            stopEventReceived,
            mimeType: blob.type,
            bytes: blob.size,
            chunks: finalChunks.length,
            containerHeaderHex: Array.from(bytes, (byte) =>
              byte.toString(16).padStart(2, "0"),
            ).join(" "),
            hasWebmEbmlHeader:
              bytes[0] === 0x1a &&
              bytes[1] === 0x45 &&
              bytes[2] === 0xdf &&
              bytes[3] === 0xa3,
            recorderDurationMs: Math.round(
              performance.now() - recordingStartedAt,
            ),
            answerDurationMs: Math.round(
              performance.now() - answerStartedAt,
            ),
            audioFlowState:
              callbacks.getAudioFlowState?.() || "unknown",
          });
        });
      }
      cleanupCapture(current, true);
      if (activeCapture === capture) {
        activeCapture = null;
      }
      resolveStop(blob);
    };

    operation.finish = finish;
    stopOperation = operation;

    if (stopEventReceived) {
      finish();
      return operation.promise;
    }

    // SPEED: some browsers deliver the stop event late (or never).
    // Do not wait more than RECORDER_STOP_TIMEOUT_MS - use the audio
    // chunks already collected.
    forceTimer = setTimeout(() => {
      forceTimer = null;
      finish(false, true);
    }, RECORDER_STOP_TIMEOUT_MS);

    if (current.state !== "inactive") {
      try {
        // Flush the current slice; the stop event follows the final dataavailable event.
        current.requestData();
      } catch {
        /* The stop event still flushes any remaining data. */
      }

      try {
        current.stop();
      } catch {
        if (stopEventReceived) {
          finish();
        }
      }
    }

    return operation.promise;
  };

  const cancel = () => {
    startGeneration += 1;
    starting = null;
    const current = recorder;
    if (stopOperation?.recorder === current) {
      stopOperation.finish(true);
    }
    try {
      if (current && current.state !== "inactive") {
        current.stop();
      }
    } catch {
      /* ignore */
    }
    if (activeCapture?.recorder === current || !current) {
      activeCapture = null;
    }
    recorder = null;
    cleanupCapture(current);
  };

  const hasRecording = () =>
    isActive() ||
    getBufferedChunks(activeCapture).some(
      (chunk) => chunk !== activeCapture?.headerChunk,
    );

  const isVoiceActivityAvailable = () =>
    vadAvailable && audioContext?.state === "running";

  const beginListenTailGuard = (durationMs = 150) => {
    listenTailGuardUntil = performance.now() + Math.max(0, durationMs);
  };

  const getSnapshotBlob = () => {
    const capture = activeCapture;
    if (!capture) {
      return null;
    }
    const chunks = getBufferedChunks(capture);
    if (!chunks.length) {
      return null;
    }
    return new Blob(chunks, {
      type: capture.mimeType || mimeType || recorder?.mimeType || "audio/webm",
    });
  };

  const getSnapshot = () => {
    const blob = getSnapshotBlob();
    return blob && activeCapture
      ? { blob, captureId: activeCapture.id }
      : null;
  };

  return {
    start,
    stop,
    cancel,
    isActive,
    hasRecording,
    getSnapshotBlob,
    getSnapshot,
    getActiveCaptureId: () => activeCapture?.id ?? null,
    getSpeechDurationMs: () =>
      Math.round(activeCapture?.speechDurationMs || 0),
    getMimeType: () => mimeType || recorder?.mimeType || "",
    resetForAnswer,
    beginListenTailGuard,
    isVoiceActivityAvailable,
  };
}

/** Runs the interviewer's read-out voice check on a finalized recording. */
export function analyseAnswerVoice(sessionId, blob, question, text) {
  if (!sessionId || !blob || blob.size < 4000 || !question) {
    return;
  }
  const type = String(blob.type || "").toLowerCase();
  const extension =
    type.includes("ogg") ? "ogg" :
      type.includes("mp4") || type.includes("m4a") ? "mp4" :
        type.includes("wav") ? "wav" :
          type.includes("mpeg") ? "mp3" : "webm";
  const form = new FormData();
  form.append("audio", blob, `answer.${extension}`);
  form.append("question", String(question));
  form.append("text", String(text || "").slice(0, 19000));
  api
    .post(`/hiring/sessions/${sessionId}/voice-check`, form, {
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 120000,
    })
    .catch((error) => {
      console.warn("Answer voice check failed:", error);
    });
}

/** Sends one recorded answer to the server; returns the transcript. */
export function audioContainerFromBytes(bytes) {
  if (
    bytes?.[0] === 0x1a &&
    bytes?.[1] === 0x45 &&
    bytes?.[2] === 0xdf &&
    bytes?.[3] === 0xa3
  ) {
    return "webm";
  }
  if (
    bytes?.[0] === 0x4f &&
    bytes?.[1] === 0x67 &&
    bytes?.[2] === 0x67 &&
    bytes?.[3] === 0x53
  ) {
    return "ogg";
  }
  if (
    bytes?.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return "mp4";
  }
  if (
    bytes?.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return "wav";
  }
  if (
    bytes?.[0] === 0x49 &&
    bytes?.[1] === 0x44 &&
    bytes?.[2] === 0x33
  ) {
    return "mp3";
  }
  if (
    bytes?.length >= 2 &&
    bytes[0] === 0xff &&
    (bytes[1] & 0xe0) === 0xe0
  ) {
    return "mp3";
  }
  return null;
}

export function isCurrentAnswerAttempt(expected, current) {
  return Boolean(
    expected &&
      current &&
      expected.sessionId === current.sessionId &&
      expected.questionId === current.questionId &&
      expected.generation === current.generation &&
      expected.requestId === current.requestId,
  );
}

export function resolveFinalAnswerText({
  hasRecordedAudio,
  userEdited,
  typedText,
  serverText,
  liveText,
  allowLiveFallback,
}) {
  if (userEdited) {
    return String(typedText || "").trim();
  }
  if (hasRecordedAudio) {
    return String(serverText || "").trim();
  }
  return allowLiveFallback ? String(liveText || "").trim() : "";
}

async function getAudioDurationSeconds(blob) {
  const url = URL.createObjectURL(blob);
  const audio = new Audio();
  audio.preload = "metadata";
  audio.src = url;

  const duration = await new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(null), 2000);
    const finish = (value) => {
      clearTimeout(timeout);
      resolve(value);
    };
    audio.onloadedmetadata = () =>
      finish(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => finish(null);
  });

  audio.removeAttribute("src");
  audio.load();
  URL.revokeObjectURL(url);
  return duration;
}

export async function transcribeAnswer(
  interviewId,
  blob,
  requestId,
  {
    timeoutMs = TRANSCRIBE_TIMEOUT_MS,
    questionId = null,
    signal = null,
    speechMs = null,
  } = {},
) {
  if (!blob || blob.size < 1200) {
    return "";
  }

  const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const mimeType = blob.type.split(";")[0].trim().toLowerCase();
  const containerMimes = {
    webm: ["audio/webm", "video/webm"],
    ogg: ["audio/ogg"],
    mp4: ["audio/mp4", "audio/x-m4a"],
    wav: ["audio/wav", "audio/x-wav"],
    mp3: ["audio/mpeg"],
  };
  const container = audioContainerFromBytes(header);
  if (!container) {
    debugBargeIn("malformed audio rejected before upload", {
      bytes: blob.size,
      mimeType: blob.type || "",
      firstBytesHex: Array.from(header, (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join(" "),
      container: null,
    });
    throw new Error("Recorded audio has no supported container header.");
  }

  if (mimeType && !containerMimes[container].includes(mimeType)) {
    throw new Error("Recorded audio container does not match its MIME type.");
  }
  const extension = container === "mp4" ? "mp4" : container;
  const uploadType = mimeType || containerMimes[container][0];
  const uploadBlob =
    blob.type === uploadType
      ? blob
      : new Blob([blob], { type: uploadType });

  const inspectionStartedAt = performance.now();
  if (AUDIO_DEBUG) {
    // decoding the duration can take up to 2 s - skip it when speed matters
    const decodedDurationSeconds = timeoutMs
      ? null
      : await getAudioDurationSeconds(blob);

    console.info("[audio-debug] transcription upload", {
      requestId: requestId || null,
      mimeType: uploadType,
      extension,
      bytes: blob.size,
      decodedDurationSeconds,
      container,
      headerValid: true,
      inspectionMs: Math.round(performance.now() - inspectionStartedAt),
    });
  }

  const form = new FormData();
  form.append("audio", uploadBlob, `answer.${extension}`);
  if (Number.isFinite(speechMs) && speechMs > 0) {
    form.append("speech_ms", String(Math.round(speechMs)));
  }

  const startedAt = performance.now();
  let uploadBodySentAt = null;
  debugBargeIn("transcribe request start", {
    requestId: requestId || null,
    questionId,
    bytes: uploadBlob.size,
    mimeType: uploadType,
    timeoutMs,
  });
  const requestConfig = {
    headers: {
      "Content-Type": "multipart/form-data",
      ...(requestId ? { "X-Answer-Request-ID": requestId } : {}),
    },
    // SPEED: never wait minutes for the server transcript
    timeout: timeoutMs || 120000,
  };
  if (signal) {
    requestConfig.signal = signal;
  }
  if (AUDIO_DEBUG) {
    requestConfig.onUploadProgress = ({ loaded, total, progress }) => {
      if (
        uploadBodySentAt === null &&
        (progress === 1 || (total && loaded >= total))
      ) {
        uploadBodySentAt = performance.now();
      }
    };
  }

  let response;
  try {
    response = await api.post(
      `/interviews/${interviewId}/transcribe`,
      form,
      requestConfig,
    );
    debugBargeIn("transcribe response", {
      requestId: requestId || null,
      questionId,
      status: response?.status || null,
      uploadBodyTransferMs:
        uploadBodySentAt === null
          ? null
          : Math.round(uploadBodySentAt - startedAt),
      latencyMs: Math.round(performance.now() - startedAt),
      transcriptLength: String(response?.data?.text || "").length,
      emptyTextFallback: !String(response?.data?.text || "").trim(),
      fallback: Boolean(response?.data?.fallback),
      fallbackReason: response?.data?.fallback
        ? "server_fallback"
        : String(response?.data?.text || "").trim()
          ? null
          : "empty_text",
    });
  } catch (error) {
    const reason =
      error?.code === "ECONNABORTED" || error?.code === "ETIMEDOUT"
        ? "timeout"
        : "exception";
    debugBargeIn("transcribe request failed", {
      requestId: requestId || null,
      questionId,
      status: error?.response?.status || null,
      latencyMs: Math.round(performance.now() - startedAt),
      reason,
      errorCode: error?.code || null,
      errorName: error?.name || null,
    });
    if (AUDIO_DEBUG) {
      console.error("[audio-debug] transcription request failed", {
        requestId: requestId || null,
        uploadBodyTransferMs:
          uploadBodySentAt === null
            ? null
            : Math.round(uploadBodySentAt - startedAt),
        requestElapsedMs: Math.round(performance.now() - startedAt),
        status: error?.response?.status || null,
      });
    }
    throw error;
  }

  if (response?.data?.implausible) {
    const error = new Error("The audio transcript failed plausibility checks.");
    error.name = "ImplausibleTranscriptError";
    error.implausibleTranscript = true;
    error.speechMs = response.data.speech_ms;
    error.reason = response.data.plausibility_reason;
    throw error;
  }

  return String(response?.data?.text || "").trim();
}

const WORD = /[A-Za-z0-9']+/g;

/** True when a transcript is mostly one repeated word (STT loop). */
export function isLoopingTranscript(text) {
  const words = (String(text || "").toLowerCase().match(WORD)) || [];
  if (words.length < 12) {
    return false;
  }
  const counts = new Map();
  for (const word of words) {
    counts.set(word, (counts.get(word) || 0) + 1);
  }
  return Math.max(...counts.values()) / words.length > 0.6;
}

/** Collapses "the the the ... x1000" to 4 repeats, keeps real stutters. */
export function collapseLoops(text, maxRepeats = 4) {
  const tokens = String(text || "").split(/\s+/).filter(Boolean);
  const norm = tokens.map((t) => (t.match(WORD)?.[0] || "").toLowerCase());
  const out = [];
  let i = 0;
  while (i < tokens.length) {
    let collapsed = false;
    for (let size = 1; size <= 4 && !collapsed; size += 1) {
      if (i + size > tokens.length) break;
      const unit = norm.slice(i, i + size);
      if (unit.some((w) => !w)) continue;
      let reps = 1;
      let j = i + size;
      while (
        j + size <= tokens.length &&
        norm.slice(j, j + size).every((w, k) => w === unit[k])
      ) {
        reps += 1;
        j += size;
      }
      if (reps > maxRepeats) {
        out.push(...tokens.slice(i, i + size * maxRepeats));
        i = j;
        collapsed = true;
      }
    }
    if (!collapsed) {
      out.push(tokens[i]);
      i += 1;
    }
  }
  return out.join(" ");
}

const uniqueWordCount = (text) =>
  new Set((String(text || "").toLowerCase().match(WORD)) || []).size;

/**
 * Chooses the transcript that best captures what the candidate said.
 * - server transcript is normally the most accurate (whole recording),
 * - but if it is a looping/garbage result, or has far fewer distinct
 *   words than the browser's live text, the live text is used instead,
 * - nothing is ever invented: an empty result stays empty.
 */
export function pickBestTranscript(liveText, serverText) {
  const live = collapseLoops(String(liveText || "").trim());
  const server = collapseLoops(String(serverText || "").trim());

  if (!server) return live;
  if (!live) return server;

  if (isLoopingTranscript(serverText)) return live;

  if (uniqueWordCount(server) < uniqueWordCount(live) * 0.5) return live;

  return server;
}
