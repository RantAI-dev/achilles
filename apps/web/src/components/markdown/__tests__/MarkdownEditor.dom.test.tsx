import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { expectAbsent } from '../../../test/expectAbsent';
import { MarkdownEditor } from '../MarkdownEditor';
import type { MarkdownImages } from '../types';
import { setupFakeMermaidSandbox, type FakeMermaidSandbox } from './fakeMermaidSandbox';

const realIntersectionObserver = globalThis.IntersectionObserver;
let sandbox: FakeMermaidSandbox;

beforeEach(() => {
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
  sandbox = setupFakeMermaidSandbox();
});

afterEach(() => {
  globalThis.IntersectionObserver = realIntersectionObserver;
  sandbox.cleanup();
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function dispatchPaste(
  target: Element,
  options: { text?: string; html?: string; files?: File[] },
): void {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
  const files = options.files ?? [];
  Object.defineProperty(event, 'clipboardData', {
    value: {
      files,
      items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
      getData(type: string) {
        if (type === 'text/plain') return options.text ?? '';
        if (type === 'text/html') return options.html ?? '';
        return '';
      },
    },
  });
  fireEvent(target, event);
}

describe('MarkdownEditor', () => {
  test('loading initial value never calls onChange; editing emits Markdown', () => {
    const onChange = mock((_val: string) => {});
    const oldPlain = 'Line one\nLine two\n\nPlain paragraph without markdown';

    const { unmount } = render(<MarkdownEditor value={oldPlain} onChange={onChange} ariaLabel="Task description" />);

    const textbox = screen.getByRole('textbox', { name: 'Task description' });
    expect(textbox.textContent).toContain('Line one');
    expect(textbox.textContent).toContain('Line two');
    expect(onChange).not.toHaveBeenCalled();

    // Closing without editing never rewrites the description.
    unmount();
    expect(onChange).not.toHaveBeenCalled();

    // Mounting again and making a real edit emits serialized Markdown.
    const emitted: string[] = [];
    render(<MarkdownEditor value="Plain line" onChange={(v) => emitted.push(v)} ariaLabel="Editable description" />);
    expect(emitted).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Heading' }));
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toBe('## Plain line');
  });

  test('toolbar exposes buttons, arrow-key roving focus, and omits Image when images prop is absent', () => {
    const onChange = mock(() => {});
    const { rerender } = render(<MarkdownEditor value="" onChange={onChange} />);

    const toolbar = screen.getByRole('toolbar', { name: 'Formatting' });
    const boldBtn = screen.getByRole('button', { name: 'Bold' });
    const italicBtn = screen.getByRole('button', { name: 'Italic' });

    // Toolbar wraps into rows with group spacing instead of clipping sideways or leaving orphan dividers.
    expect(toolbar.className).toContain('flex-wrap');
    expect(toolbar.className).not.toContain('overflow-x-auto');
    expectAbsent(toolbar.querySelector('[role="separator"]'));

    expect(boldBtn.getAttribute('aria-pressed')).toBe('false');
    expect(boldBtn.tabIndex).toBe(0);
    expect(italicBtn.tabIndex).toBe(-1);
    expectAbsent(screen.queryByRole('button', { name: 'Image' }));

    // ArrowRight moves the single tab stop to the next button across groups.
    act(() => {
      boldBtn.focus();
      fireEvent.keyDown(boldBtn, { key: 'ArrowRight' });
    });
    expect(document.activeElement === italicBtn).toBe(true);
    expect(italicBtn.tabIndex).toBe(0);
    expect(boldBtn.tabIndex).toBe(-1);

    // End jumps to the last button across all groups.
    const tableBtn = screen.getByRole('button', { name: 'Table' });
    act(() => {
      fireEvent.keyDown(italicBtn, { key: 'End' });
    });
    expect(document.activeElement === tableBtn).toBe(true);

    const images: MarkdownImages = {
      upload: async () => ({ src: '/v1/blobs/11111111-1111-4111-8111-111111111111', width: 100, height: 100 }),
      resolve: async () => ({ url: 'blob:ok' }),
    };
    rerender(<MarkdownEditor value="" onChange={onChange} images={images} />);
    expect(screen.getByRole('button', { name: 'Image' })).toBeTruthy();
  });

  test('pasting images shows upload placeholder, never leaks pending uploads to onChange, supports retry/cancel and reports busy state', async () => {
    const onChange = mock((_val: string) => {});
    const onBusyChange = mock((_busy: boolean) => {});
    const deferred = createDeferred<{ src: string; width: number; height: number }>();
    let progressCb: ((fraction: number) => void) | null = null;
    let attempt = 0;

    const blobSrc = '/v1/blobs/11111111-1111-4111-8111-111111111111';
    const images: MarkdownImages = {
      upload: async (_file, opts) => {
        attempt += 1;
        progressCb = opts.onProgress;
        if (attempt === 1) return deferred.promise;
        return { src: blobSrc, width: 320, height: 240 };
      },
      resolve: async () => ({ url: 'blob:img-1' }),
    };

    render(
      <MarkdownEditor
        value="Intro"
        onChange={onChange}
        images={images}
        onBusyChange={onBusyChange}
        ariaLabel="Task body"
      />,
    );

    const textbox = screen.getByRole('textbox', { name: 'Task body' });
    const file = new File(['png-bytes'], 'diagram.png', { type: 'image/png' });
    dispatchPaste(textbox, { files: [file] });

    // Busy becomes true, placeholder appears with progress & Cancel, and onChange has NOT been called with pending upload.
    expect(onBusyChange).toHaveBeenCalledWith(true);
    expect(screen.getByText('diagram.png')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();

    act(() => {
      progressCb?.(0.5);
    });
    expect(screen.getByText('50%')).toBeTruthy();

    // Fail first attempt -> shows reason, Retry, Remove, and clears busy.
    await act(async () => {
      deferred.reject(new Error('Storage unavailable'));
      await Promise.resolve();
    });

    await screen.findByText('Storage unavailable');
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(onChange).not.toHaveBeenCalled();

    // Retry succeeds -> inserts image node, emits Markdown with blob src, clears busy.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(onChange).toHaveBeenCalled();
    });
    const lastEmitted = onChange.mock.calls[onChange.mock.calls.length - 1][0];
    expect(lastEmitted).toContain(blobSrc);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expectAbsent(screen.queryByRole('button', { name: 'Retry' }));
  });

  test('rejects unsupported file types, enforces refusal callback and max 10 files at once', () => {
    const uploaded: File[] = [];
    const images: MarkdownImages = {
      upload: async (file) => {
        uploaded.push(file);
        return new Promise(() => {});
      },
      resolve: async () => ({ url: 'blob:ok' }),
      refusal: (file) => (file.name === 'huge.png' ? 'File exceeds 10 MB.' : null),
    };

    render(<MarkdownEditor value="" onChange={() => {}} images={images} ariaLabel="Uploads" />);
    const textbox = screen.getByRole('textbox', { name: 'Uploads' });

    const pdf = new File(['pdf'], 'doc.pdf', { type: 'application/pdf' });
    dispatchPaste(textbox, { files: [pdf] });
    expect(screen.getByRole('alert').textContent).toContain('not a JPEG, PNG, WebP, or GIF');
    expect(uploaded).toHaveLength(0);

    const huge = new File(['big'], 'huge.png', { type: 'image/png' });
    dispatchPaste(textbox, { files: [huge] });
    expect(screen.getByRole('alert').textContent).toContain('File exceeds 10 MB.');
    expect(uploaded).toHaveLength(0);

    const twelve = Array.from({ length: 12 }, (_, i) => new File(['x'], `pic-${i}.png`, { type: 'image/png' }));
    dispatchPaste(textbox, { files: twelve });
    expect(uploaded).toHaveLength(10);
    expect(screen.getByRole('alert').textContent).toContain('At most 10 images');
  });

  test('pasting Markdown, Mermaid, code-block text, and HTML behaves as specified', () => {
    const emitted: string[] = [];
    const { container } = render(
      <MarkdownEditor value="" onChange={(v) => emitted.push(v)} ariaLabel="Paste test" />,
    );
    const textbox = screen.getByRole('textbox', { name: 'Paste test' });

    // 1. Pasting Markdown plain text parses formatting.
    dispatchPaste(textbox, { text: '**Bold item** with `code`' });
    expect(emitted[emitted.length - 1]).toContain('**Bold item**');
    expect(emitted[emitted.length - 1]).toContain('`code`');
    expect(container.querySelector('strong')?.textContent).toBe('Bold item');

    // 2. Pasting Mermaid plain text becomes a mermaid code block.
    dispatchPaste(textbox, { text: 'flowchart TD\n  A --> B' });
    expect(emitted[emitted.length - 1]).toContain('```mermaid\nflowchart TD\n  A --> B\n```');

    // 3. Pasting inside a code block stays plain text (not parsed as Markdown or Mermaid).
    const codeEmitted: string[] = [];
    const { container: c2 } = render(
      <MarkdownEditor value="" onChange={(v) => codeEmitted.push(v)} ariaLabel="Code paste" />,
    );
    const codeBox = screen.getByRole('textbox', { name: 'Code paste' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Code block' }).at(-1)!);
    dispatchPaste(codeBox, { text: 'flowchart TD\n# not a heading\n**not bold**' });
    expectAbsent(c2.querySelector('h1'));
    expectAbsent(c2.querySelector('strong'));
    expect(codeEmitted[codeEmitted.length - 1]).toContain('```\nflowchart TD\n# not a heading\n**not bold**\n```');

    // 4. Pasting HTML drops remote images keeping alt text and strips unsafe links/scripts.
    const htmlEmitted: string[] = [];
    const { container: c3 } = render(
      <MarkdownEditor value="" onChange={(v) => htmlEmitted.push(v)} ariaLabel="HTML paste" />,
    );
    const htmlBox = screen.getByRole('textbox', { name: 'HTML paste' });
    dispatchPaste(htmlBox, {
      html: '<p>Hello <b>world</b> <img src="https://evil.example/a.png" alt="Architecture chart"><script>alert(1)</script><a href="javascript:alert(1)">bad</a></p>',
      text: 'fallback',
    });
    expectAbsent(c3.querySelector('img'));
    expectAbsent(c3.querySelector('script'));
    expectAbsent(c3.querySelector('a'));
    const htmlMd = htmlEmitted[htmlEmitted.length - 1];
    expect(htmlMd).toContain('**world**');
    expect(htmlMd).toContain('Architecture chart');
    expect(htmlMd).toContain('bad');
    expect(htmlMd).not.toContain('evil.example');

    // 5. Line breaks inside pasted HTML text become spaces, never collapsed to nothing.
    const wrapEmitted: string[] = [];
    render(<MarkdownEditor value="" onChange={(v) => wrapEmitted.push(v)} ariaLabel="HTML wrap" />);
    dispatchPaste(screen.getByRole('textbox', { name: 'HTML wrap' }), {
      html: '<p>hello\nworld <strong>foo\nbar</strong></p>',
      text: 'hello\nworld foo\nbar',
    });
    expect(wrapEmitted[wrapEmitted.length - 1]).toBe('hello world **foo bar**');
  });

  test('maxLength counts Markdown characters, shows overage and still calls onChange', () => {
    const emitted: string[] = [];
    render(
      <MarkdownEditor
        value=""
        onChange={(v) => emitted.push(v)}
        maxLength={10}
        ariaLabel="Limited"
      />,
    );
    const textbox = screen.getByRole('textbox', { name: 'Limited' });

    // "**12345678**" is 12 chars of Markdown (2 over 10), even though plain text is only 8 chars.
    dispatchPaste(textbox, { text: '**12345678**' });
    expect(emitted[emitted.length - 1]).toBe('**12345678**');
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('2 characters over the 10 character limit');
  });

  test('external value updates only replace content when different and preserve caret when equal', () => {
    const emitted: string[] = [];
    const { rerender } = render(
      <MarkdownEditor value="Initial text" onChange={(v) => emitted.push(v)} ariaLabel="Controlled" />,
    );
    const textbox = screen.getByRole('textbox', { name: 'Controlled' });

    // Focus and place a real caret at offset 4 inside "Initial text".
    const textNode = textbox.querySelector('p')?.firstChild;
    expect(textNode?.nodeType).toBe(3);
    textbox.focus();
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.setStart(textNode!, 4);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    expect(sel.anchorOffset).toBe(4);

    // Parent re-renders with the exact same value -> must preserve both focus and exact caret offset.
    rerender(<MarkdownEditor value="Initial text" onChange={(v) => emitted.push(v)} ariaLabel="Controlled" />);
    expect(document.activeElement === textbox).toBe(true);
    expect(window.getSelection()?.anchorOffset).toBe(4);
    expect(emitted).toHaveLength(0);

    // Edit via paste, then echo back the exact value we emitted -> must NOT reset or emit again.
    dispatchPaste(textbox, { text: ' **more**' });
    const latest = emitted[emitted.length - 1];
    const countAfterEdit = emitted.length;
    const anchorBeforeEcho = window.getSelection()?.anchorNode;
    const offsetBeforeEcho = window.getSelection()?.anchorOffset;

    rerender(<MarkdownEditor value={latest} onChange={(v) => emitted.push(v)} ariaLabel="Controlled" />);
    expect(emitted.length).toBe(countAfterEdit);
    expect(window.getSelection()?.anchorNode === anchorBeforeEcho).toBe(true);
    expect(window.getSelection()?.anchorOffset).toBe(offsetBeforeEcho);
    expect(textbox.textContent).toContain('more');

    // Parent passes a brand-new external value -> replaces content without calling onChange.
    rerender(<MarkdownEditor value="Replaced externally" onChange={(v) => emitted.push(v)} ariaLabel="Controlled" />);
    expect(textbox.textContent).toContain('Replaced externally');
    expect(emitted.length).toBe(countAfterEdit);
  });

  test('disabled renders read-only editor without calling onChange', () => {
    const onChange = mock(() => {});
    render(<MarkdownEditor value="Read only text" onChange={onChange} disabled ariaLabel="Readonly" />);
    const textbox = screen.getByRole('textbox', { name: 'Readonly' });
    expect(textbox.getAttribute('contenteditable')).toBe('false');
    expect(screen.getByRole('button', { name: 'Bold' }).getAttribute('aria-disabled')).toBe('true');
    expect(onChange).not.toHaveBeenCalled();
  });

  test('cancelling an active upload aborts signal, removes placeholder and clears busy state', () => {
    const onBusyChange = mock((_busy: boolean) => {});
    let capturedSignal: AbortSignal | null = null;
    const images: MarkdownImages = {
      upload: async (_file, opts) => {
        capturedSignal = opts.signal;
        return new Promise(() => {});
      },
      resolve: async () => ({ url: 'blob:ok' }),
    };

    render(<MarkdownEditor value="" onChange={() => {}} images={images} onBusyChange={onBusyChange} ariaLabel="Cancel" />);
    const textbox = screen.getByRole('textbox', { name: 'Cancel' });
    dispatchPaste(textbox, { files: [new File(['img'], 'shot.jpg', { type: 'image/jpeg' })] });

    expect(onBusyChange).toHaveBeenCalledWith(true);
    expect(capturedSignal?.aborted).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(capturedSignal?.aborted).toBe(true);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expectAbsent(screen.queryByText('shot.jpg'));
  });

  test('link popover refuses javascript: addresses, applies https: links, removes links, and pasted URLs become links', async () => {
    const emitted: string[] = [];
    render(<MarkdownEditor value="" onChange={(v) => emitted.push(v)} ariaLabel="Links" />);
    const textbox = screen.getByRole('textbox', { name: 'Links' });

    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    const input = await screen.findByRole('textbox', { name: 'Link address' });

    fireEvent.change(input, { target: { value: 'javascript:alert(1)' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(screen.getByRole('alert').textContent).toContain('http, https, mailto');
    expect(emitted).toHaveLength(0);

    fireEvent.change(input, { target: { value: 'https://example.com/task' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => {
      expect(emitted[emitted.length - 1]).toContain('(https://example.com/task)');
    });

    // Re-open on the active link and remove it.
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    const removeBtn = await screen.findByRole('button', { name: 'Remove' });
    fireEvent.click(removeBtn);
    await waitFor(() => {
      expect(emitted[emitted.length - 1]).not.toContain('](');
    });

    // Pasting a URL onto selected text turns the selection into a link.
    dispatchPaste(textbox, { text: 'https://linear.app/issue' });
    expect(emitted[emitted.length - 1]).toContain('(https://linear.app/issue)');

    // Pasting a URL into an empty editor inserts the address as a link.
    const pastedEmitted: string[] = [];
    render(<MarkdownEditor value="" onChange={(v) => pastedEmitted.push(v)} ariaLabel="URL paste" />);
    const urlBox = screen.getByRole('textbox', { name: 'URL paste' });
    dispatchPaste(urlBox, { text: 'https://linear.app/issue' });
    expect(pastedEmitted[pastedEmitted.length - 1]).toBe('[https://linear.app/issue](https://linear.app/issue)');

    // Pasting ftp:, tel:, or javascript: onto SELECTED text never creates a link.
    const unsafeEmitted: string[] = [];
    const { container: unsafeContainer } = render(
      <MarkdownEditor value="select me" onChange={(v) => unsafeEmitted.push(v)} ariaLabel="Unsafe links" />,
    );
    const unsafeBox = screen.getByRole('textbox', { name: 'Unsafe links' });
    const selectWord = () => {
      const textNode = unsafeBox.querySelector('p')?.firstChild;
      if (!textNode) return;
      const range = document.createRange();
      range.selectNodeContents(textNode);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    };
    unsafeBox.focus();
    selectWord();
    dispatchPaste(unsafeBox, { text: 'ftp://files.example.com/archive.zip' });
    selectWord();
    dispatchPaste(unsafeBox, { text: 'tel:+1234567890' });
    selectWord();
    dispatchPaste(unsafeBox, { text: 'javascript:alert(1)' });
    expectAbsent(unsafeContainer.querySelector('a'));
    const unsafeMd = unsafeEmitted[unsafeEmitted.length - 1] ?? '';
    expect(unsafeMd).not.toContain('](ftp:');
    expect(unsafeMd).not.toContain('](tel:');
    expect(unsafeMd).not.toContain('](javascript:');
  });

  test('applying a link inside a form adds the link and does not submit that form', async () => {
    const onSubmit = mock((event: React.FormEvent) => event.preventDefault());
    const emitted: string[] = [];
    render(
      <form onSubmit={onSubmit}>
        <MarkdownEditor value="" onChange={(v) => emitted.push(v)} ariaLabel="Links" />
      </form>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    const input = await screen.findByRole('textbox', { name: 'Link address' });
    fireEvent.change(input, { target: { value: 'https://example.com' } });
    fireEvent.submit(input.closest('form')!);
    expect(emitted.at(-1)).toContain('https://example.com');
    expect(onSubmit).toHaveBeenCalledTimes(0);
  });

  test('schema itself rejects <div data-md-img> remote URLs and disallowed <a> links directly', async () => {
    const { Editor } = await import('@tiptap/core');
    const { createMarkdownExtensions, getMarkdownSchema } = await import('../schema');
    const { parseHtmlToDoc } = await import('../parse');

    // Direct schema HTML parsing (bypassing pastePlugin / sanitizePastedHtml).
    const schema = getMarkdownSchema();
    const parsedImg = parseHtmlToDoc(
      '<div data-md-img="" data-src="https://evil.example/track.png" data-alt="Remote"></div>',
      schema,
    );
    let imageCount = 0;
    parsedImg.descendants((node) => {
      if (node.type.name === 'image') imageCount += 1;
    });
    expect(imageCount).toBe(0);

    const parsedLink = parseHtmlToDoc(
      '<p><a href="ftp://files.example.com/a">ftp</a> <a href="javascript:alert(1)">js</a></p>',
      schema,
    );
    let linkCount = 0;
    parsedLink.descendants((node) => {
      if (node.marks.some((m) => m.type.name === 'link')) linkCount += 1;
    });
    expect(linkCount).toBe(0);

    // SchemaPolicyGuard also strips disallowed nodes/marks injected via raw ProseMirror transactions.
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = new Editor({
      element: host,
      extensions: createMarkdownExtensions(),
      content: '<p>seed</p>',
    });
    try {
      editor.view.dispatch(
        editor.state.tr.insert(
          0,
          editor.schema.nodes.image.create({ src: 'https://evil.example/bypass.png', alt: 'Fallback' }),
        ),
      );
      let remainingImages = 0;
      editor.state.doc.descendants((node) => {
        if (node.type.name === 'image') remainingImages += 1;
      });
      expect(remainingImages).toBe(0);
      expect(editor.getText()).toContain('Fallback');
    } finally {
      editor.destroy();
      host.remove();
    }

    // And pasting <div data-md-img> through the editor also drops the remote URL and keeps alt text.
    const emitted: string[] = [];
    const { container } = render(
      <MarkdownEditor value="" onChange={(v) => emitted.push(v)} ariaLabel="Img guard" />,
    );
    const box = screen.getByRole('textbox', { name: 'Img guard' });
    dispatchPaste(box, {
      html: '<div data-md-img="" data-src="https://evil.example/track.png" data-alt="Remote label"></div>',
      text: '',
    });
    expectAbsent(container.querySelector('[data-editor-image]'));
    expectAbsent(container.querySelector('img'));
    expect(emitted[emitted.length - 1] ?? '').not.toContain('evil.example');
    expect(emitted[emitted.length - 1] ?? '').toContain('Remote label');
  });

  test('mermaid block in editor renders live preview as <img> beneath source', async () => {
    const { container } = render(
      <MarkdownEditor value={'```mermaid\ngraph TD\n  A --> B\n```'} onChange={() => {}} ariaLabel="Mermaid editor" />,
    );

    expect(container.querySelector('pre code')?.textContent).toContain('graph TD');
    const previewImg = await screen.findByRole('img', { name: 'Mermaid diagram preview' });
    expect(previewImg.getAttribute('src')).toMatch(/^(?:blob:|data:image\/svg\+xml)/);
    expectAbsent(container.querySelector('[data-mermaid-editor-preview] svg'));
  });

  test('external value change cancels old uploads, blocks late insertion, and ignores stale echoed emissions', async () => {
    const emitted: string[] = [];
    const onBusyChange = mock((_busy: boolean) => {});
    const uploadDeferred = createDeferred<{ src: string; width: number; height: number }>();
    let signalAborted = false;
    const blobSrc = '/v1/blobs/44444444-4444-4444-8444-444444444444';
    const images: MarkdownImages = {
      upload: async (_file, opts) => {
        opts.signal.addEventListener('abort', () => {
          signalAborted = true;
        });
        return uploadDeferred.promise;
      },
      resolve: async () => ({ url: 'blob:late' }),
    };

    const { rerender } = render(
      <MarkdownEditor
        value="Old task"
        onChange={(v) => emitted.push(v)}
        images={images}
        onBusyChange={onBusyChange}
        ariaLabel="Sync editor"
      />,
    );
    const textbox = screen.getByRole('textbox', { name: 'Sync editor' });

    // Start an upload on the old text.
    dispatchPaste(textbox, { files: [new File(['x'], 'old.png', { type: 'image/png' })] });
    expect(onBusyChange).toHaveBeenCalledWith(true);

    // Switch to a completely different external value -> cancels old upload.
    rerender(
      <MarkdownEditor
        value="New task"
        onChange={(v) => emitted.push(v)}
        images={images}
        onBusyChange={onBusyChange}
        ariaLabel="Sync editor"
      />,
    );
    expect(signalAborted).toBe(true);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(textbox.textContent).toBe('New task');

    // Even if the old upload ignores AbortSignal and resolves late, it must NEVER insert into New task.
    await act(async () => {
      uploadDeferred.resolve({ src: blobSrc, width: 100, height: 100 });
      await Promise.resolve();
    });
    expect(textbox.textContent).toBe('New task');
    expect(emitted.some((v) => v.includes(blobSrc))).toBe(false);

    // Emit two edits ("First" then "Second"), then parent echoes the older "First" -> newer text survives.
    dispatchPaste(textbox, { text: ' one' });
    const firstEmission = emitted[emitted.length - 1];
    dispatchPaste(textbox, { text: ' two' });
    const secondEmission = emitted[emitted.length - 1];
    expect(secondEmission).toContain('two');

    rerender(
      <MarkdownEditor
        value={firstEmission}
        onChange={(v) => emitted.push(v)}
        images={images}
        onBusyChange={onBusyChange}
        ariaLabel="Sync editor"
      />,
    );
    expect(textbox.textContent).toContain('two');
  });

  test('turning disabled on closes open link popover and disables task checkboxes', async () => {
    const onChange = mock(() => {});
    const { container, rerender } = render(
      <MarkdownEditor value={'- [ ] First task'} onChange={onChange} ariaLabel="Disable test" />,
    );

    // Open link popover while enabled.
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    await screen.findByRole('textbox', { name: 'Link address' });

    // Switch to disabled -> popover closes and task checkbox becomes disabled.
    rerender(<MarkdownEditor value={'- [ ] First task'} onChange={onChange} disabled ariaLabel="Disable test" />);
    await waitFor(() => {
      expectAbsent(screen.queryByRole('textbox', { name: 'Link address' }));
    });

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).toBeTruthy();
    expect(checkbox.disabled).toBe(true);
    fireEvent.click(checkbox);
    expect(onChange).not.toHaveBeenCalled();
  });

  test('Tab advances across table cells with defaultPrevented, leaves from the last cell without adding rows, and Add row adds a row', async () => {
    const { Editor } = await import('@tiptap/core');
    const { createMarkdownExtensions } = await import('../schema');

    // Verify Tab shortcut directly on the TipTap table schema with real selection tracking & defaultPrevented.
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = new Editor({
      element: host,
      extensions: createMarkdownExtensions(),
      content: '<p></p>',
    });
    try {
      editor.commands.insertTable({ rows: 2, cols: 2, withHeaderRow: true });
      const cellPositions: number[] = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'tableHeader' || node.type.name === 'tableCell') {
          cellPositions.push(pos + 2);
        }
      });
      expect(cellPositions).toHaveLength(4);

      editor.commands.setTextSelection(cellPositions[0]);
      // First 3 Tabs move from cell 0 -> 1 -> 2 -> 3 with defaultPrevented === true.
      for (let step = 1; step < 4; step += 1) {
        const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
        editor.view.dom.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(true);
        expect(editor.state.selection.from).toBe(cellPositions[step]);
      }

      // Tab in the VERY LAST cell must NOT prevent default (leaves table/editor) and must NOT add a row.
      const lastTab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      editor.view.dom.dispatchEvent(lastTab);
      expect(lastTab.defaultPrevented).toBe(false);
      expect(host.querySelectorAll('tr')).toHaveLength(2);
    } finally {
      editor.destroy();
      host.remove();
    }

    // And in MarkdownEditor UI, the visible Add row button adds a row.
    const { container } = render(<MarkdownEditor value="" onChange={() => {}} ariaLabel="Table editor" />);
    fireEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(container.querySelectorAll('tr')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }));
    expect(container.querySelectorAll('tr')).toHaveLength(4);
  });

  test('public index exports a lazy MarkdownEditor that loads cleanly', async () => {
    const { MarkdownEditor: LazyEditor } = await import('../index');
    render(<LazyEditor value="Lazy loaded" onChange={() => {}} ariaLabel="Lazy box" minRows={5} />);
    const textbox = await screen.findByRole('textbox', { name: 'Lazy box' });
    expect(textbox.textContent).toContain('Lazy loaded');
  });

  test('schema commands refuse disallowed link schemes and non-blob image sources', async () => {
    const { Editor } = await import('@tiptap/core');
    const { createMarkdownExtensions } = await import('../schema');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = new Editor({
      element: host,
      extensions: createMarkdownExtensions(),
      content: '<p>hello</p>',
    });
    try {
      editor.commands.selectAll();
      expect(editor.commands.setLink({ href: 'ftp://files.example.com/a' })).toBe(false);
      expect(editor.commands.setLink({ href: 'javascript:alert(1)' })).toBe(false);
      expect(editor.commands.setLink({ href: 'tel:+12345' })).toBe(false);
      expect(editor.isActive('link')).toBe(false);

      expect(editor.commands.setLink({ href: 'https://example.com' })).toBe(true);
      expect(editor.isActive('link')).toBe(true);

      expect(editor.commands.setImage({ src: 'https://evil.example/pixel.png' })).toBe(false);
      expect(editor.commands.setImage({ src: '/v1/blobs/11111111-1111-4111-8111-111111111111' })).toBe(true);
    } finally {
      editor.destroy();
      host.remove();
    }
  });

  test('in-app links, host:port addresses, and refused-link source retention work as specified', async () => {
    const { normalizeLinkInput, isAllowedLinkUrl } = await import('../urlPolicy');
    expect(normalizeLinkInput('example.com:8080/a')).toBe('https://example.com:8080/a');
    expect(normalizeLinkInput('/tasks?item=99')).toBe('/tasks?item=99');
    expect(normalizeLinkInput('#part')).toBe('#part');
    expect(normalizeLinkInput('//evil.example/x')).toBeNull();
    expect(normalizeLinkInput('/\\evil.example/x')).toBeNull();
    expect(normalizeLinkInput('/bad path')).toBeNull();
    expect(normalizeLinkInput('/bad\x01ctrl')).toBeNull();
    expect(isAllowedLinkUrl('/tasks?item=99')).toBe(true);
    expect(isAllowedLinkUrl('#part')).toBe(true);
    expect(isAllowedLinkUrl('//evil.example/x')).toBe(false);
    expect(isAllowedLinkUrl('/\\evil.example/x')).toBe(false);

    const emitted: string[] = [];
    const { container } = render(
      <MarkdownEditor
        value="See [Task](/tasks?item=99), [Top](#part), and [Files](ftp://files.example/a) here"
        onChange={(v) => emitted.push(v)}
        ariaLabel="In-app links"
      />,
    );
    const box = screen.getByRole('textbox', { name: 'In-app links' });
    const anchors = Array.from(container.querySelectorAll('a'));
    expect(anchors.map((a) => a.getAttribute('href'))).toEqual(['/tasks?item=99', '#part']);

    // Edit the same paragraph -> in-app links and refused link source both survive verbatim.
    dispatchPaste(box, { text: '!' });
    const latest = emitted[emitted.length - 1];
    expect(latest).toContain('[Task](/tasks?item=99)');
    expect(latest).toContain('[Top](#part)');
    expect(latest).toContain('[Files](ftp://files.example/a)');
  });

  test('undo history resets after an external value change so Ctrl+Z never restores an earlier item', () => {
    const emitted: string[] = [];
    const { rerender } = render(
      <MarkdownEditor value="Item one" onChange={(v) => emitted.push(v)} ariaLabel="Undo test" />,
    );
    const textbox = screen.getByRole('textbox', { name: 'Undo test' });

    // Edit item one so undo history is populated.
    dispatchPaste(textbox, { text: ' edited' });
    expect(emitted[emitted.length - 1]).toContain('edited');
    const countBeforeSwitch = emitted.length;

    // Switch to a different external value (e.g. another task).
    rerender(<MarkdownEditor value="Item two" onChange={(v) => emitted.push(v)} ariaLabel="Undo test" />);
    expect(textbox.textContent).toBe('Item two');

    // Ctrl+Z and Cmd+Z must NOT bring back "Item one" or emit onChange.
    fireEvent.keyDown(textbox, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(textbox, { key: 'z', metaKey: true });
    expect(textbox.textContent).toBe('Item two');
    expect(emitted.length).toBe(countBeforeSwitch);
  });

  test('file drops below text and file picker upload without trailing &nbsp;; onChange precedes onBusyChange(false); disabled blocks drop and retry; unmount clears busy', async () => {
    const events: string[] = [];
    const blobSrc = '/v1/blobs/55555555-5555-4555-8555-555555555555';
    let uploadCalls = 0;
    let shouldFail = false;
    let pendingSignal: AbortSignal | null = null;
    let hangForever = false;

    const images: MarkdownImages = {
      upload: async (_file, opts) => {
        uploadCalls += 1;
        pendingSignal = opts.signal;
        if (hangForever) return new Promise(() => {});
        if (shouldFail) throw new Error('Network down');
        return { src: blobSrc, width: 200, height: 100 };
      },
      resolve: async () => ({ url: 'blob:dropped' }),
    };

    const emitted: string[] = [];
    const { container, rerender, unmount } = render(
      <MarkdownEditor
        value="Top line"
        onChange={(v) => {
          emitted.push(v);
          events.push('onChange');
        }}
        onBusyChange={(busy) => events.push(`busy:${busy}`)}
        images={images}
        ariaLabel="Drop editor"
      />,
    );

    const dropWithFiles = (target: Element, files: File[]) => {
      const event = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(event, 'dataTransfer', {
        value: { files, types: ['Files'], items: files.map((f) => ({ kind: 'file', getAsFile: () => f })) },
      });
      fireEvent(target, event);
      return event;
    };

    // 1. Drop onto the outer container (empty area below text) -> prevented, uploaded at end, NO &nbsp;,
    //    and onChange fires BEFORE onBusyChange(false).
    const outerWrapper = container.firstElementChild!;
    const dropEvent = dropWithFiles(outerWrapper, [new File(['img'], 'pic.png', { type: 'image/png' })]);
    expect(dropEvent.defaultPrevented).toBe(true);

    await waitFor(() => {
      expect(events).toContain('busy:false');
    });
    expect(emitted[emitted.length - 1]).toBe(`Top line\n\n![pic.png](${blobSrc})`);
    expect(emitted[emitted.length - 1]).not.toContain('&nbsp;');
    expect(events.indexOf('onChange')).toBeLessThan(events.lastIndexOf('busy:false'));

    // 2. File picker input triggers upload.
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const callsBeforePicker = uploadCalls;
    fireEvent.change(fileInput, {
      target: { files: [new File(['img2'], 'picked.png', { type: 'image/png' })] },
    });
    await waitFor(() => {
      expect(uploadCalls).toBe(callsBeforePicker + 1);
    });

    // 3. Failed upload + turning disabled on -> Retry is disabled and does nothing; drop while disabled
    //    still calls preventDefault() without uploading.
    shouldFail = true;
    dropWithFiles(outerWrapper, [new File(['img3'], 'fail.png', { type: 'image/png' })]);
    await screen.findByText('Network down');

    rerender(
      <MarkdownEditor
        value={emitted[emitted.length - 1]}
        onChange={(v) => emitted.push(v)}
        onBusyChange={(busy) => events.push(`busy:${busy}`)}
        images={images}
        disabled
        ariaLabel="Drop editor"
      />,
    );
    const retryBtn = screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(true);
    const callsBeforeDisabledActions = uploadCalls;
    fireEvent.click(retryBtn);
    const disabledDrop = dropWithFiles(outerWrapper, [new File(['img4'], 'nope.png', { type: 'image/png' })]);
    expect(disabledDrop.defaultPrevented).toBe(true);
    expect(uploadCalls).toBe(callsBeforeDisabledActions);

    // 4. Unmounting while an upload is running aborts the upload and reports onBusyChange(false).
    shouldFail = false;
    hangForever = true;
    rerender(
      <MarkdownEditor
        value={emitted[emitted.length - 1]}
        onChange={(v) => emitted.push(v)}
        onBusyChange={(busy) => events.push(`busy:${busy}`)}
        images={images}
        disabled={false}
        ariaLabel="Drop editor"
      />,
    );
    dropWithFiles(outerWrapper, [new File(['img5'], 'hanging.png', { type: 'image/png' })]);
    expect(events[events.length - 1]).toBe('busy:true');
    unmount();
    expect(pendingSignal?.aborted).toBe(true);
    expect(events[events.length - 1]).toBe('busy:false');
  });
});
