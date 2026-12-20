'use strict';

/**
 * Скины по никнейму: локальная библиотека, общий каталог из репозитория
 * и раскладка в CustomSkinLoader/LocalSkin каждой сборки, чтобы скины
 * были видны другим игрокам с этим лаунчером и модом CustomSkinLoader.
 */

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const { getSkinsUrl } = require('./config');
const { fetchJson, downloadToFile } = require('./http');
const { dataRoot, cacheDir, instancesDir, safeId } = require('./paths');

const NICKNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const KEY_RE = /^[a-z0-9_]{3,16}$/;
const MAX_SKIN_BYTES = 2 * 1024 * 1024;
const LOCAL_DIR = path.join(dataRoot, 'skins');
const REMOTE_DIR = path.join(cacheDir, 'skins');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function normalizeNickname(value) {
  const nickname = String(value || '').trim();
  if (!NICKNAME_RE.test(nickname)) {
    throw new Error('Никнейм: 3–16 символов, только латиница, цифры и подчёркивание');
  }
  return nickname;
}

function skinKey(nickname) {
  return String(nickname || '').trim().toLowerCase();
}

function readPngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;

  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return width && height ? { width, height } : null;
}

function validateSkin(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_SKIN_BYTES) {
    throw new Error('Файл скина слишком большой (максимум 2 МБ)');
  }

  const size = readPngSize(buffer);
  if (!size) throw new Error('Скин должен быть PNG-файлом');

  const square = size.height === size.width;
  const legacy = size.height * 2 === size.width;
  if (size.width < 64 || size.height < 32 || size.width % 64 !== 0 || !(square || legacy)) {
    throw new Error('Нужен PNG 64×64 или 64×32 (допустимы увеличенные версии)');
  }

  return size;
}

function toDataUrl(buffer) {
  return `data:image/png;base64,${buffer.toString('base64')}`;
}

async function getSkinDataUrl(nickname) {
  const key = skinKey(nickname);
  if (!KEY_RE.test(key)) return null;

  try {
    const buffer = await fsp.readFile(path.join(LOCAL_DIR, `${key}.png`));
    validateSkin(buffer);
    return toDataUrl(buffer);
  } catch {
    return null;
  }
}

async function saveSkinFromFile(nickname, file) {
  const nick = normalizeNickname(nickname);
  const stat = await fsp.stat(file);
  if (!stat.isFile()) throw new Error('Файл скина не найден');
  if (stat.size > MAX_SKIN_BYTES) throw new Error('Файл скина слишком большой (максимум 2 МБ)');

  const buffer = await fsp.readFile(file);
  const size = validateSkin(buffer);

  await fsp.mkdir(LOCAL_DIR, { recursive: true });
  await fsp.writeFile(path.join(LOCAL_DIR, `${skinKey(nick)}.png`), buffer);
  await deploySkins();

  return { nickname: nick, dataUrl: toDataUrl(buffer), ...size };
}

async function removeSkin(nickname) {
  const key = skinKey(normalizeNickname(nickname));
  await fsp.rm(path.join(LOCAL_DIR, `${key}.png`), { force: true });
  await deploySkins();
}

async function listInstanceIds() {
  const entries = await fsp.readdir(instancesDir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

// Локальный скин важнее скачанного из общего каталога.
async function collectSkinSources() {
  const sources = new Map();

  for (const dir of [REMOTE_DIR, LOCAL_DIR]) {
    const entries = await fsp.readdir(dir).catch(() => []);
    for (const name of entries) {
      if (!name.endsWith('.png')) continue;

      const key = name.slice(0, -4);
      if (!KEY_RE.test(key)) continue;
      sources.set(key, path.join(dir, name));
    }
  }

  return sources;
}

async function deploySkins(targetId) {
  const sources = await collectSkinSources();
  const ids = targetId ? [safeId(targetId)] : await listInstanceIds();

  for (const id of ids) {
    const dir = path.join(instancesDir, id, 'CustomSkinLoader', 'LocalSkin', 'skins');
    await fsp.mkdir(dir, { recursive: true });

    const existing = await fsp.readdir(dir).catch(() => []);
    for (const name of existing) {
      if (!name.endsWith('.png')) continue;
      if (sources.has(name.slice(0, -4))) continue;
      await fsp.rm(path.join(dir, name), { force: true });
    }

    for (const [key, source] of sources) {
      await fsp.copyFile(source, path.join(dir, `${key}.png`));
    }
  }

  return sources.size;
}

/**
 * Скачивает общий каталог скинов из репозитория со сборками (skins/index.json
 * со списком никнеймов и skins/<nickname>.png). Ошибки сети не критичны —
 * остаются локальные и ранее скачанные скины.
 */
async function syncRemoteSkins() {
  const base = getSkinsUrl();
  if (!base) return 0;

  const index = await fetchJson(`${base}index.json`).catch(() => null);
  if (!index) return 0;

  const entries = Array.isArray(index) ? index : Array.isArray(index.skins) ? index.skins : [];
  const wanted = new Map();

  for (const entry of entries) {
    const value = typeof entry === 'string' ? entry : entry && entry.nickname;
    const nick = String(value || '').trim();
    if (!NICKNAME_RE.test(nick)) continue;
    wanted.set(skinKey(nick), nick);
  }

  await fsp.mkdir(REMOTE_DIR, { recursive: true });

  for (const name of await fsp.readdir(REMOTE_DIR).catch(() => [])) {
    if (!name.endsWith('.png')) continue;
    if (!wanted.has(name.slice(0, -4))) {
      await fsp.rm(path.join(REMOTE_DIR, name), { force: true }).catch(() => {});
    }
  }

  const results = await Promise.all(
    [...wanted].map(async ([key, nick]) => {
      const destination = path.join(REMOTE_DIR, `${key}.png`);
      try {
        await downloadToFile(`${base}${encodeURIComponent(nick)}.png`, destination);
        validateSkin(await fsp.readFile(destination));
        return true;
      } catch {
        await fsp.rm(destination, { force: true }).catch(() => {});
        return false;
      }
    })
  );

  await deploySkins();
  return results.filter(Boolean).length;
}

module.exports = {
  normalizeNickname,
  readPngSize,
  validateSkin,
  getSkinDataUrl,
  saveSkinFromFile,
  removeSkin,
  deploySkins,
  syncRemoteSkins,
};
