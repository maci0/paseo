import { Command, type Option } from "commander";
import { selectDaemonTarget } from "./daemon-target.js";

const JSON_OPTION_DESCRIPTION = "Output in JSON format";
const DAEMON_HOST_OPTION_DESCRIPTION =
  "Explicit daemon endpoint: host:port, TCP, socket, SSH, or pairing URL (default: local home). For TLS, use wss://host:port.";

const localCommands = new WeakSet<Command>();

export function addLocalDaemonOptions<T extends Command>(command: T): T {
  localCommands.add(command);
  command.option("--home <path>", "Local daemon home (default: ~/.paseo)");
  return command;
}

export interface ResolvedLeadingCommand {
  name: string;
  restArgv: readonly string[];
}

export function addGlobalCliOptions<T extends Command>(program: T): T {
  program
    .option("-o, --format <format>", "output format: table, json, yaml", "table")
    .option("--json", "output in JSON format (alias for --format json)")
    .option("-q, --quiet", "minimal output (IDs only)")
    .option("--no-headers", "omit table headers")
    .option("--no-color", "disable colored output");
  return addDaemonHostOption(program);
}

let cachedGlobalCliOptions: readonly Option[] | undefined;

export function getGlobalCliOptions(): readonly Option[] {
  if (!cachedGlobalCliOptions) {
    cachedGlobalCliOptions = addGlobalCliOptions(new Command()).options;
  }
  return cachedGlobalCliOptions;
}

export interface SubcommandSelectionQuery {
  argv: readonly string[];
  parentName: string;
  options: readonly Option[];
  subcommandNames: readonly string[];
  version?: string;
  enablePositional?: boolean;
  keepStubHelp?: boolean;
  allowDoubleDash?: boolean;
}

interface CompiledOptionLookup {
  readonly byFlag: ReadonlyMap<string, Option>;
}

const optionLookupCache = new WeakMap<readonly Option[], CompiledOptionLookup>();
const subcommandSetCache = new WeakMap<readonly string[], ReadonlySet<string>>();

function getOptionLookup(options: readonly Option[]): CompiledOptionLookup {
  let cached = optionLookupCache.get(options);
  if (!cached) {
    const byFlag = new Map<string, Option>();
    for (const option of options) {
      if (option.long === "--version") continue;
      if (option.long) byFlag.set(option.long, option);
      if (option.short) byFlag.set(option.short, option);
    }
    cached = { byFlag };
    optionLookupCache.set(options, cached);
  }
  return cached;
}

function getSubcommandSet(names: readonly string[]): ReadonlySet<string> {
  let cached = subcommandSetCache.get(names);
  if (!cached) {
    cached = new Set(names);
    subcommandSetCache.set(names, cached);
  }
  return cached;
}

function maybeOption(arg: string): boolean {
  return arg.length > 1 && arg.charCodeAt(0) === 45;
}

function hasShortOrLongHelp(tokens: readonly string[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--") return false;
    if (token === "-h" || token === "--help") return true;
  }
  return false;
}

interface ArgvCursor {
  readonly argv: readonly string[];
  index: number;
  pushedBack: string | null;
}

function nextCursorArg(cursor: ArgvCursor): string | undefined {
  if (cursor.pushedBack !== null) {
    const token = cursor.pushedBack;
    cursor.pushedBack = null;
    return token;
  }
  return cursor.index < cursor.argv.length ? cursor.argv[cursor.index++] : undefined;
}

function peekCursorArg(cursor: ArgvCursor): string | undefined {
  if (cursor.pushedBack !== null) return cursor.pushedBack;
  return cursor.index < cursor.argv.length ? cursor.argv[cursor.index] : undefined;
}

function drainCursorTo(cursor: ArgvCursor, target: string[]): void {
  if (cursor.pushedBack !== null) {
    target.push(cursor.pushedBack);
    cursor.pushedBack = null;
  }
  while (cursor.index < cursor.argv.length) {
    target.push(cursor.argv[cursor.index++]!);
  }
}

type OptionMatchOutcome = "none" | "abort" | "matched" | "matched-variadic";

function matchOptionToken(
  arg: string,
  byFlag: ReadonlyMap<string, Option>,
  hasVersion: boolean,
  cursor: ArgvCursor,
): OptionMatchOutcome {
  if (maybeOption(arg)) {
    if (hasVersion && (arg === "-v" || arg === "--version")) return "abort";
    const option = byFlag.get(arg);
    if (option) {
      if (option.required) {
        if (nextCursorArg(cursor) === undefined) return "abort";
        return option.variadic ? "matched-variadic" : "matched";
      }
      if (option.optional) {
        const next = peekCursorArg(cursor);
        if (next !== undefined && !maybeOption(next)) {
          nextCursorArg(cursor);
        }
      }
      return option.variadic ? "matched-variadic" : "matched";
    }
  }
  return matchShortClusterOrInlineLong(arg, byFlag, hasVersion, cursor);
}

function matchShortClusterOrInlineLong(
  arg: string,
  byFlag: ReadonlyMap<string, Option>,
  hasVersion: boolean,
  cursor: ArgvCursor,
): OptionMatchOutcome {
  if (arg.length > 2 && arg.charCodeAt(0) === 45 && arg.charCodeAt(1) !== 45) {
    const shortFlag = arg.slice(0, 2);
    if (hasVersion && shortFlag === "-v") return "abort";
    const option = byFlag.get(shortFlag);
    if (option) {
      if (!option.required && !option.optional) {
        cursor.pushedBack = `-${arg.slice(2)}`;
      }
      return "matched";
    }
  }
  if (arg.length > 3 && arg.charCodeAt(0) === 45 && arg.charCodeAt(1) === 45) {
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 2) {
      const option = byFlag.get(arg.slice(0, eqIdx));
      if (option && (option.required || option.optional)) {
        return "matched";
      }
    }
  }
  return "none";
}

function tryStopPositionalSubcommand(
  arg: string,
  subcommands: ReadonlySet<string>,
  cursor: ArgvCursor,
  operands: string[],
  unknown: string[],
): boolean {
  if (subcommands.has(arg)) {
    operands.push(arg);
    drainCursorTo(cursor, unknown);
    return true;
  }
  if (arg === "help") {
    operands.push(arg);
    drainCursorTo(cursor, operands);
    return true;
  }
  return false;
}

function resolveLeadingFromOperands(
  operands: string[],
  unknown: string[],
  subcommands: ReadonlySet<string>,
  keepStubHelp: boolean,
): ResolvedLeadingCommand | null {
  if (operands.length === 0) return null;
  const leading = operands[0]!;
  if (subcommands.has(leading)) {
    if (keepStubHelp && hasShortOrLongHelp(unknown)) {
      return { name: leading, restArgv: [] };
    }
    const restArgv = operands.length === 1 ? unknown : operands.slice(1).concat(unknown);
    return { name: leading, restArgv };
  }
  if (leading === "help" && operands[1] !== undefined && subcommands.has(operands[1])) {
    return { name: operands[1], restArgv: [] };
  }
  return null;
}

/**
 * Resolve which subcommand Commander will dispatch without constructing a dry-run
 * Command tree, matching Commander's option, cluster, `--`, and `help` parsing rules.
 */
export function selectSubcommandWithCommander({
  argv,
  options,
  subcommandNames,
  version,
  enablePositional = false,
  keepStubHelp = false,
  allowDoubleDash = false,
}: SubcommandSelectionQuery): ResolvedLeadingCommand | null {
  const { byFlag } = getOptionLookup(options);
  const subcommands = getSubcommandSet(subcommandNames);
  const hasVersion = Boolean(version);

  const operands: string[] = [];
  const unknown: string[] = [];
  const cursor: ArgvCursor = { argv, index: 0, pushedBack: null };
  let inUnknown = false;
  let activeVariadic = false;

  for (let arg = nextCursorArg(cursor); arg !== undefined; arg = nextCursorArg(cursor)) {
    if (arg === "--" && allowDoubleDash) {
      if (inUnknown) unknown.push(arg);
      drainCursorTo(cursor, inUnknown ? unknown : operands);
      break;
    }

    if (activeVariadic && !maybeOption(arg)) {
      continue;
    }
    activeVariadic = false;

    const matched = matchOptionToken(arg, byFlag, hasVersion, cursor);
    if (matched === "abort") return null;
    if (matched !== "none") {
      activeVariadic = matched === "matched-variadic";
      continue;
    }

    if (maybeOption(arg)) {
      inUnknown = true;
    }

    if (
      enablePositional &&
      operands.length === 0 &&
      unknown.length === 0 &&
      tryStopPositionalSubcommand(arg, subcommands, cursor, operands, unknown)
    ) {
      break;
    }

    (inUnknown ? unknown : operands).push(arg);
  }

  return resolveLeadingFromOperands(operands, unknown, subcommands, keepStubHelp);
}

export function collectMultiple(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

export function addJsonOption<T extends Command>(command: T): T {
  command.option("--json", JSON_OPTION_DESCRIPTION);
  return command;
}

export function addDaemonHostOption<T extends Command>(command: T): T {
  command.option("--host <host>", DAEMON_HOST_OPTION_DESCRIPTION);
  if (!command.options.some((option) => option.long === "--home"))
    command.option("--home <path>", "Select a local daemon home (default: ~/.paseo)");
  return command;
}

export function addJsonAndDaemonHostOptions<T extends Command>(command: T): T {
  return addDaemonHostOption(addJsonOption(command));
}

export function withGlobalOptions<Args extends unknown[], Result>(
  handler: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => {
    const command = args.at(-1) as Command;
    const mergedArgs = [...args];
    const options = command.optsWithGlobals();
    const selectors = { home: new Set<string>(), host: new Set<string>() };
    for (let current: Command | null = command; current; current = current.parent) {
      for (const key of ["home", "host"] as const) {
        const value = current.opts()[key];
        if (typeof value === "string") selectors[key].add(value);
      }
    }
    for (const key of ["home", "host"] as const) {
      if (selectors[key].size > 1)
        throw { code: "TARGET_AMBIGUOUS", message: `Conflicting duplicate --${key} selectors.` };
    }
    const localOnly = localCommands.has(command);
    options.daemonTarget = selectDaemonTarget(options, process.env, localOnly);
    mergedArgs[mergedArgs.length - 2] = options;
    return handler(...(mergedArgs as Args));
  };
}
