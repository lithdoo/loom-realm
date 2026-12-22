import { pwaPath } from "./base-path.js";
import {
  getInstallationLaunch,
  isStoredObjectDamage,
  retireInstallation,
  readInstallationObject,
} from "./installation-store.js";

function problem(status: number, code: string, headers?: HeadersInit): Response {
  return new Response(JSON.stringify({ type: `https://loomrealm.dev/problems/${code.toLowerCase()}`, title: code, status, code }), { status, headers: { "Content-Type": "application/problem+json", "Cache-Control": "no-store", ...headers } });
}

function decode(value: string): string | null {
  let result: string;
  try { result = decodeURIComponent(value); } catch { return null; }
  if (result.length === 0 || result === "." || result === ".." || /[\\/\0:]|\p{Cc}|\p{Cs}/u.test(result)) return null;
  return result;
}

async function hash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${[...digest].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

export async function realizeExecutableRequest(request: Request, url: URL, parts: readonly string[]): Promise<Response> {
  if (request.method !== "GET") return problem(405, "METHOD_NOT_ALLOWED", { Allow: "GET" });
  if (url.search !== "") return problem(400, "SUBSYSTEM_MODULE_INVALID");
  const installationId = decode(parts[0] ?? "");
  const logicalParts = parts.slice(1).map(decode);
  if (installationId === null || logicalParts.length === 0 || logicalParts.some((value) => value === null)) return problem(400, "SUBSYSTEM_MODULE_INVALID");
  const logicalModule = (logicalParts as string[]).join("/");
  const { installation, launch } = await getInstallationLaunch(installationId);
  if (!installation || (installation.sourceV2 && installation.sourceV2.scope !== pwaPath("/"))) return problem(404, "INSTALLATION_NOT_FOUND");
  if (installation.state !== "complete") return problem(409, "INSTALLATION_INCOMPLETE");
  if (!launch) {
    await retireInstallation(installation);
    return problem(422, "CONTENT_INTEGRITY_FAILED");
  }
  const entry = launch.executableIndex.find((candidate) => candidate.logicalModule === logicalModule);
  if (entry === undefined) return problem(404, "SUBSYSTEM_MODULE_NOT_FOUND");
  let bytes: Uint8Array<ArrayBuffer>;
  try { bytes = await readInstallationObject(installation.rootId, entry); }
  catch (error) {
    if (!isStoredObjectDamage(error)) throw error;
    await retireInstallation(installation);
    return problem(422, "CONTENT_INTEGRITY_FAILED");
  }
  if (bytes.byteLength !== entry.size || await hash(bytes) !== entry.contentVersion) {
    await retireInstallation(installation);
    return problem(422, "CONTENT_INTEGRITY_FAILED");
  }
  return new Response(bytes, { status: 200, headers: {
    "Content-Type": "text/javascript; charset=utf-8",
    "Content-Length": String(entry.size),
    "X-Loom-Content-Version": entry.contentVersion,
    "ETag": `"${entry.contentVersion}"`,
    "Cache-Control": "no-store",
  } });
}
