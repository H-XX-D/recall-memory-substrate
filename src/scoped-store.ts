import type { Store } from "./types.js";

/** Bind a local store to a known graph identity without changing its cells. */
export function scopeStore<T extends Store>(store: T, graph: string): T {
  const localKey = (key: string): string | undefined => {
    const separator = key.indexOf(":");
    if (separator < 0) return key;
    return key.slice(0, separator) === graph ? key.slice(separator + 1) : undefined;
  };
  const singleLookups = new Set(["get", "getByHandle", "getHyperedge", "getDagOverlay"]);
  return new Proxy(store, {
    get(target, property) {
      if (property === "graphName") return graph;
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (singleLookups.has(String(property)) || property === "findByKeyPrefix" || property === "neighbors" || property === "hyperedgesForCell") {
        return (key: string, ...rest: unknown[]) => {
          const local = localKey(key);
          if (local === undefined) return singleLookups.has(String(property)) ? undefined : [];
          return value.call(target, local, ...rest);
        };
      }
      // SQLite/native methods must retain their original receiver. Atomic
      // admission still uses the same connection and transaction depth.
      return value.bind(target);
    },
  });
}
