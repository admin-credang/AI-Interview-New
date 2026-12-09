# Barge-in implementation audit

**Snapshot audited:** current `dev` worktree on 2026-12-08. The source tree already had extensive uncommitted changes when this audit began; this report describes the checked-out worktree, not a clean-branch baseline. No source files were changed for this audit.

**Scope:** candidate interruption of interview-question/recovery speech, answer recording, transcription, Unified Guard/evaluation, and question advancement. Line references are to the current snapshot and will move as source changes.

## Changes made

- Added a small barge-in controller at `frontend/src/services/bargeInController.js` for explicit armed prompt types and prompt tokens. `InterviewSession.jsx` now uses `armPrompt()` / `disarmPrompt()` for main questions, follow-up questions, recovery prompts, replay prompts, and the follow-up yes/no offer. Warm-up, company intro, and closing remain outside the armed list.
- Added recorder start invalidation and idempotent React activity-state cleanup in `frontend/src/services/answerRecorder.js`.
- Bound the 7-second silence timer and the 700 ms speaking indicator to session, question, generation, and request ID.
- Added `SILENCE_SECONDS = 7` in `frontend/src/config/interviewTiming.js`.
- Added main-question MP3 TTS prefetch/cache keyed by question ID and text hash in `frontend/src/services/questionAudioPrefetch.js`; follow-up prompts remain on the existing streaming path.
- Changed transcription to call the primary model once and fall back only after an error, empty result, or degenerate result.
- Confirmed the Guard and answer evaluation remain one structured OpenAI call in `backend/app/services/evaluation_service.py`; the backend follow-up policy and persistence remain ordered and under the existing session lock.

## Executive summary

The question path is implemented as a composition of refs and flags, not as one state machine. Before question TTS begins, the page starts `createAnswerRecorder()` in monitor-only mode. Its VAD can call `handleBargeIn`, which cancels whichever TTS backend is active and starts recognition against the already-running recorder. The recorded audio is then finalized and transcribed by the server; the transcript is sent to `/dialogflow/chat`, where `answer_service.process_answer()` invokes the Unified Guard/evaluator. A non-`ANSWER` decision returns without saving an answer and the page speaks a recovery response, then replays the original question.

The design covers streaming PCM, MP3 fallback, and browser speech with the same interruption monitor. It is not guaranteed to be armed: recorder/VAD startup failure explicitly disables the monitor and TTS continues. There is also a recorder-start/cancel race, and unexpected MediaRecorder stop/error callbacks report an interruption but do not themselves release the recorder's stream/VAD resources.

`backend/app/services/interruption_service.py::classify_interruption()` and the chat action `classify_interruption` form a second, separate classification route. The current React page does not call it: the live barge-in path submits the final transcript normally and uses the Unified Guard in `evaluation_service.evaluate_answer()`.

## 1. Inventory

### React state

| State / derived value | Location | Set by | Read by | Reset / lifecycle notes |
|---|---|---|---|---|
| `phase` / `phaseRef` | `frontend/src/pages/InterviewSession.jsx:585-596,1066,4016` | Initial warm-up/intro/loading selection; `showQuestion()` sets `"question"`; response handling/completion/termination set other phases. `phaseRef.current = phase` mirrors it on render. | Barge-in guard requires `"question"`; recognition, 7-second timer, follow-up confirmation and rendering branch on it. | No single global reset. Question display sets `"question"`; completion/termination set terminal phases. |
| `currentQuestion`, `questionNumber` | `.../InterviewSession.jsx:677-680`; ref at `900` | `showQuestion()` and direct follow-up response update state and `currentQuestionRef`. | VAD handler, recognizer guards, submission payload, Guard response validation and attempt identity. | `showQuestion()` changes ref before stopping old recognition. New question clears interruption context only if question IDs differ (`2667-2684`). |
| `answer`, `answerValueRef`, `latestSpeechRef`, `speechBaseRef` | `.../InterviewSession.jsx:684,886-890,4008-4010` | Recognition preview and text input; `handleBargeIn`, `showQuestion`, start-listening, retry/recovery clear or seed them. | UI and final answer selection; `finishAnswerAfterSilence()` prefers `answerValueRef`, then latest speech. | Cleared at question start, interruption start, recorder/STT retry, or recovery. `answerValueRef` is mirrored from React state after render. |
| `processing`, `processingRef` | `.../InterviewSession.jsx:688,894` | Set during submission/yes-no actions; response and error paths clear. | Prevents a second submission or interruption while processing; UI locks controls. | Recovery explicitly clears both. Some async exits rely on the submission `finally` to clear the ref. |
| `transcribing` | `.../InterviewSession.jsx:732` | Set during silence finalization, recording finalize/STT; cleared after STT/recovery/finalization. | Status UI and controls. | Can remain true on stale async returns that occur after the attempt check; no central reset except recovery/normal paths. |
| `isListening`, `recordingActive`, `answerRecordingActive` | `.../InterviewSession.jsx:702-704,706` | Recognition events, `startListening()`, recorder start/stop/cancel, interruption callbacks. `answerRecordingActive` is `isListening || recordingActive`. | UI status and controls; actual recording is independently held by `recorderRef`. | `showQuestion()` resets `recordingActive` but not `isListening`; an old recognition `onend` may be rejected as stale after `currentQuestionRef` changes. |
| `candidateSpeaking` | `.../InterviewSession.jsx:708` | VAD/recognition activity, recognition errors, a 700 ms timeout. | Speaking indicator. | Timer is cleared on new activity, recognition error/cleanup and `stopMedia()`. The timeout itself has no question/attempt check. |
| `isSpeaking` | `.../InterviewSession.jsx:716` | Browser utterance start/end/watchdog, PCM playback start, MP3 audio play/end, `cancelSpeech()`. | UI and non-barge listening guards. | Cleared on cancel and current-generation TTS completion. It is not the authoritative audio-flow state. |
| `bargeInActive` | `.../InterviewSession.jsx:718` | Set true when VAD accepts an interruption; cleared on new prompt, processing, recovery, question reset, and `stopMedia()`. | UI indication only. | Can diverge from recorder/VAD and `audioFlowRef`; it is not itself used to decide whether to accept VAD. |
| `textFallback` | `.../InterviewSession.jsx:730` | Recorder/STT/recognition failures and retry paths. | Enables/displays typed-answer fallback. | Cleared on new question and on successful listening startup. |

### React refs, flags, timers and callback refs

| Ref / timer | Location | Set / read behavior | Reset / invalidation |
|---|---|---|---|
| `wantListeningRef`, `acceptingSpeechRef` | `.../InterviewSession.jsx:884,1005` | `startListening()` enables them; barge-in enables both; submission, recovery, teardown and permission failure disable them. Recognition uses `acceptingSpeechRef` to reject late results; timer and recognition restart use `wantListeningRef`. | `showQuestion()` disables speech acceptance but does **not** explicitly clear `wantListeningRef`. `stopMedia()` clears it only when a recognizer exists. |
| `mountedRef`, `currentSessionIdRef`, `currentQuestionRef` | `.../InterviewSession.jsx:892,900-903` | Mount cleanup toggles mounted; layout effect mirrors session; question transitions update current question. Async completion guards consult them. | Mount cleanup; route/session update; question transition. |
| `recognitionRef`, `recorderRef` | `.../InterviewSession.jsx:991-1000` | Recognition is created/removed by the question/session-dependent effect (`4188-4460`); recorder is one `createAnswerRecorder()` instance. | Recognition effect cleanup and `stopMedia()`; recorder `cancel()` on question change/teardown, `stop()` on submission. |
| `speechGenerationRef`, `questionPromptGenerationRef` | `.../InterviewSession.jsx:1011-1014` | `cancelSpeech()` increments the speech generation; `speakQuestion()` and recovery increment prompt generation. Async playback checks generation/current prompt. | Incremented on cancellation/new prompt/teardown. |
| `activeAnswerRequestIdRef`, `answerAttemptGenerationRef` | `.../InterviewSession.jsx:1017-1020` | `speakQuestion()` creates a new request ID and advances attempt generation; barge-in reuses/creates request ID; submission captures both. IDs go on transcription/chat/TTS requests where applicable. | New question/prompt, recovery, retry and attempt invalidation assign a new ID/increment generation. They are distinct from backend `request_id` validation, which normalizes the header (`backend/app/services/request_tracking.py:1-12`). |
| `recognitionAttemptStartedAtRef` | `.../InterviewSession.jsx:1021` | Updated before recognition starts; event timestamp guard rejects events older than the current attempt (`4192-4223`). | Overwritten for each start. |
| `answerSubmissionStartedAtRef`, `answerFinalizedAtRef`, `lastSpeechActivityAtRef` | `.../InterviewSession.jsx:1023-1026` | Timing/debug markers; last activity updated by `noteCandidateSpeechActivity()`, submission/finalization set by the submission path. | Last activity cleared at question/listening start; finalization marker cleared by TTS completion/debug path. |
| `speechAudioRef`, `speechAudioUrlRef`, `speechCancelRef` | `.../InterviewSession.jsx:1027-1033` | Track MP3 object playback/URL and the active cancel function for streaming, MP3 or browser speech. | `cancelSpeech()` aborts/cancels playback and revokes URL; `speakText()` releases on completion/failure. |
| `bargeInMonitorRef`, `audioFlowRef`, `bargeInTriggeredRef` | `.../InterviewSession.jsx:1033-1038` | `speakQuestion()`/recovery arm monitor, transition `AI_SPEAKING_NEXT` to `AI_SPEAKING`; VAD handler requires monitor true, flow in either AI-speaking state, not already triggered, phase question, and no processing/terminal state (`1156-1237`). | New prompt clears trigger; successful VAD clears monitor and sets candidate flow; normal playback completion disables monitor and sets candidate flow; `stopMedia()` sets `IDLE`. These are independent mutable flags, so contradictory combinations are possible. |
| `interruptionContextRef`, `interruptionGenerationRef`, `interruptionReplayRef` | `.../InterviewSession.jsx:1039-1044` | First interruption records question snapshot, question number, session and timestamp, with an incremented generation. Guard response creates context if none exists. Replay stores the generation to clear context after original question playback. | Cleared when a different question is shown or the replay completes. Recovery/retry reuses it; generation guards the submitted interruption response. |
| Callback refs: `handleBargeInRef`, `startListeningRef`, `submitAnswerRef`, `finishAfterSilenceRef`, `speechActivityRef` | `.../InterviewSession.jsx:1045-1060,1251,4008-4012,4601` | Updated to current callbacks; recorder, timers and recognition events call through refs to avoid stale closures. | Replaced on render/effect; no explicit nulling except recognition effect cleanup. |
| `mainSilenceTimerRef` | `.../InterviewSession.jsx:1049,3471-3491` | Reset by VAD/recognition activity; callback invokes latest `finishAfterSilenceRef` after 7000 ms. | Cleared on new activity, submit, question change and `stopMedia()`. Callback has no captured question/attempt token. |
| `candidateSpeakingTimerRef` | `.../InterviewSession.jsx:710,3506-3515` | Each candidate activity replaces a 700 ms timeout that clears the speaking indicator. | Cleared on activity, recognition errors/effect cleanup and `stopMedia()`; callback itself is not generation-bound. |
| `recognitionRestartTimerRef`, `followUpRecognitionRetryTimerRef` | `.../InterviewSession.jsx:712-714,4398-4449` | After recognition ends, question listening restarts after 250 ms if current question/session and flags still match. Follow-up confirmation retries after 600 ms, up to four times. | Cleared on submit, `startListening()`, question/session effect cleanup and `stopMedia()`. Follow-up retry is not a barge-in detector. |
| `finishAnswerPendingRef`, `answerListeningStartedRef`, `recognitionStopResolverRef` | `.../InterviewSession.jsx:1051,1057,1061` | Prevent duplicate silence finalization; avoid duplicate initial timer reset; resolve the 800 ms recognition-stop wait. | Reset in finalization, recovery, new question or teardown. |
| `confirmRetryRef`, `speakThenRef`, follow-up refs | `.../InterviewSession.jsx:1072-1076,4650-4676` | Support the spoken yes/no offer and restart recognition. | Reset per follow-up-confirmation phase. That offer prompt uses no barge-in VAD monitor. |

### `answerRecorder.js` internal VAD/recorder state

`frontend/src/services/answerRecorder.js:53-80` owns the microphone stream, MediaRecorder, current chunks, initialization/pre-roll chunks, MIME type, in-flight `starting` promise, recording/answer start times, AudioContext/analyser, VAD interval, callback set, `monitorOnly`, `speechDetected`, pre-roll count, reset waiter, VAD availability, start generation, stop-event flag and stop-operation promise. These module-local values—not React's `recordingActive`—determine whether the recorder is actually active and what audio is returned.

* `start()` merges callbacks, returns early for an active recorder, shares an in-flight start promise, requests a mic stream, creates MediaRecorder, installs `dataavailable`/`stop`/`error` handlers and starts VAD (`396-538`).
* VAD sets `speechDetected` and exits monitor-only mode after speech-like frames meet `minSpeechDurationMs`; it invokes `onSpeechStart`. Sustained activity invokes `onVoiceActivity` every `activityDebounceMs`; the hangover invokes `onSpeechEnd` (`214-379`). The page supplies no `onSpeechEnd` handler.
* Monitor-only data is held in bounded pre-roll (`dataavailable`, `476-487`). On VAD confirmation, initialization and pre-roll chunks become the answer (`327-354`).
* `resetForAnswer()` asks MediaRecorder for a data boundary and uses a 750 ms timeout; `finishReset()` keeps already-detected speech or resets to monitor-only (`110-141,540-574`).
* `stop()` flushes/stops, builds the Blob, clears handlers, recorder state, VAD and stream (`577-677`). `cancel()` invalidates the start generation, discards chunks, stops capture and releases stream (`679-713`).
* `ANSWER_VAD_DEFAULTS` are in `19-30` (including 300 ms minimum speech, 350 ms silence hangover, 200 ms debounce, four pre-roll chunks). This audit does not recommend changing them.

## 2. State diagram

```mermaid
stateDiagram-v2
    [*] --> Warmup
    Warmup --> Intro: ready / finishWarmup
    Intro --> Loading: intro completes
    Loading --> QuestionArming: interview initialization / showQuestion

    state "Question prompt arming" as QuestionArming
    state "AI speaking: streaming PCM" as Pcm
    state "AI speaking: MP3 fallback" as Mp3
    state "AI speaking: browser speech" as Browser
    state "Candidate listening / recording" as Listening
    state "Candidate interruption accepted" as Interrupted
    state "Recording finalization" as Finalizing
    state "Server transcription" as Transcribing
    state "Manual retry / text fallback" as Retry
    state "Submitting / Guard + evaluation" as Processing
    state "Guard recovery response" as Recovery
    state "Original question replay" as Replay
    state "Follow-up question" as FollowUp
    state "Follow-up yes/no offer (not VAD armed)" as FollowUpOffer

    QuestionArming --> Pcm: VAD recorder started; speakText stream
    QuestionArming --> Mp3: streaming unavailable before playback
    QuestionArming --> Browser: TTS unavailable / 204
    QuestionArming --> Pcm: VAD unavailable (still attempts TTS; unmonitored)
    Pcm --> Interrupted: VAD onSpeechStart / handleBargeIn
    Mp3 --> Interrupted: VAD onSpeechStart / handleBargeIn
    Browser --> Interrupted: VAD onSpeechStart / handleBargeIn
    Pcm --> Listening: TTS completes / resetForAnswer + startListening
    Mp3 --> Listening: TTS completes / resetForAnswer + startListening
    Browser --> Listening: TTS completes / resetForAnswer + startListening
    Interrupted --> Listening: cancelSpeech + startListening
    Listening --> Finalizing: 7 s silence / submitAnswerWithText
    Listening --> Finalizing: manual submit / submitAnswerWithText
    Finalizing --> Transcribing: recorder.stop returns audio Blob
    Finalizing --> Recovery: interruption recording empty/unavailable
    Transcribing --> Processing: transcript non-empty / POST /dialogflow/chat
    Transcribing --> Recovery: interruption transcription fails/empty
    Transcribing --> Retry: ordinary transcription fails (manual retry/text fallback)
    Processing --> Recovery: Guard non-ANSWER / handleDialogflowResponse
    Processing --> QuestionArming: ANSWER + next main question
    Processing --> FollowUpOffer: ANSWER + follow-up required
    Processing --> Completed: ANSWER + complete
    FollowUpOffer --> FollowUp: yes/no response, backend returns question
    FollowUp --> QuestionArming: showQuestion/speakQuestion
    Recovery --> Interrupted: VAD during recovery response
    Recovery --> Replay: recovery response completes / replay original question
    Replay --> Interrupted: VAD during replay
    Replay --> Listening: replay completes / resetForAnswer + startListening
    Recovery --> QuestionArming: repeat request / replay original question

    note right of QuestionArming
      Monitor is armed only if canRecordAudio(),
      recorder.start() succeeds, and VAD is available.
      Otherwise speech proceeds without barge-in detection.
    end note
    note right of FollowUpOffer
      No barge-in monitor is started for the spoken offer.
    end note
```

Additional speaking states not armed by the question barge-in path: warm-up prompts, company introduction, follow-up yes/no offer and closing speech. The handler itself rejects any `phaseRef` other than `"question"` (`1168-1175`). Whether those exclusions are intended is not inferable from code.

## 3. Lifecycle traces

### a) Normal answer after AI finishes speaking

1. `showQuestion()` normalizes and stores the question, clears answer/recording state and calls `speakQuestion()` (`2667-2740`).
2. `speakQuestion()` assigns a speech request ID and attempt generation. It sets flow to `AI_SPEAKING_NEXT` and, when `canRecordAudio()`, starts `recorderRef` in `monitorOnly` mode with VAD callbacks (`1941-2002`).
3. If recorder and VAD are available, the flow changes to `AI_SPEAKING`; `speakText()` tries streaming PCM, then MP3 if streaming failed before playback, then browser speech on unavailable/failing Google TTS (`1516-1938`; PCM playback in `streamingPcm.js:7-153`; server speech endpoints in `interview_speech.py:186-385`).
4. No interruption: speech promise resolves. A replay context, if one exists, is cleared after the original question was replayed. The recorder is reset to the answer boundary; flow becomes `CANDIDATE_LISTENING`; `startListening()` starts recognition and keeps the same recorder for the answer (`2028-2069,4486-4601`).
5. Recognition preview and VAD activity reset the 7-second silence timer (`4227-4304,3471-3515`). Recognition `onend` can restart after 250 ms (`4371-4420`).
6. On silence or manual submit, `finishAnswerAfterSilence()` stops recognition and calls `submitAnswerWithText()` (`3943-4005`).
7. Submission captures session/question/generation/request ID, sets processing, finalizes recorder audio, and sends it to `transcribeAnswer()` (`3519-3665`). If a valid transcript exists, it is posted to `/dialogflow/chat` with the IDs and question metadata (`3835-3904`).
8. Backend chat resolves the active question and calls `process_candidate_answer()`; `answer_service.process_answer()` validates and calls `evaluate_answer()`. An `ANSWER` is saved/evaluated, and the backend returns follow-up/next-question/completion data (`dialogflow_webhook.py:1572-1705,2790-3238`; `answer_service.py:280-724`).
9. Frontend `handleDialogflowResponse()` handles completion, follow-up or next question (`2893-3175`). A follow-up question is itself shown and spoken via `speakQuestion()`.

### b) Barge-in during a main question

1. The monitor-only recorder is already running alongside question speech. VAD calls `onSpeechStart`, which calls `handleBargeIn()` (`answerRecorder.js:327-354`; `InterviewSession.jsx:1954-1975`).
2. `handleBargeIn()` rejects stale/non-question/processing/duplicate events; stores an interruption context; sets the trigger/flow/state flags; clears transcript preview; and calls `cancelSpeech()` (`1156-1247`).
3. `cancelSpeech()` increments speech generation, aborts PCM/fetch, pauses MP3 and cancels browser speech. `handleBargeIn()` switches to candidate listening and calls `startListeningRef`. The recorder is already active, so `startListening()` reuses it rather than opening a second stream (`1122-1154,4486-4601`).
4. Recognition preview and VAD call `noteCandidateSpeechActivity()`. After 7 seconds without activity, finalization starts; audio capture includes the first-word pre-roll held during VAD confirmation (`answerRecorder.js:327-354,476-487`).
5. Audio is finalized and uploaded to `/interviews/{id}/transcribe`; the returned transcript is sent to `/dialogflow/chat` (`answerRecorder.js:832-934`; `InterviewSession.jsx:3619-3674,3835-3904`).
6. The Unified Guard decides whether this utterance is an answer or a non-answer. For an answer it evaluates/saves and moves on. For a non-answer it returns `interview_guard`; no answer is saved, and the frontend begins recovery (`evaluation_service.py:710-1160`; `answer_service.py:607-657`; `dialogflow_webhook.py:1677-1701`).

### c) Barge-in during a follow-up

This refers to an actual follow-up interview question, not the yes/no offer.

1. Backend response processing sets the follow-up as current; frontend stores it and calls `speakQuestion(followUp.question)` (`InterviewSession.jsx:3040-3110`).
2. The same monitor/VAD setup, accepted-interruption, cancel, recorder, 7-second, transcription and Guard flow as a main question applies. Follow-up identity is preserved in the payload (`question_id`, `parent_question_id`, `is_follow_up`, question type; `3839-3861`).
3. Backend validates the parent answer and that the follow-up belongs to the current main question. Follow-up answers cannot create another follow-up; response handling moves to the next main question (`answer_service.py:471-499`; `dialogflow_webhook.py:1962-2150`).

### d) Barge-in during a recovery/clarification prompt

1. A non-`ANSWER` Guard response reaches `handleDialogflowResponse()`, which validates the question ID, reuses/creates `interruptionContextRef`, and calls `speakInterruptionRecovery()` (`2893-2955`).
2. Recovery clears processing/listening/transcript state, starts a new monitor-only recorder and arms VAD if available. It then speaks the short response (`2076-2160`).
3. A new VAD event passes through the same `handleBargeIn()` gate because flow is `AI_SPEAKING` and phase remains `"question"`. `bargeInTriggeredRef` prevents duplicate triggers within this playback; TTS is cancelled and the next answer is recorded.
4. A later successful answer transcript is evaluated by the same Guard. If Guard again returns non-answer, the recovery prompt/replay cycle repeats.
5. When a recovery response completes without interruption, it marks the context generation for replay and calls `speakQuestion()` with the saved original question. When that replay completes, `speakQuestion()` clears the matching context (`2180-2200,2033-2045`).

### e) A second barge-in in the same question

1. A completed first interruption is processed and Guard returns a non-answer, or transcription failure/empty audio triggers the interruption retry response (`3681-3688,3734-3742`).
2. Recovery starts a fresh recorder monitor and resets `bargeInTriggeredRef`. The existing context is retained for the same question and its generation is reused.
3. If candidate speech interrupts the recovery response or replay, VAD accepts it, `handleBargeIn()` reuses the context because the question ID matches, and the recorder captures a new attempt.
4. The answer attempt generation/request ID changes as new prompts are started; submission validates both question/session and interruption generation before applying a response (`1941-1946,2087-2089,3890-3904`).
5. There is no explicit maximum interruption/recovery count in this client flow. It continues until a Guard `ANSWER`, question change, completion or termination.

### f) Failed or empty transcription → retry

1. `transcribeAnswer()` returns empty for a missing/small Blob or an empty server response. Server transcription tries configured OpenAI models/settings, returns empty after repeated empty results, and errors if every attempt fails (`answerRecorder.js:832-837`; `transcription_service.py:143-215,218-265`).
2. In `submitAnswerWithText()`, no Blob or failed/empty transcription branches on whether the submission had a current interruption context (`InterviewSession.jsx:3675-3758`).
3. With an interruption context, the page calls `speakInterruptionRecovery("I couldn't hear that clearly...")`; it re-arms monitor/VAD and prompts a fresh answer. Without an interruption context, it invalidates the attempt, clears answer state, enables text fallback and displays a retry message. The normal-answer failure does not auto-restart listening.
4. The endpoint rejects malformed container/signature/oversized audio, maps STT errors to 503, and returns `{"text": ...}` on success (`interview_transcription.py:43-158`).

### g) Guard returns a non-ANSWER

1. The backend `evaluate_answer()` parses the structured result. Any non-`ANSWER` returns an `InterviewGuardDecision`; evaluator failures fail closed as `UNCLEAR` (`evaluation_service.py:77-124,710-1150,1338-1352`; category parsing in `interruption_service.py:29-153`).
2. `answer_service.process_answer()` rolls back and returns the decision before answer/evaluation persistence (`answer_service.py:607-657`).
3. `process_candidate_answer()` converts it to a current-question response carrying `interview_guard` and `next_action: interview_guard` (`dialogflow_webhook.py:1677-1701`). `/dialogflow/chat` returns that payload to the page.
4. `handleDialogflowResponse()` checks that the Guard question ID matches the active question, maintains the context and calls recovery. `REPEAT_REQUEST` has an empty safe response and skips the extra spoken response, going directly to original question replay; clarification/technical query/unrelated/unclear use their configured response then replay (`InterviewSession.jsx:2893-2955,2076-2200`; `interruption_service.py:34-69`).
5. Guard actions do not advance the question or create evaluation data. Only an `ANSWER` follows the answer-persistence/next-question path.

## 4. Problems found

| Finding | Evidence and exact scenario | User-visible symptom | Severity / confidence |
|---|---|---|---|
| Barge-in is disabled when recorder or VAD startup fails. | `speakQuestion()` and `speakInterruptionRecovery()` set the monitor true before awaiting recorder startup, but turn it off if startup fails or `isVoiceActivityAvailable()` is false (`InterviewSession.jsx:1960-2000,2116-2141`). TTS still proceeds. Same applies if `canRecordAudio()` is false. No fallback interruption detector runs during TTS. | Candidate speaks over an MP3/PCM/browser question or recovery response; audio continues and that speech may not be retained as an interruption answer. | **High — CONFIRMED** |
| Recorder cancellation can leave a stale in-flight start promise shared with a later question. | `start()` returns the existing `starting` promise (`answerRecorder.js:396-414`). `cancel()` increments `startGeneration` but does not clear/cancel `starting` (`679-713`). If a question transition cancels while `getUserMedia()`/VAD startup is pending, the new question's `start()` can receive the old promise; its generation check returns false (`450-520`), and the prompt proceeds with monitoring disabled (`InterviewSession.jsx:1981-2000`). | A new question can be spoken without VAD arming after a rapid question/attempt transition or permission/start delay. | **High — CONFIRMED race; timing-dependent trigger** |
| Unexpected recorder stop/error callback reports failure without stopping/releasing recorder resources. | `onstop` sets `stopEventReceived` and calls `onRecordingInterruption` when there is no `stopOperation`, but does not null the recorder or release the stream/VAD (`answerRecorder.js:488-499`). `onerror` also only calls the callback (`501-512`). The page merely sets `recordingActive=false` and an error (`InterviewSession.jsx:1969-1975,2125-2130,4534-4542`). | React may say recording is inactive while recorder chunks/stream/VAD remain; if a later start occurs it can replace the module's stream reference while the old capture resources were not released. Captured audio may be truncated. | **High — CONFIRMED cleanup/state gap; actual browser event trigger varies** |
| `recordingActive` and `isListening` are not reset together on question change. | `showQuestion()` calls `recorder.cancel()` and sets `recordingActive=false`, but does not set `isListening=false` (`2690-2720`). It updates `currentQuestionRef` before stopping recognition. Old recognition `onend` checks the captured question ID and can return before clearing `isListening` (`4188-4223,4371-4394`). If the next monitor/recorder start also fails, the old true `isListening` can remain without a live recognizer or recorder. | UI can report listening/answer recording during the next prompt although no capture is active. When the new monitor starts successfully, `recordingActive` is independently true for monitor-only capture, so that case is not itself a false state. | **Medium — CONFIRMED path; visible symptom requires new monitor startup failure** |
| Silence timer has no attempt/question token in its callback. | `resetAnswerSilenceTimer()` timeout calls the *current* `finishAfterSilenceRef` after 7 seconds; it captures no session/question/generation (`3471-3491`). Normal question changes clear the timer, but an already-queued timeout can race that clear and `finishAnswerAfterSilence()` only rechecks phase/terminal/processing flags (`3943-3964`). | In a narrow timer/event-loop race, old silence expiry could finalize the newly displayed question early or show an empty-answer fallback. No evidence that this happens in ordinary sequencing. | **Low/Medium — SUSPECTED** |
| Candidate-speaking UI timeout is not attempt-bound. | The 700 ms callback only calls `setCandidateSpeaking(false)` (`3506-3515`); question transition does not clear it (`2667-2740`). | A timeout from the prior answer can clear the new question's speaking indicator just after transition. It does not submit or corrupt the answer. | **Low — CONFIRMED benign stale callback** |
| Some speech prompts are not barge-in armed. | Warm-up and company intro use `speakText()` without the question monitor (`2316-2666,3200-3275`); follow-up yes/no offer uses `speakThen()` and only starts recognition after prompt completion (`4650-4676`); closing speech is launched after `stopMedia()` (`2747-2772`). In addition, `handleBargeIn()` rejects non-`question` phase (`1168-1175`). | Speaking over these prompts does not cancel them through the barge-in path. Candidate may need to wait for the prompt before speaking/responding. | **Medium if expected to support all prompts; otherwise intended scope — CONFIRMED unarmed** |
| Separate interruption classifier route is disconnected from the current frontend flow. | `classify_interruption` action exists in `/dialogflow/chat` (`dialogflow_webhook.py:3015-3065`), backed by `classify_interruption()` (`interruption_service.py:212-279`), but a repository search finds no frontend caller. Live VAD flow submits audio transcript as a normal candidate answer and relies on Unified Guard. The separate classifier prompt allows only four labels while its parser accepts six (`interruption_service.py:175-209,232-259`). | No impact on the current client path; future callers may observe schema/prompt mismatch or assume this route controls barge-in when it does not. | **Low — CONFIRMED disconnected path** |
| Recovery's initial async guard checks question ID but not session/context generation. | `speakInterruptionRecovery()` validates mounted + question ID before setup and after recorder start; full context-generation check occurs only after speaking a non-repeat response (`2076-2200`). A delayed recovery call can therefore progress further than intended if an overlapping recovery/route transition retains the same question identity. | Potential stale recovery speech or state reset after a newer recovery attempt. Existing later checks reduce but do not eliminate the window. | **Low — SUSPECTED; unusual overlapping async calls required** |
| Stale answer submission can return before releasing the processing lock. | `submitAnswerWithText()` sets `processingRef.current=true` and `audioFlowRef="PROCESSING_ANSWER"`, then has early `return`s after awaited recorder finalization/transcription and before the request `try/finally` (`3583-3587,3628,3655,3676,3761`). If a question/session/attempt changes during one of those awaits, the identity check returns without clearing `processingRef` or `transcribing`. `showQuestion()` clears React `processing` but does not clear `processingRef` or `transcribing` (`2667-2740`); the next `handleBargeIn()` rejects while `processingRef` remains true (`1173-1175`). | On a route/session change or other overlapping question transition during STT/finalization, the next prompt can appear but barge-in/listening submissions remain blocked; UI processing state may disagree with the ref. | **Medium — CONFIRMED cleanup gap; requires an attempt/session change during an awaited stage** |

### Cleanup and stale-work checks that are present

* `cancelSpeech()` invalidates speech generations and cancels stream, MP3 and browser playback (`1122-1154`); `playPcmStream()` aborts its reader/stops queued sources/closes AudioContext (`streamingPcm.js:33-75,139-153`).
* PCM checks `signal` and `isCurrent()` around reads and scheduling. MP3/browser playback uses the speech generation. `speakQuestion()` checks prompt generation and question ID after async work (`InterviewSession.jsx:1947-1953,1995-2063`).
* Submitted answers capture session ID, question ID, attempt generation and request ID; responses are ignored if those identities or interruption generation no longer match (`3519-3605,3870-3904`).
* Recognition callbacks check the recognition instance, session, question and event timestamp (`InterviewSession.jsx:4188-4225`). Timer cleanup is present for the principal silence/restart timers and on page teardown (`1261-1320,4371-4458`).

## 5. What works and should be kept

* One recorder is reused for monitor-only VAD and the actual answer, avoiding a second microphone capture when barge-in begins (`handleBargeIn()` / `startListening()`). The recorder keeps short slices and pre-roll so a VAD-confirmed first word is not intentionally discarded.
* The active question and answer attempt are guarded against many stale events: prompt generation, recognition identity/session/question, answer attempt generation/request ID, and interruption context generation are all checked.
* TTS cancellation covers streaming PCM, MP3 and browser speech. PCM stream cancellation stops queued sources rather than only aborting the network request.
* Recording is authoritative for spoken answers; browser speech recognition is a live preview. Server STT retries multiple model/settings, validates audio container signatures and normalizes transcripts. It retries degenerate transcripts, but if all candidates are degenerate `_best_transcript()` returns the longest candidate. The `pickBestTranscript()`/loop-collapse helpers in `answerRecorder.js` are not called by the live page submission path.
* The 7-second silence submit is reset by voice activity and cleared during submit/question change/teardown. Keep the existing timing and VAD thresholds per the requested scope.
* Unified Guard non-answer decisions do not save an answer or advance the question; answer decisions flow through ordinary validation/evaluation/persistence. Preserve this backend boundary.
* Non-answer recovery has an explicit prompt/replay path, and a second interruption of the recovery/replay speech is supported while recorder/VAD startup succeeds.

## 6. Recommendation

The smallest reliable structural fix is a small barge-in lifecycle controller (a hook or module), not a rewrite of audio capture, Guard, STT or TTS. It should own the transitions and generation token for:

`idle → arming → speaking → interrupted/listening → finalizing → transcribing → processing → recovery/replay → listening`.

Have it replace the *overlapping lifecycle flags* `bargeInMonitorRef`, `audioFlowRef`, `bargeInTriggeredRef`, `bargeInActive`, and the duplicated arm/reset sequences in `speakQuestion()` and `speakInterruptionRecovery()`. Keep the request/attempt identity refs, `currentQuestionRef`, recorder internals and display state where they serve separate purposes; do not collapse everything into one boolean or one global phase.

The controller should make these narrowly scoped changes:

1. Make recorder start/cancel generation-safe: a cancelled in-flight `start()` must not be handed to the next question as its startup result. Ensure a late `getUserMedia()` result is stopped and the next prompt gets a fresh start attempt.
2. Treat monitor startup failure as an explicit state and user-visible condition. Do not mark the prompt as armed when VAD is unavailable; ensure the current product fallback (wait for prompt then answer by mic/text) is explicit, or provide a separately approved fallback detector.
3. Funnel all recorder terminal paths (`stop`, `error`, track-ended/cancel) through one idempotent cleanup that releases stream, VAD timer and AudioContext, and synchronizes recorder/UI state.
4. Bind the 7-second timer and speaking-indicator timeout to the current session/question/attempt generation, and reset `isListening`/`wantListening` consistently at question boundaries.
5. Use the same `armPrompt`/`disarmPrompt` transition for question and recovery/replay speech; make intentional exclusions (intro, warm-up, follow-up offer, closing) explicit.

This preserves the existing VAD thresholds, silence behavior, 7-second auto-submit, Guard, and STT/TTS providers. No such changes were made as part of this audit.
