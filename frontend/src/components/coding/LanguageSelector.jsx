export default function LanguageSelector({ languages = [], value, onChange, disabled }) {
  return (
    <label className="flex items-center gap-2 text-sm text-slate-600">
      <span className="font-semibold">Language</span>
      <select
        data-testid="lang-select"
        className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange?.(e.target.value)}
      >
        {languages.map((l) => (
          <option key={l.key} value={l.key}>
            {l.label}
          </option>
        ))}
      </select>
    </label>
  );
}
