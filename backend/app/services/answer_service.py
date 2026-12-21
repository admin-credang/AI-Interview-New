from __future__ import annotations

from datetime import datetime, timezone
import logging
import random
from concurrent.futures import ThreadPoolExecutor
from uuid import UUID
from time import perf_counter

from fastapi import HTTPException, status
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.config import settings
from app.models.session import InterviewSession
from app.models.question import Question
from app.models.answer import Answer
from app.models.interview_configuration import InterviewConfiguration
from app.models.score import Score
from app.models.feedback import Feedback

from app.schemas.answer import AnswerCreate
from app.schemas.evaluation import (
    EvaluationResponse,
    NextQuestionResponse,
)

from app.services.evaluation_service import (
    evaluate_answer,
    is_skip_answer,
)
from app.services.interview_service import (
    find_next_main_question,
    move_to_next_question,
)
from app.services.report_service import generate_interview_report
from app.services.interview_policy import max_follow_ups
from app.services.interruption_service import (
    UNCLEAR_GUARD_RESPONSE,
    InterviewGuardDecision,
    build_interview_guard_decision,
)
from app.services.request_tracking import answer_request_id
from app.services.transcription_service import transcript_implausibility_reason
from app.services.background_evaluation import (
    FAST_NEXT_QUESTION_ENABLED,
    PARALLEL_GUARD_DB_READS,
    FastGuardFailure,
    PENDING_FEEDBACK_TEXT,
    quick_guard,
    quick_guard_with_follow_up,
    schedule_answer_evaluation,
    schedule_report_generation,
)
from app.services.session_db_cache import (
    SESSION_DB_CACHE,
    get_cached_configuration,
    get_cached_question,
    get_cached_ordered_questions,
    invalidate_session,
)
from app.database import (
    start_db_statement_tracking,
    stop_db_statement_tracking,
)


# =========================================================
# FOLLOW-UP CONFIGURATION
# =========================================================

logger = logging.getLogger(__name__)

# Maximum follow-up questions allowed
# for the ENTIRE interview.
MAX_FOLLOW_UPS_PER_INTERVIEW = 2
FOREGROUND_FALLBACK_BUDGET_SECONDS = 100.0


def _find_cached_next_main_question(
    db: Session,
    session_id: UUID,
    next_order: int,
) -> Question | None:
    if SESSION_DB_CACHE:
        questions = get_cached_ordered_questions(db, session_id)
        if questions is not None:
            for question in questions:
                if int(question.question_order) == next_order:
                    return question
            return None
    return find_next_main_question(
        db=db,
        session_id=session_id,
        next_order=next_order,
    )


def _log_slow_db_phase(
    request_id: str,
    phase: str,
    started_at: float,
) -> None:
    elapsed_ms = round((perf_counter() - started_at) * 1000)
    if elapsed_ms >= 100:
        logger.info(
            "[BARGEIN] db request_id=%s phase=%s elapsed_ms=%d",
            request_id,
            phase,
            elapsed_ms,
        )


# =========================================================
# COUNT FOLLOW-UPS USED
# =========================================================

def get_follow_up_count(
    db: Session,
    session_id: UUID,
) -> int:
    """
    Count follow-ups already created for this interview.

    IMPORTANT:
    Only MAIN question answers can create follow-ups.

    Follow-up answers themselves are never counted.
    """

    count = (
        db.query(Feedback)
        .join(
            Answer,
            Feedback.answer_id == Answer.id,
        )
        .join(
            Question,
            Answer.question_id == Question.id,
        )
        .filter(
            Answer.session_id == session_id,

            Feedback.follow_up_required.is_(True),

            # Only main questions can create follow-ups.
            Question.parent_question_id.is_(None),
        )
        .count()
    )

    return int(count)


# =========================================================
# FOLLOW-UP SLOTS (EXACTLY 2 PER INTERVIEW)
# =========================================================

def get_follow_up_slots(
    db: Session,
    session_id: UUID,
    limit: int = MAX_FOLLOW_UPS_PER_INTERVIEW,
) -> list[int]:
    """
    Decide WHICH main questions get a follow-up.

    The slots are derived from the session id with a seeded
    random generator, so they are random per interview but
    always identical for the same session (no DB column
    needed, stable across requests and server restarts).

    The last main question is excluded when there are more
    than 2 main questions, so a skipped answer can be
    carried over to a later question and the interview
    still ends with exactly MAX_FOLLOW_UPS_PER_INTERVIEW.
    """

    orders = sorted(
        order
        for (order,) in (
            db.query(Question.question_order)
            .filter(
                Question.session_id == session_id,
                Question.parent_question_id.is_(None),

                # client-written compulsory questions never get a
                # follow-up, so they are not follow-up candidates
                func.lower(Question.category) != "compulsory",
            )
            .all()
        )
    )

    if limit <= 0:
        return []

    if len(orders) <= limit:
        return orders

    pool = orders[:-1]

    rng = random.Random(str(session_id))

    return sorted(
        rng.sample(
            pool,
            min(limit, len(pool)),
        )
    )


# =========================================================
# NORMALIZE FOLLOW-UP DECISION
# =========================================================

def normalize_follow_up_decision(
    evaluation: dict,
) -> tuple[bool, str | None]:
    """
    Safely normalize AI follow-up decision.

    Supported values:

        True
        False
        "true"
        "false"
        "yes"
        "no"
        1
        0
    """

    value = evaluation.get(
        "follow_up_required",
        False,
    )

    # -----------------------------------------------------
    # Boolean
    # -----------------------------------------------------

    if isinstance(value, bool):

        follow_up_required = value

    # -----------------------------------------------------
    # String
    # -----------------------------------------------------

    elif isinstance(value, str):

        normalized = (
            value.strip().lower()
        )

        if normalized in {
            "true",
            "1",
            "yes",
            "y",
        }:
            follow_up_required = True

        elif normalized in {
            "false",
            "0",
            "no",
            "n",
            "",
        }:
            follow_up_required = False

        else:
            # Unknown string should NOT accidentally
            # create a follow-up.
            follow_up_required = False

    # -----------------------------------------------------
    # Number
    # -----------------------------------------------------

    elif isinstance(value, (int, float)):

        follow_up_required = (
            value != 0
        )

    # -----------------------------------------------------
    # Unknown type
    # -----------------------------------------------------

    else:

        follow_up_required = False

    # =====================================================
    # FOLLOW-UP QUESTION
    # =====================================================

    follow_up_question = evaluation.get(
        "follow_up_question"
    )

    if follow_up_question is not None:

        follow_up_question = str(
            follow_up_question
        ).strip()

        if not follow_up_question:
            follow_up_question = None

    # =====================================================
    # SAFETY
    # =====================================================

    # AI cannot request follow-up without
    # providing an actual question.

    if (
        follow_up_required
        and not follow_up_question
    ):

        print(
            "WARNING: AI requested follow-up "
            "but follow_up_question is empty."
        )

        follow_up_required = False
        follow_up_question = None
        follow_up_question_id = None

    return (
        follow_up_required,
        follow_up_question,
    )


# =========================================================
# PROCESS ANSWER
# =========================================================

def process_answer(
    db: Session,
    answer_data: AnswerCreate,
    candidate_id: UUID | None = None,
    request_id: str | None = None,
    transcript_source: str = "live_transcript",
) -> EvaluationResponse | InterviewGuardDecision:

    request_id = answer_request_id(request_id)
    start_db_statement_tracking(request_id)
    if transcript_source not in {
        "server_stt",
        "speculative",
        "live_transcript",
    }:
        transcript_source = "live_transcript"
    processing_started = perf_counter()
    database_validation_started = perf_counter()
    fallback_started: float | None = None
    backend_timing: dict[str, object] = {
        "guard_model": "none",
        "guard_call_ms": "none",
        "guard_input_tokens": "none",
        "guard_output_tokens": "none",
        "guard_output_chars": "none",
        "guard_result": "not_called",
        "fallback_ms": "none",
        "db_ms": 0,
        "path": "guard_only",
    }

    try:

        # =================================================
        # 1. FIND INTERVIEW SESSION
        # =================================================

        session_query = (
            db.query(InterviewSession)
            .filter(
                InterviewSession.id
                == answer_data.session_id,
            )
            .populate_existing()
            .with_for_update()
        )

        # Candidate validation is optional because
        # Dialogflow already provides session_id.

        if candidate_id is not None:

            session_query = session_query.filter(
                InterviewSession.candidate_id
                == candidate_id
            )

        session = session_query.first()

        if session is None:

            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Interview session not found",
            )

        # =================================================
        # 2. SESSION MUST BE ACTIVE
        # =================================================

        if session.status != "in_progress":

            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Interview session is not active",
            )

        # =================================================
        # 3. FIND QUESTION
        # =================================================

        question = (
            get_cached_question(
                db,
                answer_data.session_id,
                answer_data.question_id,
            )
            if SESSION_DB_CACHE
            else None
        )
        if question is None:
            question = (
                db.query(Question)
                .filter(
                    Question.id == answer_data.question_id,
                    Question.session_id == answer_data.session_id,
                )
                .first()
            )

        if question is None:

            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=(
                    "Question not found for this session"
                ),
            )

        # =================================================
        # 4. DETERMINE QUESTION TYPE
        # =================================================

        is_follow_up = (
            question.parent_question_id is not None
        )

        print()
        print("=" * 70)
        print("QUESTION PROCESSING")
        print("=" * 70)

        print(
            f"Question ID      : {question.id}"
        )

        print(
            f"Question Order   : "
            f"{question.question_order}"
        )

        print(
            f"Parent Question  : "
            f"{question.parent_question_id}"
        )

        print(
            f"Is Follow-up     : "
            f"{is_follow_up}"
        )

        print("=" * 70)

        # =================================================
        # 5. MAIN QUESTION VALIDATION
        # =================================================

        # Main question MUST be the current question.
        #
        # Follow-up question does not change
        # session.current_question.

        if not is_follow_up:

            if (
                question.question_order
                != session.current_question
            ):

                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=(
                        "This is not the current "
                        "interview question"
                    ),
                )

        # =================================================
        # 6. FOLLOW-UP VALIDATION
        # =================================================

        if is_follow_up:

            # -------------------------------------------------
            # Make sure the follow-up belongs to the current
            # main question.
            # -------------------------------------------------

            parent_question = (
                db.query(Question)
                .filter(
                    Question.id
                    == question.parent_question_id,

                    Question.session_id
                    == answer_data.session_id,
                )
                .first()
            )

            if parent_question is None:

                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=(
                        "Parent question for follow-up "
                        "was not found"
                    ),
                )

            # -------------------------------------------------
            # Follow-up must belong to current main question.
            # -------------------------------------------------

            if (
                parent_question.question_order
                != session.current_question
            ):

                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=(
                        "This follow-up does not belong "
                        "to the current interview question"
                    ),
                )

            # -------------------------------------------------
            # Parent main question must already have an answer.
            # -------------------------------------------------

            parent_answer = (
                db.query(Answer)
                .filter(
                    Answer.session_id
                    == answer_data.session_id,

                    Answer.question_id
                    == parent_question.id,
                )
                .first()
            )

            if parent_answer is None:

                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=(
                        "The main question must be answered "
                        "before its follow-up"
                    ),
                )

        # =================================================
        # 7. ANSWER VALIDATION
        # =================================================

        if (
            not answer_data.answer_text
            and not answer_data.audio_url
        ):

            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    "Either answer_text or audio_url "
                    "must be provided"
                ),
            )

        # =================================================
        # 8. DUPLICATE ANSWER CHECK
        # =================================================

        existing_answer = (
            db.query(Answer)
            .filter(
                Answer.session_id
                == answer_data.session_id,

                Answer.question_id
                == answer_data.question_id,
            )
            .first()
        )

        if existing_answer:

            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    "This question has already been answered"
                ),
            )

        # =================================================
        # 9. GET INTERVIEW CONFIGURATION
        # =================================================

        configuration = (
            get_cached_configuration(db, session.interview_id)
            if SESSION_DB_CACHE
            else None
        )
        if configuration is None:
            configuration = (
                db.query(InterviewConfiguration)
                .filter(
                    InterviewConfiguration.interview_id
                    == session.interview_id
                )
                .first()
            )

        if configuration is None:

            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=(
                    "Interview configuration not found"
                ),
            )

        # =================================================
        # 10. TEXT REQUIRED FOR AI
        # =================================================

        if not answer_data.answer_text:

            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    "Answer text is required "
                    "for evaluation"
                ),
            )

        answer_text = str(
            answer_data.answer_text
        ).strip()

        if not answer_text:

            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    "Answer text cannot be empty"
                ),
            )

        if (
            settings.stt_plausibility_check
            and transcript_source in {"server_stt", "speculative"}
            and answer_data.speech_ms
        ):
            plausibility_reason = transcript_implausibility_reason(
                answer_text,
                answer_data.speech_ms,
            )
            if plausibility_reason:
                logger.warning(
                    "[BARGEIN] stt-hallucination request_id=%s bytes=unknown "
                    "speechMs=%d words=%d reason=%s",
                    request_id,
                    answer_data.speech_ms,
                    len(answer_text.split()),
                    plausibility_reason,
                )
                db.rollback()
                return build_interview_guard_decision(
                    "UNCLEAR",
                    UNCLEAR_GUARD_RESPONSE,
                )

        question_preview = " ".join(
            str(question.question or "").split()
        )[:80].replace('"', '\\"')
        transcript_preview = " ".join(answer_text.split())[:120].replace(
            '"', '\\"'
        )
        logger.info(
            '[BARGEIN] answer-check request_id=%s question_id=%s '
            'question_text="%s" transcript_source=%s transcript="%s" '
            "words=%d",
            request_id,
            question.id,
            question_preview,
            transcript_source,
            transcript_preview,
            len(answer_text.split()),
        )

        logger.info(
            "Answer database validation completed request_id=%s "
            "elapsed_seconds=%.3f",
            request_id,
            perf_counter() - database_validation_started,
        )
        _log_slow_db_phase(
            request_id,
            "answer_validation_reads",
            database_validation_started,
        )
        backend_timing["db_ms"] = round(
            (perf_counter() - database_validation_started) * 1000
        )

        candidate_skipped = is_skip_answer(answer_text)
        fast_guard_failure_reason = None

        # =================================================
        # 10A. FAST NEXT QUESTION
        #
        # Normal case: no follow-up is due and another main
        # question follows. Then the slow AI scoring is NOT
        # awaited - the answer is saved, the next question is
        # returned at once and the scoring runs in the
        # background while the candidate hears the question.
        # =================================================

        if FAST_NEXT_QUESTION_ENABLED:
            fast_result = _fast_next_question(
                db=db,
                session=session,
                question=question,
                configuration=configuration,
                answer_data=answer_data,
                answer_text=answer_text,
                is_follow_up=is_follow_up,
                candidate_skipped=candidate_skipped,
                request_id=request_id,
                processing_started=processing_started,
                timing=backend_timing,
            )
            if isinstance(fast_result, FastGuardFailure):
                fast_guard_failure_reason = fast_result.reason
            elif fast_result is not None:
                logger.info(
                    "[BARGEIN] process_answer total request_id=%s "
                    "server_ms=%d outcome=%s",
                    request_id,
                    round((perf_counter() - processing_started) * 1000),
                    (
                        fast_result.category
                        if isinstance(fast_result, InterviewGuardDecision)
                        else "answer"
                    ),
                )
                return fast_result

        # =================================================
        # 11. AI EVALUATION
        # =================================================

        print()
        print("=" * 70)
        print("AI EVALUATION START")
        print("=" * 70)

        evaluation_start = perf_counter()

        foreground_timeout = None
        if fast_guard_failure_reason is not None:
            foreground_timeout = max(
                0.0,
                FOREGROUND_FALLBACK_BUDGET_SECONDS
                - (perf_counter() - processing_started),
            )
            fallback_started = perf_counter()

        try:
            evaluation = evaluate_answer(
                question=question.question,

                answer=answer_text,

                difficulty=configuration.difficulty,

                knowledge_expectation=(
                    configuration.knowledge_expectation
                ),

                question_type=question.type,

                category=question.category,

                question_id=str(question.id),

                request_id=request_id,
                foreground_timeout=foreground_timeout,
            )
        finally:
            if fallback_started is not None:
                backend_timing["fallback_ms"] = round(
                    (perf_counter() - fallback_started) * 1000
                )

        evaluation_time = (
            perf_counter()
            - evaluation_start
        )

        logger.info(
            "Answer guard/evaluation returned request_id=%s "
            "elapsed_seconds=%.3f server_guard_evaluation_ms=%d "
            "outcome=%s",
            request_id,
            evaluation_time,
            round(evaluation_time * 1000),
            (
                evaluation.category
                if isinstance(evaluation, InterviewGuardDecision)
                else "ANSWER"
            ),
        )

        print("=" * 70)

        if isinstance(evaluation, InterviewGuardDecision):
            db.rollback()
            logger.info(
                "Answer processing stopped at guard request_id=%s "
                "category=%s total_seconds=%.3f",
                request_id,
                evaluation.category,
                perf_counter() - processing_started,
            )
            return evaluation

        # =================================================
        # 12. VALIDATE AI EVALUATION
        # =================================================

        if not isinstance(
            evaluation,
            dict,
        ):

            raise HTTPException(
                status_code=500,
                detail=(
                    "AI evaluation returned "
                    "an invalid response."
                ),
            )

        required_evaluation_fields = (
            "relevance",
            "accuracy",
            "technical_knowledge",
            "completeness",
            "communication",
            "overall_score",
            "feedback_text",
            "follow_up_required",
            "follow_up_question",
        )

        missing_fields = [
            field
            for field in required_evaluation_fields
            if field not in evaluation
        ]

        if missing_fields:

            raise HTTPException(
                status_code=500,
                detail=(
                    "AI evaluation is missing "
                    "required fields: "
                    + ", ".join(
                        missing_fields
                    )
                ),
            )

        # =================================================
        # 13. EXTRACT FOLLOW-UP DECISION
        # =================================================

        (
            ai_follow_up_required,
            ai_follow_up_question,
        ) = normalize_follow_up_decision(
            evaluation
        )

        # =================================================
        # 13A. SKIP / UNKNOWN ANSWER SAFETY
        # =================================================
        #
        # Answers such as:
        #   "I don't know"
        #   "not sure"
        #   "skip"
        #   "I can't answer"
        #
        # are VALID submitted answers.
        #
        # They must never create a follow-up.
        #
        # This backend check is intentionally placed BEFORE
        # Feedback is saved so a wrongly returned AI
        # follow_up_required=True can never increase the
        # interview follow-up count.
        # =================================================

        if candidate_skipped:

            print()
            print("=" * 70)
            print("SKIP / UNKNOWN ANSWER DETECTED")
            print("=" * 70)
            print(
                "Forcing follow_up_required = False"
            )
            print(
                "Forcing follow_up_question = None"
            )
            print("=" * 70)
            print()

            ai_follow_up_required = False
            ai_follow_up_question = None

        # =================================================
        # 14. COUNT FOLLOW-UPS
        # =================================================

        follow_up_decision_started = perf_counter()
        follow_up_generation_seconds = 0.0
        follow_up_policy_db_started = perf_counter()
        follow_ups_used = get_follow_up_count(
            db=db,
            session_id=answer_data.session_id,
        )
        follow_up_limit = max_follow_ups(configuration)
        follow_up_slots = (
            []
            if is_follow_up
            else get_follow_up_slots(
                db=db,
                session_id=answer_data.session_id,
                limit=follow_up_limit,
            )
        )
        slots_reached = sum(
            1
            for slot in follow_up_slots
            if slot <= question.question_order
        )
        follow_up_due = (
            not is_follow_up
            and slots_reached > follow_ups_used
            and follow_ups_used < follow_up_limit
            and not candidate_skipped
            and str(question.category or "").lower() != "compulsory"
        )
        follow_up_policy_db_seconds = (
            perf_counter() - follow_up_policy_db_started
        )

        # The INTERVIEWER decides: follow-ups on/off and how many.

        print()
        print("=" * 70)
        print("FOLLOW-UP CONTROL")
        print("=" * 70)

        print(
            f"Follow-ups already used : "
            f"{follow_ups_used}"
        )

        print(
            f"Maximum allowed         : "
            f"{follow_up_limit}"
        )

        print(
            f"AI requested follow-up  : "
            f"{ai_follow_up_required}"
        )

        print(
            f"Current is follow-up    : "
            f"{is_follow_up}"
        )

        # =================================================
        # 15. DETERMINE FINAL FOLLOW-UP DECISION
        # =================================================

        follow_up_required = False
        follow_up_question = None
        follow_up_question_id = None

        # -------------------------------------------------
        # CASE A:
        # Current question is a FOLLOW-UP.
        #
        # NEVER create another follow-up.
        # -------------------------------------------------

        if is_follow_up:

            print(
                "FOLLOW-UP ANSWER DETECTED"
            )

            print(
                "Nested follow-up is BLOCKED."
            )

            follow_up_required = False
            follow_up_question = None

        # -------------------------------------------------
        # CASE B:
        # Current question is MAIN.
        #
        # The BACKEND decides whether a follow-up is asked
        # (exactly MAX_FOLLOW_UPS_PER_INTERVIEW per interview,
        # on randomly chosen main questions). The AI never
        # decides this; it only provides the question text.
        #
        # A slot that was missed because the candidate
        # skipped / said "I don't know" is carried over to
        # the next main question.
        # -------------------------------------------------

        else:

            print(
                f"Follow-up slots         : "
                f"{follow_up_slots}"
            )

            print(
                f"Follow-up due now       : "
                f"{follow_up_due}"
            )

            if follow_up_due:

                # Prefer the question the evaluator already
                # wrote from this answer; otherwise generate
                # one from the candidate's answer.

                follow_up_question = (
                    ai_follow_up_question
                    if (
                        ai_follow_up_required
                        and ai_follow_up_question
                    )
                    else None
                )

                if follow_up_question:

                    follow_up_required = True

                    print(
                        "FOLLOW-UP APPROVED"
                    )

                    print(
                        f"Follow-up number: "
                        f"{follow_ups_used + 1}"
                    )

                else:

                    follow_up_required = False

                    print(
                        "FOLLOW-UP GENERATION FAILED - "
                        "will retry on next main question."
                    )

            else:

                follow_up_required = False
                follow_up_question = None

        print(
            f"Final follow-up decision: "
            f"{follow_up_required}"
        )

        print("=" * 70)

        logger.info(
            "Follow-up decision completed request_id=%s "
            "elapsed_seconds=%.3f policy_db_seconds=%.3f "
            "generation_seconds=%.3f required=%s",
            request_id,
            perf_counter() - follow_up_decision_started,
            follow_up_policy_db_seconds,
            follow_up_generation_seconds,
            follow_up_required,
        )

        # =================================================
        # 16. CREATE ANSWER
        # =================================================

        persistence_started = perf_counter()
        answer = Answer(
            session_id=answer_data.session_id,

            question_id=answer_data.question_id,

            answer_text=answer_text,

            audio_url=answer_data.audio_url,
        )

        db.add(answer)

        db.flush()

        # =================================================
        # 17. SAVE SCORE
        # =================================================

        try:

            score = Score(
                answer_id=answer.id,

                relevance=evaluation[
                    "relevance"
                ],

                accuracy=evaluation[
                    "accuracy"
                ],

                technical_knowledge=evaluation[
                    "technical_knowledge"
                ],

                completeness=evaluation[
                    "completeness"
                ],

                communication=evaluation[
                    "communication"
                ],

                overall_score=evaluation[
                    "overall_score"
                ],
            )

            db.add(score)

        except (
            KeyError,
            TypeError,
            ValueError,
        ) as exc:

            raise HTTPException(
                status_code=500,
                detail=(
                    "Invalid score returned by "
                    f"AI evaluation: {str(exc)}"
                ),
            )

        # =================================================
        # 18. SAVE FEEDBACK
        # =================================================

        feedback = Feedback(
            answer_id=answer.id,

            feedback_text=str(
                evaluation[
                    "feedback_text"
                ]
            ).strip(),

            follow_up_required=(
                follow_up_required
            ),

            follow_up_question=(
                follow_up_question
            ),
        )

        db.add(feedback)

        if follow_up_required and follow_up_question:
            follow_up_question = follow_up_question.strip()
            existing_follow_up = (
                db.query(Question)
                .filter(
                    Question.session_id == answer_data.session_id,
                    Question.parent_question_id == question.id,
                )
                .first()
            )
            if existing_follow_up is not None:
                follow_up_question = existing_follow_up.question
                follow_up_question_id = existing_follow_up.id
            else:
                follow_up_record = Question(
                    session_id=answer_data.session_id,
                    parent_question_id=question.id,
                    question=follow_up_question,
                    category=question.category,
                    difficulty=question.difficulty,
                    type=question.type,
                    question_order=question.question_order,
                    created_at=datetime.now(timezone.utc),
                )
                db.add(follow_up_record)
                db.flush()
                follow_up_question_id = follow_up_record.id

        db.flush()
        logger.info(
            "Answer and evaluation persistence staged request_id=%s "
            "elapsed_seconds=%.3f",
            request_id,
            perf_counter() - persistence_started,
        )

        # =================================================
        # 19. FOLLOW-UP REQUIRED
        # =================================================

        if follow_up_required:

            print()
            print("=" * 70)
            print("FOLLOW-UP REQUIRED")
            print("=" * 70)

            print(
                f"Follow-up question: "
                f"{follow_up_question}"
            )

            print(
                f"Follow-up number: "
                f"{follow_ups_used + 1}"
            )

            print(
                "Waiting for candidate YES/NO..."
            )

            print("=" * 70)

            next_action = (
                "ask_follow_up_confirmation"
            )

            next_question_response = None

        # =================================================
        # 20. NO FOLLOW-UP
        # =================================================

        else:

            print()
            print("=" * 70)
            print("MOVING TO NEXT MAIN QUESTION")
            print("=" * 70)

            # -------------------------------------------------
            # IMPORTANT:
            #
            # Answer is already flushed to DB above.
            #
            # Therefore interview_service can safely verify
            # that the current main question has been answered.
            #
            # If current question is:
            #
            # Q1 -> move to Q2
            #
            # Follow-up of Q1 -> move to Q2
            #
            # Q5 -> complete
            # -------------------------------------------------

            next_question_started = perf_counter()
            next_question = (
                move_to_next_question(
                    db=db,
                    session_id=answer_data.session_id,
                    interview_session=session,
                )
            )
            logger.info(
                "Next question retrieval completed request_id=%s "
                "elapsed_seconds=%.3f question_found=%s",
                request_id,
                perf_counter() - next_question_started,
                next_question is not None,
            )

            # =================================================
            # SAFETY CHECK
            # =================================================

            if (
                next_question is not None
                and next_question.parent_question_id
                is not None
            ):

                print(
                    "WARNING: "
                    "move_to_next_question returned "
                    "a follow-up question."
                )

                print(
                    "This is invalid."
                )

                print(
                    "Ignoring returned follow-up."
                )

                next_question = None

            # =================================================
            # NEXT MAIN QUESTION
            # =================================================

            if next_question is not None:

                next_action = "next_question"

                next_question_response = (
                    NextQuestionResponse(
                        id=next_question.id,

                        question=next_question.question,

                        category=next_question.category,

                        difficulty=next_question.difficulty,

                        type=next_question.type,

                        question_order=(
                            next_question.question_order
                        ),
                    )
                )

                print(
                    "NEXT MAIN QUESTION FOUND"
                )

                print(
                    f"Next question: "
                    f"{next_question.question}"
                )

                print(
                    f"Next question number: "
                    f"{next_question.question_order}"
                )

            # =================================================
            # INTERVIEW COMPLETE
            # =================================================

            else:

                next_action = "complete"

                next_question_response = None

                session.status = "completed"

                if session.ended_at is None:

                    session.ended_at = (
                        datetime.now(timezone.utc)
                    )

                db.add(session)

                print()
                print("=" * 70)
                print("INTERVIEW COMPLETED")
                print("=" * 70)

        # =================================================
        # 21. GENERATE REPORT
        # =================================================

        if next_action == "complete":

            db.flush()

            report_started = perf_counter()
            try:

                generate_interview_report(
                    db=db,
                    session_id=answer_data.session_id,
                )

                print(
                    "Interview report generated."
                )

            except Exception as report_error:

                # Report failure should NOT undo
                # interview completion.

                print(
                    "WARNING: "
                    "Report generation failed:"
                )

                print(
                    str(report_error)
                )
            finally:
                logger.info(
                    "Interview report stage completed request_id=%s "
                    "elapsed_seconds=%.3f",
                    request_id,
                    perf_counter() - report_started,
                )

        # =================================================
        # 22. COMMIT
        # =================================================

        commit_started = perf_counter()
        db.commit()
        invalidate_session(answer_data.session_id)
        commit_seconds = perf_counter() - commit_started
        backend_timing["db_ms"] = int(backend_timing["db_ms"]) + round(
            (perf_counter() - persistence_started) * 1000
        )

        # =================================================
        # 23. RETURN RESULT
        # =================================================

        result = EvaluationResponse(

            answer_id=answer.id,
            candidate_skipped=candidate_skipped,

            relevance=evaluation[
                "relevance"
            ],

            accuracy=evaluation[
                "accuracy"
            ],

            technical_knowledge=evaluation[
                "technical_knowledge"
            ],

            completeness=evaluation[
                "completeness"
            ],

            communication=evaluation[
                "communication"
            ],

            overall_score=evaluation[
                "overall_score"
            ],

            feedback_text=str(
                evaluation[
                    "feedback_text"
                ]
            ).strip(),

            follow_up_required=(
                follow_up_required
            ),

            follow_up_question=(
                follow_up_question
            ),
            follow_up_question_id=follow_up_question_id,

            next_action=next_action,

            next_question=(
                next_question_response
            ),
        )
        logger.info(
            "Answer processing completed request_id=%s "
            "persistence_seconds=%.3f commit_seconds=%.3f "
            "total_seconds=%.3f "
            "next_action=%s",
            request_id,
            perf_counter() - persistence_started,
            commit_seconds,
            perf_counter() - processing_started,
            next_action,
        )
        return result

    # =====================================================
    # HTTP ERROR
    # =====================================================

    except HTTPException as exc:

        db.rollback()
        logger.info(
            "Answer processing rejected request_id=%s status=%s "
            "total_seconds=%.3f",
            request_id,
            exc.status_code,
            perf_counter() - processing_started,
        )

        raise

    # =====================================================
    # UNKNOWN ERROR
    # =====================================================

    except Exception as exc:

        db.rollback()
        logger.exception(
            "Answer processing failed request_id=%s error_type=%s "
            "total_seconds=%.3f",
            request_id,
            type(exc).__name__,
            perf_counter() - processing_started,
        )

        print()
        print("=" * 70)
        print("PROCESS ANSWER ERROR")
        print("=" * 70)

        print(
            f"Error type: "
            f"{type(exc).__name__}"
        )

        print(
            f"Error: "
            f"{str(exc)}"
        )

        print("=" * 70)

        raise HTTPException(
            status_code=(
                status.HTTP_500_INTERNAL_SERVER_ERROR
            ),
            detail=(
                "Failed to process interview answer"
            ),
        )
    finally:
        total_server_ms = round(
            (perf_counter() - processing_started) * 1000
        )
        db_tracking = stop_db_statement_tracking()
        db_tracking_count = int(db_tracking["count"])
        db_tracking_elapsed = round(
            float(db_tracking["elapsed_ms"]),
            3,
        )
        db_tracking_average = round(
            db_tracking_elapsed / db_tracking_count,
            3,
        ) if db_tracking_count else 0.0
        logger.info(
            "[BARGEIN] db-statements request_id=%s "
            "count=%d round_trip_total_ms=%.3f "
            "round_trip_avg_ms=%.3f",
            request_id,
            db_tracking_count,
            db_tracking_elapsed,
            db_tracking_average,
        )
        try:
            guard_call_ms = int(backend_timing["guard_call_ms"])
        except (TypeError, ValueError):
            overhead_ms = total_server_ms
        else:
            overhead_ms = max(0, total_server_ms - guard_call_ms)
        logger.info(
            "[BARGEIN] backend-timing request_id=%s guard_model=%s "
            "guard_call_ms=%s guard_input_tokens=%s guard_output_tokens=%s "
            "guard_output_chars=%s guard_result=%s fallback_ms=%s db_ms=%s "
            "overhead_ms=%d total_server_ms=%d path=%s",
            request_id,
            backend_timing["guard_model"],
            backend_timing["guard_call_ms"],
            backend_timing["guard_input_tokens"],
            backend_timing["guard_output_tokens"],
            backend_timing["guard_output_chars"],
            backend_timing["guard_result"],
            backend_timing["fallback_ms"],
            backend_timing["db_ms"],
            overhead_ms,
            total_server_ms,
            backend_timing["path"],
        )


def _pending_evaluation_response(
    answer: Answer,
    *,
    next_action: str,
    next_question: Question | None = None,
    follow_up_question: str | None = None,
    follow_up_question_id=None,
    candidate_skipped: bool = False,
) -> EvaluationResponse:
    return EvaluationResponse(
        answer_id=answer.id,
        candidate_skipped=candidate_skipped,
        relevance=0,
        accuracy=0,
        technical_knowledge=0,
        completeness=0,
        communication=0,
        overall_score=0,
        feedback_text=PENDING_FEEDBACK_TEXT,
        follow_up_required=bool(follow_up_question),
        follow_up_question=follow_up_question,
        follow_up_question_id=follow_up_question_id,
        next_action=next_action,
        next_question=(
            NextQuestionResponse(
                id=next_question.id,
                question=next_question.question,
                category=next_question.category,
                difficulty=next_question.difficulty,
                type=next_question.type,
                question_order=next_question.question_order,
            )
            if next_question is not None
            else None
        ),
    )


def _fast_next_question(
    *,
    db: Session,
    session: InterviewSession,
    question: Question,
    configuration: InterviewConfiguration,
    answer_data: AnswerCreate,
    answer_text: str,
    is_follow_up: bool,
    candidate_skipped: bool,
    request_id: str,
    processing_started: float,
    timing: dict[str, object],
) -> EvaluationResponse | InterviewGuardDecision | FastGuardFailure | None:
    """Answer -> next step in about 3-5 seconds.

    The slow AI scoring (up to 3 x 20 s) is NEVER awaited here. Only one
    short AI call runs in the foreground (guard, or guard + follow-up
    question), then the answer is saved and the candidate moves on:
      * normal question  -> next main question
      * follow-up due    -> follow-up offer (question written in the
                            same short call)
      * last question    -> interview completed, report is built in
                            the background
    Scores + feedback are written in the background while the candidate
    is already hearing the next question.

    Returns None only in an unexpected state; then the full
    synchronous path runs.
    """

    # ---- is a follow-up due on this main question?
    follow_up_due = False
    follow_ups_used = 0
    if not is_follow_up:
        follow_up_read_started = perf_counter()
        follow_ups_used = get_follow_up_count(
            db=db,
            session_id=answer_data.session_id,
        )
        follow_up_limit = max_follow_ups(configuration)
        follow_up_slots = get_follow_up_slots(
            db=db,
            session_id=answer_data.session_id,
            limit=follow_up_limit,
        )
        slots_reached = sum(
            1 for slot in follow_up_slots
            if slot <= question.question_order
        )
        follow_up_due = (
            slots_reached > follow_ups_used
            and follow_ups_used < follow_up_limit
            and not candidate_skipped
            and str(question.category or "").lower() != "compulsory"
        )
        _log_slow_db_phase(
            request_id,
            "follow_up_count_and_slots",
            follow_up_read_started,
        )
        timing["db_ms"] = int(timing["db_ms"]) + round(
            (perf_counter() - follow_up_read_started) * 1000
        )

    # ---- ONE short AI call: guard (+ follow-up text when due)
    follow_up_text = None
    existing_follow_up = None
    existing_follow_up_preloaded = False
    next_question = None
    next_question_preloaded = False
    if not candidate_skipped:
        guard_started = perf_counter()
        if PARALLEL_GUARD_DB_READS:
            with ThreadPoolExecutor(
                max_workers=1,
                thread_name_prefix="fast-guard",
            ) as guard_executor:
                if follow_up_due:
                    guard_future = guard_executor.submit(
                        quick_guard_with_follow_up,
                        question.question,
                        answer_text,
                        difficulty=configuration.difficulty,
                        knowledge_expectation=configuration.knowledge_expectation,
                        request_id=request_id,
                        timing=timing,
                    )
                else:
                    guard_future = guard_executor.submit(
                        quick_guard,
                        question.question,
                        answer_text,
                        request_id=request_id,
                        timing=timing,
                    )

                parallel_read_started = perf_counter()
                if follow_up_due:
                    existing_follow_up = (
                        db.query(Question)
                        .filter(
                            Question.session_id == answer_data.session_id,
                            Question.parent_question_id == question.id,
                        )
                        .first()
                    )
                    existing_follow_up_preloaded = True
                    _log_slow_db_phase(
                        request_id,
                        "existing_follow_up_prefetch",
                        parallel_read_started,
                    )
                else:
                    current_order = max(
                        1,
                        int(session.current_question or 1),
                    )
                    next_question = _find_cached_next_main_question(
                        db=db,
                        session_id=answer_data.session_id,
                        next_order=current_order + 1,
                    )
                    next_question_preloaded = True
                    _log_slow_db_phase(
                        request_id,
                        "next_main_question_prefetch",
                        parallel_read_started,
                    )
                timing["db_ms"] = int(timing["db_ms"]) + round(
                    (perf_counter() - parallel_read_started) * 1000
                )

                guard_result = guard_future.result()
            if follow_up_due:
                decision, follow_up_text = guard_result
            else:
                decision = guard_result
        elif follow_up_due:
            decision, follow_up_text = quick_guard_with_follow_up(
                question.question,
                answer_text,
                difficulty=configuration.difficulty,
                knowledge_expectation=configuration.knowledge_expectation,
                request_id=request_id,
                timing=timing,
            )
        else:
            decision = quick_guard(
                question.question,
                answer_text,
                request_id=request_id,
                timing=timing,
            )
        guard_elapsed = perf_counter() - guard_started
        if isinstance(decision, FastGuardFailure):
            db.rollback()
            logger.info(
                "[BARGEIN] fast guard failed -> sync fallback "
                "request_id=%s reason=%s",
                request_id,
                decision.reason,
            )
            return decision

        logger.info(
            "Fast path guard request_id=%s elapsed_seconds=%.3f "
            "server_guard_ms=%d outcome=%s follow_up_due=%s "
            "follow_up_ready=%s",
            request_id,
            guard_elapsed,
            round(guard_elapsed * 1000),
            decision.category if decision else "ANSWER",
            follow_up_due,
            bool(follow_up_text),
        )
        if decision is not None:
            db.rollback()
            return decision
    else:
        timing["guard_result"] = "skipped"

    # ---- save the answer
    answer_write_started = perf_counter()
    answer = Answer(
        session_id=answer_data.session_id,
        question_id=answer_data.question_id,
        answer_text=answer_text,
        audio_url=answer_data.audio_url,
    )
    db.add(answer)
    db.flush()

    # ---- A. follow-up offer
    if follow_up_due and follow_up_text:
        if not existing_follow_up_preloaded:
            existing_follow_up = (
                db.query(Question)
                .filter(
                    Question.session_id == answer_data.session_id,
                    Question.parent_question_id == question.id,
                )
                .first()
            )
        if existing_follow_up is not None:
            follow_up_record = existing_follow_up
        else:
            follow_up_record = Question(
                session_id=answer_data.session_id,
                parent_question_id=question.id,
                question=follow_up_text,
                category=question.category,
                difficulty=question.difficulty,
                type=question.type,
                question_order=question.question_order,
                created_at=datetime.now(timezone.utc),
            )
            db.add(follow_up_record)

        # counts this follow-up immediately; the background job fills
        # in the real feedback text later
        db.add(
            Feedback(
                answer_id=answer.id,
                feedback_text=PENDING_FEEDBACK_TEXT,
                follow_up_required=True,
                follow_up_question=follow_up_record.question,
            )
        )
        db.flush()
        db.commit()
        invalidate_session(answer_data.session_id)
        timing["db_ms"] = int(timing["db_ms"]) + round(
            (perf_counter() - answer_write_started) * 1000
        )
        _log_slow_db_phase(
            request_id,
            "answer_and_follow_up_write",
            answer_write_started,
        )

        schedule_answer_evaluation(
            answer_data.session_id,
            answer.id,
            request_id=request_id,
        )
        logger.info(
            "Fast follow-up offer returned request_id=%s "
            "total_seconds=%.3f follow_ups_used=%s",
            request_id,
            perf_counter() - processing_started,
            follow_ups_used + 1,
        )
        return _pending_evaluation_response(
            answer,
            next_action="ask_follow_up_confirmation",
            follow_up_question=follow_up_record.question,
            follow_up_question_id=follow_up_record.id,
            candidate_skipped=candidate_skipped,
        )

    # ---- B. next main question / C. interview complete
    if (
        not next_question_preloaded
        and PARALLEL_GUARD_DB_READS
        and not candidate_skipped
    ):
        current_order = max(
            1,
            int(session.current_question or 1),
        )
        parallel_read_started = perf_counter()
        next_question = _find_cached_next_main_question(
            db=db,
            session_id=answer_data.session_id,
            next_order=current_order + 1,
        )
        next_question_preloaded = True
        timing["db_ms"] = int(timing["db_ms"]) + round(
            (perf_counter() - parallel_read_started) * 1000
        )
        _log_slow_db_phase(
            request_id,
            "next_main_question_prefetch",
            parallel_read_started,
        )

    next_question = move_to_next_question(
        db=db,
        session_id=answer_data.session_id,
        interview_session=session,
        preloaded_next_question=next_question,
        next_question_preloaded=next_question_preloaded,
    )
    if next_question is not None and next_question.parent_question_id is not None:
        # unexpected - undo and let the full path decide
        db.rollback()
        return None

    if next_question is None:
        session.status = "completed"
        if session.ended_at is None:
            session.ended_at = datetime.now(timezone.utc)
        db.add(session)

    db.commit()
    invalidate_session(answer_data.session_id)
    timing["db_ms"] = int(timing["db_ms"]) + round(
        (perf_counter() - answer_write_started) * 1000
    )
    _log_slow_db_phase(
        request_id,
        "answer_and_question_progression_write",
        answer_write_started,
    )

    schedule_answer_evaluation(
        answer_data.session_id,
        answer.id,
        request_id=request_id,
    )

    if next_question is None:
        schedule_report_generation(answer_data.session_id)
        logger.info(
            "Fast completion returned request_id=%s total_seconds=%.3f "
            "(evaluation + report continue in background)",
            request_id,
            perf_counter() - processing_started,
        )
        return _pending_evaluation_response(
            answer,
            next_action="complete",
            candidate_skipped=candidate_skipped,
        )

    logger.info(
        "Fast next question returned request_id=%s total_seconds=%.3f "
        "(evaluation continues in background)",
        request_id,
        perf_counter() - processing_started,
    )
    return _pending_evaluation_response(
        answer,
        next_action="next_question",
        next_question=next_question,
        candidate_skipped=candidate_skipped,
    )
