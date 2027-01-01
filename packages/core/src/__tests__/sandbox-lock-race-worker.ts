import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { createLock, releaseLock } from "../sandbox/lock.js";

const lockPath = process.argv[2] ?? "";
const heldPath = process.argv[3] ?? "";
const holdMs = Number(process.argv[4] ?? "40");

async function markHeld(): Promise<boolean> {
  try {
    const fh = await open(
      heldPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
    try {
      await fh.writeFile(`${process.pid}\n`, "utf8");
    } finally {
      await fh.close();
    }
    return true;
  } catch {
    return false;
  }
}

const started = Date.now();
let created: "ok" | "held" | "error" = "held";
while (Date.now() - started < 10_000) {
  created = await createLock(lockPath);
  if (created === "ok" || created === "error") break;
  await new Promise((resolve) => setTimeout(resolve, 10));
}
if (created !== "ok") {
  process.stderr.write(`lock ${created}\n`);
  process.exit(1);
}
if (!(await markHeld())) {
  await releaseLock(lockPath);
  process.stderr.write("second holder\n");
  process.exit(2);
}
await new Promise((resolve) => setTimeout(resolve, holdMs));
try {
  await unlink(heldPath);
} catch {
  // The parent checks the overlap marker.
}
await releaseLock(lockPath);
