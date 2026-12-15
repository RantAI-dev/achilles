// Contract for the lazily loaded doc codec (crates/achilles-doc-codec built to WebAssembly).
export interface PmNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: PmNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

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
}

export function loadDocCodec(): Promise<DocCodec> {
  return Promise.reject(new DocCodecError("internal"));
}
