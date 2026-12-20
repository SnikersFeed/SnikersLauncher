'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const DEFAULT_CONFIG = {
  // Репозиторий, откуда читаются manifest.json и pack.json
  repo: 'OWNER/REPO',
  branch: 'main',
  manifestPath: 'manifest.json',
  // Прямая ссылка на манифест. Если задана — repo/branch/manifestPath игнорируются.
  manifestUrl: '',
  // Репозиторий, из релизов которого обновляется сам лаунчер
  launcherRepo: 'OWNER/REPO',
  // Какой asset из релиза считать установщиком
  updateAssetPattern: '\\.exe$',
  // Адрес игрового сервера для индикатора «онлайн/офлайн» (host:port)
  server: '',
  // Скрывать окно лаунчера, пока запущен Minecraft
  hideWhilePlaying: true,
  // Разрешать несколько окон лаунчера (игра с разных никнеймов одновременно)
  allowMultipleInstances: false,
  // Application ID приложения Discord для Rich Presence (пусто — выключено)
  discordClientId: '',
  // Каталог скинов (по умолчанию skins/ в репозитории со сборками)
  skinsUrl: '',
};

const NICKNAME_RE = /^[a-z0-9_]{3,16}$/;

let cached = null;

function bundledConfigPath() {
  return path.join(app.getAppPath(), 'config', 'launcher.json');
}

function userConfigPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

// Время в игре хранится отдельно: два лаунчера не должны перетирать
// настройки друг друга при записи счётчика.
function playTimePath() {
  return path.join(app.getPath('userData'), 'playtime.json');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function normalizeNicknameKey(nickname) {
  const value = String(nickname || '').trim().toLowerCase();
  return NICKNAME_RE.test(value) ? value : '';
}

function getPlayTimeStats() {
  const raw = readJson(playTimePath());
  const total = Number(raw.totalMs);
  const byNickname = {};

  if (raw.byNickname && typeof raw.byNickname === 'object') {
    for (const [name, value] of Object.entries(raw.byNickname)) {
      const key = normalizeNicknameKey(name);
      const ms = Math.round(Number(value));
      if (!key || !Number.isFinite(ms) || !(ms > 0)) continue;
      byNickname[key] = (byNickname[key] || 0) + ms;
    }
  }

  return {
    totalMs: Number.isFinite(total) && total > 0 ? Math.round(total) : 0,
    byNickname,
  };
}

function getPlayTime() {
  return getPlayTimeStats().totalMs;
}

function getNicknamePlayTime(nickname) {
  const key = normalizeNicknameKey(nickname);
  if (!key) return 0;
  return getPlayTimeStats().byNickname[key] || 0;
}

function addPlayTime(durationMs, nickname) {
  const ms = Math.round(Number(durationMs));
  if (!(ms > 0)) return getPlayTime();

  const stats = getPlayTimeStats();
  stats.totalMs += ms;

  const key = normalizeNicknameKey(nickname);
  if (key) stats.byNickname[key] = (stats.byNickname[key] || 0) + ms;

  const file = playTimePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ totalMs: stats.totalMs, byNickname: stats.byNickname }, null, 2),
    'utf8'
  );
  return stats.totalMs;
}

function getConfig() {
  if (cached) return cached;

  const bundled = readJson(bundledConfigPath());
  const user = readJson(userConfigPath());
  const fromEnv = process.env.SMC_CONFIG ? readJson(process.env.SMC_CONFIG) : {};

  cached = { ...DEFAULT_CONFIG, ...bundled, ...fromEnv, ...user };
  return cached;
}

/**
 * Сохраняет пользовательские настройки (ник, выбранная сборка, память, Java).
 * Не секреты, поэтому пишем обычным JSON в userData.
 */
function setUserConfig(patch) {
  const next = { ...getConfig(), ...patch };
  cached = next;

  const file = userConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function isPlaceholderRepo(repo) {
  return !repo || /^OWNER\/REPO$/i.test(String(repo).trim());
}

function getManifestUrl() {
  const config = getConfig();
  if (config.manifestUrl) return config.manifestUrl;
  if (isPlaceholderRepo(config.repo)) return '';
  return `https://raw.githubusercontent.com/${config.repo}/${config.branch}/${config.manifestPath}`;
}

function getLauncherRepo() {
  const config = getConfig();
  if (isPlaceholderRepo(config.launcherRepo)) return '';
  return config.launcherRepo;
}

function getSkinsUrl() {
  const config = getConfig();
  const explicit = String(config.skinsUrl || '').trim();
  if (explicit) return explicit.replace(/\/?$/, '/');
  if (isPlaceholderRepo(config.repo)) return '';
  return `https://raw.githubusercontent.com/${config.repo}/${config.branch || 'main'}/skins/`;
}

module.exports = {
  DEFAULT_CONFIG,
  getConfig,
  setUserConfig,
  getPlayTime,
  getPlayTimeStats,
  getNicknamePlayTime,
  addPlayTime,
  getManifestUrl,
  getLauncherRepo,
  getSkinsUrl,
  isPlaceholderRepo,
  bundledConfigPath,
  userConfigPath,
};
