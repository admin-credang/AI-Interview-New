const EXPERIENCE_OPTIONS = [
  "0–1 Years",
  "1–2 Years",
  "2–3 Years",
  "3–5 Years",
  "5+ Years",
];

export default function JobDetailsFields({
  job,
  inputCls,
  onFieldChange,
  disabled = false,
  singleColumn = false,
  showSectionHeading = true,
}) {
  const setField = (field) => (event) =>
    onFieldChange(field, event.target.value);
  const hasLegacyExperience =
    job.experience && !EXPERIENCE_OPTIONS.includes(job.experience);
  const labelClass = singleColumn
    ? "mb-2 block text-sm font-medium text-slate-600"
    : "space-y-2 text-sm font-medium";
  const fieldLabel = (label) =>
    singleColumn ? (
      <span className="block">{label}</span>
    ) : (
      label
    );

  return (
    <div className="space-y-4">
      {showSectionHeading && (
        <div>
          <h3 className="font-bold">Job details</h3>
          <p className="text-xs opacity-60">
            The AI uses these details to write the company introduction.
            Candidates themselves only see the role.
          </p>
        </div>
      )}

      <div
        className={`grid grid-cols-1 gap-4 ${
          singleColumn ? "" : "md:grid-cols-2"
        }`}
      >
        <label className={labelClass}>
          {fieldLabel("Job Role")}
          <input
            className={inputCls}
            placeholder="e.g. Full Stack Developer"
            value={job.role}
            onChange={setField("role")}
            disabled={disabled}
          />
        </label>
        <label className={labelClass}>
          {fieldLabel("Company")}
          <input
            className={inputCls}
            placeholder="Company"
            value={job.company}
            onChange={setField("company")}
            disabled={disabled}
          />
        </label>
        <label className={labelClass}>
          {fieldLabel("Location")}
          <input
            className={inputCls}
            placeholder="e.g. Remote, Chennai"
            value={job.location}
            onChange={setField("location")}
            disabled={disabled}
          />
        </label>
        <label className={labelClass}>
          {fieldLabel("Experience (Years)")}
          <select
            className={inputCls}
            value={job.experience}
            onChange={setField("experience")}
            disabled={disabled}
          >
            <option value="">Select experience</option>
            {hasLegacyExperience && (
              <option value={job.experience}>
                Existing value — {job.experience} (unchanged)
              </option>
            )}
            {EXPERIENCE_OPTIONS.map((experience) => (
              <option key={experience} value={experience}>
                {experience}
              </option>
            ))}
          </select>
        </label>
        <label
          className={`${labelClass} ${
            singleColumn ? "" : "md:col-span-2"
          }`}
        >
          {fieldLabel("Required Skills")}
          <input
            className={inputCls}
            placeholder="Skills, comma separated"
            value={job.skillsText}
            onChange={setField("skillsText")}
            disabled={disabled}
          />
        </label>
      </div>

      <label
        className={
          singleColumn
            ? labelClass
            : "block space-y-2 text-sm font-medium"
        }
      >
        {fieldLabel("Responsibilities")}
        <textarea
          rows={4}
          className={inputCls}
          placeholder="Responsibilities / what the candidate will do"
          value={job.responsibilities}
          onChange={setField("responsibilities")}
          disabled={disabled}
        />
      </label>
    </div>
  );
}
