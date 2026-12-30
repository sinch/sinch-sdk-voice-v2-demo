/** Builds the handoff SVAML with the SDK helpers, sends it to the inbound leg and writes the handoff log. */

import { appendFileSync } from 'node:fs';
import { SinchClient, Voice } from '@sinch/sdk-core';
import type { Config } from './config.ts';

// Call names shared with setup-service.ts.
export const INBOUND = 'inbound';
export const AI_AGENT = 'ai-agent';
export const MAIN_BRIDGE = 'main-bridge';
// Dialing order. Same length as TECHNICIANS in config.ts.
export const TECHNICIAN_CALL_NAMES = ['tech-1', 'tech-2', 'tech-3'];
// A dial in onFailure uses its own callName, different from the dial in the other handlers.
// tech-1 is never dialed from onFailure.
export const FAILURE_CALL_NAMES = ['tech-2-failure', 'tech-3-failure'];

const WHISPER_PREFIX = 'Acme Fiber transfer. ';
// messagesName of the transfer notice and hold music, stopped when a technician answers.
const HOLD_MUSIC = 'hold-music';
// There is no loop option, so the music is queued several times. A messages command takes at most 10 messages:
// the transfer notice and 9 repeats.
const HOLD_MUSIC_REPEATS = 9;
// Custom event raised when the last technician doesn't answer.
export const NO_TECHNICIAN_EVENT = 'no-technician';
const TRANSFER_NOTICE = "I'm connecting you with a technician.";
const NO_TECHNICIAN_TEXT = 'Sorry, no technician is available right now. Please call us again later.';
const HANDOFF_FAILED_TEXT = "Sorry, I couldn't reach a technician. Please call us again later.";
// A TTS message accepts at most 600 characters.
const MAX_SAY_LENGTH = 600;
const HANDOFF_LOG_PATH = 'handoffs.jsonl';

type CommandsSequence = Voice.v2.CommandsSequenceCreator;

/**
 * Inbound leg: transfer notice and hold music, then dial tech-1, tech-2, tech-3 in turn.
 * The first to answer hears the whisper and joins the customer; if nobody answers, NO_TECHNICIAN_EVENT is raised.
 */
export function buildHandoffCommands(config: Config, summary: string): Voice.v2.SvamlCommand[] {
  const voice = config.ttsVoice;
  const whisperText = (WHISPER_PREFIX + summary).slice(0, MAX_SAY_LENGTH);
  const noticeAndMusic = new Voice.v2.CommandsSequenceCreator().messages((messages) => {
    messages.name(HOLD_MUSIC).text(TRANSFER_NOTICE, voice);
    for (let repeat = 0; repeat < HOLD_MUSIC_REPEATS; repeat++) {
      messages.play(config.holdMusicUrl);
    }
  });
  return dialTechnician(noticeAndMusic, 0, TECHNICIAN_CALL_NAMES[0], config, whisperText).build();
}

/** Inbound leg: dial one technician. If they don't answer, decline, are busy or fail, dial the next or end. */
function dialTechnician(
  sequence: CommandsSequence,
  index: number,
  callName: string,
  config: Config,
  whisperText: string,
): CommandsSequence {
  const isLast = index === TECHNICIAN_CALL_NAMES.length - 1;
  const nextStep = (afterFailure: boolean) => (next: CommandsSequence) =>
    isLast
      ? next.webhook((event) => event.trigger(NO_TECHNICIAN_EVENT, config.customEventsUrl))
      : dialTechnician(
          next,
          index + 1,
          afterFailure ? FAILURE_CALL_NAMES[index] : TECHNICIAN_CALL_NAMES[index + 1],
          config,
          whisperText,
        );
  return sequence.dial((technician) =>
    technician
      .to(Voice.v2.Destination.phone(config.technicianNumbers[index]))
      .from(Voice.v2.Destination.phone(config.sinchNumber))
      .name(callName)
      .timeoutDurationSeconds(config.dialTimeoutSeconds)
      .onAnswer((answered) => buildWhisperCommands(answered, config.ttsVoice, whisperText))
      .onTimeout(nextStep(false))
      .onBusy(nextStep(false))
      .onReject(nextStep(false))
      .onFailure(nextStep(true))
      .onHangup((hangup) => hangup.hangup({ name: INBOUND })),
  );
}

/** Technician leg: whisper the summary, then stop the music, join the customer and drop the AI. */
function buildWhisperCommands(sequence: CommandsSequence, voice: string, whisperText: string): CommandsSequence {
  return sequence.text(whisperText, voice, {
    onFinish: (onFinish) => onFinish.stopMessages(HOLD_MUSIC).bridgeCall(MAIN_BRIDGE).hangup({ name: AI_AGENT }),
  });
}

/** Inbound leg: stop the music, tell the customer nobody is available, then hang up. */
function buildNoTechnicianCommands(sequence: CommandsSequence, voice: string): CommandsSequence {
  return sequence.stopMessages(HOLD_MUSIC).text(NO_TECHNICIAN_TEXT, voice, {
    onFinish: (onFinish) => onFinish.hangup({ name: AI_AGENT }).hangup({ name: INBOUND }),
  });
}

/**
 * PATCH the inbound leg with the "no technician" message.
 * The custom event comes from the last technician's handlers, so the message is addressed to the inbound leg by name.
 */
export async function sendNoTechnician(client: SinchClient, config: Config, sessionId: string): Promise<void> {
  const commands = buildNoTechnicianCommands(new Voice.v2.CommandsSequenceCreator(), config.ttsVoice).build();
  await client.voice.v2.calls.interactByCallName({
    sessionId,
    callName: INBOUND,
    callPatchRequestBody: { commands },
  });
}

/** Inbound leg: apologize, then hang up the AI leg and the caller. */
export function buildHandoffFailedCommands(config: Config): Voice.v2.SvamlCommand[] {
  return new Voice.v2.CommandsSequenceCreator()
    .text(HANDOFF_FAILED_TEXT, config.ttsVoice, {
      onFinish: (onFinish) => onFinish.hangup({ name: AI_AGENT }).hangup({ name: INBOUND }),
    })
    .build();
}

/** PATCH the handoff. If it fails, PATCH the apology and hang-up, then rethrow. */
export async function runHandoff(
  client: SinchClient,
  config: Config,
  aiAgentCallId: string,
  reason: string,
  summary: string,
): Promise<void> {
  writeHandoffLog(aiAgentCallId, reason, summary);
  try {
    await sendHandoff(client, aiAgentCallId, buildHandoffCommands(config, summary));
  } catch (error) {
    await sendHandoff(client, aiAgentCallId, buildHandoffFailedCommands(config));
    throw error;
  }
}

/** PATCH the inbound leg, found by name in the ai-agent leg's session. */
export async function sendHandoff(
  client: SinchClient,
  aiAgentCallId: string,
  commands: Voice.v2.SvamlCommand[],
): Promise<void> {
  const { sessionId } = await client.voice.v2.calls.get({ callId: aiAgentCallId });
  await client.voice.v2.calls.interactByCallName({
    sessionId,
    callName: INBOUND,
    callPatchRequestBody: { commands },
  });
}

export function writeHandoffLog(callId: string, reason: string, summary: string): void {
  const entry = {
    timestamp: new Date().toISOString(),
    callId,
    reason,
    summary,
  };
  appendFileSync(HANDOFF_LOG_PATH, JSON.stringify(entry) + '\n', 'utf-8');
}
