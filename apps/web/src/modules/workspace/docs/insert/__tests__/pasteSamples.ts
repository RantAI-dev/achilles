// HTML as three sources put it on the clipboard, cut down to the parts that differ between them.

const docsText = (value: string, style = '') =>
  `<span style="font-size:11pt;font-family:Arial,sans-serif;font-weight:400;font-style:normal;text-decoration:none;white-space:pre-wrap;${style}">${value}</span>`;
const docsLine = (inner: string) => `<p dir="ltr" style="line-height:1.38;margin-top:0pt;">${inner}</p>`;

export const GOOGLE_DOCS = [
  '<meta charset="utf-8">',
  '<b style="font-weight:normal;" id="docs-internal-guid-5b1e9c2a-7fff-1111-2222-333344445555">',
  `<h1 dir="ltr">${docsText('Vendor review', 'font-size:20pt;font-weight:700;')}</h1>`,
  docsLine(
    [
      docsText('Ship the '),
      docsText('badge printer', 'font-weight:700;'),
      docsText(' order, '),
      docsText('today', 'font-style:italic;'),
      docsText(' or '),
      docsText('never', 'text-decoration:line-through;'),
      docsText('.'),
    ].join(''),
  ),
  '<br />',
  docsLine(
    `<a href="https://example.com/quote" style="text-decoration:none;">${docsText('The quote', 'text-decoration:underline;color:#1155cc;')}</a>`,
  ),
  '<ul style="margin-top:0;">',
  `<li dir="ltr" aria-level="1">${docsLine(docsText('Catering'))}</li>`,
  `<ul><li dir="ltr" aria-level="2">${docsLine(docsText('Two vendors'))}</li></ul>`,
  `<li dir="ltr" aria-level="1">${docsLine(docsText('Venue'))}</li>`,
  '</ul>',
  `<ol start="3"><li dir="ltr">${docsLine(docsText('Sign'))}</li></ol>`,
  '<ul>',
  '<li dir="ltr" role="checkbox" aria-checked="true">',
  '<img src="data:image/png;base64,AAAA" alt="checked" aria-roledescription="checkbox" />',
  `<p dir="ltr" role="presentation" style="display:inline-block;">${docsText('Book the room')}</p>`,
  '</li></ul>',
  '<div dir="ltr" align="left"><table style="border:none;"><colgroup><col width="301"><col width="301"></colgroup><tbody>',
  `<tr><td style="border:solid #000000 1pt;">${docsLine(docsText('Owner'))}</td><td>${docsLine(docsText('Due'))}</td></tr>`,
  `<tr><td>${docsLine(docsText('Jordan'))}</td><td>${docsLine(docsText('Friday'))}</td></tr>`,
  '</tbody></table></div>',
  '</b><br class="Apple-interchange-newline">',
].join('');

const wordItem = (marker: string, level: number, value: string, list = 'l0') =>
  `<p class=MsoListParagraphCxSpMiddle style='text-indent:-.25in;mso-list:${list} level${level} lfo1'><![if !supportLists]><span style='mso-fareast-font-family:Calibri'><span style='mso-list:Ignore'>${marker}<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span></span><![endif]>${value}<o:p></o:p></p>`;

export const WORD = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns="http://www.w3.org/TR/REC-html40">
<head><meta name=Generator content="Microsoft Word 15">
<style><!-- p.MsoNormal {margin:0in; font-family:"Calibri",sans-serif;} --></style></head>
<body lang=EN-US>
<!--StartFragment-->
<h2><span style='mso-fareast-font-family:"Times New Roman"'>Run of show<o:p></o:p></span></h2>
<p class=MsoNormal>Doors open at <b><span style='color:red'>nine</span></b>.<o:p></o:p></p>
<p class=MsoNormal><o:p>&nbsp;</o:p></p>
${wordItem('·', 1, 'Coffee')}
${wordItem('o', 2, 'Oat milk')}
${wordItem('·', 1, 'Badges')}
${wordItem('1.', 1, 'Welcome', 'l1')}
${wordItem('2.', 1, 'Keynote', 'l1')}
<p class=MsoNormal><span style='mso-spacerun:yes'> </span>After <span style='display:none'>draft note </span>lunch<span style='mso-element:comment'></span></p>
<table class=MsoTableGrid border=1>
 <tr><td width=312 valign=top><p class=MsoNormal align=center style='text-align:center'><b>Slot</b></p></td>
     <td width=312 colspan=2><p class=MsoNormal>Speaker</p></td></tr>
 <tr><td rowspan=2><p class=MsoNormal>10:00</p></td><td><p class=MsoNormal>Alex</p></td><td><p class=MsoNormal>Taylor</p></td></tr>
 <tr><td><p class=MsoNormal>Q&amp;A</p></td></tr>
</table>
<!--EndFragment-->
</body></html>`;

export const WEB_PAGE = `<html><head><title>ignored title</title><style>.lead { color: red }</style></head><body>
<!-- a comment that must not arrive -->
<script>window.stolen = 'script text';</script>
<noscript>noscript text</noscript>
<article class="post" style="font-family:Comic Sans">
  <h3 class="lead" onclick="alert(1)">Offsite <em>notes</em></h3>
  <p>
    Read   the
    <a href="https://example.com/agenda" class="x" onmouseover="alert(2)">agenda</a>,
    not the <a href="javascript:alert(3)">trap</a>.
  </p>
  <p hidden>hidden attribute</p>
  <div style="display: none">hidden by style</div>
  <span style="visibility:hidden">invisible</span>
  <img src="https://tracker.example.com/pixel.png" alt="Floor plan" onerror="alert(4)">
  <img src="https://tracker.example.com/spacer.png">
  <blockquote><p>Keep it <code>small</code>.</p></blockquote>
  <pre><code class="language-ts">const a = 1;
  const b = 2;
</code></pre>
  <hr>
  <ul class="contains-task-list">
    <li class="task-list-item"><input type="checkbox" checked disabled> Done</li>
    <li class="task-list-item"><input type="checkbox" disabled> Open</li>
  </ul>
  <object>object text</object>
  <svg><text>vector text</text></svg>
  <video src="https://example.com/v.mp4">video text</video>
</article></body></html>`;
