import { audioFallbackPlugin, fallbackViewerPlugin, videoFallbackPlugin } from "./fallback-viewer";
import { imageViewerPlugin } from "./image-viewer";
import { markdownViewerPlugin } from "./markdown-viewer";
import { registerPreviewViewer } from "./types";

registerPreviewViewer(imageViewerPlugin);
registerPreviewViewer(markdownViewerPlugin);
registerPreviewViewer(videoFallbackPlugin);
registerPreviewViewer(audioFallbackPlugin);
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
