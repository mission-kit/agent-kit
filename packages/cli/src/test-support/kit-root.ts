/**
 * Test seam for the install target root (ADR 2026-12-22_neutral-layout-missionkit-folder,
 * 4g): loads a module, with everything it imports, as if `KIT_DIR` had another value.
 *
 * It replaces the exports of `dashboard/lib/kit-paths.mjs` in a fresh module graph, so
 * constants derived at import time follow too. The source root stays what it is. Nothing in
 * production code knows about it: no option, no environment variable. A child process that a
 * test starts still sees the real value.
 */
import { vi } from "vitest";

const MODULE = "../../../../dashboard/lib/kit-paths.mjs";

/** Target roots that install, update and doctor are tested with. */
export const TESTED_KIT_ROOTS = [".cursor", ".missionkit"] as const;

/**
 * Run `load` (dynamic imports only) with the target root at `target`. The returned modules
 * keep that value; imports made after this call get the real one again.
 */
export async function importAtKitRoot<T>(target: string, load: () => Promise<T>): Promise<T> {
  vi.resetModules();
  vi.doMock(MODULE, async (importOriginal) => {
    const original =
      await importOriginal<typeof import("../../../../dashboard/lib/kit-paths.mjs")>();
    return { ...original, ...original.kitLayout({ target }) };
  });
  try {
    return await load();
  } finally {
    vi.doUnmock(MODULE);
    vi.resetModules();
  }
}
