import {
  constants,
  closeSync,
  fsyncSync,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import type { TwitchIdentity } from './token-store.js';

const recordSchema = z.tuple([
  z.literal(1),
  z.uuid(),
  z.enum(['blocked', 'active', 'refreshing', 'reauthorize']),
]);
type RecordBody = z.infer<typeof recordSchema>;
type RecordKind = 'guard' | 'sentinel';
export type GuardState =
  | { state: 'missing' | 'unverified' }
  | { state: RecordBody[2]; generation: string };

/** Injectable durability boundaries for targeted crash/failure simulations. */
export interface GuardFiles {
  read(path: string): string;
  durableReplace(dir: string, name: string, value: string): void;
  syncDirectory(dir: string): void;
}

/** Linux protected-directory file IO. Both file and rename durability are required. */
export const durableGuardFiles: GuardFiles = {
  read(path) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 4096 || (info.mode & 0o077) !== 0) throw new Error();
      return readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  },
  durableReplace(dir, name, value) {
    const temp = join(dir, `.${name}.${randomUUID()}`);
    try {
      const fd = openSync(temp, 'wx', 0o600);
      try {
        writeFileSync(fd, value, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, join(dir, name));
      durableGuardFiles.syncDirectory(dir);
    } finally {
      rmSync(temp, { force: true });
    }
  },
  syncDirectory(dir) {
    const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
};

/** An authenticated pair outside the database restore set. Call mutators under credential exclusion. */
export class CredentialGuard {
  private readonly macKey: Buffer;
  private ambiguousWrite = false;
  private readonly context: string;

  constructor(
    private readonly dir: string,
    key: Uint8Array,
    identity: TwitchIdentity,
    private readonly files: GuardFiles = durableGuardFiles,
  ) {
    if (key.byteLength !== 32) throw new Error('Invalid Twitch guard key configuration');
    this.context = JSON.stringify([identity.clientId, identity.broadcasterId]);
    this.macKey = Buffer.from(
      hkdfSync('sha256', key, Buffer.alloc(0), 'gremlinbot:twitch:credential-guard:v1', 32),
    );
  }

  private name(kind: RecordKind): string {
    return `twitch-credential-${kind}.json`;
  }

  private mac(kind: RecordKind, body: RecordBody): Buffer {
    return createHmac('sha256', this.macKey)
      .update(JSON.stringify([this.context, kind, body]))
      .digest();
  }

  private read(kind: RecordKind): RecordBody | undefined {
    let text: string;
    try {
      text = this.files.read(join(this.dir, this.name(kind)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const [body, tag] = z
      .tuple([recordSchema, z.string().regex(/^[0-9a-f]{64}$/)])
      .parse(JSON.parse(text));
    if (!timingSafeEqual(this.mac(kind, body), Buffer.from(tag, 'hex'))) throw new Error();
    return body;
  }

  /** Ordinary startup and reconnect never initialize absent or ambiguous evidence. */
  inspect(): GuardState {
    if (this.ambiguousWrite) return { state: 'unverified' };
    try {
      const guard = this.read('guard');
      const sentinel = this.read('sentinel');
      if (guard === undefined && sentinel === undefined) return { state: 'missing' };
      if (
        guard === undefined ||
        sentinel === undefined ||
        guard[1] !== sentinel[1] ||
        guard[2] !== sentinel[2]
      ) {
        return { state: 'unverified' };
      }
      // A new process re-establishes directory durability before trusting a matching pair.
      this.files.syncDirectory(this.dir);
      return { state: guard[2], generation: guard[1] };
    } catch {
      return { state: 'unverified' };
    }
  }

  /** Begin a fresh grant, with provider work still blocked until a verified pair is persisted. */
  stageGrant(): string {
    const generation = randomUUID();
    this.commit(generation, 'blocked');
    return generation;
  }

  /** Activate only the staged generation after the token pair is committed. */
  activate(generation: string): void {
    const current = this.inspect();
    if (current.state !== 'blocked' || current.generation !== generation)
      throw new Error('Twitch credential guard is unverified');
    this.commit(generation, 'active');
  }

  /** Commit a new blocked generation before remote revocation invalidates the previous pair. */
  block(): string {
    const generation = randomUUID();
    this.commit(generation, 'blocked');
    return generation;
  }

  /** Fence the old pair before a provider refresh can spend it. */
  beginRefresh(generation: string): void {
    this.transition(generation, 'active', 'refreshing');
  }

  /** Reopen a completed or definitely unspent refresh attempt. */
  finishRefresh(generation: string): void {
    this.transition(generation, 'refreshing', 'active');
  }

  /** Persist a terminal denial. Neither restart nor a database restore clears it. */
  requireReauthorization(generation: string, expected: 'active' | 'refreshing'): void {
    this.transition(generation, expected, 'reauthorize');
  }

  private transition(generation: string, expected: RecordBody[2], next: RecordBody[2]): void {
    const current = this.inspect();
    if (current.state !== expected || current.generation !== generation) {
      throw new Error('Twitch credential guard changed');
    }
    this.commit(generation, next);
  }

  /** Re-sign an already authorized generation during an exclusive key rotation. */
  reauthenticate(previous: CredentialGuard, generation: string): void {
    const current = previous.inspect();
    if (
      previous.dir !== this.dir ||
      previous.context !== this.context ||
      current.state !== 'active' ||
      current.generation !== generation
    ) {
      throw new Error('Twitch guard rotation does not match the active grant');
    }
    this.commit(generation, 'active');
  }

  private commit(generation: string, state: RecordBody[2]): void {
    const body: RecordBody = [1, generation, state];
    this.ambiguousWrite = true;
    try {
      for (const kind of ['guard', 'sentinel'] as const) {
        this.files.durableReplace(
          this.dir,
          this.name(kind),
          JSON.stringify([body, this.mac(kind, body).toString('hex')]),
        );
      }
      for (const kind of ['guard', 'sentinel'] as const) {
        const persisted = this.read(kind);
        if (persisted?.[1] !== generation || persisted[2] !== state) throw new Error();
      }
      this.ambiguousWrite = false;
    } catch {
      throw new Error('Twitch credential guard durability could not be verified');
    }
  }
}
