import { createSignal, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { isGrayAvatarTint } from "@entra/contracts";
import { t } from "./preferences";
import { Modal } from "./ui";

type Hsv = { hue: number; saturation: number; value: number };

function fromHex(hex: string, previousHue = 0): Hsv {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const value = Math.max(r, g, b);
  const delta = value - Math.min(r, g, b);
  if (!delta) return { hue: previousHue, saturation: 0, value };
  const sector = value === r ? (g - b) / delta : value === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return { hue: (sector * 60 + 360) % 360, saturation: delta / value, value };
}

function toHex({ hue, saturation, value }: Hsv) {
  return [5, 3, 1].map((offset) => {
    const k = (offset + hue / 60) % 6;
    const channel = value * (1 - saturation * Math.max(0, Math.min(1, k, 4 - k)));
    return Math.round(255 * channel).toString(16).padStart(2, "0");
  }).join("");
}

const unit = (n: number) => Math.min(1, Math.max(0, n));

export function AvatarColorDialog(p: {
  initial: string; creating?: boolean; apply(color: string): void; close(): void;
}) {
  const [hex, setHex] = createSignal(p.initial.slice(1));
  const [color, setColor] = createSignal(fromHex(hex()));
  const complete = () => /^[\da-f]{6}$/i.test(hex());
  const reserved = () => p.creating && complete() && isGrayAvatarTint("#" + hex());
  const valid = () => complete() && !reserved();
  function choose(next: Hsv) {
    setColor(next);
    setHex(toHex(next));
  }
  function sample(event: PointerEvent & { currentTarget: HTMLDivElement }) {
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
    choose({ hue: color().hue, saturation: unit((event.clientX - left) / width), value: unit(1 - (event.clientY - top) / height) });
  }
  function adjust(event: KeyboardEvent) {
    const { hue, saturation, value } = color();
    const step = event.shiftKey ? .1 : .01;
    const dx = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
    const dy = Number(event.key === "ArrowUp") - Number(event.key === "ArrowDown");
    if (!dx && !dy) return;
    event.preventDefault();
    choose({ hue, saturation: unit(saturation + dx * step), value: unit(value + dy * step) });
  }
  function confirm() {
    if (valid()) p.apply("#" + hex().toLowerCase());
  }
  return <Portal>
    <Modal class="avatar-color-dialog" title={t("自定义颜色", "Custom color")} close={p.close}>
      <div class="avatar-color-controls" onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
        if (event.key === "Enter" && !event.isComposing && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          confirm();
        }
      }}>
        <div class="avatar-spectrum" role="slider" tabIndex={0}
          aria-label={t("饱和度与明度，左右调饱和度，上下调明度", "Saturation and brightness. Use left or right for saturation, up or down for brightness.")}
          aria-valuenow={Math.round(color().saturation * 100)}
          aria-valuetext={Math.round(color().saturation * 100) + "% / " + Math.round(color().value * 100) + "%"}
          style={{ "background-color": "hsl(" + color().hue + " 100% 50%)" }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            sample(event);
          }}
          onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) sample(event); }}
          onKeyDown={adjust}>
          <i style={{ left: color().saturation * 100 + "%", top: (1 - color().value) * 100 + "%" }} />
        </div>
        <input class="avatar-hue" aria-label={t("色相", "Hue")} type="range" min="0" max="360" value={color().hue}
          onInput={(event) => choose({ ...color(), hue: event.currentTarget.valueAsNumber })} />
        <div class="avatar-color-value">
          <span style={{ background: "#" + toHex(color()) }} />
          <label>#<input aria-label={t("六位色值", "Hex color")} spellcheck={false} maxLength={7} value={hex()}
            aria-invalid={!valid()} onFocus={(event) => event.currentTarget.select()}
            onInput={(event) => {
              const field = event.currentTarget;
              field.value = field.value.replace(/^#/, "").replace(/[^a-f0-9]/gi, "").slice(0, 6);
              setHex(field.value);
              if (complete()) setColor(fromHex(hex(), color().hue));
            }} /></label>
        </div>
        <Show when={reserved()}><p class="error" role="alert">{t("灰色用于表示离线，请换一种颜色。", "Gray indicates an offline Bot. Choose another color.")}</p></Show>
        <div class="agent-create-actions">
          <button type="button" class="agent-create-cancel" onClick={p.close}>{t("取消", "Cancel")}</button>
          <button type="button" class="primary" disabled={!valid()} onClick={confirm}>{t("确定", "Apply")}</button>
        </div>
      </div>
    </Modal>
  </Portal>;
}
