// The lazy pdf.js seam: nothing imports this statically, so pdfjs-dist and its worker stay in
// their own chunks until a PDF view mounts and imports it. The worker is a same-origin Vite
// asset URL, set here once, inside the lazy module.
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export const getDocument = pdfjs.getDocument;
export const AnnotationMode = pdfjs.AnnotationMode;
export type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
