'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { io: createClient } = require('socket.io-client');
const { createServer } = require('../server');

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const client = createClient(url, { transports: ['websocket'], forceNew: true });
    const timer = setTimeout(() => {
      client.close();
      reject(new Error('client connection timed out'));
    }, 5000);
    client.once('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('connect_error', (error) => {
      clearTimeout(timer);
      client.close();
      reject(error);
    });
  });
}

function emitAck(client, event, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${event} timed out`)), 5000);
    client.emit(event, payload, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

function waitForState(client, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off('state', handler);
      reject(new Error('state broadcast timed out'));
    }, 5000);
    function handler(room) {
      if (!predicate(room)) return;
      clearTimeout(timer);
      client.off('state', handler);
      resolve(room);
    }
    client.on('state', handler);
  });
}

test('four socket clients create, join, start and play a synchronized game', async () => {
  const rolls = [0.99, 0.99, 0.0];
  let rollIndex = 0;
  let nextId = 0;
  const { close, server } = createServer({
    codeGenerator: () => 'ROOM01',
    idGenerator: () => `id-${(nextId += 1)}`,
    rng: () => rolls[Math.min(rollIndex++, rolls.length - 1)],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  const clients = [];

  try {
    const host = await connectClient(url);
    clients.push(host);
    const created = await emitAck(host, 'room:create', { name: 'Red' });
    assert.equal(created.ok, true);
    assert.equal(created.room.code, 'ROOM01');
    assert.equal(created.room.players.length, 1);

    const green = await connectClient(url);
    const yellow = await connectClient(url);
    const blue = await connectClient(url);
    clients.push(green, yellow, blue);

    const joins = await Promise.all([
      emitAck(green, 'room:join', { code: 'ROOM01', name: 'Green' }),
      emitAck(yellow, 'room:join', { code: 'ROOM01', name: 'Yellow' }),
      emitAck(blue, 'room:join', { code: 'ROOM01', name: 'Blue' }),
    ]);
    assert.deepEqual(joins.map((join) => join.ok), [true, true, true]);
    assert.deepEqual(
      joins.map((join) => join.room.players.length),
      [2, 3, 4],
    );

    const deniedStart = await emitAck(green, 'room:start', {});
    assert.equal(deniedStart.ok, false);
    assert.match(deniedStart.error, /host/);

    const playingState = waitForState(green, (room) => room.status === 'playing');
    const started = await emitAck(host, 'room:start', {});
    assert.equal(started.ok, true);
    assert.equal(started.room.status, 'playing');
    await playingState;

    const firstRoll = await emitAck(host, 'game:roll', {});
    assert.equal(firstRoll.ok, true);
    assert.equal(firstRoll.result.value, 6);
    assert.equal(firstRoll.room.game.moves.length, 4);

    const firstMove = await emitAck(host, 'game:move', { tokenIndex: 0 });
    assert.equal(firstMove.ok, true);
    assert.equal(firstMove.room.game.tokens.red[0], 0);
    assert.equal(firstMove.room.game.turn, 'red');

    const secondRoll = await emitAck(host, 'game:roll', {});
    assert.equal(secondRoll.result.value, 6);
    const secondMove = await emitAck(host, 'game:move', { tokenIndex: 1 });
    assert.equal(secondMove.room.game.tokens.red[1], 0);

    const thirdRoll = await emitAck(host, 'game:roll', {});
    assert.equal(thirdRoll.result.value, 1);
    const thirdMove = await emitAck(host, 'game:move', { tokenIndex: 0 });
    assert.equal(thirdMove.room.game.tokens.red[0], 1);
    assert.equal(thirdMove.room.game.turn, 'green');

    const greenRoll = await emitAck(green, 'game:roll', {});
    assert.equal(greenRoll.ok, true);
    assert.equal(greenRoll.result.passed, true);
    assert.equal(greenRoll.room.game.turn, 'yellow');

    const outOfTurn = await emitAck(host, 'game:roll', {});
    assert.equal(outOfTurn.ok, false);
    assert.match(outOfTurn.error, /turn/);
  } finally {
    clients.forEach((client) => client.close());
    await close();
  }
});

test('room preview endpoint reports seats and hides private seat data', async () => {
  let nextId = 0;
  const { close, server } = createServer({
    codeGenerator: () => 'PREV01',
    idGenerator: () => `preview-${(nextId += 1)}`,
    rng: () => 0.99,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  const clients = [];
  try {
    const host = await connectClient(url);
    clients.push(host);
    const created = await emitAck(host, 'room:create', { name: 'Red' });
    assert.equal(created.ok, true);

    const previewResponse = await fetch(`${url}/api/rooms/prev01`);
    assert.equal(previewResponse.status, 200);
    const preview = await previewResponse.json();
    assert.equal(preview.code, 'PREV01');
    assert.equal(preview.status, 'lobby');
    assert.equal(preview.maxPlayers, 4);
    assert.equal(preview.seatsAvailable, 3);
    assert.equal(preview.canStart, false);
    assert.equal(preview.players.length, 1);
    assert.equal(preview.players[0].name, 'Red');
    assert.equal(preview.players[0].color, 'red');
    assert.equal(preview.players[0].connected, true);
    assert.equal(preview.players[0].isHost, true);
    assert.equal('id' in preview.players[0], false);
    assert.equal('token' in preview.players[0], false);
    assert.equal('socketId' in preview.players[0], false);
    assert.equal('game' in preview, false);
    assert.equal('hostId' in preview, false);

    const missing = await fetch(`${url}/api/rooms/nope99`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'Room not found' });

    const green = await connectClient(url);
    const yellow = await connectClient(url);
    const blue = await connectClient(url);
    clients.push(green, yellow, blue);
    const joins = await Promise.all([
      emitAck(green, 'room:join', { code: 'PREV01', name: 'Green' }),
      emitAck(yellow, 'room:join', { code: 'PREV01', name: 'Yellow' }),
      emitAck(blue, 'room:join', { code: 'PREV01', name: 'Blue' }),
    ]);
    assert.deepEqual(joins.map((join) => join.ok), [true, true, true]);

    const full = await (await fetch(`${url}/api/rooms/PREV01`)).json();
    assert.equal(full.seatsAvailable, 0);
    assert.equal(full.canStart, true);
    assert.equal(full.players.length, 4);
    assert.deepEqual(
      full.players.map((player) => player.color),
      ['red', 'green', 'yellow', 'blue'],
    );
  } finally {
    clients.forEach((client) => client.close());
    server.closeAllConnections?.();
    await close();
  }
});
