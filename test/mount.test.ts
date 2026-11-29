import { afterEach, describe, expect, it, vi } from 'vitest';
import { findFstabEntry, isMounted, MountError, PhotoMount } from '../src/server/folders/mount.js';
import { silentLog } from './helpers.js';

// Docker bindet den leeren Einhängepunkt ein – das ist selbst schon ein Mount.
const BASE = '22 1 0:21 / / rw,relatime - overlay overlay rw\n34 22 8:1 /srv/photos /srv/photos rw - ext4 /dev/sda1 rw\n';
const MOUNTED = `${BASE}35 34 0:42 / /srv/photos ro,relatime - cifs //nas/Fotos ro\n`;
const FSTAB = '# Kommentar\nUUID=abc / ext4 defaults 0 1\n//nas/Fotos  /srv/photos  cifs  ro,users,noauto,credentials=/etc/x 0 0\n';
const fstab = async () => FSTAB;
const ENTRY = { source: '//nas/Fotos', fsType: 'cifs' };

/** Simuliert mount/umount gegen eine veränderliche mountinfo. */
function fakeSystem(initiallyMounted = false) {
  let mounted = initiallyMounted;
  const calls: string[] = [];
  const run = vi.fn(async (cmd: 'mount' | 'umount', args: string[]) => {
    calls.push(`${cmd} ${args.join(' ')}`);
    mounted = cmd === 'mount';
  });
  return { calls, run, mountinfo: async () => (mounted ? MOUNTED : BASE), isMounted: () => mounted };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('fstab und mountinfo', () => {
  it('findet den fstab-Eintrag zum Pfad', () => {
    expect(findFstabEntry(FSTAB, '/srv/photos/')).toEqual(ENTRY);
    expect(findFstabEntry(FSTAB, '/srv')).toBeUndefined();
    expect(findFstabEntry('//nas/a\\040b /mnt/mein\\040Ordner cifs ro 0 0', '/mnt/mein Ordner')).toEqual({ source: '//nas/a b', fsType: 'cifs' });
  });

  it('erkennt das eingehängte Laufwerk, nicht aber den Bind-Mount darunter', () => {
    expect(isMounted(MOUNTED, '/srv/photos', ENTRY)).toBe(true);
    expect(isMounted(BASE, '/srv/photos', ENTRY)).toBe(false);
    expect(isMounted(MOUNTED, '/srv', ENTRY)).toBe(false);
    const escaped = `${BASE}36 22 0:43 / /mnt/mein\\040Ordner rw - cifs //nas/x rw\n`;
    expect(isMounted(escaped, '/mnt/mein Ordner', { source: '//nas/x', fsType: 'cifs' })).toBe(true);
  });
});

describe('PhotoMount', () => {
  it('führt ohne PHOTOS_MOUNT nur die Funktion aus', async () => {
    const sys = fakeSystem();
    const mount = new PhotoMount(undefined, silentLog, sys.run, sys.mountinfo);
    expect(await mount.use(async () => 42)).toBe(42);
    expect(sys.calls).toEqual([]);
  });

  it('hängt bei Bedarf einmal ein und nach Leerlauf wieder aus', async () => {
    vi.useFakeTimers();
    const sys = fakeSystem();
    const mount = new PhotoMount('/srv/photos', silentLog, sys.run, sys.mountinfo, 1000, fstab);
    await Promise.all([mount.use(async () => 1), mount.use(async () => 2)]);
    expect(sys.calls).toEqual(['mount /srv/photos']);

    // Neuer Zugriff in der Leerlaufzeit: kein Aushängen, kein zweites Einhängen.
    await vi.advanceTimersByTimeAsync(500);
    await mount.use(async () => 3);
    await vi.advanceTimersByTimeAsync(500);
    expect(sys.isMounted()).toBe(true);

    await vi.advanceTimersByTimeAsync(600);
    expect(sys.calls).toEqual(['mount /srv/photos', 'umount /srv/photos']);
  });

  it('hängt während eines langen Zugriffs nicht aus', async () => {
    vi.useFakeTimers();
    const sys = fakeSystem();
    const mount = new PhotoMount('/srv/photos', silentLog, sys.run, sys.mountinfo, 1000, fstab);
    let finish!: () => void;
    const long = mount.use(() => new Promise<void>((r) => (finish = r)));
    await mount.use(async () => {});
    await vi.advanceTimersByTimeAsync(5000);
    expect(sys.isMounted()).toBe(true);
    finish();
    await long;
    await vi.advanceTimersByTimeAsync(1000);
    expect(sys.isMounted()).toBe(false);
  });

  it('lässt ein schon vorhandenes Mount in Ruhe', async () => {
    vi.useFakeTimers();
    const sys = fakeSystem(true);
    const mount = new PhotoMount('/srv/photos', silentLog, sys.run, sys.mountinfo, 1000, fstab);
    await mount.use(async () => {});
    await vi.advanceTimersByTimeAsync(2000);
    await mount.close();
    expect(sys.calls).toEqual([]);
  });

  it('meldet fehlgeschlagenes Einhängen und ruft die Funktion nicht auf', async () => {
    const run = vi.fn(async () => {
      throw new Error('mount error(113): could not connect to 192.0.2.10');
    });
    const mount = new PhotoMount('/srv/photos', silentLog, run, async () => BASE, 1000, fstab);
    const fn = vi.fn(async () => {});
    await expect(mount.use(fn)).rejects.toThrow(MountError);
    await expect(mount.use(fn)).rejects.toThrow(/konnte nicht eingehängt werden: mount error\(113\)/);
    expect(fn).not.toHaveBeenCalled();
  });

  it('meldet einen fehlenden fstab-Eintrag', async () => {
    const sys = fakeSystem();
    const mount = new PhotoMount('/mnt/fehlt', silentLog, sys.run, sys.mountinfo, 1000, fstab);
    await expect(mount.use(async () => {})).rejects.toThrow(/kein Eintrag für \/mnt\/fehlt in \/etc\/fstab/);
    expect(sys.calls).toEqual([]);
  });

  it('hängt beim Beenden sofort aus', async () => {
    const sys = fakeSystem();
    const mount = new PhotoMount('/srv/photos', silentLog, sys.run, sys.mountinfo, 60_000, fstab);
    await mount.use(async () => {});
    await mount.close();
    expect(sys.calls).toEqual(['mount /srv/photos', 'umount /srv/photos']);
  });
});
