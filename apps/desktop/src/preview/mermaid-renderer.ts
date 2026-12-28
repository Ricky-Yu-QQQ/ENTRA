let mermaidCounter = 0;

const blockedTags = new Set(["script", "iframe", "object", "embed", "foreignobject", "link", "meta"]);
const unsafeUriPattern = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/iu;

function sanitizeSvgStringFallback(raw: string): string {
  let cleaned = raw
    .replace(/<(script|iframe|object|embed|foreignObject|link|meta)\b[^>]*>[\s\S]*?<\/\1>/giu, "")
    .replace(/<(script|iframe|object|embed|foreignObject|link|meta)\b[^>]*\/?>/giu, "")
    .replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "")
    .replace(/\s+(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*')/giu, "");
  if (!/^<svg\b[^>]*\bxmlns=/iu.test(cleaned)) {
    cleaned = cleaned.replace(/^<svg\b/iu, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return cleaned;
}

export function sanitizeMermaidSvg(raw: string): string {
  if (typeof DOMParser === "undefined") {
    return sanitizeSvgStringFallback(raw);
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(raw, "image/svg+xml");
  const svg = doc.querySelector("svg");
  if (!svg || doc.querySelector("parsererror")) {
    return sanitizeSvgStringFallback(raw);
  }
  for (const el of Array.from(svg.querySelectorAll("*"))) {
    if (blockedTags.has(el.localName.toLowerCase())) {
      el.remove();
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if ((name === "href" || name === "xlink:href" || name === "src") && unsafeUriPattern.test(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  for (const attr of Array.from(svg.attributes)) {
    const name = attr.name.toLowerCase();
    if (name.startsWith("on")) svg.removeAttribute(attr.name);
  }
  if (!svg.getAttribute("xmlns")) {
    svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  return new XMLSerializer().serializeToString(svg);
}

export async function renderMermaidSvg(source: string, theme: "dark" | "light"): Promise<string> {
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: theme === "dark" ? "dark" : "default",
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    fontFamily: 'Inter, "PingFang SC", "Noto Sans CJK SC", sans-serif',
  });
  const id = `entra-mermaid-${++mermaidCounter}`;
  try {
    const { svg } = await mermaid.render(id, source);
    return sanitizeMermaidSvg(svg);
  } finally {
    document.getElementById(`d${id}`)?.remove();
    document.getElementById(id)?.remove();
  }
}

export function svgDimensions(svgMarkup: string): { width: number; height: number } {
  const viewBox = /viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/iu.exec(svgMarkup);
  if (viewBox) {
    const w = Number(viewBox[1]);
    const h = Number(viewBox[2]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return { width: w, height: h };
  }
  const widthMatch = /\bwidth\s*=\s*["']([\d.]+)/iu.exec(svgMarkup);
  const heightMatch = /\bheight\s*=\s*["']([\d.]+)/iu.exec(svgMarkup);
  const w = widthMatch ? Number(widthMatch[1]) : 800;
  const h = heightMatch ? Number(heightMatch[1]) : 600;
  return {
    width: Number.isFinite(w) && w > 0 ? w : 800,
    height: Number.isFinite(h) && h > 0 ? h : 600,
  };
}

export async function svgToPngBlob(svgMarkup: string, backgroundColor: string): Promise<Blob> {
  const safeSvg = sanitizeMermaidSvg(svgMarkup);
  const { width, height } = svgDimensions(safeSvg);
  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D context is unavailable");

  const img = new Image();
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(safeSvg)}`;
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("Failed to rasterize SVG"));
    img.src = dataUrl;
  });

  context.fillStyle = backgroundColor;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(img, 0, 0, canvas.width, canvas.height);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Failed to encode PNG"));
    }, "image/png");
  });
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
