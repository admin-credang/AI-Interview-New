import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";

const recorderInstances = [];

class MockMediaRecorder {
  static isTypeSupported(type) {
    return type === "audio/webm;codecs=opus";
  }

  constructor(stream) {
    this.stream = stream;
    this.mimeType = "audio/webm";
    this.state = "inactive";
    recorderInstances.push(this);
  }

  start() {
    this.state = "recording";
  }

  requestData() {
    setTimeout(() => {
      this.ondataavailable?.({ data: new Blob(["requested-"]) });
    }, 5);
  }

  stop() {
    this.state = "inactive";
    setTimeout(() => {
      this.ondataavailable?.({ data: new Blob(["final"]) });
      this.onstop?.();
    }, 20);
  }
}

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

test("stop waits for final data and an already-inactive recorder's stop event", async () => {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  const stream = { getTracks: () => [{ stop() {} }] };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { origin: "http://localhost", search: "" },
      MediaRecorder: MockMediaRecorder,
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => stream } },
  });

  const vite = await createServer({
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true },
  });

  try {
    const { createAnswerRecorder } = await vite.ssrLoadModule(
      "/src/services/answerRecorder.js",
    );

    const recorder = createAnswerRecorder();
    assert.equal(await recorder.start(), true);

    let firstStopResolved = false;
    const firstBlobPromise = recorder.stop().then((blob) => {
      firstStopResolved = true;
      return blob;
    });
    await delay(8);
    assert.equal(firstStopResolved, false);

    const firstBlob = await firstBlobPromise;
    assert.equal(await firstBlob.text(), "requested-final");
    assert.equal(firstBlob.type, "audio/webm");

    assert.equal(await recorder.start(), true);
    const inactiveRecorder = recorderInstances[recorderInstances.length - 1];
    inactiveRecorder.stop();

    let inactiveStopResolved = false;
    const inactiveBlobPromise = recorder.stop().then((blob) => {
      inactiveStopResolved = true;
      return blob;
    });
    await delay(5);
    assert.equal(inactiveStopResolved, false);

    const inactiveBlob = await inactiveBlobPromise;
    assert.equal(await inactiveBlob.text(), "final");

    assert.equal(await recorder.start(), true);
    const pendingStop = recorder.stop();
    recorder.cancel();
    assert.equal(await pendingStop, null);
    await delay(25);
  } finally {
    await vite.close();
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
    if (originalNavigator === undefined) {
      delete globalThis.navigator;
    } else {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: originalNavigator,
      });
    }
  }
});

test("force reset rotates to a capture without prior prompt audio", async () => {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  const stream = { getTracks: () => [{ stop() {} }] };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { origin: "http://localhost", search: "" },
      MediaRecorder: MockMediaRecorder,
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => stream } },
  });

  const vite = await createServer({
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true },
  });

  let recorder;
  try {
    const { createAnswerRecorder } = await vite.ssrLoadModule(
      "/src/services/answerRecorder.js",
    );
    recorder = createAnswerRecorder();
    assert.equal(await recorder.start(), true);

    const promptRecorder = recorderInstances[recorderInstances.length - 1];
    const promptCaptureId = recorder.getActiveCaptureId();
    promptRecorder.ondataavailable?.({
      data: new Blob(["prompt-audio"]),
    });
    assert.equal(await recorder.getSnapshotBlob().text(), "prompt-audio");

    await recorder.resetForAnswer({ forceRotate: true });

    const answerCaptureId = recorder.getActiveCaptureId();
    assert.notEqual(answerCaptureId, promptCaptureId);
    const answerRecorder = recorderInstances[recorderInstances.length - 1];
    answerRecorder.ondataavailable?.({
      data: new Blob(["answer-audio"]),
    });
    const snapshot = recorder.getSnapshot();
    assert.equal(snapshot.captureId, answerCaptureId);
    assert.equal(await snapshot.blob.text(), "answer-audio");
    recorder.cancel();
  } finally {
    await vite.close();
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
    if (originalNavigator === undefined) {
      delete globalThis.navigator;
    } else {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: originalNavigator,
      });
    }
  }
});

test("barge-in pre-roll trimming keeps its capture header and following audio", async () => {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  const stream = { getTracks: () => [{ stop() {} }] };
  let candidateSpeaking = false;
  let recorder = null;
  let resolveSpeechStart;
  const speechStarted = new Promise((resolve) => {
    resolveSpeechStart = resolve;
  });

  class MockAudioContext {
    constructor() {
      this.state = "running";
      this.sampleRate = 48000;
    }

    createAnalyser() {
      return {
        fftSize: 1024,
        frequencyBinCount: 512,
        getFloatTimeDomainData(samples) {
          for (let index = 0; index < samples.length; index += 1) {
            samples[index] = candidateSpeaking
              ? index % 2 === 0 ? 0.1 : -0.1
              : 0;
          }
        },
        getFloatFrequencyData(samples) {
          samples.fill(-100);
          if (candidateSpeaking) {
            samples[10] = -20;
            samples[11] = -10;
            samples[12] = -20;
          }
        },
      };
    }

    createMediaStreamSource() {
      return { connect() {} };
    }

    addEventListener() {}

    close() {
      this.state = "closed";
      return Promise.resolve();
    }
  }

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { origin: "http://localhost", search: "" },
      MediaRecorder: MockMediaRecorder,
      AudioContext: MockAudioContext,
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => stream } },
  });

  const vite = await createServer({
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true },
  });

  try {
    const { createAnswerRecorder } = await vite.ssrLoadModule(
      "/src/services/answerRecorder.js",
    );
    recorder = createAnswerRecorder();
    let speechStarts = 0;
    assert.equal(
      await recorder.start({
        monitorOnly: true,
        onSpeechStart: () => {
          speechStarts += 1;
          resolveSpeechStart();
        },
      }),
      true,
    );
    assert.equal(recorder.isVoiceActivityAvailable(), true);
    assert.equal("snapshot" in recorder, false);

    const mediaRecorder = recorderInstances[recorderInstances.length - 1];
    const header = new Uint8Array([
      0x1a,
      0x45,
      0xdf,
      0xa3,
      ...new TextEncoder().encode("webm-header"),
    ]);
    mediaRecorder.ondataavailable({ data: new Blob([header]) });
    for (let index = 0; index < 6; index += 1) {
      mediaRecorder.ondataavailable({
        data: new Blob([`preroll-${index}|`]),
      });
    }

    recorder.beginListenTailGuard(600);
    candidateSpeaking = true;
    await delay(400);
    assert.equal(speechStarts, 0);
    await Promise.race([speechStarted, delay(1500)]);
    assert.equal(speechStarts, 1);
    mediaRecorder.ondataavailable({
      data: new Blob(["answer-early|"]),
    });

    const blob = await recorder.stop();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    assert.deepEqual(Array.from(bytes.slice(0, 4)), [
      0x1a,
      0x45,
      0xdf,
      0xa3,
    ]);

    const contents = new TextDecoder().decode(bytes.slice(4));
    assert.equal((contents.match(/webm-header/g) || []).length, 1);
    assert.ok(contents.indexOf("webm-header") < contents.indexOf("answer-early"));
    assert.ok(contents.includes("preroll-5|"));
    assert.ok(contents.indexOf("preroll-5|") < contents.indexOf("answer-early"));
    assert.ok(contents.indexOf("answer-early") < contents.indexOf("requested-"));
    assert.ok(contents.indexOf("requested-") < contents.indexOf("final"));
  } finally {
    recorder?.cancel();
    await vite.close();
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
    if (originalNavigator === undefined) {
      delete globalThis.navigator;
    } else {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: originalNavigator,
      });
    }
  }
});

test("stale recorder callbacks cannot contaminate a restarted recording", async () => {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  const stream = { getTracks: () => [{ stop() {} }] };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { origin: "http://localhost", search: "" },
      MediaRecorder: MockMediaRecorder,
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => stream } },
  });

  const vite = await createServer({
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true },
  });

  try {
    const { createAnswerRecorder } = await vite.ssrLoadModule(
      "/src/services/answerRecorder.js",
    );
    const recorder = createAnswerRecorder();
    await recorder.start();
    const oldRecorder = recorderInstances[recorderInstances.length - 1];
    const staleDataCallback = oldRecorder.ondataavailable;
    const staleStopCallback = oldRecorder.onstop;
    recorder.cancel();

    await recorder.start();
    staleDataCallback({ data: new Blob(["stale-answer|"]) });
    staleStopCallback();

    const blob = await recorder.stop();
    const text = await blob.text();
    assert.ok(!text.includes("stale-answer"));
    assert.ok(text.includes("final"));
  } finally {
    await vite.close();
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
    if (originalNavigator === undefined) {
      delete globalThis.navigator;
    } else {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: originalNavigator,
      });
    }
  }
});

test("audio validation blocks partial uploads and stale transcript reuse", async () => {
  const originalWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { origin: "http://localhost", search: "" },
    },
  });

  const vite = await createServer({
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true },
  });
  try {
    const {
      audioContainerFromBytes,
      isCurrentAnswerAttempt,
      resolveFinalAnswerText,
      transcribeAnswer,
    } =
      await vite.ssrLoadModule("/src/services/answerRecorder.js");
    const webmHeader = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]);
    assert.equal(audioContainerFromBytes(webmHeader), "webm");
    assert.equal(audioContainerFromBytes(new Uint8Array([1, 2, 3, 4])), null);
    const expectedAttempt = {
      sessionId: "session-a",
      questionId: "question-a",
      generation: 4,
      requestId: "request-a",
    };
    assert.equal(
      isCurrentAnswerAttempt(expectedAttempt, { ...expectedAttempt }),
      true,
    );
    assert.equal(
      isCurrentAnswerAttempt(expectedAttempt, {
        ...expectedAttempt,
        questionId: "question-b",
      }),
      false,
    );
    assert.equal(
      isCurrentAnswerAttempt(expectedAttempt, {
        ...expectedAttempt,
        sessionId: "session-b",
      }),
      false,
    );
    assert.equal(
      isCurrentAnswerAttempt(expectedAttempt, {
        ...expectedAttempt,
        generation: 5,
      }),
      false,
    );
    assert.equal(
      resolveFinalAnswerText({
        hasRecordedAudio: true,
        userEdited: false,
        typedText: "",
        serverText: "",
        liveText: "stale live transcript",
        allowLiveFallback: true,
      }),
      "",
    );
    assert.equal(
      resolveFinalAnswerText({
        hasRecordedAudio: true,
        userEdited: false,
        typedText: "",
        serverText: "final server transcript",
        liveText: "partial preview",
        allowLiveFallback: true,
      }),
      "final server transcript",
    );

    let uploadCount = 0;
    const uploads = [];
    const { default: api } = await vite.ssrLoadModule("/src/api.js");
    const originalPost = api.post;
    api.post = async (_url, data) => {
      uploadCount += 1;
      uploads.push(data);
      return { data: { text: "final transcript" } };
    };
    try {
      await assert.rejects(
        transcribeAnswer(
          "interview",
          new Blob([new Uint8Array(1400)], { type: "audio/webm" }),
          "request-id",
        ),
        /no supported container header/,
      );
      assert.equal(uploadCount, 0);

      await assert.rejects(
        transcribeAnswer(
          "interview",
          new Blob([webmHeader, new Uint8Array(1400)], {
            type: "audio/ogg",
          }),
          "request-id",
        ),
        /does not match its MIME type/,
      );
      assert.equal(uploadCount, 0);

      const validBlob = new Blob(
        [webmHeader, new Uint8Array(1400)],
        { type: "audio/webm" },
      );
      assert.equal(
        await transcribeAnswer(
          "interview",
          validBlob,
          "request-id",
          { speechMs: 1200 },
        ),
        "final transcript",
      );
      assert.equal(uploadCount, 1);
      assert.equal(uploads[0].get("speech_ms"), "1200");

      const validOggBlob = new Blob(
        [new Uint8Array([0x4f, 0x67, 0x67, 0x53]), new Uint8Array(1400)],
        { type: "audio/ogg;codecs=opus" },
      );
      assert.equal(
        await transcribeAnswer("interview", validOggBlob, "request-id"),
        "final transcript",
      );

      const validMp4Blob = new Blob(
        [
          new Uint8Array([
            0x00, 0x00, 0x00, 0x10,
            0x66, 0x74, 0x79, 0x70,
            0x69, 0x73, 0x6f, 0x6d,
          ]),
          new Uint8Array(1400),
        ],
        { type: "audio/mp4;codecs=mp4a.40.2" },
      );
      assert.equal(
        await transcribeAnswer("interview", validMp4Blob, "request-id"),
        "final transcript",
      );
      assert.equal(uploadCount, 3);

      api.post = async () => {
        uploadCount += 1;
        return {
          data: {
            text: "implausible transcript",
            implausible: true,
            speech_ms: 1200,
            plausibility_reason: "words_per_speech_second_exceeded",
          },
        };
      };
      await assert.rejects(
        transcribeAnswer("interview", validBlob, "request-id"),
        (error) =>
          error.name === "ImplausibleTranscriptError" &&
          error.implausibleTranscript === true,
      );
      assert.equal(uploadCount, 4);
    } finally {
      api.post = originalPost;
    }
  } finally {
    await vite.close();
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
  }
});

test("cancelled in-flight start stops its late stream and allows a fresh start", async () => {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  const pendingStreams = [];
  const tracks = [];
  const makeStream = () => {
    let stopped = false;
    const track = {
      stop() {
        stopped = true;
      },
      get stopped() {
        return stopped;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { origin: "http://localhost", search: "" },
      MediaRecorder: MockMediaRecorder,
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: () =>
          new Promise((resolve) => pendingStreams.push(resolve)),
      },
    },
  });

  const vite = await createServer({
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true },
  });

  try {
    const { createAnswerRecorder } = await vite.ssrLoadModule(
      "/src/services/answerRecorder.js",
    );
    const recorder = createAnswerRecorder();
    const cancelledStart = recorder.start();
    await Promise.resolve();
    recorder.cancel();
    const freshStart = recorder.start();
    await Promise.resolve();

    pendingStreams[0](makeStream());
    assert.equal(await cancelledStart, false);
    assert.equal(tracks[0].stopped, true);

    pendingStreams[1](makeStream());
    assert.equal(await freshStart, true);
    assert.equal(recorder.isActive(), true);
    recorder.cancel();
    assert.equal(tracks[1].stopped, true);
    assert.equal(recorder.isActive(), false);
  } finally {
    await vite.close();
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
    if (originalNavigator === undefined) {
      delete globalThis.navigator;
    } else {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: originalNavigator,
      });
    }
  }
});

test("unexpected stop and error release recorder, VAD and React activity state", async () => {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  const tracks = [];
  const contexts = [];
  const makeStream = () => {
    const track = {
      stopped: false,
      stop() {
        this.stopped = true;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  };

  class MockAudioContext {
    constructor() {
      this.state = "running";
      this.sampleRate = 48000;
      contexts.push(this);
    }

    createAnalyser() {
      return {
        fftSize: 1024,
        frequencyBinCount: 512,
        getFloatTimeDomainData(samples) {
          samples.fill(0);
        },
        getFloatFrequencyData(samples) {
          samples.fill(-100);
        },
      };
    }

    createMediaStreamSource() {
      return { connect() {} };
    }

    addEventListener() {}

    close() {
      this.state = "closed";
      return Promise.resolve();
    }
  }

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { origin: "http://localhost", search: "" },
      MediaRecorder: MockMediaRecorder,
      AudioContext: MockAudioContext,
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => makeStream() } },
  });

  const vite = await createServer({
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true },
  });

  try {
    const { createAnswerRecorder } = await vite.ssrLoadModule(
      "/src/services/answerRecorder.js",
    );

    for (const endType of ["stop", "error"]) {
      const activeStates = [];
      let interrupted = 0;
      const recorder = createAnswerRecorder();
      assert.equal(
        await recorder.start({
          monitorOnly: true,
          onStateChange: (active) => activeStates.push(active),
          onRecordingInterruption: () => {
            interrupted += 1;
          },
        }),
        true,
      );
      const mediaRecorder = recorderInstances[recorderInstances.length - 1];
      assert.equal(recorder.isVoiceActivityAvailable(), true);

      if (endType === "stop") {
        mediaRecorder.stop();
      } else {
        mediaRecorder.onerror({ error: new Error("synthetic recorder error") });
      }

      await delay(25);
      assert.equal(recorder.isActive(), false);
      assert.equal(recorder.isVoiceActivityAvailable(), false);
      assert.equal(tracks[tracks.length - 1].stopped, true);
      assert.equal(contexts[contexts.length - 1].state, "closed");
      assert.equal(interrupted, 1);
      assert.deepEqual(activeStates, [true, false]);
    }
  } finally {
    await vite.close();
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
    if (originalNavigator === undefined) {
      delete globalThis.navigator;
    } else {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: originalNavigator,
      });
    }
  }
});

test("question changes, barge-in, consecutive questions and retry keep each recorder header", async () => {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  let speechEnergy = false;
  let recorderId = 0;
  let getUserMediaCalls = 0;
  const stoppedTracks = [];
  const instances = [];
  const track = {
    stop() {
      stoppedTracks.push(this);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  };

  class QuestionMediaRecorder {
    static isTypeSupported(type) {
      return type === "audio/webm;codecs=opus";
    }

    constructor() {
      this.id = ++recorderId;
      this.mimeType = "audio/webm";
      this.state = "inactive";
      this.requestCount = 0;
      this.header = new Uint8Array([
        0x1a,
        0x45,
        0xdf,
        0xa3,
        ...new TextEncoder().encode(`|webm-header-${this.id}|`),
      ]);
      instances.push(this);
    }

    emit(text) {
      this.ondataavailable?.({ data: new Blob([text]) });
    }

    start() {
      this.state = "recording";
      this.ondataavailable?.({ data: new Blob([this.header]) });
    }

    requestData() {
      this.requestCount += 1;
      const requestNumber = this.requestCount;
      setTimeout(() => this.emit(`|boundary-${this.id}-${requestNumber}|`), 2);
    }

    stop() {
      this.state = "inactive";
      setTimeout(() => {
        this.emit(`|final-${this.id}|`);
        this.onstop?.();
      }, 12);
    }
  }

  class QuestionAudioContext {
    constructor() {
      this.state = "running";
      this.sampleRate = 48000;
    }

    createAnalyser() {
      return {
        fftSize: 1024,
        frequencyBinCount: 512,
        getFloatTimeDomainData(samples) {
          for (let index = 0; index < samples.length; index += 1) {
            samples[index] = speechEnergy
              ? index % 2 === 0
                ? 0.05
                : -0.05
              : 0;
          }
        },
        getFloatFrequencyData(samples) {
          samples.fill(-100);
          if (speechEnergy) {
            samples[20] = 0;
            samples[19] = -20;
            samples[21] = -20;
          }
        },
      };
    }

    createMediaStreamSource() {
      return { connect() {} };
    }

    addEventListener() {}

    close() {
      this.state = "closed";
      return Promise.resolve();
    }
  }

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { origin: "http://localhost", search: "" },
      MediaRecorder: QuestionMediaRecorder,
      AudioContext: QuestionAudioContext,
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          getUserMediaCalls += 1;
          return stream;
        },
      },
    },
  });

  const vite = await createServer({
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true },
  });

  try {
    const [{ createAnswerRecorder }, { createBargeInController }] =
      await Promise.all([
        vite.ssrLoadModule("/src/services/answerRecorder.js"),
        vite.ssrLoadModule("/src/services/bargeInController.js"),
      ]);
    const recorder = createAnswerRecorder();
    const expectedHeader = [0x1a, 0x45, 0xdf, 0xa3];
    const assertHeader = async (blob, questionLabel, expectedRecorder) => {
      assert.ok(blob, `${questionLabel} should produce a Blob`);
      const bytes = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
      assert.deepEqual(Array.from(bytes), expectedHeader, questionLabel);
      const contents = await blob.text();
      const expectedMarker = `|webm-header-${expectedRecorder.id}|`;
      assert.equal(
        contents.split(expectedMarker).length - 1,
        1,
        `${questionLabel} should contain its own header exactly once`,
      );
      for (const otherRecorder of instances) {
        if (otherRecorder !== expectedRecorder) {
          assert.ok(
            !contents.includes(`|webm-header-${otherRecorder.id}|`),
            `${questionLabel} must not reuse another recorder's header`,
          );
        }
      }
      assert.ok(
        contents.includes(`|final-${expectedRecorder.id}|`),
        `${questionLabel} should contain final data from its own recorder`,
      );
    };

    const normalAnswer = async (label) => {
      assert.equal(await recorder.start({ monitorOnly: true }), true);
      const promptRecorder = instances.at(-1);
      await delay(4);
      await recorder.resetForAnswer();
      const instance = instances.at(-1);
      assert.notEqual(instance, promptRecorder);
      instance.emit(`|answer-${label}|`);
      const snapshot = recorder.getSnapshotBlob();
      assert.ok(snapshot, `${label} snapshot should be available`);
      const snapshotBytes = new Uint8Array(
        await snapshot.slice(0, 4).arrayBuffer(),
      );
      assert.deepEqual(
        Array.from(snapshotBytes),
        [0x1a, 0x45, 0xdf, 0xa3],
        `${label} snapshot should start with its recorder header`,
      );
      const snapshotText = await snapshot.text();
      assert.equal(
        snapshotText.split(`|webm-header-${instance.id}|`).length - 1,
        1,
        `${label} snapshot should contain the header exactly once`,
      );
      const blob = await recorder.stop();
      await assertHeader(blob, label, instance);
      return instance;
    };

    const questionOneRecorder = await normalAnswer("Q1");
    const questionTwoRecorder = await normalAnswer("Q2-guard-repeat");
    const questionThreeRecorder = await normalAnswer("Q3-next");
    assert.notEqual(questionTwoRecorder, questionOneRecorder);
    assert.notEqual(questionThreeRecorder, questionTwoRecorder);

    let speechStarted = false;
    const controller = createBargeInController();
    const prompt = await controller.armPrompt({
      sessionId: "session",
      questionId: "Q4-barge-in",
      promptType: "main-question",
      startRecorder: () =>
        recorder.start({
          monitorOnly: true,
          onSpeechStart: () => {
            speechStarted = true;
          },
        }),
      isVadAvailable: () => recorder.isVoiceActivityAvailable(),
      cancelRecorder: () => recorder.cancel(),
    });
    assert.equal(prompt.armed, true);
    assert.equal(controller.transition("speaking", prompt.token), true);
    const bargeRecorder = instances.at(-1);
    await delay(4);
    speechEnergy = true;
    await delay(500);
    assert.equal(speechStarted, true);
    assert.equal(controller.acceptInterruption(prompt.token), true);
    controller.transition("listening", prompt.token);
    assert.equal(await recorder.start(), true);
    assert.equal(instances.at(-1), bargeRecorder);
    bargeRecorder.emit("|barge-in-answer|");
    speechEnergy = false;
    const bargeBlob = await recorder.stop();
    await assertHeader(bargeBlob, "Q4-barge-in", bargeRecorder);

    assert.equal(instances.length, 7);
    assert.equal(getUserMediaCalls, 1);
    assert.equal(stoppedTracks.length, 0);
    recorder.cancel();
    assert.equal(stoppedTracks.length, 1);
  } finally {
    await vite.close();
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
    if (originalNavigator === undefined) {
      delete globalThis.navigator;
    } else {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: originalNavigator,
      });
    }
    speechEnergy = false;
  }
});
