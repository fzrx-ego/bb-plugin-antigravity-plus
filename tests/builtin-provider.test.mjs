import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILTIN_ANTIGRAVITY_PROVIDER_ID,
  BUILTIN_CONFLICT_DISMISSED_KV_KEY,
  BUILTIN_PROVIDER_RPC_TAG,
  builtinProviderNoticeMode,
  builtinProviderRpcContract,
  builtinProviderStatusSchema,
  registerBuiltinProviderCoexistence,
  shouldShowBuiltinProviderNotice,
} from "../builtin-provider.ts";

function createFakeBb({
  catalogEntries = [
    {
      id: BUILTIN_ANTIGRAVITY_PROVIDER_ID,
      displayName: "Antigravity",
      enabled: true,
      available: true,
    },
  ],
  catalogError = null,
  openThreadCount = 0,
  threadCountError = null,
  setEnabledError = null,
  kvInitial = {},
  kvSetError = null,
  kvGetError = null,
  omitProvidersSdk = false,
  omitThreadsSdk = false,
  omitKv = false,
} = {}) {
  const entries = catalogEntries.map((entry) => ({ ...entry }));
  const kvStore = new Map(Object.entries(kvInitial));
  const rpcHandlers = new Map();
  const eventHandlers = new Map();
  const invalidatedTags = [];
  const setEnabledCalls = [];
  const threadCountCalls = [];

  const bb = {
    log: { debug() {}, warn() {}, info() {}, error() {} },
    rpc: {
      register(contract, handlers) {
        for (const [name, handler] of Object.entries(handlers)) {
          assert.ok(name in contract, `Handler ${name} missing from contract`);
          rpcHandlers.set(name, { contract: contract[name], handler });
        }
      },
      experimental_invalidate(tags) {
        invalidatedTags.push([...tags]);
      },
    },
    events: {
      on(event, handler) {
        const list = eventHandlers.get(event) ?? [];
        list.push(handler);
        eventHandlers.set(event, list);
      },
    },
    storage: omitKv
      ? undefined
      : {
          kv: {
            async get(key) {
              if (kvGetError) throw kvGetError;
              return kvStore.get(key);
            },
            async set(key, value) {
              if (kvSetError) throw kvSetError;
              kvStore.set(key, value);
            },
          },
        },
    sdk: {
      providers: omitProvidersSdk
        ? undefined
        : {
            async catalog() {
              if (catalogError) throw catalogError;
              return entries.map((entry) => ({ ...entry }));
            },
            async setEnabled({ providerId, enabled }) {
              setEnabledCalls.push({ providerId, enabled });
              if (setEnabledError) throw setEnabledError;
              const match = entries.find((entry) => entry.id === providerId);
              if (!match) {
                throw new Error(`Unknown provider "${providerId}".`);
              }
              match.enabled = enabled;
              return entries.map((entry) => ({ ...entry }));
            },
          },
      threads: omitThreadsSdk
        ? undefined
        : {
            async count(args) {
              threadCountCalls.push(args);
              if (threadCountError) throw threadCountError;
              return { total: openThreadCount };
            },
          },
    },
  };

  async function callRpc(method, input = {}) {
    const entry = rpcHandlers.get(method);
    assert.ok(entry, `RPC method ${method} was not registered`);
    const parsedInput = entry.contract.input.parse(input);
    const result = await entry.handler(parsedInput, {
      experimental_caller: "client",
      experimental_signal: new AbortController().signal,
    });
    return entry.contract.output.parse(result);
  }

  function emitEvent(event, payload) {
    for (const handler of eventHandlers.get(event) ?? []) {
      handler(payload);
    }
  }

  return {
    bb,
    callRpc,
    emitEvent,
    entries,
    kvStore,
    invalidatedTags,
    setEnabledCalls,
    threadCountCalls,
  };
}

test("registerBuiltinProviderCoexistence never auto-disables built-in provider on startup", async () => {
  const env = createFakeBb({ openThreadCount: 0 });
  registerBuiltinProviderCoexistence(env.bb);

  assert.deepEqual(env.setEnabledCalls, [], "startup must never call bb.sdk.providers.setEnabled");
  const status = await env.callRpc("getBuiltinProviderStatus");
  assert.deepEqual(status, {
    kind: "present",
    providerId: BUILTIN_ANTIGRAVITY_PROVIDER_ID,
    displayName: "Antigravity",
    enabled: true,
    available: true,
    openThreadCount: 0,
    dismissed: false,
  });
  assert.equal(shouldShowBuiltinProviderNotice(status), true);
  assert.equal(builtinProviderNoticeMode(status), "clean-hide");
  assert.equal(env.threadCountCalls.length, 1);
  assert.equal(env.threadCountCalls[0].providerId, BUILTIN_ANTIGRAVITY_PROVIDER_ID);
});

test("returns absent when built-in acp-antigravity is not in provider catalog or SDK is unavailable", async () => {
  const noBuiltin = createFakeBb({
    catalogEntries: [
      { id: "antigravity-plus", displayName: "Antigravity Provider +", enabled: true, available: true },
    ],
  });
  registerBuiltinProviderCoexistence(noBuiltin.bb);
  const absentStatus = await noBuiltin.callRpc("getBuiltinProviderStatus");
  assert.deepEqual(absentStatus, { kind: "absent" });
  assert.equal(shouldShowBuiltinProviderNotice(absentStatus), false);
  assert.equal(noBuiltin.threadCountCalls.length, 0, "must skip thread count when built-in provider is absent");

  const missingSdk = createFakeBb({ omitProvidersSdk: true });
  registerBuiltinProviderCoexistence(missingSdk.bb);
  assert.deepEqual(await missingSdk.callRpc("getBuiltinProviderStatus"), { kind: "absent" });

  const failingCatalog = createFakeBb({ catalogError: new Error("catalog offline") });
  registerBuiltinProviderCoexistence(failingCatalog.bb);
  assert.deepEqual(await failingCatalog.callRpc("getBuiltinProviderStatus"), { kind: "absent" });

  const unavailableBuiltin = createFakeBb({
    catalogEntries: [
      { id: BUILTIN_ANTIGRAVITY_PROVIDER_ID, displayName: "Antigravity", enabled: true, available: false },
    ],
  });
  registerBuiltinProviderCoexistence(unavailableBuiltin.bb);
  const unavailableStatus = await unavailableBuiltin.callRpc("getBuiltinProviderStatus");
  assert.equal(unavailableStatus.kind, "present");
  assert.equal(unavailableStatus.available, false);
  assert.equal(
    shouldShowBuiltinProviderNotice(unavailableStatus),
    false,
    "floating notice must stay hidden when built-in provider is unavailable",
  );
});

test("reports active open thread count and degrades honestly to null when threads.count fails", async () => {
  const active = createFakeBb({ openThreadCount: 3 });
  registerBuiltinProviderCoexistence(active.bb);
  const status = await active.callRpc("getBuiltinProviderStatus");
  assert.equal(status.kind, "present");
  assert.equal(status.openThreadCount, 3);
  assert.equal(shouldShowBuiltinProviderNotice(status), true);
  assert.equal(builtinProviderNoticeMode(status), "active-threads");

  const unknownCount = createFakeBb({ threadCountError: new Error("db busy") });
  registerBuiltinProviderCoexistence(unknownCount.bb);
  const fallback = await unknownCount.callRpc("getBuiltinProviderStatus");
  assert.equal(fallback.kind, "present");
  assert.equal(fallback.openThreadCount, null, "failed count must not fabricate 0 open threads");
  assert.equal(shouldShowBuiltinProviderNotice(fallback), true);
  assert.equal(builtinProviderNoticeMode(fallback), "unknown-threads");
});

test("dismissBuiltinProviderNotice persists dismissal without disabling the built-in provider", async () => {
  const env = createFakeBb({ openThreadCount: 2 });
  registerBuiltinProviderCoexistence(env.bb);

  const dismissed = await env.callRpc("dismissBuiltinProviderNotice");
  assert.deepEqual(env.setEnabledCalls, []);
  assert.equal(env.kvStore.get(BUILTIN_CONFLICT_DISMISSED_KV_KEY), true);
  assert.deepEqual(env.invalidatedTags, [[BUILTIN_PROVIDER_RPC_TAG]]);
  assert.equal(dismissed.kind, "present");
  assert.equal(dismissed.enabled, true);
  assert.equal(dismissed.dismissed, true);
  assert.equal(shouldShowBuiltinProviderNotice(dismissed), false);
});

test("setBuiltinProviderEnabled disables, dismisses, and re-enables built-in provider on explicit action", async () => {
  const env = createFakeBb({ openThreadCount: 0 });
  registerBuiltinProviderCoexistence(env.bb);

  const disabled = await env.callRpc("setBuiltinProviderEnabled", { enabled: false });
  assert.deepEqual(env.setEnabledCalls, [
    { providerId: BUILTIN_ANTIGRAVITY_PROVIDER_ID, enabled: false },
  ]);
  assert.equal(env.kvStore.get(BUILTIN_CONFLICT_DISMISSED_KV_KEY), true);
  assert.deepEqual(env.invalidatedTags, [[BUILTIN_PROVIDER_RPC_TAG]]);
  assert.equal(disabled.kind, "present");
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.dismissed, true);
  assert.equal(shouldShowBuiltinProviderNotice(disabled), false);

  const reenabled = await env.callRpc("setBuiltinProviderEnabled", { enabled: true });
  assert.deepEqual(env.setEnabledCalls, [
    { providerId: BUILTIN_ANTIGRAVITY_PROVIDER_ID, enabled: false },
    { providerId: BUILTIN_ANTIGRAVITY_PROVIDER_ID, enabled: true },
  ]);
  assert.equal(reenabled.kind, "present");
  assert.equal(reenabled.enabled, true);
  assert.equal(reenabled.dismissed, true, "re-enabling from settings must not reopen the one-time notice");
  assert.equal(shouldShowBuiltinProviderNotice(reenabled), false);
});

test("setBuiltinProviderEnabled surfaces errors and handles KV persistence failures gracefully after disable", async () => {
  const unavailable = createFakeBb({
    setEnabledError: new Error("Provider acp-antigravity is unavailable"),
  });
  registerBuiltinProviderCoexistence(unavailable.bb);
  await assert.rejects(
    () => unavailable.callRpc("setBuiltinProviderEnabled", { enabled: true }),
    /unavailable/,
  );

  const kvFailing = createFakeBb({ kvSetError: new Error("sqlite busy") });
  registerBuiltinProviderCoexistence(kvFailing.bb);
  const disabled = await kvFailing.callRpc("setBuiltinProviderEnabled", { enabled: false });
  assert.equal(disabled.kind, "present");
  assert.equal(disabled.enabled, false);
  assert.equal(shouldShowBuiltinProviderNotice(disabled), false);

  await assert.rejects(
    () => kvFailing.callRpc("dismissBuiltinProviderNotice"),
    /sqlite busy/,
  );
});

test("invalidates cached status only when built-in acp-antigravity thread lifecycle events fire", () => {
  const env = createFakeBb();
  registerBuiltinProviderCoexistence(env.bb);

  env.emitEvent("thread.created", { thread: { id: "t1", providerId: "antigravity-plus" } });
  env.emitEvent("thread.archived", { thread: { id: "t2", providerId: "codex" } });
  assert.deepEqual(env.invalidatedTags, []);

  env.emitEvent("thread.created", { thread: { id: "t3", providerId: BUILTIN_ANTIGRAVITY_PROVIDER_ID } });
  env.emitEvent("thread.archived", { thread: { id: "t3", providerId: BUILTIN_ANTIGRAVITY_PROVIDER_ID } });
  env.emitEvent("thread.unarchived", { thread: { id: "t3", providerId: BUILTIN_ANTIGRAVITY_PROVIDER_ID } });
  env.emitEvent("thread.deleted", { thread: { id: "t3", providerId: BUILTIN_ANTIGRAVITY_PROVIDER_ID } });
  assert.equal(env.invalidatedTags.length, 4);
  assert.deepEqual(env.invalidatedTags[0], [BUILTIN_PROVIDER_RPC_TAG]);
});

test("contract schemas reject invalid states and register no-ops cleanly when bb.rpc is absent", () => {
  assert.doesNotThrow(() => registerBuiltinProviderCoexistence({}));
  assert.throws(() =>
    builtinProviderStatusSchema.parse({
      kind: "absent",
      enabled: true,
    }),
  );
  assert.deepEqual(
    builtinProviderRpcContract.getBuiltinProviderStatus.tags({}),
    [BUILTIN_PROVIDER_RPC_TAG],
  );
});
