import type { BbPluginApi, PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const BUILTIN_ANTIGRAVITY_PROVIDER_ID = "acp-antigravity" as const;
export const BUILTIN_PROVIDER_RPC_TAG = "builtin-provider" as const;
export const BUILTIN_CONFLICT_DISMISSED_KV_KEY = "builtinConflictDismissed" as const;

const emptyInputSchema = z.object({}).strict();

export const builtinProviderStatusSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("absent"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("present"),
      providerId: z.literal(BUILTIN_ANTIGRAVITY_PROVIDER_ID),
      displayName: z.string().min(1),
      enabled: z.boolean(),
      available: z.boolean(),
      openThreadCount: z.number().int().nonnegative().nullable(),
      dismissed: z.boolean(),
    })
    .strict(),
]);

export type BuiltinProviderStatus = z.infer<typeof builtinProviderStatusSchema>;
export type PresentBuiltinProviderStatus = Extract<BuiltinProviderStatus, { kind: "present" }>;
export type BuiltinProviderNoticeMode = "clean-hide" | "active-threads" | "unknown-threads";

export const builtinProviderRpcContract = {
  getBuiltinProviderStatus: {
    input: emptyInputSchema,
    output: builtinProviderStatusSchema,
    tags: () => [BUILTIN_PROVIDER_RPC_TAG],
  },
  setBuiltinProviderEnabled: {
    input: z
      .object({
        enabled: z.boolean(),
      })
      .strict(),
    output: builtinProviderStatusSchema,
  },
  dismissBuiltinProviderNotice: {
    input: emptyInputSchema,
    output: builtinProviderStatusSchema,
  },
} as const satisfies PluginRpcContract;

export function shouldShowBuiltinProviderNotice(
  status: BuiltinProviderStatus | undefined,
): status is PresentBuiltinProviderStatus {
  return status?.kind === "present" && status.enabled && status.available && !status.dismissed;
}

export function builtinProviderNoticeMode(
  status: PresentBuiltinProviderStatus,
): BuiltinProviderNoticeMode {
  if (status.openThreadCount === 0) return "clean-hide";
  if (status.openThreadCount === null) return "unknown-threads";
  return "active-threads";
}

interface CatalogProviderLike {
  id: string;
  displayName?: string;
  enabled?: boolean;
  available?: boolean;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Registers RPC handlers and thread lifecycle invalidation for BB's built-in
 * `acp-antigravity` provider coexistence controls.
 *
 * Never calls `bb.sdk.providers.setEnabled` automatically on startup; every
 * provider enable/disable change happens only inside the explicit user-triggered
 * `setBuiltinProviderEnabled` RPC.
 */
export function registerBuiltinProviderCoexistence(bb: Partial<BbPluginApi>): void {
  if (!bb.rpc?.register) return;

  async function readDismissed(): Promise<boolean> {
    const kvGet = bb.storage?.kv?.get;
    if (typeof kvGet !== "function") return false;
    try {
      return (await kvGet<boolean>(BUILTIN_CONFLICT_DISMISSED_KV_KEY)) === true;
    } catch (error) {
      bb.log?.debug?.(`Failed to read ${BUILTIN_CONFLICT_DISMISSED_KV_KEY}: ${formatError(error)}`);
      return false;
    }
  }

  async function readOpenThreadCount(signal?: AbortSignal): Promise<number | null> {
    const countThreads = bb.sdk?.threads?.count;
    if (typeof countThreads !== "function") return null;
    try {
      const response = await countThreads({
        providerId: BUILTIN_ANTIGRAVITY_PROVIDER_ID,
        ...(signal ? { signal } : {}),
      });
      return typeof response?.total === "number" &&
        Number.isInteger(response.total) &&
        response.total >= 0
        ? response.total
        : null;
    } catch (error) {
      bb.log?.debug?.(`Failed to count ${BUILTIN_ANTIGRAVITY_PROVIDER_ID} threads: ${formatError(error)}`);
      return null;
    }
  }

  async function readCatalog(): Promise<readonly CatalogProviderLike[] | null> {
    const fetchCatalog = bb.sdk?.providers?.catalog;
    if (typeof fetchCatalog !== "function") return null;
    try {
      const entries = await fetchCatalog();
      return Array.isArray(entries) ? entries : null;
    } catch (error) {
      bb.log?.debug?.(`Failed to read BB provider catalog: ${formatError(error)}`);
      return null;
    }
  }

  async function buildStatus(
    catalog: readonly CatalogProviderLike[] | null,
    signal?: AbortSignal,
  ): Promise<BuiltinProviderStatus> {
    const entry = catalog?.find((item) => item.id === BUILTIN_ANTIGRAVITY_PROVIDER_ID);
    if (!entry) return { kind: "absent" };

    const [openThreadCount, dismissed] = await Promise.all([
      readOpenThreadCount(signal),
      readDismissed(),
    ]);
    const displayName =
      typeof entry.displayName === "string" && entry.displayName.trim().length > 0
        ? entry.displayName.trim()
        : "Antigravity";

    return {
      kind: "present",
      providerId: BUILTIN_ANTIGRAVITY_PROVIDER_ID,
      displayName,
      enabled: entry.enabled === true,
      available: entry.available === true,
      openThreadCount,
      dismissed,
    };
  }

  bb.rpc.register(builtinProviderRpcContract, {
    async getBuiltinProviderStatus(_input, context) {
      const catalog = await readCatalog();
      return buildStatus(catalog, context.experimental_signal);
    },

    async setBuiltinProviderEnabled({ enabled }, context) {
      const setEnabled = bb.sdk?.providers?.setEnabled;
      if (typeof setEnabled !== "function") {
        throw new Error("BB provider management API is unavailable in this version.");
      }

      const updated = await setEnabled({
        providerId: BUILTIN_ANTIGRAVITY_PROVIDER_ID,
        enabled,
      });

      if (!enabled) {
        const kvSet = bb.storage?.kv?.set;
        if (typeof kvSet === "function") {
          try {
            await kvSet(BUILTIN_CONFLICT_DISMISSED_KV_KEY, true);
          } catch (error) {
            bb.log?.warn?.(`Failed to save ${BUILTIN_CONFLICT_DISMISSED_KV_KEY}: ${formatError(error)}`);
          }
        }
      }

      bb.rpc?.experimental_invalidate?.([BUILTIN_PROVIDER_RPC_TAG]);
      const catalog = Array.isArray(updated) ? updated : await readCatalog();
      return buildStatus(catalog, context.experimental_signal);
    },

    async dismissBuiltinProviderNotice(_input, context) {
      const kvSet = bb.storage?.kv?.set;
      if (typeof kvSet !== "function") {
        throw new Error("Plugin KV storage is unavailable.");
      }
      await kvSet(BUILTIN_CONFLICT_DISMISSED_KV_KEY, true);
      bb.rpc?.experimental_invalidate?.([BUILTIN_PROVIDER_RPC_TAG]);
      const catalog = await readCatalog();
      return buildStatus(catalog, context.experimental_signal);
    },
  });

  const invalidateIfBuiltinThread = ({ thread }: { thread?: { providerId?: string } }) => {
    if (thread?.providerId === BUILTIN_ANTIGRAVITY_PROVIDER_ID) {
      bb.rpc?.experimental_invalidate?.([BUILTIN_PROVIDER_RPC_TAG]);
    }
  };

  bb.events?.on?.("thread.created", invalidateIfBuiltinThread);
  bb.events?.on?.("thread.archived", invalidateIfBuiltinThread);
  bb.events?.on?.("thread.unarchived", invalidateIfBuiltinThread);
  bb.events?.on?.("thread.deleted", invalidateIfBuiltinThread);
}
