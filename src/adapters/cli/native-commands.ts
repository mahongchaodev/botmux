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
import { normalizePassthroughCommand, SLASH_COMMAND_SHAPE } from '../../core/passthrough-commands.js';
import { probeOmpNativeCommands, type NativeSlashCommandSpec } from './omp-native-commands.js';
import { nativeCommandFallback } from './native-command-tables.js';

const CACHE_SCHEMA = 2;
const NATIVE_CATALOG_TTL_MS = 12 * 60 * 60_000;
/** After a failed probe, wait this long before retrying from the hot path. */
const NATIVE_CATALOG_RETRY_MS = 10 * 60_000;

/** Probe inputs that change the advertised surface: the bot's binary override
 *  and its env (profile dir, provider keys → `skill:*` discoverability). */
export interface NativeCatalogProbeHints {
  /** Bot `cliPathOverride`, raw; the probe resolves it like the adapter does. */
  readonly bin?: string;
  readonly env?: NodeJS.ProcessEnv;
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
/** Last hints seen per cache slot: a background refresh must re-probe the
 *  binary/env the talking bot's sessions actually run, not `PATH` defaults. */
const lastHints = new Map<string, NativeCatalogProbeHints>();
/** Slot → CLI id, so a refresh can resolve the probe without re-reading hints. */
const slotTargets = new Map<string, string>();
/** `NativeCommandCatalog.commands` → normalized `/`-prefixed names, computed once. */
const slashNames = new WeakMap<NativeCommandCatalog, readonly string[]>();
const probeOverrides = new Map<string, NativeCommandProbe>();
let cacheDirOverride: string | undefined;
let backgroundRefreshEnabled = !(process.env.VITEST || process.env.NODE_ENV === 'test');

/** Test seam: relocate the on-disk cache and drop every memo. */
export function __testOnly_configureNativeCommandCache(dir?: string): void {
  cacheDirOverride = dir;
  memory.clear();
  inflight.clear();
  lastAttemptAt.clear();
  lastHints.clear();
  slotTargets.clear();
  probeOverrides.clear();
}

/** Test seam: let the production background-refresh path run under vitest. */
export function __testOnly_enableBackgroundRefresh(enabled = true): void {
  backgroundRefreshEnabled = enabled;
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

function hintHash(binHint: string): string {
  return createHash('sha256').update(binHint).digest('hex').slice(0, 8);
}

/**
 * Cache slot for one CLI **and** one binary hint. Two bots that configure
 * different `cliPathOverride`s advertise different command surfaces (different
 * binary versions, different `skill:*` sets), so they must not share a slot —
 * otherwise each `read` invalidates the other's catalog and one bot can act on
 * the other's names for a whole refresh interval.
 */
function catalogSlot(cliId: string, binHint: string | undefined): string {
  return binHint ? `${cliId}#${hintHash(binHint)}` : cliId;
}

function nativeCommandCacheDir(): string {
  return cacheDirOverride ?? join(resolveBotmuxDataDir(), 'native-commands');
}

function cachePath(cliId: string, binHint: string | undefined): string {
  const slug = cliId.replace(/[^a-z0-9._-]/gi, '_');
  const suffix = binHint ? `.${hintHash(binHint)}` : '';
  return join(nativeCommandCacheDir(), `${slug}${suffix}.json`);
}

function readCachedCatalog(cliId: string, binHint: string | undefined): NativeCommandCatalog | undefined {
  try {
    const raw = JSON.parse(readFileSync(cachePath(cliId, binHint), 'utf8')) as Record<string, unknown>;
    if (raw.schema !== CACHE_SCHEMA || raw.cliId !== cliId || !Array.isArray(raw.commands)) return undefined;
    // A slot is per binary hint, so a file whose hint disagrees belongs to an
    // older layout (or a hand-edited cache): treat it as a miss.
    const storedHint = typeof raw.binHint === 'string' && raw.binHint ? raw.binHint : undefined;
    if ((storedHint ?? undefined) !== binHint) return undefined;
    const commands = raw.commands.flatMap((entry): NativeSlashCommandSpec[] => {
      const record = typeof entry === 'object' && entry !== null ? entry as Record<string, unknown> : undefined;
      const name = typeof record?.name === 'string' ? record.name : '';
      if (!SLASH_COMMAND_SHAPE.test(`/${name}`)) return [];
      return [{
        name,
        ...(typeof record?.description === 'string' ? { description: record.description } : {}),
        ...(typeof record?.inputHint === 'string' ? { inputHint: record.inputHint } : {}),
      }];
    });
    if (commands.length === 0) return undefined;
    return {
      cliId,
      source: raw.source === 'probe' ? 'probe' : 'fallback',
      ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
      ...(storedHint ? { binHint: storedHint } : {}),
      probedAt: typeof raw.probedAt === 'number' ? raw.probedAt : 0,
      commands,
    };
  } catch {
    return undefined;
  }
}

function writeCachedCatalog(catalog: NativeCommandCatalog): void {
  try {
    mkdirSync(nativeCommandCacheDir(), { recursive: true });
    writeFileSync(cachePath(catalog.cliId, catalog.binHint), JSON.stringify({
      schema: CACHE_SCHEMA,
      cliId: catalog.cliId,
      source: catalog.source,
      ...(catalog.version ? { version: catalog.version } : {}),
      ...(catalog.binHint ? { binHint: catalog.binHint } : {}),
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
  const slot = catalogSlot(cliId, binHint);
  slotTargets.set(slot, cliId);
  // Remember the newest hints per slot so a background refresh re-probes the
  // binary and env of the bot that is actually talking.
  if (hints) lastHints.set(slot, hints);
  const cached = memory.get(slot);
  if (cached) {
    if (isStale(cached)) scheduleRefresh(slot);
    return cached;
  }
  const names = nativeCommandFallback(cliId);
  const loaded: NativeCommandCatalog | undefined = readCachedCatalog(cliId, binHint)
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
  const cliId = slotTargets.get(slot);
  if (!cliId) return undefined;
  const probe = probeFor(cliId);
  if (!probe) return memory.get(slot);
  const hints = lastHints.get(slot);
  const pending = (async () => {
    lastAttemptAt.set(slot, Date.now());
    try {
      const result = await probe.probe(hints ?? {});
      if (result.commands.length === 0) return memory.get(slot);
      const catalog: NativeCommandCatalog = {
        cliId,
        source: 'probe',
        ...(result.version ? { version: result.version } : {}),
        ...(hints?.bin?.trim() ? { binHint: hints.bin.trim() } : {}),
        probedAt: Date.now(),
        commands: result.commands,
      };
      memory.set(slot, catalog);
      writeCachedCatalog(catalog);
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
  const slot = catalogSlot(cliId, binHint);
  slotTargets.set(slot, cliId);
  if (binHint || options.env) {
    lastHints.set(slot, {
      ...(binHint ? { bin: binHint } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
  }
  return await refreshSlot(slot);
}

function scheduleRefresh(slot: string): void {
  if (!backgroundRefreshEnabled) return;
  const cliId = slotTargets.get(slot);
  if (!cliId || !probeFor(cliId) || inflight.has(slot)) return;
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
  bots: readonly { cliId?: string; cliPathOverride?: string; env?: NodeJS.ProcessEnv }[],
): Promise<void> {
  const seen = new Set<string>();
  const pending: Promise<unknown>[] = [];
  for (const bot of bots) {
    const cliId = bot.cliId;
    if (!cliId || !probeFor(cliId)) continue;
    const hints: NativeCatalogProbeHints = {
      ...(bot.cliPathOverride ? { bin: bot.cliPathOverride } : {}),
      ...(bot.env ? { env: bot.env } : {}),
    };
    const slot = catalogSlot(cliId, hints.bin?.trim() || undefined);
    if (seen.has(slot)) continue;
    seen.add(slot);
    const catalog = readNativeCommandCatalog(cliId, hints);
    if (catalog && catalog.source === 'probe' && !isStale(catalog)) continue;
    pending.push(refreshSlot(slot).catch(() => undefined));
  }
  await Promise.all(pending);
}
