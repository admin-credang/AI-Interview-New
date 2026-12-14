# Chatbot knowledge base (Ava)

These Markdown files are the knowledge base that the website chatbot ("Ava",
`POST /contact/chat`) searches before it answers. Only the few sections that
match a question are sent to the AI model - never the whole knowledge base.

## How to edit

* One file per topic. Each file starts with a small header:

  ```
  ---
  title: Interview creation and configuration
  category: workflow
  ---
  ```

* Every `## Heading` starts one **section**. A section is the unit that is
  retrieved, so keep each one about a single question or feature (roughly
  50-250 words). Very long sections are split automatically.
* Write plain, factual sentences that describe what the application really
  does. Do not add features, prices or promises that are not in the product.
* Optional: a line `Keywords: a, b, c` inside a section adds extra search words
  (synonyms users might type). It is used for search and not shown to users.
* This `README.md` is ignored by the chatbot.

After editing, restart the backend. If `OPENAI_API_KEY` is set, embeddings are
rebuilt automatically (they are cached by content hash, so unchanged files are
not re-embedded).

Check what a question retrieves:

```
cd backend
python -m app.contact.rag "how do I invite a candidate?"
```
