if (!customElements.get("lr-demo-panel")) {
  customElements.define("lr-demo-panel", class extends HTMLElement {
    receiveRenderData(data: Readonly<Record<string, unknown>>): void {
      this.textContent = typeof data.title === "string" ? data.title : "";
    }
  });
}
