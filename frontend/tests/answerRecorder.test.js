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

test("monitor pre-roll retains the WebM header and final chunks in order", async () => {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  const stream = { getTracks: () => [{ stop() {} }] };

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
    assert.equal(await recorder.start({ monitorOnly: true }), true);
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

    await recorder.resetForAnswer();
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
    assert.ok(contents.indexOf("webm-header") < contents.indexOf("answer-early"));
    assert.ok(contents.indexOf("requested-") < contents.indexOf("answer-early"));
    assert.ok(contents.indexOf("answer-early") < contents.lastIndexOf("requested-"));
    assert.ok(contents.lastIndexOf("requested-") < contents.indexOf("final"));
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
    const { default: api } = await vite.ssrLoadModule("/src/api.js");
    const originalPost = api.post;
    api.post = async () => {
      uploadCount += 1;
      return { data: { text: "final transcript" } };
    };
    try {
      await assert.rejects(
        transcribeAnswer(
          "interview",
          new Blob([new Uint8Array(1400)], { type: "audio/webm" }),
          "request-id",
        ),
        /container header/,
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
        await transcribeAnswer("interview", validBlob, "request-id"),
        "final transcript",
      );
      assert.equal(uploadCount, 1);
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
  const instances = [];
  const header = new Uint8Array([
    0x1a,
    0x45,
    0xdf,
    0xa3,
    ...new TextEncoder().encode("|webm-header|"),
  ]);
  const makeStream = () => {
    const track = {
      stop() {},
      addEventListener() {},
      removeEventListener() {},
    };
    return {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    };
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
      instances.push(this);
    }

    emit(text) {
      this.ondataavailable?.({ data: new Blob([text]) });
    }

    start() {
      this.state = "recording";
      setTimeout(() => {
        this.ondataavailable?.({ data: new Blob([header]) });
      }, 0);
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
    value: { mediaDevices: { getUserMedia: async () => makeStream() } },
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
    const assertHeader = async (blob, questionLabel) => {
      assert.ok(blob, `${questionLabel} should produce a Blob`);
      const bytes = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
      assert.deepEqual(Array.from(bytes), expectedHeader, questionLabel);
      assert.ok(
        (await blob.text()).includes(`|final-${instances.at(-1).id}|`),
        `${questionLabel} should contain final data from its own recorder`,
      );
    };

    const normalAnswer = async (label) => {
      assert.equal(await recorder.start({ monitorOnly: true }), true);
      const instance = instances.at(-1);
      await delay(4);
      await recorder.resetForAnswer();
      instance.emit(`|answer-${label}|`);
      const blob = await recorder.stop();
      await assertHeader(blob, label);
      return instance;
    };

    const questionOneRecorder = await normalAnswer("Q1");
    recorder.cancel();
    const questionTwoRecorder = await normalAnswer("Q2-normal");
    assert.notEqual(questionTwoRecorder, questionOneRecorder);

    recorder.cancel();
    let speechStarted = false;
    const controller = createBargeInController();
    const prompt = await controller.armPrompt({
      sessionId: "session",
      questionId: "Q2-barge-in",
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
    await assertHeader(bargeBlob, "Q2-barge-in");

    recorder.cancel();
    await normalAnswer("Q3");

    recorder.cancel();
    await normalAnswer("retry-answer");
    assert.equal(instances.length, 5);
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
