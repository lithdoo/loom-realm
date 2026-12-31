// Product identity is opaque. Only the transport and filesystem paths have
// path grammar. Validate decoded segments before URL() can remove dot segments.
export function validAppId(id) {
  return typeof id === "string" && id.length > 0 && !/[\p{Cc}\p{Cs}]/u.test(id);
}

const origin = "https://product.invalid";
export function pathParts(path) {
  return path.split("/").map(segment => {
    const decoded = decodeURIComponent(segment);
    if (!decoded || decoded === "." || decoded === ".." || /[/\\:\p{Cc}\p{Cs}]/u.test(decoded) ||
        /[. ]$/.test(decoded)) throw TypeError("Unsafe PWA path segment");
    return decoded;
  });
}

export function productBasePath(path) {
  if (path === "/") return path;
  if (typeof path !== "string" || !path.startsWith("/") || !path.endsWith("/") ||
      /[?#\p{Cc}\p{Cs}]/u.test(path)) throw TypeError("Invalid PWA base path");
  pathParts(path.slice(1, -1));
  return new URL(path, origin).pathname;
}

export function productAssetPath(value) {
  if (typeof value !== "string" || /[#\\\p{Cc}\p{Cs}]/u.test(value) || value !== value.trim()) {
    throw TypeError("Invalid offline path");
  }
  pathParts(value.split("?")[0]);
  const url = new URL("/" + value, origin);
  return url.pathname.slice(1) + url.search;
}
