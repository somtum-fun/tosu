/**
 * somtum.fun additions to tosu: TumThai / TumThai!Next support.
 *
 * TumThai is osu!lazer forked for somtum.fun, shipped as `TumThai.exe` / `TumThaiDev.exe` (plus
 * an AppImage on Linux). Since TumThai builds from a fork of ppy/osu-framework + osu!, its
 * memory layout is close enough to upstream lazer that the LazerInstance + LazerMemory readers
 * can drive it unchanged. Three things differ from vanilla lazer:
 *
 *  - the process names (Windows exe + the Linux AppImage's inner command);
 *  - the data folder names under `~/.local/share` / `%AppData%` ("TumThai", "TumThaiDev", plus
 *    the pre-2026-10-25 aliases "osu-tumthai", "osu-tumthai-dev"); these aren't used directly
 *    (the reader walks Storage in memory) but are documented for other tools / stat plumbing;
 *  - the server endpoint is somtum.fun / blueskychan.dev for the dev build, so server pp
 *    routing picks our somtum-pp path (same scheme already used for stable).
 *
 * TumThai's binary IS 64-bit on every platform (osu!lazer is .NET), so the existing
 * "isLazer = 64-bit && !linux || linuxOsuFallback" guard resolves correctly once the process
 * name matches below.
 */
import { wLogger } from '@tosu/common';
import type { Process } from 'tsprocess';

/** Windows executable names. tsprocess compares them exactly (case-sensitive) with the snapshot's
 * exe name. Every Velopack install (TumThai, TumThai Dev, the freedomdive flavour, TumThai!Next)
 * runs the game as `<install>\current\tumthai.exe`; the top-level `TumThai*.exe` is only the stub
 * that starts it. The capitalised names are kept for older builds. */
export const TUMTHAI_PROCESS_NAMES_WIN32 = [
    'tumthai.exe',
    'TumThai.exe',
    'TumThaiDev.exe'
];

/** Linux process names. `/proc/<pid>/comm` is cut to 15 chars; the AppImage wrapper launches
 * the inner binary under one of these names. tsprocess matches by substring, so the short
 * forms catch any longer variant. */
export const TUMTHAI_PROCESS_NAMES_LINUX = [
    // the AppImage / tarball binary is usr/bin/tumthai (comm "tumthai"); matching is case-sensitive
    'tumthai',
    'TumThai',
    'TumThaiDev',
    'TumThai.AppImage'
];

export const TUMTHAI_PROCESS_NAMES =
    process.platform === 'win32'
        ? TUMTHAI_PROCESS_NAMES_WIN32
        : TUMTHAI_PROCESS_NAMES_LINUX;

/** Data folder names under $XDG_DATA_HOME (Linux) or %AppData% (Windows). First is current,
 * second is the 2026-10-25-and-earlier alias (osu-tumthai / osu-tumthai-dev). Kept here for
 * downstream tools; the reader itself walks TumThai's Storage via the LazerMemory reader. */
export const TUMTHAI_DATA_DIRS = ['TumThai', 'osu-tumthai'];
export const TUMTHAI_DEV_DATA_DIRS = ['TumThaiDev', 'osu-tumthai-dev'];

/** True when the given tsprocess handle points at TumThai or TumThai!Next. */
export function isTumThai(process: Process): boolean {
    try {
        const name =
            globalThis.process.platform === 'win32'
                ? process.getProcessPath()
                : process.getProcessCommandLine();
        const lower = name.toLowerCase();
        return (
            lower.includes('tumthai.exe') ||
            lower.includes('tumthaidev.exe') ||
            lower.includes('tumthai.appimage') ||
            // Linux AppImage with a renamed inner binary: "TumThai" / "TumThaiDev" in cmdline.
            /\btumthai(dev)?\b/.test(lower)
        );
    } catch (e) {
        wLogger.debug('isTumThai check failed:', (e as any)?.message);
        return false;
    }
}

/** Dev build (TumThaiDev / blueskychan.dev) vs prod (TumThai / somtum.fun). */
export function isTumThaiDev(process: Process): boolean {
    try {
        const name =
            globalThis.process.platform === 'win32'
                ? process.getProcessPath()
                : process.getProcessCommandLine();
        return /tumthaidev/i.test(name);
    } catch {
        return false;
    }
}
