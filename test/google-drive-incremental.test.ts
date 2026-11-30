import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { drive_v3 } from "googleapis";
import {
  applyIncremental,
  applyMirror,
  IncrementalNotApplicable,
  LocalEditsPending,
  planMirror,
  type Manifest,
  type MirrorFile,
  type MirrorFolder,
  type MirrorPlan,
  type PlannedFile,
} from "../src/google-drive/mirror.js";
import { applyChangesToTree } from "../src/google-drive/tree-changes.js";
import type { DriveTree, RemoteFile } from "../src/google-drive/drive-api.js";

const output = resolve(import.meta.dirname, "../../.output/google-drive-incremental-test");
await mkdir(output, { recursive: true });
const base = await mkdtemp(resolve(output, "run-"));
let workDir: string;
let root: string;
let downloads: string[];

after(async () => {
  await rm(base, { recursive: true, force: true });
});

beforeEach(async () => {
  workDir = await mkdtemp(resolve(base, "case-"));
  root = join(workDir, "Folder");
  downloads = [];
});

function file(id: string, name: string, parentId = "root", version = "1"): MirrorFile {
  return {
    id, sourceId: id, parentId, name, extension: "", fingerprint: `md5:${id}-${version}`, revision: version, size: null,
    mimeType: "text/plain", exportMimeType: null, createdTime: "2026-01-01T00:00:00.000Z", modifiedTime: null, webViewLink: null,
  };
}

const folder = (id: string, name: string, parentId = "root"): MirrorFolder => ({ id, parentId, name, createdTime: null });

async function contentDownload(planned: PlannedFile, destination: string) {
  downloads.push(planned.id);
  await writeFile(destination, `${planned.id}:${planned.fingerprint}`);
}

function options(plan: MirrorPlan, previous: Manifest, protectLocalEdits = false) {
  return { root, workDir, key: "link", plan, previous, concurrency: 4, download: contentDownload, fileMode: () => 0o644, protectLocalEdits };
}

async function baseline(folders: MirrorFolder[], files: MirrorFile[]): Promise<Manifest> {
  const plan = planMirror("root", folders, files);
  const result = await applyMirror(options(plan, { files: [], skipped: [], signature: null }));
  downloads = [];
  return { files: result.files, skipped: [], folders: plan.folders, signature: result.signature, baseline: true };
}

test("one changed file is downloaded in place; renames, moves and deletions need no download", async () => {
  const folders = [folder("d1", "Docs"), folder("d2", "Old")];
  const previous = await baseline(folders, [file("a", "a.txt"), file("b", "b.txt", "d1"), file("c", "c.txt"), file("x", "x.txt", "d2")]);
  await writeFile(join(root, "notes-by-agent.txt"), "keep me");
  const plan = planMirror("root", [folders[0]], [file("a", "a.txt", "root", "2"), file("b", "renamed.txt", "root"), file("n", "new.txt", "d1")]);
  const result = await applyIncremental(options(plan, previous));
  assert.equal(result.changed, true);
  assert.deepEqual(downloads.sort(), ["a", "n"]);
  assert.equal(await readFile(join(root, "a.txt"), "utf-8"), "a:md5:a-2");
  assert.equal(await readFile(join(root, "renamed.txt"), "utf-8"), "b:md5:b-1");
  assert.equal(await readFile(join(root, "notes-by-agent.txt"), "utf-8"), "keep me");
  assert.deepEqual((await readdir(root)).sort(), ["Docs", "a.txt", "notes-by-agent.txt", "renamed.txt"]);
  assert.deepEqual(await readdir(join(root, "Docs")), ["new.txt"]);
  assert.deepEqual(result.files.map((f) => f.path), ["a.txt", "Docs/new.txt", "renamed.txt"]);
  assert.ok(!(await readdir(workDir)).some((name) => name.startsWith(".staging")));
});

test("files swapping names are moved safely", async () => {
  const previous = await baseline([], [file("a", "one.txt"), file("b", "two.txt")]);
  const plan = planMirror("root", [], [file("a", "two.txt"), file("b", "one.txt")]);
  await applyIncremental(options(plan, previous));
  assert.deepEqual(downloads, []);
  assert.equal(await readFile(join(root, "two.txt"), "utf-8"), "a:md5:a-1");
  assert.equal(await readFile(join(root, "one.txt"), "utf-8"), "b:md5:b-1");
});

test("an unchanged plan does nothing", async () => {
  const previous = await baseline([], [file("a", "a.txt")]);
  const result = await applyIncremental(options(planMirror("root", [], [file("a", "a.txt")]), previous));
  assert.equal(result.changed, false);
  assert.deepEqual(downloads, []);
});

test("write mode refuses to overwrite local edits so they are uploaded first", async () => {
  const previous = await baseline([], [file("a", "a.txt"), file("b", "b.txt")]);
  await writeFile(join(root, "a.txt"), "edited by the agent");
  await assert.rejects(applyIncremental(options(planMirror("root", [], [file("a", "a.txt", "root", "2"), file("b", "b.txt")]), previous, true)), LocalEditsPending);
  assert.equal(await readFile(join(root, "a.txt"), "utf-8"), "edited by the agent");
  await writeFile(join(root, "c.txt"), "created by the agent");
  await assert.rejects(applyIncremental(options(planMirror("root", [], [file("a", "a.txt"), file("b", "b.txt"), file("c", "c.txt")]), previous, true)), LocalEditsPending);
});

test("situations it cannot handle fall back to a full rebuild", async () => {
  await assert.rejects(applyIncremental(options(planMirror("root", [], [file("a", "a.txt")]), { files: [], skipped: [], signature: null })), IncrementalNotApplicable);
  const previous = await baseline([], [file("a", "a.txt")]);
  await mkdir(join(root, "b.txt"));
  await assert.rejects(applyIncremental(options(planMirror("root", [], [file("a", "a.txt"), file("b", "b.txt")]), previous)), IncrementalNotApplicable);
});

test("a failed download keeps the previous version", async () => {
  const previous = await baseline([], [file("a", "a.txt")]);
  const result = await applyIncremental({
    ...options(planMirror("root", [], [file("a", "a.txt", "root", "2")]), previous),
    download: async () => {
      throw new Error("The owner disabled downloading this file");
    },
  });
  assert.equal(await readFile(join(root, "a.txt"), "utf-8"), "a:md5:a-1");
  assert.equal(result.files[0].fingerprint, "md5:a-1");
  assert.equal(result.skipped[0].keptPrevious, true);
});

test("changing 1 of 5000 files is much faster incrementally than rebuilding", async () => {
  const folders = Array.from({ length: 200 }, (_, i) => folder(`d${i}`, `dir ${i}`));
  const files = (version: string) => Array.from({ length: 5000 }, (_, i) => file(`f${i}`, `file ${i}.txt`, `d${i % 200}`, i === 42 ? version : "1"));
  const previous = await baseline(folders, files("1"));
  let started = Date.now();
  await applyIncremental(options(planMirror("root", folders, files("2")), previous));
  const incremental = Date.now() - started;
  assert.deepEqual(downloads, ["f42"]);
  started = Date.now();
  await applyMirror(options(planMirror("root", folders, files("3")), previous));
  const rebuild = Date.now() - started;
  console.log(`1 of 5000 files: incremental ${incremental} ms, full rebuild ${rebuild} ms`);
  assert.ok(incremental * 5 < rebuild, `incremental ${incremental} ms vs rebuild ${rebuild} ms`);
});

function remote(id: string, name: string, version = "1"): RemoteFile {
  const { parentId: _parentId, ...rest } = file(id, name, "root", version);
  return rest;
}

const sources = (subtrees: Record<string, DriveTree> = {}) => ({
  resolve: async (item: drive_v3.Schema$File): Promise<RemoteFile | { reason: string }> =>
    item.mimeType === "application/vnd.google-apps.form" ? { reason: "Google Forms files cannot be downloaded" } : remote(item.id!, item.name!, item.version ?? "1"),
  listSubtree: async (folderId: string) => subtrees[folderId] ?? { folders: [], files: [], skipped: [] },
});

test("Drive changes update the cached tree without listing it again", async () => {
  const tree: DriveTree = {
    folders: [folder("d1", "Docs"), folder("d2", "Archive", "d1")],
    files: [file("a", "a.txt"), file("b", "b.txt", "d1"), file("c", "c.txt", "d2"), { ...file("s", "Alias"), sourceId: "target" }],
    skipped: [],
  };
  const result = await applyChangesToTree(tree, "root", [
    { fileId: "a", parents: ["root"], file: { id: "a", name: "a.txt", parents: ["root"], version: "2" } },
    { fileId: "b", parents: ["outside"], file: { id: "b", name: "b.txt", parents: ["outside"] } },
    { fileId: "d2", parents: [], removed: true },
    { fileId: "n", parents: ["d1"], file: { id: "n", name: "new.txt", parents: ["d1"] } },
    { fileId: "f", parents: ["root"], file: { id: "f", name: "Survey", parents: ["root"], mimeType: "application/vnd.google-apps.form" } },
    { fileId: "d3", parents: ["root"], file: { id: "d3", name: "Moved in", parents: ["root"], mimeType: "application/vnd.google-apps.folder" } },
    { fileId: "target", parents: ["elsewhere"], file: { id: "target", name: "Target", parents: ["elsewhere"], version: "9" } },
    { fileId: "root", parents: [], file: { id: "root", name: "Renamed root" } },
  ], sources({ d3: { folders: [folder("d4", "Inner", "d3")], files: [file("i", "inner.txt", "d4")], skipped: [] } }));

  assert.equal(result.changed, true);
  assert.equal(result.rootName, "Renamed root");
  assert.deepEqual(tree.folders.map((f) => f.id).sort(), ["d1", "d3", "d4"]);
  assert.deepEqual(tree.files.map((f) => [f.id, f.parentId]).sort(), [["a", "root"], ["i", "d4"], ["n", "d1"], ["s", "root"]]);
  assert.equal(tree.files.find((f) => f.id === "a")!.revision, "2");
  assert.equal(tree.files.find((f) => f.id === "s")!.revision, "1");
  assert.deepEqual(tree.skipped.map((entry) => [entry.id, entry.reason]), [["f", "Google Forms files cannot be downloaded"]]);

  const gone = await applyChangesToTree(tree, "root", [{ fileId: "root", parents: [], removed: true }], sources());
  assert.equal(gone.rootGone, true);
  const untouched = await applyChangesToTree(tree, "root", [{ fileId: "z", parents: ["elsewhere"], file: { id: "z", name: "z", parents: ["elsewhere"] } }], sources());
  assert.equal(untouched.changed, false);
});
