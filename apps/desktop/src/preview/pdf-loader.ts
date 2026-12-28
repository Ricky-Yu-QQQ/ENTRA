import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import type { PageViewport, PDFDocumentProxy } from "pdfjs-dist";

export interface PdfOutlineItem {
  title: string;
  pageNumber: number;
  level: number;
}

export interface PdfTextItemLike {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
}

export interface PdfHighlightBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

type PdfJsModule = typeof import("pdfjs-dist");

let pdfjsPromise: Promise<PdfJsModule> | undefined;

async function getPdfJs(): Promise<PdfJsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = (import("pdfjs-dist/legacy/build/pdf.mjs") as unknown as Promise<PdfJsModule>).then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      return mod;
    });
  }
  return pdfjsPromise;
}

export async function loadPdfDocument(bytes: Uint8Array): Promise<PDFDocumentProxy> {
  const pdfjs = await getPdfJs();
  // Slice before handing to the worker so transferring the ArrayBuffer never detaches ctx.loaded.bytes.
  const task = pdfjs.getDocument({
    data: bytes.slice(),
    isEvalSupported: false,
    useSystemFonts: true,
  });
  return task.promise;
}

async function resolveDestPageNumber(doc: PDFDocumentProxy, dest: unknown): Promise<number | null> {
  try {
    let resolved = dest;
    if (typeof resolved === "string") {
      resolved = await doc.getDestination(resolved);
    }
    if (!Array.isArray(resolved) || resolved.length === 0) return null;
    const ref = resolved[0];
    if (typeof ref === "number") return Math.max(1, Math.min(doc.numPages, ref + 1));
    if (ref && typeof ref === "object") {
      const idx = await doc.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
      return idx + 1;
    }
    return null;
  } catch {
    return null;
  }
}

export async function resolvePdfOutline(doc: PDFDocumentProxy): Promise<PdfOutlineItem[]> {
  try {
    const raw = await doc.getOutline();
    if (!raw || raw.length === 0) return [];
    const items: PdfOutlineItem[] = [];
    const walk = async (nodes: typeof raw, level: number) => {
      for (const node of nodes) {
        const pageNumber = await resolveDestPageNumber(doc, node.dest);
        if (pageNumber !== null) {
          items.push({ title: node.title || `Page ${pageNumber}`, pageNumber, level });
        }
        if (node.items && node.items.length > 0 && level < 4) {
          await walk(node.items, level + 1);
        }
      }
    };
    await walk(raw, 1);
    return items;
  } catch {
    return [];
  }
}

export function computePdfHighlightBoxes(
  textItems: readonly PdfTextItemLike[],
  viewport: Pick<PageViewport, "transform" | "convertToViewportRectangle">,
  query: string,
): PdfHighlightBox[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const boxes: PdfHighlightBox[] = [];
  for (const item of textItems) {
    const str = item.str;
    const tx = item.transform;
    if (!str || !tx || tx.length < 6) continue;
    const lower = str.toLowerCase();
    let idx = lower.indexOf(needle);
    if (idx === -1) continue;
    const totalWidth = typeof item.width === "number" && item.width > 0 ? item.width : Math.abs(tx[0]) * str.length * 0.5;
    const fontHeight = typeof item.height === "number" && item.height > 0 ? item.height : Math.hypot(tx[2], tx[3]) || 12;
    const baseX = tx[4];
    const baseY = tx[5];
    while (idx !== -1) {
      const startFrac = idx / str.length;
      const endFrac = (idx + needle.length) / str.length;
      const x1 = baseX + totalWidth * startFrac;
      const x2 = baseX + totalWidth * endFrac;
      const y1 = baseY - fontHeight * 0.2;
      const y2 = baseY + fontHeight * 0.95;
      const rect = viewport.convertToViewportRectangle([x1, y1, x2, y2]);
      const left = Math.min(rect[0], rect[2]);
      const top = Math.min(rect[1], rect[3]);
      const width = Math.max(2, Math.abs(rect[2] - rect[0]));
      const height = Math.max(2, Math.abs(rect[3] - rect[1]));
      boxes.push({ left, top, width, height });
      idx = lower.indexOf(needle, idx + needle.length);
    }
  }
  return boxes;
}
