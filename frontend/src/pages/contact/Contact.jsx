import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import api from "../../api";
import BrandMark from "../../components/BrandMark";
import { IconArrowRight, IconCheck, IconClock, IconLock, IconMail, IconShield, IconUsers } from "../../components/dashboard/icons";
import "./contact.css";

// ============================================================
// CONTACT US  ( /contact )
// One clean page: short intro + contact options on the left,
// enquiry form on the right. Form -> POST /contact (app/contact/).
// ============================================================

const TOPICS = [
  ["product", "Product enquiry"],
  ["demo", "Book a demo"],
  ["support", "Technical support"],
  ["pricing", "Pricing & plans"],
  ["partnership", "Partnership"],
  ["other", "Something else"],
];

const OPTIONS = [
  { topic: "product", icon: IconMail, title: "Let's Talk", desc: "Ideas & enquiries" },
  { topic: "support", icon: IconShield, title: "Reliable Support", desc: "Platform assistance" },
  { topic: "partnership", icon: IconUsers, title: "Partnership", desc: "Grow together" },
];

const EMPTY = { full_name: "", email: "", topic: "product", message: "", website: "" };

function Field({ id, label, as = "input", children, ...rest }) {
  const Tag = as;
  return (
    <div className={`cu-field ${as === "select" ? "cu-select" : ""}`}>
      {as === "select" ? (
        <Tag id={id} {...rest}>
          {children}
        </Tag>
      ) : (
        <Tag id={id} placeholder=" " {...rest} />
      )}
      <label htmlFor={id}>{label}</label>
    </div>
  );
}

export default function Contact() {
  const [params] = useSearchParams();
  // /contact?topic=pricing (from the Pricing page) opens with that topic chosen
  const [form, setForm] = useState(() => {
    const t = params.get("topic");
    return TOPICS.some(([v]) => v === t) ? { ...EMPTY, topic: t } : EMPTY;
  });
  const [state, setState] = useState({ status: "idle", error: "" });

  useEffect(() => {
    document.title = "Contact Us · AI Interview";
    window.scrollTo(0, 0);
  }, []);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const pick = (topic) => {
    setForm((f) => ({ ...f, topic }));
    document.getElementById("cu-name")?.focus();
  };

  const submit = async (e) => {
    e.preventDefault();
    if (form.full_name.trim().length < 2) return setState({ status: "error", error: "Please enter your full name." });
    if (!/^\S+@\S+\.\S+$/.test(form.email.trim())) return setState({ status: "error", error: "Please enter a valid email address." });
    if (form.message.trim().length < 10) return setState({ status: "error", error: "Please tell us a little more (at least 10 characters)." });
    setState({ status: "sending", error: "" });
    try {
      await api.post("/contact", { ...form, email: form.email.trim() });
      setState({ status: "sent", error: "" });
    } catch (err) {
      const d = err?.response?.data?.detail;
      setState({
        status: "error",
        error: typeof d === "string" ? d : "We couldn't send your message right now. Please try again in a moment.",
      });
    }
  };

  return (
    <div className="cu-page">
      <span className="cu-blob cu-blob-1" aria-hidden="true" />
      <span className="cu-blob cu-blob-2" aria-hidden="true" />

      <header className="cu-top">
        <Link to="/" aria-label="Home">
          <BrandMark dark={false} />
        </Link>
        <Link to="/" className="cu-back">
          <IconArrowRight className="h-4 w-4 rotate-180" /> Back to home
        </Link>
      </header>

      <main className="cu-main">
        <div className="cu-card">
          {/* left: intro + contact options */}
          <aside className="cu-side">
            <p className="cu-eyebrow">✦ Contact us</p>
            <h1 className="cu-title">Let's Start Something Great.</h1>
            <p className="cu-lead">
              Exploring the platform, need technical help, or want to collaborate? Send us a message - we're happy to help.
            </p>

            <div className="cu-options">
              {OPTIONS.map((o) => {
                const Icon = o.icon;
                const on = form.topic === o.topic;
                return (
                  <button data-plain type="button" key={o.topic} onClick={() => pick(o.topic)} className={`cu-option ${on ? "cu-option-on" : ""}`}>
                    <span className="cu-option-ic"><Icon /></span>
                    <span className="flex-1 text-left">
                      <b>{o.title}</b>
                      <small>{o.desc}</small>
                    </span>
                    <IconArrowRight className="cu-option-arrow h-4 w-4" />
                  </button>
                );
              })}
            </div>

            <div className="cu-office">
              <p className="cu-office-label">Our office</p>
              <p className="cu-office-name">Credang</p>
              <p className="cu-office-sub">Bangalore, India</p>
              <p className="cu-office-sub mt-2 inline-flex items-center gap-1.5">
                <IconClock className="h-3.5 w-3.5" /> Mon – Sat · 10 AM – 6 PM IST
              </p>
            </div>
          </aside>

          {/* right: form */}
          <section className="cu-formside">
            {state.status === "sent" ? (
              <div className="cu-sent" role="status">
                <span className="cu-sent-ic"><IconCheck className="h-8 w-8" /></span>
                <h2>Message sent!</h2>
                <p>
                  Thank you, {form.full_name.split(" ")[0]}. We'll reply to <b>{form.email}</b> soon.
                </p>
                <button
                  data-plain
                  type="button"
                  className="cu-btn-ghost"
                  onClick={() => {
                    setForm(EMPTY);
                    setState({ status: "idle", error: "" });
                  }}
                >
                  Send another message
                </button>
              </div>
            ) : (
              <form onSubmit={submit} noValidate>
                <h2 className="cu-form-title">Send Us a Message</h2>
                <p className="cu-form-sub">A little detail helps us connect you with the right team.</p>

                <div className="cu-grid">
                  <Field id="cu-name" label="Full Name" value={form.full_name} onChange={set("full_name")} autoComplete="name" maxLength={120} />
                  <Field id="cu-email" label="Business Email" type="email" value={form.email} onChange={set("email")} autoComplete="email" maxLength={255} />
                </div>
                <Field id="cu-topic" label="How can we help?" as="select" value={form.topic} onChange={set("topic")}>
                  {TOPICS.map(([v, l]) => (
                    <option key={v} value={v}>{l}</option>
                  ))}
                </Field>
                <Field id="cu-msg" label="Your Message" as="textarea" rows={6} value={form.message} onChange={set("message")} maxLength={4000} />

                {/* honeypot - hidden from people */}
                <input className="cu-hp" tabIndex={-1} autoComplete="off" aria-hidden="true" name="website" value={form.website} onChange={set("website")} />

                {state.status === "error" && (
                  <p className="cu-error" role="alert">{state.error}</p>
                )}

                <button data-plain type="submit" disabled={state.status === "sending"} className="cu-submit">
                  {state.status === "sending" ? "Sending…" : "Send Enquiry"} <IconArrowRight className="h-4 w-4" />
                </button>
                <p className="cu-privacy">
                  <IconLock className="h-3.5 w-3.5" /> Your information deserves care and privacy.
                </p>
              </form>
            )}
          </section>
        </div>
      </main>

      <footer className="cu-foot">© {new Date().getFullYear()} AI Interview Monitoring. All rights reserved.</footer>
    </div>
  );
}
