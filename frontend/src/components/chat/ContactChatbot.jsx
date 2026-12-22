import { Fragment, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import api from "../../api";
import robotBody from "../../assets/ava-robot-body.webp";
import robotArm from "../../assets/ava-robot-arm.webp";
import robotHead from "../../assets/ava-robot-head.webp";
import { IconArrowRight, IconCheck, IconX } from "../dashboard/icons";
import { hasUserActivation, isVoiceOn, setVoiceOn, speakLine, stopVoice, voiceSupported } from "./avaVoice";
import "./chatbot.css";

// ============================================================
// "Ava" - AI chat assistant for the public pages (Contact, Pricing, Home)
// Backend: POST /contact/chat - RAG: the backend retrieves the relevant sections of the
// AI Interview knowledge base and the AI answers from them (or answers general technical
// questions from its own knowledge). No API key is used in the browser.
// "Talk to our team" -> small form -> POST /contact (saved like the contact form)
// ============================================================

const STORE = "ai_contact_chat_v3";
// warm, formal welcome with a greeting for the visitor's time of day
const greeting = () => {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
};
const greetingLine = () => `${greeting()}, and welcome to AI Interview. I am Ava. How may I assist you today?`;
const makeWelcome = () => ({
  role: "assistant",
  welcome: true,
  content:
    `${greeting()}, and welcome to **AI Interview**.\n` +
    "I am **Ava**, your virtual assistant. It is a pleasure to have you here.\n" +
    "I would be glad to help you with how AI Interview works - creating interviews, the candidate experience, scoring, reports and Live Interview Guard - our plans and demos, or any technical question (Python, JavaScript, React, SQL, AI and interview preparation). How may I assist you today?",
});
const STARTERS = ["How does AI Interview work?", "How are answers scored?", "View plans and pricing", "Explain React hooks", "Contact details"];

// ---- helpdesk features (adapted from the reference IT support chatbot) ----
// label shown under each answer: where it came from
const SOURCE_LABELS = {
  ai: "🤖 AI answer",
  kb: "📘 From the knowledge base",
  faq: "❔ General help",
  guide: "📚 Help guide",
  safety: "🔒 Safety check",
  ticket: "🎫 Support ticket",
  small_talk: "💬 Ava",
};
const RATEABLE = new Set(["ai", "kb", "faq", "guide"]); // answers that can get 👍 / 👎
const HIDDEN = "🔒 (message hidden - it contained a password)";
const TICKETS_STORE = "ai_contact_chat_tickets_v1";
const PRIORITIES = ["Low", "Medium", "High"];
const nowTime = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const newId = () => Math.random().toString(36).slice(2, 10);

// the chat as readable plain text (for "Download chat" and for tickets)
function buildTranscript(list, withHeader = true) {
  const lines = withHeader
    ? ["AI Interview - Chat with Ava", `Exported: ${new Date().toLocaleString()}`, "=".repeat(50), ""]
    : [];
  list
    .filter((m) => !m.welcome)
    .forEach((m) => {
      lines.push(`${m.role === "user" ? "You" : "Ava"}${m.time ? ` [${m.time}]` : ""}:`);
      lines.push(m.content, "");
    });
  return lines.join("\n");
}

const loadTickets = () => {
  try {
    const v = JSON.parse(sessionStorage.getItem(TICKETS_STORE) || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

const load = () => {
  try {
    const v = JSON.parse(sessionStorage.getItem(STORE) || "null");
    return Array.isArray(v) && v.length ? v : [makeWelcome()];
  } catch {
    return [makeWelcome()];
  }
};

// tiny safe formatter (no HTML injection - everything is rendered as React text):
// **bold**, `code`, ```code blocks```, "- " bullets, "1. " numbered lists, line breaks,
// /pricing /contact /register /login links
function Rich({ text, onLink }) {
  const inline = (line, k) =>
    line.split(/(\*\*[^*]+\*\*|`[^`\n]+`|(?<![\w/.])\/(?:pricing|contact|register|login)\b)/g).map((part, i) => {
      if (/^\*\*[^*]+\*\*$/.test(part)) return <b key={`${k}-${i}`}>{part.slice(2, -2)}</b>;
      if (/^`[^`\n]+`$/.test(part)) return <code key={`${k}-${i}`} className="cb-code">{part.slice(1, -1)}</code>;
      if (/^\/(pricing|contact|register|login)$/.test(part)) {
        // a real link (can be copied / opened in a new tab) that shows the full address
        const url = `${window.location.origin}${part}`;
        return (
          <a
            key={`${k}-${i}`}
            href={part}
            className="cb-link"
            onClick={(e) => {
              if (e.ctrlKey || e.metaKey || e.shiftKey) return;
              e.preventDefault();
              onLink(part);
            }}
          >
            🔗 {url.replace(/^https?:\/\//, "")}
          </a>
        );
      }
      return <Fragment key={`${k}-${i}`}>{part}</Fragment>;
    });
  const lines = String(text || "").split("\n");
  const out = [];
  let list = [];
  let listType = "ul";
  let code = null; // lines of an open ``` block
  const flush = () => {
    if (list.length) out.push(listType === "ol" ? <ol key={`ol-${out.length}`}>{list}</ol> : <ul key={`ul-${out.length}`}>{list}</ul>);
    list = [];
  };
  lines.forEach((ln, i) => {
    if (/^\s*```/.test(ln)) {
      if (code === null) {
        flush();
        code = [];
      } else {
        out.push(<pre key={`pre-${i}`} className="cb-pre"><code>{code.join("\n")}</code></pre>);
        code = null;
      }
      return;
    }
    if (code !== null) {
      code.push(ln);
      return;
    }
    const m = ln.match(/^\s*[-•*]\s+(.*)/);
    const n = ln.match(/^\s*\d+[.)]\s+(.*)/);
    if (m || n) {
      const type = n ? "ol" : "ul";
      if (list.length && type !== listType) flush();
      listType = type;
      list.push(<li key={i}>{inline((m || n)[1], i)}</li>);
    } else {
      flush();
      if (ln.trim()) out.push(<p key={i}>{inline(ln, i)}</p>);
    }
  });
  if (code !== null) out.push(<pre key="pre-end" className="cb-pre"><code>{code.join("\n")}</code></pre>);
  flush();
  return <>{out}</>;
}

export default function ContactChatbot() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [msgs, setMsgs] = useState(load);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [chips, setChips] = useState(STARTERS);
  const [handoff, setHandoff] = useState(null); // null | "form" | "sent"
  const [lead, setLead] = useState({ full_name: "", email: "" });
  const [leadErr, setLeadErr] = useState("");
  const [nudge, setNudge] = useState(null); // null | "hi" | "help"
  const [view, setView] = useState("chat"); // chat | menu | guides | ticket
  const [status, setStatus] = useState(null); // AI mode, topics, ticket categories (GET /contact/chat/status)
  const [guides, setGuides] = useState(null);
  const [guideQuery, setGuideQuery] = useState("");
  const [tickets, setTickets] = useState(loadTickets);
  const [ticket, setTicket] = useState({ name: "", email: "", category: "other", priority: "Medium", description: "" });
  const [ticketErrs, setTicketErrs] = useState([]);
  const [ticketBusy, setTicketBusy] = useState(false);
  const [voiceOn, setVoiceOnState] = useState(isVoiceOn); // ON by default; OFF only via the 🔇 button
  const [voiceBlocked, setVoiceBlocked] = useState(false); // browser blocked speech -> "tap to hear Ava"
  const bodyRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    try {
      sessionStorage.setItem(STORE, JSON.stringify(msgs.slice(-30)));
    } catch {
      /* storage blocked */
    }
  }, [msgs]);

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight, behavior: "smooth" });
  }, [msgs, busy, handoff, open]);

  // Ava's voice greeting - once every time the chat is opened (the click that opens it allows speech).
  // Closing the chat stops her voice, so greetings never overlap or repeat.
  useEffect(() => {
    if (!open) {
      stopVoice();
      return;
    }
    const focusTimer = setTimeout(() => inputRef.current?.focus(), 250);
    let cancelled = false;
    speakLine(greetingLine()).then((result) => {
      if (!cancelled) setVoiceBlocked(result === "blocked");
    });
    return () => {
      cancelled = true;
      clearTimeout(focusTimer);
    };
  }, [open]);

  // AI mode / topics / ticket categories - once, when the chat is first opened
  useEffect(() => {
    if (!open || status) return;
    api
      .get("/contact/chat/status")
      .then(({ data }) => setStatus(data))
      .catch(() => {});
  }, [open, status]);

  useEffect(() => {
    try {
      sessionStorage.setItem(TICKETS_STORE, JSON.stringify(tickets.slice(-20)));
    } catch {
      /* storage blocked */
    }
  }, [tickets]);

  // Greeting: on the FIRST visit the robot says "Hi" (and waves), then asks the visitor to tap it for help.
  // Later visits: only the "tap me for help" bubble, once per browser session.
  // Browsers allow speech only after the visitor has interacted with the page, so the spoken "Hi" waits for
  // the first click / tap / key press anywhere on the page (a click on Ava herself plays her full greeting).
  useEffect(() => {
    let first = false;
    let seenThisSession = false;
    try {
      first = localStorage.getItem("ava_greeted_v1") !== "1";
      seenThisSession = sessionStorage.getItem(STORE + "_nudge") === "1";
    } catch {
      /* storage blocked: no first-visit greeting */
    }
    const timers = [];
    let removeListeners = () => {};
    if (first) {
      timers.push(
        setTimeout(() => {
          // saved only when the greeting is really shown (React StrictMode runs this effect twice in dev)
          try {
            localStorage.setItem("ava_greeted_v1", "1");
          } catch {
            /* ignore */
          }
          setNudge("hi");
          const hi = "Hi! Welcome to AI Interview. Tap on me if you need any help.";
          if (hasUserActivation()) {
            speakLine(hi);
            return;
          }
          const onFirstInteraction = (e) => {
            removeListeners();
            if (e.target?.closest?.(".cb-root")) return; // opening the chat plays the full greeting instead
            speakLine(hi);
          };
          window.addEventListener("pointerdown", onFirstInteraction, true);
          window.addEventListener("keydown", onFirstInteraction, true);
          removeListeners = () => {
            window.removeEventListener("pointerdown", onFirstInteraction, true);
            window.removeEventListener("keydown", onFirstInteraction, true);
          };
        }, 900),
      );
      timers.push(setTimeout(() => setNudge("help"), 5000));
    } else if (!seenThisSession) {
      timers.push(setTimeout(() => setNudge("help"), 2500));
    }
    return () => {
      timers.forEach(clearTimeout);
      removeListeners();
    };
  }, []);

  const closeNudge = () => {
    setNudge(null);
    try {
      sessionStorage.setItem(STORE + "_nudge", "1");
    } catch {
      /* ignore */
    }
  };

  // 🔊 / 🔇 - voice is ON by default; the visitor can mute it. If the browser blocked speech,
  // the same button (pulsing) plays the greeting - the tap itself allows the browser to speak.
  const toggleVoice = () => {
    if (voiceOn && voiceBlocked) {
      setVoiceBlocked(false);
      speakLine(greetingLine()).then((r) => setVoiceBlocked(r === "blocked"));
      return;
    }
    const next = !voiceOn;
    setVoiceOn(next);
    setVoiceOnState(next);
    setVoiceBlocked(false);
    if (next) speakLine("Voice is on. How may I assist you today?");
  };

  const send = async (raw) => {
    const q = String(raw ?? text).trim();
    if (!q || busy) return;
    if (/^(talk to (our|the) team|human|agent)$/i.test(q)) {
      setHandoff("form");
      setText("");
      return;
    }
    const userMsg = { id: newId(), role: "user", content: q.slice(0, 1000), time: nowTime() };
    const next = [...msgs, userMsg];
    setMsgs(next);
    setText("");
    setChips([]);
    setBusy(true);
    try {
      const { data } = await api.post("/contact/chat", {
        messages: next.filter((m) => !m.welcome).map(({ role, content }) => ({ role, content })).slice(-12),
      });
      const bot = {
        id: newId(),
        role: "assistant",
        content: data.reply,
        source: data.source,
        sources: (data.sources || []).map((s) => s.section).slice(0, 3),
        category: data.category,
        question: data.hidden ? HIDDEN : q,
        time: nowTime(),
      };
      // safety check: a message with a password is hidden (and was never sent to the AI)
      setMsgs((m) => [...m.map((x) => (data.hidden && x.id === userMsg.id ? { ...x, content: HIDDEN } : x)), bot]);
      setChips(data.suggestions || []);
      if (data.handoff) setChips((c) => ["Talk to our team", ...c.filter((x) => x !== "Talk to our team")].slice(0, 4));
    } catch (err) {
      const d = err?.response?.data?.detail;
      setMsgs((m) => [
        ...m,
        { id: newId(), role: "assistant", time: nowTime(), content: typeof d === "string" ? d : "I apologise - I am unable to reach our server at the moment. Please try again shortly, or select **Talk to our team**." },
      ]);
      setChips(["Talk to our team"]);
    } finally {
      setBusy(false);
    }
  };

  const sendLead = async (e) => {
    e.preventDefault();
    if (lead.full_name.trim().length < 2) return setLeadErr("Please enter your name.");
    if (!/^\S+@\S+\.\S+$/.test(lead.email.trim())) return setLeadErr("Please enter a valid email.");
    setLeadErr("");
    const transcript = msgs
      .filter((m) => !m.welcome)
      .slice(-10)
      .map((m) => `${m.role === "user" ? "Visitor" : "Ava"}: ${m.content}`)
      .join("\n");
    try {
      await api.post("/contact", {
        full_name: lead.full_name.trim(),
        email: lead.email.trim(),
        topic: /price|plan|enterprise/i.test(transcript) ? "pricing" : /demo/i.test(transcript) ? "demo" : "product",
        message: `[From the website chat]\n${transcript || "The visitor asked to talk to the team."}`.slice(0, 3900),
        website: "",
      });
      setHandoff("sent");
      setMsgs((m) => [
        ...m,
        { role: "assistant", content: `Thank you, **${lead.full_name.split(" ")[0]}**. Your details have been shared with our team, and we will respond to ${lead.email.trim()} within one business day. Is there anything else I may help you with?` },
      ]);
      setChips(["View plans and pricing", "Request a demo"]);
    } catch (err) {
      const d = err?.response?.data?.detail;
      setLeadErr(typeof d === "string" ? d : "Couldn't send right now - please try again.");
    }
  };

  const reset = () => {
    setMsgs([makeWelcome()]);
    setChips(STARTERS);
    setHandoff(null);
    setView("chat");
  };

  const addBot = (content, extra = {}) => setMsgs((m) => [...m, { id: newId(), role: "assistant", content, time: nowTime(), ...extra }]);

  // 👍 / 👎 - saved for the team (POST /contact/chat/feedback)
  const rate = (msg, helpful) => {
    if (msg.feedback !== undefined) return;
    setMsgs((list) => list.map((x) => (x.id === msg.id ? { ...x, feedback: helpful } : x)));
    api
      .post("/contact/chat/feedback", {
        helpful,
        question: msg.question || "",
        answer: msg.content.slice(0, 6000),
        source: msg.source || "",
        sections: msg.sources || [],
      })
      .catch(() => {});
  };

  // 📚 browse the knowledge base without typing (no AI used)
  const openGuides = () => {
    setView("guides");
    if (!guides)
      api
        .get("/contact/chat/guides")
        .then(({ data }) => setGuides(data))
        .catch(() => setGuides([]));
  };
  const showGuide = async (g) => {
    setView("chat");
    setMsgs((m) => [...m, { id: newId(), role: "user", content: `📚 Show guide: ${g.heading}`, time: nowTime() }]);
    try {
      const { data } = await api.get(`/contact/chat/guides/${encodeURIComponent(g.id)}`);
      addBot(data.reply, { source: "guide", sources: [data.heading], category: data.category, question: g.heading });
      setChips(["Browse more guides", "Raise a support ticket"]);
    } catch {
      addBot("I apologise - I could not load that guide. Please try again shortly.");
    }
  };

  // 🎫 support ticket - pre-filled from the chat
  const openTicket = () => {
    const lastQ = [...msgs].reverse().find((m) => m.role === "user" && m.content !== HIDDEN && !m.content.startsWith("📚"));
    const lastBot = [...msgs].reverse().find((m) => m.role === "assistant" && m.category);
    setTicket((t) => ({ ...t, description: t.description || lastQ?.content || "", category: lastBot?.category || t.category }));
    setTicketErrs([]);
    setView("ticket");
  };
  // editing a field clears the old error messages
  const editTicket = (patch) => {
    setTicketErrs([]);
    setTicket((t) => ({ ...t, ...patch }));
  };
  const submitTicket = async (e) => {
    e.preventDefault();
    const errs = [];
    if (ticket.name.trim().length < 2) errs.push("Please enter your name.");
    if (!/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(ticket.email.trim())) errs.push("Please enter a valid email address.");
    if (ticket.description.trim().length < 10) errs.push("Please describe the problem in at least 10 characters.");
    if (errs.length) return setTicketErrs(errs);
    setTicketBusy(true);
    try {
      const { data } = await api.post("/contact/chat/tickets", {
        ...ticket,
        conversation: buildTranscript(msgs.slice(-12), false),
        website: "",
      });
      setTickets((t) => [...t, { id: data.ticket_id, category: data.category, priority: data.priority, status: data.status, time: new Date().toLocaleString() }]);
      addBot(
        `Your support ticket **${data.ticket_id}** has been created (priority: ${data.priority}, ${data.category}).\n` +
          `Our team will contact you at **${data.email}**. Please keep the ticket ID for reference.`,
        { source: "ticket" },
      );
      setTicket((t) => ({ ...t, description: "" }));
      setChips(["How does AI Interview work?", "View plans and pricing"]);
      setView("chat");
    } catch (err) {
      const d = err?.response?.data?.detail;
      setTicketErrs(Array.isArray(d) ? d.map((x) => (typeof x === "string" ? x : x?.msg || "Invalid value.")) : [typeof d === "string" ? d : "Couldn't send the ticket right now - please try again."]);
    } finally {
      setTicketBusy(false);
    }
  };

  // ⬇️ download the chat as a .txt file
  const downloadChat = () => {
    const blob = new Blob([buildTranscript(msgs)], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    a.href = url;
    a.download = `ai_interview_chat_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const guideGroups = (() => {
    const s = guideQuery.trim().toLowerCase();
    const groups = new Map();
    (guides || [])
      .filter((g) => !s || `${g.title} ${g.heading}`.toLowerCase().includes(s))
      .forEach((g) => groups.set(g.title, [...(groups.get(g.title) || []), g]));
    return [...groups.entries()];
  })();
  const hasChat = msgs.some((m) => !m.welcome);

  const goLink = (path) => {
    setOpen(false);
    navigate(path);
  };

  return (
    <div className="cb-root">
      {open && (
        <section className="cb-panel" role="dialog" aria-label="Chat with Ava, the AI assistant">
          <header className="cb-head">
            <span className="cb-ava">
              <img src={robotHead} alt="" className="h-9 w-9 object-contain" />
              <i className="cb-online" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="cb-title">
                Ava <span className="cb-ai">AI</span>
              </p>
              <p className="cb-sub">
                Virtual assistant · {status ? (status.ai ? "AI on" : "Offline mode") : "Online"}
              </p>
            </div>
            {voiceSupported() && (
              <button
                data-plain
                type="button"
                className={`cb-icon-btn ${voiceBlocked ? "cb-voice-blocked" : ""}`}
                onClick={toggleVoice}
                title={voiceBlocked ? "Tap to hear Ava's voice" : voiceOn ? "Mute Ava's voice" : "Turn Ava's voice on"}
                aria-label={voiceBlocked ? "Tap to hear Ava's voice" : voiceOn ? "Mute Ava's voice" : "Turn Ava's voice on"}
                aria-pressed={voiceOn}
              >
                {voiceOn ? "🔊" : "🔇"}
              </button>
            )}
            <button
              data-plain
              type="button"
              className={`cb-icon-btn ${view !== "chat" ? "cb-icon-on" : ""}`}
              onClick={() => setView((v) => (v === "menu" ? "chat" : "menu"))}
              title="Menu: help guides, support ticket, download chat"
              aria-label="Open the chat menu"
              aria-expanded={view === "menu"}
            >
              ☰
            </button>
            <button data-plain type="button" className="cb-icon-btn" onClick={reset} title="New chat" aria-label="Start a new chat">
              ↺
            </button>
            <button data-plain type="button" className="cb-icon-btn" onClick={() => setOpen(false)} aria-label="Close chat">
              <IconX className="h-4 w-4" />
            </button>
          </header>

          {view === "menu" && (
            <div className="cb-body cb-panel-view">
              <p className="cb-view-title">I can help with</p>
              <ul className="cb-topics">
                {(status?.topics || ["About AI Interview", "Creating interviews", "Candidate experience", "Scoring & reports", "Live Interview Guard", "Plans & pricing"]).map((t) => (
                  <li key={t}>{t}</li>
                ))}
                <li>Technical questions: Python, JavaScript, React, SQL, AI / ML, interview preparation</li>
              </ul>
              <div className="cb-menu">
                <button data-plain type="button" onClick={openGuides}>📚 Browse help guides</button>
                <button data-plain type="button" className="cb-menu-hot" onClick={openTicket}>🎫 Raise a support ticket</button>
                <button data-plain type="button" onClick={downloadChat} disabled={!hasChat}>⬇️ Download chat</button>
                <button data-plain type="button" onClick={reset}>🗑️ Clear chat</button>
              </div>
              {tickets.length > 0 && (
                <div className="cb-tickets">
                  <p className="cb-view-title">My tickets ({tickets.length})</p>
                  {tickets.map((t) => (
                    <p key={t.id}>
                      <b>{t.id}</b>
                      <br />
                      {t.category} · {t.priority} · {t.status}
                    </p>
                  ))}
                </div>
              )}
              <p className={`cb-mode ${status?.ai ? "cb-mode-on" : ""}`}>
                {status ? (status.ai ? `AI mode: on (${status.model})` : "AI mode: off - answers come from the knowledge base.") : "Checking AI mode…"}
              </p>
              <p className="cb-warn">Never share passwords or OTP codes in this chat.</p>
              <button data-plain type="button" className="cb-back" onClick={() => setView("chat")}>
                ← Back to chat
              </button>
            </div>
          )}

          {view === "guides" && (
            <div className="cb-body cb-panel-view">
              <p className="cb-view-title">📚 Help guides</p>
              <input className="cb-search" placeholder="Search guides…" value={guideQuery} onChange={(e) => setGuideQuery(e.target.value)} aria-label="Search help guides" />
              {guides === null && <p className="cb-muted">Loading guides…</p>}
              {guides !== null && guideGroups.length === 0 && <p className="cb-muted">No guide matches your search.</p>}
              {guideGroups.map(([title, list]) => (
                <div key={title} className="cb-guide-group">
                  <p className="cb-guide-title">{title}</p>
                  {list.map((g) => (
                    <button data-plain type="button" key={g.id} className="cb-guide" onClick={() => showGuide(g)}>
                      {g.heading}
                    </button>
                  ))}
                </div>
              ))}
              <button data-plain type="button" className="cb-back" onClick={() => setView("menu")}>
                ← Back
              </button>
            </div>
          )}

          {view === "ticket" && (
            <form className="cb-body cb-panel-view cb-ticket" onSubmit={submitTicket} noValidate>
              <p className="cb-view-title">🎫 Raise a support ticket</p>
              <p className="cb-muted">Could not solve it in the chat? Send the problem to our team. Your recent chat is attached, so you need not repeat yourself.</p>
              <label>
                Your name
                <input value={ticket.name} onChange={(e) => editTicket({ name: e.target.value })} maxLength={120} autoComplete="name" />
              </label>
              <label>
                Email address
                <input type="email" value={ticket.email} onChange={(e) => editTicket({ email: e.target.value })} maxLength={255} autoComplete="email" />
              </label>
              <label>
                Category
                <select value={ticket.category} onChange={(e) => editTicket({ category: e.target.value })}>
                  {(status?.categories || [{ id: "other", label: "Other" }]).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="cb-prio" role="radiogroup" aria-label="Priority">
                {PRIORITIES.map((p) => (
                  <button data-plain type="button" key={p} role="radio" aria-checked={ticket.priority === p} className={ticket.priority === p ? "cb-prio-on" : ""} onClick={() => editTicket({ priority: p })}>
                    {p}
                  </button>
                ))}
              </div>
              <label>
                Describe the problem
                <textarea rows={4} value={ticket.description} onChange={(e) => editTicket({ description: e.target.value })} maxLength={2000} />
              </label>
              {ticketErrs.map((er) => (
                <p key={er} className="cb-lead-err">
                  {er}
                </p>
              ))}
              <div className="flex gap-2">
                <button data-plain type="button" className="cb-lead-cancel" onClick={() => setView("chat")}>
                  Cancel
                </button>
                <button data-plain type="submit" className="cb-lead-send" disabled={ticketBusy}>
                  <IconCheck className="h-4 w-4" /> {ticketBusy ? "Sending…" : "Submit ticket"}
                </button>
              </div>
            </form>
          )}

          <div className="cb-body" ref={bodyRef} aria-live="polite" hidden={view !== "chat"}>
            {msgs.map((m, i) => (
              <div key={m.id || i} className={`cb-msg ${m.role === "user" ? "cb-me" : "cb-bot"}`}>
                {m.role === "assistant" && (
                  <span className="cb-mini">
                    <img src={robotHead} alt="" className="h-6 w-6 object-contain" />
                  </span>
                )}
                <div className="cb-bubble">
                  <Rich text={m.content} onLink={goLink} />
                  {m.role === "assistant" && m.sources?.length > 0 && (
                    <p className="cb-sources" title="Knowledge base sections used for this answer">
                      Based on: {m.sources.join(" · ")}
                    </p>
                  )}
                  {!m.welcome && (SOURCE_LABELS[m.source] || m.time) && (
                    <div className="cb-meta">
                      <span>{[m.role === "assistant" ? SOURCE_LABELS[m.source] : null, m.time].filter(Boolean).join(" · ")}</span>
                      {m.role === "assistant" && RATEABLE.has(m.source) && (
                        <span className="cb-rate">
                          <button data-plain type="button" aria-label="Helpful" title="Helpful" className={m.feedback === true ? "cb-rated" : ""} disabled={m.feedback !== undefined} onClick={() => rate(m, true)}>
                            👍
                          </button>
                          <button data-plain type="button" aria-label="Not helpful" title="Not helpful" className={m.feedback === false ? "cb-rated" : ""} disabled={m.feedback !== undefined} onClick={() => rate(m, false)}>
                            👎
                          </button>
                        </span>
                      )}
                    </div>
                  )}
                  {m.feedback === true && <p className="cb-fb">Glad it helped! ✅</p>}
                  {m.feedback === false && (
                    <p className="cb-fb">
                      Sorry that didn't help. Try asking with more detail, or{" "}
                      <button data-plain type="button" className="cb-link" onClick={openTicket}>
                        raise a support ticket
                      </button>
                      .
                    </p>
                  )}
                </div>
              </div>
            ))}
            {busy && (
              <div className="cb-msg cb-bot">
                <span className="cb-mini">
                  <img src={robotHead} alt="" className="h-6 w-6 object-contain" />
                </span>
                <div className="cb-bubble cb-typing" aria-label="Ava is typing">
                  <i />
                  <i />
                  <i />
                </div>
              </div>
            )}

            {handoff === "form" && (
              <form className="cb-lead" onSubmit={sendLead}>
                <p className="cb-lead-title">Talk to our team</p>
                <p className="cb-lead-sub">Kindly share your details. A member of our team will respond within one business day, and this conversation will be included.</p>
                <input placeholder="Your name" value={lead.full_name} onChange={(e) => setLead((l) => ({ ...l, full_name: e.target.value }))} maxLength={120} autoComplete="name" />
                <input placeholder="Business email" type="email" value={lead.email} onChange={(e) => setLead((l) => ({ ...l, email: e.target.value }))} maxLength={255} autoComplete="email" />
                {leadErr && <p className="cb-lead-err">{leadErr}</p>}
                <div className="flex gap-2">
                  <button data-plain type="button" className="cb-lead-cancel" onClick={() => setHandoff(null)}>
                    Cancel
                  </button>
                  <button data-plain type="submit" className="cb-lead-send">
                    <IconCheck className="h-4 w-4" /> Send
                  </button>
                </div>
              </form>
            )}
          </div>

          {view === "chat" && chips.length > 0 && !busy && handoff !== "form" && (
            <div className="cb-chips">
              {chips.map((c) => (
                <button
                  data-plain
                  type="button"
                  key={c}
                  className={`cb-chip ${c === "Talk to our team" ? "cb-chip-hot" : ""}`}
                  onClick={() =>
                    c === "Talk to our team" ? setHandoff("form") : c === "Compare plans" ? goLink("/pricing") : c === "Browse more guides" ? openGuides() : c === "Raise a support ticket" ? openTicket() : send(c)
                  }
                >
                  {c}
                </button>
              ))}
            </div>
          )}

          <form
            className="cb-input"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <input ref={inputRef} value={text} onChange={(e) => setText(e.target.value)} onFocus={() => setView("chat")} placeholder="Type your question here…" maxLength={1000} aria-label="Message" disabled={busy} />
            <button data-plain type="submit" className="cb-send" disabled={busy || !text.trim()} aria-label="Send">
              <IconArrowRight className="h-4 w-4" />
            </button>
          </form>
          <p className="cb-foot">
            Responses are AI-generated and may contain errors.{" "}
            <button data-plain type="button" className="cb-link" onClick={() => setHandoff("form")}>
              Talk to our team
            </button>
            {" · "}
            <button data-plain type="button" className="cb-link" onClick={openTicket}>
              Raise a ticket
            </button>
          </p>
        </section>
      )}

      {!open && nudge && (
        <button
          data-plain
          type="button"
          key={nudge}
          className={`cb-nudge cb-nudge-${nudge}`}
          onClick={() => {
            closeNudge();
            setOpen(true);
          }}
        >
          {nudge === "hi" ? (
            <span>
              <span className="cb-wave-emoji">👋</span> <b>Hi!</b> Welcome to <b>AI Interview</b>.
            </span>
          ) : (
            <span>
              Need any help? <b>Tap on me</b> <span className="cb-point">👇</span>
            </span>
          )}
          <span
            role="button"
            tabIndex={0}
            className="cb-nudge-x"
            aria-label="Dismiss"
            onClick={(e) => {
              e.stopPropagation();
              closeNudge();
            }}
            onKeyDown={(e) => e.key === "Enter" && (e.stopPropagation(), closeNudge())}
          >
            ×
          </span>
        </button>
      )}

      <button
        data-plain
        type="button"
        className={`cb-robot ${open ? "cb-robot-open" : ""} ${!open && nudge ? `cb-robot-${nudge}` : ""}`}
        onClick={() => {
          closeNudge();
          setOpen((o) => !o);
        }}
        aria-label={open ? "Close chat" : "Chat with Ava, our AI assistant"}
        aria-expanded={open}
        title={open ? "Close chat" : "Chat with Ava"}
      >
        <span className="cb-robot-halo" aria-hidden="true" />
        <span className="cb-robot-fig">
          <img src={robotBody} alt="" className="cb-robot-img" draggable="false" />
          {/* the right arm is a separate layer: it lifts up and waves "hi" */}
          <img src={robotArm} alt="" className="cb-robot-arm" draggable="false" />
          {/* eyelids over the two eyes -> the robot blinks */}
          <i className="cb-lid cb-lid-l" aria-hidden="true" />
          <i className="cb-lid cb-lid-r" aria-hidden="true" />
        </span>
        {!open && nudge === "help" && <span className="cb-tap" aria-hidden="true" />}
        {open && (
          <span className="cb-robot-x" aria-hidden="true">
            <IconX className="h-3.5 w-3.5" />
          </span>
        )}
      </button>
    </div>
  );
}
