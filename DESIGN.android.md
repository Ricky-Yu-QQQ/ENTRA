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
