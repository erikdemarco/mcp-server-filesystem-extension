// Server paths the protocol tests above do not reach: the modern-era
// no-directories guard, closing a roots-less session with no directories,
// failed initial and runtime roots/list calls, roots replacement/revocation,
// --confine-roots with a root inside the command-line directories, and the
// stale-answer generation check when two roots refreshes overlap.

import fs from "fs/promises";
import path from "path";
import { pathToFileURL } from "url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "@modelcontextprotocol/client";
import {
  NO_ALLOWED_DIRECTORIES_ERROR,
  NO_ALLOWED_DIRECTORIES_MODERN_ERROR,
} from "../server.js";
import {
  allowedDirectoriesOf,
  call,
  connect,
  makeTempDir,
  quietStderr,
  textOf,
  type Connected,
} from "./helpers.js";

const ROOTS = { roots: { listChanged: true } };

let cliDir: string;
let rootDir: string;
let otherDir: string;
let stderr: ReturnType<typeof quietStderr>;
let closers: Array<() => Promise<void>>;

function rootOf(dir: string): Root {
  return { uri: pathToFileURL(dir).href };
}

async function connectTracked(
  ...args: Parameters<typeof connect>
): Promise<Connected> {
  const conn = await connect(...args);
  closers.push(conn.close);
  return conn;
}

beforeEach(async () => {
  stderr = quietStderr();
  cliDir = await makeTempDir("mcp-fs-ext-roots-cli-");
  rootDir = await makeTempDir("mcp-fs-ext-roots-root-");
  otherDir = await makeTempDir("mcp-fs-ext-roots-other-");
  closers = [];
});

afterEach(async () => {
  for (const close of closers.reverse()) await close();
  vi.restoreAllMocks();
  for (const dir of [cliDir, rootDir, otherDir]) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("the modern-era no-directories guard", () => {
  it("returns the modern reason on every call", async () => {
    const { client } = await connectTracked([], {
      capabilities: ROOTS,
      listRoots: () => [],
      serverOptions: { era: "modern" },
    });

    const result = await call(client, "list_allowed_directories");

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(NO_ALLOWED_DIRECTORIES_MODERN_ERROR);
  });

  it("serves the directories when there are some", async () => {
    const { client } = await connectTracked([cliDir], {
      serverOptions: { era: "modern" },
    });

    expect(textOf(await call(client, "list_allowed_directories"))).toBe(
      `Allowed directories:\n${cliDir}`,
    );
  });
});

describe("a client without the roots capability", () => {
  it("closes the connection when no directories were given", async () => {
    let cannotOperate: Error | undefined;
    const { client } = await connectTracked([], {
      serverOptions: {
        onCannotOperate: (error) => (cannotOperate = error),
      },
    });

    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        `Error: ${NO_ALLOWED_DIRECTORIES_ERROR}`,
      ),
    );
    expect(cannotOperate?.message).toBe(NO_ALLOWED_DIRECTORIES_ERROR);
    await expect(call(client, "list_allowed_directories")).rejects.toThrow(
      /Connection closed|Not connected/,
    );
  });
});

describe("roots/list failures", () => {
  it("keep the command-line directories when the initial call fails", async () => {
    const { client } = await connectTracked([cliDir], {
      capabilities: ROOTS,
      listRoots: () => {
        throw new Error("client has no roots today");
      },
    });

    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        "Failed to request initial roots from client:",
        "client has no roots today",
      ),
    );
    expect(await allowedDirectoriesOf(client)).toEqual([cliDir]);
  });

  it("keep the in-force directories when a roots update fails", async () => {
    let calls = 0;
    const { client } = await connectTracked([], {
      capabilities: ROOTS,
      listRoots: () => {
        calls += 1;
        if (calls === 1) return [rootOf(rootDir)];
        throw new Error("roots broke");
      },
    });
    await vi.waitFor(async () =>
      expect(await allowedDirectoriesOf(client)).toEqual([rootDir]),
    );

    await client.sendRootsListChanged();

    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        "Failed to request roots from client:",
        "roots broke",
      ),
    );
    expect(await allowedDirectoriesOf(client)).toEqual([rootDir]);
  });
});

describe("roots updates", () => {
  it("replace the allowed directories on roots/list_changed", async () => {
    let current = [rootOf(rootDir)];
    const { client } = await connectTracked([cliDir], {
      capabilities: ROOTS,
      listRoots: () => current,
    });
    await vi.waitFor(async () =>
      expect(await allowedDirectoriesOf(client)).toEqual([rootDir]),
    );

    current = [rootOf(otherDir)];
    await client.sendRootsListChanged();

    await vi.waitFor(async () =>
      expect(await allowedDirectoriesOf(client)).toEqual([otherDir]),
    );
    expect(stderr).toHaveBeenCalledWith(
      "Updated allowed directories from MCP roots: 1 valid directories",
    );
  });

  it("revoke access when the client withdraws its last root", async () => {
    let current = [rootOf(rootDir)];
    const { client } = await connectTracked([], {
      capabilities: ROOTS,
      listRoots: () => current,
    });
    await vi.waitFor(async () =>
      expect(await allowedDirectoriesOf(client)).toEqual([rootDir]),
    );

    current = [];
    await client.sendRootsListChanged();

    await vi.waitFor(async () =>
      expect(await allowedDirectoriesOf(client)).toEqual([]),
    );
    expect(stderr).toHaveBeenCalledWith(
      "No valid root directories provided by client; access revoked until it exposes a root again",
    );
  });

  it("discards the answer of an older refresh when a newer one overtakes it", async () => {
    let calls = 0;
    let releaseStale!: () => void;
    const staleHeld = new Promise<void>((resolve) => (releaseStale = resolve));
    const { client } = await connectTracked([], {
      capabilities: ROOTS,
      listRoots: async () => {
        calls += 1;
        if (calls === 1) return [rootOf(rootDir)];
        if (calls === 2) {
          await staleHeld;
          return [rootOf(rootDir)];
        }
        return [];
      },
    });
    await vi.waitFor(async () =>
      expect(await allowedDirectoriesOf(client)).toEqual([rootDir]),
    );

    await client.sendRootsListChanged();
    await vi.waitFor(() => expect(calls).toBe(2));
    await client.sendRootsListChanged();
    await vi.waitFor(async () =>
      expect(await allowedDirectoriesOf(client)).toEqual([]),
    );

    releaseStale();
    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        "Discarded a stale roots/list answer: a newer roots update has started",
      ),
    );
    expect(await allowedDirectoriesOf(client)).toEqual([]);
  });

  it("keeps a root inside the command-line directories under confineRoots", async () => {
    const inner = path.join(cliDir, "inner");
    await fs.mkdir(inner);

    const { client } = await connectTracked([cliDir], {
      capabilities: ROOTS,
      listRoots: () => [rootOf(inner)],
      serverOptions: { confineRoots: true },
    });

    await vi.waitFor(async () =>
      expect(await allowedDirectoriesOf(client)).toEqual([inner]),
    );
    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining("Ignored client roots"),
    );
  });
});
