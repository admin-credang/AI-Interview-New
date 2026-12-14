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
