#!/usr/bin/env node
/**
 * ensure-use-client.cjs
 *
 * Deterministic backstop for the "use client" directive bug.
 * Run this as a terminal step AFTER the agent finishes writing files,
 * BEFORE it emits <task_summary>.
 *
 * What it does:
 *  1. Walks the project's source directories (default: "app", "components", "lib").
 *  2. For every .ts/.tsx file, checks whether it uses a React hook or a
 *     browser API.
 *  3. If it does and has no "use client" directive -> inserts one.
 *  4. If it has a malformed directive (e.g. bare `use client;` with no
 *     quotes, the earlier bug) -> rewrites it as `"use client";`.
 *  5. Never touches app/layout.tsx's client/server status automatically —
 *     if layout.tsx needs "use client", that's a real architecture problem,
 *     so it's reported as an ERROR, not silently patched.
 *  6. Files that look like Server Components with real server-only
 *     concerns (generateMetadata, generateStaticParams, or a top-level
 *     `await`) but ALSO use hooks are reported as CONFLICTS, not
 *     auto-patched, since blindly prepending "use client" there can break
 *     things in a different way.
 *
 * Exit code is non-zero if any CONFLICT or ERROR is found, so it can gate
 * a pipeline step. AUTO-FIXES do not fail the run.
 *
 * Usage:
 *   node ensure-use-client.cjs [rootDir]
 *
 * rootDir defaults to the current working directory.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(process.argv[2] || process.cwd());
const SCAN_DIRS = ["app", "components", "lib"].map((d) => path.join(ROOT, d));

const HOOK_RE =
  /\b(useState|useEffect|useLayoutEffect|useMemo|useCallback|useReducer|useRef|useContext|useTransition|useOptimistic|useActionState|useSyncExternalStore|useImperativeHandle|useDeferredValue|useId)\s*\(/;

const BROWSER_API_RE =
  /\b(window|document|localStorage|sessionStorage|navigator)\b|\.addEventListener\s*\(|\bResizeObserver\b|\bIntersectionObserver\b|\bMutationObserver\b/;

const SERVER_ONLY_SIGNAL_RE =
  /\bexport\s+(async\s+)?function\s+generateMetadata\b|\bexport\s+const\s+metadata\b|\bexport\s+(async\s+)?function\s+generateStaticParams\b|^\s*await\s+/m;

const QUOTED_DIRECTIVE_RE = /^\s*["']use client["'];?\s*$/;
const BARE_DIRECTIVE_RE = /^\s*use\s+client\s*;?\s*$/;

let fixedCount = 0;
let conflictCount = 0;
let errorCount = 0;
const report = [];

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function needsClientDirective(source) {
  return HOOK_RE.test(source) || BROWSER_API_RE.test(source);
}

function getFirstMeaningfulLineIndex(lines) {
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== "") return i;
  }
  return -1;
}

function processFile(filePath) {
  const relPath = path.relative(ROOT, filePath);
  const original = fs.readFileSync(filePath, "utf8");
  const lines = original.split("\n");
  const firstIdx = getFirstMeaningfulLineIndex(lines);
  const firstLine = firstIdx >= 0 ? lines[firstIdx] : "";

  const hasQuotedDirective = firstIdx >= 0 && QUOTED_DIRECTIVE_RE.test(firstLine);
  const hasBareDirective = firstIdx >= 0 && BARE_DIRECTIVE_RE.test(firstLine) && !hasQuotedDirective;
  const isLayout = /(^|\/)layout\.tsx$/.test(relPath);
  const needsClient = needsClientDirective(original);
  const looksServerOnly = SERVER_ONLY_SIGNAL_RE.test(original);

  // Case 1: malformed bare directive -> rewrite with quotes, regardless of file type.
  if (hasBareDirective) {
    lines[firstIdx] = '"use client";';
    fs.writeFileSync(filePath, lines.join("\n"), "utf8");
    fixedCount++;
    report.push(`FIXED  (malformed directive)  ${relPath}`);
    return;
  }

  // Case 2: layout.tsx must never be a client component.
  if (isLayout) {
    if (hasQuotedDirective || needsClient) {
      errorCount++;
      report.push(
        `ERROR  layout.tsx must remain a Server Component but ${
          hasQuotedDirective ? 'has "use client"' : "uses a hook/browser API"
        }: ${relPath}`
      );
    }
    return;
  }

  // Case 3: already correctly marked, nothing to do.
  if (hasQuotedDirective) return;

  // Case 4: doesn't need it, nothing to do.
  if (!needsClient) return;

  // Case 5: needs it, doesn't have it, but also looks like it has real
  // server-only concerns -> flag as a conflict instead of guessing.
  if (looksServerOnly) {
    conflictCount++;
    report.push(
      `CONFLICT  uses hooks/browser APIs AND server-only exports (generateMetadata/generateStaticParams/top-level await): ${relPath}`
    );
    return;
  }

  // Case 6: straightforward miss -> auto-fix.
  const insertion = firstIdx >= 0 && lines[firstIdx].trim() !== "" ? '"use client";\n\n' : '"use client";\n\n';
  const newContent = insertion + original.replace(/^\s*\n/, "");
  fs.writeFileSync(filePath, newContent, "utf8");
  fixedCount++;
  report.push(`FIXED  (missing directive)  ${relPath}`);
}

function main() {
  const files = SCAN_DIRS.flatMap((d) => walk(d));
  if (files.length === 0) {
    console.log(`No .ts/.tsx files found under: ${SCAN_DIRS.join(", ")}`);
    process.exit(0);
  }

  files.forEach(processFile);

  console.log("---- ensure-use-client report ----");
  if (report.length === 0) {
    console.log("No issues found. All files correctly marked.");
  } else {
    report.forEach((line) => console.log(line));
  }
  console.log(
    `\nSummary: ${fixedCount} auto-fixed, ${conflictCount} conflicts, ${errorCount} errors.`
  );

  if (conflictCount > 0 || errorCount > 0) {
    console.log(
      "\nConflicts/errors require a real code decision (e.g. splitting a file into a Server wrapper + Client child) and were NOT auto-patched."
    );
    process.exit(1);
  }
  process.exit(0);
}

main();
