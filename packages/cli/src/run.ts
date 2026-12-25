import { classifyInvocation } from "./classify.js";

const FALLBACK_KNOWN_CLI_COMMANDS: ReadonlySet<string> = new Set([
  "host",
  "ls",
  "run",
  "import",
  "clone",
  "attach",
  "logs",
  "stop",
  "delete",
  "send",
  "inspect",
  "wait",
  "archive",
  "onboard",
  "start",
  "hooks",
  "status",
  "restart",
  "reload",
  "pair",
  "agent",
  "daemon",
  "hub",
  "terminal",
  "script",
  "schedule",
  "heartbeat",
  "permit",
  "provider",
  "usage",
  "plugin",
  "speech",
  "project",
  "workspace",
  "worktree",
]);

export interface RunCliOptions {
  cwd?: string;
  nodeArgv?: [string, string];
}

export function createCliParseArgv(input: {
  argv: string[];
  cwd: string;
  nodeArgv?: [string, string];
  knownCommands?: ReadonlySet<string>;
}): string[] | { kind: "open-project"; resolvedPath: string } {
  const invocation = classifyInvocation({
    argv: input.argv,
    knownCommands: input.knownCommands ?? FALLBACK_KNOWN_CLI_COMMANDS,
    cwd: input.cwd,
  });

  if (invocation.kind === "open-project") {
    return invocation;
  }

  const nodeArgv = input.nodeArgv ?? ["paseo", "paseo"];
  const isOnboardRootFlag = invocation.argv[0] === "--relay" || invocation.argv[0] === "--no-relay";
  let cliArgv = invocation.argv;
  if (invocation.argv.length === 0) {
    cliArgv = ["onboard"];
  } else if (isOnboardRootFlag) {
    cliArgv = ["onboard", ...invocation.argv];
  }
  return [...nodeArgv, ...cliArgv];
}

// The program that started the CLI can close its end of stdout before the output
// is written, as `paseo ls | head -1` or a launcher that discards output does.
// Drop the output nobody reads and let the command finish, instead of surfacing
// the failed write as an uncaught error.
function ignoreClosedStdout(error: NodeJS.ErrnoException): void {
  if (error.code !== "EPIPE") {
    throw error;
  }
}

export async function runCli(argv: string[], options: RunCliOptions = {}): Promise<number> {
  if (!process.stdout.listeners("error").includes(ignoreClosedStdout)) {
    process.stdout.on("error", ignoreClosedStdout);
  }

  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "-V")) {
    const { resolveCliVersion } = await import("./version.js");
    process.stdout.write(`${resolveCliVersion()}\n`);
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  }

  const { createCliForArgv, KNOWN_CLI_COMMANDS } = await import("./cli.js");
  const parseArgv = createCliParseArgv({
    argv,
    cwd: options.cwd ?? process.cwd(),
    nodeArgv: options.nodeArgv,
    knownCommands: KNOWN_CLI_COMMANDS,
  });

  if (!Array.isArray(parseArgv)) {
    const { openDesktopWithProject } = await import("./commands/open.js");
    await openDesktopWithProject(parseArgv.resolvedPath);
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  }

  const program = await createCliForArgv(parseArgv.slice(2));
  try {
    await program.parseAsync(parseArgv, { from: "node" });
  } catch (error) {
    const { renderErrorAsync, toCommandError, defaultOutputOptions } =
      await import("./output/render-async.js");
    process.stderr.write(
      (await renderErrorAsync(toCommandError(error), {
        ...defaultOutputOptions,
        format: argv.includes("--json") ? "json" : "table",
      })) + "\n",
    );
    return 1;
  }
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}
