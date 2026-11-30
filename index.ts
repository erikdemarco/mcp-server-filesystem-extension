#!/usr/bin/env node
// The entry point of the filesystem extension server (the package's bin). It
// parses the command line (the options and the allowed directories), resolves
// the allowed directories and serves createServer() on stdio through the SDK's
// serveStdio entry, which answers 2026-07-28 clients (server/discover, no
// handshake) and 2025-era clients (initialize, then Roots) from the same
// factory (#4852), or, with --transport streamable-http, over Streamable HTTP
// (http.ts, #576), where Roots cannot reach the server and the directories
// must be given here. Everything runs inside main(), and main() runs only when
// this file is the process entry point, so importing the module starts
// nothing (#4854). main() takes argv and the stdio streams as parameters so
// tests can drive the real startup path in-process.

import type { Readable, Writable } from "node:stream";
import { realpathSync } from "fs";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import {
  serveStdio,
  StdioServerTransport,
  type StdioServerHandle,
} from "@modelcontextprotocol/server/stdio";
import {
  normalizePathFormat,
  expandHome,
  realpathWithRetry,
} from "./path-utils.js";
import { createServer } from "./server.js";
import {
  httpEndpoint,
  startHttpServer,
  type RunningHttpServer,
} from "./http.js";
import { describeAllowedDirectories } from "./allowed-directories.js";

/**
 * Resolve the allowed directories given on the command line, warning about and
 * dropping any that are missing or not directories. Exits the process when
 * directories were given and none of them is usable.
 */
export async function resolveAllowedDirectories(
  args: string[],
): Promise<string[]> {
  // Store allowed directories in normalized and resolved form.
  // We store BOTH the original path AND the resolved path to handle symlinks
  // correctly. This fixes the macOS /tmp -> /private/tmp symlink issue where
  // users specify /tmp but the resolved path is /private/tmp.
  const allowedDirectories = (
    await Promise.all(
      args.map(async (dir) => {
        const expanded = expandHome(dir);
        const absolute = path.resolve(expanded);
        // normalizePathFormat, not normalizePath, for both forms: a trailing
        // space or quote is part of a POSIX filename, so trimming it would
        // allow the sibling that lacks it (#5320).
        const normalizedOriginal = normalizePathFormat(absolute);
        try {
          // Resolve symlinks so the real path is known and can be validated
          // against later.
          const resolved = await realpathWithRetry(absolute);
          const normalizedResolved = normalizePathFormat(resolved);
          // Return both spellings if they differ, so /tmp and /private/tmp
          // both match.
          if (normalizedOriginal !== normalizedResolved) {
            return [normalizedOriginal, normalizedResolved];
          }
          return [normalizedResolved];
        } catch {
          // If we can't resolve (it doesn't exist), use the normalized
          // absolute path, allowing directories that will be created later.
          return [normalizedOriginal];
        }
      }),
    )
  ).flat();

  // Filter to only accessible directories, warn about inaccessible ones.
  const accessibleDirectories: string[] = [];
  for (const dir of allowedDirectories) {
    try {
      const stats = await fs.stat(dir);
      if (stats.isDirectory()) {
        accessibleDirectories.push(dir);
      } else {
        console.error(`Warning: ${dir} is not a directory, skipping`);
      }
    } catch {
      console.error(`Warning: Cannot access directory ${dir}, skipping`);
    }
  }

  // Exit only if ALL paths are inaccessible (and some were specified).
  if (accessibleDirectories.length === 0 && allowedDirectories.length > 0) {
    console.error("Error: None of the specified directories are accessible");
    process.exit(1);
  }

  return accessibleDirectories;
}

/** What the command line asks for: the directories, and the options. */
export interface ParsedArgs {
  /** The allowed directories, as given (resolveAllowedDirectories resolves them). */
  directories: string[];
  /** `--confine-roots`: keep a client's Roots inside the directories (#3133). */
  confineRoots: boolean;
  /** `--transport <name>`: how the server is reached (#576). */
  transport: TransportName;
}

/** The transports `--transport` can name. */
export const TRANSPORTS = ["stdio", "streamable-http"] as const;
export type TransportName = (typeof TRANSPORTS)[number];

/** `value` as a transport name; throws on any other value. */
function transportName(value: string): TransportName {
  if (!(TRANSPORTS as readonly string[]).includes(value)) {
    throw new Error(
      `Unknown transport ${JSON.stringify(value)}: expected stdio or streamable-http`,
    );
  }
  return value as TransportName;
}

/**
 * Split the command line into options and allowed directories. An option may
 * appear anywhere; `--` ends the options, so a directory whose name is an
 * option's can still be given after it. Any other argument is a directory.
 * `--transport` takes the next argument (or `--transport=<name>`) and throws
 * when it is missing or names no transport.
 */
export function parseArgs(args: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    directories: [],
    confineRoots: false,
    transport: "stdio",
  };
  let options = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (options && arg === "--") {
      options = false;
    } else if (options && arg === "--confine-roots") {
      parsed.confineRoots = true;
    } else if (options && arg === "--transport") {
      index++;
      if (index >= args.length) {
        throw new Error("--transport needs a value: stdio or streamable-http");
      }
      parsed.transport = transportName(args[index]);
    } else if (options && arg.startsWith("--transport=")) {
      parsed.transport = transportName(arg.slice("--transport=".length));
    } else {
      parsed.directories.push(arg);
    }
  }
  return parsed;
}

/** Why Streamable HTTP will not start without command-line directories. */
export const HTTP_NEEDS_DIRECTORIES_ERROR =
  "Streamable HTTP needs the allowed directories on the command line: over HTTP the server cannot ask a client for its Roots";

/**
 * Serve the filesystem extension server with the allowed directories in `args`: over
 * stdio by default, where the first message the client sends picks the
 * connection's protocol era and the factory builds the server for it, or over
 * Streamable HTTP on `HOST`:`PORT` with `--transport streamable-http`, which
 * needs at least one usable directory. A transport error, including one that
 * stops the transport from starting, is reported on stderr.
 */
export async function main(
  args: string[] = process.argv.slice(2),
  stdin: Readable = process.stdin,
  stdout: Writable = process.stdout,
): Promise<StdioServerHandle | RunningHttpServer> {
  const { directories, confineRoots, transport } = parseArgs(args);
  if (transport === "streamable-http") {
    const allowedDirectories = await resolveAllowedDirectories(directories);
    if (allowedDirectories.length === 0) {
      throw new Error(HTTP_NEEDS_DIRECTORIES_ERROR);
    }
    const running = await startHttpServer(
      ({ era }) => createServer(allowedDirectories, { era, confineRoots }),
      httpEndpoint(),
    );
    console.error(
      `Filesystem MCP Server (extension) running on Streamable HTTP at ${running.url}`,
    );
    console.error(
      describeAllowedDirectories(allowedDirectories, { from: "command-line" }),
    );
    return running;
  }
  if (directories.length === 0) {
    console.error(
      "Usage: mcp-server-filesystem-extension [--transport stdio|streamable-http] [--confine-roots] [allowed-directory] [additional-directories...]",
    );
    console.error("Note: Allowed directories can be provided via:");
    console.error("  1. Command-line arguments (shown above)");
    console.error(
      "  2. MCP roots protocol (deprecated; 2025-era clients that support it)",
    );
    console.error(
      "At least one directory must be provided by EITHER method for the server to operate.",
    );
  }

  const allowedDirectories = await resolveAllowedDirectories(directories);
  // With no directories and a 2025-era client without Roots, the server
  // closes the connection after initialize (#4992); exit non-zero so the
  // failure shows.
  const handle = serveStdio(
    ({ era }) =>
      createServer(allowedDirectories, {
        era,
        confineRoots,
        onCannotOperate: () => process.exit(1),
      }),
    {
      transport: new StdioServerTransport(stdin, stdout),
      // serveStdio reports a transport that fails, including one that cannot
      // start, here rather than by rejecting, so record the failure in the
      // exit status for whatever supervises the process.
      onerror: (error) => {
        console.error("Transport error:", error);
        process.exitCode = 1;
      },
    },
  );
  console.error("Filesystem MCP Server (extension) running on stdio");
  if (confineRoots && allowedDirectories.length === 0) {
    console.error(
      "Warning: --confine-roots has no effect without command-line directories; a client's Roots will set the allowed directories",
    );
  }
  if (allowedDirectories.length === 0) {
    console.error(
      "Started without allowed directories - waiting for a 2025-era client to provide roots via MCP protocol",
    );
  } else {
    // The directories in force until a 2025-era client's Roots replace them;
    // on 2026-07-28 they are final (#4912).
    console.error(
      describeAllowedDirectories(allowedDirectories, { from: "command-line" }),
    );
  }
  return handle;
}

/**
 * True when `entryPath` (process.argv[1]) is this module. Both sides are
 * realpath'd, because npm installs the bin as a symlink to dist/index.js.
 */
export function isEntryPoint(
  entryPath: string | undefined,
  moduleUrl: string,
): boolean {
  if (!entryPath) return false;
  try {
    return realpathSync(entryPath) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

/* v8 ignore start -- runs only when node executes this file as the bin; a spawn smoke test covers it */
if (isEntryPoint(process.argv[1], import.meta.url)) {
  main().then(
    (running) => {
      // Streamable HTTP keeps the process up on its port; stop it cleanly.
      if (!("handler" in running)) return;
      const stop = () => {
        running.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    },
    (error) => {
      console.error("Fatal error running server:", error);
      process.exit(1);
    },
  );
}
/* v8 ignore stop */
