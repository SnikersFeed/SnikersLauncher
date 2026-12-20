'use strict';

const fs = require('node:fs');
const { ipcMain, BrowserWindow, dialog, shell, app } = require('electron');

const {
  getConfig,
  setUserConfig,
  getPlayTimeStats,
  getNicknamePlayTime,
  addPlayTime,
} = require('./config');
const { listPacks, getPack } = require('./packs');
const { getLauncherChangelog, getPackChangelog } = require('./changelog');
const { syncInstance } = require('./sync');
const { play, stop, isRunning } = require('./minecraft');
const { startPresence, stopPresence } = require('./discord');
const { getSkinDataUrl, saveSkinFromFile, removeSkin, deploySkins } = require('./skins');
const { checkForUpdate, downloadAndInstallUpdate, takeUpdateResult } = require('./updater');
const { packStatus, packLogo, deletePack } = require('./instances');
const { instanceDir } = require('./paths');
const { parseAddress, pingServer } = require('./server');

function getWindow() {
  return BrowserWindow.getAllWindows()[0] || null;
}

function send(channel, payload) {
  const window = getWindow();
  if (window && !window.isDestroyed()) {
    window.webContents.send(channel, payload);
  }
}

function showWindow() {
  const window = getWindow();
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function hideWindow() {
  const window = getWindow();
  if (window && !window.isDestroyed()) window.hide();
}

function validateNickname(input) {
  const nickname = String(input || '').trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(nickname)) {
    throw new Error('Никнейм: 3–16 символов, только латиница, цифры и подчёркивание');
  }
  return nickname;
}

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
  }));

  ipcMain.handle('config:get', () => {
    const result = takeUpdateResult();
    const playTime = getPlayTimeStats();
    return {
      ...getConfig(),
      playTimeMs: playTime.totalMs,
      playTimeByNickname: playTime.byNickname,
      appVersion: app.getVersion(),
      lastUpdateError: result && result.ok === false ? result : null,
    };
  });

  ipcMain.handle('config:set', (_event, patch) => {
    if (!patch || typeof patch !== 'object') return getConfig();
    const allowed = [
      'nickname',
      'selectedPack',
      'javaPath',
      'maxMemoryMb',
      'hideWhilePlaying',
      'allowMultipleInstances',
    ];
    const safePatch = {};

    for (const key of allowed) {
      if (key in patch) safePatch[key] = patch[key];
    }

    for (const key of ['hideWhilePlaying', 'allowMultipleInstances']) {
      if (key in safePatch) safePatch[key] = Boolean(safePatch[key]);
    }

    if ('maxMemoryMb' in safePatch) {
      const value = Number(safePatch.maxMemoryMb);
      safePatch.maxMemoryMb = Number.isFinite(value)
        ? Math.min(Math.max(Math.round(value), 1024), 65536)
        : undefined;
      if (safePatch.maxMemoryMb === undefined) delete safePatch.maxMemoryMb;
    }

    return setUserConfig(safePatch);
  });

  ipcMain.handle('server:status', async () => {
    const address = parseAddress(getConfig().server);
    if (!address) return { configured: false, online: false };

    const result = await pingServer(address.host, address.port);
    return { ...result, configured: true, address: `${address.host}:${address.port}` };
  });

  ipcMain.handle('packs:list', () => listPacks());

  ipcMain.handle('packs:get', async (_event, id) => getPack(id));

  ipcMain.handle('packs:status', async (_event, id) => packStatus(await getPack(id)));

  ipcMain.handle('packs:logo', async (_event, id) => {
    const pack = await getPack(id);
    return packLogo(pack);
  });

  ipcMain.handle('packs:delete', async (_event, id) => {
    if (isRunning()) throw new Error('Сначала закройте Minecraft');
    const pack = await getPack(id);
    return deletePack(pack.id);
  });

  ipcMain.handle('instance:open', async (_event, id) => {
    const directory = instanceDir(id);
    await fs.promises.mkdir(directory, { recursive: true });
    await shell.openPath(directory);
    return directory;
  });

  ipcMain.handle('dialog:pick-java', async () => {
    const window = getWindow();
    const result = await dialog.showOpenDialog(window, {
      title: 'Выберите java.exe',
      properties: ['openFile'],
      filters:
        process.platform === 'win32'
          ? [{ name: 'Java', extensions: ['exe'] }]
          : [{ name: 'Все файлы', extensions: ['*'] }],
    });

    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('skins:get', (_event, nickname) => getSkinDataUrl(nickname));

  ipcMain.handle('skins:pick', async (_event, nickname) => {
    validateNickname(nickname);
    const window = getWindow();
    const result = await dialog.showOpenDialog(window, {
      title: 'Выберите скин (PNG)',
      properties: ['openFile'],
      filters: [{ name: 'PNG', extensions: ['png'] }],
    });

    if (result.canceled || result.filePaths.length === 0) return null;
    return saveSkinFromFile(nickname, result.filePaths[0]);
  });

  ipcMain.handle('skins:remove', async (_event, nickname) => {
    await removeSkin(nickname);
    return true;
  });

  ipcMain.handle('game:play', async (_event, payload = {}) => {
    if (isRunning()) throw new Error('Игра уже запущена');

    const nickname = validateNickname(payload.nickname);
    const pack = await getPack(payload.packId);

    const config = getConfig();
    const requestedMemory =
      Number(payload.maxMemoryMb) || Number(config.maxMemoryMb) || pack.memory.maxMb;
    const maxMemoryMb = Math.min(Math.max(Math.round(requestedMemory), 1024), 65536);
    const minMemoryMb = Math.min(pack.memory.minMb, maxMemoryMb);

    setUserConfig({
      nickname,
      selectedPack: pack.id,
      maxMemoryMb,
    });

    // Сначала синхронизируем файлы сборки, затем ставим и запускаем игру.
    const syncResult = await syncInstance(pack, {
      onStatus: (message) => send('status', message),
      onProgress: (progress) => send('progress', progress),
    });

    await deploySkins(pack.id).catch((error) => {
      console.warn('Не удалось разложить скины в сборку:', error.message);
    });

    send('status', 'Подготовка Minecraft…');
    send('progress', { percent: null, label: 'Подготовка Minecraft…' });

    const startedAt = Date.now();
    let sessionEnded = false;

    const result = await play({
      pack,
      nickname,
      javaPath: payload.javaPath || config.javaPath || '',
      memory: { minMb: minMemoryMb, maxMb: maxMemoryMb },
      onStatus: (message) => send('status', message),
      onLog: (stream, text) => send('log', { stream, text }),
      onExit: (event) => {
        if (!sessionEnded) {
          sessionEnded = true;
          addPlayTime(Date.now() - startedAt, nickname);
        }
        stopPresence();

        const playTime = getPlayTimeStats();
        send('game:exit', {
          ...event,
          nickname,
          playTimeMs: playTime.totalMs,
          nicknamePlayTimeMs: getNicknamePlayTime(nickname),
        });
        showWindow();
      },
    });

    if (!sessionEnded) {
      startPresence({
        clientId: config.discordClientId,
        details: `Minecraft ${pack.minecraft}`,
        state: pack.name,
        startedAt,
      }).catch(() => {});
    }

    // Игра уже могла успеть закрыться, пока play() возвращал управление.
    if (config.hideWhilePlaying && isRunning()) hideWindow();

    return { ...result, directory: syncResult.directory, updatedFiles: syncResult.updated };
  });

  ipcMain.handle('game:stop', () => stop());

  ipcMain.handle('launcher:check-update', async () => {
    try {
      return await checkForUpdate();
    } catch (error) {
      console.warn('Проверка обновления лаунчера не удалась:', error.message);
      return null;
    }
  });

  ipcMain.handle('changelog:launcher', () => getLauncherChangelog());

  ipcMain.handle('changelog:pack', async (_event, id) => {
    const pack = await getPack(id);
    return getPackChangelog(pack);
  });

  ipcMain.handle('launcher:install-update', async (_event, info) => {
    return downloadAndInstallUpdate(info, {
      onStatus: (message) => send('update:status', message),
      onProgress: (progress) => send('update:progress', progress),
    });
  });
}

module.exports = {
  registerIpc,
  send,
};
