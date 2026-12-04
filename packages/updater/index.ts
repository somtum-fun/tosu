import {
    context,
    downloadFile,
    getProgramPath,
    platformResolver,
    sleep,
    unzip,
    verifyDownload,
    wLogger
} from '@tosu/common';
import { spawn } from 'child_process';
import fs from 'fs';
import { IncomingMessage, ServerResponse } from 'http';
import path from 'path';

const platform = platformResolver(process.platform);

const updateArchivePath = path.join(getProgramPath(), 'update.zip');
const backupExecutablePath = path.join(
    getProgramPath(),
    `tosu_old${platform.fileType}`
);
const executablePath = path.join(getProgramPath(), `tosu${platform.fileType}`);

const deleteNotLocked = async (filePath: string) => {
    try {
        await fs.promises.unlink(filePath);
    } catch (err) {
        if ((err as any).code === 'EPERM') {
            await sleep(1000);
            deleteNotLocked(filePath);
            return;
        }

        wLogger.error('Failed to delete unlocked file', (err as any).message);
        wLogger.debug('Delete failure details', err);
    }
};

/** somtum.fun's fork updates from its own releases, never upstream's (that would drop the
 * somtum-stable.exe support and somtum pp). */
const UPDATE_REPOSITORY = 'somtum-fun/tosu';

function parseSemverParts(raw: string) {
    const cleaned = raw.trim().replace(/^v/i, '');
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(cleaned);
    if (!m) return null;
    return {
        major: Number(m[1]),
        minor: Number(m[2]),
        patch: Number(m[3]),
        pre: m[4] ? m[4].split('.') : []
    };
}

/** True only when `candidate` is strictly newer than `current` (prevents downgrading
 * e.g. 4.26.3-somtum.3 -> 4.26.3-somtum.2 before a new release is published). */
function isNewerVersion(candidate: string, current: string): boolean {
    const a = parseSemverParts(candidate);
    const b = parseSemverParts(current);
    if (!a || !b) {
        return !candidate.includes(current);
    }
    if (a.major !== b.major) return a.major > b.major;
    if (a.minor !== b.minor) return a.minor > b.minor;
    if (a.patch !== b.patch) return a.patch > b.patch;
    // Release > prerelease for same x.y.z
    if (a.pre.length === 0 && b.pre.length === 0) return false;
    if (a.pre.length === 0) return true;
    if (b.pre.length === 0) return false;

    const len = Math.max(a.pre.length, b.pre.length);
    for (let i = 0; i < len; i++) {
        if (i >= a.pre.length) return false;
        if (i >= b.pre.length) return true;
        const ai = a.pre[i];
        const bi = b.pre[i];
        if (ai === bi) continue;
        const an = /^\d+$/.test(ai) ? Number(ai) : NaN;
        const bn = /^\d+$/.test(bi) ? Number(bi) : NaN;
        if (!Number.isNaN(an) && !Number.isNaN(bn)) return an > bn;
        if (!Number.isNaN(an)) return false;
        if (!Number.isNaN(bn)) return true;
        return ai > bi;
    }
    return false;
}

export const checkUpdates = async (from: 'autoUpdater' | 'startup') => {
    wLogger.info('Checking for updates...');

    try {
        if (from === 'startup') {
            if (fs.existsSync(updateArchivePath)) {
                await deleteNotLocked(updateArchivePath);
            }

            if (fs.existsSync(backupExecutablePath)) {
                await deleteNotLocked(backupExecutablePath);
            }
        }

        if (platform.type === 'unknown') {
            wLogger.warn(
                `Unsupported platform (%${process.platform}%). Unable to run updater`
            );

            return new Error(
                `Unsupported platform (${process.platform}). Unable to run updater`
            );
        }

        const request = await fetch(
            `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`
        );
        const json = (await request.json()) as any;
        const {
            assets,
            name: versionName
        }: {
            name: string;
            assets: {
                name: string;
                digest: `${string}:${string}`;
                browser_download_url: string;
            }[];
        } = json;

        if (versionName === null || versionName === undefined) {
            context.updateVersion = context.currentVersion;
            wLogger.info(
                `Failed to check updates for version %v${context.currentVersion}%`
            );

            return new Error('Version the same');
        }

        const hasNewer =
            !context.currentVersion.includes('-forced') &&
            isNewerVersion(versionName, context.currentVersion);

        context.updateVersion = hasNewer ? versionName : context.currentVersion;

        if (from === 'startup') {
            if (!hasNewer)
                wLogger.info(
                    `You're using the latest version (%v${context.currentVersion}%)`
                );
            else
                wLogger.warn(
                    `Update available: %v${context.currentVersion}% => %v${context.updateVersion}%`
                );
        }

        return { assets, versionName };
    } catch (exc) {
        wLogger.error(`Update check failed:`, (exc as any).message);
        wLogger.debug(`Update check error details:`, exc);

        context.updateVersion = context.currentVersion;

        return exc as Error;
    }
};

export const autoUpdater = async (
    from: 'server' | 'startup',
    res?: ServerResponse<IncomingMessage>
) => {
    try {
        const check = await checkUpdates('autoUpdater');
        if (check instanceof Error) {
            return check;
        }

        const { assets, versionName } = check;
        if (
            context.currentVersion.includes('-forced') ||
            !isNewerVersion(versionName, context.currentVersion)
        ) {
            wLogger.info(
                `You're using the latest version (%v${context.currentVersion}%)`
            );

            if (fs.existsSync(updateArchivePath)) {
                await deleteNotLocked(updateArchivePath);
            }

            if (fs.existsSync(backupExecutablePath)) {
                await deleteNotLocked(backupExecutablePath);
            }

            return;
        }

        const findAsset = assets.find(
            (r) => r.name.includes(platform.type) && r.name.endsWith('.zip')
        );
        if (!findAsset) {
            wLogger.info(
                `Update files not found for platform (%${platform.type}%)`
            );
            return 'noFiles';
        }

        await downloadFile(findAsset.browser_download_url, updateArchivePath);

        const verify = await verifyDownload(
            findAsset.digest,
            updateArchivePath
        );
        if (verify === false) {
            await fs.promises.rm(updateArchivePath);
            return;
        }

        await fs.promises.rename(process.argv[0], backupExecutablePath);
        await unzip(updateArchivePath, getProgramPath());

        // close request to allow destroy server
        if (from === 'server' && res) {
            res.setHeader('Content-Type', 'application/json');
            res.end('{"status":"updated"}');
        }

        await sleep(100);

        wLogger.info('Restarting program to apply updates...');

        if (platform.type === 'linux') {
            const stats = await fs.promises.stat(backupExecutablePath);
            await fs.promises
                .chmod(executablePath, stats.mode)
                .catch(() => null);
        }

        spawn(`"${executablePath}"`, process.argv.slice(1), {
            detached: true,
            shell: true,
            stdio: 'ignore'
        }).unref();

        wLogger.info('Closing program...');

        await sleep(1000);

        process.exit();
    } catch (exc) {
        wLogger.error('Auto-update failed:', (exc as any).message);
        wLogger.debug('Auto-update error details:', exc);

        if (from === 'server' && res) {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ status: (exc as any).message }));
        }

        return exc;
    }
};
