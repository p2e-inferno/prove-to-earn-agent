/** @jest-environment node */
import { getLogger } from "@vendor/logger";
import { clientLogLevel, configureClientLogging, parseCliArgs } from "./logging";

function captureStream() {
  const lines: string[] = [];
  return { lines, stream: { isTTY: false, write: (text: string) => lines.push(text) > 0 } };
}

describe("parseCliArgs", () => {
  it("defaults to chat and finds the command around flags", () => {
    expect(parseCliArgs([])).toEqual({ command: "chat", debug: false, unknownFlags: [] });
    expect(parseCliArgs(["--debug"])).toEqual({ command: "chat", debug: true, unknownFlags: [] });
    expect(parseCliArgs(["pair", "--debug"])).toMatchObject({ command: "pair", debug: true });
  });

  it("reports flags it does not know", () => {
    expect(parseCliArgs(["--verbose"]).unknownFlags).toEqual(["--verbose"]);
  });
});

describe("clientLogLevel", () => {
  it("shows only warnings and errors by default, even when NODE_ENV is unset", () => {
    expect(clientLogLevel(false, {})).toBe("warn");
  });

  it("lets --debug and LOG_LEVEL turn diagnostics on", () => {
    expect(clientLogLevel(true, { LOG_LEVEL: "error" })).toBe("debug");
    expect(clientLogLevel(false, { LOG_LEVEL: "INFO" })).toBe("info");
    expect(clientLogLevel(false, { LOG_LEVEL: "loud" })).toBe("warn");
  });
});

describe("configureClientLogging", () => {
  afterAll(() => configureClientLogging(false, { env: { LOG_LEVEL: "silent" } }));

  it("drops debug logs by default and writes warnings to the given stream", () => {
    const { lines, stream } = captureStream();
    configureClientLogging(false, { env: {}, stream });
    const log = getLogger("test:logging");

    log.debug("AI request", { model: "m" });
    log.info("AI response received");
    log.warn("Empty AI response");

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Empty AI response");
  });

  it("writes debug logs when asked to", () => {
    const { lines, stream } = captureStream();
    configureClientLogging(true, { env: {}, stream });
    getLogger("test:logging").debug("AI request");
    expect(lines.join("")).toContain("AI request");
  });
});
