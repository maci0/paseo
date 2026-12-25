import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { createCliForArgv, KNOWN_CLI_COMMANDS } from "../cli.js";
import {
  getGlobalCliOptions,
  selectSubcommandWithCommander,
  withGlobalOptions,
} from "./command-options.js";

async function parseHost(argv: string[]): Promise<string | undefined> {
  const program = (await createCliForArgv(argv)).exitOverride();
  let receivedHost: string | undefined;

  program.commands
    .find((command) => command.name() === "ls")!
    .action(
      withGlobalOptions((options: { host?: string }) => {
        receivedHost = options.host;
      }),
    );

  await program.parseAsync(argv, { from: "user" });
  return receivedHost;
}

describe("global command options", () => {
  it("passes a host declared before the command to its handler", async () => {
    await expect(parseHost(["--host", "global:6767", "ls"])).resolves.toBe("global:6767");
  });

  it("preserves the command-local host position", async () => {
    await expect(parseHost(["ls", "--host", "local:6767"])).resolves.toBe("local:6767");
  });

  it("rejects conflicting parent and command selectors", async () => {
    await expect(
      parseHost(["--host", "first:6767", "ls", "--host", "last:6767"]),
    ).rejects.toMatchObject({
      code: "TARGET_AMBIGUOUS",
      message: "Conflicting duplicate --host selectors.",
    });
  });

  it("lets local-only commands ignore a global host", async () => {
    const program = new Command().exitOverride().option("--host <host>");
    let called = false;
    program.command("status").action(() => {
      called = true;
    });

    await program.parseAsync(["--host", "ignored:6767", "status"], { from: "user" });

    expect(called).toBe(true);
  });
});

describe("selectSubcommandWithCommander", () => {
  const rootNames = [...KNOWN_CLI_COMMANDS];
  const daemonNames = ["start", "run", "status", "stop", "restart", "reload", "pair", "config"];

  const selectRoot = (argv: readonly string[]) =>
    selectSubcommandWithCommander({
      argv,
      parentName: "paseo",
      options: getGlobalCliOptions(),
      subcommandNames: rootNames,
      version: "0.22.4",
      enablePositional: true,
      keepStubHelp: false,
      allowDoubleDash: false,
    });

  const selectDaemon = (argv: readonly string[]) =>
    selectSubcommandWithCommander({
      argv,
      parentName: "daemon",
      options: getGlobalCliOptions(),
      subcommandNames: daemonNames,
      version: "0.22.4",
      enablePositional: false,
      keepStubHelp: true,
      allowDoubleDash: true,
    });

  it("matches leading subcommands across options, short clusters, inline values, and pass-through args", () => {
    expect(selectRoot(["ls"])).toEqual({ name: "ls", restArgv: [] });
    expect(selectRoot(["--json", "ls", "--all"])).toEqual({ name: "ls", restArgv: ["--all"] });
    expect(selectRoot(["-qo", "json", "ls", "--", "a"])).toEqual({
      name: "ls",
      restArgv: ["--", "a"],
    });
    expect(selectRoot(["-ojson", "daemon", "status"])).toEqual({
      name: "daemon",
      restArgv: ["status"],
    });
    expect(selectRoot(["--home=--", "daemon", "status"])).toEqual({
      name: "daemon",
      restArgv: ["status"],
    });
    expect(selectRoot(["--home", "--", "daemon", "status"])).toEqual({
      name: "daemon",
      restArgv: ["status"],
    });
    expect(selectRoot(["--home", "--help", "ls"])).toEqual({ name: "ls", restArgv: [] });
    expect(selectRoot(["help", "ls"])).toEqual({ name: "ls", restArgv: [] });
  });

  it("returns null on root version, help, unknown leading flags, missing option args, or leading --", () => {
    expect(selectRoot(["--help"])).toBeNull();
    expect(selectRoot(["--help", "ls"])).toBeNull();
    expect(selectRoot(["-v", "ls"])).toBeNull();
    expect(selectRoot(["-qv", "ls"])).toBeNull();
    expect(selectRoot(["--unknown", "ls"])).toBeNull();
    expect(selectRoot(["--", "ls"])).toBeNull();
    expect(selectRoot(["--", "help", "ls"])).toBeNull();
    expect(selectRoot(["help", "--json", "ls"])).toBeNull();
    expect(selectRoot(["--home"])).toBeNull();
    expect(selectRoot(["-o"])).toBeNull();
  });

  it("matches non-positional daemon subcommands across --, help options, and stub help", () => {
    expect(selectDaemon(["--", "status"])).toEqual({ name: "status", restArgv: [] });
    expect(selectDaemon(["--", "help", "status"])).toEqual({ name: "status", restArgv: [] });
    expect(selectDaemon(["help", "--json", "status"])).toEqual({ name: "status", restArgv: [] });
    expect(selectDaemon(["status", "--help"])).toEqual({ name: "status", restArgv: [] });
    expect(selectDaemon(["--home", "--help", "status", "--json"])).toEqual({
      name: "status",
      restArgv: [],
    });
  });
});
