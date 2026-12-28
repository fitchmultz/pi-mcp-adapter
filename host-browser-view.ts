import type { HostConfiguration } from "./host-browser-contracts.ts";

function element(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!(node instanceof HTMLElement)) {
    throw new Error(`Missing host element: ${id}`);
  }
  return node;
}

function appFrame(): HTMLIFrameElement {
  const node = element("mcp-app");
  if (!(node instanceof HTMLIFrameElement)) {
    throw new Error("Missing app iframe");
  }
  return node;
}

function consentDialog(): HTMLDialogElement {
  const node = element("consent-dialog");
  if (!(node instanceof HTMLDialogElement)) {
    throw new Error("Missing consent dialog");
  }
  return node;
}

export class HostBrowserView {
  readonly iframe = appFrame();
  readonly doneButton = element("done-btn");
  readonly cancelButton = element("cancel-btn");
  readonly errorCloseButton = element("error-close-btn");
  private readonly status = element("status");
  private readonly errorOverlay = element("error-overlay");
  private readonly errorMessage = element("error-message");
  private readonly completionOverlay = element("completion-overlay");
  private readonly consentDialog = consentDialog();
  private readonly consentTool = element("consent-tool");
  private readonly consentArguments = element("consent-arguments");
  private readonly consentDenyButton = element("consent-deny-btn");
  private readonly consentAllowButton = element("consent-allow-btn");
  private completionPending = false;
  private pendingConsent: Promise<boolean> | undefined;
  private consentResolver: ((approved: boolean) => void) | undefined;

  constructor(config: HostConfiguration) {
    element("server-name").textContent = config.serverName;
    element("tool-name").textContent = config.toolName;
    element("consent-server").textContent = config.serverName;
    this.iframe.title = `${config.serverName}: ${config.toolName} MCP app`;
    if (config.allowAttribute.length > 0) {
      this.iframe.setAttribute("allow", config.allowAttribute);
    }
    this.consentAllowButton.addEventListener("click", () => this.settleConsent(true));
    this.consentDenyButton.addEventListener("click", () => this.settleConsent(false));
    this.consentDialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.settleConsent(false);
    });
    this.consentDialog.addEventListener("close", () => {
      if (this.consentDialog.open) {
        return;
      }
      this.settleConsent(false);
    });
    document.addEventListener("visibilitychange", () => {
      if (this.completionPending && !document.hidden) {
        this.showCompletion();
      }
    });
  }

  requestToolConsent(toolName: string, toolArgs: Record<string, unknown>): Promise<boolean> {
    if (this.pendingConsent !== undefined) {
      return this.pendingConsent;
    }
    this.consentTool.textContent = toolName;
    this.consentArguments.textContent = JSON.stringify(toolArgs, null, 2);
    this.pendingConsent = new Promise<boolean>((resolve) => {
      this.consentResolver = resolve;
    });
    this.openConsentDialog();
    this.consentDenyButton.focus();
    return this.pendingConsent;
  }

  isConsentOpen(): boolean {
    return this.pendingConsent !== undefined;
  }

  private settleConsent(approved: boolean): void {
    const resolve = this.consentResolver;
    if (resolve === undefined) {
      return;
    }
    this.consentResolver = undefined;
    this.pendingConsent = undefined;
    this.closeConsentDialog();
    resolve(approved);
  }

  private openConsentDialog(): void {
    if (typeof this.consentDialog.showModal === "function") {
      this.consentDialog.showModal();
    } else {
      this.consentDialog.setAttribute("open", "");
    }
  }

  private closeConsentDialog(): void {
    if (typeof this.consentDialog.showModal === "function") {
      this.consentDialog.close();
    } else {
      this.consentDialog.removeAttribute("open");
    }
  }

  setStatus(text: string, isError = false): void {
    this.status.textContent = text;
    this.status.style.color = isError ? "var(--bad)" : "var(--muted)";
  }

  showError(message: string): void {
    this.errorMessage.textContent = message;
    this.errorOverlay.classList.add("visible");
    this.setStatus("Error", true);
    this.errorCloseButton.focus();
  }

  showCompletion(): void {
    this.completionOverlay.classList.add("visible");
    this.setStatus("Complete");
  }

  closeOrShowDone(): void {
    this.settleConsent(false);
    if (this.consentDialog.open) {
      this.closeConsentDialog();
    }
    this.completionPending = true;
    window.close();
    window.setTimeout(() => {
      if (!document.hidden) {
        this.showCompletion();
      }
    }, 1000);
  }

  resize({ width, height }: { width?: number; height?: number }): void {
    if (typeof width === "number" && width > 0) {
      this.iframe.style.minWidth = `min(${width}px, 100%)`;
    }
    if (typeof height === "number" && height > 0) {
      this.iframe.style.height = `${Math.max(height, 320)}px`;
    }
  }

  async load(resourceToken: string): Promise<void> {
    const loaded = new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        this.iframe.removeEventListener("load", onLoad);
        this.iframe.removeEventListener("error", onError);
      };
      const onLoad = (): void => {
        cleanup();
        resolve();
      };
      const onError = (): void => {
        cleanup();
        reject(new Error("App iframe failed to load"));
      };
      this.iframe.addEventListener("load", onLoad, { once: true });
      this.iframe.addEventListener("error", onError, { once: true });
    });
    this.iframe.src = "/ui-app?resource=" + encodeURIComponent(resourceToken);
    await loaded;
  }
}
