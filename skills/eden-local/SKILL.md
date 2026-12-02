---
name: eden-local
description: Set up and use Eden, the on-device context partner. Use when the user asks to "set up eden", give this agent access to their local notes/files as context, or put Eden in front of the agent's model. Eden runs entirely on the user's machine; nothing leaves it.
---

# Eden local setup

Eden gives this agent the user's local context (notes, files) with zero code changes: a proxy sits in front of
the model endpoint and injects relevant, cited context into every call. Everything runs on the user's machine.

## Setting up Eden (do this when the user says "set up eden")

1. **Install the binary** (skip if `eden-local` is already on PATH):

   ```bash
   curl -fsSL https://github.com/Knihalani/Eden/releases/latest/download/install-eden-local.sh | bash
   ```

   On Windows use `install-eden-local.ps1` instead. Add the printed install directory to PATH for this session.

2. **Ask the user which directories Eden may read** (e.g. `~/notes`, `~/Documents`) if they haven't said, then run:

   ```bash
   eden-local setup <path> [more paths…]
   ```

   This one command generates and persists the token, writes the source configuration, and detects the local
   model endpoint (Ollama, LM Studio). It is idempotent — rerunning never rotates the token.

3. **Start the stack**:

   ```bash
   eden-local proxy
   ```

   This boots the runtime automatically and serves an OpenAI- and Anthropic-compatible endpoint on
   `http://127.0.0.1:8791/v1`. No environment variables are needed. Keep it running in the background
   (`nohup eden-local proxy &`); the runtime stops when the proxy stops.

4. **Point this agent at the proxy**: set the model client base URL to `http://127.0.0.1:8791/v1`
   (Anthropic SDKs: `http://127.0.0.1:8791`) and send header `x-eden-user-id` with any stable user id.
   The upstream model key is passed through unchanged — Eden adds context, nothing else.

## Rules

- Never print or commit the contents of `~/.eden/token` — it is the local API credential.
- If `eden-local setup` reports no model endpoint detected, the user needs Ollama/LM Studio running or
  `EDEN_PROXY_UPSTREAM` set to their provider (e.g. `https://api.openai.com/v1`); then rerun setup or export it.
- `eden-local doctor` diagnoses an embedded integration; `eden-local --help` lists everything.
- Eden fails open: if it is unreachable, the agent works exactly as before, just without extra context.
