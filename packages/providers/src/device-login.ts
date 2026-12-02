export const deviceLoginTimeoutMs = 15 * 60_000;

export function deviceLoginUrl(value: string | undefined, host: string): URL | undefined {
  if (!value || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (url.origin === `https://${host}` && !url.username && !url.password) return url;
  } catch {
    return;
  }
}

export function isDeviceUserCode(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[A-Z0-9-]{4,40}$/u.test(value);
}
