import { announcedNeverSent } from './suite/announcedNeverSent.ts';
import { data } from './suite/data.ts';
import { deleteRoom } from './suite/deleteRoom.ts';
import { deleteTells } from './suite/deleteTells.ts';
import { firstMessage } from './suite/firstMessage.ts';
import { five } from './suite/five.ts';
import { fullReconnect } from './suite/fullReconnect.ts';
import { h264 } from './suite/h264.ts';
import { heldNegotiation } from './suite/heldNegotiation.ts';
import { join } from './suite/join.ts';
import { joinAnswer } from './suite/joinAnswer.ts';
import { kick } from './suite/kick.ts';
import { lastWord } from './suite/lastWord.ts';
import { layers } from './suite/layers.ts';
import { leftWhileAway } from './suite/leftWhileAway.ts';
import { manyTracks } from './suite/manyTracks.ts';
import { metadataFromToken } from './suite/metadataFromToken.ts';
import { mute } from './suite/mute.ts';
import { mutedFromTheStart } from './suite/mutedFromTheStart.ts';
import { nine } from './suite/nine.ts';
import { oneToOne } from './suite/oneToOne.ts';
import { publishAgain } from './suite/publishAgain.ts';
import { quality } from './suite/quality.ts';
import { recording } from './suite/recording.ts';
import { resumeAfterCut, resumeAsked } from './suite/resume.ts';
import { resumeFirstWord } from './suite/resumeFirstWord.ts';
import { resumePublish } from './suite/resumePublish.ts';
import { roomEnds } from './suite/roomEnds.ts';
import { roomList } from './suite/roomList.ts';
import { sameMoment } from './suite/sameMoment.ts';
import { sameName } from './suite/sameName.ts';
import { screenShare } from './suite/screen.ts';
import { shortCut } from './suite/shortCut.ts';
import { speakers } from './suite/speakers.ts';
import { subscribeRounds } from './suite/subscribeRounds.ts';
import { subscribeWithSettings } from './suite/subscribeWithSettings.ts';
import { tcpOnly, udpDies } from './suite/tcp.ts';
import { tokenRefused } from './suite/tokenRefused.ts';
import { trackFacts } from './suite/trackFacts.ts';
import { twoRooms } from './suite/twoRooms.ts';
import { unwatchedAfterOffer } from './suite/unwatchedAfterOffer.ts';
import type { Case } from './types.ts';

/** In the order they run. New cases go to the end, so that the groups before them stay as they are. */
export const CASES: readonly Case[] = [
  join, oneToOne, five, twoRooms, mute, kick, deleteRoom, data, shortCut, resumeAfterCut, resumeAsked,
  fullReconnect, sameName, sameMoment, screenShare, speakers,
  quality, resumePublish, layers, recording, tcpOnly, udpDies, nine, h264,
  tokenRefused, roomList, deleteTells, joinAnswer, heldNegotiation, resumeFirstWord, leftWhileAway, lastWord, metadataFromToken, roomEnds, subscribeRounds, publishAgain, mutedFromTheStart, subscribeWithSettings, firstMessage, trackFacts, announcedNeverSent, manyTracks, unwatchedAfterOffer,
];
