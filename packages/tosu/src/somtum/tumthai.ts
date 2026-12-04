/**
 * somtum.fun additions to tosu: TumThai / TumThai!Next support.
 *
 * TumThai is osu!lazer forked for somtum.fun, shipped as `tumthai.exe` (inside Velopack's
 * `current\` folder under `TumThai`, `TumThaiDev`, or `TumThaiFreedomdive`), plus AppImage and
 * tarball builds on Linux.
 *
 * TumThai (.NET 10) and TumThai!Next (.NET 11) ship bundled field-offset tables
 * (`offsets-tumthai.json` and `offsets-tumthai-next.json`) because our fork adds fields to
 * `OsuGame` / `SoloResultsScreen` / `SongSelect` / `Player` that shift `OsuGameDesktop`'s
 * MethodTable size (`GameBaseVtable`) and downstream field offsets relative to upstream lazer.
 */
import { Rulesets, wLogger } from '@tosu/common';
import type { Process } from 'tsprocess';

/** Windows executable names. tsprocess compares them exactly (case-sensitive) with the snapshot's
 * exe name. Every Velopack install (TumThai, TumThai Dev, TumThai Freedomdive, TumThai!Next)
 * runs the game as `<install>\current\tumthai.exe`; the top-level `TumThai*.exe` stubs and
 * portable variants are included as well. */
export const TUMTHAI_PROCESS_NAMES_WIN32 = [
    'tumthai.exe',
    'TumThai.exe',
    'TumThaiDev.exe',
    'TumThaiFreedomdive.exe',
    'TumThai Freedomdive.exe'
];

/** Linux process names. `/proc/<pid>/comm` is cut to 15 chars; the AppImage wrapper launches
 * the inner binary (`usr/bin/tumthai`) under one of these names. tsprocess matches by substring,
 * so the short forms catch any longer variant. */
export const TUMTHAI_PROCESS_NAMES_LINUX = [
    'tumthai',
    'TumThai',
    'TumThaiDev',
    'TumThaiFreedomdive',
    'TumThai.AppImage',
    'TumThaiFreedomdive.AppImage'
];

export const TUMTHAI_PROCESS_NAMES =
    process.platform === 'win32'
        ? TUMTHAI_PROCESS_NAMES_WIN32
        : TUMTHAI_PROCESS_NAMES_LINUX;

/** Data folder names under $XDG_DATA_HOME (Linux) or %AppData% (Windows). First is current,
 * second is the 2026-10-25-and-earlier alias. Kept here for downstream tools; the reader itself
 * walks TumThai's Storage via the LazerMemory reader. */
export const TUMTHAI_DATA_DIRS = ['TumThai', 'osu-tumthai'];
export const TUMTHAI_DEV_DATA_DIRS = ['TumThaiDev', 'osu-tumthai-dev'];
export const TUMTHAI_FREEDOMDIVE_DATA_DIRS = [
    'TumThaiFreedomdive',
    'osu-tumthai-freedomdive'
];

/** OsuGame anchor patterns before `ScalingContainerTargetDrawSize` (Vector2(1024f, 768f)).
 * On .NET 10 (`TumThai`), `tabletLogNotifyOnWarning`/`Error` (01 01) are followed by 2 padding
 * bytes (00 00). On .NET 11 (`TumThai!Next`), two booleans precede `tabletLogNotifyOnWarning`/`Error`. */
export const TUMTHAI_NET10_SCAN_PATTERN = '01 01 00 00 00 00 80 44 00 00 40 44';
export const TUMTHAI_NET11_SCAN_PATTERN = '?? ?? 01 01 00 00 80 44 00 00 40 44';

/** MethodTable baseSize of osu!standard HitCircle and SliderHeadCircle in TumThai (2026.1124+). */
export const TUMTHAI_HIT_CIRCLE_BASE_SIZE = 0xe8;
export const TUMTHAI_SLIDER_HEAD_BASE_SIZE = 0xf0;

function readProcessIdentity(proc: Process): string {
    const parts: string[] = [];
    try {
        parts.push(proc.getProcessPath());
    } catch {
        // ignore unreadable exe path
    }
    if (globalThis.process.platform !== 'win32' || parts.length === 0) {
        try {
            parts.push(proc.getProcessCommandLine());
        } catch {
            // ignore unreadable cmdline
        }
    }
    return parts.join(' ');
}

/** True when the given tsprocess handle points at TumThai, TumThai Dev, TumThai Freedomdive, or TumThai!Next. */
export function isTumThai(process: Process): boolean {
    try {
        const lower = readProcessIdentity(process).toLowerCase();
        return (
            lower.includes('tumthai.exe') ||
            lower.includes('tumthaidev.exe') ||
            lower.includes('tumthaifreedomdive.exe') ||
            lower.includes('tumthai freedomdive.exe') ||
            lower.includes('tumthai.appimage') ||
            lower.includes('tumthaifreedomdive') ||
            /\btumthai(dev|freedomdive)?\b/.test(lower)
        );
    } catch (e) {
        wLogger.debug('isTumThai check failed:', (e as any)?.message);
        return false;
    }
}

/** Dev build (TumThaiDev / blueskychan.dev) vs prod (TumThai / somtum.fun). */
export function isTumThaiDev(process: Process): boolean {
    try {
        return /tumthaidev/i.test(readProcessIdentity(process));
    } catch {
        return false;
    }
}

/** Rehearsal / staging flavour (TumThaiFreedomdive / freedomdive.dev). */
export function isTumThaiFreedomdive(process: Process): boolean {
    try {
        return /tumthaifreedomdive|tumthai[\s_-]*freedomdive/i.test(
            readProcessIdentity(process)
        );
    } catch {
        return false;
    }
}

/** Default server hostname compiled into the detected TumThai flavour (overridable via --devserver). */
export function defaultTumThaiServer(process: Process): string {
    if (isTumThaiFreedomdive(process)) return 'freedomdive.dev';
    if (isTumThaiDev(process)) return 'blueskychan.dev';
    return 'somtum.fun';
}

/** Mod category adjustments for TumThai / TumThai!Next vs upstream 2026.1117.0 tables. */
export function applyTumThaiModCategories(categories: Record<number, any>) {
    // osu!standard Conversion adds OsuModDroid (DR) after DifficultyAdjust (DA).
    categories[Rulesets.osu].conversionCategory = [
        'TP',
        'DA',
        'DR',
        'CL',
        'RD',
        'MR',
        'AL',
        'SG'
    ];
    // osu!catch Conversion adds CatchModRottenFruits (RF); Fun adds CatchModSynesthesia (SY).
    categories[Rulesets.fruits].conversionCategory = ['DA', 'CL', 'MR', 'RF'];
    categories[Rulesets.fruits].funCategory = [
        'WU',
        'WD',
        'FF',
        'MU',
        'NS',
        'MF',
        'SY'
    ];
    // Non-osu!standard rulesets only expose ModScoreV2 in System (no TouchDevice).
    categories[Rulesets.taiko].systemCategory = ['SV2'];
    categories[Rulesets.fruits].systemCategory = ['SV2'];
    categories[Rulesets.mania].systemCategory = ['SV2'];
}
