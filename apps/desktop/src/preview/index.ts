import { codeViewerPlugin } from "./code-viewer";
import { csvViewerPlugin } from "./csv-viewer";
import { diffViewerPlugin } from "./diff-viewer";
import { fallbackViewerPlugin } from "./fallback-viewer";
import { htmlViewerPlugin } from "./html-viewer";
import { imageViewerPlugin } from "./image-viewer";
import { jsonViewerPlugin } from "./json-viewer";
import { markdownViewerPlugin } from "./markdown-viewer";
import { audioViewerPlugin, videoViewerPlugin } from "./media-viewer";
import { pdfViewerPlugin } from "./pdf-viewer";
import { svgViewerPlugin } from "./svg-viewer";
import { registerPreviewViewer } from "./types";
import { webReaderViewerPlugin } from "./web-reader-viewer";

registerPreviewViewer(imageViewerPlugin);
registerPreviewViewer(svgViewerPlugin);
registerPreviewViewer(pdfViewerPlugin);
registerPreviewViewer(videoViewerPlugin);
registerPreviewViewer(audioViewerPlugin);
registerPreviewViewer(webReaderViewerPlugin);
registerPreviewViewer(htmlViewerPlugin);
registerPreviewViewer(diffViewerPlugin);
registerPreviewViewer(jsonViewerPlugin);
registerPreviewViewer(csvViewerPlugin);
registerPreviewViewer(markdownViewerPlugin);
registerPreviewViewer(codeViewerPlugin);
registerPreviewViewer(fallbackViewerPlugin);

export { PreviewContext, createPreviewController, usePreview, type PreviewController } from "./store";
export { RightPane } from "./right-pane";
export {
  detectPreviewMode,
  isPreviewImageMime,
  listPreviewViewers,
  registerPreviewViewer,
  resolvePreviewViewer,
  unregisterPreviewViewer,
  widthGroupForMode,
  type LoadedPreviewData,
  type PreviewArtifact,
  type PreviewEntry,
  type PreviewHeaderControls,
  type PreviewMode,
  type PreviewViewerContext,
  type PreviewViewerPlugin,
  type PreviewWidthGroup,
} from "./types";
