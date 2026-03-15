import fs from "fs";

export function acquireLock(lockPath: string): void {
  try {
    fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
  } catch (err: any) {
    if (err.code === "EEXIST") {
      const pid = fs.readFileSync(lockPath, "utf-8").trim();
      // Check if the process is still running
      try {
        process.kill(Number(pid), 0);
        throw new Error(
          `Another openelo process is already running (PID ${pid}). If this is stale, remove ${lockPath}.`,
        );
      } catch (killErr: any) {
        if (killErr.code === "ESRCH") {
          // Stale lock — process is gone, take over
          fs.writeFileSync(lockPath, String(process.pid));
          return;
        }
        throw new Error(
          `Another openelo process is already running (PID ${pid}). If this is stale, remove ${lockPath}.`,
        );
      }
    }
    throw err;
  }
}

export function releaseLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch (err: any) {
    if (err.code !== "ENOENT") throw err;
  }
}
