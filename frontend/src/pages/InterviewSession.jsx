import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useNavigate, useParams } from "react-router-dom";
import api, { postStreaming } from "../api";
import {
  ADAPTIVE_FILLER,
  ALLOW_VOICE_INTERRUPTION,
  FAST_LISTEN_START,
  FILLER_STAGE1_PHRASES,
  FILLER_STAGE2_PHRASES,
  FILLER_STAGE3_PHRASES,
  INSTANT_ACK,
  INSTANT_ACK_PHRASES,
  LISTEN_TAIL_GUARD_MS,
  RESTART_RECOGNITION_AFTER_NO_SPEECH,
  SMART_ENDPOINT,
  SPECULATIVE_PROCESSING,
  SPECULATIVE_START_MS,
  TTS_FADE_IN,
  TTS_FADE_IN_MS,
  TTS_FADE_OUT_MS,
  canAwaitSpeculativeTranscript,
  canReuseSpeculativeTranscript,
  createAdaptiveFillerCoordinator,
  createInstantAckCoordinator,
  createRecognitionRestartGuard,
  createSmartEndpointController,
  getMainSilenceWaitMs,
} from "../config/interviewTiming";
import {
  ANSWER_VAD_DEFAULTS,
  canRecordAudio,
  createAnswerRecorder,
  isCurrentAnswerAttempt,
  resolveFinalAnswerText,
  transcribeAnswer,
  analyseAnswerVoice,
  collapseLoops,
} from "../services/answerRecorder";
import {
  fadeInAudioElement,
  fadeOutAudioElement,
  playPcmStream,
} from "../services/streamingPcm";
import {
  createBargeInController,
  scheduleAnswerAttemptTimeout,
  shouldPreserveInterruptedSpeechActivity,
} from "../services/bargeInController";
import { createQuestionAudioPrefetchCache } from "../services/questionAudioPrefetch";
import {
  createGazeTracker,
  computeHeadPose,
  GAZE_CONFIG,
} from "../services/gazeTracker";
import { createLivenessTracker } from "../services/livenessTracker";
import {
  createHandTracker,
  faceBoxFrom,
  HAND_MODEL_URL,
} from "../services/handTracker";
import { voiceStats } from "../services/voiceAnalyzer";
// repeated reading pattern (CENTER -> ZONE -> CENTER, same spot again = MATCH)
import { ReadingPattern } from "../services/readingPattern";
// ML eye movement (Random Forest, ML_Eye_Movement_RF): the 22 eye features
import { EyeFeatures } from "../services/eyeFeatures";

// 25 calibration dots (5 x 5, centre included) on a 30 x 19 cm screen, like the project's grid
const EYE_ML_SCREEN = { w: 30, h: 19 };
const EYE_ML_DOTS = (() => {
  const v = [0.08, 0.29, 0.5, 0.71, 0.92];
  const out = [];
  v.forEach((fy) => v.forEach((fx) => out.push({ fx, fy })));
  for (let i = out.length - 1; i > 0; i -= 1) { // random order (time drift does not line up with position)
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
})();
const eyeSleep = (ms) => new Promise((res) => setTimeout(res, ms));
// arm / elbow / shoulder movement: the same engine as the Live Interview Guard
import { createHandAnalyzer, HAND_EVENT_TEXT } from "../features/live-guard/handGuard";
import useScreenShare from "../features/screen-share/useScreenShare";
import ScreenShareGate from "../features/screen-share/ScreenShareGate";
import useInterviewRecording, { formatRecTime } from "../features/recording/useInterviewRecording";
import CodingWorkspace from "./coding/CodingWorkspace";
import { coding as codingApi } from "../services/codingService";

const POSE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task";
// Live Guard alert types that mean "the arm moved while the hand was not in view"
const ARM_EVENT_TYPES = new Set([
  "arm_moved",
  "upper_arm_movement",
  "shoulder_arm_movement",
  "hidden_arm_movement",
  "reaching_down",
]);

const AUDIO_DEBUG =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("audioDebug") === "1";

function createAnswerRequestId() {
  if (typeof window !== "undefined" && window.crypto?.randomUUID) {
    return window.crypto.randomUUID();
  }
  return `answer-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/*
 * ============================================================
 * INTERVIEW SESSION
 * ============================================================
 *
 * MONITORING
 *
 * Camera
 *   -> Controls camera stream
 *
 * Face Detection
 *   -> Controls MediaPipe face detection
 *
 * Eye / Gaze Detection
 *   -> Controls eye/gaze processing
 *
 * Dependency:
 *
 * Camera OFF
 *   -> Face OFF
 *   -> Eye OFF
 *
 * Face OFF
 *   -> Eye OFF
 *
 * Eye ON
 *   -> Camera ON
 *   -> Face ON
 *
 * Interview flow is independent from monitoring.
 *
 * Q1 -> Answer -> Follow-up/Next
 * Q2 -> Answer -> Follow-up/Next
 * Q3 -> Answer -> Follow-up/Next
 * Q4 -> Answer -> Follow-up/Next
 * Q5 -> Complete
 *
 * ============================================================
 */

/*
 * ============================================================
 * HELPERS
 * ============================================================
 */

function isTrue(value) {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    return value === 1;
  }

  if (typeof value === "string") {
    return ["true", "1", "yes", "y"].includes(value.trim().toLowerCase());
  }

  return false;
}

function normalizeAction(value) {
  if (!value) {
    return "";
  }

  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function getParameterSources(data) {
  return [
    data?.parameters,
    data?.sessionInfo?.parameters,
    data?.session_info?.parameters,
    data?.data?.parameters,
    data?.result?.parameters,
    data?.response?.parameters,
  ].filter(
    (value) => value && typeof value === "object" && !Array.isArray(value),
  );
}

function getMergedParameters(data) {
  const sources = getParameterSources(data);

  return Object.assign({}, ...sources);
}

function normalizeValue(value) {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || null;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeValue(item))
      .filter((item) => item !== null && item !== undefined && item !== "");
  }

  if (typeof value === "object") {
    return (
      normalizeValue(value.value) ??
      normalizeValue(value.text) ??
      normalizeValue(value.answer) ??
      normalizeValue(value.question) ??
      null
    );
  }

  return String(value);
}

function normalizeQuestion(rawQuestion, fallback = {}) {
  if (!rawQuestion) {
    return null;
  }

  if (typeof rawQuestion === "string") {
    const questionText = rawQuestion.trim();

    if (!questionText) {
      return null;
    }

    return {
      id: fallback.id || fallback.question_id || fallback.questionId || null,

      question: questionText,

      question_number:
        Number(fallback.question_number ?? fallback.questionNumber ?? 1) || 1,

      total_questions:
        Number(fallback.total_questions ?? fallback.totalQuestions ?? 0) ||
        null,

      question_type:
        fallback.question_type || fallback.questionType || "technical",

      category: fallback.category || "technical",

      difficulty: fallback.difficulty || null,

      is_follow_up: isTrue(fallback.is_follow_up ?? fallback.isFollowUp),

      parent_question_id:
        fallback.parent_question_id || fallback.parentQuestionId || null,
    };
  }

  const questionText = String(
    rawQuestion.question ||
      rawQuestion.text ||
      rawQuestion.question_text ||
      rawQuestion.questionText ||
      "",
  ).trim();

  if (!questionText) {
    return null;
  }

  return {
    id:
      rawQuestion.id ||
      rawQuestion.question_id ||
      rawQuestion.questionId ||
      fallback.id ||
      fallback.question_id ||
      fallback.questionId ||
      null,

    question: questionText,

    question_number:
      Number(
        rawQuestion.question_number ??
          rawQuestion.questionNumber ??
          fallback.question_number ??
          fallback.questionNumber ??
          1,
      ) || 1,

    total_questions:
      Number(
        rawQuestion.total_questions ??
          rawQuestion.totalQuestions ??
          fallback.total_questions ??
          fallback.totalQuestions ??
          0,
      ) || null,

    question_type:
      rawQuestion.question_type ||
      rawQuestion.questionType ||
      fallback.question_type ||
      fallback.questionType ||
      "technical",

    category: rawQuestion.category || fallback.category || "technical",

    difficulty: rawQuestion.difficulty || fallback.difficulty || null,

    is_follow_up: isTrue(
      rawQuestion.is_follow_up ??
        rawQuestion.isFollowUp ??
        fallback.is_follow_up ??
        fallback.isFollowUp,
    ),

    parent_question_id:
      rawQuestion.parent_question_id ||
      rawQuestion.parentQuestionId ||
      fallback.parent_question_id ||
      fallback.parentQuestionId ||
      null,
  };
}

/*
 * ============================================================
 * FACE / EYE HELPERS
 * ============================================================
 */

function distance(a, b) {
  if (!a || !b) {
    return 0;
  }

  return Math.sqrt(Math.pow(a.x - b.x, 2) + Math.pow(a.y - b.y, 2));
}

function calculateEyeAspectRatio(top, bottom, left, right) {
  const vertical = distance(top, bottom);

  const horizontal = distance(left, right);

  if (!horizontal) {
    return 0;
  }

  return vertical / horizontal;
}

function calculateIrisPosition(irisPoints, leftCorner, rightCorner) {
  if (!irisPoints || irisPoints.length === 0 || !leftCorner || !rightCorner) {
    return 0.5;
  }

  const center = irisPoints.reduce(
    (acc, point) => ({
      x: acc.x + point.x,
      y: acc.y + point.y,
    }),
    {
      x: 0,
      y: 0,
    },
  );

  center.x /= irisPoints.length;

  center.y /= irisPoints.length;

  const width = rightCorner.x - leftCorner.x;

  if (Math.abs(width) < 0.0001) {
    return 0.5;
  }

  return (center.x - leftCorner.x) / width;
}

/*
 * ============================================================
 * COMPONENT
 * ============================================================
 */

/*
 * ============================================================
 * VOICE YES / NO PARSER (used for the follow-up offer)
 * ============================================================
 * Returns "yes", "no" or null (could not understand).
 */
/*
 * ============================================================
 * MONITORING THRESHOLDS  (tune these without touching the logic)
 * ============================================================
 */
const MEDIAPIPE_WASM_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/wasm";

// Phone detection (MediaPipe object detector, COCO "cell phone")
const PHONE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite";
const PHONE_SCORE_THRESHOLD = 0.4; // min confidence for a phone
const PHONE_CHECK_INTERVAL_MS = 600; // run detector ~1.5x per second
const PHONE_TERMINATE_MS = 3000; // phone must stay visible this long
const PHONE_GRACE_MS = 1500; // tolerate missed frames before resetting

// Looking down (eye-ball movement, via MediaPipe blendshapes)
const LOOK_DOWN_SCORE = 0.6; // 0..1, average of both eyes
const LOOK_DOWN_EPISODE_MS = 2000; // one "glance down" = at least this long
const LOOK_DOWN_TERMINATE_MS = 2500; // one long continuous look down
const LOOK_DOWN_REPEAT_COUNT = 6; // this many glances ...
const LOOK_DOWN_REPEAT_WINDOW_MS = 90000; // ... within this window

// Cheating / monitoring flags are NOT ending the interview any more.
// They are saved for the interviewer's report (backend event types).
const REASON_TO_EVENT = {
  no_face_detected: "face_not_found",
  multiple_faces_detected: "multiple_faces",
  eyes_closed: "eyes_closed",
  looking_away: "looking_away",
  looking_down: "looking_down",
  repeated_looking_down: "looking_down",
  phone_detected: "phone_detected",
  candidate_left_interview_page: "tab_left",
};

/*
 * ============================================================
 * AI INTERVIEWER VOICES
 * ============================================================
 * The server-generated voice is preferred. This profile is the fixed
 * browser-speech fallback for environments where Google TTS is unavailable.
 */
const VOICE_PROFILES = {
  aria: {
    label: "Aria - Young female",
    gender: "female",
    rate: 1.05,
    pitch: 1.2,
    names: [
      "Aria",
      "Jenny",
      "Neerja",
      "Zira",
      "Google UK English Female",
      "Samantha",
      "Heera",
    ],
  },
  ryan: {
    label: "Ryan - Male",
    gender: "male",
    rate: 1.0,
    pitch: 0.95,
    names: [
      "Ryan",
      "Guy",
      "Prabhat",
      "Google UK English Male",
      "David",
      "Mark",
      "Daniel",
      "Alex",
    ],
  },
  maya: {
    label: "Maya - Confident",
    gender: "female",
    rate: 1.0,
    pitch: 0.88,
    names: [
      "Sonia",
      "Libby",
      "Google US English",
      "Zira",
      "Neerja",
      "Samantha",
      "Karen",
    ],
  },
};

const DEFAULT_VOICE_ID = "aria";

const FEMALE_VOICE_RE =
  /female|woman|aria|jenny|zira|samantha|susan|hazel|heera|neerja|sonia|libby|karen|tessa|victoria|moira|fiona/i;

const MALE_VOICE_RE =
  /(^|[^a-z])male|man\b|david|mark|guy|ryan|daniel|alex|george|prabhat|james|ravi|fred|thomas/i;

function pickVoice(voiceId) {
  const synth = window.speechSynthesis;

  if (!synth) {
    return null;
  }

  const profile = VOICE_PROFILES[voiceId] || VOICE_PROFILES[DEFAULT_VOICE_ID];

  const english = (synth.getVoices() || []).filter((v) =>
    /^en/i.test(v.lang || ""),
  );

  if (english.length === 0) {
    return null;
  }

  // natural / online voices sound far better than the old ones
  const quality = (v) => (/natural|online/i.test(v.name) ? 0 : 1);

  const ranked = [...english].sort((a, b) => quality(a) - quality(b));

  for (const name of profile.names) {
    const hit = ranked.find((v) =>
      v.name.toLowerCase().includes(name.toLowerCase()),
    );

    if (hit) {
      return hit;
    }
  }

  const wantRe = profile.gender === "male" ? MALE_VOICE_RE : FEMALE_VOICE_RE;

  return ranked.find((v) => wantRe.test(v.name)) || ranked[0];
}

function buildUtterance(text, voiceId) {
  const profile = VOICE_PROFILES[voiceId] || VOICE_PROFILES[DEFAULT_VOICE_ID];

  const utterance = new SpeechSynthesisUtterance(text);

  const voice = pickVoice(voiceId);

  if (voice) {
    utterance.voice = voice;
    utterance.lang = voice.lang;
  }

  utterance.rate = profile.rate;
  utterance.pitch = profile.pitch;
  utterance.volume = 1;

  return utterance;
}

const VIOLATION_MESSAGES = {
  face_not_found: "Face not visible - please stay in front of the camera.",
  multiple_faces: "More than one person detected in the camera.",
  eyes_closed: "Eyes closed for a long time - please keep your eyes open.",
  looking_away: "Please look at the screen (not the camera) while you answer.",
  looking_down: "Please avoid looking down.",
  phone_detected: "Phone detected - please keep it away.",
  tab_left: "Please stay on the interview page.",
};

const VIOLATION_REPEAT_MS = 30000; // same flag saved to the report at most every 30 s
const VIOLATION_NOTICE_REPEAT_MS = 8000; // warning on screen again after this long
const MONITOR_INTERVAL_MS = 100; // face/eye check ~10x per second (was every frame)
const LOOK_DOWN_CALIBRATION_MS = 3000; // learn the normal "reading the screen" eye angle
const LOOK_DOWN_MARGIN = 0.3; // must be this much below the learned normal

const WARMUP_PROMPTS = [
  "Hi, welcome to your interview! How has your day been so far?",
  "What do you like to do to relax outside of work or school?",
  "How are you feeling about today's interview? Take your time, and let me know when you're ready to begin.",
];

const CLOSING_SPEECH =
  "Thank you. Your interview is complete. The interviewer will review your answers.";

const YES_WORDS =
  /\b(yes|yeah|yep|yup|yea|sure|ok|okay|please|definitely|absolutely|go ahead|of course|ask|ready)\b/i;
const NO_WORDS =
  /\b(no|nope|nah|not ready|don'?t feel ready|do not feel ready|not yet|need more time|later|skip|next|don'?t|do not|no thanks|no thank you)\b/i;

const parseYesNo = (text) => {
  const spoken = String(text || "").trim();
  if (!spoken) return null;
  const yes = YES_WORDS.test(spoken);
  const no = NO_WORDS.test(spoken);
  if (no) return "no";
  if (yes) return "yes";
  return null;
};

// Warm-up "are you ready?" answer.
// parseYesNo() checks NO words first, so a natural answer like
// "I'm ready, no problem" or "I don't mind, let's start" was read as NO
// and the warm-up kept asking "Are you ready to begin?" forever.
// Here a clear readiness phrase wins; only an explicit "not ready /
// not yet / wait" counts as no.
const NOT_READY_WORDS =
  /\b(not ready|not yet|not now|not (feeling |so |that |very )?(good|fine|great|ok|okay)|need (some |a little |a bit )?more time|give me (a|one) (minute|moment|second|sec)|wait|hold on|one (minute|moment|second))\b/i;
const READY_WORDS =
  /\b(ready|let'?s (start|begin|go|do (it|this))|start|begin|go ahead|yes|yeah|yep|yup|yea|sure|ok|okay|of course|absolutely|definitely|fine|good|great)\b/i;

const parseReady = (text) => {
  const spoken = String(text || "").trim();
  if (!spoken) return null;
  if (NOT_READY_WORDS.test(spoken)) return "no";
  if (READY_WORDS.test(spoken)) return "yes";
  return parseYesNo(spoken);
};

function getSessionFlag(sessionId, flag) {
  if (!sessionId) {
    return false;
  }

  try {
    return localStorage.getItem(`interview_${flag}_${sessionId}`) === "1";
  } catch {
    return false;
  }
}

function setSessionFlag(sessionId, flag) {
  if (!sessionId) {
    return;
  }

  try {
    localStorage.setItem(`interview_${flag}_${sessionId}`, "1");
  } catch {
    // The session can continue without persistence when storage is unavailable.
  }
}

export default function InterviewSession() {
  const { interviewId, sessionId } = useParams();

  const navigate = useNavigate();

  /*
   * ============================================================
   * INTERVIEW STATE
   * ============================================================
   */

  const [phase, setPhase] = useState(() => {
    const alreadyReady =
      getSessionFlag(sessionId, "ready") ||
      getSessionFlag(sessionId, "warmup_complete");

    if (!alreadyReady) {
      return "warmup";
    }

    return getSessionFlag(sessionId, "intro_played") ? "loading" : "intro";
  });

  // becomes true when the candidate says / clicks "Yes"
  const [ready, setReady] = useState(
    () =>
      getSessionFlag(sessionId, "ready") ||
      getSessionFlag(sessionId, "warmup_complete"),
  );

  const [warmupDraft, setWarmupDraft] = useState("");

  const [warmupStep, setWarmupStep] = useState(0);

  const [warmupStarted, setWarmupStarted] = useState(false);

  const [warmupStarting, setWarmupStarting] = useState(false);

  const [warmupVoiceError, setWarmupVoiceError] = useState("");

  const [warmupResponse, setWarmupResponse] = useState("");

  const [warmupManualInput, setWarmupManualInput] = useState(false);

  const [warmupSubmitting, setWarmupSubmitting] = useState(false);

  const [warmupRecording, setWarmupRecording] = useState(false);

  const [warmupListening, setWarmupListening] = useState(false);

  const [warmupCandidateSpeaking, setWarmupCandidateSpeaking] = useState(false);

  const [warmupTranscribing, setWarmupTranscribing] = useState(false);

  const warmupSpeakingTimerRef = useRef(null);

  const warmupRecognitionRef = useRef(null);

  const warmupStepRef = useRef(0);
  const warmupReadyAttemptsRef = useRef(0);
  const googleTtsDownRef = useRef(false);
  const warmupNoSpeechRetriesRef = useRef(0);
  const warmupStartedRef = useRef(false);
  const warmupListeningRef = useRef(false);
  const startWarmupListeningRef = useRef(null);

  const warmupRecorderRef = useRef(null);

  if (warmupRecorderRef.current === null) {
    warmupRecorderRef.current = createAnswerRecorder();
  }

  const warmupHandledRef = useRef(getSessionFlag(sessionId, "warmup_complete"));

  const warmupRequestInFlightRef = useRef(false);

  // The approved introduction is displayed and spoken once per session.
  const [introText, setIntroText] = useState("");

  const [introDone, setIntroDone] = useState(() =>
    getSessionFlag(sessionId, "intro_played"),
  );

  const introPromiseRef = useRef(null);

  // how many characters of the current question are shown so far
  // (the text appears gradually while the AI voice is speaking)
  const [typedLength, setTypedLength] = useState(0);

  // attaches the running camera stream as soon as <video> is mounted
  const attachVideo = useCallback((element) => {
    videoRef.current = element;

    if (
      element &&
      streamRef.current &&
      element.srcObject !== streamRef.current
    ) {
      element.srcObject = streamRef.current;
      element.play().catch(() => {});
    }
  }, []);

  const [currentQuestion, setCurrentQuestion] = useState(null);

  const [questionNumber, setQuestionNumber] = useState(1);

  // 5 without a resume, 7 with one (sent by the backend)
  const [totalQuestions, setTotalQuestions] = useState(5);

  const [answer, setAnswer] = useState("");

  const [error, setError] = useState("");

  const [processing, setProcessing] = useState(false);

  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const [followUpQuestion, setFollowUpQuestion] = useState(null);

  const [followUpConfirmation, setFollowUpConfirmation] = useState(false);

  /*
   * ============================================================
   * VOICE STATE
   * ============================================================
   */

  const [isListening, setIsListening] = useState(false);

  const [recordingActive, setRecordingActive] = useState(false);

  const answerRecordingActive = isListening || recordingActive;

  const [candidateSpeaking, setCandidateSpeaking] = useState(false);

  const candidateSpeakingTimerRef = useRef(null);

  const recognitionRestartTimerRef = useRef(null);

  const followUpRecognitionRetryTimerRef = useRef(null);

  const [isSpeaking, setIsSpeaking] = useState(false);

  const [bargeInState, setBargeInState] = useState({
    phase: "idle",
    promptType: null,
    sessionId: null,
    questionId: null,
    token: 0,
    armed: false,
    interrupted: false,
  });

  const [interruptionUnavailable, setInterruptionUnavailable] =
    useState(false);
  const bargeInActive =
    bargeInState.interrupted &&
    ["interrupted", "listening"].includes(bargeInState.phase);

  const [voiceSupported, setVoiceSupported] = useState(
    () =>
      typeof window !== "undefined" &&
      Boolean(
        window.SpeechRecognition ||
        window.webkitSpeechRecognition ||
        canRecordAudio(),
      ),
  );

  const [textFallback, setTextFallback] = useState(false);

  const [transcribing, setTranscribing] = useState(false);

  /*
   * ============================================================
   * MONITORING STATE
   * ============================================================
   */

  const [cameraEnabled, setCameraEnabled] = useState(false);

  const [faceDetectionEnabled, setFaceDetectionEnabled] = useState(false);

  const [eyeGazeEnabled, setEyeGazeEnabled] = useState(false);

  const [faceStatus, setFaceStatus] = useState("Face detection OFF");

  const [eyeStatus, setEyeStatus] = useState("Eye/Gaze detection OFF");

  const [monitoringReady, setMonitoringReady] = useState(false);

  /*
   * Monitoring policy chosen by the INTERVIEWER.
   *
   * enabled = false -> no camera, no face, no eye. The
   *                    interview works normally.
   * enabled = true  -> camera starts automatically and the
   *                    candidate cannot switch it off.
   */
  const [policy, setPolicy] =
    useState({
      loaded: false,
      enabled: false,
      face: false,
      eye: false,
      phone: false,
      hand: false,
      objects: false,
      eyeML: false,
      screen: false,
      recording: false,
      recordingAudio: false,
    });

  const [phoneStatus, setPhoneStatus] = useState("Phone detection OFF");

  const [cameraBlocked, setCameraBlocked] = useState(false);

  const autoStartedRef = useRef(false);

  /*
   * Monitoring events are saved for the interviewer.
   * Each type is sent at most once every 15 seconds.
   */
  const eventThrottleRef = useRef({});

  const logMonitoringEventRef = useRef(null);

  logMonitoringEventRef.current =
    (type, detail) => {
      if (!sessionId) {
        return;
      }

      const now = Date.now();

      if (now - (eventThrottleRef.current[type] || 0) < 15000) {
        return;
      }

      eventThrottleRef.current[type] = now;

      api
        .post(
          `/hiring/sessions/${sessionId}/monitoring-event`,
          detail
            ? { type, detail: String(detail).slice(0, 200) }
            : { type }
        )
        .catch(() => {});

      if (
        type === "phone_detected" ||
        type === "multiple_faces" ||
        type === "looking_down" ||
        type === "repeated_looking_down" ||
        type === "hand_near_face" ||
        type === "repeated_hand_movement" ||
        type === "hands_below_frame" ||
        type === "arm_movement" ||
        type === "reading_repeat"
      ) {
        captureEvidenceRef.current?.(type);
      }
    };

  const evidenceRef = useRef({ count: 0, last: {} });
  const captureEvidenceRef = useRef(null);
  const lastSweepsRef = useRef(0);

  captureEvidenceRef.current = (type) => {
    const state = evidenceRef.current;
    const now = Date.now();
    const video = videoRef.current;
    if (
      !sessionId ||
      state.count >= 20 ||
      now - (state.last[type] || 0) < 30000 ||
      !video ||
      !video.videoWidth
    ) {
      return;
    }

    try {
      const width = 360;
      const height = Math.round((video.videoHeight / video.videoWidth) * width);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d").drawImage(video, 0, 0, width, height);
      const image = canvas.toDataURL("image/jpeg", 0.7);

      state.count += 1;
      state.last[type] = now;
      api
        .post(`/hiring/sessions/${sessionId}/evidence`, {
          type,
          image,
          question: gazeTrackerRef.current?.currentQuestion || null,
        })
        .catch((error) => {
          console.warn("Monitoring evidence upload failed:", error);
        });
    } catch (error) {
      console.warn("Monitoring evidence could not be captured:", error);
    }
  };

  /*
   * ============================================================
   * FLAG VIOLATION (replaces auto-termination)
   * ============================================================
   * Face / eye / phone / tab problems are saved to the report
   * for the interviewer and a short warning is shown to the
   * candidate. The interview itself keeps running.
   */
  const [violationNotice, setViolationNotice] = useState("");

  const violationThrottleRef = useRef({});

  const noticeThrottleRef = useRef({});

  const lastMonitorTickRef = useRef(0);

  const downBaselineRef = useRef({
    samples: [],
    startedAt: 0,
    value: null,
  });

  const violationTimerRef = useRef(null);

  const flagViolationRef = useRef(null);

  flagViolationRef.current = (reason, options = {}) => {
    if (!sessionId || completedRef.current || terminatedRef.current) {
      return;
    }

    const type = REASON_TO_EVENT[reason] || null;

    if (!type) {
      return;
    }

    const now = Date.now();

    // ---- report for the interviewer (throttled) ----
    // noticeOnly = warning for the candidate, already logged elsewhere
    if (
      !options.noticeOnly &&
      now - (violationThrottleRef.current[type] || 0) >= VIOLATION_REPEAT_MS
    ) {
      violationThrottleRef.current[type] = now;

      api
        .post(`/hiring/sessions/${sessionId}/monitoring-event`, {
          type,
          detail: String(reason).slice(0, 200),
        })
        .catch(() => {});
    }

    // ---- warning on screen (own, shorter throttle) ----
    if (
      now - (noticeThrottleRef.current[type] || 0) <
      VIOLATION_NOTICE_REPEAT_MS
    ) {
      return;
    }

    noticeThrottleRef.current[type] = now;

    setViolationNotice(
      VIOLATION_MESSAGES[type] || "Please follow the interview rules.",
    );

    if (violationTimerRef.current) {
      clearTimeout(violationTimerRef.current);
    }

    violationTimerRef.current = setTimeout(() => {
      setViolationNotice("");
    }, 8000);
  };

  /*
   * ============================================================
   * REFS
   * ============================================================
   */

  const wantListeningRef = useRef(false);

  const speechBaseRef = useRef("");

  const latestSpeechRef = useRef("");

  const answerValueRef = useRef("");

  const mountedRef = useRef(true);

  const processingRef = useRef(false);

  const processingAttemptRef = useRef(null);

  const completedRef = useRef(false);

  const terminatedRef = useRef(false);

  const currentQuestionRef = useRef(null);
  const currentSessionIdRef = useRef(sessionId);
  const mainQuestionsRef = useRef([]);
  const questionAudioPrefetcherRef = useRef(null);
  const prefetchNextMainQuestionAudioRef = useRef(null);

  useLayoutEffect(() => {
    currentSessionIdRef.current = sessionId;
    mainQuestionsRef.current = [];
    questionAudioPrefetcherRef.current?.clear();
  }, [sessionId]);

  /*
   * ============================================================
   * GAZE REPORT (interviewer only)
   * ============================================================
   * Measures eye movement per question while the candidate is
   * answering. Numbers go to the server; scores are calculated
   * there and are never shown to the candidate.
   */
  const gazeTrackerRef = useRef(null);

  if (gazeTrackerRef.current === null) {
    gazeTrackerRef.current = createGazeTracker();
  }

  const livenessRef = useRef(null);

  useEffect(() => {
    voiceStats.setTypingListener(() => {
      logMonitoringEventRef.current?.("typing_sounds");
    });
    return () => voiceStats.setTypingListener(null);
  }, []);

  if (livenessRef.current === null) {
    livenessRef.current = createLivenessTracker({
      isSpeaking: () => voiceStats.isSpeaking(),
      isRecording: () => voiceStats.isRecording(),
      level: () => voiceStats.level(),
    });
  }

  // hand movement monitoring: patterns -> monitoring events + photos
  const handTrackerRef =
    useRef(null);

  if (handTrackerRef.current === null) {
    handTrackerRef.current =
      createHandTracker({
        onEvent: (type) =>
          logMonitoringEventRef.current?.(type),
      });
  }

  // face box of the last frame (hand-near-face check)
  const faceBoxRef =
    useRef(null);

  const flushLivenessRef =
    useRef(null);

  const readingPatternRef =
    useRef(null);

  // ML eye movement (Random Forest): off -> calibrating -> live (or failed)
  const eyeMLRef =
    useRef({ phase: "off", extractor: null, queue: [], collect: null, calls: 0 });
  const [
    eyeCal,
    setEyeCal,
  ] = useState(null);

  flushLivenessRef.current =
    () => {
      const snap =
        livenessRef.current?.snapshot() || {
          observed_ms: 0,
        };

      // voice check (human voice or AI voice) goes in the same flag
      const voice =
        voiceStats.snapshot();

      if (
        !sessionId ||
        (snap.observed_ms <= 0 &&
          voice.speech_ms <= 0)
      ) {
        return;
      }

      const hands =
        handTrackerRef.current?.snapshot();

      const rpAll =
        readingPatternRef.current?.summary();
      const readingPattern =
        rpAll && rpAll.frames
          ? {
              ...rpAll,
              comparisons: rpAll.comparisons.slice(-40),
              occurrences: rpAll.occurrences.slice(-80),
              // why the server's Random Forest did not run (shown in the report)
              why: eyeMLRef.current.why || "",
            }
          : null;

      api
        .post(
          `/hiring/sessions/${sessionId}/liveness`,
          {
            ...snap,
            voice,
            ...(hands && hands.observed_ms > 0
              ? { hands }
              : {}),
            ...(readingPattern
              ? { reading_pattern: readingPattern }
              : {}),
          }
        )
        .catch(() => {});
    };

  const gazeAnsweringRef =
    useRef(false);

  // true while the phone detector can see a phone (read by the gaze report)
  const phoneVisibleRef = useRef(false);

  // live numbers box, only shown with  ?gazedebug=1  in the page address
  const gazeDebugRef = useRef(null);

  const gazeDebugOn =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("gazedebug") === "1";

  // answering = microphone on and the AI is not speaking
  gazeAnsweringRef.current = Boolean(isListening) && !isSpeaking;

  const flushGazeRef = useRef(null);

  flushGazeRef.current = (question) => {
    const tracker = gazeTrackerRef.current;

    if (!tracker || !sessionId) {
      return;
    }

    const items = question
      ? [tracker.snapshot(question)]
      : tracker.snapshotAll();

    items.filter(Boolean).forEach((item) => {
      api
        .post(`/hiring/sessions/${sessionId}/gaze-summary`, item)
        .catch(() => {});
    });
  };

  // new question -> save the previous one, start the next
  useEffect(() => {
    const tracker = gazeTrackerRef.current;

    const n = Number(questionNumber);

    if (!tracker || !currentQuestion || !n) {
      return;
    }

    const previous = tracker.currentQuestion;

    if (previous && previous !== n) {
      flushGazeRef.current?.(previous);
    }

    tracker.setQuestion(n);
  }, [currentQuestion?.question, questionNumber]);

  // safety net: save running totals every 20s and on leaving
  useEffect(() => {
    const timer = setInterval(() => {
      const tracker = gazeTrackerRef.current;

      if (tracker?.currentQuestion) {
        flushGazeRef.current?.(tracker.currentQuestion);
      }

      flushLivenessRef.current?.();
    }, 20000);

    return () => {
      clearInterval(timer);
      flushGazeRef.current?.();
      flushLivenessRef.current?.();
    };
  }, []);

  const recognitionRef = useRef(null);

  // records the whole spoken answer; the server transcribes it
  const recorderRef = useRef(null);

  if (!recorderRef.current) {
    recorderRef.current = createAnswerRecorder();
  }

  // true when the candidate typed / edited the answer by hand
  const userEditedRef = useRef(false);

  // late speech-recognition results from the PREVIOUS answer must never
  // leak into the next question; only accept speech while listening
  const acceptingSpeechRef = useRef(false);

  const streamRef = useRef(null);

  const videoRef = useRef(null);

  const speechGenerationRef = useRef(0);

  const questionPromptGenerationRef = useRef(0);

  const answerFinalizedAtRef = useRef(null);

  const activeAnswerRequestIdRef = useRef(null);

  const speculativeTimerRef = useRef(null);

  const speculativeRef = useRef(null);

  const smartSpeculativeStartRef = useRef(null);

  const resetAnswerSilenceTimerRef = useRef(null);

  const smartEndpointRef = useRef(null);

  const answerSpeechStartedAtRef = useRef(null);

  const speechEndAtRef = useRef(null);

  const finalResultSeenRef = useRef(false);

  const endpointModeRef = useRef("normal");

  const smartReasonRef = useRef("other");

  const lastFinalWordRef = useRef("");

  const recognitionRunningRef = useRef(false);

  const recognitionRestartGuardRef = useRef(null);

  const instantAckCacheRef = useRef(new Map());

  const instantAckCacheSessionRef = useRef(null);

  const instantAckIndexRef = useRef(0);

  const instantAckFinishedAtRef = useRef(null);

  const instantAckCoordinatorRef = useRef(null);

  const adaptiveFillerCoordinatorRef = useRef(null);

  if (questionAudioPrefetcherRef.current === null) {
    questionAudioPrefetcherRef.current = createQuestionAudioPrefetchCache(
      async (question) => {
        const requestSessionId = currentSessionIdRef.current;
        const requestId = activeAnswerRequestIdRef.current;
        const response = await api.post(
          `/interviews/${interviewId}/speech`,
          { text: question.question },
          {
            responseType: "blob",
            headers: requestId
              ? { "X-Answer-Request-ID": requestId }
              : {},
          },
        );
        if (
          requestSessionId !== currentSessionIdRef.current ||
          response.status === 204 ||
          !response.data?.size
        ) {
          return null;
        }
        return response.data;
      },
    );
  }

  const answerAttemptGenerationRef = useRef(0);

  const recognitionAttemptStartedAtRef = useRef(0);

  const answerSubmissionStartedAtRef = useRef(null);

  const lastSpeechActivityAtRef = useRef(null);

  const speechAudioRef = useRef(null);

  const speechAudioUrlRef = useRef(null);

  const speechCancelRef = useRef(null);

  const speechPathRef = useRef(null);

  const speechFadeCancelRef = useRef(null);

  const speechFadeInCancelRef = useRef(null);

  const speechFadeOutRef = useRef(null);

  const bargeInControllerRef = useRef(null);

  if (bargeInControllerRef.current === null) {
    bargeInControllerRef.current = createBargeInController(setBargeInState);
  }

  const interruptionContextRef = useRef(null);

  const interruptionGenerationRef = useRef(0);

  const interruptionReplayRef = useRef(null);

  const handleBargeInRef = useRef(null);

  const submitAnswerRef = useRef(null);

  const mainSilenceTimerRef = useRef(null);

  const finishAnswerPendingRef = useRef(false);

  const interviewInitializationRef = useRef(null);

  const initializedSessionRef = useRef(null);

  const answerListeningStartedRef = useRef(false);

  const finishAfterSilenceRef = useRef(null);

  const recognitionStopResolverRef = useRef(null);

  const speechActivityRef = useRef(null);

  // Voice follow-up confirmation helpers
  const phaseRef = useRef("");

  const followUpYesRef = useRef(null);

  const followUpNoRef = useRef(null);

  const startListeningRef = useRef(null);

  const confirmRetryRef = useRef(0);

  const speakThenRef = useRef(null);

  /*
   * ============================================================
   * MEDIAPIPE REFS
   * ============================================================
   */

  const faceLandmarkerRef = useRef(null);

  const monitoringFrameRef = useRef(null);

  const monitoringRunningRef = useRef(false);

  const noFaceSinceRef = useRef(null);

  const multipleFaceSinceRef = useRef(null);

  const eyesClosedLoggedRef = useRef(false);

  const eyesClosedSinceRef = useRef(null);

  const lookingAwaySinceRef = useRef(null);

  // Looking down (phone / notes below the camera)
  const lookDownSinceRef = useRef(null);

  const lookDownCountedRef = useRef(false);

  const downEpisodesRef = useRef([]);

  // Phone detection
  const objectDetectorRef = useRef(null);

  const phoneSinceRef = useRef(null);

  const phoneLastSeenRef = useRef(0);

  /*
   * ============================================================
   * TERMINATION REF
   * ============================================================
   */

  const terminateInterviewRef = useRef(null);

  useEffect(() => {
    smartEndpointRef.current = createSmartEndpointController({
      onSmartReady: ({ requestId }) => {
        if (
          SMART_ENDPOINT &&
          requestId === activeAnswerRequestIdRef.current &&
          wantListeningRef.current
        ) {
          smartSpeculativeStartRef.current?.(requestId);
        }
      },
      onEndpoint: ({ requestId }) => {
        if (
          !SMART_ENDPOINT ||
          requestId !== activeAnswerRequestIdRef.current ||
          !wantListeningRef.current ||
          phaseRef.current !== "question" ||
          processingRef.current ||
          completedRef.current ||
          terminatedRef.current
        ) {
          return;
        }
        finishAfterSilenceRef.current?.();
      },
    });
    return () => {
      smartEndpointRef.current?.reset();
      smartEndpointRef.current = null;
    };
  }, []);

  const cancelSpeech = useCallback(({ fadeOut = false } = {}) => {
    const activePath = speechPathRef.current;
    speechFadeInCancelRef.current?.();
    speechFadeInCancelRef.current = null;
    speechFadeCancelRef.current?.();
    speechFadeCancelRef.current = null;

    if (AUDIO_DEBUG) {
      console.info("[audio-debug] cancelSpeech executed", {
        audioFlowState: bargeInControllerRef.current?.getState().phase,
        speechGeneration: speechGenerationRef.current,
        googleAudioActive: Boolean(
          speechAudioRef.current && !speechAudioRef.current.paused,
        ),
        browserSpeechActive: Boolean(window.speechSynthesis?.speaking),
      });
    }
    speechGenerationRef.current += 1;

    if (
      fadeOut &&
      TTS_FADE_OUT_MS > 0 &&
      activePath === "mp3" &&
      speechAudioRef.current &&
      !speechAudioRef.current.paused
    ) {
      const audio = speechAudioRef.current;
      const finishFade = () => {
        speechFadeCancelRef.current = null;
        audio.onended = null;
        audio.onerror = null;
        audio.onplay = null;
        if (speechAudioRef.current === audio) {
          speechAudioRef.current = null;
        }
        if (speechAudioUrlRef.current) {
          URL.revokeObjectURL(speechAudioUrlRef.current);
          speechAudioUrlRef.current = null;
        }
        speechPathRef.current = null;
        const cancel = speechCancelRef.current;
        speechCancelRef.current = null;
        cancel?.();
        if (mountedRef.current) {
          setIsSpeaking(false);
        }
      };
      speechFadeCancelRef.current = fadeOutAudioElement(
        audio,
        TTS_FADE_OUT_MS,
        { onComplete: finishFade },
      );
      return;
    }

    if (fadeOut && TTS_FADE_OUT_MS > 0 && activePath === "pcm") {
      speechFadeOutRef.current?.(TTS_FADE_OUT_MS);
    }
    speechFadeCancelRef.current?.();
    speechFadeCancelRef.current = null;
    speechCancelRef.current?.();
    speechCancelRef.current = null;
    window.speechSynthesis?.cancel();

    if (speechAudioRef.current) {
      speechFadeInCancelRef.current?.();
      speechFadeInCancelRef.current = null;
      speechAudioRef.current.pause();
      speechAudioRef.current.onended = null;
      speechAudioRef.current.onerror = null;
      speechAudioRef.current.onplay = null;
      speechAudioRef.current = null;
    }

    if (speechAudioUrlRef.current) {
      URL.revokeObjectURL(speechAudioUrlRef.current);
      speechAudioUrlRef.current = null;
    }
    speechPathRef.current = null;

    if (mountedRef.current) {
      setIsSpeaking(false);
    }
  }, []);

  const handleBargeIn = useCallback(
    (detectedAt = performance.now(), promptToken) => {
      const controller = bargeInControllerRef.current;
      const prompt = controller.getState();
      const isFollowUpOffer = prompt.promptType === "follow-up-offer";
      if (AUDIO_DEBUG) {
        console.info("[audio-debug] interruption callback fired", {
          audioFlowState: prompt.phase,
          phase: phaseRef.current,
          monitorActive: prompt.armed,
          alreadyTriggered: prompt.interrupted,
          processing: processingRef.current,
          detectedAt,
        });
      }
      if (
        prompt.token !== promptToken ||
        !["question", "followup-confirmation"].includes(phaseRef.current) ||
        (phaseRef.current === "followup-confirmation" && !isFollowUpOffer) ||
        prompt.sessionId !== currentSessionIdRef.current ||
        prompt.questionId !== currentQuestionRef.current?.id ||
        processingRef.current ||
        completedRef.current ||
        terminatedRef.current
      ) {
        return;
      }

      const question = currentQuestionRef.current;
      if (!question?.id || !controller.acceptInterruption(promptToken)) {
        return;
      }

      if (phaseRef.current === "question" && (
        !interruptionContextRef.current ||
        interruptionContextRef.current.question.id !== question.id
      )) {
        interruptionContextRef.current = {
          generation: ++interruptionGenerationRef.current,
          question: { ...question },
          questionNumber: question.question_number,
          sessionId: currentSessionIdRef.current,
          detectedAt,
        };
      }

      activeAnswerRequestIdRef.current =
        activeAnswerRequestIdRef.current || createAnswerRequestId();
      if (AUDIO_DEBUG) {
        console.info("[audio-debug] barge-in accepted", {
          audioFlowState: controller.getState().phase,
        });
      }

      cancelSpeech({ fadeOut: true });
      if (AUDIO_DEBUG) {
        console.info("[audio-debug] TTS cancelled after VAD", {
          detectedAt,
          cancelledAt: performance.now(),
          cancellationLatencyMs: Number(
            (performance.now() - detectedAt).toFixed(1),
          ),
          originalQuestionId: question.id,
        });
      }
      controller.transition("listening", promptToken);

      if (isFollowUpOffer) {
        wantListeningRef.current = false;
        recorderRef.current?.cancel();
        setRecordingActive(false);
      } else {
        wantListeningRef.current = true;
        acceptingSpeechRef.current = true;
        speechBaseRef.current = "";
        latestSpeechRef.current = "";
        answerValueRef.current = "";
        setAnswer("");
        setCandidateSpeaking(true);
        setIsListening(true);
      }

      speechActivityRef.current?.();

      // The recorder is already running in monitor-only mode. startListening()
      // attaches live recognition to that same recorder; it must not create a
      // second microphone stream.
      Promise.resolve(startListeningRef.current?.()).catch((error) => {
        console.warn(
          "[audio-debug] could not start interruption listener:",
          error,
        );
        if (
          mountedRef.current &&
          (isFollowUpOffer || recorderRef.current?.isActive())
        ) {
          setIsListening(true);
          setError(isFollowUpOffer
            ? "Speech recognition could not start. Use the follow-up buttons."
            : "Live speech preview could not start. Your microphone recording is still active and will be transcribed automatically.");
        }
      });
    },
    [cancelSpeech],
  );

  useEffect(() => {
    handleBargeInRef.current = handleBargeIn;
  }, [handleBargeIn]);

  /*
   * ============================================================
   * STOP MEDIA
   * ============================================================
   */

  const stopMedia = useCallback(() => {
    questionPromptGenerationRef.current += 1;
    adaptiveFillerCoordinatorRef.current?.cancel();
    instantAckCoordinatorRef.current?.cancel();
    smartEndpointRef.current?.reset();
    recognitionRestartGuardRef.current?.cancel();
    recognitionRunningRef.current = false;
    if (speculativeTimerRef.current) {
      clearTimeout(speculativeTimerRef.current);
      speculativeTimerRef.current = null;
    }
    speculativeRef.current?.controller?.abort();
    speculativeRef.current = null;
    bargeInControllerRef.current?.invalidate();
    questionAudioPrefetcherRef.current?.clear();
    mainQuestionsRef.current = [];
    setInterruptionUnavailable(false);
    wantListeningRef.current = false;
    acceptingSpeechRef.current = false;
    if (mainSilenceTimerRef.current) {
      clearTimeout(mainSilenceTimerRef.current);
      mainSilenceTimerRef.current = null;
    }
    if (recognitionRestartTimerRef.current) {
      clearTimeout(recognitionRestartTimerRef.current);
      recognitionRestartTimerRef.current = null;
    }
    if (followUpRecognitionRetryTimerRef.current) {
      clearTimeout(followUpRecognitionRetryTimerRef.current);
      followUpRecognitionRetryTimerRef.current = null;
    }
    answerListeningStartedRef.current = false;
    processingAttemptRef.current = null;
    processingRef.current = false;
    setProcessing(false);
    setTranscribing(false);
    setIsListening(false);
    if (candidateSpeakingTimerRef.current) {
      clearTimeout(candidateSpeakingTimerRef.current);
      candidateSpeakingTimerRef.current = null;
    }

    /*
     * Stop speech recognition
     */
    if (recognitionRef.current) {
      try {
        wantListeningRef.current = false;
        recognitionRef.current.stop();
      } catch {}
    }

    /*
     * Stop answer audio recording
     */
    recorderRef.current?.cancel();
    setRecordingActive(false);

    /*
     * Stop camera
     */
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {}
      });

      streamRef.current = null;
    }

    /*
     * Clear video
     */
    if (videoRef.current) {
      try {
        videoRef.current.pause();
      } catch {}

      videoRef.current.srcObject = null;
    }

    /*
     * Stop TTS
     */
    cancelSpeech();

    /*
     * Stop monitoring loop
     */
    if (monitoringFrameRef.current) {
      cancelAnimationFrame(monitoringFrameRef.current);

      monitoringFrameRef.current = null;
    }

    monitoringRunningRef.current = false;

    /*
     * Reset timers
     */
    noFaceSinceRef.current = null;

    multipleFaceSinceRef.current = null;

    eyesClosedSinceRef.current = null;

    lookingAwaySinceRef.current = null;

    lookDownSinceRef.current = null;

    lookDownCountedRef.current = false;

    downEpisodesRef.current = [];

    phoneSinceRef.current = null;

    phoneLastSeenRef.current = 0;

    /*
     * Disable states
     */
    setCameraEnabled(false);

    setFaceDetectionEnabled(false);

    setEyeGazeEnabled(false);

    setFaceStatus("Face detection OFF");

    setEyeStatus("Eye/Gaze detection OFF");
  }, [cancelSpeech]);

  /*
   * ============================================================
   * TERMINATE INTERVIEW
   * ============================================================
   */

  const terminateInterview = useCallback(
    async (reason) => {
      if (completedRef.current || terminatedRef.current) {
        return;
      }

      terminatedRef.current = true;

      processingRef.current = false;

      stopMedia();

      if (mountedRef.current) {
        setProcessing(false);
        setPhase("terminated");
      }

      console.warn("INTERVIEW TERMINATED:", reason);

      try {
        await api.post("/interview-monitoring/terminate", {
          session_id: sessionId,
          reason,
        });

        console.log("Termination saved successfully.");
      } catch (err) {
        console.error("Termination API failed:", err);
      }
    },
    [sessionId, stopMedia],
  );

  terminateInterviewRef.current = terminateInterview;

  /*
   * ============================================================
   * TAB / PAGE LEAVE
   * ============================================================
   */

  useEffect(() => {
    if (!sessionId) {
      return;
    }

    const anyMonitoringEnabled =
      cameraEnabled || faceDetectionEnabled || eyeGazeEnabled;

    if (!anyMonitoringEnabled) {
      return;
    }

    const handleVisibilityChange = () => {
      if (!document.hidden) {
        return;
      }

      if (completedRef.current || terminatedRef.current) {
        return;
      }
      // v119: the coding round has its own rules (counted, screen photo, auto-submit)
      if (phaseRef.current === "coding") {
        return;
      }

      flagViolationRef.current?.("candidate_left_interview_page");
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [sessionId, cameraEnabled, faceDetectionEnabled, eyeGazeEnabled]);

  /*
   * ============================================================
   * TIMER
   * ============================================================
   */

  useEffect(() => {
    if (phase !== "question") {
      return;
    }

    const timer = setInterval(() => {
      setElapsedSeconds((previous) => previous + 1);
    }, 1000);

    return () => {
      clearInterval(timer);
    };
  }, [phase]);

  /*
   * ============================================================
   * MOUNT / UNMOUNT
   * ============================================================
   */

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;

      stopMedia();
      try {
        warmupRecognitionRef.current?.abort();
      } catch (error) {
        console.warn("Warm-up speech recognition cleanup failed:", error);
      }
      warmupRecognitionRef.current = null;
      warmupListeningRef.current = false;
      warmupRecorderRef.current?.cancel();
      if (warmupSpeakingTimerRef.current) {
        clearTimeout(warmupSpeakingTimerRef.current);
        warmupSpeakingTimerRef.current = null;
      }

      if (faceLandmarkerRef.current) {
        try {
          faceLandmarkerRef.current.close();
        } catch {}

        faceLandmarkerRef.current = null;
      }
    };
  }, [stopMedia]);

  /*
   * ============================================================
   * TEXT TO SPEECH
   * ============================================================
   */

  const speakText = useCallback(
    async (
      text,
      requestId = activeAnswerRequestIdRef.current,
      prefetchedAudioBlob = null,
      playbackOptions = {},
    ) => {
      if (!text) {
        return;
      }

      const isAcknowledgement = Boolean(playbackOptions.isAcknowledgement);
      const generationBeforeWait = speechGenerationRef.current;
      const promptGenerationBeforeWait = questionPromptGenerationRef.current;
      if (!isAcknowledgement && ADAPTIVE_FILLER) {
        await adaptiveFillerCoordinatorRef.current?.finish();
      } else if (!isAcknowledgement && INSTANT_ACK) {
        await instantAckCoordinatorRef.current?.wait();
      }
      if (
        generationBeforeWait !== speechGenerationRef.current ||
        promptGenerationBeforeWait !== questionPromptGenerationRef.current ||
        !mountedRef.current
      ) {
        return;
      }

      const finalizationMarker = isAcknowledgement
        ? null
        : answerFinalizedAtRef.current;
      let ttsResponseReceivedAt = null;
      const logPlaybackLatency = (source) => {
        if (!AUDIO_DEBUG) {
          return;
        }
        const playbackStartedAt = performance.now();
        console.info("[latency] interviewer audio playback started", {
          requestId: requestId || null,
          source,
          ttsResponseToPlaybackMs:
            ttsResponseReceivedAt === null
              ? null
              : Math.round(playbackStartedAt - ttsResponseReceivedAt),
          answerSubmissionToPlaybackMs:
            answerSubmissionStartedAtRef.current === null
              ? null
              : Math.round(
                  playbackStartedAt - answerSubmissionStartedAtRef.current,
                ),
        });
      };
      const logPlaybackStart = () => {
        if (
          !AUDIO_DEBUG ||
          !finalizationMarker ||
          answerFinalizedAtRef.current !== finalizationMarker
        ) {
          return;
        }
        console.info("[audio-debug] answer-finalization-to-playback", {
          elapsedMs: Math.round(performance.now() - finalizationMarker),
        });
        answerFinalizedAtRef.current = null;
      };

      cancelSpeech();
      const generation = speechGenerationRef.current;
      const pendingCancellation = () => undefined;
      speechCancelRef.current = pendingCancellation;

      const isCurrent = () =>
        mountedRef.current && generation === speechGenerationRef.current;

      const browserFallback = () =>
        new Promise((resolve, reject) => {
          if (!isCurrent()) {
            resolve();
            return;
          }
          if (!window.speechSynthesis) {
            reject(new Error("Speech synthesis is unavailable."));
            return;
          }

          speechPathRef.current = "browser";
          let settled = false;
          let utterance;
          let watchdog = null;
          const finish = (error) => {
            if (settled) {
              return;
            }

            settled = true;
            if (watchdog) {
              clearTimeout(watchdog);
              watchdog = null;
            }
            if (utterance) {
              utterance.onstart = null;
              utterance.onend = null;
              utterance.onerror = null;
            }
            if (speechCancelRef.current === finish) {
              speechCancelRef.current = null;
            }
            if (isCurrent()) {
              setIsSpeaking(false);
            }
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          };

          speechCancelRef.current = finish;

          // Chrome sometimes never fires onend / onerror (no voices
          // installed, tab in background ...). Never wait forever:
          // after roughly the time the text needs, carry on.
          watchdog = setTimeout(
            () => finish(),
            Math.max(4000, String(text).length * 90 + 2000),
          );
          const done = (error) => {
            clearTimeout(watchdog);
            finish(error);
          };

          try {
            utterance = buildUtterance(text, DEFAULT_VOICE_ID);
            utterance.onstart = () => {
              logPlaybackStart();
              logPlaybackLatency("browser-speech-synthesis");
              if (isCurrent()) {
                setIsSpeaking(true);
              }
            };
            utterance.onend = () => done();
            utterance.onerror = (event) =>
              // "interrupted" / "canceled" happen when a new prompt
              // replaces the old one - that is not a failure.
              event?.error === "interrupted" || event?.error === "canceled"
                ? done()
                : done(
                    new Error(
                      `Browser speech playback failed (${event?.error || "unknown"}).`,
                    ),
                  );
            window.speechSynthesis.speak(utterance);
          } catch (error) {
            console.warn("Browser speech fallback failed.", error);
            done(error);
          }
        });

      // Google TTS already answered "not configured" (503) once in this
      // session -> go straight to the browser voice, no extra wait.
      if (googleTtsDownRef.current && !prefetchedAudioBlob) {
        try {
          await browserFallback();
        } catch (error) {
          console.warn(
            "Browser speech failed; continuing without voice.",
            error,
          );
        } finally {
          if (
            generation === speechGenerationRef.current &&
            mountedRef.current
          ) {
            setIsSpeaking(false);
          }
        }
        return;
      }

      try {
        if (!prefetchedAudioBlob) {
        const streamRequestStartedAt = performance.now();
        const streamController = new AbortController();
        let streamedPlaybackStarted = false;
        const cancelStream = () => streamController.abort();
        speechCancelRef.current = cancelStream;
        speechPathRef.current = "pcm";
        try {
          const streamResponse = await postStreaming(
            `/interviews/${interviewId}/speech/stream`,
            { text },
            {
              signal: streamController.signal,
              headers: requestId
                ? { "X-Answer-Request-ID": requestId }
                : {},
            },
          );
          if (!isCurrent()) {
            return;
          }

          if (streamResponse.status === 204) {
            googleTtsDownRef.current = true;
            speechCancelRef.current = pendingCancellation;
            try {
              await browserFallback();
            } catch (fallbackError) {
              console.warn(
                "Browser speech failed; continuing without voice.",
                fallbackError,
              );
            }
            return;
          }

          if (!streamResponse.ok) {
            const streamError = new Error(
              "Google streaming TTS request failed.",
            );
            streamError.response = { status: streamResponse.status };
            throw streamError;
          }

          ttsResponseReceivedAt = performance.now();
          if (AUDIO_DEBUG) {
            console.info("[latency] interviewer TTS stream opened", {
              requestId: requestId || null,
              elapsedMs: Math.round(
                ttsResponseReceivedAt - streamRequestStartedAt,
              ),
            });
          }

          await playPcmStream(streamResponse, {
            signal: streamController.signal,
            isCurrent,
            fadeOutRef: speechFadeOutRef,
            fadeInMs: TTS_FADE_IN ? TTS_FADE_IN_MS : 0,
            onPlaybackStart: () => {
              streamedPlaybackStarted = true;
              logPlaybackStart();
              logPlaybackLatency("google-cloud-tts-stream");
              if (isCurrent()) {
                setIsSpeaking(true);
              }
            },
          });
          if (speechCancelRef.current === cancelStream) {
            speechCancelRef.current = pendingCancellation;
          }
          return;
        } catch (streamError) {
          if (!isCurrent() || streamError?.name === "AbortError") {
            return;
          }

          if (streamedPlaybackStarted) {
            speechCancelRef.current = pendingCancellation;
            console.warn(
              "Google TTS stream stopped after playback began; using browser speech.",
              streamError,
            );
            try {
              await browserFallback();
            } catch (fallbackError) {
              console.warn(
                "Browser speech failed; continuing without voice.",
                fallbackError,
              );
            }
            return;
          }
          if (streamError?.response?.status === 503) {
            googleTtsDownRef.current = true;
            speechCancelRef.current = pendingCancellation;
            try {
              await browserFallback();
            } catch (fallbackError) {
              console.warn(
                "Browser speech failed; continuing without voice.",
                fallbackError,
              );
            }
            return;
          }
          if (AUDIO_DEBUG) {
            console.info("[latency] streaming TTS unavailable before playback", {
              requestId: requestId || null,
              elapsedMs: Math.round(
                performance.now() - streamRequestStartedAt,
              ),
              status: streamError?.response?.status || null,
            });
          }
        }
        }

        speechCancelRef.current = pendingCancellation;
        const ttsRequestStartedAt = performance.now();
        const response = prefetchedAudioBlob
          ? { status: 200, data: prefetchedAudioBlob }
          : await api.post(
              `/interviews/${interviewId}/speech`,
              { text },
              {
                responseType: "blob",
                headers: requestId
                  ? { "X-Answer-Request-ID": requestId }
                  : {},
              },
            );
        ttsResponseReceivedAt = performance.now();
        if (AUDIO_DEBUG) {
          console.info("[latency] interviewer TTS response received", {
            requestId: requestId || null,
            elapsedMs: Math.round(ttsResponseReceivedAt - ttsRequestStartedAt),
            audioBytes: response.data?.size || 0,
          });
        }

        if (!isCurrent()) {
          return;
        }

        // 204 = Google voice is not configured on the server.
        // Use the browser voice for the rest of this session.
        if (response.status === 204 || !response.data?.size) {
          googleTtsDownRef.current = true;
          try {
            await browserFallback();
          } catch (fallbackError) {
            console.warn(
              "Browser speech failed; continuing without voice.",
              fallbackError,
            );
          }
          return;
        }

        const audioUrl = URL.createObjectURL(response.data);
        speechAudioUrlRef.current = audioUrl;

        const audio = new Audio(audioUrl);
        speechAudioRef.current = audio;
        speechPathRef.current = "mp3";
        let cancelFadeIn = () => {};

        const releaseAudio = () => {
          cancelFadeIn();
          if (speechFadeInCancelRef.current === cancelFadeIn) {
            speechFadeInCancelRef.current = null;
          }
          audio.onplay = null;
          audio.onended = null;
          audio.onerror = null;
          if (speechAudioRef.current === audio) {
            speechAudioRef.current = null;
          }
          if (speechAudioUrlRef.current === audioUrl) {
            URL.revokeObjectURL(audioUrl);
            speechAudioUrlRef.current = null;
          }
        };

        await new Promise((resolve, reject) => {
          let settled = false;

          const finish = () => {
            if (settled) {
              return;
            }
            settled = true;
            audio.onended = null;
            audio.onerror = null;
            if (speechCancelRef.current === finish) {
              speechCancelRef.current = null;
            }
            resolve();
          };

          const fail = (error) => {
            if (settled) {
              return;
            }
            settled = true;
            audio.onended = null;
            audio.onerror = null;
            if (speechCancelRef.current === finish) {
              speechCancelRef.current = null;
            }
            releaseAudio();
            reject(error);
          };

          speechCancelRef.current = finish;
          if (TTS_FADE_IN) {
            cancelFadeIn = fadeInAudioElement(audio, TTS_FADE_IN_MS);
            speechFadeInCancelRef.current = cancelFadeIn;
          }
          audio.onplay = () => {
            logPlaybackStart();
            logPlaybackLatency("google-cloud-tts");
            if (isCurrent()) {
              setIsSpeaking(true);
            }
          };
          audio.onended = finish;
          audio.onerror = () =>
            fail(new Error("Google TTS audio playback failed."));
          audio.play().catch(fail);
        });
      } catch (error) {
        const status = error?.response?.status;
        if (status === 503 || status === 501 || status === 404) {
          googleTtsDownRef.current = true;
        }
        if (isCurrent()) {
          console.warn("Google TTS failed; using browser speech.", error);
          try {
            await browserFallback();
          } catch (fallbackError) {
            // The question text is already on screen. A missing voice
            // must not stop listening / auto-transcription / next step.
            console.warn(
              "Browser speech failed; continuing without voice.",
              fallbackError,
            );
          }
        }
      } finally {
        if (
          finalizationMarker &&
          answerFinalizedAtRef.current === finalizationMarker
        ) {
          if (AUDIO_DEBUG) {
            console.info(
              "[audio-debug] answer playback start was not observed",
            );
          }
          answerFinalizedAtRef.current = null;
        }
        if (generation === speechGenerationRef.current) {
          setIsSpeaking(false);

          if (speechCancelRef.current === pendingCancellation) {
            speechCancelRef.current = null;
          }

          if (speechAudioRef.current) {
            speechFadeInCancelRef.current?.();
            speechFadeInCancelRef.current = null;
            speechAudioRef.current.pause();
            speechAudioRef.current.onended = null;
            speechAudioRef.current.onerror = null;
            speechAudioRef.current.onplay = null;
            speechAudioRef.current = null;
          }

          if (speechAudioUrlRef.current) {
            URL.revokeObjectURL(speechAudioUrlRef.current);
            speechAudioUrlRef.current = null;
          }
          speechPathRef.current = null;
        }
      }
    },
    [cancelSpeech, interviewId],
  );

  useEffect(() => {
    if (!interviewId || (!ADAPTIVE_FILLER && !INSTANT_ACK)) {
      return undefined;
    }

    instantAckCacheSessionRef.current = interviewId;
    instantAckCacheRef.current = new Map();
    const phrases = ADAPTIVE_FILLER
      ? [
          ...FILLER_STAGE1_PHRASES,
          ...FILLER_STAGE2_PHRASES,
          ...FILLER_STAGE3_PHRASES,
        ]
      : INSTANT_ACK_PHRASES;
    phrases.forEach((phrase) => {
      void api
        .post(
          `/interviews/${interviewId}/speech`,
          { text: phrase },
          { timeout: 6000, responseType: "blob" },
        )
        .then((response) => {
          if (
            instantAckCacheSessionRef.current === interviewId &&
            response.status !== 204 &&
            response.data?.size
          ) {
            instantAckCacheRef.current.set(phrase, {
              phrase,
              blob: response.data,
            });
          }
        })
        .catch((error) => {
          console.warn("Acknowledgement audio prefetch failed.", error);
        });
    });

    return () => {
      if (instantAckCacheSessionRef.current === interviewId) {
        instantAckCacheSessionRef.current = null;
        instantAckCacheRef.current.clear();
      }
    };
  }, [interviewId]);

  useEffect(() => {
    instantAckCoordinatorRef.current = createInstantAckCoordinator({
      playAck: async (item, requestId) => {
        await speakText(item.phrase, requestId, item.blob, {
          isAcknowledgement: true,
        });
        return true;
      },
      onFinished: () => {
        instantAckFinishedAtRef.current = performance.now();
      },
      cancelPlayback: () => cancelSpeech(),
    });
    return () => {
      instantAckCoordinatorRef.current?.cancel();
      instantAckCoordinatorRef.current = null;
    };
  }, [cancelSpeech, speakText]);

  useEffect(() => {
    adaptiveFillerCoordinatorRef.current = createAdaptiveFillerCoordinator({
      playFiller: async (item, requestId, stage) => {
        await speakText(item.phrase, requestId, item.blob, {
          isAcknowledgement: true,
          isFiller: true,
          fillerStage: stage,
        });
        instantAckFinishedAtRef.current = performance.now();
      },
      onCancel: () => cancelSpeech(),
    });
    return () => {
      adaptiveFillerCoordinatorRef.current?.cancel();
      adaptiveFillerCoordinatorRef.current = null;
    };
  }, [cancelSpeech, speakText]);

  const startInstantAcknowledgement = useCallback(
    (requestId) => {
      if (!INSTANT_ACK && !ADAPTIVE_FILLER) {
        return null;
      }
      const question = currentQuestionRef.current;
      const acknowledgementSessionId = currentSessionIdRef.current;
      const questionLimit =
        Number(question?.total_questions) || Number(totalQuestions) || 0;
      const isFinalAnswer =
        Number(question?.question_number) > 0 &&
        questionLimit > 0 &&
        Number(question.question_number) >= questionLimit;
      const isCurrent = () =>
        mountedRef.current &&
        currentSessionIdRef.current === acknowledgementSessionId &&
        currentQuestionRef.current?.id === question?.id &&
        activeAnswerRequestIdRef.current === requestId &&
        phaseRef.current === "question" &&
        !completedRef.current &&
        !terminatedRef.current;

      if (ADAPTIVE_FILLER) {
        const getCachedPhrases = (items) =>
          items
            .map((phrase) => instantAckCacheRef.current.get(phrase))
            .filter(Boolean);
        return adaptiveFillerCoordinatorRef.current?.start({
          requestId,
          enabled: ADAPTIVE_FILLER,
          phase: phaseRef.current,
          finalAnswer: isFinalAnswer,
          cachedStages: {
            1: getCachedPhrases(FILLER_STAGE1_PHRASES),
            2: getCachedPhrases(FILLER_STAGE2_PHRASES),
            3: getCachedPhrases(FILLER_STAGE3_PHRASES),
          },
          startedAt: answerSubmissionStartedAtRef.current ?? performance.now(),
          isCurrent,
        });
      }

      const cachedPhrases = INSTANT_ACK_PHRASES
        .map((phrase) => instantAckCacheRef.current.get(phrase))
        .filter(Boolean);
      if (!cachedPhrases.length) {
        return null;
      }
      const cached =
        cachedPhrases[instantAckIndexRef.current % cachedPhrases.length];
      instantAckIndexRef.current += 1;
      return instantAckCoordinatorRef.current?.start({
        requestId,
        enabled: INSTANT_ACK,
        cached,
        phase: phaseRef.current,
        finalAnswer: isFinalAnswer,
        isCurrent,
      });
    },
    [totalQuestions],
  );

  const armPrompt = useCallback(async (promptType) => {
    setInterruptionUnavailable(false);
    let token = 0;
    const result = await bargeInControllerRef.current.armPrompt({
      sessionId: currentSessionIdRef.current,
      questionId: currentQuestionRef.current?.id,
      promptType,
      startRecorder: async () => {
        if (!canRecordAudio()) {
          return false;
        }
        const started = await recorderRef.current.start({
          monitorOnly: true,
          vad: ANSWER_VAD_DEFAULTS,
          debugAudio: AUDIO_DEBUG,
          getAudioFlowState: () =>
            bargeInControllerRef.current.getState().phase,
          getQuestionId: () => currentQuestionRef.current?.id || null,
          onVoiceActivity: () => speechActivityRef.current?.(),
          onSpeechEnd: () => {
            if (phaseRef.current === "question" && wantListeningRef.current) {
              speechEndAtRef.current = performance.now();
              if (SMART_ENDPOINT) {
                smartEndpointRef.current?.onVadSilence(speechEndAtRef.current);
                resetAnswerSilenceTimerRef.current?.();
              }
            }
          },
          onSpeechStart: () => {
            // the question is read completely unless voice
            // interruption is switched on (see interviewTiming.js)
            if (!ALLOW_VOICE_INTERRUPTION) {
              return;
            }
            handleBargeInRef.current?.(performance.now(), token);
          },
          onStateChange: (active) => {
            if (mountedRef.current) {
              setRecordingActive(active);
            }
          },
          onRecordingInterruption: () => {
            if (mountedRef.current) {
              setRecordingActive(false);
              setError(
                "Microphone recording was interrupted. Processing will continue with the captured speech.",
              );
            }
          },
        });
        if (
          started &&
          Number.isFinite(instantAckFinishedAtRef.current) &&
          performance.now() - instantAckFinishedAtRef.current <=
            LISTEN_TAIL_GUARD_MS
        ) {
          recorderRef.current.beginListenTailGuard?.(LISTEN_TAIL_GUARD_MS);
          instantAckFinishedAtRef.current = null;
        }
        return started;
      },
      isVadAvailable: () => recorderRef.current.isVoiceActivityAvailable(),
      cancelRecorder: () => recorderRef.current.cancel(),
    });
    token = result.token;

    if (result.stale || !bargeInControllerRef.current.isCurrent(token)) {
      return result;
    }

    setRecordingActive(recorderRef.current.isActive());
    if (!result.armed) {
      setInterruptionUnavailable(true);
      console.error(
        "Barge-in unavailable after recorder/VAD startup retry.",
        result.error || new Error("Recorder or VAD unavailable"),
      );
    }
    bargeInControllerRef.current.transition("speaking", token, {
      armed: result.armed,
    });
    return result;
  }, []);

  const speakQuestion = useCallback(
    (text) => {
      const speechRequestId = activeAnswerRequestIdRef.current;
      activeAnswerRequestIdRef.current = createAnswerRequestId();
      answerAttemptGenerationRef.current += 1;
      const promptGeneration = ++questionPromptGenerationRef.current;
      const promptQuestionId = currentQuestionRef.current?.id;
      const promptSessionId = currentSessionIdRef.current;
      const isCurrentPrompt = () =>
        mountedRef.current &&
        promptGeneration === questionPromptGenerationRef.current &&
        currentSessionIdRef.current === promptSessionId &&
        currentQuestionRef.current?.id === promptQuestionId;

      const speakWithBargeInMonitoring = async () => {
        await adaptiveFillerCoordinatorRef.current?.finish();
        await instantAckCoordinatorRef.current?.wait();
        if (!isCurrentPrompt() || completedRef.current || terminatedRef.current) {
          return;
        }

        const promptType = interruptionReplayRef.current
          ? "replay"
          : currentQuestionRef.current?.is_follow_up
            ? "follow-up-question"
            : "main-question";
        let prefetchedAudioBlob = null;
        if (!currentQuestionRef.current?.is_follow_up && promptQuestionId) {
          try {
            prefetchedAudioBlob =
              await questionAudioPrefetcherRef.current.getAudio(
                { id: promptQuestionId, question: text },
                () =>
                  isCurrentPrompt() &&
                  currentQuestionRef.current?.id === promptQuestionId,
              );
          } catch (error) {
            console.warn("Cached question audio could not be used.", error);
          }
        }

        if (
          !isCurrentPrompt() ||
          completedRef.current ||
          terminatedRef.current
        ) {
          return;
        }

        if (
          AUDIO_DEBUG &&
          !currentQuestionRef.current?.is_follow_up &&
          promptQuestionId
        ) {
          console.info(
            prefetchedAudioBlob
              ? "[latency] main-question TTS cache hit"
              : "[latency] main-question TTS cache miss",
            {
              questionId: promptQuestionId,
            },
          );
        }

        const armedPrompt = await armPrompt(promptType);
        if (
          !isCurrentPrompt() ||
          completedRef.current ||
          terminatedRef.current ||
          armedPrompt.stale ||
          bargeInControllerRef.current.getState().interrupted
        ) {
          return;
        }

        if (AUDIO_DEBUG) {
          console.info("[audio-debug] microphone monitor initialized", {
            recorderStarted: recorderRef.current.isActive(),
            vadAvailable: recorderRef.current.isVoiceActivityAvailable(),
            audioFlowState: bargeInControllerRef.current.getState().phase,
            mimeType: recorderRef.current.getMimeType?.() || "unknown",
          });
        }

        if (FAST_LISTEN_START && recorderRef.current?.isActive()) {
          await recorderRef.current.resetForAnswer();
          if (!isCurrentPrompt() || bargeInControllerRef.current.getState().interrupted) {
            return;
          }
        }

        try {
          await speakText(text, speechRequestId, prefetchedAudioBlob);
        } catch (error) {
          console.error("Question speech failed:", error);
          if (mountedRef.current) {
            setError(
              "Question playback failed. You can retry listening or type your answer.",
            );
          }
        }

        if (
          !isCurrentPrompt() ||
          completedRef.current ||
          terminatedRef.current ||
          bargeInControllerRef.current.getState().interrupted
        ) {
          return;
        }

        const replayGeneration = interruptionReplayRef.current;
        if (
          replayGeneration &&
          interruptionContextRef.current?.generation === replayGeneration &&
          interruptionContextRef.current.question.question === text
        ) {
          const replayedQuestionNumber =
            interruptionContextRef.current.questionNumber;
          interruptionContextRef.current = null;
          interruptionReplayRef.current = null;
          if (AUDIO_DEBUG) {
            console.info("[audio-debug] original question replay completed", {
              questionId: currentQuestionRef.current?.id,
              questionNumber: replayedQuestionNumber,
            });
          }
        }

        if (recorderRef.current?.isActive()) {
          await recorderRef.current.resetForAnswer();
        }
        if (FAST_LISTEN_START) {
          recorderRef.current?.beginListenTailGuard?.(LISTEN_TAIL_GUARD_MS);
        }

        if (
          !isCurrentPrompt() ||
          phaseRef.current !== "question" ||
          processingRef.current ||
          completedRef.current ||
          terminatedRef.current ||
          bargeInControllerRef.current.getState().interrupted
        ) {
          return;
        }

        bargeInControllerRef.current.disarmPrompt(
          armedPrompt.token,
          "listening",
        );
        setInterruptionUnavailable(false);
        startListeningRef.current?.();
      };

      void speakWithBargeInMonitoring();
    },
    [armPrompt, speakText],
  );

  const speakInterruptionRecovery = useCallback(
    async (responseText, context, repeatQuestionOnly = false) => {
      if (
        !context ||
        !mountedRef.current ||
        currentQuestionRef.current?.id !== context.question.id
      ) {
        return;
      }

      questionPromptGenerationRef.current += 1;
      activeAnswerRequestIdRef.current = createAnswerRequestId();
      answerAttemptGenerationRef.current += 1;
      processingRef.current = false;
      finishAnswerPendingRef.current = false;
      wantListeningRef.current = false;
      acceptingSpeechRef.current = false;
      setProcessing(false);
      setTranscribing(false);
      setIsListening(false);
      setCandidateSpeaking(false);
      setInterruptionUnavailable(false);
      setError("");
      setAnswer("");
      answerValueRef.current = "";
      latestSpeechRef.current = "";
      speechBaseRef.current = "";
      userEditedRef.current = false;

      interruptionReplayRef.current = null;

      if (mainSilenceTimerRef.current) {
        clearTimeout(mainSilenceTimerRef.current);
        mainSilenceTimerRef.current = null;
      }

      if (repeatQuestionOnly) {
        interruptionReplayRef.current = context.generation;
        speakQuestion(context.question.question);
        return;
      }

      const armedPrompt = await armPrompt("recovery");

      if (
        !mountedRef.current ||
        currentQuestionRef.current?.id !== context.question.id ||
        armedPrompt.stale ||
        bargeInControllerRef.current.getState().interrupted
      ) {
        return;
      }

      if (AUDIO_DEBUG) {
        console.info("[audio-debug] interruption recovery speech started", {
          intentResponse: !repeatQuestionOnly,
          questionId: context.question.id,
          questionNumber: context.questionNumber,
          generation: context.generation,
        });
      }
      // A failed TTS request must not strand the interview here.
      // speakText normally falls back to browser speech, but keep recovery
      // moving even if an unexpected playback error escapes that function.
      try {
        await speakText(
          String(responseText || "").trim() ||
            "I understand. Let me repeat the question.",
        );
      } catch (speechError) {
        console.error(
          "[audio-debug] interruption response playback failed; replaying question",
          speechError,
        );
      }

      if (
        !mountedRef.current ||
        interruptionContextRef.current?.generation !== context.generation ||
        currentQuestionRef.current?.id !== context.question.id ||
        bargeInControllerRef.current.getState().interrupted
      ) {
        return;
      }

      if (AUDIO_DEBUG) {
        console.info("[audio-debug] interruption response playback completed", {
          questionId: context.question.id,
          generation: context.generation,
        });
      }
      bargeInControllerRef.current.disarmPrompt(
        armedPrompt.token,
        "recovery",
      );
      interruptionReplayRef.current = context.generation;
      if (AUDIO_DEBUG) {
        console.info("[audio-debug] replaying original question", {
          questionId: context.question.id,
          questionNumber: context.questionNumber,
        });
      }
      speakQuestion(context.question.question);
    },
    [armPrompt, speakQuestion, speakText],
  );

  const confirmReady = useCallback(() => {
    setSessionFlag(sessionId, "ready");
    setReady(true);
    setPhase("intro");
  }, [sessionId]);

  const finishWarmup = useCallback(
    async (reply) => {
      const cleanReply = String(reply || "")
        .trim()
        .slice(0, 400);

      if (
        !cleanReply ||
        warmupHandledRef.current ||
        warmupRequestInFlightRef.current
      ) {
        return;
      }

      const step = warmupStepRef.current;
      warmupRequestInFlightRef.current = true;
      warmupListeningRef.current = false;
      try {
        warmupRecognitionRef.current?.abort();
      } catch (error) {
        console.warn("Warm-up speech recognition cleanup failed:", error);
      }
      warmupRecognitionRef.current = null;
      warmupRecorderRef.current?.cancel();
      setWarmupListening(false);
      setWarmupRecording(false);
      setWarmupSubmitting(true);
      setWarmupVoiceError("");
      setWarmupDraft(cleanReply);
      let replyPlayed = false;

      try {
        const warmupResponse = await api.post(
          `/interviews/${interviewId}/warmup-response`,
          {
            session_id: sessionId,
            answer: cleanReply,
          },
        );
        const acknowledgment = String(warmupResponse?.data?.text || "").trim();

        if (!acknowledgment) {
          throw new Error("The warm-up response was empty.");
        }

        const finalStep = step === WARMUP_PROMPTS.length - 1;
        const readyAnswer = finalStep ? parseReady(cleanReply) : null;
        if (finalStep) {
          warmupReadyAttemptsRef.current += 1;
        }
        // An unclear answer (neither ready nor "not ready") twice in a
        // row starts the interview instead of looping forever.
        const readyConfirmed =
          finalStep &&
          (readyAnswer === "yes" ||
            (readyAnswer === null && warmupReadyAttemptsRef.current >= 2));
        const spoken = finalStep
          ? readyConfirmed
            ? `${acknowledgment} Wonderful! Let's get started. I'll ask you questions based on the role you're applying for, one at a time.`
            : `${acknowledgment} Take your time. Are you ready to begin?`
          : `${acknowledgment} ${WARMUP_PROMPTS[step + 1]}`;

        setWarmupResponse(spoken);
        await speakText(spoken);
        replyPlayed = true;

        if (readyConfirmed) {
          warmupHandledRef.current = true;
          setSessionFlag(sessionId, "warmup_complete");
          confirmReady();
        } else if (!finalStep) {
          warmupStepRef.current = step + 1;
          setWarmupStep(step + 1);
          setWarmupDraft("");
        } else {
          setWarmupDraft("");
        }
      } catch (error) {
        console.error("Warm-up response playback failed:", error);
        if (mountedRef.current) {
          setWarmupVoiceError(
            error?.response?.data?.detail ||
              error?.message ||
              "The response could not be prepared or spoken. Retry or type your reply.",
          );
        }
      } finally {
        warmupRequestInFlightRef.current = false;
        if (mountedRef.current) {
          setWarmupSubmitting(false);
        }

        if (mountedRef.current && !warmupHandledRef.current && replyPlayed) {
          setTimeout(() => startWarmupListeningRef.current?.(), 0);
        }
      }
    },
    [confirmReady, interviewId, sessionId, speakText],
  );

  const continueWithoutWarmup = useCallback(() => {
    try {
      warmupRecognitionRef.current?.abort();
    } catch (error) {
      console.warn("Warm-up speech recognition cleanup failed:", error);
    }
    warmupRecognitionRef.current = null;
    warmupListeningRef.current = false;
    setWarmupCandidateSpeaking(false);
    setWarmupListening(false);
    warmupRecorderRef.current?.cancel();
    setWarmupRecording(false);
    warmupHandledRef.current = true;
    setSessionFlag(sessionId, "warmup_complete");
    confirmReady();
    setWarmupVoiceError("");
  }, [confirmReady, sessionId]);

  const startWarmupListening = useCallback(async () => {
    if (
      warmupHandledRef.current ||
      warmupListeningRef.current ||
      warmupRequestInFlightRef.current
    ) {
      return;
    }

    warmupListeningRef.current = true;
    setWarmupCandidateSpeaking(false);
    const SpeechRecognitionApi =
      window.SpeechRecognition || window.webkitSpeechRecognition;
    const recordingStarted = canRecordAudio()
      ? await warmupRecorderRef.current.start()
      : false;

    if (recordingStarted) {
      setWarmupRecording(true);
    }

    if (!SpeechRecognitionApi) {
      if (recordingStarted) {
        warmupListeningRef.current = true;
        setWarmupListening(true);
        setWarmupManualInput(true);
        setWarmupVoiceError(
          "Automatic speech recognition is unavailable. Stop the recording when you finish, or type your reply.",
        );
        return;
      }

      warmupListeningRef.current = false;
      setWarmupManualInput(true);
      setWarmupVoiceError("Voice input is unavailable. Type your reply below.");
      return;
    }

    const recognition = new SpeechRecognitionApi();
    let transcript = "";
    let failed = false;
    let retryAfterSilence = false;

    recognition.lang = "en-US";
    recognition.continuous = false;
    recognition.interimResults = true;
    warmupRecognitionRef.current = recognition;
    warmupListeningRef.current = true;
    setWarmupDraft("");
    setWarmupVoiceError("");

    recognition.onstart = () => {
      if (mountedRef.current) {
        setWarmupManualInput(false);
        setWarmupListening(true);
      }
    };

    recognition.onresult = (event) => {
      transcript = Array.from(event.results)
        .map((result) => result[0]?.transcript || "")
        .join(" ")
        .trim();
      setWarmupDraft(transcript);
      setWarmupCandidateSpeaking(true);
      if (warmupSpeakingTimerRef.current) {
        clearTimeout(warmupSpeakingTimerRef.current);
      }
      warmupSpeakingTimerRef.current = setTimeout(
        () => setWarmupCandidateSpeaking(false),
        700,
      );
    };

    recognition.onerror = (event) => {
      if (event?.error === "aborted") {
        return;
      }

      // Candidate stayed silent a few seconds: listen again
      // automatically (twice) instead of falling back to typing.
      if (
        event?.error === "no-speech" &&
        warmupNoSpeechRetriesRef.current < 2
      ) {
        warmupNoSpeechRetriesRef.current += 1;
        failed = true;
        retryAfterSilence = true;
        warmupRecorderRef.current?.cancel();
        setWarmupRecording(false);
        return;
      }

      failed = true;
      warmupListeningRef.current = false;
      setWarmupCandidateSpeaking(false);
      if (warmupSpeakingTimerRef.current) {
        clearTimeout(warmupSpeakingTimerRef.current);
        warmupSpeakingTimerRef.current = null;
      }
      warmupRecorderRef.current?.cancel();
      setWarmupRecording(false);
      setWarmupListening(false);
      setWarmupManualInput(true);
      setWarmupVoiceError(
        event?.error === "not-allowed" || event?.error === "service-not-allowed"
          ? "Microphone permission was denied. Allow microphone access or type your reply."
          : event?.error === "audio-capture"
            ? "No microphone was found. Check your microphone or type your reply."
            : "Speech recognition failed. Try the microphone again or type your reply.",
      );
    };

    recognition.onend = () => {
      if (warmupRecognitionRef.current === recognition) {
        warmupRecognitionRef.current = null;
      }
      warmupListeningRef.current = false;
      setWarmupListening(false);
      setWarmupCandidateSpeaking(false);
      if (warmupSpeakingTimerRef.current) {
        clearTimeout(warmupSpeakingTimerRef.current);
        warmupSpeakingTimerRef.current = null;
      }

      if (
        retryAfterSilence &&
        !warmupRequestInFlightRef.current &&
        !warmupHandledRef.current
      ) {
        setTimeout(() => startWarmupListeningRef.current?.(), 300);
        return;
      }

      if (failed || warmupRequestInFlightRef.current) {
        return;
      }

      warmupNoSpeechRetriesRef.current = 0;

      void (async () => {
        setWarmupTranscribing(true);
        setWarmupVoiceError("");
        let finalTranscript = transcript;

        try {
          if (warmupRecorderRef.current?.isActive()) {
            const audio = await warmupRecorderRef.current.stop();
            setWarmupRecording(false);

            if (audio) {
              try {
                // v109: the warm-up "yes / ready" is not time-critical,
                // so it may wait longer than an answer (3 s)
                finalTranscript =
                  (await transcribeAnswer(interviewId, audio, null, { timeoutMs: 8000 })) ||
                  finalTranscript;
              } catch (error) {
                console.error("Warm-up audio transcription failed:", error);
                if (!finalTranscript) {
                  throw error;
                }
                setWarmupVoiceError(
                  "Audio transcription was unavailable; using the live speech transcript.",
                );
              }
            }
          }

          if (!finalTranscript) {
            throw new Error(
              "No speech was recognized. Try again or type your reply.",
            );
          }

          setWarmupDraft(finalTranscript);
          setWarmupTranscribing(false);
          await finishWarmup(finalTranscript);
        } catch (error) {
          console.error("Warm-up response processing failed:", error);
          setWarmupManualInput(true);
          setWarmupVoiceError(
            error?.response?.data?.detail ||
              error?.message ||
              "Your response could not be processed. Try again or type your reply.",
          );
        } finally {
          if (mountedRef.current) {
            setWarmupTranscribing(false);
          }
        }
      })();
    };

    try {
      recognition.start();
    } catch (error) {
      console.warn("Warm-up speech recognition could not start:", error);
      warmupListeningRef.current = false;
      warmupRecognitionRef.current = null;
      warmupRecorderRef.current?.cancel();
      setWarmupRecording(false);
      setWarmupListening(false);
      setWarmupManualInput(true);
      setWarmupVoiceError(
        "Microphone could not start. Check permission or type your reply.",
      );
    }
  }, [finishWarmup, interviewId]);

  useEffect(() => {
    startWarmupListeningRef.current = startWarmupListening;
  }, [startWarmupListening]);

  const stopWarmupRecording = useCallback(async () => {
    if (!warmupRecording || warmupTranscribing) {
      return;
    }

    warmupListeningRef.current = false;
    setWarmupListening(false);
    setWarmupRecording(false);
    setWarmupTranscribing(true);
    setWarmupVoiceError("");

    try {
      const audio = await warmupRecorderRef.current.stop();
      const transcript = await transcribeAnswer(interviewId, audio);
      if (!transcript) {
        throw new Error(
          "No speech was transcribed. Try recording again or type your reply.",
        );
      }

      setWarmupTranscribing(false);
      await finishWarmup(transcript);
    } catch (error) {
      console.error("Warm-up microphone transcription failed:", error);
      if (mountedRef.current) {
        setWarmupVoiceError(
          error?.response?.data?.detail ||
            error?.message ||
            "The recording could not be transcribed. Try again or type your reply.",
        );
      }
    } finally {
      if (mountedRef.current) {
        setWarmupTranscribing(false);
      }
    }
  }, [finishWarmup, interviewId, warmupRecording, warmupTranscribing]);

  const toggleWarmupSpeechRecognition = useCallback(() => {
    if (warmupListeningRef.current) {
      if (warmupRecognitionRef.current) {
        warmupRecognitionRef.current.stop();
      } else {
        void stopWarmupRecording();
      }
      return;
    }

    void startWarmupListening();
  }, [startWarmupListening, stopWarmupRecording]);

  const beginWarmup = useCallback(async () => {
    if (warmupStartedRef.current || warmupStarting) {
      return;
    }

    warmupStartedRef.current = true;
    setWarmupStarting(true);
    setWarmupVoiceError("");
    let permissionGranted = false;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: false,
      });
      stream.getTracks().forEach((track) => track.stop());
      permissionGranted = true;
    } catch (error) {
      console.warn("Warm-up microphone permission was not granted:", error);
      setWarmupManualInput(true);
      setWarmupVoiceError(
        error?.name === "NotAllowedError" ||
          error?.name === "PermissionDeniedError"
          ? "Microphone permission was denied. You can type your reply or retry microphone access."
          : "Microphone access is unavailable. You can type your reply or retry.",
      );
    }

    setWarmupStarted(true);

    try {
      await speakText(WARMUP_PROMPTS[0]);
      if (permissionGranted) {
        await startWarmupListening();
      }
    } catch (error) {
      console.error("Warm-up greeting playback failed:", error);
      setWarmupVoiceError(
        "The greeting could not be played. Retry the greeting or enter your reply below.",
      );
    } finally {
      if (mountedRef.current) {
        setWarmupStarting(false);
      }
    }
  }, [speakText, startWarmupListening, warmupStarting]);

  const replayWarmupPrompt = useCallback(async () => {
    if (warmupListeningRef.current || warmupRequestInFlightRef.current) {
      return;
    }

    setWarmupVoiceError("");
    try {
      await speakText(WARMUP_PROMPTS[warmupStepRef.current]);
      await startWarmupListening();
    } catch (error) {
      console.error("Warm-up prompt playback failed:", error);
      setWarmupVoiceError(
        "The prompt could not be played. You can retry or type your reply.",
      );
    }
  }, [speakText, startWarmupListening]);

  /*
   * ============================================================
   * SHOW QUESTION
   * ============================================================
   */

  const showQuestion = useCallback(
    (rawQuestion) => {
      const question = normalizeQuestion(rawQuestion);

      if (!question || !question.question) {
        setError("Invalid question received from server.");

        setProcessing(false);

        return;
      }

      if (currentQuestionRef.current?.id !== question.id) {
        smartEndpointRef.current?.reset();
        speculativeRef.current?.controller?.abort();
        speculativeRef.current = null;
        if (speculativeTimerRef.current) {
          clearTimeout(speculativeTimerRef.current);
          speculativeTimerRef.current = null;
        }
        interruptionContextRef.current = null;
        interruptionReplayRef.current = null;
      }

      console.log("DISPLAYING QUESTION:", question);

      currentQuestionRef.current = question;

      setCurrentQuestion(question);

      setQuestionNumber(Number(question.question_number) || 1);

      if (Number(question.total_questions) > 0) {
        setTotalQuestions(Number(question.total_questions));
      }

      acceptingSpeechRef.current = false;
      bargeInControllerRef.current.invalidate();
      setInterruptionUnavailable(false);
      lastSpeechActivityAtRef.current = null;
      answerValueRef.current = "";
      setAnswer("");

      latestSpeechRef.current = "";
      speechBaseRef.current = "";
      userEditedRef.current = false;
      recorderRef.current?.cancel();
      setRecordingActive(false);
      setTextFallback(false);
      setCandidateSpeaking(false);
      processingRef.current = false;
      processingAttemptRef.current = null;
      setProcessing(false);
      setTranscribing(false);
      setIsListening(false);
      wantListeningRef.current = false;
      finishAnswerPendingRef.current = false;
      answerListeningStartedRef.current = false;
      if (candidateSpeakingTimerRef.current) {
        clearTimeout(candidateSpeakingTimerRef.current);
        candidateSpeakingTimerRef.current = null;
      }
      if (mainSilenceTimerRef.current) {
        clearTimeout(mainSilenceTimerRef.current);
        mainSilenceTimerRef.current = null;
      }

      setFollowUpQuestion(null);

      setFollowUpConfirmation(false);

      setError("");

      phaseRef.current = "question";
      setPhase("question");

      if (recognitionRef.current) {
        try {
          wantListeningRef.current = false;
          recognitionRef.current.stop();
        } catch {}
      }

      speakQuestion(question.question);
    },
    [speakQuestion],
  );

  /*
   * ============================================================
   * COMPLETE INTERVIEW
   * ============================================================
   */

  /*
   * v112: CODING ROUND. When the interviewer added coding problems, the
   * AI questions are followed by the CodePad round in the SAME session
   * (camera, recording and screen check keep running). The interview is
   * completed only after the coding round is finished.
   */
  const codingPendingRef = useRef(false);
  const codingActiveRef = useRef(false);

  useEffect(() => {
    if (!sessionId) return undefined;
    let alive = true;
    codingApi
      .round(sessionId)
      .then((data) => {
        if (!alive) return;
        codingPendingRef.current = Boolean(data?.enabled && !data?.finished);
      })
      .catch(() => {
        // older backend without /coding, or no coding round
        codingPendingRef.current = false;
      });
    return () => {
      alive = false;
    };
  }, [sessionId]);

  const stopVoiceForCoding = useCallback(() => {
    adaptiveFillerCoordinatorRef.current?.cancel();
    instantAckCoordinatorRef.current?.cancel();
    smartEndpointRef.current?.reset();
    speculativeRef.current?.controller?.abort();
    speculativeRef.current = null;
    if (speculativeTimerRef.current) {
      clearTimeout(speculativeTimerRef.current);
      speculativeTimerRef.current = null;
    }
    questionPromptGenerationRef.current += 1;
    bargeInControllerRef.current?.invalidate();
    questionAudioPrefetcherRef.current?.clear();
    wantListeningRef.current = false;
    acceptingSpeechRef.current = false;
    for (const ref of [
      mainSilenceTimerRef,
      recognitionRestartTimerRef,
      followUpRecognitionRetryTimerRef,
      candidateSpeakingTimerRef,
    ]) {
      if (ref.current) {
        clearTimeout(ref.current);
        ref.current = null;
      }
    }
    answerListeningStartedRef.current = false;
    processingAttemptRef.current = null;
    processingRef.current = false;
    setProcessing(false);
    setTranscribing(false);
    setIsListening(false);
    try {
      recognitionRef.current?.stop();
    } catch {}
    recorderRef.current?.cancel();
    setRecordingActive(false);
    cancelSpeech();
  }, [cancelSpeech]);

  const codingCheckRef = useRef(false);

  const completeInterview = useCallback((options = {}) => {
    if (completedRef.current || terminatedRef.current) {
      return;
    }

    // v116: ask the server AGAIN when the AI questions end. The check made at
    // the start of the interview can fail (database reconnecting) and must not
    // skip the coding round. Retries for a few seconds on a server error.
    if (!options.fromCoding && !options.codingChecked && !codingActiveRef.current) {
      if (codingCheckRef.current) return;
      codingCheckRef.current = true;
      stopVoiceForCoding();
      (async () => {
        let pending = codingPendingRef.current;
        for (let attempt = 0; attempt < 6; attempt += 1) {
          try {
            const data = await codingApi.round(sessionId);
            pending = Boolean(data?.enabled && !data?.finished);
            if (!pending && data?.off_reason) console.info(`[coding] ${data.off_reason} (interview ${interviewId})`);
            break;
          } catch (err) {
            const status = err?.response?.status;
            if (status && status < 500) break; // 404 (old backend) / 403 -> no coding round
            await new Promise((r) => setTimeout(r, 2000));
          }
        }
        codingPendingRef.current = pending;
        console.info(`[coding] after the AI questions: coding round ${pending ? "ON" : "OFF"}`);
        codingCheckRef.current = false;
        completeInterviewRef.current?.({ codingChecked: true });
      })();
      return;
    }

    // v112: go to the coding round first (camera / recording stay on)
    if (codingPendingRef.current && !codingActiveRef.current && !options.fromCoding) {
      codingActiveRef.current = true;
      stopVoiceForCoding();
      setPhase("coding");
      void speakText(
        "Thank you for your answers. The last part is a short coding round. Press Start when you are ready.",
      ).catch(() => {});
      return;
    }
    // while coding, only the coding round may finish the interview
    if (codingActiveRef.current && !options.fromCoding) {
      return;
    }

    completedRef.current = true;

    processingRef.current = false;

    flushGazeRef.current?.();
    flushLivenessRef.current?.();

    stopMedia();

    setProcessing(false);

    setPhase("completed");

    // spoken thank-you
    void speakText(CLOSING_SPEECH).catch((error) => {
      console.error("Closing speech failed:", error);
    });

    // Thank-you email + "we will contact you if selected".
    // The candidate does not get a report or scores.
    api.post(`/hiring/sessions/${sessionId}/submitted`).catch((err) => {
      console.warn("Submit confirmation failed:", err);
    });
  }, [interviewId, sessionId, navigate, stopMedia, speakText, stopVoiceForCoding]);

  const completeInterviewRef = useRef(null);
  completeInterviewRef.current = completeInterview;

  const finishCodingRef = useRef(null);
  finishCodingRef.current = () => completeInterview({ fromCoding: true });
  const onCodingDone = useCallback(() => finishCodingRef.current?.(), []);

  /*
   * ============================================================
   * FOLLOW-UP EXTRACTION
   * ============================================================
   */

  const extractFollowUpQuestion = useCallback((data, parameters) => {
    const candidates = [
      parameters?.follow_up_question,
      parameters?.followUpQuestion,
      parameters?.follow_up_question_text,
      parameters?.followUpQuestionText,
      data?.follow_up_question,
      data?.followUpQuestion,
      data?.follow_up_question_text,
      data?.followUpQuestionText,
      data?.result?.follow_up_question,
      data?.data?.follow_up_question,
      data?.response?.follow_up_question,
    ];

    for (const candidate of candidates) {
      const normalized = normalizeValue(candidate);

      if (typeof normalized === "string" && normalized.trim()) {
        return normalized.trim();
      }
    }

    return null;
  }, []);

  /*
   * ============================================================
   * NEXT QUESTION EXTRACTION
   * ============================================================
   */

  const extractNextQuestion = useCallback((data, parameters) => {
    const rawNextQuestion =
      parameters?.next_question ||
      parameters?.nextQuestion ||
      data?.next_question ||
      data?.nextQuestion ||
      data?.result?.next_question ||
      data?.result?.nextQuestion ||
      data?.data?.next_question ||
      data?.response?.next_question ||
      null;

    if (rawNextQuestion) {
      return normalizeQuestion(rawNextQuestion);
    }

    const directQuestion = parameters?.question || data?.question;

    if (!directQuestion) {
      return null;
    }

    return normalizeQuestion({
      id:
        parameters?.question_id ||
        parameters?.questionId ||
        data?.question_id ||
        data?.questionId ||
        null,

      question: directQuestion,

      question_number:
        parameters?.question_number ??
        parameters?.questionNumber ??
        data?.question_number ??
        data?.questionNumber ??
        1,

      total_questions:
        parameters?.total_questions ??
        parameters?.totalQuestions ??
        data?.total_questions ??
        data?.totalQuestions ??
        null,

      category: parameters?.category || data?.category || "technical",

      difficulty: parameters?.difficulty || data?.difficulty || null,

      question_type:
        parameters?.question_type ||
        parameters?.questionType ||
        data?.question_type ||
        data?.questionType ||
        "technical",

      is_follow_up:
        parameters?.is_follow_up ??
        parameters?.isFollowUp ??
        data?.is_follow_up ??
        data?.isFollowUp ??
        false,

      parent_question_id:
        parameters?.parent_question_id ||
        parameters?.parentQuestionId ||
        data?.parent_question_id ||
        data?.parentQuestionId ||
        null,
    });
  }, []);

  /*
   * ============================================================
   * HANDLE DIALOGFLOW RESPONSE
   * ============================================================
   */

  const handleDialogflowResponse = useCallback(
    (responseData) => {
      if (!responseData) {
        throw new Error("Empty response from backend.");
      }

      const data =
        responseData?.data && typeof responseData.data === "object"
          ? responseData.data
          : responseData;

      const parameters = getMergedParameters(data);

      const interviewGuard =
        parameters?.interview_guard ||
        data?.interview_guard ||
        null;

      if (interviewGuard) {
        const activeQuestion = currentQuestionRef.current;
        const guardQuestionId = String(
          interviewGuard.question_id || activeQuestion?.id || "",
        );
        if (
          !activeQuestion?.id ||
          guardQuestionId !== String(activeQuestion.id)
        ) {
          if (AUDIO_DEBUG) {
            console.warn("[audio-debug] ignored stale interview guard", {
              guardQuestionId,
              activeQuestionId: activeQuestion?.id || null,
            });
          }
          setProcessing(false);
          return;
        }

        const context =
          interruptionContextRef.current ||
          {
            generation: ++interruptionGenerationRef.current,
            question: { ...activeQuestion },
            questionNumber:
              interviewGuard.question_number ??
              activeQuestion.question_number,
            sessionId,
            detectedAt: performance.now(),
          };
        interruptionContextRef.current = context;

        const category = String(
          interviewGuard.category || "UNCLEAR",
        ).toUpperCase();
        if (AUDIO_DEBUG) {
          console.info("[audio-debug] unified interview guard decision", {
            category,
            questionId: activeQuestion.id,
            questionNumber: context.questionNumber,
          });
        }
        void speakInterruptionRecovery(
          String(interviewGuard.response || ""),
          context,
          category === "REPEAT_REQUEST",
        );
        return;
      }

      const nextAction = normalizeAction(
        parameters?.next_action ??
          parameters?.nextAction ??
          data?.next_action ??
          data?.nextAction,
      );

      console.log("NEXT ACTION:", nextAction);

      /*
       * COMPLETION
       */

      const completed =
        isTrue(parameters?.completed) ||
        isTrue(parameters?.interview_completed) ||
        isTrue(parameters?.interviewCompleted) ||
        isTrue(data?.completed) ||
        isTrue(data?.interview_completed) ||
        isTrue(data?.interviewCompleted) ||
        nextAction === "complete" ||
        nextAction === "completed";

      if (completed) {
        completeInterview();
        return;
      }

      /*
       * FOLLOW-UP REQUIRED
       */

      const followUpRequired =
        isTrue(parameters?.follow_up_required) ||
        isTrue(parameters?.followUpRequired) ||
        isTrue(parameters?.is_follow_up_required) ||
        isTrue(parameters?.isFollowUpRequired) ||
        isTrue(data?.follow_up_required) ||
        isTrue(data?.followUpRequired);

      /*
       * The candidate is never asked "do you want a follow-up?".
       * The interviewer's settings decide; a follow-up simply
       * arrives as the next question (handled below).
       */

      /*
       * DIRECT FOLLOW-UP
       */

      if (
        nextAction === "follow_up" ||
        nextAction === "followup" ||
        nextAction === "ask_follow_up_confirmation" ||
        nextAction === "follow_up_confirmation"
      ) {
        const backendFollowUp = extractFollowUpQuestion(data, parameters);

        if (!backendFollowUp) {
          setError("Follow-up question was not received from server.");

          setProcessing(false);

          return;
        }

        const current = currentQuestionRef.current;

        const followUp = normalizeQuestion({
          id:
            parameters?.follow_up_question_id ||
            parameters?.followUpQuestionId ||
            data?.follow_up_question_id ||
            data?.followUpQuestionId ||
            null,

          question: backendFollowUp,

          question_number:
            parameters?.question_number ??
            parameters?.questionNumber ??
            current?.question_number ??
            questionNumber,

          total_questions:
            parameters?.total_questions ??
            parameters?.totalQuestions ??
            current?.total_questions ??
            totalQuestions,

          question_type:
            parameters?.question_type ||
            parameters?.questionType ||
            "follow_up",

          category: parameters?.category || current?.category || "technical",

          difficulty: parameters?.difficulty || current?.difficulty || null,

          is_follow_up: true,

          parent_question_id:
            parameters?.parent_question_id ||
            parameters?.parentQuestionId ||
            current?.id ||
            null,
        });

        if (!followUp) {
          setError("Invalid follow-up question received.");

          setProcessing(false);

          return;
        }

        currentQuestionRef.current = followUp;

        setCurrentQuestion(followUp);

        setQuestionNumber(Number(followUp.question_number) || questionNumber);

        acceptingSpeechRef.current = false;
        answerValueRef.current = "";
        recorderRef.current?.cancel();
        setAnswer("");
        latestSpeechRef.current = "";
        speechBaseRef.current = "";
        userEditedRef.current = false;
        setTextFallback(false);
        answerListeningStartedRef.current = false;
        if (mainSilenceTimerRef.current) {
          clearTimeout(mainSilenceTimerRef.current);
          mainSilenceTimerRef.current = null;
        }

        setFollowUpQuestion(null);

        setFollowUpConfirmation(false);

        setError("");

        setProcessing(false);

        phaseRef.current = "question";
        setPhase("question");

        speakQuestion(followUp.question);

        return;
      }

      /*
       * NEXT MAIN QUESTION
       */

      const nextQuestion = extractNextQuestion(data, parameters);

      if (nextAction === "next_question") {
        if (!nextQuestion) {
          setError("Next question was not received from server.");

          setProcessing(false);

          return;
        }

        showQuestion(nextQuestion);

        return;
      }

      /*
       * FALLBACK
       */

      const fallbackText =
        normalizeValue(parameters?.text) ||
        normalizeValue(data?.text) ||
        normalizeValue(data?.fulfillment_text) ||
        normalizeValue(data?.fulfillmentText);

      if (fallbackText) {
        console.log("Backend message:", fallbackText);
      }

      setError("Unexpected response received from interview server.");

      setProcessing(false);
    },
    [
      completeInterview,
      extractFollowUpQuestion,
      extractNextQuestion,
      questionNumber,
      sessionId,
      showQuestion,
      speakInterruptionRecovery,
      speakQuestion,
    ],
  );

  /*
   * ============================================================
   * START INTERVIEW
   * ============================================================
   */

  /*
   * ============================================================
   * COMPANY INTRODUCTION (VOICE ONLY)
   * ============================================================
   * The interviewer-approved text is fetched while the warm welcome is
   * in progress, then shown and spoken before the first question.
   * If no introduction is approved, the interview can proceed without it.
   */
  useEffect(() => {
    introPromiseRef.current = api
      .get(`/interviews/${interviewId}/company-intro/voice`)
      .then((res) => {
        const d = res?.data || {};

        if (!d.available || !d.text) {
          setIntroText("");
          return "";
        }

        const role = String(d.role || "").trim();

        // the AI intro usually already describes the role; only add
        // the one-line mention when it does not
        let spoken =
          role && !d.text.toLowerCase().includes(role.toLowerCase())
            ? `${d.text} Today's interview is for the ${role} role.`
            : d.text;

        // hand-over to the first question (not repeated if present)
        if (!/brief introduction/i.test(spoken)) {
          spoken +=
            " Let's continue to the interview. Let's start with your brief introduction.";
        }

        setIntroText(spoken);
        return spoken;
      })
      .catch((error) => {
        console.error("Company introduction request failed:", error);
        return null;
      });
  }, [interviewId]);

  useEffect(() => {
    if (!ready || introDone) {
      return undefined;
    }

    let cancelled = false;

    const finish = () => {
      if (cancelled) {
        return;
      }

      setSessionFlag(sessionId, "intro_played");
      setIntroDone(true);
    };

    // resumed interview: the candidate already heard it
    const alreadyPlayed = getSessionFlag(sessionId, "intro_played");

    if (alreadyPlayed) {
      return undefined;
    }

    (async () => {
      const text = await introPromiseRef.current;

      if (cancelled) {
        return;
      }

      if (text === null) {
        setError(
          "The company introduction could not be loaded. Retry the connection before starting the interview.",
        );
        setPhase("error");
        return;
      }

      if (!text) {
        finish();
        return;
      }

      // Let the greeting cleanup finish before starting another voice.
      setTimeout(() => {
        if (cancelled) {
          return;
        }

        void speakText(text)
          .then(finish)
          .catch((error) => {
            console.error("Company introduction speech failed:", error);
            if (mountedRef.current) {
              setError(
                "The company introduction could not be played. Retry the interview to try again.",
              );
              setPhase("error");
            }
          });
      }, 150);
    })();

    return () => {
      cancelled = true;
      cancelSpeech();
    };
  }, [ready, introDone, sessionId, speakText, cancelSpeech]);

  /*
   * ============================================================
   * QUESTION TEXT APPEARS WITH THE VOICE
   * ============================================================
   */
  useEffect(() => {
    const text = currentQuestion?.question || "";

    setTypedLength(0);

    if (!text) {
      return;
    }

    const words = text.trim().split(/\s+/).length;

    // speech runs at about 2.4 words / second
    const totalMs = window.speechSynthesis
      ? Math.max(1500, (words / 2.4) * 1000)
      : 800;

    const stepMs = 40;
    const perStep = Math.max(1, Math.ceil(text.length / (totalMs / stepMs)));

    let shown = 0;

    const timer = setInterval(() => {
      shown = Math.min(text.length, shown + perStep);
      setTypedLength(shown);

      if (shown >= text.length) {
        clearInterval(timer);
      }
    }, stepMs);

    return () => clearInterval(timer);
  }, [currentQuestion?.question]);

  useEffect(() => {
    // wait until the candidate says / clicks "Yes" AND the
    // company introduction (if any) has finished
    if (!ready || !introDone) {
      return;
    }
    if (initializedSessionRef.current === sessionId) {
      return;
    }

    let cancelled = false;
    let initialization = interviewInitializationRef.current;
    if (!initialization || initialization.sessionId !== sessionId) {
      initialization = {
        sessionId,
        promise: api.post("/dialogflow/chat", {
          session_id: sessionId,
          text: "start",
          parameters: {
            session_id: sessionId,
            interview_id: interviewId,
            action: "start",
          },
        }),
      };
      interviewInitializationRef.current = initialization;
    }

    async function initializeInterview() {
      try {
        setError("");
        const response = await initialization.promise;

        if (
          cancelled ||
          !mountedRef.current ||
          initializedSessionRef.current === sessionId
        ) {
          return;
        }
        initializedSessionRef.current = sessionId;

        const data = response?.data;

        const parameters = getMergedParameters(data);
        const savedMainQuestions =
          parameters?.main_questions || data?.main_questions;
        if (Array.isArray(savedMainQuestions)) {
          mainQuestionsRef.current = savedMainQuestions
            .filter((question) => question?.id && question?.question)
            .map((question) => ({
              id: String(question.id),
              question: String(question.question),
            }));
        }

        const rawQuestion =
          parameters?.next_question ||
          parameters?.nextQuestion ||
          data?.next_question ||
          data?.nextQuestion ||
          parameters?.question ||
          data?.question;

        if (rawQuestion) {
          const question = normalizeQuestion(rawQuestion, {
            id:
              parameters?.question_id ||
              parameters?.questionId ||
              data?.question_id ||
              data?.questionId ||
              null,

            question_number:
              parameters?.question_number ??
              parameters?.questionNumber ??
              data?.question_number ??
              data?.questionNumber ??
              1,

            total_questions:
              parameters?.total_questions ??
              parameters?.totalQuestions ??
              data?.total_questions ??
              data?.totalQuestions ??
              null,

            category: parameters?.category || data?.category || "technical",

            difficulty: parameters?.difficulty || data?.difficulty || null,

            question_type:
              parameters?.question_type ||
              parameters?.questionType ||
              data?.question_type ||
              data?.questionType ||
              "technical",

            is_follow_up:
              parameters?.is_follow_up ??
              parameters?.isFollowUp ??
              data?.is_follow_up ??
              data?.isFollowUp ??
              false,

            parent_question_id:
              parameters?.parent_question_id ||
              parameters?.parentQuestionId ||
              data?.parent_question_id ||
              data?.parentQuestionId ||
              null,
          });

          if (question) {
            showQuestion(question);

            return;
          }
        }

        handleDialogflowResponse(data);
      } catch (err) {
        if (interviewInitializationRef.current === initialization) {
          interviewInitializationRef.current = null;
        }
        console.error("Interview initialization error:", err);

        if (!mountedRef.current) {
          return;
        }

        setError(
          err?.response?.data?.detail ||
            err?.message ||
            "Failed to start interview.",
        );

        setPhase("error");
      }
    }

    initializeInterview();

    return () => {
      cancelled = true;
    };
  }, [
    ready,
    introDone,
    interviewId,
    sessionId,
    handleDialogflowResponse,
    showQuestion,
  ]);

  /*
   * ============================================================
   * SUBMIT ANSWER
   * ============================================================
   */

   const startSpeculativeTranscription = useCallback(
     (requestId) => {
       if (
         !SPECULATIVE_PROCESSING ||
         processingRef.current ||
         !wantListeningRef.current ||
         requestId !== activeAnswerRequestIdRef.current ||
         speculativeRef.current?.started ||
         speculativeRef.current?.discarded
       ) {
         return;
       }

       const expectedAttempt = {
         sessionId: currentSessionIdRef.current,
         questionId: currentQuestionRef.current?.id,
         generation: answerAttemptGenerationRef.current,
         requestId,
       };
       const snapshotId =
         speculativeRef.current?.snapshotId ||
         `${requestId}-spec-${expectedAttempt.generation}`;
       const snapshot = recorderRef.current?.getSnapshot?.();
       const blob = snapshot?.blob;

       speculativeRef.current = {
         ...speculativeRef.current,
         snapshotId,
         requestId,
         sessionId: expectedAttempt.sessionId,
         questionId: expectedAttempt.questionId,
         generation: expectedAttempt.generation,
         captureId: snapshot?.captureId ?? null,
         snapshotAt: null,
         started: false,
         transcript: null,
         controller: null,
         discarded: false,
         status: "not_started",
       };
       if (!blob || blob.size < 1200) {
         speculativeRef.current.status = "failed:snapshot_unavailable";
         return;
       }

       const controller = new AbortController();
       const snapshotSpeechMs =
         recorderRef.current?.getSpeechDurationMs?.() || null;
       speculativeRef.current = {
         ...speculativeRef.current,
         started: true,
         captureId: snapshot.captureId,
         snapshotAt: performance.now(),
         controller,
         status: "pending",
         snapshotSpeechMs,
       };

       const transcriptionPromise = transcribeAnswer(
         interviewId,
         blob,
         requestId,
         {
           questionId: expectedAttempt.questionId,
           signal: controller.signal,
           speechMs: snapshotSpeechMs,
         },
       )
         .then((transcript) => {
           const current = speculativeRef.current;
           if (
             !transcript ||
             current?.snapshotId !== snapshotId ||
             current.requestId !== requestId ||
             current.captureId !== snapshot.captureId ||
             current.questionId !== expectedAttempt.questionId ||
             current.sessionId !== expectedAttempt.sessionId ||
             current.generation !== expectedAttempt.generation ||
             !isCurrentAnswerAttempt(expectedAttempt, {
               sessionId: currentSessionIdRef.current,
               questionId: currentQuestionRef.current?.id,
               generation: answerAttemptGenerationRef.current,
               requestId: activeAnswerRequestIdRef.current,
             }) ||
             current.discarded
           ) {
             if (current?.snapshotId === snapshotId && !transcript) {
               speculativeRef.current = {
                 ...current,
                 status: "failed:empty_transcript",
               };
             }
             return { transcript: "", discarded: true };
           }

           speculativeRef.current = {
             ...current,
             transcript: String(transcript).trim(),
             completedAt: performance.now(),
             status: "ready",
           };
           return { transcript: String(transcript).trim() };
         })
         .catch((error) => {
           if (
             error?.name === "AbortError" ||
             controller.signal.aborted ||
             speculativeRef.current?.discarded
           ) {
             return { transcript: "", discarded: true };
           }
           if (speculativeRef.current?.snapshotId === snapshotId) {
             speculativeRef.current = {
               ...speculativeRef.current,
               status: `failed:${error?.name || "error"}`,
             };
           }
           return { transcript: "", error };
         });

       speculativeRef.current = {
         ...speculativeRef.current,
         promise: transcriptionPromise,
       };
     },
     [interviewId],
   );

   useEffect(() => {
     smartSpeculativeStartRef.current = startSpeculativeTranscription;
     return () => {
       smartSpeculativeStartRef.current = null;
     };
   }, [startSpeculativeTranscription]);

  const resetAnswerSilenceTimer = useCallback(() => {
    if (mainSilenceTimerRef.current) {
      clearTimeout(mainSilenceTimerRef.current);
      mainSilenceTimerRef.current = null;
    }

    if (
      !wantListeningRef.current ||
      phaseRef.current !== "question" ||
      processingRef.current ||
      completedRef.current ||
      terminatedRef.current
    ) {
      return;
    }

    const expectedAttempt = {
      sessionId: currentSessionIdRef.current,
      questionId: currentQuestionRef.current?.id,
      generation: answerAttemptGenerationRef.current,
      requestId: activeAnswerRequestIdRef.current,
    };
    const candidateHasSpoken = lastSpeechActivityAtRef.current !== null;
    if (SMART_ENDPOINT && smartEndpointRef.current?.isArmed()) {
      if (speculativeTimerRef.current) {
        clearTimeout(speculativeTimerRef.current);
        speculativeTimerRef.current = null;
      }
      return;
    }

    const waitMs = getMainSilenceWaitMs({
      speechStartedAt: answerSpeechStartedAtRef.current,
      liveTranscript: latestSpeechRef.current || answerValueRef.current,
      hasFinalResult: finalResultSeenRef.current,
      vadOnlyFallback:
        SMART_ENDPOINT &&
        Boolean(recorderRef.current?.isVoiceActivityAvailable()),
    });

    if (speculativeTimerRef.current) {
      clearTimeout(speculativeTimerRef.current);
      speculativeTimerRef.current = null;
    }
    if (
      SPECULATIVE_PROCESSING &&
      candidateHasSpoken &&
      !speculativeRef.current?.started &&
      !speculativeRef.current?.discarded
    ) {
      speculativeRef.current = {
        ...speculativeRef.current,
        snapshotId:
          speculativeRef.current?.snapshotId ||
          `${expectedAttempt.requestId}-spec-${expectedAttempt.generation}`,
        requestId: expectedAttempt.requestId,
        sessionId: expectedAttempt.sessionId,
        questionId: expectedAttempt.questionId,
        generation: expectedAttempt.generation,
        started: false,
        discarded: false,
      };
      speculativeTimerRef.current = setTimeout(() => {
        speculativeTimerRef.current = null;
        startSpeculativeTranscription(expectedAttempt.requestId);
      }, SPECULATIVE_START_MS);
    }

    mainSilenceTimerRef.current = scheduleAnswerAttemptTimeout(() => {
      mainSilenceTimerRef.current = null;
      finishAfterSilenceRef.current?.();
    }, waitMs, expectedAttempt, () => ({
      sessionId: currentSessionIdRef.current,
      questionId: currentQuestionRef.current?.id,
      generation: answerAttemptGenerationRef.current,
      requestId: activeAnswerRequestIdRef.current,
    }), isCurrentAnswerAttempt);
  }, [startSpeculativeTranscription]);

  const prefetchNextMainQuestionAudio = useCallback(() => {
    const currentQuestion = currentQuestionRef.current;
    const mainQuestions = mainQuestionsRef.current;
    if (!currentQuestion?.id || !mainQuestions.length) {
      return;
    }

    const currentMainQuestionId = currentQuestion.is_follow_up
      ? currentQuestion.parent_question_id
      : currentQuestion.id;
    const currentIndex = mainQuestions.findIndex(
      (question) => String(question.id) === String(currentMainQuestionId),
    );
    const nextQuestion =
      currentIndex >= 0 ? mainQuestions[currentIndex + 1] : null;
    if (!nextQuestion) {
      return;
    }

    const sessionAtStart = currentSessionIdRef.current;
    const startedAt = performance.now();
    void questionAudioPrefetcherRef.current
      .prefetch(nextQuestion)
      .then((audio) => {
        if (
          !audio ||
          sessionAtStart !== currentSessionIdRef.current ||
          !AUDIO_DEBUG
        ) {
          return;
        }
        console.info("[latency] next main-question TTS prefetch completed", {
          requestId: activeAnswerRequestIdRef.current || null,
          questionId: nextQuestion.id,
          elapsedMs: Math.round(performance.now() - startedAt),
          audioBytes: audio.size,
        });
      })
      .catch((error) => {
        console.warn("Next-question TTS prefetch failed.", error);
      });
  }, []);

  prefetchNextMainQuestionAudioRef.current =
    prefetchNextMainQuestionAudio;

  const noteCandidateSpeechActivity = useCallback((activity = {}) => {
    if (
      !wantListeningRef.current ||
      phaseRef.current !== "question" ||
      processingRef.current ||
      completedRef.current ||
      terminatedRef.current
    ) {
      return;
    }

    const speechAt = performance.now();
    finalResultSeenRef.current = false;
    if (activity.updateSmart !== false) {
      smartEndpointRef.current?.onSpeechActivity();
    }
    if (activity.preserveSpeechEnd !== true) {
      speechEndAtRef.current = null;
    }
    lastSpeechActivityAtRef.current = speechAt;
    if (answerSpeechStartedAtRef.current === null) {
      answerSpeechStartedAtRef.current = speechAt;
    }
    const speculative = speculativeRef.current;
    if (
      speculative?.started &&
      Number.isFinite(speculative.snapshotAt) &&
      speechAt > speculative.snapshotAt
    ) {
      speculative.controller?.abort();
      speculativeRef.current = {
        ...speculative,
        discarded: true,
        transcript: null,
        status: "discarded:candidate_resumed",
      };
    }
    prefetchNextMainQuestionAudioRef.current?.();
    setCandidateSpeaking(true);
    if (candidateSpeakingTimerRef.current) {
      clearTimeout(candidateSpeakingTimerRef.current);
    }
    const expectedAttempt = {
      sessionId: currentSessionIdRef.current,
      questionId: currentQuestionRef.current?.id,
      generation: answerAttemptGenerationRef.current,
      requestId: activeAnswerRequestIdRef.current,
    };
    candidateSpeakingTimerRef.current = scheduleAnswerAttemptTimeout(
      () => {
        candidateSpeakingTimerRef.current = null;
        setCandidateSpeaking(false);
      },
      700,
      expectedAttempt,
      () => ({
        sessionId: currentSessionIdRef.current,
        questionId: currentQuestionRef.current?.id,
        generation: answerAttemptGenerationRef.current,
        requestId: activeAnswerRequestIdRef.current,
      }),
      isCurrentAnswerAttempt,
    );
    resetAnswerSilenceTimer();
  }, [resetAnswerSilenceTimer]);

  speechActivityRef.current = noteCandidateSpeechActivity;
  useEffect(() => {
    resetAnswerSilenceTimerRef.current = resetAnswerSilenceTimer;
    return () => {
      resetAnswerSilenceTimerRef.current = null;
    };
  }, [resetAnswerSilenceTimer]);

  const submitAnswerWithText = useCallback(
    async (answerText) => {
      if (
        processingRef.current ||
        completedRef.current ||
        terminatedRef.current
      ) {
        return;
      }

      const requestId =
        activeAnswerRequestIdRef.current || createAnswerRequestId();
      activeAnswerRequestIdRef.current = requestId;
      const submittedSessionId = currentSessionIdRef.current;
      const submittedQuestionId = currentQuestionRef.current?.id;
      const submittedAttemptGeneration = answerAttemptGenerationRef.current;
      const userEditedAtStart = userEditedRef.current;
      const hasRecordingAtStart = Boolean(recorderRef.current?.hasRecording());
      const submittedCaptureId =
        recorderRef.current?.getActiveCaptureId?.() ?? null;
      const submittedSpeechMs =
        recorderRef.current?.getSpeechDurationMs?.() || null;
      const speculative = speculativeRef.current;
      const speculativeAttempt = {
        sessionId: submittedSessionId,
        questionId: submittedQuestionId,
        generation: submittedAttemptGeneration,
        requestId,
        captureId: submittedCaptureId,
      };
      const reusableSpeculativeTranscript =
        SPECULATIVE_PROCESSING &&
        !userEditedAtStart &&
        canReuseSpeculativeTranscript(
          speculative,
          lastSpeechActivityAtRef.current,
          speculativeAttempt,
        );
      const awaitSpeculativeTranscript =
        SPECULATIVE_PROCESSING &&
        !userEditedAtStart &&
        !reusableSpeculativeTranscript &&
        canAwaitSpeculativeTranscript(
          speculative,
          lastSpeechActivityAtRef.current,
          speculativeAttempt,
        );
      if (
        SPECULATIVE_PROCESSING &&
        speculative?.started &&
        speculative.requestId === requestId &&
        !awaitSpeculativeTranscript
      ) {
        speculative.controller?.abort();
        speculativeRef.current = {
          ...speculative,
          discarded: true,
          transcript: null,
          status: "discarded:answer_changed",
        };
      }
      answerSubmissionStartedAtRef.current = performance.now();
      const answerProcessingStartedAt = performance.now();
      const silenceWaitMs =
        lastSpeechActivityAtRef.current === null
          ? null
          : Math.round(
              answerProcessingStartedAt - lastSpeechActivityAtRef.current,
            );
      if (AUDIO_DEBUG) {
        console.info("[latency] silence wait completed", {
          requestId,
          elapsedMs: silenceWaitMs,
        });
      }
      const expectedAttempt = {
        sessionId: submittedSessionId,
        questionId: submittedQuestionId,
        generation: submittedAttemptGeneration,
        requestId,
      };
      const isCurrentAttempt = () =>
        mountedRef.current &&
        isCurrentAnswerAttempt(expectedAttempt, {
          sessionId: currentSessionIdRef.current,
          questionId: currentQuestionRef.current?.id,
          generation: answerAttemptGenerationRef.current,
          requestId: activeAnswerRequestIdRef.current,
        });

      if (mainSilenceTimerRef.current) {
        clearTimeout(mainSilenceTimerRef.current);
        mainSilenceTimerRef.current = null;
      }
      if (recognitionRestartTimerRef.current) {
        clearTimeout(recognitionRestartTimerRef.current);
        recognitionRestartTimerRef.current = null;
      }
      if (followUpRecognitionRetryTimerRef.current) {
        clearTimeout(followUpRecognitionRetryTimerRef.current);
        followUpRecognitionRetryTimerRef.current = null;
      }

      /*
       * Lock the screen while the recording is transcribed so
       * the answer cannot be sent twice.
       */
      processingRef.current = true;
      processingAttemptRef.current = expectedAttempt;
      const currentFlow = bargeInControllerRef.current.getState();
      bargeInControllerRef.current.transition(
        "processing",
        currentFlow.token,
        { armed: false },
      );
      setProcessing(true);
      cancelSpeech();

      try {
      let finalText = String(answerText || "");
      let acknowledgementStarted = false;
      const interruptionContext = interruptionContextRef.current;
      const interruptionIsCurrent = () =>
        Boolean(
          interruptionContext &&
            interruptionContext.sessionId === currentSessionIdRef.current &&
            currentQuestionRef.current?.id ===
              interruptionContext.question.id &&
            interruptionContextRef.current?.generation ===
              interruptionContext.generation,
        );

      // text is captured above; ignore any late recognition results
      acceptingSpeechRef.current = false;


      /*
       * ACCURATE TRANSCRIPT: the browser's live recognition
       * (preview only) misses words. If the answer was spoken,
       * transcribe the complete recording on the server and use
       * that text. If the candidate typed / edited the answer
       * by hand, the typed text is used as it is.
       */
      if (hasRecordingAtStart) {
        wantListeningRef.current = false;

        try {
          recognitionRef.current?.stop();
        } catch {}

        setTranscribing(true);

        const recordingFinalizeStarted = performance.now();
        let blob = null;
        try {
          blob = await recorderRef.current.stop();
        } catch (stopError) {
          console.error("Answer recording could not be finalized:", stopError);
        }
        if (!isCurrentAttempt()) {
          return;
        }
        answerFinalizedAtRef.current = blob ? performance.now() : null;
        if (AUDIO_DEBUG) {
          console.info("[audio-debug] answer recording finalized", {
            requestId,
            elapsedMs: Math.round(performance.now() - recordingFinalizeStarted),
            answerProcessingElapsedMs: Math.round(
              performance.now() - answerProcessingStartedAt,
            ),
            sinceLastSpeechActivityMs: silenceWaitMs,
            bytes: blob?.size || 0,
            mimeType: blob?.type || "",
            questionId: currentQuestionRef.current?.id || null,
          });
        }
        setRecordingActive(false);
        if (blob) {
          startInstantAcknowledgement(requestId);
          acknowledgementStarted = true;
        }

        if (blob && !userEditedAtStart) {
          try {
            const transcriptionStartedAt = performance.now();
            let serverText;
            if (reusableSpeculativeTranscript) {
              serverText = reusableSpeculativeTranscript;
              speculativeRef.current = {
                ...speculative,
                status: "reused",
              };
            } else if (awaitSpeculativeTranscript) {
              const speculativeResult = await speculative.promise;
              serverText = speculativeResult?.transcript || "";
              if (!serverText) {
                throw speculativeResult?.error ||
                  new Error("The speculative transcript was unavailable.");
              }
              speculativeRef.current = {
                ...speculativeRef.current,
                status: "awaited",
              };
            } else {
              serverText = await transcribeAnswer(
                interviewId,
                blob,
                requestId,
                {
                  questionId: submittedQuestionId,
                  speechMs: submittedSpeechMs,
                },
              );
            }
            if (!isCurrentAttempt()) {
              return;
            }
            if (!serverText) {
              throw new Error("No speech was transcribed.");
            }
            finalText = serverText;
            if (mountedRef.current) {
              setAnswer(serverText);
            }
            if (AUDIO_DEBUG) {
              console.info("[latency] answer transcription stage completed", {
                requestId,
                elapsedMs: Math.round(
                  performance.now() - transcriptionStartedAt,
                ),
                transcriptCharacters: String(serverText || "").length,
                source: reusableSpeculativeTranscript
                  ? "speculative_reused"
                  : awaitSpeculativeTranscript
                    ? "speculative_awaited"
                    : "server",
              });
            }
            analyseAnswerVoice(
              submittedSessionId,
              blob,
              Number(currentQuestionRef.current?.question_number),
              finalText,
            );
          } catch (transcribeError) {
            console.error("Final answer transcription failed:", transcribeError);
            if (!isCurrentAttempt()) {
              return;
            }
            /*
             * SPEED FALLBACK: the server transcript was too slow
             * (> TRANSCRIBE_TIMEOUT_MS) or unavailable. If the browser's
             * live transcript caught the answer, use it right away
             * instead of making the candidate repeat the answer.
             */
            const liveFallbackText = collapseLoops(
              String(
                answerText ||
                  answerValueRef.current ||
                  latestSpeechRef.current ||
                  "",
              ).trim(),
            );
            if (liveFallbackText) {
              console.warn(
                "Server transcript too slow/unavailable; using live transcript.",
              );
              finalText = liveFallbackText;
              if (mountedRef.current) {
                setAnswer(liveFallbackText);
              }
              analyseAnswerVoice(
                submittedSessionId,
                blob,
                Number(currentQuestionRef.current?.question_number),
                finalText,
              );
            } else {
            setTranscribing(false);
            setIsListening(false);
            if (interruptionContext && interruptionIsCurrent()) {
              void speakInterruptionRecovery(
                "I couldn't hear that clearly. Please repeat your answer, and I'll return to the interview question.",
                interruptionContext,
              );
            } else {
              processingRef.current = false;
              finishAnswerPendingRef.current = false;
              acceptingSpeechRef.current = false;
              wantListeningRef.current = false;
              answerAttemptGenerationRef.current += 1;
              activeAnswerRequestIdRef.current = createAnswerRequestId();
              answerValueRef.current = "";
              latestSpeechRef.current = "";
              speechBaseRef.current = "";
              userEditedRef.current = false;
              setAnswer("");
              setProcessing(false);
              setTextFallback(true);
              setError(
                "I couldn't transcribe that recording. Your question is unchanged; please retry the microphone or enter your answer.",
              );
            }
            return;
            }
          }
        } else if (!userEditedAtStart) {
          if (isCurrentAttempt()) {
            processingRef.current = false;
            finishAnswerPendingRef.current = false;
            setTranscribing(false);
            setIsListening(false);
            acceptingSpeechRef.current = false;
            wantListeningRef.current = false;
            answerAttemptGenerationRef.current += 1;
            activeAnswerRequestIdRef.current = createAnswerRequestId();
            answerValueRef.current = "";
            latestSpeechRef.current = "";
            speechBaseRef.current = "";
            setAnswer("");
            setProcessing(false);
            setTextFallback(true);
            setError(
              "Your recording could not be finalized. Your question is unchanged; please retry the microphone or enter your answer.",
            );
          }
          return;
        }

        if (mountedRef.current) {
          setTranscribing(false);
          setIsListening(false);
        }
      }

      if (!hasRecordingAtStart && !userEditedAtStart && canRecordAudio()) {
        if (interruptionContext && interruptionIsCurrent()) {
          void speakInterruptionRecovery(
            "I couldn't hear that clearly. Please repeat your answer, and I'll return to the interview question.",
            interruptionContext,
          );
        } else if (isCurrentAttempt()) {
          processingRef.current = false;
          finishAnswerPendingRef.current = false;
          acceptingSpeechRef.current = false;
          wantListeningRef.current = false;
          answerAttemptGenerationRef.current += 1;
          activeAnswerRequestIdRef.current = createAnswerRequestId();
          setAnswer("");
          answerValueRef.current = "";
          latestSpeechRef.current = "";
          speechBaseRef.current = "";
          setProcessing(false);
          setTextFallback(true);
          setError(
            "No complete recording was available. Your question is unchanged; retry the microphone or enter your answer.",
          );
        }
        return;
      }

      if (!isCurrentAttempt()) {
        return;
      }

      const cleanAnswer = resolveFinalAnswerText({
        hasRecordedAudio: hasRecordingAtStart,
        userEdited: userEditedAtStart,
        typedText: answerText,
        serverText: finalText,
        liveText: answerText,
        allowLiveFallback: !canRecordAudio(),
      });

      if (!cleanAnswer) {
        if (interruptionContext) {
          void speakInterruptionRecovery(
            "I couldn't hear that clearly. Please repeat what you need, and I'll return to the interview question.",
            interruptionContext,
          );
          return;
        }

        processingRef.current = false;

        if (mountedRef.current) {
          setProcessing(false);
          setTextFallback(true);
          setError(
            "No speech was recognized. Retry the microphone or enter your answer below.",
          );
        }

        return;
      }

      const question = currentQuestionRef.current;

      if (!question?.id) {
        processingRef.current = false;

        if (mountedRef.current) {
          setProcessing(false);

          setError("Current question is missing.");
        }

        return;
      }

      if (interruptionContext) {
        if (
          !interruptionIsCurrent() ||
          question.id !== interruptionContext.question.id
        ) {
          interruptionContextRef.current = null;
          processingRef.current = false;
          if (mountedRef.current) {
            setProcessing(false);
            setError(
              "The interview question changed before the interruption could be processed. Please continue with the displayed question.",
            );
          }
          return;
        }
      }

      setError("");

      if (recognitionRef.current) {
        try {
          wantListeningRef.current = false;
          recognitionRef.current.stop();
        } catch {}
      }

      try {
        const interruptionGeneration = interruptionContext?.generation ?? null;
        const payload = {
          interview_id: interviewId,

          session_id: submittedSessionId,

          question_id: question.id,

          current_question_id: question.id,

          candidate_answer: cleanAnswer,

          parent_question_id: question.parent_question_id || null,

          is_follow_up: Boolean(question.is_follow_up),

          question_number: question.question_number,

          question_type:
            question.question_type ||
            (question.is_follow_up ? "follow_up" : "main"),
        };

        if (AUDIO_DEBUG) {
          console.info("[audio-debug] submitting final answer", {
            questionId: question.id,
            questionNumber: question.question_number,
            answerWordCount: cleanAnswer.split(/\s+/).length,
          });
        }

        if (!acknowledgementStarted) {
          startInstantAcknowledgement(requestId);
        }
        let response;
        // v114: keep trying for up to a minute when the server / database is
        // reconnecting (the same request id is sent, so it is saved only once)
        const submitStartedAt = Date.now();
        for (let attempt = 0; ; attempt += 1) {
          try {
            response = await api.post(
              "/dialogflow/chat",
              {
                session_id: submittedSessionId,
                text: cleanAnswer,
                parameters: payload,
              },
              {
                headers: { "X-Answer-Request-ID": requestId },
                timeout: 120000,
              },
            );
            break;
          } catch (submitError) {
            const status = submitError?.response?.status;
            const retryable = !status || status >= 500;
            if (
              !retryable ||
              Date.now() - submitStartedAt > 60000 ||
              !mountedRef.current ||
              terminatedRef.current
            ) {
              throw submitError;
            }
            console.warn(
              `Answer submit failed (${status || "network"}), retrying (${attempt + 1})...`,
            );
            await new Promise((resolve) =>
              setTimeout(resolve, Math.min(2000 * (attempt + 1), 6000)),
            );
          }
        }
        if (AUDIO_DEBUG) {
          console.info("[latency] answer submission response received", {
            requestId,
            elapsedMs: Math.round(
              performance.now() - answerSubmissionStartedAtRef.current,
            ),
          });
        }

        if (!isCurrentAttempt() || terminatedRef.current) {
          return;
        }

        if (
          currentSessionIdRef.current !== submittedSessionId ||
          currentQuestionRef.current?.id !== submittedQuestionId ||
          (interruptionGeneration !== null &&
            interruptionContextRef.current?.generation !==
              interruptionGeneration)
        ) {
          if (AUDIO_DEBUG) {
            console.warn("[audio-debug] ignored stale answer response", {
              submittedQuestionId,
              currentQuestionId: currentQuestionRef.current?.id || null,
            });
          }
          return;
        }

        handleDialogflowResponse(response?.data);
      } catch (err) {
        console.error("Answer submission error:", err);

        if (!mountedRef.current || terminatedRef.current) {
          return;
        }

        setError(
          err?.response?.data?.detail ||
            err?.message ||
            "Failed to process answer.",
        );
        setTextFallback(true);

        setProcessing(false);
      }
      } finally {
        const ownsProcessing =
          processingAttemptRef.current === expectedAttempt;
        if (ownsProcessing) {
          processingAttemptRef.current = null;
          processingRef.current = false;
        }

        if (
          ownsProcessing &&
          mountedRef.current &&
          !terminatedRef.current
        ) {
          setProcessing(false);
          setTranscribing(false);
        }
      }
    },
    [
      cancelSpeech,
      interviewId,
      sessionId,
      startInstantAcknowledgement,
      handleDialogflowResponse,
      speakInterruptionRecovery,
    ],
  );

  const finishAnswerAfterSilence = useCallback(async () => {
    if (
      finishAnswerPendingRef.current ||
      processingRef.current ||
      completedRef.current ||
      terminatedRef.current ||
      phaseRef.current !== "question"
    ) {
      return;
    }

    finishAnswerPendingRef.current = true;
    wantListeningRef.current = false;
    setTranscribing(true);
    const flow = bargeInControllerRef.current.getState();
    bargeInControllerRef.current.transition("finalizing", flow.token, {
      armed: false,
    });

    if (mainSilenceTimerRef.current) {
      clearTimeout(mainSilenceTimerRef.current);
      mainSilenceTimerRef.current = null;
    }

    try {
      const recognition = recognitionRef.current;
      if (recognition) {
        await new Promise((resolve) => {
          let settled = false;
          // SPEED: the server transcript is used anyway; do not wait
          // long for the browser's last live result
          const timeout = setTimeout(finish, 400);

          function finish() {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timeout);
            if (recognitionStopResolverRef.current === finish) {
              recognitionStopResolverRef.current = null;
            }
            resolve();
          }

          recognitionStopResolverRef.current = finish;
          try {
            recognition.stop();
          } catch {
            finish();
          }
        });
      }

      const finalTranscript =
        answerValueRef.current || latestSpeechRef.current || "";
      if (!finalTranscript.trim() && !recorderRef.current?.hasRecording()) {
        setTextFallback(true);
        setError(
          "No speech was recognized. Retry the microphone or enter your answer below.",
        );
        return;
      }

      await submitAnswerRef.current?.(finalTranscript);
    } finally {
      finishAnswerPendingRef.current = false;
      if (mountedRef.current && !processingRef.current) {
        setTranscribing(false);
      }
    }
  }, []);

  useEffect(() => {
    finishAfterSilenceRef.current = finishAnswerAfterSilence;
  }, [finishAnswerAfterSilence]);

  submitAnswerRef.current = submitAnswerWithText;

  phaseRef.current = phase;

  answerValueRef.current = answer;

  /*
   * ============================================================
   * FOLLOW-UP YES
   * ============================================================
   */

  const stopFollowUpOffer = () => {
    const prompt = bargeInControllerRef.current.getState();
    if (prompt.promptType !== "follow-up-offer") {
      return;
    }
    bargeInControllerRef.current.invalidate();
    cancelSpeech();
    recorderRef.current?.cancel();
    setRecordingActive(false);
    setInterruptionUnavailable(false);
    wantListeningRef.current = false;
    acceptingSpeechRef.current = false;
    try {
      recognitionRef.current?.stop();
    } catch {}
  };

  const handleFollowUpYes = async () => {
    if (
      processingRef.current ||
      completedRef.current ||
      terminatedRef.current
    ) {
      return;
    }

    const question = currentQuestionRef.current;

    if (!question?.id) {
      setError("Current question is missing.");

      return;
    }

    stopFollowUpOffer();
    processingRef.current = true;

    setProcessing(true);

    setError("");

    try {
      const response = await api.post("/dialogflow/chat", {
        session_id: sessionId,

        text: "yes",

        parameters: {
          session_id: sessionId,

          interview_id: interviewId,

          question_id: question.id,

          current_question_id: question.id,

          candidate_answer: "yes",

          follow_up_confirmation: "yes",
          // FIX: tells the backend this is a YES/NO answer to the
          // follow-up offer, not an answer to the interview question.
          follow_up_confirmation_required: true,

          is_follow_up: false,

          question_number: question.question_number,
        },
      });

      if (!mountedRef.current || terminatedRef.current) {
        return;
      }

      handleDialogflowResponse(response?.data);
    } catch (err) {
      if (mountedRef.current) {
        setError(
          err?.response?.data?.detail ||
            err?.message ||
            "Unable to generate follow-up question.",
        );
      }
    } finally {
      processingRef.current = false;

      if (mountedRef.current && !terminatedRef.current) {
        setProcessing(false);
      }
    }
  };

  /*
   * ============================================================
   * FOLLOW-UP NO
   * ============================================================
   */

  const handleFollowUpNo = async () => {
    if (
      processingRef.current ||
      completedRef.current ||
      terminatedRef.current
    ) {
      return;
    }

    const question = currentQuestionRef.current;

    if (!question?.id) {
      setError("Current question is missing.");

      return;
    }

    stopFollowUpOffer();
    processingRef.current = true;

    setProcessing(true);

    setError("");

    try {
      const response = await api.post("/dialogflow/chat", {
        session_id: sessionId,

        text: "no",

        parameters: {
          session_id: sessionId,

          interview_id: interviewId,

          question_id: question.id,

          current_question_id: question.id,

          candidate_answer: "no",

          follow_up_confirmation: "no",
          // FIX: tells the backend this is a YES/NO answer to the
          // follow-up offer, not an answer to the interview question.
          follow_up_confirmation_required: true,

          is_follow_up: false,

          question_number: question.question_number,
        },
      });

      if (!mountedRef.current || terminatedRef.current) {
        return;
      }

      handleDialogflowResponse(response?.data);
    } catch (err) {
      if (mountedRef.current) {
        setError(
          err?.response?.data?.detail ||
            err?.message ||
            "Unable to move to next question.",
        );
      }
    } finally {
      processingRef.current = false;

      if (mountedRef.current && !terminatedRef.current) {
        setProcessing(false);
      }
    }
  };

  followUpYesRef.current = handleFollowUpYes;

  followUpNoRef.current = handleFollowUpNo;

  /*
   * ============================================================
   * VOICE RECOGNITION
   * ============================================================
   */

  useEffect(() => {
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      // no live preview in this browser, but audio recording + server
      // transcription still works
      setVoiceSupported(canRecordAudio());
      return;
    }

    setVoiceSupported(true);

    const recognition = new SpeechRecognition();
    const recognitionQuestionId = currentQuestionRef.current?.id ?? null;
    const recognitionSessionId = sessionId;
    const isCurrentRecognition = () =>
      recognitionRef.current === recognition &&
      currentSessionIdRef.current === recognitionSessionId &&
      currentQuestionRef.current?.id === recognitionQuestionId;
    const isCurrentRecognitionEvent = (event) => {
      if (!isCurrentRecognition()) {
        return false;
      }
      let eventTimestamp = Number(event?.timeStamp);
      if (!Number.isFinite(eventTimestamp) || eventTimestamp <= 0) {
        return true;
      }
      if (eventTimestamp > 1e12) {
        eventTimestamp -=
          performance.timeOrigin || Date.now() - performance.now();
      }
      return eventTimestamp + 5 >= recognitionAttemptStartedAtRef.current;
    };

    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = "en-US";

    const restartGuard = createRecognitionRestartGuard({
      start: () => recognition.start(),
      isRunning: () => recognitionRunningRef.current,
      isEligible: () =>
        mountedRef.current &&
        wantListeningRef.current &&
        phaseRef.current === "question" &&
        !processingRef.current &&
        !completedRef.current &&
        !terminatedRef.current,
      onStarting: () => {
        recognitionAttemptStartedAtRef.current = performance.now();
      },
      onError: (error) => {
        console.error("Speech recognition restart failed:", error);
      },
    });
    recognitionRestartGuardRef.current = restartGuard;

    recognition.onstart = (event) => {
      if (mountedRef.current && isCurrentRecognitionEvent(event)) {
        restartGuard.onStarted();
        recognitionRunningRef.current = true;
        setIsListening(true);
        setCandidateSpeaking(false);
        setError("");
        setTextFallback(false);
        if (!answerListeningStartedRef.current) {
          answerListeningStartedRef.current = true;
          resetAnswerSilenceTimer();
        }
      }
    };

    recognition.onresult = (event) => {
      if (!isCurrentRecognitionEvent(event)) {
        return;
      }

      let transcript = "";

      for (let i = event.resultIndex; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
      }

      transcript = transcript.trim();

      /*
       * FOLLOW-UP OFFER: the candidate is answering YES / NO,
       * not answering an interview question.
       */
      if (phaseRef.current === "followup-confirmation") {
        const lastChunk = event.results[event.results.length - 1];

        if (
          lastChunk?.isFinal &&
          mountedRef.current &&
          !processingRef.current
        ) {
          const decision = parseYesNo(transcript);

          if (decision === "yes") {
            followUpYesRef.current?.();
          } else if (decision === "no") {
            followUpNoRef.current?.();
          } else {
            speakThenRef.current?.(
              "Sorry, I did not catch that. Please say yes or no.",
              () => startListeningRef.current?.(),
            );
          }
        }

        return;
      }

      /*
       * Keep a live preview and submit after a finalized result
       * has been followed by a short silence. Manual submission
       * remains available for typed or longer answers.
       */
      if (!acceptingSpeechRef.current) {
        return;
      }

      const hasFinalResult =
        event.results[event.results.length - 1]?.isFinal === true;
      let spoken = "";

      for (let i = 0; i < event.results.length; i++) {
        spoken += event.results[i][0].transcript;
      }

      spoken = spoken.trim();

      if (spoken && mountedRef.current) {
        if (
          !hasFinalResult ||
          !SMART_ENDPOINT ||
          lastSpeechActivityAtRef.current === null
        ) {
          noteCandidateSpeechActivity();
        }

        const base = speechBaseRef.current;

        const full = (base ? base + " " + spoken : spoken).trim();

        latestSpeechRef.current = full;
        answerValueRef.current = full;

        setAnswer(full);
        if (hasFinalResult && SMART_ENDPOINT) {
          const finalState = smartEndpointRef.current?.onFinalResult(
            full,
            activeAnswerRequestIdRef.current,
            performance.now(),
            recorderRef.current?.getSpeechDurationMs?.() || null,
          );
          if (finalState) {
            finalResultSeenRef.current = true;
            endpointModeRef.current = finalState.mode;
            smartReasonRef.current = finalState.smartReason;
            lastFinalWordRef.current = finalState.lastFinalWord;
          }
        }
        resetAnswerSilenceTimer();
      }
    };

    recognition.onerror = (event) => {
      if (!isCurrentRecognitionEvent(event)) {
        return;
      }
      restartGuard.onEnded();
      recognitionRunningRef.current = false;

      if (event?.error === "aborted") {
        return;
      }

      if (event?.error === "no-speech") {
        smartReasonRef.current = "recognition_not_running";
        if (RESTART_RECOGNITION_AFTER_NO_SPEECH) {
          restartGuard.schedule();
        }
      }

      console.error("Speech recognition error:", event);

      if (
        event?.error === "not-allowed" ||
        event?.error === "service-not-allowed"
      ) {
        wantListeningRef.current = false;
        recorderRef.current?.cancel();
        setRecordingActive(false);
        setIsListening(false);
        setTextFallback(true);
        setError(
          "Microphone permission was denied. Allow microphone access or enter your answer below.",
        );
      } else if (mountedRef.current) {
        const recordingContinues = Boolean(recorderRef.current?.isActive());
        setRecordingActive(recordingContinues);
        wantListeningRef.current = recordingContinues;
        setTextFallback(!recordingContinues);
        if (recordingContinues) {
          setIsListening(true);
          if (!answerListeningStartedRef.current) {
            answerListeningStartedRef.current = true;
            resetAnswerSilenceTimer();
          }
        } else {
          answerListeningStartedRef.current = false;
          if (mainSilenceTimerRef.current) {
            clearTimeout(mainSilenceTimerRef.current);
            mainSilenceTimerRef.current = null;
          }
        }
        setError(
          recordingContinues
            ? "Speech recognition stopped. Your recording will be submitted automatically after 7 seconds of silence, or enter your answer below."
            : "Speech recognition stopped. Retry the microphone or enter your answer below.",
        );
      }

      if (mountedRef.current) {
        setIsListening(Boolean(recorderRef.current?.isActive()));
        setCandidateSpeaking(false);
      }
      if (candidateSpeakingTimerRef.current) {
        clearTimeout(candidateSpeakingTimerRef.current);
        candidateSpeakingTimerRef.current = null;
      }
    };

    recognition.onend = (event) => {
      if (!isCurrentRecognitionEvent(event)) {
        return;
      }

      restartGuard.onEnded();
      recognitionRunningRef.current = false;
      recognitionStopResolverRef.current?.();

      if (mountedRef.current) {
        setIsListening(false);
      }

      /*
       * Browsers can stop recognition after a short silence.
       * Keep the same answer open until the finalized-result
       * silence timer submits it.
       */
      if (
        mountedRef.current &&
        wantListeningRef.current &&
        phaseRef.current === "question" &&
        !processingRef.current &&
        !completedRef.current &&
        !terminatedRef.current &&
        !speechCancelRef.current &&
        !window.speechSynthesis?.speaking
      ) {
        speechBaseRef.current =
          answerValueRef.current || latestSpeechRef.current || "";
        restartGuard.schedule();
      }

      // Candidate stayed silent during the follow-up offer:
      // listen again a few times.
      if (
        mountedRef.current &&
        phaseRef.current === "followup-confirmation" &&
        !processingRef.current &&
        !terminatedRef.current &&
        !speechCancelRef.current &&
        !window.speechSynthesis?.speaking &&
        confirmRetryRef.current < 4
      ) {
        confirmRetryRef.current += 1;

        if (followUpRecognitionRetryTimerRef.current) {
          clearTimeout(followUpRecognitionRetryTimerRef.current);
        }
        followUpRecognitionRetryTimerRef.current = setTimeout(() => {
          followUpRecognitionRetryTimerRef.current = null;
          if (
            isCurrentRecognition() &&
            mountedRef.current &&
            phaseRef.current === "followup-confirmation" &&
            !processingRef.current
          ) {
            startListeningRef.current?.();
          }
        }, 600);
      }
    };

    recognitionRef.current = recognition;

    return () => {
      if (recognitionRef.current === recognition) {
        recognitionRef.current = null;
      }
      restartGuard.cancel();
      if (recognitionRestartGuardRef.current === restartGuard) {
        recognitionRestartGuardRef.current = null;
      }
      recognitionRunningRef.current = false;
      try {
        recognition.stop();
      } catch {}

      if (candidateSpeakingTimerRef.current) {
        clearTimeout(candidateSpeakingTimerRef.current);
        candidateSpeakingTimerRef.current = null;
      }
      if (followUpRecognitionRetryTimerRef.current) {
        clearTimeout(followUpRecognitionRetryTimerRef.current);
        followUpRecognitionRetryTimerRef.current = null;
      }
    };
  }, [
    currentQuestion?.id,
    noteCandidateSpeechActivity,
    resetAnswerSilenceTimer,
    sessionId,
  ]);

  /*
   * ============================================================
   * START LISTENING
   * ============================================================
   */

  const startListening = async () => {
    const promptState = bargeInControllerRef.current.getState();
    if (
      (!recognitionRef.current && !canRecordAudio()) ||
      (promptState.phase === "speaking" &&
        !promptState.interrupted &&
        (speechCancelRef.current || window.speechSynthesis?.speaking)) ||
      processingRef.current ||
      completedRef.current ||
      terminatedRef.current
    ) {
      return;
    }

    recognitionRestartGuardRef.current?.reset();
    if (recognitionRestartTimerRef.current) {
      clearTimeout(recognitionRestartTimerRef.current);
      recognitionRestartTimerRef.current = null;
    }
    if (followUpRecognitionRetryTimerRef.current) {
      clearTimeout(followUpRecognitionRetryTimerRef.current);
      followUpRecognitionRetryTimerRef.current = null;
    }
    recognitionAttemptStartedAtRef.current = performance.now();

    if (phaseRef.current === "question") {
      prefetchNextMainQuestionAudioRef.current?.();
      answerListeningStartedRef.current = false;
      const preserveInterruptedActivity =
        shouldPreserveInterruptedSpeechActivity(
          promptState,
          currentQuestionRef.current?.id,
        );
      if (!preserveInterruptedActivity) {
        answerSpeechStartedAtRef.current = null;
        lastSpeechActivityAtRef.current = null;
        speechEndAtRef.current = null;
        finalResultSeenRef.current = false;
        smartEndpointRef.current?.reset();
        endpointModeRef.current = "normal";
        smartReasonRef.current = "other";
        lastFinalWordRef.current = "";
      }
      if (speculativeTimerRef.current) {
        clearTimeout(speculativeTimerRef.current);
        speculativeTimerRef.current = null;
      }
      speculativeRef.current?.controller?.abort();
      speculativeRef.current = null;
      answerValueRef.current = "";
      latestSpeechRef.current = "";
      speechBaseRef.current = "";
      setAnswer("");
      if (!activeAnswerRequestIdRef.current) {
        activeAnswerRequestIdRef.current = createAnswerRequestId();
      }
      answerSubmissionStartedAtRef.current = null;
      bargeInControllerRef.current.transition(
        "listening",
        promptState.token,
        { armed: false },
      );
    }

    setError("");
    setCandidateSpeaking(false);
    wantListeningRef.current = phaseRef.current === "question";

    // record the whole answer as audio (accurate transcript later)
    if (phaseRef.current === "question") {
      userEditedRef.current = false;

      if (canRecordAudio()) {
        const recorderOptions = {
          monitorOnly: false,
          vad: ANSWER_VAD_DEFAULTS,
          debugAudio: AUDIO_DEBUG,
          getAudioFlowState: () =>
            bargeInControllerRef.current.getState().phase,
          getQuestionId: () => currentQuestionRef.current?.id || null,
          onVoiceActivity: () => speechActivityRef.current?.(),
          onSpeechEnd: () => {
            if (phaseRef.current === "question" && wantListeningRef.current) {
              speechEndAtRef.current = performance.now();
              if (SMART_ENDPOINT) {
                smartEndpointRef.current?.onVadSilence(speechEndAtRef.current);
                resetAnswerSilenceTimerRef.current?.();
              }
            }
          },
          onStateChange: (active) => {
            if (mountedRef.current) {
              setRecordingActive(active);
            }
          },
          onRecordingInterruption: () => {
            if (mountedRef.current) {
              setRecordingActive(false);
              setError(
                "Microphone recording was interrupted. Processing will continue with the captured speech.",
              );
            }
          },
        };
        const recordingStarted =
          await recorderRef.current.start(recorderOptions);
        setRecordingActive(recordingStarted);

        if (FAST_LISTEN_START && recordingStarted) {
          setError("");
          setTextFallback(false);
          setIsListening(true);
          answerListeningStartedRef.current = true;
          acceptingSpeechRef.current = true;
          speechBaseRef.current = answerValueRef.current || "";
          latestSpeechRef.current = "";
          resetAnswerSilenceTimer();
          if (recognitionRef.current && !recognitionRunningRef.current) {
            recognitionRef.current.continuous =
              phaseRef.current !== "followup-confirmation";
            recognitionRestartGuardRef.current?.startNow();
          }
          return;
        }

        if (!recordingStarted && !recognitionRef.current) {
          setTextFallback(true);
          setError(
            "Microphone recording could not start. Check microphone permission or enter your answer below.",
          );
          return;
        }

        if (!recordingStarted) {
          setTextFallback(true);
          setError(
            "Audio recording is unavailable. You can continue with live speech recognition or enter your answer below.",
          );
        } else if (!recognitionRef.current) {
          setError("");
          setIsListening(true);
          setTextFallback(false);
          answerListeningStartedRef.current = true;
          resetAnswerSilenceTimer();
        } else if (recordingStarted) {
          answerListeningStartedRef.current = true;
          resetAnswerSilenceTimer();
        }
      }
    }

    if (!recognitionRef.current) {
      return;
    }

    speechBaseRef.current = answerValueRef.current || "";

    latestSpeechRef.current = "";

    acceptingSpeechRef.current = true;

    // yes/no follow-up offer needs a short single phrase
    recognitionRef.current.continuous =
      phaseRef.current !== "followup-confirmation";

    try {
      if (phaseRef.current === "question" && recognitionRestartGuardRef.current) {
        recognitionRestartGuardRef.current.startNow();
      } else {
        recognitionRef.current.start();
      }
    } catch (error) {
      // v116: "recognition has already started" = it is ALREADY listening.
      // That is fine - keep going, no error for the candidate.
      if (error?.name === "InvalidStateError") {
        setTextFallback(false);
        setIsListening(true);
        answerListeningStartedRef.current = true;
        resetAnswerSilenceTimer();
        return;
      }
      console.warn("Speech recognition could not start:", error);
      if (recorderRef.current?.isActive()) {
        setTextFallback(false);
        setIsListening(true);
        resetAnswerSilenceTimer();
        setError(
          "Speech recognition could not start. Audio recording is active and will be transcribed automatically.",
        );
      }
    }
  };

  startListeningRef.current = startListening;

  /*
   * ============================================================
   * SPEAK + CALLBACK (voice follow-up offer)
   * ============================================================
   */
  const speakThen = (text, onDone) => {
    try {
      wantListeningRef.current = false;
      recognitionRef.current?.stop();
    } catch {}

    const generation = speechGenerationRef.current;
    const isFollowUpOffer = phaseRef.current === "followup-confirmation";

    void (async () => {
      const armedPrompt = isFollowUpOffer
        ? await armPrompt("follow-up-offer")
        : null;
      if (
        armedPrompt?.stale ||
        (armedPrompt &&
          bargeInControllerRef.current.getState().interrupted)
      ) {
        return;
      }
      await speakText(text);
      if (armedPrompt) {
        bargeInControllerRef.current.disarmPrompt(
          armedPrompt.token,
          "listening",
        );
        setInterruptionUnavailable(false);
        recorderRef.current?.cancel();
        setRecordingActive(false);
      }
        if (
          mountedRef.current &&
          generation === speechGenerationRef.current &&
          !completedRef.current &&
          !terminatedRef.current
        ) {
          onDone?.();
        }
    })().catch((error) => {
      console.error("Follow-up prompt speech failed:", error);
    });
  };

  speakThenRef.current = speakThen;

  /*
   * ============================================================
   * FOLLOW-UP OFFER BY VOICE
   * ============================================================
   * When the backend offers a follow-up, the AI asks out loud,
   * then the microphone starts by itself so the candidate can
   * just say "yes" or "no". Buttons still work.
   */
  useEffect(() => {
    if (phase !== "followup-confirmation") {
      return undefined;
    }

    confirmRetryRef.current = 0;

    let cancelled = false;

    const timer = setTimeout(() => {
      speakThenRef.current?.(
        "Would you like a follow-up question? Please say yes or no.",
        () => {
          if (!cancelled && phaseRef.current === "followup-confirmation") {
            startListeningRef.current?.();
          }
        },
      );
    }, 500);

    return () => {
      cancelled = true;
      clearTimeout(timer);

      try {
        wantListeningRef.current = false;
        recognitionRef.current?.stop();
      } catch {}
    };
  }, [phase]);

  /*
   * ============================================================
   * CAMERA START
   * ============================================================
   *
   * IMPORTANT FIX:
   *
   * Do NOT attach stream to videoRef here.
   *
   * The <video> element exists only after
   * cameraEnabled becomes true.
   *
   * A separate effect below attaches
   * stream -> video.
   * ============================================================
   */

  const startCamera = useCallback(async () => {
    if (completedRef.current || terminatedRef.current) {
      return false;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setError("Camera is not supported by this browser.");

      return false;
    }

    /*
     * Already running
     */
    if (streamRef.current) {
      setCameraEnabled(true);

      return true;
    }

    try {
      console.log("Starting camera...");

      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "user",

          width: {
            ideal: 640,
          },

          height: {
            ideal: 480,
          },

          frameRate: {
            ideal: 30,
            max: 30,
          },
        },

        audio: false,
      });

      if (
        !mountedRef.current ||
        completedRef.current ||
        terminatedRef.current
      ) {
        stream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {}
        });

        return false;
      }

      streamRef.current = stream;

      console.log("Camera stream started:", stream);

      /*
       * IMPORTANT:
       *
       * Video element will be attached
       * by the useEffect below.
       */
      setCameraEnabled(true);

      return true;
    } catch (err) {
      console.error("Camera error:", err);

      setError(
        err?.name === "NotAllowedError"
          ? "Camera permission was denied. Please allow camera access in the browser."
          : err?.name === "NotFoundError"
            ? "No camera was found on this device."
            : "Camera access could not be started.",
      );

      setCameraEnabled(false);

      return false;
    }
  }, []);

  /*
   * ============================================================
   * IMPORTANT CAMERA -> VIDEO ATTACHMENT
   * ============================================================
   *
   * THIS FIXES THE MAIN PROBLEM.
   *
   * React first renders <video> after
   * cameraEnabled becomes true.
   *
   * Then this effect gets the real videoRef
   * and attaches the already-running camera stream.
   */

  useEffect(() => {
    if (!cameraEnabled) {
      return;
    }

    const video = videoRef.current;

    const stream = streamRef.current;

    if (!video) {
      console.warn("Video element not ready yet.");

      return;
    }

    if (!stream) {
      console.warn("Camera stream not available.");

      return;
    }

    console.log("Attaching camera stream to video element...");

    if (video.srcObject !== stream) {
      video.srcObject = stream;
    }

    const playVideo = async () => {
      try {
        await video.play();

        console.log("Camera video playback started.");
      } catch (err) {
        console.warn("Video playback failed:", err);
      }
    };

    /*
     * Sometimes metadata needs to load
     * before play().
     */
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      playVideo();
    } else {
      const handleLoadedMetadata = () => {
        playVideo();
      };

      video.addEventListener("loadedmetadata", handleLoadedMetadata, {
        once: true,
      });

      return () => {
        video.removeEventListener("loadedmetadata", handleLoadedMetadata);
      };
    }
  }, [cameraEnabled, phase]);

  /*
   * ============================================================
   * CAMERA OFF
   * ============================================================
   */

  const disableCamera = useCallback(() => {
    console.log("Disabling camera...");

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {}
      });

      streamRef.current = null;
    }

    if (videoRef.current) {
      try {
        videoRef.current.pause();
      } catch {}

      videoRef.current.srcObject = null;
    }

    /*
     * Camera OFF automatically
     * disables Face + Eye/Gaze.
     */

    setCameraEnabled(false);

    setFaceDetectionEnabled(false);

    setEyeGazeEnabled(false);

    setFaceStatus("Face detection OFF");

    setEyeStatus("Eye/Gaze detection OFF");

    /*
     * Stop monitoring loop
     */

    monitoringRunningRef.current = false;

    if (monitoringFrameRef.current) {
      cancelAnimationFrame(monitoringFrameRef.current);

      monitoringFrameRef.current = null;
    }

    noFaceSinceRef.current = null;

    multipleFaceSinceRef.current = null;

    eyesClosedSinceRef.current = null;

    lookingAwaySinceRef.current = null;
  }, []);

  /*
   * ============================================================
   * CAMERA TOGGLE
   * ============================================================
   */

  const toggleCamera = async () => {
    if (cameraEnabled) {
      disableCamera();
      return;
    }

    await startCamera();
  };

  /*
   * ============================================================
   * FACE DETECTION ON
   * ============================================================
   */

  const enableFaceDetection = useCallback(async () => {
    /*
     * Camera required
     */
    if (!cameraEnabled) {
      const started = await startCamera();

      if (!started) {
        return;
      }
    }

    /*
     * MediaPipe will initialize
     * through the effect below.
     */

    setFaceDetectionEnabled(true);

    setFaceStatus("Starting face detection...");
  }, [cameraEnabled, startCamera]);

  /*
   * ============================================================
   * FACE DETECTION OFF
   * ============================================================
   */

  const disableFaceDetection = useCallback(() => {
    setFaceDetectionEnabled(false);

    /*
     * Eye/Gaze requires face.
     */

    setEyeGazeEnabled(false);

    setFaceStatus("Face detection OFF");

    setEyeStatus("Eye/Gaze detection OFF");

    noFaceSinceRef.current = null;

    multipleFaceSinceRef.current = null;

    eyesClosedSinceRef.current = null;

    lookingAwaySinceRef.current = null;
  }, []);

  /*
   * ============================================================
   * FACE TOGGLE
   * ============================================================
   */

  const toggleFaceDetection = async () => {
    if (faceDetectionEnabled) {
      disableFaceDetection();

      return;
    }

    await enableFaceDetection();
  };

  /*
   * ============================================================
   * EYE / GAZE ON
   * ============================================================
   */

  const enableEyeGaze = useCallback(async () => {
    /*
     * Camera required
     */

    if (!cameraEnabled) {
      const started = await startCamera();

      if (!started) {
        return;
      }
    }

    /*
     * Face required
     */

    if (!faceDetectionEnabled) {
      setFaceDetectionEnabled(true);

      setFaceStatus("Starting face detection...");
    }

    setEyeGazeEnabled(true);

    setEyeStatus("Starting eye/gaze detection...");
  }, [cameraEnabled, faceDetectionEnabled, startCamera]);

  /*
   * ============================================================
   * EYE / GAZE OFF
   * ============================================================
   */

  const disableEyeGaze = useCallback(() => {
    setEyeGazeEnabled(false);

    setEyeStatus("Eye/Gaze detection OFF");

    eyesClosedSinceRef.current = null;

    lookingAwaySinceRef.current = null;
  }, []);

  /*
   * ============================================================
   * EYE / GAZE TOGGLE
   * ============================================================
   */

  const toggleEyeGaze = async () => {
    if (eyeGazeEnabled) {
      disableEyeGaze();

      return;
    }

    await enableEyeGaze();
  };

  /*
   * ============================================================
   * MONITORING POLICY (set by the interviewer)
   * ============================================================
   */

  useEffect(() => {
    let cancelled = false;

    async function loadPolicy() {
      try {
        // A temporary network/server error must not silently
        // switch OFF monitoring the interviewer turned ON, so
        // retry a few times. 401/403/404 are final answers
        // (404 = interviewer never enabled anything).
        const fetchPolicy = async () => {
          let lastError;

          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              return await api.get(`/interviews/${interviewId}/configuration`);
            } catch (err) {
              lastError = err;

              const code = err?.response?.status;

              if (code === 401 || code === 403 || code === 404) {
                throw err;
              }

              await new Promise((resolve) =>
                setTimeout(resolve, 700 * (attempt + 1)),
              );

              if (cancelled) {
                throw err;
              }
            }
          }

          throw lastError;
        };

        const response = await fetchPolicy();

        if (cancelled) {
          return;
        }

        const raw = response.data?.extra_config?.proctoring || {};

        const enabled = Boolean(raw.enabled);

        const face = enabled && Boolean(raw.face);

        const eye = face && Boolean(raw.eye);

        const phone = enabled && Boolean(raw.phone);

        // hand movement monitoring (own switch, needs monitoring ON)
        const hand =
          enabled &&
          raw.hand !== false;

        // YOLO object & person check (own switch, needs monitoring ON)
        const objects =
          enabled &&
          raw.objects !== false;

        // ML eye movement (Random Forest) - own switch, needs monitoring ON
        const eyeML =
          enabled &&
          raw.eye_ml !== false;

        // v104: screen sharing check - own switch, works without the camera
        // (ON unless the server says OFF - same rule as the lobby)
        const screen = raw.screen !== false;

        // v107: full interview video recording (own switches)
        const recording = raw.recording === true;
        const recordingAudio = recording && raw.recording_audio !== false;

        gazeTrackerRef.current?.setLevel(
          raw.gaze_level
        );

        setPolicy({
          loaded: true,
          enabled,
          face,
          eye,
          phone,
          hand,
          objects,
          eyeML,
          screen,
          recording,
          recordingAudio,
        });
      } catch (err) {
        console.warn(
          "Monitoring policy could not be loaded. " +
            "Continuing without monitoring.",
          err,
        );

        if (!cancelled) {
          setPolicy({
            loaded: true,
            enabled: false,
            face: false,
            eye: false,
            phone: false,
            hand: false,
            objects: false,
          });
        }
      }
    }

    loadPolicy();

    return () => {
      cancelled = true;
    };
  }, [interviewId]);

  const startMonitoring = useCallback(async () => {
    if (completedRef.current || terminatedRef.current) {
      return;
    }

    setCameraBlocked(false);

    const started = await startCamera();

    if (started) {
      const cameraLabel =
        streamRef.current?.getVideoTracks?.()[0]?.label || "";
      livenessRef.current?.setCamera(cameraLabel);

      if (livenessRef.current?.snapshot().virtual_camera) {
        api
          .post(`/hiring/sessions/${sessionId}/monitoring-event`, {
            type: "virtual_camera",
            detail: cameraLabel.slice(0, 200),
          })
          .catch((error) => {
            console.warn("Virtual camera event upload failed:", error);
          });
      }
    }

    if (!started) {
      setCameraBlocked(true);

      api
        .post(`/hiring/sessions/${sessionId}/monitoring-event`, {
          type: "camera_denied",
        })
        .catch(() => {});

      return;
    }

    if (policy.face) {
      setFaceDetectionEnabled(true);

      setFaceStatus("Starting face detection...");
    }

    if (policy.eye) {
      setEyeGazeEnabled(true);

      setEyeStatus("Starting eye/gaze detection...");
    }
  }, [policy, sessionId, startCamera]);

  useEffect(() => {
    if (!policy.loaded || !policy.enabled || autoStartedRef.current) {
      return;
    }

    autoStartedRef.current = true;

    startMonitoring();
  }, [policy, startMonitoring]);

  /*
   * ============================================================
   * MEDIAPIPE INITIALIZATION
   * ============================================================
   */

  useEffect(() => {
    const needsFaceModel = faceDetectionEnabled || eyeGazeEnabled;

    if (!needsFaceModel) {
      setMonitoringReady(false);

      /*
       * Stop existing loop
       */

      monitoringRunningRef.current = false;

      if (monitoringFrameRef.current) {
        cancelAnimationFrame(monitoringFrameRef.current);

        monitoringFrameRef.current = null;
      }

      /*
       * Close existing model
       */

      if (faceLandmarkerRef.current) {
        try {
          faceLandmarkerRef.current.close();
        } catch {}

        faceLandmarkerRef.current = null;
      }

      return;
    }

    let cancelled = false;

    async function initializeFaceMonitoring() {
      /*
       * Reuse model
       */

      if (faceLandmarkerRef.current) {
        if (!cancelled) {
          setMonitoringReady(true);
        }

        return;
      }

      try {
        setFaceStatus("Loading face detection...");

        console.log("Loading MediaPipe...");

        // Loaded only now (and only when the interviewer turned
        // monitoring on) - it is a big library.
        const { FaceLandmarker, FilesetResolver } =
          await import("@mediapipe/tasks-vision");

        const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);

        if (cancelled) {
          return;
        }

        console.log("MediaPipe WASM loaded.");

        const faceLandmarker = await FaceLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath:
              "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task",

            /*
             * GPU can fail on some systems.
             * CPU is more compatible.
             */
            delegate: "CPU",
          },

          runningMode: "VIDEO",

          numFaces: 2,

          minFaceDetectionConfidence: 0.5,

          minFacePresenceConfidence: 0.5,

          minTrackingConfidence: 0.5,

          // needed for the "looking down" check
          outputFaceBlendshapes: true,

          outputFacialTransformationMatrixes: false,
        });

        if (cancelled || !mountedRef.current) {
          try {
            faceLandmarker.close();
          } catch {}

          return;
        }

        faceLandmarkerRef.current = faceLandmarker;

        setMonitoringReady(true);

        logMonitoringEventRef.current?.("monitoring_started");

        setFaceStatus("Face detection ready");

        console.log("MediaPipe FaceLandmarker ready.");

        /*
         * Camera should already exist,
         * but make sure it exists.
         */

        if (!streamRef.current) {
          await startCamera();
        }
      } catch (err) {
        console.error("MediaPipe initialization failed:", err);

        if (cancelled || !mountedRef.current) {
          return;
        }

        setMonitoringReady(false);

        setFaceDetectionEnabled(false);

        setEyeGazeEnabled(false);

        setFaceStatus("Face detection unavailable");

        setEyeStatus("Eye/Gaze detection OFF");

        setError(
          "Face detection could not be started. Please check your camera and browser.",
        );
      }
    }

    initializeFaceMonitoring();

    return () => {
      cancelled = true;
    };
  }, [faceDetectionEnabled, eyeGazeEnabled, startCamera]);

  /*
   * ============================================================
   * FACE / EYE PROCESSING LOOP
   * ============================================================
   */

  useEffect(() => {
    /*
     * Required conditions
     */

    if (
      !faceDetectionEnabled ||
      !monitoringReady ||
      !faceLandmarkerRef.current ||
      !cameraEnabled
    ) {
      monitoringRunningRef.current = false;

      if (monitoringFrameRef.current) {
        cancelAnimationFrame(monitoringFrameRef.current);

        monitoringFrameRef.current = null;
      }

      return;
    }

    let cancelled = false;

    const monitor = () => {
      if (
        cancelled ||
        !mountedRef.current ||
        completedRef.current ||
        terminatedRef.current ||
        !faceDetectionEnabled ||
        !cameraEnabled
      ) {
        return;
      }

      // run the heavy detector ~10x/second, not on every frame
      const tickNow = performance.now();

      if (tickNow - lastMonitorTickRef.current < MONITOR_INTERVAL_MS) {
        monitoringFrameRef.current = requestAnimationFrame(monitor);

        return;
      }

      lastMonitorTickRef.current = tickNow;

      const video = videoRef.current;

      const landmarker = faceLandmarkerRef.current;

      /*
       * Video must have actual data
       */

      if (
        !video ||
        !landmarker ||
        video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
      ) {
        monitoringFrameRef.current = requestAnimationFrame(monitor);

        return;
      }

      /*
       * Make sure video is actually playing
       */

      if (video.paused) {
        video.play().catch(() => {});
      }

      try {
        const now = performance.now();

        const result = landmarker.detectForVideo(video, now);

        const faces = result?.faceLandmarks || [];

        livenessRef.current?.sample(now, faces);

        // filled below, then handed to the gaze report
        const pose = faces.length === 1 ? computeHeadPose(faces[0]) : null;

        const gazeFrame = {
          faces: faces.length,
          irisX: null,
          away: false,
          down: false,
          closed: false,
          yaw: pose ? pose.yaw : null,
          pitch: pose ? pose.pitch : null,
          eyeDown: null,
          phone: phoneVisibleRef.current,
        };

        /*
         * ==================================================
         * FACE DETECTION
         * ==================================================
         */

        if (faces.length === 0) {
          setFaceStatus("No face detected");

          if (eyeGazeEnabled) {
            setEyeStatus("Eyes unavailable");
          }

          if (!noFaceSinceRef.current) {
            noFaceSinceRef.current = Date.now();

            logMonitoringEventRef.current?.("face_not_found");
          }

          /*
           * Give detection some time
           * before terminating.
           */
          const duration = Date.now() - noFaceSinceRef.current;

          if (duration >= 3000 && faceDetectionEnabled) {
            flagViolationRef.current?.("no_face_detected");
          }
        } else {
          noFaceSinceRef.current = null;
        }

        /*
         * ==================================================
         * MULTIPLE FACE
         * ==================================================
         */

        if (faces.length > 1) {
          setFaceStatus("Multiple faces detected");

          if (!multipleFaceSinceRef.current) {
            multipleFaceSinceRef.current = Date.now();

            logMonitoringEventRef.current?.("multiple_faces");
          }

          const duration = Date.now() - multipleFaceSinceRef.current;

          if (duration >= 2000 && faceDetectionEnabled) {
            flagViolationRef.current?.("multiple_faces_detected");
          }
        } else {
          multipleFaceSinceRef.current = null;

          if (faces.length === 1) {
            setFaceStatus("Face detected");
          }
        }

        /*
         * ==================================================
         * EYE / GAZE DETECTION
         * ==================================================
         */

        if (eyeGazeEnabled && faces.length === 1) {
          const landmarks = faces[0];

          /*
           * LEFT EYE
           */

          const leftEAR = calculateEyeAspectRatio(
            landmarks[159],
            landmarks[145],
            landmarks[33],
            landmarks[133],
          );

          /*
           * RIGHT EYE
           */

          const rightEAR = calculateEyeAspectRatio(
            landmarks[386],
            landmarks[374],
            landmarks[362],
            landmarks[263],
          );

          const averageEAR = (leftEAR + rightEAR) / 2;

          /*
           * EYE CLOSED
           */

          const eyesClosed = averageEAR < 0.16;

          gazeFrame.closed = eyesClosed;

          if (eyesClosed) {
            setEyeStatus("Eyes closed");

            if (!eyesClosedSinceRef.current) {
              eyesClosedSinceRef.current = Date.now();
              eyesClosedLoggedRef.current = false;
            }

            const duration = Date.now() - eyesClosedSinceRef.current;

            // blinks / thinking with closed eyes are normal: only a
            // long closure is saved for the report
            if (duration >= 3000 && !eyesClosedLoggedRef.current) {
              eyesClosedLoggedRef.current = true;
              logMonitoringEventRef.current?.("eyes_closed");
            }

            if (duration >= 5000 && eyeGazeEnabled) {
              flagViolationRef.current?.("eyes_closed");
            }
          } else {
            eyesClosedSinceRef.current = null;

            setEyeStatus("Eyes open");
          }

          /*
           * IRIS
           */

          const leftIris = landmarks.slice(468, 473);

          const rightIris = landmarks.slice(473, 478);

          const leftGaze = calculateIrisPosition(
            leftIris,
            landmarks[33],
            landmarks[133],
          );

          const rightGaze = calculateIrisPosition(
            rightIris,
            landmarks[362],
            landmarks[263],
          );

          const averageGaze = (leftGaze + rightGaze) / 2;

          gazeFrame.irisX = averageGaze;

          /*
           * Looking away threshold
           */

          const lookingAway = averageGaze < 0.12 || averageGaze > 0.88;

          // gazeFrame.away stays false: the tracker compares against
          // the candidate's own screen range instead of fixed numbers.

          if (lookingAway) {
            setEyeStatus("Looking away");

            // Only the status text changes here. Warnings and the
            // report come from the calibrated gaze tracker (it knows
            // where THIS candidate looks when reading the screen).
            if (!lookingAwaySinceRef.current) {
              lookingAwaySinceRef.current = Date.now();
            }
          } else {
            lookingAwaySinceRef.current = null;

            if (!eyesClosed) {
              setEyeStatus("Eyes focused");
            }
          }
        }

        /*
         * ==================================================
         * LOOKING DOWN (phone / notes below the camera)
         * One long look down, or several short glances
         * ==================================================
         */

        if (eyeGazeEnabled && faces.length === 1) {
          const shapes = result?.faceBlendshapes?.[0]?.categories || [];

          const shapeScore = (name) =>
            shapes.find((s) => s.categoryName === name)?.score || 0;

          const downScore =
            (shapeScore("eyeLookDownLeft") + shapeScore("eyeLookDownRight")) /
            2;

          const blinkScore =
            (shapeScore("eyeBlinkLeft") + shapeScore("eyeBlinkRight")) / 2;

          gazeFrame.eyeDown = shapes.length > 0 ? downScore : null;

          // Learn this candidate's normal eye angle while they read
          // the screen (laptop cameras sit above the screen, so the
          // eyes are always a little "down").
          const baseline = downBaselineRef.current;

          if (
            baseline.value === null &&
            shapes.length > 0 &&
            blinkScore < 0.6
          ) {
            const t = Date.now();

            if (!baseline.startedAt) {
              baseline.startedAt = t;
            }

            baseline.samples.push(downScore);

            if (
              t - baseline.startedAt >= LOOK_DOWN_CALIBRATION_MS &&
              baseline.samples.length >= 10
            ) {
              baseline.value =
                baseline.samples.reduce((a, b) => a + b, 0) /
                baseline.samples.length;
            }
          }

          const downThreshold = Math.min(
            0.85,
            Math.max(LOOK_DOWN_SCORE, (baseline.value ?? 0) + LOOK_DOWN_MARGIN),
          );

          // blinking also raises the "down" score, so ignore it
          const lookingDown =
            shapes.length > 0 &&
            baseline.value !== null &&
            downScore >= downThreshold &&
            blinkScore < 0.6;

          gazeFrame.down = lookingDown;

          if (lookingDown) {
            setEyeStatus("Looking down");

            const nowMs = Date.now();

            if (!lookDownSinceRef.current) {
              lookDownSinceRef.current = nowMs;
            }

            const downFor = nowMs - lookDownSinceRef.current;

            if (
              downFor >= LOOK_DOWN_EPISODE_MS &&
              !lookDownCountedRef.current
            ) {
              lookDownCountedRef.current = true;

              logMonitoringEventRef.current?.("looking_down");

              // tell the candidate right away (warning only,
              // the event above is already saved for the interviewer)
              flagViolationRef.current?.("looking_down", { noticeOnly: true });

              const recent = downEpisodesRef.current.filter(
                (at) => nowMs - at < LOOK_DOWN_REPEAT_WINDOW_MS,
              );

              recent.push(nowMs);

              downEpisodesRef.current = recent;

              if (recent.length >= LOOK_DOWN_REPEAT_COUNT) {
                flagViolationRef.current?.("repeated_looking_down");
              }
            }

            if (downFor >= LOOK_DOWN_TERMINATE_MS) {
              flagViolationRef.current?.("looking_down");
            }
          } else {
            lookDownSinceRef.current = null;

            lookDownCountedRef.current = false;
          }
        } else {
          lookDownSinceRef.current = null;

          lookDownCountedRef.current = false;
        }

        // per-question eye numbers for the interviewer report
        if (eyeGazeEnabled) {
          const gz = gazeTrackerRef.current?.sample(
            performance.now(),
            gazeAnsweringRef.current,
            gazeFrame,
          );

          if (!gazeTrackerRef.current.debug.calibrated) {
            setEyeStatus(
              "Learning your normal: look at the screen (not the camera)",
            );
          }

          if (gz?.off && gz.offFor >= 4000) {
            captureEvidenceRef.current?.("looking_off");
          }

          const sweeps = gazeTrackerRef.current?.currentSweeps || 0;
          if (
            gazeAnsweringRef.current &&
            sweeps > (lastSweepsRef.current || 0)
          ) {
            captureEvidenceRef.current?.("reading");
          }
          lastSweepsRef.current = sweeps;

          // tell the candidate when they keep looking away while answering
          if (gz && gz.off && gz.offFor >= GAZE_CONFIG.warnAfterMs) {
            logMonitoringEventRef.current?.("looking_away");

            flagViolationRef.current?.("looking_away", { noticeOnly: true });
          }

          if (gazeDebugOn && gazeDebugRef.current) {
            const d = gazeTrackerRef.current.debug;

            gazeDebugRef.current.textContent =
              (d.calibrated
                ? "READY"
                : `LEARNING YOUR NORMAL ${Math.round(d.calibrationProgress * 100)}% (look at the screen)`) +
              `\nanswering: ${d.answering}` +
              `\nOFF SCREEN: ${d.off ? "YES - " + d.reason : "no"}` +
              `\nlevel: ${d.level}` +
              `\nhead turn : ${d.yawDev.toFixed(3)}  (limit ${(d.limits.yaw || 0).toFixed(3)})` +
              `\nhead down : ${d.pitchDev.toFixed(3)}  (limit ${(d.limits.pitchDown || 0).toFixed(3)})` +
              `\neyes down : ${d.eyeDownDev.toFixed(3)}  (limit ${(d.limits.eyeDown || 0).toFixed(3)})` +
              `\neyes side : ${d.irisDev.toFixed(3)}  (limit ${(d.limits.iris || 0).toFixed(3)})` +
              `\nphone seen: ${d.phone}`;
          }
        }

        /*
         * Eye OFF
         */

        if (!eyeGazeEnabled) {
          eyesClosedSinceRef.current = null;

          lookingAwaySinceRef.current = null;

          setEyeStatus("Eye/Gaze detection OFF");
        }
      } catch (err) {
        console.error("Face monitoring frame error:", err);
      }

      monitoringFrameRef.current = requestAnimationFrame(monitor);
    };

    monitoringRunningRef.current = true;

    monitoringFrameRef.current = requestAnimationFrame(monitor);

    return () => {
      cancelled = true;

      if (monitoringFrameRef.current) {
        cancelAnimationFrame(monitoringFrameRef.current);

        monitoringFrameRef.current = null;
      }

      monitoringRunningRef.current = false;

      noFaceSinceRef.current = null;

      multipleFaceSinceRef.current = null;

      eyesClosedSinceRef.current = null;

      lookingAwaySinceRef.current = null;

      lookDownSinceRef.current = null;

      lookDownCountedRef.current = false;
    };
  }, [cameraEnabled, faceDetectionEnabled, eyeGazeEnabled, monitoringReady]);

  /*
   * ============================================================
   * HAND MOVEMENT MONITORING
   * ============================================================
   *
   * Runs when monitoring is ON and "Hand movement monitoring" is
   * on. 5 checks a second with MediaPipe Hand Landmarker; patterns
   * (hand at the face, repeated back-and-forth, hands going down
   * out of the picture) become monitoring events with a photo.
   */

  const [
    handStatus,
    setHandStatus,
  ] = useState(
    "Hand monitoring OFF"
  );

  useEffect(() => {
    if (!policy.hand) {
      setHandStatus(
        "Hand monitoring OFF"
      );
      return undefined;
    }

    if (!cameraEnabled) {
      setHandStatus(
        "Waiting for camera..."
      );
      return undefined;
    }

    let cancelled = false;
    let timer = null;
    let landmarker = null;
    // arm / elbow / shoulder movement (pose), like the Live Interview Guard
    let pose = null;
    let poseTick = 0;
    let lastPose = null;
    const armAnalyzer = createHandAnalyzer({
      onEvent: (type, info) => {
        if (ARM_EVENT_TYPES.has(type)) {
          logMonitoringEventRef.current?.(
            "arm_movement",
            `${HAND_EVENT_TEXT[type] || type}${info?.detail ? ` (${info.detail})` : ""}`
          );
          setHandStatus("Arm / elbow moving");
        }
      },
    });

    const check = () => {
      if (
        cancelled ||
        !mountedRef.current ||
        completedRef.current ||
        terminatedRef.current
      ) {
        return;
      }

      const video =
        videoRef.current;

      if (
        !landmarker ||
        !video ||
        video.readyState <
          HTMLMediaElement.HAVE_CURRENT_DATA
      ) {
        return;
      }

      try {
        const now =
          performance.now();

        const result =
          landmarker.detectForVideo(
            video,
            now
          );

        // pose every 2nd frame (~2.5 / s): shoulders, elbows, wrists
        poseTick += 1;
        if (pose && poseTick % 2 === 0) {
          try {
            lastPose =
              pose.detectForVideo(video, now + 1)?.landmarks?.[0] || null;
          } catch {
            lastPose = null;
          }
        }
        armAnalyzer.process(
          now,
          result?.landmarks || [],
          result?.handedness || [],
          lastPose
        );

        const live =
          handTrackerRef.current?.sample(
            now,
            result?.landmarks || [],
            result?.handedness || [],
            faceBoxRef.current
          );

        if (live) {
          setHandStatus(
            live.hands === 0
              ? "No hands in view"
              : live.nearFace
              ? "Hand near face"
              : live.moving
              ? `Hand moving ${live.direction || ""}`.trim()
              : `${live.hands} hand(s) still`
          );
        }
      } catch (err) {
        console.error(
          "Hand monitoring frame error:",
          err
        );
      }
    };

    async function startHandMonitoring() {
      try {
        setHandStatus(
          "Loading hand monitoring..."
        );

        const {
          HandLandmarker,
          FilesetResolver,
        } = await import(
          "@mediapipe/tasks-vision"
        );

        const vision =
          await FilesetResolver.forVisionTasks(
            MEDIAPIPE_WASM_URL
          );

        if (cancelled) {
          return;
        }

        landmarker =
          await HandLandmarker.createFromOptions(
            vision,
            {
              baseOptions: {
                modelAssetPath:
                  HAND_MODEL_URL,
                delegate: "CPU",
              },
              runningMode: "VIDEO",
              numHands: 2,
              minHandDetectionConfidence: 0.5,
              minHandPresenceConfidence: 0.5,
              minTrackingConfidence: 0.5,
            }
          );

        if (cancelled) {
          landmarker.close();
          landmarker = null;
          return;
        }

        // arm / elbow monitoring needs the pose model (optional: hands go on without it)
        try {
          const { PoseLandmarker } = await import("@mediapipe/tasks-vision");
          pose = await PoseLandmarker.createFromOptions(vision, {
            baseOptions: { modelAssetPath: POSE_MODEL_URL, delegate: "CPU" },
            runningMode: "VIDEO",
            numPoses: 1,
          });
          if (cancelled) {
            pose.close();
            pose = null;
          }
        } catch (err) {
          console.warn("Arm monitoring (pose) could not start:", err);
          pose = null;
        }

        setHandStatus(
          "Hand monitoring active"
        );

        timer = setInterval(
          check,
          200
        );
      } catch (err) {
        // never stops the interview
        console.warn(
          "Hand monitoring could not start:",
          err
        );
        setHandStatus(
          "Hand monitoring unavailable"
        );
      }
    }

    startHandMonitoring();

    return () => {
      cancelled = true;
      if (timer) {
        clearInterval(timer);
      }
      try {
        landmarker?.close();
        pose?.close();
      } catch {
        /* ignore */
      }
      landmarker = null;
      pose = null;
    };
  }, [
    policy.hand,
    cameraEnabled,
  ]);

  /*
   * ============================================================
   * ML EYE MOVEMENT (Random Forest, from ML_Eye_Movement_RF)
   * ============================================================
   * 1) 25 dots: the candidate looks at each one; 22 eye features + the dot's
   *    X / Y (cm) are sent to the server, which trains the candidate's own
   *    Random Forest classifier (9 directions) + regressor (X / Y cm).
   * 2) live: the features of every frame go to the server once a second;
   *    it predicts the direction + X / Y and runs the repeated reading
   *    tracker. A MATCH (same spot again within 2 cm) = event + photo.
   * Never stops the interview: any failure just switches this part off.
   */
  useEffect(() => {
    const em = eyeMLRef.current;
    if (!policy.eyeML || !cameraEnabled || !sessionId || !currentQuestion || em.phase !== "off") {
      return undefined;
    }
    // v88: the run is NOT cancelled when the question changes (that left the screen stuck on
    // "preparing your interview" and stopped the live frames after Q1); only when the page closes.
    em.cancelled = false;
    let timer = null;
    let countdown = null;
    const isCancelled = () => !!em.cancelled;
    const run = async () => {
      em.phase = "calibrating";
      const samples = [];
      try {
        await eyeSleep(1500);
        for (let i = 0; i < EYE_ML_DOTS.length && !isCancelled() && !em.skip; i += 1) {
          const d = EYE_ML_DOTS[i];
          setEyeCal({ ...d, i: i + 1, n: EYE_ML_DOTS.length });
          await eyeSleep(900); // the eyes land on the dot
          const x = (d.fx - 0.5) * EYE_ML_SCREEN.w;
          const y = (d.fy - 0.5) * EYE_ML_SCREEN.h;
          em.collect = (f) => samples.push({ f, x, y, target: i });
          await eyeSleep(650);
          em.collect = null;
        }
        if (isCancelled() || em.skip) {
          setEyeCal(null);
          em.phase = "failed";
          em.why = em.skip ? "the candidate skipped the 25-dot eye calibration" : "the calibration was interrupted";
          return;
        }
        if (samples.length < 40) {
          setEyeCal(null);
          em.phase = "failed";
          em.why = `only ${samples.length} clear eye frames during the 25 dots (face / light / glasses?)`;
          return;
        }
        // v88: at most 10 s on this screen (countdown), then the interview page opens on its own;
        // the model keeps training in the background and switches on when it is ready.
        let left = 10;
        setEyeCal({ training: true, left });
        countdown = setInterval(() => {
          left -= 1;
          if (left <= 0 || isCancelled() || em.calHidden) {
            clearInterval(countdown);
            countdown = null;
            setEyeCal(null);
          } else {
            setEyeCal({ training: true, left });
          }
        }, 1000);
        const res = await api.post(
          `/hiring/sessions/${sessionId}/eye-ml/train`,
          { samples, screen_w: EYE_ML_SCREEN.w, screen_h: EYE_ML_SCREEN.h },
          { timeout: 90000 }
        );
        if (countdown) {
          clearInterval(countdown);
          countdown = null;
        }
        setEyeCal(null);
        if (isCancelled() || !res.data?.enabled || !res.data?.ok) {
          em.phase = "failed";
          em.why = res.data?.reason || "the server could not train the model";
          return;
        }
        em.phase = "live";
        em.queue = [];
        timer = em.timer = setInterval(async () => {
          if (em.sending) return;
          const done = completedRef.current || terminatedRef.current;
          const frames = em.queue.splice(0, em.queue.length);
          if (!frames.length && !done) return;
          em.sending = true;
          em.calls += 1;
          try {
            const r2 = await api.post(
              `/hiring/sessions/${sessionId}/eye-ml/frames`,
              { frames, summary: done || em.calls % 15 === 0 },
              { timeout: 20000 }
            );
            if ((r2.data?.matches || []).length) {
              captureEvidenceRef.current?.("reading_repeat");
            }
          } catch {
            /* next time */
          } finally {
            em.sending = false;
          }
          if (done) {
            clearInterval(timer);
            em.phase = "done";
          }
        }, 1000);
      } catch (err) {
        if (countdown) {
          clearInterval(countdown);
          countdown = null;
        }
        setEyeCal(null);
        em.phase = "failed";
        em.why = `server not reachable for the eye model (${err?.response?.status || err?.message || "error"})`;
      }
    };
    run();
    return undefined; // stopped only when the page closes (effect below)
  }, [policy.eyeML, cameraEnabled, sessionId, currentQuestion]);

  useEffect(() => () => {
    const em = eyeMLRef.current;
    em.cancelled = true;
    if (em.timer) clearInterval(em.timer);
  }, []);

  /*
   * ============================================================
   * OBJECT & PERSON CHECK (YOLOv8 on the server)
   * ============================================================
   * From the AI_CHEATING_DETECTION project. Every 2 s one camera
   * picture goes to the server, which finds a phone, an extra
   * person, a book / second laptop / second screen and saves the
   * event + a photo with the boxes. Never stops the interview.
   */
  const [
    objectStatus,
    setObjectStatus,
  ] = useState("Object check OFF");

  /*
   * v104: SCREEN SHARING CHECK. The interviewer's switch makes the candidate
   * share the ENTIRE screen; an overlay waits until they do (and again if
   * they stop). Every ~12 s a screenshot is checked by the AI on the server.
   */
  const screenShare = useScreenShare({
    required: policy.loaded && policy.screen,
    sessionId,
    stopped:
      phase === "completed" ||
      phase === "terminated" ||
      phase === "error",
    getQuestion: () => gazeTrackerRef.current?.currentQuestion || null,
  });

  /*
   * v107: FULL INTERVIEW VIDEO RECORDING. Starts when the interview
   * starts, uses the monitoring camera, follows the interviewer's
   * pause / resume / end controls, and is finalised at the end.
   */
  const [endedByInterviewer, setEndedByInterviewer] = useState(false);
  const terminateRef = useRef(null);
  const recording = useInterviewRecording({
    enabled: policy.loaded && policy.recording,
    audio: policy.recordingAudio,
    sessionId,
    active:
      ready &&
      !["warmup", "error", "completed", "terminated"].includes(phase),
    ended:
      phase === "completed" ||
      phase === "terminated" ||
      phase === "error",
    getCameraStream: () => streamRef.current,
    onEndedByInterviewer: () => {
      setEndedByInterviewer(true);
      terminateRef.current?.("ended_by_interviewer");
    },
  });
  terminateRef.current = terminateInterview;

  useEffect(() => {
    if (!policy.objects || !sessionId) {
      setObjectStatus("Object check OFF");
      return undefined;
    }
    if (!cameraEnabled) {
      setObjectStatus("Waiting for camera...");
      return undefined;
    }
    let cancelled = false;
    let busy = false;
    let off = false;
    const canvas = document.createElement("canvas");
    const tick = async () => {
      const video = videoRef.current;
      if (
        cancelled || busy || off ||
        completedRef.current || terminatedRef.current ||
        !video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth
      ) {
        return;
      }
      busy = true;
      try {
        const w = Math.min(640, video.videoWidth);
        const h = Math.round((video.videoHeight * w) / video.videoWidth);
        canvas.width = w;
        canvas.height = h;
        canvas.getContext("2d").drawImage(video, 0, 0, w, h);
        const dbg = gazeTrackerRef.current?.debug || {};
        const look = dbg.off ? (/down/i.test(dbg.reason || "") ? "down" : "away") : "forward";
        const res = await api.post(
          `/hiring/sessions/${sessionId}/object-check`,
          {
            image: canvas.toDataURL("image/jpeg", 0.7),
            look,
            question: gazeTrackerRef.current?.currentQuestion || null,
          },
          { timeout: 15000 },
        );
        const d = res.data || {};
        if (cancelled) return;
        if (!d.enabled) {
          off = true; // the server has no YOLO package: stop asking
          setObjectStatus("Object check not installed on the server");
          return;
        }
        const names = (d.objects || []).map((o) => o.name).filter((n) => n !== "cell phone");
        setObjectStatus(
          d.alerts?.length
            ? d.alerts.map((a) => a.message).join(" / ")
            : d.phones
            ? "Phone in view"
            : d.persons > 1
            ? `${d.persons} persons in view`
            : names.length
            ? `Seen: ${[...new Set(names)].join(", ")}`
            : "Clear"
        );
      } catch {
        // network / server busy: try again next time
      } finally {
        busy = false;
      }
    };
    setObjectStatus("Object check active");
    const timer = setInterval(tick, 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [policy.objects, cameraEnabled, sessionId]);

  /*
   * ============================================================
   * PHONE DETECTION
   * ============================================================
   *
   * Runs only when the interviewer turned "Phone detection" on.
   * Independent of face detection: it only needs the camera.
   * The model is loaded lazily, so interviews without phone
   * detection never download it.
   */

  useEffect(() => {
    if (!policy.phone) {
      setPhoneStatus("Phone detection OFF");

      return;
    }

    if (!cameraEnabled) {
      setPhoneStatus("Waiting for camera...");

      return;
    }

    let cancelled = false;
    let timer = null;
    let detector = null;

    const check = () => {
      if (
        cancelled ||
        !mountedRef.current ||
        completedRef.current ||
        terminatedRef.current
      ) {
        return;
      }

      const video = videoRef.current;

      if (
        !detector ||
        !video ||
        video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
      ) {
        return;
      }

      try {
        const result = detector.detectForVideo(video, performance.now());

        const found = (result?.detections || []).some((d) =>
          (d.categories || []).some(
            (cat) =>
              cat.categoryName === "cell phone" &&
              cat.score >= PHONE_SCORE_THRESHOLD,
          ),
        );

        phoneVisibleRef.current = found;

        const nowMs = Date.now();

        if (found) {
          phoneLastSeenRef.current = nowMs;

          if (!phoneSinceRef.current) {
            phoneSinceRef.current = nowMs;

            logMonitoringEventRef.current?.("phone_detected");
          }

          setPhoneStatus("Phone detected");

          if (nowMs - phoneSinceRef.current >= PHONE_TERMINATE_MS) {
            flagViolationRef.current?.("phone_detected");
          }
        } else if (
          phoneSinceRef.current &&
          nowMs - phoneLastSeenRef.current > PHONE_GRACE_MS
        ) {
          phoneSinceRef.current = null;

          setPhoneStatus("No phone detected");
        } else if (!phoneSinceRef.current) {
          setPhoneStatus("No phone detected");
        }
      } catch (err) {
        console.error("Phone detection frame error:", err);
      }
    };

    async function startPhoneDetection() {
      try {
        setPhoneStatus("Loading phone detection...");

        const { ObjectDetector, FilesetResolver } =
          await import("@mediapipe/tasks-vision");

        const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);

        if (cancelled) {
          return;
        }

        detector = await ObjectDetector.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: PHONE_MODEL_URL,

            delegate: "CPU",
          },

          runningMode: "VIDEO",

          scoreThreshold: PHONE_SCORE_THRESHOLD,

          maxResults: 5,

          categoryAllowlist: ["cell phone"],
        });

        if (cancelled || !mountedRef.current) {
          try {
            detector.close();
          } catch {}

          detector = null;

          return;
        }

        objectDetectorRef.current = detector;

        setPhoneStatus("No phone detected");

        timer = setInterval(check, PHONE_CHECK_INTERVAL_MS);
      } catch (err) {
        console.error("Phone detection could not start:", err);

        if (!cancelled) {
          setPhoneStatus("Phone detection unavailable");
        }
      }
    }

    startPhoneDetection();

    return () => {
      cancelled = true;

      if (timer) {
        clearInterval(timer);
      }

      if (detector) {
        try {
          detector.close();
        } catch {}
      }

      detector = null;

      objectDetectorRef.current = null;

      phoneSinceRef.current = null;

      phoneLastSeenRef.current = 0;
    };
  }, [policy.phone, cameraEnabled]);

  /*
   * ============================================================
   * FORMAT TIME
   * ============================================================
   */

  const formatTime = (seconds) => {
    const minutes = Math.floor(seconds / 60);

    const secs = seconds % 60;

    return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(
      2,
      "0",
    )}`;
  };

  /*
   * ============================================================
   * LOADING
   * ============================================================
   */

  if (phase === "warmup") {
    const warmupStatus = isSpeaking
      ? "AI SPEAKING"
      : warmupCandidateSpeaking
        ? "SPEAKING"
        : warmupTranscribing
          ? "PROCESSING / TRANSCRIBING"
          : warmupSubmitting
            ? "PROCESSING RESPONSE"
            : warmupListening
              ? "LISTENING"
              : warmupStarted
                ? "READY FOR YOUR RESPONSE"
                : "READY TO BEGIN";

    return (
      <div className="min-h-screen bg-[#f5f7fa] text-navy-900 flex items-center justify-center p-6 relative overflow-hidden font-sans">
        <ScreenShareGate share={screenShare} show />
        <div className="max-w-lg w-full bg-white border border-slate-200/80 p-8 rounded-2xl text-center space-y-5 shadow-[var(--shadow-card-hover)] relative z-10">
          <h1 className="text-2xl font-bold text-slate-900">
            Welcome to your interview
          </h1>

          <div className="text-xs font-bold tracking-widest text-slate-500">
            WARM WELCOME · {warmupStep + 1} OF 3
          </div>

          {warmupCandidateSpeaking && !isSpeaking ? (
            <div
              className="flex flex-col items-center gap-3 py-2"
              role="status"
              aria-live="polite"
            >
              <div className="relative flex h-36 w-36 items-center justify-center">
                <span className="absolute inset-0 rounded-full bg-violet-300/40 animate-ping" />
                <span className="absolute inset-3 rounded-full bg-violet-300/25 shadow-[0_0_45px_16px_rgba(139,92,246,0.28)]" />
                <span className="relative h-24 w-24 rounded-full bg-gradient-to-br from-violet-400 via-violet-600 to-purple-700 shadow-[0_0_32px_12px_rgba(124,58,237,0.45)]" />
              </div>
              <span className="text-sm font-extrabold tracking-[0.35em] text-violet-600">
                SPEAKING
              </span>
            </div>
          ) : (
            <div
              className={`mx-auto flex h-20 w-20 items-center justify-center rounded-full border text-3xl ${
                isSpeaking
                  ? "border-violet-300 bg-violet-50 animate-pulse"
                  : "border-slate-200 bg-slate-50"
              }`}
              aria-hidden="true"
            >
              {isSpeaking ? "🔊" : "🤖"}
            </div>
          )}

          <p
            className="text-sm font-bold text-slate-600"
            role="status"
            aria-live="polite"
          >
            {warmupStatus}
          </p>
          <p className="text-slate-800 font-semibold leading-relaxed">
            {warmupStarted
              ? WARMUP_PROMPTS[warmupStep]
              : "We’ll start with a short conversation before your interview."}
          </p>
          <p className="text-slate-500 text-sm">
            {warmupManualInput
              ? "Voice input is unavailable right now. You can type a reply below."
              : "The interviewer will pause after each prompt and listen to your response."}
          </p>

          {warmupVoiceError && (
            <p className="text-amber-700 text-sm" role="alert">
              {warmupVoiceError}
            </p>
          )}

          {warmupResponse && (
            <p className="text-slate-600 text-sm leading-relaxed">
              {warmupResponse}
            </p>
          )}

          {!warmupStarted ? (
            <button
              type="button"
              onClick={() => void beginWarmup()}
              disabled={warmupStarting}
              className="w-full py-3 rounded-2xl font-bold text-white bg-violet-700 hover:bg-violet-600 transition disabled:cursor-not-allowed disabled:opacity-50"
            >
              {warmupStarting ? "Starting..." : "Start Interview"}
            </button>
          ) : (
            <div className="space-y-3">
              <button
                type="button"
                onClick={toggleWarmupSpeechRecognition}
                disabled={isSpeaking || warmupTranscribing || warmupSubmitting}
                aria-pressed={warmupListening}
                className={`w-full py-3 rounded-2xl font-bold text-white transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  warmupListening
                    ? "bg-rose-700 hover:bg-rose-600"
                    : "bg-violet-700 hover:bg-violet-600"
                }`}
              >
                {warmupListening
                  ? "Stop and process your response"
                  : "Retry microphone listening"}
              </button>

              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void finishWarmup(warmupDraft);
                }}
                className="space-y-3"
              >
                <textarea
                  value={warmupDraft}
                  onChange={(event) => setWarmupDraft(event.target.value)}
                  maxLength={400}
                  rows={3}
                  disabled={
                    isSpeaking ||
                    warmupListening ||
                    warmupTranscribing ||
                    warmupSubmitting
                  }
                  aria-label={`Your response for warm welcome question ${warmupStep + 1}`}
                  placeholder="Or type your reply here"
                  className="w-full resize-none rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-800 placeholder:text-slate-500 focus:border-violet-400 focus:outline-none disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={
                    !warmupDraft.trim() ||
                    isSpeaking ||
                    warmupListening ||
                    warmupTranscribing ||
                    warmupSubmitting
                  }
                  className="w-full py-3 rounded-2xl font-bold text-white bg-brand-600 hover:bg-brand-700 hover:opacity-90 transition disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {warmupTranscribing
                    ? "Transcribing..."
                    : warmupSubmitting
                      ? "Processing response..."
                      : "Send typed reply"}
                </button>
              </form>

              <button
                type="button"
                onClick={() => void replayWarmupPrompt()}
                disabled={
                  isSpeaking ||
                  warmupListening ||
                  warmupTranscribing ||
                  warmupSubmitting
                }
                className="bg-transparent text-xs text-slate-500 underline underline-offset-4 hover:text-slate-900 transition disabled:opacity-50"
              >
                Replay prompt and listen
              </button>
            </div>
          )}

          {warmupVoiceError && !warmupSubmitting && (
            <button
              type="button"
              onClick={continueWithoutWarmup}
              className="bg-transparent text-xs text-slate-500 underline underline-offset-4 hover:text-slate-900 transition"
            >
              Continue to interview without the warm welcome
            </button>
          )}
        </div>
      </div>
    );
  }

  if (phase === "loading") {
    return (
      <div className="min-h-screen bg-white text-slate-800 flex items-center justify-center relative overflow-hidden font-sans">
        <div className="bg-white border border-slate-200 backdrop-blur-2xl p-10 rounded-3xl text-center max-w-sm shadow-2xl relative z-10">
          <div className="w-16 h-16 border-4 border-slate-300 border-t-slate-700 rounded-full animate-spin mx-auto mb-6" />

          <h2 className="text-xl font-bold text-slate-900 mb-2">
            Preparing Session
          </h2>

          <p className="text-xs text-slate-500 font-mono">
            Starting interview...
          </p>

          <p className="text-[10px] text-slate-500 mt-3">
            Camera and monitoring can be enabled from the interview screen.
          </p>
        </div>
      </div>
    );
  }

  /*
   * ============================================================
   * ERROR
   * ============================================================
   */

  if (phase === "error") {
    return (
      <div className="min-h-screen bg-[#f5f7fa] text-navy-900 flex items-center justify-center p-6">
        <div className="max-w-lg w-full bg-white border border-rose-500/30 backdrop-blur-2xl rounded-3xl p-8 shadow-2xl space-y-4">
          <div className="w-12 h-12 bg-rose-500/10 border border-rose-500/20 text-rose-600 rounded-2xl flex items-center justify-center font-bold text-xl">
            ⚠️
          </div>

          <h2 className="text-xl font-bold text-slate-900">Interview Error</h2>

          <p className="text-slate-600 text-sm leading-relaxed">{error}</p>

          <button
            onClick={() => window.location.reload()}
            className="w-full py-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold text-xs transition-all cursor-pointer border border-slate-200"
          >
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  /*
   * ============================================================
   * TERMINATED
   * ============================================================
   */

  if (phase === "terminated") {
    return (
      <div className="min-h-screen bg-[#f5f7fa] text-navy-900 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-rose-500/30 backdrop-blur-2xl p-8 rounded-3xl text-center space-y-4 shadow-2xl">
          <div className="w-16 h-16 bg-rose-500/10 border border-rose-500/30 text-rose-600 rounded-2xl flex items-center justify-center text-3xl mx-auto">
            ⚠
          </div>

          <h1 className="text-2xl font-bold text-slate-900">Interview Ended</h1>

          <p className="text-slate-500 text-sm leading-relaxed">
            {endedByInterviewer
              ? "The interviewer has ended this interview. Thank you for your time."
              : "The interview was ended because the interview monitoring condition was violated."}
          </p>

          <p className="text-xs text-slate-500">
            Please contact the interviewer if you believe this happened by
            mistake.
          </p>
        </div>
      </div>
    );
  }

  /*
   * ============================================================
   * COMPLETED
   * ============================================================
   */

  /*
   * v112: CODING ROUND (CodePad)
   */
  if (phase === "coding") {
    return (
      <>
        <CodingWorkspace
          sessionId={sessionId}
          onDone={onCodingDone}
          onScreenEvidence={(reason, stillAway) => screenShare.captureNow?.(reason, stillAway)}
          topRight={
            policy.recording && recording.state !== "off" ? (
              <span
                className={`rounded-md px-2 py-1 text-[10px] font-bold ${
                  recording.state === "paused" ? "bg-amber-500 text-white" : "bg-slate-900 text-white"
                }`}
              >
                {recording.state === "paused"
                  ? "⏸ REC paused by interviewer"
                  : recording.state === "error"
                    ? "REC unavailable"
                    : `⏺ REC ${formatRecTime(recording.seconds)}`}
              </span>
            ) : null
          }
        />
        {/* the camera stays on (monitoring + recording) */}
        <div className="fixed bottom-4 right-4 z-40 w-44 overflow-hidden rounded-xl border-2 border-white bg-black shadow-2xl">
          <video ref={attachVideo} autoPlay playsInline muted className="h-28 w-full object-cover -scale-x-100" />
        </div>
        {violationNotice && (
          <div className="fixed top-14 left-1/2 z-50 max-w-[92%] -translate-x-1/2 rounded-xl border-2 border-amber-500 bg-amber-100 px-6 py-3 text-center text-lg font-extrabold text-amber-900 shadow-2xl">
            ⚠ {violationNotice}
          </div>
        )}
        <ScreenShareGate share={screenShare} show />
      </>
    );
  }

  if (phase === "completed") {
    return (
      <div className="min-h-screen bg-[#f5f7fa] text-navy-900 flex items-center justify-center p-6 relative overflow-hidden font-sans">
        <div className="max-w-md w-full bg-white border border-emerald-500/30 backdrop-blur-2xl p-8 rounded-3xl text-center space-y-4 shadow-2xl">
          <div className="w-16 h-16 bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 rounded-2xl flex items-center justify-center text-3xl mx-auto">
            ✓
          </div>

          <h1 className="text-2xl font-bold text-slate-900">
            Thank You for the Interview!
          </h1>

          <p className="text-slate-600 text-base font-semibold">
            Your interview is completed.
          </p>

          <p className="text-slate-500 text-sm leading-relaxed">
            Your answers were submitted successfully and will be reviewed by the
            interviewer.
          </p>

          <div className="text-left rounded-2xl border border-slate-200 bg-white p-4 text-sm text-slate-600 space-y-2">
            <p>
              <b className="text-emerald-700">Selected?</b> Our team will
              contact you.
            </p>
            <p>
              <b className="text-slate-800">Not selected?</b> You will receive
              an email.
            </p>
            <p className="text-xs text-slate-500">
              A confirmation email is on its way to you now.
            </p>
          </div>

          <p className="text-sm font-semibold text-slate-700">
            You can close this window now.
          </p>
        </div>
      </div>
    );
  }

  /*
   * ============================================================
   * MAIN UI
   * ============================================================
   */

  const questionText = currentQuestion?.question || "";
  const typing = typedLength < questionText.length;

  const assistantStatus = transcribing
    ? "Processing answer"
    : processing
      ? "Processing answer"
      : isSpeaking
        ? "Speaking"
        : bargeInActive
          ? "Listening to your response"
          : candidateSpeaking
            ? "Listening"
            : isListening || recordingActive
              ? "Listening"
              : phase === "question"
                ? "Ready for your answer"
                : "Ready for the next question";

  const TOTAL_QUESTIONS =
    Number(totalQuestions) > 0 ? Number(totalQuestions) : 5;

  const progress = Math.round(
    (Math.min(Number(questionNumber) || 1, TOTAL_QUESTIONS) / TOTAL_QUESTIONS) *
      100,
  );

  const statusColor = (value, good, bad) =>
    bad ? "text-rose-600" : good ? "text-emerald-600" : "text-slate-500";

  const monitorRows = [
    {
      label: "Camera",
      value: cameraEnabled ? "On" : "Off",
      good: cameraEnabled,
    },
    {
      label: "Face detection",
      value: faceStatus,
      good: faceStatus === "Face detected",
      bad:
        faceStatus === "No face detected" ||
        faceStatus === "Multiple faces detected",
    },
    {
      label: "Eye / eyeball",
      value: eyeStatus,
      good: eyeStatus === "Eyes focused" || eyeStatus === "Eyes open",
      bad:
        eyeStatus === "Looking away" ||
        eyeStatus === "Looking down" ||
        eyeStatus === "Eyes closed",
    },
    ...(policy.phone
      ? [
          {
            label: "Phone",
            value: phoneStatus,
            good: phoneStatus === "No phone detected",
            bad: phoneStatus === "Phone detected",
          },
        ]
      : []),
    ...(policy.objects
      ? [
          {
            label: "Objects",
            value: objectStatus,
            good: objectStatus === "Clear" || objectStatus === "Object check active",
            bad: /Phone|persons|Extra|Book|laptop|screen/i.test(objectStatus),
          },
        ]
      : []),
    ...(policy.hand
      ? [
          {
            label: "Hands",
            value: handStatus,
            good: handStatus === "Hand monitoring active" || /still|No hands/.test(handStatus),
            bad: handStatus === "Hand near face" || handStatus === "Arm / elbow moving",
          },
        ]
      : []),
  ];

  return (
    <div className="min-h-screen bg-[#f5f7fa] text-navy-900 font-sans lg:h-screen lg:overflow-hidden">
      <ScreenShareGate share={screenShare} show={!eyeCal} />
      {/* ML EYE MOVEMENT CALIBRATION: look at each dot (about 35 s) */}
      {eyeCal && (
        <div className="fixed inset-0 z-[60] bg-slate-950">
          {eyeCal.training ? (
            <div className="absolute inset-0 flex items-center justify-center text-white text-lg font-semibold">
              <div className="text-center">
                <div>Eye calibration done - your interview starts in {eyeCal.left ?? 10}...</div>
                <button
                  type="button"
                  onClick={() => {
                    eyeMLRef.current.calHidden = true;
                    setEyeCal(null);
                  }}
                  className="mt-4 rounded-md border border-white/30 px-3 py-1 text-sm font-normal text-white/80 hover:text-white"
                >
                  Start now
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="absolute left-1/2 top-4 -translate-x-1/2 text-center text-white/80 text-sm">
                Eye calibration {eyeCal.i} / {eyeCal.n}: keep your head still and look at the white dot.
                <button
                  type="button"
                  onClick={() => {
                    eyeMLRef.current.skip = true;
                    setEyeCal(null);
                  }}
                  className="ml-3 rounded-md border border-white/30 px-2 py-0.5 text-xs text-white/70 hover:text-white"
                >
                  Skip
                </button>
              </div>
              <div
                className="absolute h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-[0_0_18px_6px_rgba(255,255,255,0.55)]"
                style={{ left: `${eyeCal.fx * 100}%`, top: `${eyeCal.fy * 100}%` }}
              />
            </>
          )}
        </div>
      )}

      {/* CAMERA REQUIRED (only when the interviewer turned monitoring on) */}
      {policy.loaded && policy.enabled && !cameraEnabled && (
        <div className="fixed inset-0 z-50 bg-navy-950/60 backdrop-blur-sm flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-2xl p-8 text-center space-y-4 shadow-2xl">
            <h2 className="text-xl font-bold text-slate-900">
              Camera required
            </h2>

            <p className="text-sm text-slate-500 leading-relaxed">
              {cameraBlocked
                ? "The interviewer requires camera monitoring for this interview. Please allow camera access in your browser, then try again."
                : "Starting your camera. Please allow access if your browser asks."}
            </p>

            {cameraBlocked && (
              <button
                type="button"
                onClick={startMonitoring}
                className="w-full py-3 rounded-xl font-semibold text-white bg-brand-600 hover:bg-brand-700"
              >
                Allow camera and continue
              </button>
            )}
          </div>
        </div>
      )}

      <div className="min-h-screen lg:h-full grid grid-cols-1 lg:grid-cols-[60%_40%]">
        {/* ================= LEFT ================= */}
        <section className="min-h-0 flex flex-col gap-3 p-4 md:p-8 lg:h-full lg:overflow-y-auto">
          {/* LOGO */}
          <div className="h-[56px] shrink-0 rounded-2xl bg-navy-950 px-4 shadow-sm flex items-center justify-between gap-2">
            <span className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-brand-400 to-fuchsia-500 text-white">
                <svg
                  viewBox="0 0 24 24"
                  className="h-4 w-4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                >
                  <path d="M4 12a8 8 0 0 1 16 0" />
                  <path d="M8 12a4 4 0 0 1 8 0" />
                  <circle
                    cx="12"
                    cy="16"
                    r="2.2"
                    fill="currentColor"
                    stroke="none"
                  />
                </svg>
              </span>
              <span className="font-display text-lg font-extrabold tracking-tight text-white">
                VOLK <span className="text-brand-300">Ai</span> HR
              </span>
            </span>
            <span className="hidden sm:inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-medium text-brand-200">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />{" "}
              Secure session
            </span>
          </div>

          {/* VIDEO */}
          <div className="relative flex-none lg:flex-1 min-h-[280px] lg:min-h-[220px] rounded-2xl border border-navy-900 bg-navy-950 shadow-[var(--shadow-card)] overflow-hidden">
            {cameraEnabled ? (
              <video
                ref={attachVideo}
                autoPlay
                playsInline
                muted
                onLoadedMetadata={(event) => {
                  event.currentTarget.play().catch(() => {});
                }}
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full flex items-center justify-center text-slate-500 text-sm">
                Camera is off
              </div>
            )}

            {cameraEnabled && (
              <span className="absolute top-3 left-3 px-2 py-1 rounded-md bg-rose-600 text-white text-[10px] font-bold shadow">
                ● LIVE
              </span>
            )}

            {/* v107: interview video recording status */}
            {policy.recording && recording.state !== "off" && (
              <span
                className={`absolute top-3 left-20 px-2 py-1 rounded-md text-[10px] font-bold shadow ${
                  recording.state === "paused"
                    ? "bg-amber-500 text-white"
                    : recording.state === "error"
                      ? "bg-slate-700 text-white"
                      : "bg-slate-900/80 text-white"
                }`}
                title={recording.error || "This interview is being recorded"}
              >
                {recording.state === "paused"
                  ? "⏸ REC paused by interviewer"
                  : recording.state === "error"
                    ? "REC unavailable"
                    : `⏺ REC ${formatRecTime(recording.seconds)}`}
              </span>
            )}

            {/* warning (interview keeps running) */}
            {violationNotice && (
              <div className="absolute top-4 left-1/2 -translate-x-1/2 z-20 max-w-[92%] px-6 py-4 rounded-xl bg-amber-100 border-2 border-amber-500 text-amber-900 text-2xl md:text-3xl font-extrabold shadow-2xl text-center animate-pulse">
                ⚠ {violationNotice}
              </div>
            )}

            {gazeDebugOn && (
              <pre
                ref={gazeDebugRef}
                className="absolute top-2 left-2 z-30 max-w-[95%] p-2 rounded bg-white/95 border border-slate-200 text-[11px] leading-tight text-emerald-700 whitespace-pre-wrap"
              />
            )}

            {/* RECORDING STATUS */}
            {phase === "question" && (
              <div className="absolute bottom-3 left-3 z-10 flex items-center gap-2">
                <span
                  className={`px-2 py-1 rounded text-[10px] font-bold shadow ${
                    answerRecordingActive
                      ? "bg-rose-600/90 text-white"
                      : "bg-slate-800/80 text-white"
                  }`}
                >
                  {transcribing
                    ? "PROCESSING"
                    : answerRecordingActive
                      ? "● REC"
                      : "MICROPHONE OFF"}
                </span>
              </div>
            )}
          </div>

          {/* INTERVIEWER + MONITORING */}
          <div className="shrink-0 grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-3">
            <div className="rounded-2xl border border-slate-200/80 bg-white shadow-[var(--shadow-card)] p-4 flex flex-col items-center justify-center gap-2">
              <div
                className={`w-14 h-14 rounded-full flex items-center justify-center text-2xl bg-slate-100 border-2 ${
                  isSpeaking
                    ? "border-violet-500 ring-2 ring-violet-200 animate-pulse"
                    : "border-slate-300"
                }`}
              >
                🤖
              </div>
              <div className="text-sm font-bold">AI Interviewer</div>
              <div className="text-[11px] text-slate-500">
                {assistantStatus}
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200/80 bg-white shadow-[var(--shadow-card)] p-4">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">
                Monitoring
              </div>

              <div className="space-y-1.5">
                {monitorRows.map((row) => (
                  <div
                    key={row.label}
                    className="flex items-center justify-between text-xs"
                  >
                    <span className="text-slate-500">{row.label}</span>
                    <span
                      className={`font-semibold ${statusColor(
                        row.value,
                        row.good,
                        row.bad,
                      )}`}
                    >
                      {row.value}
                    </span>
                  </div>
                ))}
              </div>

              {!policy.enabled && (
                <p className="mt-2 text-[10px] text-slate-500 leading-relaxed">
                  Face / eye detection is OFF because the interviewer has not
                  turned monitoring on for this interview.
                </p>
              )}
            </div>
          </div>

          {/* CONTROLS */}
          <div className="shrink-0 rounded-2xl border border-slate-200/80 bg-white shadow-[var(--shadow-card)] px-4 py-3 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              disabled={policy.enabled}
              onClick={toggleCamera}
              className="px-4 py-2 rounded-xl text-sm font-semibold bg-white border border-slate-200 text-navy-800 hover:bg-slate-50 disabled:opacity-60 disabled:cursor-not-allowed"
            >
              📹{" "}
              {cameraEnabled
                ? policy.enabled
                  ? "Video On"
                  : "Stop Video"
                : "Start Video"}
            </button>
          </div>

          {policy.enabled && (
            <p className="shrink-0 text-[10px] text-slate-500 text-center leading-relaxed">
              Keep your face visible, keep phones and notes away, look at the
              screen and stay on this page. Anything unusual is noted in the
              interviewer's report; the interview keeps running.
            </p>
          )}
        </section>

        {/* ================= RIGHT ================= */}
        <section className="h-[80vh] min-h-[560px] lg:h-full lg:min-h-0 flex flex-col border-l border-slate-200 bg-white/60">
          <div className="h-[64px] shrink-0 flex items-center justify-between px-5">
            <h1 className="flex items-center gap-2.5 text-lg font-bold text-navy-900">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-50 text-base">
                🤖
              </span>
              AI Interview Assistant
            </h1>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 ring-1 ring-emerald-100">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />{" "}
              Live
            </span>
          </div>

          <div className="flex-1 min-h-0 mx-5 mb-5 rounded-2xl border border-slate-200/80 bg-white shadow-[var(--shadow-card)] flex flex-col p-4 gap-3">
            {introText && phase === "intro" && !currentQuestion && (
              <section className="shrink-0 max-h-32 overflow-y-auto rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
                <h2 className="mb-1 text-xs font-bold uppercase tracking-wide text-slate-600">
                  Company introduction
                </h2>
                <p className="text-sm leading-relaxed text-slate-700">
                  {introText}
                </p>
              </section>
            )}

            {/* progress */}
            <div className="shrink-0 flex items-center gap-3 text-xs text-slate-500">
              <span>
                Question{" "}
                {Math.min(Number(questionNumber) || 1, TOTAL_QUESTIONS)} of{" "}
                {TOTAL_QUESTIONS}
              </span>
              <div className="flex-1 h-1.5 rounded-full bg-slate-100 overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-brand-400 to-fuchsia-500 transition-all duration-500"
                  style={{ width: `${progress}%` }}
                />
              </div>
              <span className="font-mono">⏱ {formatTime(elapsedSeconds)}</span>
            </div>

            {/* current question (text appears with the voice) */}
            <div className="shrink-0 min-h-[96px] rounded-2xl border border-brand-100 bg-brand-50/50 px-5 py-4 text-center text-[15px] font-medium leading-relaxed text-navy-900">
              {currentQuestion?.is_follow_up && (
                <div className="text-[10px] font-bold uppercase tracking-wider text-amber-600 mb-1">
                  Follow-up question
                </div>
              )}
              {currentQuestion
                ? `${questionText.slice(0, typedLength)}${typing ? "▍" : ""}`
                : phase === "intro"
                  ? "Your interview is starting."
                  : "Preparing your first question..."}
            </div>

            {/* interview status */}
            <div className="shrink-0 flex justify-end items-center gap-2">
              {candidateSpeaking && !isSpeaking && (
                <div
                  className="flex items-center gap-2"
                  role="status"
                  aria-live="polite"
                >
                  <span className="relative flex h-9 w-9 items-center justify-center">
                    <span className="absolute inset-0 rounded-full bg-violet-300/50 animate-ping" />
                    <span className="relative h-6 w-6 rounded-full bg-gradient-to-br from-violet-400 to-purple-700 shadow-[0_0_18px_6px_rgba(124,58,237,0.45)]" />
                  </span>
                  <span className="text-[11px] font-extrabold tracking-[0.2em] text-violet-600">
                    SPEAKING
                  </span>
                </div>
              )}
              <span
                className={`px-4 py-2 rounded-xl border text-sm font-semibold ${
                  isSpeaking
                    ? "bg-violet-50 border-violet-200 text-violet-700"
                    : answerRecordingActive
                      ? "bg-emerald-50 border-emerald-200 text-emerald-700"
                      : "bg-slate-50 border-slate-200 text-slate-700"
                }`}
              >
                {assistantStatus}
              </span>
            </div>

            <section className="flex-1 min-h-0 overflow-y-auto rounded-xl border border-slate-200 bg-white p-3">
              <h3 className="mb-2 text-sm font-bold text-slate-700">
                {textFallback || !voiceSupported
                  ? "Text answer fallback"
                  : "Live transcript"}
              </h3>
              {(textFallback || !voiceSupported) && phase === "question" ? (
                <textarea
                  id="candidate-answer"
                  value={answer}
                  onChange={(event) => {
                    userEditedRef.current = true;
                    latestSpeechRef.current = event.target.value;
                    setAnswer(event.target.value);
                  }}
                  onPaste={(event) => {
                    // Human or AI check: pasted text is flagged for the
                    // interviewer (short pastes like a word are ignored)
                    const pasted =
                      event.clipboardData?.getData("text") || "";
                    if (pasted.trim().split(/\s+/).length >= 8) {
                      logMonitoringEventRef.current?.("answer_pasted");
                    }
                  }}
                  disabled={processing || transcribing}
                  rows={4}
                  placeholder="Enter your answer if voice input is unavailable."
                  className="min-h-24 w-full resize-y rounded-xl bg-slate-50 border border-slate-200 px-4 py-3 focus:border-brand-400 focus:ring-4 focus:ring-brand-100 outline-none text-sm placeholder-slate-500 disabled:opacity-70"
                />
              ) : (
                <p className="min-h-20 whitespace-pre-wrap text-sm leading-relaxed text-slate-700">
                  {answer ||
                    (answerRecordingActive
                      ? "Listening for your answer..."
                      : "Your recognized answer will appear here.")}
                </p>
              )}
            </section>

            {interruptionUnavailable && isSpeaking && (
              <p
                role="status"
                className="shrink-0 text-xs text-amber-700"
              >
                Interruption unavailable – please wait for the question to
                finish
              </p>
            )}

            {error && (
              <div className="shrink-0 p-3 rounded-lg bg-rose-500/10 border border-rose-500/20 text-rose-700 text-xs">
                {error}
              </div>
            )}

            {/* follow-up offer or voice answer controls */}
            {phase === "followup-confirmation" ? (
              <div className="shrink-0 space-y-3">
                <p className="text-sm text-slate-600 text-center">
                  Would you like a follow-up question?{" "}
                  {isSpeaking
                    ? "(AI is asking...)"
                    : isListening
                      ? '(Listening... say "yes" or "no")'
                      : '(Say "yes" or "no", or use the buttons)'}
                </p>

                <div className="grid grid-cols-2 gap-3">
                  <button
                    disabled={processing}
                    onClick={handleFollowUpYes}
                    className="py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-sm disabled:opacity-50"
                  >
                    {processing ? "Processing..." : "YES — Ask Follow-up"}
                  </button>

                  <button
                    disabled={processing}
                    onClick={handleFollowUpNo}
                    className="py-3 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-navy-800 font-semibold text-sm disabled:opacity-50"
                  >
                    NO — Next Question
                  </button>
                </div>
              </div>
            ) : phase === "question" ? (
              <div className="shrink-0 space-y-2">
                {voiceSupported && textFallback && (
                  <button
                    type="button"
                    disabled={
                      processing ||
                      transcribing ||
                      isSpeaking ||
                      answerRecordingActive ||
                      Boolean(answer.trim())
                    }
                    onClick={() => void startListening()}
                    className="w-full rounded-xl bg-white border border-slate-200 px-5 py-3 font-semibold text-sm text-navy-800 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    Retry microphone
                  </button>
                )}

                {(textFallback || !voiceSupported) && (
                  <div>
                    <button
                      type="button"
                      disabled={
                        processing ||
                        transcribing ||
                        !answer.trim() ||
                        answerRecordingActive
                      }
                      onClick={() => submitAnswerWithText(answer)}
                      className="w-full rounded-xl bg-brand-600 px-5 py-3 text-white font-semibold text-sm hover:bg-brand-700 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      {processing ? "Processing answer..." : "Submit answer"}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <p
                className="shrink-0 text-center text-xs text-slate-500"
                role="status"
              >
                The first interview question will appear shortly.
              </p>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
