import { For, Show, createSignal, createUniqueId, type JSX } from "solid-js";
import type { AgentAvatar } from "@entra/contracts";
import { Avatar, agentAvatars, avatarSwatch, defaultAvatarDesign, type StudioDesign } from "./avatar";
import { t } from "./preferences";

const colors: Record<AgentAvatar, [string, string]> = {
  iris: ["鸢尾", "Iris"], lilac: ["丁香", "Lilac"], ocean: ["海蓝", "Ocean"],
  jade: ["翡翠", "Jade"], ochre: ["琥珀", "Amber"], lagoon: ["青蓝", "Lagoon"],
  white: ["纯白", "White"], coral: ["珊瑚红", "Coral red"], tangerine: ["活力橙", "Tangerine"],
};
const features = ["shape", "eyes", "brows", "glasses", "accessory", "material"] as const;
type Feature = typeof features[number];
const featureLabels = {
  shape: ["形状", "Shape"], eyes: ["眼睛", "Eyes"], brows: ["眉毛", "Brows"],
  glasses: ["眼镜", "Glasses"], accessory: ["配饰", "Accessories"], material: ["纹理", "Texture"],
} satisfies Record<Feature, [string, string]>;
const options: { [Key in Feature]: readonly [StudioDesign[Key], string, string][] } = {
  shape: [
    ["orb", "圆球", "Round"], ["squircle", "软糖方圆", "Rounded square"], ["cloud", "云朵", "Cloud"],
    ["ears", "猫耳", "Cat ears"], ["cat", "猫头", "Cat head"], ["heart", "爱心", "Heart"],
    ["triangle", "三角", "Triangle"], ["drop", "水滴", "Drop"], ["star", "星形", "Star"], ["capsule", "胶囊", "Capsule"],
  ],
  eyes: [
    ["classic", "经典", "Classic"], ["lashes", "睫毛眼", "Lashes"], ["sparkle", "星光眼", "Sparkle"],
    ["toonDot", "豆豆眼", "Dot eyes"], ["cyber", "赛博眼", "Cyber"], ["arc", "弯弯眼", "Smiling eyes"],
  ],
  brows: [["none", "无眉毛", "No brows"], ["raised", "上扬", "Raised"], ["focused", "皱眉", "Furrowed"]],
  glasses: [["none", "无眼镜", "No glasses"], ["round", "圆框眼镜", "Round glasses"], ["shades", "墨镜", "Sunglasses"]],
  accessory: [
    ["none", "无配饰", "No accessory"], ["headphones", "耳机", "Headphones"], ["beret", "贝雷帽", "Beret"],
    ["sprout", "小芽", "Sprout"], ["bowtie", "领结", "Bow tie"],
  ],
  material: [["plush", "毛毡", "Felt"], ["flat", "纯色", "Solid"], ["toon", "卡通", "Toon"]],
};

type AvatarPickerProps = {
  design: StudioDesign;
  color: AgentAvatar;
  changeDesign(design: StudioDesign): void;
  changeColor(color: AgentAvatar): void;
  disabled?: boolean;
  showLegend?: boolean;
  showSwatches?: boolean;
};

function AvatarSwatches(p: AvatarPickerProps) {
  return <div class="agent-swatches" role="group" aria-label={t("颜色", "Color")}>
    <For each={agentAvatars}>{(color) => (
      <button type="button" class="agent-swatch" style={{ "--swatch": avatarSwatch(color) }}
        title={t(...colors[color])} aria-label={t(...colors[color])}
        aria-pressed={p.color === color} onClick={() => p.changeColor(color)} />
    )}</For>
  </div>;
}

export function CreateAvatarPicker(p: AvatarPickerProps & { name: JSX.Element }) {
  const shapes: readonly StudioDesign["shape"][] = ["orb", "cloud", "squircle", "star", "capsule", "heart", "drop", "triangle", "ears", "cat"];
  const eyes = [
    ["toonDot", "豆豆眼", "Dot eyes"], ["classic", "经典大眼", "Classic eyes"], ["sparkle", "星光眼", "Sparkle eyes"],
  ] as const;
  return <fieldset class="create-avatar" disabled={p.disabled}>
    <div class="create-avatar-preview" role="img" aria-label={t("形象预览", "Avatar preview")}>
      <Avatar avatarId={p.color} design={p.design} size="preview" />
    </div>
    {p.name}
    <div class="create-avatar-shapes" role="group" aria-label={t("形状", "Shape")}>
      <For each={shapes}>{(shape) => {
        const [, zh, en] = options.shape.find(([value]) => value === shape)!;
        return <button type="button" title={t(zh, en)} aria-label={t(zh, en)} aria-pressed={p.design.shape === shape}
          onClick={() => p.changeDesign({ ...p.design, shape })}>
          <Avatar avatarId={p.color} design={{ ...defaultAvatarDesign, shape, eyes: p.design.eyes }} size="tiny" />
        </button>;
      }}</For>
    </div>
    <div class="create-avatar-eyes" role="group" aria-label={t("眼睛", "Eyes")}>
      <For each={eyes}>{([style, zh, en]) => <button type="button" title={t(zh, en)} aria-label={t(zh, en)}
        aria-pressed={p.design.eyes === style} onClick={() => p.changeDesign({ ...p.design, eyes: style })}>
        <Avatar avatarId={p.color} design={{ ...defaultAvatarDesign, eyes: style }} size="tiny" />
      </button>}</For>
    </div>
    <AvatarSwatches {...p} />
    <details class="create-avatar-advanced">
      <summary>{t("更多形象选项", "More avatar options")}</summary>
      <AvatarPicker {...p} showLegend={false} showSwatches={false} />
    </details>
  </fieldset>;
}

export function AvatarPicker(p: AvatarPickerProps) {
  const [feature, setFeature] = createSignal<Feature>("shape");
  const id = createUniqueId();
  const tabId = (field: Feature) => `${id}-${field}`;
  const panelId = (field: Feature) => `${tabId(field)}-options`;

  function moveTab(event: KeyboardEvent) {
    const index = features.indexOf(feature());
    let next: Feature;
    switch (event.key) {
      case "ArrowLeft": next = features[(index + features.length - 1) % features.length]; break;
      case "ArrowRight": next = features[(index + 1) % features.length]; break;
      case "Home": next = features[0]; break;
      case "End": next = features[features.length - 1]; break;
      default: return;
    }
    event.preventDefault();
    setFeature(next);
    document.getElementById(tabId(next))?.focus();
  }

  function sampleBase(field: Feature): StudioDesign {
    if (field === "material" || field === "accessory" || field === "glasses") return p.design;
    return {
      ...defaultAvatarDesign, material: "flat", eyes: field === "brows" ? p.design.eyes : defaultAvatarDesign.eyes,
    };
  }

  return (
    <fieldset class="agent-look" disabled={p.disabled} aria-label={p.showLegend === false ? t("助手形象", "Appearance") : undefined}>
      <Show when={p.showLegend !== false}><legend>{t("助手形象", "Appearance")}</legend></Show>
      <div class="agent-look-grid">
        <div class="agent-look-preview">
          <div class="agent-look-stage" role="img" aria-label={t("形象预览", "Avatar preview")}
            style={{ "--avatar-tone": avatarSwatch(p.color) }}>
            <Avatar avatarId={p.color} design={p.design} size="preview" />
          </div>
          <Show when={p.showSwatches !== false}><AvatarSwatches {...p} /></Show>
        </div>
        <div class="agent-look-controls">
          <div class="agent-look-tabs" role="tablist" aria-label={t("形象要素", "Avatar features")} onKeyDown={moveTab}>
            <For each={features}>
              {(field) => (
                <button type="button" role="tab" id={tabId(field)} aria-controls={panelId(field)}
                  aria-selected={feature() === field} tabIndex={feature() === field ? 0 : -1} onClick={() => setFeature(field)}>
                  {t(...featureLabels[field])}
                </button>
              )}
            </For>
          </div>
          <For each={features}>
            {(field) => (
              <div class="agent-look-options" data-feature={field} id={panelId(field)} role="tabpanel"
                aria-labelledby={tabId(field)} hidden={feature() !== field}>
                <Show when={feature() === field}>
                  <For each={options[field]}>
                    {([value, zh, en]) => (
                      <button type="button" class="agent-look-option" title={t(zh, en)} aria-label={t(zh, en)}
                        aria-pressed={p.design[field] === value} onClick={() => p.changeDesign({ ...p.design, [field]: value })}>
                        <Avatar avatarId={p.color} design={{ ...sampleBase(field), [field]: value }} size="thumbnail"
                          silhouette={field === "shape"} />
                        <Show when={field === "material" || field === "accessory"}><span class="agent-look-caption">{t(zh, en)}</span></Show>
                      </button>
                    )}
                  </For>
                </Show>
              </div>
            )}
          </For>
        </div>
      </div>
    </fieldset>
  );
}
