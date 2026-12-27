import { Editor, Extension } from '@tiptap/core';
import { EditorState, TextSelection, type Selection } from '@tiptap/pm/state';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '../../lib/cn';
import { createEditorNodeViewsPlugin, EditorPortalLayer } from './EditorNodeViews';
import { createEditorPortalStore } from './editorPortals';
import { EDITOR_PROSE_STYLES } from './editorStyles';
import { EditorToolbar } from './EditorToolbar';
import { parseMarkdownToDoc } from './parse';
import { createMarkdownPastePlugin } from './pastePlugin';
import { createMarkdownExtensions } from './schema';
import { serializeDocToMarkdown } from './serialize';
import type { MarkdownEditorProps } from './types';
import { createPendingUploadsPlugin, MarkdownUploadManager } from './uploadManager';
import { ALLOWED_IMAGE_MIME_TYPES } from './urlPolicy';

export const MarkdownEditor: React.FC<MarkdownEditorProps> = ({
  value,
  onChange,
  ariaLabel = 'Description',
  placeholder,
  disabled = false,
  images,
  maxLength,
  minRows = 4,
  autoFocus = false,
  onBlur,
  onBusyChange,
  className,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [isEmpty, setIsEmpty] = useState(() => value.trim().length === 0);
  const [markdownLength, setMarkdownLength] = useState(() => value.length);
  const [notice, setNotice] = useState<string | null>(null);

  // Latest callbacks/props stored in refs so TipTap instance stays stable across re-renders.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onBlurRef = useRef(onBlur);
  onBlurRef.current = onBlur;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const initialConfigRef = useRef({ ariaLabel, disabled, autoFocus });

  // Tracks the last Markdown value loaded/emitted plus recent unacknowledged emissions so stale
  // parent echoes of our own earlier edits never overwrite newer typed text or reset the caret.
  const lastValueRef = useRef<string>(value);
  const pendingEmittedRef = useRef<string[]>([]);
  const suppressingUpdateRef = useRef(false);

  const portals = useMemo(() => createEditorPortalStore(), []);
  const uploads = useMemo(
    () =>
      new MarkdownUploadManager({
        getEditor: () => editorRef.current,
        getImages: () => imagesRef.current,
        onNotice: (msg) => setNotice(msg),
        onBusyChange: (busy) => onBusyChangeRef.current?.(busy),
      }),
    [],
  );

  // Create the TipTap Editor once on mount and tear it down cleanly on unmount.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const initial = initialConfigRef.current;
    const extras = Extension.create({
      name: 'markdownEditorExtras',
      addProseMirrorPlugins: () => [
        createEditorNodeViewsPlugin(portals),
        createPendingUploadsPlugin(portals),
        createMarkdownPastePlugin(uploads),
      ],
    });

    const instance = new Editor({
      element: host,
      editable: !initial.disabled,
      extensions: createMarkdownExtensions([extras]),
      editorProps: {
        attributes: {
          role: 'textbox',
          'aria-multiline': 'true',
          'aria-label': initial.ariaLabel,
        },
      },
      onUpdate({ editor: active }) {
        if (suppressingUpdateRef.current) return;
        const serialized = serializeDocToMarkdown(active.state.doc);
        lastValueRef.current = serialized;
        pendingEmittedRef.current.push(serialized);
        if (pendingEmittedRef.current.length > 50) {
          pendingEmittedRef.current.shift();
        }
        setMarkdownLength(serialized.length);
        setIsEmpty(serialized.length === 0);
        onChangeRef.current(serialized);
      },
      onBlur() {
        onBlurRef.current?.();
      },
    });

    // Load initial Markdown into a fresh EditorState so initial undo history is empty and onChange never fires.
    suppressingUpdateRef.current = true;
    try {
      const initialDoc = parseMarkdownToDoc(lastValueRef.current, instance.schema);
      const initialState = EditorState.create({
        doc: initialDoc,
        plugins: instance.state.plugins,
      });
      instance.view.updateState(initialState);
      setIsEmpty(
        initialDoc.childCount === 1 &&
          initialDoc.firstChild?.type.name === 'paragraph' &&
          initialDoc.firstChild.childCount === 0,
      );
      setMarkdownLength(lastValueRef.current.length);
    } finally {
      suppressingUpdateRef.current = false;
    }

    editorRef.current = instance;
    setEditor(instance);

    if (initial.autoFocus && !initial.disabled) {
      instance.commands.focus('end');
    }

    return () => {
      uploads.cancelAll();
      editorRef.current = null;
      setEditor(null);
      instance.destroy();
    };
  }, [portals, uploads]);

  // Sync external `value` changes only when genuinely new from outside.
  // Cancels uploads of the old text, preserves caret where possible, and ignores stale echoes of our own emissions.
  useEffect(() => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    if (value === lastValueRef.current) {
      pendingEmittedRef.current = [];
      return;
    }

    const echoedAt = pendingEmittedRef.current.indexOf(value);
    if (echoedAt >= 0) {
      // Parent echoed an older value this editor itself emitted while the user kept typing.
      pendingEmittedRef.current.splice(0, echoedAt + 1);
      return;
    }

    const currentSerialized = serializeDocToMarkdown(instance.state.doc);
    if (value === currentSerialized) {
      lastValueRef.current = value;
      pendingEmittedRef.current = [];
      setMarkdownLength(value.length);
      return;
    }

    // Genuine external replacement: cancel any running uploads for the previous text first.
    uploads.cancelAll();
    setNotice(null);

    const wasFocused = instance.isFocused;
    const prevFrom = instance.state.selection.from;
    const prevTo = instance.state.selection.to;

    suppressingUpdateRef.current = true;
    try {
      const nextDoc = parseMarkdownToDoc(value, instance.schema);
      let nextSelection: Selection | undefined;
      if (wasFocused && nextDoc.content.size > 0) {
        const maxPos = Math.max(0, nextDoc.content.size);
        const clampedFrom = Math.min(Math.max(0, prevFrom), maxPos);
        const clampedTo = Math.min(Math.max(0, prevTo), maxPos);
        try {
          nextSelection = TextSelection.between(nextDoc.resolve(clampedFrom), nextDoc.resolve(clampedTo));
        } catch {
          nextSelection = TextSelection.near(nextDoc.resolve(clampedFrom));
        }
      }
      // Reset EditorState completely so Ctrl+Z history from the previous item is cleared.
      const nextState = EditorState.create({
        doc: nextDoc,
        plugins: instance.state.plugins,
        selection: nextSelection,
      });
      instance.view.updateState(nextState);
      lastValueRef.current = value;
      pendingEmittedRef.current = [];
      setMarkdownLength(value.length);
      setIsEmpty(
        nextDoc.childCount === 1 &&
          nextDoc.firstChild?.type.name === 'paragraph' &&
          nextDoc.firstChild.childCount === 0,
      );
    } finally {
      suppressingUpdateRef.current = false;
    }
  }, [value, uploads]);

  // Sync `disabled` without layout shift, including all rendered task checkboxes.
  useEffect(() => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    if (instance.isEditable === disabled) {
      instance.setEditable(!disabled, false);
    }
    const checkboxes = hostRef.current?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? [];
    for (const box of checkboxes) {
      box.disabled = disabled;
    }
  }, [disabled]);

  // Sync `ariaLabel` changes on the editable element.
  useEffect(() => {
    const instance = editorRef.current;
    if (!instance || instance.isDestroyed) return;
    instance.view.dom.setAttribute('aria-label', ariaLabel);
  }, [ariaLabel]);

  const handlePickImages = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const files = event.target.files;
      if (files && files.length > 0) {
        uploads.add(Array.from(files));
      }
      event.target.value = '';
    },
    [uploads],
  );

  const extractDroppedFiles = (data: DataTransfer | null): File[] => {
    if (!data) return [];
    if (data.files && data.files.length > 0) return Array.from(data.files);
    if (data.items) {
      const out: File[] = [];
      for (const item of Array.from(data.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) out.push(f);
        }
      }
      return out;
    }
    return [];
  };

  const hasDraggedFiles = (data: DataTransfer | null): boolean => {
    if (!data) return false;
    if (data.files && data.files.length > 0) return true;
    if (data.types && Array.from(data.types).includes('Files')) return true;
    if (data.items && Array.from(data.items).some((item) => item.kind === 'file')) return true;
    return false;
  };

  // Catch file drops across the entire editor area (including empty space below the text) so the
  // browser never navigates to the file, even when disabled.
  const handleDragOver = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (hasDraggedFiles(event.dataTransfer)) {
      event.preventDefault();
    }
  }, []);

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      const files = extractDroppedFiles(event.dataTransfer);
      if (files.length === 0 && !hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (disabled || !images || files.length === 0) return;
      const instance = editorRef.current;
      if (!instance || instance.isDestroyed || !instance.isEditable) return;
      const coords =
        typeof instance.view.posAtCoords === 'function'
          ? instance.view.posAtCoords({ left: event.clientX, top: event.clientY })
          : null;
      uploads.add(files, coords?.pos ?? instance.state.doc.content.size);
    },
    [disabled, images, uploads],
  );

  const overBy = maxLength !== undefined ? markdownLength - maxLength : 0;
  const minHeightRem = Math.max(2, minRows) * 1.5;

  return (
    <div
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      className={cn(
        'overflow-hidden rounded-md border border-input bg-background transition-colors',
        'focus-within:border-ring/60 focus-within:ring-2 focus-within:ring-ring/25',
        disabled && 'bg-muted/30 text-fg-2',
        overBy > 0 && 'border-destructive focus-within:border-destructive focus-within:ring-destructive/25',
        className,
      )}
    >
      {editor && (
        <EditorToolbar
          editor={editor}
          disabled={disabled}
          showImageButton={Boolean(images)}
          onPickImages={handlePickImages}
        />
      )}
      {images && (
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ALLOWED_IMAGE_MIME_TYPES.join(',')}
          className="hidden"
          tabIndex={-1}
          aria-hidden="true"
          onChange={handleFileChange}
        />
      )}
      <div className="relative">
        {placeholder && isEmpty && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-3 top-2.5 select-none text-sm text-fg-3"
          >
            {placeholder}
          </div>
        )}
        <div
          ref={hostRef}
          style={{ minHeight: `${minHeightRem}rem` }}
          className={cn(
            EDITOR_PROSE_STYLES,
            'px-3 py-2.5 [&_.ProseMirror]:min-h-[inherit]',
            disabled && 'cursor-default opacity-80',
          )}
        />
      </div>
      {notice && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-t border-border bg-muted/35 px-3 py-1.5 text-xs text-destructive"
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-fg-2 hover:text-foreground focus-visible:outline-none focus-visible:underline"
          >
            Dismiss
          </button>
        </div>
      )}
      {maxLength !== undefined && overBy > 0 && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-end border-t border-border bg-muted/25 px-3 py-1 text-xs font-medium text-destructive tabular-nums"
        >
          {overBy} {overBy === 1 ? 'character' : 'characters'} over the {maxLength} character limit
        </div>
      )}
      <EditorPortalLayer portals={portals} uploads={uploads} images={images} disabled={disabled} />
    </div>
  );
};
