import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { productBasePath, validAppId } from "../src/product-paths.mjs";
import { buildBundle, compileProductRuntime } from "./build-bundle-core.mjs";
export { validatePwaBundlePayload } from "./build-bundle-core.mjs";
export { finalizeOfflineRelease, readPwaRelease, verifyPwaRelease } from "./finalize-offline-release.mjs";

const outputRoot = fileURLToPath(new URL("../dist/staging", import.meta.url));

export function buildPwaBundle(options) {
  return buildBundle(options, compileProductRuntime);
}

function parseArguments(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if (!["--bundle", "--app-id", "--base-path", "--output-dir"].includes(name)) {
      throw new Error("Unknown PWA bundle build argument: " + name);
    }
    const value = args[index + 1];
    if (typeof value !== "string" || value.startsWith("--")) throw new Error("Missing value for " + name);
    options[name.slice(2).replaceAll("-", "")] = value;
    index += 1;
  }
  if (!options.bundle) throw new Error("--bundle is required");
  if (!validAppId(options.appid)) throw new Error("Invalid --app-id");
  const basePath = productBasePath(options.basepath);
  return Object.freeze({
    bundlePath: resolve(options.bundle),
    appId: options.appid,
    basePath,
    outputDir: options.outputdir ? resolve(options.outputdir) : join(outputRoot, decodeURIComponent(basePath.slice(1))),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await buildPwaBundle(parseArguments(process.argv.slice(2)));
  console.log("Built generic LoomRealm PWA installation bundle");
  console.log(JSON.stringify(result));
}
