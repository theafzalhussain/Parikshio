import path from 'node:path';
import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';
import { createCanvas, DOMMatrix, Path2D, ImageData } from '@napi-rs/canvas';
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

export function kindForFile(fileName: string, mime = ''): PaperKind | null {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.pptx' || mime.includes('presentationml.presentation')) return 'pptx';
  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === '.docx' || mime.includes('officedocument.wordprocessingml')) return 'docx';
  if (IMAGE_EXT.test(ext) || mime.startsWith('image/')) return 'image';
  if (ext === '.txt' || ext === '.md' || mime.startsWith('text/')) return 'text';
  return null;
}

/**
 * Lazily created, reused Tesseract worker for image / photo question papers.
 * Language data is fetched once and cached on disk.
 */
let workerPromise: ReturnType<typeof import('tesseract.js')['createWorker']> | undefined;
let serial = Promise.resolve();
function recognize(buffer: Buffer) {
  const result = serial.then(async () => {
    const { createWorker } = await import('tesseract.js');
    workerPromise ??= createWorker('eng', 1, {
      langPath: path.join(process.cwd(), 'node_modules', '@tesseract.js-data', 'eng', '4.0.0_best_int'),
      cacheMethod: 'none', logger: () => {}, errorHandler: () => {}
    });
    try { return await (await workerPromise).recognize(buffer); }
    catch (e) {
      void workerPromise.then(w => w.terminate()).catch(() => {});
      workerPromise = undefined;
      throw e;
    }
  });
  serial = result.then(() => {}, () => {});
  return result;
}

async function extractSlides(buffer: Buffer): Promise<TextExtraction> {
  const start = Date.now();
  const zip = await JSZip.loadAsync(buffer);
  const slides = Object.keys(zip.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a,b) => a.localeCompare(b, 'en', {numeric:true}));
  if (!slides.length || slides.length > 300) throw new Error('Upload a readable PPTX with up to 300 slides.');
  let remaining = 24 * 1024 * 1024;
  const texts: string[] = [];
  for (const name of slides) {
    const entry = zip.files[name];
    const size = (entry as unknown as {_data:{uncompressedSize:number}})._data.uncompressedSize;
    if (!Number.isFinite(size) || size > remaining) throw new Error('Slide text exceeds the import limit.');
    remaining -= size;
    const xml = await entry.async('string');
    if (/<!DOCTYPE/i.test(xml)) throw new Error('Unsupported slide format.');
    const doc = new DOMParser().parseFromString(xml,'application/xml');
    const rows = Array.from(doc.getElementsByTagName('a:p')).map(para =>
      Array.from(para.getElementsByTagName('a:t')).map(t => t.textContent).join('').trim());
    texts.push(rows.filter(Boolean).join('\n'));
  }
  return {kind:'pptx', text:texts.join('\n\n'), pages:slides.length, ocrUsed:false,
    warnings: ['Slides use embedded text in slide order. Check image-only slides and automatic numbering.'],
    durationMs:Date.now()-start};
}

/**
 * PDF text extraction.
 * pdfjs-dist rebuilds real lines from glyph positions (which the parser needs),
 * and pdf-parse stays as a fallback for the handful of PDFs pdfjs rejects.
 */
async function extractPdfModern(buffer: Buffer): Promise<{ text: string; pages: number; scans: number; skipped: number }> {
  for (const [key,value] of Object.entries({DOMMatrix,Path2D,ImageData})) if (!(key in globalThis)) Object.assign(globalThis,{[key]:value});
  let scans = 0, skipped = 0;
  class CanvasFactory {
    create(w: number, h: number) {
      if (w*h > 16_000_000) throw new Error('Image exceeds scan limit');
      const canvas = createCanvas(w,h);
      return {canvas, context:canvas.getContext('2d')};
    }
    reset(target:{canvas:{width:number;height:number}}, w:number,h:number) {
      if (w*h > 16_000_000) throw new Error('Image exceeds scan limit');
      target.canvas.width=w; target.canvas.height=h;
    }
    destroy(target:{canvas:{width:number;height:number}}) { this.reset(target,1,1); }
  }
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: false,
    canvasFactory: new CanvasFactory(),
    maxImageSize: 16_000_000,
    isEvalSupported: false,
    verbosity: 0
  }).promise;

  const pages: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const rows = new Map<number, { x: number; text: string; width: number }[]>();
    for (const raw of content.items as unknown[]) {
      const item = raw as { str?: string; transform?: number[]; width?: number };
      if (typeof item.str !== 'string' || !item.transform) continue;
      const y = Math.round(item.transform[5] / 2) * 2; // tolerate sub-pixel baseline jitter
      const bucket = rows.get(y) ?? [];
      bucket.push({ x: item.transform[4], text: item.str, width: item.width ?? 0 });
      rows.set(y, bucket);
    }
    const ordered = [...rows.entries()].sort((a, b) => b[0] - a[0]);
    pages.push(
      ordered
        .map(([, items]) =>
          items
            .sort((a, b) => a.x - b.x)
            .map((i,k,row) => {
              const prev = row[k-1];
              return (prev && i.x - prev.x - prev.width > 1.6 ? ' ' : '') + i.text;
            })
            .join('')
            .replace(/\s+$/, '')
        )
        .filter((line) => line.trim())
        .join('\n')
    );
    if (pages[p-1].replace(/\s/g,'').length < 12) {
      if (scans >= 10) skipped++;
      else {
        scans++;
        try {
          const base = page.getViewport({scale:1});
          const viewport = page.getViewport({scale: Math.min(3, 2100 / Math.max(base.width,base.height))});
          const canvas = createCanvas(Math.ceil(viewport.width),Math.ceil(viewport.height));
          await page.render({viewport, canvasContext:canvas.getContext('2d') as unknown as CanvasRenderingContext2D}).promise;
          const {data} = await recognize(canvas.toBuffer('image/png'));
          if (data.text.trim().length > pages[p-1].trim().length) pages[p-1] = data.text;
          else skipped++;
        } catch { skipped++; }
      }
    }
    page.cleanup();
  }
  await doc.destroy();
  return { text: pages.join('\n\n'), pages: doc.numPages, scans, skipped };
}

async function extractPdf(buffer: Buffer): Promise<TextExtraction> {
  const started = Date.now();
  const warnings: string[] = [];
  let text = '';
  let pages: number | undefined;
  let ocrUsed = false;

  try {
    const modern = await extractPdfModern(buffer);
    text = modern.text;
    pages = modern.pages;
    ocrUsed = modern.scans > 0;
    if (ocrUsed) warnings.push('English OCR attempted on '+modern.scans+' scan pages. Check symbols, keys and marks.');
    if (modern.skipped) warnings.push(modern.skipped+' pages could not be read by OCR. Upload separately in groups of up to 10 scans.');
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

  const meaningful = text.replace(/\s/g, '').length;
  if (meaningful < 60) {
    warnings.push(
      'This PDF has almost no text layer — it looks like a scan or photos. Upload the page images instead (OCR will run) or paste the questions as text.'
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

async function extractImage(buffer: Buffer, fileName: string): Promise<TextExtraction> {
  const started = Date.now();
  const warnings: string[] = [];
  try {
    const { data } = await recognize(buffer);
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
      warnings: [`Unsupported file type for "${fileName}". Upload a PDF, DOCX, PPTX, image (PNG/JPG) or plain text file.`],
      durationMs: 0
    };
  }
  if (kind === 'pptx') return extractSlides(buffer);
  if (kind === 'pdf') return extractPdf(buffer);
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

export const SUPPORTED_LABEL = 'PDF · DOCX · PNG/JPG · TXT';
