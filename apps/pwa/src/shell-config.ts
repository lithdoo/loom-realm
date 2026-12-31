const defaults = {
  lang: "en", failed: "Unable to start this application.", trial: "An update is ready for verification.",
  repair: "Repair online", retry: "Retry", local: "Open verified version", runTrial: "Try update",
  restart: "Close all application windows and reopen online.",
};

declare const __LOOMREALM_PRODUCT_SHELL__: {
  routes: string[];
  recovery: Partial<typeof defaults>;
};

const shell = typeof __LOOMREALM_PRODUCT_SHELL__ === "undefined" ? undefined : __LOOMREALM_PRODUCT_SHELL__;
export const routes = new Set(["", "index.html", ...(shell?.routes ?? [])]);
export const recovery = { ...defaults, ...shell?.recovery };

const commands = ["lr-local", "lr-trial", "lr-repair", "lr-update", "lr-previous"] as const;
export type NavigationAction = typeof commands[number];

export function navigationAction(url: URL): NavigationAction | undefined {
  const actions = commands.filter(key => url.searchParams.has(key));
  const action = actions[0];
  if (action && (actions.length !== 1 || url.searchParams.getAll(action).length !== 1 ||
      url.searchParams.get(action) !== "1")) throw Error("Ambiguous PWA navigation command");
  return action;
}

export function navigationUrl(current: string, action?: NavigationAction): string {
  const url = new URL(current);
  // Do not reserialize the product's query (e.g. change %20 to +).
  const query = url.search.slice(1).split("&").filter(part => {
    const key = new URLSearchParams(part).keys().next().value;
    return part && !commands.some(name => name === key);
  });
  if (action) query.push(action + "=1");
  url.search = query.join("&");
  return url.href;
}
