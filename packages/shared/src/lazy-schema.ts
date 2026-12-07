import type { z } from "zod";

interface LazySchemaSlot<T extends object> {
  f: (() => T) | undefined;
  r: T | undefined;
}

/**
 * Internal probe symbol: `LAZY_UNMATERIALIZED in schema` returns `true` while a
 * `lazySchema` proxy has not yet run its factory, without triggering materialization.
 */
export const LAZY_UNMATERIALIZED: unique symbol = Symbol(
  "armadra.lazySchema.unmaterialized",
);

function materialize<T extends object>(slot: LazySchemaSlot<T>): T {
  let real = slot.r;
  if (real === undefined) {
    const factory = slot.f;
    if (factory === undefined) {
      throw new Error("lazySchema factory already consumed without result");
    }
    real = factory();
    slot.r = real;
    slot.f = undefined;
  }
  return real;
}

const LAZY_SCHEMA_HANDLER: ProxyHandler<LazySchemaSlot<object>> = {
  get(slot, prop) {
    const target = materialize(slot);
    const value: unknown = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
  has(slot, prop) {
    if (prop === LAZY_UNMATERIALIZED) return slot.r === undefined;
    return Reflect.has(materialize(slot), prop);
  },
  ownKeys(slot) {
    return Reflect.ownKeys(materialize(slot));
  },
  getOwnPropertyDescriptor(slot, prop) {
    const desc = Reflect.getOwnPropertyDescriptor(materialize(slot), prop);
    return desc !== undefined && !desc.configurable
      ? { ...desc, configurable: true }
      : desc;
  },
  getPrototypeOf(slot) {
    return Reflect.getPrototypeOf(materialize(slot));
  },
  set(slot, prop, value) {
    return Reflect.set(materialize(slot), prop, value);
  },
  defineProperty(slot, prop, descriptor) {
    return Reflect.defineProperty(materialize(slot), prop, descriptor);
  },
  deleteProperty(slot, prop) {
    return Reflect.deleteProperty(materialize(slot), prop);
  },
};

/**
 * Defer Zod 4 schema construction until first property access.
 *
 * Each Zod 4 classic instance carries per-instance metadata and closures; eagerly
 * building all ~9,700 schema nodes in `@armadra/shared` at import time costs tens of
 * MiB of heap and ~100 MiB of RSS even when most procedures/schemas are never used
 * (e.g. production `outputSchema`s are stripped when `validateOutput` is off, and most
 * `api/*` schemas are only parsed by the web client).
 *
 * The returned Proxy preserves the exact TypeScript type `T`, prototype / `instanceof`,
 * Standard Schema (`~standard`), Zod internals (`_zod`, `def`, `shape`), and OpenAPI
 * generation output byte-for-byte, while allocating ~130 bytes until materialized.
 */
export function lazySchema<T extends z.ZodType>(factory: () => T): T {
  return new Proxy(
    { f: factory, r: undefined } as LazySchemaSlot<object>,
    LAZY_SCHEMA_HANDLER,
  ) as unknown as T;
}
