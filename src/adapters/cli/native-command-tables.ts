/**
 * CLI-native slash-command tables — the **static, pure** half of the native
 * passthrough feature (no I/O, no child_process, importable from hot paths).
 *
 * Two kinds of data live here per CLI id:
 *
 *  - `commands`: a fallback catalog used before (or instead of) a live probe.
 *    It only ever widens the effective passthrough set; an unknown-but-real
 *    command costs at most one `unknown command` reply from the CLI, while a
 *    missing one silently turns a native command into model prompt text.
 *  - `local`: commands the CLI answers **without any model request** (settings
 *    toggles, panels, listings). Sending those as passthrough must not arm a
 *    reply card that waits for an assistant transcript that will never arrive
 *    (`noAnswerRequired` + idle-edge settlement). Keep this list deliberately
 *    conservative: a model-invoking command wrongly listed here loses its
 *    reply; a local command wrongly omitted only strands a card until the
 *    failed-turn sweep.
 *
 * The live catalog (`native-commands.ts`) is authoritative when present; this
 * table is the fallback and the local-classification source of truth.
 */

export interface NativeCommandFallback {
  /** Command names WITHOUT the leading `/`. */
  readonly commands: readonly string[];
  /** Subset of {@link commands} answered locally (no model turn). */
  readonly local: readonly string[];
}

/**
 * oh-my-pi (`cliId: 'oh-my-pi'`). Names mirror `omp` 19.6.1's ACP
 * `available_commands_update` minus `/skill:*` (skills are machine-specific and
 * only ever come from the live probe). Refresh with:
 *   `omp acp` → initialize → session/new → read available_commands_update.
 */
const OH_MY_PI_COMMANDS: readonly string[] = [
  'security', 'model', 'switch', 'fast', 'ultrafast', 'slow', 'skillful',
  'extended-context', 'computer', 'ratchet', 'prewalk', 'modelpreset', 'sampling',
  'effort', 'advisor', 'export', 'trace', 'dump', 'share', 'browser', 'todo',
  'session', 'jobs', 'usage', 'stats', 'perf', 'changelog', 'tools', 'context',
  'mcp', 'commit', 'ssh', 'fresh', 'compact', 'shake', 'handoff', 'pin', 'unpin',
  'retry', 'memory', 'rename', 'move', 'wt', 'add-dir', 'remove-dir', 'dirs',
  'marketplace', 'plugins', 'reload-plugins', 'force', 'forget-approvals',
  'autoresearch', 'green', 'review', 'annotate', 'init',
];

/**
 * Deliberately excludes `/compact` `/shake` `/handoff` `/commit` `/review`
 * `/init` `/security` `/ratchet` `/autoresearch` `/force` `/rename` (title
 * generation calls the model) and `/retry` — each can emit an assistant turn.
 */
const OH_MY_PI_LOCAL_COMMANDS: readonly string[] = [
  'model', 'switch', 'fast', 'ultrafast', 'slow', 'effort', 'advisor', 'sampling',
  'modelpreset', 'skillful', 'extended-context', 'computer', 'prewalk', 'browser',
  'export', 'dump', 'trace', 'stats', 'perf', 'changelog', 'context', 'usage',
  'tools', 'todo', 'jobs', 'session', 'pin', 'unpin', 'dirs', 'add-dir',
  'remove-dir', 'plugins', 'reload-plugins', 'fresh', 'forget-approvals',
  'share', 'marketplace', 'ssh',
];

export const NATIVE_COMMAND_TABLES: Readonly<Record<string, NativeCommandFallback>> = {
  'oh-my-pi': { commands: OH_MY_PI_COMMANDS, local: OH_MY_PI_LOCAL_COMMANDS },
};

/** Static fallback command names (no `/` prefix) for a CLI, or `undefined`. */
export function nativeCommandFallback(cliId: string | undefined): readonly string[] | undefined {
  return cliId ? NATIVE_COMMAND_TABLES[cliId]?.commands : undefined;
}

/** Commands a CLI answers locally (no model turn). Undefined for unknown CLIs. */
export function nativeCommandLocalSet(cliId: string | undefined): ReadonlySet<string> | undefined {
  const table = cliId ? NATIVE_COMMAND_TABLES[cliId] : undefined;
  return table ? new Set(table.local) : undefined;
}