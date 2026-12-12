import { useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import api from "../services/api";
import { playUiSound } from "../services/uiSounds";
import WizardHeader from "../components/WizardHeader";
import { FlowSteps } from "../components/dashboard/hiring";
import JobDetailsFields from "../components/dashboard/JobDetailsFields";

function CreateInterview() {
  const navigate = useNavigate();

  // Welcome page can pass a job role to start with.
  const location = useLocation();
  const [form, setForm] = useState({
    title: location.state?.title || "",
    description: "",
    duration: 30,
  });

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [createdInterviewId, setCreatedInterviewId] = useState(null);
  const [job, setJob] = useState({
    role: "",
    company: "",
    location: "",
    experience: "",
    responsibilities: "",
    skillsText: "",
  });
  const jobInputCls =
    "w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-slate-900 outline-none transition placeholder:text-slate-600 focus:border-slate-300 disabled:cursor-not-allowed disabled:opacity-60";

  const handleChange = (event) => {
    const {
      name,
      value,
    } = event.target;

    setForm((previous) => ({
      ...previous,
      [name]: value,
    }));
  };

  const handleJobFieldChange = (field, value) => {
    setJob((previous) => ({ ...previous, [field]: value }));
  };

  const handleSubmit = async (event) => {
    event.preventDefault();

    setError("");

    /* -----------------------------------------
       Validation
    ----------------------------------------- */

    if (!form.title.trim()) {
      setError(
        "Interview title is required."
      );
      return;
    }

    if (
      !form.duration ||
      Number(form.duration) <= 0
    ) {
      setError(
        "Duration must be greater than 0."
      );
      return;
    }

    setLoading(true);

    let newlyCreated = false;

    try {
      let interviewId = createdInterviewId;

      if (!interviewId) {
        const response = await api.post("/interviews", {
          title: form.title.trim(),
          description: form.description.trim() || null,
          duration: Number(form.duration),
        });

        interviewId = response.data?.id;

        if (!interviewId) {
          setError("Interview was created, but no interview ID was returned.");
          return;
        }

        setCreatedInterviewId(interviewId);
        newlyCreated = true;
      }

      await api.put(`/hiring/interviews/${interviewId}/settings`, {
        job: {
          role: job.role,
          company: job.company,
          location: job.location,
          experience: job.experience,
          responsibilities: job.responsibilities,
          skills: job.skillsText
            .split(",")
            .map((skill) => skill.trim())
            .filter(Boolean),
        },
      });

      playUiSound("success-tap");
      navigate(`/interviews/${interviewId}/configuration`);

    } catch (err) {
      console.error("Create interview failed:", err);

      const detail = err.response?.data?.detail;
      setError(
        (typeof detail === "string"
          ? detail
          : detail
            ? JSON.stringify(detail)
            : "") ||
          (createdInterviewId || newlyCreated
            ? "Interview was created, but Job Details could not be saved. Please try again."
            : "Unable to create interview. Please try again.")
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#f5f7fa] text-navy-900">

      {/* -----------------------------------------
          Header
      ----------------------------------------- */}

      <WizardHeader step="Create Interview" backLabel="Back to Dashboard" />

      {/* -----------------------------------------
          Main
      ----------------------------------------- */}

      <main className="mx-auto max-w-3xl px-6 py-10">

        <FlowSteps current={0} />

        {/* Heading */}

        <div className="mb-8">

          <p className="text-xs font-semibold uppercase tracking-wider text-brand-600">
            INTERVIEWER
          </p>

          <h2 className="mt-1 text-3xl font-extrabold tracking-tight text-navy-900">
            Create Interview
          </h2>

          <p className="mt-3 text-slate-500">
            Create a real interview that will
            be stored in your interview database.
          </p>

        </div>

        {/* -----------------------------------------
            Form Card
        ----------------------------------------- */}

        <div className="ui-card p-6 sm:p-8">

          <form onSubmit={handleSubmit} className="space-y-4">
              <div>

                <label
                  htmlFor="title"
                  className="mb-2 block text-sm font-medium text-slate-600"
                >
                  Interview Title
                </label>

                <input
                  id="title"
                  name="title"
                  type="text"
                  value={form.title}
                  onChange={handleChange}
                  placeholder="Example: Python Developer Interview"
                  disabled={loading || Boolean(createdInterviewId)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-slate-900 outline-none transition placeholder:text-slate-600 focus:border-slate-300 disabled:cursor-not-allowed disabled:opacity-60"
                />

              </div>

              <div>

                <label
                  htmlFor="description"
                  className="mb-2 block text-sm font-medium text-slate-600"
                >
                  Description
                </label>

                <textarea
                  id="description"
                  name="description"
                  value={form.description}
                  onChange={handleChange}
                  rows={5}
                  placeholder="Describe the purpose and expectations of this interview..."
                  disabled={loading || Boolean(createdInterviewId)}
                  className="w-full resize-none rounded-xl border border-slate-200 bg-white px-4 py-3 text-slate-900 outline-none transition placeholder:text-slate-600 focus:border-slate-300 disabled:cursor-not-allowed disabled:opacity-60"
                />

              </div>

              <div>

                <label
                  htmlFor="duration"
                  className="mb-2 block text-sm font-medium text-slate-600"
                >
                  Duration (minutes)
                </label>

                <input
                  id="duration"
                  name="duration"
                  type="number"
                  min="1"
                  value={form.duration}
                  onChange={handleChange}
                  disabled={loading || Boolean(createdInterviewId)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-slate-900 outline-none transition focus:border-slate-300 disabled:cursor-not-allowed disabled:opacity-60"
                />

              </div>

              <JobDetailsFields
                job={job}
                inputCls={jobInputCls}
                onFieldChange={handleJobFieldChange}
                disabled={loading}
                singleColumn
                showSectionHeading={false}
              />

            {/* -----------------------------------------
                Error
            ----------------------------------------- */}

            {error && (
              <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3">

                <p className="text-sm text-red-600">
                  {error}
                </p>

              </div>
            )}

            {/* -----------------------------------------
                Submit
            ----------------------------------------- */}

            <button
              type="submit"
              data-ui-sound="success"
              disabled={loading}
              className="w-full rounded-xl bg-brand-600 hover:bg-brand-700 px-5 py-3 font-semibold text-white transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {loading
                ? createdInterviewId
                  ? "Saving Job Details..."
                  : "Creating Interview..."
                : createdInterviewId
                  ? "Save Job Details & Continue"
                  : "Create Interview"}
            </button>

          </form>

        </div>

      </main>

    </div>
  );
}

export default CreateInterview;