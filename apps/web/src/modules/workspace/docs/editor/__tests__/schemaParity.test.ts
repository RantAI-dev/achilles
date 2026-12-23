// The editor's schema and attribute rules are written by hand; the schema file is what the server
// checks. This reads the file, so a change of it turns these tests red.
import { getSchema } from '@tiptap/core';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ATTRIBUTE_RULES, BLOB_PREFIX, URL_RULES } from '../attributeRules';
import { LIMITS } from '../docLimits';
import { docExtensions } from '../extensions';

interface FileAttr {
  default: unknown;
  [key: string]: unknown;
}

const file = JSON.parse(
  readFileSync(join(import.meta.dir, '../../../../../../../../crates/achilles-doc-codec/doc-schema.v1.json'), 'utf8'),
) as {
  tiptap: { parityFields: { node: string[]; mark: string[] } };
  markOrder: string[];
  limits: Record<string, number>;
  urls: Record<string, unknown>;
  blobRef: { prefix: string; uuidFormat: string };
  nodes: Record<string, { attrs: Record<string, FileAttr> } & Record<string, unknown>>;
  marks: Record<string, { attrs: Record<string, FileAttr> } & Record<string, unknown>>;
};

const schema = getSchema(docExtensions());

const defaults = (attrs: Record<string, { default?: unknown }> = {}) =>
  Object.fromEntries(Object.entries(attrs).map(([name, attr]) => [name, { default: attr.default }]));

const names = (record: object) => Object.keys(record).sort();

describe('the schema equals the schema file', () => {
  test('compares the fields the file names', () => {
    expect(file.tiptap.parityFields).toEqual({
      node: ['content', 'group', 'isInline', 'isLeaf', 'marks', 'attrs.*.default'],
      mark: ['excludes', 'inclusive', 'attrs.*.default'],
    });
  });

  test('has the same nodes and marks', () => {
    expect(names(schema.nodes)).toEqual(names(file.nodes));
    expect(names(schema.marks)).toEqual(names(file.marks));
  });

  test('orders the marks as the file does', () => {
    expect(Object.keys(schema.marks)).toEqual(file.markOrder);
  });

  test.each(Object.keys(file.nodes))('node %s', (name) => {
    const type = schema.nodes[name];
    const expected = file.nodes[name];
    expect({
      content: type.spec.content ?? null,
      group: type.spec.group ?? null,
      isInline: type.isInline,
      isLeaf: type.isLeaf,
      marks: type.spec.marks ?? null,
      attrs: defaults(type.spec.attrs),
    }).toEqual({
      content: expected.content,
      group: expected.group,
      isInline: expected.isInline,
      isLeaf: expected.isLeaf,
      marks: expected.marks,
      attrs: defaults(expected.attrs),
    } as never);
  });

  test.each(Object.keys(file.marks))('mark %s', (name) => {
    const type = schema.marks[name];
    const expected = file.marks[name];
    expect({
      excludes: type.spec.excludes ?? null,
      inclusive: type.spec.inclusive ?? true,
      attrs: defaults(type.spec.attrs),
    }).toEqual({
      excludes: expected.excludes,
      inclusive: expected.inclusive,
      attrs: defaults(expected.attrs),
    } as never);
  });
});

describe('the attribute rules equal the schema file', () => {
  const owners = Object.entries({ ...file.nodes, ...file.marks }).filter(([, spec]) => names(spec.attrs).length > 0);

  test('cover every node and mark that has attributes, and no other', () => {
    expect(names(ATTRIBUTE_RULES)).toEqual(owners.map(([name]) => name).sort());
  });

  test.each(owners.flatMap(([owner, spec]) => Object.keys(spec.attrs).map((attr) => [owner, attr] as const)))(
    '%s.%s',
    (owner, attr) => {
      // `origin` says who added the attribute, not what it may hold.
      const { origin: _origin, ...expected } = file.nodes[owner]?.attrs[attr] ?? file.marks[owner].attrs[attr];
      expect(ATTRIBUTE_RULES[owner]?.[attr]).toEqual(expected as never);
    },
  );

  test('has no rule for an attribute the file does not name', () => {
    for (const [owner, spec] of owners) expect(names(ATTRIBUTE_RULES[owner])).toEqual(names(spec.attrs));
  });

  test('has the address rules of the file', () => {
    expect(URL_RULES).toEqual(file.urls as never);
    expect(BLOB_PREFIX).toBe(file.blobRef.prefix);
    expect(file.blobRef.uuidFormat).toBe('lowercase-hyphenated');
  });
});

test('holds the limits of the file for editing, which are its `...Local` ones where it has two', () => {
  const local = Object.fromEntries(Object.keys(LIMITS).map((key) => [key, file.limits[`${key}Local`] ?? file.limits[key]]));
  expect(LIMITS).toEqual(local as never);
});
