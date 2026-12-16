import { buildToolbarStyle, TOOLBAR_KEY, type ToolbarBadgeState } from "./constants";

export function debounce<T extends (...args: unknown[]) => void>(
  fn: T,
  waitMs = 300
): (...args: Parameters<T>) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (...args: Parameters<T>) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      fn(...args);
    }, waitMs);
  };
}

export function setToolbarBadge(state: ToolbarBadgeState): void {
  if (typeof logseq === "undefined" || !logseq?.provideStyle) return;
  logseq.provideStyle({
    key: TOOLBAR_KEY,
    style: buildToolbarStyle(state),
  });
}

export function notifyLogseq(
  message: string,
  status: "success" | "warning" | "error" | "info" = "info",
  persist = false
): void {
  if (typeof logseq === "undefined" || !logseq?.UI?.showMsg) return;
  logseq.UI.showMsg(message, status, persist ? { timeout: 0 } : undefined);
}

export function formatRelativeDate(iso?: string): string {
  if (!iso) return "Nunca";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("es-ES", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
