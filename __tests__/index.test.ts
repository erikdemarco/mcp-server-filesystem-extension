// The stdio entry point's pieces: parseArgs() for the transport and
// --confine-roots options (including `--` ending them), the command-line
// directory resolution that drops missing paths, and main()'s refusal to start
// Streamable HTTP with no directories (over HTTP a client's Roots cannot reach
// the server).

import fs from "fs/promises";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HTTP_NEEDS_DIRECTORIES_ERROR,
  main,
  parseArgs,
  resolveAllowedDirectories,
} from "../index.js";
import { makeTempDir, quietStderr } from "./helpers.js";

describe("parseArgs", () => {
  it("reads --transport with a separate value", () => {
    expect(parseArgs(["--transport", "streamable-http", "/a"])).toEqual({
      directories: ["/a"],
      confineRoots: false,
      transport: "streamable-http",
    });
  });

  it("reads --transport= with the value attached", () => {
    expect(parseArgs(["--transport=stdio", "/a"])).toEqual({
      directories: ["/a"],
      confineRoots: false,
      transport: "stdio",
    });
    expect(parseArgs(["--transport=streamable-http", "/a"]).transport).toBe(
      "streamable-http",
    );
  });

  it("reads --confine-roots anywhere before --", () => {
    expect(parseArgs(["/a", "--confine-roots"])).toEqual({
      directories: ["/a"],
      confineRoots: true,
      transport: "stdio",
    });
  });

  it("takes a directory literally named --confine-roots after --", () => {
    expect(parseArgs(["--", "--confine-roots"])).toEqual({
      directories: ["--confine-roots"],
      confineRoots: false,
      transport: "stdio",
    });
  });

  it("throws on an unknown transport", () => {
    expect(() => parseArgs(["--transport", "sse"])).toThrow(
      'Unknown transport "sse": expected stdio or streamable-http',
    );
  });

  it("throws when --transport has no value", () => {
    expect(() => parseArgs(["--transport"])).toThrow(
      "--transport needs a value: stdio or streamable-http",
    );
  });
});

describe("resolveAllowedDirectories", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDir("mcp-fs-ext-index-");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("keeps a real directory and skips a missing one with a warning", async () => {
    const stderr = quietStderr();
    const missing = path.join(dir, "missing");

    expect(await resolveAllowedDirectories([dir, missing])).toEqual([dir]);
    expect(stderr).toHaveBeenCalledWith(
      `Warning: Cannot access directory ${missing}, skipping`,
    );
  });

  it("returns no directories when given none", async () => {
    expect(await resolveAllowedDirectories([])).toEqual([]);
  });
});

describe("main", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects Streamable HTTP without command-line directories", async () => {
    quietStderr();

    await expect(
      main(["--transport", "streamable-http"]),
    ).rejects.toThrow(HTTP_NEEDS_DIRECTORIES_ERROR);
  });
});
