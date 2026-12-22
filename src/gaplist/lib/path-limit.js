export const PATH_LIMIT = 180;

export function pathLength(value) {
  return [...String(value ?? "")].length;
}

export function longestPath(paths) {
  let longest = "";
  for (const item of paths || []) {
    const text = String(item ?? "");
    if (pathLength(text) > pathLength(longest)) longest = text;
  }
  return { path: longest, length: pathLength(longest) };
}
