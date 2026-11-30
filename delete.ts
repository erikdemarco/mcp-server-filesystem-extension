// Deletion is special enough to resolve paths on its own rather than through
// validatePath: the leaf is about to disappear, so it cannot be realpath'd
// first, and the parent directory must be anchored instead. Anchoring the real
// parent catches a symlinked directory that points outside the allowed
// directories, while the leaf itself is deleted by its link path so a symlink
// is never followed.
//
// The allowed directories can never be removed, directly or as a nested
// directory of a recursive delete, since that would revoke the operator's
// access and let a single call escape the sandbox's boundary.

import fs from "fs/promises";
import type { Stats } from "fs";
import path from "path";
import {
  expandHome,
  normalizePathFormat,
  realpathWithRetry,
} from "./path-utils.js";
import { isPathWithinAllowedDirectories } from "./path-validation.js";

// Same resolution rule as the parent server's validatePath: a relative path is
// tried against each allowed directory in turn, and the first rendering that
// lands inside one wins.
function resolveRelativePathAgainstAllowedDirectories(
  relativePath: string,
  allowedDirectories: readonly string[],
): string {
  if (allowedDirectories.length === 0) {
    return path.resolve(process.cwd(), relativePath);
  }

  for (const allowedDir of allowedDirectories) {
    const candidate = path.resolve(allowedDir, relativePath);
    if (
      isPathWithinAllowedDirectories(
        normalizePathFormat(candidate),
        allowedDirectories,
      )
    ) {
      return candidate;
    }
  }

  // No resolution is inside the allow-list; return the first one anyway so the
  // caller's containment check refuses it with the outside-directories error.
  return path.resolve(allowedDirectories[0], relativePath);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

// The allow-list may hold the original and the realpath spelling of the same
// directory; both count as the root itself.
function isAllowedDirectory(
  target: string,
  allowedDirectories: readonly string[],
): boolean {
  const resolvedTarget = path.resolve(normalizePathFormat(target));
  return allowedDirectories.some(
    (directory) =>
      path.resolve(normalizePathFormat(directory)) === resolvedTarget,
  );
}

function assertNotAllowedDirectory(
  target: string,
  allowedDirectories: readonly string[],
): void {
  if (isAllowedDirectory(target, allowedDirectories)) {
    throw new Error(`Refusing to delete an allowed directory: ${target}`);
  }
}

function symlinkOutsideError(
  realTarget: string,
  allowedDirectories: readonly string[],
): Error {
  return new Error(
    `Access denied - symlink target outside allowed directories: ${realTarget} not in ${allowedDirectories.join(", ")}`,
  );
}

function outsideDirectoriesError(
  target: string,
  allowedDirectories: readonly string[],
): Error {
  return new Error(
    `Access denied - path outside allowed directories: ${target} not in ${allowedDirectories.join(", ")}`,
  );
}

/**
 * Resolve the path a delete will operate on, checking the allow-list twice: on
 * the lexical request and on the parent-anchored result. The returned path is
 * the real parent joined with the requested basename, so a symlinked parent
 * cannot carry the operation outside the allowed directories.
 */
async function resolveDeletablePath(
  requestedPath: string,
  allowedDirectories: readonly string[],
): Promise<string> {
  const expandedPath = expandHome(requestedPath);

  // Do not silently reinterpret a Windows drive path as a relative POSIX path:
  // it would name a literal file inside an allowed root instead of the
  // requested location.
  if (
    process.platform !== "win32" &&
    /^(?:[A-Za-z]:)(?:[\\/]|$)/.test(expandedPath)
  ) {
    throw new Error(
      `Access denied - Windows-style path received on a POSIX host: ${requestedPath}`,
    );
  }

  if (allowedDirectories.length === 0) {
    throw new Error(`Access denied - no allowed directories: ${requestedPath}`);
  }

  const absolute = path.isAbsolute(expandedPath)
    ? path.resolve(expandedPath)
    : resolveRelativePathAgainstAllowedDirectories(
        expandedPath,
        allowedDirectories,
      );

  if (
    !isPathWithinAllowedDirectories(
      normalizePathFormat(absolute),
      allowedDirectories,
    )
  ) {
    throw outsideDirectoriesError(absolute, allowedDirectories);
  }

  // Check the requested spelling before anchoring, so deleting an allowed root
  // is refused with the clear message even when the parent cannot be resolved.
  assertNotAllowedDirectory(absolute, allowedDirectories);

  const parent = path.dirname(absolute);
  const basename = path.basename(absolute);

  let realParent: string;
  try {
    realParent = await realpathWithRetry(parent);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new Error(`Parent directory does not exist: ${parent}`, {
        cause: error,
      });
    }
    throw error;
  }

  if (
    !isPathWithinAllowedDirectories(
      normalizePathFormat(realParent),
      allowedDirectories,
    )
  ) {
    throw symlinkOutsideError(realParent, allowedDirectories);
  }

  const target = path.join(realParent, basename);
  // Joining a real parent with a basename cannot escape it, but the recheck
  // keeps the guarantee local to this function if either part changes.
  if (
    !isPathWithinAllowedDirectories(
      normalizePathFormat(target),
      allowedDirectories,
    )
  ) {
    throw outsideDirectoriesError(target, allowedDirectories);
  }
  assertNotAllowedDirectory(target, allowedDirectories);

  return target;
}

async function lstatTarget(target: string): Promise<Stats> {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new Error(`No such file or directory: ${target}`, { cause: error });
    }
    throw error;
  }
}

// A recursive delete removes every entry under the target. If an allowed
// directory lives somewhere below it, the delete would remove that root too,
// so the whole operation is refused.
function assertDoesNotContainAllowedDirectory(
  target: string,
  allowedDirectories: readonly string[],
): void {
  for (const directory of allowedDirectories) {
    if (isPathWithinAllowedDirectories(directory, [target])) {
      throw new Error(
        `Refusing to delete ${target}: it contains the allowed directory ${directory}`,
      );
    }
  }
}

/**
 * Permanently delete one file inside the allowed directories. A symbolic link
 * is deleted by its link path; the link target is only inspected to refuse a
 * link that points outside the allowed directories. A broken link can still be
 * removed.
 *
 * @returns The resolved target path that was deleted
 */
export async function deleteFile(
  requestedPath: string,
  allowedDirectories: readonly string[],
): Promise<string> {
  const target = await resolveDeletablePath(
    requestedPath,
    allowedDirectories,
  );
  const stats = await lstatTarget(target);

  if (stats.isDirectory()) {
    throw new Error(
      `Is a directory: ${target}. Use delete_directory instead.`,
    );
  }

  if (stats.isSymbolicLink()) {
    let realTarget: string | undefined;
    try {
      realTarget = await fs.realpath(target);
    } catch (error) {
      // A broken link has nothing to follow and is still safe to unlink. Any
      // other failure (a loop, for instance) leaves the target unresolved, so
      // do not guess.
      if (errorCode(error) !== "ENOENT") {
        throw error;
      }
    }
    if (
      realTarget !== undefined &&
      !isPathWithinAllowedDirectories(
        normalizePathFormat(realTarget),
        allowedDirectories,
      )
    ) {
      throw symlinkOutsideError(realTarget, allowedDirectories);
    }
  }

  await fs.unlink(target);
  return target;
}

/**
 * Permanently delete one directory inside the allowed directories. Without
 * `recursive` the directory must already be empty. With it, every entry is
 * removed, and symlinks inside the tree are unlinked rather than followed.
 * Allowed directories may not be deleted, directly or by containing one.
 *
 * @returns The resolved target path that was deleted
 */
export async function deleteDirectory(
  requestedPath: string,
  allowedDirectories: readonly string[],
  recursive: boolean,
): Promise<string> {
  const target = await resolveDeletablePath(
    requestedPath,
    allowedDirectories,
  );

  if (recursive) {
    assertDoesNotContainAllowedDirectory(target, allowedDirectories);
  }

  const stats = await lstatTarget(target);
  if (!stats.isDirectory()) {
    throw new Error(
      `Not a directory: ${target}. Use delete_file to remove a symbolic link.`,
    );
  }

  if (recursive) {
    // force:false keeps a permission error visible instead of silently
    // pretending the tree is gone.
    await fs.rm(target, {
      recursive: true,
      force: false,
      maxRetries: 3,
      retryDelay: 100,
    });
    return target;
  }

  const entries = await fs.readdir(target);
  if (entries.length > 0) {
    throw new Error(
      `Directory is not empty: ${target}. Pass recursive: true to delete it and its contents.`,
    );
  }

  try {
    await fs.rmdir(target);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOTEMPTY" || code === "EEXIST") {
      throw new Error(
        `Directory is not empty: ${target}. Pass recursive: true to delete it and its contents.`,
        { cause: error },
      );
    }
    if (code === "ENOTDIR") {
      throw new Error(
        `Not a directory: ${target}. Use delete_file to remove a symbolic link.`,
        { cause: error },
      );
    }
    if (code === "ENOENT") {
      throw new Error(`No such file or directory: ${target}`, { cause: error });
    }
    throw error;
  }

  return target;
}
