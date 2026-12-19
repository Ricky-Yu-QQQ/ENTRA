import { createSignal } from "solid-js";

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
export const [theme, setTheme] = createSignal(read("theme") || "dark");
export const [replyBackground, setReplyBackground] = createSignal(read("replyBackground") === "1");
export const [queueOnEnter, setQueueOnEnter] = createSignal(read("queueOnEnter") !== "0");
export const [reduceMotion, setReduceMotion] = createSignal(read("reduceMotion") === "1");
