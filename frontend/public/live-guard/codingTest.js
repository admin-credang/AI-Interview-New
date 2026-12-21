/*
 * v120: CODING TEST (CodePad) from Live Interview Guard.
 *
 * While the live interview runs, the interviewer sends a coding test to the
 * candidate (e-mail + link to paste in the meeting chat). The candidate gets the
 * same coding round as the AI interview (entire-screen share, camera, full
 * screen, copy / paste blocked, leaving the test counted with a screen photo,
 * auto-submit). This box shows the candidate's code LIVE and the result.
 *
 * v121: shown in BOTH cases:
 *   - opened for a scheduled interview (?pi=<interview id>)
 *   - the console on the dashboard page (Live Interview Guard menu): the
 *     candidate name / e-mail typed in the console are used.
 */
(function () {
  const urlPi = (new URLSearchParams(location.search).get("pi") || "").trim();
  const linked = /^[0-9a-f-]{36}$/i.test(urlPi);
  let pi = linked ? urlPi : "";           // Live Guard record used for the coding test
  const KEY = "lg.coding.record";
  const val = (id) => ((document.getElementById(id) || {}).value || "").trim();
  if (!linked) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
      if (saved && saved.id) pi = saved.id;
    } catch (e) { /* private mode */ }
  }
  const loggedIn = () => !!(window.__lgApi || window.__lgAuth);

  const E = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const VERDICT = { accepted: "Passed", wrong_answer: "Wrong answer", runtime_error: "Runtime error", time_limit_exceeded: "Too slow",
    compilation_error: "Did not compile", not_submitted: "Not submitted", not_judged: "Saved, not judged", saved: "Saved" };
  const STATE = { invited: ["Invitation sent - not opened yet", ""], opened: ["Candidate opened the link", ""],
    in_lobby: ["Candidate is in the lobby (screen share / camera)", "warn"], coding: ["Candidate is CODING now", "bad"],
    finished: ["Coding test submitted", "good"], ended: ["Ended", ""] };
  let last = null;
  let timer = null;

  function call(method, url, body) {
    if (window.__lgApi) {
      const p = method === "GET" ? window.__lgApi.get(url) : window.__lgApi.post(url, body);
      return p.catch((e) => { throw new Error(e?.response?.data?.detail || e?.message || "request failed"); });
    }
    const a = window.__lgAuth;
    if (!a) return Promise.reject(new Error("Open Live Interview Guard from the dashboard"));
    return fetch(a.api + url, {
      method,
      headers: { Authorization: "Bearer " + a.token, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }).then(async (r) => {
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof d.detail === "string" ? d.detail : "HTTP " + r.status);
      return d;
    });
  }

  // what was said in the meeting so far (AI uses it to choose the problems)
  function transcript() {
    try {
      // eslint-disable-next-line no-undef
      const items = typeof parser !== "undefined" && parser?.qa ? parser.qa : [];
      return items.map((i) => `Interviewer: ${i.question || ""}\nCandidate: ${i.answer || ""}`).join("\n").slice(-12000);
    } catch (e) {
      return "";
    }
  }

  function build() {
    if (document.getElementById("codingBox")) return true;
    // after the dashboard box (scheduled interview), else after "Live question analysis"
    let anchor = document.getElementById("linkBox");
    if (!anchor && !linked) anchor = document.getElementById("qaLive")?.closest("section");
    if (!anchor) return false;
    const box = document.createElement("section");
    box.className = "box";
    box.id = "codingBox";
    box.style.borderLeft = "5px solid #4f46e5";
    box.innerHTML = `
      <h2>Coding test (CodePad)</h2>
      <p class="muted" style="margin:0 0 8px;font-size:13px">Send the candidate a coding test now. They open it from the e-mail (or the link you paste in the meeting chat),
      share their entire screen and solve the problems in our code editor. You see their code here live; the result goes into the report.</p>
      <div id="ctWho" class="muted" style="font-size:13px;margin:0 0 8px"></div>
      <div id="ctForm" style="display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));align-items:end">
        <label style="font-size:13px">How problems are chosen
          <select id="ctMode" style="width:100%">
            <option value="ai_pick">AI picks from my problems (uses this conversation)</option>
            <option value="ai_generate">AI creates problems from this conversation</option>
            <option value="fixed">Same problems as my interview</option>
          </select></label>
        <label style="font-size:13px">Take problems from
          <select id="ctSource" style="width:100%"><option value="">loading…</option></select></label>
        <label style="font-size:13px">Problems <input id="ctCount" type="number" min="1" max="10" value="1" style="width:100%"></label>
        <label style="font-size:13px">Minutes <input id="ctMin" type="number" min="5" max="180" value="30" style="width:100%"></label>
        <label style="font-size:13px">Languages
          <select id="ctLang" style="width:100%">
            <option value="popular">Python, Java, C++, JavaScript</option>
            <option value="python">Python only</option>
            <option value="all">All languages (48)</option>
          </select></label>
        <label style="font-size:13px;display:flex;gap:6px;align-items:center"><input id="ctMail" type="checkbox" checked style="width:auto"> Send the e-mail</label>
      </div>
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <button id="ctSend" class="primary">Send coding test</button>
        <span id="ctMsg" class="muted" style="font-size:13px"></span>
      </div>
      <div id="ctLink" style="display:none;margin-top:8px;font-size:13px"></div>
      <div id="ctLive" style="display:none;margin-top:12px"></div>`;
    anchor.parentNode.insertBefore(box, anchor.nextSibling);
    document.getElementById("ctSend").onclick = send;
    who();
    ["cname", "cmail", "crole"].forEach((id) => document.getElementById(id)?.addEventListener("input", who));
    if (!loggedIn()) {
      msg("Open Live Interview Guard from the dashboard (menu: Live Interview Guard) and log in - the coding test needs your account.", true);
      document.getElementById("ctSend").disabled = true;
      return true;
    }
    loadSources();
    if (pi) refresh(true);
    return true;
  }

  function who() {
    const el = document.getElementById("ctWho");
    if (!el || linked) return;
    const mail = val("cmail");
    el.innerHTML = mail
      ? `Candidate: <b>${E(val("cname") || mail)}</b> &lt;${E(mail)}&gt; - the test is sent to this e-mail.`
      : `<span style="color:#b45309">Type the candidate's <b>name and e-mail</b> in the boxes at the top (Candidate name / Candidate email) first.</span>`;
  }

  // dashboard console without ?pi: the Live Guard record for the e-mail in the console
  async function ensureRecord() {
    if (linked) return pi;
    const mail = val("cmail").toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) throw new Error("type the candidate's e-mail in the Candidate email box at the top");
    try {
      const saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
      if (saved && saved.id && saved.email === mail) return (pi = saved.id);
    } catch (e) { /* ignore */ }
    const d = await call("POST", "/live-guard/coding/quick", { candidate_name: val("cname"), candidate_email: mail, role: val("crole") });
    pi = d.id;
    try { sessionStorage.setItem(KEY, JSON.stringify({ id: d.id, email: mail })); } catch (e) { /* ignore */ }
    return pi;
  }

  async function loadSources() {
    const sel = document.getElementById("ctSource");
    try {
      const d = await call("GET", "/live-guard/coding/sources");
      sel.innerHTML = (d.sources || []).map((s) => `<option value="${E(s.id)}">${E(s.title)} (${s.problems} problem${s.problems > 1 ? "s" : ""})</option>`).join("")
        + '<option value="">(none - AI creates the problems)</option>';
      if (!(d.sources || []).length) document.getElementById("ctMode").value = "ai_generate";
      if (!d.runner_ready) msg("⚠ The code runner is not set up (ONLINECOMPILER_API_KEY in backend .env).", true);
    } catch (e) {
      sel.innerHTML = '<option value="">(could not load)</option>';
    }
  }

  function msg(t, bad) {
    const el = document.getElementById("ctMsg");
    if (el) { el.textContent = t; el.style.color = bad ? "#b91c1c" : ""; }
  }

  async function languages(kind) {
    if (kind === "python") return ["python"];
    if (kind === "popular") return ["python", "java", "cpp", "javascript"];
    try { return ((await call("GET", "/live-guard/coding/sources")).languages || []).map((l) => l.key); } catch (e) { return ["python"]; }
  }

  async function send() {
    const btn = document.getElementById("ctSend");
    btn.disabled = true;
    msg("Sending…");
    try {
      await ensureRecord();
      const mode = document.getElementById("ctMode").value;
      const source = document.getElementById("ctSource").value || null;
      const d = await call("POST", `/live-guard/interviews/${pi}/coding-test`, {
        question_mode: mode,
        source_interview_id: source,
        questions_count: Number(document.getElementById("ctCount").value) || 1,
        duration_min: Number(document.getElementById("ctMin").value) || 30,
        languages: await languages(document.getElementById("ctLang").value),
        transcript: transcript(),
        send_email: document.getElementById("ctMail").checked,
      });
      msg(d.email_sent ? "✓ Sent - the candidate got the e-mail." : "✓ Ready - paste the link in the meeting chat.");
      showLink(d.link, d.link_warning);
      refresh(true);
    } catch (e) {
      msg("Could not send: " + (e.message || e), true);
    } finally {
      btn.disabled = false;
    }
  }

  function showLink(link, warning) {
    const el = document.getElementById("ctLink");
    if (!el || !link) return;
    el.style.display = "";
    el.innerHTML = `<b>Link for the candidate:</b> <code style="user-select:all">${E(link)}</code>
      <button id="ctCopy" style="margin-left:6px">Copy</button>${warning ? `<div style="color:#92400e">${E(warning)}</div>` : ""}`;
    document.getElementById("ctCopy").onclick = () => navigator.clipboard?.writeText(link).then(() => msg("Link copied - paste it in the meeting chat."));
  }

  function fmt(s) {
    if (s == null) return "";
    s = Math.max(0, Math.round(s));
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }

  function render(d) {
    const live = document.getElementById("ctLive");
    if (!live || !d?.exists) return;
    live.style.display = "";
    if (d.link) showLink(d.link);
    const [stateText, cls] = STATE[d.state] || [d.state, ""];
    const c = d.coding || {};
    const ig = c.integrity || {};
    const signs = [];
    if (ig.coding_copy_question) signs.push(`copied the problem ${ig.coding_copy_question}×`);
    if (ig.coding_paste_blocked) signs.push(`pasted code from outside ${ig.coding_paste_blocked}× (blocked)`);
    if (ig.coding_tab_left) signs.push(`left the test ${ig.coding_tab_left}× (${ig.tab_left_photos || 0} screen photo(s))`);
    if (ig.coding_fullscreen_exit) signs.push(`left full screen ${ig.coding_fullscreen_exit}×`);
    if (ig.coding_auto_submitted) signs.push("auto-submitted");
    const problems = (d.problems || []).map((p, i) => `
      <div style="border:1px solid #e5e7eb;border-radius:10px;padding:8px;margin-top:8px">
        <b>${i + 1}. ${E(p.title)}</b> <span class="muted">(${E(p.difficulty)}${p.language ? ", " + E(p.language) : ""})</span>
        <span class="pill ${p.status === "accepted" ? "good" : ""}" style="margin-left:6px">${E(VERDICT[p.status] || p.status)} · ${p.passed}/${p.total} tests · ${Math.round(p.score || 0)}</span>
        ${p.why ? `<div class="muted" style="font-size:12px">Why this problem: ${E(p.why)}</div>` : ""}
        <pre style="max-height:220px;overflow:auto;background:#0f172a;color:#e2e8f0;padding:8px;border-radius:8px;font-size:12px;margin:6px 0 0">${E(p.code || "(no code yet)")}</pre>
        ${p.saved_at ? `<div class="muted" style="font-size:11px">last saved ${E(new Date(p.saved_at).toLocaleTimeString())} · ${p.attempts} submit(s)</div>` : ""}
      </div>`).join("");
    live.innerHTML = `
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <span class="pill ${cls}">${E(stateText)}</span>
        ${d.remaining_s != null ? `<span class="pill">⏱ ${fmt(d.remaining_s)} left</span>` : ""}
        ${c.status === "completed" ? `<span class="pill good">Coding score ${Math.round(c.score || 0)}/100</span>` : ""}
        ${d.report_url ? `<a href="${E(d.report_url)}" target="_blank" rel="noopener">Open the full coding report ↗</a>` : ""}
      </div>
      ${signs.length ? `<div style="margin-top:8px;color:#b91c1c;font-size:13px"><b>⚠ Cheating signs:</b> ${E(signs.join("; "))}</div>` : ""}
      ${problems}`;
  }

  async function refresh(force) {
    if (!pi) return;
    try {
      const d = await call("GET", `/live-guard/interviews/${pi}/coding-test`);
      last = d;
      render(d);
      const busy = d.exists && d.state !== "finished" && d.state !== "ended";
      clearTimeout(timer);
      if (busy || force) timer = setTimeout(() => refresh(false), busy ? 4000 : 15000);
    } catch (e) {
      clearTimeout(timer);
      timer = setTimeout(() => refresh(false), 15000);
    }
  }

  // for the report (app.js asks for this before building the PDF)
  window.LGCoding = {
    async fetchSummary() {
      if (!pi) return null;
      try {
        const d = await call("GET", `/live-guard/interviews/${pi}/coding-test`);
        last = d;
        return d.exists ? d : null;
      } catch (e) {
        return last && last.exists ? last : null;
      }
    },
    get last() { return last; },
  };

  // the dashboard box (linkBox) is added by platform.js: wait for it
  // the dashboard page gives the console its logged-in API (window.__lgApi) right after loading: wait a moment for it
  let tries = 0;
  const wait = setInterval(() => {
    tries++;
    if ((linked || loggedIn() || tries > 16) && build()) clearInterval(wait);
    else if (tries > 60) clearInterval(wait);
  }, 500);
})();
