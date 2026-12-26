/**
 * CLI-native slash-command catalog: probe parsing, cache precedence, passthrough
 * normalization (daemon-shadowing dropped), and CLI-aware local classification.
 *
 * The probe itself is exercised manually (`omp acp`); these tests stay hermetic —
 * they feed the on-disk cache and assert the hot-path read, never spawn a CLI.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __testOnly_cacheReadCount,
  __testOnly_configureNativeCommandCache,
  __testOnly_configureNativeProbe,
  __testOnly_enableBackgroundRefresh,
  nativeCatalogScope,
  nativeCommandProbeCliIds,
  nativePassthroughCommands,
  readNativeCommandCatalog,
  refreshNativeCommandCatalog,
  warmNativeCommandCatalogs,
} from '../src/adapters/cli/native-commands.js';
import { NATIVE_COMMAND_TABLES } from '../src/adapters/cli/native-command-tables.js';
import { parseNativeCommandCatalog } from '../src/adapters/cli/omp-native-commands.js';
import { isLocalCliCommandFor, isOutputOnlyCliCommandFor } from '../src/core/cli-local-commands.js';
import { DAEMON_COMMANDS, LOCAL_CLI_COMMANDS } from '../src/core/passthrough-commands.js';

// Adapter construction is a synchronous shell probe in the real registry; the
// passthrough merge only needs the three capability lists.
const createSyncMock = vi.hoisted(() => vi.fn());
vi.mock('../src/adapters/cli/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/adapters/cli/registry.js')>();
  return { ...actual, createCliAdapterSync: (...args: unknown[]) => createSyncMock(...args) };
});

const getBotMock = vi.hoisted(() => vi.fn());
vi.mock('../src/bot-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/bot-registry.js')>();
  return { ...actual, getBot: (...args: unknown[]) => getBotMock(...args) };
});

const { resolvePassthroughCommands, __testOnly_resetPassthroughCapabilityCache } = await import('../src/core/command-handler.js');

let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), 'botmux-native-catalog-test-'));
  __testOnly_configureNativeCommandCache(cacheDir);
  __testOnly_resetPassthroughCapabilityCache();
  createSyncMock.mockReset();
  createSyncMock.mockReturnValue({ defaultPassthroughCommands: [] });
  // A bot mock left installed by one case must never configure the next one.
  getBotMock.mockReset();
});

afterEach(() => {
  __testOnly_configureNativeCommandCache(undefined);
  __testOnly_enableBackgroundRefresh(false);
  rmSync(cacheDir, { recursive: true, force: true });
});

function slotFile(cliId: string, binHint?: string, key?: string): string {
  const hash = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 8);
  const bin = binHint ? `.${hash(binHint)}` : '';
  const suffix = key ? `@${key}` : '';
  return join(cacheDir, `${cliId}${bin}${suffix}.json`);
}

function writeCatalog(cliId: string, payload: Record<string, unknown>): void {
  mkdirSync(cacheDir, { recursive: true });
  const binHint = typeof payload.binHint === 'string' ? payload.binHint : undefined;
  const key = typeof payload.hintKey === 'string' ? payload.hintKey : undefined;
  writeFileSync(slotFile(cliId, binHint, key), JSON.stringify({ schema: 2, cliId, ...payload }));
}

/** A probe stub that records the options it was called with. */
function stubProbe(result: { commands: { name: string }[]; version?: string }) {
  const calls: { bin?: string; env?: NodeJS.ProcessEnv }[] = [];
  return {
    calls,
    probe: {
      probe: async (options: { bin?: string; env?: NodeJS.ProcessEnv }) => {
        calls.push(options);
        return { commands: result.commands, ...(result.version ? { version: result.version } : {}) };
      },
    },
  };
}

describe('parseNativeCommandCatalog', () => {
  it('normalizes names, drops duplicates/malformed entries, keeps hints', () => {
    const parsed = parseNativeCommandCatalog([
      { name: '/Compact', description: 'Compact the conversation', input: { hint: '[focus]' } },
      { name: 'compact', description: 'duplicate' },
      { name: 'skill:lark-cli', description: 'x'.repeat(400) },
      { name: 42 },
      null,
      'nope',
      { name: '   ' },
    ]);
    expect(parsed.map(c => c.name)).toEqual(['compact', 'skill:lark-cli']);
    expect(parsed[0]).toMatchObject({ description: 'Compact the conversation', inputHint: '[focus]' });
    expect(parsed[1]!.description).toHaveLength(200);
  });

  it('drops names past the length bound', () => {
    const parsed = parseNativeCommandCatalog([
      { name: 'share' },
      { name: 'x'.repeat(65) },
      { name: 'y'.repeat(64) },
    ]);
    expect(parsed.map(c => c.name)).toEqual(['share', 'y'.repeat(64)]);
  });

  it('returns nothing for non-array payloads', () => {
    expect(parseNativeCommandCatalog(undefined)).toEqual([]);
    expect(parseNativeCommandCatalog({ availableCommands: [] })).toEqual([]);
  });
});

describe('native command catalog cache', () => {
  it('serves the bundled fallback before any probe has run', () => {
    const catalog = readNativeCommandCatalog('oh-my-pi');
    expect(catalog?.source).toBe('fallback');
    expect(nativePassthroughCommands('oh-my-pi')).toContain('/share');
    expect(nativePassthroughCommands('oh-my-pi')).toContain('/todo');
  });

  it('prefers the probed on-disk cache and keeps skill commands', () => {
    writeCatalog('oh-my-pi', {
      source: 'probe',
      version: '19.6.1',
      probedAt: Date.now(),
      commands: [{ name: 'model' }, { name: 'skill:lark-cli' }, { name: 'handoff', inputHint: '[focus]' }],
    });
    const catalog = readNativeCommandCatalog('oh-my-pi');
    expect(catalog).toMatchObject({ source: 'probe', version: '19.6.1' });
    expect(nativePassthroughCommands('oh-my-pi')).toEqual([
      '/model', '/skill:lark-cli', '/handoff',
    ]);
  });

  it('drops native names that would shadow a botmux daemon command', () => {
    expect(DAEMON_COMMANDS.has('/close')).toBe(true);
    writeCatalog('oh-my-pi', {
      source: 'probe',
      probedAt: Date.now(),
      commands: [{ name: 'close' }, { name: 'share' }],
    });
    expect(nativePassthroughCommands('oh-my-pi')).toEqual(['/share']);
  });

  it('ignores over-long names from a hostile or hand-edited cache', () => {
    // A 300-char kebab name still satisfies the `/` shape rule; without the
    // length bound it reaches the routing set and the card payload.
    writeCatalog('oh-my-pi', {
      source: 'probe',
      probedAt: Date.now(),
      commands: [{ name: 'share' }, { name: 'x'.repeat(300) }],
    });
    expect(nativePassthroughCommands('oh-my-pi')).toEqual(['/share']);
  });

  it('never hands the card builder a timestamp it cannot render', () => {
    // `new Date(1e20).toISOString()` throws; the value used to flow straight
    // from the cache file into the card, killing `/list-slash-command`.
    writeCatalog('oh-my-pi', {
      source: 'probe', probedAt: 1e20, version: '1.0.0', commands: [{ name: 'share' }],
    });
    expect(readNativeCommandCatalog('oh-my-pi')?.probedAt).toBe(0);
    // A real probe timestamp still survives the same read.
    writeCatalog('oh-my-pi', { source: 'probe', probedAt: Date.now(), commands: [{ name: 'share' }] });
    __testOnly_configureNativeCommandCache(cacheDir);
    expect(readNativeCommandCatalog('oh-my-pi')?.probedAt).toBeGreaterThan(0);
  });

  it('bounds the cached version and drops duplicate names', () => {
    writeCatalog('oh-my-pi', {
      source: 'probe', probedAt: Date.now(), version: 'v'.repeat(80),
      commands: [{ name: 'share' }, { name: 'share' }, { name: 'todo' }],
    });
    const catalog = readNativeCommandCatalog('oh-my-pi');
    // An over-long version is dropped (the card renders `—`), not truncated.
    expect(catalog?.version).toBeUndefined();
    // Duplicates would inflate the ④ header count and `/help`'s tally.
    expect(catalog?.commands.map(c => c.name)).toEqual(['share', 'todo']);
  });

  it('treats a cache file with no usable commands as a miss', () => {
    writeCatalog('oh-my-pi', {
      source: 'probe', probedAt: Date.now(), commands: [{ name: 'x'.repeat(300) }],
    });
    // Nothing survives the bounds → the bundled table serves instead of an
    // empty catalog that would silently drop `/share` from routing.
    expect(readNativeCommandCatalog('oh-my-pi')).toMatchObject({ source: 'fallback' });
    expect(nativePassthroughCommands('oh-my-pi')).toContain('/share');
  });

  it('ignores a corrupt cache file instead of failing the hot path', () => {
    writeFileSync(join(cacheDir, 'oh-my-pi.json'), '{not json');
    expect(readNativeCommandCatalog('oh-my-pi')?.source).toBe('fallback');
  });

  it('has no catalog for CLIs without a probe or fallback table', () => {
    expect(readNativeCommandCatalog('claude-code')).toBeUndefined();
    expect(nativePassthroughCommands('claude-code')).toEqual([]);
    expect(readNativeCommandCatalog(undefined)).toBeUndefined();
  });

  it('never touches the disk for a CLI that can have no entry', () => {
    // Regression (perf): this runs for every inbound message of every
    // non-oh-my-pi bot — a failing `readFileSync` plus the data-dir breadcrumb
    // lookup per message is the cost the early return removes.
    __testOnly_configureNativeCommandCache(cacheDir);
    expect(__testOnly_cacheReadCount()).toBe(0);
    for (let i = 0; i < 5; i += 1) {
      nativePassthroughCommands('claude-code');
      readNativeCommandCatalog('codex');
    }
    expect(__testOnly_cacheReadCount()).toBe(0);
    // A CLI that can have an entry still reads it.
    readNativeCommandCatalog('oh-my-pi');
    expect(__testOnly_cacheReadCount()).toBe(1);
  });

  it('refresh is a no-op for CLIs without a probe', async () => {
    await expect(refreshNativeCommandCatalog('claude-code')).resolves.toBeUndefined();
  });

  it('warm skips a bot that turned the catalog off', async () => {
    const stub = stubProbe({ commands: [{ name: 'share' }] });
    __testOnly_configureNativeProbe('oh-my-pi', stub.probe);
    await warmNativeCommandCatalogs([
      // Distinct slots, so a leaked probe cannot hide behind the slot dedupe.
      { cliId: 'oh-my-pi', nativePassthroughCommands: false, scope: nativeCatalogScope(['A']) },
      { cliId: 'oh-my-pi', scope: nativeCatalogScope(['B']) },
    ]);
    // Only the enabled bot's slot was probed.
    expect(stub.calls).toHaveLength(1);
  });

  it('warming skips CLIs without a probe and does not throw', () => {
    expect(() => warmNativeCommandCatalogs([
      { cliId: 'claude-code' },
      { cliId: 'pi' },
      {},
    ])).not.toThrow();
  });
});

describe('probe wiring: hints, single-flight, background refresh', () => {
  it('keeps the probe registry and the fallback tables in sync', () => {
    expect(nativeCommandProbeCliIds().length).toBeGreaterThan(0);
    for (const cliId of nativeCommandProbeCliIds()) {
      // A probe without a fallback table cannot serve the first boot; a table
      // without a probe can never refresh. Neither may exist alone.
      expect(NATIVE_COMMAND_TABLES[cliId]).toBeDefined();
    }
    // The CLI table carries only what the cross-CLI set does not already say.
    for (const name of NATIVE_COMMAND_TABLES['oh-my-pi']!.local) {
      expect(LOCAL_CLI_COMMANDS.has(`/${name}`)).toBe(false);
    }
  });

  it('memoizes the normalized names the hot path reads per message', () => {
    const first = nativePassthroughCommands('oh-my-pi');
    expect(nativePassthroughCommands('oh-my-pi')).toBe(first);
  });

  it('ignores a legacy schema-1 cache file instead of trusting it', () => {
    writeFileSync(join(cacheDir, 'oh-my-pi.json'), JSON.stringify({
      schema: 1, cliId: 'oh-my-pi', source: 'probe', probedAt: Date.now(), commands: [{ name: 'share' }],
    }));
    expect(readNativeCommandCatalog('oh-my-pi')?.source).toBe('fallback');
  });

  it('keeps one slot per binary hint so two overrides never share names', async () => {
    writeCatalog('oh-my-pi', {
      source: 'probe', probedAt: Date.now(), binHint: '/opt/omp-a', commands: [{ name: 'share' }],
    });
    const stub = stubProbe({ commands: [{ name: 'todo' }], version: '9.9.9' });
    __testOnly_configureNativeProbe('oh-my-pi', stub.probe);
    __testOnly_enableBackgroundRefresh(true);
    // Same hint: the cached catalog is current, so no probe is even started
    // (the probe stub would record synchronously at call time).
    expect(readNativeCommandCatalog('oh-my-pi', { bin: '/opt/omp-a' })).toMatchObject({ source: 'probe' });
    await Promise.resolve();
    expect(stub.calls).toHaveLength(0);
    // Another bot's binary: its own slot starts on the bundled fallback and
    // schedules its own probe — it never reads or overwrites the first slot.
    const other = readNativeCommandCatalog('oh-my-pi', { bin: '/opt/omp-b' });
    expect(other).toMatchObject({ source: 'fallback' });
    expect(nativePassthroughCommands('oh-my-pi', { bin: '/opt/omp-b' })).toContain('/share');
    await vi.waitFor(() => expect(stub.calls).toHaveLength(1));
    expect(stub.calls[0]).toMatchObject({ bin: '/opt/omp-b' });
    expect(readNativeCommandCatalog('oh-my-pi', { bin: '/opt/omp-b' }))
      .toMatchObject({ source: 'probe', version: '9.9.9', binHint: '/opt/omp-b' });
    // The first slot still serves its own catalog, untouched by the second.
    const first = readNativeCommandCatalog('oh-my-pi', { bin: '/opt/omp-a' });
    expect(first).toMatchObject({ source: 'probe', binHint: '/opt/omp-a' });
    expect(nativePassthroughCommands('oh-my-pi', { bin: '/opt/omp-a' })).not.toContain('/todo');
  });

  it('shares one probe between concurrent refreshes', async () => {
    const stub = stubProbe({ commands: [{ name: 'share' }] });
    __testOnly_configureNativeProbe('oh-my-pi', stub.probe);
    const [a, b] = await Promise.all([
      refreshNativeCommandCatalog('oh-my-pi', { bin: '/opt/omp-x' }),
      refreshNativeCommandCatalog('oh-my-pi', { bin: '/opt/omp-x' }),
    ]);
    expect(stub.calls).toHaveLength(1);
    expect(a).toBe(b);
  });

  it('warms one probe per CLI+binary slot with that bot env, then resolves', async () => {
    const stub = stubProbe({ commands: [{ name: 'share' }], version: '1.0.0' });
    __testOnly_configureNativeProbe('oh-my-pi', stub.probe);
    await warmNativeCommandCatalogs([
      { cliId: 'oh-my-pi', cliPathOverride: '/opt/omp-x', env: { HOME: '/tmp/h' } },
      // Same binary *and* same env content: one slot, one probe.
      { cliId: 'oh-my-pi', cliPathOverride: '/opt/omp-x', env: { HOME: '/tmp/h' } },
      { cliId: 'claude-code' },
      {},
    ]);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]).toMatchObject({ bin: '/opt/omp-x', env: { HOME: '/tmp/h' } });
    expect(readNativeCommandCatalog('oh-my-pi', { bin: '/opt/omp-x', env: { HOME: '/tmp/h' } }))
      .toMatchObject({ source: 'probe', version: '1.0.0', binHint: '/opt/omp-x' });
    // A bot on the default binary is a different slot: it warms its own probe.
    await warmNativeCommandCatalogs([{ cliId: 'oh-my-pi', env: { HOME: '/tmp/h2' } }]);
    expect(stub.calls).toHaveLength(2);
    expect(stub.calls[1]).toMatchObject({ env: { HOME: '/tmp/h2' } });
    expect(stub.calls[1]?.bin).toBeUndefined();
  });

  it('treats an opaque scope (envUnset) as part of the slot identity', async () => {
    // `envUnset` changes which vars the CLI inherits → can change the surface,
    // but it is identity only: the probe must not receive it.
    const stub = stubProbe({ commands: [{ name: 'share' }] });
    __testOnly_configureNativeProbe('oh-my-pi', stub.probe);
    __testOnly_enableBackgroundRefresh(true);
    readNativeCommandCatalog('oh-my-pi', { scope: '["A"]' });
    readNativeCommandCatalog('oh-my-pi', { scope: '["B"]' });
    await vi.waitFor(() => expect(stub.calls).toHaveLength(2));
    for (const call of stub.calls) {
      expect(Object.keys(call).sort()).toEqual(['env', 'bin'].filter(k => k in call));
    }
  });

  it('re-probes a stale catalog in the background while serving the cached set', async () => {
    // A CLI upgrade must be picked up without waiting for a daemon restart; the
    // hot path keeps answering from the cached catalog until the probe lands.
    writeCatalog('oh-my-pi', {
      source: 'probe', probedAt: Date.now() - 13 * 60 * 60_000, commands: [{ name: 'share' }],
    });
    const stub = stubProbe({ commands: [{ name: 'todo' }] });
    __testOnly_configureNativeProbe('oh-my-pi', stub.probe);
    __testOnly_enableBackgroundRefresh(true);
    expect(nativePassthroughCommands('oh-my-pi')).toEqual(['/share']);
    await vi.waitFor(() => expect(stub.calls).toHaveLength(1));
    await vi.waitFor(() => expect(nativePassthroughCommands('oh-my-pi')).toEqual(['/todo']));
  });

  it('keeps a current catalog without probing it', async () => {
    writeCatalog('oh-my-pi', {
      source: 'probe', probedAt: Date.now(), commands: [{ name: 'share' }],
    });
    const stub = stubProbe({ commands: [{ name: 'todo' }] });
    __testOnly_configureNativeProbe('oh-my-pi', stub.probe);
    __testOnly_enableBackgroundRefresh(true);
    expect(nativePassthroughCommands('oh-my-pi')).toEqual(['/share']);
    await vi.waitFor(() => expect(nativePassthroughCommands('oh-my-pi')).toEqual(['/share']));
    expect(stub.calls).toHaveLength(0);
  });

  it('backs off after a failed probe instead of respawning per message', async () => {
    writeCatalog('oh-my-pi', {
      source: 'probe', probedAt: Date.now() - 13 * 60 * 60_000, commands: [{ name: 'share' }],
    });
    let calls = 0;
    __testOnly_configureNativeProbe('oh-my-pi', {
      probe: async () => { calls += 1; throw new Error('acp exploded'); },
    });
    __testOnly_enableBackgroundRefresh(true);
    expect(nativePassthroughCommands('oh-my-pi')).toEqual(['/share']);
    await vi.waitFor(() => expect(calls).toBe(1));
    // Same slot on the next inbound messages: the retry gate holds.
    nativePassthroughCommands('oh-my-pi');
    nativePassthroughCommands('oh-my-pi');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    expect(nativePassthroughCommands('oh-my-pi')).toEqual(['/share']);
  });

  it('never replaces the served catalog with an empty probe result', async () => {
    writeCatalog('oh-my-pi', {
      source: 'probe', version: '19.6.1', probedAt: Date.now(), commands: [{ name: 'share' }],
    });
    const stub = stubProbe({ commands: [] });
    __testOnly_configureNativeProbe('oh-my-pi', stub.probe);
    await expect(refreshNativeCommandCatalog('oh-my-pi')).resolves.toBeUndefined();
    expect(stub.calls).toHaveLength(1);
    expect(nativePassthroughCommands('oh-my-pi')).toEqual(['/share']);
    expect(readNativeCommandCatalog('oh-my-pi')).toMatchObject({ source: 'probe', version: '19.6.1' });
  });

  it('survives a throwing probe: the previous catalog still serves', async () => {
    writeCatalog('oh-my-pi', { source: 'probe', probedAt: Date.now(), commands: [{ name: 'share' }] });
    __testOnly_configureNativeProbe('oh-my-pi', { probe: async () => { throw new Error('boom'); } });
    await expect(refreshNativeCommandCatalog('oh-my-pi')).resolves.toBeUndefined();
    expect(nativePassthroughCommands('oh-my-pi')).toEqual(['/share']);
    expect(readFileSync(slotFile('oh-my-pi'), 'utf8')).toContain('"share"');
  });

  it('warms the same scoped slot the read path consults', async () => {
    // Regression: warm used to ignore `scope`, so an envUnset bot warmed the
    // bare slot, served the fallback table, and left the plugin shadow audit
    // looking at a set nobody is served.
    const stub = stubProbe({ commands: [{ name: 'share' }], version: '2.0.0' });
    __testOnly_configureNativeProbe('oh-my-pi', stub.probe);
    await warmNativeCommandCatalogs([{ cliId: 'oh-my-pi', scope: nativeCatalogScope(['FOO']) }]);
    expect(stub.calls).toHaveLength(1);
    expect(readNativeCommandCatalog('oh-my-pi', { scope: nativeCatalogScope(['FOO']) }))
      .toMatchObject({ source: 'probe', version: '2.0.0' });
    // The bare slot was never warmed: it still serves the bundled fallback.
    expect(readNativeCommandCatalog('oh-my-pi')?.source).toBe('fallback');
  });

  it('/help keeps source-contributed names visible while pointing at the catalog', async () => {
    // `/model` and `/compact` are both allowlisted and in the native catalog; a
    // custom name the catalog also lists stays inline too. Only catalog-only
    // names move behind the pointer.
    getBotMock.mockReturnValue({ config: { cliId: 'oh-my-pi' } });
    const { splitHelpPassthroughCommands } = await import('../src/core/command-handler.js');
    const { listed, native } = splitHelpPassthroughCommands(
      ['/model', '/compact', '/my-custom', '/skill:lark-cli'],
      ['/model', '/compact', '/my-custom', '/skill:lark-cli', '/skill:not-enabled'],
      ['/model', '/compact', '/my-custom'],
    );
    expect(listed).toEqual(['/model', '/compact', '/my-custom']);
    expect(native).toEqual(['/model', '/compact', '/my-custom', '/skill:lark-cli']);
  });

  it('never applies the bot override to a session frozen on another CLI', async () => {
    // Bot config: codex + a codex binary override. A session frozen on
    // `oh-my-pi` must probe the real `omp`, never spawn /opt/codex with ACP
    // arguments (same scoping as sessionCliPathOverride / sessionSkipsBotEnvSet).
    getBotMock.mockReturnValue({
      config: { cliId: 'codex', cliPathOverride: '/opt/codex-bin', env: { HOME: '/tmp/codex-home' } },
    });
    const stub = stubProbe({ commands: [{ name: 'share' }] });
    __testOnly_configureNativeProbe('oh-my-pi', stub.probe);
    __testOnly_enableBackgroundRefresh(true);
    resolvePassthroughCommands('app-x', 'oh-my-pi');
    await vi.waitFor(() => expect(stub.calls.length).toBeGreaterThan(0));
    expect(stub.calls[0]?.bin).toBeUndefined();
    expect(stub.calls[0]?.env).toBeUndefined();
  });

  it('keeps one slot per env, so two bots with different profiles never share names', async () => {
    // env selects the CLI profile → the advertised `skill:*` set. Two bots on
    // the same binary but different env must not overwrite each other.
    const stub = stubProbe({ commands: [{ name: 'skill:only-in-a' }] });
    __testOnly_configureNativeProbe('oh-my-pi', stub.probe);
    __testOnly_enableBackgroundRefresh(true);
    readNativeCommandCatalog('oh-my-pi', { env: { HOME: '/tmp/a' } });
    readNativeCommandCatalog('oh-my-pi', { env: { HOME: '/tmp/b' } });
    await vi.waitFor(() => expect(stub.calls).toHaveLength(2));
    expect(stub.calls.map(c => c.env?.HOME)).toEqual(['/tmp/a', '/tmp/b']);
    // Each slot serves its own catalog, and the env identity is only persisted
    // as a hash — never the values.
    const a = readNativeCommandCatalog('oh-my-pi', { env: { HOME: '/tmp/a' } });
    expect(a?.source).toBe('probe');
    const files = readdirSync(cacheDir).filter(f => f.startsWith('oh-my-pi'));
    expect(files).toHaveLength(2);
    for (const f of files) {
      const raw = readFileSync(join(cacheDir, f), 'utf8');
      expect(raw).toContain('"hintKey"');
      expect(raw).not.toContain('/tmp/a');
      expect(raw).not.toContain('/tmp/b');
    }
  });
});

describe('isLocalCliCommandFor', () => {
  it('uses the CLI local table on top of the cross-CLI set', () => {
    expect(isLocalCliCommandFor('oh-my-pi', '/share')).toBe(true);
    expect(isLocalCliCommandFor('oh-my-pi', '/share anything')).toBe(true);
    // Model-reaching on oh-my-pi: never settle at the idle edge.
    expect(isLocalCliCommandFor('oh-my-pi', '/compact')).toBe(false);
    expect(isLocalCliCommandFor('oh-my-pi', '/handoff')).toBe(false);
    // Same name is NOT local for another CLI without the table entry.
    expect(isLocalCliCommandFor('claude-code', '/share')).toBe(false);
    // Cross-CLI local set still applies (with or without a cliId).
    expect(isLocalCliCommandFor('claude-code', '/clear')).toBe(true);
    expect(isLocalCliCommandFor(undefined, '/model')).toBe(true);
    expect(isLocalCliCommandFor(undefined, '/share')).toBe(false);
  });

  it('treats a multiline body as prompt text, never as a local command', () => {
    expect(isLocalCliCommandFor('oh-my-pi', '/share\nwhat about this')).toBe(false);
    expect(isOutputOnlyCliCommandFor('oh-my-pi', '/share\nwhat about this')).toBe(false);
  });

  it('marks payload commands so IM is not left silent, not bare toggles', () => {
    expect(isOutputOnlyCliCommandFor('oh-my-pi', '/share')).toBe(true);
    expect(isOutputOnlyCliCommandFor('oh-my-pi', '/todo list')).toBe(true);
    expect(isOutputOnlyCliCommandFor('oh-my-pi', '/switch')).toBe(false);
    expect(isOutputOnlyCliCommandFor('oh-my-pi', '/model')).toBe(false);
    expect(isOutputOnlyCliCommandFor('oh-my-pi', '/compact')).toBe(false);
    expect(isOutputOnlyCliCommandFor('claude-code', '/share')).toBe(false);
    expect(isOutputOnlyCliCommandFor(undefined, '/share')).toBe(false);
  });

  it('a /skill:* wildcard prunes the whole probed skill family (deny-wins)', () => {
    getBotMock.mockReturnValue({
      config: { cliId: 'oh-my-pi', disabledPassthroughCommands: ['/skill:*'] },
    });
    writeCatalog('oh-my-pi', {
      source: 'probe',
      probedAt: Date.now(),
      commands: [{ name: 'skill:lark-cli' }, { name: 'skill:other' }, { name: 'share' }],
    });
    const effective = resolvePassthroughCommands('app-x');
    expect(effective.has('/skill:lark-cli')).toBe(false);
    expect(effective.has('/skill:other')).toBe(false);
    expect(effective.has('/share')).toBe(true);
  });

  it('the wildcard holds on the narrow framed surface and the blocked-command notice', async () => {
    // Frameless CLIs reach the seam through the narrow framed set, not the main
    // one; the notice path classifies independently. Both must honour `/comp*`.
    getBotMock.mockReturnValue({
      config: { cliId: 'atomcode', disabledPassthroughCommands: ['/comp*'] },
    });
    const { classifyBlockedPassthroughCommand } = await import('../src/core/command-handler.js');
    expect(resolvePassthroughCommands('app-x', 'atomcode').has('/compact')).toBe(false);
    expect(classifyBlockedPassthroughCommand('/compact', 'app-x', 'atomcode')).toMatchObject({
      kind: 'disabled_by_bot',
      cmd: '/compact',
    });
  });
});
describe('resolvePassthroughCommands × native catalog', () => {
  it('adds the native catalog on top of the fixed allowlist', () => {
    const effective = resolvePassthroughCommands(undefined, 'oh-my-pi');
    expect(effective.has('/share')).toBe(true);
    expect(effective.has('/todo')).toBe(true);
    // Builtin list is untouched, daemon names never leak in.
    expect(effective.has('/compact')).toBe(true);
    expect(effective.has('/close')).toBe(false);
  });

  it('prunes native commands excluded by the adapter', () => {
    createSyncMock.mockReturnValue({ defaultPassthroughCommands: [], excludedPassthroughCommands: ['/share'] });
    const effective = resolvePassthroughCommands(undefined, 'oh-my-pi');
    expect(effective.has('/share')).toBe(false);
    expect(effective.has('/todo')).toBe(true);
  });

  it('never merges the native catalog when custom commands are excluded', () => {
    // Dashboard defaults preview passes includeCustom=false; a 130-name merge
    // there would render the bloat the caller is trying to avoid.
    const effective = resolvePassthroughCommands(undefined, 'oh-my-pi', false);
    expect(effective.has('/share')).toBe(false);
    expect(effective.has('/compact')).toBe(true);
  });

  it('keeps other CLIs (no catalog) on the fixed allowlist', () => {
    const effective = resolvePassthroughCommands(undefined, 'claude-code');
    expect(effective.has('/share')).toBe(false);
    expect(effective.has('/compact')).toBe(true);
  });
});

describe('reserved-name set (no-@ command triggers)', () => {
  it('excludes the probed catalog so an existing trigger is not killed by a CLI upgrade', async () => {
    // Routed set serves `/todo`; the trigger-conflict check must keep judging the
    // configured set only — the catalog is dynamic.
    writeCatalog('oh-my-pi', {
      source: 'probe', probedAt: Date.now(), commands: [{ name: 'todo' }, { name: 'commit' }],
    });
    getBotMock.mockReturnValue({ config: { cliId: 'oh-my-pi', customPassthroughCommands: ['/goal'] } });
    const { resolveReservedPassthroughCommands } = await import('../src/core/command-handler.js');
    const reserved = resolveReservedPassthroughCommands('app-x');
    expect(resolvePassthroughCommands('app-x').has('/todo')).toBe(true);
    expect(reserved.has('/todo')).toBe(false);
    expect(reserved.has('/commit')).toBe(false);
    // Configured names are still reserved.
    expect(reserved.has('/goal')).toBe(true);
    expect(reserved.has('/compact')).toBe(true);
  });
});

describe('resolvePassthroughCommands × bot config', () => {
  it('nativePassthroughCommands:false restores the fixed allowlist', () => {
    getBotMock.mockReturnValue({ config: { cliId: 'oh-my-pi', nativePassthroughCommands: false } });
    const effective = resolvePassthroughCommands('app-x');
    expect(effective.has('/share')).toBe(false);
    expect(effective.has('/compact')).toBe(true);
  });

  it('disabledPassthroughCommands wins over a native command (deny-wins)', () => {
    getBotMock.mockReturnValue({
      config: { cliId: 'oh-my-pi', disabledPassthroughCommands: ['/share'] },
    });
    const effective = resolvePassthroughCommands('app-x');
    expect(effective.has('/share')).toBe(false);
    expect(effective.has('/todo')).toBe(true);
  });

  it('defaults to on for a bot without the switch', () => {
    getBotMock.mockReturnValue({ config: { cliId: 'oh-my-pi' } });
    expect(resolvePassthroughCommands('app-x').has('/share')).toBe(true);
  });
});
