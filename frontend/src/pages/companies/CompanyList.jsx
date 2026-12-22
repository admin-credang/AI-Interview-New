// v124 Phase 1: Company list
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Card, EmptyState, PageHeader, SegTabs } from "../../components/ui";
import { IconBriefcase, IconLayers, IconPlus, IconSearch } from "../../components/dashboard/icons";
import { ErrorBox, Loading } from "../../components/recruitment/common";
import companyService, { errorText } from "../../services/companyService";
import ImportExisting from "../../components/recruitment/ImportExisting";

export default function CompanyList() {
  const [tab, setTab] = useState("active");
  const [q, setQ] = useState("");
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    setRows(null);
    const t = setTimeout(() => {
      companyService
        .list({ archived: tab === "archived", q: q || undefined })
        .then((r) => alive && setRows(r))
        .catch((e) => alive && (setError(errorText(e)), setRows([])));
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [tab, q, reload]);

  const restore = async (id) => {
    try {
      await companyService.restore(id);
      setRows((r) => r.filter((x) => x.id !== id));
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Recruitment"
        title="Companies"
        icon={IconLayers}
        description="The companies you hire for. Each company has its own jobs, candidates and team, and nobody outside the team can see them."
        actions={<><Link to="/dashboard/hiring/pipeline" className="ui-btn-ghost">Previous pipeline</Link><ImportExisting onDone={() => setReload((n) => n + 1)} /><Link to="/dashboard/companies/new" className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700"><IconPlus /> New company</Link></>}
      />
      <div className="flex flex-wrap items-center gap-3">
        <SegTabs tabs={[{ id: "active", label: "Active" }, { id: "archived", label: "Archived" }]} value={tab} onChange={setTab} />
        <label className="relative flex-1 min-w-[220px] max-w-sm">
          <span className="sr-only">Search companies</span>
          <span className="absolute left-3 top-1/2 -translate-y-1/2"><IconSearch /></span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search companies" className="ui-input w-full pl-10" />
        </label>
      </div>
      <ErrorBox>{error}</ErrorBox>
      {rows === null ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={<IconBriefcase />}
            title={tab === "archived" ? "No archived companies" : q ? "No company matches your search" : "No companies yet"}
            action={tab === "active" && !q ? <Link to="/dashboard/companies/new" className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700"><IconPlus /> Create your first company</Link> : null}
          >
            {tab === "active" && !q ? "Create a company, then add its jobs and candidates." : null}
          </EmptyState>
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {rows.map((c) => (
            <div key={c.id} className="ui-card flex flex-col p-5">
              <div className="flex items-start gap-3">
                {c.logo_url ? (
                  <img src={c.logo_url} alt="" className="h-11 w-11 shrink-0 rounded-xl border border-slate-200 object-contain bg-white" />
                ) : (
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-navy-900 text-base font-bold text-white">{c.name[0]?.toUpperCase()}</span>
                )}
                <div className="min-w-0 flex-1">
                  <Link to={`/dashboard/companies/${c.id}`} className="block truncate text-base font-bold text-navy-900 hover:text-brand-700">{c.name}</Link>
                  <p className="truncate text-xs text-slate-500">{[c.industry, c.location].filter(Boolean).join(" · ") || "No industry or location yet"}</p>
                </div>
                <span className="ui-pill bg-slate-100 text-slate-600">{c.my_role}</span>
              </div>
              <div className="mt-4 grid grid-cols-3 gap-2 text-center">
                {[["Jobs", c.jobs_count], ["Open", c.open_jobs], ["Candidates", c.candidates_count]].map(([l, v]) => (
                  <div key={l} className="rounded-xl bg-slate-50 py-2">
                    <div className="text-lg font-bold text-navy-900">{v}</div>
                    <div className="text-[11px] text-slate-500">{l}</div>
                  </div>
                ))}
              </div>
              <div className="mt-4 flex gap-2">
                {tab === "archived" ? (
                  <button data-plain type="button" onClick={() => restore(c.id)} className="ui-btn-ghost flex-1">Restore</button>
                ) : (
                  <>
                    <Link to={`/dashboard/companies/${c.id}`} className="ui-btn-ghost flex-1 justify-center">Open</Link>
                    <Link to={`/dashboard/jobs/new?company=${c.id}`} className="ui-btn-ghost flex-1 justify-center"><IconPlus /> Job</Link>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
