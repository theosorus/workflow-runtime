/**
 * Copies a value coming out of the script VM into plain host data. Functions
 * are dropped (as JSON.stringify would), cycles are preserved, and nothing
 * of the script realm survives in the copy. Used for agent options, workflow
 * args and results.
 */
export function toHost(value: unknown, seen: Map<object, unknown> = new Map()): unknown {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'function') return undefined;
  if (type !== 'object') return value;
  const object = value as object;
  if (seen.has(object)) return seen.get(object);

  if (Array.isArray(object)) {
    const out: unknown[] = [];
    seen.set(object, out);
    for (let i = 0; i < object.length; i++) out.push(toHost(object[i], seen));
    return out;
  }
  const tag = Object.prototype.toString.call(object);
  if (tag === '[object Date]') {
    const out = new Date(Date.prototype.getTime.call(object));
    seen.set(object, out);
    return out;
  }
  if (tag === '[object Map]') {
    const out = new Map<unknown, unknown>();
    seen.set(object, out);
    Map.prototype.forEach.call(object, (v: unknown, k: unknown) => out.set(toHost(k, seen), toHost(v, seen)));
    return out;
  }
  if (tag === '[object Set]') {
    const out = new Set<unknown>();
    seen.set(object, out);
    Set.prototype.forEach.call(object, (v: unknown) => out.add(toHost(v, seen)));
    return out;
  }
  if (tag === '[object Error]') {
    const source = object as { name?: unknown; message?: unknown };
    const out = { name: String(source.name), message: String(source.message) };
    seen.set(object, out);
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(object, out);
  for (const key of Object.keys(object)) {
    const raw = (object as Record<string, unknown>)[key];
    if (typeof raw === 'function') continue;
    Object.defineProperty(out, key, { value: toHost(raw, seen), writable: true, enumerable: true, configurable: true });
  }
  return out;
}
