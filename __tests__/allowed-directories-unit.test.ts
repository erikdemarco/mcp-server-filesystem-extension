// Unit coverage for the two pure allow-list helpers: the operator-facing
// summary (every source/empty combination) and the --confine-roots overlap
// rule (inside, containing, outside and duplicate roots).

import { describe, expect, it } from "vitest";
import {
  confineRootsToDirectories,
  describeAllowedDirectories,
} from "../allowed-directories.js";

describe("describeAllowedDirectories", () => {
  it("lists command-line directories one per line", () => {
    expect(describeAllowedDirectories(["/a", "/b,c"], { from: "command-line" }))
      .toBe(
        "Effective allowed directories (from the command line):\n  /a\n  /b,c",
      );
  });

  it("says no command-line directories and no Roots mean no access", () => {
    expect(describeAllowedDirectories([], { from: "command-line" })).toBe(
      "Effective allowed directories: none. No command-line directories and no valid client Roots, so every path is refused",
    );
  });

  it("says Roots with no valid directory mean no access until one appears", () => {
    expect(
      describeAllowedDirectories([], {
        from: "roots",
        replacedCommandLine: true,
      }),
    ).toBe(
      "Effective allowed directories: none. The client's Roots name no valid directory, so every path is refused until it exposes one again",
    );
    expect(
      describeAllowedDirectories([], {
        from: "roots",
        replacedCommandLine: false,
      }),
    ).toBe(
      "Effective allowed directories: none. The client's Roots name no valid directory, so every path is refused until it exposes one again",
    );
  });

  it("says whether Roots replaced the command-line directories", () => {
    expect(
      describeAllowedDirectories(["/r"], {
        from: "roots",
        replacedCommandLine: true,
      }),
    ).toBe(
      "Effective allowed directories (from the client's Roots, which replaced the command-line directories):\n  /r",
    );
    expect(
      describeAllowedDirectories(["/r"], {
        from: "roots",
        replacedCommandLine: false,
      }),
    ).toBe("Effective allowed directories (from the client's Roots):\n  /r");
  });

  it("says when Roots were confined to the command-line directories", () => {
    expect(
      describeAllowedDirectories(["/r"], {
        from: "roots",
        replacedCommandLine: true,
        confined: true,
      }),
    ).toBe(
      "Effective allowed directories (from the client's Roots, confined to the command-line directories):\n  /r",
    );
  });
});

describe("confineRootsToDirectories", () => {
  it("keeps a root inside a command-line directory", () => {
    expect(confineRootsToDirectories(["/b/x"], ["/b"])).toEqual({
      confined: ["/b/x"],
      ignored: [],
    });
  });

  it("narrows a root that contains command-line directories to them", () => {
    expect(confineRootsToDirectories(["/"], ["/b", "/c/d"])).toEqual({
      confined: ["/b", "/c/d"],
      ignored: [],
    });
  });

  it("ignores a root that overlaps no command-line directory", () => {
    expect(confineRootsToDirectories(["/elsewhere", "/b"], ["/b"])).toEqual({
      confined: ["/b"],
      ignored: ["/elsewhere"],
    });
  });

  it("does not treat a sibling with a common prefix as inside", () => {
    expect(confineRootsToDirectories(["/base-other"], ["/base"])).toEqual({
      confined: [],
      ignored: ["/base-other"],
    });
  });

  it("lists each directory once", () => {
    expect(confineRootsToDirectories(["/b", "/", "/b"], ["/b"])).toEqual({
      confined: ["/b"],
      ignored: [],
    });
  });
});
