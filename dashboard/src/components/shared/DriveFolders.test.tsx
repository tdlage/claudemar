import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { DriveFolders } from "./DriveFolders";
import { api } from "../../lib/api";
import type { DriveFolderLink } from "../../lib/types";

vi.mock("../../lib/api", () => ({ api: { get: vi.fn(), post: vi.fn() } }));
vi.mock("./Toast", () => ({ useToast: () => ({ addToast: vi.fn() }) }));

const folder: DriveFolderLink = {
  id: "link-1", folderId: "F1", folderName: "Reports", folderUrl: "https://drive.google.com/drive/folders/F1", localPath: "input/google-drive/Reports",
  access: "read", ownerName: "Admin", accountEmail: "owner@example.com", accountId: "acc", accountCanWrite: false, isOwner: true, canManage: true,
  status: "ok", syncing: false, message: null, fileCount: 3, skippedCount: 0, totalBytes: 1200, lastSyncedAt: "2026-12-01T10:00:00Z",
  createdAt: "2026-11-01T10:00:00Z", reauthRequired: false,
};

const listing = (overrides: Partial<DriveFolderLink> = {}) => ({ configured: true, pollSeconds: 20, folders: [{ ...folder, ...overrides }] });

beforeEach(() => {
  vi.clearAllMocks();
});

it("keeps the folder busy until the server answers that the sync finished", async () => {
  vi.mocked(api.get).mockResolvedValue(listing());
  let finish: (value: DriveFolderLink) => void = () => {};
  vi.mocked(api.post).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  render(<DriveFolders target={{ kind: "agent", name: "helper" }} onChanged={() => {}} />);

  const button = await screen.findByRole("button", { name: "Sync Reports now" });
  fireEvent.click(button);
  expect(api.post).toHaveBeenCalledWith("/agents/helper/drive-folders/link-1/sync", undefined);
  await waitFor(() => expect(button).toBeDisabled());
  expect(screen.getByText("Syncing…")).toBeInTheDocument();

  finish({ ...folder, fileCount: 4, lastSyncedAt: new Date().toISOString() });
  await waitFor(() => expect(button).toBeEnabled());
  expect(screen.getByText("Synced")).toBeInTheDocument();
  expect(screen.getByText(/4 file\(s\)/)).toBeInTheDocument();
});

it("lets the user ask for a sync while a background sync is running", async () => {
  vi.mocked(api.get).mockResolvedValue(listing({ syncing: true }));
  vi.mocked(api.post).mockResolvedValue({ ...folder });
  render(<DriveFolders target={{ kind: "project", name: "site" }} onChanged={() => {}} />);

  const button = await screen.findByRole("button", { name: "Sync Reports now" });
  expect(button).toBeEnabled();
  fireEvent.click(button);
  await waitFor(() => expect(api.post).toHaveBeenCalledWith("/projects/site/drive-folders/link-1/sync", undefined));
});

it("asks for a full resync from the files panel", async () => {
  vi.mocked(api.get).mockImplementation(async (path: string) => (path.endsWith("/files") ? { files: [], skipped: [] } : listing()));
  vi.mocked(api.post).mockResolvedValue({ ...folder, syncing: true });
  render(<DriveFolders target={{ kind: "agent", name: "helper" }} onChanged={() => {}} />);

  fireEvent.click(await screen.findByRole("button", { name: "Show files of Reports" }));
  fireEvent.click(await screen.findByRole("button", { name: "Full resync" }));
  await waitFor(() => expect(api.post).toHaveBeenCalledWith("/agents/helper/drive-folders/link-1/sync", { full: true }));
});
