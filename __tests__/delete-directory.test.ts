// delete_directory over the protocol: the empty-only default, recursive
// removal of a tree, and the invariants that make a recursive delete safe:
// an allowed root is never removed, an allowed root nested below the target
// blocks the whole operation, symlinks are unlinked rather than followed, and
// paths outside the allow-list are refused before anything changes.

import fs from "fs/promises";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  call,
  connect,
  makeTempDir,
  quietStderr,
  textOf,
  type Connected,
} from "./helpers.js";

let base: string;
let outside: string;
let conn: Connected;

beforeEach(async () => {
  quietStderr();
  base = await makeTempDir("mcp-fs-ext-delete-dir-");
  outside = await makeTempDir("mcp-fs-ext-delete-dir-outside-");
  conn = await connect([base]);
});

afterEach(async () => {
  await conn.close();
  vi.restoreAllMocks();
  await fs.rm(base, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

describe("delete_directory", () => {
  it("deletes an empty directory without recursive", async () => {
    const empty = path.join(base, "empty");
    await fs.mkdir(empty);

    const result = await call(conn.client, "delete_directory", {
      path: empty,
    });

    expect(textOf(result)).toBe(`Successfully deleted directory: ${empty}`);
    expect(result.structuredContent).toEqual({
      content: `Successfully deleted directory: ${empty}`,
    });
    await expect(fs.lstat(empty)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a non-empty directory without recursive and leaves it untouched", async () => {
    const full = path.join(base, "full");
    const file = path.join(full, "keep.txt");
    await fs.mkdir(full);
    await fs.writeFile(file, "keep");

    const result = await call(conn.client, "delete_directory", { path: full });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `Directory is not empty: ${full}. Pass recursive: true to delete it and its contents.`,
    );
    expect(await fs.readFile(file, "utf8")).toBe("keep");
  });

  it("recursively deletes a nested tree", async () => {
    const tree = path.join(base, "tree");
    await fs.mkdir(path.join(tree, "a", "b"), { recursive: true });
    await fs.writeFile(path.join(tree, "top.txt"), "top");
    await fs.writeFile(path.join(tree, "a", "one.txt"), "one");
    await fs.writeFile(path.join(tree, "a", "b", "two.txt"), "two");

    const result = await call(conn.client, "delete_directory", {
      path: tree,
      recursive: true,
    });

    expect(textOf(result)).toBe(`Successfully deleted directory: ${tree}`);
    await expect(fs.lstat(tree)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to delete an allowed root and keeps it intact", async () => {
    const file = path.join(base, "keep.txt");
    await fs.writeFile(file, "keep");

    const result = await call(conn.client, "delete_directory", {
      path: base,
      recursive: true,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`Refusing to delete an allowed directory: ${base}`);
    expect((await fs.stat(base)).isDirectory()).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe("keep");
  });

  it("refuses a recursive delete that contains a nested allowed root", async () => {
    const keep = path.join(base, "keep");
    const deep = path.join(keep, "deep");
    await fs.mkdir(deep, { recursive: true });
    await fs.writeFile(path.join(keep, "file.txt"), "keep");
    await fs.writeFile(path.join(deep, "inside.txt"), "deep");

    const nested = await connect([base, deep]);
    try {
      const result = await call(nested.client, "delete_directory", {
        path: keep,
        recursive: true,
      });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/it contains the allowed directory/);
    } finally {
      await nested.close();
    }

    expect(await fs.readFile(path.join(keep, "file.txt"), "utf8")).toBe("keep");
    expect(await fs.readFile(path.join(deep, "inside.txt"), "utf8")).toBe(
      "deep",
    );
  });

  it("refuses a symlink to a directory and points at delete_file", async () => {
    const real = path.join(base, "real-dir");
    const link = path.join(base, "link-dir");
    await fs.mkdir(real);
    await fs.symlink(real, link);

    const result = await call(conn.client, "delete_directory", { path: link });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `Not a directory: ${link}. Use delete_file to remove a symbolic link.`,
    );
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect((await fs.stat(real)).isDirectory()).toBe(true);
  });

  it("reports a missing directory", async () => {
    const missing = path.join(base, "missing");

    const result = await call(conn.client, "delete_directory", {
      path: missing,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`No such file or directory: ${missing}`);
  });

  it("refuses a directory outside the allowed directories", async () => {
    const file = path.join(outside, "secret.txt");
    await fs.writeFile(file, "outside");

    const result = await call(conn.client, "delete_directory", {
      path: outside,
      recursive: true,
    });

    expect(textOf(result)).toMatch(/^Access denied/);
    expect((await fs.stat(outside)).isDirectory()).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe("outside");
  });

  it("does not follow a symlink inside a recursively deleted tree", async () => {
    const target = path.join(outside, "secret.txt");
    const tree = path.join(base, "tree");
    const link = path.join(tree, "secret-link.txt");
    await fs.writeFile(target, "do not delete");
    await fs.mkdir(tree);
    await fs.writeFile(path.join(tree, "own.txt"), "own");
    await fs.symlink(target, link);

    const result = await call(conn.client, "delete_directory", {
      path: tree,
      recursive: true,
    });

    expect(textOf(result)).toBe(`Successfully deleted directory: ${tree}`);
    await expect(fs.lstat(tree)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(target, "utf8")).toBe("do not delete");
  });
});
