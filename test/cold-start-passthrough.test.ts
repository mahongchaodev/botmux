/**
 * Cold start (`startInitialPassthroughSession`) uses its own allowlist: adapter
 * defaults minus the bot's deny list. Two invariants matter and neither is
 * reachable through the public seams:
 *   1. the deny list is wildcard-aware here too — an exact `has` would let a
 *      `/comp*`-denied command travel one gate further than the routed set;
 *   2. the CLI-native catalog never enters this set — a bare `/share` in an
 *      empty topic must not spawn a session (design doc §2).
 *
 * The function is private to daemon.ts, so it is executed from the source with
 * only its three collaborators supplied.
 */
import { readFileSync } from 'node:fs';

import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import { isPassthroughDenied } from '../src/core/passthrough-commands.js';
import { resolveAdapterDefaultPassthroughCommands } from '../src/core/command-handler.js';

const source = ts.createSourceFile('daemon.ts', readFileSync('src/daemon.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const declaration = source.statements.find(
  node => ts.isFunctionDeclaration(node) && node.name?.text === 'coldStartPassthroughCommands',
);
if (!declaration) throw new Error('Missing production entry: coldStartPassthroughCommands');
const code = ts.transpileModule(declaration.getText(source), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;

function loadColdStart(scope: Record<string, unknown>): (larkAppId: string, cliId?: string) => ReadonlySet<string> {
  return new Function('scope', `with (scope) { ${code}; return coldStartPassthroughCommands; }`)(scope) as never;
}

describe('coldStartPassthroughCommands', () => {
  it('honours a wildcard deny like the routed set', () => {
    const coldStart = loadColdStart({
      resolveAdapterDefaultPassthroughCommands: () => ['/compact', '/goal'],
      resolveBotDisabledPassthroughCommands: () => ['/comp*'],
      isPassthroughDenied,
    });
    expect([...coldStart('app-x', 'qodercli')]).toEqual(['/goal']);
  });

  it('never consults the CLI-native catalog', () => {
    // The adapter defaults are the only source: a catalog lookup here would let
    // a bare `/share` open a session in an empty topic.
    const native = vi.fn(() => ['/share']);
    const coldStart = loadColdStart({
      resolveAdapterDefaultPassthroughCommands: () => ['/compact'],
      resolveBotDisabledPassthroughCommands: () => [],
      isPassthroughDenied,
      nativePassthroughCommands: native,
    });
    expect([...coldStart('app-x', 'oh-my-pi')]).toEqual(['/compact']);
    expect(native).not.toHaveBeenCalled();
  });

  it('passes the CLI through with the real adapter defaults', () => {
    // Guards the wiring, not the table: the real resolver is advisory per CLI.
    const coldStart = loadColdStart({
      resolveAdapterDefaultPassthroughCommands,
      resolveBotDisabledPassthroughCommands: () => [],
      isPassthroughDenied,
    });
    const set = coldStart('app-x', 'oh-my-pi');
    expect(set.has('/share')).toBe(false);
    expect(set.has('/compact')).toBe(false);
  });
});