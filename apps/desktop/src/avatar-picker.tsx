import { For, Show, createSignal, createUniqueId, type JSX } from "solid-js";
import { avatarTricks, isGrayAvatarTint, type AgentAvatar, type AvatarTrick } from "@entra/contracts";
import { Avatar, avatarColors, agentAvatars, avatarSwatch, defaultAvatarDesign, studioDesign, type StudioDesign } from "./avatar";
import { AvatarColorDialog } from "./avatar-color";
import { t } from "./preferences";

const colors: Record<AgentAvatar, [string, string]> = {
  iris: ["鸢尾", "Iris"], lilac: ["丁香", "Lilac"], ocean: ["海蓝", "Ocean"],
  jade: ["翡翠", "Jade"], ochre: ["琥珀", "Amber"], lagoon: ["青蓝", "Lagoon"],
  white: ["纯白", "White"], coral: ["珊瑚红", "Coral red"], tangerine: ["活力橙", "Tangerine"],
};
const createFeatures = ["material", "brows", "glasses", "accessory"] as const;
const features = ["shape", "brows", "glasses", "accessory", "material"] as const;
type Feature = typeof features[number];
const featureLabels = {
  shape: ["形状", "Shape"], brows: ["眉毛", "Brows"],
  glasses: ["眼镜", "Glasses"], accessory: ["配饰", "Accessories"], material: ["材质", "Material"],
} satisfies Record<Feature, [string, string]>;
const options: { [Key in Feature]: readonly [StudioDesign[Key], string, string][] } = {
  shape: [
    ["orb", "圆球", "Round"], ["squircle", "软糖方圆", "Rounded square"], ["cloud", "云朵", "Cloud"],
    ["ears", "猫耳", "Cat ears"], ["cat", "猫头", "Cat head"], ["heart", "爱心", "Heart"],
    ["triangle", "三角", "Triangle"], ["drop", "水滴", "Drop"], ["star", "星形", "Star"], ["capsule", "胶囊", "Capsule"],
  ],
  brows: [["none", "无眉毛", "No brows"], ["raised", "上扬", "Raised"], ["focused", "皱眉", "Furrowed"]],
  glasses: [["none", "无眼镜", "No glasses"], ["round", "黑色圆框", "Round glasses"], ["tea", "茶色方框", "Amber frames"], ["shades", "墨镜", "Sunglasses"]],
  accessory: [
    ["none", "无配饰", "No accessory"], ["headphones", "石墨耳机", "Graphite headphones"], ["frost", "奶白耳机", "Pearl headphones"],
  ],
  material: [["short", "短绒", "Short fur"], ["plush", "长绒", "Long fur"], ["flat", "纯色", "Solid"]],
};

type AvatarPickerProps = {
  design: StudioDesign;
  color: AgentAvatar;
  changeDesign(design: StudioDesign): void;
  changeColor(color: AgentAvatar): void;
  disabled?: boolean;
  showLegend?: boolean;
};

function AvatarSwatches(p: AvatarPickerProps & { creating?: boolean }) {
  const [choosing, setChoosing] = createSignal(false);
  let custom!: HTMLButtonElement;
  function closePicker() {
    setChoosing(false);
    queueMicrotask(() => custom.focus({ preventScroll: true }));
  }
  return <div class="agent-swatches" role="group" aria-label={t("颜色", "Color")}>
    <For each={agentAvatars}>{(color) => (
      <button type="button" class="agent-swatch" style={{ "--swatch": avatarSwatch(color) }}
        title={t(...colors[color])} aria-label={t(...colors[color])}
        aria-pressed={!p.design.tint && p.color === color} onClick={() => {
          if (p.design.tint) p.changeDesign({ ...p.design, tint: undefined });
          p.changeColor(color);
        }} />
    )}</For>
    <button ref={custom} class="agent-tint" type="button" title={t("自定义颜色", "Custom color")} aria-label={t("自定义颜色", "Custom color")}
      aria-haspopup="dialog" aria-pressed={!!p.design.tint} onClick={() => setChoosing(true)}>
      <span style={{ background: p.design.tint ?? "var(--bg-surface)" }} />
    </button>
    <Show when={choosing()}>
      <AvatarColorDialog initial={p.design.tint ?? avatarColors[p.color]} creating={p.creating}
        close={closePicker} apply={(tint) => {
          p.changeDesign({ ...p.design, tint });
          closePicker();
        }} />
    </Show>
  </div>;
}

const trickLabels: Record<AvatarTrick, [string, string]> = {
  wink: ["眨单眼", "Wink"], nod: ["点点头", "Nod"], peek: ["探头看", "Peek"], scan: ["左顾右盼", "Scan"],
  stretch: ["伸懒腰", "Stretch"], wobble: ["抖抖毛", "Wobble"], groove: ["踩节拍", "Groove"], hop: ["连跳两下", "Hop"],
  dodge: ["闪身", "Dodge"], orbit: ["画个圈", "Orbit"], twirl: ["旋身", "Spin"], flip: ["前空翻", "Flip"],
  roll: ["侧翻", "Roll"], puff: ["鼓起来", "Puff up"], star: ["变星星", "Star"], ears: ["冒猫耳", "Cat ears"],
};
const speeds = [
  ["off", "关闭", "Off"], ["rare", "偶尔", "Rarely"], ["normal", "常规", "Normal"], ["often", "频繁", "Often"],
] as const;

function MotionPicker(p: AvatarPickerProps) {
  const chosen = () => p.design.tricks ?? avatarTricks;
  const interval = () => p.design.trickInterval ?? "normal";
  const frequency = () => {
    const [, zh, en] = speeds.find(([key]) => key === interval())!;
    return t(zh, en);
  };
  const update = (ids: AvatarTrick[]) => p.changeDesign({ ...p.design, tricks: ids.length === avatarTricks.length ? undefined : ids });
  return <details class="avatar-motion">
    <summary>{t("随机动作", "Random moves")} · {frequency()}
      <span>{chosen().length} / {avatarTricks.length}</span>
    </summary>
    <div class="avatar-speed" role="group" aria-label={t("动作频率", "Frequency")}>
      <For each={speeds}>{([key, zh, en]) => <button type="button" aria-pressed={interval() === key}
        onClick={() => p.changeDesign({ ...p.design, trickInterval: key === "normal" ? undefined : key })}>{t(zh, en)}</button>}</For>
      <button type="button" onClick={() => update(chosen().length ? [] : [...avatarTricks])}>
        {chosen().length ? t("清空", "Clear") : t("全选", "Select all")}
      </button>
    </div>
    <div class="avatar-tricks">
      <For each={avatarTricks}>{(key) => <button type="button" aria-pressed={chosen().includes(key)}
        onClick={() => update(avatarTricks.filter((id) => chosen().includes(id) !== (key === id)))}>
        {t(...trickLabels[key])}
      </button>}</For>
    </div>
  </details>;
}

export function CreateAvatarPicker(p: AvatarPickerProps & { name: JSX.Element }) {
  const shapes: readonly StudioDesign["shape"][] = ["orb", "cloud", "squircle", "star", "capsule", "heart", "drop", "triangle", "ears", "cat"];
  return <fieldset class="create-avatar" disabled={p.disabled}>
    <div class="create-avatar-preview agent-look-stage" role="img" aria-label={t("形象预览", "Avatar preview")}>
      <Avatar avatarId={p.color} design={p.design} size="preview" />
    </div>
    {p.name}
    <div class="create-avatar-shapes" role="group" aria-label={t("形状", "Shape")}>
      <For each={shapes}>{(shape) => {
        const [, zh, en] = options.shape.find(([value]) => value === shape)!;
        return <button type="button" title={t(zh, en)} aria-label={t(zh, en)} aria-pressed={p.design.shape === shape}
          onClick={() => p.changeDesign({ ...p.design, shape })}>
          <Avatar avatarId={p.color} design={{ ...defaultAvatarDesign, shape, material: "flat", tint: p.design.tint }} size="tiny" />
        </button>;
      }}</For>
    </div>
    <AvatarSwatches {...p} creating />
    <Show when={isGrayAvatarTint(p.design.tint)}>
      <p class="error" role="alert">{t("灰色用于表示离线，请换一种颜色。", "Gray indicates an offline Bot. Choose another color.")}</p>
    </Show>
    <AvatarFeatures {...p} fields={createFeatures} />
    <MotionPicker {...p} />
  </fieldset>;
}

function AvatarFeatures(p: AvatarPickerProps & { fields: readonly Feature[] }) {
  const features = p.fields;
  const [feature, setFeature] = createSignal<Feature>(features[0]);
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
      ...studioDesign(defaultAvatarDesign), tint: p.design.tint, material: "flat",
    };
  }

  return (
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
  );
}

export function AvatarPicker(p: AvatarPickerProps) {
  return (
    <fieldset class="agent-look" disabled={p.disabled} aria-label={p.showLegend === false ? t("助手形象", "Appearance") : undefined}>
      <Show when={p.showLegend !== false}><legend>{t("助手形象", "Appearance")}</legend></Show>
      <div class="agent-look-grid">
        <div class="agent-look-preview">
          <div class="agent-look-stage" role="img" aria-label={t("形象预览", "Avatar preview")}
            style={{ "--avatar-tone": p.design.tint ?? avatarSwatch(p.color) }}>
            <Avatar avatarId={p.color} design={p.design} size="preview" />
          </div>
          <AvatarSwatches {...p} />
        </div>
        <AvatarFeatures {...p} fields={features} />
      </div>
      <MotionPicker {...p} />
    </fieldset>
  );
}
