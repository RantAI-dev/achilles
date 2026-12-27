import React from 'react';
import { useIsPhone } from '../../../lib/phone';
import { usePhoneBack } from '../../../lib/usePhoneBack';
import { Button } from '../../ui/button';
import { usePanelFocus } from '../usePanelFocus';
import { VersionHistoryFrame } from '../VersionHistoryFrame';
import { VersionNotices } from '../VersionNotices';
import { FileVersionList } from './FileVersionList';
import { FileVersionPreviewPane, type RenderVersionPreview } from './FileVersionPreviewPane';
import { useFileVersionHistory } from './useFileVersionHistory';

export interface FileVersionHistoryPanelProps {
  assetId: string;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Draws one version read-only; the Drive passes its file viewers. */
  renderPreview: RenderVersionPreview;
  /** The file or the right to its history is gone. The panel says so and waits to be closed. */
  onStopped?: () => void;
  /** Where focus goes on close, when the control that opened the panel is not what had focus. */
  finalFocus?: React.RefObject<HTMLElement | null>;
}

interface BodyProps extends Pick<FileVersionHistoryPanelProps, 'assetId' | 'title' | 'open' | 'renderPreview' | 'onStopped'> {
  wide: boolean;
  onClose: () => void;
}

/** What is inside the open panel. It mounts with each opening, so each one starts afresh. */
const Body: React.FC<BodyProps> = ({ assetId, title, open, wide, renderPreview, onStopped, onClose }) => {
  const [root, focus] = usePanelFocus();
  const history = useFileVersionHistory({ assetId, wide, focus, onStopped });
  const isPhone = useIsPhone();
  const previewing = history.shown !== null;
  // The sheet itself owns the entry below this one, so Back leaves the preview before it closes.
  usePhoneBack(isPhone && open && !wide && previewing && !history.stopped, history.back);

  return (
    <div ref={root} className="flex min-h-0 flex-1 flex-col">
      {/* The sheet's header only tells a screen reader whose history this is; the dialog shows it. */}
      {isPhone && (
        <p aria-hidden data-testid="version-subject" className="shrink-0 truncate px-4 pb-2 text-center text-xs text-muted-foreground">
          {title}
        </p>
      )}
      {history.stopped ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p role="alert" className="text-sm font-medium text-foreground">
            {history.stopped}
          </p>
          <Button variant="outline" size="sm" autoFocus onClick={onClose}>
            Close
          </Button>
        </div>
      ) : (
        <>
          <VersionNotices done={history.done} problem={history.problem} />
          {wide ? (
            <div className="flex min-h-0 flex-1">
              <FileVersionPreviewPane history={history} renderPreview={renderPreview} className="flex-1 border-r border-border" />
              <FileVersionList history={history} className="w-80 shrink-0" />
            </div>
          ) : previewing ? (
            <FileVersionPreviewPane history={history} onBack={history.back} renderPreview={renderPreview} className="flex-1" />
          ) : (
            <FileVersionList history={history} className="flex-1" />
          )}
        </>
      )}
    </div>
  );
};

/**
 * The version history of one Drive file: a dialog, or a sheet on a phone. It knows nothing about
 * how a kind of file is drawn; whoever mounts it draws the versions.
 */
export const FileVersionHistoryPanel: React.FC<FileVersionHistoryPanelProps> = ({
  assetId,
  title,
  open,
  onOpenChange,
  renderPreview,
  onStopped,
  finalFocus,
}) => (
  <VersionHistoryFrame subject={title} open={open} onOpenChange={onOpenChange} finalFocus={finalFocus}>
    {(wide) => (
      <Body
        key={assetId}
        assetId={assetId}
        title={title}
        open={open}
        wide={wide}
        renderPreview={renderPreview}
        onStopped={onStopped}
        onClose={() => onOpenChange(false)}
      />
    )}
  </VersionHistoryFrame>
);
