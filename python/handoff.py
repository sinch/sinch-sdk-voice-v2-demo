"""Builds the handoff SVAML with the SDK helpers, sends it to the inbound leg and writes the handoff log."""

import json
from datetime import datetime, timezone

from config import Config
from sinch import SinchClient
from sinch.domains.voice.helpers.v2.destinations import Destination
from sinch.domains.voice.helpers.v2.svaml import CommandsSequenceCreator
from sinch.domains.voice.models.v2.types import VoiceNameEnum

# Call names shared with setup_service.py.
INBOUND: str = "inbound"
AI_AGENT: str = "ai-agent"
MAIN_BRIDGE: str = "main-bridge"
# Dialing order. Same length as config.TECHNICIANS.
TECHNICIAN_CALL_NAMES: list[str] = ["tech-1", "tech-2", "tech-3"]
# A dial in onFailure uses its own callName, different from the dial in the other handlers.
# tech-1 is never dialed from onFailure.
FAILURE_CALL_NAMES: list[str] = ["tech-2-failure", "tech-3-failure"]

WHISPER_PREFIX: str = "Acme Fiber transfer. "
# messagesName of the transfer notice and hold music, stopped when a technician answers.
HOLD_MUSIC: str = "hold-music"
# There is no loop option, so the music is queued several times. A messages command takes at most 10 messages:
# the transfer notice and 9 repeats.
HOLD_MUSIC_REPEATS: int = 9
# Custom event raised when the last technician doesn't answer.
NO_TECHNICIAN_EVENT: str = "no-technician"
TRANSFER_NOTICE: str = "I'm connecting you with a technician."
NO_TECHNICIAN_TEXT: str = "Sorry, no technician is available right now. Please call us again later."
HANDOFF_FAILED_TEXT: str = "Sorry, I couldn't reach a technician. Please call us again later."
# A TTS message accepts at most 600 characters.
MAX_SAY_LENGTH: int = 600
HANDOFF_LOG_PATH: str = "handoffs.jsonl"


def build_handoff_commands(config: Config, summary: str) -> CommandsSequenceCreator:
    """Inbound leg: transfer notice and hold music, then dial tech-1, tech-2, tech-3 in turn.
    The first to answer hears the whisper and joins the customer; if nobody answers, NO_TECHNICIAN_EVENT is raised.
    """
    voice: VoiceNameEnum = VoiceNameEnum(config.tts_voice)
    whisper_text: str = (WHISPER_PREFIX + summary)[:MAX_SAY_LENGTH]
    notice_and_music = CommandsSequenceCreator().messages(name=HOLD_MUSIC).text(TRANSFER_NOTICE, voice)
    for _ in range(HOLD_MUSIC_REPEATS):
        notice_and_music = notice_and_music.play(config.hold_music_url)
    return dial_technician(notice_and_music, 0, TECHNICIAN_CALL_NAMES[0], config, voice, whisper_text)


def dial_technician(
    sequence: CommandsSequenceCreator,
    index: int,
    call_name: str,
    config: Config,
    voice: VoiceNameEnum,
    whisper_text: str,
) -> CommandsSequenceCreator:
    """Inbound leg: dial one technician. If they don't answer, decline, are busy or fail, dial the next or end."""
    if index == len(TECHNICIAN_CALL_NAMES) - 1:
        next_step: CommandsSequenceCreator = CommandsSequenceCreator().custom_events(
            NO_TECHNICIAN_EVENT, config.custom_events_url
        )
        failure_step: CommandsSequenceCreator = next_step
    else:
        next_name: str = TECHNICIAN_CALL_NAMES[index + 1]
        next_step = dial_technician(CommandsSequenceCreator(), index + 1, next_name, config, voice, whisper_text)
        failure_step = dial_technician(
            CommandsSequenceCreator(), index + 1, FAILURE_CALL_NAMES[index], config, voice, whisper_text
        )
    return sequence.dial(
        Destination.phone(config.technician_numbers[index]),
        from_=Destination.phone(config.sinch_number),
        name=call_name,
        timeout_duration_seconds=config.dial_timeout_seconds,
        on_answer=build_whisper_commands(voice, whisper_text),
        on_timeout=next_step,
        on_busy=next_step,
        on_reject=next_step,
        on_failure=failure_step,
        on_hangup=CommandsSequenceCreator().hangup(INBOUND),
    )


def build_whisper_commands(voice: VoiceNameEnum, whisper_text: str) -> CommandsSequenceCreator:
    """Technician leg: whisper the summary, then stop the music, join the customer and drop the AI."""
    return CommandsSequenceCreator().text(
        whisper_text,
        voice,
        on_finish=CommandsSequenceCreator().stop_messages(HOLD_MUSIC).bridge_call(MAIN_BRIDGE).hangup(AI_AGENT),
    )


def build_no_technician_commands(voice: VoiceNameEnum) -> CommandsSequenceCreator:
    """Inbound leg: stop the music, tell the customer nobody is available, then hang up."""
    return CommandsSequenceCreator().stop_messages(HOLD_MUSIC).text(
        NO_TECHNICIAN_TEXT,
        voice,
        on_finish=CommandsSequenceCreator().hangup(AI_AGENT).hangup(INBOUND),
    )


def send_no_technician(client: SinchClient, config: Config, session_id: str) -> None:
    """PATCH the inbound leg with the "no technician" message.
    The custom event comes from the last technician's handlers, so the message is addressed to the inbound leg by name.
    """
    commands: CommandsSequenceCreator = build_no_technician_commands(VoiceNameEnum(config.tts_voice))
    client.voice.v2.calls.interact_by_call_name(session_id, INBOUND, commands)


def build_handoff_failed_commands(config: Config) -> CommandsSequenceCreator:
    """Inbound leg: apologize, then hang up the AI leg and the caller."""
    return CommandsSequenceCreator().text(
        HANDOFF_FAILED_TEXT,
        VoiceNameEnum(config.tts_voice),
        on_finish=CommandsSequenceCreator().hangup(AI_AGENT).hangup(INBOUND),
    )


def run_handoff(client: SinchClient, config: Config, ai_agent_call_id: str, reason: str, summary: str) -> None:
    """PATCH the handoff. If it fails, PATCH the apology and hang-up, then raise."""
    write_handoff_log(ai_agent_call_id, reason, summary)
    try:
        send_handoff(client, ai_agent_call_id, build_handoff_commands(config, summary))
    except Exception:
        send_handoff(client, ai_agent_call_id, build_handoff_failed_commands(config))
        raise


def send_handoff(client: SinchClient, ai_agent_call_id: str, commands: CommandsSequenceCreator) -> None:
    """PATCH the inbound leg, found by name in the ai-agent leg's session."""
    session_id: str = client.voice.v2.calls.get(ai_agent_call_id).session_id
    client.voice.v2.calls.interact_by_call_name(session_id, INBOUND, commands)


def write_handoff_log(call_id: str, reason: str, summary: str) -> None:
    entry: dict[str, str] = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "callId": call_id,
        "reason": reason,
        "summary": summary,
    }
    with open(HANDOFF_LOG_PATH, "a", encoding="utf-8") as log_file:
        log_file.write(json.dumps(entry) + "\n")
