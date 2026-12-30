# Acme Fiber voice agent: Python

A customer calls a Sinch number and an AI agent answers through Voice Relay: Sinch does speech-to-text and text-to-speech, and this server only exchanges text with the agent. When the agent decides the call needs a human, or the customer presses 1, the server sends a single `PATCH` request to the customer's leg with the whole handoff described as a tree of SVAML commands and event handlers: play a transfer notice and hold music, dial the technicians in order, and, through `onAnswer`, `onTimeout`, `onBusy`, `onReject` and `onFailure`, decide what happens next. The first technician who answers hears a summary of the problem (the "whisper") and is bridged with the customer, and the AI leg hangs up. If a technician doesn't answer, declines the call or is busy, the next one is dialed. If nobody answers, a custom event tells the server, which sends a second `PATCH` so the customer is told to call again later.

```
Customer calls the Sinch number
   │
   ▼
Sinch answers and connects the call to the AI agent.
   │
   ▼
Customer talks with the AI agent
   │
   ├── the agent decides the call needs a human (transfer_to_human)
   └── or the customer presses 1
   │
   ▼
The server updates the live call with the transfer instructions.
   │
   ▼
Customer hears a transfer notice and hold music.
Sinch dials the first technician.
   │                            │
 answers                    no answer, busy
   │                        or declined
   │                            │
   ▼                            ▼
Technician hears a        Sinch dials the next one
short summary of the      (up to 3 technicians).
problem, then is                │
connected to the          If nobody answers:
customer.                 "Sorry, no technician is
                          available…" and hang up.
```

The use case, call flow and escalation rules are in [`docs/use-case.md`](../docs/use-case.md).

## Files

| File | Purpose |
| --- | --- |
| `config.py` | Loads and validates environment variables; creates the Sinch client. |
| `setup_service.py` | Sets the service STATIC call behavior with the SDK SVAML helpers. Run it again whenever the public URL changes. |
| `app.py` | Starlette server: `WS /relay` (Voice Relay, call state, the keypad option), `POST /customEvents` (the custom event when no technician answers) and `GET /health`. |
| `agent.py` | Google ADK agent (Gemini) with the `transfer_to_human` tool. |
| `handoff.py` | Builds the handoff SVAML with the SDK helpers, sends the `PATCH` and writes the handoff log. |
| `relay_protocol.py` | `RelayMessages`: parses and builds Voice Relay messages. |
| `call_sinch_phone_number.py` | Test helper: rings your phone from a Sinch number and bridges you with a call to `SINCH_NUMBER`. |

## Prerequisites

- Python 3.11 or later (required by Google ADK).
- A Sinch project with an access key (Dashboard → Settings → Access Keys).
- A Voice API v2 service with a phone number assigned to it. `setup_service.py` **overwrites that service's call behavior**.
- The voice region where your calls run. You set it as `SINCH_VOICE_REGION` in `.env` (step 2).
- A Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey).
- One to three technician mobiles.
- [ngrok](https://ngrok.com/) (or any tunnel that supports WebSockets).

## 1. Install

All commands in this README run from the `python/` directory, with the virtual environment created there (`python/.venv`) and activated.

```bash
cd python
python3 -m venv .venv   # python3 --version must be 3.11 or later
source .venv/bin/activate
pip install -r requirements.txt
```

On Windows, use `py -m venv .venv` and `.venv\Scripts\activate` instead.

## 2. Configure

```bash
cp .env.example .env
```

Fill in the Sinch credentials, `SINCH_SERVICE_ID`, `SINCH_NUMBER`, `SINCH_VOICE_REGION`, `TECHNICIAN_NUMBERS`, `HOLD_MUSIC_URL` and `LLM_API_KEY`. Leave `RELAY_PUBLIC_URL` for the next step.

| Variable | Purpose |
| --- | --- |
| `SINCH_PROJECT_ID`, `SINCH_KEY_ID`, `SINCH_KEY_SECRET` | SDK credentials |
| `SINCH_SERVICE_ID` | Service that answers the number |
| `SINCH_NUMBER` | Number assigned to `SINCH_SERVICE_ID`; caller ID shown to technicians |
| `SINCH_VOICE_REGION` | Voice region where your calls run: `NORTH_AMERICA`, `SOUTH_AMERICA`, `EUROPE`, `ASIA_PACIFIC`, `AUSTRALIA` or `GLOBAL`. `GLOBAL` sends each request to the closest region, it does not reach calls in every region. |
| `TECHNICIAN_NUMBERS` | Exactly three technician mobiles in dialing order, E.164, comma-separated. They are dialed as `tech-1`, `tech-2`, `tech-3` (`tech-2-failure`, `tech-3-failure` when dialed from `onFailure`). Repeat a number if you have fewer. |
| `RELAY_PUBLIC_URL` | Public `wss://…/relay` URL of this server. The custom event URL (`https://…/customEvents`) is built from it. |
| `HOLD_MUSIC_URL` | Public URL of the hold music (e.g. an MP3). It is played 9 times in a row, and the total must cover 3 × `DIAL_TIMEOUT_SECONDS` plus the whisper (about 70 s). The 12 s sample in `.env.example` covers that. |
| `LLM_API_KEY` | Gemini API key. The model is set by `LLM_MODEL` in `config.py` (`gemini-3.5-flash-lite`). |
| `TEST_FROM_NUMBER`, `TEST_PHONE_NUMBER` | Optional. Only for `call_sinch_phone_number.py` (step 6) |

## 3. Expose the server

In a separate terminal:

```bash
ngrok http 8000
```

Copy the `https://<host>` forwarding URL and set it in `.env` as a WebSocket URL:

```
RELAY_PUBLIC_URL=wss://<host>/relay
```

The free ngrok URL changes every time ngrok restarts. When it changes, update `.env` and repeat steps 4 and 5.

## 4. Start the server

```bash
uvicorn --factory app:create_app --port 8000
```

## 5. Update the service settings

This sets the service's call behavior: answer the call, bridge it and connect it to this server through Voice Relay.

```bash
python setup_service.py
```

Expected: `Service <id> updated: STATIC call behavior dialing wss://<host>/relay`.

## 6. Call the demo

Call `SINCH_NUMBER` from your phone. Use a phone that is not in `TECHNICIAN_NUMBERS`, so that you can answer as a technician on another one.

You hear the greeting. Describe a problem to talk to the agent, or press 1 to go straight to a technician. Then answer on a technician mobile to hear the whisper and talk to the customer, or decline the call to see Sinch dial the next technician, or don't answer any of them to hear the "no technician" message.

Each handoff is appended to `handoffs.jsonl` in the `python/` directory.

### If you can't call the number directly

If `SINCH_NUMBER` is in another country or your phone can't reach it, let Sinch call you instead. Add `TEST_FROM_NUMBER` (another Sinch number in the project) and `TEST_PHONE_NUMBER` (your phone) to `.env`, then run:

```bash
python call_sinch_phone_number.py
```

Your phone rings from `TEST_FROM_NUMBER`. When you answer, Sinch calls `SINCH_NUMBER` and connects both calls, so you talk to the demo as if you had dialed it. Each call is limited to 60 seconds.
