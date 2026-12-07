import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { closeOcrWorker, extractTextFromFile, joinPdfTextItems, kindForFile } from '../server/files';
import { parseQuestionPaper } from '../server/extract';

const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
let passed = 0;

function check(name: string, condition: boolean): void {
  assert.ok(condition, name);
  passed++;
  console.log(`  ok   ${name}`);
}

function samplePaper(keyLine: string): string {
  return [
    'Section A - Multiple Choice Questions',
    '1. Which colour is made by mixing red and blue?',
    'A) Green',
    'B) Purple',
    'C) Orange',
    'D) Yellow',
    '2. Which is the largest planet?',
    'A) Earth',
    'B) Mars',
    'C) Venus',
    'D) Jupiter',
    'Answer Key:',
    keyLine
  ].join('\n');
}

function makePdf(lines: string[]): Buffer {
  const stream = [
    'BT',
    '/F1 10 Tf',
    '72 740 Td',
    ...lines.flatMap((line, index) => [
      index ? '0 -14 Td' : '',
      `(${line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')}) Tj`
    ]),
    'ET'
  ]
    .filter(Boolean)
    .join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += `${offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

async function main(): Promise<void> {
  console.log('\nPDF text spacing');
  check(
    'separates PDF text runs when their coordinates show a word gap',
    joinPdfTextItems([
      { x: 0, width: 28, text: 'Question' },
      { x: 30, width: 6, text: 'is' },
      { x: 36, width: 2, text: '?' }
    ]) === 'Question is?'
  );

  console.log('\nAnswer-key layouts');
  for (const [layout, keyLine] of [
    ['comma-separated labels', '1 B, 2 D'],
    ['question-prefixed labels', 'Q1: B | Q2: D'],
    ['compact labels', '1 b 2 d']
  ]) {
    const parsed = parseQuestionPaper(samplePaper(keyLine));
    check(
      `${layout} maps to the correct options`,
      parsed.questions.length === 2 &&
        parsed.questions[0].correctOptionIndex === 1 &&
        parsed.questions[1].correctOptionIndex === 3
    );
  }
  const missing = parseQuestionPaper(samplePaper(''));
  check(
    'a truly absent key stays unset and keeps the grading warning',
    missing.questions.length === 2 &&
      missing.questions.every((question) => question.correctOptionIndex === null) &&
      missing.warnings.some((warning) => /no answer key/i.test(warning))
  );

  console.log('\nPDF extraction');
  const pdfLines = samplePaper('1 B, 2 D').split('\n');
  pdfLines.push('This final sentence ensures the text layer is long enough to avoid invoking OCR in this parser-only check.');
  const pdf = await extractTextFromFile(makePdf(pdfLines), 'paper.pdf', 'application/pdf');
  const parsedPdf = parseQuestionPaper(pdf.text);
  check(
    'extracts a text-layer PDF and maps its answer key',
    pdf.kind === 'pdf' &&
      !pdf.ocrUsed &&
      parsedPdf.questions.length === 2 &&
      parsedPdf.questions[0].correctOptionIndex === 1 &&
      parsedPdf.questions[1].correctOptionIndex === 3
  );
  if (process.env.PAPER_OCR_SMOKE === '1') {
    const scannedPdf = await extractTextFromFile(
      makePdf(['OCR smoke test: a short PDF page should be rendered and read.']),
      'scan.pdf',
      'application/pdf'
    );
    check('renders and OCR-reads sparse PDF pages', scannedPdf.ocrUsed && scannedPdf.text.length > 10);
  }

  console.log('\nPowerPoint extraction');
  check('recognizes the PPTX extension', kindForFile('paper.pptx') === 'pptx');
  const zip = new JSZip();
  zip.file(
    'ppt/slides/slide1.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
      xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
      <p:cSld><p:spTree>
        <p:sp><p:txBody><a:p><a:r><a:t>1. Which colour is made by mixing red and blue?</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:txBody><a:p><a:r><a:t>A) Green</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:txBody><a:p><a:r><a:t>B) Purple</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:txBody><a:p><a:r><a:t>C) Orange</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:txBody><a:p><a:r><a:t>D) Yellow</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:txBody><a:p><a:r><a:t>Answer Key: 1 B</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld>
    </p:sld>`
  );
  zip.file(
    'ppt/slides/slide2.xml',
    `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
      xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
      <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Opening title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
    </p:sld>`
  );
  zip.file(
    'ppt/presentation.xml',
    `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <p:sldIdLst><p:sldId id="257" r:id="rId2"/><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
    </p:presentation>`
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
    </Relationships>`
  );
  const pptx = await zip.generateAsync({ type: 'nodebuffer' });
  const extracted = await extractTextFromFile(pptx, 'paper.pptx', PPTX_MIME);
  const parsedPptx = parseQuestionPaper(extracted.text);
  check(
    'reads slides in presentation order and carries the answer key into the question',
    extracted.kind === 'pptx' &&
      extracted.text.indexOf('Opening title') < extracted.text.indexOf('1. Which colour') &&
      extracted.text.includes('Answer Key: 1 B') &&
      parsedPptx.questions.length === 1 &&
      parsedPptx.questions[0].correctOptionIndex === 1
  );

  console.log(`\n${passed} paper-extraction checks passed.`);
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(closeOcrWorker);
