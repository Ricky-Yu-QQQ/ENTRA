---
name: "ENTRA Android — Mobile UI Design System"
description: "Mobile-first 390px design system for ENTRA Android, unifying Dark (#111112) and Light (#FFFFFF / #F7F7F8) modes with compact flat lists, single-bot workbench switching, and hierarchical drill-down settings."
---

## Overview

ENTRA Android adapts the three-column [dark](DESIGN.md) and [light](DESIGN.light.md) desktop workspace to a single column at the 390px reference width. The native Compose client uses corresponding dp sizes and respects Android system insets and font scaling.

## Mobile Architecture & Navigation

- **助手列表** uses flat rows, 1px dividers, 40px Bot avatars, a search capsule and filter chips. The bottom dock uses the desktop ENTRA workspace icon and wordmark alongside Settings.
- **主对话 / 群聊 / 子对话** use an edge-to-edge transcript, gradient scrims and a suspended capsule composer. The centered pill opens assistant details or group members.
- **工作台** groups the selected Bot’s main chat, background workbenches and archived workbenches into flat rows.
- **助手工作区** shows the host binding, current workbench, default model, attachments and capabilities (工作目录、任务与自动化、记忆与整理、技能与指令).
- **设置** has one index and four subpages (外观、设备与配对、用量、更新与守护进程). Choose a Bot’s model in its inspector or conversation header.

## Dual-Mode Color System

Dark mode uses `#111112` for the canvas and `#18181B` for secondary surfaces. Light mode uses `#FFFFFF` and `#F7F7F8` for the same roles.

### Bot Avatars and Message Bubbles

- **Dark mode** uses a white monochrome Bot with black eyes and `#1B1B1E` Bot reply bubbles with light text.
- **Light mode** uses a `#111112` monochrome Bot and white eyes on every Bot. Bot reply bubbles pair `#F2F2F4` with `#141416` text. User bubbles pair `#1C1C1E` with `#FFFFFF` text.

```yaml
colors:
  primary: "#1D8CFF"
  on-primary: "#FFFFFF"
  dark-surface: "#111112"
  dark-surface-sidebar: "#18181B"
  dark-surface-container: "#1E1E22"
  dark-surface-bot-reply: "#1B1B1E"
  dark-on-surface: "#F4F4F5"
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

List rows use 8–12px padding and 1px dividers. Floating headers are capsules, composers use a 24px radius, and message bubbles use an 18px radius.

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

The reference specifies `120ms ease-out` for state changes and `180ms cubic-bezier(0.2, 0, 0, 1)` for bottom sheets and drill-down transitions.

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

## Components

- **Icons** share desktop Kubai Line glyphs and the desktop light and dark runtime logos.
- **Compact list row** pairs a 40px Bot avatar with a title, timestamp and single-line preview above a 1px divider.
- **Floating header pill** is a translucent 40px capsule centered above the transcript.
- **Suspended composer** has a 24px radius, an attachment button, system voice input and a circular send action.
- **Drill-down settings group** uses a 12px radius with chevrons for subpages.
