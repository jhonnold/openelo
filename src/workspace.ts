import fs from "fs";
import path from "path";
import os from "os";

const DEFAULT_WORKSPACE = path.join(os.homedir(), ".openelo");

export function getWorkspaceDir(base?: string): string {
  return base ?? DEFAULT_WORKSPACE;
}

export function getDbPath(base?: string): string {
  return path.join(getWorkspaceDir(base), "openelo.db");
}

export function getLockPath(base?: string): string {
  return path.join(getWorkspaceDir(base), "openelo.lock");
}

export function getPgnDir(base?: string): string {
  return path.join(getWorkspaceDir(base), "pgn");
}

export function getSnapshotsDir(base?: string): string {
  return path.join(getWorkspaceDir(base), "snapshots");
}

export function getListPgnDir(listName: string, base?: string): string {
  return path.join(getPgnDir(base), listName);
}

export function getListArchiveDir(listName: string, base?: string): string {
  return path.join(getListPgnDir(listName, base), "archive");
}

export function getListBatchesDir(listName: string, base?: string): string {
  return path.join(getListPgnDir(listName, base), "batches");
}

export function getListSnapshotsDir(listName: string, base?: string): string {
  return path.join(getSnapshotsDir(base), listName);
}

export function ensureWorkspace(base?: string): void {
  const ws = getWorkspaceDir(base);
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(getPgnDir(base), { recursive: true });
  fs.mkdirSync(getSnapshotsDir(base), { recursive: true });
}

export function ensureListDirs(listName: string, base?: string): void {
  fs.mkdirSync(getListPgnDir(listName, base), { recursive: true });
  fs.mkdirSync(getListArchiveDir(listName, base), { recursive: true });
  fs.mkdirSync(getListBatchesDir(listName, base), { recursive: true });
  fs.mkdirSync(getListSnapshotsDir(listName, base), { recursive: true });
}
