// The filesystem extension server, built per protocol connection by
// createServer(). index.ts resolves the command-line directories and hands
// them here. Holding the allow-list in this closure, rather than in a module
// global, lets two servers coexist in one process (as the parent server does).
//
// Deletion has no read-back, so a call must never run against a stale
// allow-list. The barrier below makes every tool call wait for any roots fetch
// that is in flight, and the generation counter discards an older roots answer
// that arrives after a newer refresh has started (#3204, #5097, #5101).

import { McpServer } from "@modelcontextprotocol/server";
import type { Root } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getValidRootDirectories } from "./roots-utils.js";
import {
  confineRootsToDirectories,
  describeAllowedDirectories,
} from "./allowed-directories.js";
import { deleteDirectory, deleteFile } from "./delete.js";
import { SERVER_VERSION } from "./version.js";

// Every advertised tool schema declares the dialect MCP assumes for tool
// schemas, so validators that accept only 2020-12 do not reject it.
const JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";

/** A tool's input or output shape as an object schema declaring 2020-12. */
function jsonSchema2020<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.object(shape).meta({ $schema: JSON_SCHEMA_DIALECT });
}

// How every path argument is resolved, appended to its description: a model
// that is told only "the file" guesses at relative paths and at the sandbox.
const PATH_RULE =
  "Absolute, or relative to an allowed directory; it must resolve inside the allowed directories.";

/** A path argument, described as `what` followed by how it is resolved. */
function pathArg(what: string) {
  return z.string().describe(`${what}. ${PATH_RULE}`);
}

const DeleteFileArgsSchema = z.object({
  path: pathArg("The file to permanently delete"),
});

const DeleteDirectoryArgsSchema = z.object({
  path: pathArg("The directory to permanently delete"),
  recursive: z
    .boolean()
    .default(false)
    .describe(
      "Also delete everything inside the directory. Without it, the directory must be empty.",
    ),
});

/**
 * Why the server cannot operate when it has no allowed directories from either
 * the command line or the client's Roots (#4992).
 */
export const NO_ALLOWED_DIRECTORIES_ERROR =
  "Server cannot operate: No allowed directories available. Server was started without command-line directories and client does not support MCP roots protocol. Please either: 1) Start server with directory arguments, or 2) Use a client that supports MCP roots protocol and provides valid root directories.";

/**
 * Why the server cannot operate on a 2026-07-28 connection when it was started
 * with no allowed directories. That revision has no initialize handshake and
 * no server-to-client roots/list, so the client's Roots cannot supply them
 * (Roots is deprecated as of 2026-07-28); only the command line can (#4852).
 */
export const NO_ALLOWED_DIRECTORIES_MODERN_ERROR =
  "Server cannot operate: No allowed directories available. Server was started without command-line directories, and on protocol version 2026-07-28 the client cannot provide them through MCP Roots. Restart the server with the directories it may access as command-line arguments.";

export interface ServerOptions {
  /**
   * The protocol era the server will serve (default `legacy`). On a
   * 2025-era connection the client's Roots, when it supports them, replace
   * the command-line directories after initialize. A 2026-07-28 connection
   * has no initialize and no roots/list, so it is limited to the
   * command-line directories.
   */
  era?: "legacy" | "modern";
  /**
   * Called after the server has closed the connection because it cannot
   * operate: no directories were given and the client does not support
   * Roots (#4992). The stdio entry point exits the process from here.
   */
  onCannotOperate?: (error: Error) => void;
  /**
   * Confine the client's Roots to the command-line directories (#3133): on a
   * 2025-era connection a root may narrow them but never widen them, and a
   * root outside every one of them is ignored. Has no effect when the server
   * was started with no command-line directories.
   */
  confineRoots?: boolean;
}

/**
 * Build a filesystem extension server that may touch only
 * `initialAllowedDirectories` (already resolved and normalized by the caller),
 * until the client's Roots replace them on a 2025-era connection.
 */
export function createServer(
  initialAllowedDirectories: string[],
  options: ServerOptions = {},
): McpServer {
  let allowedDirectories = [...initialAllowedDirectories];
  // True once the client's roots have replaced the command-line directories.
  // From then on a roots update replaces them even with none, so a client that
  // withdraws its roots withdraws the server's access too (#5094). Until then an
  // update with no valid roots keeps the command-line directories.
  let rootsInForce = false;
  // Each roots refresh (the initial load and every roots/list_changed) takes
  // the next generation before it asks for roots. The SDK runs notification
  // handlers without waiting for earlier ones, so answers can come back out of
  // order; one is applied only if no newer refresh has started since, so a
  // stale answer cannot undo a newer update, such as a revocation (#5097).
  let rootsGeneration = 0;

  const server = new McpServer({
    name: "filesystem-mcp-server-extension",
    version: SERVER_VERSION,
  });

  // The barrier every tool call waits on, so a delete that arrives while roots
  // are being fetched is checked against the roots that come back rather than
  // the ones being replaced: the command-line directories while the initial
  // roots/list is outstanding (#3204), or a root the client has just withdrawn
  // while a roots/list_changed refresh is pending (#5101). Each refresh (the
  // initial load included) installs a new barrier before it sends roots/list,
  // and settles it when it finishes, successfully or not. Installing one also
  // settles the barrier it replaces, so calls waiting on an older refresh wake
  // at once and move on to the newer one (#5097, #5101).
  let barrier = { settled: Promise.resolve(), settle: () => {} };
  function installBarrier(): () => void {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => (settle = resolve));
    const replaced = barrier;
    barrier = { settled, settle };
    replaced.settle();
    return settle;
  }
  const registerTool = server.registerTool.bind(server);
  server.registerTool = ((
    name: string,
    config: Parameters<typeof registerTool>[1],
    handler: (...args: unknown[]) => unknown,
  ) =>
    registerTool(name, config, (async (...args: unknown[]) => {
      let awaited: typeof barrier;
      do {
        awaited = barrier;
        await awaited.settled;
      } while (awaited !== barrier);
      // A 2025-era session with no directories closes at initialize (#4992).
      // A 2026-07-28 one has no initialize to close at, and its client cannot
      // add directories, so every call says why it cannot run.
      if (options.era === "modern" && allowedDirectories.length === 0) {
        return {
          content: [
            { type: "text", text: NO_ALLOWED_DIRECTORIES_MODERN_ERROR },
          ],
          isError: true,
        };
      }
      return handler(...args);
    }) as never)) as typeof server.registerTool;

  // Tool registrations

  server.registerTool(
    "delete_file",
    {
      title: "Delete File",
      description:
        "Permanently delete one file. If the path is a symbolic link, the link itself " +
        "is deleted, not the file or directory it points to. Refuses directories: " +
        "use delete_directory instead. This cannot be undone. Only works within " +
        "allowed directories.",
      inputSchema: jsonSchema2020(DeleteFileArgsSchema.shape),
      outputSchema: jsonSchema2020({ content: z.string() }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof DeleteFileArgsSchema>) => {
      const resolved = await deleteFile(args.path, allowedDirectories);
      const text = `Successfully deleted file: ${resolved}`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { content: text },
      };
    },
  );

  server.registerTool(
    "delete_directory",
    {
      title: "Delete Directory",
      description:
        "Permanently delete one directory. Without recursive the directory must be " +
        "empty. With recursive, all of its contents are deleted too; symbolic links " +
        "inside the tree are removed, not followed. Allowed root directories can " +
        "never be deleted. This cannot be undone. Only works within allowed directories.",
      inputSchema: jsonSchema2020(DeleteDirectoryArgsSchema.shape),
      outputSchema: jsonSchema2020({ content: z.string() }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
    },
    async (args: z.infer<typeof DeleteDirectoryArgsSchema>) => {
      const resolved = await deleteDirectory(
        args.path,
        allowedDirectories,
        args.recursive,
      );
      const text = `Successfully deleted directory: ${resolved}`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { content: text },
      };
    },
  );

  server.registerTool(
    "list_allowed_directories",
    {
      title: "List Allowed Directories",
      description:
        "Returns the list of directories that this server is allowed to access. " +
        "Subdirectories within these allowed directories are also accessible. " +
        "Use this to understand which directories and their nested paths are available " +
        "before trying to access files.",
      inputSchema: jsonSchema2020({}),
      outputSchema: jsonSchema2020({ content: z.string() }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      const text = `Allowed directories:\n${allowedDirectories.join("\n")}`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { content: text },
      };
    },
  );

  // True when the client's Roots are kept inside the command-line directories
  // (#3133). With none given there is nothing to confine them to.
  const confining =
    options.confineRoots === true && initialAllowedDirectories.length > 0;

  // The client's valid roots as the server will apply them: unchanged, or,
  // with --confine-roots, cut down to their overlap with the command-line
  // directories. A root outside all of them is dropped like an invalid one,
  // so roots that are all outside leave the state as invalid roots would.
  function confineRoots(validRootDirs: string[]): string[] {
    if (!confining) return validRootDirs;
    const { confined, ignored } = confineRootsToDirectories(
      validRootDirs,
      initialAllowedDirectories,
    );
    if (ignored.length > 0) {
      console.error(
        `Ignored client roots outside the command-line directories (--confine-roots): ${ignored.join(", ")}`,
      );
    }
    return confined;
  }

  // Log the allowed directories now in force and where they came from (#4912).
  function logAllowedDirectories(): void {
    console.error(
      describeAllowedDirectories(
        allowedDirectories,
        rootsInForce
          ? {
              from: "roots",
              replacedCommandLine: initialAllowedDirectories.length > 0,
              confined: confining,
            }
          : { from: "command-line" },
      ),
    );
  }

  // Updates allowed directories based on MCP client roots, unless a newer
  // refresh started after this one's `generation` was taken (#5097).
  async function updateAllowedDirectoriesFromRoots(
    requestedRoots: Root[],
    generation: number,
  ) {
    const validRootDirs = await getValidRootDirectories(requestedRoots);
    if (generation !== rootsGeneration) {
      console.error(
        "Discarded a stale roots/list answer: a newer roots update has started",
      );
      return;
    }
    const validatedRootDirs = confineRoots(validRootDirs);
    if (validatedRootDirs.length > 0) {
      allowedDirectories = [...validatedRootDirs];
      rootsInForce = true;
      console.error(
        `Updated allowed directories from MCP roots: ${validatedRootDirs.length} valid directories`,
      );
    } else if (rootsInForce) {
      allowedDirectories = [];
      console.error(
        "No valid root directories provided by client; access revoked until it exposes a root again",
      );
    } else {
      console.error("No valid root directories provided by client");
    }
    logAllowedDirectories();
  }

  // Handles dynamic roots updates during runtime, when client sends "roots/list_changed" notification, server fetches the updated roots and replaces all allowed directories with the new roots.
  server.server.setNotificationHandler(
    "notifications/roots/list_changed",
    async () => {
      const generation = ++rootsGeneration;
      const settle = installBarrier();
      try {
        // Request the updated roots list from the client
        const response = await server.server.listRoots();
        /* v8 ignore else -- the SDK validates the roots/list result against ListRootsResultSchema, which requires roots, so the implicit else cannot run */
        if (response && "roots" in response) {
          await updateAllowedDirectoriesFromRoots(response.roots, generation);
        }
      } catch (error) {
        console.error(
          "Failed to request roots from client:",
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        settle();
      }
    },
  );

  // Handles post-initialization setup, specifically checking for and fetching
  // MCP roots. Only a 2025-era connection initializes, so this never runs on
  // 2026-07-28, where Roots is unavailable (and deprecated). The initial load
  // claims its generation and installs its barrier here, synchronously, before
  // any roots/list_changed handled afterwards can claim a newer one.
  server.server.oninitialized = () => {
    const generation = ++rootsGeneration;
    const settle = installBarrier();
    // Not awaited: oninitialized is synchronous. Tool calls wait on the
    // barrier, which settles when initialize() finishes; it never rejects.
    void initialize(generation).finally(settle);
  };

  async function initialize(generation: number): Promise<void> {
    const clientCapabilities = server.server.getClientCapabilities();

    if (clientCapabilities?.roots) {
      try {
        const response = await server.server.listRoots();
        /* v8 ignore else -- the SDK validates the roots/list result against ListRootsResultSchema, which requires roots, so the else cannot run */
        if (response && "roots" in response) {
          await updateAllowedDirectoriesFromRoots(response.roots, generation);
        } else {
          console.error(
            "Client returned no roots set, keeping current settings",
          );
        }
      } catch (error) {
        console.error(
          "Failed to request initial roots from client:",
          error instanceof Error ? error.message : String(error),
        );
        logAllowedDirectories();
      }
    } else {
      if (allowedDirectories.length > 0) {
        console.error(
          "Client does not support MCP Roots, using allowed directories set from server args:",
          allowedDirectories,
        );
        logAllowedDirectories();
      } else {
        // Nothing could ever be allowed in this session, so fail visibly
        // rather than serve every call with "Access denied" (#4992): log the
        // reason and close the connection. Throwing here would only reach the
        // SDK's onerror, which the client never sees.
        const error = new Error(NO_ALLOWED_DIRECTORIES_ERROR);
        console.error(`Error: ${error.message}`);
        await server.close();
        options.onCannotOperate?.(error);
      }
    }
  }

  return server;
}
