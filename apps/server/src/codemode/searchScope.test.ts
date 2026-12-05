import { describe, expect, it } from "vite-plus/test";

import { globQueryFor, grepScopeFor } from "./searchScope.ts";

describe("grepScopeFor", () => {
  it("leaves the whole root unscoped", () => {
    expect(grepScopeFor({ directory: ".", isFile: false }, undefined)).toBeUndefined();
  });

  it("scopes a folder and passes its glob on", () => {
    expect(grepScopeFor({ directory: "src/my dir", isFile: false }, undefined)).toEqual({
      directory: "src/my dir",
    });
    expect(grepScopeFor({ directory: "src", isFile: false }, "**/*.ts")).toEqual({
      directory: "src",
      glob: "**/*.ts",
    });
    expect(grepScopeFor({ directory: ".", isFile: false }, "**/*.ts")).toEqual({
      glob: "**/*.ts",
    });
  });

  it("scopes a file to its folder and its name, ignoring the glob", () => {
    expect(grepScopeFor({ directory: "a/b/c.ts", isFile: true }, "**/*.md")).toEqual({
      directory: "a/b",
      glob: "**/c.ts",
    });
    expect(grepScopeFor({ directory: "c.ts", isFile: true }, undefined)).toEqual({
      glob: "**/c.ts",
    });
  });

  it("wildcards a file name that is not safe to put in a query, at the root too", () => {
    expect(grepScopeFor({ directory: "a/my file.ts", isFile: true }, undefined)).toEqual({
      directory: "a",
      glob: "**/my*file.ts",
    });
    expect(grepScopeFor({ directory: "README (copy).md", isFile: true }, undefined)).toEqual({
      glob: "**/README*copy*.md",
    });
  });
});

describe("globQueryFor", () => {
  it("keeps the pattern at the root as it is", () => {
    expect(globQueryFor(".", "src/*.ts")).toBe("src/*.ts");
    expect(globQueryFor(".", "**/*.{ts,tsx}")).toBe("**/*.{ts,tsx}");
  });

  it("prefixes a folder, wildcarding the characters the index would split on", () => {
    expect(globQueryFor("a/my dir", "**/*.ts")).toBe("a/my*dir/**/*.ts");
    expect(globQueryFor("uni é", "*.ts")).toBe("uni*/*.ts");
  });

  it("wildcards whitespace and non-ASCII inside the pattern but keeps glob syntax", () => {
    expect(globQueryFor(".", "c file.ts")).toBe("c*file.ts");
    expect(globQueryFor(".", "**/é*.ts")).toBe("**/**.ts");
    expect(globQueryFor("src", "[ab]?.ts")).toBe("src/[ab]?.ts");
  });
});
