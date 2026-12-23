// What stands at the place of an image that is not in the document yet. Only this person sees it.
import React from 'react';
import { Button } from '../../../../components/ui/button';
import type { ImageUploads, Upload } from './imageUploads';

export const UploadPlaceholder: React.FC<{ upload: Upload; uploads: ImageUploads }> = ({ upload, uploads }) => {
  const percent = Math.round(upload.progress * 100);
  const button = (label: string, run: () => void) => (
    <Button type="button" variant="outline" size="sm" className="h-7" onClick={run}>
      {label}
    </Button>
  );
  return (
    <div
      // A press must not move the caret of the text.
      onMouseDown={(event) => event.preventDefault()}
      className="my-3 flex flex-wrap items-center gap-2 rounded-md border border-dashed border-border bg-muted/40 p-3 text-xs whitespace-normal"
    >
      <span className="min-w-0 flex-1 truncate">{upload.name}</span>
      {upload.failed ? (
        <>
          <span role="alert" className="text-destructive">
            {upload.error}
          </span>
          {button('Try again', () => uploads.retry(upload.id))}
          {button('Remove', () => uploads.cancel(upload.id))}
        </>
      ) : (
        <>
          <progress aria-label={`Uploading ${upload.name}`} max={100} value={percent} className="h-1.5 w-24 accent-primary" />
          {button('Cancel', () => uploads.cancel(upload.id))}
        </>
      )}
    </div>
  );
};
