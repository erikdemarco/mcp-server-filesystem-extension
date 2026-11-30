// delete_file over the protocol (#4854): the tool's advertised contract, the
// exact confirmation text and structuredContent, and the refusal rules a
// extension server must never relax: path containment, allowed roots,
// symlinks (followed only to refuse an escape, never to delete their target),
// and relative-path resolution.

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

const READ_ONLY = {
  readOnlyHint: true,
  idempotentHint: true,
  destructiveHint: false,
  openWorldHint: false,
};

let dir: string;
let outside: string;
let conn: Connected;

beforeEach(async () => {
  quietStderr();
  dir = await makeTempDir("mcp-fs-ext-delete-file-");
  outside = await makeTempDir("mcp-fs-ext-delete-file-outside-");
  conn = await connect([dir]);
});

afterEach(async () => {
  await conn.close();
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

describe("delete_file", () => {
  it("lists exactly the three extension tools in registration order", async () => {
    const { tools } = await conn.client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "delete_file",
      "delete_directory",
      "list_allowed_directories",
    ]);
  });

  it("pins each tool's title and annotations", async () => {
    const { tools } = await conn.client.listTools();
    const table = Object.fromEntries(
      tools.map((tool) => [
        tool.name,
        { title: tool.title, ...tool.annotations },
      ]),
    );
    const destructive = {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      openWorldHint: false,
    };
    expect(table).toEqual({
      delete_file: { title: "Delete File", ...destructive },
      delete_directory: { title: "Delete Directory", ...destructive },
      list_allowed_directories: {
        title: "List Allowed Directories",
        ...READ_ONLY,
      },
    });
  });

  it("deletes a file and reports the resolved path", async () => {
    const file = path.join(dir, "note.txt");
    await fs.writeFile(file, "delete me");

    const result = await call(conn.client, "delete_file", { path: file });
    const text = `Successfully deleted file: ${file}`;

    expect(textOf(result)).toBe(text);
    expect(result.structuredContent).toEqual({ content: text });
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports a missing target", async () => {
    const missing = path.join(dir, "missing.txt");

    const result = await call(conn.client, "delete_file", { path: missing });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`No such file or directory: ${missing}`);
  });

  it("refuses a directory and points at delete_directory", async () => {
    const subdir = path.join(dir, "subdir");
    await fs.mkdir(subdir);

    const result = await call(conn.client, "delete_file", { path: subdir });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `Is a directory: ${subdir}. Use delete_directory instead.`,
    );
  });

  it("refuses a path outside the allowed directories and leaves it untouched", async () => {
    const file = path.join(outside, "secret.txt");
    await fs.writeFile(file, "outside");

    const result = await call(conn.client, "delete_file", { path: file });

    expect(textOf(result)).toMatch(/^Access denied/);
    expect(await fs.readFile(file, "utf8")).toBe("outside");
  });

  it("refuses to delete an allowed root itself", async () => {
    const result = await call(conn.client, "delete_file", { path: dir });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`Refusing to delete an allowed directory: ${dir}`);
    await expect(fs.stat(dir)).resolves.toBeDefined();
  });

  it("deletes a symlink itself and leaves its target", async () => {
    const target = path.join(dir, "target.txt");
    const link = path.join(dir, "link.txt");
    await fs.writeFile(target, "keep me");
    await fs.symlink(target, link);

    const result = await call(conn.client, "delete_file", { path: link });

    expect(textOf(result)).toBe(`Successfully deleted file: ${link}`);
    await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(target, "utf8")).toBe("keep me");
  });

  it("refuses a symlink pointing outside the allowed directories", async () => {
    const target = path.join(outside, "secret.txt");
    const link = path.join(dir, "escape.txt");
    await fs.writeFile(target, "outside");
    await fs.symlink(target, link);

    const result = await call(conn.client, "delete_file", { path: link });

    expect(textOf(result)).toMatch(/^Access denied/);
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, "utf8")).toBe("outside");
  });

  it("can delete a broken symlink inside the allowed directories", async () => {
    const link = path.join(dir, "broken.txt");
    await fs.symlink(path.join(dir, "gone.txt"), link);

    const result = await call(conn.client, "delete_file", { path: link });

    expect(textOf(result)).toBe(`Successfully deleted file: ${link}`);
    await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resolves a relative path against the allowed directories", async () => {
    const file = path.join(dir, "relative.txt");
    await fs.writeFile(file, "relative");

    const result = await call(conn.client, "delete_file", {
      path: "relative.txt",
    });

    expect(textOf(result)).toBe(`Successfully deleted file: ${file}`);
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
