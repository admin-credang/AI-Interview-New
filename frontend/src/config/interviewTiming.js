/*
 * ANSWER TIMING
 *
 * SILENCE_SECONDS: after the candidate has STARTED speaking, this much
 *   silence means "answer finished" -> processing starts. Short pauses
 *   while thinking mid-answer are allowed up to this length.
 * THINK_TIME_SECONDS: before the candidate says the first word, the
 *   interview waits this long (thinking time). The answer is never
 *   submitted just because the candidate has not started yet.
 */
export const SILENCE_SECONDS = 2.5; // v99: was 3 - the next question comes 0.5 s sooner
export const THINK_TIME_SECONDS = 20;

/*
 * VOICE INTERRUPTION while the AI is still reading the question.
 * false = the question is always read completely. The candidate's mic
 * cannot cut it off (laptop speakers often leak the AI's own voice
 * into the mic and stopped the question halfway).
 * true  = the candidate can interrupt the question by speaking.
 */
export const ALLOW_VOICE_INTERRUPTION = false;

/*
 * SPEED LIMITS for the answer -> transcript step.
 * The server transcription must answer within TRANSCRIBE_TIMEOUT_MS.
 * If it is slower (or fails), the browser's live transcript is used,
 * so the candidate never waits more than ~3-5 seconds.
 * Change these two numbers to tune it (3000 = 3 sec, 5000 = 5 sec).
 */
export const TRANSCRIBE_TIMEOUT_MS = 5000;
export const RECORDER_STOP_TIMEOUT_MS = 1000;
