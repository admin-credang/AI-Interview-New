import assert from "node:assert/strict";
import { test } from "node:test";
import { playPcmStream } from "../src/services/streamingPcm.js";

class MockAudioContext {
  constructor() {
    this.state = "running";
    this.currentTime = 0;
    this.destination = {};
    this.buffers = [];
    this.sources = [];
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
      stop: () => source.onended?.(),
    };
    this.sources.push(source);
    return source;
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
