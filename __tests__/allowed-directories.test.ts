// The effective allow-list as a client sees it: list_allowed_directories and
// its annotations, Roots replacing the command-line directories after
// initialize, and --confine-roots keeping a root outside them from widening
// access. Every client is the real SDK Client over an in-memory transport.

import fs from "fs/promises";
import path from "path";
import { pathToFileURL } from "url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

let tempDirs: string[];
let closers: Array<() => Promise<void>>;
let stderr: ReturnType<typeof quietStderr>;

async function temp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

async function connectTracked(
  ...args: Parameters<typeof connect>
): Promise<Connected> {
  const conn = await connect(...args);
  closers.push(conn.close);
  return conn;
}

function rootOf(dir: string) {
  return { uri: pathToFileURL(dir).href };
}

beforeEach(() => {
  stderr = quietStderr();
  tempDirs = [];
  closers = [];
});

afterEach(async () => {
  for (const close of closers.reverse()) await close();
  vi.restoreAllMocks();
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("list_allowed_directories", () => {
  it("lists the allowed directories after the header, with read-only annotations", async () => {
    const first = await temp("mcp-fs-ext-allowed-first-");
    const second = await temp("mcp-fs-ext-allowed-second-");
    const { client } = await connectTracked([first, second]);

    const result = await call(client, "list_allowed_directories");
    const text = textOf(result);

    expect(text.startsWith("Allowed directories:\n")).toBe(true);
    expect(text).toBe(`Allowed directories:\n${first}\n${second}`);
    expect(result.structuredContent).toEqual({ content: text });

    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "list_allowed_directories");
    expect(tool?.title).toBe("List Allowed Directories");
    expect(tool?.annotations).toEqual({
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
  });
});

describe("client Roots", () => {
  it("replace the command-line directories after initialize", async () => {
    const cliDir = await temp("mcp-fs-ext-allowed-cli-");
    const rootDir = await temp("mcp-fs-ext-allowed-root-");
    const cliFile = path.join(cliDir, "cli.txt");
    const rootFile = path.join(rootDir, "root.txt");
    await fs.writeFile(cliFile, "cli");
    await fs.writeFile(rootFile, "root");

    const { client } = await connectTracked([cliDir], {
      capabilities: ROOTS,
      listRoots: () => [rootOf(rootDir)],
    });

    await vi.waitFor(async () =>
      expect(await allowedDirectoriesOf(client)).toEqual([rootDir]),
    );

    const inside = await call(client, "delete_file", { path: rootFile });
    expect(textOf(inside)).toBe(`Successfully deleted file: ${rootFile}`);
    await expect(fs.lstat(rootFile)).rejects.toMatchObject({ code: "ENOENT" });

    const old = await call(client, "delete_file", { path: cliFile });
    expect(textOf(old)).toMatch(/^Access denied/);
    expect(await fs.readFile(cliFile, "utf8")).toBe("cli");
  });

  it("with confineRoots ignores a root outside the command-line directories", async () => {
    const cliDir = await temp("mcp-fs-ext-allowed-confine-cli-");
    const outsideDir = await temp("mcp-fs-ext-allowed-confine-outside-");
    const cliFile = path.join(cliDir, "cli.txt");
    const outsideFile = path.join(outsideDir, "outside.txt");
    await fs.writeFile(cliFile, "cli");
    await fs.writeFile(outsideFile, "outside");

    const { client } = await connectTracked([cliDir], {
      capabilities: ROOTS,
      listRoots: () => [rootOf(outsideDir)],
      serverOptions: { confineRoots: true },
    });

    await vi.waitFor(() =>
      expect(stderr).toHaveBeenCalledWith(
        `Ignored client roots outside the command-line directories (--confine-roots): ${outsideDir}`,
      ),
    );
    expect(await allowedDirectoriesOf(client)).toEqual([cliDir]);

    const out = await call(client, "delete_file", { path: outsideFile });
    expect(textOf(out)).toMatch(/^Access denied/);
    expect(await fs.readFile(outsideFile, "utf8")).toBe("outside");

    const inside = await call(client, "delete_file", { path: cliFile });
    expect(textOf(inside)).toBe(`Successfully deleted file: ${cliFile}`);
    await expect(fs.lstat(cliFile)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
