import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '../log.js';

/** Nach so viel Leerlauf wird das Netzlaufwerk wieder ausgehängt. */
export const UNMOUNT_IDLE_MS = 60_000;
const COMMAND_TIMEOUT_MS = 30_000;

export class MountError extends Error {}

/** Führt mount/umount aus; in Tests ersetzbar. */
export type CommandRunner = (cmd: 'mount' | 'umount', args: string[]) => Promise<void>;

/** Dekodiert die Oktal-Escapes in /proc/self/mountinfo (z. B. `\040` für Leerzeichen). */
function unescapeMountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

export interface FstabEntry {
  source: string;
  fsType: string;
}

/** Eintrag für `target` aus /etc/fstab. Reine Funktion für Tests. */
export function findFstabEntry(fstab: string, target: string): FstabEntry | undefined {
  const wanted = path.resolve(target);
  for (const raw of fstab.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [source, mountPoint, fsType] = line.split(/\s+/);
    if (source && mountPoint && fsType && path.resolve(unescapeMountPath(mountPoint)) === wanted) {
      return { source: unescapeMountPath(source), fsType };
    }
  }
  return undefined;
}

/**
 * Ist an `target` das Laufwerk aus der fstab eingehängt? Ein Bind-Mount des
 * leeren Einhängepunkts (Docker) zählt nicht: Quelle oder Typ müssen passen.
 * Reine Funktion für Tests.
 */
export function isMounted(mountinfo: string, target: string, entry: FstabEntry): boolean {
  const wanted = path.resolve(target);
  return mountinfo.split('\n').some((line) => {
    const [before, after] = line.split(' - ');
    const mountPoint = before?.split(' ')[4];
    if (!mountPoint || !after || unescapeMountPath(mountPoint) !== wanted) return false;
    const [fsType, source] = after.split(' ');
    return (source !== undefined && unescapeMountPath(source) === entry.source) || fsType === entry.fsType;
  });
}

const defaultRunner: CommandRunner = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: COMMAND_TIMEOUT_MS }, (err, _stdout, stderr) => {
      if (!err) return resolve();
      // Erste Zeile reicht („mount error(115): …“), der Rest ist ein Verweis auf die Manpage.
      const detail = String(stderr).trim().split('\n')[0] || err.message;
      reject(new Error(detail));
    });
  });

const readMountinfo = () => fs.readFile('/proc/self/mountinfo', 'utf8');
const readFstab = () => fs.readFile('/etc/fstab', 'utf8');

/**
 * Hängt das Netzlaufwerk (PHOTOS_MOUNT) nur ein, solange es gebraucht wird:
 * `mount <pfad>` vor dem Zugriff, `umount <pfad>` nach UNMOUNT_IDLE_MS Leerlauf.
 * Die Details (Quelle, Optionen, Zugangsdaten) stehen in /etc/fstab. Ohne
 * PHOTOS_MOUNT führt `use()` die Funktion einfach aus.
 */
export class PhotoMount {
  private users = 0;
  private mounting?: Promise<void>;
  /** Nur selbst eingehängte Laufwerke werden wieder ausgehängt. */
  private mountedByUs = false;
  private idleTimer?: NodeJS.Timeout;

  constructor(
    readonly mountPath: string | undefined,
    private log: Logger,
    private run: CommandRunner = defaultRunner,
    private mountinfo: () => Promise<string> = readMountinfo,
    private idleMs = UNMOUNT_IDLE_MS,
    private fstab: () => Promise<string> = readFstab,
  ) {}

  /** `fn` mit eingehängtem Netzlaufwerk ausführen. */
  async use<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.mountPath) return fn();
    this.users += 1;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    try {
      await this.ensureMounted();
      return await fn();
    } finally {
      this.users -= 1;
      if (this.users === 0 && this.mountedByUs) this.scheduleUnmount();
    }
  }

  /** Beim Beenden: selbst eingehängtes Laufwerk sofort aushängen. */
  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.users === 0) await this.unmount();
  }

  private ensureMounted(): Promise<void> {
    this.mounting ??= this.doMount().finally(() => {
      this.mounting = undefined;
    });
    return this.mounting;
  }

  /** Prüft, ob das fstab-Laufwerk eingehängt ist. */
  private async mounted(): Promise<boolean> {
    const target = this.mountPath!;
    const entry = findFstabEntry(await this.fstab().catch(() => ''), target);
    if (!entry) throw new MountError(`PHOTOS_MOUNT: kein Eintrag für ${target} in /etc/fstab`);
    return isMounted(await this.mountinfo(), target, entry);
  }

  private async doMount(): Promise<void> {
    const target = this.mountPath!;
    if (await this.mounted()) return;
    try {
      await this.run('mount', [target]);
    } catch (err) {
      throw new MountError(`Netzlaufwerk ${target} konnte nicht eingehängt werden: ${(err as Error).message}`);
    }
    this.mountedByUs = true;
    this.log.info({ path: target }, 'Netzlaufwerk eingehängt');
  }

  private scheduleUnmount(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.users === 0) void this.unmount();
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private async unmount(): Promise<void> {
    if (!this.mountedByUs || !this.mountPath) return;
    // Läuft gerade ein Einhängen, nicht dazwischenfunken.
    if (this.mounting) return;
    try {
      await this.run('umount', [this.mountPath]);
      this.mountedByUs = false;
      this.log.info({ path: this.mountPath }, 'Netzlaufwerk ausgehängt');
    } catch (err) {
      // Schon weg (z. B. von Hand ausgehängt)? Dann ist der Zustand trotzdem richtig.
      if (!(await this.mounted().catch(() => true))) {
        this.mountedByUs = false;
        return;
      }
      this.log.warn({ err, path: this.mountPath }, 'Netzlaufwerk konnte nicht ausgehängt werden');
    }
  }
}
