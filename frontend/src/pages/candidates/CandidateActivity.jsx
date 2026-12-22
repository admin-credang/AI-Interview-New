// v124 Phase 3: audit trail of a candidate
import { useEffect, useState } from "react";
import { Card, EmptyState } from "../../components/ui";
import { IconActivity } from "../../components/dashboard/icons";
import { ErrorBox, Loading, fmtDateTime } from "../../components/recruitment/common";
import candidateService from "../../services/candidateService";
import { errorText } from "../../services/companyService";

const WHO = { recruiter: "Recruiter", ai: "AI", candidate: "Candidate", system: "System" };

export default function CandidateActivity({ candidateId, refreshKey }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    candidateService.activity(candidateId).then(setRows).catch((e) => { setError(errorText(e)); setRows([]); });
  }, [candidateId, refreshKey]);

  if (rows === null) return <Loading />;
  return (
    <Card title="Activity" description="Every change to this candidate and their applications, with who made it.">
      <ErrorBox>{error}</ErrorBox>
      {rows.length === 0 ? <EmptyState icon={<IconActivity />} title="No activity yet" /> : (
        <ol className="relative space-y-5 border-l border-slate-200 pl-6">
          {rows.map((a) => (
            <li key={a.id} className="relative">
              <span className={`absolute -left-[31px] top-1 h-3 w-3 rounded-full ring-4 ring-white ${a.actor_kind === "ai" ? "bg-brand-500" : a.actor_kind === "candidate" ? "bg-sky-500" : "bg-amber-500"}`} />
              <p className="text-sm text-navy-900">{a.message}</p>
              <p className="mt-0.5 text-xs text-slate-500">{fmtDateTime(a.created_at)} · {a.actor_name || WHO[a.actor_kind] || a.actor_kind}</p>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}
