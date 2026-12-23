// Contract for the lazily loaded doc codec (crates/achilles-doc-codec built to WebAssembly).
export interface PmNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: PmNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

/** A value of an element attribute or a text format in the codec's neutral Yjs tree. */
export type YAny = null | boolean | number | string | YAny[] | { [key: string]: YAny };

/** The codec's neutral tree of one Yjs XML node (`YNode` in achilles-doc-codec). */
export type YNode =
  | { kind: "element"; name: string; attrs: Record<string, YAny>; children: YNode[] }
  | { kind: "text"; runs: { text: string; format: Record<string, YAny> }[] }
  | { kind: "embed" };

export interface Violation {
  path: number[];
  kind: { type: string; attr?: string; parent?: string };
}

export type DocCodecErrorCode = "payload_too_large" | "invalid_request" | "internal";

export class DocCodecError extends Error {
  constructor(readonly code: DocCodecErrorCode) {
    super(code);
    this.name = "DocCodecError";
  }
}

export interface DocCodec {
  markdownToPm(md: string): PmNode;
  pmToMarkdown(doc: PmNode | object): string;
  validateDoc(doc: PmNode | object): Violation[];
  /** The root fragment's children as a checked and repaired ProseMirror document. */
  yToPm(nodes: YNode[]): PmNode;
}

const ERROR_CODES: ReadonlySet<string> = new Set(["payload_too_large", "invalid_request", "internal"]);

function toDocCodecError(err: unknown): DocCodecError {
  if (err instanceof DocCodecError) return err;
  const message = err instanceof Error ? err.message : "";
  // The wasm side throws only the API error code as the message; anything else is internal.
  return new DocCodecError(ERROR_CODES.has(message) ? (message as DocCodecErrorCode) : "internal");
}

type BunLike = { file(path: string | URL): { arrayBuffer(): Promise<ArrayBuffer> } };

let cached: Promise<DocCodec> | null = null;

async function load(): Promise<DocCodec> {
  try {
    const mod = await import("@/generated/doc-codec/doc_codec.js");
    const bun = (globalThis as { Bun?: BunLike }).Bun;
    if (bun) {
      // Bun's fetch cannot read the file:// URL the web glue defaults to, so hand it the bytes.
      const bytes = await bun
        .file(new URL("../generated/doc-codec/doc_codec_bg.wasm", import.meta.url))
        .arrayBuffer();
      mod.initSync({ module: new WebAssembly.Module(bytes) });
    } else {
      await mod.default();
    }
    return {
      markdownToPm(md: string): PmNode {
        try {
          return JSON.parse(mod.markdownToPm(md)) as PmNode;
        } catch (err) {
          throw toDocCodecError(err);
        }
      },
      pmToMarkdown(doc: PmNode | object): string {
        try {
          return mod.pmToMarkdown(JSON.stringify(doc));
        } catch (err) {
          throw toDocCodecError(err);
        }
      },
      validateDoc(doc: PmNode | object): Violation[] {
        try {
          return JSON.parse(mod.validateDoc(JSON.stringify(doc))) as Violation[];
        } catch (err) {
          throw toDocCodecError(err);
        }
      },
      yToPm(nodes: YNode[]): PmNode {
        try {
          return JSON.parse(mod.yToPm(JSON.stringify(nodes))) as PmNode;
        } catch (err) {
          throw toDocCodecError(err);
        }
      },
    };
  } catch (err) {
    cached = null;
    throw toDocCodecError(err);
  }
}

export function loadDocCodec(): Promise<DocCodec> {
  if (!cached) cached = load();
  return cached;
}
