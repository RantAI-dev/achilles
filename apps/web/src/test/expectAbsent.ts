// A failing `expect(node).toBeNull()` makes bun serialize the whole happy-dom/React
// node graph, which took ~30 s and ~3 GB for a node in a large tree (bun 1.3.12).
// Identity against null never formats the node, so the failure is fast and short.
export function expectAbsent(node: unknown): void {
  if (node !== null) {
    throw new Error(`expected node to be absent, but found ${describe(node)}`);
  }
}

function describe(node: unknown): string {
  if (typeof node === 'object' && node !== null && 'nodeType' in node) {
    const el = node as { tagName?: unknown; textContent?: unknown };
    const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : 'node';
    const text = typeof el.textContent === 'string' ? el.textContent.trim().slice(0, 40) : '';
    return text ? `<${tag}> "${text}"` : `<${tag}>`;
  }
  return `a ${typeof node} value`;
}
