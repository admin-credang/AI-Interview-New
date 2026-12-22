"""Candidate lifecycle engine: pipeline, validation, AI steps, evaluation, reminders (pure functions)."""
from app.lifecycle import engine as lc

CLIENT = {
    "id": "acme", "name": "Acme", "notifyWhatsApp": True, "notifyEmail": True,
    "recruiter": {"name": "Riya", "email": "riya@acme.com", "phone": "+91 98765 43210"},
    "rounds": [
        {"id": "acme-screen", "label": "Resume screening", "kind": "ai", "passMark": 65, "remind": False},
        {"id": "acme-tech", "label": "Technical round", "kind": "human"},
        {"id": "acme-take", "label": "Take-home", "kind": "assignment", "passMark": 60},
    ],
}


def cand(**kw):
    base = {"id": "c1", "name": "Priya Raman", "role": "Frontend Engineer", "clientId": "acme",
            "stageId": "applied", "status": "active", "scores": {}, "history": [], "addedRounds": []}
    return {**base, **kw}


def test_pipeline_is_applied_rounds_offer_onboarding():
    assert lc.pipeline_for(cand(), CLIENT) == ["applied", "acme-screen", "acme-tech", "acme-take", "offer", "onboarding"]


def test_added_round_goes_right_after_the_stage_it_was_added_at():
    c = cand(stageId="acme-screen", addedRounds=[{"id": "x1", "label": "Culture chat", "kind": "human", "after": "acme-screen"}])
    assert lc.pipeline_for(c, CLIENT)[:4] == ["applied", "acme-screen", "x1", "acme-tech"]


def test_removed_round_the_candidate_is_still_in_stays_in_the_pipeline():
    assert "gone" in lc.pipeline_for(cand(stageId="gone"), CLIENT)


def test_validate_round_rules():
    assert lc.validate_round({"id": "offer", "label": "x", "kind": "human"}) == '"offer" is reserved.'
    assert "fixed stage" in lc.validate_round({"id": "r", "label": "Offer", "kind": "human"})
    assert "Pass mark" in lc.validate_round({"id": "r", "label": "Test", "kind": "ai", "passMark": 140})
    assert lc.validate_round({"id": "r", "label": "Chat", "kind": "human"}) is None
    assert lc.validate_rounds([], allow_empty=False) == "Add at least one interview round."
    dup = [{"id": "a", "label": "Test", "kind": "human"}, {"id": "b", "label": " test ", "kind": "human"}]
    assert "listed twice" in lc.validate_rounds(dup)


def test_autopilot_applied_advances_then_ai_round_waits_without_a_real_score():
    c, action = lc.run_ai_step(cand(), CLIENT, score_fn=lambda *_: None)
    assert (action, c["stageId"]) == ("advanced", "acme-screen")
    c, action = lc.run_ai_step(c, CLIENT, score_fn=lambda *_: None)
    assert (action, c["stageId"]) == ("waiting", "acme-screen")  # never invents a score


def test_score_at_or_above_pass_mark_advances_below_closes():
    c, action = lc.run_ai_step(cand(stageId="acme-screen"), CLIENT, score_fn=lambda *_: 65)
    assert (action, c["stageId"], c["scores"]["acme-screen"]) == ("advanced", "acme-tech", 65)
    c, action = lc.run_ai_step(cand(stageId="acme-screen"), CLIENT, score_fn=lambda *_: 64)
    assert (action, c["status"]) == ("rejected", "rejected")


def test_human_round_is_never_moved_by_the_ai():
    c, action = lc.run_ai_step(cand(stageId="acme-tech"), CLIENT, score_fn=lambda *_: 99)
    assert (action, c["stageId"]) == ("waiting", "acme-tech")


def test_assignment_is_sent_first_then_scored():
    c, action = lc.run_ai_step(cand(stageId="acme-take"), CLIENT, score_fn=lambda *_: 80)
    assert action == "assignmentSent" and c["assignment"]["sent"]
    c, action = lc.run_ai_step(c, CLIENT, score_fn=lambda *_: 80)
    assert (action, c["stageId"]) == ("advanced", "offer")


def test_offer_needs_a_signature_and_onboarding_needs_completion_before_hired():
    c, action = lc.run_ai_step(cand(stageId="offer"), CLIENT, score_fn=lambda *_: None)
    assert action == "waiting"
    c, action = lc.run_ai_step(cand(stageId="offer", offer={"status": "signed"}), CLIENT, score_fn=lambda *_: None)
    assert (action, c["stageId"]) == ("advanced", "onboarding")
    ob = lc.new_onboarding("2027-01-05")
    c, action = lc.run_ai_step(cand(stageId="onboarding", onboarding=ob), CLIENT, score_fn=lambda *_: None)
    assert action == "waiting"
    c, action = lc.run_ai_step(cand(stageId="onboarding", onboarding={**ob, "complete": True}), CLIENT, score_fn=lambda *_: None)
    assert (action, c["status"]) == ("advanced", "hired")


def test_closed_candidates_are_skipped():
    _, action = lc.run_ai_step(cand(status="rejected"), CLIENT, score_fn=lambda *_: 99)
    assert action == "skipped"


def test_cannot_add_a_round_after_the_offer_or_a_duplicate_name():
    r = {"id": "n", "label": "Panel", "kind": "human"}
    assert lc.can_add_round(cand(stageId="offer"), CLIENT, r) == "Can't add rounds after the offer stage."
    assert "already in this candidate" in lc.can_add_round(cand(), CLIENT, {**r, "label": "technical ROUND"})
    assert lc.can_add_round(cand(), CLIENT, r) is None


def test_onboarding_ready_needs_verified_documents_and_welcome_kit():
    ob = lc.new_onboarding()
    assert not lc.onboarding_ready(ob)
    for i in ob["checklist"]:
        i["verified"] = True
    assert not lc.onboarding_ready(ob)
    ob["welcomeKit"]["prepared"] = True
    assert lc.onboarding_ready(ob)


# ---- evaluation: concept correctness, relevance, clarity - never length ----

CONCEPTS = [{"name": "indexes", "syn": ["index"]}, {"name": "joins", "syn": ["join"]}]


def test_empty_answer_scores_zero_and_lists_every_missed_concept():
    e = lc.evaluate_answer("How do you speed up a slow SQL query?", "  ", CONCEPTS)
    assert e["overall"] == 0 and e["missed"] == ["indexes", "joins"]


def test_covering_the_expected_concepts_scores_higher():
    q = "How do you speed up a slow SQL query?"
    good = lc.evaluate_answer(q, "I add an index on the filter column because it avoids a full scan, and I check each join.", CONCEPTS)
    weak = lc.evaluate_answer(q, "Maybe I think I would just restart it, not sure.", CONCEPTS)
    assert good["concept"] == 100 and weak["concept"] == 0
    assert good["overall"] > weak["overall"]
    assert "hedging" in " ".join(weak["issues"])


def test_length_alone_earns_nothing():
    q = "Why do you want this role?"
    short = lc.evaluate_answer(q, "I want the role because the product team ships quality work and I want to grow.")
    padded = lc.evaluate_answer(q, "um basically " * 80)
    assert short["clarity"] > padded["clarity"]


def test_hints_become_strengths_and_weaknesses_with_study_topics():
    fb = lc.feedback_from_hints(["Strong communication", "Weak in system design"], "Technical round")
    assert fb["strengths"][0]["point"] == "Communication"
    assert fb["weaknesses"][0]["point"] == "System design"
    assert fb["studyTopics"][0]["topic"] == "System design" and fb["nextRoundTips"]


def test_hint_validation():
    assert "at least one" in lc.validate_hints([])
    assert "different" in lc.validate_hints(["Good depth", "good depth "])
    assert lc.validate_hints(["Good depth"]) is None


# ---- reminders ----

def test_pending_review_reminder_and_state_machine():
    now = 1_800_000_000_000
    iso = "2027-01-15T08:00:00+00:00"
    c = cand(history=[{"at": iso, "round": "applied", "text": "Applied"}])
    s = lc.default_reminder_settings()
    items = lc.compute_reminders([c], s, {"acme": CLIENT}, now)
    assert [i["type"] for i in items] == ["review"]
    item = items[0]
    cfg = s["types"]["review"]
    assert lc.reminder_state(item, [], cfg, item["firstAt"] - 1)["status"] == "scheduled"
    assert lc.reminder_state(item, [], cfg, item["firstAt"] + 1)["sendNow"] is True
    sent = [{"key": item["key"], "sentAt": "2027-01-16T09:00:00+00:00"}] * cfg["max"]
    assert lc.reminder_state(item, sent, cfg, now * 2)["status"] == "max"


def test_reminder_routing_follows_client_switches():
    item = {"audience": "candidate", "type": "assessment"}
    c = cand(email="p@x.com", phone="+91 99999 99999")
    assert lc.reminder_route(item, c, CLIENT)["channels"] == ["whatsapp", "email"]
    off = {**CLIENT, "notifyWhatsApp": False, "notifyEmail": False}
    assert lc.reminder_route(item, c, off)["blocked"]


def test_reminder_settings_validation():
    s = lc.default_reminder_settings()
    assert lc.validate_reminder_settings(s) is None
    s["types"]["review"]["max"] = 11
    assert "maximum reminders" in lc.validate_reminder_settings(s)
