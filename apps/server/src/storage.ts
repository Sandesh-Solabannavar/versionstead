import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  decodeMonitoringSnapshot,
  type Finding,
  type MonitoringSnapshot,
} from "@versionstead/contracts/monitoring";
import { DATABASE_FILE, StartupFailure } from "./runtime.ts";

const CURRENT_SCHEMA_VERSION = 2;
// Truncate the WAL file to at most 32 MiB after a checkpoint on long-running background coordinators.
const WAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;

export interface DatabaseHealth {
  exists: boolean;
  /** False when the database file exists but could not be opened (e.g., permissions or directory). */
  readable: boolean;
  integrityOk: boolean;
  schemaVersion: number;
  pageCount: number;
  freelistCount: number;
  pageSize: number;
  sizeBytes: number;
  reclaimableBytes: number;
}

export type StoredMonitoring = {
  snapshot: MonitoringSnapshot;
  due: Record<string, number>;
  notified: string[];
};

/** Cached public-source documents (endoflife.date products, deps.dev release facts), kept beside the snapshot. */
export type SourceStore = {
  /** The copy and when it was fetched; null when there is none or it cannot be read back. */
  readSource(key: string): { value: unknown; fetchedAt: string } | null;
  /** `fetchedAt` is an ISO 8601 UTC time (`toISOString()`), which pruning sorts as text. */
  writeSource(key: string, value: unknown, fetchedAt: string): void;
  /** Writes multiple cache entries in one transaction when supported. */
  writeSources?(entries: readonly { key: string; value: unknown; fetchedAt: string }[]): void;
  /** Keeps the newest `keep` entries whose key starts with `prefix`. */
  pruneSources(prefix: string, keep: number): void;
};

// The JSON of each stored row: everything but projects and findings, each project, and the
// findings of each subject.
type Rows = { meta: string; projects: Map<string, string>; findings: Map<string, string> };

const invalid = (record: string, cause?: unknown) =>
  new StartupFailure(`The monitoring database contains an invalid ${record}.`, { cause });
const parse = (value: unknown, record: string): unknown => {
  try {
    return JSON.parse(String(value));
  } catch (cause) {
    throw invalid(record, cause);
  }
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
// SQLITE_CORRUPT and SQLITE_NOTADB, extended codes included: the owner's next step is a fixed one.
export const isDamaged = (error: unknown) =>
  isObject(error) &&
  typeof error.errcode === "number" &&
  ((error.errcode & 0xff) === 11 || (error.errcode & 0xff) === 26);
/** The owner's ways out of a damaged database. The only backups are the ones they made. */
export const damagedFix =
  "run versionstead restore FILE with a backup made by versionstead backup, or move the database aside to start fresh.";
/** Damage found while running: the app keeps its state in memory but saves nothing until restarted. */
export const damagedWhileRunning = `The monitoring database is damaged, so changes are not being saved. Quit Versionstead, then ${damagedFix}`;
const damaged = (error: unknown) =>
  isDamaged(error)
    ? new StartupFailure(`The monitoring database is damaged. To fix it, ${damagedFix}`, {
        cause: error,
      })
    : error;

function validated(snapshot: unknown, due: unknown, notified: unknown): StoredMonitoring {
  let decoded;
  try {
    decoded = decodeMonitoringSnapshot(snapshot);
  } catch (cause) {
    throw invalid("monitoring snapshot", cause);
  }
  if (
    !isObject(due) ||
    Object.values(due).some((v) => typeof v !== "number" || !Number.isFinite(v)) ||
    !Array.isArray(notified) ||
    notified.some((v) => typeof v !== "string")
  ) {
    throw invalid("schedule state");
  }
  return { snapshot: decoded, due: due as Record<string, number>, notified: notified as string[] };
}

function rows({
  snapshot: { projects, findings, ...meta },
  due,
  notified,
}: StoredMonitoring): Rows {
  const subjects = new Map<string, Finding[]>();
  for (const finding of findings) {
    const group = subjects.get(finding.subjectId);
    if (group) group.push(finding);
    else subjects.set(finding.subjectId, [finding]);
  }
  return {
    meta: JSON.stringify({ snapshot: meta, due, notified }),
    projects: new Map(projects.map((project) => [project.id, JSON.stringify(project)])),
    findings: new Map([...subjects].map(([id, group]) => [id, JSON.stringify(group)])),
  };
}

export class MonitoringStorage implements SourceStore {
  private readonly database: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private sourceTableReady = false;
  private applicationTableReady = false;
  private peerSnapshotsTableReady = false;
  // What each row holds, so a write replaces only the rows whose JSON changed.
  private written: Rows | null = null;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.database = new DatabaseSync(join(dataDir, DATABASE_FILE), { timeout: 5000 });
    try {
      const version = Number(this.database.prepare("PRAGMA user_version").get()?.user_version ?? 0);
      if (version < 0 || version > CURRENT_SCHEMA_VERSION)
        throw new StartupFailure("The monitoring database needs a newer Versionstead version.");
      // Keep synchronous=FULL so security-sensitive commits (e.g., peer revocation) survive power loss.
      this.database.exec(
        `PRAGMA journal_mode=WAL;
         PRAGMA foreign_keys=ON;
         PRAGMA synchronous=FULL;
         PRAGMA checkpoint_fullfsync=ON;
         PRAGMA journal_size_limit=${WAL_SIZE_LIMIT_BYTES};
         PRAGMA temp_store=MEMORY;`,
      );
      // Take a pre-migration backup once before upgrading any older schema version.
      if (version > 0 && version < CURRENT_SCHEMA_VERSION) {
        const backup = join(dataDir, `monitoring.v${version}-backup.sqlite`);
        if (!existsSync(backup)) {
          // Written aside and renamed, so a crash part-way never leaves a partial backup in place.
          rmSync(`${backup}.tmp`, { force: true });
          this.database.prepare("VACUUM INTO ?").run(`${backup}.tmp`);
          renameSync(`${backup}.tmp`, backup);
        }
      }
      if (version !== CURRENT_SCHEMA_VERSION)
        this.transaction(() => {
          const old =
            version === 1
              ? this.database
                  .prepare("SELECT snapshot, due, notified FROM monitoring_state WHERE id=1")
                  .get()
              : undefined;
          const stored =
            old &&
            validated(
              parse(old.snapshot, "monitoring snapshot"),
              parse(old.due, "schedule state"),
              parse(old.notified, "schedule state"),
            );
          this.database.exec(`
            CREATE TABLE monitoring_meta (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
            CREATE TABLE monitoring_projects (id TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE monitoring_findings (subject_id TEXT PRIMARY KEY, value TEXT NOT NULL);`);
          if (stored) this.save(rows(stored));
          this.database.exec(`PRAGMA user_version=${CURRENT_SCHEMA_VERSION}`);
          if (version === 1) this.database.exec("DROP TABLE monitoring_state");
        });
    } catch (error) {
      this.database.close();
      throw damaged(error);
    }
  }

  private stmt(sql: string): StatementSync {
    let cached = this.statements.get(sql);
    if (!cached) {
      cached = this.database.prepare(sql);
      this.statements.set(sql, cached);
    }
    return cached;
  }

  read(): StoredMonitoring | null {
    try {
      return this.readRows();
    } catch (error) {
      throw damaged(error);
    }
  }

  private readRows(): StoredMonitoring | null {
    const meta = this.database.prepare("SELECT value FROM monitoring_meta WHERE id=1").get();
    const projects = this.database
      .prepare("SELECT id, value FROM monitoring_projects ORDER BY rowid")
      .all()
      .map(({ id, value }) => {
        const project = parse(value, "project record");
        if (!isObject(project) || project.id !== id) throw invalid("project record");
        return project;
      });
    // Findings return grouped by subject; every reader groups them by subject anyway.
    const findings = this.database
      .prepare("SELECT subject_id, value FROM monitoring_findings ORDER BY rowid")
      .all()
      .flatMap(({ subject_id, value }) => {
        const group = parse(value, "findings record");
        if (!Array.isArray(group) || group.some((f) => !isObject(f) || f.subjectId !== subject_id))
          throw invalid("findings record");
        return group as unknown[];
      });
    // Rows without their meta row are damage, never an empty database to start over in.
    if (!meta && !projects.length && !findings.length) return null;
    const state = meta && parse(meta.value, "monitoring state record");
    if (!isObject(state) || !isObject(state.snapshot)) throw invalid("monitoring state record");
    const stored = validated({ ...state.snapshot, projects, findings }, state.due, state.notified);
    this.written = rows(stored);
    return stored;
  }

  private applicationTable() {
    if (!this.applicationTableReady) {
      this.database.exec(
        "CREATE TABLE IF NOT EXISTS application_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)",
      );
      this.applicationTableReady = true;
    }
    return this.database;
  }

  readApplication(): unknown {
    try {
      this.applicationTable();
      const row = this.stmt("SELECT value FROM application_state WHERE id=1").get();
      return row ? parse(row.value, "application state") : null;
    } catch (error) {
      throw damaged(error);
    }
  }

  /**
   * Copies the application record, exactly as stored, to a table nothing reads, so that starting
   * without a record that could not be read never destroys it. A restore by hand, or a build that
   * can read it, still has it.
   */
  setAsideApplication(at: string) {
    this.applicationTable().exec(
      "CREATE TABLE IF NOT EXISTS application_state_unreadable (set_aside_at TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    this.stmt(
      "INSERT OR REPLACE INTO application_state_unreadable(set_aside_at,value) SELECT ?, value FROM application_state WHERE id=1",
    ).run(at);
  }

  writeApplication(
    value: unknown,
    peerSnapshots?: {
      write: readonly { id: string; digest: string; snapshot: MonitoringSnapshot }[];
      activeIds: readonly string[];
    },
  ) {
    this.applicationTable();
    if (!peerSnapshots) {
      this.stmt(
        "INSERT INTO application_state(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      ).run(JSON.stringify(value));
      return;
    }
    this.peerSnapshots();
    // Commit application_state, peer_snapshots upserts, and pruning in one atomic transaction so
    // an interrupted migration or write failure can never clear inline snapshots without saving rows.
    this.transaction(() => {
      this.stmt(
        "INSERT INTO application_state(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      ).run(JSON.stringify(value));
      const upsert = this.stmt(
        "INSERT INTO peer_snapshots(computer_id,digest,value) VALUES(?,?,?) ON CONFLICT(computer_id) DO UPDATE SET digest=excluded.digest,value=excluded.value",
      );
      for (const item of peerSnapshots.write) {
        upsert.run(item.id, item.digest, JSON.stringify(item.snapshot));
      }
      this.stmt(
        "DELETE FROM peer_snapshots WHERE computer_id NOT IN (SELECT value FROM json_each(?))",
      ).run(JSON.stringify(peerSnapshots.activeIds));
    });
  }

  // Writes the rows whose JSON changed and deletes removed subjects, all in one transaction.
  // ponytail: every write serializes all subjects to compare (~0.1 s at 50 projects x 2,000
  // dependencies) and rewrites the whole shared row, which grows with pending notifications;
  // give notifications their own rows or skip unchanged subjects if either measurably matters.
  write(state: StoredMonitoring) {
    const next = rows(state);
    this.transaction(() => this.save(next));
    this.written = next;
  }

  private peerSnapshots() {
    if (!this.peerSnapshotsTableReady) {
      this.database.exec(
        "CREATE TABLE IF NOT EXISTS peer_snapshots (computer_id TEXT PRIMARY KEY, digest TEXT NOT NULL, value TEXT NOT NULL)",
      );
      this.peerSnapshotsTableReady = true;
    }
    return this.database;
  }

  readPeerSnapshot(computerId: string): { digest: string; snapshot: MonitoringSnapshot } | null {
    this.peerSnapshots();
    const row = this.stmt("SELECT digest, value FROM peer_snapshots WHERE computer_id=?").get(
      computerId,
    );
    if (!row) return null;
    try {
      return {
        digest: String(row.digest),
        snapshot: decodeMonitoringSnapshot(JSON.parse(String(row.value))),
      };
    } catch {
      return null;
    }
  }

  // ponytail: public-source documents share one key/value table created on first use; it is not part
  // of the snapshot, so writing it never advances the revision. Split it when a source needs queries.
  private sources() {
    if (!this.sourceTableReady) {
      this.database.exec(
        "CREATE TABLE IF NOT EXISTS source_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, fetched_at TEXT NOT NULL)",
      );
      this.sourceTableReady = true;
    }
    return this.database;
  }

  readSource(key: string) {
    this.sources();
    const row = this.stmt("SELECT value, fetched_at FROM source_cache WHERE key=?").get(key);
    // A copy that cannot be read back is no copy; its source is asked again. That includes a fetch
    // time that does not parse, which could never compare as old and so would read as fresh.
    if (!row || Number.isNaN(Date.parse(String(row.fetched_at)))) return null;
    try {
      return { value: JSON.parse(String(row.value)) as unknown, fetchedAt: String(row.fetched_at) };
    } catch {
      return null;
    }
  }

  writeSource(key: string, value: unknown, fetchedAt: string) {
    this.sources();
    this.stmt(
      "INSERT INTO source_cache(key,value,fetched_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,fetched_at=excluded.fetched_at",
    ).run(key, JSON.stringify(value), fetchedAt);
  }

  writeSources(entries: readonly { key: string; value: unknown; fetchedAt: string }[]) {
    if (!entries.length) return;
    this.sources();
    const upsert = this.stmt(
      "INSERT INTO source_cache(key,value,fetched_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,fetched_at=excluded.fetched_at",
    );
    this.transaction(() => {
      for (const entry of entries)
        upsert.run(entry.key, JSON.stringify(entry.value), entry.fetchedAt);
    });
  }

  pruneSources(prefix: string, keep: number) {
    this.sources();
    const lastCode = prefix.length > 0 ? prefix.charCodeAt(prefix.length - 1) : -1;
    // Use an indexable primary-key range query when the prefix's last code unit can be incremented.
    if (lastCode >= 0 && lastCode < 0xffff) {
      const upper = `${prefix.slice(0, -1)}${String.fromCharCode(lastCode + 1)}`;
      this.stmt(
        "DELETE FROM source_cache WHERE key >= ?1 AND key < ?2 AND key NOT IN (SELECT key FROM source_cache WHERE key >= ?1 AND key < ?2 ORDER BY fetched_at DESC, key DESC LIMIT ?3)",
      ).run(prefix, upper, keep);
      return;
    }
    this.stmt(
      "DELETE FROM source_cache WHERE substr(key,1,length(?1))=?1 AND key NOT IN (SELECT key FROM source_cache WHERE substr(key,1,length(?1))=?1 ORDER BY fetched_at DESC, key DESC LIMIT ?2)",
    ).run(prefix, keep);
  }

  /** Moves everything in the write-ahead log into the database file, so the file alone is complete. */
  checkpoint() {
    this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  close() {
    this.statements.clear();
    this.database.close();
  }

  private save(next: Rows) {
    if (next.meta !== this.written?.meta)
      this.stmt(
        "INSERT INTO monitoring_meta(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      ).run(next.meta);
    for (const [table, key, values, written] of [
      ["monitoring_projects", "id", next.projects, this.written?.projects],
      ["monitoring_findings", "subject_id", next.findings, this.written?.findings],
    ] as const) {
      const upsert = this.stmt(
        `INSERT INTO ${table}(${key},value) VALUES(?,?) ON CONFLICT(${key}) DO UPDATE SET value=excluded.value`,
      );
      for (const [id, value] of values) if (written?.get(id) !== value) upsert.run(id, value);
      this.stmt(`DELETE FROM ${table} WHERE ${key} NOT IN (SELECT value FROM json_each(?))`).run(
        JSON.stringify([...values.keys()]),
      );
    }
  }

  private transaction(run: () => void) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      run();
      this.database.exec("COMMIT");
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

/** Inspects SQLite integrity, schema version, and reclaimable space without mutating the database. */
export function inspectDatabase(dataDir: string): DatabaseHealth {
  const file = join(dataDir, DATABASE_FILE);
  if (!existsSync(file)) {
    return {
      exists: false,
      readable: true,
      integrityOk: true,
      schemaVersion: 0,
      pageCount: 0,
      freelistCount: 0,
      pageSize: 0,
      sizeBytes: 0,
      reclaimableBytes: 0,
    };
  }
  let sizeBytes = 0;
  let database: DatabaseSync | null = null;
  try {
    const info = statSync(file);
    if (!info.isFile()) {
      return {
        exists: true,
        readable: false,
        integrityOk: false,
        schemaVersion: 0,
        pageCount: 0,
        freelistCount: 0,
        pageSize: 0,
        sizeBytes: 0,
        reclaimableBytes: 0,
      };
    }
    sizeBytes = info.size;
    database = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    const check = database.prepare("PRAGMA quick_check").get();
    const integrityOk = check?.quick_check === "ok";
    const schemaVersion = Number(database.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    const pageCount = Number(database.prepare("PRAGMA page_count").get()?.page_count ?? 0);
    const freelistCount = Number(
      database.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0,
    );
    const pageSize = Number(database.prepare("PRAGMA page_size").get()?.page_size ?? 0);
    return {
      exists: true,
      readable: true,
      integrityOk,
      schemaVersion,
      pageCount,
      freelistCount,
      pageSize,
      // Pages still in the write-ahead log are not in the file yet.
      sizeBytes: Math.max(sizeBytes, pageCount * pageSize),
      reclaimableBytes: freelistCount * pageSize,
    };
  } catch (error) {
    // Distinguish corruption (opened and rejected by SQLite) from permission/path open errors.
    const readable = isDamaged(error);
    return {
      exists: true,
      readable,
      integrityOk: false,
      schemaVersion: 0,
      pageCount: 0,
      freelistCount: 0,
      pageSize: 0,
      sizeBytes,
      reclaimableBytes: 0,
    };
  } finally {
    database?.close();
  }
}

/** Writes a consistent copy of the database to `file`, also while a coordinator is writing to it. */
export function backupDatabase(dataDir: string, file: string) {
  const database = new DatabaseSync(join(dataDir, DATABASE_FILE), {
    readOnly: true,
    timeout: 5000,
  });
  try {
    // Written aside and renamed, so a crash part-way never leaves a partial backup under the name.
    rmSync(`${file}.tmp`, { force: true });
    database.prepare("VACUUM INTO ?").run(`${file}.tmp`);
    // It holds folder paths and findings, and on Windows the protected credentials.
    chmodSync(`${file}.tmp`, 0o600);
    renameSync(`${file}.tmp`, file);
  } finally {
    database.close();
    rmSync(`${file}.tmp`, { force: true });
  }
}

// This PC's application state, read without changing or creating the database.
function currentApplication(dataDir: string): unknown {
  let database: DatabaseSync | null = null;
  try {
    database = new DatabaseSync(join(dataDir, DATABASE_FILE), { readOnly: true, timeout: 5000 });
    const row = database.prepare("SELECT value FROM application_state WHERE id=1").get();
    return row ? JSON.parse(String(row.value)) : null;
  } catch {
    return null;
  } finally {
    database?.close();
  }
}

/**
 * Replaces the database with a checked copy of `file`; the caller holds the coordinator lock.
 * The copy is opened, migrated and read like the real one first, so a file that would not start
 * changes nothing. Returns the device name the backup carried and the name the previous database
 * was kept under (`stamp` makes it unique), or null when there was none. `application` decides
 * what the backup's application state keeps, given this PC's current one (null when unreadable).
 */
export function restoreDatabase(
  dataDir: string,
  file: string,
  label: string,
  stamp: string,
  application: (backup: unknown, current: unknown) => unknown,
) {
  const work = join(dataDir, "restore.tmp");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { mode: 0o700 });
  try {
    copyFileSync(file, join(work, DATABASE_FILE));
    const storage = new MonitoringStorage(work);
    let from: string;
    try {
      const stored = storage.read();
      if (!stored) throw new Error("The file holds no monitoring data.");
      from = stored.snapshot.device.label;
      // ponytail: a restore on another PC keeps the backup's device identity under this PC's
      // name (a move, not a copy); give the copy a new identity if two PCs must share one backup.
      if (from !== label)
        storage.write({
          ...stored,
          snapshot: { ...stored.snapshot, device: { ...stored.snapshot.device, label } },
        });
      const saved = storage.readApplication();
      if (saved !== null) storage.writeApplication(application(saved, currentApplication(dataDir)));
      storage.checkpoint();
    } finally {
      storage.close();
    }
    const current = join(dataDir, DATABASE_FILE);
    const previous = existsSync(current) ? `monitoring.before-restore-${stamp}.sqlite` : null;
    // The write-ahead files belong to the database they sit beside, so they move or go with it.
    for (const suffix of ["", "-wal", "-shm"])
      if (previous && existsSync(current + suffix))
        renameSync(current + suffix, join(dataDir, previous + suffix));
      else rmSync(current + suffix, { force: true });
    renameSync(join(work, DATABASE_FILE), current);
    return { from, previous };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Runs WAL checkpoint + VACUUM offline (caller must hold the coordinator lock) and returns updated health. */
export function compactDatabase(dataDir: string): DatabaseHealth {
  const file = join(dataDir, DATABASE_FILE);
  if (!existsSync(file)) return inspectDatabase(dataDir);
  const database = new DatabaseSync(file, { timeout: 5000 });
  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
  } finally {
    database.close();
  }
  return inspectDatabase(dataDir);
}
