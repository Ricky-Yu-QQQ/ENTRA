---
name: "ENTRA — Grok-Style Obsidian Workspace"
description: "An obsidian-dark AI agent workspace pairing a single-header conversational flow with high-saturation bot identity anchors and subtle translucent borders."
---

## Overview

ENTRA is a multi-agent AI engineering workspace designed for calm focus and instant visual scanning. Drawing directly from Grok-bot's obsidian dark aesthetic, it replaces heavy browser-style tab chrome and dense flat boxes with a single floating pill header, generous vertical rhythm, and a suspended capsule input bar. High-saturation solid bot avatars act as crisp visual anchors against deep `#0B0B0C` and `#111112` surfaces.

## Colors

The palette pairs cool obsidian dark surfaces with high-saturation, mid-luminance system colors for bot avatars and active states. Subtle `rgba(255, 255, 255, 0.06)` hairline borders and top/bottom canvas gradient fades separate layers without harsh `#1E1E1E` blockiness.

- **Dual-Role Primary & Brand Gradient:** Functional `primary` remains Electric Blue (`#1D8CFF`) for text links, focus rings, toggles, and active states so small UI controls stay legible on dark surfaces. Warm Tangerine (`#FF6B1A`) serves as `brand-accent`, and the **Blue-to-Orange brand gradient** (`linear-gradient(135deg, #1D8CFF 0%, #FF6B1A 100%)`) is reserved for high-emphasis hero moments—the Personal Hub / Grok-Bot icon (`images/grok_bot_zoomed_rim_only.jpg`), primary CTA highlights, and active entry rings.
- Main and group Bot replies use reply bubbles by default while background workbenches sit directly on the chat canvas. The local `Bot 回复底色` preference toggles main/group reply bubbles while preserving user bubbles and workspace attribution.
- Show user messages as typed, including Markdown punctuation and line breaks. Preserve inline mentions, text selection and copying. Render Markdown for assistant replies.
- **Canvas & Surfaces:** Deep `#0B0B0C` sidebar, `#111112` main chat canvas, `#1B1B1E` elevated cards and floating input, optional `#1E1E20` bot reply bubbles, and `#232327` hover states.
- **Bot Avatar Palette:** Pure White (`#FFFFFF`), Coral Red (`#FF3B4E`), Tangerine (`#FF6B1A`), Amber Gold (`#FFB017`), Emerald (`#18C964`), Teal (`#14C6B4`), Electric Blue (`#1D8CFF`), Vivid Purple (`#9B6BFF`), and Hot Pink (`#FF3B9A`).
- **Selection Ring:** Selected bot avatars use a restrained `1px` translucent white ring (`rgba(255, 255, 255, 0.35)`) with a `2px` offset gap rather than a thick pure-white border.

```yaml
colors:
  primary: "#1D8CFF"
  on-primary: "#262626"
  brand-accent: "#FF6B1A"
  on-brand-accent: "#313131"
  user-bubble-purple: "#7845D7"
  on-user-bubble-purple: "#FFFFFF"
  user-bubble-blue: "#116DD2"
  on-user-bubble-blue: "#FFFFFF"
  surface: "#111112"
  on-surface: "#F2F2F4"
  surface-sidebar: "#0B0B0C"
  on-surface-sidebar: "#F2F2F4"
  surface-container: "#1B1B1E"
  on-surface-container: "#E5E5E7"
  surface-container-high: "#232327"
  on-surface-container-high: "#F2F2F4"
  surface-bot-reply: "#1E1E20"
  on-surface-bot-reply: "#E5E5E7"
  surface-active: "#1E1E21"
  on-surface-active: "#F2F2F4"
  text-secondary: "#8E8E93"
  text-muted: "#5C5C62"
  outline: "#38383D"
  outline-variant: "#262629"
  bot-white: "#FFFFFF"
  on-bot-white: "#111112"
  bot-red: "#FF3B4E"
  on-bot-red: "#222222"
  bot-orange: "#FF6B1A"
  on-bot-orange: "#313131"
  bot-amber: "#FFB017"
  on-bot-amber: "#111112"
  bot-emerald: "#18C964"
  on-bot-emerald: "#111112"
  bot-teal: "#14C6B4"
  on-bot-teal: "#111112"
  bot-blue: "#1D8CFF"
  on-bot-blue: "#262626"
  bot-purple: "#9B6BFF"
  on-bot-purple: "#222222"
  bot-pink: "#FF3B9A"
  on-bot-pink: "#272727"
  success: "#18C964"
  on-success: "#111112"
  warning: "#FFB017"
  on-warning: "#111112"
  error: "#FF3B4E"
  on-error: "#222222"
```

## Typography

**Inter** is used for all UI labels, conversation headers, and message bodies to maintain crisp legibility across English and CJK fallbacks (`PingFang SC`, `Noto Sans CJK SC`). **JetBrains Mono** renders commit hashes, branch names, and inline code references with `tabular-nums`.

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

A three-column desktop shell with a fixed `256px` left bot/thread sidebar, a fluid centered chat column (message stream and floating pill input share a `760px` max-width column with at least `16px` horizontal breathing room), and a `320px` collapsible right inspector drawer (`助手资料` / `后台任务`).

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

Hierarchy is conveyed through subtle tonal steps (`#0B0B0C` → `#111112` → `#1B1B1E` → `#232327`), `1px` translucent hairline borders (`rgba(255, 255, 255, 0.06)`), and soft top/bottom edge gradient fades (`#111112` to transparent) behind the sticky floating header pill and suspended input capsule. No heavy drop shadows or harsh solid gray borders.

- **Floating Settings Modal:** Settings open as a centered floating dialog (`max-w-5xl`, `bg-surface-container`, `border-white/10`, dimmed `bg-black/55 backdrop-blur-sm` scrim) over the 3-column workspace rather than replacing the full screen. The modal sidebar uses the settings entries in `packages/contracts/workbench.json` and adds `桌面更新` only in Tauri with no bottom-left workspace/version footer.
- **Usage Analytics & Heatmap:** Token usage views always break down all 5 metrics (`输入`, `缓存输入`, `输出`, `总 Token`, `缓存命中`) with `按助手`, `按助手会话`, and `按运行时` dimensions, paired with a full-width GitHub-style **square** (`2px` radius) daily activity heatmap and compact square `少/多` legend. Calculate cache hit rate from summed cached input and summed input. Ignore zero-token rows for availability. Show — for zero input or unreliable active counters.
- **Message Actions:** Message overflow menus stay focused on `创建分支` and `编辑` (omitting `委派` and `删除`), while attachments (files, images, videos) appear as dedicated structured blocks separate from code diff previews.

## Shapes

Generous, modern capsule and squircle radii: `24px` / `9999px` for the floating header pill, segmented tabs, and suspended input bar; `18px` for message bubbles (`6px` on consecutive grouped corners); `12px` for sidebar list items and inspector cards; `44px` circular or squircle containers for sidebar bot avatars; and a `24px` workspace icon with a `6px` radius beside the ENTRA wordmark.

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

Interactions are crisp and understated: hover and active state changes resolve in `120ms`, while drawer and popover transitions decelerate over `180ms`. Honor `prefers-reduced-motion` by disabling non-essential movement.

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

Direct, concise technical Chinese and English UI copy. Keep navigation labels, status indicators (`空闲`, `运行中`, `休眠中`), and action links (`打开工作区`, `查看发起消息`) brief and scannable. Use `tabular-nums` for counts, model versions, and timestamps.

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Avatar** → `@components/avatar.html` — `avatar-image`, `avatar-editable`
- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Card** → `@components/card.html` — `card-elevated`, `card-action`, `card-interactive`, `card-interactive-2`
- **Tabs** → `@components/tabs.html` — `tabs-horizontal`, `tabs-with-icon`


## Workspace interaction states

Use the shared workspace image in both themes. Settings follow `packages/contracts/workbench.json`. Desktop updates require Tauri. The group library remains reserved until a library view is available. A white field on white requires an outline or a #F7F7F8 fill.

Keep the keyboard focus ring on interactive controls. Use the same neutral focus border for chat and group composers. Empty send is muted, direct chat uses the assistant tone when enabled and group chat uses inverse fill. A stop glyph replaces the arrow during generation. Primary actions and retry use inverse pills. Errors use a tinted, outlined container with a single retry action. Small text uploads insert editable content. Supported image uploads show removable chips.
