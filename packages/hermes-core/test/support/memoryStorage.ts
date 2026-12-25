import type { StoragePort } from "../../src/store.ts";

export function memoryStorage(initial: Record<string, string> = {}): StoragePort {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem(key, value) {
      values.set(key, value);
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}
