// Source paths are literal module identifiers. Do not normalize aliases that
// could select code outside the manifest's directory or collide with imports.
export const plainPath = (path: string) => path.length > 0 && !path.includes("\\") &&
  !path.includes("\0") && !path.split("/").some(segment => !segment || segment === "." || segment === "..") &&
  !/^[a-zA-Z]:/.test(path);
