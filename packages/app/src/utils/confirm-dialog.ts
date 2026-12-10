import { Alert } from "react-native";
import { getDesktopHost, type DesktopDialogAskOptions } from "@/desktop/host";
import { isNative } from "@/constants/platform";

export interface ConfirmDialogInput {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

interface ConfirmButtonConfig {
  confirmLabel: string;
  cancelLabel: string;
}

function resolveButtonLabels(input: ConfirmDialogInput): ConfirmButtonConfig {
  return {
    confirmLabel: input.confirmLabel ?? "Confirm",
    cancelLabel: input.cancelLabel ?? "Cancel",
  };
}

async function showNativeConfirmDialog(input: ConfirmDialogInput): Promise<boolean> {
  const labels = resolveButtonLabels(input);

  return new Promise<boolean>((resolve) => {
    Alert.alert(
      input.title,
      input.message,
      [
        {
          text: labels.cancelLabel,
          style: "cancel",
          onPress: () => resolve(false),
        },
        {
          text: labels.confirmLabel,
          style: input.destructive ? "destructive" : "default",
          onPress: () => resolve(true),
        },
      ],
      {
        cancelable: true,
        onDismiss: () => resolve(false),
      },
    );
  });
}

function getDesktopApi() {
  if (isNative) {
    return null;
  }
  return getDesktopHost();
}

function buildDesktopAskOptions(input: ConfirmDialogInput): DesktopDialogAskOptions {
  const labels = resolveButtonLabels(input);

  return {
    title: input.title,
    okLabel: labels.confirmLabel,
    cancelLabel: labels.cancelLabel,
    kind: input.destructive ? "warning" : "info",
  };
}

function blurActiveWebElement(): void {
  if (isNative) {
    return;
  }
  const activeElement = (globalThis as { document?: Document }).document?.activeElement;
  (activeElement as HTMLElement | null)?.blur?.();
}

async function showDesktopConfirmDialog(input: ConfirmDialogInput): Promise<boolean | null> {
  const desktopApi = getDesktopApi();
  if (!desktopApi) {
    return null;
  }

  blurActiveWebElement();
  const options = buildDesktopAskOptions(input);
  const desktopAsk = desktopApi.dialog?.ask;

  if (typeof desktopAsk === "function") {
    return await desktopAsk(input.message, options);
  }

  return null;
}

function showWebConfirmDialog(input: ConfirmDialogInput): boolean {
  const browserConfirm = (globalThis as { confirm?: (message?: string) => boolean }).confirm;
  if (typeof browserConfirm !== "function") {
    throw new Error("[ConfirmDialog] No web confirmation backend is available.");
  }

  blurActiveWebElement();
  const promptMessage = `${input.title}\n\n${input.message}`;
  return browserConfirm(promptMessage);
}

function isBunDesktop(): boolean {
  return Boolean((globalThis as { __PASEO_BUN_DESKTOP__?: boolean }).__PASEO_BUN_DESKTOP__);
}

function showBunDesktopConfirmDialog(input: ConfirmDialogInput): Promise<boolean> | null {
  const doc = (globalThis as { document?: Document }).document;
  if (!doc?.body || typeof doc.createElement !== "function") {
    return null;
  }

  blurActiveWebElement();
  const labels = resolveButtonLabels(input);
  const isDark =
    typeof globalThis.matchMedia === "function" &&
    globalThis.matchMedia("(prefers-color-scheme: dark)").matches;

  const dialog = doc.createElement("dialog");
  dialog.style.cssText = [
    "margin:auto",
    "padding:20px",
    "max-width:420px",
    "width:calc(100vw - 32px)",
    "border-radius:12px",
    `border:1px solid ${isDark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.12)"}`,
    `background:${isDark ? "#1c1c1e" : "#ffffff"}`,
    `color:${isDark ? "#f5f5f7" : "#111111"}`,
    "box-shadow:0 20px 50px rgba(0,0,0,0.35)",
    "font-family:system-ui,-apple-system,sans-serif",
  ].join(";");

  const title = doc.createElement("h3");
  title.textContent = input.title;
  title.style.cssText = "margin:0 0 8px;font-size:16px;font-weight:600;line-height:1.3;";

  const message = doc.createElement("p");
  message.textContent = input.message;
  message.style.cssText = [
    "margin:0 0 18px",
    "font-size:13px",
    "line-height:1.5",
    "white-space:pre-wrap",
    `color:${isDark ? "rgba(245,245,247,0.78)" : "rgba(17,17,17,0.75)"}`,
  ].join(";");

  const actions = doc.createElement("div");
  actions.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";

  const buttonBase =
    "padding:7px 14px;border-radius:8px;font-size:13px;font-weight:500;cursor:pointer;border:1px solid transparent;";

  const cancelBtn = doc.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.textContent = labels.cancelLabel;
  cancelBtn.style.cssText =
    buttonBase +
    (isDark
      ? "background:rgba(255,255,255,0.08);color:#f5f5f7;border-color:rgba(255,255,255,0.12);"
      : "background:rgba(0,0,0,0.05);color:#111111;border-color:rgba(0,0,0,0.1);");

  const confirmBtn = doc.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.textContent = labels.confirmLabel;
  confirmBtn.style.cssText =
    buttonBase +
    (input.destructive
      ? "background:#dc2626;color:#ffffff;"
      : "background:#2563eb;color:#ffffff;");

  actions.append(cancelBtn, confirmBtn);
  dialog.append(title, message, actions);
  doc.body.append(dialog);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(value);
    };
    cancelBtn.addEventListener("click", () => finish(false));
    confirmBtn.addEventListener("click", () => finish(true));
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(false);
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) finish(false);
    });
    if (typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
    (input.destructive ? cancelBtn : confirmBtn).focus();
  });
}

export async function confirmDialog(input: ConfirmDialogInput): Promise<boolean> {
  if (isNative) {
    return showNativeConfirmDialog(input);
  }

  const desktopResult = await showDesktopConfirmDialog(input);
  if (desktopResult !== null) {
    return desktopResult;
  }

  if (isBunDesktop()) {
    const modalResult = showBunDesktopConfirmDialog(input);
    if (modalResult !== null) {
      return modalResult;
    }
  }

  return showWebConfirmDialog(input);
}

export const __private__ = {
  blurActiveWebElement,
  buildDesktopAskOptions,
};
