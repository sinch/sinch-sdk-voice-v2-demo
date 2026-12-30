/** Sets the service STATIC call behavior: answer the caller, bridge it and dial the Voice Relay leg. */

import { Voice } from '@sinch/sdk-core';
import { createSinchClient, loadConfig } from './config.ts';
import { AI_AGENT, FAILURE_CALL_NAMES, INBOUND, MAIN_BRIDGE, TECHNICIAN_CALL_NAMES } from './handoff.ts';

async function main(): Promise<void> {
  const config = loadConfig();
  const client = createSinchClient(config);

  // When the caller hangs up, hang up the AI leg and every technician leg.
  const hangupLegs = new Voice.v2.CommandsSequenceCreator().hangup({ name: AI_AGENT });
  for (const name of [...TECHNICIAN_CALL_NAMES, ...FAILURE_CALL_NAMES]) {
    hangupLegs.hangup({ name });
  }

  await client.voice.v2.services.update({
    serviceId: config.sinchServiceId,
    updateServiceRequestBody: {
      callBehavior: Voice.v2.CallBehaviorHelper.static({
        commands: new Voice.v2.CommandsSequenceCreator()
          .answer()
          .bridgeCall(MAIN_BRIDGE)
          .dial((dial) =>
            dial
              .to(
                Voice.v2.Destination.voiceRelay({
                  endpoint: config.relayPublicUrl,
                  ttsVoice: config.ttsVoice,
                  sttLanguage: config.sttLanguage,
                }),
              )
              .name(AI_AGENT)
              .onAnswer((onAnswer) => onAnswer.bridgeCall(MAIN_BRIDGE)),
          )
          .build(),
        name: INBOUND,
        onHangup: hangupLegs.build(),
      }),
    },
  });
  console.log(`Service ${config.sinchServiceId} updated: STATIC call behavior dialing ${config.relayPublicUrl}`);
}

await main();
