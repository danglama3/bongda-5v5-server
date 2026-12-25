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

function createRoom(roomId) {
  const bots = [];

  ['blue', 'red'].forEach(team => {
    SPAWNS[team].forEach((sp, idx) => {
      bots.push({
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
        speed: sp.role === 'GK' ? 3.2 : 3.5,
        socketId: null,
        input: { up: false, down: false, left: false, right: false, kick: false }
      });
    });
  });

  rooms[roomId] = {
    id: roomId,
    entities: bots,
    ball: {
      x: W / 2, y: H / 2, vx: 0, vy: 0, r: 9,
      lastTouchTeam: null
    },
    score: { blue: 0, red: 0 },
    timeLeft: 180,
    phase: 'PLAY',
    setPieceText: '',
    pauseTimer: 0
  };
  return rooms[roomId];
}

function resetPositions(room, kickOffBall = true) {
  room.entities.forEach(p => {
    p.x = p.homeX;
    p.y = p.homeY;
    p.vx = 0;
    p.vy = 0;
  });
  if (kickOffBall) {
    room.ball.x = W / 2;
    room.ball.y = H / 2;
    room.ball.vx = 0;
    room.ball.vy = 0;
    room.ball.lastTouchTeam = null;
  }
}

io.on('connection', (socket) => {
  socket.on('joinRoom', ({ roomId, team }) => {
    if (!roomId) roomId = 'default';
    if (!rooms[roomId]) createRoom(roomId);
    const room = rooms[roomId];

    let chosen = room.entities.find(p => p.team === team && !p.socketId);
    if (!chosen) chosen = room.entities.find(p => !p.socketId);

    if (chosen) {
      chosen.socketId = socket.id;
      socket.join(roomId);
      socket.data.roomId = roomId;
      socket.data.entityId = chosen.id;
      socket.emit('joined', { entityId: chosen.id, team: chosen.team, num: chosen.num, roomId });
    } else {
      socket.emit('roomFull');
    }
  });

  socket.on('input', (input) => {
    const room = rooms[socket.data.roomId];
    if (!room) return;
    const p = room.entities.find(e => e.id === socket.data.entityId);
    if (p) p.input = input;
  });

  socket.on('resetMatch', () => {
    const room = rooms[socket.data.roomId];
    if (!room) return;
    room.score = { blue: 0, red: 0 };
    room.timeLeft = 180;
    room.phase = 'PLAY';
    room.setPieceText = '';
    resetPositions(room);
  });

  socket.on('disconnect', () => {
    const room = rooms[socket.data.roomId];
    if (!room) return;
    const p = room.entities.find(e => e.id === socket.data.entityId);
    if (p) {
      p.socketId = null;
      p.input = { up: false, down: false, left: false, right: false, kick: false };
    }
  });
});

setInterval(() => {
  Object.values(rooms).forEach(room => {
    if (room.pauseTimer > 0) {
      room.pauseTimer -= 1 / 60;
      if (room.pauseTimer <= 0) {
        if (room.phase === 'GOAL') resetPositions(room);
        room.phase = 'PLAY';
        room.setPieceText = '';
      }
      io.to(room.id).emit('state', packState(room));
      return;
    }

    const ball = room.ball;

    room.entities.forEach(p => {
      if (p.socketId) {
        let dx = (p.input.right ? 1 : 0) - (p.input.left ? 1 : 0);
        let dy = (p.input.down ? 1 : 0) - (p.input.up ? 1 : 0);
        if (dx || dy) {
          const len = Math.hypot(dx, dy);
          p.vx = (dx / len) * p.speed;
          p.vy = (dy / len) * p.speed;
        } else {
          p.vx *= 0.7;
          p.vy *= 0.7;
        }

        if (p.input.kick) {
          const dist = Math.hypot(ball.x - p.x, ball.y - p.y);
          if (dist < p.r + ball.r + 18) {
            const ang = Math.atan2(ball.y - p.y, ball.x - p.x);
            ball.vx = Math.cos(ang) * 11;
            ball.vy = Math.sin(ang) * 11;
            ball.lastTouchTeam = p.team;
          }
          p.input.kick = false;
        }
      } else {
        let tx = p.homeX;
        let ty = p.homeY;
        const dBall = Math.hypot(ball.x - p.x, ball.y - p.y);

        if (p.role === 'GK') {
          ty = Math.max(GOAL_TOP + 16, Math.min(GOAL_BOTTOM - 16, ball.y));
        } else if (dBall < 150) {
          tx = ball.x;
          ty = ball.y;
        } else {
          tx = p.homeX + (ball.x - W / 2) * 0.25;
          ty = p.homeY + (ball.y - H / 2) * 0.25;
        }

        const dx = tx - p.x;
        const dy = ty - p.y;
        const d = Math.hypot(dx, dy);
        if (d > 5) {
          p.vx = (dx / d) * (p.speed * 0.78);
          p.vy = (dy / d) * (p.speed * 0.78);
        } else {
          p.vx *= 0.7;
          p.vy *= 0.7;
        }

        if (dBall < p.r + ball.r + 4) {
          const targetGoalX = p.team === 'blue' ? FIELD_R : FIELD_L;
          const ang = Math.atan2(H / 2 - ball.y + (Math.random() - 0.5) * 60, targetGoalX - ball.x);
          ball.vx = Math.cos(ang) * 7.5;
          ball.vy = Math.sin(ang) * 7.5;
          ball.lastTouchTeam = p.team;
        }
      }

      p.x = Math.max(16, Math.min(W - 16, p.x + p.vx));
      p.y = Math.max(16, Math.min(H - 16, p.y + p.vy));
    });

    for (let i = 0; i < room.entities.length; i++) {
      for (let j = i + 1; j < room.entities.length; j++) {
        const a = room.entities[i];
        const b = room.entities[j];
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
      triggerOut(room, ball.x, FIELD_T + 14, 'ĐÁ BIÊN');
    } else if (ball.y + ball.r > FIELD_B) {
      triggerOut(room, ball.x, FIELD_B - 14, 'ĐÁ BIÊN');
    }

    if (ball.x - ball.r < FIELD_L) {
      if (ball.y > GOAL_TOP && ball.y < GOAL_BOTTOM) {
        room.score.red++;
        room.phase = 'GOAL';
        room.setPieceText = 'VÀOOO! ĐỘI ĐỎ GHI BÀN';
        room.pauseTimer = 1.6;
      } else if (ball.lastTouchTeam === 'blue') {
        const cornerY = ball.y < H / 2 ? FIELD_T + 12 : FIELD_B - 12;
        triggerOut(room, FIELD_L + 12, cornerY, 'PHẠT GÓC (ĐỘI ĐỎ)');
      } else {
        triggerOut(room, FIELD_L + 55, H / 2, 'PHÁT BÓNG LÊN (ĐỘI XANH)');
      }
    } else if (ball.x + ball.r > FIELD_R) {
      if (ball.y > GOAL_TOP && ball.y < GOAL_BOTTOM) {
        room.score.blue++;
        room.phase = 'GOAL';
        room.setPieceText = 'VÀOOO! ĐỘI XANH GHI BÀN';
        room.pauseTimer = 1.6;
      } else if (ball.lastTouchTeam === 'red') {
        const cornerY = ball.y < H / 2 ? FIELD_T + 12 : FIELD_B - 12;
        triggerOut(room, FIELD_R - 12, cornerY, 'PHẠT GÓC (ĐỘI XANH)');
      } else {
        triggerOut(room, FIELD_R - 55, H / 2, 'PHÁT BÓNG LÊN (ĐỘI ĐỎ)');
      }
    }

    io.to(room.id).emit('state', packState(room));
  });
}, 1000 / 60);

function triggerOut(room, newX, newY, text) {
  room.ball.x = Math.max(FIELD_L + 12, Math.min(FIELD_R - 12, newX));
  room.ball.y = Math.max(FIELD_T + 12, Math.min(FIELD_B - 12, newY));
  room.ball.vx = 0;
  room.ball.vy = 0;
  room.phase = 'OUT';
  room.setPieceText = text;
  room.pauseTimer = 1.0;
}

function packState(room) {
  return {
    ball: room.ball,
    players: room.entities.map(p => ({
      id: p.id, team: p.team, num: p.num, role: p.role,
      x: p.x, y: p.y, isHuman: Boolean(p.socketId)
    })),
    score: room.score,
    phase: room.phase,
    setPieceText: room.setPieceText
  };
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server chạy tại cổng ${PORT}`));
