"""v127: company settings, feedback engine, preparation kit and reminders (TalentFlow walkthrough).

Ported from CandidateLifecycleAI.jsx so the backend gives the same results:
  * structured feedback from interviewer hints (strengths / weaknesses / improvements /
    study topics / next-round tips) using the same topic knowledge base
  * interview preparation kit (format, topics, interviewers only when the company allows,
    setup checklist, company & role) - nothing is made up: missing info is "not provided"
  * reminder types with due time, first reminder lead time, repeat interval and max count
"""

from __future__ import annotations

import copy
import re
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from sqlalchemy.orm import Session

from app.models.recruit_extra import ApplicationRound, RecruitSettings

HOUR = timedelta(hours=1)

REMINDER_TYPES = {
    "assessment": ("Pending AI interview / test", "candidate"),
    "assignment": ("Assignment deadline", "candidate"),
    "interview": ("Upcoming interview", "candidate"),
    "documents": ("Onboarding documents pending", "candidate"),
    "offer": ("Offer awaiting response", "candidate"),
    "review": ("Application review pending", "recruiter"),
    "schedule": ("Interview not scheduled", "recruiter"),
    "feedback": ("Interviewer feedback pending", "recruiter"),
    "advance": ("Update status / move to next round", "recruiter"),
}
FIXED_DUE = {"assignment", "interview"}

DEFAULTS = {
    "autopilot": False,          # AI moves candidates through AI-run rounds when they pass
    "notify_email": True,        # candidate e-mails for this company (in-app always on)
    "careers_page": False,       # open jobs visible to candidates in the portal "Apply" tab
    "reminders": {
        "enabled": True,
        "types": {
            "assessment": {"on": True, "due_after": 72, "lead": 24, "every": 24, "max": 3},
            "assignment": {"on": True, "lead": 24, "every": 12, "max": 3},
            "interview": {"on": True, "lead": 24, "every": 23, "max": 2},
            "documents": {"on": True, "due_after": 72, "lead": 48, "every": 24, "max": 3},
            "offer": {"on": True, "due_after": 72, "lead": 48, "every": 24, "max": 3},
            "review": {"on": True, "due_after": 24, "lead": 0, "every": 24, "max": 3},
            "schedule": {"on": True, "due_after": 24, "lead": 0, "every": 24, "max": 3},
            "feedback": {"on": True, "due_after": 24, "lead": 0, "every": 24, "max": 3},
            "advance": {"on": True, "due_after": 24, "lead": 0, "every": 24, "max": 3},
        },
    },
    "prep": {"about": "", "share_interviewers": False, "interviewers": [], "jobs": {}},
    "welcome_kit": "Welcome to the team! Your laptop and access will be ready on Day 1. "
                   "Your buddy will reach out before you join.",
    "day1_plan": "10:00 Welcome and introductions\n11:00 Laptop and accounts setup\n"
                 "14:00 Meet your team and buddy\n16:00 Plan for your first week",
}


def _merge(base, over):
    out = copy.deepcopy(base)
    for k, v in (over or {}).items():
        out[k] = _merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


def settings_for(db: Session, company_id) -> dict:
    row = db.query(RecruitSettings).filter(RecruitSettings.company_id == company_id).first()
    return _merge(DEFAULTS, row.data if row else {})


def save_settings(db: Session, company_id, data: dict) -> dict:
    row = db.query(RecruitSettings).filter(RecruitSettings.company_id == company_id).first()
    if row is None:
        row = RecruitSettings(company_id=company_id, data={})
        db.add(row)
    row.data = _merge(row.data or {}, data)
    db.flush()
    return settings_for(db, company_id)


def validate_settings(s: dict) -> str | None:
    for k in ("autopilot", "notify_email", "careers_page"):
        if k in s and not isinstance(s[k], bool):
            return f"{k.replace('_', ' ')} must be on or off."
    rem = s.get("reminders")
    if rem is not None:
        if not isinstance(rem.get("enabled", True), bool):
            return "Turn automatic reminders on or off."
        for k, cfg in (rem.get("types") or {}).items():
            if k not in REMINDER_TYPES:
                return f'Unknown reminder type "{k}".'
            label = REMINDER_TYPES[k][0]
            num = lambda v, m: isinstance(v, (int, float)) and 0 <= v <= m  # noqa: E731
            if not isinstance(cfg.get("on"), bool):
                return f"{label}: choose on or off."
            if k not in FIXED_DUE and not num(cfg.get("due_after"), 2160):
                return f"{label}: due time must be 0-2160 hours."
            if not num(cfg.get("lead"), 720) or not num(cfg.get("every"), 720):
                return f"{label}: reminder times must be 0-720 hours."
            if not (isinstance(cfg.get("max"), int) and 1 <= cfg["max"] <= 10):
                return f"{label}: maximum reminders must be 1-10."
    prep = s.get("prep")
    if prep is not None:
        if len(prep.get("about") or "") > 2000:
            return "The company overview must be 2000 characters or fewer."
        if not isinstance(prep.get("share_interviewers", False), bool):
            return "Choose whether interviewer details can be shared."
        ivs = prep.get("interviewers") or []
        if len(ivs) > 30:
            return "Add up to 30 interviewers."
        seen = set()
        for iv in ivs:
            if not (iv.get("name") or "").strip():
                return "Each interviewer needs a name."
            e = (iv.get("email") or "").strip().lower()
            if not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", e):
                return f"Enter a valid email for {iv.get('name')}."
            if e in seen:
                return f"{e} is listed twice."
            seen.add(e)
            if len(iv.get("profile") or "") > 300 or len(iv.get("designation") or "") > 80:
                return "Interviewer designations are up to 80 and profiles up to 300 characters."
        for jid, d in (prep.get("jobs") or {}).items():
            for k in ("responsibilities", "qualifications"):
                items = d.get(k) or []
                if len(items) > 15 or any(not isinstance(x, str) or len(x) > 160 for x in items):
                    return "Up to 15 responsibilities / qualifications, 160 characters each."
            if len(d.get("info") or "") > 600:
                return "Important information must be 600 characters or fewer."
    for k in ("welcome_kit", "day1_plan"):
        if len(s.get(k) or "") > 3000:
            return "Welcome kit and Day-1 plan must be 3000 characters or fewer."
    return None


# ---------------------------------------------------------------- per-candidate rounds

def stages_with_extras(db: Session, base: list, application_id) -> list:
    """Job stages + rounds added for this one candidate (inserted after their 'after' stage)."""
    extras = (db.query(ApplicationRound).filter(ApplicationRound.application_id == application_id)
              .order_by(ApplicationRound.created_at).all())
    if not extras:
        return base
    out = list(base)
    for x in extras:
        st = SimpleNamespace(id=x.id, key=x.key, name=x.name, kind=x.kind, color="brand", position=0,
                             automation=x.automation or {}, job_id=None, extra=True)
        idx = next((i for i, s in enumerate(out) if s.key == x.after_key), None)
        if idx is None:
            idx = next((i - 1 for i, s in enumerate(out) if s.kind in ("offer", "onboarding", "hired")), len(out) - 2)
        out.insert(idx + 1, st)
    return out


# ---------------------------------------------------------------- knowledge base + feedback

KB = [
    (r"react hooks?|use(effect|state|memo|callback|ref)\b|\bhooks?\b", "React hooks",
     "Hooks control when components re-render and when side effects run; mistakes cause extra API calls, stale data and hard-to-find bugs.",
     ["useEffect dependencies and cleanup", "useState updates and batching", "When to use useMemo and useCallback"],
     "Build a search box that fetches as you type, with a debounce and request cancellation in the effect cleanup.",
     "Before writing an effect, say out loud when it should run and what it cleans up."),
    (r"javascript|\bjs\b|closures?|event loop|promises?|async|hoisting|\bscope\b", "JavaScript fundamentals",
     "Closures, scope and async behaviour sit underneath every framework, so gaps here show up everywhere.",
     ["Closures and lexical scope", "The event loop: microtasks and macrotasks", "Promises and async/await error handling"],
     "Solve daily 'predict the output' snippets: write your answer first, then run the code and explain any difference.",
     "When unsure about async code, walk through the order of execution step by step."),
    (r"typescript|generics", "TypeScript", "Types catch bugs early and make code easier to change safely.",
     ["Union and intersection types", "Generics", "Type narrowing"],
     "Convert a small JavaScript module to strict TypeScript without using 'any'.",
     "Explain the shape of your data before writing functions around it."),
    (r"html|css|flexbox|\bgrid\b|layout|responsive|semantic", "HTML and CSS",
     "Clean semantic markup and solid layout skills make interfaces accessible, maintainable and fast to build.",
     ["Flexbox vs Grid", "Semantic HTML elements", "Responsive design with media queries"],
     "Rebuild a real page layout from a screenshot using Grid for structure and Flexbox for components.",
     "Describe your layout plan (structure first, then styling) before coding."),
    (r"accessib|a11y|aria|contrast|screen reader", "Accessibility",
     "Accessible products work for everyone and are often a legal requirement.",
     ["WCAG contrast and text-size guidelines", "Keyboard navigation and focus states", "ARIA roles and labels"],
     "Use a page with only the keyboard and a screen reader, then fix every issue you find.",
     "Mention keyboard and screen-reader users when you describe a UI decision."),
    (r"performance|optimi[sz]|lazy load|bundle|re-?render", "Performance",
     "Slow apps lose users; knowing how to measure and fix performance is a core skill.",
     ["Measuring with browser DevTools and Lighthouse", "Code splitting and lazy loading", "Avoiding unnecessary re-renders"],
     "Profile an app, find its slowest interaction, fix it and measure the improvement.",
     "Always say how you would measure a performance problem before fixing it."),
    (r"testing|\btests?\b|jest|pytest|unit test|tdd", "Testing",
     "Tests let teams change code confidently and catch regressions early.",
     ["Unit vs integration tests", "Testing behaviour, not implementation", "Mocking external calls"],
     "Add tests for one existing feature, including an edge case and an error case.",
     "Mention how you would test your solution, even if not asked."),
    (r"\bapis?\b|\brest\b|\bhttp\b|endpoints?|idempoten|fastapi", "APIs and HTTP",
     "Well-designed APIs are predictable, safe to retry and easy for other teams to use.",
     ["HTTP methods and status codes", "Idempotency", "Pagination and error formats"],
     "Design and document a small REST API for a to-do app, including error responses.",
     "State the request, response and error cases when describing an API."),
    (r"\bsql\b|joins?|database|index(es|ing)?|quer(y|ies)|window functions?|transactions?|postgres", "SQL and databases",
     "Correct, efficient queries are central to reliable applications and analysis.",
     ["INNER vs LEFT JOIN", "Window functions (ROW_NUMBER, running totals)", "Indexes and transactions"],
     "Answer five business questions on a sample dataset using joins and at least one window function.",
     "Talk through the result you expect before writing the query."),
    (r"system design|scalab|architecture|cach(e|ing)|microservices?|kubernetes|docker", "System design",
     "Design choices decide whether a system stays fast and reliable as it grows.",
     ["Caching strategies and invalidation", "Load balancing and horizontal scaling", "Trade-offs between consistency and availability"],
     "Design a URL shortener end to end, then explain what breaks at 100x traffic.",
     "Start with requirements and scale, then propose the simplest design that meets them."),
    (r"data structures?|algorithms?|\bdsa\b|complexity|big o|recursion", "Data structures and algorithms",
     "They decide how fast and memory-efficient your solutions are.",
     ["Arrays, hash maps, stacks and queues", "Time and space complexity", "Recursion and common patterns (two pointers, sliding window)"],
     "Solve two problems a day, and state the complexity of each solution before coding.",
     "Explain a brute-force approach first, then improve it."),
    (r"machine learning|\bml\b|deep learning|model|pytorch|tensorflow|nlp", "Machine learning",
     "Good ML work depends on clean data, the right metric and honest evaluation.",
     ["Train / validation / test splits and leakage", "Choosing metrics (precision, recall, AUC)", "Bias-variance and regularisation"],
     "Take a public dataset, build a baseline, then improve it and explain which change helped and why.",
     "Always name the metric and the baseline before talking about model results."),
    (r"statistic|p-?value|hypothesis|regression|\bmean\b|median|a/b", "Statistics",
     "Sound statistics stop teams from making decisions on noise.",
     ["Mean vs median and outliers", "Hypothesis testing and p-values", "A/B test design"],
     "Analyse a public A/B test dataset and write a one-paragraph conclusion with caveats.",
     "Always mention the assumptions behind a statistical conclusion."),
    (r"excel|power bi|tableau|dashboards?|visuali[sz]", "Data visualisation and BI tools",
     "Clear dashboards turn analysis into decisions.",
     ["Choosing the right chart", "Pivot tables and calculated fields", "Dashboard layout for decision makers"],
     "Build a one-page dashboard that answers three specific business questions.",
     "Start from the question the dashboard must answer."),
    (r"figma|wireframe|prototyp|visual hierarchy|design system|usability|user research", "Product design practice",
     "Strong design practice makes products easier to use and faster to build.",
     ["Usability testing methods", "Visual hierarchy", "Working with design systems"],
     "Run a 5-person usability test on an existing flow and redesign the biggest problem you find.",
     "Explain the user problem before showing the solution."),
    (r"communicat|explain|articulat|clarity", "Communication",
     "Interviewers and teammates need to follow your reasoning, not just your answer.",
     ["The STAR method for examples", "Structuring an answer: point, reason, example", "Summarising technical ideas for non-experts"],
     "Record yourself answering three common questions in under two minutes each, then tighten each answer.",
     "Give the short answer first, then the detail."),
    (r"problem.solving|debug|logic|reasoning|analytical", "Problem solving",
     "Employers hire people who can break unclear problems into solvable steps.",
     ["Clarifying requirements and constraints", "Breaking problems into smaller steps", "Systematic debugging"],
     "For each practice problem, write the steps in plain language before solving it.",
     "Ask one clarifying question before you start solving."),
    (r"\bteam|collaborat|leadership|stakeholder|conflict", "Teamwork and collaboration",
     "Most work happens in teams; how you handle disagreement and ownership matters.",
     ["Giving and receiving feedback", "Handling disagreements with data", "Stakeholder communication"],
     "Prepare two STAR stories: one about a disagreement, one about leading without authority.",
     "Make your own role and the outcome explicit in team stories."),
    (r"culture|motivation|attitude|values|ownership", "Motivation and culture fit",
     "Teams look for people whose goals and ways of working match theirs.",
     ["The company's product and values", "Your career goals for the next 2-3 years", "Examples of ownership from your work"],
     "Write three sentences on why this role and company fit your goals, and practise saying them naturally.",
     "Connect your answers to the company's product and the role's responsibilities."),
    (r"\bnode|express|backend|server|django|flask", "Backend development",
     "Reliable services need good structure, error handling and observability.",
     ["Request handling and middleware", "Error handling and logging", "Authentication basics"],
     "Build a small API with validation, error handling and logging, then add tests.",
     "Mention error cases and monitoring when describing a service."),
    (r"python|pandas", "Python", "Python is widely used for scripting, data work and services.",
     ["Data structures and comprehensions", "pandas for data cleaning", "Writing readable, tested functions"],
     "Clean a messy CSV with pandas and document each transformation.",
     "Explain why you chose each data structure."),
    (r"\bjava\b|spring", "Java", "Java powers many large production systems.",
     ["Collections and generics", "Concurrency basics", "Spring dependency injection"],
     "Build a small Spring Boot service with one entity, validation and tests.",
     "Discuss thread safety when shared state is involved."),
]
KB = [dict(re=re.compile(a, re.I), name=b, why=c, study=d, practice=e, tip=f) for a, b, c, d, e, f in KB]
NEG = re.compile(r"\b(weak|poor|lacks?|lacking|needs?|improve(ment)?|struggl\w*|slow|unclear|missed|confus\w*|limited|basic|gaps?|nervous|incorrect|wrong|not (good|clear|able|sure|confident))\b", re.I)
POS = re.compile(r"\b(good|great|strong|excellent|solid|clear|confident|well|quick|fast|impressive|deep|thorough|structured)\b", re.I)
SUBJ = re.compile(r"^\s*(very |really )?(weak|poor|good|great|strong|excellent|solid|lacks?|lacking|needs?( some)?( improvement)?|improve|struggled|limited|basic)\s*((in|at|with|on|of)\s+)?((understanding|knowledge|grasp|skills?) (of|in)\s+)?", re.I)


def find_topic(text):
    return next((k for k in KB if k["re"].search(text or "")), None)


def cap(s):
    return s[:1].upper() + s[1:] if s else s


def validate_hints(hints: list) -> str | None:
    if not hints:
        return "Add at least one hint about the candidate's performance."
    if len(hints) > 8:
        return "Use at most 8 hints."
    if any(len(h.strip()) < 3 for h in hints):
        return "Each hint needs at least 3 characters."
    if any(len(h) > 160 for h in hints):
        return "Keep each hint short (160 characters or fewer)."
    if len({h.strip().lower() for h in hints}) != len(hints):
        return "Each hint should be different."
    return None


def feedback_from_hints(hints: list, round_name: str, score: int | None = None) -> dict:
    out = {"strengths": [], "weaknesses": [], "improvements": [], "study_topics": [], "next_round_tips": [], "basis": []}
    if score is not None:
        out["basis"].append(f"Round score {score}/100")
    out["basis"].append(f"{len(hints)} interviewer hint{'s' if len(hints) > 1 else ''}")

    def guide(topic, label, reason):
        if topic:
            if not any(x["area"] == topic["name"] for x in out["improvements"]):
                out["improvements"].append({"area": topic["name"], "why_it_matters": topic["why"], "practice": topic["practice"]})
            for s in topic["study"]:
                if not any(x["topic"] == s for x in out["study_topics"]):
                    out["study_topics"].append({"topic": s, "reason": reason})
            if not any(x["tip"] == topic["tip"] for x in out["next_round_tips"]):
                out["next_round_tips"].append({"tip": topic["tip"]})
        else:
            out["improvements"].append({"area": cap(label), "why_it_matters": "It was called out in this round, so expect it to come up again.",
                                        "practice": f"Review the fundamentals of {label} and practise explaining them with a short example."})
            out["study_topics"].append({"topic": cap(label), "reason": reason})

    for h in hints:
        h = h.strip()
        subject = SUBJ.sub("", h).rstrip(".").strip() or h
        topic = find_topic(h) or find_topic(subject)
        name = topic["name"] if topic else cap(subject)
        if NEG.search(h):
            out["weaknesses"].append({"point": name, "detail": f'Your interviewer noted "{h}". {topic["why"] if topic else ""}'.strip()})
            guide(topic, subject, f"Flagged in your {round_name}.")
        elif POS.search(h):
            out["strengths"].append({"point": name, "detail": f'Your interviewer highlighted "{h}". '
                                     + ("This is a valuable foundation for the role, so keep building on it." if topic else "Keep using this strength in the next rounds.")})
        else:
            out["weaknesses"].append({"point": name, "detail": f'Your interviewer noted: "{h}".'})
            guide(topic, subject, f"Mentioned in your {round_name}.")
    if out["strengths"]:
        out["next_round_tips"].append({"tip": f"Lead with your strength in {' and '.join(s['point'] for s in out['strengths'])} when you give examples."})
    return out


def feedback_text(fb: dict) -> str:
    lines = []
    for key, title, fmt in (("strengths", "Strengths", lambda x: f"- {x['point']}: {x['detail']}"),
                            ("weaknesses", "Weaknesses", lambda x: f"- {x['point']}: {x['detail']}"),
                            ("improvements", "Areas for improvement", lambda x: f"- {x['area']}: {x['why_it_matters']} How to practise: {x['practice']}"),
                            ("study_topics", "Study topics", lambda x: f"- {x['topic']} ({x['reason']})"),
                            ("next_round_tips", "Tips for the next round", lambda x: f"- {x['tip']}")):
        if fb.get(key):
            lines += ["", title] + [fmt(x) for x in fb[key]]
    return "\n".join(lines).strip()


# ---------------------------------------------------------------- preparation kit

def prep_style(stage) -> str:
    if stage is None:
        return "general"
    if stage.kind == "ai_interview":
        return "behavioural"
    if stage.kind == "assignment":
        return "technical"
    if stage.kind in ("applied", "screening"):
        return "screening"
    if re.search(r"\bhr\b|culture|people|manag|fit|leadership|founder", stage.name, re.I):
        return "behavioural"
    if re.search(r"tech|cod|pair|system|design|engineer|case|assess|skill", stage.name, re.I):
        return "technical"
    return "general"


def build_prep_kit(*, stage, status, job, company, settings: dict, schedule=None, assignment=None) -> dict:
    prep = settings.get("prep") or {}
    jobcfg = (prep.get("jobs") or {}).get(str(job.id)) or {}
    style = prep_style(stage)
    ai = stage is not None and stage.kind in ("ai_interview", "assignment")
    mode_name = {"google_meet": "Google Meet", "zoom": "Zoom", "teams": "Microsoft Teams", "phone": "Phone call",
                 "in_person": "In person"}.get(getattr(schedule, "mode", None))
    start = getattr(schedule, "start_at", None)
    fmt = {
        "type": stage.name if stage else "", "category": "AI-conducted" if ai else "With the hiring team",
        "mode": ("Online · done automatically" if style == "screening" else "Online · AI interview" if stage and stage.kind == "ai_interview"
                 else "Online · take-home assignment" if stage and stage.kind == "assignment" else (f"Online · {mode_name}" if mode_name and mode_name not in ("Phone call", "In person") else mode_name)),
        "duration": ("No time needed from you" if style == "screening" else f"{schedule.duration_min} minutes" if schedule and schedule.start_at else None),
        "when": (start.isoformat() if start else (assignment.due_at.isoformat() if assignment and assignment.due_at else None)),
        "link": getattr(schedule, "meeting_link", None) if status == "current" else None,
        "location": getattr(schedule, "location", None),
    }
    listed = list(job.required_skills or [])
    resp = jobcfg.get("responsibilities") or [x.strip("-• ").strip() for x in (job.description or "").splitlines() if x.strip()][:6]
    topics = {"style": style, "skills": [], "focus": [], "general": []}
    if style == "screening":
        topics["focus"].append("No preparation needed: your resume is reviewed. Make sure it shows your most relevant skills and results.")
    if style in ("technical", "general"):
        topics["skills"] = [{"name": s, "study": (find_topic(s) or {}).get("study", [])} for s in (listed[:3] if style == "general" else listed)]
        for x in resp[:4]:
            topics["focus"].append(f"Be ready to discuss how you would: {x[:1].lower() + x[1:]}")
        if stage and stage.kind == "assignment":
            topics["focus"].append("Read the brief twice, keep the solution focused, and include a short note explaining your choices.")
    if style in ("behavioural", "general"):
        for n in ("Communication", "Teamwork and collaboration", "Motivation and culture fit"):
            k = next(x for x in KB if x["name"] == n)
            topics["general"].append({"name": k["name"], "study": k["study"]})
        topics["focus"].append("Prepare 2-3 short stories from your own work using the STAR method (situation, task, action, result).")
        topics["focus"].append(f"Be ready to explain why you want the {job.title} role at {company.name}.")
        if stage and stage.kind == "ai_interview":
            topics["focus"].append("Answer the question directly first, then give one concrete example. Answers are scored on correct concepts, relevance and clarity, not length.")

    people, note = [], None
    if stage and stage.kind == "ai_interview":
        note = "AI interviewer: asks the questions and scores your answers."
    elif ai or style == "screening":
        note = "Reviewed by the hiring team; no live interviewer."
    elif not prep.get("share_interviewers"):
        note = f"{company.name} doesn't share interviewer details before the interview."
    elif schedule is None:
        note = "Shared once your interview is scheduled."
    else:
        d = {(x.get("email") or "").lower(): x for x in prep.get("interviewers") or []}
        people = [{"name": d[e]["name"], "designation": d[e].get("designation"), "profile": d[e].get("profile")}
                  for e in (schedule.interviewers or []) if e.lower() in d]
        unknown = len(schedule.interviewers or []) - len(people)
        note = ("Interviewers haven't been confirmed yet." if not schedule.interviewers
                else f"{unknown} more interviewer{'s' if unknown > 1 else ''}; details not provided." if unknown > 0 else None)

    checklist = []
    add = lambda label, detail: checklist.append({"label": label, "detail": detail})  # noqa: E731
    if style == "screening" or status in ("completed", "closed"):
        pass
    elif stage and stage.kind == "assignment":
        add("Laptop or desktop with your usual tools", "Set up the language, editor and tools you'll use before you start.")
        add("Read the assignment brief fully", "Note the requirements, the format and how to submit.")
        add("Block time before the due date", "Plan to finish a day early so you can review your work.")
    elif getattr(schedule, "mode", None) == "in_person":
        add("Carry a government ID and a copy of your resume", "Reception may ask for ID.")
        add("Reach 10 minutes early", schedule.location or "The address is in your invitation.")
    else:
        add("Stable internet connection", "Use a wired connection or sit close to your router, and pause downloads and streaming.")
        add("Laptop or desktop ready", "Charged or plugged in. Phones aren't recommended.")
        add("Working webcam and microphone", "Test them beforehand and allow camera and microphone access in your browser.")
        add("Browser", "Google Meet runs in the browser (latest Chrome, Edge, Firefox or Safari)." if mode_name == "Google Meet"
            else "Use the Microsoft Teams app, or the latest Edge or Chrome." if mode_name == "Microsoft Teams"
            else "Use the latest Chrome or Edge. Allow camera, microphone and screen access when asked." if ai
            else "Use an up-to-date browser. The meeting app is confirmed when the interview is scheduled.")
        add("Quiet, well-lit room", "Face a light source, and avoid background noise and interruptions.")
        if stage and stage.kind == "ai_interview":
            add("ID card ready", "The AI interview checks your ID and face before it starts. Keep your face visible and stay on the interview tab.")
        if schedule and schedule.meeting_link:
            add("Join 5 minutes early", "So you can fix any audio or video issues before the start.")
    return {
        "round": stage.name if stage else "", "status": status, "format": fmt, "topics": topics,
        "interviewers": {"people": people, "note": note}, "checklist": checklist,
        "company": {"name": company.name, "industry": company.industry, "about": (prep.get("about") or "").strip() or None,
                    "role": job.title, "location": job.location, "experience": job.experience_required,
                    "responsibilities": resp, "skills": listed, "qualifications": jobcfg.get("qualifications") or [],
                    "info": (jobcfg.get("info") or "").strip() or None},
    }


_ = (datetime, timezone, HOUR)
