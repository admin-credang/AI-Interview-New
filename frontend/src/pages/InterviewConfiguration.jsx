import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import api from "../services/api";
import WizardHeader from "../components/WizardHeader";
import { FlowSteps } from "../components/dashboard/hiring";
import { playUiSound, setUiSoundsSuppressed } from "../services/uiSounds";
import { SHOW_VOICE_TUNING_CONTROLS } from "../config/interviewTiming";

const VOICE_GREETINGS = {
  "en-IN-Chirp3-HD-Leda": "Welcome to the AI interview, I am Leda.",
  "en-IN-Chirp3-HD-Orus": "Welcome to the AI interview, I am Orus.",
  "en-IN-Chirp3-HD-Kore": "Welcome to the AI interview, I am Kore.",
  "en-IN-Chirp3-HD-Puck": "Welcome to the AI interview, I am Puck.",
  "en-IN-Chirp3-HD-Charon": "Welcome to the AI interview, I am Charon.",
  "en-US-Chirp3-HD-Aoede": "Welcome to the AI interview, I am Aoede.",
  "en-US-Chirp3-HD-Achird": "Welcome to the AI interview, I am Achird.",
};

function InterviewConfiguration() {
  const { interviewId } = useParams();
  const navigate = useNavigate();

  const [form, setForm] = useState({
    difficulty: "medium",
    knowledge_expectation: "deep",
    categories: ["technical", "problem_solving", "communication"],
    question_count: 5,
    voice_name: "en-IN-Chirp3-HD-Kore",
    speaking_rate: 1.0,
    pitch: 0.0,
  });

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [configuration, setConfiguration] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewAudioRef = useRef(null);
  const previewUrlRef = useRef(null);
  const previewRequestRef = useRef(0);

  useEffect(() => {
    let cancelled = false;

    const loadConfiguration = async () => {
      setLoading(true);

      try {
        const response = await api.get(
          `/interviews/${interviewId}/configuration`,
        );

        if (cancelled) return;

        const saved = response.data;
        const extra = saved.extra_config || {};

        setConfiguration(saved);
        setForm((previous) => ({
          ...previous,
          difficulty: saved.difficulty || previous.difficulty,
          knowledge_expectation:
            saved.knowledge_expectation || previous.knowledge_expectation,
          categories: extra.categories || previous.categories,
          question_count: extra.question_count || previous.question_count,
          voice_name: extra.voice_name || previous.voice_name,
          speaking_rate: extra.speaking_rate ?? previous.speaking_rate,
          pitch: extra.pitch ?? previous.pitch,
        }));
      } catch (err) {
        if (!cancelled && err.response?.status !== 404) {
          setError(
            err.response?.data?.detail ||
              "Unable to load interview configuration.",
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    if (interviewId) {
      loadConfiguration();
    }

    return () => {
      cancelled = true;
      previewRequestRef.current += 1;
      setUiSoundsSuppressed(false);
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
        previewAudioRef.current = null;
      }
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
    };
  }, [interviewId]);

  const handleVoicePreview = async () => {
    const requestId = ++previewRequestRef.current;
    if (previewAudioRef.current) {
      previewAudioRef.current.onended = null;
      previewAudioRef.current.onerror = null;
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }

    setError("");
    setUiSoundsSuppressed(true);
    setPreviewLoading(true);
    const greeting = VOICE_GREETINGS[form.voice_name];
    let cleanupAudio = null;

    try {
      if (!greeting) {
        throw new Error("The selected voice does not have a preview greeting.");
      }

      const response = await api.post(
        `/interviews/${interviewId}/speech`,
        {
          text: greeting,
          voice_name: form.voice_name,
        },
        { responseType: "blob", timeout: 6000 },
      );

      if (requestId !== previewRequestRef.current) {
        return;
      }
      if (response.status === 204 || !response.data?.size) {
        throw new Error("Text-to-speech is not configured for voice previews.");
      }

      const audioUrl = URL.createObjectURL(response.data);
      previewUrlRef.current = audioUrl;
      const audio = new Audio(audioUrl);
      previewAudioRef.current = audio;

      cleanupAudio = () => {
        audio.onended = null;
        audio.onerror = null;
        if (previewAudioRef.current === audio) {
          previewAudioRef.current = null;
        }
        if (previewUrlRef.current === audioUrl) {
          URL.revokeObjectURL(audioUrl);
          previewUrlRef.current = null;
        }
      };

      audio.onended = () => {
        cleanupAudio();
        if (requestId === previewRequestRef.current) {
          setUiSoundsSuppressed(false);
        }
      };
      audio.onerror = () => {
        cleanupAudio();
        if (requestId === previewRequestRef.current) {
          setError("Unable to play the selected voice preview.");
          setUiSoundsSuppressed(false);
        }
      };

      await audio.play();
      if (requestId !== previewRequestRef.current) {
        audio.pause();
        cleanupAudio();
      }
    } catch (err) {
      if (requestId === previewRequestRef.current) {
        if (cleanupAudio) {
          cleanupAudio();
        }
        let detail = err?.response?.data?.detail;
        if (err?.response?.data instanceof Blob) {
          try {
            detail = JSON.parse(await err.response.data.text()).detail;
          } catch {
            detail = undefined;
          }
        }
        setError(
          detail || err.message || "Unable to preview the selected voice.",
        );
        setUiSoundsSuppressed(false);
      }
    } finally {
      if (requestId === previewRequestRef.current) {
        setPreviewLoading(false);
      }
    }
  };

  const handleChange = (event) => {
    const { name, value } = event.target;

    setForm((previous) => ({
      ...previous,
      [name]: name === "question_count" ? Number(value) : value,
    }));
  };

  const handleCategoryChange = (category) => {
    setForm((previous) => {
      const exists = previous.categories.includes(category);

      return {
        ...previous,
        categories: exists
          ? previous.categories.filter((item) => item !== category)
          : [...previous.categories, category],
      };
    });
  };

  const handleSubmit = async (event) => {
    event.preventDefault();

    setError("");
    setSuccess("");

    if (!interviewId) {
      setError("Interview ID is missing.");
      return;
    }

    if (form.categories.length === 0) {
      setError("Select at least one question category.");
      return;
    }

    if (!form.question_count || form.question_count < 1) {
      setError("Question count must be at least 1.");
      return;
    }

    if (form.question_count > 50) {
      setError("Question count cannot be more than 50.");
      return;
    }

    setLoading(true);

    // Keep the same payload for creating and updating configuration.
    const payload = {
      difficulty: form.difficulty,
      knowledge_expectation: form.knowledge_expectation,
      extra_config: {
        categories: form.categories,
        question_count: Number(form.question_count),
        voice_name: form.voice_name,
        speaking_rate: Number(form.speaking_rate),
        pitch: Number(form.pitch),
      },
    };

    try {
      let response;

      try {
        response = await api.post(
          `/interviews/${interviewId}/configuration`,
          payload,
        );
      } catch (err) {
        // If a default configuration already exists, update it.
        if (err.response?.status !== 409) {
          throw err;
        }

        response = await api.put(
          `/interviews/${interviewId}/configuration`,
          payload,
        );
      }

      setConfiguration(response.data);
      setSuccess("Configuration saved. Next: monitoring setup.");
      playUiSound("success-tap");

      setTimeout(() => {
        navigate(`/interviews/${interviewId}/monitoring`);
      }, 500);
    } catch (err) {
      console.error("Interview configuration failed:", err);

      setError(
        err.response?.data?.detail || "Unable to save interview configuration.",
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#f5f7fa] text-navy-900">
      <WizardHeader step="Interview Configuration" backLabel="Dashboard" />

      <main className="mx-auto max-w-4xl px-6 py-10">
        <FlowSteps current={1} />

        <div className="mb-8">
          <p className="text-xs font-semibold uppercase tracking-wider text-brand-600">
            INTERVIEW CONFIGURATION
          </p>

          <h2 className="mt-1 text-3xl font-extrabold tracking-tight text-navy-900">Configure AI Interview</h2>

          <p className="mt-3 text-slate-500">
            Configure the interview questions and the voice candidates will hear
            during the interview.
          </p>

          <p className="mt-3 break-all text-xs text-slate-500">
            Interview ID: {interviewId}
          </p>
        </div>

        <div className="ui-card p-6 sm:p-8">
          <form onSubmit={handleSubmit} className="space-y-8">
            {/* Difficulty */}
            <div>
              <label
                htmlFor="difficulty"
                className="mb-2 block text-sm font-medium text-slate-600"
              >
                Difficulty
              </label>

              <select
                id="difficulty"
                name="difficulty"
                value={form.difficulty}
                onChange={handleChange}
                disabled={loading}
                className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-slate-900 outline-none focus:border-slate-300"
              >
                <option value="easy">Junior</option>
                <option value="medium">Intermediate</option>
                <option value="hard">Senior</option>
              </select>
            </div>

            {/* Knowledge expectation */}
            <div>
              <label
                htmlFor="knowledge_expectation"
                className="mb-2 block text-sm font-medium text-slate-600"
              >
                Knowledge Expectation
              </label>

              <select
                id="knowledge_expectation"
                name="knowledge_expectation"
                value={form.knowledge_expectation}
                onChange={handleChange}
                disabled={loading}
                className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-slate-900 outline-none focus:border-slate-300"
              >
                <option value="basic">Basic</option>
                <option value="intermediate">Intermediate</option>
                <option value="deep">Deep</option>
              </select>
            </div>

            {/* Question categories */}
            <div>
              <p className="mb-3 text-sm font-medium text-slate-600">
                Question Categories
              </p>

              <div className="grid gap-3 md:grid-cols-3">
                {[
                  { value: "technical", label: "Technical" },
                  {
                    value: "problem_solving",
                    label: "Problem Solving",
                  },
                  {
                    value: "communication",
                    label: "Communication",
                  },
                ].map((category) => (
                  <label
                    key={category.value}
                    className="flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 bg-white p-4 transition hover:border-slate-300"
                  >
                    <input
                      type="checkbox"
                      checked={form.categories.includes(category.value)}
                      onChange={() => handleCategoryChange(category.value)}
                      disabled={loading}
                      className="h-4 w-4 accent-slate-700"
                    />

                    <span className="text-sm">{category.label}</span>
                  </label>
                ))}
              </div>
            </div>

            {/* Number of questions */}
            <div>
              <label
                htmlFor="question_count"
                className="mb-2 block text-sm font-medium text-slate-600"
              >
                Number of Questions
              </label>

              <input
                id="question_count"
                name="question_count"
                type="number"
                min="1"
                max="50"
                value={form.question_count}
                onChange={handleChange}
                disabled={loading}
                className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-slate-900 outline-none focus:border-slate-300"
              />

              <p className="mt-2 text-xs text-slate-500">
                Choose between 1 and 50 questions.
              </p>
            </div>

            {/* Interviewer voice */}
            <div>
              <label
                htmlFor="voice_name"
                className="mb-2 block text-sm font-medium text-slate-600"
              >
                Interviewer Voice
              </label>

              <div className="flex gap-2">
                <select
                  id="voice_name"
                  name="voice_name"
                  value={form.voice_name}
                  onChange={handleChange}
                  disabled={loading}
                  className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-slate-900 outline-none focus:border-slate-300"
                >
                <optgroup label="Indian English">
                  <option value="en-IN-Chirp3-HD-Kore">
                    Kore — Female (India)
                  </option>
                  <option value="en-IN-Chirp3-HD-Puck">
                    Puck — Male (India)
                  </option>
                  <option value="en-IN-Chirp3-HD-Leda">
                    Leda — Female (India)
                  </option>
                  <option value="en-IN-Chirp3-HD-Charon">
                    Charon — Male (India)
                  </option>
                  <option value="en-IN-Chirp3-HD-Orus">
                    Orus — Male (India)
                  </option>
                </optgroup>
                <optgroup label="US English">
                  <option value="en-US-Chirp3-HD-Aoede">
                    Aoede — Female (US)
                  </option>
                  <option value="en-US-Chirp3-HD-Achird">
                    Achird — Male (US)
                  </option>
                </optgroup>
                </select>
                <button
                  type="button"
                  onClick={handleVoicePreview}
                  data-no-ui-sound
                  disabled={loading || previewLoading || !interviewId}
                  className="shrink-0 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {previewLoading ? "Loading..." : "Preview"}
                </button>
              </div>

              <p className="mt-2 text-xs text-slate-500">
                Select the AI voice candidates will hear during the interview.
                The selected voice is saved with the configuration.
              </p>
            </div>

            {/* Optional voice controls (defaults preserve existing speech) */}
            {SHOW_VOICE_TUNING_CONTROLS && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="speaking_rate"
                  className="mb-2 block text-sm font-medium text-slate-600"
                >
                  Speaking Rate
                </label>
                <input
                  id="speaking_rate"
                  name="speaking_rate"
                  type="number"
                  min="0.25"
                  max="4"
                  step="0.05"
                  value={form.speaking_rate}
                  onChange={handleChange}
                  disabled={loading}
                  className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-slate-900 outline-none"
                />
                <p className="mt-2 text-xs text-slate-500">
                  Default 1.0. Streaming TTS applies this setting.
                </p>
              </div>
              <div>
                <label
                  htmlFor="pitch"
                  className="mb-2 block text-sm font-medium text-slate-600"
                >
                  Pitch
                </label>
                <input
                  id="pitch"
                  name="pitch"
                  type="number"
                  min="-20"
                  max="20"
                  step="1"
                  value={form.pitch}
                  onChange={handleChange}
                  disabled={loading}
                  className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-slate-900 outline-none"
                />
                <p className="mt-2 text-xs text-slate-500">
                  Default 0.0. Streaming TTS does not expose pitch.
                </p>
              </div>
            </div>
            )}

            {/* Error */}
            {error && (
              <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3">
                <p className="text-sm text-red-600">{error}</p>
              </div>
            )}

            {/* Success */}
            {success && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3">
                <p className="text-sm text-emerald-600">{success}</p>

                {configuration?.id && (
                  <p className="mt-2 break-all text-xs text-emerald-500">
                    Configuration ID: {configuration.id}
                  </p>
                )}
              </div>
            )}

            {/* Submit */}
            <button
              type="submit"
              data-ui-sound="success"
              disabled={loading}
              className="w-full rounded-xl bg-brand-600 hover:bg-brand-700 px-5 py-3 font-semibold transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {loading ? "Saving Configuration..." : "Save Configuration"}
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}

export default InterviewConfiguration;
