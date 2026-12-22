import { createDemoInstallationBundle, demoInstallation, installFixture } from "./demo-installation.js";
import type { FixtureInput } from "./demo-installation.js";
import { inspectInstallationStorage, uninstallPwaInstallation } from "./installer.js";
import { startPwaProduct } from "./window-product.js";

interface PwaQualificationControl {
  inspectStorage(requiredBytes?: number): Promise<unknown>;
  uninstall(installationId?: string): Promise<void>;
  reinstall(): Promise<unknown>;
  install(bundle: FixtureInput, signal?: AbortSignal): Promise<unknown>;
  launch(installationId: string, presentation: unknown): Promise<void>;
  restart(): Promise<void>;
}

declare global {
  interface Window { __loomrealmPwaQualification: PwaQualificationControl }
}

const product = startPwaProduct(undefined, demoInstallation);
const qualification: PwaQualificationControl = Object.freeze({
  inspectStorage: (requiredBytes = 0) => inspectInstallationStorage(requiredBytes),
  uninstall: (installationId = product.state.installationId) => uninstallPwaInstallation(installationId),
  async reinstall() {
    const installed = await installFixture(createDemoInstallationBundle());
    localStorage.setItem("loomrealm-demo-installation-v2", installed.installationId);
    return { installationId: installed.installationId };
  },
  install: (bundle: FixtureInput, signal?: AbortSignal) => installFixture(bundle, signal).then(({ installationId }) => ({ installationId })),
  launch: (installationId: string, presentation: unknown) => product.restart(Object.freeze({ installationId, presentation })),
  restart: () => product.restart(),
});
window.__loomrealmPwaQualification = qualification;
