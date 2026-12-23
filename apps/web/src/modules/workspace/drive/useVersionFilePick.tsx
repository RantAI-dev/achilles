import React, { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { getAsset, type AssetResponse } from '../../../api/clients/workspace';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { useIsPhone } from '../../../lib/phone';
import { usePhoneBack } from '../../../lib/usePhoneBack';
import type { VersionTarget } from '../uploads/versionUpload';
import { typeChangeQuestion } from './fileTypeChange';

interface Options {
  /** The signed-in person and their session; a pick made for another one is dropped. */
  personKey: string;
  upload: (file: File, target: VersionTarget) => void;
  finalFocus: React.RefObject<HTMLElement | null>;
}

/** Asked when the file cannot be read once a file is chosen, so its type is unknown. */
const UNREAD_QUESTION = 'Could not read the file. Replace it anyway?';

interface Question {
  text: string;
  /** Named, because the question may come up on another screen than the file's. */
  title: string;
  file: File;
  target: VersionTarget;
}

/**
 * The one-file picker of "Upload new version", and the question before a file of another type
 * replaces the current one. `elements` is rendered once, by whoever stays mounted.
 */
export function useVersionFilePick({ personKey, upload, finalFocus }: Options) {
  const transport = useFeatureTransport('workspace');
  const input = useRef<HTMLInputElement>(null);
  const wanted = useRef<{ turn: number; assetId: string; opened: Promise<AssetResponse> } | null>(null);
  // Goes up when the person changes or the Drive is left, which cancels the queue: what was picked
  // before is dropped. Another screen of the same person keeps it.
  const turn = useRef(0);
  const [question, setQuestion] = useState<Question | null>(null);
  // The words stay while the dialog fades out.
  const [open, setOpen] = useState(false);
  // The input exists from the first pick: a Drive where nobody asked for one holds no file input.
  const [askedBy, setAskedBy] = useState<string | null>(null);
  const asking = open && question !== null;
  const isPhone = useIsPhone();
  usePhoneBack(isPhone && asking, () => setOpen(false));
  useEffect(
    () => () => {
      turn.current += 1;
      setQuestion(null);
      setOpen(false);
    },
    [personKey],
  );

  const pick = (asset: AssetResponse) => {
    // Read as the person chooses: a list row names neither the version number nor the filename.
    // A read that fails leaves the row's facts for what the person saw.
    wanted.current = { turn: turn.current, assetId: asset.id, opened: getAsset(transport, asset.id).catch(() => asset) };
    // Drawn before the click, which must still count as the person's own.
    flushSync(() => setAskedBy(personKey));
    input.current?.click();
  };

  const chosen = async (file: File) => {
    const request = wanted.current;
    wanted.current = null;
    if (!request) return;
    // Read again: somebody may have uploaded while the file dialog was open, and the type is theirs.
    const [seen, read] = await Promise.all([request.opened, getAsset(transport, request.assetId).catch(() => null)]);
    if (turn.current !== request.turn) return;
    const asset = read ?? seen;
    const version = asset.currentVersion;
    // The number stays the one the person saw. Without one, nothing is said about somebody else's upload.
    const target = {
      assetId: asset.id,
      seenVersionNumber: seen.currentVersion?.versionNumber ?? Number.MAX_SAFE_INTEGER,
    };
    // The read from before the picker is no answer: somebody may have changed the type since.
    const text = read
      ? typeChangeQuestion(
          {
            filename: version?.filename ?? asset.title,
            contentType: version?.contentType ?? asset.fileSummary?.contentType ?? '',
          },
          { filename: file.name, contentType: file.type || 'application/octet-stream' },
        )
      : UNREAD_QUESTION;
    if (!text) return upload(file, target);
    setQuestion({ text, title: asset.title, file, target });
    setOpen(true);
  };

  const elements = (
    <>
      {askedBy === personKey && (
        <input
          ref={input}
          type="file"
          hidden
          aria-label="New version file"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            // Cleared, so the same file can be chosen again.
            event.currentTarget.value = '';
            if (file) void chosen(file);
          }}
        />
      )}
      <Dialog open={asking} onOpenChange={setOpen}>
        {question && (
          <DialogContent
            className="max-w-sm overflow-hidden"
            title={question.text}
            description="The current version stays in the history."
            showCloseButton={false}
            finalFocus={() => finalFocus.current ?? true}
          >
            <p className="px-5 py-3 text-sm text-foreground [overflow-wrap:anywhere]">
              {question.file.name} becomes the new version of {question.title}.
            </p>
            <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-2.5">
              <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setOpen(false);
                  upload(question.file, question.target);
                }}
              >
                Replace
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );

  return { pick, elements };
}
