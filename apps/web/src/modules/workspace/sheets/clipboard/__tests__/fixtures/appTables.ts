/**
 * Small tables written by hand from the documented shapes of each application's clipboard HTML.
 * Excel writes `<col>` without a `<colgroup>`: a browser adds one, the test DOM does not.
 */
export const GOOGLE_SHEETS = `<meta charset='utf-8'><google-sheets-html-origin><style type="text/css"><!--td {border: 1px solid #cccccc;}br {mso-data-placement:same-cell;}--></style>
<table xmlns="http://www.w3.org/1999/xhtml" cellspacing="0" cellpadding="0" dir="ltr" border="1" data-sheets-root="1" style="table-layout:fixed;font-size:10pt;font-family:Arial;width:0px;border-collapse:collapse;border:none">
<colgroup><col width="100"/><col width="140"/></colgroup><tbody>
<tr style="height:21px;"><td style="overflow:hidden;padding:2px 3px 2px 3px;vertical-align:bottom;text-align:right;" data-sheets-value="{&quot;1&quot;:3,&quot;3&quot;:1234.5}" data-sheets-numberformat="{&quot;1&quot;:2,&quot;2&quot;:&quot;#,##0.00&quot;,&quot;3&quot;:1}">1,234.50</td><td style="overflow:hidden;font-weight:bold;" data-sheets-value="{&quot;1&quot;:3,&quot;3&quot;:2469}" data-sheets-formula="=R[0]C[-1]*2">2469</td></tr>
<tr style="height:21px;"><td style="vertical-align:bottom;" data-sheets-value="{&quot;1&quot;:4,&quot;4&quot;:1}">TRUE</td><td style="background-color:#ffff00;" data-sheets-value="{&quot;1&quot;:2,&quot;2&quot;:&quot;007&quot;}">007</td></tr>
</tbody></table>`;

export const EXCEL = `<html xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
<head><meta http-equiv=Content-Type content="text/html; charset=utf-8"><meta name=ProgId content=Excel.Sheet><style>
<!--table {mso-displayed-decimal-separator:"\\."; mso-displayed-thousand-separator:"\\,";}
tr {mso-height-source:auto;}
td {padding-top:1px; color:black; font-size:11.0pt; font-weight:400; font-style:normal; text-decoration:none; font-family:Calibri, sans-serif; mso-number-format:General; text-align:general; vertical-align:bottom; border:none; white-space:nowrap;}
.xl65 {mso-number-format:"\\#\\,\\#\\#0\\.00"; border:.5pt solid windowtext;}
.xl66 {font-weight:700; white-space:normal; mso-number-format:"\\@";}
-->
</style></head><body link="#0563C1" vlink="#954F72">
<table border=0 cellpadding=0 cellspacing=0 width=192 style='border-collapse:collapse;width:144pt'>
<!--StartFragment--> <colgroup><col width=64 style='width:48pt'><col width=128 style='width:96pt'></colgroup>
 <tr height=20 style='height:15.0pt'>
  <td height=20 class=xl65 width=64 style='height:15.0pt;width:48pt' x:num="1234.5">1,234.50</td>
  <td class=xl66 width=128 x:str>two<br>
    lines</td>
 </tr>
 <tr height=20>
  <td height=20 x:num x:fmla="=A1*2">2469</td>
  <td x:bool="FALSE">FALSE</td>
 </tr>
 <![if supportMisalignedColumns]>
 <tr height=0 style='display:none'>
  <td width=64 style='width:48pt'></td>
  <td width=128 style='width:96pt'></td>
 </tr>
 <![endif]>
<!--EndFragment--></table></body></html>`;

export const LIBREOFFICE = `<!DOCTYPE html><html><head><meta http-equiv="content-type" content="text/html; charset=utf-8"/><style type="text/css">body,div,table,thead,tbody,tfoot,tr,th,td,p { font-family:"Liberation Sans"; font-size:x-small }</style></head><body>
<table cellspacing="0" border="0"><colgroup width="85" span="2"></colgroup>
<tr><td height="17" align="right" valign="middle" sdval="42.5" sdnum="1033;0;#,##0.00;[RED]-#,##0.00"><font face="Liberation Serif" color="#FF0000">42.50</font></td>
<td align="left" bgcolor="#00FF00"><b><i><u><s>all of it</s></u></i></b></td></tr>
<tr><td align="right" sdval="1" sdnum="1033;0;BOOLEAN">TRUE</td><td>part <b>bold</b></td></tr>
</table></body></html>`;

export const WEB_PAGE = `<table>
  <caption>Prices</caption>
  <thead><tr><th>Item</th><th>Note</th></tr></thead>
  <tbody><tr><td>  Apple
      pie </td><td><p>first</p><p>second&nbsp;&nbsp;part</p><ul><li>x</li><li>y</li></ul></td></tr></tbody>
</table>`;
