import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { getWorkspaceDir, getPgnDir, getSnapshotsDir, ensureWorkspace } from "../src/workspace.js";

describe("workspace", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "openelo-test-"));
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("should return correct workspace paths", () => {
    expect(getWorkspaceDir(testDir)).toBe(testDir);
    expect(getPgnDir(testDir)).toBe(path.join(testDir, "pgn"));
    expect(getSnapshotsDir(testDir)).toBe(path.join(testDir, "snapshots"));
  });

  it("should create workspace directories", () => {
    ensureWorkspace(testDir);

    expect(fs.existsSync(testDir)).toBe(true);
    expect(fs.existsSync(path.join(testDir, "pgn"))).toBe(true);
    expect(fs.existsSync(path.join(testDir, "snapshots"))).toBe(true);
  });
});
