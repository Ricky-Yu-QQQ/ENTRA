import { createSignal } from "solid-js";

export const [savedNotificationDenial, setSavedNotificationDenial] = createSignal(false);
export const [notificationMode, updateNotificationMode] = createSignal(read("notificationMode") ?? "quiet");
export const [quietNight, updateQuietNight] = createSignal(read("quietNight") === "1");
export function setNotificationMode(mode:string) {
  updateNotificationMode(mode);
  save("notificationMode",mode);
  if (mode !== "quiet" && !savedNotificationDenial() && typeof Notification !== "undefined" && Notification.permission === "default") {
    void Notification.requestPermission().catch(()=>{});
  }
}
export function setQuietNight(on:boolean) {
  updateQuietNight(on);
  save("quietNight",on?"1":"0");
}

export function read(key: string) {
  try {
    return localStorage.getItem(`entra.${key}`);
  } catch {
    return null;
  }
}
export function save(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(`entra.${key}`);
    else localStorage.setItem(`entra.${key}`, value);
  } catch {
    /* Private storage or quota limits leave this session usable. */
  }
}
export const [language, setLanguage] = createSignal(read("language") || "zh-CN");
export function t(zh: string, en: string) {
  return language() === "en" ? en : zh;
}
export function stamp(date: string) {
  return new Date(date).toLocaleTimeString(language(), { hour: "2-digit", minute: "2-digit", hour12: false });
}
export type ChatFontSize = "small" | "medium" | "large" | "xlarge";
const chatFontSizes: readonly ChatFontSize[] = ["small", "medium", "large", "xlarge"];
const savedChatFontSize = read("chatFontSize");
export const [theme, setTheme] = createSignal(read("theme") || "dark");
export const [replyBackground, setReplyBackground] = createSignal(read("replyBackground") !== "0");
export const [chatFontSize, setChatFontSize] = createSignal<ChatFontSize>(
  chatFontSizes.includes(savedChatFontSize as ChatFontSize) ? (savedChatFontSize as ChatFontSize) : "medium",
);
export const [queueOnEnter, setQueueOnEnter] = createSignal(read("queueOnEnter") !== "0");
export const [reduceMotion, setReduceMotion] = createSignal(read("reduceMotion") === "1");
