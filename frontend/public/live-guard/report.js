// Builds the interview report as a real PDF (A4) in the same layout as the "Interview report - Saran" sample:
// title, details table, weighted score, skill scores, strengths / areas / how to improve,
// monitoring summary, eye-movement section, question-by-question feedback.
(function (root) {
  "use strict";
  const INK = [28, 27, 58], PURPLE = [109, 63, 224], GREY = [107, 111, 133], LINE = [226, 228, 238];
  const PINK = [216, 27, 122], RED = [220, 38, 38], AMBER = [217, 119, 6], GREEN = [21, 150, 91], BLUE = [37, 99, 235];
  const NONLATIN = /[^\u0000-ɏ‐-•…₹]/g;

  // v98: the short report is built again with tighter limits (level 0 -> 3) until it fits in 4 pages
  const MAX_PAGES = 4;
  function generate(d) {
    if (!d.full && d.__lv == null) {
      let res;
      for (let lv = 0; lv < 4; lv++) {
        res = generateOnce({ ...d, __lv: lv });
        if (res.doc.getNumberOfPages() <= ((typeof window !== "undefined" && window.LG_REPORT_MAX_PAGES) || MAX_PAGES)) break;
      }
      return res;
    }
    return generateOnce(d);
  }
  function generateOnce(d) {
    const { jsPDF } = root.jspdf;
    const doc = new jsPDF({ unit: "pt", format: "a4" });
    const PW = doc.internal.pageSize.getWidth(), PH = doc.internal.pageSize.getHeight();
    const M = 48, W = PW - 2 * M, BOTTOM = PH - 50;
    let y = 52, nonLatin = false;
    // v90: SHORT report by default (about 4-6 pages, limited tables and photos); d.full = every table / photo / answer
    const SHORT = !d.full;
    // v91: fixed limits for detections and photos (window.LG_REPORT_LIMITS can override them)
    const SQ = [ // squeeze levels 0..3
      { tips: 3, monitoring: 12, obs: 150, timeline: 12, types: 10, fusion: 3, photos: 8, shots: 4, matches: 8, answer: Infinity, feedback: Infinity, check: 110, question: Infinity, mapW: 330, obs2: 200 },
      { tips: 2, monitoring: 10, obs: 120, timeline: 8, types: 8, fusion: 2, photos: 8, shots: 4, matches: 6, answer: Infinity, feedback: Infinity, check: 90, question: Infinity, mapW: 290, obs2: 130 },
      { tips: 1, monitoring: 8, obs: 100, timeline: 6, types: 6, fusion: 2, photos: 8, shots: 2, matches: 4, answer: Infinity, feedback: Infinity, check: 70, question: Infinity, mapW: 250, obs2: 80 },
      { tips: 1, monitoring: 6, obs: 80, timeline: 4, types: 5, fusion: 1, photos: 8, shots: 2, matches: 3, answer: Infinity, feedback: Infinity, check: 60, question: Infinity, mapW: 220, obs2: 0 },
    ][Math.min(3, d.__lv || 0)];
    const LIM = { perType: 2, photosPerType: 2, ...SQ, ...((typeof window !== "undefined" && window.LG_REPORT_LIMITS) || {}) };
    const cap = (t) => String(t ?? "").replace(/\s+/g, " ").trim(); // v103: never cut text ("…" hid the reasons)
    const keep = (t) => { try { if (Array.isArray(doc.__lgText)) doc.__lgText.push(...[].concat(t).map(String)); } catch {} }; // full text for the Human / AI flag (page hook)

    const safe = (t) => String(t ?? "").replace(NONLATIN, () => { nonLatin = true; return "?"; });
    const setC = (c) => doc.setTextColor(c[0], c[1], c[2]);
    const font = (size, style = "normal", color = INK) => { doc.setFont("helvetica", style); doc.setFontSize(size); setC(color); };
    const ensure = (h) => { if (y + h > BOTTOM) { doc.addPage(); y = 52; } };
    const lines = (t, w, size, style = "normal") => { font(size, style); return doc.splitTextToSize(safe(t), w); };

    // v121: Tamil (and any non-English script) cannot be drawn by the PDF font ("????").
    // Such lines are drawn by the browser (it knows Tamil letters) and put in the PDF as a picture.
    const HAS_NL = (t) => /[^\u0000-\u024F\u2010-\u2022\u2026\u20B9]/.test(String(t ?? ""));
    const CAN_RICH = typeof document !== "undefined" && !!document.createElement;
    const RS = 3; // picture resolution
    const richFont = (size, style) => `${style === "bold" ? "700" : "400"} ${size * RS}px "Nirmala UI", "Noto Sans Tamil", "Latha", "Vijaya", "Noto Sans", Arial, sans-serif`;
    function richWrap(t, w, size, style) {
      const c = document.createElement("canvas").getContext("2d"); c.font = richFont(size, style);
      const out = []; let cur = "";
      for (const word of cap(t).split(" ")) {
        const next = cur ? cur + " " + word : word;
        if (cur && c.measureText(next).width / RS > w) { out.push(cur); cur = word; } else cur = next;
      }
      if (cur) out.push(cur);
      return out;
    }
    function richLine(text, x, yy, size, style, color) {
      const cv = document.createElement("canvas"), c = cv.getContext("2d"); c.font = richFont(size, style);
      cv.width = Math.max(4, Math.ceil(c.measureText(text).width) + 6); cv.height = Math.ceil(size * RS * 1.6);
      c.font = richFont(size, style); c.fillStyle = `rgb(${color[0]},${color[1]},${color[2]})`; c.textBaseline = "alphabetic";
      c.fillText(text, 2, size * RS * 1.15);
      try { doc.addImage(cv.toDataURL("image/png"), "PNG", x - 0.6, yy - size * 1.15 / 1, cv.width / RS, cv.height / RS); } catch (e) { nonLatin = true; }
    }
    function richBlock(t, x, w, size, style, color, lh) { // returns the height used
      const ls = richWrap(t, w, size, style);
      ls.forEach((l) => { ensure(lh + 2); richLine(l, x, y, size, style, color); y += lh; });
      return ls.length;
    }

    function heading(t) { ensure(40); y += 8; font(13, "bold", PURPLE); doc.text(safe(t), M, y); y += 17; }
    function bullets(list, opts = {}) {
      const size = opts.size || 9.5, color = opts.color || INK, lh = size * 1.45;
      for (const b of list) {
        if (CAN_RICH && HAS_NL(b)) { // v121: Tamil etc. drawn correctly
          ensure(lh + 3); doc.setFillColor(...color); doc.circle(M + 6, y - size * 0.32, 1.2, "F");
          richBlock(b, M + 16, W - 18, size, "normal", color, lh); y += 3; continue;
        }
        const ls = lines(b, W - 18, size);
        ensure(ls.length * lh + 3);
        font(size, "normal", color);
        doc.setFillColor(...color); doc.circle(M + 6, y - size * 0.32, 1.2, "F");
        ls.forEach((l, i) => doc.text(l, M + 16, y + i * lh));
        y += ls.length * lh + 3;
      }
    }
    function afterTable() { y = doc.lastAutoTable.finalY + 10; }

    // ---- title block
    font(21, "bold", INK); doc.text("Candidate Interview Report", M, y); y += 15;
    font(9, "normal", GREY); doc.text(safe(`${d.role || "Interview"}  |  generated ${d.generated}`), M, y); y += 10;

    doc.autoTable({
      startY: y, margin: { left: M, right: M }, theme: "plain", tableWidth: W,
      styles: { font: "helvetica", fontSize: 9.5, cellPadding: { top: 6, bottom: 6, left: 6, right: 6 }, textColor: INK, lineColor: LINE, lineWidth: { bottom: 0.6 } },
      columnStyles: { 0: { cellWidth: 110, textColor: GREY }, 1: { cellWidth: "auto" } },
      body: SHORT ? [
        ["Candidate", safe(`${d.candidate || "-"}${d.email ? "  (" + d.email + ")" : ""}`)],
        ["Role / level", safe(`${d.role || "-"}  |  ${d.levelEval ? `${d.levelEval.levelName} (${d.levelEval.years})` : "-"}`)],
        ["Started / duration", safe(`${d.started}  |  ${d.duration}  |  Completed`)],
        ["Overall score", { content: `${d.summary.overall.toFixed(1)} / 100`, styles: { fontStyle: "bold" } }]
      ] : [
        ["Candidate", safe(d.candidate || "-")],
        ["Email", safe(d.email || "-")],
        ["Role", safe(d.role || "-")],
        ["Level", safe(d.levelEval ? `${d.levelEval.levelName} (${d.levelEval.years})` : "-")],
        ["Started", safe(d.started)],
        ["Duration", safe(d.duration)],
        ["Status", "Completed"],
        ["Overall score", { content: `${d.summary.overall.toFixed(1)} / 100`, styles: { fontStyle: "bold" } }]
      ]
    });
    afterTable();
    font(9.5, "normal", INK);
    y += 4; doc.text(`Weighted interview score: ${d.summary.overall.toFixed(2)}/100 across ${d.summary.mainCount} main question${d.summary.mainCount === 1 ? "" : "s"}.`, M, y); y += 10;

    // ---- final review status (integrity)
    if (d.finalStatus) {
      const fs = d.finalStatus, col = fs.level === "REVIEW" ? RED : fs.level === "MINOR" ? AMBER : fs.level === "INSUFFICIENT" ? GREY : GREEN;
      const why = d.finalReasons && d.finalReasons.length ? "Why: " + d.finalReasons.join("; ") + "." : "";
      const wl = why ? doc.splitTextToSize(safe(why), W - 20) : [];
      const bh = 34 + wl.length * 11; ensure(bh + 8);
      doc.setFillColor(...col); doc.rect(M, y, W, bh, "F");
      font(8, "normal", [255, 255, 255]); doc.text("FINAL REVIEW STATUS (integrity)", M + 10, y + 12);
      font(12, "bold", [255, 255, 255]); doc.text(safe(fs.text), M + 10, y + 27);
      font(8.5, "normal", [255, 255, 255]); wl.forEach((l, i) => doc.text(l, M + 10, y + 40 + i * 11));
      y += bh + 6;
      font(8, "normal", GREY); doc.text(safe(`Face tracking: ${d.trackQ}  |  Video analysed: ${d.analysedSec}s  |  Webcam signals are indicators, not proof.`), M, y + 6); y += 14;
    }


    // ---- v47: identity verification (candidate snapshot at Start + ID snapshot, captured automatically)
    if (d.identity && d.identity.enabled) { // v50: switch OFF = no identity section
      const I = d.identity;
      heading("Identity verification (captured automatically)");
      const pics = [
        ["Candidate face at start" + (I.startClock ? " (" + I.startClock + ")" : ""), I.startSnap],
        ["ID proof with candidate" + (I.idClock ? " (" + I.idClock + ")" : "") + (I.idSnap ? (I.idSnap.cardLike ? " - card-shaped" : " - shape unclear, check by eye") : ""), I.idSnap]
      ];
      if (I.idClose) pics.push(["ID close-up (zoomed)" + (I.idClock ? " (" + I.idClock + ")" : ""), I.idClose]);
      const gap = 10, cw = (W - gap * (pics.length - 1)) / pics.length, maxH = SHORT ? 110 : pics.length > 2 ? 190 : 230;
      const fit = pics.map(([, p]) => { if (!p) return { iw: cw, ih: 70 }; const sc = Math.min(cw / p.w, maxH / p.h); return { iw: p.w * sc, ih: p.h * sc }; });
      const rowH = Math.max(...fit.map((f) => f.ih)); ensure(rowH + 40);
      pics.forEach(([cap, p], i) => {
        const x = M + i * (cw + gap), f = fit[i];
        if (p) { try { doc.addImage(p.img, "JPEG", x, y, f.iw, f.ih); } catch {} doc.setDrawColor(...LINE); doc.rect(x, y, f.iw, f.ih); }
        else { doc.setFillColor(238, 238, 244); doc.rect(x, y, cw, 70, "F"); font(9, "normal", GREY); doc.text(safe(i ? (I.enabled ? "ID not captured" : "ID check switched off") : "Not captured"), x + 10, y + 38); }
        font(8, "bold", INK); doc.text(doc.splitTextToSize(safe(cap), cw), x, y + (p ? f.ih : 70) + 11);
      });
      const capLines = Math.max(...pics.map(([cap]) => doc.splitTextToSize(safe(cap), cw).length));
      y += rowH + 14 + capLines * 10;
      const stCol = I.status === "captured" ? GREEN : I.status === "not_shown" ? RED : I.status === "interrupted" ? AMBER : GREY;
      const stTxt = I.status === "captured" ? "ID snapshot captured automatically when it was held steady in front of the camera." : I.status === "not_shown" ? "NO ID was shown to the camera. " + (I.reason || "") : I.status === "interrupted" ? "ID not captured. " + (I.reason || "") : "Automatic ID check was switched off.";
      bullets([stTxt], { color: stCol });
      const said = [I.idType ? "ID type said by the candidate: " + I.idType + "." : "", I.said ? "Candidate said: \"" + I.said + "\"" : ""].filter(Boolean);
      if (said.length) bullets(said);
      bullets(SHORT ? ["Compare the face and the name on the ID with the candidate (not checked automatically). Contains an ID image: store / share it only as your data-protection rules allow."] : ["Interviewer: compare the face on the ID with the candidate, and the name on the ID with the candidate name. This report does NOT read or verify the ID and does NOT match faces; it only keeps the pictures.", "Privacy: this page contains the image of an identity document. Store / share it only as your data-protection rules allow (for Aadhaar prefer a masked copy)."], { color: GREY, size: 8.5 });
    }

    // ---- skill scores (kept together on one page)
    if (SHORT) {
      ensure(70); heading("Skill scores");
      doc.autoTable({
        startY: y, margin: { left: M, right: M }, tableWidth: W, theme: "grid",
        head: [d.summary.skills.map((s) => s.name)], body: [d.summary.skills.map((s) => `${s.score} / 100`)],
        styles: { font: "helvetica", fontSize: 9, cellPadding: 5, textColor: INK, lineColor: LINE, lineWidth: 0.5, halign: "center" },
        headStyles: { fillColor: INK, textColor: 255, fontStyle: "bold" }
      });
    } else {
    ensure(200); heading("Skill scores");
    const tw = 300, tl = M + (W - tw) / 2;
    doc.autoTable({
      startY: y, margin: { left: tl, right: PW - tl - tw }, tableWidth: tw, theme: "plain",
      head: [["Skill", "Score"]],
      body: d.summary.skills.map((s) => [s.name, `${s.score} / 100`]),
      styles: { font: "helvetica", fontSize: 9.5, cellPadding: 6, textColor: INK, lineColor: LINE, lineWidth: 0.6 },
      headStyles: { fillColor: INK, textColor: 255, fontStyle: "bold" },
      columnStyles: { 0: { cellWidth: 180 } }
    });
    }
    afterTable();

    // ---- v48: question-wise marks by category + category-wise performance
    // v102: not in the (one, short) report - the marks are in Question feedback
    if (d.rows.length && !SHORT) {
      const catOf = (r) => r.score.category || (root.Analysis ? root.Analysis.categorize(r.item.question, r.item.answer) : "General");
      heading("Marks by question and category");
      doc.autoTable({
        startY: y, margin: { left: M, right: M }, tableWidth: W, theme: "grid",
        head: [["Q", "Category", "Relevance", "Accuracy", "Technical", "Complete", "Comm.", "Marks /100"]],
        body: d.rows.map((r) => [safe(r.item.follow ? "Follow-up" : r.item.label), safe(catOf(r)), r.score.relevance, r.score.accuracy, r.score.technical, r.score.completeness, r.score.communication, { content: String(r.score.total), styles: { fontStyle: "bold" } }]),
        styles: { font: "helvetica", fontSize: 8.5, cellPadding: 4, textColor: INK, lineColor: LINE, lineWidth: 0.5, halign: "center" },
        headStyles: { fillColor: INK, textColor: 255, fontStyle: "bold" },
        columnStyles: { 0: { cellWidth: 44, halign: "left" }, 1: { cellWidth: "auto", halign: "left" } }
      });
      afterTable();
      const cats = d.summary.categories || [];
      if (cats.length) {
        heading("Category-wise performance");
        doc.autoTable({
          startY: y, margin: { left: M, right: M }, tableWidth: W, theme: "grid",
          head: [["Category", "Questions", "Avg marks /100", "Result"]],
          body: cats.map((c) => [safe(c.name), safe(c.questions.join(", ")), c.avg, c.level]),
          styles: { font: "helvetica", fontSize: 9, cellPadding: 5, textColor: INK, lineColor: LINE, lineWidth: 0.5 },
          headStyles: { fillColor: INK, textColor: 255, fontStyle: "bold" },
          columnStyles: { 2: { halign: "center" }, 3: { halign: "center", fontStyle: "bold" } },
          didParseCell: (h) => { if (h.section === "body" && h.column.index === 3) h.cell.styles.textColor = h.cell.raw === "Strong" ? GREEN : h.cell.raw === "Weak" ? RED : AMBER; }
        });
        afterTable();
      }
    }

    // ---- v47: level-based evaluation
    if (d.levelEval) {
      const L = d.levelEval, col = L.fit === "MEETS" || L.fit === "ABOVE" ? GREEN : L.fit === "CLOSE" ? AMBER : RED;
      heading("Level-based evaluation");
      if (SHORT) bullets([`${L.levelName} (${L.years}) - result: ${L.fit}. ${cap(L.text, 200)}`], { color: col });
      else {
      bullets([`Selected level: ${L.levelName} (${L.years}). What is expected: ${L.expect}.`]);
      bullets([`Result: ${L.fit}. ${L.text}`], { color: col });
      bullets([`The answers look like ${L.demonstratedName} level (average depth signals per answer: ${L.depthAvg}; signals = example, reason, trade-off, limitation, when to use, performance).`, `Marks for this level weigh: ${Object.entries(L.weights).map(([k, v]) => k + " " + Math.round(v * 100) + "%").join(", ")}. The five skill scores above are on one common scale for every level.`], { color: GREY, size: 9 });
      }
    }

    if (SHORT) {
      const tips = [...d.summary.strengths.map((t) => "Strength: " + t), ...d.summary.areas.map((t) => "Improve: " + t), ...d.summary.how.map((t) => "How: " + t)].slice(0, LIM.tips);
      if (tips.length) { heading("Strengths / improve"); bullets(tips.map((t) => cap(t, 200))); }
    } else {
    heading("Strengths"); bullets(d.summary.strengths.length ? d.summary.strengths : ["Not enough answers to identify a strength."]);
    heading("Areas to improve"); bullets(d.summary.areas.length ? d.summary.areas : ["No skill scored below 60/100."]);
    heading("How to improve"); bullets(d.summary.how.length ? d.summary.how : ["Keep practising with structured, example-based answers."]);
    }

    // ---- monitoring
    if (SHORT) ensure(120); else { doc.addPage(); y = 52; }
    heading("Monitoring summary (face / eye detection)");
    if (SHORT && d.monitoring.length > LIM.monitoring) { keep(d.monitoring); bullets(d.monitoring.slice(0, LIM.monitoring).map((t) => cap(t, 230)).concat([`${d.monitoring.length - LIM.monitoring} more line(s) not shown.`])); }
    else bullets(d.monitoring.length ? d.monitoring.map((t) => cap(t, 230)) : ["No face / eye / phone flags were recorded."]);
    if (d.monitoringQuality) bullets([`Monitoring coverage: exactly one face in ${d.monitoringQuality.exactlyOneFaceFrames}/${d.monitoringQuality.analysedFrames} analysed frames (${d.monitoringQuality.exactlyOneFacePercent}%). Usable answer windows: ${d.monitoringQuality.usableAnswerWindows}.`], { color: GREY });
    if (!SHORT) bullets(["Review score is a heuristic indicator, not a calibrated probability. Camera-based signals can be wrong; review the timestamps and evidence before making any decision."], { color: GREY });
    y += 4;

    // ---- eye movement block
    const eye = d.eye;
    ensure(130);
    doc.setFillColor(...PINK); doc.rect(M, y, W, 22, "F");
    font(11, "bold", [255, 255, 255]); doc.text("Eye Movement Detection + AI Answer Check (is the candidate reading?)", M + 10, y + 15); y += 22;
    const cw = W / 5, cells = [
      ["Gaze on screen", eye.gazePct == null ? "n/a" : eye.gazePct + "%", eye.gazePct == null ? GREY : eye.gazePct >= 70 ? GREEN : RED, "Of answer time"],
      ["Off-screen glances", String(eye.glances), BLUE, "Total, all questions"],
      ["Reading pattern", `${eye.reading} / ${eye.assessed}`, eye.reading ? RED : GREEN, eye.reading ? `${eye.reading} answer(s) flagged` : "No answer flagged"],
      ["Heuristic review score", eye.secondScreen == null ? "n/a" : eye.secondScreen + "/100", eye.secondScreen == null ? GREY : eye.secondScreen >= 50 ? RED : eye.secondScreen >= 25 ? AMBER : GREEN, "Not a probability; gaze / speech signals"],
      ["AI-answer risk", eye.aiRisk + (eye.aiScore != null ? " (" + eye.aiScore + "/100)" : ""), eye.aiRisk === "HIGH" ? RED : eye.aiRisk === "MEDIUM" ? AMBER : eye.aiRisk === "LOW" ? GREEN : GREY, eye.flagged.length ? "Review " + eye.flagged.join(", ") : "No review needed"]
    ];
    doc.setDrawColor(...LINE); doc.setLineWidth(0.6); doc.rect(M, y, W, 62);
    cells.forEach((c, i) => {
      const x = M + i * cw; if (i) doc.line(x, y, x, y + 62);
      font(7.5, "normal", GREY); doc.text(safe(c[0]), x + 7, y + 13);
      font(16, "bold", c[2]); doc.text(safe(c[1]), x + 7, y + 36);
      font(7, "normal", GREY); doc.text(doc.splitTextToSize(safe(c[3]), cw - 12), x + 7, y + 50);
    });
    y += 68;

    // v55: ONE table - eye movement + the full AI answer check (verdict, one-line observation, wording, eyes / voice / phone details)
    const aiBy = new Map((d.aiRows || []).map((r) => [String(r[0]), r]));
    const nHi = (d.aiRows || []).filter((r) => /^HIGH/.test(r[4])).length, nMid = (d.aiRows || []).filter((r) => /^MEDIUM/.test(r[4])).length;
    y += 6;
    if (d.aiRows && d.aiRows.length) {
      const head = nHi ? `${nHi} answer(s) rated HIGH (likely reading)${nMid ? `, ${nMid} more need a review` : ""}.` : nMid ? `${nMid} answer(s) need a review: possible reading / prepared answer.` : "No answer looked like a read-out answer.";
      bullets([head], { color: nHi ? RED : nMid ? AMBER : GREEN, size: 9.5 });
      if (SHORT) keep([...(d.aiFlagLines || []), ...(d.aiJumps || []), d.structureSummary || ""]);
      else {
      if (d.aiFlagLines && d.aiFlagLines.length) bullets(d.aiFlagLines, { color: nHi ? RED : AMBER, size: 9 });
      if (d.aiJumps && d.aiJumps.length) bullets(d.aiJumps, { color: AMBER, size: 9 });
      if (d.structureSummary) bullets([d.structureSummary], { color: INK, size: 9 });
      }
    }
    const rows = d.eyeRows.map((e) => {
      const a = aiBy.get(String(e[0]));
      const obs = String(e[4] || "") + (a && a[6] ? `\n\nAnswer structure: ${a[6]}` : "") + (a ? `\n\nWording: ${a[2]}\n\nEyes / voice / phone: ${a[3]}` : "");
      const row = [e[0], e[1], e[2], e[3], a && a[5] ? a[5] : "-", obs, a && a[4] ? a[4] : e[5]].map((c) => safe(c));
      // short: only the first line of the observation; the page hook still reads the full text (cell.full)
      // v97: summary line + the main eye / voice reasons (2 lines)
      if (SHORT) { const L = String(e[4] || "").split("\n").map((x) => x.trim()).filter(Boolean); row[5] = { content: safe(cap(L[0] || "", LIM.obs) + (L[1] && LIM.obs2 ? "\n" + cap(L.slice(1).join(" "), LIM.obs2) : "")), full: row[5] }; }
      return row;
    });
    doc.autoTable({
      startY: y, margin: { left: M, right: M }, tableWidth: W, theme: "plain",
      head: [["#", "Gaze on\nscreen", "Glances\naway", "Reading\npattern", "Answer\nstructure", "Observation", "AI risk"]],
      body: rows.length ? rows : [["-", "-", "-", "-", "-", "No answer-time gaze measurements were available.", "-"]],
      styles: { font: "helvetica", fontSize: 7.5, cellPadding: 4, textColor: INK, lineColor: LINE, lineWidth: 0.5, valign: "middle", overflow: "linebreak" },
      headStyles: { fillColor: PINK, textColor: 255, fontStyle: "bold" },
      columnStyles: { 0: { cellWidth: 24, fontStyle: "bold" }, 1: { cellWidth: 36 }, 2: { cellWidth: 44 }, 3: { cellWidth: 40 }, 4: { cellWidth: 64, fontStyle: "bold" }, 6: { cellWidth: 48, halign: "center", fontStyle: "bold" } },
      didParseCell: (h) => {
        if (h.section !== "body") return; const v = String(h.cell.raw);
        if (h.column.index === 4) { const col = /^STRUCTURED/.test(v) ? AMBER : /^NATURAL/.test(v) ? GREEN : /^PARTLY/.test(v) ? [253, 224, 171] : null; if (col) { h.cell.styles.fillColor = col; h.cell.styles.textColor = /^PARTLY/.test(v) ? INK : 255; } }
        if (h.column.index === 6) { const col = v.startsWith("HIGH") ? RED : v.startsWith("MEDIUM") ? AMBER : v.startsWith("LOW") ? GREEN : null; if (col) { h.cell.styles.fillColor = col; h.cell.styles.textColor = 255; } }
      }
    });
    afterTable();
    font(8, "normal", GREY);
    const note = SHORT ? doc.splitTextToSize("Indicators from the webcam and the voice, not proof. Ask a follow-up (\"give an example from your own project\") before deciding.", W) : doc.splitTextToSize("First line of each observation = the short summary. Below it: the wording check (ChatGPT / textbook phrases, lists, even sentences, no personal experience) and the eyes / voice / phone details. Indicators from the webcam and the voice, not proof: lighting, glasses and camera position affect them. Ask a follow-up (\"give an example from your own project\") before deciding. For the interviewer only.", W);
    ensure(note.length * 11); doc.text(note, M, y); y += note.length * 11 + 6;

    // ---- v32 pattern analysis: phone beside laptop / second monitor / thinking vs reading
    if (d.insights && SHORT) { // v95: the 3 pattern checks stay in the short report (no table)
      const I = d.insights, SM = I.secondMonitor, PB = I.phoneBeside, TR = I.thinkingReading;
      ensure(60); font(9.5, "bold", INK); doc.text("Pattern checks", M, y + 4); y += 14;
      bullets([
        `Phone / notes beside the laptop: ${PB.answers ? `repeated looks to the ${PB.side} side in ${PB.answers} of ${PB.ofAnswers} answer(s)` : "no repeated same-side pattern"}.`,
        `Second monitor: ${SM.insufficient ? "not enough tracked answers" : SM.level + (SM.direction ? `, looks ${SM.direction} in ${SM.answers} of ${SM.ofAnswers} answers` : "")}. Screen share: ${cap(I.shareText, 80)}.`,
        `Thinking vs reading: ${TR.THINKING} thinking, ${TR.MIXED} mixed, ${TR.READING} reading-like, ${TR.INSUFFICIENT} not assessable.`
      ], { size: 8.8 });
    }
    if (d.insights && !SHORT) {
      const I = d.insights, SM = I.secondMonitor, PB = I.phoneBeside, TR = I.thinkingReading;
      heading("Pattern analysis (review signals, not proof)");
      bullets([
        `Phone / notes beside the laptop: ${PB.answers ? `repeated looks to the ${PB.side} side in ${PB.answers} of ${PB.ofAnswers} assessable answer(s)` : "no repeated same-side pattern"}. A phone seen by the camera together with the same-side looks is the strongest combination.`,
        `Second monitor: ${SM.insufficient ? "not enough tracked answers to judge" : SM.level + (SM.direction ? `, looks ${SM.direction} in ${SM.answers} of ${SM.ofAnswers} answers (confidence ${SM.confidence}%)` : ", no repeated out-of-screen direction")}. Screen share: ${I.shareText}.`,
        `Thinking vs reading: ${TR.THINKING} answer(s) look like thinking, ${TR.MIXED} mixed, ${TR.READING} reading-like, ${TR.INSUFFICIENT} could not be assessed (too short / face hidden).`
      ]);
      (SM.limits || []).forEach((l) => bullets(["Limit: " + l], { color: GREY }));
      doc.autoTable({
        startY: y, margin: { left: M, right: M }, tableWidth: W, theme: "plain",
        head: [["#", "Thinking vs reading", "Phone beside laptop", "Evidence"]],
        body: I.perAnswer.length ? I.perAnswer.map((x) => [x.label, x.t.label + (x.t.label === "INSUFFICIENT" ? "" : ` (R${x.t.readingScore}/T${x.t.thinkingScore})`), x.p.insufficient ? "n/a" : x.p.level + (x.p.side ? " " + x.p.side : ""), (x.t.readingClues.length ? "Reading clues: " + x.t.readingClues.join("; ") + ". " : "") + (x.t.thinkingClues.length ? "Thinking clues: " + x.t.thinkingClues.join("; ") + ". " : "") + (x.p.evidence.length ? "Side/phone: " + x.p.evidence.join("; ") + "." : "") || x.t.note || "-"]) : [["-", "-", "-", "No answer-time measurements were available."]],
        styles: { font: "helvetica", fontSize: 8, cellPadding: 4, textColor: INK, lineColor: LINE, lineWidth: 0.5, valign: "middle" },
        headStyles: { fillColor: INK, textColor: 255, fontStyle: "bold" },
        columnStyles: { 0: { cellWidth: 34, fontStyle: "bold" }, 1: { cellWidth: 82 }, 2: { cellWidth: 72 } },
        didParseCell: (h) => {
          if (h.section !== "body") return; const v = String(h.cell.raw);
          if (h.column.index === 1 && v.startsWith("READING")) { h.cell.styles.fillColor = RED; h.cell.styles.textColor = 255; }
          else if (h.column.index === 1 && v.startsWith("MIXED")) { h.cell.styles.fillColor = AMBER; h.cell.styles.textColor = 255; }
          else if (h.column.index === 2 && (v.startsWith("STRONG") || v.startsWith("REVIEW"))) { h.cell.styles.fillColor = v.startsWith("STRONG") ? RED : AMBER; h.cell.styles.textColor = 255; }
        }
      });
      afterTable();
    }

    // ---- random-number challenge
    if (d.challenge && d.challenge.length) {
      heading("Random-number gaze challenge");
      d.challenge.forEach((c, i) => {
        bullets([`Run ${i + 1} (at ${c.clock}): ${c.level}. ${c.text}`, c.why.join("; ") + "."], { color: c.level === "FAIL" ? RED : c.level === "REVIEW" ? AMBER : INK });
        if (SHORT) return;
        doc.autoTable({
          startY: y, margin: { left: M, right: M }, tableWidth: W, theme: "plain",
          head: [["#", "Number shown", "Screen position", "Candidate said it", "Gaze matched"]],
          body: c.rounds.map((r) => [String(r.k), r.shown, (r.ty === 0 ? "top" : r.ty === 1 ? "bottom" : "middle") + " " + (r.tx === 0 ? "left" : r.tx === 1 ? "right" : "centre"), r.said == null ? "n/a" : r.said === 1 ? "Yes" : r.said === 0.5 ? "Partly" : "No", r.hit == null ? "n/a" : r.hit ? "Yes" : "No"]),
          styles: { font: "helvetica", fontSize: 8.5, cellPadding: 3, textColor: INK, lineColor: LINE, lineWidth: 0.5 },
          headStyles: { fillColor: INK, textColor: 255, fontStyle: "bold" }
        });
        afterTable();
      });
    }

    // ---- evidence timeline (every flag with the time it happened, so the interviewer can jump to it in the recording)
    heading("Event timeline (evidence timestamps)");
    let tlRows = (d.timeline || []).map((t) => [t.clock, t.label, t.detail]);
    if (SHORT && tlRows.length) { // same event in the same question = one row "x N"; snapshot rows dropped (photos below)
      const g = new Map();
      for (const t of d.timeline) {
        if (/snapshot/i.test(t.type || "")) continue;
        const q = (/\bQ\d+\b/.exec(t.detail || "") || [""])[0], k = t.label + "|" + q, o = g.get(k);
        if (o) o.n++; else g.set(k, { clock: t.clock, label: t.label, detail: t.detail || "", n: 1 });
      }
      const all = [...g.values()];
      // detection summary: every kind once with its full count (only the rows are limited, nothing is hidden)
      const kinds = new Map();
      for (const o of all) { const k = kinds.get(o.label) || { n: 0, qs: new Set(), first: o.clock }; k.n += o.n; const q = (/\bQ\d+\b/.exec(o.detail) || [""])[0]; if (q) k.qs.add(q); kinds.set(o.label, k); }
      const top = [...kinds.entries()].sort((a, b) => b[1].n - a[1].n);
      const sumRows = top.slice(0, LIM.types).map(([name, k]) => [name, String(k.n), [...k.qs].sort((a, b) => a.slice(1) - b.slice(1)).join(", ") || "-", k.first]);
      if (top.length > LIM.types) sumRows.push([`${top.length - LIM.types} other kind(s)`, String(top.slice(LIM.types).reduce((s, [, k]) => s + k.n, 0)), "-", ""]);
      if (sumRows.length) {
        doc.autoTable({ startY: y, margin: { left: M, right: M }, tableWidth: W, theme: "plain", head: [["Detection", "Times", "In questions", "First at"]], body: sumRows.map((r) => r.map(safe)),
          styles: { font: "helvetica", fontSize: 8.5, cellPadding: 4, textColor: INK, lineColor: LINE, lineWidth: 0.5 }, headStyles: { fillColor: INK, textColor: 255, fontStyle: "bold" },
          columnStyles: { 0: { cellWidth: 170, fontStyle: "bold" }, 1: { cellWidth: 45 }, 3: { cellWidth: 55 } } });
        afterTable();
        font(8, "normal", GREY); doc.text(safe(`First examples below: max ${LIM.perType} rows per detection, ${LIM.timeline} in all; x N = times in that question.`), M, y); y += 10;
      }
      const per = new Map(), pick = [];
      for (const o of all) { if ((per.get(o.label) || 0) >= LIM.perType) continue; per.set(o.label, (per.get(o.label) || 0) + 1); pick.push(o); if (pick.length >= LIM.timeline) break; }
      tlRows = pick.map((o) => [o.clock, o.label, (o.n > 1 ? `x${o.n}  ` : "") + cap(o.detail, 110)]);
      if (all.length > pick.length) tlRows.push(["", `${all.length - pick.length} more`, "not shown"]);
    }
    doc.autoTable({
      startY: y, margin: { left: M, right: M }, tableWidth: W, theme: "plain",
      head: [["Time", "Event", "Detail"]], __lgShort: SHORT, __lgPerType: LIM.perType,
      body: tlRows.length ? tlRows : [["-", "No flags recorded", "-"]],
      styles: { font: "helvetica", fontSize: 8.5, cellPadding: 4, textColor: INK, lineColor: LINE, lineWidth: 0.5 },
      headStyles: { fillColor: INK, textColor: 255, fontStyle: "bold" },
      columnStyles: { 0: { cellWidth: 48, fontStyle: "bold" }, 1: { cellWidth: 140 } }
    });
    afterTable();

    // ---- behaviour fusion alerts (several signals judged together over 8 s windows)
    heading("Behaviour fusion alerts (signals combined over time)");
    bullets([SHORT && d.fusion && d.fusion.length > LIM.fusion ? `*Rule-based display value, not a probability. ${LIM.fusion} of ${d.fusion.length} alerts shown.` : "*Signal score is a rule-based display value, not a statistically calibrated confidence or probability."], { color: GREY });
    const fmtT = (s) => String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(Math.floor(s % 60)).padStart(2, "0");
    doc.autoTable({
      startY: y, margin: { left: M, right: M }, tableWidth: W, theme: "plain",
      head: [["From - to", "Level", "Signal score*", "What agreed"]],
      body: (d.fusion && d.fusion.length) ? d.fusion.slice(0, SHORT ? LIM.fusion : d.fusion.length).map((f) => [`${fmtT(f.startS)} - ${fmtT(f.endS)}`, f.level === "PRIORITY" ? "Priority review" : "Review", f.conf + "%", f.reasons.join("; ")]) : [["-", "None", "-", "No sustained or combined signal was seen. Tracking: " + (d.trackQ || "-")]],
      styles: { font: "helvetica", fontSize: 8.5, cellPadding: 4, textColor: INK, lineColor: LINE, lineWidth: 0.5 },
      headStyles: { fillColor: INK, textColor: 255, fontStyle: "bold" },
      columnStyles: { 0: { cellWidth: 80 }, 1: { cellWidth: 70, fontStyle: "bold" }, 2: { cellWidth: 60 } },
      didParseCell: (h) => { if (h.section === "body" && h.column.index === 1) { const v = String(h.cell.raw); if (v === "Priority review") { h.cell.styles.fillColor = RED; h.cell.styles.textColor = 255; } else if (v === "Review") { h.cell.styles.fillColor = AMBER; h.cell.styles.textColor = 255; } } }
    });
    afterTable();

    // ---- evidence snapshots (pictures taken at the moment of each flag, plus the ear check)
    if (d.evidence && d.evidence.length) {
      ensure(170); heading("Evidence snapshots");
      let ev = d.evidence;
      if (SHORT) { // max LIM.photos, max LIM.photosPerType of one detection; every kind first, then spread over the interview
        const n = new Map(), pick = [];
        const take = (e) => { if (pick.length >= LIM.photos || pick.includes(e) || (n.get(e.label) || 0) >= LIM.photosPerType) return; n.set(e.label, (n.get(e.label) || 0) + 1); pick.push(e); };
        for (const e of ev) if (!n.has(e.label)) take(e);
        const rest = ev.filter((e) => !pick.includes(e)), step = Math.max(1, rest.length / Math.max(1, LIM.photos));
        for (let i = 0; i < rest.length; i += step) take(rest[Math.floor(i)]);
        for (const e of rest) take(e);
        ev = ev.filter((e) => pick.includes(e));
        bullets([`${ev.length} of ${d.evidence.length} photos (max ${LIM.photos}, max ${LIM.photosPerType} per detection, every kind first)${ev.length < d.evidence.length ? `; ${d.evidence.length - ev.length} more not shown` : ""}.`], { color: GREY, size: 8.5 });
      }
      const cols = 3, gap = 8, cw = (W - gap * (cols - 1)) / cols; let col = 0, rowH = 0, rowTop = y; // v103: bigger photos
      for (const e of ev) {
        const ih = Math.min(cw * 0.85, cw * (e.h || 3) / (e.w || 4)), cell = ih + 34;
        if (col === 0) { ensure(cell); rowTop = y; rowH = 0; }
        const x = M + col * (cw + gap);
        try { doc.addImage(e.img, "JPEG", x, rowTop, cw, ih); } catch {}
        font(8, "bold", INK); doc.text(safe(`${e.clock}  ${e.label}`), x, rowTop + ih + 11);
        font(7, "normal", GREY); doc.text(doc.splitTextToSize(safe(e.detail || ""), cw).slice(0, 2), x, rowTop + ih + 21);
        rowH = Math.max(rowH, cell); col++;
        if (col === cols) { y = rowTop + rowH; col = 0; }
      }
      if (col !== 0) y = rowTop + rowH;
      y += 6;
    }

    // ---- v120: coding test (CodePad) sent from Live Interview Guard - same facts as the AI interview report
    const cd = d.coding;
    if (cd && cd.exists) {
      const c = cd.coding || {}, ig = c.integrity || {};
      const VD = { accepted: "Passed", wrong_answer: "Wrong answer", runtime_error: "Runtime error", time_limit_exceeded: "Too slow", compilation_error: "Did not compile", not_submitted: "Not submitted", not_judged: "Saved, not judged", saved: "Saved" };
      ensure(80); heading("Coding assessment (CodePad)");
      const done = c.status === "completed";
      font(10, "bold", done ? (c.score >= 60 ? GREEN : c.score >= 35 ? AMBER : RED) : AMBER);
      doc.text(safe(done ? `Coding score: ${Math.round(c.score || 0)}/100` : `Coding test: ${String(cd.state || "not finished").replace(/_/g, " ").toUpperCase()}`), M, y); y += 14;
      const used = c.time_used_s != null ? `${Math.floor(c.time_used_s / 60)} min ${c.time_used_s % 60} s of ${c.duration_min || "?"} min` : null;
      const info = [];
      if (used) info.push(`Time used: ${used}${c.finish_reason ? ` (finished: ${String(c.finish_reason).replace(/_/g, " ")})` : ""}.`);
      if (c.mode) info.push(`How the problems were chosen: ${c.mode === "ai_generate" ? "created by AI from the interview conversation" : c.mode === "ai_pick" ? "picked by AI from the interviewer's problems, based on the interview conversation" : "set by the interviewer"}.`);
      const signs = [];
      if (ig.coding_copy_question) signs.push(`copied the problem text ${ig.coding_copy_question} time(s)`);
      if (ig.coding_paste_blocked) signs.push(`tried to paste code from outside ${ig.coding_paste_blocked} time(s) (blocked)`);
      if (ig.coding_tab_left) signs.push(`left the coding test ${ig.coding_tab_left} time(s) (${ig.tab_left_photos || 0} screen photo(s) taken)`);
      if (ig.coding_fullscreen_exit) signs.push(`left full screen ${ig.coding_fullscreen_exit} time(s)`);
      if (ig.coding_auto_submitted) signs.push("the test was auto-submitted after too many leaves");
      info.push(signs.length ? `Integrity: ${signs.join("; ")}.` : "Integrity: no copy, paste or tab-leave was detected during the coding test.");
      bullets(info, { color: signs.length ? RED : INK });
      for (const [i, p] of (cd.problems || []).entries()) {
        ensure(60);
        font(10, "bold", INK); doc.text(safe(`${i + 1}. ${p.title}  (${p.difficulty || ""}${p.language ? ", " + p.language : ""})`), M, y); y += 13;
        font(9, "normal", p.status === "accepted" ? GREEN : p.status === "not_submitted" ? GREY : AMBER);
        doc.text(safe(`${VD[p.status] || p.status} - ${p.passed}/${p.total} tests passed - score ${Math.round(p.score || 0)} - ${p.attempts || 0} submit(s)`), M, y); y += 12;
        if (p.why) bullets([`Why this problem: ${p.why}`], { size: 8.5, color: GREY });
        const code = String(p.code || "").replace(/\t/g, "    ").split("\n");
        const shown = SHORT ? code.slice(0, 40) : code;
        if (!code.join("").trim()) { bullets(["No code was written."], { size: 8.5, color: GREY }); continue; }
        doc.setFont("courier", "normal"); doc.setFontSize(7.5); setC(INK);
        for (const raw of shown) {
          for (const l of doc.splitTextToSize(safe(raw) || " ", W - 12)) { ensure(10); doc.text(l, M + 8, y); y += 9; }
        }
        if (shown.length < code.length) { font(8, "italic", GREY); doc.text(safe(`... ${code.length - shown.length} more line(s) - see the full coding report on the dashboard`), M + 8, y); y += 11; }
        y += 4;
      }
      if (cd.report_url) bullets([`Full coding report (tests, attempts, screen photos): dashboard -> candidate report.`], { size: 8.5, color: GREY });
      y += 4;
    }

    // ---- v110: full interview video recording (same section as the AI interview report)
    const rv = d.recording;
    if (rv && rv.enabled) {
      ensure(70); heading("Interview recording");
      const ok = rv.status === "complete", none = rv.status === "none" || rv.status === "failed" || rv.state === "error";
      const st = none ? "NO VIDEO" : ok ? "COMPLETE" : rv.status === "incomplete" ? "SAVED - PARTS MISSING" : String(rv.status || "").toUpperCase();
      font(10, "bold", ok ? GREEN : none ? RED : AMBER); doc.text(safe(`Video: ${st}`), M, y); y += 14;
      const mins = Math.floor((rv.seconds || 0) / 60), secs = (rv.seconds || 0) % 60;
      bullets([
        none ? `No video was recorded${rv.error ? ": " + rv.error : "."}`
          : `About ${mins} min ${String(secs).padStart(2, "0")} s, ${rv.mb || 0} MB, ${rv.audio ? "with both voices (interviewer mic + meeting audio)" : "video only (no sound)"}${rv.pauses ? `, paused ${rv.pauses} time(s) by the interviewer` : ""}${rv.missing ? `, ${rv.missing} part(s) of 10 s missing (network)` : ""}.`,
        ...(none ? [] : [rv.mode === "server"
          ? "Saved privately on the server. Download it with 'Download video (MP4)' next to this report."
          : "Kept on the interviewer's computer: download it with 'Download video' next to this report before closing the tab."]),
      ], { size: 9, color: INK });
    }

    // ---- v72: the candidate's shared screen
    const sh = d.screenShare;
    if (sh && sh.mode && sh.mode !== "off") {
      ensure(120); heading("Candidate screen (shared in the meeting)");
      const st = !sh.starts ? "NEVER SEEN" : sh.stops || sh.seenPct < 70 ? "PARTLY SHARED" : "SHARED";
      font(10, "bold", st === "SHARED" ? GREEN : st === "NEVER SEEN" ? RED : AMBER); doc.text(safe(`Screen share: ${st}${sh.mode === "required" ? " (required)" : " (asked)"}`), M, y); y += 14;
      bullets((SHORT ? (a) => a.slice(0, 3) : (a) => a)([
        sh.starts ? `Seen in the meeting for ${sh.seenPct}% of the interview, first at ${sh.firstOn}.` : "The candidate's screen was never seen in the meeting picture (not shared, or the meeting layout hid it).",
        // v110: the AI screen check (same as the AI interview)
        sh.aiOff ? "AI screen check: not available (no OPENAI_API_KEY on the server, or the tool was not opened from the dashboard)."
          : sh.aiChecks ? `AI screen check: ${sh.aiChecks} screenshot(s) checked by AI; cheating seen ${sh.aiHits || 0} time(s) (ChatGPT / Gemini / search / notes / chat apps)${sh.aiHits ? " - see the red photos below" : ""}.`
          : "AI screen check: no screenshot was checked (the candidate's screen was not visible).",
        `Share stopped ${sh.stops} time(s)${sh.missing ? `; reported as NOT shared ${sh.missing} time(s)` : ""}.`,
        ...(sh.faceHiddenSec ? [`Candidate's face NOT visible while sharing: about ${sh.faceHiddenSec} s (${sh.faceHiddenTimes} time(s)) - the meeting layout showed only the screen, so the camera checks could not run then (not counted against the candidate).`] : []),
        `Large changes on the candidate's screen (window / app / tab switch, or a normal page update): ${sh.changes}${sh.perQ && sh.perQ.length ? " - " + sh.perQ.map((x) => `${x.label}: ${x.n}`).join(", ") : ""}.`,
        "Look at the photos below for ChatGPT / notes / chat windows. Only the shared screen is visible: a second monitor or a phone is not.",
      ]), { size: 9, color: INK });
      if (sh.shots && sh.shots.length) {
        const cols = SHORT ? 4 : 3, gap = 8, cw = (W - gap * (cols - 1)) / cols; let col = 0, rowH = 0, rowTop = y;
        for (const e of sh.shots.slice(0, SHORT ? LIM.shots : 12)) {
          const ih = Math.min(cw * 0.75, cw * (e.h || 9) / (e.w || 16)), cell = ih + 22;
          if (col === 0) { ensure(cell); rowTop = y; rowH = 0; }
          const x = M + col * (cw + gap);
          try { doc.addImage(e.img, "JPEG", x, rowTop, cw, ih); } catch {}
          font(8, "bold", INK); doc.text(safe(`${e.clock}  ${e.why || ""}`), x, rowTop + ih + 11);
          rowH = Math.max(rowH, cell); col++;
          if (col === cols) { y = rowTop + rowH; col = 0; }
        }
        if (col !== 0) y = rowTop + rowH;
        y += 6;
      }
    }

    // ---- v84: REPEATED READING PATTERN (same layout as the AI_CHEATING_DETECTION report)
    // ---- v85: ML EYE MOVEMENT DETECTION - RANDOM FOREST (same sections as the ML_Eye_Movement_RF report)
    const ml = d.eyeML;
    if (ml && (ml.trained || ml.frames)) {
      const f2 = (v, n = 2) => (typeof v === "number" && isFinite(v) ? v.toFixed(n) : "--");
      const st0 = ml.started_ms || 0;
      const rel = (ms) => { const s = Math.max(0, (ms - st0) / 1000); return `${String(Math.floor(s / 60)).padStart(2, "0")}:${(s % 60).toFixed(1).padStart(4, "0")}`; };
      const clock = (ms) => { try { return new Date(ms).toLocaleTimeString([], { hour12: false }); } catch { return "-"; } };
      const tbl = (head, body, extra) => {
        doc.autoTable({ startY: y, margin: { left: M, right: M }, tableWidth: W, theme: "grid", head: [head], body,
          styles: { font: "helvetica", fontSize: 7.2, cellPadding: 2.5, textColor: INK, lineColor: LINE, lineWidth: 0.4, valign: "middle" },
          headStyles: { fillColor: [28, 27, 58], textColor: 255, fontStyle: "bold" }, ...(extra || {}) });
        y = doc.lastAutoTable.finalY + 10;
      };
      const sub2 = (t) => { ensure(50); font(9.5, "bold", INK); doc.text(safe(t), M, y); y += 8; };
      const tr = ml.tracker || {}, mt = ml.metrics || {}, ti = ml.training || {};
      ensure(160); heading(ml.trained ? "Eye Movement Detection - Random Forest" : "Eye Movement Detection - estimated gaze");
      font(8.5, "normal", GREY);
      const how = ml.trained
        ? `Random Forest classifier (9 directions) and regressor (X, Y in cm; centre = 0,0; up = negative Y) trained on the candidate's OWN 9-number calibration (${(ml.screen_cm || [30, 19]).join(" x ")} cm screen).`
        : `The Random Forest did NOT run (${ml.why || "no calibration"}). X / Y are ESTIMATED from ${ml.mapped ? "the 9-number gaze map" : "the head / eye angles against the candidate's first seconds"} on a ${(ml.screen_cm || [30, 19]).join(" x ")} cm screen - less exact.`;
      const intro = doc.splitTextToSize(safe(`${how} Repeated reading tracker: CENTER -> ZONE -> CENTER occurrences, each compared with the previous one in the same zone 5-300 s later; MATCH = |dX|, |dY| and |dDistance| all <= 2 cm. Indicators for review, not proof.`), W);
      doc.text(intro, M, y); y += intro.length * 10 + 4;
      sub2("1. Report summary");
      const kv = [["Total Frames Processed", ml.frames], ["Valid Predictions", ml.valid], ["Detection Failures", ml.failures], ["Directions Detected", `${ml.detected} / 9`],
        ["Session Duration", `${f2(ml.duration_s, 1)} seconds`], ["Unique Directions", ml.detected], ["Total Comparisons", tr.total_comparisons || 0], ["MATCH (flag raised)", tr.match || 0],
        ["NO MATCH", tr.no_match || 0], ["X tol (cm)", f2(tr.x_tolerance_cm)], ["Y tol (cm)", f2(tr.y_tolerance_cm)], ["Distance tol (cm)", f2(tr.distance_tolerance_cm)],
        ["Min gap (s)", f2(tr.min_gap_s)], ["Max gap (s)", f2(tr.max_gap_s)]];
      if (SHORT) kv.splice(9); // tolerances / gaps are in the intro text
      const body = []; for (let i = 0; i < kv.length; i += 2) body.push([kv[i][0], String(kv[i][1]), kv[i + 1] ? kv[i + 1][0] : "", kv[i + 1] ? String(kv[i + 1][1]) : ""]);
      tbl(["Metric", "Result", "Metric", "Result"], body);
      font(8, "normal", GREY); doc.text(safe(`Session started: ${clock(ml.started_ms)}   Session ended: ${clock(ml.ended_ms)}${ml.fail_by && Object.keys(ml.fail_by).length ? "   Failures: " + Object.entries(ml.fail_by).map(([k, v]) => `${k} ${v}`).join(", ") : ""}`), M, y); y += 12;
      sub2(SHORT ? "2. Directions (the % is also on the screen map)" : "2. Direction comparison");
      if (!SHORT) tbl(["Direction", "Occurrences", "Percentage"], (ml.directions || []).map((x) => [x.dir, String(x.n), `${f2(x.pct)}%`]));
      else { const dl = doc.splitTextToSize(safe((ml.directions || []).filter((x) => x.n).map((x) => `${x.dir} ${f2(x.pct, 1)}%`).join("  |  ") || "--"), W); font(8.5, "normal", INK); doc.text(dl, M, y + 4); y += dl.length * 11 + 8; }
      { // v87 screen map = draw_screen_map() of the project's visualization.py, for the whole interview
        const [wc, hc] = (ml.screen_cm || [30, 19]).map(Number);
        const MW = Math.min(W, SHORT ? LIM.mapW : 330), MH = MW * hc / wc; // v97/98: full size unless the report must shrink to 4 pages
        ensure(MH + 40); sub2("Screen map - where the candidate looked on the screen during the interview");
        const x0 = M, y0 = y, BG = [40, 40, 40];
        const COL = { TOP_LEFT: [0, 150, 255], TOP: [0, 200, 255], TOP_RIGHT: [0, 255, 200], LEFT: [200, 0, 255], CENTER: [0, 220, 0], RIGHT: [255, 200, 0], BOTTOM_LEFT: [255, 0, 180], BOTTOM: [255, 120, 0], BOTTOM_RIGHT: [255, 0, 0] };
        const GRID = [["TOP_LEFT", "TOP", "TOP_RIGHT"], ["LEFT", "CENTER", "RIGHT"], ["BOTTOM_LEFT", "BOTTOM", "BOTTOM_RIGHT"]];
        const pct = {}; (ml.directions || []).forEach((r) => { pct[r.dir] = Number(r.pct) || 0; });
        const top = Math.max(0, ...Object.values(pct));
        doc.setFillColor(...BG); doc.rect(x0, y0, MW, MH, "F");
        for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
          const name = GRID[r][c], p = pct[name] || 0, zx = x0 + c * MW / 3, zy = y0 + r * MH / 3;
          if (p > 0 && top > 0) { const a = 0.18 + 0.67 * p / top; doc.setFillColor(...COL[name].map((v, i) => Math.round(BG[i] + (v - BG[i]) * a))); doc.rect(zx, zy, MW / 3, MH / 3, "F"); }
          font(6.5, "normal", [255, 255, 255]); doc.text(name.replace("_", " "), zx + 4, zy + 9);
          font(9, "bold", [255, 255, 255]); doc.text(`${p.toFixed(1)}%`, zx + MW / 3 - 4, zy + MH / 3 - 5, { align: "right" });
        }
        doc.setDrawColor(160, 160, 160); doc.setLineWidth(1.2);
        for (let c = 1; c < 3; c++) doc.line(x0 + c * MW / 3, y0, x0 + c * MW / 3, y0 + MH);   // 2 vertical grid lines
        for (let r = 1; r < 3; r++) doc.line(x0, y0 + r * MH / 3, x0 + MW, y0 + r * MH / 3);   // 2 horizontal grid lines
        doc.setDrawColor(255, 255, 255); doc.setLineWidth(1.6); doc.rect(x0, y0, MW, MH, "S"); // outer border
        const cx = x0 + MW / 2, cy = y0 + MH / 2; doc.setDrawColor(160, 160, 160); doc.setLineWidth(0.8);
        doc.line(cx - 5, cy, cx + 5, cy); doc.line(cx, cy - 5, cx, cy + 5);                     // centre marker
        const toPt = (xc, yc) => [x0 + (Math.max(-wc / 2, Math.min(wc / 2, xc)) / wc + 0.5) * MW, y0 + (Math.max(-hc / 2, Math.min(hc / 2, yc)) / hc + 0.5) * MH];
        doc.setFillColor(205, 205, 205);
        for (const rec of ml.records || []) if (typeof rec.x === "number" && typeof rec.y === "number") { const [px, py] = toPt(rec.x, rec.y); doc.circle(px, py, 1.1, "F"); }
        for (const cmp of ml.comparisons || []) {
          if (cmp.result !== "MATCH") continue;
          for (const [o, rad] of [[cmp.first || {}, 3.2], [cmp.second || {}, 4.2]]) {
            if (typeof o.x_cm !== "number" || typeof o.y_cm !== "number") continue;
            const [px, py] = toPt(o.x_cm, o.y_cm);
            doc.setFillColor(0, 0, 0); doc.circle(px, py, rad + 1.2, "F"); doc.setFillColor(255, 255, 255); doc.circle(px, py, rad, "F"); doc.setFillColor(220, 38, 38); doc.circle(px, py, rad * 0.45, "F");
          }
        }
        doc.setLineWidth(0.4); y = y0 + MH + 10;
        font(7.5, "normal", GREY); doc.text(safe(`screen ${wc} x ${hc} cm  -  grey dots = gaze, white/red dots = same spot looked at again (MATCH)`), M, y); y += 14;
      }
      if (SHORT) { // the closest MATCHes only; every table is in the full report
        if (ml.trained) { font(8.5, "normal", GREY); doc.text(safe(`Model check on the calibration: accuracy ${f2(mt.accuracy)}, mean distance error ${f2(mt.mean_distance_error_cm)} cm (${ti.samples ?? "--"} samples).`), M, y); y += 12; }
        const fl = (ml.comparisons || []).filter((c) => c.result === "MATCH");
        const best = fl.slice().sort((a, b) => (a.distance_difference_cm ?? 9e9) - (b.distance_difference_cm ?? 9e9)).slice(0, LIM.matches).sort((a, b) => ((a.second || {}).start_time || 0) - ((b.second || {}).start_time || 0));
        sub2(fl.length ? `3. Closest ${best.length} of ${fl.length} MATCHes (same spot looked at again)${fl.length > best.length ? ` (${fl.length - best.length} more not shown)` : ""}` : "3. MATCHes: none (no spot was looked at again)");
        if (best.length) tbl(["Question", "Zone", "1st look (X, Y cm)", "2nd look (X, Y cm)", "dDist (cm)", "Gap", "At"], best.map((c) => { const a = c.first || {}, b = c.second || {}; return [b.tag ? `Q${b.tag}` : "-", c.zone, `${f2(a.x_cm)}, ${f2(a.y_cm)}`, `${f2(b.x_cm)}, ${f2(b.y_cm)}`, f2(c.distance_difference_cm), `${f2(c.gap_s, 0)} s`, rel(b.start_time * 1000)]; }));
      } else {
      if (!ml.trained) { sub2("3. Model performance / 4. Model training"); font(8.5, "normal", GREY); doc.text(safe(`Not available: the Random Forest was not trained (${ml.why || "no calibration"}).`), M, y); y += 12; }
      if (ml.trained) {
      sub2("3. Model performance - validation on the candidate's calibration (not the live session)");
      tbl(["Classifier metric", "Value"], [["Validation method", mt.validation || "--"], ["Accuracy", f2(mt.accuracy)], ["Macro precision", f2(mt.precision_macro)], ["Macro recall", f2(mt.recall_macro)], ["Macro F1-score", f2(mt.f1_macro)], ["Validation samples", String(mt.clf_samples ?? "--")]]);
      tbl(["Regressor metric", "Value"], [["X MAE", `${f2(mt.mae_x_cm)} cm`], ["Y MAE", `${f2(mt.mae_y_cm)} cm`], ["X RMSE", `${f2(mt.rmse_x_cm)} cm`], ["Y RMSE", `${f2(mt.rmse_y_cm)} cm`], ["Mean distance error", `${f2(mt.mean_distance_error_cm)} cm`], ["Median distance error", `${f2(mt.median_distance_error_cm)} cm`], ["90th percentile error", `${f2(mt.p90_distance_error_cm)} cm`], ["XY-derived direction accuracy", f2(mt.direction_accuracy_from_xy)], ["Validation samples", String(mt.reg_samples ?? "--")]]);
      sub2("4. Model training information");
      tbl(["Training detail", "Value"], [["Training samples", String(ti.samples ?? "--")], ["Calibration points", String(ti.targets ?? "--")], ["Screen size", ti.screen || "--"], ["Scikit-learn version", ti.sklearn || "--"], ["Model created", ti.created || "--"]]);
      }
      sub2("5. First vs second occurrence comparison");
      const comps = ml.comparisons || [];
      if (comps.length) {
        const rows = [];
        comps.forEach((c) => {
          const a = c.first || {}, b = c.second || {}, hit = c.result === "MATCH", hot = hit ? { fillColor: [253, 236, 236] } : {};
          const cell = (v, extra) => ({ content: String(v), styles: { ...hot, ...(extra || {}) } });
          rows.push([cell(c.id), cell(c.zone), cell("First"), cell(f2(a.x_cm)), cell(f2(a.y_cm)), cell(f2(a.distance_cm)), cell(`${f2(a.duration_s)} s`), cell(rel(a.start_time * 1000)), cell("--"), cell("--"), cell("--"), cell("--"), cell("--"), cell("--")]);
          rows.push([cell(c.id), cell(c.zone), cell("Second"), cell(f2(b.x_cm)), cell(f2(b.y_cm)), cell(f2(b.distance_cm)), cell(`${f2(b.duration_s)} s`), cell(rel(b.start_time * 1000)), cell(f2(c.dx_cm)), cell(f2(c.dy_cm)), cell(f2(c.distance_difference_cm)), cell(`${f2(c.gap_s)} s`), cell(c.result, hit ? { textColor: [220, 38, 38], fontStyle: "bold" } : {}), cell(c.flag, hit ? { textColor: [220, 38, 38], fontStyle: "bold" } : {})]);
        });
        tbl(["ID", "Zone", "Occ.", "X", "Y", "Dist.", "Dur.", "Start", "dX", "dY", "dDist.", "Gap", "Result", "Flag"], rows);
      } else { font(8.5, "normal", GREY); doc.text("No comparison: no zone was visited twice 5-300 s apart.", M, y); y += 12; }
      sub2("6. Evidence for flagged patterns (photos: 'Read the SAME spot again' in the evidence snapshots)");
      const fl = comps.filter((c) => c.result === "MATCH");
      tbl(["ID", "Zone", "First occurrence", "Second occurrence", "Start", "End", "Duration"], fl.length ? fl.map((c) => { const a = c.first || {}, b = c.second || {}; return [String(c.id), c.zone, `#${a.id} (${f2(a.x_cm)}, ${f2(a.y_cm)})`, `#${b.id} (${f2(b.x_cm)}, ${f2(b.y_cm)})`, rel(b.start_time * 1000), rel(b.end_time * 1000), `${f2(b.duration_s)} s`]; }) : [["--", "No flagged patterns", "--", "--", "--", "--", "--"]]);
      sub2("7. All recorded tracker occurrences");
      const occ = ml.occurrences || [];
      tbl(["ID", "Zone", "Occ. #", "X (cm)", "Y (cm)", "Dist. (cm)", "Start", "End", "Dur. (s)", "Samples", "Question", "Status"], occ.length ? occ.map((o) => [String(o.id), o.zone, String(o.number), f2(o.x_cm), f2(o.y_cm), f2(o.distance_cm), rel(o.start_time * 1000), rel(o.end_time * 1000), f2(o.duration_s), String(o.samples), o.tag ? `Q${o.tag}` : "-", o.status]) : [["--", "No CENTER -> ZONE -> CENTER occurrence", "", "", "", "", "", "", "", "", "", ""]]);
      const recs = ml.records || [];
      sub2(`8. Evidence - live prediction records (${recs.length} of ${ml.records_total ?? recs.length} kept, spread over the interview; Held = blink)`);
      tbl(["Time", "Clock", "Direction", "X (cm)", "Y (cm)", "Confidence", "Status", "Question"], recs.map((r) => [rel(r.t), clock(r.t), r.dir || "--", f2(r.x), f2(r.y), f2(r.conf), r.status, r.tag ? `Q${r.tag}` : "-"]));
      }
    }

    // ---- question-by-question
    heading("Question-by-question feedback");
    if (!d.rows.length) bullets(["No interviewer questions were detected. Check that the meeting tab audio and the microphone were both shared and recognised."]);
    for (const r of d.rows) {
      const it = r.item, sc = r.score;
      const lvTag = d.levelEval && typeof sc.rawTotal === "number" && sc.rawTotal !== sc.total ? ` ${d.levelEval.levelName} | general ${sc.rawTotal}` : "";
      const catTag = sc.category || (root.Analysis ? root.Analysis.categorize(it.question, it.answer) : "");
      const title = `${it.follow ? "Follow-up" : it.label}: ${cap(it.asked || it.question, LIM.question)}${it.qNote ? " (" + it.qNote + ")" : ""}  [${sc.total}/100${lvTag}]${catTag ? "  - Category: " + catTag : ""}`;
      const FS = SHORT ? 8.4 : 9, TS = SHORT ? 9.4 : 10, TL = SHORT ? 12 : 13;
      const tl2 = lines(title, W, TS, "bold");
      const ansRaw = "Answer: " + cap(it.answer.trim() || (it.clarifyTexts && it.clarifyTexts.length ? "(no answer - the candidate only said: \"" + it.clarifyTexts.join(" / ") + "\")" : "(no answer captured)"), LIM.answer);
      const ans = lines(ansRaw, W - 18, 9);
      const ansText = CAN_RICH && HAS_NL(ansRaw) ? ansRaw : ans.join(" "); // v121: Tamil answer drawn correctly
      const fb = lines("Feedback: " + cap(sc.feedback, LIM.feedback), W - 18, 9);
      const chk = [];
      if (sc.verdict && sc.verdict !== "Not checked") chk.push("Answer check: " + sc.verdict + (sc.knowledgeTopic ? " (" + sc.knowledgeTopic + ")" : "") + (sc.wrongClaims ? " - wrong: " + sc.wrongClaims : "") + (sc.missing ? " - missing: " + sc.missing : ""));
      if (sc.correctAnswer && sc.verdict !== "Correct") chk.push("Expected answer: " + sc.correctAnswer);
      if (sc.levelNote) chk.push("Level check (" + (d.levelEval ? d.levelEval.levelName : "") + "): " + sc.levelNote);
      ensure(tl2.length * TL + 40);
      y += it.follow ? 3 : SHORT ? 5 : 8;
      if (CAN_RICH && HAS_NL(title)) richBlock(title, M, W, TS, "bold", INK, TL); // v121: Tamil question
      else { font(TS, "bold", INK); tl2.forEach((l, i) => doc.text(l, M, y + i * TL)); y += tl2.length * TL; }
      if (SHORT) { // answer + one line "feedback | answer check"
        if (sc.verdict && sc.verdict !== "Not checked") chk.splice(0, chk.length, "Answer check: " + sc.verdict + (sc.knowledgeTopic ? " (" + sc.knowledgeTopic + ")" : ""));
        const fbLine = cap("Feedback: " + cap(sc.feedback, LIM.feedback) + (chk.length ? "  |  " + chk.join("  ") : ""), LIM.feedback + LIM.check);
        const fbCol = sc.verdict === "Incorrect" ? RED : sc.verdict === "Partially correct" ? AMBER : INK;
        // v102: the candidate's full answer is always printed, then the full feedback
        bullets([ansText], { size: FS, color: INK }); bullets([fbLine], { size: FS, color: fbCol });
        continue;
      }
      bullets([ansText], { size: 9, color: GREY });
      if (!SHORT) bullets([`Marks by skill: Relevance ${sc.relevance}, Accuracy ${sc.accuracy}, Technical ${sc.technical}, Completeness ${sc.completeness}, Communication ${sc.communication}  =  ${sc.total}/100`], { size: 9, color: INK });
      bullets([fb.join(" ")], { size: 9, color: GREY });
      if (SHORT && sc.verdict && sc.verdict !== "Not checked") chk.splice(0, chk.length, "Answer check: " + sc.verdict + (sc.knowledgeTopic ? " (" + sc.knowledgeTopic + ")" : ""));
      if (chk.length) bullets([lines(cap(chk.join("  "), LIM.check), W - 18, 9).join(" ")], { size: 9, color: sc.verdict === "Incorrect" ? RED : sc.verdict === "Partially correct" ? AMBER : GREEN });
    }

    // page numbers
    const n = doc.getNumberOfPages();
    for (let i = 1; i <= n; i++) { doc.setPage(i); font(8, "normal", GREY); doc.text(`Page ${i} of ${n}`, PW - M, PH - 24, { align: "right" }); doc.text("For interviewer review only", M, PH - 24); }
    doc.setProperties({ title: "Interview report - " + safe(d.candidate || "Candidate") + (SHORT ? "" : " (full)"), creator: "AI Interview Proctor" });
    return { doc, nonLatin };
  }
  root.ReportPDF = { generate };
})(typeof window !== "undefined" ? window : globalThis);
