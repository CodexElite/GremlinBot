import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { ConfigError } from '../../core/errors.js';

export interface DashboardCleanupLocation {
  guildId: string;
  channelId: string;
  messageId: string;
}

interface DashboardCleanupFile {
  version: 1;
  locations: DashboardCleanupLocation[];
}

const FILE_NAME = 'dashboard-cleanups.json';
const SENTINEL_NAME = 'dashboard-cleanups.established';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,20}$/.test(value);
}

function locationKey(location: DashboardCleanupLocation): string {
  return `${location.guildId}:${location.channelId}:${location.messageId}`;
}

function compareLocations(left: DashboardCleanupLocation, right: DashboardCleanupLocation): number {
  const leftKey = locationKey(left);
  const rightKey = locationKey(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

/**
 * Persist dashboard copies that remain to be retired after a
 * replacement-first rebuild. This lives beside, not inside, the
 * frozen SQLite schema; the sentinel makes a missing established
 * inventory distinguishable from a never-used store.
 */
export class DashboardCleanupStore {
  private readonly filePath: string;
  private readonly sentinelPath: string;

  constructor(
    private readonly dir: string,
    private readonly syncDirectoryOverride?: () => void,
  ) {
    mkdirSync(dir, { recursive: true });
    this.filePath = join(dir, FILE_NAME);
    this.sentinelPath = join(dir, SENTINEL_NAME);
  }

  list(guildId: string): DashboardCleanupLocation[] {
    return this.read().filter((location) => location.guildId === guildId);
  }

  record(locations: readonly DashboardCleanupLocation[]): void {
    if (locations.length === 0) return;
    const current = this.read();
    const next = new Map(current.map((location) => [locationKey(location), location]));
    for (const location of locations) {
      this.assertLocation(location);
      next.set(locationKey(location), { ...location });
    }
    this.save([...next.values()].sort(compareLocations));
  }

  resolve(location: DashboardCleanupLocation): void {
    this.assertLocation(location);
    const current = this.read();
    const next = current.filter((entry) => locationKey(entry) !== locationKey(location));
    if (next.length !== current.length) this.save(next);
  }

  private assertLocation(value: DashboardCleanupLocation): void {
    if (
      !isRecord(value) ||
      !isId(value.guildId) ||
      !isId(value.channelId) ||
      !isId(value.messageId)
    ) {
      throw new ConfigError('Dashboard cleanup location is invalid; cleanup is blocked.');
    }
  }

  private read(): DashboardCleanupLocation[] {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && !existsSync(this.sentinelPath)) return [];
      throw new ConfigError(
        'Dashboard cleanup inventory is missing or unreadable; cleanup is blocked.',
      );
    }
    if (!existsSync(this.sentinelPath)) {
      throw new ConfigError(
        'Dashboard cleanup inventory has no establishment marker; cleanup is blocked.',
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ConfigError('Dashboard cleanup inventory is corrupt; cleanup is blocked.');
    }
    if (!isRecord(parsed) || parsed['version'] !== 1 || !Array.isArray(parsed['locations'])) {
      throw new ConfigError('Dashboard cleanup inventory is corrupt; cleanup is blocked.');
    }
    const locations: DashboardCleanupLocation[] = [];
    const keys = new Set<string>();
    for (const entry of parsed['locations']) {
      if (
        !isRecord(entry) ||
        !isId(entry['guildId']) ||
        !isId(entry['channelId']) ||
        !isId(entry['messageId'])
      ) {
        throw new ConfigError('Dashboard cleanup inventory is corrupt; cleanup is blocked.');
      }
      const location = {
        guildId: entry['guildId'],
        channelId: entry['channelId'],
        messageId: entry['messageId'],
      };
      const key = locationKey(location);
      if (keys.has(key)) {
        throw new ConfigError('Dashboard cleanup inventory is ambiguous; cleanup is blocked.');
      }
      keys.add(key);
      locations.push(location);
    }
    return locations.sort(compareLocations);
  }

  private save(locations: DashboardCleanupLocation[]): void {
    this.ensureSentinel();
    const payload: DashboardCleanupFile = { version: 1, locations };
    const temporaryPath = `${this.filePath}.tmp-${process.pid}`;
    let fd: number | undefined;
    try {
      fd = openSync(temporaryPath, 'w', 0o600);
      writeFileSync(fd, JSON.stringify(payload, null, 2));
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporaryPath, this.filePath);
      this.fsyncDirectory();
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      try {
        rmSync(temporaryPath, { force: true });
      } catch {
        // The write error is the signal; the live file is never guessed at.
      }
      throw new ConfigError(
        `Dashboard cleanup inventory could not be durably saved: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
    const saved = this.read();
    if (JSON.stringify(saved) !== JSON.stringify(locations)) {
      throw new ConfigError(
        'Dashboard cleanup inventory readback did not match; cleanup is blocked.',
      );
    }
  }

  private ensureSentinel(): void {
    if (existsSync(this.sentinelPath)) return;
    let fd: number;
    try {
      fd = openSync(this.sentinelPath, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
      throw new ConfigError(
        `Dashboard cleanup establishment marker could not be created: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
    try {
      writeFileSync(fd, '1\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.fsyncDirectory();
  }

  private fsyncDirectory(): void {
    if (this.syncDirectoryOverride !== undefined) {
      this.syncDirectoryOverride();
      return;
    }
    const fd = openSync(this.dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}
