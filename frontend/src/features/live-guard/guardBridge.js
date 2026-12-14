/*
 * ============================================================
 * BRIDGE TO THE GUARD CONSOLE (frontend/public/live-guard/app.html)
 * ============================================================
 * The console runs in a same-site <iframe>, so the Live Guard page can
 * reach it without changing the console's own files:
 *
 * 1. MEETING PICTURE  - getDisplayMedia / getUserMedia inside the frame
 *    are wrapped once; the streams the console opens (shared meeting
 *    tab, camera) are kept so the hand monitor can watch the SAME
 *    picture. The console gets its streams exactly as before.
 *
 * 2. REPORT           - when the console builds its PDF with jsPDF, the
 *    "Hand, finger and arm monitoring + mobile phone use" pages are
 *    added at the end of that same PDF (download and saved copy).
 *    If jsPDF cannot be reached, the page falls back to the server
 *    (POST /live-guard/hand-report).
 * ============================================================
 */

import { HAND_EVENT_TEXT } from "./handGuard";

// ------------------------------------------------------------ streams
export function hookFrameMedia(frame) {
  let win;
  try {
    win = frame?.contentWindow;
  } catch {
    return false;
  }
  const md = win?.navigator?.mediaDevices;
  if (!md || win.__lgHandHooked) return Boolean(win?.__lgHandHooked);
  win.__lgHandStreams = { display: [], camera: [] };
  const wrap = (name, key) => {
    const orig = md[name]?.bind(md);
    if (!orig) return;
    md[name] = async (...args) => {
      const stream = await orig(...args);
      try {
        if (stream?.getVideoTracks?.().length) win.__lgHandStreams[key].push(stream);
      } catch {
        /* the console still gets its stream */
      }
      return stream;
    };
  };
  wrap("getDisplayMedia", "display");
  wrap("getUserMedia", "camera");
  win.__lgHandHooked = true;
  return true;
}

const live = (s) => s && s.getVideoTracks().some((t) => t.readyState === "live");

// the stream the console is watching: the shared meeting first
// The console opens TWO screen shares: Button 1 = the meeting picture
// (15 fps) and Button 1b = system audio (whole screen at 1 fps). The hand
// monitor needs the meeting picture: a shared tab first, then the highest
// frame rate - never the 1 fps audio share.
export function frameStream(frame) {
  try {
    const st = frame?.contentWindow?.__lgHandStreams;
    const score = (s) => {
      const set = s.getVideoTracks()[0]?.getSettings?.() || {};
      return (set.displaySurface === "browser" ? 1000 : 0) + (set.frameRate || 0);
    };
    const shares = (st?.display || []).filter(live).filter((s) => {
      const fr = s.getVideoTracks()[0]?.getSettings?.().frameRate;
      return !fr || fr >= 5;
    });
    if (shares.length) return shares.sort((a, b) => score(b) - score(a))[0];
    const cams = (st?.camera || []).filter(live);
    if (cams.length) return cams[cams.length - 1];
  } catch {
    /* not reachable */
  }
  return null;
}

// ------------------------------------------------------------ report
const PINK = [190, 24, 93];
const RED = [220, 38, 38];
const AMBER = [217, 119, 6];
const GREEN = [5, 150, 105];
const INK = [15, 23, 42];
const MUTED = [100, 116, 139];

// HIGH needs mobile phone use, or two DIFFERENT kinds of hand clues
// together - one kind repeating (e.g. arm movement alone) is MEDIUM
export function handLevel(summary) {
  const ev = summary?.events || {};
  // v79: ANY hand / arm movement alert = HIGH (the interviewer wants every movement reviewed)
  if (Object.values(ev).some((v) => Number(v) > 0)) return "HIGH";
  const kinds = Object.keys(ev).filter((k) => k !== "phone_use_suspected" && Number(ev[k]) > 0 && k !== "hand_near_face");
  const phone = Number(ev.phone_use_suspected) || 0;
  if (phone >= 2 || (phone >= 1 && kinds.length >= 1) || kinds.length >= 2) return "HIGH";
  if (phone || kinds.length || Number(ev.hand_near_face) >= 2) return "MEDIUM";
  return "LOW";
}

const mmss = (t) => `${String(Math.floor((t || 0) / 60)).padStart(2, "0")}:${String((t || 0) % 60).padStart(2, "0")}`;

// writes the section into a jsPDF document (any unit / page size)
export function writeHandPages(doc, summary, photos = []) {
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const u = W / 210; // 1 "mm" in the document's unit
  const M = 14 * u;
  let y = M;

  const font = (size, style = "normal", color = INK) => {
    doc.setFont("helvetica", style);
    doc.setFontSize(size);
    doc.setTextColor(...color);
  };
  const need = (h) => {
    if (y + h > H - M) {
      doc.addPage();
      y = M;
    }
  };
  const para = (text, size = 9.5, style = "normal", color = INK) => {
    font(size, style, color);
    const lines = doc.splitTextToSize(String(text), W - 2 * M);
    const lh = size * 0.42 * u;
    need(lines.length * lh + 1 * u);
    doc.text(lines, M, y + lh * 0.8);
    y += lines.length * lh + 1.5 * u;
  };

  doc.addPage();
  font(16, "bold", PINK);
  const handsOff = !!summary.hands_off; // v85: hand / arm detection switched off -> phone & YOLO object check only
  doc.text(handsOff ? "Mobile phone + object check (YOLO)" : "Hand, finger and arm monitoring + mobile phone use", M, y + 5 * u);
  y += 10 * u;

  // the console's own phone detection counts too (same report)
  const facts = consoleFacts(doc.__lgText || []);
  const ev = { ...(summary.events || {}) };
  const handPhone = (Number(ev.phone_use_suspected) || 0) + (Number(ev.yolo_phone) || 0);
  const consolePhone = facts.phoneUse || 0;
  const level = handLevel({ ...summary, events: { ...ev, phone_use_suspected: Math.max(handPhone, consolePhone) } });
  const colour = level === "HIGH" ? RED : level === "MEDIUM" ? AMBER : GREEN;
  doc.setFillColor(...colour);
  doc.rect(M, y, W - 2 * M, 10 * u, "F");
  font(11, "bold", [255, 255, 255]);
  doc.text(`${handsOff ? "PHONE / OBJECT" : "HAND / PHONE"} REVIEW LEVEL: ${level}`, M + 3 * u, y + 6.6 * u);
  doc.text(`Monitoring quality: ${summary.monitoring_quality || "-"}`, W - M - 3 * u, y + 6.6 * u, { align: "right" });
  y += 14 * u;

  // mobile phone flag first - the one the interviewer looks for
  const phoneLines = [];
  if (consolePhone) {
    phoneLines.push(
      `MOBILE PHONE USE SUSPECTED: the camera saw the candidate looking at a phone-like object ${consolePhone} time(s)` +
        (facts.phoneSeen ? ` (phone-like object seen ${facts.phoneSeen} time(s))` : "") +
        " - see the event timeline and snapshots.",
    );
  }
  if (Number(ev.yolo_phone)) {
    phoneLines.push(`YOLO object check: a mobile phone was seen at the candidate ${ev.yolo_phone} time(s) (photo with the box below).`);
  }
  if (Number(ev.phone_use_suspected)) {
    phoneLines.push(
      `Hand monitor: head bent down together with phone-like hands ${ev.phone_use_suspected} time(s) (typing fingers, hand held low and still, arm moving under the desk).`,
    );
  }
  if (consolePhone && !handPhone && (summary.no_hands_pct ?? 0) >= 80) {
    phoneLines.push(
      `The hands themselves were not in the picture (${summary.no_hands_pct}% of the time), so the hand monitor could not confirm it - ask the candidate to sit so the hands on the desk are visible.`,
    );
  }
  para(
    phoneLines.length
      ? phoneLines.join(" ")
      : "Mobile phone use: no sign (no phone seen by the camera, head-down + phone-like hands not seen together).",
    10.5,
    "bold",
    phoneLines.length ? RED : GREEN,
  );
  const lines = Object.entries(ev)
    .filter(([k, v]) => v && k !== "phone_use_suspected")
    .map(([k, v]) => `- ${HAND_EVENT_TEXT[k] || k}: ${v} time(s)`);
  para(lines.length ? lines.join("\n") : handsOff ? "- No phone / book / second screen / extra person seen." : "- No unusual hand / arm pattern.", 9.5);
  y += 2 * u;

  // visibility table
  const rows = handsOff ? [
    ["Zoomed on the candidate (small meeting tile)", `${summary.zoom_pct ?? 0}%`],
    ["Time analysed", `${summary.observed_s ?? 0} s`],
  ] : [
    ["Both hands visible", `${summary.both_hands_pct ?? 0}%`],
    ["One hand visible", `${summary.one_hand_pct ?? 0}%`],
    ["Hands partly visible (edge)", `${summary.partial_pct ?? 0}%`],
    ["No hands visible (desk / lap - NOT an alert)", `${summary.no_hands_pct ?? 0}%`],
    ["Arm only (hand hidden, arm followed)", `${summary.arm_only_pct ?? 0}%`],
    ["Hands moving", `${summary.moving_pct ?? 0}%`],
    ["Finger activity", `${summary.finger_active_pct ?? 0}%`],
    ["Shoulders followed while the hands were out of view", `${summary.shoulders_pct ?? 0}%`],
    ["Upper arms (shoulder -> elbow) followed", `${summary.upper_arm_pct ?? 0}%`],
    ["Head bent down", `${summary.head_down_pct ?? 0}%`],
    ["Zoomed on the candidate (small meeting tile)", `${summary.zoom_pct ?? 0}%`],
    ["Time analysed", `${summary.observed_s ?? 0} s`],
  ];
  const rh = 6.2 * u;
  need(rh * (rows.length + 1));
  doc.setFillColor(...PINK);
  doc.rect(M, y, W - 2 * M, rh, "F");
  font(9, "bold", [255, 255, 255]);
  doc.text("What", M + 2 * u, y + rh * 0.68);
  doc.text("Result", W - M - 2 * u, y + rh * 0.68, { align: "right" });
  y += rh;
  rows.forEach(([k, v], i) => {
    if (i % 2) {
      doc.setFillColor(248, 250, 252);
      doc.rect(M, y, W - 2 * M, rh, "F");
    }
    font(9, "normal", INK);
    doc.text(k, M + 2 * u, y + rh * 0.68);
    doc.text(v, W - M - 2 * u, y + rh * 0.68, { align: "right" });
    y += rh;
  });
  y += 5 * u;

  // timeline
  // v82: the full list is already in the report's Event timeline -> here only the alerts grouped per minute
  const tl = groupHandTimeline(summary.timeline || []).slice(0, 40);
  para("Hand / phone alerts, grouped per minute (every alert is also in the Event timeline)", 10.5, "bold");
  if (!tl.length) para("No alerts.", 9.5, "normal", MUTED);
  tl.forEach((e) => {
    const hot = e.type === "phone_use_suspected" || e.type === "yolo_phone";
    para(`${e.time}   ${e.text}${e.info ? `  (${e.info})` : ""}`, 9, hot ? "bold" : "normal", hot ? RED : INK);
  });
  y += 3 * u;

  // photos, 3 per row
  const all = (photos || []).filter((p) => p?.image);
  const rank = (p) => (/^yolo_|phone/.test(p.type) ? 0 : p.type === "hand_near_face" || p.type === "reaching_down" ? 1 : 2);
  const firstOfKind = [];
  const seenKind = {};
  for (const p of [...all].sort((a, b) => rank(a) - rank(b) || a.t - b.t)) {
    if ((seenKind[p.type] || 0) < 2) {
      seenKind[p.type] = (seenKind[p.type] || 0) + 1;
      firstOfKind.push(p);
    }
  }
  const shots = [...firstOfKind, ...all.filter((p) => !firstOfKind.includes(p))].slice(0, 9).sort((a, b) => a.t - b.t);
  if (shots.length) {
    para("Proof photos", 10.5, "bold");
    const pw = (W - 2 * M - 8 * u) / 3;
    const ph = pw * 0.5625;
    shots.forEach((p, i) => {
      const col = i % 3;
      if (col === 0) need(ph + 10 * u);
      const x = M + col * (pw + 4 * u);
      try {
        doc.addImage(p.image, "JPEG", x, y, pw, ph);
      } catch {
        /* skip a broken photo */
      }
      font(8, "bold", p.type === "phone_use_suspected" ? RED : INK);
      doc.text(doc.splitTextToSize(`${mmss(p.t)} ${HAND_EVENT_TEXT[p.type] || p.type}`, pw), x, y + ph + 3.5 * u);
      if (col === 2 || i === shots.length - 1) y += ph + 10 * u;
    });
  }

  para(
    "How it works: MediaPipe Hand Landmarker (21 points per hand: visibility, finger joint angles, speed), MediaPipe Pose " +
      "(shoulder / elbow / wrist and head position) and a 10-second movement history. When the hands are out of the picture " +
      "(most meeting cameras show only the face and shoulders) the shoulder tilt is followed: one shoulder moving up and down " +
      "or dropping = a hand working / reaching below the camera. Mobile phone use = the head bent " +
      "down for 2 s+ together with typing fingers, a hand held low and still, an arm moving under the desk or hands going " +
      "below the camera. All of these are clues for the interviewer to check with the video and photos - never proof. " +
      "Hands that are not visible only lower the monitoring quality.",
    8,
    "normal",
    MUTED,
  );
}

/*
 * Patch the console's jsPDF so its report gets the hand pages.
 * getSection() -> { summary, photos } or null (nothing to add)
 * onAdded()    -> called once the pages were written into a report
 */
export function hookFrameReport(frame, getSection, onAdded) {
  let win;
  try {
    win = frame?.contentWindow;
  } catch {
    return false;
  }
  const jsPDF = win?.jspdf?.jsPDF || win?.jsPDF;
  return hookJsPDF(jsPDF, getSection, onAdded);
}

// jsPDF copies plugin "events" into every new document; on "initialized"
// we wrap that document's own save() / output() (they build the file)
export function hookJsPDF(jsPDF, getSection, onAdded) {
  const api = jsPDF?.API;
  if (!api) return false;
  if (api.__lgHandPatched) return true;
  if (!Array.isArray(api.events)) api.events = [];

  const addOnce = (doc) => {
    try {
      // only the interview report (several pages), only once per PDF
      if (doc.__lgHandAdded || !(doc.internal?.getNumberOfPages?.() >= 2)) return;
      const section = getSection();
      if (!section?.summary?.observed_s) return;
      // v89: the "Mobile phone + object check (YOLO)" page is removed while hand / arm detection is
      // switched off (phone / object alerts stay in the flag table and the Event timeline)
      if (section.summary.hands_off) return;
      doc.__lgHandAdded = true;
      writeHandPages(doc, section.summary, section.photos);
      onAdded?.();
    } catch (err) {
      console.warn("Hand section could not be added to the report:", err);
    }
  };

  api.events.push([
    "initialized",
    function wrapReport() {
      const doc = this;
      // remember the console's text (monitoring summary: face, voice,
      // lips) so the HUMAN / AI FLAG can use the same facts
      doc.__lgText = [];
      if (typeof doc.text === "function") {
        const text = doc.text;
        doc.text = function capturedText(t, ...rest) {
          try {
            if (doc.__lgText.length < 4000) doc.__lgText.push(Array.isArray(t) ? t.join(" ") : String(t));
          } catch {
            /* never break the console's report */
          }
          return text.call(doc, t, ...rest);
        };
      }
      // one column for "Answer structure" + "AI risk" in the console's table
      if (typeof doc.autoTable === "function") {
        const table = doc.autoTable;
        doc.autoTable = function mergedTable(...args) {
          try {
            if (args[0] && typeof args[0] === "object") {
              args[0] = mergeStructureIntoRisk(args[0]);
              args[0] = addHumanAiColumn(args[0], doc);
              args[0] = addHandRowsToTimeline(args[0], getSection());
              // HUMAN / AI FLAG box right above the per-question table
              const verdicts = args[0].__lgVerdicts;
              if (verdicts && !doc.__lgFlagDone) {
                doc.__lgFlagDone = true;
                const flagOpts = humanAiFlagTable(verdicts, getSection(), doc, args[0]);
                table.call(doc, flagOpts);
                const u = doc.internal.pageSize.getWidth() / 210;
                args[0] = { ...args[0], startY: doc.lastAutoTable.finalY + 4 * u };
              }
            }
          } catch (err) {
            console.warn("Report table left as it is:", err);
          }
          return table.apply(doc, args);
        };
      }
      for (const name of ["save", "output"]) {
        const original = doc[name];
        if (typeof original !== "function") continue;
        doc[name] = function wrapped(...args) {
          addOnce(doc);
          return original.apply(doc, args);
        };
      }
    },
  ]);
  api.__lgHandPatched = true;
  return true;
}

// ------------------------------------------------------------ one column
// The console's per-question table has an "Answer structure" column and
// an "AI risk" column. They become ONE column "AI risk + answer
// structure": the risk on top, the structure under it. The console's own
// colouring hooks still get the column numbers they expect.
const cellText = (c) => {
  if (c === null || c === undefined) return "";
  // v90: the short report shows a short observation (content) but keeps the full text (full) for the checks
  if (typeof c === "object" && !Array.isArray(c)) return String(c.full ?? c.content ?? c.title ?? "");
  return String(c);
};
const norm = (c) => cellText(c).replace(/\s+/g, " ").trim().toLowerCase();

export function mergeStructureIntoRisk(opts) {
  const head = Array.isArray(opts?.head) ? opts.head : null;
  const top = head && Array.isArray(head[head.length - 1]) ? head[head.length - 1] : null;
  if (!top || !Array.isArray(opts.body)) return opts;
  const iS = top.findIndex((c) => /answer ?structure|^structure$/.test(norm(c)));
  const iR = top.findIndex((c) => /ai[- ]?risk/.test(norm(c)));
  if (iS < 0 || iR < 0 || iS === iR) return opts;

  // the structure moves to the "Answer check (Human / AI + structure)"
  // column (like the AI interview report); this column keeps the risk
  const label = "AI risk";
  const dropAt = (row) => row.filter((_, i) => i !== iS);
  const newHead = head.map((row) => {
    if (!Array.isArray(row) || row.length !== top.length) return row;
    const out = row.slice();
    const r = out[iR];
    out[iR] = r && typeof r === "object" ? { ...r, content: label } : label;
    return dropAt(out);
  });

  const oldRows = opts.body;
  const newBody = oldRows.map((row) => {
    if (!Array.isArray(row) || row.length !== top.length) return row;
    const out = row.slice();
    const struct = cellText(out[iS]).replace(/\s+/g, " ").trim();
    const kept = dropAt(out);
    kept.__structure = struct;
    return kept;
  });

  // old column number for a new one (hooks + styles were written for the old)
  const oldIndex = (n) => (n >= iS ? n + 1 : n);
  const newIndex = (o) => (o === iS ? -1 : o > iS ? o - 1 : o);

  let columnStyles = opts.columnStyles;
  if (columnStyles && typeof columnStyles === "object") {
    columnStyles = {};
    for (const [k, v] of Object.entries(opts.columnStyles)) {
      const o = Number(k);
      if (Number.isNaN(o)) {
        columnStyles[k] = v;
        continue;
      }
      const n = newIndex(o);
      if (n >= 0) columnStyles[n] = { ...(columnStyles[n] || {}), ...v };
    }
    // the structure column's width goes to the observation column (the
    // structure itself is shown in the Answer check column)
    const ws = opts.columnStyles[iS]?.cellWidth;
    const iO = top.findIndex((c) => norm(c).startsWith("observation"));
    const target = newIndex(iO >= 0 ? iO : iR);
    const wr = columnStyles[target]?.cellWidth;
    if (typeof ws === "number" && typeof wr === "number") {
      columnStyles[target] = { ...columnStyles[target], cellWidth: wr + ws };
    }
  }

  const wrapHook = (fn) =>
    typeof fn !== "function"
      ? fn
      : function hook(data) {
          const proxy = Object.create(data);
          proxy.column = Object.create(data.column || {}, {
            index: { value: oldIndex(data.column?.index ?? 0), enumerable: true },
          });
          if (data.section === "body" && data.row && oldRows[data.row.index]) {
            proxy.row = Object.create(data.row, { raw: { value: oldRows[data.row.index], enumerable: true } });
          }
          return fn.call(this, proxy);
        };

  return {
    ...opts,
    head: newHead,
    body: newBody,
    ...(columnStyles ? { columnStyles } : {}),
    didParseCell: wrapHook(opts.didParseCell),
    willDrawCell: wrapHook(opts.willDrawCell),
    didDrawCell: wrapHook(opts.didDrawCell),
  };
}

// ------------------------------------------------------------ timeline
// Hand / phone alerts go INTO the console's "Event timeline" table (by
// time), so they read together with looking down, typing, voice, ...
// v82: arm alerts come many times a minute -> one line per alert kind per minute (the same list was shown twice, very long)
const ARM_KINDS = new Set(["arm_moved", "upper_arm_movement", "shoulder_arm_movement", "hidden_arm_movement"]);
export function groupHandTimeline(timeline) {
  const out = [];
  for (const e of timeline || []) {
    const last = out[out.length - 1];
    const side = /left/i.test(e.detail || "") ? "Left" : /right/i.test(e.detail || "") ? "Right" : "";
    if (last && ARM_KINDS.has(e.type) && last.type === e.type && e.t - last.t0 < 60) {
      last.n += 1;
      last.t1 = e.t;
      if (side) last.sides[side] = (last.sides[side] || 0) + 1;
      continue;
    }
    out.push({ type: e.type, t: e.t, t0: e.t, t1: e.t, n: 1, detail: e.detail, sides: side ? { [side]: 1 } : {} });
  }
  return out.map((g) => ({
    ...g,
    time: g.n > 1 ? `${mmss(g.t0)}-${mmss(g.t1)}` : mmss(g.t0),
    text: `${HAND_EVENT_TEXT[g.type] || g.type}${g.n > 1 ? ` x${g.n}` : ""}`,
    info:
      g.n > 1
        ? Object.entries(g.sides).map(([k, v]) => `${k} arm ${v}x`).join(", ")
        : g.detail || "",
  }));
}

export function addHandRowsToTimeline(opts, section) {
  const head = Array.isArray(opts?.head) ? opts.head[opts.head.length - 1] : null;
  if (!Array.isArray(head) || !Array.isArray(opts.body) || !section?.summary) return opts;
  const names = head.map(norm);
  const iTime = names.findIndex((n) => n === "time" || n.startsWith("time"));
  const iEvent = names.findIndex((n) => n === "event" || n.startsWith("event"));
  if (iTime < 0 || iEvent < 0 || opts.__lgHandRows) return opts;
  const iDetail = names.findIndex((n) => n.startsWith("detail"));
  let events = groupHandTimeline(section.summary.timeline || []).slice(0, 40);
  if (opts.__lgShort) { // v91 short report: max N rows per detection kind, max 4 phone / object rows in all
    const per = {};
    const cap = opts.__lgPerType || 2;
    events = events.filter((e) => (per[e.type] = (per[e.type] || 0) + 1) <= cap).slice(0, 4);
  }
  if (!events.length) return opts;

  const secs = (c) => {
    const m = /(\d+):(\d{2})/.exec(cellText(c));
    return m ? Number(m[1]) * 60 + Number(m[2]) : Infinity;
  };
  const extra = events.map((e) => {
    const row = new Array(head.length).fill("");
    row[iTime] = e.time;
    row[iEvent] = e.text;
    if (iDetail >= 0) row[iDetail] = `Hand monitoring${e.info ? `: ${e.info}` : ""}`;
    row.__hand = e.type;
    return row;
  });
  const body = [...opts.body, ...extra].sort((a, b) => secs(a?.[iTime]) - secs(b?.[iTime]));

  const paint = (data) => {
    const raw = data?.row?.raw;
    if (data?.section === "body" && raw && raw.__hand) {
      data.cell.styles.textColor = raw.__hand === "phone_use_suspected" ? [220, 38, 38] : [190, 24, 93];
      if (raw.__hand === "phone_use_suspected") data.cell.styles.fontStyle = "bold";
    }
  };
  const own = opts.didParseCell;
  return {
    ...opts,
    __lgHandRows: true,
    body,
    didParseCell(data) {
      // the console's own colouring only for its own rows
      if (!(data?.section === "body" && data?.row?.raw?.__hand) && typeof own === "function") own.call(this, data);
      paint(data);
    },
  };
}

// ------------------------------------------------------------ Human / AI
// Like the AI interview report: a "Human / AI" column per question
// (HIGH -> AI, MEDIUM -> Check, LOW -> Human, from the console's own AI
// risk) and a HUMAN / AI FLAG box above the table.
const VERDICT_COLOUR = { AI: [220, 38, 38], Check: [217, 119, 6], Human: [5, 150, 105] };

function riskLevel(text) {
  const t = String(text || "").toUpperCase();
  if (t.includes("HIGH")) return "HIGH";
  if (t.includes("MEDIUM")) return "MEDIUM";
  if (t.includes("LOW")) return "LOW";
  return null;
}

export function addHumanAiColumn(opts, doc) {
  const head = Array.isArray(opts?.head) ? opts.head[opts.head.length - 1] : null;
  if (!Array.isArray(head) || !Array.isArray(opts.body) || opts.__lgHumanAi) return opts;
  const names = head.map(norm);
  const iRisk = names.findIndex((n) => /ai[- ]?risk/.test(n));
  const iObs = names.findIndex((n) => n.startsWith("observation"));
  if (iRisk < 0 || iObs < 0 || names.some((n) => n.includes("human"))) return opts;

  const iStruct = names.findIndex((n) => /answer ?structure/.test(n));
  const verdicts = [];
  const body = opts.body.map((row) => {
    if (!Array.isArray(row) || row.length !== head.length) return row;
    const level = riskLevel(cellText(row[iRisk]));
    const obs = cellText(row[iObs]);
    const structRaw = row.__structure ?? (iStruct >= 0 ? cellText(row[iStruct]) : "");
    const struct = structureWord(structRaw);
    // eyes down while answering (the console's own measurement)
    const downs = [...obs.matchAll(/(?:eyes were down for|eyes down|looked down|head pointed down for)\s*(\d{1,3})%/gi)].map((m) => Number(m[1]));
    const lookDown = downs.length ? Math.max(...downs) : 0;
    const phoneSeen = /phone (?:was )?seen|phone-like object/i.test(obs) && !/no phone (?:was )?seen/i.test(obs);
    let who = level === "HIGH" ? "AI" : level === "MEDIUM" ? "Check" : level === "LOW" ? "Human" : "-";
    let why =
      who === "AI"
        ? lookDown >= 50
          ? `likely read (eyes down ${lookDown}%)`
          : "AI-style / read-out answer"
        : who === "Check"
        ? "please verify"
        : who === "Human" && struct.key !== "unstructured"
        ? "own words"
        : "";
    // a perfectly structured answer is at least "Check" (Packiya rule)
    if (who === "Human" && struct.key === "structured") {
      who = "Check";
      why = "perfectly structured - prepared / read?";
    }
    verdicts.push({ q: cellText(row[0]).trim(), level, who, why, struct: struct.text, lookDown, phoneSeen, risk: cellText(row[iRisk]).split("\n")[0].trim() });
    const out = row.slice();
    out.push([who, why, struct.text].filter(Boolean).join("\n"));
    out.__who = who;
    return out;
  });
  const newHead = opts.head.map((r) =>
    Array.isArray(r) && r.length === head.length ? [...r, "Answer check\n(Human / AI\n+ structure)"] : r,
  );

  // make room: the observation column gives up the width
  const u = doc.internal.pageSize.getWidth() / 210;
  const W = 27 * u;
  const col = head.length; // index of the new column
  const columnStyles = { ...(opts.columnStyles || {}) };
  columnStyles[col] = { cellWidth: W, halign: "center", fontStyle: "bold", ...(columnStyles[col] || {}) };
  if (typeof columnStyles[iObs]?.cellWidth === "number") {
    columnStyles[iObs] = { ...columnStyles[iObs], cellWidth: Math.max(30 * u, columnStyles[iObs].cellWidth - W) };
  }

  const own = opts.didParseCell;
  const ownWill = opts.willDrawCell;
  const ownDid = opts.didDrawCell;
  const notMine = (data) => data?.column?.index !== col;
  return {
    ...opts,
    __lgHumanAi: true,
    __lgVerdicts: verdicts,
    head: newHead,
    body,
    columnStyles,
    didParseCell(data) {
      if (notMine(data)) {
        if (typeof own === "function") own.call(this, data);
        return;
      }
      if (data.section === "body") {
        const who = data.row?.raw?.__who;
        const c = VERDICT_COLOUR[who];
        if (c) {
          data.cell.styles.fillColor = c;
          data.cell.styles.textColor = [255, 255, 255];
        }
        data.cell.styles.fontStyle = "bold";
        data.cell.styles.halign = "center";
      }
    },
    willDrawCell(data) {
      if (notMine(data) && typeof ownWill === "function") ownWill.call(this, data);
    },
    didDrawCell(data) {
      if (notMine(data) && typeof ownDid === "function") ownDid.call(this, data);
    },
  };
}

export function humanAiFlagTable(verdicts, section, doc, main) {
  const facts = consoleFacts(doc.__lgText || []);
  const ai = verdicts.filter((v) => v.who === "AI").map((v) => v.q);
  const check = verdicts.filter((v) => v.who === "Check").map((v) => v.q);
  const ev = { ...(section?.summary?.events || {}) };
  // phone use = the hand monitor's flag OR the console's own phone detection
  const handPhone = (Number(ev.phone_use_suspected) || 0) + (Number(ev.yolo_phone) || 0); // YOLO phone counts as phone use
  const phone = Math.max(handPhone, facts.phoneUse || 0);
  const handKinds = Object.keys(ev).filter((k) => k !== "phone_use_suspected" && k !== "yolo_phone" && Number(ev[k]) > 0);

  // live person on camera (face coverage from the console)
  const person =
    facts.facePct === null
      ? ["-", "Face coverage not in the console report."]
      : facts.facePct >= 90
      ? ["Pass", `Exactly one face in ${facts.facePct}% of the analysed frames - a live person was on camera.`]
      : facts.facePct >= 60
      ? ["Check", `Exactly one face in only ${facts.facePct}% of the analysed frames (face hidden / another person at times).`]
      : ["Fail", `Exactly one face in only ${facts.facePct}% of the analysed frames.`];
  // voice (one human voice, lips moving with it)
  const voiceBits = [];
  if (facts.voices !== null) voiceBits.push(`${facts.voices} distinct voice(s) heard`);
  if (facts.otherVoice) voiceBits.push(`another voice reported ${facts.otherVoice} time(s)`);
  if (facts.lipsStill) voiceBits.push(`sound while the lips were not moving ${facts.lipsStill} time(s)`);
  const voice =
    facts.voices === null && !facts.lipsStill && !facts.otherVoice
      ? ["-", "Voice check not in the console report."]
      : (facts.voices || 0) >= 2 || facts.otherVoice
      ? ["Fail", `${voiceBits.join("; ")} - someone else may be speaking / helping.`]
      : facts.lipsStill >= 2
      ? ["Check", `${voiceBits.join("; ")} - another person or played audio is possible.`]
      : ["Pass", `${voiceBits.join("; ") || "One voice"} - a normal human voice.`];
  if (facts.typing) {
    // keyboard sounds belong with the phone / hands row
    handKinds.push("typing_sounds");
    ev.typing_sounds = facts.typing;
  }

  // v72: candidate screen share (only when the interviewer asked for it)
  const sc = facts.screen;
  const screen = !sc
    ? null
    : sc.never
    ? [sc.required ? "Fail" : "Check", `The candidate's screen was NEVER seen in the meeting${sc.required ? " although it was required" : ""} - other windows (ChatGPT / notes) could not be checked.`]
    : sc.seenPct < 70 || sc.stops || sc.missing || sc.changes >= 3
    ? ["Check", `Screen shared ${sc.seenPct}% of the time; stopped ${sc.stops} time(s); big screen changes ${sc.changes}${sc.perQ ? ` (${sc.perQ})` : ""} - look at the screen photos.`]
    : ["Pass", `Screen shared ${sc.seenPct}% of the time, never stopped${sc.changes ? `, ${sc.changes} big change(s)` : ", no big change"} - check the photos once.`];

  let verdict = "HUMAN";
  if (ai.length >= 2 || (ai.length && phone) || voice[0] === "Fail" || person[0] === "Fail") verdict = "AI SUSPECTED";
  else if (ai.length || check.length || phone || handKinds.length || voice[0] === "Check" || person[0] === "Check" || (screen && screen[0] !== "Pass"))
    verdict = "NEEDS REVIEW";

  const answers = ai.length >= 2
    ? ["Fail", `${ai.length} answer(s) rated HIGH (likely read / not own words): ${ai.join(", ")}.`]
    : ai.length || check.length
    ? ["Check", `${[...ai, ...check].join(", ")} need a review${ai.length ? ` (${ai.join(", ")} HIGH)` : ""}.`]
    : ["Pass", "No answer rated MEDIUM or HIGH."];
  const phoneText = [
    facts.phoneUse ? `camera: looked at a phone-like object ${facts.phoneUse} time(s)` : "",
    facts.phoneSeen ? `phone-like object seen ${facts.phoneSeen} time(s)` : "",
    handPhone ? `hand monitor: head down + phone-like hands ${handPhone} time(s)` : "",
  ].filter(Boolean).join("; ");
  // reading from a phone / notes BELOW the camera: the phone itself is not
  // in the picture, but the eyes are down for most of an AI / read answer
  const downQs = verdicts.filter((v) => v.lookDown >= 50 && (v.who === "AI" || v.who === "Check"));
  const downText = downQs.map((v) => `${v.q} ${v.lookDown}%`).join(", ");
  const hands = phone
    ? ["Fail", `Mobile phone use suspected - ${phoneText}${downText ? `; eyes down while answering: ${downText}` : ""}.`]
    : downQs.some((v) => v.who === "AI")
    ? ["Fail", `Eyes down for most of the answer while it was read out (${downText}) - reading from a mobile phone / notes below the camera is likely (the phone itself was not in the picture).`]
    : downQs.length
    ? ["Check", `Eyes down for most of the answer (${downText}) - a phone / notes below the camera is possible.`]
    : !section?.summary?.observed_s && !facts.phoneSeen
    ? ["-", "Hand monitoring did not run."]
    : facts.phoneSeen
    ? ["Check", `Phone-like object seen ${facts.phoneSeen} time(s), but not looked at.`]
    : handKinds.length
    ? ["Fail", `Hand / arm movement: ${handKinds.map((k) => `${k === "typing_sounds" ? "keyboard sounds during answers" : HAND_EVENT_TEXT[k] || k} x${ev[k]}`).join(", ")}.`]
    : ["Pass", `No unusual hand pattern (monitoring quality ${section.summary.monitoring_quality || "-"}).`];

  // v79: hands / arm moved (or phone) together with an answer that needs review = AI SUSPECTED
  if (hands[0] === "Fail" && (ai.length || check.length) && verdict !== "AI SUSPECTED") verdict = "AI SUSPECTED";
  const colourNow = verdict === "AI SUSPECTED" ? [220, 38, 38] : verdict === "NEEDS REVIEW" ? [217, 119, 6] : [5, 150, 105];
  const u = doc.internal.pageSize.getWidth() / 210;
  const resColour = { Fail: [220, 38, 38], Check: [217, 119, 6], Pass: [5, 150, 105] };
  return {
    startY: main.startY,
    margin: main.margin,
    head: [
      [{ content: `HUMAN / AI FLAG: ${verdict}`, colSpan: 3, styles: { fillColor: colourNow, textColor: [255, 255, 255], fontSize: 12 } }],
      ["Is it a human?", "Result", "What was seen"],
    ],
    body: [
      ["Live person on camera", ...person],
      ["Voice (human or AI)", ...voice],
      ["Own answers (not AI-written / read)", ...answers],
      ["Mobile phone / hands / typing", ...hands],
      ...(screen ? [["Candidate screen share", ...screen]] : []),
    ],
    theme: "grid",
    styles: { fontSize: 9, cellPadding: 1.6 * u },
    headStyles: { fillColor: [219, 39, 119], textColor: [255, 255, 255], fontStyle: "bold" },
    columnStyles: { 0: { cellWidth: 48 * u, fontStyle: "bold" }, 1: { cellWidth: 20 * u, fontStyle: "bold" } },
    didParseCell(data) {
      if (data.section === "body" && data.column.index === 1) {
        const c = resColour[data.cell.raw];
        if (c) data.cell.styles.textColor = c;
      }
    },
  };
}

// facts the console wrote in its monitoring summary (plain text)
export function consoleFacts(lines) {
  const t = lines.join(" ").replace(/\s+/g, " ");
  const num = (re) => {
    const m = re.exec(t);
    return m ? Number(m[1]) : null;
  };
  return {
    facePct: num(/exactly one face in \d+\s*\/\s*\d+ analysed frames \((\d+)%\)/i) ?? num(/exactly one face (\d+)% of the analysed time/i),
    voices: num(/(\d+) distinct voice\(s\) heard/i),
    otherVoice: num(/another voice reported (\d+) time/i) || 0,
    lipsStill: num(/lips were not moving:? (\d+) time/i) ?? num(/sound without lip movement (\d+) time/i) ?? 0,
    typing: num(/keyboard sounds during answers (\d+) time/i) ?? num(/clicks heard on the candidate audio[^:]*: (\d+) time/i) ?? 0,
    // the console's own phone detection (object detector)
    phoneSeen: num(/phone-like object seen:? (\d+) time/i) ?? 0,
    phoneUse: num(/looked at a phone-like object[^:]*:? (\d+) time/i) ?? num(/phone use suspected (\d+) time/i) ?? 0,
    screen: screenFacts(t),
  };
}

// v72: the console's "Candidate screen share (...)" monitoring line
export function screenFacts(t) {
  const m = /Candidate screen share \((required|asked)\):([^.]*(?:\.\d[^.]*)*)/i.exec(t);
  if (!m) return null;
  const body = m[2];
  const n = (re) => { const x = re.exec(body); return x ? Number(x[1]) : 0; };
  const perQ = /large screen changes \d+ time\(s\) \(([^)]*)\)/i.exec(body);
  return {
    required: m[1].toLowerCase() === "required",
    never: /never seen/i.test(body),
    seenPct: n(/for (\d+)% of the interview/i),
    stops: n(/stopped (\d+) time/i),
    changes: n(/large screen changes (\d+) time/i),
    missing: n(/not shared (\d+) time/i),
    perQ: perQ ? perQ[1] : "",
  };
}

// the console's structure labels in plain words: structured / partly / unstructured
export function structureWord(raw) {
  const t = String(raw || "").toLowerCase();
  if (!t.trim()) return { key: "", text: "" };
  if (/too short|no answer/.test(t)) return { key: "short", text: "too short to judge" };
  if (/partly/.test(t)) return { key: "partly", text: "partly structured" };
  if (/natural|own words|unstructured/.test(t)) return { key: "unstructured", text: "unstructured (own words)" };
  if (/structured/.test(t)) return { key: "structured", text: "structured (looks read)" };
  return { key: "", text: String(raw).trim() };
}
