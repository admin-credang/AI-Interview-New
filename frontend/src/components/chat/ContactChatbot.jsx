import { Fragment, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import api from "../../api";
import robotBody from "../../assets/ava-robot-body.webp";
import robotArm from "../../assets/ava-robot-arm.webp";
import robotHead from "../../assets/ava-robot-head.webp";
import { IconArrowRight, IconCheck, IconX } from "../dashboard/icons";
import "./chatbot.css";

// ============================================================
// "Ava" - AI chat assistant for the public pages (Contact, Pricing, Home)
// Backend: POST /contact/chat  (OpenAI, or built-in answers without a key)
// "Talk to our team" -> small form -> POST /contact (saved like the contact form)
// ============================================================

const STORE = "ai_contact_chat_v3";
// warm, formal welcome with a greeting for the visitor's time of day
const greeting = () => {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
};
const makeWelcome = () => ({
  role: "assistant",
  welcome: true,
  content:
    `${greeting()}, and welcome to **AI Interview**.\n` +
    "I am **Ava**, your virtual assistant. It is a pleasure to have you here.\n" +
    "I would be glad to help you with our plans, product demos, Live Interview Guard, support, or any other question you may have. How may I assist you today?",
});
const STARTERS = ["View plans and pricing", "Request a demo", "About Live Interview Guard", "Contact details"];

const load = () => {
  try {
    const v = JSON.parse(sessionStorage.getItem(STORE) || "null");
    return Array.isArray(v) && v.length ? v : [makeWelcome()];
  } catch {
    return [makeWelcome()];
  }
};

// tiny safe formatter: **bold**, "- " bullets, line breaks, /pricing /contact /register /login links
function Rich({ text, onLink }) {
  const inline = (line, k) =>
    line.split(/(\*\*[^*]+\*\*|\/(?:pricing|contact|register|login)\b)/g).map((part, i) => {
      if (/^\*\*[^*]+\*\*$/.test(part)) return <b key={`${k}-${i}`}>{part.slice(2, -2)}</b>;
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
  const flush = () => {
    if (list.length) out.push(<ul key={`ul-${out.length}`}>{list}</ul>);
    list = [];
  };
  lines.forEach((ln, i) => {
    const m = ln.match(/^\s*[-•*]\s+(.*)/);
    if (m) list.push(<li key={i}>{inline(m[1], i)}</li>);
    else {
      flush();
      if (ln.trim()) out.push(<p key={i}>{inline(ln, i)}</p>);
    }
  });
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

  useEffect(() => {
    if (!open) return;
    setTimeout(() => inputRef.current?.focus(), 250);
    if (!spokenRef.current) {
      spokenRef.current = true;
      speak(`${greeting()}, and welcome to AI Interview. I am Ava. How may I assist you today?`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Greeting: on the FIRST visit the robot says "Hi" (and waves), then asks the visitor to tap it for help.
  // Later visits: only the "tap me for help" bubble, once per browser session.
  useEffect(() => {
    let first = true;
    let seenThisSession = false;
    try {
      first = localStorage.getItem("ava_greeted_v1") !== "1";
      seenThisSession = sessionStorage.getItem(STORE + "_nudge") === "1";
    } catch {
      first = false;
    }
    const timers = [];
    if (first) {
      timers.push(setTimeout(() => {
        setNudge("hi");
        speak("Hi! Welcome to AI Interview.");
      }, 900));
      timers.push(setTimeout(() => setNudge("help"), 5000));
      try {
        localStorage.setItem("ava_greeted_v1", "1");
      } catch {
        /* ignore */
      }
    } else if (!seenThisSession) {
      timers.push(setTimeout(() => setNudge("help"), 2500));
    }
    return () => timers.forEach(clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const closeNudge = () => {
    setNudge(null);
    try {
      sessionStorage.setItem(STORE + "_nudge", "1");
    } catch {
      /* ignore */
    }
  };

  // Ava's voice (browser speech). Browsers allow it only after the visitor has interacted with the site,
  // so the very first "Hi" may be silent - it is spoken again when the chat is opened the first time.
  const spokenRef = useRef(false);
  function speak(line) {
    try {
      const synth = window.speechSynthesis;
      if (!synth || localStorage.getItem("ava_voice_off") === "1") return;
      const u = new SpeechSynthesisUtterance(line);
      const voices = synth.getVoices();
      u.voice = voices.find((v) => /en-IN/i.test(v.lang) && /female|heera|neerja|veena/i.test(v.name)) || voices.find((v) => /en-(IN|GB|US)/i.test(v.lang)) || null;
      u.rate = 1;
      u.pitch = 1.15;
      u.onstart = () => {
        spokenRef.current = true;
      };
      synth.cancel();
      synth.speak(u);
    } catch {
      /* speech not available */
    }
  }

  const send = async (raw) => {
    const q = String(raw ?? text).trim();
    if (!q || busy) return;
    if (/^(talk to (our|the) team|human|agent)$/i.test(q)) {
      setHandoff("form");
      setText("");
      return;
    }
    const next = [...msgs, { role: "user", content: q.slice(0, 1000) }];
    setMsgs(next);
    setText("");
    setChips([]);
    setBusy(true);
    try {
      const { data } = await api.post("/contact/chat", {
        messages: next.filter((m) => !m.welcome).map(({ role, content }) => ({ role, content })).slice(-12),
      });
      setMsgs((m) => [...m, { role: "assistant", content: data.reply }]);
      setChips(data.suggestions || []);
      if (data.handoff) setChips((c) => ["Talk to our team", ...c.filter((x) => x !== "Talk to our team")].slice(0, 4));
    } catch (err) {
      const d = err?.response?.data?.detail;
      setMsgs((m) => [
        ...m,
        { role: "assistant", content: typeof d === "string" ? d : "I apologise - I am unable to reach our server at the moment. Please try again shortly, or select **Talk to our team**." },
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
  };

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
              <p className="cb-sub">Virtual assistant · Online</p>
            </div>
            <button data-plain type="button" className="cb-icon-btn" onClick={reset} title="New chat" aria-label="Start a new chat">
              ↺
            </button>
            <button data-plain type="button" className="cb-icon-btn" onClick={() => setOpen(false)} aria-label="Close chat">
              <IconX className="h-4 w-4" />
            </button>
          </header>

          <div className="cb-body" ref={bodyRef} aria-live="polite">
            {msgs.map((m, i) => (
              <div key={i} className={`cb-msg ${m.role === "user" ? "cb-me" : "cb-bot"}`}>
                {m.role === "assistant" && (
                  <span className="cb-mini">
                    <img src={robotHead} alt="" className="h-6 w-6 object-contain" />
                  </span>
                )}
                <div className="cb-bubble">
                  <Rich text={m.content} onLink={goLink} />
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

          {chips.length > 0 && !busy && handoff !== "form" && (
            <div className="cb-chips">
              {chips.map((c) => (
                <button
                  data-plain
                  type="button"
                  key={c}
                  className={`cb-chip ${c === "Talk to our team" ? "cb-chip-hot" : ""}`}
                  onClick={() => (c === "Talk to our team" ? setHandoff("form") : c === "Compare plans" ? goLink("/pricing") : send(c))}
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
            <input ref={inputRef} value={text} onChange={(e) => setText(e.target.value)} placeholder="Type your question here…" maxLength={1000} aria-label="Message" disabled={busy} />
            <button data-plain type="submit" className="cb-send" disabled={busy || !text.trim()} aria-label="Send">
              <IconArrowRight className="h-4 w-4" />
            </button>
          </form>
          <p className="cb-foot">
            Responses are AI-generated and may contain errors.{" "}
            <button data-plain type="button" className="cb-link" onClick={() => setHandoff("form")}>
              Talk to our team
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
