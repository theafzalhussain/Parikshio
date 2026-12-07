import path from 'node:path';
import os from 'node:os';
import { DOMParser } from '@xmldom/xmldom';
import JSZip from 'jszip';
import pdfParse from 'pdf-parse';
import mammoth from 'mammoth';
import type { PaperKind } from '../shared/types';

export interface TextExtraction {
  kind: PaperKind;
  text: string;
  ocrUsed: boolean;
  pages?: number;
  warnings: string[];
  durationMs: number;
}

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB

const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|tiff?)$/i;
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PRESENTATION_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_RELATIONSHIP_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const MAX_PPTX_EXPANDED_BYTES = 100 * 1024 * 1024;
const MAX_PPTX_ENTRIES = 5_000;
const MAX_PPTX_SLIDES = 500;
const MAX_PDF_OCR_PAGES = 30;
const MAX_OCR_PIXELS = 20_000_000;

export function kindForFile(fileName: string, mime = ''): PaperKind | null {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === '.pptx' || mime === PPTX_MIME) return 'pptx';
  if (ext === '.docx' || mime.includes('officedocument.wordprocessingml')) return 'docx';
  if (IMAGE_EXT.test(ext) || mime.startsWith('image/')) return 'image';
  if (ext === '.txt' || ext === '.md' || mime.startsWith('text/')) return 'text';
  return null;
}

/**
 * Lazily created, reused Tesseract worker for image / photo question papers.
 * Language data is fetched once and cached on disk.
 */
let ocrWorker: Awaited<ReturnType<typeof import('tesseract.js')['createWorker']>> | null = null;

async function getOcrWorker() {
  if (ocrWorker) return ocrWorker;
  const { createWorker } = await import('tesseract.js');
  ocrWorker = await createWorker('eng', 1, {
    cachePath: path.join(os.tmpdir(), 'axiom-tesseract'),
    // keep the worker quiet in server logs
    logger: () => undefined
  });
  return ocrWorker;
}

export async function closeOcrWorker(): Promise<void> {
  const worker = ocrWorker;
  ocrWorker = null;
  if (worker) await worker.terminate();
}

/**
 * PDF text extraction.
 * pdfjs-dist rebuilds real lines from glyph positions (which the parser needs),
 * and pdf-parse stays as a fallback for the handful of PDFs pdfjs rejects.
 */
async function extractPdfModern(buffer: Buffer): Promise<{ text: string; pageTexts: string[]; pages: number }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0
  }).promise;

  const pages: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const rows = new Map<number, { x: number; width: number; text: string }[]>();
    for (const raw of content.items as unknown[]) {
      const item = raw as { str?: string; width?: number; transform?: number[] };
      if (typeof item.str !== 'string' || !item.transform) continue;
      const y = Math.round(item.transform[5] / 2) * 2; // tolerate sub-pixel baseline jitter
      const bucket = rows.get(y) ?? [];
      bucket.push({ x: item.transform[4], width: item.width ?? 0, text: item.str });
      rows.set(y, bucket);
    }
    const ordered = [...rows.entries()].sort((a, b) => b[0] - a[0]);
    pages.push(
      ordered
        .map(([, items]) => joinPdfTextItems(items))
        .filter((line) => line.trim())
        .join('\n')
    );
    page.cleanup();
  }
  const pageCount = doc.numPages;
  await doc.destroy();
  return { text: pages.join('\n\n'), pageTexts: pages, pages: pageCount };
}

export function joinPdfTextItems(items: { x: number; width: number; text: string }[]): string {
  const ordered = [...items].sort((a, b) => a.x - b.x);
  let line = '';
  let previousEnd: number | null = null;
  for (const item of ordered) {
    if (previousEnd !== null && line && item.text && !/\s$/.test(line) && !/^\s/.test(item.text)) {
      const gap = item.x - previousEnd;
      const averageCharWidth = Math.abs(item.width) / Math.max(1, item.text.length);
      if (gap > Math.max(1.25, averageCharWidth * 0.18)) line += ' ';
    }
    line += item.text;
    previousEnd = item.x + item.width;
  }
  return line.replace(/\s+$/, '');
}

async function ocrPdfPages(buffer: Buffer, pagesToRead: number[]): Promise<{ text: Map<number, string> }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0
  }).promise;
  const text = new Map<number, string>();
  const selected = pagesToRead.filter((page) => page >= 1 && page <= doc.numPages);

  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const worker = await getOcrWorker();
    for (const pageNumber of selected.slice(0, MAX_PDF_OCR_PAGES)) {
      const page = await doc.getPage(pageNumber);
      const baseViewport = page.getViewport({ scale: 1.5 });
      const pixels = baseViewport.width * baseViewport.height;
      const scale = pixels > MAX_OCR_PIXELS ? 1.5 * Math.sqrt(MAX_OCR_PIXELS / pixels) : 1.5;
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const context = canvas.getContext('2d');
      // pdfjs types this as a browser canvas; the N-API context supplies its server-side rendering methods.
      await page.render({ canvasContext: context as unknown as CanvasRenderingContext2D, viewport }).promise;
      const result = await worker.recognize(canvas.toBuffer('image/png'));
      text.set(pageNumber, result.data.text ?? '');
      canvas.width = 1;
      canvas.height = 1;
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  return { text };
}

async function extractPdf(buffer: Buffer): Promise<TextExtraction> {
  const started = Date.now();
  const warnings: string[] = [];
  let text = '';
  let pages: number | undefined;
  let pageTexts: string[] = [];
  let ocrUsed = false;

  try {
    const modern = await extractPdfModern(buffer);
    text = modern.text;
    pages = modern.pages;
    pageTexts = modern.pageTexts;
  } catch {
    try {
      const data = await pdfParse(buffer);
      text = data.text ?? '';
      pages = data.numpages;
      warnings.push('Parsed with the fallback PDF reader — check line breaks in the extracted questions.');
    } catch (err) {
      warnings.push(
        `This PDF could not be read (${(err as Error).message.slice(0, 90)}). Export it again as PDF, or upload page images (OCR) instead.`
      );
    }
  }

  const sparsePages = pageTexts.length
    ? pageTexts.flatMap((pageText, index) => (pageText.replace(/\s/g, '').length < 120 ? [index + 1] : []))
    : text.replace(/\s/g, '').length < 60 && pages
      ? Array.from({ length: pages }, (_, index) => index + 1)
      : [];
  if (sparsePages.length) {
    try {
      const ocr = await ocrPdfPages(buffer, sparsePages);
      for (const [pageNumber, ocrText] of ocr.text) {
        const pageText = pageTexts[pageNumber - 1] ?? '';
        if (ocrText.trim()) pageTexts[pageNumber - 1] = [pageText, ocrText.trim()].filter(Boolean).join('\n');
      }
      if (pageTexts.length) text = pageTexts.join('\n\n');
      ocrUsed = ocr.text.size > 0;
      if (ocrUsed) warnings.push('Scanned PDF pages were read with OCR — verify answer keys, symbols and equations before importing.');
      if (sparsePages.length > MAX_PDF_OCR_PAGES) {
        warnings.push(`OCR was limited to ${MAX_PDF_OCR_PAGES} scanned pages. Split this PDF to process the remaining pages.`);
      }
    } catch (err) {
      warnings.push(`Scanned PDF pages could not be OCR-read (${(err as Error).message.slice(0, 90)}).`);
    }
  }

  const meaningful = text.replace(/\s/g, '').length;
  if (meaningful < 60) {
    warnings.push(
      'This PDF has almost no readable text. Try a clearer scan or paste the questions as text.'
    );
  }
  return { kind: 'pdf', text, ocrUsed, pages, warnings, durationMs: Date.now() - started };
}

async function extractDocx(buffer: Buffer): Promise<TextExtraction> {
  const started = Date.now();
  const result = await mammoth.extractRawText({ buffer });
  const warnings: string[] = [];
  if ((result.value ?? '').replace(/\s/g, '').length < 40) {
    warnings.push('No readable text found in this document. If it contains images of a paper, upload the images instead.');
  }
  return {
    kind: 'docx',
    text: result.value ?? '',
    ocrUsed: false,
    warnings,
    durationMs: Date.now() - started
  };
}

async function extractPptx(buffer: Buffer): Promise<TextExtraction> {
  const started = Date.now();
  const zip = await JSZip.loadAsync(buffer);
  const entries = Object.values(zip.files).filter((entry) => !entry.dir);
  if (entries.length > MAX_PPTX_ENTRIES) throw new Error(`PowerPoint contains more than ${MAX_PPTX_ENTRIES} files.`);
  const expandedBytes = entries.reduce((total, entry) => {
    const size = (entry as typeof entry & { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
    return total + size;
  }, 0);
  if (expandedBytes > MAX_PPTX_EXPANDED_BYTES) throw new Error('PowerPoint expands beyond the 100 MB safety limit.');

  const slidePaths = entries
    .map((entry) => entry.name)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => Number(/slide(\d+)/i.exec(a)?.[1]) - Number(/slide(\d+)/i.exec(b)?.[1]));
  if (slidePaths.length > MAX_PPTX_SLIDES) throw new Error(`PowerPoint has more than ${MAX_PPTX_SLIDES} slides.`);

  let orderedSlidePaths = slidePaths;
  const presentationXml = await zip.file('ppt/presentation.xml')?.async('string');
  const relationshipsXml = await zip.file('ppt/_rels/presentation.xml.rels')?.async('string');
  if (presentationXml && relationshipsXml) {
    const presentation = new DOMParser().parseFromString(presentationXml, 'application/xml');
    const relationships = new DOMParser().parseFromString(relationshipsXml, 'application/xml');
    const targets = new Map<string, string>();
    const relationshipNodes = relationships.getElementsByTagNameNS(RELATIONSHIPS_NS, 'Relationship');
    for (let i = 0; i < relationshipNodes.length; i++) {
      const relationship = relationshipNodes.item(i);
      const id = relationship?.getAttribute('Id');
      const target = relationship?.getAttribute('Target');
      if (id && target) {
        targets.set(id, path.posix.normalize(target.startsWith('/') ? target.slice(1) : `ppt/${target}`));
      }
    }
    const listedSlides = presentation.getElementsByTagNameNS(PRESENTATION_NS, 'sldId');
    const inPresentationOrder: string[] = [];
    for (let i = 0; i < listedSlides.length; i++) {
      const id = listedSlides.item(i)?.getAttributeNS(OFFICE_RELATIONSHIP_NS, 'id');
      const target = id ? targets.get(id) : undefined;
      if (target && slidePaths.includes(target)) inPresentationOrder.push(target);
    }
    if (inPresentationOrder.length) {
      orderedSlidePaths = [...new Set([...inPresentationOrder, ...slidePaths])];
    }
  }

  const lines: string[] = [];
  for (const slidePath of orderedSlidePaths) {
    const xml = await zip.file(slidePath)?.async('string');
    if (!xml) continue;
    const document = new DOMParser().parseFromString(xml, 'application/xml');
    const paragraphs = document.getElementsByTagNameNS(DRAWING_NS, 'p');
    for (let i = 0; i < paragraphs.length; i++) {
      const paragraph = paragraphs.item(i);
      if (!paragraph) continue;
      const runs = paragraph.getElementsByTagNameNS(DRAWING_NS, 't');
      let text = '';
      for (let j = 0; j < runs.length; j++) text += runs.item(j)?.textContent ?? '';
      if (text.trim()) lines.push(text.trim());
    }
  }

  const text = lines.join('\n');
  const warnings = text ? [] : ['No readable text was found in this PowerPoint. Slides made only of images need to be exported as images for OCR.'];
  return { kind: 'pptx', text, ocrUsed: false, warnings, durationMs: Date.now() - started };
}

async function extractImage(buffer: Buffer, fileName: string): Promise<TextExtraction> {
  const started = Date.now();
  const warnings: string[] = [];
  try {
    const worker = await getOcrWorker();
    const { data } = await worker.recognize(buffer);
    const text = data.text ?? '';
    if (text.replace(/\s/g, '').length < 30) {
      warnings.push('OCR could not read much from this image. Try a sharper scan, better lighting, or paste the text.');
    } else {
      warnings.push('Text was read with OCR — check numbers, symbols and equations carefully before pushing.');
    }
    return {
      kind: 'image',
      text,
      ocrUsed: true,
      warnings,
      durationMs: Date.now() - started
    };
  } catch (err) {
    warnings.push(
      `OCR engine unavailable (${(err as Error).message.slice(0, 80)}). Copy the text from your paper and use the "Paste text" tab instead.`
    );
    return {
      kind: 'image',
      text: '',
      ocrUsed: true,
      warnings,
      durationMs: Date.now() - started
    };
  }
}

export async function extractTextFromFile(
  buffer: Buffer,
  fileName: string,
  mime = ''
): Promise<TextExtraction> {
  const kind = kindForFile(fileName, mime);
  if (!kind) {
    return {
      kind: 'text',
      text: '',
      ocrUsed: false,
      warnings: [`Unsupported file type for "${fileName}". Upload a PDF, DOCX, image (PNG/JPG) or plain text file.`],
      durationMs: 0
    };
  }
  if (kind === 'pdf') return extractPdf(buffer);
  if (kind === 'pptx') return extractPptx(buffer);
  if (kind === 'docx') return extractDocx(buffer);
  if (kind === 'image') return extractImage(buffer, fileName);
  return {
    kind: 'text',
    text: buffer.toString('utf8'),
    ocrUsed: false,
    warnings: [],
    durationMs: 0
  };
}

export const SUPPORTED_LABEL = 'PDF · PPTX · DOCX · PNG/JPG · TXT';
