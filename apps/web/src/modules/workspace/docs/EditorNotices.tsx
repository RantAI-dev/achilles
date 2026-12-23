import React from 'react';
import { CopyButton } from '../../../components/live-status/CopyButton';
import { LiveNotice } from '../../../components/live-status/LiveNotice';
import { blocksToText } from './blocksToText';
import type { DismissibleNotice, EditorNoticeState } from './useDocEditor';

interface EditorNoticesProps {
  notices: EditorNoticeState;
  onDismiss(notice: DismissibleNotice): void;
}

/** What the editor reports about the text itself, beside the notices of the session. */
export const EditorNotices: React.FC<EditorNoticesProps> = ({ notices, onDismiss }) => {
  const { broken, changeTooLarge, stepTooLarge, textLost } = notices;
  return (
    <>
      {broken && <LiveNotice text="Parts of this document cannot be shown here, so it is read-only" />}
      {changeTooLarge && (
        <LiveNotice text="This change is too large to save in one step" onDismiss={() => onDismiss('changeTooLarge')} />
      )}
      {stepTooLarge && (
        <LiveNotice
          text="That undo or redo step is too large, so it was not made. Version history also has earlier text."
          onDismiss={() => onDismiss('stepTooLarge')}
        >
          <CopyButton label="Copy the deleted text" getText={() => blocksToText(stepTooLarge)} />
        </LiveNotice>
      )}
      {textLost && (
        <LiveNotice
          text="Someone else changed the same block, and some of your text went with it."
          onDismiss={() => onDismiss('textLost')}
        >
          <CopyButton label="Copy your text" getText={() => blocksToText(textLost)} />
        </LiveNotice>
      )}
    </>
  );
};
