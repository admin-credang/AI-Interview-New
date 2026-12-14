---
title: Technical details of the AI Interview platform
category: technical
---

## Technology stack

- **Frontend**: React 19 single-page app built with Vite, styled with Tailwind CSS, routing with React Router, HTTP calls with Axios.
- **Backend**: Python FastAPI with SQLAlchemy models and a PostgreSQL database (DATABASE_URL), JWT sign-in tokens, Google sign-in.
- **AI models**: OpenAI models generate questions, follow-ups, answer evaluations, the company introduction and warm-up replies; an OpenAI vision model is used for the ID check; answers are transcribed by OpenAI speech-to-text (gpt-4o-mini-transcribe, with whisper-1 as fallback).
- **Voice**: Google Cloud Text-to-Speech voices (e.g. Chirp3-HD Kore); the browser's speech synthesis is a fallback.
- **Conversation flow**: Dialogflow CX drives the interview conversation steps.
- **Browser AI**: MediaPipe Tasks Vision (face landmarker and an object detector) runs in the candidate's browser for face, gaze and phone detection.
- **Hosting**: deployed on Vercel, with /api routed to the FastAPI backend.

Keywords: tech stack, architecture, technologies, react, fastapi, python, database, openai, built with

## How does the platform use AI during an interview?

1. Question generation from the role, configuration and resume (OpenAI).
2. Speech-to-text: the browser records the whole spoken answer and the server transcribes the complete recording word for word (more reliable than browser speech recognition for technical terms).
3. Evaluation of each answer on five criteria (0-100) and a decision on whether a follow-up is needed.
4. Report generation: AI summary, integrity indicators and the AI answer check.
5. In parallel, the browser runs computer-vision models for face, gaze and phone detection; monitoring events, summaries and snapshot evidence are sent to the server for the report.

Keywords: ai pipeline, how ai works, speech to text, transcription, computer vision, evaluation model, transcribe answers, how answers are transcribed, whisper

## How does this chatbot (Ava) work?

Ava uses Retrieval-Augmented Generation (RAG). The AI Interview knowledge base is split into small sections. For each question, Ava searches the knowledge base (keyword search with BM25, plus embedding-based semantic search when the OpenAI key is configured) and passes only the most relevant sections to the AI model, which writes the answer. General technical questions are answered from the model's general knowledge. Without an AI key, Ava answers from the matching knowledge-base section or built-in FAQ.

Keywords: chatbot, ava, rag, retrieval augmented generation, how does ava work, assistant
