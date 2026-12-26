// What the page still has to find out about the meeting's recording. From a cut in the connection until
// the server has answered a question asked after the reconnect, what the page knew before proves nothing.
import type { DevicesNotBack } from '../../../api/media/mediaSession';
import type { LocalMediaFlags } from './recordingConsentFlow';

export interface DevicesBack {
  mic: boolean;
  camera: boolean;
}

export type RoomCheckLine =
  | 'checking' | 'retrying' | 'failed' | 'withdrawal_open' | 'withdrawal_open_at_stop'
  | 'withdrawal_refused' | 'withdrawal_refused_at_stop' | 'sending_waits' | 'share_stopped';

/** What the page asks before it publishes; see createRoomAnswers. */
export interface RoomAnswers {
  mayPublish: (roomIsRecording?: boolean, afterReconnect?: boolean) => boolean;
  /** A withdrawal has no answer, from the press on, and that recording still runs. */
  isWithdrawalOpen: () => boolean;
  /** The same, once the devices are off for it. */
  isOffForWithdrawal: () => boolean;
  /** The server has said that this recording runs no more, and has not named it since. */
  isOver: (recordingId: string) => boolean;
  /** Each recording with such a withdrawal that the server named again after the page saw its end. Once each. */
  namedAgain: () => string[];
  /** The server's last word that nothing is being recorded is too old to publish on. */
  isTooOld: () => boolean;
  /** Asks the server once and answers whether a device may be published. */
  askAgain: () => Promise<boolean>;
  /** The page kept a device off without an answer: the person is told to try again. */
  noteFailed: () => void;
}

export interface RoomCheck {
  /** From the cut until an answer to a question asked after the reconnect. */
  awaitingAnswer: boolean;
  /** The connection is back and the question is out. */
  isAsking: boolean;
  /** No device is published until the answer. */
  isHolding: boolean;
  /** The room said so before the cut too, so its flag alone is no news. */
  roomWasRecording: boolean;
  /** A notice was open or a recording was known at the cut, so the devices wait whatever the server asks for. */
  knewRecording: boolean;
  /** The person asked for a device while the connection was cut. */
  refusedDevice: boolean;
  isRetrying: boolean;
  /** Set while a question has failed and the next one waits for its turn: sends that one now. */
  askNow: (() => void) | null;
  /** Raised by each cut and by leaving: answers and restores for an older one are dropped. */
  question: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  /** The devices in the last snapshot while holding, to tell the person's own change from the page's. */
  lastLocal: LocalMediaFlags | null;
  /** The page itself is turning devices off or on, so a snapshot says nothing about what the person wants. */
  isChangingDevices: boolean;
  shareStoppedTimer: ReturnType<typeof setTimeout> | null;
  /** What the page has just turned on again without a press by the person. */
  devicesBack: DevicesBack | null;
  devicesBackTimer: ReturnType<typeof setTimeout> | null;
  /** What could not send again after a wait and was turned off for it. */
  devicesNotBack: DevicesNotBack | null;
  devicesNotBackTimer: ReturnType<typeof setTimeout> | null;
  /** Active before the cut and not named by the answer. */
  replacedRecordingId: string | null;
  /** Out since a device was turned on; one question serves every device. */
  renewal: Promise<boolean> | null;
  /** The page keeps a device off for want of an answer, until it can tell again what is recorded. */
  hasFailed: boolean;
  answers: RoomAnswers | null;
  version: number;
  listeners: Set<() => void>;
}

const LINE_MS = 10_000;

export function createRoomCheck(): RoomCheck {
  return {
    awaitingAnswer: false, isAsking: false, isHolding: false, roomWasRecording: false, knewRecording: false, refusedDevice: false,
    isRetrying: false, askNow: null, question: 0, retryTimer: null, lastLocal: null, isChangingDevices: false,
    shareStoppedTimer: null, devicesBack: null, devicesBackTimer: null, devicesNotBack: null, devicesNotBackTimer: null,
    replacedRecordingId: null, renewal: null, hasFailed: false, answers: null, version: 0, listeners: new Set(),
  };
}

export function notifyRoomCheck(check: RoomCheck): void {
  check.version += 1;
  for (const listener of [...check.listeners]) listener();
}

export function subscribeRoomCheck(check: RoomCheck, listener: () => void): () => void {
  check.listeners.add(listener);
  return () => { check.listeners.delete(listener); };
}

export function clearShareStopped(check: RoomCheck): void {
  if (check.shareStoppedTimer === null) return;
  clearTimeout(check.shareStoppedTimer);
  check.shareStoppedTimer = null;
  notifyRoomCheck(check);
}

export function noteShareStopped(check: RoomCheck): void {
  clearShareStopped(check);
  check.shareStoppedTimer = setTimeout(() => clearShareStopped(check), LINE_MS);
  notifyRoomCheck(check);
}

export function clearDevicesBack(check: RoomCheck): void {
  if (check.devicesBackTimer === null) return;
  clearTimeout(check.devicesBackTimer);
  check.devicesBackTimer = null;
  check.devicesBack = null;
  notifyRoomCheck(check);
}

export function noteDevicesBack(check: RoomCheck, back: DevicesBack): void {
  if (!back.mic && !back.camera) return;
  clearDevicesBack(check);
  check.devicesBack = back;
  check.devicesBackTimer = setTimeout(() => clearDevicesBack(check), LINE_MS);
  notifyRoomCheck(check);
}

export function clearDevicesNotBack(check: RoomCheck): void {
  if (check.devicesNotBackTimer === null) return;
  clearTimeout(check.devicesNotBackTimer);
  check.devicesNotBackTimer = null;
  check.devicesNotBack = null;
  notifyRoomCheck(check);
}

export function noteDevicesNotBack(check: RoomCheck, notBack: DevicesNotBack): void {
  clearDevicesNotBack(check);
  check.devicesNotBack = notBack;
  check.devicesNotBackTimer = setTimeout(() => clearDevicesNotBack(check), LINE_MS);
  notifyRoomCheck(check);
}

/** A device that is on again is no longer named, and the others are for the rest of the time. */
export function forgetDevicesThatAreOn(check: RoomCheck, now: LocalMediaFlags): void {
  const { devicesNotBack: named } = check;
  if (!named) return;
  const left = { mic: named.mic && !now.micOn, camera: named.camera && !now.cameraOn, screenShare: named.screenShare && !now.screenSharing };
  if (!left.mic && !left.camera && !left.screenShare) return clearDevicesNotBack(check);
  if (left.mic === named.mic && left.camera === named.camera && left.screenShare === named.screenShare) return;
  check.devicesNotBack = left;
  notifyRoomCheck(check);
}

export function resetRoomCheck(check: RoomCheck): void {
  check.question += 1;
  if (check.retryTimer !== null) clearTimeout(check.retryTimer);
  clearShareStopped(check);
  clearDevicesBack(check);
  clearDevicesNotBack(check);
  Object.assign(check, {
    awaitingAnswer: false, isAsking: false, isHolding: false, roomWasRecording: false, knewRecording: false, refusedDevice: false,
    isRetrying: false, askNow: null, retryTimer: null, lastLocal: null, isChangingDevices: false, replacedRecordingId: null,
    renewal: null, hasFailed: false,
  } satisfies Partial<RoomCheck>);
  notifyRoomCheck(check);
}

export function startRoomCheck(check: RoomCheck, roomWasRecording: boolean): void {
  resetRoomCheck(check);
  check.awaitingAnswer = true;
  check.roomWasRecording = roomWasRecording;
}

/** The answer is in, and what it means for the devices is decided. */
export function endHold(check: RoomCheck): void {
  Object.assign(check, {
    awaitingAnswer: false, isAsking: false, isHolding: false, knewRecording: false, lastLocal: null,
  } satisfies Partial<RoomCheck>);
}

/** The connection is back, and the devices stay off until the answer. */
export function waitsForAnswer(check: RoomCheck): boolean {
  return check.isHolding && check.isAsking;
}

/** `isSendingHeld`: the devices are on and send nothing until a withdrawal is stored, for long enough to say so. */
export function roomCheckLine(check: RoomCheck, isSendingHeld: boolean): RoomCheckLine | null {
  if (check.isHolding && (check.isAsking || check.refusedDevice)) return check.isRetrying ? 'retrying' : 'checking';
  if (check.renewal) return 'checking';
  if (check.answers?.isOffForWithdrawal()) return 'withdrawal_open';
  if (isSendingHeld) return 'sending_waits';
  if (check.hasFailed) return 'failed';
  return check.shareStoppedTimer !== null ? 'share_stopped' : null;
}

/** While holding, only a device that goes off in the page's hands-off time was turned off by the person. */
export function followHeldDevices(check: RoomCheck, wanted: LocalMediaFlags | null, now: LocalMediaFlags | null): LocalMediaFlags | null {
  const before = check.lastLocal;
  if (!before || !now) return wanted;
  check.lastLocal = now;
  if (!wanted) return wanted;
  return {
    micOn: wanted.micOn && !(before.micOn && !now.micOn),
    cameraOn: wanted.cameraOn && !(before.cameraOn && !now.cameraOn),
    screenSharing: wanted.screenSharing && !(before.screenSharing && !now.screenSharing),
  };
}
