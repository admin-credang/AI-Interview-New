import { Fragment, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import BrandMark from "../../components/BrandMark";
import { IconArrowRight, IconCheck, IconX } from "../../components/dashboard/icons";
import "./pricing.css";

// ============================================================
// PRICING  ( /pricing )
// Compare-plans table (desktop) / plan cards (mobile).
// Change prices, plans and features only in the lists below.
// ============================================================

const YEARLY_OFF = 0.2; // yearly billing = 20% off

const PLANS = [
  {
    id: "starter",
    name: "Starter",
    price: 20,
    was: 40,
    desc: "For small teams starting with AI interviews.",
    cta: "Buy Now",
    to: "/register",
  },
  {
    id: "pro",
    name: "Professional",
    price: 40,
    was: 80,
    desc: "Starter plus Live Interview Guard and AI answer checks.",
    cta: "Buy Now",
    to: "/register",
    best: true,
  },
  {
    id: "enterprise",
    name: "Enterprise",
    price: null,
    desc: "For recruiters, hiring teams, staffing agencies & universities.",
    cta: "Inquire Today",
    to: "/contact?topic=pricing",
  },
];

// [feature, starter, professional, enterprise]  -> true / false / text
const GROUPS = [
  [
    "AI Interviews",
    [
      ["AI interviews per month", "25", "Unlimited", "Unlimited"],
      ["Resume-aware questions", true, true, true],
      ["Natural follow-up questions", true, true, true],
      ["Answers transcribed automatically", true, true, true],
      ["Interview scheduling & invites", true, true, true],
    ],
  ],
  [
    "Proctoring & integrity",
    [
      ["Face, eye-gaze & phone detection", true, true, true],
      ["Live Interview Guard (Meet · Zoom · Teams)", false, true, true],
      ["AI answer check (reading from ChatGPT / notes)", false, true, true],
    ],
  ],
  [
    "Reports & team",
    [
      ["Scored PDF reports", true, true, true],
      ["Hiring analytics dashboard", false, true, true],
      ["Team members", "1", "5", "Unlimited"],
      ["Custom branding", false, false, true],
      ["Priority support", false, true, true],
      ["Dedicated account manager", false, false, true],
    ],
  ],
];

const FAQ = [
  ["Can I change my plan later?", "Yes - upgrade or downgrade at any time. The change applies from your next billing cycle."],
  ["Is there a free trial?", "Create an account and try the platform first. For a guided pilot for your team, contact us."],
  ["How does Enterprise pricing work?", "It depends on interview volume, team size and the features you need. Tell us about your hiring and we'll send a quote."],
  ["Do candidates pay anything?", "No. Candidates never pay or need an account - only the hiring team's plan is billed."],
];

function Cell({ v }) {
  if (v === true) return <IconCheck className="pr-yes" aria-label="Included" />;
  if (v === false) return <IconX className="pr-no" aria-label="Not included" />;
  return <span className="pr-text">{v}</span>;
}

export default function Pricing() {
  const navigate = useNavigate();
  const [yearly, setYearly] = useState(false);
  const [faqOpen, setFaqOpen] = useState(0);

  useEffect(() => {
    document.title = "Pricing · AI Interview";
    window.scrollTo(0, 0);
  }, []);

  const priceOf = (p) => (p.price == null ? null : yearly ? Math.round(p.price * (1 - YEARLY_OFF)) : p.price);

  const Head = ({ p }) => {
    const price = priceOf(p);
    return (
      <div className={`pr-head ${p.best ? "pr-head-best" : ""}`}>
        {p.best ? <span className="pr-badge">Best Value</span> : <span className="pr-badge-space" />}
        <p className="pr-name">{p.name}</p>
        {price == null ? (
          <p className="pr-price">Custom</p>
        ) : (
          <p className="pr-price">
            ${price}
            <small>/month</small>
          </p>
        )}
        <p className="pr-was">{p.was ? <s>${yearly ? Math.round(p.was * (1 - YEARLY_OFF)) : p.was}</s> : " "}</p>
        <p className="pr-desc">{p.desc}</p>
        <button data-plain type="button" onClick={() => navigate(p.to)} className={p.best ? "pr-btn pr-btn-solid" : "pr-btn pr-btn-line"}>
          {p.cta}
        </button>
      </div>
    );
  };

  return (
    <div className="pr-page">
      <header className="pr-top">
        <Link to="/" aria-label="Home">
          <BrandMark dark={false} />
        </Link>
        <nav className="flex items-center gap-2">
          <Link to="/contact" className="pr-link">Contact Us</Link>
          <Link to="/" className="pr-back">
            <IconArrowRight className="h-4 w-4 rotate-180" /> Back to home
          </Link>
        </nav>
      </header>

      <section className="pr-hero">
        <p className="pr-eyebrow">✦ Pricing</p>
        <h1>Simple plans for smarter hiring</h1>
        <p>Start small, grow when you need. Every plan includes the AI interviewer, proctoring and scored reports.</p>
        <div className="pr-toggle" role="group" aria-label="Billing period">
          <button data-plain type="button" aria-pressed={!yearly} onClick={() => setYearly(false)} className={!yearly ? "on" : ""}>
            Monthly
          </button>
          <button data-plain type="button" aria-pressed={yearly} onClick={() => setYearly(true)} className={yearly ? "on" : ""}>
            Yearly <span className="pr-save">Save 20%</span>
          </button>
        </div>
      </section>

      {/* ============ desktop: compare table ============ */}
      <section className="pr-wrap">
        <div className="pr-table" role="table" aria-label="Compare plans">
          <div className="pr-row pr-row-head" role="row">
            <div className="pr-intro" role="columnheader">
              <h2>Compare plans</h2>
              <p>Choose the plan that fits you best</p>
              {yearly && <p className="pr-billed">Prices shown per month, billed yearly.</p>}
            </div>
            {PLANS.map((p) => (
              <div key={p.id} role="columnheader" className={p.best ? "pr-col-best" : ""}>
                <Head p={p} />
              </div>
            ))}
          </div>

          {GROUPS.map(([group, rows]) => (
            <Fragment key={group}>
              <div className="pr-row pr-group" role="row">
                <div role="cell">{group}</div>
                <div role="cell" />
                <div role="cell" className="pr-col-best" />
                <div role="cell" />
              </div>
              {rows.map(([label, ...vals], i) => (
                <div key={label} className={`pr-row ${i % 2 === 0 ? "pr-zebra" : ""}`} role="row">
                  <div role="cell" className="pr-feature">{label}</div>
                  {vals.map((v, j) => (
                    <div key={j} role="cell" className={`pr-cell ${PLANS[j].best ? "pr-col-best" : ""}`}>
                      <Cell v={v} />
                    </div>
                  ))}
                </div>
              ))}
            </Fragment>
          ))}
          <div className="pr-row pr-row-foot" role="row">
            <div role="cell" />
            {PLANS.map((p) => (
              <div key={p.id} role="cell" className={`pr-cell ${p.best ? "pr-col-best" : ""}`}>
                <button data-plain type="button" onClick={() => navigate(p.to)} className={p.best ? "pr-btn pr-btn-solid" : "pr-btn pr-btn-line"}>
                  {p.cta}
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* ============ mobile: plan cards ============ */}
        <div className="pr-cards">
          {PLANS.map((p, j) => (
            <div key={p.id} className={`pr-card ${p.best ? "pr-card-best" : ""}`}>
              <Head p={p} />
              {GROUPS.map(([group, rows]) => (
                <div key={group} className="pr-card-group">
                  <p>{group}</p>
                  <ul>
                    {rows.map(([label, ...vals]) => (
                      <li key={label} className={vals[j] === false ? "pr-off" : ""}>
                        <Cell v={vals[j] === true || vals[j] === false ? vals[j] : true} />
                        <span>
                          {label}
                          {typeof vals[j] === "string" && <b>: {vals[j]}</b>}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ))}
        </div>
      </section>

      {/* ============ FAQ ============ */}
      <section className="pr-faq">
        <h2>Pricing questions</h2>
        <div className="pr-faq-list">
          {FAQ.map(([q, a], i) => (
            <div key={q} className={`pr-faq-item ${faqOpen === i ? "open" : ""}`}>
              <button data-plain type="button" aria-expanded={faqOpen === i} onClick={() => setFaqOpen(faqOpen === i ? -1 : i)}>
                {q}
                <span>+</span>
              </button>
              {faqOpen === i && <p>{a}</p>}
            </div>
          ))}
        </div>
        <div className="pr-help">
          <p>
            <b>Need a plan for a campus drive or a large team?</b> We'll build one around your hiring.
          </p>
          <button data-plain type="button" onClick={() => navigate("/contact?topic=pricing")} className="pr-btn pr-btn-solid">
            Talk to us <IconArrowRight className="h-4 w-4" />
          </button>
        </div>
      </section>

      <footer className="pr-foot">© {new Date().getFullYear()} AI Interview Monitoring. All rights reserved.</footer>
    </div>
  );
}
