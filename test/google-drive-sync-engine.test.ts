import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FakeDrive } from "./support/fake-drive.js";

const output = resolve(import.meta.dirname, "../../.output/google-drive-engine-test");
mkdirSync(output, { recursive: true });
const data = mkdtempSync(resolve(output, "data-"));
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.ALLOWED_CHAT_ID = "1";
process.env.CLAUDEMAR_DATA = data;
process.env.BRAIN_ROOT = resolve(data, "brain");

const { getPool } = await import("../src/database.js");
const { driveStore } = await import("../src/google-drive/store.js");
const { driveSync } = await import("../src/google-drive/sync.js");

const fake = new FakeDrive();
const created = new Date("2026-01-01T00:00:00Z");
const links = [
  { id: "plain", folder_id: "R1", drive_id: null },
  { id: "sibling", folder_id: "R2", drive_id: null },
  { id: "team", folder_id: "S1", drive_id: "DRIVE1" },
  { id: "guest", folder_id: "S2", drive_id: "DRIVE2" },
  { id: "work", folder_id: "W1", drive_id: null, access: "write" },
].map((link) => ({
  access: "read", ...link, target_type: "agent", target_name: "helper", account_id: "account", folder_name: link.id, local_name: link.id,
  status: "pending", message: null, file_count: 0, skipped_count: 0, total_bytes: 0, last_synced_at: null, created_at: created,
}));

mock.method(getPool(), "execute", async (sql: string) => {
  if (sql.includes("FROM google_drive_accounts")) {
    const credentials = JSON.stringify({ access_token: "token", refresh_token: "refresh", expiry_date: Date.now() + 3_600_000, scope: "https://www.googleapis.com/auth/drive.readonly" });
    return [[{ id: "account", owner_id: "admin", email: "owner@example.com", display_name: "Owner", credentials, reauth_required: 0, created_at: created }], []];
  }
  if (sql.includes("FROM drive_folders")) return [links, []];
  assert.match(sql, /^UPDATE (drive_folders|google_drive_accounts)/);
  return [{ affectedRows: 1 }, []];
});

const mirrorPath = (link: string, path = "") => resolve(data, "agents/helper/input/google-drive", link, path);
const mirrored = (link: string, path: string) => readFile(mirrorPath(link, path), "utf-8");
const driveItem = (name: string) => [...fake.items.values()].find((item) => item.name === name);

before(async () => {
  mkdirSync(resolve(data, "agents/helper"), { recursive: true });
  fake.install();
  fake.folder("R1", "Plain");
  fake.file("R1-top", "top.txt", "R1", "top v1");
  for (let i = 0; i < 60; i++) {
    fake.folder(`R1-d${i}`, `Dir ${i}`, "R1");
    fake.file(`R1-d${i}-a`, "a.txt", `R1-d${i}`, `a${i} v1`);
    fake.file(`R1-d${i}-b`, "b.txt", `R1-d${i}`, `b${i} v1`);
  }
  fake.folder("R2", "Sibling");
  fake.file("R2-note", "note.txt", "R2", "note v1");
  fake.folder("S1", "Team", null, { driveId: "DRIVE1" });
  fake.file("S1-plan", "plan.txt", "S1", "plan v1");
  fake.folder("S2", "Guest", null, { driveId: "DRIVE2" });
  fake.file("S2-spec", "spec.txt", "S2", "spec v1");
  fake.deniedDriveLogs.add("DRIVE2");
  fake.folder("W1", "Work");
  fake.file("W1-report", "report.txt", "W1", "report v1");
  fake.file("W1-data", "data.txt", "W1", "data v1");
  fake.file("W1-plan", "Plan", "W1", "# plan", { mimeType: "application/vnd.google-apps.document" });
  fake.folder("W1-bulk", "bulk", "W1");
  for (let i = 0; i < 24; i++) fake.file(`W1-bulk-${i}`, `item ${i}.txt`, "W1-bulk", `item ${i}`);
  await driveStore.initialize();
  for (const link of links) await driveSync.sync(link.id, { mode: "deep" });
});

after(() => {
  driveSync.stop();
  mock.restoreAll();
  rmSync(data, { recursive: true, force: true });
});

test("the first sync mirrors every folder", async () => {
  assert.equal(await mirrored("plain", "Dir 59/b.txt"), "b59 v1");
  assert.equal(await mirrored("team", "plan.txt"), "plan v1");
  assert.equal(await mirrored("guest", "spec.txt"), "spec v1");
  assert.equal(driveStore.getFolder("plain")!.fileCount, 121);
  assert.equal(driveStore.getFolder("plain")!.status, "ok");
});

test("a click after one edit costs a folder check, two grouped listings and one download", async () => {
  fake.update("R1-d37-a", { content: "a37 v2" });
  fake.requests.length = 0;
  fake.latencyMs = 80;
  const started = performance.now();
  await driveSync.syncNow("plain");
  const elapsed = Math.round(performance.now() - started);
  fake.latencyMs = 0;
  assert.equal(await mirrored("plain", "Dir 37/a.txt"), "a37 v2");
  assert.deepEqual([...fake.requests].sort(), ["download", "files.get", "files.list:grouped", "files.list:grouped"]);
  console.log(`click on a folder with 121 files in 60 subfolders, 80 ms per Drive call: ${elapsed} ms`);
  assert.ok(elapsed < 80 * 4, `took ${elapsed} ms`);
});

test("a click with nothing changed downloads nothing", async () => {
  fake.requests.length = 0;
  await driveSync.syncNow("plain");
  assert.equal(fake.count("download"), 0);
  assert.equal(fake.requests.length, 3);
});

test("the automatic pass applies the change feed without listing the folder", async () => {
  fake.update("R1-top", { content: "top v2" });
  fake.update("R1-d3-b", { name: "renamed.txt" });
  fake.requests.length = 0;
  await driveSync.sync("plain");
  assert.equal(await mirrored("plain", "top.txt"), "top v2");
  assert.equal(await mirrored("plain", "Dir 3/renamed.txt"), "b3 v1");
  assert.deepEqual(fake.requests, ["changes.list", "download"]);
});

test("a click while another sync is running still picks up an edit made after that sync asked Drive", async () => {
  fake.update("R1-d1-a", { content: "a1 v2" });
  fake.latencyMs = 40;
  const automatic = driveSync.sync("plain");
  await delay(60);
  fake.update("R1-d2-a", { content: "a2 v2" });
  await driveSync.syncNow("plain");
  fake.latencyMs = 0;
  await automatic;
  assert.equal(await mirrored("plain", "Dir 1/a.txt"), "a1 v2");
  assert.equal(await mirrored("plain", "Dir 2/a.txt"), "a2 v2");
});

test("a change reported while the folder is being listed is applied afterwards instead of lost", async () => {
  fake.update("R1-d10-a", { content: "a10 v2" });
  fake.latencyMs = 40;
  const click = driveSync.syncNow("plain");
  await delay(60);
  fake.update("R1-d11-a", { content: "a11 v2" });
  await driveSync.sync("sibling");
  await click;
  fake.latencyMs = 0;
  assert.equal(await mirrored("plain", "Dir 10/a.txt"), "a10 v2");
  assert.equal(await mirrored("plain", "Dir 11/a.txt"), "a11 v1");

  fake.requests.length = 0;
  await driveSync.sync("plain");
  assert.equal(await mirrored("plain", "Dir 11/a.txt"), "a11 v2");
  assert.deepEqual(fake.requests, ["changes.list", "download"]);
});

test("folders in a shared drive follow that drive's change log", async () => {
  fake.update("S1-plan", { content: "plan v2" });
  fake.requests.length = 0;
  await driveSync.sync("team");
  assert.equal(await mirrored("team", "plan.txt"), "plan v2");
  assert.deepEqual(fake.requests, ["changes.list:drive", "download"]);
});

test("without access to the shared drive's change log the account log is used and a click stays authoritative", async () => {
  fake.update("S2-spec", { content: "spec v2" });
  fake.requests.length = 0;
  await driveSync.sync("guest");
  assert.equal(fake.requests.some((request) => request.endsWith(":drive")), false);
  await driveSync.syncNow("guest");
  assert.equal(await mirrored("guest", "spec.txt"), "spec v2");
});

test("an interrupted download keeps the known tree and is retried without listing again", async () => {
  fake.update("R1-d20-b", { content: "b20 v2" });
  fake.interruptNext("download");
  await driveSync.sync("plain");
  assert.equal(driveStore.getFolder("plain")!.status, "error");
  assert.equal(await mirrored("plain", "Dir 20/b.txt"), "b20 v1");

  fake.requests.length = 0;
  await driveSync.sync("plain");
  assert.equal(await mirrored("plain", "Dir 20/b.txt"), "b20 v2");
  assert.equal(driveStore.getFolder("plain")!.status, "ok");
  assert.deepEqual(fake.requests, ["changes.list", "download"]);
});

test("a folder removed from Drive is reported instead of emptied", async () => {
  fake.update("R2", { trashed: true });
  await driveSync.syncNow("sibling");
  assert.equal(driveStore.getFolder("sibling")!.status, "error");
  assert.match(driveStore.getFolder("sibling")!.message ?? "", /trash/);
  assert.equal(await mirrored("sibling", "note.txt"), "note v1");
});

test("a click brings Drive changes even while the agent is still writing; its file is uploaded once settled", async () => {
  fake.update("W1-data", { content: "data v2" });
  await writeFile(mirrorPath("work", "draft.txt"), "agent draft");
  fake.requests.length = 0;
  await driveSync.syncNow("work");
  assert.equal(await mirrored("work", "data.txt"), "data v2");
  assert.equal(fake.count("upload"), 0);
  assert.equal(driveItem("draft.txt"), undefined);

  await driveSync.flush("work");
  assert.equal(driveItem("draft.txt")?.content, "agent draft");
  assert.deepEqual(driveItem("draft.txt")?.parents, ["W1"]);
});

test("an agent edit to a regular file is uploaded after re-checking the folder in Drive", async () => {
  await writeFile(mirrorPath("work", "report.txt"), "report edited by the agent");
  fake.requests.length = 0;
  await driveSync.flush("work");
  assert.equal(fake.items.get("W1-report")!.content, "report edited by the agent");
  assert.ok(fake.requests.indexOf("files.list:grouped") < fake.requests.indexOf("upload"), fake.requests.join(","));
});

test("an edited copy of a Google Doc is set aside and restored; the document is never trashed", async () => {
  await rm(mirrorPath("work", "Plan.md"));
  await writeFile(mirrorPath("work", "Plan.md"), "# plan rewritten by the agent");
  await driveSync.flush("work");
  await driveSync.flush("work");
  assert.equal(fake.items.get("W1-plan")!.trashed, false);
  assert.equal(fake.count("files.trash"), 0);
  assert.equal(await mirrored("work", "Plan.md"), "# plan");
  assert.equal(await readFile(resolve(data, "agents/helper/output/google-drive-unsynced/work/Plan.md"), "utf-8"), "# plan rewritten by the agent");
});

test("deleting most of the folder locally restores the files instead of trashing them in Drive", async () => {
  await rm(mirrorPath("work", "bulk"), { recursive: true });
  await driveSync.flush("work");
  assert.equal(fake.count("files.trash"), 0);
  assert.equal((await readdir(mirrorPath("work", "bulk"))).length, 24);
  assert.match(driveStore.getFolder("work")!.message ?? "", /deletions were not applied to Google Drive/);
});

test("a single file deleted by the agent goes to the Drive trash", async () => {
  await rm(mirrorPath("work", "report.txt"));
  await driveSync.flush("work");
  assert.equal(fake.items.get("W1-report")!.trashed, true);
  assert.equal(fake.count("files.trash"), 1);
});
