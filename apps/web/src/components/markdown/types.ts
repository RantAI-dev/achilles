export interface MarkdownImages {
  /** Uploads one picture and answers what to write in the text, e.g. src "/v1/blobs/<uuid>". */
  upload(
    file: File,
    options: { signal: AbortSignal; onProgress(fraction: number): void },
  ): Promise<{ src: string; width: number; height: number }>;
  /** A URL the browser can show for a src of this text. Called near the viewport only. */
  resolve(src: string, signal: AbortSignal): Promise<{ url: string; release?: () => void }>;
  /** Reasons to refuse a file before it is sent, or null. */
  refusal?(file: File): string | null;
}

export interface MarkdownMention {
  id: string;
  name: string;
}

export interface MarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  ariaLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  images?: MarkdownImages;
  maxLength?: number;
  minRows?: number;
  autoFocus?: boolean;
  onBlur?: () => void;
  onBusyChange?: (busy: boolean) => void;
  className?: string;
}

export interface MarkdownViewProps {
  source: string;
  images?: MarkdownImages;
  mentions?: readonly MarkdownMention[];
  emptyText?: string;
  className?: string;
}
