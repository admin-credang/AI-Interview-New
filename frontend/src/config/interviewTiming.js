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
export const SILENCE_SECONDS = 2.8; // v106: 2.0 cut candidates off mid-answer

/*
 * v106 SMART PAUSE: a pause does NOT end the answer when the answer still
 * looks unfinished - fewer than MIN_WORDS_FOR_QUICK_END words so far, or
 * the last word is "and / because / so / um ..." (the candidate is still
 * thinking). Then the interview waits UNFINISHED_PAUSE_SECONDS instead.
 */
export const UNFINISHED_PAUSE_SECONDS = 5;
export const MIN_WORDS_FOR_QUICK_END = 15;
// no live transcript in this browser -> a safe middle value
export const NO_TRANSCRIPT_PAUSE_SECONDS = 3.5;

const CONTINUE_WORDS = new Set([
  "and", "or", "but", "so", "because", "cause", "then", "also", "like",
  "the", "a", "an", "to", "of", "in", "on", "for", "with", "my", "our",
  "is", "are", "was", "were", "which", "that", "where", "when", "if",
  "um", "uh", "umm", "uhh", "hmm", "ah", "er", "basically", "actually",
  "means", "mean", "example", "such", "as", "i", "we", "it", "this",
]);

/** Seconds of silence after which the answer counts as finished. */
export function silenceSecondsFor(liveText) {
  const words = String(liveText || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return NO_TRANSCRIPT_PAUSE_SECONDS;
  const last = words[words.length - 1].toLowerCase().replace(/[^a-z']/g, "");
  if (words.length < MIN_WORDS_FOR_QUICK_END || CONTINUE_WORDS.has(last)) {
    return UNFINISHED_PAUSE_SECONDS;
  }
  return SILENCE_SECONDS;
}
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
// v105: 5000 -> 3000 and 1000 -> 600, so answer -> next question is 3-5 s
export const TRANSCRIBE_TIMEOUT_MS = 3000;
export const RECORDER_STOP_TIMEOUT_MS = 600;
