import {
    Bitness,
    ClientType,
    GameState,
    JsonSafeParse,
    config,
    getCachePath,
    sleep,
    wLogger
} from '@tosu/common';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { Process } from 'tsprocess';

import localOffsets from '@/assets/offsets.json';
import { LazerMemory } from '@/memory/lazer';
import {
    defaultTumThaiServer,
    isTumThai,
    isTumThaiDev,
    isTumThaiFreedomdive
} from '@/somtum/tumthai';

import { AbstractInstance } from '.';

export class LazerInstance extends AbstractInstance {
    memory: LazerMemory;
    previousCombo: number = 0;

    constructor(pid: number) {
        super(pid, Bitness.x64);
        this.memory = new LazerMemory(this.process, this);

        // TumThai / TumThai!Next are lazer-shaped with bundled .NET 10 / .NET 11 offsets. Mark
        // the instance so downstream (server pp routing, logs, dashboard labelling) can tell.
        if (isTumThai(this.process)) {
            this.isTumThai = true;
            this.isTumThaiDev = isTumThaiDev(this.process);
            this.customServerEndpoint = defaultTumThaiServer(this.process);
            this.isTumThaiNext = this.detectTumThaiNextSync();
            this.memory.configureTumThai(this.isTumThaiNext);
            // Allow start() to proceed even if OsuGame hasn't allocated yet or stream fallback is needed;
            // updateGameBaseAddress() verifies GameBase via vtable across both .NET 10 and .NET 11 profiles.
            this.memory.markPatternOptional('scalingContainerTargetDrawSize');
            const label = isTumThaiFreedomdive(this.process)
                ? 'TumThai Freedomdive'
                : this.isTumThaiDev
                  ? 'TumThai Dev'
                  : 'TumThai';
            wLogger.info(
                `%LAZER% ${label}${this.isTumThaiNext ? ' (Next/.NET 11)' : ''} client detected, pid=${this.pid}`
            );
        }
    }

    private detectTumThaiNextSync(): boolean {
        const dirs: string[] = [];
        if (process.platform === 'win32') {
            try {
                dirs.push(path.dirname(this.process.getProcessPath()));
            } catch {
                // ignore
            }
        } else if (process.platform === 'linux') {
            try {
                const exe = fs.readlinkSync(`/proc/${this.pid}/exe`);
                dirs.push(
                    path.join(`/proc/${this.pid}/root`, path.dirname(exe))
                );
                dirs.push(path.dirname(exe));
            } catch {
                // ignore
            }
        }
        if (this.path) dirs.push(this.path);

        for (const dir of dirs) {
            if (!dir) continue;
            try {
                const rcPath = path.join(dir, 'tumthai.runtimeconfig.json');
                if (fs.existsSync(rcPath)) {
                    const rc = JSON.parse(fs.readFileSync(rcPath, 'utf-8'));
                    const tfm = String(
                        rc?.runtimeOptions?.tfm ?? ''
                    ).toLowerCase();
                    if (tfm.startsWith('net11')) return true;
                    if (tfm.startsWith('net10')) return false;
                }
            } catch {
                // try next dir
            }
        }
        return false;
    }

    override async initiate() {
        try {
            const startTime = this.process.getStartTime();
            const age = startTime > 0 ? Date.now() - startTime : 0;
            const waitMs = Math.max(0, 15 * 1000 - age);

            if (waitMs > 0) {
                wLogger.info(
                    `%${ClientType[this.client]}%`,
                    `Waiting %${(waitMs / 1000).toFixed(1)}s% for lazer startup before reading memory...`
                );
                await sleep(waitMs);
            }

            if (
                this.isDestroyed ||
                !Process.isProcessExist(this.process.handle)
            ) {
                return;
            }

            const cacheFolder = getCachePath();
            if (!fs.existsSync(cacheFolder))
                await fsp.mkdir(cacheFolder, { recursive: true });

            this.version = (await this.getOsuVersion()) as typeof this.version;

            if (this.isTumThai) {
                this.memory.configureTumThai(this.isTumThaiNext);
                wLogger.info(
                    `%LAZER% Using bundled ${this.isTumThaiNext ? 'TumThai!Next (.NET 11)' : 'TumThai (.NET 10)'} offsets for version %${this.version || 'tumthai'}%`
                );

                this.regularDataLoop();
                this.preciseDataLoop();
                return;
            }

            if (!this.version) {
                wLogger.error(
                    `Unable to find osu! version for ${ClientType[this.client]} %${this.pid}%. Please report this issue: https://discord.gg/WX7BTs8kwh`
                );

                this.regularDataLoop();
                this.preciseDataLoop();

                return;
            }

            const controller = new AbortController();
            const links = [
                `https://tosu.app/offsets/${this.version}.json`,
                `https://osuck.net/offsets/${this.version}.json`
            ];

            const jsonCache = path.join(cacheFolder, `${this.version}.json`);
            if (
                localOffsets.OsuVersion !== this.version &&
                fs.existsSync(jsonCache)
            ) {
                this.memory.offsets = JsonSafeParse({
                    isFile: true,
                    payload: jsonCache,
                    defaultValue: null
                });

                wLogger.info(
                    `Loaded offsets from cache for version %${this.version}%`
                );
            }

            if (
                this.memory.offsets === null ||
                this.memory.offsets.OsuVersion !== this.version
            ) {
                for (let i = 0; i < links.length; i++) {
                    const link = links[i];
                    const host = new URL(link).host;

                    const timeout = setTimeout(() => controller.abort, 10_000);
                    try {
                        const request = await fetch(link, {
                            method: 'GET',
                            signal: controller.signal,
                            headers: {
                                'User-Agent': `tosu/${this.version} (https://tosu.app; i@kotrik.ru)`
                            }
                        });

                        clearTimeout(timeout);
                        if (!request.ok) {
                            wLogger.debug(
                                `Failed to fetch offsets from %${host}%:`,
                                request.status,
                                request.statusText
                            );
                            continue;
                        }

                        const text = await request.text();
                        const json = JsonSafeParse({
                            isFile: false,
                            payload: text,
                            defaultValue: null
                        });
                        if (json === null) {
                            wLogger.debug(
                                `Broken response from %${host}%:`,
                                request.status,
                                request.statusText
                            );
                            continue;
                        }

                        wLogger.info(
                            `Successfully retrieved offsets for version %${this.version}%`
                        );

                        this.memory.offsets = json;
                        await fsp.writeFile(jsonCache, text, 'utf8');

                        break;
                    } catch (exc) {
                        wLogger.error(
                            `Error fetching offsets from %${host}%:`,
                            (exc as any).message
                        );
                        wLogger.debug(`Offset fetch error details:`, exc);
                    }
                }

                if (this.memory.offsets.OsuVersion !== this.version) {
                    wLogger.error(
                        `Failed to fetch offsets for %${this.version}%, report to devs: https://discord.gg/WX7BTs8kwh`
                    );
                    return;
                }
            }

            if (this.memory.offsets === null) {
                wLogger.error(
                    `Offsets not found for osu! version %${this.version}%`
                );
                return;
            }

            this.regularDataLoop();
            this.preciseDataLoop();
        } catch (exc) {
            wLogger.error(
                `Failed to initiate client instance for ${ClientType[this.client]} %${this.pid}%:`,
                (exc as Error).message
            );
            wLogger.debug(`Client initiation error details:`, exc);
        }
    }

    async regularDataLoop(): Promise<void> {
        wLogger.debug(`Starting regular data loop for client %${this.pid}%`);

        const {
            global,
            menu,
            bassDensity,
            beatmapPP,
            gameplay,
            resultScreen,
            settings,
            user,
            lazerMultiSpectating,
            rankedPlay,
            room
        } = this.getServices([
            'global',
            'menu',
            'bassDensity',
            'beatmapPP',
            'gameplay',
            'resultScreen',
            'settings',
            'tourneyManager',
            'user',
            'lazerMultiSpectating',
            'rankedPlay',
            'room'
        ]);

        while (!this.isDestroyed) {
            try {
                const globalUpdate = global.updateState();
                if (globalUpdate === 'not-ready') {
                    await sleep(config.pollRate);
                    continue;
                }

                const menuUpdate = menu.updateState();
                if (menuUpdate === 'not-ready') {
                    await sleep(config.pollRate);
                    continue;
                }

                menu.updateMP3Length();

                if (!global.gameFolder) {
                    global.setGameFolder(this.path);
                    global.setSongsFolder(global.memorySongsFolder);
                    if (
                        this.isTumThai &&
                        this.customServerEndpoint === 'somtum.fun' &&
                        global.memorySongsFolder
                    ) {
                        if (
                            /tumthaifreedomdive|osu-tumthai-freedomdive/i.test(
                                global.memorySongsFolder
                            )
                        ) {
                            this.customServerEndpoint = 'freedomdive.dev';
                        } else if (
                            /tumthaidev|osu-tumthai-dev/i.test(
                                global.memorySongsFolder
                            )
                        ) {
                            this.isTumThaiDev = true;
                            this.customServerEndpoint = 'blueskychan.dev';
                        }
                    }
                }

                // update important data before doing rest
                if (global.status === GameState.resultScreen) {
                    const resultUpdate = resultScreen.updateState();
                    if (resultUpdate === 'not-ready') {
                        await sleep(config.pollRate);
                        continue;
                    }
                }

                rankedPlay.updateState();
                room.updateState();

                settings.updateState();

                const currentMods =
                    global.status === GameState.play && !gameplay.isDefaultState
                        ? gameplay.mods
                        : global.status === GameState.resultScreen
                          ? resultScreen.mods
                          : global.menuMods;

                const currentMode =
                    global.status === GameState.play && !gameplay.isDefaultState
                        ? gameplay.mode
                        : global.status === GameState.resultScreen
                          ? resultScreen.mode
                          : menu.gamemode;

                const currentState = `${menu.checksum}:${currentMode}:${currentMods.checksum}`;
                const updateGraph =
                    this.previousState !== currentState ||
                    this.previousMP3Length !== menu.mp3Length;
                if (global.gameFolder && this.previousState !== currentState) {
                    const metadataUpdate = beatmapPP.updateMapMetadata(
                        currentMods,
                        currentMode,
                        true
                    );
                    if (metadataUpdate === 'not-ready') {
                        await sleep(config.pollRate);
                        continue;
                    }

                    beatmapPP.updateGraph();
                    this.previousState = currentState;
                }

                if (global.gameFolder && updateGraph) {
                    beatmapPP.updateGraph();
                    this.previousMP3Length = menu.mp3Length;
                }

                beatmapPP.updateEventsStatus(global.playTime, currentMods.rate);

                switch (global.status) {
                    case GameState.menu:
                        bassDensity.updateState();
                        break;

                    case GameState.edit:
                        if (this.previousTime === global.playTime) break;

                        this.previousTime = global.playTime;
                        beatmapPP.updateEditorPP();
                        break;

                    case GameState.selectPlay:
                        // Reset Gameplay/ResultScreen data on joining to songSelect
                        if (!gameplay.isDefaultState) {
                            gameplay.init(undefined, '4,5');
                            resultScreen.init();
                            beatmapPP.resetAttributes();
                        }

                        // Reset ResultScreen if we in song select
                        if (resultScreen.playerName) {
                            resultScreen.init();
                        }
                        break;

                    case GameState.play:
                        // Reset gameplay data on retry
                        if (this.previousTime > global.playTime) {
                            gameplay.init(true);
                            beatmapPP.resetAttributes();
                        }

                        // reset before first object
                        if (global.playTime <= beatmapPP.timings.firstObj) {
                            gameplay.resetQuick();
                            gameplay.resetHitErrors();
                        }

                        gameplay.updateState();

                        // support replay rewind
                        if (this.previousCombo > gameplay.combo) {
                            gameplay.resetQuick();
                        }

                        this.previousTime = global.playTime;
                        this.previousCombo = gameplay.combo;
                        break;

                    case GameState.resultScreen:
                        resultScreen.updatePerformance();
                        break;

                    case GameState.lobby:
                        lazerMultiSpectating.updateState();

                        break;

                    default:
                        gameplay.init(undefined, `default-${global.status}`);
                        resultScreen.init();
                        break;
                }

                user.updateState();

                await sleep(config.pollRate);
            } catch (exc) {
                wLogger.error(
                    `%${ClientType[this.client]}%`,
                    `Error in regular data loop:`,
                    (exc as Error).message
                );
                wLogger.debug(`Regular loop error details:`, exc);
            }
        }
    }

    async preciseDataLoop(): Promise<void> {
        const { global, gameplay } = this.getServices(['global', 'gameplay']);

        while (!this.isDestroyed) {
            try {
                global.updatePreciseState();

                switch (global.status) {
                    case GameState.play:
                        if (global.playTime < 150) {
                            break;
                        }

                        if (config.enableKeyOverlay) {
                            gameplay.updateKeyOverlay();
                        }
                        gameplay.updateHitErrors();
                        break;
                    default:
                        gameplay.resetKeyOverlay();
                        break;
                }

                await sleep(config.preciseDataPollRate);
            } catch (exc) {
                wLogger.error(
                    `%${ClientType[this.client]}%`,
                    `Error in precise data loop:`,
                    (exc as Error).message
                );
                wLogger.debug(`Precise loop error details:`, exc);
            }
        }
    }

    private async readRuntimeTextFile(
        rootPath: string,
        fallbackRootPath: string,
        fileName: string
    ): Promise<string | null> {
        const isRoot = process.platform === 'linux' && process.getuid?.() === 0;

        for (const baseDir of [rootPath, fallbackRootPath]) {
            if (!baseDir) continue;
            const filePath = path.join(baseDir, fileName);
            const isAppImage =
                process.platform === 'linux' &&
                filePath.includes('/tmp/.mount_');
            try {
                return isRoot && isAppImage
                    ? await this.process.readFileAsOwner(filePath)
                    : await fsp.readFile(filePath, 'utf-8');
            } catch {
                // try next candidate path
            }
        }

        return null;
    }

    async getOsuVersion() {
        let rootPath = '';
        let fallbackRootPath = '';
        try {
            rootPath = await this.process.getRootPath();
        } catch {
            // handled via fallbackRootPath below on Linux
        }

        if (process.platform === 'linux') {
            try {
                const exePath = await fsp.readlink(`/proc/${this.pid}/exe`);
                fallbackRootPath = path.dirname(exePath);
            } catch {
                // ignore if /proc/<pid>/exe isn't readable
            }
        }

        let osuDepsJson: { libraries: Record<string, unknown> } = {
            libraries: {}
        };
        const depsCandidates = this.isTumThai
            ? [
                  'tumthai.deps.json',
                  'TumThai.deps.json',
                  'TumThaiDev.deps.json',
                  'TumThaiFreedomdive.deps.json',
                  'osu!.deps.json'
              ]
            : ['osu!.deps.json', 'tumthai.deps.json'];

        let foundDeps = false;
        for (const depsName of depsCandidates) {
            const raw = await this.readRuntimeTextFile(
                rootPath,
                fallbackRootPath,
                depsName
            );
            if (raw !== null) {
                try {
                    osuDepsJson = JSON.parse(raw);
                    foundDeps = true;
                    break;
                } catch {
                    // malformed json, try next
                }
            }
        }

        if (!foundDeps) {
            wLogger.error("Can't read osu dependencies");
        }

        if (this.isTumThai) {
            for (const rcName of [
                'tumthai.runtimeconfig.json',
                'TumThai.runtimeconfig.json',
                'osu!.runtimeconfig.json'
            ]) {
                const rcRaw = await this.readRuntimeTextFile(
                    rootPath,
                    fallbackRootPath,
                    rcName
                );
                if (rcRaw !== null) {
                    try {
                        const rc = JSON.parse(rcRaw);
                        const tfm = String(
                            rc?.runtimeOptions?.tfm ?? ''
                        ).toLowerCase();
                        if (tfm.startsWith('net11')) {
                            this.isTumThaiNext = true;
                        }
                    } catch {
                        // ignore runtimeconfig parse error
                    }
                    break;
                }
            }
        }

        const osuLib =
            Object.keys(osuDepsJson.libraries).find(
                (key) =>
                    key.startsWith('osu!/') ||
                    key.toLowerCase().startsWith('tumthai/')
            ) || '';
        try {
            if (!osuLib.includes('/')) {
                return '';
            }

            // key examples:
            //   osu!/2026.525.0-lazer | osu!/2026.518.0-tachyon
            //   tumthai/2026.1204.7   | tumthai/2026.1204.7-next
            const rawVersion = osuLib.slice(osuLib.indexOf('/') + 1);
            if (this.isTumThai) {
                if (
                    rawVersion.endsWith('-next') ||
                    /-next\b/i.test(rawVersion)
                ) {
                    this.isTumThaiNext = true;
                }
                wLogger.info(`Detected TumThai version: %${rawVersion}%`);
                return rawVersion;
            }

            const dashIndex = rawVersion.indexOf('-');
            const osuVersion =
                dashIndex === -1 ? rawVersion : rawVersion.slice(0, dashIndex);

            wLogger.info(`Detected osu! version: %${osuVersion}%`);
            return osuVersion;
        } catch {
            wLogger.error("Can't read osu! version");
            return '';
        }
    }
}
