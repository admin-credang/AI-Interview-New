// v50: "is this answer worded like ChatGPT / an AI / a web page?"  Pure functions, no DOM, unit-tested.
// The page cannot see a ChatGPT window; it can only hear HOW the answer is worded and how it is delivered.
// Real speech is messy (fillers, restarts, "I think", short sentences). AI text read aloud is polished: stock phrases ("plays a crucial role",
// "in summary", "key features include"), numbered structure (firstly / secondly / thirdly), even sentence lengths, no hesitation, no personal experience.
// These are INDICATORS for the interviewer, never proof.
(function (root) {
  "use strict";
  // stock phrases that AI answers use and people almost never say in a spoken interview
  const STOCK = [
    ["in summary|to summari[sz]e|in conclusion|in essence|overall,? (python|it|this)", "closing summary phrase"],
    ["key (features?|points?|differences?|advantages?|benefits?|characteristics|aspects|components|concepts?)( include| are)?", "\"key features / points\" wording"],
    ["plays? an? (crucial|vital|important|key|significant|pivotal) role", "\"plays a crucial role\""],
    ["a wide (range|variety|array) of", "\"a wide range of\""],
    ["(it|this) is (important|worth|essential|crucial) to (note|mention|understand|remember)", "\"it is important to note\""],
    ["(is|are) (widely|commonly|extensively|broadly) (used|adopted|utili[sz]ed|regarded|known)", "\"widely used\" style"],
    ["(making|makes|make) it (an? )?(ideal|ideally|highly|particularly|well|easy|easier|suitable|powerful|popular|versatile|efficient|flexible)", "\"making it ideal / easy\""],
    ["(enabling|allowing|ensuring|facilitating|empowering) (developers|users|data scientists|analysts|organi[sz]ations|businesses|teams)", "\"enabling developers\" style"],
    ["let'?s break (it|this) down|here'?s? (a|an|the) (breakdown|overview|summary)|here are (some|the|a few)", "chat-assistant opening"],
    ["on the other hand|in contrast,|conversely|as a result,|in addition,|additionally|furthermore|moreover|consequently", "formal connector"],
    ["(powerful|robust|versatile|comprehensive|seamless|scalable|efficient) (and|,) (powerful|robust|versatile|comprehensive|seamless|scalable|efficient|flexible|easy|readable|simple)", "paired adjectives (\"powerful and versatile\")"],
    ["(rich|vast|extensive|robust) (ecosystem|set|suite|collection|library|libraries) of", "\"vast ecosystem of\""],
    ["(a )?(variety|multitude|plethora|myriad) of", "\"plethora / myriad of\""],
    ["(real[- ]world) (applications?|scenarios?|use cases?)", "\"real-world applications\""]
  ].map(([re, label]) => [new RegExp("\\b(?:" + re + ")", "i"), label]);
  // v51: TEXTBOOK / ChatGPT definition phrases. People who learned the topic also say some of these, so each one weighs less than a stock AI phrase,
  // and the whole wording score is scaled by HOW it was spoken (fluent and smooth = read out; hesitant = recalled from memory).
  // Patterns are loose on purpose: speech recognition writes "interpreted" as "interpret", "explicitly programmed" as "explicit", etc.
  const TEXTBOOK = [
    ["high[- ]level,? (and )?(interpret|general[- ]purpose|object[- ]oriented|programming)|interpret(ed)?,? (and )?(object[- ]oriented|high[- ]level|dynamically)|general[- ]purpose,? (and )?(high|interpret|programming)", "language definition (high-level / interpreted / object-oriented)"],
    ["easy to (learn|read|use|understand)|(simple|clean|readable|easy) (and (readable|clean|simple) )?syntax", "\"easy to learn, simple syntax\""],
    ["without (being )?explicit(ly)?( programmed)?", "\"without being explicitly programmed\""],
    ["(branch|subset|field) of (ai|a i|artificial intelligence|computer science)", "\"a branch of AI\""],
    ["learns? from (the )?(data|experience)|(make|makes|making) predictions", "\"learn from data, make predictions\""],
    ["(useful|valuable|actionable|meaningful|hidden|key) (insights?|patterns?)", "\"useful insights\""],
    ["(better|informed|data[- ]driven|smarter|business) decisions?", "\"make better decisions\""],
    ["structured (and|or) (semi[- ]structured |un)?structured|unstructured data", "\"structured and unstructured data\""],
    ["unseen data|new,? unseen|training data too well|performs? well on (the )?training", "overfitting textbook definition"],
    ["relation(al)? database|(store|manage|retrieve|manipulate|query)[a-z]*,? (and )?(manage|retrieve|manipulate|query|update|store)[a-z]* (data|the data)", "\"store, manage and manipulate data\""],
    ["(collect|clean|process|analy[sz]|interpret|visuali[sz]|transform)[a-z]*,? (and )?(collect|clean|process|analy[sz]|interpret|visuali[sz]|transform)[a-z]*,? (and )?(collect|clean|process|analy[sz]|interpret|visuali[sz]|transform)", "process list (collecting, cleaning, analysing, interpreting)"],
    ["(is|are) (a|an|the) (process|technique|method|practice|set|collection) of|refers to|is defined as|stands for", "dictionary-style \"is the process of / refers to\""],
    ["(statistics|mathematics|maths),? (programming|computer science)|(programming|computer science),? (and )?(statistics|domain knowledge)", "\"statistics, programming and domain knowledge\""]
  ].map(([re, label]) => [new RegExp("\\b(?:" + re + ")", "i"), label]);
  const ORD = /\b(first(ly)?|second(ly)?|third(ly)?|fourth(ly)?|finally|lastly|next|then)\b[,:]?/gi;
  const PERSONAL = /\b(i|my|me|we|our|i'm|i've|i'll|in my (project|experience|work)|i used|i have|i worked|i did)\b/i;
  const sentences = (t) => (String(t || "").match(/[^.?!]+[.?!]*/g) || []).map((s) => s.trim()).filter((s) => s.split(/\s+/).length >= 3);
  // 3+ items in one breath: "data science, machine learning, web development" / "Excel, SQL, Power BI and Tableau"
  const listCount = (t) => (t.match(/\b[a-z][\w-]*( [\w-]+){0,3}, [\w-]+( [\w-]+){0,3},? (and|or|,) [\w-]+/gi) || []).length;


  // ---- v56: SPOKEN vs WRITTEN style. People speaking their own answer make small slips: a word said twice ("learn learn"),
  // a phrase restarted ("the data, the data"), "sorry", "I mean", broken grammar ("you was", "the both"), a sentence left hanging.
  // An answer READ from ChatGPT / notes comes out as complete, grammatical, formal sentences with no slips.
  const FILLER = /\b(um+|uh+|er+|hmm+|ah+|you know|i mean|basically|what i mean|let me (think|say|tell)|sorry|no wait|okay so|ok so)\b/gi;
  const GRAMMAR = /\b(you was|we was|they was|it are|he are|she are|i is|we is|they is|is are|are is|the both|a the|the a|a an|an a|more better|most best|does not has|did not had|can able|is having)\b|\ban (?![aeiou])[bcdfgjklmnpqrstvwxyz]\w+|\ba (?=[aeiou]\w{2,})/gi;
  const FORMAL = /\b(which|whereby|wherein|such as|including|e\.?g\.?|i\.?e\.?|in order to|due to|thereby|hence|thus|therefore|however|whereas|furthermore|moreover|additionally|in addition|as a result|consequently|is (used|called|known|defined|considered|referred) (to|as)|are (used|called|known|defined) (to|as)|(enables|allows|helps|ensures|provides) (computers|users|us|developers|the model|systems|organi[sz]ations|businesses)|(that|which) (enables|allows|helps|involves|uses|combines|focuses|refers))\b/gi;
  function speechStyle(text) {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    const W = t.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean), n = W.length;
    const out = { style: "UNKNOWN", slips: 0, slipRate: 0, formal: 0, formalRate: 0, examples: [], words: n };
    if (n < 20) return out;
    const ex = [];
    // word said twice in a row ("learn learn", "or or") - not numbers / "that that"
    let rep = 0;
    for (let i = 1; i < n; i++) if (W[i] === W[i - 1] && W[i].length > 1 && !/^\d+$/.test(W[i]) && W[i] !== "that" && W[i] !== "had") { rep++; if (ex.length < 3) ex.push(`"${W[i]} ${W[i]}"`); }
    // a 2-4 word phrase restarted right away ("the data the data", "fails to generalize the fails to generalize", "both the both")
    let restart = 0;
    for (let k = 4; k >= 2; k--) for (let i = 0; i + 2 * k <= n + 1; i++) {
      const a = W.slice(i, i + k).join(" ");
      for (const gap of [k, k + 1]) { const b = W.slice(i + gap, i + gap + k).join(" "); if (b === a && a.split(" ").some((w) => w.length > 2)) { restart++; if (ex.length < 3) ex.push(`"${a} ... ${a}"`); i += gap + k - 1; break; } }
    }
    const fill = (t.match(FILLER) || []).length, gram = (t.match(GRAMMAR) || []).length;
    if (fill && ex.length < 3) ex.push(`"${(t.match(FILLER) || [""])[0].toLowerCase()}"`);
    if (gram && ex.length < 3) ex.push(`"${(t.match(GRAMMAR) || [""])[0].toLowerCase()}"`);
    // a sentence left hanging ("... and.", "... to the.", "Sorry, what is")
    const hang = (t.match(/[^.?!]*\b(and|or|the|to|of|is|a|an|what is)\s*[.?!]/gi) || []).length;
    out.slips = rep + restart + fill + gram + hang;
    out.slipRate = Math.round(out.slips / n * 1000) / 10;
    out.formal = (t.match(FORMAL) || []).length;
    out.formalRate = Math.round(out.formal / n * 1000) / 10;
    out.examples = ex;
    out.style = out.slipRate >= 6 || (out.slips >= 4 && out.slipRate >= 4.5) ? "SPOKEN"
      : out.slipRate <= 2.5 && (out.formal >= 2 || out.formalRate >= 4) ? "WRITTEN" : "MIXED";
    return out;
  }


  // ---- v57: ANSWER STRUCTURE check, from the answer text ONLY (what the interviewer asked for):
  // a perfectly structured answer (definition sentence, "first / second / finally", lists, formal linking words, textbook phrases,
  // complete sentences, a closing example / summary) = looks READ from ChatGPT / notes;
  // an unstructured, natural answer (own words, "I / my", restarts, fillers, broken sentences) = looks like the candidate's own speech.
  const DEF_OPEN = /^(\s*(so|okay|ok|yes|sorry|well)[, ]+)?[a-z][\w\s-]{0,40}? (is|are|refers to|means) (a|an|the|basically a|one of the|used|when|where|defined)\b/i;
  const INTRO = /\b(the )?(main|common|basic|key|different|various|important|major|built.?in|core) (\w+[ -]){0,4}(are|include|includes)\b|\bthere are (two|three|four|five|six|\d+) (main |major |different |basic )?(types|kinds|ways|types of|categories)\b|\bcan be (classified|categori[sz]ed|divided|grouped) into\b/i;
  const USED_FOR = /\b(is|are) (mainly |mostly |generally |typically |commonly )?used (for|to|when|in)\b|\b(i|we|you) (would |can |should )?use (it|them|a|an|the|this)?\s?[\w-]* (when|for|to|if)\b/gi;
  const OWN_EXP = /\b(in|for|on) (my|our) (last |previous |final year |college |current )?(project|company|internship|team|work|job|experience)\b|\b(i|we) (built|worked|did|had|faced|implemented|developed|created|fixed|tried|wrote|learned|learnt)\b|\bhonestly\b|\bi (don't|do not|didn't|have not|haven't) (know|remember|used?)\b/i;
  const GPT_PHRASES = [/allows? (duplicate|duplicates|multiple|us to|developers to)/i, /ordered,? (and )?(im)?mutable/i, /(im)?mutable,? (and )?ordered/i, /collection of (unique|key|items|elements)/i, /key(-| and | )value pairs?/i,
    /without blocking/i, /(achieve|true) parallel/i, /make progress (concurrently|simultaneously)/i, /(i\/o|cpu)[ -]bound/i, /single (line|expression)|anonymous function/i, /(improve|ensure)s? (data )?(integrity|performance|readability|efficiency)/i,
    /reduce (redundancy|complexity|overfitting)/i, /(fast|quick|efficient) (lookup|access|retrieval)/i, /(remain|stay)s? unchanged/i, /(real.world|large.scale) (problems|applications|data)/i, /widely used/i, /(helps?|used) to (identify|store|handle|achieve|organi[sz]e|represent)/i];
  const CLOSER = /\b(for example|for instance|e\.?g\.?|in summary|in conclusion|overall|in short|to conclude|example in)\b/i;
  function answerStructure(text, opts) {
    const o = opts || {};
    // v68: a request to the INTERVIEWER at the end ("Sorry, can you repeat that question?") is not part of the answer
    const t = String(text || "").replace(/\s+/g, " ").trim().replace(/(\s*(sorry,?|okay,?|ok,?)?\s*(can|could) you (please )?repeat (that|the|your)? ?(question)?\??\.?|\s*see (ya|you)\.?)+\s*$/i, "").trim();
    const W = t ? t.split(/\s+/) : [], n = W.length;
    const out = { level: "UNKNOWN", score: 0, structured: [], natural: [] };
    if (n < 15) return out;
    const S = sentences(t), lens = S.map((x) => x.split(/\s+/).length), mean = lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length);
    const sp = speechStyle(t);
    let p = 0;
    const add = (v, why) => { p += v; out.structured.push(why); };
    let natPts = 0;
    const sub = (v, why) => { p -= v; natPts += v; out.natural.push(why); };
    if (DEF_OPEN.test(t)) add(20, "starts with a definition sentence (\"X is a ... that ...\")");
    const defs = (t.match(/\b[a-z]+ (is|are) (the|a|an) /gi) || []).length; if (defs >= 3) add(15, `${defs} parallel definitions ("X is the ..., Y is the ..., Z is the ...")`);
    const ord = new Set((t.match(ORD) || []).map((x) => x.toLowerCase().replace(/[^a-z]/g, "").replace(/ly$/, ""))).size;
    if (ord >= 2) add(Math.min(25, 10 * ord), `numbered points (${ord} markers: first / second / finally)`);
    const lists = listCount(t); if (lists) add(Math.min(20, 10 * lists), `${lists} list(s) of 3+ items`);
    const formal = (t.match(FORMAL) || []).length; if (formal) add(Math.min(24, 8 * formal), `${formal} formal linking word(s) (which / such as / in addition / is used to)`);
    const book = TEXTBOOK.filter(([re]) => re.test(t)).length + STOCK.filter(([re]) => re.test(t)).length;
    if (book) add(Math.min(24, 8 * book), `${book} textbook / ChatGPT phrase(s)`);
    if (S.length >= 2 && mean >= 12 && mean <= 32) add(10, `complete sentences (about ${Math.round(mean)} words each)`);
    if (CLOSER.test(t)) add(8, "ends with an example / summary like a written answer");
    // v65: more ChatGPT / notes skeletons that survive speech-recognition errors
    if (INTRO.test(t)) add(15, "opens by listing the categories (\"the main X are A, B, C and D\" / \"there are 3 types\")");
    const usedFor = (t.match(USED_FOR) || []).length; if (usedFor >= 2) add(Math.min(18, 7 * usedFor), `${usedFor} parallel "X is used for / I use X when ..." sentences (one per item, like notes)`);
    const egs = (t.match(/\b(such as|for example|for instance|e\.?g\.?|like a|like the)\b/gi) || []).length; if (egs >= 2) add(Math.min(12, 4 * egs), `${egs} example markers ("such as ...") one after another`);
    const gpt = GPT_PHRASES.filter((re) => re.test(t)).length; if (gpt) add(Math.min(24, 8 * gpt), `${gpt} ChatGPT-style technical phrase(s) (e.g. "allows duplicate values", "without blocking the main thread")`);
    // own wording: only REAL experience counts ("in my project", "I built", "we had"); "I use a tuple when ..." is how ChatGPT answers "when would you use each"
    // v68: speech recognition turns read text into "I was ...", "my plan" - only REAL experience counts as own wording now
    const realPersonal = OWN_EXP.test(t) || (!o.garbled && PERSONAL.test(t.replace(/\b(i|we) (would |can |usually |mostly |generally )?(use|handle|prefer|choose|need|go with)\b/gi, " ")));
    if (realPersonal) sub(OWN_EXP.test(t) ? 18 : 6, OWN_EXP.test(t) ? "own experience (my project / I built / we had)" : "own wording (I / my / we)");
    const fill = (t.match(FILLER) || []).length;
    if (fill) sub(Math.min(24, 8 * fill), `${fill} filler / self-correction(s) ("sorry", "I mean", "basically")`);
    const restarts = sp.examples.filter((e) => e.includes("...")).length;
    if (restarts) sub(Math.min(24, 12 * restarts), `${restarts} restarted phrase(s) (${sp.examples.filter((e) => e.includes("...")).slice(0, 2).join(", ")})`);
    const reps = sp.examples.filter((e) => !e.includes("...") && /^"(\w+) \1"$/.test(e)).length;
    if (reps) sub(Math.min(12, 6 * reps), `${reps} word(s) said twice`);
    const gram = (t.match(GRAMMAR) || []).length; if (gram) sub(Math.min(16, 8 * gram), `${gram} grammar slip(s)`);
    const frag = lens.filter((l) => l <= 3).length + (t.match(/[^.?!]*\b(and|or|the|to|of|what is)\s*[.?!]?$/i) ? 1 : 0);
    if (frag) sub(Math.min(16, 8 * frag), `${frag} broken / unfinished sentence(s)`);
    // v65: a long answer with NO slip at all (no filler, restart, repeat, grammar slip) and no own experience = clean written text
    if (n >= 25 && !fill && !restarts && !reps && !gram && !realPersonal) add(10, "no slip at all in a long answer (no um / restart / repeat)");
    // v65: a strong written skeleton (4+ structure signs) is not cancelled by speech-recognition junk (repeated / garbled words):
    // the slips then take away at most 25 points
    // v68 (Janani 34, every answer read from a mobile): the answer says the TEXTBOOK / ChatGPT definition (knowledge check: correct, most
    // key points) - reading keeps the content even when speech recognition garbles the words ("a cropping, a cropping", "to learn to learn")
    const tb = o.kn && o.kn.verdict === "Correct" && (o.kn.coverage || 0) >= 0.75 && n >= 15 && !OWN_EXP.test(t); // own project experience is not "the textbook"
    if (tb) add((o.kn.coverage || 0) >= 0.95 ? 22 : 16, `says the textbook definition (${Math.round((o.kn.coverage || 0) * 100)}% of the key points of "${o.kn.topic}")`);
    const plus = out.structured.length;
    if (plus >= 4 && natPts > 25) p += natPts - 25;
    // the slips of a textbook answer are mostly speech-recognition errors: they take away at most 15 points
    else if (tb && natPts > 15) p += natPts - 15;
    out.score = Math.max(0, Math.min(100, Math.round(p)));
    out.level = out.score >= 40 ? "STRUCTURED" : out.score <= 12 ? "NATURAL" : "MIXED";
    out.line = out.level === "STRUCTURED" ? `Perfectly structured answer (${out.score}/100): ${out.structured.slice(0, 3).join("; ")} - looks READ from ChatGPT / notes.`
      : out.level === "NATURAL" ? `Natural, unstructured answer (${out.score}/100): ${(out.natural.length ? out.natural : ["no written-style structure"]).slice(0, 3).join("; ")} - looks like own words.`
      : `Partly structured (${out.score}/100): ${out.structured.slice(0, 2).join("; ")}${out.natural.length ? "; but " + out.natural.slice(0, 2).join("; ") : ""}.`;
    return out;
  }

  const verdictOf = (level, eyes) => level === "HIGH" ? (eyes ? "LIKELY READING FROM AI (wording + eyes)" : "LIKELY READ FROM AI / WRITTEN TEXT") : level === "MEDIUM" ? (eyes ? "POSSIBLE AI TEXT (wording + eyes): review" : "POSSIBLE AI / PREPARED TEXT: review") : "Natural speech";
  /** one report line for the structure of an answer (what the interviewer can check by ear) */
  function structureLine(a) {
    const st = a && a.structure; if (!st) return "Too short (under 20 words) to judge the wording.";
    const sp = a.speech, styleTxt = sp && sp.style !== "UNKNOWN" ? ` Style: ${sp.style === "WRITTEN" ? "WRITTEN (no slips, formal sentences - read out?)" : sp.style === "SPOKEN" ? `SPOKEN (own words: ${sp.slips} slip(s)${sp.examples.length ? " e.g. " + sp.examples.slice(0, 2).join(", ") : ""})` : `mixed (${sp.slips} slip(s))`}.` : "";
    return styleTxt.trim() + " " + `${st.sentences} sentence(s), about ${st.avgLen} words each${st.even ? " (very even)" : ""}; ${st.ordinals ? st.ordinals + " numbered marker(s) (first / second / finally)" : "no numbered structure"}; ${st.lists ? st.lists + " list(s) of 3+ items in one breath; " : ""}${st.hesitations} hesitation(s); delivery ${st.delivery}; ${st.personal ? "personal wording present" : "no personal wording (I / my project)"}${st.defThenList ? "; definition followed by a \"key features\" list" : ""}.`;
  }
  /** text = the candidate's answer (speech recognised); fl = { words, hes, fluent, thinkMs, f0sd } (all optional) */
  function analyse(text, fl) {
    fl = fl || {}; const t = String(text || "").replace(/\s+/g, " ").trim(), words = t ? t.split(/\s+/).length : 0;
    const out = { points: 0, level: "LOW", strong: false, stock: [], textbook: [], notes: [], words, raw: 0, delivery: "n/a", recalled: false };
    if (words < 20) return out;
    const hes = fl.hes == null ? (t.match(/\b(um+|uh+|er+|hmm+|you know|i mean)\b/gi) || []).length : fl.hes;
    const stock = STOCK.filter(([re]) => re.test(t)).map(([, l]) => l); out.stock = stock;
    const book = TEXTBOOK.filter(([re]) => re.test(t)).map(([, l]) => l); out.textbook = book;
    const S = sentences(t), lens = S.map((s) => s.split(/\s+/).length), mean = lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length);
    const sd = Math.sqrt(lens.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, lens.length)), cv = mean ? sd / mean : 1;
    const ord = new Set((t.match(ORD) || []).map((x) => x.toLowerCase().replace(/[^a-z]/g, "").replace(/ly$/, ""))).size;
    const lists = listCount(t);
    // v51: delivery = HOW it was spoken. Hesitations per 100 words (speech recognition drops many "um"s, so 0 is not required any more).
    const hesRate = hes / words * 100, fluentV = fl.fluent == null ? 0.7 : fl.fluent;
    const delivery = fluentV >= 0.6 && hesRate <= 2.5 ? "smooth" : (fluentV < 0.45 || hesRate >= 5) ? "hesitant" : "mixed";
    const polished = delivery === "smooth" && words >= 40;
    const even = S.length >= 3 && mean >= 13 && mean <= 34 && cv < 0.38;
    let p = 0;
    if (stock.length) { p += Math.min(45, 15 * stock.length); out.notes.push(`${stock.length} stock AI phrase(s): ${stock.slice(0, 3).join("; ")}`); }
    if (book.length) { p += Math.min(36, 9 * book.length); out.notes.push(`${book.length} textbook / ChatGPT definition phrase(s): ${book.slice(0, 4).join("; ")}`); }
    if (lists && (stock.length + book.length) >= 2) { p += Math.min(10, 5 * lists); out.notes.push(`${lists} list(s) of 3+ items said in one breath`); }
    if (ord >= 3 && words >= 30) { p += 12; out.notes.push("numbered structure (first / second / third / finally) like a prepared list"); }
    if (even && polished) { p += 10; out.notes.push(`${S.length} sentences of almost the same length (${Math.round(mean)} words each) with no hesitation: written text read aloud?`); }
    if (polished && words >= 50 && !PERSONAL.test(t) && (stock.length + book.length)) { p += 6; out.notes.push("no personal wording (I / my / we / my project) in a long answer: generic definition"); }
    if (polished && (stock.length || book.length >= 2) && fl.thinkMs >= 5000) { p += 8; out.notes.push(`silent ${Math.round(fl.thinkMs / 1000)}s after the question, then a polished answer (typed / searched first?)`); }
    if (delivery !== "hesitant" && (stock.length || book.length >= 2) && fl.f0sd != null && fl.f0sd < 0.11) { p += 5; out.notes.push("flat, read-out voice"); }
    const sp = speechStyle(t); out.speech = sp;
    if (sp.style === "WRITTEN") { p += 14; out.notes.push(`written-style answer: complete, grammatical sentences with formal wording (${sp.formal} formal marker(s)) and ${sp.slips ? "only " + sp.slips : "no"} slip(s) or repeats - sounds read out`); }
    out.raw = Math.round(p);
    // the same textbook words spoken smoothly = read out; spoken with many pauses / restarts = recalled from memory (learned by heart)
    const mult = delivery === "smooth" ? 1 : delivery === "mixed" ? 0.7 : 0.4;
    if (delivery === "hesitant" && out.raw >= 20) { out.recalled = true; out.notes.push(`but it was spoken hesitantly (${hes} hesitation(s), fluency ${Math.round(fluentV * 100)}%): looks like a definition recalled from memory, not read`); }
    out.points = Math.min(90, Math.round(p * mult));
    if (sp.style === "SPOKEN") { out.points = Math.round(out.points * 0.75); /* speech-recognition errors also look like slips, so this only softens */ out.notes.push(`spoken style: ${sp.slips} slip(s) - repeats, restarts, "sorry", broken grammar (${sp.examples.join(", ")}) - sounds like the candidate's own words`); }
    const hits = stock.length + 0.6 * book.length;
    out.strong = delivery !== "hesitant" && sp.style !== "SPOKEN" && (stock.length >= 3 || (stock.length >= 2 && polished) || (stock.length >= 1 && ord >= 3 && polished) || (delivery === "smooth" && hits >= 3.4));
    out.level = out.points >= 45 || out.strong ? "HIGH" : out.points >= 25 ? "MEDIUM" : "LOW";
    out.delivery = delivery;
    out.structure = { sentences: S.length, avgLen: Math.round(mean), even, ordinals: ord, lists, hesitations: hes, personal: PERSONAL.test(t), polished, delivery: delivery + (fl.fluent != null ? " (fluency " + Math.round(fluentV * 100) + "%)" : ""), defThenList: /^[^.]{3,80}\b(is|are)\b[^.]{5,}\.\s*(key|the main|some of the|here)\b/i.test(t) };
    out.verdict = verdictOf(out.level);
    return out;
  }

  /** answers[] = [{ label, words, hes, fluent, ai }]. A candidate who hesitates everywhere and then speaks ONE polished answer changed style: good reason to review. */
  function styleJump(rows) {
    const r = (rows || []).filter((x) => x && x.words >= 20), out = [];
    if (r.length < 3) return out;
    const messy = (x) => (x.hes || 0) >= 1 || (x.fluent != null && x.fluent < 0.6);
    r.forEach((x, i) => {
      const others = r.filter((_, j) => j !== i); if (!others.length) return;
      const messyShare = others.filter(messy).length / others.length;
      if (!messy(x) && x.words >= 40 && messyShare >= 0.7 && x.ai && x.ai.points >= 15) out.push({ label: x.label, why: `${x.label}: smooth, polished wording while ${Math.round(messyShare * 100)}% of the other answers were hesitant (style jump)` });
      // v56: one answer in clean WRITTEN style while the candidate's other answers were full of slips (own speaking style)
      const styl = (y) => (y.ai && y.ai.speech && y.ai.speech.style) || "UNKNOWN";
      const spokenShare = others.filter((y) => styl(y) === "SPOKEN" || (styl(y) === "MIXED" && y.ai.speech.slipRate >= 3.5)).length / others.length;
      if (styl(x) === "WRITTEN" && spokenShare >= 0.6 && !out.some((o) => o.label === x.label)) out.push({ label: x.label, why: `${x.label}: complete, grammatical, formal sentences with no slips, while ${Math.round(spokenShare * 100)}% of the other answers had the candidate's usual repeats / broken grammar (style jump: read out?)` });
    });
    return out;
  }
  root.AiAnswer = { analyse, styleJump, verdictOf, structureLine, speechStyle, answerStructure, STOCK, TEXTBOOK };
  if (typeof module !== "undefined" && module.exports) module.exports = root.AiAnswer;
})(typeof window !== "undefined" ? window : globalThis);
