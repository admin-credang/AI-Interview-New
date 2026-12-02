"""Regression: Kiruba 7 report - ChatGPT answers read aloud (speech-to-
text garbled them) while looking down / away. Q2, Q3, Q5 must be flagged,
the intro (Q1) and the short own answer (Q4) must not be called AI."""
import unittest
from datetime import datetime, timedelta, timezone

from app.services.human_ai_service import build_human_ai_report, readout_check
from app.services.integrity_report_service import build_integrity

Q = {
"Q1": ("Could you start by introducing yourself?", "My name is Vaikalakshmi. I am from Madurai. I have 2.5 years experience in Python development. Then I have the project, handled some project. I am previous company working for an ASPR. I have the one project there completed for a doctor appointment scheduler. They are using for Python, Firebase API, then long chain, long crop, and data science. So they are using the almost all technical skills that I am using and I am working. That's all. Thank you."),
"F1": ("Can you explain how you integrated Firebase API with Python in the doctor appointment scheduler project?", "Yeah, I used Python in backend programming languages to handle the Python logic and management appointments are booking. I process your requests and connected to the application with the database. I also used Python to manage the doctor availability and patient details for appointment scheduling and backend API operations."),
"Q2": ("Explain the difference between a list and a tuple in Python. When would you use a tuple instead of a list?", "Yeah, sure. In the main difference between list and tuple are mutability. A list is a mutable, which means we can add and remove or modify the element. A list use of secure brackets or square brackets, and a tuple is a immutable, which means we cannot modify the elements or after creation, so a tuple use the parentheses. When we should use the tuple inside a list, I use the tuple when the data should remain the constant and should not be changed, such as fixed appointment details or dates of the week. So lists are used for the variable changes for data, with the tuple are used to do a fixed data."),
"Q3": ("You have a dictionary containing user IDs as keys and their respective scores as values. How would you find the top three users with the highest scores?", "Yeah, I would use the Python shorter or functions with the dictionaries or items method to short used by the score in descending order and select the top three. I have the Python code I used to do the shorter to change the dictionary based on the score in descending order. The lambda function select the score and are using them square bracket or colon or three returns the top three users."),
"Q4": ("Imagine you need to ensure the reliability and readability of a Python codebase being developed by multiple team members. What best practices and tools would you use to achieve this?", "Python management it is the most reliability or Python developed by multiple and another very so also there using"),
"Q5": ("Describe a time when you had to explain a complex technical concept in Python to someone with less programming experience. How did you approach the communication to ensure understanding?", "in one of my Python project I had the explained the concept of a first compressionation and Lambda function the team member who had list the programming experience I started by understanding the current knowledge and explain the concept using the simple are real word examples are insert giving the Complaints are technical definition is and I completed your first comparison with an normal determination how both produce the same output I also Saturday small python code and examples of explain the each line step by step in the concept better and become more confident"),
}

START = datetime(2026, 11, 30, 8, 0, tzinfo=timezone.utc)


def at(mm, ss):
    return (START + timedelta(minutes=mm, seconds=ss)).isoformat()


ANSWERED = {"Q1": at(3, 30), "F1": at(4, 20), "Q2": at(5, 40), "Q3": at(7, 20),
            "Q4": at(978, 30), "Q5": at(980, 25)}
EVENTS = [
    {"type": "looking_down", "at": at(4, 52)}, {"type": "looking_down", "at": at(5, 10)},
    {"type": "looking_down", "at": at(5, 29)}, {"type": "looking_down", "at": at(6, 58)},
    {"type": "looking_down", "at": at(8, 10)}, {"type": "looking_down", "at": at(8, 27)},
    {"type": "looking_down", "at": at(8, 47)},
    {"type": "candidate_left_interview_page", "at": at(10, 18)},
    {"type": "looking_away", "at": at(977, 52)}, {"type": "looking_away", "at": at(978, 7)},
    {"type": "typing_sounds", "at": at(979, 23)},
    {"type": "looking_down", "at": at(979, 28)}, {"type": "looking_down", "at": at(980, 21)},
    {"type": "face_not_found", "at": at(980, 29)},
]
EVIDENCE = [
    {"type": "looking_down", "question": 2, "at": at(4, 52)},
    {"type": "looking_down", "question": 2, "at": at(5, 23)},
    {"type": "looking_down", "question": 2, "at": at(5, 29)},
    {"type": "repeated_looking_down", "question": 3, "at": at(6, 13)},
    {"type": "looking_down", "question": 3, "at": at(6, 57)},
    {"type": "looking_down", "question": 4, "at": at(8, 9)},
    {"type": "looking_down", "question": 4, "at": at(8, 46)},
    {"type": "repeated_looking_down", "question": 4, "at": at(9, 29)},
    {"type": "looking_off", "question": 4, "at": at(977, 54)},
    {"type": "looking_down", "question": 5, "at": at(979, 28)},
    {"type": "looking_down", "question": 5, "at": at(979, 55)},
    {"type": "looking_down", "question": 5, "at": at(980, 21)},
]
GAZE = {"questions": [
    {"question": n, "assessed": True, "gaze_pct": p, "glances": gl, "down_pct": 0, "points": 5}
    for n, p, gl in [(1, 100, 0), (2, 100, 0), (3, 94, 1), (4, 100, 0), (5, 93, 2)]
]}


def build():
    order = [("Q1", 1, False), ("F1", 1, True), ("Q2", 2, False), ("Q3", 3, False),
             ("Q4", 4, False), ("Q5", 5, False)]
    qa = [{"question": Q[k][0], "answer": Q[k][1], "is_follow_up": f,
           "answered_at": ANSWERED[k], "category": "technical"} for k, _, f in order]
    answers = [{"question": n, "text": Q[k][1], "q": Q[k][0]} for k, n, _ in order]
    flag = build_human_ai_report(
        identity=None, events=EVENTS, gaze=GAZE, liveness=None, answers=answers,
        camera_required=True, voice_answers=None, evidence=EVIDENCE, judge=None)
    integ = build_integrity(qa=qa, gaze=GAZE, flag=flag, events=EVENTS, evidence=EVIDENCE,
                            started_at=START.isoformat(), level="intermediate",
                            overall_score=59.6)
    return flag, integ


class Kiruba(unittest.TestCase):
    def test_readout_phrases(self):
        self.assertTrue(readout_check(Q["Q2"][1], Q["Q2"][0])["read_out"])
        self.assertTrue(readout_check(Q["Q3"][1], Q["Q3"][0])["read_out"])
        self.assertTrue(readout_check(Q["Q5"][1], Q["Q5"][0])["read_out"])
        self.assertFalse(readout_check(Q["Q1"][1], Q["Q1"][0])["read_out"])
        self.assertFalse(readout_check(Q["Q4"][1], Q["Q4"][0])["read_out"])

    def test_report(self):
        flag, integ = build()
        who = {r["label"]: r["who"] for r in integ["questions"]}
        self.assertEqual(who["Q2"], "AI")
        self.assertEqual(who["Q3"], "AI")
        self.assertEqual(who["Q5"], "AI")
        self.assertNotEqual(who["Q1"], "AI")
        self.assertNotEqual(who["Q4"], "AI")
        self.assertEqual(flag["verdict"], "AI_SUSPECTED")
        self.assertEqual(integ["final"]["status"], "PRIORITY")
        self.assertTrue(any("read aloud" in w for w in integ["final"]["why"]))
        self.assertTrue(any("long break" in w for w in integ["final"]["why"]))
        # one combined answer check: Human / AI result + structure
        q2 = next(r for r in integ["questions"] if r["label"] == "Q2")
        self.assertTrue(q2["answer_check"].startswith("AI - "))
        self.assertIn("structure:", q2["answer_check"])
        self.assertIn("Q2 AI (partly structured)", integ["structure_line"])


if __name__ == "__main__":
    unittest.main()
