/** What no result covers. Printed with every report and with the usage text. */
const LIMITS = `What a result of this scan does not cover (levels measured on made-up signals after the codecs):
- 1000 Hz pulses 30 dB under other voices were found in 54 to 56 of 60; 36 dB under three voices in 24 of 60, with at least one in every window of 5 s.
- A single burst of 40 to 100 ms is found from the level of the other voices on, not reliably below it.
- Only a tone close to 1000 Hz is taken for the mark: from 970 to 1035 Hz when it is loud, from 990 to 1010 Hz when it is faint. The same tone at 1040 Hz or above, as when a file plays 4% too fast, is not found.
- Magenta is found in an area from 20 pixels square and in a tile from 90% opacity on.
- A picture between keyframes that was cut short, or any cut VP8 picture of a finished file, can decode without any error and lose colour: a mark in it can be missed. The keyframes of the logs are checked for missing bytes. One of full length with wrong bytes inside can still pass.
- A picture between a loss mark and the next keyframe is decoded on an earlier picture that may be the wrong one: a mark in it can be missed. Such pictures forbid a clean result unless the scan runs with --allow-loss.
- A log that lost a picture and does not say so with a loss mark is taken at its word: the pictures behind the gap are searched on the wrong earlier picture.
- Pictures stored in another order than they were sent are seen by their rtp numbers. With numbers that were changed to fit the wrong order the log shows nothing of it, and the pictures are searched on wrong earlier pictures.
- One WebM block, and one frame record of a log, holds one picture. When a second picture is put behind it in the same place, the second one is not looked at.
- When one object without a row holds a keyframe that was never sent, and the next one goes on from a counted object, the pictures of the next one are searched on wrong earlier pictures.
- Other sound than the melody of the rig (music, held voices) and test patterns can give FOUND: look and listen before you believe it.
- No text inside pictures is read: a name drawn into a finished file is not seen.
- A forbidden string of fewer than 4 characters is sought only as a whole word in object names and in the JSON fields of the logs, not in any other bytes.
- Forbidden strings are not sought inside compressed or encrypted bytes, or in encodings not named by a hit form.
- Bytes a decoder skips inside a packet, unused entries of an index, and small boxes or elements that describe a finished file are searched for strings only.`;

/** `behindLoss` is how many pictures of this run lie behind a loss mark. */
export const limits = (behindLoss = 0): string =>
  behindLoss === 0 ? LIMITS : `${LIMITS}\n- In this run that is so for ${behindLoss} pictures from a loss mark to the next keyframe.`;
