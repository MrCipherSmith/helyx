#!/usr/bin/env bun
/**
 * Show what the daily workspace cleanup would do. Deletes nothing.
 *
 *   bun scripts/workspace-cleanup.ts             every registered project
 *   bun scripts/workspace-cleanup.ts <path>...   these folders, without the database
 */

import { basename, resolve } from "node:path";
import { formatSize, pathsInUse, scanProject, sizeKb } from "../utils/workspace-scan.ts";

const ownDir = resolve(import.meta.dir, "..");
const paths = process.argv.slice(2).map((p) => resolve(p));

let projects = paths.map((path) => ({ name: basename(path), path }));
let inUse = [ownDir, ...paths];

if (projects.length === 0) {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set. Run from the helyx folder, or name the project folders.");
    process.exit(1);
  }
  const sql = (await import("postgres")).default(process.env.DATABASE_URL, { max: 1 });
  projects = [...await sql<{ name: string; path: string }[]>`SELECT name, path FROM projects ORDER BY name`];
  inUse = await pathsInUse(sql, ownDir);
  await sql.end();
}

const seen = new Set<string>();
let total = 0;
for (const project of projects) {
  for await (const item of scanProject({
    project: project.name,
    path: project.path,
    inUse,
    now: Date.now(),
    onProblem: (path, message) => console.log(`SKIP    ${path}: ${message}`),
  })) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    const kb = await sizeKb(item.path);
    total += kb;
    console.log(`${item.verdict === "remove" ? "DELETE " : "ASK    "} ${item.path} (${item.kind}, ${formatSize(kb)})${item.reasons.length ? `: ${item.reasons.join("; ")}` : ""}`);
  }
}
console.log(`\n${projects.length} project(s), ${seen.size} item(s), ${formatSize(total)}. Nothing was deleted.`);
