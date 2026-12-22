import base64
import unittest
import uuid
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker

from app import features
from app.api.hiring import (
    EvidenceRequest,
    FeaturesUpdate,
    update_interview_features,
    IdentityCheckRequest,
    save_evidence,
    LivenessRequest,
    liveness_summary,
    my_identity_status,
    verify_my_identity,
)
from app.api.interviews import create_session
from app.models.base import Base
from app.models.identity_verification import IdentityVerification
from app.models.interview import Interview
from app.models.interview_configuration import InterviewConfiguration
from app.models.session import InterviewSession
from app.models.session_review import SessionReview
from app.models.user import User
from app.schemas.session import SessionCreate
from app.services import identity_service
from app.services.human_ai_service import (
    question_verdict,
    answer_ai_likeness,
    build_human_ai_report,
    is_virtual_camera,
)
from app.services.pdf_report_service import (
    _gaze_story,
    _identity_story,
    _row_human_ai,
    _styles,
)


# a tiny valid-looking JPEG (magic bytes + padding)
JPEG = b"\xff\xd8\xff\xe0" + b"0" * 4096
JPEG_URL = "data:image/jpeg;base64," + base64.b64encode(JPEG).decode()

GOOD_CHECK = {
    "is_id_document": True,
    "document_type": "Aadhaar card",
    "name_on_card": "RAVI KUMAR S",
    "card_face_visible": True,
    "selfie_face_count": 1,
    "selfie_looks_live": True,
    "face_match": "match",
    "face_match_confidence": 88,
    "notes": "Clear photos.",
}

AI_ANSWER = (
    "Firstly, it is important to note that microservices play a crucial "
    "role in modern software architecture. Additionally, they facilitate "
    "scalability and ensure robust fault isolation across a wide range of "
    "services. Furthermore, by leveraging containerization, teams can "
    "streamline deployment and foster a seamless development workflow. "
    "In conclusion, this approach enables organizations to enhance agility "
    "while adhering to best practices in today's fast-paced landscape."
)

HUMAN_ANSWER = (
    "So in my last project we actually had this problem, um, the API was "
    "really slow. I think the main thing I did was add a cache, like Redis, "
    "and honestly it took me a week to get the keys right. We also moved "
    "some reports to a background job, so yeah, the page got way faster "
    "after that and I learned a lot about where the time actually goes."
)


# =========================================================
# ID CARD CHECK - decision logic
# =========================================================

class IdentityDecisionTests(unittest.TestCase):
    def test_name_similarity_allows_extra_words_and_initials(self):
        self.assertEqual(
            identity_service.name_similarity("RAVI KUMAR S", "Ravi Kumar"), 1.0
        )
        self.assertGreaterEqual(
            identity_service.name_similarity("R. Kumar", "Ravi Kumar"), 0.8
        )
        self.assertEqual(
            identity_service.name_similarity("Priya Sharma", "Ravi Kumar"), 0.0
        )
        self.assertIsNone(identity_service.name_similarity(None, "Ravi"))

    def test_matching_card_is_verified(self):
        result = identity_service.decide(GOOD_CHECK, "Ravi Kumar")
        self.assertEqual(result["status"], "verified")

    def test_other_face_is_mismatch(self):
        check = {**GOOD_CHECK, "face_match": "no_match",
                 "face_match_confidence": 80}
        self.assertEqual(
            identity_service.decide(check, "Ravi Kumar")["status"], "mismatch"
        )

    def test_other_name_is_mismatch(self):
        check = {**GOOD_CHECK, "name_on_card": "PRIYA SHARMA"}
        self.assertEqual(
            identity_service.decide(check, "Ravi Kumar")["status"], "mismatch"
        )

    def test_not_an_id_card_fails(self):
        check = {**GOOD_CHECK, "is_id_document": False}
        self.assertEqual(
            identity_service.decide(check, "Ravi Kumar")["status"], "failed"
        )

    def test_photo_of_a_screen_is_not_verified(self):
        check = {**GOOD_CHECK, "selfie_looks_live": False}
        result = identity_service.decide(check, "Ravi Kumar")
        self.assertEqual(result["status"], "review")

    def test_no_model_means_manual_review(self):
        result = identity_service.decide(None, "Ravi Kumar")
        self.assertEqual(result["status"], "review")
        self.assertEqual(result["checked_by"], "none")

    def test_image_validation(self):
        self.assertEqual(identity_service.decode_image(JPEG_URL), JPEG)
        with self.assertRaises(identity_service.InvalidImage):
            identity_service.decode_image("data:image/png;base64,AAAA")
        with self.assertRaises(identity_service.InvalidImage):
            identity_service.decode_image(
                base64.b64encode(b"not an image" * 400).decode()
            )

    def test_module_is_on_by_default(self):
        class Cfg:
            extra_config = {}

        self.assertTrue(features.is_on(Cfg(), "id_verification"))


# =========================================================
# HUMAN OR AI FLAG
# =========================================================

LIVE = {
    "observed_ms": 600_000,
    "face_ms": 560_000,
    "blinks": 110,
    "motion": 40,
    "camera_label": "Integrated Webcam",
    "virtual_camera": False,
}


HUMAN_VOICE = {
    "speech_ms": 240_000,
    "pitch_std": 3.2,
    "loudness_std": 6.5,
    "pauses": 48,
    "silence_frames": 900,
    "digital_silence": 0,
    "hf_ratio": 180,
    "mic_label": "Microphone Array (Realtek)",
    "virtual_mic": False,
    "narrowband_mic": False,
}


class HumanAiTests(unittest.TestCase):
    def test_answer_wording(self):
        self.assertGreaterEqual(answer_ai_likeness(AI_ANSWER)["score"], 0.6)
        self.assertLess(answer_ai_likeness(HUMAN_ANSWER)["score"], 0.3)
        self.assertIsNone(answer_ai_likeness("Too short to judge."))

    def test_short_definitions_ai_vs_human(self):
        ai = ("Python is a high-level, interpreted, general-purpose programming "
              "language known for its readability and versatility. Code is "
              "executed line-by-line, which simplifies debugging and testing "
              "without requiring a separate compilation step.")
        human = ("Python is a programming language basically. It will help us "
                 "to calculate something, show a message, open files, build an "
                 "app also. We can write small code and run it.")
        ai_result = answer_ai_likeness(ai)
        human_result = answer_ai_likeness(human)
        self.assertGreaterEqual(ai_result["score"], 0.6)
        self.assertIn("stacked adjective list (encyclopedia style)",
                      ai_result["reasons"])
        self.assertIn("abstract noun pairs", ai_result["reasons"])
        self.assertLess(human_result["score"], 0.3)
        self.assertIn("spoken / non-standard phrasing",
                      human_result["human_signs"])

    def test_plain_short_human_answer_is_not_flagged(self):
        result = answer_ai_likeness(
            "A list is mutable but a tuple is immutable. Lists use square "
            "brackets and tuples use round brackets. Tuples are a bit faster too."
        )
        self.assertLess(result["score"], 0.6)

    def test_virtual_camera_names(self):
        self.assertTrue(is_virtual_camera("OBS Virtual Camera"))
        self.assertTrue(is_virtual_camera("ManyCam Virtual Webcam"))
        self.assertFalse(is_virtual_camera("HD Pro Webcam C920"))

    def test_live_person_with_own_answers_is_human(self):
        flag = build_human_ai_report(
            identity={"status": "verified", "required": True},
            liveness=LIVE,
            answers=[HUMAN_ANSWER, HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertEqual(flag["verdict"], "HUMAN")
        self.assertTrue(flag["is_human"])

    def test_virtual_camera_is_ai_suspected(self):
        flag = build_human_ai_report(
            identity={"status": "verified", "required": True},
            liveness={**LIVE, "camera_label": "OBS Virtual Camera"},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertEqual(flag["verdict"], "AI_SUSPECTED")
        self.assertIn("Virtual camera", flag["critical"])

    def test_few_blinks_alone_is_only_a_warning(self):
        # blink counting depends on the webcam: never "AI" on its own
        flag = build_human_ai_report(
            liveness={**LIVE, "blinks": 2},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertNotEqual(flag["verdict"], "AI_SUSPECTED")
        blinks = next(x for x in flag["signals"] if x["key"] == "blinks")
        self.assertEqual(blinks["status"], "warn")
        self.assertEqual(question_verdict(flag, 1)[0], "Human")

    def test_no_blinking_and_still_head_is_ai_suspected(self):
        flag = build_human_ai_report(
            liveness={**LIVE, "blinks": 2, "motion": 1},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertEqual(flag["verdict"], "AI_SUSPECTED")

    def test_ai_written_and_pasted_answers(self):
        flag = build_human_ai_report(
            identity={"status": "verified", "required": True},
            liveness=LIVE,
            events=[{"type": "answer_pasted"}],
            answers=[AI_ANSWER, AI_ANSWER, AI_ANSWER],
            camera_required=True,
        )
        self.assertEqual(flag["verdict"], "AI_SUSPECTED")
        self.assertEqual(flag["answer_risk"], "HIGH")
        self.assertEqual(flag["presence_risk"], "LOW")

    def test_id_check_is_not_part_of_the_flag(self):
        flag = build_human_ai_report(
            identity={"status": "mismatch", "required": True},
            liveness=LIVE,
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertEqual(flag["verdict"], "HUMAN")
        self.assertFalse(any(c["key"] == "identity" for c in flag["checks"]))

    def test_no_data_needs_review(self):
        flag = build_human_ai_report(answers=["ok"])
        self.assertEqual(flag["verdict"], "REVIEW")

    def test_pdf_flag_is_inside_eye_movement_section(self):
        flag = build_human_ai_report(
            liveness=LIVE,
            answers=[{"question": 1, "text": HUMAN_ANSWER},
                     {"question": 2, "text": AI_ANSWER}],
        )
        # no gaze data: the section still shows the flag + per question
        story = _gaze_story(None, _styles(), flag)
        self.assertGreaterEqual(len(story), 5)
        self.assertEqual(_row_human_ai(flag, 1)[0], "Human")
        self.assertEqual(_row_human_ai(flag, 2)[0], "AI")

    def test_fake_voice_marks_every_question_ai(self):
        flag = build_human_ai_report(
            liveness={**LIVE, "voice": {**HUMAN_VOICE, "virtual_mic": True}},
            answers=[{"question": 1, "text": HUMAN_ANSWER}],
        )
        self.assertEqual(_row_human_ai(flag, 1)[0], "AI")

    def test_id_is_its_own_pdf_section(self):
        story = _identity_story(
            {"status": "verified", "label": "ID verified", "required": True,
             "reasons": ["ok"], "checked_by": "ai", "face_match": "match",
             "face_match_confidence": 90},
            None,
            _styles(),
        )
        self.assertTrue(story)
        self.assertEqual(
            _identity_story({"status": "missing", "required": False},
                            None, _styles()),
            [],
        )

    # ---------------- voice ----------------

    def test_natural_voice_passes(self):
        flag = build_human_ai_report(
            identity={"status": "verified", "required": True},
            liveness={**LIVE, "voice": HUMAN_VOICE},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertEqual(flag["verdict"], "HUMAN")
        voice = next(c for c in flag["checks"] if c["key"] == "voice")
        self.assertEqual(voice["result"], "Pass")

    def test_virtual_mic_is_ai_voice(self):
        flag = build_human_ai_report(
            identity={"status": "verified", "required": True},
            liveness={**LIVE, "voice": {**HUMAN_VOICE, "virtual_mic": True,
                                         "mic_label": "CABLE Output (VB-Audio)"}},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertEqual(flag["verdict"], "AI_SUSPECTED")
        self.assertIn("AI voice (virtual microphone)", flag["critical"])

    def test_synthetic_voice_signs(self):
        tts = {**HUMAN_VOICE, "digital_silence": 190, "silence_frames": 200,
               "pitch_std": 1.1, "loudness_std": 1.8, "pauses": 1}
        flag = build_human_ai_report(
            identity={"status": "verified", "required": True},
            liveness={**LIVE, "voice": tts},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertEqual(flag["verdict"], "AI_SUSPECTED")
        self.assertEqual(flag["voice_risk"], "HIGH")
        voice = next(c for c in flag["checks"] if c["key"] == "voice")
        self.assertEqual(voice["result"], "Fail")

    def test_bluetooth_mic_is_not_flagged_for_frequencies(self):
        flag = build_human_ai_report(
            liveness={**LIVE, "voice": {**HUMAN_VOICE, "hf_ratio": 2,
                                         "narrowband_mic": True}},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertFalse(any(x["key"] == "hf" for x in flag["signals"]))

    # ---------------- live-guard checks ----------------

    def test_voice_without_lip_movement_is_ai(self):
        flag = build_human_ai_report(
            liveness={**LIVE, "voice": HUMAN_VOICE,
                      "speaking_ms": 120_000, "lips_still_ms": 90_000},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertEqual(flag["verdict"], "AI_SUSPECTED")
        self.assertIn("Voice not from the candidate", flag["critical"])

    def test_moving_lips_pass(self):
        flag = build_human_ai_report(
            liveness={**LIVE, "voice": HUMAN_VOICE,
                      "speaking_ms": 120_000, "lips_still_ms": 8_000},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        lips = next(x for x in flag["signals"] if x["key"] == "lipsync")
        self.assertEqual(lips["status"], "ok")
        self.assertEqual(flag["verdict"], "HUMAN")

    def test_read_out_voice_per_question(self):
        flag = build_human_ai_report(
            liveness=LIVE,
            answers=[{"question": 1, "text": HUMAN_ANSWER},
                     {"question": 2, "text": HUMAN_ANSWER}],
            voice_answers={
                "1": {"level": "NATURAL", "reasons": []},
                "2": {"level": "READ_LIKE", "reasons": ["flat pitch"]},
            },
        )
        self.assertEqual(question_verdict(flag, 1)[0], "Human")
        self.assertEqual(question_verdict(flag, 2)[0], "Check")
        reading = {"assessed": True, "reading": True, "risk": "HIGH"}
        self.assertEqual(question_verdict(flag, 2, reading)[0], "AI")
        readout = next(x for x in flag["signals"] if x["key"] == "readout")
        self.assertEqual(readout["status"], "warn")

    def test_phone_snapshot_in_flag(self):
        flag = build_human_ai_report(
            liveness=LIVE,
            answers=[HUMAN_ANSWER],
            evidence=[{"type": "phone_detected", "image": "x"}],
        )
        phone = next(x for x in flag["signals"] if x["key"] == "phone")
        self.assertIn("snapshot", phone["detail"])

    # ---------------- two voices / lip-sync acting ----------------

    def test_lip_sync_acting_is_ai(self):
        flag = build_human_ai_report(
            liveness={**LIVE, "voice": HUMAN_VOICE,
                      "sync_windows": 20, "sync_avg": 0.08},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertEqual(flag["verdict"], "AI_SUSPECTED")
        self.assertIn("Lip-sync acting", flag["critical"])

    def test_real_lip_sync_passes(self):
        flag = build_human_ai_report(
            liveness={**LIVE, "voice": HUMAN_VOICE,
                      "sync_windows": 20, "sync_avg": 0.55,
                      "mouthing_ms": 2_000, "recording_face_ms": 200_000},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertEqual(flag["verdict"], "HUMAN")
        self.assertFalse(any(x["key"] == "miming" for x in flag["signals"]))

    def test_miming_warns(self):
        flag = build_human_ai_report(
            liveness={**LIVE, "mouthing_ms": 60_000,
                      "recording_face_ms": 200_000},
            answers=[HUMAN_ANSWER],
        )
        mime = next(x for x in flag["signals"] if x["key"] == "miming")
        self.assertEqual(mime["status"], "warn")

    def test_two_voices_from_server_marks_question(self):
        flag = build_human_ai_report(
            liveness=LIVE,
            answers=[{"question": 1, "text": HUMAN_ANSWER},
                     {"question": 2, "text": HUMAN_ANSWER}],
            voice_answers={"1": {"level": "NATURAL", "speakers": 1},
                           "2": {"level": "NATURAL", "speakers": 2}},
        )
        self.assertIn("Two voices", flag["critical"])
        self.assertEqual(question_verdict(flag, 2), ("AI", "2 voices heard"))
        self.assertEqual(question_verdict(flag, 1)[0], "Human")

    def test_two_voices_from_browser_histogram(self):
        one = [0] * 48
        for b, c in {25: 80, 26: 200, 27: 260, 28: 180, 29: 60}.items():
            one[b] = c                       # ~210 Hz, one woman
        two = list(one)
        for b, c in {14: 90, 15: 170, 16: 120}.items():
            two[b] = c                       # + ~115 Hz man
        base = {**LIVE}
        flag_one = build_human_ai_report(
            liveness={**base, "voice": {**HUMAN_VOICE, "pitch_hist": one}},
            answers=[HUMAN_ANSWER])
        flag_two = build_human_ai_report(
            liveness={**base, "voice": {**HUMAN_VOICE, "pitch_hist": two}},
            answers=[HUMAN_ANSWER])
        s1 = next(x for x in flag_one["signals"] if x["key"] == "two_voices")
        s2 = next(x for x in flag_two["signals"] if x["key"] == "two_voices")
        self.assertEqual(s1["status"], "ok")
        self.assertEqual(s2["status"], "warn")

    def test_flag_has_all_checks_inside(self):
        flag = build_human_ai_report(
            identity={"status": "verified", "required": True},
            liveness={**LIVE, "voice": HUMAN_VOICE},
            answers=[HUMAN_ANSWER],
            camera_required=True,
        )
        self.assertEqual(
            [c["key"] for c in flag["checks"]],
            ["face", "voice", "answers"],
        )


# =========================================================
# API - lobby check, session start, liveness
# =========================================================

class IdentityFlowTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite:///:memory:")

        @event.listens_for(self.engine, "connect")
        def register_uuid_function(connection, _record):
            connection.create_function(
                "gen_random_uuid", 0, lambda: uuid.uuid4().hex
            )

        Base.metadata.create_all(self.engine)
        self.db = sessionmaker(bind=self.engine)()

        recruiter = User(id=uuid.uuid4(), name="Interviewer",
                         email="iv@example.com", role="interviewer")
        self.recruiter = recruiter
        self.candidate = User(id=uuid.uuid4(), name="Ravi Kumar",
                              email="ravi@example.com", role="candidate")
        self.interview = Interview(id=uuid.uuid4(), title="Backend Developer",
                                   created_by=recruiter.id, duration=30,
                                   status="active")
        self.configuration = InterviewConfiguration(
            id=uuid.uuid4(),
            interview_id=self.interview.id,
            construct_from_answers=True,
            difficulty="medium",
            knowledge_expectation="intermediate",
            extra_config={
                "invitations": {
                    "ravi@example.com": {
                        "email": "ravi@example.com",
                        "code": "INV-ABCD-EFGH",
                        "session_id": None,
                    }
                }
            },
        )
        self.db.add_all([recruiter, self.candidate, self.interview,
                         self.configuration])
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def start(self):
        request = SessionCreate(
            interview_id=self.interview.id,
            candidate_id=self.candidate.id,
        )
        with (
            patch("app.api.interviews.resume_text_for", return_value=""),
            patch(
                "app.api.interviews.generate_questions",
                return_value=[{
                    "question": "Tell me about a project.",
                    "category": "behavioral",
                    "difficulty": "medium",
                    "type": "text",
                }],
            ),
            patch("app.api.interviews.append_compulsory_questions"),
        ):
            return create_session(self.interview.id, request, self.db,
                                  self.candidate)

    def verify(self, check):
        with patch(
            "app.services.identity_service._call_vision_model",
            return_value=check,
        ):
            return verify_my_identity(
                self.interview.id,
                IdentityCheckRequest(id_image=JPEG_URL, selfie_image=JPEG_URL),
                self.db,
                self.candidate,
            )["verification"]

    def switch_id(self, on: bool):
        result = update_interview_features(
            self.interview.id,
            FeaturesUpdate(features={"id_verification": on}),
            self.db,
            self.recruiter,
        )
        self.assertEqual(result["features"]["id_verification"]["on"], on)

    def test_switch_off_means_no_id_step_and_no_check(self):
        self.switch_id(False)

        status = my_identity_status(self.interview.id, self.db, self.candidate)
        self.assertFalse(status["required"])      # lobby hides the ID step

        session = self.start()                    # starts without any ID
        self.assertIsNotNone(session.id)
        self.assertEqual(self.db.query(IdentityVerification).count(), 0)

    def test_switch_on_again_requires_id(self):
        self.switch_id(False)
        self.switch_id(True)

        status = my_identity_status(self.interview.id, self.db, self.candidate)
        self.assertTrue(status["required"])       # lobby runs the ID step

        # v121: ON = the interview does NOT start without a passed check
        with self.assertRaises(HTTPException) as ctx:
            self.start()
        self.assertEqual(ctx.exception.status_code, 403)
        self.verify(GOOD_CHECK)
        self.assertIsNotNone(self.start().id)

    def test_interview_blocked_without_id_check(self):
        status = my_identity_status(self.interview.id, self.db, self.candidate)
        self.assertTrue(status["required"])
        self.assertIsNone(status["verification"])
        with self.assertRaises(HTTPException) as ctx:
            self.start()
        self.assertEqual(ctx.exception.status_code, 403)
        summary = identity_service.summary_for_interviewer(None, True)
        self.assertEqual(summary["status"], "missing")

    def test_verified_check_is_linked_to_the_session(self):
        result = self.verify(GOOD_CHECK)
        self.assertEqual(result["status"], "verified")
        self.assertTrue(result["can_continue"])

        session = self.start()

        row = self.db.query(IdentityVerification).one()
        self.assertEqual(row.session_id, session.id)
        self.assertEqual(row.id_image, JPEG)
        self.assertEqual(identity_service.for_session(self.db, session).id,
                         row.id)

    def test_mismatch_blocks_until_a_good_check(self):
        bad = {**GOOD_CHECK, "face_match": "no_match",
               "face_match_confidence": 90}

        first = self.verify(bad)
        self.assertEqual(first["status"], "mismatch")
        self.assertTrue(first["can_retry"])
        self.assertFalse(first["can_continue"])
        self.assertFalse(first["passed"])
        with self.assertRaises(HTTPException):
            self.start()

        # a retry with the right person -> passed -> the interview starts
        ok = self.verify(GOOD_CHECK)
        self.assertTrue(ok["passed"])
        session = self.start()
        row = identity_service.for_session(self.db, session)
        self.assertEqual(row.status, "verified")
        self.assertEqual(row.attempts, 2)

    def test_locked_after_max_attempts_then_cooldown(self):
        from datetime import datetime, timedelta, timezone
        bad = {**GOOD_CHECK, "face_match": "no_match", "face_match_confidence": 90}
        for _ in range(identity_service.MAX_ATTEMPTS):
            last = self.verify(bad)
        self.assertFalse(last["can_retry"])
        self.assertGreater(last["retry_after_s"], 0)
        # still locked: a new photo is not even checked
        self.assertEqual(self.verify(GOOD_CHECK)["attempts"], identity_service.MAX_ATTEMPTS)
        row = self.db.query(IdentityVerification).one()
        row.updated_at = datetime.now(timezone.utc) - timedelta(minutes=identity_service.RETRY_COOLDOWN_MIN + 1)
        self.db.commit()
        again = self.verify(GOOD_CHECK)
        self.assertTrue(again["passed"])
        self.assertEqual(again["attempts"], 1)

    def test_review_with_matching_face_passes_but_unclear_face_does_not(self):
        unread_name = {**GOOD_CHECK, "name_on_card": None}
        r = self.verify(unread_name)
        self.assertEqual(r["status"], "review")
        self.assertTrue(r["passed"])

    def test_unclear_face_does_not_pass(self):
        r = self.verify({**GOOD_CHECK, "face_match": "unsure", "face_match_confidence": 40})
        self.assertFalse(r["passed"])
        with self.assertRaises(HTTPException):
            self.start()

    def test_check_service_down_lets_the_candidate_in(self):
        r = self.verify(None)
        self.assertTrue(r["passed"])
        self.assertIsNotNone(self.start().id)

    def test_other_users_cannot_verify(self):
        other = User(id=uuid.uuid4(), name="Not Invited",
                     email="x@example.com", role="candidate")
        self.db.add(other)
        self.db.commit()
        with self.assertRaises(HTTPException):
            verify_my_identity(
                self.interview.id,
                IdentityCheckRequest(id_image=JPEG_URL, selfie_image=JPEG_URL),
                self.db,
                other,
            )

    def test_evidence_is_saved_and_capped(self):
        self.verify(GOOD_CHECK)
        session = self.start()
        for i in range(25):
            save_evidence(session.id, EvidenceRequest(
                type="reading" if i % 2 else "looking_off",
                image=JPEG_URL, question=2,
            ), self.db, self.candidate)
        review = self.db.query(SessionReview).one()
        self.assertEqual(len(review.evidence), 20)
        self.assertEqual({e["type"] for e in review.evidence}, {"reading", "looking_off"})
        self.assertEqual(review.evidence[0]["question"], 2)

    def test_liveness_keeps_running_totals(self):
        self.verify(GOOD_CHECK)
        session = self.start()

        liveness_summary(session.id, LivenessRequest(
            observed_ms=60_000, face_ms=55_000, blinks=12, motion=30,
            camera_label="OBS Virtual Camera", virtual_camera=True,
        ), self.db, self.candidate)
        liveness_summary(session.id, LivenessRequest(
            observed_ms=120_000, face_ms=110_000, blinks=25, motion=31,
            camera_label="Webcam", virtual_camera=False,
        ), self.db, self.candidate)

        liveness_summary(session.id, LivenessRequest(
            observed_ms=180_000, face_ms=170_000, blinks=40, motion=30,
            voice={"speech_ms": 50_000, "pitch_std": 3.0,
                   "mic_label": "Voicemod Virtual Audio Device",
                   "virtual_mic": True},
        ), self.db, self.candidate)
        liveness_summary(session.id, LivenessRequest(
            observed_ms=200_000, face_ms=190_000, blinks=44, motion=30,
            voice={"speech_ms": 60_000, "pitch_std": 3.1,
                   "mic_label": "Realtek", "virtual_mic": False},
            speaking_ms=50_000, lips_still_ms=4_000,
        ), self.db, self.candidate)

        review = self.db.query(SessionReview).one()
        self.assertEqual(review.liveness["observed_ms"], 200_000)
        self.assertEqual(review.liveness["voice"]["speech_ms"], 60_000)
        self.assertTrue(review.liveness["voice"]["virtual_mic"])
        self.assertEqual(review.liveness["voice"]["mic_label"],
                         "Voicemod Virtual Audio Device")
        self.assertEqual(review.liveness["speaking_ms"], 50_000)
        self.assertTrue(review.liveness["virtual_camera"])
        self.assertEqual(review.liveness["camera_label"], "OBS Virtual Camera")


if __name__ == "__main__":
    unittest.main()
