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
 *  3. Strips ANY "use client" directive found ANYWHERE in the file
 *     (not just line 1) — models sometimes emit it mid-file, which Next.js
 *     rejects as a build error even though the string itself is fine
 *     syntactically.
 *  4. If the file needs it -> reinserts a single, correctly-formed
 *     "use client"; as the very first line.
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

// Matches a directive-shaped line ANYWHERE in the file, not just line 1.
// Line-anchored (^...$ with /m) so it only strips lines that are JUST the
// directive, not e.g. a string that happens to contain "use client" as
// part of a longer expression.
const ANY_QUOTED_DIRECTIVE_LINE_RE = /^[ \t]*["']use client["'];?[ \t]*\r?\n?/gm;
const ANY_BARE_DIRECTIVE_LINE_RE = /^[ \t]*use\s+client\s*;?[ \t]*\r?\n?/gm;

let fixedCount = 0;
let strippedStrayCount = 0;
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

/**
 * Removes every directive-shaped line anywhere in the source (quoted or
 * bare), returning the cleaned source plus how many were found/removed.
 */
function stripAllDirectives(source) {
  let strippedCount = 0;

  let cleaned = source.replace(ANY_QUOTED_DIRECTIVE_LINE_RE, () => {
    strippedCount++;
    return "";
  });
  cleaned = cleaned.replace(ANY_BARE_DIRECTIVE_LINE_RE, () => {
    strippedCount++;
    return "";
  });

  return { cleaned, strippedCount };
}

function processFile(filePath) {
  const relPath = path.relative(ROOT, filePath);
  const original = fs.readFileSync(filePath, "utf8");
  const isLayout = /(^|\/)layout\.tsx$/.test(relPath);

  // Strip every directive occurrence, wherever it landed, first.
  const { cleaned, strippedCount } = stripAllDirectives(original);
  const hadAnyDirective = strippedCount > 0;
  const hadMisplacedDirective =
    strippedCount > 1 || (strippedCount === 1 && !/^\s*["']use client["'];?/.test(original));

  const needsClient = needsClientDirective(cleaned);
  const looksServerOnly = SERVER_ONLY_SIGNAL_RE.test(cleaned);

  // Case 1: layout.tsx must never be a client component.
  if (isLayout) {
    if (hadAnyDirective || needsClient) {
      errorCount++;
      report.push(
        `ERROR  layout.tsx must remain a Server Component but ${
          hadAnyDirective ? 'has a "use client" directive' : "uses a hook/browser API"
        }: ${relPath}`
      );
    }
    return;
  }

  // Case 2: needs it, but also looks like it has real server-only
  // concerns -> flag as a conflict instead of guessing.
  if (needsClient && looksServerOnly) {
    conflictCount++;
    report.push(
      `CONFLICT  uses hooks/browser APIs AND server-only exports (generateMetadata/generateStaticParams/top-level await): ${relPath}`
    );
    return;
  }

  // Case 3: doesn't need the directive at all.
  if (!needsClient) {
    // If it had a stray directive anyway (e.g. leftover from a previous
    // gen pass) but doesn't need one, drop it entirely and write back
    // only if we actually changed anything.
    if (hadAnyDirective && cleaned !== original) {
      fs.writeFileSync(filePath, cleaned.replace(/^\n+/, ""), "utf8");
      strippedStrayCount++;
      report.push(`STRIPPED  (unneeded directive removed)  ${relPath}`);
    }
    return;
  }

  // Case 4: needs it. Reinsert a single, correctly-placed directive,
  // regardless of whether the original had zero, one (misplaced), or
  // multiple stray copies.
  const body = cleaned.replace(/^\n+/, "");
  const newContent = `"use client";\n\n${body}`;

  if (newContent !== original) {
    fs.writeFileSync(filePath, newContent, "utf8");
    fixedCount++;
    report.push(
      hadMisplacedDirective
        ? `FIXED  (misplaced directive corrected)  ${relPath}`
        : hadAnyDirective
        ? `FIXED  (malformed directive rewritten)  ${relPath}`
        : `FIXED  (missing directive)  ${relPath}`
    );
  }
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
    `\nSummary: ${fixedCount} auto-fixed, ${strippedStrayCount} stray directives stripped, ${conflictCount} conflicts, ${errorCount} errors.`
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