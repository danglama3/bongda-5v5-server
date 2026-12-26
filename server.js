const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

const W = 960;
const H = 560;
const PITCH_PAD = 40;
const FIELD_L = PITCH_PAD;
const FIELD_R = W - PITCH_PAD;
const FIELD_T = PITCH_PAD;
const FIELD_B = H - PITCH_PAD;

const GOAL_H = 150;
const GOAL_TOP = (H - GOAL_H) / 2;
const GOAL_BOTTOM = GOAL_TOP + GOAL_H;

const rooms = {};

const SPAWNS = {
  blue: [
    { role: 'GK',  x: FIELD_L + 35,  y: H / 2,     num: 1 },
    { role: 'DEF', x: FIELD_L + 150, y: H * 0.3,   num: 2 },
    { role: 'DEF', x: FIELD_L + 150, y: H * 0.7,   num: 3 },
    { role: 'FWD', x: FIELD_L + 300, y: H * 0.35,  num: 9 },
    { role: 'FWD', x: FIELD_L + 330, y: H * 0.65,  num: 10 }
  ],
  red: [
    { role: 'GK',  x: FIELD_R - 35,  y: H / 2,     num: 1 },
    { role: 'DEF', x: FIELD_R - 150, y: H * 0.3,   num: 4 },
    { role: 'DEF', x: FIELD_R - 150, y: H * 0.7,   num: 5 },
    { role: 'FWD', x: FIELD_R - 300, y: H * 0.35,  num: 7 },
    { role: 'FWD', x: FIELD_R - 330, y: H * 0.65,  num: 11 }
  ]
};

const MENT_OFFSET = {
  defense: -115,
  balance: 0,
  attack: 125
};

function createRoom(roomId) {
  const entities = [];
  ['blue', 'red'].forEach(team => {
    SPAWNS[team].forEach((sp, idx) => {
      entities.push({
        id: `${team}_${idx}`,
        team,
        slot: idx,
        role: sp.role,
        num: sp.num,
        x: sp.x,
        y: sp.y,
        homeX: sp.x,
        homeY: sp.y,
        vx: 0,
        vy: 0,
        r: 16,
        speed: sp.role === 'GK' ? 3.3 : 3.7,
        socketId: null,
        input: { up: false, down: false, left: false, right: false, kick: false, pass: false }
      });
    });
  });

  rooms[roomId] = {
    id: roomId,
    entities,
    ball: { x: W / 2, y: H / 2, vx: 0, vy: 0, r: 9, lastTouchTeam: null },
    score: { blue: 0, red: 0 },
    mentality: { blue: 'balance', red: 'balance' },
    phase: 'LOBBY',
    setPieceText: 'Chờ đủ 2 người bấm Đồng ý chơi',
    pauseTimer: 0,
    stuckTimer: 0,
    readySockets: new Set(),
    matchStarted: false
  };
  return rooms[roomId];
}

function getTargetHomeX(room, p) {
  if (p.role === 'GK') return p.homeX;
  const dir = p.team === 'blue' ? 1 : -1;
  const offset = (MENT_OFFSET[room.mentality[p.team]] || 0) * dir;
  return Math.max(FIELD_L + 60, Math.min(FIELD_R - 60, p.homeX + offset));
}

function findTeammateToPass(room, passer) {
  const mates = room.entities.filter(e => e.team === passer.team && e.id !== passer.id);
  if (!mates.length) return null;

  const dirX = (passer.input.right ? 1 : 0) - (passer.input.left ? 1 : 0);
  const dirY = (passer.input.down ? 1 : 0) - (passer.input.up ? 1 : 0);
  const hasDir = dirX !== 0 || dirY !== 0;

  let best = null;
  let bestScore = Infinity;

  for (const m of mates) {
    const dx = m.x - passer.x;
    const dy = m.y - passer.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 20) continue;

    if (hasDir) {
      const len = Math.hypot(dirX, dirY);
      const dot = (dx / dist) * (dirX / len) + (dy / dist) * (dirY / len);
      if (dot < 0.1) continue;
      const score = dist / (dot + 0.35);
      if (score < bestScore) { bestScore = score; best = m; }
    } else if (dist < bestScore) {
      bestScore = dist;
      best = m;
    }
  }
  return best || mates[0];
}

function switchPlayer(room, socket, current) {
  const ball = room.ball;
  const candidates = room.entities
    .filter(e => e.team === current.team && e.id !== current.id && (!e.socketId || e.socketId === socket.id))
    .sort((a, b) => Math.hypot(a.x - ball.x, a.y - ball.y) - Math.hypot(b.x - ball.x, b.y - ball.y));

  const next = candidates[0];
  if (!next) return;

  current.socketId = null;
  current.input = { up: false, down: false, left: false, right: false, kick: false, pass: false };

  next.socketId = socket.id;
  socket.data.entityId = next.id;
  socket.emit('joined', {
    entityId: next.id,
    team: next.team,
    requestedTeam: next.team,
    switchedTeam: false,
    num: next.num,
    roomId: room.id
  });
}

function resetPositions(room) {
  room.entities.forEach(p => {
    p.x = p.homeX;
    p.y = p.homeY;
    p.vx = 0;
    p.vy = 0;
  });
  room.ball.x = W / 2;
  room.ball.y = H / 2;
  room.ball.vx = 0;
  room.ball.vy = 0;
  room.ball.lastTouchTeam = null;
  room.stuckTimer = 0;
}

function emitLobbyStatus(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  const connectedCount = io.sockets.adapter.rooms.get(roomId)?.size || 0;
  io.to(roomId).emit('lobbyStatus', {
    readyCount: room.readySockets.size,
    needed: 2,
    connectedCount
  });
}

io.on('connection', (socket) => {
  socket.on('joinRoom', ({ roomId, team }) => {
    roomId = (roomId || 'default').trim() || 'default';
    const requestedTeam = team === 'red' ? 'red' : 'blue';
    if (!rooms[roomId]) createRoom(roomId);
    const room = rooms[roomId];

    // Giải phóng slot cũ nếu socket này đổi đội hoặc rejoin
    room.entities.forEach(e => {
      if (e.socketId === socket.id) {
        e.socketId = null;
        e.input = { up: false, down: false, left: false, right: false, kick: false, pass: false };
      }
    });

    // Ưu tiên đúng đội được mời (ưu tiên tiền đạo/slot trống của đội đó)
    let chosen = room.entities.find(p => p.team === requestedTeam && !p.socketId && p.role !== 'GK')
      || room.entities.find(p => p.team === requestedTeam && !p.socketId);
    let switchedTeam = false;

    if (!chosen) {
      chosen = room.entities.find(p => !p.socketId && p.role !== 'GK')
        || room.entities.find(p => !p.socketId);
      switchedTeam = Boolean(chosen);
    }

    if (!chosen) return socket.emit('roomFull');

    chosen.socketId = socket.id;
    socket.join(roomId);
    socket.data.roomId = roomId;
    socket.data.entityId = chosen.id;
    socket.emit('joined', {
      entityId: chosen.id,
      team: chosen.team,
      requestedTeam,
      switchedTeam,
      num: chosen.num,
      roomId
    });
    emitLobbyStatus(roomId);
  });

  socket.on('readyMatch', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room) return;

    room.readySockets.add(socket.id);
    emitLobbyStatus(roomId);

    if (room.readySockets.size >= 2 && !room.matchStarted) {
      room.matchStarted = true;
      room.score = { blue: 0, red: 0 };
      room.mentality = { blue: 'balance', red: 'balance' };
      room.phase = 'PLAY';
      room.setPieceText = 'GHÉP TRẬN THÀNH CÔNG! BẮT ĐẦU';
      room.pauseTimer = 1.2;
      resetPositions(room);
      io.to(roomId).emit('matchStart', { roomId });
    }
  });

  socket.on('input', (input) => {
    const room = rooms[socket.data.roomId];
    if (!room || !input) return;
    const p = room.entities.find(e => e.id === socket.data.entityId);
    if (!p) return;
    p.input = {
      up: Boolean(input.up),
      down: Boolean(input.down),
      left: Boolean(input.left),
      right: Boolean(input.right),
      kick: Boolean(input.kick),
      pass: Boolean(input.pass)
    };
  });

  socket.on('switchPlayer', () => {
    const room = rooms[socket.data.roomId];
    if (!room) return;
    const p = room.entities.find(e => e.id === socket.data.entityId);
    if (p) switchPlayer(room, socket, p);
  });

  socket.on('setMentality', (mode) => {
    const room = rooms[socket.data.roomId];
    if (!room || !['defense', 'balance', 'attack'].includes(mode)) return;
    const p = room.entities.find(e => e.id === socket.data.entityId);
    if (!p) return;
    room.mentality[p.team] = mode;
  });

  socket.on('resetMatch', () => {
    const room = rooms[socket.data.roomId];
    if (!room) return;
    room.score = { blue: 0, red: 0 };
    room.mentality = { blue: 'balance', red: 'balance' };
    room.phase = 'PLAY';
    room.setPieceText = '';
    resetPositions(room);
  });

  socket.on('disconnect', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room) return;

    room.readySockets.delete(socket.id);
    if (room.readySockets.size < 2) {
      room.matchStarted = false;
    }

    const p = room.entities.find(e => e.id === socket.data.entityId);
    if (p) {
      p.socketId = null;
      p.input = { up: false, down: false, left: false, right: false, kick: false, pass: false };
    }
    emitLobbyStatus(roomId);
  });
});

const TICK_RATE = 30;
const DT = 1 / TICK_RATE;

setInterval(() => {
  Object.values(rooms).forEach(room => {
    if (room.pauseTimer > 0) {
      room.pauseTimer -= DT;
      if (room.pauseTimer <= 0) {
        if (room.phase === 'GOAL') resetPositions(room);
        room.phase = 'PLAY';
        room.setPieceText = '';
      }
      io.to(room.id).emit('state', packState(room));
      return;
    }

    const ball = room.ball;

    const chaser = { blue: null, red: null };
    ['blue', 'red'].forEach(team => {
      const bots = room.entities.filter(e => e.team === team && !e.socketId && e.role !== 'GK');
      bots.sort((a, b) => Math.hypot(a.x - ball.x, a.y - ball.y) - Math.hypot(b.x - ball.x, b.y - ball.y));
      if (bots[0]) chaser[team] = bots[0].id;
    });

    const nearCorner =
      (ball.x < FIELD_L + 38 || ball.x > FIELD_R - 38) &&
      (ball.y < FIELD_T + 38 || ball.y > FIELD_B - 38);
    const ballSpeed = Math.hypot(ball.vx, ball.vy);
    if (nearCorner && ballSpeed < 1.6) {
      room.stuckTimer += DT;
      if (room.stuckTimer > 1.2) {
        const toCenterX = W / 2 - ball.x;
        const toCenterY = H / 2 - ball.y;
        const len = Math.hypot(toCenterX, toCenterY) || 1;
        ball.vx = (toCenterX / len) * 6.5;
        ball.vy = (toCenterY / len) * 6.5;
        room.stuckTimer = 0;
      }
    } else {
      room.stuckTimer = 0;
    }

    room.entities.forEach(p => {
      const targetHomeX = getTargetHomeX(room, p);

      if (p.socketId) {
        const dx = (p.input.right ? 1 : 0) - (p.input.left ? 1 : 0);
        const dy = (p.input.down ? 1 : 0) - (p.input.up ? 1 : 0);
        if (dx || dy) {
          const len = Math.hypot(dx, dy);
          p.vx = (dx / len) * p.speed;
          p.vy = (dy / len) * p.speed;
        } else {
          p.vx *= 0.72;
          p.vy *= 0.72;
        }

        const dist = Math.hypot(ball.x - p.x, ball.y - p.y);
        if (p.input.pass) {
          if (dist < p.r + ball.r + 24) {
            const mate = findTeammateToPass(room, p);
            const ang = mate
              ? Math.atan2(mate.y - ball.y, mate.x - ball.x)
              : Math.atan2(ball.y - p.y, ball.x - p.x);
            const spd = mate
              ? Math.min(11.5, Math.max(6.8, Math.hypot(mate.x - ball.x, mate.y - ball.y) * 0.032))
              : 8.5;
            ball.vx = Math.cos(ang) * spd;
            ball.vy = Math.sin(ang) * spd;
            ball.lastTouchTeam = p.team;
          }
          p.input.pass = false;
        }

        if (p.input.kick) {
          if (dist < p.r + ball.r + 22) {
            const ang = Math.atan2(ball.y - p.y, ball.x - p.x);
            ball.vx = Math.cos(ang) * 12.2;
            ball.vy = Math.sin(ang) * 12.2;
            ball.lastTouchTeam = p.team;
          }
          p.input.kick = false;
        }
      } else {
        let tx = targetHomeX;
        let ty = p.homeY;
        const dBall = Math.hypot(ball.x - p.x, ball.y - p.y);

        if (p.role === 'GK') {
          ty = Math.max(GOAL_TOP + 16, Math.min(GOAL_BOTTOM - 16, ball.y));
        } else if (chaser[p.team] === p.id && dBall < 240) {
          tx = ball.x;
          ty = ball.y;
        } else {
          tx = targetHomeX + (ball.x - W / 2) * 0.18;
          ty = p.homeY + (ball.y - H / 2) * 0.18;
        }

        const dx = tx - p.x;
        const dy = ty - p.y;
        const d = Math.hypot(dx, dy);
        if (d > 8) {
          p.vx = (dx / d) * (p.speed * 0.72);
          p.vy = (dy / d) * (p.speed * 0.72);
        } else {
          p.vx *= 0.7;
          p.vy *= 0.7;
        }

        if (dBall < p.r + ball.r + 5) {
          const aimX = p.team === 'blue' ? FIELD_R : FIELD_L;
          const aimY = H / 2 + (Math.random() - 0.5) * 90;
          const ang = Math.atan2(aimY - ball.y, aimX - ball.x);
          ball.vx = Math.cos(ang) * 8.5;
          ball.vy = Math.sin(ang) * 8.5;
          ball.lastTouchTeam = p.team;
        }
      }

      p.x = Math.max(FIELD_L + p.r, Math.min(FIELD_R - p.r, p.x + p.vx));
      p.y = Math.max(FIELD_T + p.r, Math.min(FIELD_B - p.r, p.y + p.vy));
    });

    for (let i = 0; i < room.entities.length; i++) {
      for (let j = i + 1; j < room.entities.length; j++) {
        const a = room.entities[i];
        const b = room.entities[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy);
        const min = a.r + b.r + 4;
        if (d < min && d > 0) {
          const ov = (min - d) * 0.65;
          a.x -= (dx / d) * ov; a.y -= (dy / d) * ov;
          b.x += (dx / d) * ov; b.y += (dy / d) * ov;
        }
      }
    }

    room.entities.forEach(p => {
      const dx = ball.x - p.x;
      const dy = ball.y - p.y;
      const d = Math.hypot(dx, dy);
      const min = p.r + ball.r;
      if (d < min && d > 0) {
        const nx = dx / d;
        const ny = dy / d;
        ball.x += nx * (min - d);
        ball.y += ny * (min - d);
        ball.vx = nx * 4.2 + p.vx * 0.8;
        ball.vy = ny * 4.2 + p.vy * 0.8;
        ball.lastTouchTeam = p.team;
      }
    });

    ball.x += ball.vx;
    ball.y += ball.vy;
    ball.vx *= 0.985;
    ball.vy *= 0.985;

    if (ball.y - ball.r < FIELD_T) {
      ball.y = FIELD_T + ball.r;
      ball.vy = Math.abs(ball.vy) * 0.85;
    } else if (ball.y + ball.r > FIELD_B) {
      ball.y = FIELD_B - ball.r;
      ball.vy = -Math.abs(ball.vy) * 0.85;
    }

    if (ball.x - ball.r < FIELD_L) {
      if (ball.y > GOAL_TOP && ball.y < GOAL_BOTTOM) {
        room.score.red++;
        room.phase = 'GOAL';
        room.setPieceText = 'VÀOOO! ĐỘI ĐỎ GHI BÀN';
        room.pauseTimer = 1.6;
      } else {
        ball.x = FIELD_L + ball.r;
        ball.vx = Math.abs(ball.vx) * 0.85;
      }
    } else if (ball.x + ball.r > FIELD_R) {
      if (ball.y > GOAL_TOP && ball.y < GOAL_BOTTOM) {
        room.score.blue++;
        room.phase = 'GOAL';
        room.setPieceText = 'VÀOOO! ĐỘI XANH GHI BÀN';
        room.pauseTimer = 1.6;
      } else {
        ball.x = FIELD_R - ball.r;
        ball.vx = -Math.abs(ball.vx) * 0.85;
      }
    }

    io.to(room.id).emit('state', packState(room));
  });
}, 1000 / TICK_RATE);

function packState(room) {
  return {
    ball: room.ball,
    players: room.entities.map(p => ({
      id: p.id, team: p.team, num: p.num, role: p.role,
      x: p.x, y: p.y, isHuman: Boolean(p.socketId)
    })),
    score: room.score,
    mentality: room.mentality,
    phase: room.phase,
    setPieceText: room.setPieceText,
    readyCount: room.readySockets.size
  };
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server chạy tại cổng ${PORT}`));
