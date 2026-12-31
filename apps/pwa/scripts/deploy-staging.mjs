import { productBasePath, pathParts } from "../src/product-paths.mjs";
import { verifyPwaRelease } from "./finalize-offline-release.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const appRoot = fileURLToPath(new URL("..", import.meta.url));
const composeFile = join(appRoot, "deploy", "compose.yaml");
const releaseRootName = "releases";
const stateName = join("deploy-state", "active.env");

// One unquoted dotenv value and one portable directory component.
function validId(id) {
  return typeof id === "string" && /^[\p{L}\p{M}\p{N}._+~-]+$/u.test(id) && !id.endsWith(".");
}

export function activeId(text) {
  const match = /^PWA_RELEASE_ID=([^\r\n]+)(?:\r?\n)?$/.exec(text ?? "");
  return validId(match?.[1]) ? match[1] : null;
}

export function activeFile(id) {
  if (!validId(id)) throw new Error("Invalid release id");
  return "PWA_RELEASE_ID=" + id + "\n";
}

export async function readActiveId(root) {
  try {
    const id = activeId(await readFile(join(root, stateName), "utf8"));
    if (!id) throw new Error("Invalid active release file");
    return id;
  } catch (cause) {
    if (cause?.code === "ENOENT") return null;
    throw cause;
  }
}

export async function writeActiveId(root, id) {
  const file = join(root, stateName);
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporary, activeFile(id), { encoding: "utf8", flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: "inherit", shell: false });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

async function portPublished(port, project = null) {
  const output = await new Promise((resolve, reject) => {
    const args = ["ps", "--format", "{{.Ports}}"];
    if (project !== null) {
      args.push("--filter", `label=com.docker.compose.project=${project}`, "--filter", "label=com.docker.compose.service=web");
    }
    const child = spawn("docker", args, { shell: false });
    let text = "";
    child.stdout.on("data", (chunk) => { text += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve(text) : reject(new Error("docker ps failed")));
  });
  return output.split(/\r?\n/).some((line) => line.includes(`:${port}->80/tcp`));
}

/**
 * Probe HTTP from within the actual Web container. Docker Desktop ports
 * published only on Windows 127.0.0.1 need not be reachable from the Runner
 * through host.docker.internal; the old host-origin probe could fail even
 * when the Web container was healthy.
 *
 * A separate Windows-host check must still validate 127.0.0.1:8787 after
 * deployment; this check deliberately does not claim external reachability.
 */
async function containerSmoke(base, project, releaseDir, port) {
  const origin = "http://127.0.0.1";
  for (const file of ["", "window.js", "installation-launch.json", "installation-index.json", "service-worker.js"]) {
    const path = base + file;
    await compose(project, releaseDir, port, ["exec", "-T", "web", "wget", "-q", "-O", "/dev/null", `${origin}${path}`]);
  }
}

async function compose(project, releaseDir, port, action) {
  const args = ["compose", "-p", project, "-f", composeFile, ...action];
  const code = await run("docker", args, {
    PWA_RELEASE_DIR: releaseDir,
    PWA_HTTP_PORT: String(port),
  });
  if (code !== 0) throw new Error(`docker compose ${action.join(" ")} failed`);
}

export async function deployRelease(options) {
  const { releaseId, dataRoot, sourceDir } = options;
  if (!validId(releaseId)) throw Error("Invalid release id");
  const previous = await readActiveId(dataRoot);
  if (previous === releaseId) throw Error("Release is already active");
  const releaseDir = options.releaseDir(releaseId);
  const target = join(dataRoot, releaseRootName, releaseId);
  let attempted = false;
  try {
    if (await options.portPublished(options.candidatePort)) throw new Error("Candidate port is in use");
    await mkdir(dirname(target), { recursive: true });
    // Never merge a new checkout into a live, retained or concurrent release.
    await mkdir(target);
    try {
      await cp(sourceDir, target, { recursive: true, force: false });
      await cp(join(appRoot, "deploy", "nginx.conf"), join(target, "nginx.conf"), { force: false, errorOnExist: true });
      await options.verify?.(target);
    } catch (cause) {
      await rm(target, { recursive: true, force: true });
      throw cause;
    }
    attempted = true;
    await options.compose(options.candidateProject, releaseDir, options.candidatePort, ["up", "-d", "--force-recreate", "--wait"]);
    await options.smoke(options.candidateUrl, options.candidateProject, releaseDir, options.candidatePort);
  } catch (cause) {
    if (attempted) await options.compose(options.candidateProject, releaseDir, options.candidatePort, ["down"]).catch(() => {});
    return Object.freeze({ status: "candidate-failed", active: previous, error: cause });
  }
  await options.compose(options.candidateProject, releaseDir, options.candidatePort, ["down"]);
  try {
    await options.compose(options.officialProject, releaseDir, options.officialPort, ["up", "-d", "--force-recreate", "--wait"]);
    if (!(await options.portPublished(options.officialPort, options.officialProject))) {
      throw new Error(`Official HTTP port ${options.officialPort} is not published by the expected Web container`);
    }
    await options.smoke(options.officialUrl, options.officialProject, releaseDir, options.officialPort);
    // Commit the new active identity only after the official endpoint passes.
    await writeActiveId(options.dataRoot, releaseId);
  } catch (cause) {
    if (previous === null) {
      await options.compose(options.officialProject, releaseDir, options.officialPort, ["down"]).catch(() => {});
      await rm(join(options.dataRoot, stateName), { force: true });
    } else {
      await writeActiveId(options.dataRoot, previous);
      await options.compose(options.officialProject, options.releaseDir(previous), options.officialPort, ["up", "-d", "--force-recreate", "--wait"]);
      await options.smoke(options.officialUrl, options.officialProject, options.releaseDir(previous), options.officialPort);
    }
    return Object.freeze({ status: "rolled-back", active: previous, error: cause });
  }
  return Object.freeze({ status: "published", active: releaseId });
}

async function main() {
  const releaseId = process.env.PWA_RELEASE_ID ?? process.env.GITHUB_SHA;
  const dataRoot = process.env.PWA_DATA_ROOT ?? "";
  if (dataRoot.length === 0) throw new Error("PWA_DATA_ROOT is required");
  const candidatePort = Number(process.env.PWA_CANDIDATE_PORT ?? "8790");
  const officialPort = Number(process.env.PWA_HTTP_PORT ?? "8787");
  const engineRoot = process.env.PWA_ENGINE_DATA_ROOT ?? dataRoot;
  const base = productBasePath(process.env.PWA_BASE_PATH);
  const result = await deployRelease({
    releaseId,
    async verify(target) {
      const directory = base === "/" ? target : join(target, ...pathParts(base.slice(1, -1)));
      const product = await verifyPwaRelease(directory);
      if (product.basePath !== base) throw Error("PWA base path mismatch");
    },
    dataRoot,
    sourceDir: join(appRoot, "dist", "staging"),
    candidatePort,
    officialPort,
    candidateProject: "loomrealm-pwa-candidate",
    officialProject: "loomrealm-pwa",
    candidateUrl: base,
    officialUrl: base,
    releaseDir: (id) => join(engineRoot, "releases", id).replaceAll("\\", "/"),
    portPublished,
    compose,
    smoke: containerSmoke,
  });
  if (result.status !== "published") {
    console.error(result.status, result.error);
    process.exitCode = 1;
  } else {
    console.log(`published ${result.active}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
