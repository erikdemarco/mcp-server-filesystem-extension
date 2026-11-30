// Error paths of the deletion core that the protocol tests do not reach:
// relative-path escape, Windows-style paths on POSIX, missing or unreadable
// parents, symlinked parents and loops, lstat failures, and the rmdir races
// that can follow the emptiness check. The filesystem is spied on only to
// reproduce races and unusual errors; the safety decisions stay in delete.ts.

import fs from "fs/promises";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteDirectory, deleteFile } from "../delete.js";
import { makeTempDir, quietStderr } from "./helpers.js";

let dir: string;
let outside: string;

beforeEach(async () => {
  quietStderr();
  dir = await makeTempDir("mcp-fs-ext-delete-edge-");
  outside = await makeTempDir("mcp-fs-ext-delete-edge-outside-");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

describe("deleteFile error paths", () => {
  it.skipIf(process.platform === "win32")(
    "rejects a Windows-style path on a POSIX host",
    async () => {
      await expect(deleteFile("C:\\temp\\file.txt", [dir])).rejects.toThrow(
        /Windows-style path received on a POSIX host/,
      );
    },
  );

  it("refuses when there are no allowed directories", async () => {
    await expect(deleteFile(path.join(dir, "file.txt"), [])).rejects.toThrow(
      /no allowed directories/,
    );
  });

  it("refuses a relative path that resolves outside the allowed directories", async () => {
    const secret = path.join(outside, "secret.txt");
    await fs.writeFile(secret, "outside");
    const relative = path.relative(dir, secret);

    await expect(deleteFile(relative, [dir])).rejects.toThrow(/^Access denied/);
    expect(await fs.readFile(secret, "utf8")).toBe("outside");
  });

  it("reports a missing parent directory", async () => {
    const parent = path.join(dir, "missing");

    await expect(
      deleteFile(path.join(parent, "file.txt"), [dir]),
    ).rejects.toThrow(`Parent directory does not exist: ${parent}`);
  });

  it("rethrows a parent realpath error that is not ENOENT", async () => {
    const failure = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
    });
    vi.spyOn(fs, "realpath").mockRejectedValue(failure);

    await expect(
      deleteFile(path.join(dir, "file.txt"), [dir]),
    ).rejects.toThrow(/EACCES/);
  });

  it("refuses a symlinked parent that points outside the allowed directories", async () => {
    const link = path.join(dir, "escape");
    await fs.symlink(outside, link);

    await expect(
      deleteFile(path.join(link, "secret.txt"), [dir]),
    ).rejects.toThrow(/symlink target outside allowed directories/);
  });

  it("rethrows a non-object lstat failure", async () => {
    vi.spyOn(fs, "lstat").mockRejectedValueOnce("lstat broke");

    await expect(
      deleteFile(path.join(dir, "file.txt"), [dir]),
    ).rejects.toBe("lstat broke");
  });

  it("rethrows a lstat failure that is not ENOENT", async () => {
    const failure = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
    });
    vi.spyOn(fs, "lstat").mockRejectedValueOnce(failure);

    await expect(
      deleteFile(path.join(dir, "file.txt"), [dir]),
    ).rejects.toBe(failure);
  });

  it("refuses a symlink loop rather than guessing its target", async () => {
    const first = path.join(dir, "first");
    const second = path.join(dir, "second");
    await fs.symlink(second, first);
    await fs.symlink(first, second);

    await expect(deleteFile(first, [dir])).rejects.toThrow(/ELOOP/);
    expect((await fs.lstat(first)).isSymbolicLink()).toBe(true);
  });
});

describe("deleteDirectory rmdir races", () => {
  async function target(name: string): Promise<string> {
    const directory = path.join(dir, name);
    await fs.mkdir(directory);
    return directory;
  }

  it.each(["ENOTEMPTY", "EEXIST"])(
    "reports %s as a directory that became non-empty",
    async (code) => {
      const directory = await target(`race-${code}`);
      vi.spyOn(fs, "readdir").mockResolvedValueOnce([] as never);
      vi.spyOn(fs, "rmdir").mockRejectedValueOnce(
        Object.assign(new Error(code), { code }),
      );

      await expect(deleteDirectory(directory, [dir], false)).rejects.toThrow(
        `Directory is not empty: ${directory}. Pass recursive: true to delete it and its contents.`,
      );
    },
  );

  it("reports ENOTDIR as no longer a directory", async () => {
    const directory = await target("race-notdir");
    vi.spyOn(fs, "readdir").mockResolvedValueOnce([] as never);
    vi.spyOn(fs, "rmdir").mockRejectedValueOnce(
      Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" }),
    );

    await expect(deleteDirectory(directory, [dir], false)).rejects.toThrow(
      `Not a directory: ${directory}. Use delete_file to remove a symbolic link.`,
    );
  });

  it("reports ENOENT as a missing directory", async () => {
    const directory = await target("race-enoent");
    vi.spyOn(fs, "readdir").mockResolvedValueOnce([] as never);
    vi.spyOn(fs, "rmdir").mockRejectedValueOnce(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    );

    await expect(deleteDirectory(directory, [dir], false)).rejects.toThrow(
      `No such file or directory: ${directory}`,
    );
  });

  it("rethrows any other rmdir failure", async () => {
    const directory = await target("race-eacces");
    const failure = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
    });
    vi.spyOn(fs, "readdir").mockResolvedValueOnce([] as never);
    vi.spyOn(fs, "rmdir").mockRejectedValueOnce(failure);

    await expect(deleteDirectory(directory, [dir], false)).rejects.toBe(
      failure,
    );
  });
});
