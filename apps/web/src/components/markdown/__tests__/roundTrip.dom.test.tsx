import { describe, expect, test } from 'bun:test';
// Loaded with the file: the shared DOM reset would otherwise load it first inside a test, where it can not register its hooks.
import '@testing-library/react';
import type { Mark, Node as PmNode } from '@tiptap/pm/model';
import { parseMarkdownToDoc } from '../parse';
import { getMarkdownSchema } from '../schema';
import { serializeDocToMarkdown } from '../serialize';

const schema = getMarkdownSchema();
const {
  doc: docType,
  paragraph,
  heading,
  blockquote,
  bulletList,
  orderedList,
  listItem,
  taskList,
  taskItem,
  codeBlock,
  horizontalRule,
  table,
  tableRow,
  tableHeader,
  tableCell,
  image,
  hardBreak,
} = schema.nodes;

const bold = () => schema.marks.bold.create();
const italic = () => schema.marks.italic.create();
const strike = () => schema.marks.strike.create();
const code = () => schema.marks.code.create();
const link = (href: string, title: string | null = null) =>
  schema.marks.link.create({
    href,
    target: '_blank',
    rel: 'noopener noreferrer',
    class: null,
    title,
  });

const txt = (value: string, marks: Mark[] = []) => schema.text(value, marks);
const p = (...children: PmNode[]) => paragraph.create(null, children);
const br = () => hardBreak.create();
const d = (...blocks: PmNode[]) => docType.create(null, blocks);
const th = (children: PmNode[], align: 'left' | 'center' | 'right' | null = null) =>
  tableHeader.create({ align }, p(...children));
const td = (children: PmNode[], align: 'left' | 'center' | 'right' | null = null) =>
  tableCell.create({ align }, p(...children));

const BLOB_A = '/v1/blobs/11111111-1111-4111-8111-111111111111';
const BLOB_B = '/v1/blobs/22222222-2222-4222-8222-222222222222';

const CASES: readonly (readonly [name: string, document: PmNode])[] = [
  ['01 empty document', d(p())],
  ['02 single plain paragraph', d(p(txt('Hello world')))],
  ['03 multiple paragraphs', d(p(txt('First paragraph.')), p(txt('Second paragraph.')))],
  ['04 empty paragraph between two paragraphs', d(p(txt('Above')), p(), p(txt('Below')))],
  ['05 leading empty paragraph', d(p(), p(txt('After blank')))],
  ['06 trailing empty paragraph', d(p(txt('Before blank')), p())],
  ['07 two consecutive empty paragraphs', d(p(), p())],
  ['08 headings levels 1 through 6', d(
    heading.create({ level: 1 }, txt('One')),
    heading.create({ level: 2 }, txt('Two')),
    heading.create({ level: 3 }, txt('Three')),
    heading.create({ level: 4 }, txt('Four')),
    heading.create({ level: 5 }, txt('Five')),
    heading.create({ level: 6 }, txt('Six')),
  )],
  ['09 empty heading', d(heading.create({ level: 2 }))],
  ['10 heading with trailing hashes and marks', d(heading.create({ level: 2 }, [txt('Release '), txt('v2', [bold()]), txt(' ##')]))],
  ['11 bold, italic, strike and inline code', d(p(
    txt('bold', [bold()]),
    txt(' '),
    txt('italic', [italic()]),
    txt(' '),
    txt('strike', [strike()]),
    txt(' '),
    txt('code', [code()]),
  ))],
  ['12 combined nested marks (bold + italic + strike)', d(p(txt('triple', [bold(), italic(), strike()])))],
  ['13 marks with leading and trailing spaces', d(p(
    txt(' padded bold ', [bold()]),
    txt(' and '),
    txt(' padded em ', [italic()]),
  ))],
  ['14 intraword bold and italic', d(p(txt('foo'), txt('bar', [bold()]), txt('baz'), txt('qux', [italic()]), txt('end')))],
  ['15 links: https, http, mailto and titled', d(p(
    txt('site', [link('https://example.com/a?b=1&c=2')]),
    txt(' '),
    txt('plain http', [link('http://example.org')]),
    txt(' '),
    txt('email', [link('mailto:dev@example.com')]),
    txt(' '),
    txt('titled', [link('https://example.com', 'Open "docs"')]),
  ))],
  ['16 link spanning bold and inline code', d(p(
    txt('read ', [link('https://example.com')]),
    txt('the ', [link('https://example.com'), bold()]),
    txt('spec()', [link('https://example.com'), code()]),
  ))],
  ['17 hard breaks inside a paragraph', d(p(txt('line 1'), br(), txt('line 2'), br(), txt('line 3')))],
  ['18 hard break preceded by literal backslash', d(p(txt('path\\'), br(), txt('next')))],
  ['19 hostile text: ordered list prefix "1. " and "2) "', d(p(txt('1. not a list'), br(), txt('2) also not a list')))],
  ['20 hostile text: heading prefixes "# " and "### "', d(p(txt('# not heading'), br(), txt('### still plain')))],
  ['21 hostile text: asterisks and underscores', d(p(txt('*not italic* **not bold** _not em_ __not strong__')))],
  ['22 hostile text: backticks and triple backticks', d(p(txt('`not code` and ```not fenced```')))],
  ['23 hostile text: brackets, links and image syntax', d(p(txt('[not link](https://a.com) and ![not img](/v1/blobs/11111111-1111-4111-8111-111111111111)')))],
  ['24 hostile text: angle brackets and raw HTML tags', d(p(txt('<script>alert(1)</script> <b>bold</b> <https://example.com>')))],
  ['25 hostile text: pipes and table syntax', d(p(txt('| col1 | col2 |'), br(), txt('| --- | --- |')))],
  ['26 hostile text: at-signs, mentions and email literals', d(p(txt('@Alice and user@example.com stay plain text')))],
  ['27 hostile text: backslashes and escaped sequences', d(p(txt('\\ \\\\ \\* \\_ \\# \\@ \\n literal')))],
  ['28 hostile text: strikethrough, list dashes, quotes and rules', d(p(
    txt('~~not strike~~'),
    br(),
    txt('- not bullet'),
    br(),
    txt('+ not bullet'),
    br(),
    txt('> not quote'),
    br(),
    txt('---'),
  ))],
  ['29 hostile text: plain unlinked URLs and HTML entities', d(p(txt('https://example.com www.example.com &nbsp; &amp; &#64;')))],
  ['30 hostile text: leading four spaces and trailing space', d(p(txt('    not a code block'), br(), txt('trailing space ')))],
  ['31 inline code containing single and double backticks', d(p(
    txt('`', [code()]),
    txt(' and '),
    txt('`inside` ``two``', [code()]),
  ))],
  ['32 empty code block and language code block', d(
    codeBlock.create({ language: null }),
    codeBlock.create({ language: 'ts' }, txt('const x = 1;\nconsole.log(x);')),
  )],
  ['33 code block containing triple and quadruple backticks', d(
    codeBlock.create({ language: 'md' }, txt('```\ncode\n```\n````\nmore\n````')),
  )],
  ['34 code block ending with blank line', d(codeBlock.create({ language: 'txt' }, txt('line1\n')))],
  ['35 mermaid code block', d(codeBlock.create({ language: 'mermaid' }, txt('flowchart TD\n  A[Start] --> B[Done]')))],
  ['36 bullet list with nested bullet and ordered lists', d(
    bulletList.create(null, [
      listItem.create(null, [
        p(txt('Top bullet')),
        bulletList.create(null, [
          listItem.create(null, [
            p(txt('Second level')),
            orderedList.create({ start: 1 }, [
              listItem.create(null, [p(txt('Third level ordered'))]),
            ]),
          ]),
        ]),
      ]),
      listItem.create(null, [p(txt('Second top bullet'))]),
    ]),
  )],
  ['37 ordered list with custom start number', d(
    orderedList.create({ start: 7 }, [
      listItem.create(null, [p(txt('Seventh'))]),
      listItem.create(null, [p(txt('Eighth'))]),
    ]),
  )],
  ['38 nested task list with checked and unchecked items', d(
    taskList.create(null, [
      taskItem.create({ checked: false }, [
        p(txt('Parent task')),
        taskList.create(null, [
          taskItem.create({ checked: true }, [p(txt('Completed subtask'))]),
          taskItem.create({ checked: false }, [p(txt('Open subtask'))]),
        ]),
      ]),
      taskItem.create({ checked: true }, [p(txt('Done top task'))]),
    ]),
  )],
  ['39 multi-paragraph list item and empty list item', d(
    bulletList.create(null, [
      listItem.create(null, [p(txt('First para')), p(txt('Second para'))]),
      listItem.create(null, [p()]),
    ]),
  )],
  ['40 consecutive bullet list and task list remain distinct', d(
    bulletList.create(null, [listItem.create(null, [p(txt('Bullet'))])]),
    taskList.create(null, [taskItem.create({ checked: true }, [p(txt('Task'))])]),
  )],
  ['41 consecutive ordered lists remain distinct', d(
    orderedList.create({ start: 1 }, [listItem.create(null, [p(txt('First list'))])]),
    orderedList.create({ start: 4 }, [listItem.create(null, [p(txt('Second list'))])]),
  )],
  ['42 nested blockquotes with empty paragraph and list', d(
    blockquote.create(null, [
      p(txt('Outer quote')),
      blockquote.create(null, [p(txt('Inner quote')), p()]),
      bulletList.create(null, [listItem.create(null, [p(txt('Quoted item'))])]),
    ]),
  )],
  ['43 horizontal rule between paragraphs', d(p(txt('Before')), horizontalRule.create(), p(txt('After')))],
  ['44 table with pipes in plain text and inline code, alignments and empty cell', d(
    table.create(null, [
      tableRow.create(null, [
        th([txt('Key | Name')], 'left'),
        th([txt('Expr')], 'center'),
        th([txt('Count')], 'right'),
      ]),
      tableRow.create(null, [
        td([txt('a | b', [bold()])], 'left'),
        td([txt('x | y', [code()])], 'center'),
        td([], 'right'),
      ]),
    ]),
  )],
  ['45 header-only table', d(
    table.create(null, [
      tableRow.create(null, [th([txt('Col A')]), th([txt('Col B')])]),
    ]),
  )],
  ['46 images with special alt text and title between paragraphs', d(
    p(txt('Screenshot:')),
    image.create({ src: BLOB_A, alt: 'Diagram [v1]', title: 'Saved "today"' }),
    image.create({ src: BLOB_B, alt: null, title: null }),
    p(txt('End.')),
  )],
  ['47 full realistic task description', d(
    heading.create({ level: 2 }, txt('Context')),
    p(txt('See '), txt('API docs', [link('https://docs.example.com/v1')]), txt(' before deploying.')),
    taskList.create(null, [
      taskItem.create({ checked: true }, [p(txt('Migrate '), txt('org_id', [code()]))]),
      taskItem.create({ checked: false }, [p(txt('Verify 1.2 | 3.4 edge case'))]),
    ]),
    blockquote.create(null, [p(txt('Keep backward compatibility.'))]),
    codeBlock.create({ language: 'mermaid' }, txt('sequenceDiagram\n  Web->>API: POST /v1/tasks')),
  )],
  ['48 hard break inside bold, italic and strike', d(
    p(txt('bold1', [bold()]), hardBreak.create(null, null, [bold()]), txt('bold2', [bold()])),
    p(txt('em1', [italic()]), hardBreak.create(null, null, [italic()]), txt('em2', [italic()])),
    p(txt('del1', [strike()]), hardBreak.create(null, null, [strike()]), txt('del2', [strike()])),
  )],
  ['49 raw HTML block, inline HTML and footnotes preserved word for word', d(
    p(
      txt('Water is H'),
      schema.nodes.rawInline.create({ raw: '<sub>' }),
      txt('2'),
      schema.nodes.rawInline.create({ raw: '</sub>' }),
      txt('O'),
      schema.nodes.rawInline.create({ raw: '[^1]' }),
    ),
    schema.nodes.rawBlock.create({ raw: '[^1]: Chemical formula footnote' }),
    schema.nodes.rawBlock.create({ raw: '<details>\n<summary>More</summary>\nHidden body\n</details>' }),
  )],
  ['50 rawInline inside bold, italic and single link', d(
    p(
      schema.nodes.rawInline.create({ raw: '[docs][ref]' }, null, [bold()]),
      txt(' and '),
      schema.nodes.rawInline.create({ raw: '![alt](https://example.com/a.png)' }, null, [italic()]),
      txt(' and '),
      txt('H', [link('https://example.com')]),
      schema.nodes.rawInline.create({ raw: '<sub>' }, null, [link('https://example.com')]),
      txt('2', [link('https://example.com')]),
      schema.nodes.rawInline.create({ raw: '</sub>' }, null, [link('https://example.com')]),
      txt('O', [link('https://example.com')]),
    ),
    schema.nodes.rawBlock.create({ raw: '[ref]: https://example.com/docs' }),
  )],
  ['51 hard break inside bold followed by heading and list markers', d(
    p(
      txt('top', [bold()]),
      hardBreak.create(null, null, [bold()]),
      txt('# not heading', [bold()]),
      hardBreak.create(null, null, [bold()]),
      txt('- not list', [bold()]),
    ),
  )],
  ['52 consecutive lists inside a list item stay separate', d(
    bulletList.create(null, [
      listItem.create(null, [
        p(txt('outer')),
        bulletList.create(null, [listItem.create(null, [p(txt('a'))])]),
        taskList.create(null, [taskItem.create({ checked: true }, [p(txt('b'))])]),
      ]),
    ]),
  )],
  ['53 table cell with <br> preserved and inline code containing pipe', d(
    table.create(null, [
      tableRow.create(null, [th([txt('Line')]), th([txt('Code')])]),
      tableRow.create(null, [
        td([txt('a'), schema.nodes.rawInline.create({ raw: '<br>' }), txt('b')]),
        td([txt('x|y', [code()])]),
      ]),
    ]),
  )],
];

describe('Markdown parse/serialize round-trip', () => {
  test('suite covers at least 40 documents', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(40);
  });

  test.each(CASES)('%s', (_name, document) => {
    const markdown = serializeDocToMarkdown(document);
    const parsed = parseMarkdownToDoc(markdown, schema);
    expect(parsed.toJSON()).toEqual(document.toJSON());
    expect(document.eq(parsed)).toBe(true);
    // Second pass stability check.
    const secondMarkdown = serializeDocToMarkdown(parsed);
    expect(secondMarkdown).toBe(markdown);
  });

  test('raw HTML, footnotes and <br> survive parse -> serialize verbatim', () => {
    const source = [
      'Line one<br>Line two with note[^1] and <sub>sub</sub>.',
      '',
      '[^1]: Footnote body text',
      '',
      '<details>',
      '<summary>Toggle</summary>',
      'Inner text',
      '</details>',
    ].join('\n');
    const doc1 = parseMarkdownToDoc(source, schema);
    const out1 = serializeDocToMarkdown(doc1);
    expect(out1).toBe(source);
    const doc2 = parseMarkdownToDoc(out1, schema);
    expect(serializeDocToMarkdown(doc2)).toBe(out1);
  });

  test('editing one paragraph in a long multi-construct document leaves every other line identical character for character', async () => {
    const { EditorState } = await import('@tiptap/pm/state');
    const untouchedRest = [
      '**[docs][ref]** and *![alt](https://example.com/a.png)* and [H<sub>2</sub>O](https://example.com)',
      '',
      '',
      '> <details>',
      '> <summary>Quoted details</summary>',
      '> Body line',
      '> </details>',
      '',
      '- <details>',
      '  <summary>Listed details</summary>',
      '  Inner line',
      '  </details>',
      '',
      '| Cell | Code |',
      '| --- | --- |',
      '| a<br>b | `foo\\|bar` |',
      '',
      '[![logo](/v1/blobs/11111111-1111-4111-8111-111111111111)](https://example.com)',
      '',
      'See footnote[^1].',
      '',
      '[^1]: Multi-line footnote',
      '  second line',
      '',
      '[ref]: https://example.com/docs',
    ].join('\n');

    const fullSource = `Intro paragraph to edit\n\n${untouchedRest}`;
    const parsed = parseMarkdownToDoc(fullSource, schema);
    const state = EditorState.create({ doc: parsed });
    // Edit ONLY the first paragraph (add "!" at the end of "Intro paragraph to edit").
    const editedDoc = state.tr.insertText('!', 1 + 'Intro paragraph to edit'.length).doc;
    const output = serializeDocToMarkdown(editedDoc);

    expect(output).toBe(`Intro paragraph to edit!\n\n${untouchedRest}`);
  });

  test('editing each complex construct twice produces zero growth and keeps structure intact', async () => {
    const { EditorState } = await import('@tiptap/pm/state');
    const editParagraphAt = (src: string, append: string) => {
      const parsed = parseMarkdownToDoc(src, schema);
      // Force the target block to be mutated (bypassing WeakMap) by inserting text inside it.
      const state = EditorState.create({ doc: parsed });
      let textPos = 1;
      parsed.descendants((node, pos) => {
        if (node.isTextblock && textPos === 1) {
          textPos = pos + node.nodeSize - 1;
          return false;
        }
        return true;
      });
      return serializeDocToMarkdown(state.tr.insertText(append, textPos).doc);
    };

    // 1. Marked rawInline: bold ref, italic remote image, link wrapping inline HTML.
    const a1 = '**[docs][ref]** *![alt](https://example.com/a.png)* [H<sub>2</sub>O](https://example.com) end\n\n[ref]: https://example.com';
    const a1Pass1 = editParagraphAt(a1, ' x');
    const a1Pass2 = editParagraphAt(a1Pass1, ' y');
    expect(a1Pass2).toContain('**[docs][ref]**');
    expect(a1Pass2).toContain('*![alt](https://example.com/a.png)*');
    expect(a1Pass2).toContain('[H<sub>2</sub>O](https://example.com)');
    expect(a1Pass2).toContain('[ref]: https://example.com');

    // 2. Multi-line raw HTML & footnote inside quote and list: no growing `> ` or indent across 2 edits.
    const mutateContainer = (src: string) => {
      const parsed = parseMarkdownToDoc(src, schema);
      const state = EditorState.create({ doc: parsed });
      // Insert a sibling paragraph inside the first container so the container node itself is rewritten.
      const first = parsed.firstChild!;
      const tr =
        first.type.name === 'blockquote'
          ? state.tr.insert(first.nodeSize - 1, p(txt('note')))
          : state.tr.insert(first.nodeSize - 2, p(txt('note')));
      return serializeDocToMarkdown(tr.doc);
    };
    const quotedHtml = '> <details>\n> <summary>Hi</summary>\n> </details>';
    const q1 = mutateContainer(quotedHtml);
    const q2 = mutateContainer(q1);
    expect(q1).not.toContain('> > <summary>');
    expect(q2).not.toContain('> > <summary>');
    expect(q2).toContain('> <summary>Hi</summary>');

    const listedHtml = '- <details>\n  <summary>Hi</summary>\n  </details>';
    const l1 = mutateContainer(listedHtml);
    const l2 = mutateContainer(l1);
    expect(l1).not.toContain('    <summary>');
    expect(l2).not.toContain('    <summary>');
    expect(l2).toContain('  <summary>Hi</summary>');

    const quotedFn = '> [^1]: line one\n>   line two';
    const f1 = mutateContainer(quotedFn);
    const f2 = mutateContainer(f1);
    expect(f1).not.toContain('> >');
    expect(f2).not.toContain('> >');

    // 3. Table cell with <br> and inline code with `\|` (must not turn <br> into space or break table).
    const tableWithCodePipe = d(
      table.create(null, [
        tableRow.create(null, [th([txt('A')]), th([txt('B')])]),
        tableRow.create(null, [
          td([txt('x'), schema.nodes.rawInline.create({ raw: '<br>' }), txt('y')]),
          td([txt('a\\|b', [code()])]),
        ]),
      ]),
    );
    const tableMd1 = serializeDocToMarkdown(tableWithCodePipe);
    const reparsedTable = parseMarkdownToDoc(tableMd1, schema);
    expect(reparsedTable.firstChild?.type.name).toBe('table');
    expect(tableMd1).toContain('x<br>y');
    const tableMd2 = serializeDocToMarkdown(reparsedTable);
    expect(parseMarkdownToDoc(tableMd2, schema).firstChild?.type.name).toBe('table');

    // 4. Hard break inside bold followed by `# x` or `- x` stays bold text (not heading/list).
    const boldBreaks = d(
      p(
        txt('lead', [bold()]),
        hardBreak.create(null, null, [bold()]),
        txt('# x', [bold()]),
        hardBreak.create(null, null, [bold()]),
        txt('- y', [bold()]),
      ),
    );
    const bbMd = serializeDocToMarkdown(boldBreaks);
    const bbDoc = parseMarkdownToDoc(bbMd, schema);
    expect(bbDoc.childCount).toBe(1);
    expect(bbDoc.firstChild?.type.name).toBe('paragraph');
    expect(bbDoc.eq(boldBreaks)).toBe(true);

    // 5. Linked blob image keeps its link and adds no extra &nbsp; when edited.
    const linkedImg = '[![logo](/v1/blobs/11111111-1111-4111-8111-111111111111)](https://example.com)';
    const li1 = editParagraphAt(linkedImg, ' caption');
    const li2 = editParagraphAt(li1, '!');
    expect(li2).toBe(`${linkedImg} caption!`);
    expect(li2).not.toContain('&nbsp;');
  });

  test('a line break at the end of a paragraph leaves no backslash in the text', () => {
    expect(serializeDocToMarkdown(d(p(txt('First line'), br())))).toBe('First line');
    expect(
      serializeDocToMarkdown(d(p(txt('Bold', [bold()]), hardBreak.create(null, null, [bold()]), br()), p(txt('Next')))),
    ).toBe('**Bold**\n\nNext');
  });

  test('a paragraph holding only a line break is written like an empty one', () => {
    const only = (inner: PmNode) =>
      d(
        taskList.create(null, [
          taskItem.create({ checked: false }, [p(txt('todo'))]),
          taskItem.create({ checked: false }, [inner, p(txt('second'))]),
          taskItem.create({ checked: true }, [inner]),
        ]),
        inner,
        p(txt('after')),
      );
    const md = serializeDocToMarkdown(only(p(br())));
    expect(md).toBe(serializeDocToMarkdown(only(p())));
    expect(parseMarkdownToDoc(md, schema).eq(only(p()))).toBe(true);
    expect(serializeDocToMarkdown(d(p(br())))).toBe('');
  });

  test('a line break at the end of a table cell is kept', () => {
    const cells = d(table.create(null, [tableRow.create(null, [th([txt('a'), br()]), th([txt('b')])])]));
    expect(serializeDocToMarkdown(cells)).toContain('| a<br> | b |');
  });
});
