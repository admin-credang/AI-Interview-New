// Per-answer reading / cheating risk model (pure functions, no DOM, unit-tested).  Points are 0-100 per answer.
// Extracted from app.js in v38 so it can be tested and tuned in ONE place.
(function (root) {
  "use strict";
  const cl = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const RISK = { medium: 25, high: 50 }; // v78: more sensitive (was 30 / 55) // v38: was 35 / 60 (a phone held below the camera was never reaching MEDIUM)
  const riskOf = (p) => (p >= RISK.high ? "HIGH" : p >= RISK.medium ? "MEDIUM" : "LOW");

  function analyseQ(r, flow) {
    const ms = r.answer_ms || 0, lostMs = r.lost_ms || 0, lostShare = lostMs / Math.max(1, ms + lostMs);
    if (ms < 3000) return { ...r, assessed: false, risk: "LOW", points: 0, obs: lostMs >= 3000 ? `Tracking unavailable: the candidate's face was not visible for ${Math.round(lostMs / 1000)}s of this answer (screen-share layout / camera), so no reading check was possible.` : "Answer too short to assess (" + Math.round(ms / 1000) + "s of video)." };
    const fl = flow || { words: 0, hes: 0, fluent: 0.5 }, fluent = fl.fluent;
    const gaze = r.on_screen_ms / ms, off = 1 - gaze, side = r.side_ms / ms, down = r.down_ms / ms;
    // WHERE the eyes go cannot tell reading from thinking on its own: a phone beside the camera keeps the eyes "on screen" (steady),
    // while someone searching their memory stares aside. So the eyes are judged TOGETHER with how the answer sounds:
    //   * eyes DOWN / a visible phone / reading sweeps                    -> strong evidence on their own
    //   * eyes away repeatedly + FLUENT continuous speech                 -> reading from beside the screen
    //   * eyes unnaturally STEADY on the screen the whole answer + FLUENT -> reading from a phone at the camera
    //   * eyes away + hesitant / short / repeating speech ("I'm stuck")    -> normal thinking, NOT suspicious
    // v54: a "phone-like object" that the camera sees during MOST of the interview (fl.phoneConstant) is usually an object lying on the desk
    // (or a phone that is just there), not phone USE. Then it only counts in an answer where the eyes really went down to it while speaking fluently.
    // Janani 29: a 51-58% "phone" was seen all 5 minutes and every answer became HIGH although she read only in 2 answers.
    const phoneEyes = (down >= 0.3 && fluent >= 0.6) || ((r.downGl || 0) >= 3 && fluent >= 0.6);
    const phoneIgnored = !!fl.phoneConstant && !phoneEyes && ((r.phone_ms || 0) > 0 || (fl.phoneEv || 0) > 0);
    if (phoneIgnored) r = { ...r, phone_ms: 0 };
    const sweepReading = r.sweeps >= 3, phoneSeen = r.phone_ms >= 2000;
    const dl = (r.left_ms || 0) / ms, dr = (r.right_ms || 0) / ms, du = (r.up_ms || 0) / ms, dd = r.mapped ? down : 0;
    const topDir = Math.max(dl, dr, du, dd), dirName = topDir === dl ? "LEFT" : topDir === dr ? "RIGHT" : topDir === du ? "ABOVE" : "BELOW";
    // v31: looking DOWN while thinking is normal (hesitant, stuck). Down only counts as evidence when the speech is fluent (reading) or a phone is seen.
    const downW = 0.2 + 0.8 * cl((fluent - 0.4) / 0.4, 0, 1);
    const readingDown = (down >= 0.5 && fluent >= 0.6) || (down >= 0.3 && r.glances >= 2 && fluent >= 0.6);
    const strong = 60 * cl(down / 0.5, 0, 1) * downW + (phoneSeen ? 33 + 17 * cl((r.phone_ms - 2000) / 6000, 0, 1) : 15 * cl(r.phone_ms / 2000, 0, 1)) + 15 * cl((r.sweeps - 1) / 3, 0, 1) + (sweepReading || readingDown || (phoneSeen && down + side >= 0.2) ? 25 : 0);
    const awayRaw = 40 * cl((off - 0.15) / 0.5, 0, 1) + 30 * cl((r.glances - 1) / 4, 0, 1) + (r.glances >= 3 && off >= 0.25 ? 25 : 0);
    const away = awayRaw * fluent + (off >= 0.35 && fluent >= 0.65 ? 15 : 0);
    const longEnough = ms >= 8000 && fl.words >= 12;
    const steadyBase = longEnough && r.glances <= 1 ? 20 * cl((gaze - 0.9) / 0.1, 0, 1) * fluent : 0;
    const steady = (strong + away) >= 15 ? steadyBase * 0.75 : steadyBase * 0.9;
    const sideBonus = r.mapped ? 30 * cl((topDir - 0.12) / 0.3, 0, 1) : 0;
    // v31: the SAME side again and again (phone / notes lying beside the screen), mostly while speaking fluently
    const sL = r.sideL || 0, sR = r.sideR || 0, sameSide = Math.max(sL, sR), sideTot = sL + sR;
    const sidePhone = sameSide >= 2 && sameSide >= 0.7 * sideTot ? (14 * Math.min(sameSide, 5) + ((r.sideDown || 0) >= 2 ? 10 : 0)) * (0.35 + 0.65 * cl((fluent - 0.3) / 0.4, 0, 1)) : 0;
    // ---- v38: reading from a MOBILE that the camera cannot see (held below / beside the frame) ----
  // Thinking looks away too, but a thinking person goes quiet / hesitant. Someone READING keeps talking fluently while the eyes go to the phone.
  // So every clue below only counts when the speech is continuous and fluent (that is what separates reading from thinking).
  const downGl = r.downGl || 0, longOff = r.longOff || 0, maxOffMs = r.maxOffMs || 0, msw = r.msweeps || 0;
  const talking = fluent >= 0.6 && fl.words >= 15;
  const downRepeat = talking && downGl >= 3 ? 12 * Math.min(downGl, 6) + (down >= 0.15 ? 8 : 0) : 0;                       // glance at the phone, say a sentence, glance again
  const longStare = talking && longOff >= 1 && maxOffMs >= 3000 ? 24 + 8 * Math.min(longOff - 1, 3) + (down >= 0.2 ? 8 : 0) : 0; // long look away / down while still talking fluently
  const miniRead = msw >= 2 ? (talking ? 14 : 7) * Math.min(msw, 4) : 0;                                                        // small phone-size reading sweeps while the eyes were off the screen
  const mobileRead = Math.round(Math.min(75, downRepeat + 0.7 * longStare + miniRead));
  const mobileClue = talking && (downRepeat >= 36 || longStare >= 24 || miniRead >= 28);                                         // specific enough to lift the "just thinking" cap
  let gazePart = strong + away + steady + sideBonus + sidePhone + mobileRead;
    // when half of the answer could not be tracked (face hidden), the gaze part is not reliable
    const weakTrack = lostShare >= 0.5 && !phoneSeen; if (weakTrack) gazePart = Math.min(gazePart, RISK.medium - 1);
    // v31: clues that do not need the camera: keyboard sounds, another voice, a delay then a fluent textbook answer
    const typingPts = fl.typing ? Math.min(30, 14 + 5 * Math.min(4, fl.typing - 1)) : 0;
    const voicePts = fl.voice2 ? 35 : 0;
    const latePts = (fl.thinkMs >= 7000 && fluent >= 0.7 && fl.words >= 25) ? 10 : 0;
    const bookPts = (fl.bookish >= 3 && fl.hes === 0 && fl.words >= 20) ? 8 : 0;
    const flatPts = (fl.f0sd != null && fl.f0sd < 0.11 && fluent >= 0.7 && fl.words >= 25) ? 8 : 0;
    // v58: even voice rhythm (phrases of almost the same length, like reading aloud) - a weak clue, never MEDIUM on its own
    const evenRhythm = !!(fl.rhythm && fl.rhythm.cv < 0.4 && fl.rhythm.runs >= 6 && fluent >= 0.6 && fl.words >= 25), rhythmPts = evenRhythm ? 6 : 0;
    // v51: "looked at a phone-like object" events that the camera logged WHILE this answer ran (timeline events, matched by time).
    // The per-answer phone_ms above only counts a phone that was seen steadily; these events also catch a phone seen briefly before each look down.
    const phEv = phoneIgnored ? 0 : fl.phoneEv || 0, phonePts = phEv >= 3 ? Math.min(45, 30 + 5 * (phEv - 3)) : phEv ? 12 * phEv : 0;
    const phoneEvHard = phEv >= 2 || (phEv >= 1 && (r.phone_ms || 0) >= 800);
    // v82: candidate's screen changed (window / tab switch) during the answer, sound while the lips were still, the hand monitor's
    // arm / hand movement, the YOLO object check (phone / book / extra person) - all specific to cheating, so they lift the "thinking" cap
    const screenPts = fl.screenCh ? Math.min(45, 25 * fl.screenCh) : 0;
    const lipsPts = fl.lipsStill ? Math.min(30, 15 * fl.lipsStill) : 0;
    const armPts = fl.armEv ? Math.min(35, 8 + 4 * fl.armEv) : 0;
    const yoloPts = (fl.yoloPhone ? 45 : 0) + (fl.yoloObj ? Math.min(30, 20 * fl.yoloObj) : 0);
    const repeatPts = fl.readRepeat ? Math.min(50, 30 * fl.readRepeat) : 0; // v84: repeated reading pattern MATCH in this answer
    const extraPts = screenPts + lipsPts + armPts + yoloPts + repeatPts;
    const strongOther = gazePart + typingPts + voicePts + phonePts + extraPts;
    const weakAdd = strongOther >= 10 ? Math.min(20, latePts + bookPts + flatPts + rhythmPts) : Math.min(30, latePts + bookPts + flatPts + rhythmPts); // weak clues alone never reach MEDIUM
    let p = Math.min(100, Math.round(gazePart + typingPts + voicePts + phonePts + extraPts + weakAdd));
    // v32: looking down / aside / away is how people THINK. Without a clue that is specific to cheating (phone seen, reading sweeps, keyboard sounds,
    // another voice, or the same side + head lowered many times in a row) it cannot reach MEDIUM; only a long, fluent, repeated look-down can (never HIGH).
    const hardClue = phoneSeen || phoneEvHard || sweepReading || typingPts > 0 || voicePts > 0 || mobileClue || extraPts > 0;                       // specific to cheating
    const sustainedDown = down >= 0.5 && fluent >= 0.7 && fl.words >= 25 && r.glances >= 2;            // long, fluent, repeated look-down
    const heavySide = sameSide >= 5 && (r.sideDown || 0) >= 2 && fluent >= 0.7;                       // same side, head lowered, 5+ times
    let thinkingCap = false;
    if (!hardClue) { const soft = p >= 50 && fluent >= 0.7 && fl.words >= 20; /* v40: looks away a lot while fluent = MEDIUM (review), still never HIGH */ const cap = (sustainedDown || heavySide) ? RISK.high - 1 : soft ? RISK.medium + 14 : RISK.medium - 1; if (p > cap) { p = cap; thinkingCap = true; } }
    // v38: mobile-reading clues WITHOUT a phone seen / reading sweeps / typing / another voice are circumstantial: they can reach MEDIUM (review),
  // and only reach HIGH when all three kinds agree (repeated look-downs + long fluent stare + small reading sweeps).
  const mobileKinds = (downRepeat >= 36 ? 1 : 0) + (longStare >= 24 ? 1 : 0) + (miniRead >= 28 ? 1 : 0);
  const external = phoneSeen || phoneEvHard || sweepReading || typingPts > 0 || voicePts > 0 || extraPts > 0;
  let mobileCap = false;
  if (!external && mobileClue && mobileKinds < 3 && p > RISK.high - 1) { p = RISK.high - 1; mobileCap = true; }
  if (!external && mobileClue && p < RISK.medium) p = RISK.medium; // a speech-gated mobile clue is always worth a review
  // v50: wording clue (ChatGPT / textbook style read aloud, see aiAnswer.js). Wording alone can reach MEDIUM (review) but never HIGH: only together with eyes / phone / voice clues.
  const aiT = fl.aiText || null, textPts = aiT && aiT.level !== "LOW" ? (aiT.strong ? aiT.points : Math.min(aiT.points, 24)) : 0; // v51: LOW wording (e.g. textbook words spoken hesitantly = recalled) adds nothing
  let agree = false;
  if (textPts) {
    const eyesClue = mobileClue || readingDown || sweepReading || sidePhone >= 25 || (away >= 20 && fluent >= 0.65);
    p = Math.min(100, p + textPts);
    if (!external) {
      // v51: wording alone = MEDIUM at most. Strong AI wording AND an eye clue (long fluent look-down, reading sweeps, same side) are two
      // independent kinds of evidence that agree, so HIGH is allowed (kept below 80 because no phone / typing / voice was seen).
      if (eyesClue && aiT.level === "HIGH") { agree = p >= RISK.high; p = Math.min(p, 79); }
      else p = Math.min(p, RISK.high - 1);
    }
    if (aiT.strong && p < RISK.medium) p = RISK.medium;
  }
  // v54: reading from the SAME screen (ChatGPT in another window): eyes fixed on the screen + fluent, flat, hesitation-free voice. Worth a review (MEDIUM), never HIGH alone.
  // v55 (Janani 30 Q2): also a long, very fluent answer with the eyes fixed on the screen and NO personal wording (generic definition) -
  // the typical look of reading ChatGPT / notes on the same screen. Q5 of the same report (fluency 78%, own words) stays LOW.
  const personal = aiT && aiT.structure ? !!aiT.structure.personal : null;
  const screenRead = r.glances <= 1 && gaze >= 0.95 && fl.words >= 20 && (
    (steadyBase >= 12 && flatPts > 0 && (fl.hes || 0) === 0 && fl.words >= 30) ||
    (fluent >= 0.85 && (fl.hes || 0) <= 1 && personal === false));
  if (screenRead && p < RISK.medium) p = RISK.medium;
  // v55 (Janani 30 Q3): looked DOWN for a large part of a LONG answer, again and again, while still talking (a little hesitant) = review.
  // Thinking also looks down, so this only reaches MEDIUM, never HIGH.
  const longDownRead = down >= 0.3 && r.glances >= 2 && fl.words >= 40 && fluent >= 0.45; // v78: was 35% / 3 looks / 50 words
  if (longDownRead && p < RISK.medium) p = RISK.medium;
  // v55 (Janani 30 Q6): ONE short phone detection (one event, under 5 s, eyes down < 45%) is too weak for HIGH on its own - keep it at review.
  const weakPhone = !fl.phoneConstant && phEv <= 1 && (r.phone_ms || 0) < 5000 && down < 0.45 && !sweepReading && !typingPts && !voicePts && !(textPts && agree);
  if (weakPhone && (phEv || (r.phone_ms || 0) > 0) && p > RISK.high - 1) p = RISK.high - 1;
  // v56: the answer came out in clean WRITTEN style (complete grammatical sentences, formal wording, no slips) = review, never HIGH alone
  const written = !!(aiT && aiT.speech && aiT.speech.style === "WRITTEN" && fl.words >= 25);
  if (written && p < RISK.medium) p = RISK.medium;
  // v58 (Janaji Q1): eyes DOWN for most of the answer (50%+), again and again, is reading even when the speech is slow / hesitant
  // (a candidate reading notes in a second language also hesitates). With textbook / structured wording it is HIGH (kept below 80: no phone seen).
  const heavyDown = down >= 0.4 && r.glances >= 2 && fl.words >= 20; // v78: 40% (was 50%) // v70: 2+ looks (was 3)
  const bookish = !!(aiT && (aiT.raw >= 20 || aiT.textbook.length >= 2));
  if (heavyDown && p < RISK.medium) p = RISK.medium;
  if (heavyDown && bookish && p < RISK.high) p = Math.min(79, RISK.high + 5);
  // v70 (Janani 43 Q1): ONE long look DOWN for most of the answer (85% of a 72-word answer, hesitant speech) was read from a phone in the
  // lap. Thinking glances down and comes back; it does not stay down for a whole answer. 70%+ down = review, 80%+ (or bookish / listed) = HIGH.
  const stayDown = down >= 0.6 && fl.words >= 25 && ms >= 12000 && !weakTrack; // v78: 60% (was 70%)
  const listed = !!(aiT && aiT.structure && (aiT.structure.lists || 0) >= 1);
  if (stayDown && p < RISK.medium) p = RISK.medium;
  if (stayDown && (down >= 0.7 || bookish || listed)) p = Math.max(p, Math.min(79, RISK.high + 5));
  // v62: MediaPipe signals for a phone that the gaze alone misses
  // (a) small reading sweeps while the eyes are ON the screen = text read from a phone held in front of the screen / a window on the screen
  const ssw = r.ssweeps || 0, screenSweeps = ssw >= 3 && fluent >= 0.4 && fl.words >= 15;
  if (screenSweeps && p < RISK.medium) p = RISK.medium;
  if (screenSweeps && (ssw >= 6 || (aiT && (aiT.raw >= 20 || (aiT.textbook || []).length >= 2)))) p = Math.max(p, Math.min(79, RISK.high + 5));
  // (b) a hand raised in front of the body for a while (MediaPipe Hands) - with the eyes down = phone in the hand
  const handS = (r.hand_ms || 0) / 1000, handDownS = (r.handDown_ms || 0) / 1000;
  const handPhone = handDownS >= 3 && fl.words >= 10;
  if (handPhone && p < RISK.medium) p = RISK.medium;
  if (handPhone && (phoneSeen || phEv || down >= 0.3)) p = Math.max(p, RISK.high + 10);
  // v63 (Janani 32): looked to the SAME side again and again while answering (phone / ChatGPT on a phone beside the screen) = review,
  // even without a phone seen; 4+ times with fluent speech = HIGH (kept below 80).
  const sideRepeat = sameSide >= 2 && sameSide >= 0.7 * sideTot && fl.words >= 15 && fluent >= 0.45;
  if (sideRepeat && p < RISK.medium) p = RISK.medium;
  if (sideRepeat && sameSide >= 4 && fluent >= 0.6) p = Math.max(p, Math.min(79, RISK.high + 5));
  if (agree) mobileCap = false; // the "kept at MEDIUM" note would contradict the HIGH result
  const risk = riskOf(p), reading = risk !== "LOW";
    const notes = [];
    if (screenSweeps) notes.push(`Small left-to-right reading movements of the eyes while looking AT the screen (${ssw}x): text read from the screen or from a phone held in front of it`);
    if (handPhone) notes.push(`A hand was raised in front of the body for ${Math.round(handS)}s, ${Math.round(handDownS)}s of it while looking down (holding a phone?)`);
    else if (handS >= 5) notes.push(`A hand was visible in front of the body for ${Math.round(handS)}s (gesturing, or holding something)`);
    if (phoneIgnored) notes.push("A phone-like object was visible during most of the interview (an object on the desk?), but in this answer the eyes did not go down to it, so it is not counted");
    if (heavyDown) notes.push(`Eyes were DOWN for ${Math.round(down * 100)}% of the answer, ${r.glances} separate times: reading notes / a phone is likely even though the speech was slow (a candidate reading in a second language also hesitates)`);
    if (thinkingCap && !phEv && !heavyDown) notes.push("Looked down / aside / away, but no phone, reading sweeps, keyboard sounds or another voice were seen, so this is treated as normal thinking and kept below the review level");
    if (mobileCap) notes.push("No phone was seen by the camera, so these mobile-reading clues are kept at MEDIUM (review) and not HIGH");
  if (downRepeat >= 36) notes.push(`Looked DOWN ${downGl} separate times while speaking fluently (glance at a phone / notes, speak, glance again)`);
  if (longStare >= 24) notes.push(`Looked away / down for ${Math.round(maxOffMs / 1000)}s at a stretch while the speech stayed fluent (${longOff} such stretch${longOff > 1 ? "es" : ""}); thinking is usually quiet, reading is not`);
  if (miniRead >= 14) notes.push(`Small left-to-right eye movements with a quick return were seen while the eyes were off the screen (${msw}x): a reading pattern, such as a phone`);
  if (sidePhone >= 25) notes.push(`Looked to the SAME side ${sameSide} time(s) while answering${(r.sideDown || 0) >= 2 ? ", with the head / eyes lowered" : ""} (a phone or notes lying beside the screen?)`);
    if (fl.typing) notes.push(`Keyboard-like clicks were heard ${fl.typing} time(s) on the candidate's audio while the question / answer ran (searching or chatting?)`);
    if (fl.readRepeat) notes.push(`Repeated reading pattern: looked at the SAME spot of the screen again ${fl.readRepeat} time(s) during this answer (centre -> zone -> centre, within 2 cm)`);
    if (fl.screenCh) notes.push(`The candidate's shared screen changed ${fl.screenCh} time(s) during this answer (window / tab switch - ChatGPT / notes?)`);
    if (fl.lipsStill) notes.push(`Sound on the candidate's audio while the lips were still ${fl.lipsStill} time(s) during this answer (another voice / played audio?)`);
    if (fl.armEv) notes.push(`Hand monitor: arm / hand moved ${fl.armEv} time(s) MORE than the candidate's normal level during this answer (${fl.armRaw || fl.armEv} alerts, about ${fl.armBase || 0} expected) - phone / typing?`);
    else if (fl.armRaw) notes.push(`Hand monitor: ${fl.armRaw} arm alert(s) in this answer = the candidate's normal level for this interview (about ${fl.armBase || 0} expected), not counted`);
    if (fl.yoloPhone) notes.push(`A mobile phone was seen at the candidate during this answer (YOLO / hand monitor)`);
    if (fl.yoloObj) notes.push(`YOLO object check: book / second screen / extra person seen ${fl.yoloObj} time(s) during this answer`);
    if (fl.garbled) notes.push("The speech-to-text repeated words on unclear audio: those repeats were NOT counted as hesitation");
    if (fl.voice2) notes.push("A different voice was heard during this answer (someone prompting / a recording?)");
    if (latePts) notes.push(`Silent for ${Math.round(fl.thinkMs / 1000)}s after the question, then a long fluent answer`);
    if (bookPts) notes.push("Wording is formal / textbook-like (" + fl.bookish + " bookish words) without any hesitation");
    if (flatPts) notes.push("Flat, read-out pitch (little variation in the voice)");
    if (evenRhythm) notes.push(`Even voice rhythm: ${fl.rhythm.runs} phrases of about ${fl.rhythm.avgS}s each with regular pauses, like reading aloud`);
    else if (fl.rhythm && fl.rhythm.cv >= 0.8) notes.push(`Irregular voice rhythm (bursts and stops), typical of speaking in own words`);
    if (textPts && aiT) notes.push("AI / ChatGPT-style wording: " + aiT.notes.join("; "));
    else if (aiT && aiT.recalled && !heavyDown) notes.push("Textbook wording, but spoken hesitantly: looks recalled from memory, not read (not counted)");
    if (agree) notes.push("The eyes (reading-like looks while speaking fluently) AND the textbook / AI wording point the same way, so this answer is rated HIGH even though no phone was seen");
    if (phEv) notes.push(`The camera logged "looking at a phone-like object" ${phEv} time(s) during this answer${fl.phoneEvAt && fl.phoneEvAt.length ? " (at " + fl.phoneEvAt.slice(0, 6).join(", ") + ")" : ""}; check the snapshots`);
    if (stayDown && !heavyDown) notes.push(`Eyes stayed DOWN for ${Math.round(down * 100)}% of the answer in one long look: reading a phone / notes below the camera is likely even though the speech was slow`);
    if (down >= 0.3 && fluent < 0.5 && phEv < 2 && !heavyDown && !stayDown) notes.push("Looked down while hesitating: normal thinking, not counted");
    if (phoneSeen) notes.push("A phone-like object was detected for " + Math.round(r.phone_ms / 1000) + "s (can be a false detection, check the photo evidence)");
    if (sweepReading) notes.push("Repeated slow side-to-side eye sweeps with a quick snap back (" + r.sweeps + "x in a row), a reading-line pattern");
    if (down >= 0.3 && fluent >= 0.5) notes.push("Eyes / head pointed down for " + Math.round(down * 100) + "% of the answer" + (phEv || phoneSeen ? " (phone or notes?)" : " (no phone seen)")); // v53: no contradiction with 'normal thinking'
    if (r.glances) { const w = []; if (side >= .1) w.push("sideways " + Math.round(side * 100) + "% of the time"); if (down >= .1) w.push("downwards " + Math.round(down * 100) + "% of the time"); notes.push("Looked off-screen " + r.glances + " time(s)" + (w.length ? " (" + w.join(", ") + ")" : "")); }
    if (r.mapped && (dl + dr + du + dd) >= 0.05) notes.push(`Outside the calibrated screen: left ${Math.round(dl * 100)}%, right ${Math.round(dr * 100)}%, above ${Math.round(du * 100)}%, below ${Math.round(dd * 100)}% of the answer` + (sideBonus >= 8 ? `; mostly ${dirName}, something may be on that side (second screen / mobile)` : ""));
    if (steady >= 5) notes.push("Eyes stayed on the screen for the whole answer with fluent speech (also normal when looking at the interviewer); weak signal only");
    if (away >= 20 && !weakTrack) notes.push("Looked away repeatedly while speaking continuously; may be reading, may be thinking");
    if (!reading && off >= 0.35 && fluent < 0.6) notes.push("Looked away while hesitating or repeating, which looks like thinking, not reading");
    if (lostMs >= 3000) notes.push(`Face not visible for ${Math.round(lostMs / 1000)}s (${Math.round(lostShare * 100)}% of this answer: screen-share layout / camera); that time is NOT scored${weakTrack ? ", so the reading check is unreliable for this answer" : ""}`);
    if (!notes.length || (!reading && !phoneSeen && off < 0.35)) notes.unshift("No reading pattern seen");
    if (reading) notes.push("Score " + p + "/100, so please verify manually");
    const speech = fl.words ? ` (speech: ${fl.words} words, fluency ${Math.round(fluent * 100)}%${fl.hes ? ", " + fl.hes + " hesitation(s)" : ""})` : "";
    // v54: ONE plain line for the eye-movement table (the full details stay in the AI-answer table)
    const pc = (x) => Math.round(x * 100) + "%";
    const sp = fl.words ? (fluent >= 0.7 ? "fluent speech" : fluent >= 0.45 ? "some pauses" : "hesitant speech") : "little speech";
    let line;
    if (risk === "LOW") {
      line = phoneIgnored ? `Not reading: eyes on screen ${pc(gaze)}, did not look down at the object on the desk.`
        : down >= 0.3 || off >= 0.35 ? `Thinking, not reading: looked away ${pc(off)} with ${sp}.`
        : `Normal: eyes on screen ${pc(gaze)}, ${sp}${aiT && aiT.speech && aiT.speech.style === "SPOKEN" ? ", own-words style (" + aiT.speech.slips + " slips)" : ""}.`;
    } else {
      const why = [];
      if (phoneSeen || phEv) why.push(`phone seen${phEv ? " " + phEv + "x" : ""}`);
      if (stayDown && !heavyDown && !(readingDown || downRepeat >= 36)) why.push(`eyes stayed down ${pc(down)} of the answer (one long look)`);
      else if (heavyDown && !(readingDown || downRepeat >= 36)) why.push(`eyes down ${pc(down)} of the answer (${r.glances} times)`);
      else if (readingDown || downRepeat >= 36) why.push(`looked down ${pc(down)} while speaking fluently`);
      else if (down >= 0.3) why.push(longDownRead ? `looked down ${pc(down)} again and again in a long answer` : `looked down ${pc(down)}`);
      if (sweepReading || miniRead >= 28) why.push("reading-line eye movement");
      if (sidePhone >= 25 || sideRepeat) why.push(`looked ${sL >= sR ? "LEFT" : "RIGHT"} ${sameSide} times`);
      if ((steady >= 8 || screenRead) && !why.length) why.push(`eyes fixed on screen ${pc(gaze)} with fluent speech`);
      if (flatPts) why.push("flat, read-out voice");
      if (screenRead && personal === false && !why.some((w) => w.startsWith("eyes fixed"))) why.push(`eyes fixed on screen ${pc(gaze)}, generic wording`);
      if (fl.typing) why.push("typing sounds");
      if (fl.voice2) why.push("another voice");
      if (screenSweeps) why.push(`reading eye movements on the screen (${ssw}x)`);
      if (handPhone) why.push(`hand raised + eyes down ${Math.round(handDownS)}s`);
      if (written) why.push("written-style sentences, no slips");
      if (textPts) why.push("AI / textbook wording");
      if (!why.length) why.push(`looked away ${pc(off)} with ${sp}`);
      line = `${risk === "HIGH" ? "Likely reading" : "Possible reading"}: ${why.slice(0, 3).join(" + ")}.`;
    }
    return { ...r, aiText: aiT, line, phoneIgnored, phoneEv: phEv, agree, assessed: true, mobileClue: !!mobileClue, external: !!external, gaze: Math.round(gaze * 100), reading, points: p, risk, obs: notes.join(". ") + "." + speech };
  }

  // v39: SESSION-level pattern. One odd answer can be thinking; the SAME suspicious pattern again and again across answers is much less likely to be.
  // rows = analysed answers (the objects returned by analyseQ). Returns { risk, why[] }.
  function sessionRisk(rows) {
    const u = (rows || []).filter((x) => x && x.assessed), n = u.length;
    if (!n) return { risk: "N/A", why: [] };
    const high = u.filter((x) => x.risk === "HIGH").length, flagged = u.filter((x) => x.risk !== "LOW").length;
    const mob = u.filter((x) => x.mobileClue && x.risk !== "LOW").length, ext = u.filter((x) => x.external).length;
    const why = []; let risk = high / n >= 0.4 ? "HIGH" : flagged ? "MEDIUM" : "LOW";
    // v40: LOW / MEDIUM / HIGH stay balanced. HIGH needs real repetition or an outside clue, one odd answer is only MEDIUM.
    if (n >= 3 && flagged >= 2 && flagged / n >= 0.5) {
      why.push(flagged + " of " + n + " answers were flagged: a repeated pattern, not a one-off");
      if (risk === "MEDIUM" && ((ext >= 1 && flagged >= 2) || (mob >= 3 && flagged / n >= 0.75))) risk = "HIGH";
    }
    if (mob >= 2) why.push("the same mobile-reading clues (fluent speech + repeated look-down / long stare) appeared in " + mob + " answers");
    if (high >= 1 && risk === "LOW") risk = "MEDIUM";
    return { risk, why };
  }
  // v61: rows = [{ gaze (0-100), glances, words, lost_ms, answer_ms }] of the ASSESSED answers -> which answers had the eyes fixed on the screen,
  // and whether that happened in MOST answers (3+ and 60%+): a phone held in front of the screen / text on the screen keeps the eyes still.
  function fixedGazeSession(rows) {
    const R = rows || [], idx = [];
    R.forEach((r, i) => { if (r.gaze >= 93 && (r.glances || 0) <= 1 && (r.words || 0) >= 15 && (r.lost_ms || 0) < 0.3 * Math.max(1, r.answer_ms || 0)) idx.push(i); });
    return { on: R.length >= 3 && idx.length >= 3 && idx.length / R.length >= 0.6, idx, of: R.length };
  }
  const THINK_TALK = /\b(can you (please )?repeat|repeat (the|that|your) question|pardon|i('m| am) not (really |very )?sure|i don'?t (know|remember)|let me (think|recall)|i forgot|one (second|minute)|how (do|can) i (say|put|explain))\b/i;
  const OWN_EXP_RE = /\b(in|for|on) (my|our) (last |previous |final year |college |current )?(project|company|internship|team|work|job)\b|\b(i|we) (built|worked|did|had|faced|implemented|developed|created|fixed|tried)\b/i;
  function talkCheck(r, a0, fl, ans) {
    fl = fl || {}; ans = ans || ""; if (!a0 || !a0.assessed) return null;
    const slips = (fl.aiText && fl.aiText.speech && fl.aiText.speech.slips) || 0, hes = fl.hes || 0, fluent = fl.fluent ?? 0.5, words = fl.words || 0;
    const askRepeat = THINK_TALK.test(ans);
    const thinkingTalk = askRepeat || (slips >= 2 && (hes >= 1 || fluent < 0.7)) || (hes >= 2 && fluent < 0.8);
    const hardEv = (r.phone_ms || 0) >= 2000 || (!a0.phoneIgnored && (fl.phoneEv || 0) >= 2) || (r.sweeps || 0) >= 3 || (r.ssweeps || 0) >= 3 || (r.hand_ms || 0) >= 3000 || fl.typing || fl.voice2;
    const gz = (a0.gaze || 0) / 100;
    // v67 (Janani 34, corrected ground truth: EVERY answer was read from a mobile): "sorry, can you repeat" / self-corrections while
    // looking down are NOT proof of thinking - she said them while reading the phone. Looking down is never lowered by the speech any more.
    void thinkingTalk; void hardEv;
    const screenRead = a0.risk === "LOW" && gz >= 0.8 && (r.glances || 0) <= 1 && words >= 25 && hes === 0 && !askRepeat && !OWN_EXP_RE.test(ans) && (r.answer_ms || 0) >= 8000;
    if (screenRead) {
      return { ...a0, risk: "MEDIUM", reading: true, screenRead: true, points: Math.max(a0.points || 0, RISK.medium + 5),
        line: `Possible reading from the SCREEN: eyes on the screen ${a0.gaze}% with ${(r.glances || 0) ? "only 1 glance" : "no glance"} away, ${words} words and no pause to think.`,
        obs: `Eyes stayed on the screen for ${a0.gaze}% of a ${words}-word answer with ${(r.glances || 0) ? "only one glance" : "no glance"} away and no hesitation at all. Answering from memory usually includes a look away or a pause to think; reading ChatGPT / notes on the same screen (or a phone held in front of it) does not. Ask the candidate to share the whole screen, or ask a follow-up from their own project.` + (a0.obs ? " Eye details: " + a0.obs : "") };
    }
    return null;
  }
  // v67: the same reading pattern in MOST answers (3+ and 60%+) is stronger than one answer alone: each flagged answer gets +12 points
  function sessionBoost(list) {
    const L = (list || []).filter((a) => a && a.assessed), flagged = L.filter((a) => a.risk !== "LOW");
    if (!(flagged.length >= 3 && flagged.length / Math.max(1, L.length) >= 0.6)) return { on: false, flagged: flagged.length, of: L.length };
    for (const a of flagged) {
      a.points = Math.min(100, (a.points || 0) + 12); a.risk = riskOf(a.points); a.sessionBoost = true;
      a.line = (a.line || "").replace(/\.?$/, "") + `. Same pattern in ${flagged.length} of ${L.length} answers.`;
    }
    return { on: true, flagged: flagged.length, of: L.length };
  }
  root.RiskModel = { RISK, riskOf, analyseQ, sessionRisk, fixedGazeSession, talkCheck, sessionBoost };
  if (typeof module !== "undefined" && module.exports) module.exports = root.RiskModel;
})(typeof window !== "undefined" ? window : globalThis);
