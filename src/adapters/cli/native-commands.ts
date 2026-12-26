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
 *    persists the result under `~/.botmux/native-commands/<cliId>.json`.
 *
 * Freshness: caches are re-probed after {@link NATIVE_CATALOG_TTL_MS}. A failed
 * probe never shrinks the effective set — the previous cache (or the static
 * table) keeps serving, and a retry backoff stops a broken CLI from spawning a
 * probe on every inbound message.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { normalizePassthroughCommand, SLASH_COMMAND_SHAPE } from '../../core/passthrough-commands.js';
import { probeOmpNativeCommands, type NativeSlashCommandSpec } from './omp-native-commands.js';
import { nativeCommandFallback } from './native-command-tables.js';

const CACHE_SCHEMA = 1;
export const NATIVE_CATALOG_TTL_MS = 12 * 60 * 60_000;
/** After a failed probe, wait this long before retrying from the hot path. */
export const NATIVE_CATALOG_RETRY_MS = 10 * 60_000;

export interface NativeCommandCatalog {
  readonly cliId: string;
  /** `probe` = advertised by the CLI itself; `fallback` = bundled static table. */
  readonly source: 'probe' | 'fallback';
  /** CLI version reported by the probe, when it reports one. */
  readonly version?: string;
  /** Probe timestamp (epoch ms); 0 for the static fallback. */
  readonly probedAt: number;
  readonly commands: readonly NativeSlashCommandSpec[];
}

interface NativeCommandProbe {
  readonly probe: (options: { bin?: string; env?: NodeJS.ProcessEnv }) => Promise<{ commands: NativeSlashCommandSpec[]; version?: string }>;
  readonly defaultBin?: string;
}

const NATIVE_COMMAND_PROBES: Readonly<Record<string, NativeCommandProbe>> = {
  'oh-my-pi': { probe: probeOmpNativeCommands },
};

const memory = new Map<string, NativeCommandCatalog>();
const inflight = new Map<string, Promise<NativeCommandCatalog | undefined>>();
const lastAttemptAt = new Map<string, number>();
let cacheDirOverride: string | undefined;

/** Test seam: relocate the on-disk cache and drop every memo. */
export function __testOnly_configureNativeCommandCache(dir?: string): void {
  cacheDirOverride = dir;
  memory.clear();
  inflight.clear();
  lastAttemptAt.clear();
}

export function nativeCommandCacheDir(): string {
  return cacheDirOverride ?? join(homedir(), '.botmux', 'native-commands');
}

function cachePath(cliId: string): string {
  return join(nativeCommandCacheDir(), `${cliId.replace(/[^a-z0-9._-]/gi, '_')}.json`);
}

function readCachedCatalog(cliId: string): NativeCommandCatalog | undefined {
  try {
    const raw = JSON.parse(readFileSync(cachePath(cliId), 'utf8')) as Record<string, unknown>;
    if (raw.schema !== CACHE_SCHEMA || raw.cliId !== cliId || !Array.isArray(raw.commands)) return undefined;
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
    writeFileSync(cachePath(catalog.cliId), JSON.stringify({
      schema: CACHE_SCHEMA,
      cliId: catalog.cliId,
      source: catalog.source,
      ...(catalog.version ? { version: catalog.version } : {}),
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
 * refresh (deduped, with a retry backoff per CLI).
 */
export function readNativeCommandCatalog(cliId: string | undefined): NativeCommandCatalog | undefined {
  if (!cliId) return undefined;
  const cached = memory.get(cliId);
  if (cached) {
    if (isStale(cached)) scheduleRefresh(cliId);
    return cached;
  }
  const names = nativeCommandFallback(cliId);
  const loaded: NativeCommandCatalog | undefined = readCachedCatalog(cliId)
    ?? (names && names.length > 0
      ? { cliId, source: 'fallback' as const, probedAt: 0, commands: names.map(name => ({ name })) }
      : undefined);
  if (!loaded) return undefined;
  memory.set(cliId, loaded);
  if (isStale(loaded)) scheduleRefresh(cliId);
  return loaded;
}

/**
 * Effective native passthrough names for a CLI, `/`-prefixed and normalized by
 * the same rules as every other passthrough source: illegal shapes and names
 * that would shadow a botmux daemon command are dropped.
 */
export function nativePassthroughCommands(cliId: string | undefined): readonly string[] {
  const catalog = readNativeCommandCatalog(cliId);
  if (!catalog) return [];
  return catalog.commands
    .map(command => normalizePassthroughCommand(`/${command.name}`))
    .filter((name): name is string => !!name);
}

/** Probe now (bypassing TTL/backoff) and persist. Undefined when the probe fails. */
export async function refreshNativeCommandCatalog(
  cliId: string,
  options: { bin?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<NativeCommandCatalog | undefined> {
  const existing = inflight.get(cliId);
  if (existing) return await existing;
  const probe = NATIVE_COMMAND_PROBES[cliId];
  if (!probe) return memory.get(cliId);
  const pending = (async () => {
    lastAttemptAt.set(cliId, Date.now());
    try {
      const result = await probe.probe({
        bin: options.bin ?? probe.defaultBin,
        ...(options.env ? { env: options.env } : {}),
      });
      if (result.commands.length === 0) return memory.get(cliId);
      const catalog: NativeCommandCatalog = {
        cliId,
        source: 'probe',
        ...(result.version ? { version: result.version } : {}),
        probedAt: Date.now(),
        commands: result.commands,
      };
      memory.set(cliId, catalog);
      writeCachedCatalog(catalog);
      return catalog;
    } catch {
      return memory.get(cliId);
    } finally {
      inflight.delete(cliId);
    }
  })();
  inflight.set(cliId, pending);
  return await pending;
}

function scheduleRefresh(cliId: string): void {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return;
  if (!NATIVE_COMMAND_PROBES[cliId] || inflight.has(cliId)) return;
  if (Date.now() - (lastAttemptAt.get(cliId) ?? 0) < NATIVE_CATALOG_RETRY_MS) return;
  void refreshNativeCommandCatalog(cliId);
}

/**
 * Warm (or re-probe) catalogs for the configured bots at daemon start. Bots
 * sharing a CLI id report it once — the catalog is a command-name list, not a
 * per-account surface.
 */
export function warmNativeCommandCatalogs(
  bots: readonly { cliId?: string; cliPathOverride?: string; env?: NodeJS.ProcessEnv }[],
): void {
  const seen = new Set<string>();
  for (const bot of bots) {
    const cliId = bot.cliId;
    if (!cliId || seen.has(cliId) || !NATIVE_COMMAND_PROBES[cliId]) continue;
    seen.add(cliId);
    const catalog = readNativeCommandCatalog(cliId);
    if (catalog && catalog.source === 'probe' && !isStale(catalog)) continue;
    void refreshNativeCommandCatalog(cliId, {
      ...(bot.cliPathOverride ? { bin: bot.cliPathOverride } : {}),
      ...(bot.env ? { env: bot.env } : {}),
    });
  }
}