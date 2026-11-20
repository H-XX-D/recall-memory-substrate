// Address resolution within a single cell. Field walks (the `-` separator) resolve
// against the cell object here; edge hops (the `.` separator) cross to other cells
// and need the store, so they resolve in R2, not R0.

export function selectField(obj: unknown, names: string[]): unknown {
  let cur: unknown = obj;
  for (const name of names) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[name];
  }
  return cur;
}

// The documented content.* expansion handles address the flat v5 content
// fields. Keep this alias narrow; other paths retain their exact meaning.
export function cellFieldPath(names: string[]): string[] {
  return names[0] === "content" && ["title", "summary", "body"].includes(names[1] ?? "")
    ? names.slice(1) : names;
}
