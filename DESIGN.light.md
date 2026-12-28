---
name: "ENTRA — Light Mode Workspace"
description: "A crisp daylight counterpart to ENTRA's obsidian workspace, pairing clean #FFFFFF and #F7F7F8 surfaces with white-eyed bot avatars, an inverted black monochrome bot, and optional #F2F2F4 reply bubbles."
---

## Overview

ENTRA Light Mode brings the calm, single-header multi-agent workspace into bright daylight. Drawing directly from the light-mode reference, it replaces dark `#0B0B0C` / `#111112` surfaces with `#F7F7F8` sidebar chrome and a pure `#FFFFFF` chat canvas, while keeping the floating pill header, generous vertical rhythm, and suspended capsule input bar.

## Colors

- **Light Surfaces:** Soft `#F7F7F8` sidebar, `#FFFFFF` main chat canvas and elevated cards, optional `#F2F2F4` bot reply bubbles, `#E5E5EA` active sidebar rows, and `#EBEBEF` hover states.
- **Dual-Role Primary & Brand Gradient:** Functional `primary` remains Electric Blue (`#1D8CFF`) for focus rings, toggles, and active accents, paired with `brand-accent` (`#FF6B1A`) and the Blue-to-Orange brand gradient for hero moments.
- **Bot Avatar Inversion & White Eyes Rule:** In Light Mode, **every** bot avatar uses **pure white (`#FFFFFF`) eyes**. The monochrome flagship bot (white in Dark Mode) inverts to a **pure black (`#111112`)** avatar with white eyes in Light Mode (`bot-mono`).
- **Bubble Contrast Guarantee:** Main and group Bot replies use `surface-bot-reply` (`#F2F2F4`) with dark `on-surface-bot-reply` (`#141416`) text by default, while background workbenches sit directly on the chat canvas. The `Bot 回复底色` toggle lets users switch main/group replies to the chat canvas without changing the bot's monochrome avatar color. User message pills use high-contrast dark charcoal (`#1C1C1E`) with crisp `#FFFFFF` text (or the matching Bot accent in direct chats).
- Show user messages as typed, including Markdown punctuation and line breaks. Preserve inline mentions, text selection and copying. Render Markdown for assistant replies.

```yaml
colors:
  primary: "#1D8CFF"
  on-primary: "#262626"
  brand-accent: "#FF6B1A"
  on-brand-accent: "#313131"
  user-bubble-dark: "#1C1C1E"
  on-user-bubble-dark: "#FFFFFF"
  user-bubble-purple: "#7845D7"
  on-user-bubble-purple: "#FFFFFF"
  user-bubble-blue: "#116DD2"
  on-user-bubble-blue: "#FFFFFF"
  surface: "#FFFFFF"
  on-surface: "#141416"
  surface-sidebar: "#F7F7F8"
  on-surface-sidebar: "#141416"
  surface-container: "#FFFFFF"
  on-surface-container: "#1C1C1E"
  surface-container-high: "#EBEBEF"
  on-surface-container-high: "#141416"
  surface-bot-reply: "#F2F2F4"
  on-surface-bot-reply: "#141416"
  surface-active: "#E5E5EA"
  on-surface-active: "#141416"
  text-secondary: "#6E6E73"
  text-muted: "#98989F"
  outline: "#C7C7CC"
  outline-variant: "#E5E5EA"
  bot-mono: "#111112"
  on-bot-mono: "#FFFFFF"
  bot-red: "#FF3B4E"
  on-bot-red: "#FFFFFF"
  bot-orange: "#FF6B1A"
  on-bot-orange: "#FFFFFF"
  bot-amber: "#FFB017"
  on-bot-amber: "#FFFFFF"
  bot-emerald: "#18C964"
  on-bot-emerald: "#FFFFFF"
  bot-teal: "#14C6B4"
  on-bot-teal: "#FFFFFF"
  bot-blue: "#1D8CFF"
  on-bot-blue: "#FFFFFF"
  bot-purple: "#9B6BFF"
  on-bot-purple: "#FFFFFF"
  bot-pink: "#FF3B9A"
  on-bot-pink: "#FFFFFF"
  success: "#18C964"
  on-success: "#111112"
  warning: "#FFB017"
  on-warning: "#111112"
  error: "#B42335"
  on-error: "#FFFFFF"
```

## Typography

**Inter** is used for all UI labels, conversation headers, and message bodies (`PingFang SC`, `Noto Sans CJK SC` fallback), paired with **JetBrains Mono** for branch names, file sizes, and inline code references with `tabular-nums`.

```yaml
typography:
  headline-md:
    fontFamily: "Inter"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: -0.2px
  title-md:
    fontFamily: "Inter"
    fontSize: 15px
    fontWeight: 600
    lineHeight: 20px
    letterSpacing: -0.1px
  body-md:
    fontFamily: "Inter"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 23px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Inter"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 19px
    letterSpacing: 0px
  label-lg:
    fontFamily: "Inter"
    fontSize: 14px
    fontWeight: 500
    lineHeight: 20px
    letterSpacing: 0px
  label-md:
    fontFamily: "Inter"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0px
  label-sm:
    fontFamily: "Inter"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0px
  mono-sm:
    fontFamily: "JetBrains Mono"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 18px
    letterSpacing: 0px
```

## Layout & Spacing

Identical three-column desktop shell (`256px` sidebar, fluid `760px` max-width chat stream, `320px` right inspector drawer) with soft white top/bottom edge gradient fades (`#FFFFFF` to transparent) behind the sticky floating header pill and suspended input capsule.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 12px
  gutter-lg: 16px
  gutter-xl: 20px
  section: 24px
  page-margin: 16px
```

## Elevation & Depth

Hierarchy relies on clean tonal contrast (`#F7F7F8` sidebar vs `#FFFFFF` canvas vs `#F2F2F4` reply bubbles), subtle `1px` `outline-variant` (`#E5E5EA`) borders, and soft diffused elevation shadows (`shadow-sm` / `shadow-md`) on floating pills, file attachment cards, and the suspended input bar.

## Shapes

Same capsule and squircle geometry as Dark Mode: `24px` / `9999px` for floating header pills and suspended input bars; `18px` for message bubbles (`6px` on grouped corners); `12px` for sidebar items and inspector cards; `44px` circular/squircle bot avatars; and `24px` rounded-square (`6px` radius) workspace icon at the bottom-left `ENTRA` entry.

```yaml
rounded:
  sm: 6px
  DEFAULT: 12px
  md: 16px
  lg: 18px
  xl: 24px
  full: 9999px
```

## Motion & Micro-interaction

Hover and active state transitions resolve in `120ms ease-out`, while drawer and popover transitions decelerate over `180ms`.

```yaml
motion:
  state-change:
    duration: 120ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 180ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
```

## Voice & Content Strategy

Direct, concise technical Chinese and English UI copy with `tabular-nums` for counts, model versions, and timestamps.

## Components

Shares the canonical structure from `@components/avatar.html`, `@components/button.html`, `@components/card.html`, and `@components/tabs.html`, adapted to Light Mode tokens.


## Workspace interaction states

Use the shared workspace image in both themes. Settings follow `packages/contracts/workbench.json`. Desktop updates require Tauri. The group library remains reserved until a library view is available. A white field on white requires an outline or a #F7F7F8 fill.

Keep the keyboard focus ring on interactive controls. Use the same neutral focus border for chat and group composers. Empty send is muted, direct chat uses the assistant tone when enabled and group chat uses inverse fill. A stop glyph replaces the arrow during generation. Primary actions and retry use inverse pills. Errors use a tinted, outlined container with a single retry action. Small text uploads insert editable content. Supported image uploads show removable chips.

## Markdown Rendering, Syntax Highlighting & File Chips

Light Mode mirrors the 4-level scanning hierarchy, syntax palette, and inline file chip specification with daylight contrast ratios. Both reply-bubble and borderless-canvas modes keep inline code capsules crisp without heavy fills.

### 4-Level Visual Hierarchy (Light)

- **L1 Body prose:** `#242428` (slightly softer than `#111112` so L2 anchors carry clear weight).
- **L2 Emphasis (`**bold**`, `h1`–`h4`):** `#111112` at weight `600` (`SemiBold`). Restrained heading scale: `h1` `1.26em`, `h2` `1.15em`, `h3` `1.06em`, `h4` `1em`.
- **L3 Inline code capsule (`` `code` ``):** text `#3B4C63`, fill `--md-code-bg: #E6EBF2` on reply bubbles or `--md-code-bg-canvas: #EEF1F6` on the borderless canvas / background workbenches, border `rgba(0, 0, 0, 0.07)`, `0.88em`, `1px 5px` padding, `5px` radius (`4dp` on Android), `tabular-nums`.
- **L4 Focal metrics (`` **`code`** ``):** text `#0E1116` at weight `600` (`SemiBold`), reusing L3 capsule fill and border so numeric deltas (e.g., `19.20 → 13.49`) pop cleanly.
- **Lists:** `20px` indent, `6px` top-level item gap, `4px` nested item gap, secondary text marker color (`--text-secondary`), `•` (level 1) / `◦` (level 2+).

```yaml
markdown-light:
  body: "#242428"
  strong: "#111112"
  code-text: "#3B4C63"
  strong-code-text: "#0E1116"
  md-code-bg: "#E6EBF2"
  md-code-bg-canvas: "#EEF1F6"
  code-border: "rgba(0, 0, 0, 0.07)"
  code-block-bg: "#F5F6F8"
```

### Syntax Highlighting Tokens (Light)

Shared 8-color daylight token contract across desktop (`highlight.js/lib/core`, ~25 languages, `20 KB` plain-text fallback, `html: false`) and Android (`CodeSyntaxHighlighter.kt`, pure Kotlin single-pass lexer, `12,000` char plain-text fallback, `>= 600` char collapse toggle).

```yaml
syntax-light:
  background: "#F5F6F8"
  keyword: "#7C3AED"
  string: "#1B7A43"
  number-literal: "#B45309"
  function-title: "#1A64B8"
  type-class: "#0E7490"
  attr-property: "#9A5B13"
  comment: "#6B7280" # italic
  addition: "#166534" # diff +
  deletion: "#B91C1C" # diff -
```

### Inline File Link Chips & Line-Number Anchors

- Render `.message-file-link` (`#1A64B8`, no default underline, subtle hover tint) and `.markdown-file-reference` (`#525C6C`, click copies path) inline with a leading `14px` category-colored icon (`aria-hidden="true"` on web) so chips wrap naturally on narrow viewports.
- Support RFC 8089 `file:///` links with GitHub-style line anchors `#L10`, `#L10-L20`, and `#L10-20`. Validate and strip only the trailing `#L\d+(?:-L?\d+)?` anchor before resolving the file; reject `?` queries, other `#` fragments, `\`, `%2f`, `%5c`, `..`, and control characters, keeping hidden-directory and workspace-boundary `403` guards intact.
- Clicking a file chip opens the unified RightPane preview workspace, highlighting the targeted line range and scrolling it into view. On `403` / `404` responses, display the specific denial/missing reason alongside a one-click `复制路径` action.

```yaml
file-chips-light:
  message-file-link: "#1A64B8"
  markdown-file-reference: "#525C6C"
  image: "#7C3AED"
  video: "#2563EB"
  audio: "#0891B2"
  data: "#B45309" # json / yaml / yml / toml / csv / xml
  markdown-doc: "#1A64B8"
  pdf: "#DC2626"
  source-fallback: "#4338CA" # per-language tint for ts/js/py/kt/rs/go/java/swift/c/sh/css/sql
  document-fallback: "#6B7280"
```

## Unified RightPane Preview Workspace (Light)

Light Mode mirrors the single-slot RightPane preview workspace, responsive geometry, keyboard isolation, and viewer security invariants using daylight surface and contrast tokens.

- **Surfaces & Chrome:** Preview pane uses `#FFFFFF` (`--bg-canvas`) with `#F7F7F8` (`--bg-sidebar`) header/toolbars and `#E5E5EA` hairline dividers (`--border-subtle`). Image and SVG checkerboard stages use `--preview-checker-a: #F3F3F6` and `--preview-checker-b: #E9E9EE`; PDF canvases and sandboxed HTML frames stay on crisp `#FFFFFF` sheets with soft diffused shadow (`--popup-shadow`).
- **Viewers & Contrast:** Code, Diff, JSON, CSV/TSV, Markdown, Mermaid, and Web Reader articles reuse the daylight 4-level hierarchy and syntax/diff palette (`--hl-addition: #166534`, `--hl-deletion: #B91C1C`, `--md-line-highlight-bar: #1A64B8`). Sticky CSV/TSV headers sit on solid `#F7F7F8` to avoid bleed-through while scrolling. In-pane search active highlights keep dark `#111112` ink on `--warning` fill for legibility.
- **Security Parity:** SVG graphics render exclusively via sanitized `blob:` URLs inside `<img>`; local PDFs use the bundled `pdfjs-dist` `.mjs` worker (`isEvalSupported: false`, zero CDN); video/audio stream via HTTP Range (`entra-media://` in Tauri, same-origin in browser) without base64 `data:` URLs; HTML and `localhost` previews stay locked inside `<iframe sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer">`; Web Reader keeps `html: false` and surfaces clear external-browser recovery states.

```yaml
preview-light:
  checker-a: "#F3F3F6"
  checker-b: "#E9E9EE"
  surface-stage: "#F5F6F8"
  line-highlight-bg: "rgba(26, 100, 184, 0.10)"
  line-highlight-bar: "#1A64B8"
```
