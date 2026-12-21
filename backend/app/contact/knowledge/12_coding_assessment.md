# Coding assessment (CodePad)

An interview can end with a coding round. The interviewer turns it on in
Interview Controls -> Coding.

## Interviewer settings
- Coding assessment ON / OFF (it can be turned ON only after at least one problem with test cases is added).
- Languages: Python 3, Java, C++, JavaScript (Node.js), C.
- Duration in minutes (5 - 180) for the whole coding round.
- Problems to give: the first N problems of the list are given.
- Auto evaluation: every Submit is scored at once on all test cases.
- Hidden test cases: judged on Submit; the candidate never sees them.
- Candidate can run with own input.
- Each problem has a statement, difficulty, time limit per test, an output check
  (same text, same words, exact, numbers with rounding, lines in any order),
  visible example tests, hidden tests, weights and optional starter code.
- "Check solution" runs a correct solution on every test to prove the expected outputs are right.

## Candidate experience
- After the AI questions the candidate sees the coding round in the same interview.
  Camera, video recording, screen sharing check and tab-switch monitoring stay on.
- Run examples / Run with my input / Submit. The timer is kept by the server; when it
  ends, the latest code of every problem is submitted automatically.
- Code is kept in the browser while typing, so a page reload does not lose it.

## Report
- Coding score (0 - 100, average of the problems, best submit of each problem),
  tests passed, language, status (passed, wrong answer, compile error, time limit...),
  submission time, time used, number of runs, large pastes, and the full code.
- Shown in the candidate report in the dashboard and in the PDF report.

## Technical
- Code runs on OnlineCompiler.io (isolated sandboxes), never on our server.
- Backend .env: ONLINECOMPILER_API_KEY (required), optional ONLINECOMPILER_BASE_URL,
  CODING_DAILY_RUN_LIMIT (default 3000 runs per day per server), CODING_COMPILER_PYTHON etc.
- Limits: code 64 KB, input 16 KB, 1 - 10 s per test, 256 MB memory, 80 runs per round,
  15 submits per problem, 2 s between runs.
