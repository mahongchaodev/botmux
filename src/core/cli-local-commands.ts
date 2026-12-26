/**
 * CLI-aware local-command classification.
 *
 * A passthrough command the CLI answers **without a model request** (settings
 * toggles, panels, listings) must settle as "nothing to send" at the idle
 * prompt edge instead of arming a reply card that waits for a transcript that
 * never arrives. `passthrough-commands.ts` holds the cross-CLI set; each CLI
 * also has its own local-only commands (`/share`, `/todo`, `/dirs`, … on
 * oh-my-pi) that never reach a model but do not belong in a shared set because
 * another CLI may route the same name to its model.
 *
 * Leaf module: no I/O, no adapter construction — safe on the worker/daemon hot
 * path and importable wherever `isLocalCliCommand` is.
 */
import { isLocalCliCommand } from './passthrough-commands.js';
import { nativeCommandLocalSet, nativeCommandOutputSet } from '../adapters/cli/native-command-tables.js';

/**
 * True when `cmd` is answered locally by this CLI: either a cross-CLI local
 * command, or a member of the CLI's own curated local set. `cmd` may be a full
 * invocation (`/model gpt-x`); only the command token is matched.
 */
export function isLocalCliCommandFor(cliId: string | undefined, cmd: string): boolean {
  if (isLocalCliCommand(cmd)) return true;
  // Same fail-closed guard as the cross-CLI predicate: a multiline body is
  // prompt text, never a local command (its first line could look like one).
  if (!cliId || /[\r\n]/.test(cmd)) return false;
  const name = cmd.trim().split(/\s+/)[0]?.toLowerCase();
  if (!name) return false;
  return nativeCommandLocalSet(cliId)?.has(name.replace(/^\//, '')) === true;
}

/**
 * True when the command runs locally **and** its value is the output the CLI
 * paints in its own TUI (listing / panel): `/share`'s link, `/todo`'s list. IM
 * cannot see that surface, so the caller should say so instead of staying mute.
 */
export function isOutputOnlyCliCommandFor(cliId: string | undefined, cmd: string): boolean {
  if (!cliId || /[\r\n]/.test(cmd)) return false;
  const name = cmd.trim().split(/\s+/)[0]?.toLowerCase().replace(/^\//, '');
  if (!name) return false;
  return nativeCommandOutputSet(cliId)?.has(name) === true;
}
