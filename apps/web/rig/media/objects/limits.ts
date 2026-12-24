/** What no result covers. Printed with every report and with the usage text. */
export const LIMITS = `What a result of this scan does not cover (levels measured on made-up signals after the codecs):
- 1000 Hz pulses 30 dB under other voices were found in 54 to 56 of 60; 36 dB under three voices in 24 of 60, with at least one in every window of 5 s.
- A single burst of 40 to 100 ms is found from the level of the other voices on, not reliably below it.
- Magenta is found in an area from 20 pixels square and in a tile from 90% opacity on.
- A video packet cut short can decode without any error and lose colour: a mark in it can be missed.
- Other sound than the melody of the rig (music, held voices) and test patterns can give FOUND: look and listen before you believe it.
- No text inside pictures is read: a name drawn into a finished file is not seen.
- Forbidden strings are not sought inside compressed or encrypted bytes, or in encodings not named by a hit form.
- Bytes a decoder skips inside a packet, unused entries of an index, and small boxes or elements that describe a finished file are searched for strings only.`;
