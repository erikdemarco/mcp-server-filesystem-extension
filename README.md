# Filesystem MCP Server (extension)

> **Warning:** `delete_file` and `delete_directory` permanently delete data.
> Deletion is not reversible: there is no trash, backup, or undo. This is a
> separate companion server to the main filesystem MCP server, kept apart so
> that write access to deletion can be granted deliberately or not at all.

A small, standalone [Model Context Protocol](https://modelcontextprotocol.io)
server extension that exposes deletion and allow-list discovery. It is confined
to the directories the operator allows, which it never deletes.

## Features

- `delete_file` — delete one file, or a symbolic link itself.
- `delete_directory` — delete an empty directory, or a whole tree with
  `recursive: true`.
- `list_allowed_directories` — discover the effective allow-list.
- Allowed-directory confinement, checked lexically and through the real parent
  directory so a symlinked parent cannot escape.
- stdio and Streamable HTTP transports.
- MCP Roots support (2025-era clients) with `--confine-roots` parity with the
  main filesystem server.

## Install and build

Requires Node.js 24 or later.

```sh
npm install
npm run build
```

## Run

With a local build:

```sh
node dist/index.js /path/to/dir1
```

Or straight from the package:

```sh
npx -y github:erikdemarco/mcp-server-filesystem-extension /path/to/dir
```

Over Streamable HTTP (binds `127.0.0.1:3001/mcp` by default; set `HOST` and
`PORT` to change it):

```sh
node dist/index.js --transport streamable-http /path
```

Streamable HTTP requires at least one allowed directory on the command line,
because a stateless HTTP request cannot ask the client for its Roots.

## MCP client configuration

Claude Desktop style configuration:

```json
{
  "mcpServers": {
    "filesystem-extension": {
      "command": "npx",
      "args": [
        "-y",
        "github:erikdemarco/mcp-server-filesystem-extension",
        "/Users/you/Documents",
        "/Users/you/Downloads"
      ]
    }
  }
}
```

With a local build, use `"command": "node"` and
`"args": ["/absolute/path/to/dist/index.js", "/Users/you/Documents"]`.

## Tools

| Tool | Parameters | Returns |
| --- | --- | --- |
| `delete_file` | `path` (string, required): file or symbolic link to delete | Text confirmation with the resolved path that was deleted. |
| `delete_directory` | `path` (string, required): directory to delete; `recursive` (boolean, default `false`): delete the contents too | Text confirmation with the resolved path that was deleted. |
| `list_allowed_directories` | None | `Allowed directories:` followed by the effective directories, one per line. |

All tool results also include `structuredContent: { content }` with the same
text.

## Safety notes

- Every path must resolve inside an allowed directory. Relative paths are
  resolved against the allowed directories.
- An allowed root can never be deleted, directly or indirectly: a recursive
  delete is refused when the target contains any allowed directory.
- A symbolic link is deleted by its link path, not followed. Symlinks inside a
  recursive delete are unlinked, never followed.
- A non-empty directory requires `recursive: true`; otherwise the call fails
  without changing anything.
- Node has no `unlinkat`/`openat` for deletion, so removal is path-based. The
  parent and target are revalidated immediately before removal, but a local
  attacker who can race the filesystem could still swap a path between the
  check and the unlink (TOCTOU). Do not grant this server directories that are
  writable by untrusted local users.
- Deletion failures such as permission errors are reported rather than hidden.

## Self-contained package

This package has no imports from the parent filesystem server. It can be
extracted into its own repository as is.
