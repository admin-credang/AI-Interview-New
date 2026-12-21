---
title: Monitoring (proctoring) and interview reports
category: reports
---

## What does monitoring (cheating detection) check?

Monitoring is one switch per interview ("Cheating detection", off by default). When on, the candidate's camera starts automatically and cannot be turned off, and the system checks during the whole interview for: no face in view, more than one face, eyes looking away from the screen, looking down or eyes closed for long, a mobile phone held up to the camera, and leaving the interview page. Every event is time-stamped and appears on the candidate profile and in the PDF report. Candidates are told about monitoring before they start and must allow their camera.

Keywords: proctoring, monitoring, cheating detection, face detection, phone detection, gaze, eye tracking

## Eye detection level

Interviewers can choose the eye detection level: **Low** counts only clear look-aways (fewest false alarms), **Medium** is balanced, and **High** also counts small look-aways. Candidates are asked to look at the screen, not the camera.

Keywords: eye detection level, gaze sensitivity, false alarms, low medium high

## What is in the candidate PDF report?

The PDF report is one short report of about 4 pages. It contains the candidate and interview details, the overall score, the final review status and per-skill scores, the ID check (when used), the monitoring summary, the Human-or-AI check, the "Eye Movement Detection + AI Answer Check" block (gaze on screen, off-screen glances, reading pattern, review score, AI-answer risk, the main reasons per flagged answer and one row per question), pattern checks (phone beside the laptop, second monitor, thinking vs reading), the eye-movement screen map (where on the screen the candidate looked, and spots looked at again = MATCH), a detections summary with the first timeline examples, up to 8 evidence photos, and Question feedback with every question, the candidate's full answer, the marks and the feedback. It can be downloaded from Reports or the candidate page, and (with the "PDF attached to the report mail" module) is attached to the interviewer's report e-mail when a candidate finishes or is stopped.

Keywords: pdf report, download report, report contents, interview report, what is included in the report, report contents, report sections

## Integrity report and AI answer check

The integrity report gives a final review status with reasons, marks by question and category, a monitoring summary (phone, reading, typing sounds, voice, coverage), per-question answer structure (natural, partly or structured - structured can look read), thinking vs reading patterns, and an event timeline. The **AI answer check** reads all answers together and estimates, per answer, how likely the candidate recited an AI-written (ChatGPT) or copied text instead of speaking in their own words. All of these are review indicators for the interviewer, never proof.

Keywords: integrity, ai answer detection, chatgpt detection, reading answers, copied answers, cheating report

## Human or AI check

An interviewer-only flag answers: was a real, live human answering in their own words, or are there signs of an AI (deepfake, virtual camera, AI-written answers)? It combines signals already collected: virtual camera software (e.g. OBS, ManyCam), blinking rate, head movement, how much of the time one face was visible, extra faces, voice signals and AI-likeness of the answers. It is an indicator that a person must review.

Keywords: deepfake, virtual camera, human or ai, liveness, fake candidate

## Are monitoring flags proof of cheating?

No. Flags are webcam-based estimates that a person must review. Lighting, glasses, camera height and habits affect them, and a quick look away while thinking is normal. The report must always be reviewed by a person before any decision is made.

Keywords: false positive, proof, accuracy of monitoring, flag meaning

## Eye movement (Random Forest) and the screen map

At the start of a monitored interview the candidate sees 25 white dots on a dark screen for about 40 seconds (eye calibration, once per interview). A Random Forest model is trained for that candidate and then predicts, during the whole interview, where on the screen (9 zones, X / Y in cm) the candidate is looking. Looking at the same spot again 5-300 seconds later (within 2 cm) is a MATCH, a sign of reading. If the calibration is skipped, the gaze is estimated from head and eye angles instead, and the report says why. The report shows the screen map, the counts and the closest MATCHes. These are indicators for the interviewer, not proof.

## Screen sharing check (AI)

The interviewer can switch on "Screen sharing check (AI)" in the interview's Features. It is ON by default. In the lobby the candidate must click "Share entire screen" and share the ENTIRE screen (not a window or a tab); the Start button stays locked until they do. The same share is used during the interview, and the interview page asks again if sharing stops. Every ~12 seconds an AI vision model looks at the shared screen and flags ChatGPT or other AI tools, Google or answer websites, notes, chat apps, code with ready solutions and remote-control or meeting apps. Every finding is listed in the candidate's monitoring events, and up to 2 screenshots of the findings are added to the report and the PDF as photos. Stopping the share, refusing it, sharing only a window and a second connected monitor are also listed. The candidate never sees the verdict. It needs OPENAI_API_KEY on the server and works on desktop Chrome, Edge and Firefox, not on phones. These are indicators for the interviewer, not proof.

Keywords: screen share, screen sharing, share screen, ChatGPT on screen, second monitor, screenshot

## Full interview video recording and HR live controls

"Full interview video recording" is ON by default (Interview Controls -> Features -> Interview recording & HR controls). In the lobby the candidate sees what is recorded and monitored and must tick "I agree that this interview is video recorded"; the Start button stays locked until they do. The recording starts by itself when the interview starts and stops when it ends. It uses the same camera as AI monitoring and Live Guard, plus the microphone when "Record the candidate's voice" is ON. The video is uploaded in 10-second parts to private storage (Supabase Storage when SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set, otherwise the server's recordings folder). On the Live monitoring page the interviewer sees Recording, AI monitoring, Live Guard and Audio status and can Pause / Resume the recording or End the interview. The full video, its status (complete, some parts missing, or interrupted when the browser closed) and the pause timeline are in the candidate's report under "Interview recording". Recording OFF means no video is saved; AI monitoring and Live Guard still follow their own switches.

Keywords: video recording, record interview, recording consent, pause recording, end interview, HR controls, playback
