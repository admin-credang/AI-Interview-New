from fastapi import (
    APIRouter,
    Depends,
    Header,
    HTTPException,
    Response,
    status,
)
from sqlalchemy.orm import Session

from app.database import get_db
from app.models.user import User

from app.schemas.answer import AnswerCreate
from app.schemas.evaluation import EvaluationResponse

from app.api.auth.dependencies import get_current_user
from app.services.answer_service import process_answer
from app.services.interruption_service import InterviewGuardDecision
from app.services.request_tracking import answer_request_id


router = APIRouter(
    prefix="/answers",
    tags=["Answers"]
)


@router.post(
    "",
    response_model=None,
    status_code=status.HTTP_201_CREATED
)
def submit_answer(
    answer_data: AnswerCreate,
    response: Response,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    request_id_header: str | None = Header(
        default=None,
        alias="X-Answer-Request-ID",
    ),
):
    """
    Submit a candidate answer for evaluation.

    Authentication and candidate authorization are handled here.
    The actual interview-answer business logic is handled by
    answer_service.process_answer() so it can also be reused
    by the Dialogflow CX webhook.
    """

    if current_user.role != "candidate":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only candidates can submit answers"
        )

    request_id = answer_request_id(request_id_header)
    result = process_answer(
        db=db,
        answer_data=answer_data,
        candidate_id=current_user.id,
        request_id=request_id,
    )

    if isinstance(result, InterviewGuardDecision):
        response.status_code = status.HTTP_200_OK
        return {
            "interview_guard": {
                "category": result.category,
                "response": result.response,
                "question_id": str(answer_data.question_id),
            }
        }

    if not isinstance(result, EvaluationResponse):
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Answer processing returned an invalid result.",
        )

    # Candidates never receive scores or AI feedback. The
    # evaluation is saved for the interviewer's report only.
    return {
        "answer_id": result.answer_id,
        "follow_up_required": result.follow_up_required,
        "follow_up_question": result.follow_up_question,
        "next_action": result.next_action,
        "next_question": result.next_question,
    }