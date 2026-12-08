import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { getStartPageToken, listChanges, listFolderTree } from "../src/google-drive/drive-api.js";
import { applyChangesToTree } from "../src/google-drive/tree-changes.js";
import { FakeDrive } from "./support/fake-drive.js";

let fake: FakeDrive;
let run = 0;

beforeEach(() => {
  fake = new FakeDrive();
  fake.install();
  run += 1;
});

function populate(rootId: string, driveId: string | null = null) {
  fake.folder(rootId, "Root", null, { driveId });
  fake.file(`${rootId}-top`, "top.txt", rootId, "top");
  for (let i = 0; i < 100; i++) {
    fake.folder(`${rootId}-d${i}`, `Dir ${i}`, rootId);
    fake.file(`${rootId}-d${i}-a`, "a.txt", `${rootId}-d${i}`, `a${i}`);
    fake.file(`${rootId}-d${i}-b`, "b.txt", `${rootId}-d${i}`, `b${i}`);
  }
  for (let i = 0; i < 20; i++) {
    fake.folder(`${rootId}-n${i}`, `Nested ${i}`, `${rootId}-d0`);
    fake.file(`${rootId}-n${i}-a`, "a.txt", `${rootId}-n${i}`, `n${i}`);
  }
}

test("a tree of 120 subfolders is listed with four requests instead of one per folder", async () => {
  const root = `root${run}`;
  populate(root);
  const tree = await listFolderTree(fake.client(), { id: root, driveId: null });
  assert.equal(tree.folders.length, 120);
  assert.equal(tree.files.length, 221);
  assert.deepEqual(fake.requests, ["files.list", "files.list:grouped", "files.list:grouped", "files.list:grouped"]);
  assert.equal(tree.files.find((file) => file.id === `${root}-n3-a`)!.parentId, `${root}-n3`);
  assert.equal(tree.folders.find((folder) => folder.id === `${root}-d7`)!.revision, "1");
});

test("known folders are checked in one round; removed ones are dropped and new ones discovered", async () => {
  const root = `root${run}`;
  populate(root);
  const drive = fake.client();
  const known = (await listFolderTree(drive, { id: root, driveId: null })).folders.map((folder) => folder.id);
  fake.folder("elsewhere", "Elsewhere");
  fake.update(`${root}-d5`, { parents: ["elsewhere"] });
  fake.folder(`${root}-new`, "New", `${root}-d9`);
  fake.file(`${root}-new-a`, "fresh.txt", `${root}-new`, "fresh");
  fake.requests.length = 0;

  const tree = await listFolderTree(drive, { id: root, driveId: null }, { knownFolders: known });
  assert.deepEqual(fake.requests, ["files.list:grouped", "files.list:grouped", "files.list:grouped", "files.list"]);
  assert.equal(tree.folders.some((folder) => folder.id === `${root}-d5`), false);
  assert.equal(tree.files.some((file) => file.parentId === `${root}-d5`), false);
  assert.equal(tree.files.find((file) => file.id === `${root}-new-a`)!.name, "fresh.txt");
  assert.equal(tree.folders.length, 120);
});

test("an empty answer to a grouped query is confirmed folder by folder", async () => {
  const root = `root${run}`;
  fake.folder(root, "Root");
  for (const name of ["x", "y", "z"]) {
    fake.folder(`${root}-${name}`, name, root);
    fake.file(`${root}-${name}-f`, "f.txt", `${root}-${name}`, name);
  }
  fake.emptyGroupedListings = true;
  const drive = fake.client();
  const tree = await listFolderTree(drive, { id: root, driveId: null });
  assert.equal(tree.files.length, 3);
  assert.deepEqual(fake.requests, ["files.list", "files.list:grouped", "files.list", "files.list", "files.list"]);

  fake.requests.length = 0;
  await listFolderTree(drive, { id: root, driveId: null }, { knownFolders: tree.folders.map((folder) => folder.id) });
  assert.equal(fake.count("files.list:grouped"), 0);
  assert.equal(fake.count("files.list"), 4);
});

test("grouped queries rejected by Drive fall back to one folder per request", async () => {
  const root = `root${run}`;
  fake.folder(root, "Root");
  for (const name of ["x", "y"]) {
    fake.folder(`${root}-${name}`, name, root);
    fake.file(`${root}-${name}-f`, "f.txt", `${root}-${name}`, name);
  }
  fake.rejectGroupedListings = true;
  const tree = await listFolderTree(fake.client(), { id: root, driveId: null });
  assert.equal(tree.files.length, 2);
});

test("paged answers, shortcuts and unsupported items are handled", async () => {
  const root = `root${run}`;
  fake.folder(root, "Root");
  fake.folder(`${root}-sub`, "Sub", root);
  for (let i = 0; i < 9; i++) fake.file(`${root}-f${i}`, `f${i}.txt`, i % 2 ? root : `${root}-sub`, `c${i}`);
  fake.folder("outside", "Outside");
  fake.file("target", "Target.txt", "outside", "target content");
  fake.file(`${root}-short`, "Alias", root, "", { mimeType: "application/vnd.google-apps.shortcut", shortcutDetails: { targetId: "target", targetMimeType: "text/plain" } });
  fake.file(`${root}-dirlink`, "Dir alias", root, "", { mimeType: "application/vnd.google-apps.shortcut", shortcutDetails: { targetId: "outside", targetMimeType: "application/vnd.google-apps.folder" } });
  fake.file(`${root}-form`, "Survey", `${root}-sub`, "", { mimeType: "application/vnd.google-apps.form" });
  fake.pageSize = 4;

  const tree = await listFolderTree(fake.client(), { id: root, driveId: null }, { knownFolders: [`${root}-sub`] });
  assert.equal(tree.files.length, 10);
  const alias = tree.files.find((file) => file.id === `${root}-short`)!;
  assert.deepEqual([alias.sourceId, alias.name], ["target", "Alias"]);
  assert.deepEqual(tree.skipped.map((entry) => [entry.name, entry.reason]).sort(), [
    ["Dir alias", "Shortcuts to folders are not followed"],
    ["Survey", "Google Forms files cannot be downloaded"],
  ]);
});

test("items of a shared drive are reported by the shared drive's change log, not the user's", async () => {
  const root = `root${run}`;
  fake.folder(root, "Team folder", null, { driveId: "DRIVE1" });
  fake.file(`${root}-doc`, "notes.txt", root, "v1");
  const drive = fake.client();
  const userToken = await getStartPageToken(drive, null);
  const driveToken = await getStartPageToken(drive, "DRIVE1");
  fake.update(`${root}-doc`, { content: "v2" });

  assert.deepEqual((await listChanges(drive, userToken, null)).changes, []);
  const fromDrive = await listChanges(drive, driveToken, "DRIVE1");
  assert.deepEqual(fromDrive.changes.map((change) => [change.fileId, change.file?.version]), [[`${root}-doc`, "2"]]);
  assert.deepEqual(fake.requests.slice(-2), ["changes.list", "changes.list:drive"]);
});

test("a change older than the state already known never overwrites it", async () => {
  const root = `root${run}`;
  fake.folder(root, "Root");
  fake.folder(`${root}-sub`, "Sub", root);
  fake.file(`${root}-f`, "f.txt", root, "v1");
  const drive = fake.client();
  const token = await getStartPageToken(drive, null);
  fake.update(`${root}-f`, { content: "v2" });
  fake.update(`${root}-sub`, { name: "Renamed once" });
  const older = (await listChanges(drive, token, null)).changes;
  fake.update(`${root}-f`, { content: "v3" });
  fake.update(`${root}-sub`, { name: "Renamed twice" });

  const tree = await listFolderTree(drive, { id: root, driveId: null });
  const sources = { resolve: async () => ({ reason: "unexpected" }), listSubtree: async () => ({ folders: [], files: [], skipped: [] }) };
  const applied = await applyChangesToTree(tree, root, older, sources);
  assert.equal(applied.changed, false);
  assert.equal(tree.files[0].revision, "3");
  assert.equal(tree.folders[0].name, "Renamed twice");
});
