---
name: "ENTRA Android — Mobile UI Design System"
description: "Mobile-first 390px design system for ENTRA Android, unifying Dark (#111112) and Light (#FFFFFF / #F7F7F8) modes with divider-free lists, single-bot workbench switching, top/bottom floating gradient scrims, and hierarchical drill-down settings."
---

## Overview

ENTRA Android adapts the 3-column desktop workspace into a focused, single-column `390px` mobile architecture. The native Compose client uses corresponding dp sizes and respects Android system insets and font scaling. The mobile layout uses divider-free lists, floating capsule headers with gradient scrims, and single-Bot workbench switching.

## Mobile Architecture & Navigation

- **Launch and pairing:** Use the desktop workspace icon and wordmark in both themes. The launch screen centers the 96dp mark and places the wordmark near the bottom. Pairing uses an 80dp mark above the two 48dp scan and paste actions. Android system insets apply to both screens.

- **Root Destination (助手列表):** Divider-free seamless list (`40px` bot avatars, no row hairlines, no filter chips). Top-left displays the shared desktop workspace icon and `ENTRA` wordmark, top-right holds only `+` (New Bot), and the bottom dock pairs the `Search` bar with the `Settings` icon.
- **Conversation Canvas (主对话 / 群聊 / 子对话 / 单个工作区对话):** Edge-to-edge scrolling message stream framed by absolute floating top/bottom gradient fade scrims (`pb-12`), a centered floating header pill (tap to open the Bot inspector or the group members panel), a `···` (`more_horiz`) action on the top-right that opens a **top-right anchored popover menu** directly beneath the button for immediate thumb reach, and a suspended capsule composer. Single-workspace chats keep the Bot pill at top and show the workspace title + running ring directly beneath it.
- **Single-Bot Workbench (工作台):** Scoped strictly to one Bot—shows the Bot's avatar + name (`主聊天`), followed by single-line background workbenches and archived items without dividers or per-row icons. Icons (`account_tree` / `inventory_2`) sit on section headers, while row states appear on the right: spinning blue ring (running), emerald dot (unviewed), clean (viewed), and muted gray text (archived). Tapping `+ 新建` creates an empty workspace and opens it as soon as the daemon confirms creation. Back from a workspace opens this list.
- **Host-Bound Inspector (助手详情):** Preserves host binding (`所在主机`), active workbench shortcut, default model, and capability rows (`工作目录`、`目标`、`任务`、`自动化`、`记忆与整理`、`技能与指令`).
- **Tasks and goals:** Show the assistant, counts by status, and compact selectable rows. The selected row expands a detail card below the list. Task progress comes from plan steps. Keep additions and changes separate from progress and show final replies and deliverables. Goal details link to tasks and automations and list recorded results.
- **Automations:** Each card shows the owning assistant, instructions, schedule, next run, an enable switch and a direct link to run history.
- **Hierarchical Settings (设置):** Two-level drill-down list (`外观`、`设备与配对`、`用量`、`A2UI 组件图鉴`、`更新与守护进程`). Desktop-only CLI runtime management (`运行时`) is intentionally excluded on mobile.

## Dual-Mode Color System

Mobile shares the exact semantic token contract across Dark Mode (`#111112` surface, `#0B0B0C` sidebar) and Light Mode (`#FFFFFF` surface, `#F7F7F8` sidebar).

### Bot Avatar & Bubble Polarity
- Main and group Bot replies use the reply bubbles described below by default for both streaming and saved messages. Disabling `Bot 回复底色` switches replies to the chat canvas, and background workbenches always stay on the chat canvas.
- Show user messages as typed, including Markdown punctuation and line breaks. Preserve inline mentions, text selection and copying. Render Markdown for assistant replies.
- **Dark Mode:** Flagship monochrome bot uses pure white (`#FFFFFF`) with black eyes; all bot reply bubbles use `#1E1E20` with light text. User bubbles use `#494D59` with `#F2F2F4` text.
- **Light Mode:** Flagship monochrome bot inverts to pure black (`#111112`) with white eyes (`bot-mono`), and **every** colored bot uses white eyes; all bot reply bubbles use `#F2F2F4` with `#141416` dark text. User bubbles use `#1C1C1E` with `#FFFFFF` text.

```yaml
colors:
  primary: "#1D8CFF"
  on-primary: "#111112"
  dark-surface: "#111112"
  dark-surface-sidebar: "#0B0B0C"
  dark-surface-container: "#1B1B1E"
  dark-surface-bot-reply: "#1E1E20"
  dark-on-surface: "#F2F2F4"
  light-surface: "#FFFFFF"
  light-surface-sidebar: "#F7F7F8"
  light-surface-container: "#FFFFFF"
  light-surface-bot-reply: "#F2F2F4"
  light-on-surface: "#141416"
  light-bot-mono: "#111112"
  bot-emerald: "#18C964"
  bot-blue: "#1D8CFF"
  bot-red: "#FF3B4E"
  bot-amber: "#FFB017"
  bot-purple: "#9B6BFF"
```

## Typography & Density

Uses **Inter** (`PingFang SC`, `Noto Sans CJK SC` fallback) for UI and body copy, and **JetBrains Mono** with `tabular-nums` for counts, versions, and timestamps.

```yaml
typography:
  headline-md-mobile:
    fontFamily: "Inter"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 24px
  title-md-mobile:
    fontFamily: "Inter"
    fontSize: 15px
    fontWeight: 600
    lineHeight: 20px
  body-md-mobile:
    fontFamily: "Inter"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 22px
  label-md-mobile:
    fontFamily: "Inter"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
  label-sm-mobile:
    fontFamily: "Inter"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
  mono-sm-mobile:
    fontFamily: "JetBrains Mono"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 18px
```

## Spacing & Shapes

Compact `8px`–`12px` list padding (`py-2.5 px-gutter-sm`), divider-free seamless rows with `rounded-lg` hover states, `9999px` capsules for floating headers and inputs, and `18px` rounded message bubbles.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 12px
  gutter-lg: 16px
  gutter-xl: 20px
rounded:
  sm: 6px
  DEFAULT: 12px
  lg: 18px
  xl: 24px
  full: 9999px
```

## Motion

State changes resolve in `120ms ease-out`; anchored popover menus, sheets, and drill-down transitions use `180ms cubic-bezier(0.2, 0, 0, 1)`.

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

## Interaction and contrast

- The home canvas uses surface and the drawer uses sidebar. Home and workbench lists are divider-free. Grouped property cards may separate adjacent controls. Settings and forms use leading titles. Conversation and task headers keep a centered title with balanced actions.
- Use inverse pills for primary actions, neutral secondary actions and explicit confirmation for removal. Keep primary #1D8CFF for selected theme borders, check marks and active appearance switches. Use onSurface for small secondary button labels. Compose primary actions use white on #111112 in light mode and the reverse in dark mode. Use #FF596A or #B42335 for destructive text (dark or light), #381D23 / #FFECEE for error containers and #FFC4CA / #861B2B for their labels. Retry uses an inverse pill inside a 14dp error card with a 1dp red outline at 45% opacity and 12dp horizontal / 8dp vertical padding. Reserve amber for warnings and green for successful status with a text label.
- Use #98989E / #6E6E73 for secondary text, #38383D / #C7C7CC for outlines and #2A2A2E / #E5E5EA for separators. Fields use a 14dp radius and a visible boundary on white. Dialogs respect the keyboard and system bars. Model selection is centered and uses themed runtime icons.
- A disabled send control uses a muted surface. Ready and pending controls use inverse fill with arrow, spinner or stop glyph. Focus uses a neutral border. Show a progress indicator during reads, a labeled empty card for successful empty responses and an inline retry for failures. Only display metrics after data loads.
- GitHub grants live under connectors in the drawer. CLI setup and account quota management stay on desktop. Mobile groups memory with consolidation and skills with instructions. The group library entry is reserved. A group name may be generated from the selected assistants.

## Components

- **Icon sources:** The app launcher, workspace mark, and wordmark use the existing desktop assets. Use desktop Kubai Line glyphs for shared controls and the matching dark and light runtime marks for the model picker.

- **Seamless List Row:** Divider-free full-width row with `40px` bot avatar, title + timestamp, and single-line preview (or single-line workbench title + right-side status indicator).
- **Floating Header Pill:** Translucent `40px` capsule centered in the absolute top gradient fade scrim, paired with `arrow_back` on the left and `more_horiz` (`···`) on the right.
- **Top-Right Anchored Popover Menu:** `264px` translucent floating menu anchored directly beneath the top-right `···` button (`切换工作台`、`新建后台工作台`、`模型与推理强度`、`工作区与能力`、`归档当前工作台`).
- **Suspended Composer:** Rounded `24px` bottom input bar with `+` attachment button, voice input, and circular send action.
- **Group conversation:** The dark theme uses each colored Bot’s avatar accent on its author label and inline names. The light theme uses the conversation foreground for names and underlines inline names with their Bot accent. Monochrome author labels use secondary text.
- **Group members:** Tap the avatar and group title in the group header to open the members panel directly below the header. The panel uses an 8dp backdrop blur on Android 12 and later with a black scrim at 60% in dark and 35% in light. The close button is the sole control on the overview heading. The count reflects listed assistants. A neutral removal action opens a confirmation dialog with the member name and a destructive confirmation. The add row opens a searchable list of available members in the same panel. Search filters by any part of an assistant’s name and ignores case. Assistants already in the group are excluded. The conversation’s more menu opens group details.
- **Drill-Down Settings Group:** Rounded `12px` grouped container with chevron navigation to Level-2 subpages.

- **Usage:** The 7, 30 (default), 90 and 365 day filters change totals and breakdowns. Keep an independent 365-day UTC calendar ending immediately before the exclusive API end. Reuse the annual report for the 365-day totals. Use 2dp corners, neutral empty cells and four #18C964 steps at 25%, 50%, 75% and 100% opacity by fraction of the daily peak. Show a matching 少 / 多 legend. Cache hit rate uses #18C964 on dark surfaces and #08763B on light surfaces. Use the activity waveform for empty usage and sparkles for skills.

- **Goals:** Use a blue pill for active goals. Reserve running indicators for active tasks. Use an 18sp title, 15sp section headings, 14sp body and an outlined edit pill with a pencil icon.

## Markdown Hierarchy, Syntax Highlighting & File Chips

Mobile mirrors the desktop 4-level Markdown hierarchy, 8-color syntax palette, and file-link chip specification using pure Kotlin and Compose drawing without heavy third-party highlighters.

### 4-Level Hierarchy & Lists

- **L1 Body prose:** `#DDDDE1` (dark) / `#242428` (light).
- **L2 Emphasis (`**bold**`, `h1`–`h4`):** `#FFFFFF` (dark) / `#111112` (light), `SemiBold` (`600`). Heading scale: `h1` `1.26em`, `h2` `1.15em`, `h3` `1.06em`, `h4` `1em`.
- **L3 Inline code capsule (`` `code` ``):** dark text `#A6B5C9`, fill `#25262B` on bubbles / `#1D1F24` on canvas, border `white/7%`; light text `#3B4C63`, fill `#E6EBF2` on bubbles / `#EEF1F6` on canvas, border `black/7%`. Rendered via `drawBehind` `4dp` rounded capsules with `1dp` border, `0.88em`, `tabular-nums`.
- **L4 Focal metrics (`` **`code`** ``):** recursive `inStrong` flag distinguishes bold inline code with `#FFFFFF` (dark) / `#0E1116` (light), `SemiBold` (`600`), reusing the L3 capsule fill and border.
- **Nested lists:** level-1 bullet `•`, level-2+ bullet `◦`, vertical spacing `6dp` (top-level) / `4dp` (nested), markers rendered in secondary text color (`onSurfaceVariant`).

```yaml
markdown-mobile:
  dark-body: "#DDDDE1"
  dark-strong: "#FFFFFF"
  dark-code-text: "#A6B5C9"
  dark-strong-code-text: "#FFFFFF"
  dark-md-code-bg: "#25262B"
  dark-md-code-bg-canvas: "#1D1F24"
  dark-code-border: "rgba(255, 255, 255, 0.07)"
  light-body: "#242428"
  light-strong: "#111112"
  light-code-text: "#3B4C63"
  light-strong-code-text: "#0E1116"
  light-md-code-bg: "#E6EBF2"
  light-md-code-bg-canvas: "#EEF1F6"
  light-code-border: "rgba(0, 0, 0, 0.07)"
```

### Pure Kotlin Code Highlighting (`CodeSyntaxHighlighter.kt`)

- Single-pass lexical scanner supporting ~28 common languages and aliases, zero external highlighting dependencies.
- Results cached with `remember`; unknown languages or blocks exceeding `12,000` chars safely degrade to plain text.
- Preserves existing `>= 600` char code-block collapse (`展开` / `收起`) and adds header language label + `复制` / `已复制` feedback.

```yaml
syntax-mobile:
  dark-bg: "#141518"
  light-bg: "#F5F6F8"
  keyword: ["#C792EA", "#7C3AED"]
  string: ["#8FD19E", "#1B7A43"]
  number-literal: ["#F0B27A", "#B45309"]
  function-title: ["#8AB4F8", "#1A64B8"]
  type-class: ["#7DD3C8", "#0E7490"]
  attr-property: ["#E6C07B", "#9A5B13"]
  comment-italic: ["#7F8694", "#6B7280"]
  addition-diff: ["#7CE38B", "#166534"]
  deletion-diff: ["#F48771", "#B91C1C"]
```

### File Chips, Line-Number Anchors & Preview Dialog

- Inline `14dp` category-colored glyphs drawn via Compose `Canvas` inside `InlineTextContent` (previewable `file:///` and `/...` links use `#8AB4F8` dark / `#1A64B8` light; relative `./...` references use `#9DA7B8` dark / `#525C6C` light and copy path on tap).
- Category colors match desktop: image `#C084FC` / `#7C3AED`, video `#60A5FA` / `#2563EB`, audio `#22D3EE` / `#0891B2`, data (`json`/`yaml`/`yml`/`toml`/`csv`/`xml`) `#FBBF24` / `#B45309`, Markdown/doc `#8AB4F8` / `#1A64B8`, PDF `#F87171` / `#DC2626`, source files by language, fallback document `#9CA3AF` / `#6B7280`.
- Strictly parses and strips trailing `#L10`, `#L10-L20`, `#L10-20` anchors while rejecting `?`, invalid `#` fragments, `\`, `%2f`, `%5c`, `..`, and control characters.
- Preview requests use `POST /api/message-files` (with `inline: false`) or `POST /api/message-files/streams` for Range-streamed audio/video, highlight source files via `CodeSyntaxHighlighter`, scroll to and highlight the requested line range, and show clear `403` / `404` / `413` error cards with an inverse-pill `复制路径` action.

## Full-Screen Preview, Streaming Media & Web Reader

Mobile intentionally avoids a desktop right-side split preview pane. Images, attachments, message files, streaming audio/video, and external web articles all share a unified full-screen preview container (`FullScreenPreviewContainer`) that respects system bars and supports header drag-down dismissal.

### Lifecycle & Cancellation Boundaries

- Closing a preview or switching conversations (`remember(chat)`) unmounts the active preview immediately, pauses and releases any active `MediaPlayer`, detaches `TextureView` `Surface`, aborts in-flight OkHttp calls via `awaitCancellable()` / `cancel()`, and sends a best-effort `DELETE /api/message-files/streams/:id` cleanup for temporary streams.
- App pause (`Lifecycle.Event.ON_PAUSE`) pauses active media playback immediately.

### Enhanced Image Viewer

- Low-contrast transparency checkerboard behind raster images and safe SVG previews: dark `#1A1A1E` / `#232329`, light `#F0F0F3` / `#E4E4E9` (`12dp` tiles).
- Two-finger pinch zoom (`1x`–`8x`), double-tap smooth zoom (`1x` ↔ `2.5x` toward tap focal point), clamped drag panning recalculated across `0°` / `90°` / `180°` / `270°` rotations, smooth `180ms` ±90° rotation controls, and fit-to-window reset.
- Multi-image attachments use `HorizontalPager`; single-finger horizontal swipes page naturally at `1x` zoom and lock to panning once zoomed in (`> 1.01x`).

### Structured, Code & Safe SVG Preview

- Reuses the `#374` 4-level Markdown hierarchy, 8-color syntax palette, `JetBrains Mono` `tabular-nums` line-number gutter, and line-anchor auto-scroll/highlight.
- **Markdown:** `渲染` / `源码` toggle (defaults to `源码` when a `#L` line anchor is present).
- **Code / Text:** Syntax highlighting, line numbers, soft-wrap / horizontal-scroll toggle, and one-tap copy (`复制` / `已复制`).
- **Diff / Patch:** Line-numbered unified diff view with addition (`#7CE38B` / `#166534`), deletion (`#F48771` / `#B91C1C`), hunk, and header tinting.
- **JSON / NDJSON:** `格式化` (2-space indented with key/item/line summary) / `源码` toggle with safe fallback for oversized (`> 200k` chars) or non-standard JSONC files.
- **CSV / TSV:** RFC-4180 `表格` (row-numbered horizontally scrollable grid, capped at 500 rows × 50 cols with truncation notice) / `源码` toggle.
- **SVG:** `安全预览` / `源码` toggle. Rendered via a pure-Kotlin zero-DTD XML parser onto Compose `Canvas` over the checkerboard with zoom/pan/rotation.

### Range-Streaming Audio & Video

- Audio and video attachments/files stream directly through the authenticated Tailnet-aware `OkHttpClient` via `GET / HEAD /api/artifacts/:id` (or `/api/message-files/streams/:id` with `404` fallback to `POST /api/message-files` artifact IDs), using `Accept-Ranges: bytes`, `206 Partial Content`, and `416` EOF handling through `MediaDataSource` with a bounded 256 KiB × 12 chunk LRU cache (~3 MiB RAM cap). Large media files are never buffered as base64 in memory.
- Provides play/pause, scrubbing `Slider` with independent drag state, `-10s` / `+10s` seek (using `SEEK_CLOSEST` on Android 8+), mute toggle, `tabular-nums` timestamps, and clear error cards with retry and fallback actions (`外部应用打开`, `分享`, `保存文件`).

### External Web Reader Mode

- Tapping external `http(s)://` links (including Markdown links and bare URLs with trailing punctuation stripped, excluding credentialed or non-HTTP schemes) opens `WebReaderSheet` calling `POST /api/web-reader` with device Bearer auth.
- Renders extracted article content natively via `MessageText` (title, `siteName`, `byline`, selectable `finalUrl`, amber truncation notice when `truncated: true`, and in-sheet back navigation history).
- Covers all server failure codes (`invalid_url`, `blocked_address`, `response_too_large`, `login_required`, `anti_bot_blocked`, `unsupported_content_type`, `unextractable_content`, `too_many_requests`, `too_many_redirects`, `fetch_failed`, `timeout`) plus `404`/offline inside a `14dp` error card with clear Chinese explanations, retry, and a one-tap inverse-pill `在外部浏览器打开` button.

### Security Boundaries

- **SVG safety:** No `WebView` and no JavaScript execution. `<!DOCTYPE>` / `<!ENTITY>` / processing instructions are ignored (eliminating XXE). Active/external tags (`script`, `foreignObject`, `iframe`, `object`, `embed`, `applet`, `style`, SMIL animation tags, `handler`, `listener`, media tags), all `on*` event attributes, non-local `href` / `xlink:href` / `src` / `action` URLs, and dangerous inline `style` expressions (`url(...)`, `expression(...)`, `javascript:`, `@import`) are stripped and flagged with an amber notice banner.
- **Web Reader safety:** Never loads or executes raw HTML or remote scripts; only sanitized server-extracted Markdown is rendered natively. External browser launch validates `http`/`https` without embedded credentials.
- **External open & share:** Streams files to app-private `cacheDir/preview-share/` and grants scoped read-only `content://` URIs via `FileProvider` (`FLAG_GRANT_READ_URI_PERMISSION`), never passing device Bearer tokens to external apps.

```yaml
preview-mobile:
  dark-checker-a: "#1A1A1E"
  dark-checker-b: "#232329"
  light-checker-a: "#F0F0F3"
  light-checker-b: "#E4E4E9"
  media-chunk-bytes: 262144
  media-cache-chunks: 12
  csv-max-rows: 500
  csv-max-cols: 50
  svg-max-nodes: 2000
  svg-max-depth: 64
```
