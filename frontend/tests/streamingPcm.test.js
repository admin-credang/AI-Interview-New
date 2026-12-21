import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fadeInAudioElement,
  fadeOutAudioElement,
  playPcmStream,
} from "../src/services/streamingPcm.js";

class MockAudioContext {
  constructor() {
    this.state = "running";
    this.currentTime = 0;
    this.destination = {};
    this.buffers = [];
    this.sources = [];
    this.gains = [];
  }

  createBuffer(_channels, length, sampleRate) {
    const channel = new Float32Array(length);
    const buffer = {
      sampleRate,
      copyToChannel(samples) {
        channel.set(samples);
      },
      getChannelData() {
        return channel;
      },
    };
    this.buffers.push(buffer);
    return buffer;
  }

  createBufferSource() {
    const source = {
      connect() {},
      start: (startAt) => {
        source.startAt = startAt;
        setTimeout(() => source.onended?.(), 5);
      },
      stop: (stopAt) => {
        source.stopAt = stopAt;
        source.onended?.();
      },
    };
    this.sources.push(source);
    return source;
  }

  createGain() {
    const gain = {
      gain: {
        value: 1,
        cancelScheduledValues() {},
        setValueAtTime(value) {
          this.value = value;
        },
        linearRampToValueAtTime(value, endAt) {
          this.value = value;
          gain.endAt = endAt;
        },
      },
      connect() {},
    };
    this.gains.push(gain);
    return gain;
  }

  close() {
    this.state = "closed";
    return Promise.resolve();
  }
}

function pcmResponse(chunks) {
  return {
    ok: true,
    headers: new Headers({
      "Content-Type": "audio/pcm; rate=24000; endian=little",
    }),
    body: new ReadableStream({
      start(controller) {
        chunks.forEach((chunk) => controller.enqueue(new Uint8Array(chunk)));
        controller.close();
      },
    }),
  };
}

test("PCM stream playback handles split samples and starts only once", async () => {
  const context = new MockAudioContext();
  let playbackStarts = 0;
  await playPcmStream(
    pcmResponse([
      [0x00],
      [0x40, 0xff, 0x7f],
    ]),
    {
      AudioContextConstructor: class extends MockAudioContext {
        constructor() {
          super();
          return context;
        }
      },
      onPlaybackStart: () => {
        playbackStarts += 1;
      },
    },
  );

  assert.equal(playbackStarts, 1);
  assert.equal(context.buffers.length, 1);
  assert.deepEqual(Array.from(context.buffers[0].getChannelData()), [
    16384 / 32768,
    32767 / 32768,
  ]);
  assert.equal(context.state, "closed");
});

test("stale PCM streams are stopped before playback", async () => {
  const context = new MockAudioContext();
  let streamCancelled = false;
  const response = {
    ok: true,
    headers: new Headers({
      "Content-Type": "audio/pcm; rate=24000; endian=little",
    }),
    body: new ReadableStream({
      cancel() {
        streamCancelled = true;
      },
    }),
  };
  await assert.rejects(
    playPcmStream(response, {
      AudioContextConstructor: class extends MockAudioContext {
        constructor() {
          super();
          return context;
        }
      },
      isCurrent: () => false,
    }),
    { name: "AbortError" },
  );
  assert.equal(context.sources.length, 0);
  assert.equal(streamCancelled, true);
  assert.equal(context.state, "closed");
});

test("cancelling PCM playback stops scheduled audio", async () => {
  const context = new MockAudioContext();
  const controller = new AbortController();
  const playback = playPcmStream(pcmResponse([[0x00, 0x40]]), {
    AudioContextConstructor: class extends MockAudioContext {
      constructor() {
        super();
        return context;
      }
    },
    signal: controller.signal,
    onPlaybackStart: () => controller.abort(),
  });

  await assert.rejects(playback, { name: "AbortError" });
  assert.equal(context.sources.length, 1);
  assert.equal(context.state, "closed");
});

test("PCM cancellation fades scheduled sources before stopping them", async () => {
  const context = new MockAudioContext();
  const controller = new AbortController();
  const fadeOutRef = { current: null };
  const playback = playPcmStream(pcmResponse([[0x00, 0x40]]), {
    AudioContextConstructor: class extends MockAudioContext {
      constructor() {
        super();
        return context;
      }
    },
    signal: controller.signal,
    fadeOutRef,
    onPlaybackStart: () => {
      fadeOutRef.current(150);
      controller.abort();
    },
  });

  await assert.rejects(playback, { name: "AbortError" });
  assert.equal(context.sources[0].stopAt, 0.15);
  assert.equal(context.gains[0].endAt, 0.15);
  assert.equal(context.state, "closed");
});

test("MP3 fade begins without blocking its caller", () => {
  let timestamp = 0;
  let nextFrame = null;
  let paused = false;
  let completed = 0;
  const audio = {
    volume: 0.8,
    get paused() {
      return paused;
    },
    pause() {
      paused = true;
    },
  };
  const cancel = fadeOutAudioElement(audio, 150, {
    now: () => timestamp,
    requestFrame(callback) {
      nextFrame = callback;
      return 1;
    },
    cancelFrame() {},
    onComplete: () => {
      completed += 1;
    },
  });

  assert.equal(typeof cancel, "function");
  assert.equal(paused, false);
  timestamp = 75;
  nextFrame();
  assert.equal(audio.volume, 0.4);
  assert.equal(paused, false);
  timestamp = 150;
  nextFrame();
  assert.equal(audio.volume, 0);
  assert.equal(paused, true);
  assert.equal(completed, 1);
});

test("MP3 fade-in schedules playback immediately and ramps volume", () => {
  let timestamp = 0;
  let nextFrame = null;
  const audio = { volume: 1 };
  const cancel = fadeInAudioElement(audio, 80, {
    now: () => timestamp,
    requestFrame(callback) {
      nextFrame = callback;
      return 1;
    },
    cancelFrame() {},
  });

  assert.equal(typeof cancel, "function");
  assert.equal(audio.volume, 0);
  timestamp = 40;
  nextFrame();
  assert.equal(audio.volume, 0.5);
  timestamp = 80;
  nextFrame();
  assert.equal(audio.volume, 1);
});

test("PCM fade-in schedules gain without delaying the first audio chunk", async () => {
  const context = new MockAudioContext();
  await playPcmStream(pcmResponse([[0x00, 0x40]]), {
    fadeInMs: 80,
    AudioContextConstructor: class extends MockAudioContext {
      constructor() {
        super();
        return context;
      }
    },
  });

  assert.equal(context.gains[0].gain.value, 1);
  assert.equal(context.gains[0].endAt, 0.08);
  assert.equal(context.sources[0].startAt, 0.025);
});
