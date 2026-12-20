'use strict';

/**
 * Discord Rich Presence через локальный IPC Discord (без внешних зависимостей).
 * Кадр: int32LE opcode + int32LE длина + JSON.
 */

const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');

let session = null;
let generation = 0;

function ipcCandidates() {
  const names = Array.from({ length: 10 }, (_, index) => `discord-ipc-${index}`);

  if (process.platform === 'win32') {
    return names.flatMap((name) => [`\\\\?\\pipe\\${name}`, `\\\\.\\pipe\\${name}`]);
  }

  const bases = [...new Set([process.env.XDG_RUNTIME_DIR, process.env.TMPDIR, '/tmp'].filter(Boolean))];
  return names.flatMap((name) => bases.map((base) => path.join(base, name)));
}

function encodeFrame(op, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const head = Buffer.alloc(8);
  head.writeInt32LE(op, 0);
  head.writeInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

function openSession(clientId) {
  return new Promise((resolve, reject) => {
    const candidates = ipcCandidates();
    let index = 0;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const next = () => {
      if (settled) return;
      if (index >= candidates.length) {
        fail(new Error('Discord IPC недоступен'));
        return;
      }

      const socket = net.connect(candidates[index++]);
      let connected = false;
      let tried = false;

      const retry = () => {
        if (connected || tried || settled) return;
        tried = true;
        socket.destroy();
        next();
      };

      socket.setTimeout(1000, retry);
      socket.once('error', retry);
      socket.once('connect', () => {
        connected = true;
        socket.setTimeout(0);
        socket.removeListener('error', retry);
        socket.write(encodeFrame(0, { v: 1, client_id: clientId }));

        let buffer = Buffer.alloc(0);
        let ready = false;

        socket.on('data', (chunk) => {
          buffer = Buffer.concat([buffer, chunk]);

          while (buffer.length >= 8) {
            const op = buffer.readInt32LE(0);
            const length = buffer.readInt32LE(4);
            if (buffer.length < 8 + length) break;

            const body = buffer.subarray(8, 8 + length).toString('utf8');
            buffer = buffer.subarray(8 + length);

            let message = null;
            try {
              message = JSON.parse(body);
            } catch {
              // некорректный кадр игнорируем
            }

            if (op === 3) {
              socket.write(encodeFrame(4, message || {}));
            } else if (op === 2) {
              socket.destroy();
            } else if (op === 1 && !ready) {
              ready = true;
              settled = true;
              resolve({ socket });
            }
          }
        });

        socket.once('close', () => fail(new Error('Discord закрыл соединение')));
        socket.once('error', () => fail(new Error('Ошибка соединения с Discord')));
      });
    };

    next();
  });
}

function sendActivity(socket, activity) {
  socket.write(
    encodeFrame(1, {
      cmd: 'SET_ACTIVITY',
      args: { pid: process.pid, activity },
      nonce: crypto.randomUUID(),
    })
  );
}

function clip(value) {
  const text = String(value || '').trim().slice(0, 128);
  return text.length >= 2 ? text : '';
}

async function startPresence({ clientId, details, state, startedAt } = {}) {
  const id = String(clientId || '').trim();
  const token = ++generation;
  if (!id) return;

  let opened;
  try {
    opened = await openSession(id);
  } catch {
    return;
  }

  if (token !== generation) {
    opened.socket.destroy();
    return;
  }

  session = opened;
  const socket = opened.socket;
  const drop = () => {
    if (session === opened) session = null;
  };
  socket.once('close', drop);
  socket.on('error', drop);

  const activity = {
    type: 0,
    details: clip(details),
    timestamps: { start: Math.floor((Number(startedAt) || Date.now()) / 1000) },
  };
  const stateText = clip(state);
  if (stateText) activity.state = stateText;

  try {
    sendActivity(socket, activity);
  } catch {
    drop();
    socket.destroy();
  }
}

function stopPresence() {
  generation += 1;
  const current = session;
  session = null;
  if (!current) return;

  try {
    sendActivity(current.socket, null);
  } catch {
    // соединение уже закрыто
  }
  current.socket.end();
}

module.exports = {
  startPresence,
  stopPresence,
};
