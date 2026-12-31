import type { ButtonSwaps } from "../src/controls-remap.js";

const styles = `
.lr-settings::backdrop { background: transparent; }
.lr-settings[open] {
  display: grid; grid-template-rows: minmax(0, 1fr); place-items: center; padding: 16px;
  background: rgba(4, 8, 16, .76); backdrop-filter: blur(6px);
  color: #f5f7fc; font: 15px/1.5 system-ui, "Microsoft YaHei", sans-serif;
  text-align: left; color-scheme: dark;
}
.lr-settings section {
  box-sizing: border-box; width: min(400px, 100%); min-width: 0; max-height: 100%;
  overflow: auto; overscroll-behavior: contain; padding: 22px 24px;
  background: #181e29; border: 1px solid #343e50; border-radius: 20px;
  box-shadow: 0 18px 60px #0006;
}
.lr-settings h2 {
  display: flex; align-items: center; gap: 10px; margin: 0 0 10px;
  color: inherit; font: inherit; font-size: 21px; font-weight: 650;
}
.lr-settings svg { color: #65e3c2; flex: none; }
.lr-settings .lr-close-hint { display: none; }
.lr-settings button {
  box-sizing: border-box; width: 100%; min-height: 48px; margin: 0; padding: 16px 0;
  display: flex; align-items: center; gap: 10px; text-align: left;
  border: 0; border-top: 1px solid #303846; border-radius: 0;
  background: transparent; color: inherit; font: inherit; cursor: pointer;
  touch-action: manipulation;
}
.lr-settings button:first-of-type { border-top: 0; }
.lr-settings button:focus-visible { outline: 2px solid #74e6c9; outline-offset: 3px; border-radius: 6px; }
.lr-settings button:disabled, .lr-settings button[aria-busy=true] { cursor: default; opacity: .7; }
.lr-settings .lr-copy { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.lr-settings strong { display: block; font: inherit; font-size: 16px; font-weight: 600; }
.lr-settings small { display: block; margin-top: 3px; font: inherit; font-size: 13px; color: #acb9cb; }
.lr-settings .lr-value { font-size: 13px; color: #bcc6d6; }
.lr-settings .lr-track {
  box-sizing: border-box; width: 48px; height: 28px; padding: 4px; flex: none;
  background: #49556a; border-radius: 20px;
}
.lr-settings .lr-track::before {
  content: ""; display: block; width: 20px; height: 20px; background: white; border-radius: 50%;
}
.lr-settings [aria-checked=true] .lr-value { color: #65e3c2; }
.lr-settings [aria-checked=true] .lr-track { background: #65e3c2; }
.lr-settings [aria-checked=true] .lr-track::before { transform: translateX(20px); background: #112d2a; }
.lr-settings footer { padding-top: 16px; border-top: 1px solid #303846; color: #acb9cb; font-size: 13px; }
.lr-settings .lr-warning { color: #ffc58a; }
@media (prefers-reduced-motion: no-preference) {
  .lr-settings .lr-track, .lr-settings .lr-track::before { transition: transform .14s ease, background .14s ease; }
}
@media (max-width: 380px), (max-height: 450px) {
  .lr-settings section { padding: 14px 16px; }
  .lr-settings button { padding: 10px 0; gap: 6px; }
  .lr-settings h2 { margin-bottom: 4px; font-size: 18px; }
  .lr-settings footer { padding-top: 10px; }
}
@media (max-height: 400px) {
  .lr-settings[open] { padding-block: 8px; }
  .lr-settings section { padding-block: 12px 8px; border-radius: 16px; }
  .lr-settings h2 { gap: 8px; font-size: 17px; margin-bottom: 6px; }
  .lr-settings svg { width: 20px; height: 20px; }
  .lr-settings .lr-close-hint {
    display: block; margin-left: auto; color: #acb9cb; font-size: 12px; font-weight: 400;
  }
  .lr-settings button { padding-block: 4px; gap: 8px; }
  .lr-settings button:focus-visible { outline-offset: 2px; }
  .lr-settings .lr-copy { display: grid; grid-template-columns: 98px 1fr; align-items: baseline; gap: 10px; }
  .lr-settings strong { font-size: 14px; }
  .lr-settings small { margin-top: 0; line-height: 1.3; }
  .lr-settings footer { padding: 0; border: 0; }
  .lr-settings footer > :not(.lr-warning) { display: none; }
}
@media (max-height: 400px) and (max-width: 380px) {
  .lr-settings .lr-copy { display: block; }
}
@media (max-height: 220px) {
  .lr-settings[open] { padding-block: 4px; }
  .lr-settings section { padding-block: 6px; }
  .lr-settings h2 { display: none; }
}
@media (max-height: 170px) and (min-width: 500px) {
  .lr-settings section {
    width: min(560px, 100%); display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
    padding: 10px; column-gap: 8px;
  }
  .lr-settings button {
    border: 0; flex-wrap: wrap; justify-content: center; text-align: center;
  }
  .lr-settings .lr-copy { display: block; flex: 0 0 100%; }
  .lr-settings footer { grid-column: 1 / -1; text-align: center; }
}
`;

function createSwitch(document: Document, id: string, name: string, description: string) {
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("role", "switch");
  button.setAttribute("aria-labelledby", id);
  button.setAttribute("aria-describedby", id + "-hint");
  button.innerHTML = `<span class="lr-copy"><strong></strong><small></small></span>
    <span class="lr-value" aria-hidden="true"></span><span class="lr-track" aria-hidden="true"></span>`;
  const label = button.querySelector("strong")!;
  const hint = button.querySelector("small")!;
  const value = button.querySelector(".lr-value")!;
  label.id = id;
  label.textContent = name;
  hint.id = id + "-hint";
  hint.textContent = description;
  return {
    button, hint,
    set(checked: boolean) {
      button.setAttribute("aria-checked", String(checked));
      value.textContent = checked ? "开" : "关";
    },
  };
}

export class ControlsSettings {
  private readonly dialog: HTMLDialogElement;
  private readonly fullscreen;
  private readonly shoulders;
  private readonly faces;
  private readonly storageStatus: HTMLElement;
  private readonly listeners = new AbortController();
  private pending?: "进入" | "退出";
  private failure?: string;

  constructor(private readonly document: Document, toggle: (key: keyof ButtonSwaps) => void) {
    const dialog = this.dialog = document.createElement("dialog");
    dialog.className = "lr-settings";
    dialog.setAttribute("data-game-controls-fullscreen-overlay", "");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", "控制设置");
    Object.assign(dialog.style, {
      position: "fixed", inset: "0", width: "100vw", height: "100vh",
      maxWidth: "none", maxHeight: "none", margin: "0", border: "0",
      boxSizing: "border-box", zIndex: "2147483647",
    });
    const style = document.createElement("style");
    style.textContent = styles;
    const panel = document.createElement("section");
    panel.innerHTML = `<h2><svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
      <path d="M3 7h3m6 0h9M3 17h9m6 0h3"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>
      </svg>控制设置<span class="lr-close-hint" aria-hidden="true">Esc 或点外侧关闭</span></h2>`;
    this.fullscreen = createSwitch(document, "lr-fullscreen", "全屏", "");
    this.fullscreen.hint.setAttribute("role", "status");
    this.shoulders = createSwitch(document, "lr-shoulders", "肩键与扳机互换", "LT ↔ LB，RT ↔ RB");
    this.faces = createSwitch(document, "lr-faces", "面键互换", "N ↔ W，S ↔ E");
    const footer = document.createElement("footer");
    this.storageStatus = document.createElement("div");
    this.storageStatus.setAttribute("aria-live", "polite");
    const closeHint = document.createElement("div");
    closeHint.textContent = "按 Esc 或点击面板外侧关闭。";
    footer.append(this.storageStatus, closeHint);
    panel.append(this.fullscreen.button, this.shoulders.button, this.faces.button, footer);
    dialog.append(style, panel);
    document.body.append(dialog);

    const options = { signal: this.listeners.signal };
    this.shoulders.button.addEventListener("click", () => toggle("swapShoulders"), options);
    this.faces.button.addEventListener("click", () => toggle("swapFaceButtons"), options);
    this.fullscreen.button.addEventListener("click", () => this.toggleFullscreen(), options);
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.close();
    }, options);
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) this.close();
    }, options);
    document.addEventListener("fullscreenchange", () => {
      const focused = document.activeElement;
      this.failure = undefined;
      this.syncFullscreen();
      if (!dialog.open) return;
      // A fullscreen element may now be above the modal in the top layer.
      dialog.close();
      this.show(focused);
    }, options);
    document.addEventListener("fullscreenerror", () => {
      this.failure ??= this.pending ? this.pending + "全屏失败，请重试。" : "浏览器未能完成全屏操作。";
      this.syncFullscreen();
    }, options);
  }

  syncSwaps(swaps: ButtonSwaps, persistence: "disabled" | "failed" | "enabled"): void {
    const storageFailed = persistence === "failed";
    this.shoulders.set(swaps.swapShoulders);
    this.faces.set(swaps.swapFaceButtons);
    this.storageStatus.classList.toggle("lr-warning", storageFailed);
    this.storageStatus.textContent = persistence === "disabled" ? "" : storageFailed
      ? "按键设置仅本次生效，未能保存到浏览器。"
      : "按键设置会保存在此浏览器中。";
  }

  open(): void {
    if (this.dialog.open) return;
    this.failure = undefined;
    this.syncFullscreen();
    this.show(null);
  }

  private show(previous: Element | null): void {
    this.dialog.showModal();
    const fallback = this.fullscreen.button.disabled ? this.shoulders.button : this.fullscreen.button;
    const focus = previous instanceof HTMLButtonElement && this.dialog.contains(previous) && !previous.disabled
      ? previous : fallback;
    focus.focus({ preventScroll: true });
  }

  private close(): void {
    this.dialog.close();
    // When opened from the body, Chromium may leave focus on a hidden switch
    // until the next paint. Release keyboard capture back to the game immediately.
    const active = this.document.activeElement;
    if (active instanceof HTMLElement && this.dialog.contains(active)) active.blur();
  }

  destroy(): void {
    this.listeners.abort();
    this.close();
    this.dialog.remove();
  }

  private syncFullscreen(): void {
    const doc = this.document;
    const active = doc.fullscreenElement != null;
    const supported = active ? typeof doc.exitFullscreen === "function"
      : doc.fullscreenEnabled !== false && typeof doc.documentElement.requestFullscreen === "function";
    const { button, hint } = this.fullscreen;
    this.fullscreen.set(active);
    button.disabled = !supported;
    button.setAttribute("aria-busy", String(!!this.pending));
    button.setAttribute("aria-disabled", String(!supported || !!this.pending));
    hint.classList.toggle("lr-warning", !!this.failure);
    hint.textContent = this.failure ?? (this.pending ? "正在" + this.pending + "全屏…"
      : !supported ? (active ? "请通过浏览器退出全屏" : "当前环境无法进入全屏")
      : active ? "当前为全屏模式" : "当前为窗口模式");
  }

  private async toggleFullscreen(): Promise<void> {
    if (this.pending) return;
    this.failure = undefined;
    this.syncFullscreen();
    if (this.fullscreen.button.disabled) return;
    const doc = this.document;
    const action = this.pending = doc.fullscreenElement != null ? "退出" : "进入";
    this.syncFullscreen();
    try {
      // Call directly during native activation, before yielding to any other task.
      if (action === "退出") await doc.exitFullscreen();
      else await doc.documentElement.requestFullscreen();
    } catch {
      if (this.dialog.open) this.failure = action + "全屏失败，请重试。";
    } finally {
      this.pending = undefined;
      if (!this.listeners.signal.aborted) this.syncFullscreen();
    }
  }
}
