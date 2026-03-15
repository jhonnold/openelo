import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { acquireLock, releaseLock } from "../src/lock.js";

describe("lock", () => {
  let testDir: string;
  let lockPath: string;

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "openelo-lock-test-"));
    lockPath = path.join(testDir, "openelo.lock");
  });

  afterEach(() => {
    try {
      releaseLock(lockPath);
    } catch {}
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("should acquire a lock", () => {
    acquireLock(lockPath);
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it("should release a lock", () => {
    acquireLock(lockPath);
    releaseLock(lockPath);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("should fail to acquire a lock if already held", () => {
    acquireLock(lockPath);
    expect(() => acquireLock(lockPath)).toThrow("Another openelo process is already running");
  });
});
