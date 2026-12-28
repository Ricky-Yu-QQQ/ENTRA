import { Show, createSignal, onCleanup } from "solid-js";
import { Check, Copy, ExternalLink, Globe, RefreshCw } from "../icons";
import { t } from "../preferences";
import { copyText } from "../ui";
import { ArticleMarkdownView } from "./markdown-viewer";
import type { PreviewEntry, PreviewViewerContext, PreviewViewerPlugin } from "./types";
import { isSafeHttpUrl, openExternalUrl } from "./web-utils";

const errorCopyTable: Record<string, readonly [string, string, string, string]> = {
  login_required: [
    "需要登录才能阅读",
    "Sign-in required",
    "该网页要求账号登录验证，无法直接抽取正文，请在外部浏览器中打开。",
    "This page requires signing in. Open it in your external browser to read it.",
  ],
  anti_bot_blocked: [
    "站点拦截了自动读取",
    "Blocked by anti-bot protection",
    "目标站点返回了人机验证或访问拦截页面，请在外部浏览器中打开。",
    "The site returned a challenge or access block page. Open it in your external browser.",
  ],
  unextractable_content: [
    "无法提取正文内容",
    "Could not extract article",
    "该页面缺少可识别的正文结构（可能为交互式应用或纯脚本页面），请在外部浏览器中打开。",
    "No readable article structure was found. Open it in your external browser.",
  ],
  blocked_address: [
    "已阻止访问该地址",
    "Address blocked",
    "出于安全策略，阅读模式仅允许访问公网 HTTP(S) 页面，禁止内网或保留地址。",
    "Reader mode blocks private, loopback, and reserved network addresses.",
  ],
  unsupported_content_type: [
    "不支持的内容类型",
    "Unsupported content type",
    "该链接返回的不是网页或纯文本内容，请在外部浏览器中打开。",
    "This URL did not return HTML or readable text.",
  ],
  response_too_large: [
    "页面体积过大",
    "Page too large",
    "目标网页响应超出阅读模式大小上限，请在外部浏览器中打开。",
    "The response exceeded the reader mode size limit.",
  ],
  timeout: [
    "网页读取超时",
    "Request timed out",
    "连接目标站点超时，你可以重试或直接在外部浏览器中打开。",
    "Timed out waiting for the site. Retry or open in your external browser.",
  ],
  too_many_redirects: [
    "重定向次数过多",
    "Too many redirects",
    "目标链接发生过多跳转，无法完成读取。",
    "The URL redirected too many times.",
  ],
  too_many_requests: [
    "并发读取已满",
    "Too many requests",
    "当前正在读取的网页过多，请稍后重试。",
    "Too many web reader requests are running. Please retry shortly.",
  ],
  invalid_url: [
    "无效的网页链接",
    "Invalid URL",
    "仅支持合法的 http:// 或 https:// 链接。",
    "Only valid http:// or https:// links are supported.",
  ],
};

const defaultErrorCopy: readonly [string, string, string, string] = [
  "网页读取失败",
  "Failed to read web page",
  "暂时无法获取该页面内容，你可以重试或在外部浏览器中打开。",
  "Could not load the page. Retry or open it in your external browser.",
];

export function webReaderErrorCopy(code?: string): { title: string; detail: string } {
  const row = (code && Object.hasOwn(errorCopyTable, code) ? errorCopyTable[code] : undefined) ?? defaultErrorCopy;
  return { title: t(row[0], row[1]), detail: t(row[2], row[3]) };
}

export function WebReaderErrorView(p: {
  entry: PreviewEntry;
  error: { message: string; status?: number; code?: string; finalUrl?: string };
  retry(): void;
  report(error: unknown): void;
}) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => { if (timer) clearTimeout(timer); });

  const copyInfo = () => webReaderErrorCopy(p.error.code);
  const targetUrl = () => p.error.finalUrl ?? p.entry.sourceUrl ?? "";
  const canOpen = () => isSafeHttpUrl(targetUrl());

  function copyLink() {
    void copyText(targetUrl()).then(() => {
      if (timer) clearTimeout(timer);
      setCopied(true);
      timer = setTimeout(() => setCopied(false), 1500);
    }, p.report);
  }

  return (
    <div class="preview-web-error" data-web-reader-error={p.error.code || "fetch_failed"} role="alert">
      <div class="preview-web-error-icon" aria-hidden="true">
        <Globe size={24} />
      </div>
      <h3>{copyInfo().title}</h3>
      <p class="preview-web-error-detail">{copyInfo().detail}</p>
      <Show when={targetUrl()}>
        <code class="preview-web-error-url">{targetUrl()}</code>
      </Show>
      <div class="preview-web-error-actions">
        <Show when={canOpen()}>
          <a
            class="primary preview-web-external-btn"
            href={targetUrl()}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              event.preventDefault();
              openExternalUrl(targetUrl(), p.report);
            }}
          >
            <ExternalLink size={14} aria-hidden="true" />
            <span>{t("在外部浏览器打开", "Open in external browser")}</span>
          </a>
        </Show>
        <Show when={p.error.code !== "blocked_address" && p.error.code !== "invalid_url"}>
          <button type="button" onClick={p.retry}>
            <RefreshCw size={14} aria-hidden="true" />
            <span>{t("重试", "Retry")}</span>
          </button>
        </Show>
        <Show when={targetUrl()}>
          <button type="button" onClick={copyLink}>
            <Show when={copied()} fallback={<Copy size={14} aria-hidden="true" />}>
              <Check size={14} aria-hidden="true" />
            </Show>
            <span>{copied() ? t("已复制", "Copied") : t("复制链接", "Copy link")}</span>
          </button>
        </Show>
      </div>
    </div>
  );
}

function WebReaderViewerContent(p: { ctx: PreviewViewerContext }) {
  const article = () => p.ctx.loaded.article!;
  const hostname = () => {
    try {
      return new URL(article().finalUrl).hostname;
    } catch {
      return article().finalUrl;
    }
  };
  const openOriginal = (event: MouseEvent) => {
    event.preventDefault();
    openExternalUrl(article().finalUrl, p.ctx.report);
  };

  return (
    <ArticleMarkdownView
      ctx={p.ctx}
      text={article().markdown}
      sourceName={`${hostname()}.md`}
      renderedLabel={t("阅读", "Reader")}
      copyLabel={t("复制正文", "Copy article")}
      extraMeta={article().siteName || hostname()}
      tocAriaLabel={t("文章目录", "Article contents")}
      header={
        <div class="preview-web-header">
          <h1 class="preview-web-title">{article().title}</h1>
          <div class="preview-web-meta">
            <Show when={article().siteName}>
              {(site) => <span class="right-pane-pill">{site()}</span>}
            </Show>
            <Show when={article().byline}>
              {(author) => <span class="right-pane-pill">{author()}</span>}
            </Show>
            <span class="right-pane-pill right-pane-mono">{hostname()}</span>
            <a
              class="preview-web-source-link"
              href={article().finalUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={openOriginal}
            >
              <ExternalLink size={12} aria-hidden="true" />
              <span>{t("查看原文", "View original")}</span>
            </a>
          </div>
          <Show when={article().truncated}>
            <div class="preview-notice-banner preview-web-truncated" role="status">
              {t("原文较长，已截断展示部分正文。", "This article was truncated due to length.")}{" "}
              <a
                href={article().finalUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={openOriginal}
              >
                {t("在外部浏览器查看完整内容", "Read full page in external browser")}
              </a>
            </div>
          </Show>
        </div>
      }
    />
  );
}

export const webReaderViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-web-reader",
  mode: "web",
  widthGroup: "web",
  priority: 110,
  matches: (entry, loaded) => entry.source === "web" && entry.webKind === "reader" && Boolean(loaded?.article),
  render: (ctx) => <WebReaderViewerContent ctx={ctx} />,
};
