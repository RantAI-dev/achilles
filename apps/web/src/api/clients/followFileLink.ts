/**
 * Follows a link to a stored file without ever moving the page. The store is another origin, where the
 * browser ignores `download`: a store that answers `inline` would otherwise replace the page, and end a
 * meeting held in it.
 */
export function followFileLink(url: string, filename: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  // A blocker stops a new tab once the press is no longer recent, as after a long export. A frame
  // needs no press: it saves an `attachment` answer, and keeps any other out of sight.
  if (navigator.userActivation?.isActive === false) {
    anchor.target = hiddenFrameName();
    anchor.referrerPolicy = 'no-referrer';
  } else {
    anchor.target = '_blank';
    // Not for the frame: `noopener` makes the browser open a new window instead of finding it by name.
    anchor.rel = 'noopener noreferrer';
  }
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

const FRAME_NAME = 'achilles-file-link';

function hiddenFrameName(): string {
  if (document.querySelector(`iframe[name="${FRAME_NAME}"]`) === null) {
    const frame = document.createElement('iframe');
    frame.name = FRAME_NAME;
    frame.title = 'File download';
    frame.hidden = true;
    // What the store answers may not run, move the page or make a sound here.
    frame.setAttribute('sandbox', 'allow-downloads');
    frame.setAttribute('allow', "autoplay 'none'");
    document.body.appendChild(frame);
  }
  return FRAME_NAME;
}
