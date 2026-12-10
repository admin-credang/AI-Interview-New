"""
HUMAN OR AI CHECK (interviewer-only)
====================================

One flag in the candidate report that answers:

    "Was a real, live human answering in their own words,
     or are there signs of an AI (deepfake / virtual camera /
     AI-written answers)?"

It combines signals that are already collected:

  Live-person check  (is a real person in front of the camera?)
    * Virtual camera         - OBS, ManyCam, deepfake camera apps ...
    * Blinking               - real people blink ~8-20 times a minute;
                               a photo, a looped video or many deepfakes
                               blink almost never
    * Head movement          - a real person is never perfectly still
    * Face on camera         - share of the time one face was visible
    * Extra faces            - someone else in the room

  Voice  (human voice or AI voice?)  - measured in the browser
    * Virtual mic / voice changer - VB-Cable, Voicemod, VoiceMeeter ...
    * Digital silence        - a real mic always hears room noise
                               between words; audio fed from software
                               (TTS / voice cloning) is perfectly silent
    * Flat pitch             - robotic, monotone voice
    * Even loudness          - TTS loudness hardly changes
    * Breathing pauses       - people pause to breathe / think
    * High frequencies       - many AI voices have none above 7 kHz

    * Voice vs lips          - voice heard while the lips do not move
                               (someone else / played-back AI voice)

    * Lip-sync               - does the mouth move IN TIME with the voice?
                               (acting while another / AI voice answers)
    * Lips moving, no sound  - miming / whispering
    * Two voices             - two pitch groups in an answer (server) or
                               in the whole interview (browser)

  Also (from the Live Interview Guard):
    * Phone in view          - with snapshot evidence
    * Read-out voice         - per answer: flat pitch, even rhythm, no
                               um / uh -> sounds read out

  AI-written answers  (are the answers the candidate's own?)
    * Answer wording         - stock AI phrases, essay structure,
                               bullet / markdown text, no personal words
    * Pasted answers         - text pasted into the answer box
    * Reading pattern        - eye sweeps like reading from a screen
    * Second screen          - often looking away / phone seen
    * Leaving the page       - switching tabs during the interview

Every signal adds risk points. The verdict is:

    HUMAN         - no meaningful sign of AI
    REVIEW        - some signs, or not enough data: watch the recording
    AI_SUSPECTED  - strong signs (or a critical one, e.g. AI voice,
                    virtual camera, no blinking at all)

IMPORTANT: these are INDICATORS, not proof. A person must review the
report before any decision. All thresholds are constants below.
"""

from __future__ import annotations

import re
from collections import Counter
from typing import Iterable


# ---------------------------------------------------------
# THRESHOLDS (tune here)
# ---------------------------------------------------------

VERDICT_AI_AT = 55        # total points -> AI_SUSPECTED
VERDICT_REVIEW_AT = 25    # total points -> REVIEW

# live-person signals need at least this much camera time
MIN_OBSERVED_MS = 60_000
MIN_FACE_MS = 30_000

BLINKS_PER_MIN_BAD = 2.0      # below = almost no blinking
BLINKS_PER_MIN_LOW = 5.0      # below = unusually few blinks
MOTION_STILL_BELOW = 3        # 1/10000 frame per second
FACE_SHARE_LOW = 0.5

# voice (needs this much voiced speech)
MIN_SPEECH_MS = 30_000
VOICE_PITCH_FLAT_BELOW = 1.5       # semitones
VOICE_LOUDNESS_EVEN_BELOW = 2.5    # dB
VOICE_DIGITAL_SILENCE_SHARE = 0.7  # of the frames between words
VOICE_MIN_SILENCE_FRAMES = 40
VOICE_PAUSES_PER_MIN_LOW = 3
VOICE_HF_RATIO_LOW = 20            # 1/10000 of the voice energy

# lip-sync acting (mouth vs voice loudness, 3 s windows)
SYNC_MIN_WINDOWS = 8
SYNC_BAD_BELOW = 0.2
SYNC_WARN_BELOW = 0.3
# miming: lips moving with no voice, share of answer time with a face
MIMING_SHARE = 0.15
MIMING_MIN_MS = 10_000
# two voices from the browser pitch histogram (whole interview)
HIST_BASE_HZ = 50
HIST_FRAME_S = 0.05
HIST_MIN_SHARE = 0.15

# lip-sync (needs this much speech while the face is visible)
MIN_LIPSYNC_MS = 20_000
LIPS_STILL_BAD = 0.5
LIPS_STILL_WARN = 0.3

# answer wording
MIN_ANSWER_WORDS = 15          # short definitions are judged too
ANSWER_AI_LIKE_AT = 0.5       # per answer score 0..1 (lower = more sensitive)
ANSWERS_SHARE_BAD = 0.5
ANSWERS_SHARE_WARN = 0.25
ANSWERS_CRITICAL_AT = 40      # answer-signal points -> AI_SUSPECTED
READ_LONG_WORDS_MIN = 120     # words: a long answer ...
READ_LONG_WORDS_SHARE = 9     # ... with >= 9% words of 10+ letters
STYLE_OWN_AT = 0.15           # answers at / below this = clearly own words
STYLE_JUMP_AT = 0.3           # ... and one at / above this = style jump
JUDGE_AI_AT = 60              # AI judge probability -> AI-like answer
JUDGE_HUMAN_AT = 15           # AI judge probability -> own words
JUDGE_SURE_AT = 80            # judge alone is enough from here (fluent text)
JUDGE_NEEDS_SCORE = 0.2       # below JUDGE_SURE_AT the text rules must agree
VOICE_CRITICAL_AT = 26        # voice-signal points -> AI_SUSPECTED

VIRTUAL_CAMERA_WORDS = re.compile(
    r"obs|virtual|manycam|snap ?camera|xsplit|camtwist|mmhmm|"
    r"nvidia broadcast|vcam|splitcam|youcam|e2esoft|chromacam|"
    r"avatarify|deepfake|deep ?live|xpression|facerig|morph ?cam",
    re.I,
)


def is_virtual_camera(label: str | None) -> bool:
    return bool(label and VIRTUAL_CAMERA_WORDS.search(label))


# ---------------------------------------------------------
# ANSWER WORDING
# ---------------------------------------------------------

# phrases that AI chat assistants use far more than people speaking
AI_PHRASES = [
    r"in summary",
    r"in conclusion",
    r"to summari[sz]e",
    r"overall,",
    r"it(?:'s| is) (?:important|worth|crucial) to (?:note|mention|consider)",
    r"plays? a (?:crucial|vital|key|pivotal|significant) role",
    r"key (?:aspects?|considerations?|factors?|takeaways?)",
    r"additionally",
    r"furthermore",
    r"moreover",
    r"leverag\w*",
    r"delv\w+",
    r"robust",
    r"seamless\w*",
    r"comprehensive",
    r"streamlin\w*",
    r"facilitat\w*",
    r"utiliz\w*",
    r"in today'?s (?:fast-paced|digital|modern|world)",
    r"best practices?",
    r"foster\w*",
    r"enhanc\w+",
    r"ensur\w+",
    r"a (?:wide|broad|diverse) (?:range|array|variety) of",
    r"various",
    r"(?:first|second|third)ly",
    r"lastly",
    r"by doing so",
    r"this (?:approach|ensures|allows|enables)",
    r"tailored",
    r"holistic",
    r"paradigm",
    r"landscape",
    # resume / ChatGPT "experience" stock phrases
    r"actionable insights?",
    r"valuable insights?",
    r"useful insights?",
    r"key performance indicators?",
    r"stakeholders?",
    r"cross-functional",
    r"data-driven",
    r"spearhead\w*",
    r"proven track record",
    r"in my previous role as",
    r"collaborated (?:closely )?with",
    r"(?:plain|simple) language",
    r"core takeaway",
    r"confirm(?:ing)? comprehension",
    r"align(?:ed|s)? with",
    # textbook / dictionary definitions
    r"(?:is|are) a (?:branch|subset|subfield) of",
    r"refers to",
    r"is the process of",
    r"widely used",
    # STAR / interview-template answers
    r"one (?:challenge|problem|difficult\w*) i (?:faced|encountered)",
    r"to overcome (?:this|it|the)",
    r"as a result",
    r"(?:was|were) satisfied",
    r"i prioriti[sz]ed",
    r"communicated (?:regularly|clearly|effectively)",
    r"broke (?:the|it|them) (?:\w+ )?into smaller",
    r"depending on (?:the )?(?:context|situation|use case|requirement\w*)",
    # resume / HR cliches
    r"key strengths?",
    r"attention to detail",
    r"quick learner",
    r"passionate about",
    r"real-world (?:problems?|applications?|scenarios?)",
    r"(?:drive|deliver|add) (?:business )?value",
    r"work (?:effectively|well|collaboratively) (?:in|with|as) (?:a )?team",
    r"strong (?:analytical|communication|problem-solving|technical) skills",
    r"adapts? (?:easily|quickly) to",
    r"(?:fast-paced|dynamic) environment",
    r"focus(?:es)? on",
    r"based on a (?:related|common|shared)",
    # explanatory textbook verbs
    r"(?:is|are) defined as",
    r"consists? of",
    r"occurs when",
    r"(?:is|are) (?:commonly|typically|generally|primarily) used",
    r"(?:a|an) (?:concise|efficient|powerful|popular|versatile) (?:way|tool|library|language|method)",
    r"architectural style",
    r"meaning (?:that|each)",
    r"without (?:explicitly|modifying|affecting)",
    r"(?:extract|derive|gain) (?:meaningful|valuable|actionable|useful) insights",
]
_AI_PHRASE_RE = re.compile(r"\b(?:" + "|".join(AI_PHRASES) + r")", re.I)

# words people use when they speak from their own experience, hedge,
# or explain to a learner ("us"). ("you / your" is NOT counted: generic
# AI advice is written to "you" too.)
PERSONAL_RE = re.compile(
    r"\b(i|i'm|i've|i'd|me|my|mine|we|our|us|actually|basically|"
    r"like|you know|i think|i guess|i mean|i believe|honestly|kind of|"
    r"sort of|maybe|probably|perhaps|not sure|mostly|something like|"
    r"um+|uh+|hmm+|so yeah|okay so)\b",
    re.I,
)

# ---- AI writing patterns ----
# "a high-level, interpreted, general-purpose language": stacked adjectives
_ADJ = r"(?:[a-z]+-[a-z]+|[a-z]+(?:al|ive|ed|ic|ous|able|ible|ful|less|ent|ant|ary|ory))"
_STACKED_ADJ_RE = re.compile(
    rf"\b(?:a|an|the)\s+{_ADJ},\s+{_ADJ},?\s+(?:and\s+)?[a-z][\w-]*\s+[a-z]\w+",
    re.I,
)
# "readability and versatility": pairs of abstract nouns
_ABSTRACT = r"[a-z]+(?:ity|ness|ism|ance|ence|ment|tion|sion|ility)"
_ABSTRACT_PAIR_RE = re.compile(
    rf"\b{_ABSTRACT}\s+and\s+{_ABSTRACT}\b", re.I
)
# ", which simplifies ..." / "without requiring ...": cause -> benefit
_WHICH_BENEFIT_RE = re.compile(
    r",\s*which\s+(?:\w+\s+){0,2}(?:simplif|allow|enabl|make|help|improv|"
    r"reduc|increas|ensur|provid|lets|mak)\w*",
    re.I,
)
_WITHOUT_RE = re.compile(
    r"\bwithout\s+(?:requiring|needing|the need|having to|any need)\b", re.I
)

# ---- spoken / non-standard human patterns ----
SPOKEN_PATTERNS = [
    r"\bhelps? (?:us|me|you|them|people) to\b",     # "help us to"
    r"\bit will (?:help|be|use|do|give|take)\b",       # odd future tense
    r"\bcan able to\b",
    r"\b(?:something|some things|stuff|etc)\b",       # vague words
    r"\balso\s*[.!?]",                                 # "... also."
    r"\bfor (?:doing|making|getting|creating)\b",
    r"\b(?:so|and) (?:then|like)\b",
]
_SPOKEN_RE = re.compile("|".join(SPOKEN_PATTERNS), re.I)

# template placeholders: an AI-written sample answer copied as it is
_TEMPLATE_RE = re.compile(
    r"\b(?:xyz|abc|acme)\s+(?:corp\w*|company|inc|ltd|pvt|solutions|"
    r"technologies|tech|industries|bank|hospital|retail)\b"
    r"|\[(?:company|name|project|role|your [a-z ]+|insert [a-z ]+)\]"
    r"|\b(?:company|project|client) [xyz]\b",
    re.I,
)

# questions about the candidate's OWN experience
EXPERIENCE_QUESTION_RE = re.compile(
    r"tell me about|describe a (?:time|situation|project|scenario|challenge)"
    r"|discuss a time|a time when you|give an example|how did you"
    r"|your (?:own |previous |recent |current )?(?:project|experience|role|team)"
    r"|introduce yourself|walk me through",
    re.I,
)
_FIRST_PERSON_RE = re.compile(r"\b(i|i'm|i've|i'd|me|my|we|our|us)\b", re.I)

# "X is a ... that / used to / for ..." textbook definition (anywhere)
_DEFINITION_RE = re.compile(
    r"\b(?:is|are)\s+(?:a|an)\s+(?:[\w-]+\s){0,5}?(?:that|which|used|for|of|in|to)\b",
    re.I,
)
# formal / written connectives
_WRITTEN_RE = re.compile(
    r"\b(?:which|such as|as well as|including|in order to|depending on|by using|"
    r"allows?|enables?|consists? of|occurs?|is used to|are used to|commonly|"
    r"typically|generally|efficient\w*|concise|various|without|whereas|"
    r"therefore|however|in addition|thus|known as|meaning)\b",
    re.I,
)
# lists of 3+ items in one sentence ("A, B, C and D")
_LIST_RE = re.compile(r"(?:\b[\w-]+(?:\s[\w-]+){0,2},\s){2,}(?:and\s|or\s)?[\w-]+", re.I)
# spoken markers people use and models do not
_SPOKEN_MARKERS_RE = re.compile(
    r"\b(?:so|like|actually|basically|okay|ok|um+|uh+|you know|i think|"
    r"i guess|i mean|kind of|sort of|yeah|na|da|sir|mam|madam)\b",
    re.I,
)
# concrete own details: "in my final year project", "my guide", "82 percent"
_CONCRETE_RE = re.compile(
    r"\b(?:in my (?:final year |last |previous |college |)project|my (?:guide|team lead|manager|"
    r"college|internship)|\d+\s?(?:percent|%|rows|users|days|months))\b",
    re.I,
)
_SLIP_RE = re.compile(r"\b(\w{2,})\s+\1\b", re.I)

_MARKDOWN_RE = re.compile(r"(\*\*|__|^#{1,6}\s|^\s*[-*•]\s|^\s*\d+[.)]\s)", re.M)
_SENTENCE_RE = re.compile(r"[.!?]+(?:\s|$)")


def answer_ai_likeness(text: str | None, question: str | None = None) -> dict | None:
    """
    0..1 = how much ONE answer reads like AI-written text.
    None when the answer is too short to judge.

    AI signs: stock AI phrases, markdown / lists, long essay sentences,
    stacked adjective openings, abstract noun pairs, ", which simplifies
    ... without requiring ..." clauses, balanced uniform sentences, no
    hedging or personal voice.
    Human signs: fillers ("basically", "um"), hedging ("I think",
    "maybe"), talking to a learner ("us", "you"), spoken / non-standard
    phrasing ("help us to", "it will help", "something", "... also").
    """

    text = strip_question_echo(str(text or "").strip(), question)
    words = re.findall(r"[A-Za-z']+", text)

    if len(words) < MIN_ANSWER_WORDS or is_skipped(text):
        return None

    n = len(words)
    reasons = []
    human = []

    phrases = len(_AI_PHRASE_RE.findall(text))
    phrase_density = phrases / n * 100          # per 100 words
    personal = len(PERSONAL_RE.findall(text))
    personal_density = personal / n * 100
    markdown = len(_MARKDOWN_RE.findall(text))

    sentences = [x for x in _SENTENCE_RE.split(text) if x.strip()]
    lengths = [len(re.findall(r"[A-Za-z']+", x)) for x in sentences]
    lengths = [x for x in lengths if x]
    avg_sentence = n / max(1, len(sentences))

    score = 0.0

    # stock AI phrases (3+ per 100 words is very unusual in speech)
    score += min(0.45, phrase_density / 2.5 * 0.45)
    if phrases >= 1:
        reasons.append(f"{phrases} typical AI / textbook phrase(s)")

    # bullet points / bold text / numbered lists inside an answer
    if markdown:
        score += min(0.3, 0.15 * markdown)
        reasons.append("list / markdown formatting")

    # long, essay-like sentences
    if avg_sentence >= 22:
        score += 0.1
        reasons.append("long essay-style sentences")

    # "a high-level, interpreted, general-purpose language"
    if _STACKED_ADJ_RE.search(text):
        score += 0.15
        reasons.append("stacked adjective list (encyclopedia style)")

    # "readability and versatility"
    pairs = len(_ABSTRACT_PAIR_RE.findall(text))
    if pairs:
        score += min(0.2, 0.1 * pairs)
        reasons.append("abstract noun pairs")

    # ", which simplifies ... without requiring ..."
    if _WHICH_BENEFIT_RE.search(text) or _WITHOUT_RE.search(text):
        score += 0.1
        reasons.append("cause-and-benefit explanation clause")

    # textbook definitions: "X is a ... that / used to ..."
    defs = len(_DEFINITION_RE.findall(text))
    if defs:
        score += min(0.25, 0.12 * defs)
        reasons.append("textbook definition sentence(s)")

    # written connectives (which, such as, allows, consists of ...)
    written = len(_WRITTEN_RE.findall(text)) / n * 100
    if written >= 4:
        score += 0.2
        reasons.append("formal written connectives")
    elif written >= 2.5:
        score += 0.1

    # technique lists "A, B, C and D" in one breath
    lists = len(_LIST_RE.findall(text))
    if lists:
        score += min(0.15, 0.08 * lists)
        reasons.append("lists of 3+ items")

    # balanced, uniform sentences (3+ sentences of nearly equal length)
    if len(lengths) >= 3:
        mean = sum(lengths) / len(lengths)
        sd = (sum((x - mean) ** 2 for x in lengths) / len(lengths)) ** 0.5
        if mean >= 10 and sd / mean < 0.3:
            score += 0.1
            reasons.append("balanced, uniform sentences")

    # clean written English: long answer, no spoken markers, no slips
    spoken_markers = len(_SPOKEN_MARKERS_RE.findall(text))
    slips = len(_SLIP_RE.findall(text))
    if n >= 25 and spoken_markers == 0 and slips == 0:
        score += 0.15
        reasons.append("clean written-style English (no spoken markers or slips)")

    # few personal / hedging words -> sounds like a textbook, not a person
    if personal_density < 1.5:
        score += 0.15
        reasons.append("no personal voice or hedging")
    elif personal_density >= 6:
        score -= 0.15
        human.append("personal / spoken words")

    # concrete own details (my final year project, 82 percent, my guide)
    if _CONCRETE_RE.search(text):
        score -= 0.2
        human.append("concrete own details")

    # broken / transcribed spoken English ("they are using to the ...") is
    # the candidate's own speech, not AI text
    broken = is_broken_english(text)
    long_words = sum(1 for w in words if len(w) >= 10) / n * 100
    if broken and n >= READ_LONG_WORDS_MIN and long_words >= READ_LONG_WORDS_SHARE:
        # a long answer full of advanced vocabulary but broken grammar:
        # someone READING a written (AI) text aloud, garbled by the
        # transcription - not their own spontaneous speech
        broken = False
        score += 0.3
        reasons.append(
            "long answer with advanced vocabulary but broken grammar "
            "(likely read aloud, garbled by the transcription)"
        )
    elif broken:
        score -= 0.3
        human.append("broken / spoken English (own speech)")

    # spoken markers / slips (people talk like this, models don't)
    if spoken_markers >= 2:
        score -= min(0.3, 0.1 * spoken_markers)
        human.append("spoken markers (so / like / actually / okay)")
    if slips:
        score -= min(0.2, 0.1 * slips)
        human.append("repeated words / slips")

    # spoken, non-standard phrasing (people talk like this, models don't)
    spoken = len(_SPOKEN_RE.findall(text))
    if spoken:
        score -= min(0.3, 0.15 * spoken)
        human.append("spoken / non-standard phrasing")

    # "XYZ Corp", "[Company]": an AI sample answer copied as it is
    if _TEMPLATE_RE.search(text):
        score += 0.5
        reasons.append("template placeholder (e.g. 'XYZ Corp') from an AI sample answer")

    # asked about their OWN experience, answered with generic text
    if (
        question
        and EXPERIENCE_QUESTION_RE.search(question)
        and not _FIRST_PERSON_RE.search(text)
        and not broken
        and score >= 0.2
    ):
        score += 0.3
        reasons.append("generic answer to a question about own experience")

    # long polished answers are more often read out
    if n >= 150:
        score += 0.05

    score = round(max(0.0, min(1.0, score)), 2)

    return {"score": score, "words": n, "reasons": reasons, "human_signs": human}


# ---------------------------------------------------------
# BUILD THE FLAG
# ---------------------------------------------------------

def _signal(key, group, label, status, detail, points=0):
    return {
        "key": key,
        "group": group,        # face | voice | answers
        "label": label,
        "status": status,      # ok | warn | bad | na
        "detail": detail,
        "points": int(points),
    }


def _two_voices_from_hist(hist) -> dict | None:
    """Browser pitch histogram -> {gap, share} when two voices, else None."""

    try:
        from app.services.voice_readout_service import is_two_voices, two_groups
    except Exception:  # numpy missing on a very small install
        return None

    if not isinstance(hist, list) or sum(int(h or 0) for h in hist) < 100:
        return None
    values = [i for i, h in enumerate(hist) if h]
    weights = [int(hist[i]) * HIST_FRAME_S for i in values]
    try:
        groups = two_groups(values, weights)
    except Exception:
        return None
    if (
        groups
        and groups["share"] >= HIST_MIN_SHARE
        and is_two_voices(groups, groups["minority_weight"])
    ):
        return groups
    return None


def build_human_ai_report(
    *,
    identity: dict | None = None,   # not used: the ID check is its own section
    events: Iterable[dict] | None = None,
    gaze: dict | None = None,
    liveness: dict | None = None,
    answers: Iterable[str | None] | None = None,
    camera_required: bool = False,
    voice_answers: dict | None = None,
    evidence: Iterable[dict] | None = None,
    judge: dict | None = None,
) -> dict:

    signals: list[dict] = []
    critical: list[str] = []

    counts = Counter(
        (e or {}).get("type") for e in (events or []) if isinstance(e, dict)
    )
    liveness = liveness or {}

    # ---------------- PRESENCE ----------------

    # The ID card check is reported SEPARATELY (its own report section).
    # This flag only answers: was the person in the interview a live
    # human (face + voice) answering in their own words?

    # virtual camera
    label = liveness.get("camera_label")
    virtual = bool(
        liveness.get("virtual_camera")
        or is_virtual_camera(label)
        or counts.get("virtual_camera")
    )
    if virtual:
        signals.append(_signal(
            "virtual_camera", "face", "Camera source", "bad",
            "A virtual camera app was used"
            + (f" ({label})" if label else "")
            + ". The video may be fake or AI-generated.", 30))
        critical.append("Virtual camera")
    elif liveness.get("observed_ms"):
        signals.append(_signal(
            "virtual_camera", "face", "Camera source", "ok",
            "A normal webcam was used."))
    else:
        signals.append(_signal(
            "virtual_camera", "face", "Camera source", "na",
            "No camera data." if camera_required
            else "Camera was not required for this interview."))

    observed = int(liveness.get("observed_ms") or 0)
    face_ms = min(int(liveness.get("face_ms") or 0), observed) if observed else 0
    enough = observed >= MIN_OBSERVED_MS and face_ms >= MIN_FACE_MS

    if enough:
        minutes = face_ms / 60000
        blinks = int(liveness.get("blinks") or 0)
        rate = blinks / minutes if minutes else 0

        if rate < BLINKS_PER_MIN_BAD:
            # blink counting depends on the webcam and the eyes (glasses,
            # lighting), so on its own it is only a warning: it becomes a
            # strong sign only together with a perfectly still head
            still = int(liveness.get("motion") or 0) < MOTION_STILL_BELOW
            signals.append(_signal(
                "blinks", "face", "Blinking", "bad" if still else "warn",
                f"Very few blinks counted ({blinks} in {minutes:.1f} min of "
                "face time)"
                + (" and the head stayed perfectly still: a photo / looped "
                   "video is possible." if still else
                   " - can be the webcam / lighting; check the recording."),
                25 if still else 8))
            if still:
                critical.append("No blinking + still head")
        elif rate < BLINKS_PER_MIN_LOW:
            signals.append(_signal(
                "blinks", "face", "Blinking", "warn",
                f"Few blinks ({rate:.1f} per minute; people usually "
                "blink 8-20 times a minute).", 8))
        else:
            signals.append(_signal(
                "blinks", "face", "Blinking", "ok",
                f"Natural blinking ({rate:.1f} per minute)."))

        motion = int(liveness.get("motion") or 0)
        if motion < MOTION_STILL_BELOW:
            signals.append(_signal(
                "motion", "face", "Head movement", "warn",
                "The head stayed almost perfectly still the whole time "
                "(possible still image).", 12))
        else:
            signals.append(_signal(
                "motion", "face", "Head movement", "ok",
                "Natural small head movements."))

        share = face_ms / observed
        if share < FACE_SHARE_LOW:
            signals.append(_signal(
                "face_time", "face", "Face on camera", "warn",
                f"A face was visible only {round(share * 100)}% of the time.", 8))
        else:
            signals.append(_signal(
                "face_time", "face", "Face on camera", "ok",
                f"A face was visible {round(share * 100)}% of the time."))
    elif camera_required:
        signals.append(_signal(
            "blinks", "face", "Blinking / head movement", "na",
            "Not enough camera time to measure (less than 1 minute)."))

    if counts.get("multiple_faces"):
        signals.append(_signal(
            "extra_faces", "face", "Other people", "warn",
            f"More than one face was seen {counts['multiple_faces']} time(s) "
            "- someone may have been helping.", 8))

    snapshots = Counter(
        (e or {}).get("type") for e in (evidence or []) if isinstance(e, dict)
    )
    phones = max(counts.get("phone_detected", 0), snapshots.get("phone_detected", 0))
    if phones:
        signals.append(_signal(
            "phone", "face", "Phone in view", "warn",
            f"A phone was seen {phones} time(s)"
            + (" (snapshot in the report)." if snapshots.get("phone_detected") else "."),
            8))

    # ---------------- VOICE ----------------

    voice = dict(liveness.get("voice") or {})
    speech_ms = int(voice.get("speech_ms") or 0)
    mic = voice.get("mic_label")

    if voice.get("virtual_mic"):
        signals.append(_signal(
            "virtual_mic", "voice", "Microphone source", "bad",
            "A virtual microphone / voice changer was used"
            + (f" ({mic})" if mic else "")
            + ". The voice may be AI-generated or played from software.", 30))
        critical.append("AI voice (virtual microphone)")
    elif speech_ms:
        signals.append(_signal(
            "virtual_mic", "voice", "Microphone source", "ok",
            "A normal microphone was used."))

    if speech_ms >= MIN_SPEECH_MS:
        minutes = speech_ms / 60000
        voice_points_before = sum(x["points"] for x in signals)

        silence = int(voice.get("silence_frames") or 0)
        digital = int(voice.get("digital_silence") or 0)
        if (
            silence >= VOICE_MIN_SILENCE_FRAMES
            and digital / silence >= VOICE_DIGITAL_SILENCE_SHARE
        ):
            signals.append(_signal(
                "digital_silence", "voice", "Background sound", "bad",
                f"{round(digital / silence * 100)}% of the gaps between words "
                "were perfect digital silence. A real microphone always "
                "picks up some room noise - the voice may be fed from "
                "software (AI voice / text-to-speech).", 20))

        pitch = float(voice.get("pitch_std") or 0)
        if pitch and pitch < VOICE_PITCH_FLAT_BELOW:
            signals.append(_signal(
                "pitch", "voice", "Voice tone", "warn",
                f"Very flat, monotone voice (pitch varies only "
                f"{pitch:.1f} semitones).", 10))
        elif pitch:
            signals.append(_signal(
                "pitch", "voice", "Voice tone", "ok",
                f"Natural tone changes ({pitch:.1f} semitones)."))

        loud = float(voice.get("loudness_std") or 0)
        if loud and loud < VOICE_LOUDNESS_EVEN_BELOW:
            signals.append(_signal(
                "loudness", "voice", "Loudness", "warn",
                f"Loudness is unnaturally even ({loud:.1f} dB variation), "
                "like generated speech.", 6))

        pauses = int(voice.get("pauses") or 0)
        rate = pauses / minutes if minutes else 0
        if rate < VOICE_PAUSES_PER_MIN_LOW:
            signals.append(_signal(
                "pauses", "voice", "Breathing pauses", "warn",
                f"Almost no breathing / thinking pauses "
                f"({rate:.1f} per minute of speech).", 6))

        hf = voice.get("hf_ratio")
        if (
            hf is not None
            and not voice.get("narrowband_mic")
            and int(hf) < VOICE_HF_RATIO_LOW
        ):
            signals.append(_signal(
                "hf", "voice", "Voice frequencies", "warn",
                "The voice has almost no high frequencies, typical of "
                "AI-generated or re-played audio.", 8))

        if sum(x["points"] for x in signals) == voice_points_before:
            signals.append(_signal(
                "voice_natural", "voice", "Human voice", "ok",
                f"Voice sounds like a live human ({minutes:.1f} min of "
                "speech measured)."))
    elif speech_ms or camera_required:
        signals.append(_signal(
            "voice_natural", "voice", "Human voice", "na",
            "Not enough speech to check the voice (less than 30 s)."
            if speech_ms else "No voice data."))

    # lip-sync: voice heard while the candidate's lips did not move
    speaking = int(liveness.get("speaking_ms") or 0)
    still = min(int(liveness.get("lips_still_ms") or 0), speaking)
    if speaking >= MIN_LIPSYNC_MS:
        share = still / speaking
        if share >= LIPS_STILL_BAD:
            signals.append(_signal(
                "lipsync", "voice", "Voice vs lips", "bad",
                f"For {round(share * 100)}% of the speech the candidate's "
                "lips did not move - the voice may come from someone else "
                "or be played back (AI voice).", 25))
            critical.append("Voice not from the candidate")
        elif share >= LIPS_STILL_WARN:
            signals.append(_signal(
                "lipsync", "voice", "Voice vs lips", "warn",
                f"Lips did not move for {round(share * 100)}% of the speech.",
                10))
        else:
            signals.append(_signal(
                "lipsync", "voice", "Voice vs lips", "ok",
                "The voice matches the candidate's lip movement."))

    # lip-sync acting: lips move, but not WITH the voice (the candidate
    # pretends to speak while another person / an AI voice answers)
    windows = int(liveness.get("sync_windows") or 0)
    sync = liveness.get("sync_avg")
    if windows >= SYNC_MIN_WINDOWS and sync is not None:
        sync = float(sync)
        if sync < SYNC_BAD_BELOW:
            signals.append(_signal(
                "lip_sync", "voice", "Lip-sync", "bad",
                f"The candidate's mouth did NOT move in time with the voice "
                f"(sync {sync:.2f} over {windows} checks). They may be "
                "acting / miming while another person or an AI voice "
                "answers.", 25))
            critical.append("Lip-sync acting")
        elif sync < SYNC_WARN_BELOW:
            signals.append(_signal(
                "lip_sync", "voice", "Lip-sync", "warn",
                f"Mouth movement only loosely follows the voice "
                f"(sync {sync:.2f}).", 10))
        else:
            signals.append(_signal(
                "lip_sync", "voice", "Lip-sync", "ok",
                f"Mouth movement follows the voice (sync {sync:.2f})."))

    mouthing = int(liveness.get("mouthing_ms") or 0)
    rec_face = int(liveness.get("recording_face_ms") or 0)
    if (
        rec_face
        and mouthing >= MIMING_MIN_MS
        and mouthing / rec_face >= MIMING_SHARE
    ):
        signals.append(_signal(
            "miming", "voice", "Lips moving without sound", "warn",
            f"Lips moved for {mouthing / 1000:.0f} s while no voice was "
            "heard - possible miming / whispering to someone.", 10))

    # two voices: server check per answer (best) + browser pitch groups
    two_voice_answers = sorted(
        int(k) for k, v in (voice_answers or {}).items()
        if isinstance(v, dict) and v.get("speakers") == 2 and str(k).isdigit()
    )
    if two_voice_answers:
        qs = ", ".join(f"Q{q}" for q in two_voice_answers)
        signals.append(_signal(
            "two_voices", "voice", "Two voices", "bad",
            f"Two different voices were heard in {qs}. Someone else, or "
            "an AI voice, spoke during the answer.", 25))
        signals[-1]["per_question"] = True
        critical.append("Two voices")
    else:
        hist_two = _two_voices_from_hist(voice.get("pitch_hist"))
        if hist_two:
            signals.append(_signal(
                "two_voices", "voice", "Two voices", "warn",
                f"Two separate voice pitch ranges were heard "
                f"({hist_two['gap']:.0f} semitones apart, second voice "
                f"{round(hist_two['share'] * 100)}% of the speech).", 15))
        elif voice_answers or speech_ms >= MIN_SPEECH_MS:
            signals.append(_signal(
                "two_voices", "voice", "Two voices", "ok",
                "Only one voice was heard."))

    # ---------------- ANSWERS ----------------

    # answers: plain texts, or {"question": n, "text": ..., "q": asked}
    per_answer = []
    for index, item in enumerate(answers or [], start=1):
        if isinstance(item, dict):
            number, text = item.get("question") or index, item.get("text")
            asked = item.get("q")
        else:
            number, text, asked = index, item, None
        result = answer_ai_likeness(text, asked)
        entry = {
            "question": number,
            "score": result["score"] if result else None,
            "ai_like": bool(result and result["score"] >= ANSWER_AI_LIKE_AT),
            "reasons": list(result["reasons"]) if result else [],
            "human_signs": list(result.get("human_signs") or []) if result else [],
        }
        ro = readout_check(text, asked)
        entry["read_out_text"] = bool(ro and ro["read_out"])
        entry["readout_phrases"] = (ro or {}).get("phrases") or []

        # AI judge (OpenAI) result for this exact answer text, if any
        verdict = (judge or {}).get(judge_key(number, text))
        own_speech = is_skipped(text) or any(
            "broken" in h for h in entry["human_signs"]
        )
        if isinstance(verdict, dict) and verdict.get("ai") is not None:
            prob = int(verdict["ai"])
            entry["judge"] = prob
            # the judge counts when the text itself backs it up, or when it
            # is very sure about fluent (not broken / skipped) text
            backed = (entry["score"] or 0) >= JUDGE_NEEDS_SCORE or (
                prob >= JUDGE_SURE_AT and not own_speech
            )
            if own_speech:
                entry["human_signs"].append("skipped / broken own speech: AI judge ignored")
            if prob >= JUDGE_AI_AT and backed:
                entry["ai_like"] = True
                entry["reasons"].insert(
                    0, f"AI judge {prob}%: {str(verdict.get('why') or '').strip()[:160]}"
                )
            elif (
                prob <= JUDGE_HUMAN_AT
                and entry["ai_like"]
                and (entry["score"] or 0) < 0.7
                and not any("template" in r for r in entry["reasons"])
            ):
                # the judge clearly reads it as own words: borderline
                # text signs alone are not enough
                entry["ai_like"] = False
                entry["human_signs"].append(f"AI judge {prob}%: own words")
        per_answer.append(entry)

    # style jump: most answers are clearly the candidate's own spoken
    # words, but one is much more polished -> likely read / AI-written
    scored = [e for e in per_answer if e["score"] is not None]
    own = [e for e in scored if e["score"] <= STYLE_OWN_AT]
    if len(scored) >= 3 and len(own) >= 2:
        for e in scored:
            if not e["ai_like"] and e["score"] >= STYLE_JUMP_AT:
                e["ai_like"] = True
                e["reasons"].append(
                    "much more polished than the candidate's other answers (style jump)"
                )

    assessed = [e for e in per_answer if e["score"] is not None or e.get("judge") is not None]

    if assessed:
        flagged = [e for e in assessed if e["ai_like"]]
        top = Counter(r.split(":")[0] for e in flagged for r in e["reasons"])
        why = ", ".join(k for k, _ in top.most_common(3))
        qs = ", ".join(f"Q{e['question']}" for e in flagged)
        text = (
            f"{len(flagged)} of {len(assessed)} answers read like AI-written text"
            + (f" ({qs})" if qs else "")
            + (f": {why}." if why else ".")
        )
        if len(flagged) >= 2:
            signals.append(_signal("wording", "answers", "Answer wording",
                                   "bad", text, 25))
        elif flagged:
            signals.append(_signal("wording", "answers", "Answer wording",
                                   "warn", text, 12))
        else:
            signals.append(_signal(
                "wording", "answers", "Answer wording", "ok",
                f"Answers sound like the candidate's own words "
                f"({len(assessed)} checked)."))
    else:
        signals.append(_signal(
            "wording", "answers", "Answer wording", "na",
            "Answers were too short to judge."))

    # ChatGPT answer read aloud (speech-to-text keeps the stock phrases)
    read_out = [e for e in per_answer if e.get("read_out_text") and not e.get("ai_like")]
    if read_out:
        qs = ", ".join(f"Q{e['question']}" for e in read_out)
        phrases = Counter(p for e in read_out for p in e["readout_phrases"])
        signals.append(_signal(
            "readout", "answers", "ChatGPT answer read aloud?",
            "warn",
            f"{len(read_out)} spoken answer(s) ({qs}) are full of typical ChatGPT phrases "
            f"({', '.join(k for k, _ in phrases.most_common(4))}) with no um / I think - "
            "they sound read out. Check with the eye / phone evidence.",
            12 if len(read_out) >= 2 else 6,
        ))

    # read-out voice (server analysis, same as the Live Interview Guard)
    spoken = {
        str(k): v for k, v in (voice_answers or {}).items()
        if isinstance(v, dict) and v.get("level") in {"READ_LIKE", "MIXED", "NATURAL"}
    }
    if spoken:
        read = [k for k, v in spoken.items() if v.get("level") == "READ_LIKE"]
        top = Counter(r for k in read for r in spoken[k].get("reasons") or [])
        why = ", ".join(r for r, _ in top.most_common(2))
        text = (
            f"{len(read)} of {len(spoken)} spoken answers sound read out"
            + (f" ({why})." if why else ".")
        )
        if len(read) >= 2 and len(read) / len(spoken) >= 0.5:
            signals.append(_signal("readout", "answers", "Read-out voice",
                                   "bad", text, 15))
        elif read:
            signals.append(_signal("readout", "answers", "Read-out voice",
                                   "warn", text, 6))
        else:
            signals.append(_signal(
                "readout", "answers", "Read-out voice", "ok",
                f"Answers sound spoken naturally ({len(spoken)} checked)."))

    for entry in per_answer:
        data = (voice_answers or {}).get(str(entry["question"])) or {}
        level = data.get("level") if isinstance(data, dict) else None
        entry["read_like"] = level == "READ_LIKE"
        entry["voice_level"] = level
        entry["two_voices"] = isinstance(data, dict) and data.get("speakers") == 2

    pasted = counts.get("answer_pasted", 0)
    if pasted:
        signals.append(_signal(
            "pasted", "answers", "Pasted answers", "bad",
            f"Text was pasted into the answer box {pasted} time(s).", 20))

    typing = counts.get("typing_sounds", 0)
    if typing:
        signals.append(_signal(
            "typing", "answers", "Typing sounds", "warn",
            f"Keyboard-like clicks were heard {typing} time(s) while "
            "answering (searching / chatting?).", 8 if typing < 3 else 15))

    # hand movement monitoring: clues only (people talk with their hands)
    hand_stats = (liveness or {}).get("hands") or {}
    near = max(counts.get("hand_near_face", 0), int(hand_stats.get("near_face") or 0))
    repeated = max(counts.get("repeated_hand_movement", 0), int(hand_stats.get("repeated") or 0))
    below = max(counts.get("hands_below_frame", 0), int(hand_stats.get("below_frame") or 0))
    arms = counts.get("arm_movement", 0)
    if near or repeated or below or arms:
        bits = []
        if arms:
            bits.append(f"arm / elbow / shoulder moved while the hand was out of view {arms} time(s)")
        if repeated:
            bits.append(f"repeated back-and-forth hand movement {repeated} time(s)")
        if below:
            bits.append(f"hands went down out of the picture again and again {below} time(s)")
        if near:
            bits.append(f"a hand was held at the face {near} time(s)")
        signals.append(_signal(
            "hands", "face", "Hand movement", "warn",
            "; ".join(bits).capitalize() + " (phone / notes / earphone?). "
            "A clue to check with the photos, not proof.",
            min(15, 5 * (repeated + below + arms) + 3 * near)))
    elif hand_stats.get("observed_ms"):
        signals.append(_signal(
            "hands", "face", "Hand movement", "ok",
            "No unusual hand pattern.", 0))

    summary = (gaze or {}).get("summary") or {}
    if summary:
        reading = int(summary.get("reading_flagged") or 0)
        if reading >= 2:
            signals.append(_signal(
                "reading", "answers", "Reading from a screen", "bad",
                f"Reading-like eye movement in {reading} answers.", 15))
        elif reading == 1:
            signals.append(_signal(
                "reading", "answers", "Reading from a screen", "warn",
                "Reading-like eye movement in 1 answer.", 6))
        else:
            signals.append(_signal(
                "reading", "answers", "Reading from a screen", "ok",
                "No reading pattern seen."))

        second = str(summary.get("second_screen_label") or "").lower()
        if second == "high":
            signals.append(_signal(
                "second_screen", "answers", "Second screen / phone", "bad",
                f"Second-screen likelihood {summary.get('second_screen_pct')}%.",
                10))
        elif second == "medium":
            signals.append(_signal(
                "second_screen", "answers", "Second screen / phone", "warn",
                f"Second-screen likelihood {summary.get('second_screen_pct')}%.",
                4))

    tabs = counts.get("tab_left", 0)
    if tabs >= 3:
        signals.append(_signal(
            "tab_left", "answers", "Left the interview page", "warn",
            f"Switched away from the interview {tabs} times.", 8))
    elif tabs:
        signals.append(_signal(
            "tab_left", "answers", "Left the interview page", "warn",
            f"Switched away from the interview {tabs} time(s).", 3))

    # ---------------- VERDICT ----------------

    # several answer signals together (e.g. AI-like wording + pasted
    # text, or + reading from a screen) are a strong sign on their own
    answer_points = sum(s["points"] for s in signals if s["group"] == "answers")
    if answer_points >= ANSWERS_CRITICAL_AT:
        critical.append("AI-written answers")

    # several voice signs together = AI voice
    voice_points = sum(s["points"] for s in signals if s["group"] == "voice")
    if voice_points >= VOICE_CRITICAL_AT and "AI voice (virtual microphone)" not in critical:
        critical.append("AI voice")

    score = min(100, sum(s["points"] for s in signals))
    measured = [s for s in signals if s["status"] != "na"]

    def group_level(group):
        pts = sum(s["points"] for s in signals if s["group"] == group)
        any_data = any(
            s["status"] != "na" for s in signals if s["group"] == group
        )
        if not any_data:
            return "UNKNOWN"
        if pts >= 25:
            return "HIGH"
        if pts >= 10:
            return "MEDIUM"
        return "LOW"

    # an answer that reads like AI (or has two voices) never leaves the
    # verdict at "Human" - the per-question column would contradict it
    ai_answers = [
        a["question"] for a in per_answer
        if a.get("ai_like") or a.get("two_voices")
    ]

    if critical or score >= VERDICT_AI_AT:
        verdict = "AI_SUSPECTED"
    elif score >= VERDICT_REVIEW_AT or len(measured) < 2 or ai_answers:
        verdict = "REVIEW"
    else:
        verdict = "HUMAN"

    labels = {
        "HUMAN": "Human",
        "REVIEW": "Needs review",
        "AI_SUSPECTED": "AI suspected",
    }

    concerns = [s for s in signals if s["status"] in {"bad", "warn"}]
    concerns.sort(key=lambda s: -s["points"])

    if verdict == "HUMAN" and not concerns:
        headline = (
            "A live human attended and answered in their own words "
            "(face, voice and answers). No AI signs found."
        )
    elif verdict == "HUMAN":
        headline = (
            "A live human attended. Minor points to check: "
            + "; ".join(x["label"] for x in concerns[:3]) + "."
        )
    elif len(measured) < 2 and not concerns:
        headline = "Not enough data to decide. Please review the interview."
    else:
        headline = "; ".join(s["label"] for s in concerns[:3])
        headline = f"Check: {headline}." if headline else "Please review."
        if ai_answers:
            qs = ", ".join(f"Q{q}" for q in sorted(set(ai_answers)))
            headline += f" AI-like answer(s): {qs}."

    # one line per check, shown INSIDE the flag
    order = {"bad": 3, "warn": 2, "ok": 1, "na": 0}
    section_titles = [
        ("face", "Live person on camera"),
        ("voice", "Voice (human or AI)"),
        ("answers", "Own answers (not AI-written)"),
    ]
    checks = []
    for key, title in section_titles:
        items = [x for x in signals if x["group"] == key]
        if not items:
            continue
        worst = max(items, key=lambda x: (order[x["status"]], x["points"]))
        status = worst["status"]
        if status in {"bad", "warn"}:
            detail = " ".join(
                x["detail"] for x in items if x["status"] in {"bad", "warn"}
            )
        else:
            detail = worst["detail"]
        checks.append({
            "key": key,
            "title": title,
            "status": status,
            "result": {"ok": "Pass", "warn": "Check", "bad": "Fail",
                       "na": "No data"}[status],
            "detail": detail,
        })

    return {
        "verdict": verdict,
        "label": labels[verdict],
        "is_human": verdict == "HUMAN",
        "ai_score": score,
        "headline": headline,
        "critical": critical,
        "checks": checks,
        # per question: does the answer read like AI-written text?
        "answers": per_answer,
        "presence_risk": group_level("face"),
        "voice_risk": group_level("voice"),
        "answer_risk": group_level("answers"),
        "signals": signals,
        "note": (
            "Indicators only, not proof. Lighting, camera quality and "
            "speaking style affect them. Review before deciding."
        ),
    }


def answers_by_main_question(mains, children, answer_by_question) -> list[dict]:
    """
    [{"question": n, "text": ...}] where n is the MAIN question number
    (1, 2, 3 ...) - the same numbering as the eye-movement table, so a
    follow-up answer belongs to its main question's row.
    """

    items = []
    for number, main in enumerate(mains, start=1):
        group = [main] + sorted(
            children.get(main.id, []),
            key=lambda q: (q.created_at is None, q.created_at),
        )
        for question in group:
            answer = answer_by_question.get(question.id)
            if answer is not None and (answer.answer_text or "").strip():
                items.append({
                    "question": number,
                    "text": answer.answer_text,
                    "q": question.question,
                    "follow_up": question.parent_question_id is not None,
                })
    return items


# ---------------------------------------------------------
# PER QUESTION: Human / AI (eye-movement table, web + PDF)
# ---------------------------------------------------------

_RANK = {"-": 0, "Human": 1, "Check": 2, "AI": 3}


def person_level(flag: dict | None) -> tuple[str, str]:
    """Whole-interview face + voice result: (Human|Check|AI, why)."""

    if not flag:
        return "-", ""
    person = [
        x for x in flag.get("signals") or []
        if x.get("group") in {"face", "voice"}
        # two voices found per answer is shown on THAT question only
        and not (x.get("key") == "two_voices" and x.get("per_question"))
    ]
    # only a strong (bad) face / voice sign marks EVERY question; small
    # warnings (e.g. few blinks) stay in the flag and do not colour the
    # per-question column
    bad = [x for x in person if x.get("status") == "bad"]
    if bad:
        return "AI", bad[0].get("label") or ""
    return "Human", ""


def question_verdict(
    flag: dict | None,
    number,
    gaze_row: dict | None = None,
) -> tuple[str, str]:
    """
    Human / AI for ONE question: the answer wording + reading pattern,
    combined with the whole-interview face / voice result (a fake face
    or an AI voice makes EVERY answer "AI").
    -> (Human | Check | AI | -, why)
    """

    if not flag:
        return "-", ""

    person, person_why = person_level(flag)
    entries = [
        a for a in flag.get("answers") or [] if a.get("question") == number
    ]

    reading = bool(
        gaze_row and gaze_row.get("assessed") and (
            gaze_row.get("reading") or gaze_row.get("risk") == "HIGH"
        )
    )
    read_out = any(a.get("read_like") for a in entries)

    row, why = "Human", ""
    if any(a.get("two_voices") for a in entries):
        row, why = "AI", "2 voices heard"
    elif any(a.get("ai_like") for a in entries):
        row, why = "AI", "AI-like wording"
    elif read_out and reading:
        row, why = "AI", "read out from a screen (voice + eyes)"
    elif reading:
        row, why = "Check", "reading pattern"
    elif read_out:
        row, why = "Check", "sounds read out"
    elif not entries and not (gaze_row and gaze_row.get("assessed")):
        row = "-"

    if _RANK[person] > _RANK[row]:
        row, why = person, person_why

    return row, why


def question_flags(flag: dict | None, gaze: dict | None) -> list[dict]:
    """[{question, label, why}] for every question in the gaze table or
    with an answer."""

    if not flag:
        return []
    rows = {q.get("question"): q for q in (gaze or {}).get("questions") or []}
    numbers = sorted(
        {n for n in rows if n is not None}
        | {a.get("question") for a in flag.get("answers") or []
           if a.get("question") is not None}
    )
    out = []
    for number in numbers:
        label, why = question_verdict(flag, number, rows.get(number))
        out.append({"question": number, "label": label, "why": why})
    return out


def judge_key(question, text) -> str:
    """Cache key of one answer for the AI judge."""

    import hashlib

    digest = hashlib.sha1(" ".join(str(text or "").split()).encode()).hexdigest()[:12]
    return f"{question}:{digest}"


# ---------------------------------------------------------
# SKIPPED ANSWERS, QUESTION ECHO, BROKEN SPOKEN ENGLISH
# ---------------------------------------------------------

_SKIP_RE = re.compile(
    r"\b(?:i )?(?:do ?n[o']?t|dont) know\b|\bskip(?:ped|ping)?\b|\bno idea\b"
    r"|\bnot sure\b|\bnext question\b|\bpass\b|\bcan(?:not|'t) answer\b",
    re.I,
)


def is_skipped(text: str | None) -> bool:
    """'I don't know the answer, skip the question' -> skipped, not AI."""

    words = re.findall(r"[A-Za-z']+", text or "")
    return bool(words) and len(words) <= 20 and bool(_SKIP_RE.search(text or ""))


def strip_question_echo(text: str, question: str | None) -> str:
    """
    Candidates often read the question aloud before answering. That part
    is the INTERVIEWER's wording, so it is removed before judging the
    answer ('Can you explain ... issue? That is the most common ...').
    """

    if not text or not question:
        return text
    q = [w.lower() for w in re.findall(r"[A-Za-z']+", question)]
    a = re.findall(r"[A-Za-z']+|[^A-Za-z']+", text)
    if len(q) < 4:
        return text
    qset = set(q)
    # walk the answer words while they keep matching the question words
    words_seen, matched, cut_at = 0, 0, 0
    for i, tok in enumerate(a):
        if not re.match(r"[A-Za-z']", tok):
            continue
        words_seen += 1
        if tok.lower() in qset:
            matched += 1
        if words_seen >= 6 and matched / words_seen < 0.7:
            break
        if matched / words_seen >= 0.7:
            cut_at = i + 1
        if words_seen >= len(q) + 4:
            break
    if words_seen and cut_at and matched >= max(6, int(0.75 * len(q))):
        return "".join(a[cut_at:]).lstrip(" ?.,!")
    return text


# transcription of non-native spoken English: own words, not AI text
_BROKEN_RE = re.compile(
    r"\b(?:are|is|am) (?:using|used) (?:to|for) (?:the|that|a|an|our)\b"
    r"|\bi am using for\b|\bthey are using\b|\bare (?:the|that|our) \w+ are\b"
    r"|\b(?:the|a) (?:the|a)\b|\bor (?:the )?or\b|\band another (?:method|detail|field|value)\b"
    r"|\bthat is the (?:most )?common\b|\bi have the (?:one|course|project)\b",
    re.I,
)


def is_broken_english(text: str | None) -> bool:
    text = text or ""
    words = re.findall(r"[A-Za-z']+", text)
    if len(words) < 12:
        return False
    hits = len(_BROKEN_RE.findall(text))
    or_density = len(re.findall(r"\bor\b", text, re.I)) / len(words) * 100
    return hits >= 2 or (hits >= 1 and or_density >= 5)


# =========================================================
# CHATGPT ANSWER READ ALOUD (spoken, speech-to-text)
# =========================================================
# When a candidate reads a ChatGPT answer aloud, the transcript is
# full of recognition errors ("list comprehension" -> "first
# compressionation"), so it looks like broken English and the
# written-text rules above miss it. The typical ChatGPT phrases
# survive the recognition errors, though. 3+ different ones in a
# 40+ word answer with (almost) no um / I think = "sounds like a
# ChatGPT answer read aloud". Checked on 32 human answers: 0 flagged.
# Alone it is only a "Check"; together with looking down / away,
# typing, leaving the page it marks the answer as read out (AI).

READOUT_PHRASES = [
    ("which means", r"\bwhich means\b"),
    ("such as", r"\bsuch as\b"),
    ("in descending / ascending order", r"\bin (?:descending|ascending) order\b"),
    ("step by step", r"\bstep[- ]by[- ]step\b"),
    ("real-world examples", r"\breal[- ]?wor(?:l)?d examples?\b"),
    ("produce the same output", r"\b(?:produce|produces|give|gives|return|returns) the same (?:output|result)s?\b"),
    ("become more confident", r"\b(?:become|became|feel|felt) more confident\b"),
    ("instead of technical definitions", r"\binstead of (?:giving |using )?(?:complex |technical )"),
    ("by understanding their current knowledge", r"\bby understanding (?:their|the|his|her) (?:current )?(?:knowledge|level|background)\b"),
    ("remain constant", r"\bremain (?:the )?constant\b"),
    ("should not be changed", r"\bshould not be (?:changed|modified)\b"),
    ("after creation", r"\bafter (?:its )?creation\b"),
    ("add, remove or modify", r"\badd(?:,)? (?:and |or )?remove(?:,)? (?:and |or )?modify\b"),
    ("main / key difference", r"\b(?:main|key|primary) difference\b"),
    ("returns the top", r"\breturns? the top\b"),
    ("based on the", r"\bbased on the\b"),
    ("best practices", r"\bbest practices?\b"),
    ("readability / maintainability", r"\b(?:readability|maintainability|maintainable)\b"),
    ("in addition", r"\bin addition\b"),
    ("to handle / manage the", r"\bto (?:handle|manage) the\b"),
    ("this helps / ensures", r"\b(?:this|which|it) (?:helps|helped|allows|allowed|ensures|ensured)\b"),
    ("ensure", r"\bensur(?:e|es|ing)\b"),
    ("efficient(ly)", r"\befficient(?:ly)?\b"),
    ("in summary / overall", r"\b(?:in summary|to summarize|overall)\b"),
    ("complex technical", r"\bcomplex technical\b"),
    ("each line", r"\beach line\b"),
]
_READOUT_RES = [(name, re.compile(rx, re.I)) for name, rx in READOUT_PHRASES]
_READOUT_SPOKEN_RE = re.compile(
    r"\b(?:um+|uh+|hmm+|you know|i think|i guess|maybe|kind of|sort of|basically|"
    r"actually|i mean|i don'?t know|not sure|let me think)\b",
    re.I,
)
READOUT_MIN_PHRASES = 3
READOUT_MIN_WORDS = 40
READOUT_MAX_SPOKEN = 1


def readout_check(text: str | None, question: str | None = None) -> dict | None:
    """Does this spoken answer sound like a ChatGPT answer read aloud?
    -> {"read_out": bool, "phrases": [...], "words": n} or None"""
    raw = str(text or "").strip()
    if not raw or is_skipped(raw):
        return None
    body = strip_question_echo(raw, question)
    words = len(re.findall(r"[A-Za-z']+", body))
    q_low = (question or "").lower()
    # phrases copied from the question itself do not count
    phrases = [
        name for name, rx in _READOUT_RES
        if rx.search(body) and not rx.search(q_low)
    ]
    spoken = len(_READOUT_SPOKEN_RE.findall(body))
    return {
        "read_out": (
            len(phrases) >= READOUT_MIN_PHRASES
            and words >= READOUT_MIN_WORDS
            and spoken <= READOUT_MAX_SPOKEN
        ),
        "phrases": phrases,
        "words": words,
    }
