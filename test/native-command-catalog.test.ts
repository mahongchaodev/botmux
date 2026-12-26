/**
 * CLI-native slash-command catalog: probe parsing, cache precedence, passthrough
 * normalization (daemon-shadowing dropped), and CLI-aware local classification.
 *
 * The probe itself is exercised manually (`omp acp`); these tests stay hermetic —
 * they feed the on-disk cache and assert the hot-path read, never spawn a CLI.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __testOnly_configureNativeCommandCache,
  nativePassthroughCommands,
  readNativeCommandCatalog,
  refreshNativeCommandCatalog,
  warmNativeCommandCatalogs,
} from '../src/adapters/cli/native-commands.js';
import { parseNativeCommandCatalog } from '../src/adapters/cli/omp-native-commands.js';
import { isLocalCliCommandFor } from '../src/core/cli-local-commands.js';
import { DAEMON_COMMANDS } from '../src/core/passthrough-commands.js';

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
});

afterEach(() => {
  __testOnly_configureNativeCommandCache(undefined);
  rmSync(cacheDir, { recursive: true, force: true });
});

function writeCatalog(cliId: string, payload: Record<string, unknown>): void {
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, `${cliId}.json`), JSON.stringify({ schema: 1, cliId, ...payload }));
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

  it('ignores a corrupt cache file instead of failing the hot path', () => {
    writeFileSync(join(cacheDir, 'oh-my-pi.json'), '{not json');
    expect(readNativeCommandCatalog('oh-my-pi')?.source).toBe('fallback');
  });

  it('has no catalog for CLIs without a probe or fallback table', () => {
    expect(readNativeCommandCatalog('claude-code')).toBeUndefined();
    expect(nativePassthroughCommands('claude-code')).toEqual([]);
    expect(readNativeCommandCatalog(undefined)).toBeUndefined();
  });

  it('refresh is a no-op for CLIs without a probe', async () => {
    await expect(refreshNativeCommandCatalog('claude-code')).resolves.toBeUndefined();
  });

  it('warming skips CLIs without a probe and does not throw', () => {
    expect(() => warmNativeCommandCatalogs([
      { cliId: 'claude-code' },
      { cliId: 'pi' },
      {},
    ])).not.toThrow();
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

  it('keeps other CLIs (no catalog) on the fixed allowlist', () => {
    const effective = resolvePassthroughCommands(undefined, 'claude-code');
    expect(effective.has('/share')).toBe(false);
    expect(effective.has('/compact')).toBe(true);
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
