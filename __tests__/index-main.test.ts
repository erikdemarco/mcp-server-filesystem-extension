// The rest of the stdio entry point: directory-resolution edge cases, the
// isEntryPoint check, main()'s usage/warning text when started without
// directories, a real stdio tools/call through the serveStdio factory, and the
// transport's onerror callback.

import fs from "fs/promises";
import path from "path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isEntryPoint, main, resolveAllowedDirectories } from "../index.js";
import { makeTempDir, quietStderr } from "./helpers.js";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
}

/** main() over in-memory stdio and a line-level JSON-RPC client. */
class StdioSession {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  private buffered = "";
  private readonly responses = new Map<number, JsonRpcResponse>();
  server?: { close: () => Promise<void> };

  constructor() {
    this.stdout.setEncoding("utf8");
    this.stdout.on("data", (chunk: string) => {
      this.buffered += chunk;
      let newline: number;
      while ((newline = this.buffered.indexOf("\n")) !== -1) {
        const line = this.buffered.slice(0, newline);
        this.buffered = this.buffered.slice(newline + 1);
        const message = JSON.parse(line) as JsonRpcResponse;
        this.responses.set(message.id, message);
      }
    });
  }

  async start(args: string[]): Promise<void> {
    this.server = await main(args, this.stdin, this.stdout);
  }

  send(id: number, method: string, params?: Record<string, unknown>): void {
    this.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
    );
  }

  async response(id: number): Promise<JsonRpcResponse> {
    return vi.waitFor(() => {
      const message = this.responses.get(id);
      if (!message) throw new Error(`no response to ${id} yet`);
      return message;
    });
  }

  async initialize(): Promise<JsonRpcResponse> {
    this.send(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "ext-stdio-test", version: "0.0.0" },
    });
    const response = await this.response(1);
    this.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    return response;
  }
}

let dir: string;
let stderr: ReturnType<typeof quietStderr>;
let session: StdioSession;

beforeEach(async () => {
  stderr = quietStderr();
  dir = await makeTempDir("mcp-fs-ext-index-main-");
  session = new StdioSession();
});

afterEach(async () => {
  await session.server?.close();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await fs.rm(dir, { recursive: true, force: true });
});

describe("resolveAllowedDirectories edge cases", () => {
  it("skips a file with a warning", async () => {
    const file = path.join(dir, "file.txt");
    await fs.writeFile(file, "");

    expect(await resolveAllowedDirectories([file, dir])).toEqual([dir]);
    expect(stderr).toHaveBeenCalledWith(
      `Warning: ${file} is not a directory, skipping`,
    );
  });

  it("keeps both spellings of a symlinked directory", async () => {
    const target = path.join(dir, "target");
    const link = path.join(dir, "link");
    await fs.mkdir(target);
    await fs.symlink(target, link);

    expect(await resolveAllowedDirectories([link])).toEqual([link, target]);
  });

  it("exits when every directory is inaccessible", async () => {
    const missing = path.join(dir, "missing");
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);

    expect(await resolveAllowedDirectories([missing])).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
    expect(stderr).toHaveBeenCalledWith(
      "Error: None of the specified directories are accessible",
    );
  });
});

describe("isEntryPoint", () => {
  it("is false without an entry path", () => {
    expect(isEntryPoint(undefined, "file:///nowhere")).toBe(false);
  });

  it("is true when both paths name this module", () => {
    const moduleUrl = new URL("../index.ts", import.meta.url).href;
    expect(isEntryPoint(fileURLToPath(moduleUrl), moduleUrl)).toBe(true);
  });

  it("is false when the entry path cannot be resolved", () => {
    const moduleUrl = new URL("../index.ts", import.meta.url).href;
    expect(isEntryPoint(path.join(dir, "missing-entry"), moduleUrl)).toBe(
      false,
    );
  });
});

describe("main() over stdio", () => {
  it("prints usage and warnings when started without directories", async () => {
    await session.start(["--confine-roots"]);

    expect(stderr).toHaveBeenCalledWith(
      "Usage: mcp-server-filesystem-extension [--transport stdio|streamable-http] [--confine-roots] [allowed-directory] [additional-directories...]",
    );
    expect(stderr).toHaveBeenCalledWith(
      "Warning: --confine-roots has no effect without command-line directories; a client's Roots will set the allowed directories",
    );
    expect(stderr).toHaveBeenCalledWith(
      "Started without allowed directories - waiting for a 2025-era client to provide roots via MCP protocol",
    );
  });

  it("serves list_allowed_directories through the stdio factory", async () => {
    await session.start([dir]);

    expect(stderr).toHaveBeenCalledWith(
      "Filesystem MCP Server (extension) running on stdio",
    );
    const init = await session.initialize();
    expect(init.result?.serverInfo).toMatchObject({
      name: "filesystem-mcp-server-extension",
    });

    session.send(2, "tools/call", {
      name: "list_allowed_directories",
      arguments: {},
    });
    const response = await session.response(2);
    expect(response.result?.content).toEqual([
      { type: "text", text: `Allowed directories:\n${dir}` },
    ]);
    expect(stderr).toHaveBeenCalledWith(
      `Effective allowed directories (from the command line):\n  ${dir}`,
    );
  });

  it("reports a transport error on stderr and in the exit status", async () => {
    await session.start([dir]);
    const failure = new Error("stdin broke");

    session.stdin.emit("error", failure);

    expect(stderr).toHaveBeenCalledWith("Transport error:", failure);
    expect(process.exitCode).toBe(1);
  });
});
