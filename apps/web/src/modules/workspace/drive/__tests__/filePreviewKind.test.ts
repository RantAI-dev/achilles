// The preview-kind table: declared content type (lowercased) decides media, PDF, Office and the
// never-previewed types; the filename extension only picks text kinds, at most 2 MiB.
import { describe, expect, it } from 'bun:test';
import { PDF_PREVIEW_MAX_BYTES, TEXT_PREVIEW_MAX_BYTES, filePreviewKind, isTextFileKind } from '../filePreviewKind';

const at = (contentType: string | null, filename: string | null, sizeBytes: number | null = 100) =>
  filePreviewKind({ contentType, filename, sizeBytes });

describe('filePreviewKind media types', () => {
  it('previews the inline-safe raster images', () => {
    for (const type of ['image/jpeg', 'image/png', 'image/webp', 'image/gif']) {
      expect(at(type, 'photo.bin')).toBe('image');
    }
    expect(at('IMAGE/PNG; charset=binary', 'photo.png')).toBe('image');
  });

  it('previews MP4/WebM video and MP3/OGG/WAV audio', () => {
    expect(at('video/mp4', 'clip.mp4')).toBe('video');
    expect(at('video/webm', 'clip.webm')).toBe('video');
    for (const type of ['audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/mp4']) {
      expect(at(type, 'sound.bin')).toBe('audio');
    }
    // audio/x-wav is not in the server's inline-safe list, so it is download-only.
    expect(at('audio/x-wav', 'sound.wav')).toBe('download');
  });

  it('never previews SVG, HTML, XML, archives or unknown types', () => {
    expect(at('image/svg+xml', 'icon.svg')).toBe('download');
    expect(at('text/html', 'page.html')).toBe('download');
    expect(at('text/html', 'page.txt')).toBe('download');
    expect(at('application/xml', 'data.xml')).toBe('download');
    expect(at('text/xml', 'data.txt')).toBe('download');
    expect(at('application/octet-stream', 'slides.pdf')).toBe('download');
    expect(at('application/zip', 'bundle.zip')).toBe('download');
    expect(at('application/octet-stream', 'bundle.zip')).toBe('download');
    expect(at('application/octet-stream', 'mystery.bin')).toBe('download');
    expect(at(null, 'no-type.bin')).toBe('download');
  });

  it('a declared media type wins over a misleading extension', () => {
    expect(at('image/png', 'photo.txt')).toBe('image');
    expect(at('application/pdf', 'notes.md')).toBe('pdf');
  });
});

describe('filePreviewKind text types', () => {
  it('previews plain text, CSV, Markdown and JSON by declared type', () => {
    for (const type of ['text/plain', 'text/csv', 'text/markdown', 'application/json', 'text/json']) {
      expect(at(type, 'file.bin')).toBe('text');
    }
    expect(at('TEXT/PLAIN; charset=utf-8', 'notes')).toBe('text');
  });

  it('the extension picks text kinds only when the declared type is generic', () => {
    for (const name of ['a.txt', 'a.csv', 'a.md', 'a.markdown', 'a.json', 'A.TXT']) {
      expect(at('application/octet-stream', name)).toBe('text');
      expect(at(null, name)).toBe('text');
    }
    expect(at('application/zip', 'a.txt')).toBe('download');
    expect(at('application/octet-stream', 'a.html')).toBe('download');
    expect(at('application/octet-stream', 'a.svg')).toBe('download');
  });

  it('text over 2 MiB is download-only, at the cap it previews', () => {
    expect(at('text/plain', 'big.txt', TEXT_PREVIEW_MAX_BYTES)).toBe('text');
    expect(at('text/plain', 'big.txt', TEXT_PREVIEW_MAX_BYTES + 1)).toBe('download');
    expect(isTextFileKind('text/plain', 'big.txt')).toBe(true);
    expect(at('application/octet-stream', 'big.md', TEXT_PREVIEW_MAX_BYTES + 1)).toBe('download');
    expect(at('text/plain', 'big.txt', null)).toBe('text');
  });
});

describe('filePreviewKind PDF type', () => {
  it('previews a declared application/pdf, lowercased, whatever the filename', () => {
    expect(at('application/pdf', 'slides.pdf')).toBe('pdf');
    expect(at('APPLICATION/PDF; charset=binary', 'slides.bin')).toBe('pdf');
    expect(at('Application/Pdf', 'noext')).toBe('pdf');
    expect(at('application/pdf', 'slides.pdf', null)).toBe('pdf');
  });

  it('the kind is pdf whatever the size; PdfPreview enforces the 25 MiB cap', () => {
    expect(PDF_PREVIEW_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(at('application/pdf', 'big.pdf', PDF_PREVIEW_MAX_BYTES)).toBe('pdf');
    expect(at('application/pdf', 'big.pdf', PDF_PREVIEW_MAX_BYTES + 1)).toBe('pdf');
  });
});

describe('filePreviewKind Office types', () => {
  it('cards the OOXML and legacy Office types, by declared type only', () => {
    expect(at('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'a.docx')).toBe('office');
    expect(at('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'a.xlsx')).toBe('office');
    expect(at('application/vnd.openxmlformats-officedocument.presentationml.presentation', 'a.pptx')).toBe('office');
    expect(at('application/msword', 'a.doc')).toBe('office');
    expect(at('application/vnd.ms-excel', 'a.xls')).toBe('office');
    expect(at('application/vnd.ms-powerpoint', 'a.ppt')).toBe('office');
    expect(at('application/octet-stream', 'a.docx')).toBe('download');
  });
});
