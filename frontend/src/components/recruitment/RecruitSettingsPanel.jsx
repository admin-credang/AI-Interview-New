// v127: per-company hiring settings (TalentFlow "Client Settings" + "AI Automation"):
// AI Autopilot, e-mail on/off, reminders,
// welcome note and Day-1 plan.
import { useEffect, useState } from "react";
import { Card } from "../ui";
import { ErrorBox, Loading, inputCls } from "./common";
import { errorText } from "../../services/companyService";
import { REMINDER_TYPES, settingsService } from "../../services/recruitFlowService";

const Toggle = ({ id, on, onChange, label, hint, disabled }) => (
  <div className="flex items-start gap-3 py-2">
    <button id={id} type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)}
      className={`mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition ${on ? "bg-brand-600" : "bg-slate-300"} ${disabled ? "opacity-50" : ""}`}>
      <span className={`h-5 w-5 rounded-full bg-white shadow transition ${on ? "translate-x-5" : "translate-x-0.5"}`} />
    </button>
    <label htmlFor={id} className="text-sm"><span className="font-semibold text-navy-900">{label}</span>{hint && <span className="block text-xs text-slate-500">{hint}</span>}</label>
  </div>
);

export default function RecruitSettingsPanel({ companyId }) {
  const [s, setS] = useState(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { settingsService.get(companyId).then(setS).catch((x) => setErr(errorText(x))); }, [companyId]);
  if (!s) return err ? <ErrorBox>{err}</ErrorBox> : <Loading />;
  const owner = s.my_role === "owner";
  const set = (patch) => setS({ ...s, ...patch });
  const rem = s.reminders;
  const setRem = (k, patch) => set({ reminders: { ...rem, types: { ...rem.types, [k]: { ...rem.types[k], ...patch } } } });
  const save = async () => {
    setBusy(true); setErr(""); setMsg("");
    try {
      const { company_id, my_role, ...body } = s; // eslint-disable-line no-unused-vars
      setS(await settingsService.save(companyId, body)); setMsg("Saved.");
    } catch (x) { setErr(errorText(x)); }
    setBusy(false);
  };
  return (
    <div className="space-y-6">
      {!owner && <p className="rounded-xl bg-slate-50 p-3 text-sm text-slate-600">Only a company owner can change these settings.</p>}
      <ErrorBox>{err}</ErrorBox>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="AI automation & notifications">
          <Toggle id="st-auto" on={s.autopilot} disabled={!owner} onChange={(v) => set({ autopilot: v })} label="AI Autopilot"
            hint={s.autopilot ? "AI moves candidates through AI-run rounds (resume screening, AI interview, assignment) when they pass. It never rejects anyone and never sends an offer." : "AI waits for recruiter approval in AI Inbox."} />
          <Toggle id="st-mail" on={s.notify_email} disabled={!owner} onChange={(v) => set({ notify_email: v })} label="E-mail candidates"
            hint="Stage updates, interview invites, reminders and offers. When off, candidates are told nothing and offers cannot be sent. AI interview links still go out." />
          <p className="mt-2 text-xs text-slate-500">Candidates get everything by e-mail. WhatsApp and SMS aren't connected.</p>
        </Card>
        <Card title="Onboarding">
          <label htmlFor="st-wk" className="mb-1 block text-xs font-semibold text-slate-600">Welcome note (e-mailed when an offer is accepted)</label>
          <textarea id="st-wk" rows={3} className={inputCls} disabled={!owner} value={s.welcome_kit || ""} onChange={(e) => set({ welcome_kit: e.target.value })} />
          <label htmlFor="st-d1" className="mb-1 mt-3 block text-xs font-semibold text-slate-600">Day-1 plan (one item per line, in the same e-mail)</label>
          <textarea id="st-d1" rows={4} className={inputCls} disabled={!owner} value={s.day1_plan || ""} onChange={(e) => set({ day1_plan: e.target.value })} />
        </Card>
      </div>

      <Card title="Automatic reminders" description="Due time is counted from when the candidate enters the stage (interviews and assignments use their own time). The last interview reminder always goes about 1 hour before the start.">
        <Toggle id="st-rem" on={rem.enabled} disabled={!owner} onChange={(v) => set({ reminders: { ...rem, enabled: v } })} label="Send reminders automatically" />
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead><tr className="text-left text-xs uppercase tracking-wide text-slate-500"><th className="py-2">Reminder</th><th>To</th><th>On</th><th>Due after (h)</th><th>First, before due (h)</th><th>Repeat every (h)</th><th>Max</th></tr></thead>
            <tbody>
              {Object.entries(REMINDER_TYPES).map(([k, [label, aud]]) => {
                const c = rem.types[k] || {};
                const num = (f, max) => <input type="number" min="0" max={max} aria-label={`${label} ${f}`} className="w-20 rounded-lg border border-slate-200 px-2 py-1" disabled={!owner || !rem.enabled}
                  value={c[f] ?? ""} onChange={(e) => setRem(k, { [f]: e.target.value === "" ? 0 : Number(e.target.value) })} />;
                return (
                  <tr key={k} className="border-t border-slate-100">
                    <td className="py-2 font-medium text-navy-900">{label}</td><td className="capitalize text-slate-600">{aud}</td>
                    <td><input type="checkbox" aria-label={`${label} on`} disabled={!owner || !rem.enabled} checked={!!c.on} onChange={(e) => setRem(k, { on: e.target.checked })} /></td>
                    <td>{["assignment", "interview"].includes(k) ? <span className="text-xs text-slate-500">fixed</span> : num("due_after", 2160)}</td>
                    <td>{num("lead", 720)}</td><td>{num("every", 720)}</td><td>{num("max", 10)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
      {owner && (
        <div className="flex items-center justify-end gap-3">
          {msg && <span className="text-sm text-emerald-700" role="status">{msg}</span>}
          <button type="button" className="ui-btn" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save settings"}</button>
        </div>
      )}
    </div>
  );
}
