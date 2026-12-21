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
