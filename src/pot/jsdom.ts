import Module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Loads jsdom in a way that survives bundling.
 *
 * jsdom resolves the path of its synchronous-XHR worker at module load
 * (`require.resolve("./xhr-sync-worker.js")` in `XMLHttpRequest-impl.js`). A bundler such as
 * `bun build` rewrites that call to the build machine's absolute path, so any bundle deployed
 * without `node_modules` fails to load jsdom before it can be used. untube never issues a
 * synchronous XHR, so the worker is never spawned; the one resolution is pointed at a path that
 * does not need to exist while jsdom loads, then the resolver is restored.
 */

type ResolveFilename = (request: string, parent?: unknown, isMain?: boolean, options?: unknown) => string;

let pending: Promise<typeof import("jsdom")> | null = null;

export function loadJsdom(): Promise<typeof import("jsdom")> {
  pending ??= importJsdom().catch((error: unknown) => {
    pending = null;
    throw error;
  });
  return pending;
}

async function importJsdom(): Promise<typeof import("jsdom")> {
  const resolver = Module as unknown as { _resolveFilename?: ResolveFilename };
  const original = resolver._resolveFilename;
  if (typeof original !== "function") {
    // A non-Node runtime (for example `bun main.js`) does not use this resolver.
    return import("jsdom");
  }

  const stub = join(tmpdir(), "untube-jsdom-xhr-sync-worker.js");
  resolver._resolveFilename = function (request: string, ...rest: unknown[]): string {
    if (typeof request === "string" && request.endsWith("xhr-sync-worker.js")) return stub;
    return original.apply(this, [request, ...rest] as Parameters<ResolveFilename>);
  };
  try {
    return await import("jsdom");
  } finally {
    resolver._resolveFilename = original;
  }
}
