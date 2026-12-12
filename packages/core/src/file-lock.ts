import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, readlinkSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";

/**
 * A lock file between processes (the review server and `pile notes`, say), for
 * read-modify-write of a file next to it. Created complete (never seen empty),
 * holding where its owner runs, its pid and a nonce. A stale lock (see `stale`) is
 * cleared by one process at a time (under `<path>.clear`), checking it's still the
 * same one; an owner removes only its own.
 */

/** Far longer than any write takes: a lock this old is left over, whatever its owner. */
const LOCK_STALE_MS = 30_000;

/** The lock stayed held by someone else for the whole wait. */
export class LockBusyError extends Error {
  constructor(path: string) {
    super(`${path} is held by another process`);
  }
}

/**
 * Where a pid means the same process as here (worked out when first needed): this
 * boot of this machine (not its hostname, which changes with the network on a Mac)
 * and, on Linux, the pid namespace (a container or sandbox shares the machine but not
 * the pids).
 */
let cachedPlace: string | undefined;
function place(): string {
  if (cachedPlace !== undefined) return cachedPlace;
  const attempt = (read: () => string) => {
    try {
      return read().trim();
    } catch {
      return "";
    }
  };
  const boot =
    attempt(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8")) ||
    (process.platform === "darwin" ? attempt(() => execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) : "") ||
    hostname();
  const namespace = attempt(() => readlinkSync("/proc/self/ns/pid"));
  return (cachedPlace = `${boot}${namespace ? `/${namespace}` : ""}`.replace(/\s/g, ""));
}

/** A lock's content: where its owner runs, its pid there, and a nonce. */
const newToken = () => `${place()} ${process.pid} ${randomBytes(8).toString("hex")}`;

interface HeldLock {
  host: string;
  pid: number;
  token: string;
}

function readLock(path: string): HeldLock | null {
  try {
    const token = readFileSync(path, "utf8");
    const [host, pid] = token.split(" ");
    return { host, pid: Number(pid), token };
  } catch {
    return null; // Released meanwhile.
  }
}

/**
 * How long ago `path` was written, by the filesystem's own clock: against a file
 * written now next to it, not this machine's time (a VM's or container's clock can be
 * off, and a network share's server stamps its own).
 */
function ageOnDisk(path: string): number {
  const probe = `${path}.now.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(probe, "");
    return statSync(probe).mtimeMs - statSync(path).mtimeMs;
  } catch {
    return 0; // Gone meanwhile, or can't tell: not stale.
  } finally {
    try {
      unlinkSync(probe);
    } catch {
      // Never written.
    }
  }
}

/**
 * A lock left behind: its owner, one we can check, has died; or it was written
 * longer ago than any write takes. (Only an owner stalled that long, whose write is
 * then lost anyway, can have its lock taken while it still runs.)
 */
const stale = (path: string, held: HeldLock) => !ownerAlive(held) || ageOnDisk(path) > LOCK_STALE_MS;

/** Only a process here (same host and pid namespace) can be checked; others count as alive. */
function ownerAlive(held: HeldLock): boolean {
  if (held.host !== place()) return true;
  if (!Number.isInteger(held.pid) || held.pid <= 0) return true;
  try {
    process.kill(held.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes the lock if it still holds `token` (the owner releasing, or a stale lock
 * being cleared). Read, then removed: it can be replaced in between only by a lock
 * taken from an owner stalled past LOCK_STALE_MS, the case `stale` already gives up.
 */
function removeIfHolds(path: string, token: string): void {
  try {
    if (readFileSync(path, "utf8") === token) unlinkSync(path);
  } catch {
    // Gone already.
  }
}

/** Creates `path` holding `text`, complete, or fails with EEXIST: written aside, then linked in. */
function createWith(path: string, text: string): void {
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(temp, text);
  try {
    linkSync(temp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    // No hard links here (FAT, some network and container mounts): create it in place.
    // (A half-written lock reads as held by someone alive, so it isn't taken over.)
    writeFileSync(path, text, { flag: "wx" });
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // (Left behind: harmless, and the lock's outcome stands.)
    }
  }
}

/** Clears a stale lock, one process at a time, if it's still the one found stale. */
function clearStale(path: string, token: string): void {
  const clearing = `${path}.clear`;
  const mine = newToken();
  try {
    createWith(clearing, mine);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Someone else is clearing it (or died doing so: that is cleared the same way).
    const other = readLock(clearing);
    if (other && stale(clearing, other)) removeIfHolds(clearing, other.token);
    return;
  }
  try {
    removeIfHolds(path, token);
  } finally {
    removeIfHolds(clearing, mine);
  }
}

/**
 * Takes the lock at `path`, waiting up to `waitMs` for its holder (then LockBusyError);
 * returns its release.
 */
export function lockFile(path: string, waitMs: number): () => void {
  const token = newToken();
  // (A monotonic clock: a wall-clock step doesn't stretch the wait.)
  const deadline = performance.now() + waitMs;
  let nextCheck = 0;
  for (;;) {
    try {
      createWith(path, token);
      return () => removeIfHolds(path, token);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // (Checked every quarter second: it writes a file to tell the time on disk.)
    const held = performance.now() >= nextCheck ? readLock(path) : null;
    if (held) {
      nextCheck = performance.now() + 250;
      if (stale(path, held)) clearStale(path, held.token);
    }
    if (performance.now() > deadline) throw new LockBusyError(path);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}
