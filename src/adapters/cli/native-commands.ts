/**
 * CLI-native slash-command catalog: discovery, cache, and passthrough feeding.
 *
 * Why: botmux routes slash commands by an explicit allowlist. Everything else
 * (`/share`, `/todo`, `/jobs`, `/handoff`, `/skill:<name>`, …) falls through to
 * the model as prompt text, so the CLI's own command surface is unreachable
 * from IM. Enumerating each CLI by hand does not survive CLI upgrades.
 *
 * Shape:
 *  - every CLI with a machine-readable command surface gets an entry in
 *    {@link NATIVE_COMMAND_PROBES} (today: oh-my-pi via ACP);
 *  - {@link nativePassthroughCommands} is the **synchronous, cheap** hot-path
 *    read (memory → disk → static fallback table) used by
 *    `resolvePassthroughCommands` and `/list-slash-command`;
 *  - {@link refreshNativeCommandCatalog} runs the probe off the hot path and
 *    persists the result under `<dataDir>/native-commands/<cliId>[.<bin>].json`
 *    (one slot per CLI **and** binary override).
 *
 * Freshness: caches are re-probed after {@link NATIVE_CATALOG_TTL_MS}. A failed
 * probe never shrinks the effective set — the previous cache (or the static
 * table) keeps serving, and a retry backoff stops a broken CLI from spawning a
 * probe on every inbound message.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolveBotmuxDataDir } from '../../core/data-dir.js';
import { MAX_CLI_VERSION_LENGTH, MAX_SLASH_COMMAND_LENGTH, normalizePassthroughCommand, SLASH_COMMAND_SHAPE } from '../../core/passthrough-commands.js';
import { probeOmpNativeCommands, type NativeSlashCommandSpec } from './omp-native-commands.js';
import { nativeCommandFallback } from './native-command-tables.js';

const CACHE_SCHEMA = 2;
/** Largest timestamp `Date` can represent; anything above makes `toISOString` throw. */
const MAX_DATE_MS = 8.64e15;
const NATIVE_CATALOG_TTL_MS = 12 * 60 * 60_000;
/** After a failed probe, wait this long before retrying from the hot path. */
const NATIVE_CATALOG_RETRY_MS = 10 * 60_000;

/** Probe inputs that change the advertised surface: the bot's binary override
 *  and its env (profile dir, provider keys → `skill:*` discoverability). */
export interface NativeCatalogProbeHints {
  /** Bot `cliPathOverride`, raw; the probe resolves it like the adapter does. */
  readonly bin?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Extra identity for the cache slot only (never passed to the probe): config
   *  that changes the advertised surface but not the spawn env, e.g. the bot's
   *  `envUnset` list. Equal scope = the same command surface. */
  readonly scope?: string;
}

export interface NativeCommandCatalog {
  readonly cliId: string;
  /** `probe` = advertised by the CLI itself; `fallback` = bundled static table. */
  readonly source: 'probe' | 'fallback';
  /** CLI version reported by the probe, when it reports one. */
  readonly version?: string;
  /** `bin` hint that produced this entry — a different override means the
   *  cached names belong to another binary and must be re-probed. */
  readonly binHint?: string;
  /** Probe timestamp (epoch ms); 0 for the static fallback. */
  readonly probedAt: number;
  readonly commands: readonly NativeSlashCommandSpec[];
}

export interface NativeCommandProbe {
  readonly probe: (options: { bin?: string; env?: NodeJS.ProcessEnv }) => Promise<{ commands: NativeSlashCommandSpec[]; version?: string }>;
}

const NATIVE_COMMAND_PROBES: Readonly<Record<string, NativeCommandProbe>> = {
  'oh-my-pi': { probe: probeOmpNativeCommands },
};

const memory = new Map<string, NativeCommandCatalog>();
const inflight = new Map<string, Promise<NativeCommandCatalog | undefined>>();
const lastAttemptAt = new Map<string, number>();
/** Slot → probe target (CLI id + its binary hint), so a refresh re-probes the
 *  binary the slot *is*, never one borrowed from a later caller. */
const slotTargets = new Map<string, { cliId: string; bin?: string; hintKey?: string }>();
/** Last env seen per slot: a background refresh must use the env the talking
 *  bot's sessions actually run (`PATH`, profiles), not the daemon's defaults. */
const slotEnv = new Map<string, NodeJS.ProcessEnv>();
/** `NativeCommandCatalog.commands` → normalized `/`-prefixed names, computed once. */
const slashNames = new WeakMap<NativeCommandCatalog, readonly string[]>();
const probeOverrides = new Map<string, NativeCommandProbe>();
let cacheDirOverride: string | undefined;
let backgroundRefreshEnabled = !(process.env.VITEST || process.env.NODE_ENV === 'test');

/** Test seam: relocate the on-disk cache and drop every memo. */
export function __testOnly_configureNativeCommandCache(dir?: string): void {
  cacheDirOverride = dir;
  cacheReads = 0;
  memory.clear();
  inflight.clear();
  lastAttemptAt.clear();
  slotEnv.clear();
  slotTargets.clear();
  probeOverrides.clear();
}

/** Test seam: let the production background-refresh path run under vitest. */
export function __testOnly_enableBackgroundRefresh(enabled = true): void {
  backgroundRefreshEnabled = enabled;
}

let cacheReads = 0;

/** Test seam: how many on-disk cache reads happened since the last reset.
 *  Pins the hot-path contract (no `readFileSync` for a CLI that can never have
 *  an entry) without mocking `node:fs`. */
export function __testOnly_cacheReadCount(): number {
  return cacheReads;
}

/** Test seam: substitute a CLI's probe (`undefined` restores the builtin). */
export function __testOnly_configureNativeProbe(cliId: string, probe?: NativeCommandProbe): void {
  if (probe) probeOverrides.set(cliId, probe);
  else probeOverrides.delete(cliId);
}

function probeFor(cliId: string): NativeCommandProbe | undefined {
  return probeOverrides.get(cliId) ?? NATIVE_COMMAND_PROBES[cliId];
}

/** CLI ids with a live probe (`native-command-tables.ts` must cover each one). */
export function nativeCommandProbeCliIds(): readonly string[] {
  return Object.keys(NATIVE_COMMAND_PROBES);
}

function hintHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

/**
 * Slot `scope` for a bot: config that can change the advertised command surface
 * without changing the spawn env (`envUnset` decides which vars the CLI
 * inherits). Stable across restarts because `envUnset` is normalized+sorted, so
 * it is safe to use as cache identity. Shared with the daemon's startup warm so
 * both compute the same slot.
 */
export function nativeCatalogScope(envUnset: readonly string[] | undefined): string | undefined {
  if (!Array.isArray(envUnset)) return undefined;
  // Sorted+deduped here, not trusted from the store: a hand-edited or
  // freshly-typed list can arrive in any order, and the scope doubles as a
  // cache-file identity that must not churn between restarts.
  const keys = [...new Set(envUnset.filter(k => typeof k === 'string' && k.trim()))].map(k => k.trim()).sort();
  return keys.length > 0 ? JSON.stringify(keys) : undefined;
}

/** `env` object → short hash, memoized: env selects the CLI profile, which
 *  selects the advertised `skill:*` surface, so it is part of a slot's
 *  identity — but the values may hold tokens and must never be persisted. */
const envHashes = new WeakMap<NodeJS.ProcessEnv, string>();

/**
 * Identity of a slot beyond `cliId`+`bin`: the env *content* hash (never the
 * values) plus the caller's opaque `scope`. Two bots that resolve to the same
 * key are guaranteed to advertise the same command surface.
 */
function hintKey(hints: NativeCatalogProbeHints | undefined): string | undefined {
  const parts: string[] = [];
  const envObj = hints?.env;
  if (envObj) {
    let hash = envHashes.get(envObj);
    if (!hash) {
      const entries = Object.entries(envObj)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      hash = hintHash(JSON.stringify(entries));
      envHashes.set(envObj, hash);
    }
    parts.push(`e${hash}`);
  }
  if (hints?.scope) parts.push(`s${hintHash(hints.scope)}`);
  return parts.length ? parts.join('-') : undefined;
}

/**
 * Cache slot for one CLI, one binary hint **and** one env hint. Two bots that
 * configure different `cliPathOverride`s or different `env` (profile dir,
 * provider keys → different `skill:*` sets) advertise different command
 * surfaces, so they must not share a slot — otherwise each `read` invalidates
 * the other's catalog and one bot can act on the other's names for a whole
 * refresh interval.
 */
function catalogSlot(cliId: string, binHint: string | undefined, key?: string): string {
  const base = binHint ? `${cliId}#${hintHash(binHint)}` : cliId;
  return key ? `${base}@${key}` : base;
}

/** Bind a slot to its binary+identity hint (idempotent) and record the env the
 *  probe has to run under. */
function registerSlot(
  slot: string,
  cliId: string,
  binHint: string | undefined,
  key: string | undefined,
  env?: NodeJS.ProcessEnv,
): void {
  slotTargets.set(slot, { cliId, ...(binHint ? { bin: binHint } : {}), ...(key ? { hintKey: key } : {}) });
  if (env) slotEnv.set(slot, env);
}

function nativeCommandCacheDir(): string {
  return cacheDirOverride ?? join(resolveBotmuxDataDir(), 'native-commands');
}

function cachePath(cliId: string, binHint: string | undefined, key?: string): string {
  const slug = cliId.replace(/[^a-z0-9._-]/gi, '_');
  const suffix = binHint ? `.${hintHash(binHint)}` : '';
  const keySuffix = key ? `@${key}` : '';
  return join(nativeCommandCacheDir(), `${slug}${suffix}${keySuffix}.json`);
}

function readCachedCatalog(
  cliId: string,
  binHint: string | undefined,
  key: string | undefined,
): NativeCommandCatalog | undefined {
  cacheReads += 1;
  try {
    const raw = JSON.parse(readFileSync(cachePath(cliId, binHint, key), 'utf8')) as Record<string, unknown>;
    if (raw.schema !== CACHE_SCHEMA || raw.cliId !== cliId || !Array.isArray(raw.commands)) return undefined;
    // A slot is per binary+identity hint, so a file whose hint disagrees belongs
    // to an older layout (or a hand-edited cache): treat it as a miss.
    const storedHint = typeof raw.binHint === 'string' && raw.binHint ? raw.binHint : undefined;
    if ((storedHint ?? undefined) !== binHint) return undefined;
    const storedKey = typeof raw.hintKey === 'string' && raw.hintKey ? raw.hintKey : undefined;
    if (storedKey !== key) return undefined;
    const seen = new Set<string>();
    const commands = raw.commands.flatMap((entry): NativeSlashCommandSpec[] => {
      const record = typeof entry === 'object' && entry !== null ? entry as Record<string, unknown> : undefined;
      const name = typeof record?.name === 'string' ? record.name : '';
      // Bound the length like the parser does: a hostile/hand-edited entry must
      // not bloat the routing set or push the card past Feishu's size limit.
      if (name.length > MAX_SLASH_COMMAND_LENGTH || !SLASH_COMMAND_SHAPE.test(`/${name}`)) return [];
      // Same dedupe as the parser: a hand-edited file must not inflate the ④
      // header count or `/help`'s tally with repeats.
      if (seen.has(name)) return [];
      seen.add(name);
      // Same slices as `parseNativeCommandCatalog`: a hand-edited file must not
      // smuggle in a payload the parser would have trimmed.
      return [{
        name,
        ...(typeof record?.description === 'string' ? { description: record.description.slice(0, 200) } : {}),
        ...(typeof record?.inputHint === 'string' ? { inputHint: record.inputHint.slice(0, 120) } : {}),
      }];
    });
    if (commands.length === 0) return undefined;
    return {
      cliId,
      source: raw.source === 'probe' ? 'probe' : 'fallback',
      // Rendered into the card, so bound it here too (a hand-edited file can
      // carry an arbitrarily long string).
      ...(typeof raw.version === 'string' && raw.version.length <= MAX_CLI_VERSION_LENGTH
        ? { version: raw.version }
        : {}),
      ...(storedHint ? { binHint: storedHint } : {}),
      // Only a timestamp `Date` can render: a hand-edited cache otherwise
      // crashes the card builder on every render, refreshes included.
      probedAt: typeof raw.probedAt === 'number' && Number.isFinite(raw.probedAt)
        && raw.probedAt > 0 && raw.probedAt < MAX_DATE_MS ? raw.probedAt : 0,
      commands,
    };
  } catch {
    return undefined;
  }
}

function writeCachedCatalog(catalog: NativeCommandCatalog, key: string | undefined): void {
  try {
    mkdirSync(nativeCommandCacheDir(), { recursive: true });
    writeFileSync(cachePath(catalog.cliId, catalog.binHint, key), JSON.stringify({
      schema: CACHE_SCHEMA,
      cliId: catalog.cliId,
      source: catalog.source,
      ...(catalog.version ? { version: catalog.version } : {}),
      ...(catalog.binHint ? { binHint: catalog.binHint } : {}),
      // Only the hash: env values can hold credentials.
      ...(key ? { hintKey: key } : {}),
      probedAt: catalog.probedAt,
      commands: catalog.commands,
    }), { mode: 0o600 });
  } catch {
    /* cache is an optimization — never let it break routing */
  }
}

function isStale(catalog: NativeCommandCatalog): boolean {
  return catalog.source !== 'probe' || catalog.probedAt <= 0
    || Date.now() - catalog.probedAt > NATIVE_CATALOG_TTL_MS;
}

/**
 * Synchronous catalog read for the routing hot path. Never spawns: an absent or
 * stale entry falls back to the bundled table and schedules a background
 * refresh (deduped per slot, with a retry backoff).
 */
export function readNativeCommandCatalog(
  cliId: string | undefined,
  hints?: NativeCatalogProbeHints,
): NativeCommandCatalog | undefined {
  if (!cliId) return undefined;
  const binHint = hints?.bin?.trim() || undefined;
  const key = hintKey(hints);
  const slot = catalogSlot(cliId, binHint, key);
  // Remember the env per slot so a background refresh re-probes the
  // environment of the bot that is actually talking.
  registerSlot(slot, cliId, binHint, key, hints?.env);
  const cached = memory.get(slot);
  if (cached) {
    if (isStale(cached)) scheduleRefresh(slot);
    return cached;
  }
  const names = nativeCommandFallback(cliId);
  // Only a probe writes a cache file, and only a bundled table can serve a
  // miss: a CLI with neither (every CLI except oh-my-pi today) can never have an
  // entry, so the per-message path must not repeat a failing `readFileSync` plus
  // the data-dir breadcrumb lookup for every inbound message.
  if (!probeFor(cliId) && (!names || names.length === 0)) return undefined;
  const loaded: NativeCommandCatalog | undefined = readCachedCatalog(cliId, binHint, key)
    ?? (names && names.length > 0
      ? {
        cliId,
        source: 'fallback' as const,
        ...(binHint ? { binHint } : {}),
        probedAt: 0,
        commands: names.map(name => ({ name })),
      }
      : undefined);
  if (!loaded) return undefined;
  memory.set(slot, loaded);
  if (isStale(loaded)) scheduleRefresh(slot);
  return loaded;
}

/**
 * Effective native passthrough names for a CLI, `/`-prefixed and normalized by
 * the same rules as every other passthrough source: illegal shapes and names
 * that would shadow a botmux daemon command are dropped.
 */
export function nativePassthroughCommands(
  cliId: string | undefined,
  hints?: NativeCatalogProbeHints,
): readonly string[] {
  const catalog = readNativeCommandCatalog(cliId, hints);
  if (!catalog) return [];
  // Normalization is pure, so it runs once per catalog object (hot path: this
  // is read several times per inbound message).
  let names = slashNames.get(catalog);
  if (!names) {
    names = Object.freeze(catalog.commands
      .map(command => normalizePassthroughCommand(`/${command.name}`))
      .filter((name): name is string => !!name));
    slashNames.set(catalog, names);
  }
  return names;
}

async function refreshSlot(slot: string): Promise<NativeCommandCatalog | undefined> {
  const existing = inflight.get(slot);
  if (existing) return await existing;
  const target = slotTargets.get(slot);
  if (!target) return undefined;
  const cliId = target.cliId;
  const probe = probeFor(cliId);
  if (!probe) return memory.get(slot);
  const env = slotEnv.get(slot);
  const hints: NativeCatalogProbeHints = { ...(target.bin ? { bin: target.bin } : {}), ...(env ? { env } : {}) };
  const pending = (async () => {
    lastAttemptAt.set(slot, Date.now());
    try {
      const result = await probe.probe(hints);
      if (result.commands.length === 0) return memory.get(slot);
      const catalog: NativeCommandCatalog = {
        cliId,
        source: 'probe',
        ...(result.version ? { version: result.version } : {}),
        ...(target.bin ? { binHint: target.bin } : {}),
        probedAt: Date.now(),
        commands: result.commands,
      };
      memory.set(slot, catalog);
      writeCachedCatalog(catalog, target.hintKey);
      return catalog;
    } catch {
      return memory.get(slot);
    } finally {
      inflight.delete(slot);
    }
  })();
  inflight.set(slot, pending);
  return await pending;
}

/** Probe now (bypassing TTL/backoff) and persist. Undefined when the probe fails. */
export async function refreshNativeCommandCatalog(
  cliId: string,
  options: NativeCatalogProbeHints = {},
): Promise<NativeCommandCatalog | undefined> {
  const binHint = options.bin?.trim() || undefined;
  const key = hintKey(options);
  const slot = catalogSlot(cliId, binHint, key);
  registerSlot(slot, cliId, binHint, key, options.env);
  return await refreshSlot(slot);
}

function scheduleRefresh(slot: string): void {
  if (!backgroundRefreshEnabled) return;
  const target = slotTargets.get(slot);
  if (!target || !probeFor(target.cliId) || inflight.has(slot)) return;
  if (Date.now() - (lastAttemptAt.get(slot) ?? 0) < NATIVE_CATALOG_RETRY_MS) return;
  void refreshSlot(slot);
}

/**
 * Warm (or re-probe) catalogs for the configured bots at daemon start. Two bots
 * share a probe only when they resolve the same CLI *and* the same binary hint;
 * a different `cliPathOverride` is a different command surface. Resolves once
 * every probe settled, so startup can re-derive the served set afterwards
 * (e.g. the plugin shadow audit).
 */
export async function warmNativeCommandCatalogs(
  bots: readonly {
    cliId?: string;
    cliPathOverride?: string;
    env?: NodeJS.ProcessEnv;
    /** See {@link nativeCatalogScope}: same slot identity as the read path. */
    scope?: string;
    /** Bot's `nativePassthroughCommands` switch: off ⇒ no probe at startup
     *  either (the served set would discard the result anyway). */
    nativePassthroughCommands?: boolean;
  }[],
): Promise<void> {
  const seen = new Set<string>();
  const pending: Promise<unknown>[] = [];
  for (const bot of bots) {
    const cliId = bot.cliId;
    if (bot.nativePassthroughCommands === false) continue;
    if (!cliId || !probeFor(cliId)) continue;
    const hints: NativeCatalogProbeHints = {
      ...(bot.cliPathOverride ? { bin: bot.cliPathOverride } : {}),
      ...(bot.env ? { env: bot.env } : {}),
      ...(bot.scope ? { scope: bot.scope } : {}),
    };
    const slot = catalogSlot(cliId, hints.bin?.trim() || undefined, hintKey(hints));
    if (seen.has(slot)) continue;
    seen.add(slot);
    const catalog = readNativeCommandCatalog(cliId, hints);
    if (catalog && catalog.source === 'probe' && !isStale(catalog)) continue;
    pending.push(refreshSlot(slot).catch(() => undefined));
  }
  await Promise.all(pending);
}
