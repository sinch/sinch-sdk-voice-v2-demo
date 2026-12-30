package com.sinch.demo;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sinch.sdk.SinchClient;
import com.sinch.sdk.domains.voice.models.v2.calls.request.CallPatchRequest;
import com.sinch.sdk.domains.voice.models.v2.helpers.CommandsSequenceCreator;
import com.sinch.sdk.domains.voice.models.v2.helpers.Destination;
import com.sinch.sdk.domains.voice.models.v2.svaml.SvamlCommand;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import java.util.function.Function;

/**
 * Builds the handoff SVAML with the SDK helpers, sends it to the inbound leg and writes the
 * handoff log.
 */
public final class Handoff {

  // Call names shared with SetupService.
  public static final String INBOUND = "inbound";
  public static final String AI_AGENT = "ai-agent";
  public static final String MAIN_BRIDGE = "main-bridge";
  // Dialing order. Same size as Config.TECHNICIANS.
  public static final List<String> TECHNICIAN_CALL_NAMES = List.of("tech-1", "tech-2", "tech-3");
  // A dial in onFailure uses its own callName, different from the dial in the other handlers.
  // tech-1 is never dialed from onFailure.
  public static final List<String> FAILURE_CALL_NAMES =
      List.of("tech-2-failure", "tech-3-failure");

  private static final String WHISPER_PREFIX = "Acme Fiber transfer. ";
  // messagesName of the transfer notice and hold music, stopped when a technician answers.
  private static final String HOLD_MUSIC = "hold-music";
  // There is no loop option, so the music is queued several times. A messages command takes at
  // most 10 messages: the transfer notice and 9 repeats.
  private static final int HOLD_MUSIC_REPEATS = 9;
  // Custom event raised when the last technician doesn't answer.
  public static final String NO_TECHNICIAN_EVENT = "no-technician";
  private static final String TRANSFER_NOTICE = "I'm connecting you with a technician.";
  private static final String NO_TECHNICIAN_TEXT =
      "Sorry, no technician is available right now. Please call us again later.";
  private static final String HANDOFF_FAILED_TEXT =
      "Sorry, I couldn't reach a technician. Please call us again later.";
  // A TTS message accepts at most 600 characters.
  private static final int MAX_SAY_LENGTH = 600;
  private static final Path HANDOFF_LOG_PATH = Path.of("handoffs.jsonl");

  private static final ObjectMapper MAPPER = new ObjectMapper();

  private Handoff() {}

  /**
   * Inbound leg: transfer notice and hold music, then dial tech-1, tech-2, tech-3 in turn. The
   * first to answer hears the whisper and joins the customer; if nobody answers,
   * NO_TECHNICIAN_EVENT is raised.
   */
  public static List<SvamlCommand> buildHandoffCommands(Config config, String summary) {
    String voice = config.ttsVoice();
    String whisper = WHISPER_PREFIX + summary;
    String whisperText = whisper.substring(0, Math.min(whisper.length(), MAX_SAY_LENGTH));
    CommandsSequenceCreator noticeAndMusic =
        CommandsSequenceCreator.create()
            .messages(
                messages -> {
                  messages.name(HOLD_MUSIC).text(TRANSFER_NOTICE, voice);
                  for (int repeat = 0; repeat < HOLD_MUSIC_REPEATS; repeat++) {
                    messages.play(config.holdMusicUrl());
                  }
                });
    return dialTechnician(noticeAndMusic, 0, TECHNICIAN_CALL_NAMES.get(0), config, whisperText)
        .build();
  }

  /**
   * Inbound leg: dial one technician. If they don't answer, decline, are busy or fail, dial the
   * next or end.
   */
  private static CommandsSequenceCreator dialTechnician(
      CommandsSequenceCreator sequence,
      int index,
      String callName,
      Config config,
      String whisperText) {
    boolean isLast = index == TECHNICIAN_CALL_NAMES.size() - 1;
    Function<Boolean, Consumer<CommandsSequenceCreator>> nextStep =
        afterFailure ->
            next -> {
              if (isLast) {
                next.customEvents(NO_TECHNICIAN_EVENT, config.customEventsUrl());
              } else {
                String nextName =
                    afterFailure
                        ? FAILURE_CALL_NAMES.get(index)
                        : TECHNICIAN_CALL_NAMES.get(index + 1);
                dialTechnician(next, index + 1, nextName, config, whisperText);
              }
            };
    return sequence.dial(
        Destination.phone(config.technicianNumbers().get(index)),
        technician ->
            technician
                .from(Destination.phone(config.sinchNumber()))
                .name(callName)
                .timeoutDurationSeconds(config.dialTimeoutSeconds())
                .onAnswer(
                    answered -> buildWhisperCommands(answered, config.ttsVoice(), whisperText))
                .onTimeout(nextStep.apply(false))
                .onBusy(nextStep.apply(false))
                .onReject(nextStep.apply(false))
                .onFailure(nextStep.apply(true))
                .onHangup(hangup -> hangup.hangup(INBOUND)));
  }

  /**
   * Technician leg: whisper the summary, then stop the music, join the customer and drop the AI.
   */
  private static CommandsSequenceCreator buildWhisperCommands(
      CommandsSequenceCreator sequence, String voice, String whisperText) {
    return sequence.text(
        whisperText,
        voice,
        whisperMessage ->
            whisperMessage.onFinish(
                onFinish ->
                    onFinish.stopMessages(HOLD_MUSIC).bridgeCall(MAIN_BRIDGE).hangup(AI_AGENT)));
  }

  /** Inbound leg: stop the music, tell the customer nobody is available, then hang up. */
  private static CommandsSequenceCreator buildNoTechnicianCommands(
      CommandsSequenceCreator sequence, String voice) {
    return sequence
        .stopMessages(HOLD_MUSIC)
        .text(
            NO_TECHNICIAN_TEXT,
            voice,
            apology -> apology.onFinish(hangup -> hangup.hangup(AI_AGENT).hangup(INBOUND)));
  }

  /**
   * PATCH the inbound leg with the "no technician" message. The custom event comes from the last
   * technician's handlers, so the message is addressed to the inbound leg by name.
   */
  public static void sendNoTechnician(SinchClient client, Config config, String sessionId) {
    List<SvamlCommand> commands =
        buildNoTechnicianCommands(CommandsSequenceCreator.create(), config.ttsVoice()).build();
    client
        .voice()
        .v2()
        .calls()
        .interactByCallName(
            sessionId, INBOUND, CallPatchRequest.builder().setCommands(commands).build());
  }

  /** Inbound leg: apologize, then hang up the AI leg and the caller. */
  public static List<SvamlCommand> buildHandoffFailedCommands(Config config) {
    return CommandsSequenceCreator.create()
        .text(
            HANDOFF_FAILED_TEXT,
            config.ttsVoice(),
            apology -> apology.onFinish(hangup -> hangup.hangup(AI_AGENT).hangup(INBOUND)))
        .build();
  }

  /** PATCH the handoff. If it fails, PATCH the apology and hang-up, then rethrow. */
  public static void runHandoff(
      SinchClient client, Config config, String aiAgentCallId, String reason, String summary)
      throws IOException {
    writeHandoffLog(aiAgentCallId, reason, summary);
    try {
      sendHandoff(client, aiAgentCallId, buildHandoffCommands(config, summary));
    } catch (RuntimeException exception) {
      sendHandoff(client, aiAgentCallId, buildHandoffFailedCommands(config));
      throw exception;
    }
  }

  /** PATCH the inbound leg, found by name in the ai-agent leg's session. */
  public static void sendHandoff(
      SinchClient client, String aiAgentCallId, List<SvamlCommand> commands) {
    String sessionId = client.voice().v2().calls().get(aiAgentCallId).getSessionId();
    client
        .voice()
        .v2()
        .calls()
        .interactByCallName(
            sessionId, INBOUND, CallPatchRequest.builder().setCommands(commands).build());
  }

  public static void writeHandoffLog(String callId, String reason, String summary)
      throws IOException {
    Map<String, String> entry = new LinkedHashMap<>();
    entry.put("timestamp", Instant.now().toString());
    entry.put("callId", callId);
    entry.put("reason", reason);
    entry.put("summary", summary);
    Files.writeString(
        HANDOFF_LOG_PATH,
        MAPPER.writeValueAsString(entry) + "\n",
        StandardCharsets.UTF_8,
        StandardOpenOption.CREATE,
        StandardOpenOption.APPEND);
  }
}
