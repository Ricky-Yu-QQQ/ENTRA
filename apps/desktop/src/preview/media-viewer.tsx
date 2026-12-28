import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import { canOpenLocalFiles, openFileWithSystem } from "../api";
import {
  AudioLines,
  Download,
  ExternalLink,
  Maximize,
  Pause,
  PictureInPicture,
  Play,
  Volume2,
  VolumeX,
} from "../icons";
import { t } from "../preferences";
import {
  formatBytes,
  isAudioFile,
  isVideoFile,
  type PreviewViewerContext,
  type PreviewViewerPlugin,
} from "./types";

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function mediaErrorMessage(code?: number): string {
  if (code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED || code === MediaError.MEDIA_ERR_DECODE) {
    return t(
      "当前浏览器或系统 WebView 不支持该媒体编码格式，请用系统播放器打开或下载查看。",
      "This media codec is not supported by the embedded player. Open it with a system player or download it.",
    );
  }
  return t(
    "媒体流加载失败，请检查文件状态或用系统播放器打开。",
    "Could not load media stream. Try opening it with a system player or downloading it.",
  );
}

function MediaPlayerView(p: { ctx: PreviewViewerContext; kind: "video" | "audio" }) {
  let stageEl: HTMLDivElement | undefined;
  let mediaEl: HTMLVideoElement | HTMLAudioElement | undefined;

  const [playing, setPlaying] = createSignal(false);
  const [currentTime, setCurrentTime] = createSignal(0);
  const [duration, setDuration] = createSignal(0);
  const [volume, setVolume] = createSignal(1);
  const [muted, setMuted] = createSignal(false);
  const [rate, setRate] = createSignal(1);
  const [pipActive, setPipActive] = createSignal(false);
  const [errorCode, setErrorCode] = createSignal<number>();

  const src = () => p.ctx.loaded.mediaUrl ?? p.ctx.loaded.objectUrl ?? "";
  const canPip = () => p.kind === "video" && Boolean(document.pictureInPictureEnabled);
  const nativeActions = () => canOpenLocalFiles();
  const downloadHref = () => p.ctx.loaded.objectUrl ?? p.ctx.loaded.mediaUrl;

  createEffect(() => {
    p.ctx.setHeaderControls({
      extraMeta: p.ctx.loaded.mimeType,
      copyText: () => p.ctx.entry.sourcePath ?? p.ctx.entry.sourceUrl ?? p.ctx.entry.name,
    });
  });

  createEffect(() => {
    const _ = src();
    setErrorCode(undefined);
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
  });

  onCleanup(() => {
    if (!mediaEl) return;
    if (document.pictureInPictureElement === mediaEl) {
      void document.exitPictureInPicture().catch(() => {});
    }
    mediaEl.pause();
    mediaEl.removeAttribute("src");
    mediaEl.load();
  });

  function togglePlay() {
    const el = mediaEl!;
    if (el.paused) {
      void el.play().catch((error) => {
        if (error instanceof DOMException && error.name === "NotSupportedError") {
          setErrorCode(MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED);
        } else {
          p.ctx.report(error);
        }
      });
    } else {
      el.pause();
    }
  }

  function handleSeek(next: number) {
    if (!Number.isFinite(next)) return;
    mediaEl!.currentTime = next;
    setCurrentTime(next);
  }

  function handleRate(next: number) {
    setRate(next);
    mediaEl!.playbackRate = next;
  }

  function handleVolume(next: number) {
    const clamped = Math.max(0, Math.min(1, next));
    setVolume(clamped);
    setMuted(clamped === 0);
    mediaEl!.volume = clamped;
    mediaEl!.muted = clamped === 0;
  }

  function toggleMute() {
    const nextMuted = !muted();
    setMuted(nextMuted);
    mediaEl!.muted = nextMuted;
  }

  function togglePip() {
    const video = mediaEl as HTMLVideoElement;
    if (document.pictureInPictureElement === video) {
      void document.exitPictureInPicture().catch(p.ctx.report);
    } else {
      void video.requestPictureInPicture?.().catch(p.ctx.report);
    }
  }

  function toggleFullscreen() {
    const target = stageEl!;
    if (document.fullscreenElement === target) {
      void document.exitFullscreen().catch(p.ctx.report);
    } else {
      void target.requestFullscreen?.().catch(p.ctx.report);
    }
  }

  function openSystemPlayer() {
    const path = p.ctx.entry.sourcePath;
    if (!path) return;
    void openFileWithSystem(path).catch(p.ctx.report);
  }

  const bindMediaEvents = (el: HTMLVideoElement | HTMLAudioElement) => {
    mediaEl = el;
    el.addEventListener("enterpictureinpicture", () => setPipActive(true));
    el.addEventListener("leavepictureinpicture", () => setPipActive(false));
  };

  const onLoadedMetadata = (event: Event & { currentTarget: HTMLMediaElement }) => {
    const d = event.currentTarget.duration;
    setDuration(Number.isFinite(d) ? d : 0);
    event.currentTarget.playbackRate = rate();
  };
  const onTimeUpdate = (event: Event & { currentTarget: HTMLMediaElement }) => {
    setCurrentTime(event.currentTarget.currentTime);
  };
  const onPlay = () => setPlaying(true);
  const onPause = () => setPlaying(false);
  const onVolumeChange = (event: Event & { currentTarget: HTMLMediaElement }) => {
    setVolume(event.currentTarget.volume);
    setMuted(event.currentTarget.muted);
  };
  const onError = (event: Event & { currentTarget: HTMLMediaElement }) => {
    setErrorCode(event.currentTarget.error?.code ?? MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED);
  };

  return (
    <div ref={stageEl} class="preview-media-shell" data-media-kind={p.kind}>
      <Show
        when={errorCode() === undefined}
        fallback={
          <div class="preview-media-fallback" role="alert">
            <p class="error">{mediaErrorMessage(errorCode())}</p>
            <div class="preview-media-fallback-meta">
              <strong>{p.ctx.entry.name}</strong>
              <span class="right-pane-pill right-pane-mono">{p.ctx.loaded.mimeType}</span>
              <Show when={p.ctx.loaded.sizeBytes !== undefined}>
                <span class="right-pane-pill right-pane-mono">{formatBytes(p.ctx.loaded.sizeBytes!)}</span>
              </Show>
            </div>
            <div class="preview-media-fallback-actions">
              <Show when={p.ctx.entry.sourcePath}>
                <button
                  type="button"
                  class="primary"
                  disabled={!nativeActions()}
                  title={!nativeActions() ? t("仅桌面端支持系统播放器", "Desktop app required") : undefined}
                  onClick={openSystemPlayer}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                  <span>{t("用系统播放器打开", "Open with system player")}</span>
                </button>
              </Show>
              <Show when={downloadHref()}>
                {(url) => (
                  <a class="preview-action-link" href={url()} download={p.ctx.entry.name}>
                    <Download size={14} aria-hidden="true" />
                    <span>{t("下载文件", "Download")}</span>
                  </a>
                )}
              </Show>
            </div>
          </div>
        }
      >
        <div class="preview-media-stage">
          <Show
            when={p.kind === "video"}
            fallback={
              <div class="preview-audio-card">
                <div class="preview-audio-art" aria-hidden="true">
                  <AudioLines size={28} />
                </div>
                <div class="preview-audio-meta">
                  <strong>{p.ctx.entry.name}</strong>
                  <span class="muted">
                    {p.ctx.loaded.mimeType}
                    <Show when={p.ctx.loaded.sizeBytes !== undefined}>
                      {` · ${formatBytes(p.ctx.loaded.sizeBytes!)}`}
                    </Show>
                  </span>
                </div>
                <audio
                  ref={bindMediaEvents}
                  class="artifact-audio"
                  src={src()}
                  controls
                  preload="metadata"
                  aria-label={p.ctx.entry.name}
                  onLoadedMetadata={onLoadedMetadata}
                  onTimeUpdate={onTimeUpdate}
                  onPlay={onPlay}
                  onPause={onPause}
                  onEnded={onPause}
                  onVolumeChange={onVolumeChange}
                  onError={onError}
                />
              </div>
            }
          >
            <video
              ref={bindMediaEvents}
              class="artifact-video"
              src={src()}
              controls
              playsinline
              preload="metadata"
              aria-label={p.ctx.entry.name}
              onLoadedMetadata={onLoadedMetadata}
              onTimeUpdate={onTimeUpdate}
              onPlay={onPlay}
              onPause={onPause}
              onEnded={onPause}
              onVolumeChange={onVolumeChange}
              onError={onError}
            />
          </Show>
        </div>

        <div class="preview-media-controls" role="toolbar" aria-label={t("媒体控制", "Media controls")}>
          <button
            type="button"
            class="preview-media-btn"
            aria-label={playing() ? t("暂停", "Pause") : t("播放", "Play")}
            onClick={togglePlay}
          >
            <Show when={playing()} fallback={<Play size={14} aria-hidden="true" />}>
              <Pause size={14} aria-hidden="true" />
            </Show>
          </button>

          <span class="preview-media-time">{formatMediaTime(currentTime())}</span>
          <input
            type="range"
            class="preview-media-seek"
            min="0"
            max={duration() > 0 ? duration() : 0}
            step="0.01"
            value={Math.min(currentTime(), duration() || 0)}
            disabled={duration() <= 0}
            aria-label={t("播放进度", "Seek")}
            onInput={(event) => handleSeek(Number(event.currentTarget.value))}
          />
          <span class="preview-media-time">{formatMediaTime(duration())}</span>

          <select
            class="preview-media-speed"
            aria-label={t("播放倍速", "Playback speed")}
            value={String(rate())}
            onChange={(event) => handleRate(Number(event.currentTarget.value))}
          >
            {SPEEDS.map((value) => (
              <option value={String(value)}>{value}x</option>
            ))}
          </select>

          <button
            type="button"
            class="preview-media-btn"
            aria-label={muted() ? t("取消静音", "Unmute") : t("静音", "Mute")}
            aria-pressed={muted()}
            onClick={toggleMute}
          >
            <Show when={muted() || volume() === 0} fallback={<Volume2 size={14} aria-hidden="true" />}>
              <VolumeX size={14} aria-hidden="true" />
            </Show>
          </button>
          <input
            type="range"
            class="preview-media-volume"
            min="0"
            max="1"
            step="0.05"
            value={muted() ? 0 : volume()}
            aria-label={t("音量", "Volume")}
            onInput={(event) => handleVolume(Number(event.currentTarget.value))}
          />

          <Show when={p.kind === "video"}>
            <button
              type="button"
              class="preview-media-btn"
              disabled={!canPip()}
              aria-pressed={pipActive()}
              aria-label={t("画中画", "Picture-in-Picture")}
              onClick={togglePip}
            >
              <PictureInPicture size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              class="preview-media-btn"
              aria-label={t("视频全屏", "Video fullscreen")}
              onClick={toggleFullscreen}
            >
              <Maximize size={14} aria-hidden="true" />
            </button>
          </Show>

          <Show when={p.ctx.entry.sourcePath}>
            <button
              type="button"
              class="preview-media-btn preview-media-external"
              disabled={!nativeActions()}
              aria-label={nativeActions()
                ? t("用系统播放器打开", "Open with system player")
                : t("用系统播放器打开（仅桌面端可用）", "Open with system player (desktop only)")}
              onClick={openSystemPlayer}
            >
              <ExternalLink size={14} aria-hidden="true" />
            </button>
          </Show>
        </div>
      </Show>
    </div>
  );
}

export const videoViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-video",
  mode: "video",
  widthGroup: "media",
  priority: 110,
  matches: (entry) => isVideoFile(entry.name, entry.mimeType),
  render: (ctx) => <MediaPlayerView ctx={ctx} kind="video" />,
};

export const audioViewerPlugin: PreviewViewerPlugin = {
  id: "builtin-audio",
  mode: "audio",
  widthGroup: "media",
  priority: 110,
  matches: (entry) => isAudioFile(entry.name, entry.mimeType),
  render: (ctx) => <MediaPlayerView ctx={ctx} kind="audio" />,
};
