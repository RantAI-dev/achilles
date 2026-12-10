/** The parts of a keydown that decide whether Enter sends. */
export interface EnterKey {
  key: string;
  shiftKey: boolean;
  nativeEvent: { isComposing: boolean; keyCode?: number };
}

/**
 * Enter sends, Shift+Enter adds a line. An IME (Japanese, Chinese, Korean) confirms its candidate
 * with Enter while composing, which must not send; Safari reports that key as keyCode 229 with
 * `isComposing` already false.
 */
export const isEnterToSend = (e: EnterKey): boolean =>
  e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229;
