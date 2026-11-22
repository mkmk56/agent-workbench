// Generate a minimal, uncompressed, text-bearing PDF for Test F.
import { writeFileSync } from 'node:fs';

const marker = process.argv[2] || 'AURORA-P6-TEST';
const lines = [
  'PROJECT AURORA - PHASE 6 ACCEPTANCE DOCUMENT',
  `MARKER: ${marker}`,
  'PROJECT CODENAME: Project Aurora',
  'APPROVED BUDGET: CNY 4.8 million',
  'DELIVERY DEADLINE: 2027-03-15',
  'OWNER: Northwind Robotics',
  'This document is a shared attachment used to verify independent multi-agent reading.'
];
const esc = (s) => s.replace(/[\\()]/g, (c) => '\\' + c);
const content = ['BT', '/F1 12 Tf', '72 720 Td'];
lines.forEach((line, i) => { content.push(`(${esc(line)}) Tj`); if (i < lines.length - 1) content.push('0 -20 Td'); });
content.push('ET');
const stream = content.join('\n');

const objs = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`
];
let pdf = '%PDF-1.4\n';
const offsets = [0];
objs.forEach((body, i) => {
  offsets[i + 1] = Buffer.byteLength(pdf, 'latin1');
  pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
});
const xrefOffset = Buffer.byteLength(pdf, 'latin1');
pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
for (let i = 1; i <= objs.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

const out = new URL('./test-f.pdf', import.meta.url);
writeFileSync(out, Buffer.from(pdf, 'latin1'));
console.log(JSON.stringify({ file: out.pathname, bytes: Buffer.byteLength(pdf, 'latin1'), marker }));