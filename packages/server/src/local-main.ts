#!/usr/bin/env bun
/**
 * The standalone `eden-local` entry point. With no command it serves as before; operator commands are dispatched
 * inside the one compiled binary because a release user does not necessarily have Bun installed.
 */
const [command, ...args] = process.argv.slice(2);

if (command === "doctor") {
  void import("./doctor").then(async ({ runDoctor }) => {
    process.exit(await runDoctor(args));
  });
} else if (command === "--version" || command === "-v") {
  console.log(`eden-local ${process.env.EDEN_LOCAL_VERSION ?? "dev"}`);
  process.exit(0);
} else if (command === "--help" || command === "-h") {
  console.log("usage: eden-local [serve|doctor] [args]");
  process.exit(0);
} else if (command !== undefined && command !== "serve" && !/[\\/]main\.ts$/.test(command)) {
  console.error("usage: eden-local [serve|doctor] [args]");
  process.exit(2);
} else {
  void import("./main");
}
