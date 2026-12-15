import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { DocCodecError, loadDocCodec } from "@/lib/docCodec";

const SRC = join(import.meta.dir, "..", "..");
const GENERATED = join(SRC, "generated", "doc-codec");
const MAX_IMPORT_BYTES = 512 * 1024;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

async function codeOf(run: () => unknown): Promise<string> {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(DocCodecError);
    return (err as DocCodecError).code;
  }
  throw new Error("expected a DocCodecError");
}

describe("doc codec through WebAssembly", () => {
  test("Markdown becomes a ProseMirror document and back", async () => {
    const codec = await loadDocCodec();
    const doc = codec.markdownToPm("# Quarterly plan\n\n- [x] Book the venue\n- [ ] Send invites\n");
    expect(doc.type).toBe("doc");
    expect(doc.content?.[0]?.type).toBe("heading");
    const md = codec.pmToMarkdown(doc);
    expect(md).toContain("# Quarterly plan");
    expect(md).toContain("Send invites");
  });

  test("loading twice returns the same instance", async () => {
    expect(await loadDocCodec()).toBe(await loadDocCodec());
  });

  test("Markdown over 512 KiB is refused before it is parsed", async () => {
    const codec = await loadDocCodec();
    const big = "a".repeat(MAX_IMPORT_BYTES + 1);
    expect(await codeOf(() => codec.markdownToPm(big))).toBe("payload_too_large");
  });

  test("a document over 512 KiB of JSON is refused before it is converted", async () => {
    const codec = await loadDocCodec();
    const text = "b".repeat(MAX_IMPORT_BYTES);
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
    expect(await codeOf(() => codec.pmToMarkdown(doc))).toBe("payload_too_large");
  });

  test("a document that breaks the schema is refused with invalid_request", async () => {
    const codec = await loadDocCodec();
    const doc = { type: "doc", content: [{ type: "notANode" }] };
    expect(await codeOf(() => codec.pmToMarkdown(doc))).toBe("invalid_request");
  });

  test("validateDoc lists violations without throwing", async () => {
    const codec = await loadDocCodec();
    expect(codec.validateDoc(codec.markdownToPm("Hello"))).toEqual([]);
    const violations = codec.validateDoc({ type: "doc", content: [{ type: "notANode" }] });
    expect(violations.length).toBeGreaterThan(0);
    expect(violations[0]?.kind.type).toBe("unknown_node");
  });
});

describe("committed WebAssembly output", () => {
  test("has the glue, its types and the binary", () => {
    const names = readdirSync(GENERATED);
    expect(names.some((n) => n.endsWith(".js"))).toBe(true);
    expect(names.some((n) => n.endsWith(".d.ts"))).toBe(true);
    expect(names.some((n) => n.endsWith(".wasm"))).toBe(true);
  });

  test("carries no lint-disable banner and no machine path", () => {
    for (const path of walk(GENERATED)) {
      const text = readFileSync(path).toString("latin1");
      if (!path.endsWith(".wasm")) {
        // Built from parts so this line does not count as a suppression in .agents/ratchet.tsv.
        expect(text).not.toMatch(new RegExp(["eslint", "-disable|tslint:disable"].join("")));
      }
      expect(text).not.toMatch(/\/home\/|\/Users\/|\.cargo\/registry|\.rustup\//);
    }
  });

  test("only the loader imports it, so it loads lazily", () => {
    const loader = join(SRC, "lib", "docCodec.ts");
    const importers = walk(SRC)
      .filter((p) => /\.(ts|tsx)$/.test(p) && !p.startsWith(GENERATED) && !p.includes("__tests__"))
      .filter((p) => /generated\/doc-codec/.test(readFileSync(p, "utf8")));
    expect(importers.map((p) => relative(SRC, p))).toEqual([relative(SRC, loader)]);
    expect(readFileSync(loader, "utf8")).not.toMatch(/^import[^(]*generated\/doc-codec/m);
  });
});
