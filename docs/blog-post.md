---
title: Warm transfer an AI voice agent call to a human with Sinch Voice API v2
published: false
tags: ai, voice, tutorial, sinch
---

AI voice agents handle routine calls well, but some calls need a person. When that happens, the caller shouldn't have to hang up, dial again and repeat everything.

What you want is a warm transfer: the customer stays on the line and hears hold music, and the technician who picks up first hears a short summary of the problem.

Sinch Voice API v2 lets you set up an AI agent that answers your customers' calls, and lets you change a call while it's in progress, for example to transfer it to a technician. In this post, you set up the transfer with a single request that configures the hold music and which technicians to dial and in what order. If nobody answers, a custom event lets your server know, so it can tell the customer that no technician is available.

Voice API v2 is in public preview, so features, limits, documentation, and behavior can still change.

For a deeper look at Voice Relay, services and call behaviors, see Gunnar Grosch's [Connect AI Agents to Phone Calls with Sinch Voice API v2](https://sinch.com/blog/ai-agent-phone-calls-voice-api-relay/). This post focuses on moving a live call from the AI agent to a human.

## What you'll build

**Acme Fiber** is a fictional internet provider. A customer calls its Sinch number and an AI support agent answers. The agent can walk the customer through simple fixes, like restarting the router. The customer gets to a human in one of two ways:

- **The agent transfers the call.** It calls a `transfer_to_human` tool when the customer asks for a person or when the call needs something it can't do, like a technician visit or a billing dispute.
- **The customer presses 1.** The greeting offers it as a shortcut to a technician. The agent isn't asked to decide anything, because the handoff starts anyway. The LLM only writes the summary that the technician hears, and if there was no conversation yet or the LLM fails, the handoff continues with a fixed summary.

From the customer's perspective, the handoff works like this:

1. The customer hears "I'm connecting you with a technician." and hold music while Sinch dials the technicians in order.
2. The first technician who answers hears a short summary of the problem written by the AI, and is then connected to the customer.
3. If nobody answers, the customer hears "Sorry, no technician is available right now. Please call us again later." and the call ends.

The full code is in the [sinch-sdk-voice-v2-demo](https://github.com/sinch/sinch-sdk-voice-v2-demo) repository. The demo is available in Python, Node.js and Java. The snippets in this post use Python with the [Sinch Python SDK](https://github.com/sinch/sinch-sdk-python), which has helpers to build every Voice API v2 command. They are shortened versions of the repository code: logging, error handling and constants are left out, and the three technicians' `dial` commands are written as one chain, while the repository builds them with a recursive function. The Node.js and Java versions are in the repository: [node](https://github.com/sinch/sinch-sdk-voice-v2-demo/tree/main/node) and [java](https://github.com/sinch/sinch-sdk-voice-v2-demo/tree/main/java). The agent uses Google's [Agent Development Kit (ADK)](https://google.github.io/adk-docs/) with Gemini, but both can be substituted with any framework and model that support tool calling.

## How it works

### One session, named call legs

The whole call is one Voice API v2 session. Every participant in it is a **call leg** with a name. The legs talk to each other through a **bridge**: everyone in `main-bridge` hears everyone else.

| Leg | What it is |
| --- | --- |
| `inbound` | The customer's call to the Sinch number. |
| `ai-agent` | The Voice Relay leg, connected to your server over a WebSocket. |
| `tech-1`, `tech-2`, `tech-3` | The technician mobiles, dialed in this order during a handoff. When dialed from `onFailure`, the last two are named `tech-2-failure` and `tech-3-failure`. |

At the start of the call, `main-bridge` holds `inbound` and `ai-agent`. After a successful handoff, it holds `inbound` and one technician.

```text
Before the handoff                     After the handoff

┌────────── main-bridge ──────────┐    ┌────────── main-bridge ──────────┐
│   inbound  ◄────►  ai-agent     │    │   inbound  ◄────►  tech-N       │
└─────────────────────────────────┘    └─────────────────────────────────┘
                                        ai-agent hangs up. tech-N is the
                                        first technician who answers.
```

### Voice Relay: your server only handles text

The `ai-agent` leg is a **Voice Relay** destination. Sinch does the speech-to-text and text-to-speech, and your server exchanges JSON messages with it over a WebSocket: Sinch sends `connect` when the call starts, `text` with each transcript and `dtmf` when the caller presses a key; your server answers with `text` messages that Sinch speaks to the caller. You don't have to deal with audio streams.

### The handoff starts with one PATCH request

Voice API v2 controls a call with SVAML commands: play a message, play music, dial a number, bridge two legs, hang up. You send them as a sequence and Sinch starts them in order. Some commands are [non-blocking](https://developers.sinch.com/docs/voice-2.0/whatsnew#svaml-v2-powerful-serverless--dynamic-call-control), for example `messages`, `dial` and `amd`: Sinch doesn't wait for them to finish before starting the next command. Others, such as `pause` and `menu`, are blocking and make Sinch wait. That's why the hold music plays *while* the technicians are dialed.

Some commands, like `dial`, also have **event handlers**, for example `onAnswer`, `onBusy`, `onReject`, `onTimeout`, `onFailure` and `onHangup`. Each handler holds its own sequence of commands, which Sinch runs only if that event happens. Nest handlers inside handlers and you get a decision tree.

For the transfer, your server sends that whole decision tree to the `inbound` leg in one PATCH request. The last branch of the tree, when nobody answers, raises a [custom event](#when-nobody-answers) that calls your server back.

```text
PATCH → inbound
├─ say "I'm connecting you with a technician." and play hold music 9 times
└─ dial tech-1
   ├─ onAnswer ─► whisper the summary, then:
   │              stop hold music · bridge to main-bridge · hang up ai-agent
   └─ onTimeout / onBusy / onReject / onFailure ─► dial tech-2
      ├─ onAnswer ─► (same as tech-1)
      └─ onTimeout / onBusy / onReject / onFailure ─► dial tech-3
         ├─ onAnswer ─► (same as tech-1)
         └─ onTimeout / onBusy / onReject / onFailure ─► custom event "no-technician"

POST /customEvents on your server

PATCH → inbound
└─ stop hold music · say "no technician is available" · hang up
```


## You'll need

- Python 3.11 or later. Google ADK requires it, so if you use another agent framework your version may differ.
- A [Sinch](https://dashboard.sinch.com/) project with an access key (Dashboard → Settings → Access Keys).
- A Voice API v2 service with a phone number assigned to it. The setup script **overwrites that service's call behavior**.
- A [Gemini API key](https://aistudio.google.com/apikey) from Google AI Studio. The demo uses the `gemini-3.5-flash-lite` model.
- One to three mobile phones for the technicians, plus a phone to call from that isn't one of them.
- [ngrok](https://ngrok.com/), or any tunnel that supports WebSockets.

## Set up the project

Clone the repository, go to the `python` folder and install the dependencies:

```bash
git clone https://github.com/sinch/sinch-sdk-voice-v2-demo.git
cd sinch-sdk-voice-v2-demo
```

```bash
cd python
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
```

On Windows, use `py -m venv .venv`, `.venv\Scripts\activate` and `copy .env.example .env` instead.

The rest of the commands in this post run from that folder, with the virtual environment activated.

Fill in `.env`:

| Variable | Purpose |
| --- | --- |
| `SINCH_PROJECT_ID`, `SINCH_KEY_ID`, `SINCH_KEY_SECRET` | SDK credentials. |
| `SINCH_SERVICE_ID` | The service that answers the number. |
| `SINCH_NUMBER` | The number assigned to that service. |
| `SINCH_VOICE_REGION` | Voice region where your calls run: `NORTH_AMERICA`, `SOUTH_AMERICA`, `EUROPE`, `ASIA_PACIFIC`, `AUSTRALIA` or `GLOBAL`. `GLOBAL` sends each request to the closest region, it does not reach calls in every region. With the wrong region, the handoff fails with `Call ... not found`. |
| `TECHNICIAN_NUMBERS` | Three technician mobiles in dialing order, E.164, comma-separated. Repeat a number if you have fewer. |
| `HOLD_MUSIC_URL` | A public URL of an MP3 to play while technicians ring. It is played 9 times in a row, which must add up to at least 70 seconds. The 12-second sample in `.env.example` covers that. |
| `LLM_API_KEY` | Your Gemini API key. |
| `RELAY_PUBLIC_URL` | Your server's public WebSocket URL. You set it below, after starting the tunnel. The demo builds the custom event URL (`https://<host>/customEvents`) from it. |

Start a tunnel in a separate terminal:

```bash
ngrok http 8000
```

Copy the `https://<host>` forwarding URL and set it in `.env` as a WebSocket URL:

```dotenv
RELAY_PUBLIC_URL=wss://<host>/relay
```

## Connect the number to your agent

The service's call behavior decides what happens when someone calls the number. This demo uses a STATIC call behavior (a fixed SVAML sequence stored on the service, as opposed to WEBHOOK, where Sinch asks your server for one on each call), because every call starts the same way: answer the customer, put them in `main-bridge`, and dial the Voice Relay leg into the same bridge.

The SDK's SVAML helpers build the sequence:

```python
client.voice.v2.services.update(
    config.sinch_service_id,
    call_behavior=CallBehavior.static(
        commands=CommandsSequenceCreator()
        .answer()
        .bridge_call(MAIN_BRIDGE)
        .dial(
            Destination.voice_relay(
                config.relay_public_url, config.tts_voice, config.stt_language
            ),
            name=AI_AGENT,
            on_answer=CommandsSequenceCreator().bridge_call(MAIN_BRIDGE),
        ),
        name=INBOUND,
        # When the caller hangs up, hang up the AI leg and every technician leg.
        on_hangup=CommandsSequenceCreator()
        .hangup(AI_AGENT)
        .hangup("tech-1")
        .hangup("tech-2")
        .hangup("tech-3")
        .hangup("tech-2-failure")
        .hangup("tech-3-failure"),
    ),
)
```

The customer's leg is named `inbound`, so later you can update it by name. It also has a hangup handler so when the customer hangs up, Sinch ends every other leg, including technicians who are still ringing.

## Talk to the caller over Voice Relay

Your server exposes one WebSocket endpoint, `/relay`. When a call starts, Sinch sends `connect` with the `callId` of the `ai-agent` leg. The server keeps that ID, answers, and greets the caller. After that, each transcript goes to the agent, and each reply goes back as text.

This is the core of the message loop:

```python
while True:
    message = RelayMessages.parse(await websocket.receive_text())
    command = message["command"]

    if command == RelayMessages.CONNECT:
        session = CallSession(message["callId"], SupportAgent(config))
        await send(websocket, RelayMessages.answer())
        await send(websocket, RelayMessages.text(config.greeting))
    elif session.handoff_started:
        continue
    elif command == RelayMessages.TEXT and not message.get("isCorrection"):
        await handle_transcript(websocket, session, config, client, message["text"])
    elif command == RelayMessages.DTMF and "1" in message.get("sequence", ""):
        await request_technician(websocket, session, config, client)
```

Each transcript goes to the agent, except corrections. Sinch can send a corrected transcript of an utterance it already sent, with `isCorrection` set to `true`, and the demo ignores those so the agent doesn't answer the same utterance twice. A `dtmf` message with a 1 starts the transfer without asking the agent.

## Let the agent decide: the transfer tool

The agent has a single tool, `transfer_to_human`. The system prompt tells it when to use it and which `reason` to pass:

| When | `reason` |
| --- | --- |
| The customer asks for a person. | `customer_request` |
| Cancellation, billing dispute, technician visit or ownership change. | `out_of_scope` |
| The problem needs a technician, such as no signal at the fiber terminal. | `needs_technician` |
| The conversation makes no progress. | `stuck` |

ADK builds the tool declaration from the function's signature and descriptions. The tool doesn't transfer anything. It only records the request:

```python
def transfer_to_human(reason: TransferReason, summary: str) -> str:
    """Transfer the call to a human technician.

    Args:
        reason: Why the call is transferred.
        summary: Two or three sentences for the technician: account number if known,
            the problem, and what was already tried.
    """
    self.transfer_request = TransferRequest(reason, summary)
    return "Transfer requested."
```

The server checks whether the agent called the tool and, if it did, starts the transfer:

```python
reply = await agent.reply(text)
if agent.transfer_request is not None:
    request = agent.transfer_request
    await start_handoff(websocket, session, config, client, request.reason, request.summary)
    return
await send(websocket, RelayMessages.text(reply or APOLOGY))
```

The `summary` is what the technician hears, so the prompt asks for two or three sentences that can be spoken in under 15 seconds.


## Build the handoff

This is the command sequence the server sends to the `inbound` leg. Only the first technician's `dial` is shown, `next_technician` stands for the same `dial` for `tech-2`, which nests `tech-3`, and `next_technician_after_failure` is the same again with the call named `tech-2-failure`:

```python
whisper = "Acme Fiber transfer. " + summary

commands = (
    CommandsSequenceCreator()
    .messages(name=HOLD_MUSIC)
    .text("I'm connecting you with a technician.", voice)
    .play(config.hold_music_url)  # The repository queues the music 9 times.
    .dial(
        Destination.phone(config.technician_numbers[0]),
        from_=Destination.phone(config.sinch_number),
        name="tech-1",
        timeout_duration_seconds=15,
        on_answer=CommandsSequenceCreator().text(
            whisper,
            voice,
            # Stop the music, join the customer and drop the AI.
            on_finish=CommandsSequenceCreator()
            .stop_messages(HOLD_MUSIC)
            .bridge_call(MAIN_BRIDGE)
            .hangup(AI_AGENT),
        ),
        # No answer, declined or busy: the same dial for tech-2, which nests tech-3.
        on_timeout=next_technician,
        on_busy=next_technician,
        on_reject=next_technician,
        # Unreachable: the same dial, under a different call name.
        on_failure=next_technician_after_failure,
        on_hangup=CommandsSequenceCreator().hangup(INBOUND),
    )
)
```

Step by step:

1. **Hold music.** The transfer announcement and the hold music go in a named group of messages (`HOLD_MUSIC`), so a later command can stop them.
2. **Dial.** While they play, `dial` calls the first technician from your Sinch number and waits up to 15 seconds.
3. **`onAnswer`.** If the technician answers, they hear the summary first (the "whisper"). When it finishes, the music stops, the technician is bridged with the customer and the AI leg hangs up.
4. **`onTimeout`, `onBusy`, `onReject` and `onFailure`.** If the technician doesn't answer in time, is busy, declines the call or can't be reached, the same `dial` runs for the next technician. In `onFailure`, that `dial` must use its own call name (`tech-2-failure`, `tech-3-failure`).
5. **`onHangup`.** If the technician hangs up later, the customer's call ends too.

The whisper plays only on the technician's leg. The customer keeps hearing the hold music until the bridge, and the technician knows what the call is about.

### When nobody answers

After `tech-3` there is nobody left to dial, so its `onTimeout`, `onBusy`, `onReject` and `onFailure` handlers raise a custom event:

```python
no_technician = CommandsSequenceCreator().custom_events("no-technician", config.custom_events_url)
```

Sinch sends the event to your server, and the server sends a PATCH request to the `inbound` leg with the message for the customer:

```python
async def custom_events(request):
    sinch_events = client.voice.v2.sinch_events
    event = sinch_events.parse_event(await request.body(), dict(request.headers))
    if event.event == "call.customEvent.no-technician":
        commands = (
            CommandsSequenceCreator()
            .stop_messages(HOLD_MUSIC)
            .text(
                "Sorry, no technician is available right now. Please call us again later.",
                voice,
                on_finish=CommandsSequenceCreator().hangup(AI_AGENT).hangup(INBOUND),
            )
        )
        await asyncio.to_thread(
            client.voice.v2.calls.interact_by_call_name, event.call.session_id, INBOUND, commands
        )
    # No commands to return: the inbound leg already got them through the PATCH.
    return JSONResponse(sinch_events.serialize_response(sinch_events.build_response([])))
```

The server registers it next to the WebSocket endpoint.

## Send the handoff

When the handoff starts, the server first sends an interrupt command on the WebSocket. This stops any text-to-speech batch that is still playing. Then it runs the handoff:

```python
async def start_handoff(websocket, session, config, client, reason, summary):
    session.handoff_started = True
    await send(websocket, RelayMessages.interrupt())  # Stop any AI speech.
    await asyncio.to_thread(handoff.run_handoff, client, config, session.call_id, reason, summary)
```

The server knows the `callId` of the `ai-agent` leg from the `connect` message, but the handoff goes to the `inbound` leg. Both are in the same session, so the server looks up the session and addresses the customer's leg by its name with the PATCH request:

```python
session_id = client.voice.v2.calls.get(ai_agent_call_id).session_id
client.voice.v2.calls.interact_by_call_name(session_id, INBOUND, commands)
```

## Try it

Start the server:

```bash
uvicorn --factory app:create_app --port 8000
```

In another terminal, activate the virtual environment again and set the service's call behavior. Run it again whenever your ngrok URL changes:

```bash
python setup_service.py
```

```text
Service <id> updated: STATIC call behavior dialing wss://<host>/relay
```

Call your Sinch number from a phone that isn't in `TECHNICIAN_NUMBERS`. Things to try:

- Say your internet is down and the light on the fiber terminal is red. The agent should ask for your account number and then transfer you with `needs_technician`.
- Ask to cancel your contract. That's `out_of_scope`.
- Press 1. You're transferred right away.
- Decline the call on a technician phone. Sinch dials the next technician.
- Let the technician phones ring. You hear the "no technician" message, and the server terminal shows the custom event and the second PATCH request.

When the handoff works, the server terminal shows the reason and the summary, followed by a confirmation that the PATCH request was sent:

```text
12:34:56     handoff  reason=needs_technician  summary='...'
12:34:57     PATCH handoff → sent
```

`PATCH handoff → sent` means Sinch accepted the request. Then the technician's phone rings, and when they answer they hear the summary before joining the call. If the request fails, the log shows `[!] PATCH handoff failed` instead, and the customer hears an apology and the call ends.

The demo also appends each handoff to `handoffs.jsonl` in the project directory, with the time, the `callId`, the reason and the summary. The summaries can contain account numbers and problem descriptions, so the file is in `.gitignore`. In production, treat it as customer data: store it somewhere with access control, or remove the log.


## Production considerations

- **The technician list is fixed in the command.** A real contact center would pick technicians by availability or skill.
- **Voicemail can answer for a technician.** A technician's voicemail may pick up the call before a person does. The [`amd`](https://developers.sinch.com/docs/voice-2.0/api-reference/svaml) (answering machine detection) command can tell a human from a machine, but it doesn't pause the sequence: the next command runs right away while detection runs in the background. Put the `bridgeCall` in the `onHuman` handler of the `amd` command, so the customer is bridged only when a person answers.
- **Corrected transcripts are ignored.** The corrected text contains the earlier text plus any new speech, for example "Thank you." followed by "Thank you.\nOh, that's nice.". Ignoring it avoids answering the same utterance twice, but the agent never sees what the caller added. To handle it, keep the last text the agent answered and, when a correction starts with that text, send the agent only the new part.
- **The `/relay` WebSocket is unauthenticated.** The demo accepts any connection. Restrict who can connect before going to production. One way is to put a shared secret in the `callHeaders` of the Voice Relay destination. Sinch sends them in the `connect` message, so the server can check the secret there and close the connection if it doesn't match.
- **The `/customEvents` endpoint doesn't check who calls it.** Validate the request signature with `client.voice.v2.sinch_events.validate_authentication_header` before going to production.
- **LLM calls have no timeout.** Messages are handled one at a time, so a slow LLM response delays everything behind it, including a keypress.
- **If the AI leg drops, Voice Relay doesn't reconnect.** The customer is left alone in the bridge, and the demo only logs that the WebSocket closed.
- **Region.** The SDK client uses the voice region in `SINCH_VOICE_REGION`. Set it to the region where your calls run.


## What's next

- Choose technicians dynamically, for example from an on-call schedule, before building the dial chain.
- Give the agent real tools, like `lookup_account` or `get_ticket_status`, so it solves more calls without a human.
- Record and transcribe the call with Voice API v2, and store the transcript with the handoff summary in your ticketing system.


## Additional resources

- [Connect AI Agents to Phone Calls with Sinch Voice API v2](https://sinch.com/blog/ai-agent-phone-calls-voice-api-relay/)
- [Sinch Voice API v2 documentation](https://developers.sinch.com/docs/voice-2.0/overview)
- [Voice API v2 reference: update a call by session and name (PATCH)](https://developers.sinch.com/docs/voice-2.0/api-reference/voice/calls/patchcallbysessionandname)
- [SVAML reference](https://developers.sinch.com/docs/voice-2.0/api-reference/svaml)
- [Voice Relay reference](https://developers.sinch.com/docs/voice-2.0/api-reference/x-voice-relay)
- [AI support in Voice API v2](https://developers.sinch.com/docs/voice-2.0/ai-support)
- [Demo repository](https://github.com/sinch/sinch-sdk-voice-v2-demo)
- [Sinch Python SDK](https://github.com/sinch/sinch-sdk-python)
- [Sinch Node.js SDK](https://github.com/sinch/sinch-sdk-node)
- [Sinch Java SDK](https://github.com/sinch/sinch-sdk-java)
- [Google Agent Development Kit (ADK)](https://google.github.io/adk-docs/)
