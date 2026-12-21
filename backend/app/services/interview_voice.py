DEFAULT_VOICE = "en-IN-Chirp3-HD-Kore"

VOICE_LANGUAGE_CODES = {
    "en-IN-Chirp3-HD-Kore": "en-IN",
    "en-IN-Chirp3-HD-Puck": "en-IN",
    "en-IN-Chirp3-HD-Leda": "en-IN",
    "en-IN-Chirp3-HD-Charon": "en-IN",
    "en-IN-Chirp3-HD-Orus": "en-IN",
    "en-US-Chirp3-HD-Aoede": "en-US",
    "en-US-Chirp3-HD-Achird": "en-US",
}

ALLOWED_VOICES = frozenset(VOICE_LANGUAGE_CODES)


def get_voice_language_code(voice_name: str) -> str:
    return VOICE_LANGUAGE_CODES[voice_name]


def normalize_voice_config(extra_config: dict | None) -> dict:
    extra = dict(extra_config or {})
    voice_name = extra.get("voice_name", DEFAULT_VOICE)

    if not isinstance(voice_name, str) or voice_name not in ALLOWED_VOICES:
        raise ValueError("Invalid interviewer voice selection")

    if "speaking_rate" in extra:
        try:
            speaking_rate = float(extra["speaking_rate"])
        except (TypeError, ValueError) as exc:
            raise ValueError("Invalid interviewer speaking rate") from exc
        if not 0.25 <= speaking_rate <= 4.0:
            raise ValueError("Invalid interviewer speaking rate")
        extra["speaking_rate"] = speaking_rate
    if "pitch" in extra:
        try:
            pitch = float(extra["pitch"])
        except (TypeError, ValueError) as exc:
            raise ValueError("Invalid interviewer pitch") from exc
        if not -20.0 <= pitch <= 20.0:
            raise ValueError("Invalid interviewer pitch")
        extra["pitch"] = pitch

    extra["voice_name"] = voice_name
    return extra
