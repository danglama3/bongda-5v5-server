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
const MAX_PER_TEAM = 5;

const rooms = {};

function createRoom(roomId) {
  rooms[roomId] = {
    id: roomId,
    hostSocketId: null,
    guestSocketId: null,
    hostAccepted: false,
    guestAccepted: false,
    players: [],
    ball: { x: W / 2, y: H / 2, vx: 0, vy: 0, r: 9, lastTouchTeam: null },
    score: { blue: 0, red: 0 },
    phase: 'LOBBY',
    setPieceText: 'Chờ đủ 2 người đồng ý ghép trận',
    pauseTimer: 0,
    matchStarted: false
  };
  return rooms[roomId];
}

function getSpawnForPlayer(team, slot) {
  const blueSlots = [
    { x: FIELD_L + 160, y: H * 0.5,  num: 9 },
    { x: FIELD_L + 240, y: H * 0.3,  num: 10 },
    { x: FIELD_L + 240, y: H * 0.7,  num: 7 },
    { x: FIELD_L + 110, y: H * 0.25, num: 2 },
    { x: FIELD_L + 110, y: H * 0.75, num: 3 }
  ];
  const redSlots = [
    { x: FIELD_R - 160, y: H * 0.5,  num: 9 },
    { x: FIELD_R - 240, y: H * 0.3,  num: 11 },
    { x: FIELD_R - 240, y: H * 0.7,  num: 8 },
    { x: FIELD_R - 110, y: H * 0.25, num: 4 },
    { x: FIELD_R - 110, y: H * 0.75, num: 5 }
  ];
  const list = team === 'blue' ? blueSlots : redSlots;
  return list[slot % list.length];
}

function resetPositions(room) {
  const byTeam = { blue: 0, red: 0 };
  room.players.forEach(p => {
    const sp = getSpawnForPlayer(p.team, byTeam[p.team]++);
    p.num = sp.num;
    p.x = sp.x;
    p.y = sp.y;
    p.vx = 0;
    p.vy = 0;
  });
  room.ball.x = W / 2;
  room.ball.y = H / 2;
  room.ball.vx = 0;
  room.ball.vy = 0;
  room.ball.lastTouchTeam = null;
}

function emitLobbyStatus(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  const acceptedCount = (room.hostAccepted ? 1 : 0) + (room.guestAccepted ? 1 : 0);
  io.to(roomId).emit('lobbyStatus', {
    readyCount: acceptedCount,
    needed: 2,
    playerCount: room.players.length
  });
}

function assignPlayer(room, socketId, team, requestedTeam) {
  room.players = room.players.filter(p => p.socketId !== socketId);

  let chosenTeam = team;
  const countReq = room.players.filter(p => p.team === chosenTeam).length;
  const otherTeam = chosenTeam === 'blue' ? 'red' : 'blue';
  const countOther = room.players.filter(p => p.team === otherTeam).length;
  let switchedTeam = false;

  if (countReq >= MAX_PER_TEAM) {
    if (countOther >= MAX_PER_TEAM) return null;
    chosenTeam = otherTeam;
    switchedTeam = true;
  }

  const slotIdx = room.players.filter(p => p.team === chosenTeam).length;
  const sp = getSpawnForPlayer(chosenTeam, slotIdx);

  const player = {
    id: socketId,
    socketId,
    team: chosenTeam,
    num: sp.num,
    x: sp.x,
    y: sp.y,
    vx: 0,
    vy: 0,
    r: 16,
    speed: 4.1,
    input: { up: false, down: false, left: false, right: false, kick: false, pass: false }
  };

  room.players.push(player);
  io.to(socketId).emit('joined', {
    entityId: player.id,
    team: player.team,
    requestedTeam: requestedTeam || team,
    switchedTeam,
    num: player.num,
    roomId: room.id
  });
  return player;
}

function startMatchIfReady(room) {
  if (!room.hostAccepted || !room.guestAccepted || room.players.length < 2) return;

  // Đảm bảo 2 người đầu tiên đá đối đầu Xanh - Đỏ
  const p0 = room.players.find(p => p.socketId === room.hostSocketId) || room.players[0];
  const p1 = room.players.find(p => p.socketId === room.guestSocketId) || room.players[1];
  if (p0 && p1 && p0.team === p1.team) {
    p1.team = p0.team === 'blue' ? 'red' : 'blue';
    io.to(p1.socketId).emit('joined', {
      entityId: p1.id,
      team: p1.team,
      requestedTeam: p1.team,
      switchedTeam: true,
      num: p1.num,
      roomId: room.id
    });
  }

  room.matchStarted = true;
  room.score = { blue: 0, red: 0 };
  room.phase = 'PLAY';
  room.setPieceText = 'GHÉP TRẬN THÀNH CÔNG! BẮT ĐẦU';
  room.pauseTimer = 1.2;
  resetPositions(room);
  io.to(room.id).emit('matchStart', { roomId: room.id });
}

function findPassTarget(room, passer) {
  const mates = room.players.filter(p => p.team === passer.team && p.id !== passer.id);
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
    if (dist < 15) continue;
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

io.on('connection', (socket) => {
  socket.on('joinRoom', ({ roomId, team, isInvite }) => {
    roomId = (roomId || 'default').trim() || 'default';
    const requestedTeam = team === 'red' ? 'red' : 'blue';
    if (!rooms[roomId]) createRoom(roomId);
    const room = rooms[roomId];

    socket.join(roomId);
    socket.data.roomId = roomId;

    if (!room.hostSocketId && !isInvite) {
      room.hostSocketId = socket.id;
    } else if (!room.guestSocketId && socket.id !== room.hostSocketId) {
      room.guestSocketId = socket.id;
    } else if (!room.hostSocketId) {
      room.hostSocketId = socket.id;
    }

    const assigned = assignPlayer(room, socket.id, requestedTeam, requestedTeam);
    if (!assigned) return socket.emit('roomFull');

    emitLobbyStatus(roomId);
  });

  // Bạn bè bấm "Đồng ý chơi" từ link mời
  socket.on('guestAcceptInvite', () => {
    const room = rooms[socket.data.roomId];
    if (!room) return;

    if (!room.guestSocketId && socket.id !== room.hostSocketId) {
      room.guestSocketId = socket.id;
    }
    room.guestAccepted = true;
    emitLobbyStatus(room.id);

    if (room.hostSocketId && room.hostSocketId !== socket.id) {
      io.to(room.hostSocketId).emit('inviteAccepted', {
        roomId: room.id,
        guestTeam: room.players.find(p => p.socketId === socket.id)?.team || 'red'
      });
    } else {
      // Nếu chưa có host (VD test 1 mình), tự coi như sẵn sàng khi đủ 2 socket
      room.hostAccepted = true;
      startMatchIfReady(room);
    }
  });

  // Chủ phòng bấm "Chấp nhận ghép trận"
  socket.on('hostAcceptMatch', () => {
    const room = rooms[socket.data.roomId];
    if (!room) return;

    if (socket.id === room.hostSocketId || !room.hostSocketId) {
      room.hostSocketId = socket.id;
      room.hostAccepted = true;
    } else if (socket.id === room.guestSocketId) {
      room.guestAccepted = true;
    }

    emitLobbyStatus(room.id);
    startMatchIfReady(room);
  });

  socket.on('declineMatch', () => {
    const room = rooms[socket.data.roomId];
    if (!room) return;
    room.hostAccepted = false;
    room.guestAccepted = false;
    room.matchStarted = false;
    room.phase = 'LOBBY';
    room.setPieceText = 'Lời mời ghép trận đã bị từ chối';
    io.to(room.id).emit('matchDeclined');
    emitLobbyStatus(room.id);
  });

  socket.on('input', (input) => {
    const room = rooms[socket.data.roomId];
    if (!room || !input) return;
    const p = room.players.find(e => e.socketId === socket.id);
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

  socket.on('resetMatch', () => {
    const room = rooms[socket.data.roomId];
    if (!room) return;
    room.score = { blue: 0, red: 0 };
    room.phase = 'PLAY';
    room.setPieceText = '';
    resetPositions(room);
  });

  socket.on('disconnect', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room) return;

    if (room.hostSocketId === socket.id) {
      room.hostSocketId = null;
      room.hostAccepted = false;
    }
    if (room.guestSocketId === socket.id) {
      room.guestSocketId = null;
      room.guestAccepted = false;
    }

    room.players = room.players.filter(p => p.socketId !== socket.id);

    if (room.players.length < 2) {
      room.matchStarted = false;
      room.phase = 'LOBBY';
      room.setPieceText = 'Chờ đủ 2 người đồng ý ghép trận';
    }
    emitLobbyStatus(roomId);
  });
});

const TICK_RATE = 30;
const DT = 1 / TICK_RATE;

setInterval(() => {
  Object.values(rooms).forEach(room => {
    if (room.players.length === 0 || room.phase === 'LOBBY') {
      io.to(room.id).emit('state', packState(room));
      return;
    }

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

    room.players.forEach(p => {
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
          const mate = findPassTarget(room, p);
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
          ball.vx = Math.cos(ang) * 12.5;
          ball.vy = Math.sin(ang) * 12.5;
          ball.lastTouchTeam = p.team;
        }
        p.input.kick = false;
      }

      p.x = Math.max(FIELD_L + p.r, Math.min(FIELD_R - p.r, p.x + p.vx));
      p.y = Math.max(FIELD_T + p.r, Math.min(FIELD_B - p.r, p.y + p.vy));
    });

    for (let i = 0; i < room.players.length; i++) {
      for (let j = i + 1; j < room.players.length; j++) {
        const a = room.players[i];
        const b = room.players[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy);
        const min = a.r + b.r;
        if (d < min && d > 0) {
          const ov = (min - d) / 2;
          a.x -= (dx / d) * ov; a.y -= (dy / d) * ov;
          b.x += (dx / d) * ov; b.y += (dy / d) * ov;
        }
      }
    }

    room.players.forEach(p => {
      const dx = ball.x - p.x;
      const dy = ball.y - p.y;
      const d = Math.hypot(dx, dy);
      const min = p.r + ball.r;
      if (d < min && d > 0) {
        const nx = dx / d;
        const ny = dy / d;
        ball.x += nx * (min - d);
        ball.y += ny * (min - d);
        ball.vx = nx * 4.5 + p.vx * 0.85;
        ball.vy = ny * 4.5 + p.vy * 0.85;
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
    players: room.players.map(p => ({
      id: p.id,
      team: p.team,
      num: p.num,
      x: p.x,
      y: p.y,
      isHuman: true
    })),
    score: room.score,
    phase: room.phase,
    setPieceText: room.setPieceText,
    readyCount: (room.hostAccepted ? 1 : 0) + (room.guestAccepted ? 1 : 0)
  };
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server chạy tại cổng ${PORT}`));
