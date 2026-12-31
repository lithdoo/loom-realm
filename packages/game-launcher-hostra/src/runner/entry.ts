import { parseRunnerBootstrap, runBootstrap } from "./bootstrap.js";
import { createRunnerDataProvisioning } from "./data-provisioning.js";
import { CONTENT_ACCESS_ENV_KEY, parseHostraContentAccess } from "../content-access.js";
import {
  parseSessionEventsEndpoint,
  SESSION_EVENTS_ENDPOINT_ENV_KEY,
} from "./session-events.js";

const encodedContentAccess = process.env[CONTENT_ACCESS_ENV_KEY];
const encodedSessionEventsEndpoint = process.env[SESSION_EVENTS_ENDPOINT_ENV_KEY];
delete process.env[CONTENT_ACCESS_ENV_KEY];
delete process.env[SESSION_EVENTS_ENDPOINT_ENV_KEY];

const dataProvisioning = createRunnerDataProvisioning();
try {
  process.stdin.setEncoding("utf8");
  let encoded = "";
  for await (const fragment of process.stdin) encoded += fragment;
  const bootstrap = parseRunnerBootstrap(encoded);
  encoded = "";
  const sessionEventsEndpoint = parseSessionEventsEndpoint(encodedSessionEventsEndpoint);
  const contentAccess = encodedContentAccess === undefined ? undefined : parseHostraContentAccess(encodedContentAccess);
  await runBootstrap(bootstrap, sessionEventsEndpoint, dataProvisioning, contentAccess);
} catch {
  // Bootstrap parsing and the first State/Event binding can fail before
  // runBootstrap takes responsibility for releasing the IPC subscription.
  dataProvisioning?.close();
  if (process.connected) process.disconnect();
  // Parent authority consumes physical exit/control-loss facts. Do not print
  // bootstrap credentials, endpoints, module paths, or untrusted causes.
  process.exitCode = 1;
}
