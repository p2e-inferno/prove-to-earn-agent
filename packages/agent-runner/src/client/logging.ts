import { setLoggerTransport, setLogLevel, type LogLevelName } from "@vendor/logger";
import { formatDevLine } from "@vendor/logger/formatting";

const LOG_LEVELS: readonly LogLevelName[] = ["debug", "info", "warn", "error", "silent"];
const KNOWN_FLAGS = new Set(["--debug"]);

export interface CliArgs {
  command: string;
  debug: boolean;
  unknownFlags: string[];
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  const flags = argv.filter((arg) => arg.startsWith("-"));
  return {
    command: argv.find((arg) => !arg.startsWith("-")) ?? "chat",
    debug: flags.includes("--debug"),
    unknownFlags: flags.filter((flag) => !KNOWN_FLAGS.has(flag)),
  };
}

export function clientLogLevel(debug: boolean, env: NodeJS.ProcessEnv = process.env): LogLevelName {
  if (debug) return "debug";
  const fromEnv = env.LOG_LEVEL?.trim().toLowerCase() as LogLevelName | undefined;
  return fromEnv && LOG_LEVELS.includes(fromEnv) ? fromEnv : "warn";
}

type Stream = Pick<NodeJS.WriteStream, "write"> & { isTTY?: boolean };

// Diagnostics go to stderr so the conversation on stdout stays readable.
export function configureClientLogging(
  debug: boolean,
  { env = process.env, stream = process.stderr as Stream } = {},
): void {
  setLogLevel(clientLogLevel(debug, env));
  const color = Boolean(stream.isTTY) && !env.NO_COLOR;
  setLoggerTransport((level, payload) => {
    stream.write(`${formatDevLine(level, payload, color)}\n`);
  });
}
