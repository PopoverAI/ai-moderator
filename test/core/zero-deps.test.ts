import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("zero runtime dependencies invariant", () => {
  it("package.json declares zero dependencies and zero peerDependencies", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
    expect(Object.keys(pkg.peerDependencies ?? {})).toEqual([]);
  });

  it("src/ contains zero non-relative external package imports", () => {
    const files = listTsFiles(path.join(ROOT, "src"));
    expect(files.length).toBeGreaterThan(0);

    const importRe = /(?:from|import)\s+["']([^"']+)["']/g;
    const violations: string[] = [];

    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const match of text.matchAll(importRe)) {
        const spec = match[1]!;
        if (!spec.startsWith(".")) {
          violations.push(`${path.relative(ROOT, file)} imports "${spec}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
