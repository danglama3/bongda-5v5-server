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

const FORMATIONS = {
  '1-2-2': [
    { role: 'GK',  xRatio: 0.06, y: 0.50, num: 1 },
    { role: 'DEF', xRatio: 0.22, y: 0.28, num: 2 },
    { role: 'DEF', xRatio: 0.22, y: 0.72, num: 3 },
    { role: 'FWD', xRatio: 0.39, y: 0.34, num: 9 },
    { role: 'FWD', xRatio: 0.42, y: 0.66, num: 10 }
  ],
  '1-1-3': [
    { role: 'GK',  xRatio: 0.06, y: 0.50, num: 1 },
    { role: 'MID', xRatio: 0.23, y: 0.50, num: 6 },
    { role: 'FWD', xRatio: 0.38, y: 0.22, num: 7 },
    { role: 'FWD', xRatio: 0.44, y: 0.50, num: 9 },
    { role: 'FWD', xRatio: 0.38, y: 0.78, num: 11 }
  ],
  '1-3-1': [
    { role: 'GK',  xRatio: 0.06, y: 0.50, num: 1 },
    { role: 'DEF', xRatio: 0.20, y: 0.22, num: 2 },
    { role: 'DEF', xRatio: 0.19, y: 0.50, num: 4 },
    { role: 'DEF', xRatio: 0.20, y: 0.78, num: 5 },
    { role: 'FWD', xRatio: 0.41, y: 0.50, num: 9 }
  ]
};

const MENT_OFFSET = {
  defense: -95,
  balance: 0,
  attack: 105
};

const rooms = {};

function createEmptyInput() {
  return {
    moveX: 0, moveY: 0,
    up: false, down: false, left: false, right: false,
    pass: false, shotDD: false, shotZD: false, skill: false, tackle: false, steal: false
  };
}

function createEmptyBall() {
  return {
    x: W / 2, y: H / 2, vx: 0, vy: 0, r: 9,
    ownerId: null, ownerTeam: null,
    passerSocketId: null, passTargetId: null,
    lastPasserId: null, passLockTimer: 0,
    stealCooldown: 0, curve: 0, lastTouchTeam: null
  };
}

function getFormationCoords(team, formKey, slot) {
  const list = FORMATIONS[formKey] || FORMATIONS['1-2-2'];
  const f = list[slot % list.length];
  const x = team === 'blue'
    ? FIELD_L + (FIELD_R - FIELD_L) * f.xRatio
    : FIELD_R - (FIELD_R - FIELD_L) * f.xRatio;
  return { x, y: H * f.y, num: f.num, role: f.role };
}

function createRoom(roomId) {
  const roster = [];
  ['blue', 'red'].forEach(team => {
    const coords = FORMATIONS['1-2-2'];
    coords.forEach((_, idx) => {
      const sp = getFormationCoords(team, '1-2-2', idx);
      roster.push({
        id: `${team}_${idx}`,
        slot: idx,
        team,
        role: sp.role,
        num: sp.num,
        homeX: sp.x,
        homeY: sp.y,
        anchorX: sp.x,
        anchorY: sp.y,
        stayTimer: 0,
        x: sp.x,
        y: sp.y,
        vx: 0,
        vy: 0,
        facingX: team === 'blue' ? 1 : -1,
        facingY: 0,
        r: 16,
        speed: sp.role === 'GK' ? 3.8 : 4.2,
        socketId: null,
        skillTimer: 0,
        skillCooldown: 0,
        tackleCooldown: 0,
        input: createEmptyInput()
      });
    });
  });

  rooms[roomId] = {
    id: roomId,
    hostSocketId: null,
    guestSocketId: null,
    hostAccepted: false,
    guestAccepted: false,
    roster,
    formation: { blue: '1-2-2', red: '1-2-2' },
    mentality: { blue: 'balance', red: 'balance' },
    pressing: { blue: false, red: false },
    marking: { blue: true, red: true },
    ball: createEmptyBall(),
    score: { blue: 0, red: 0 },
    phase: 'LOBBY',
    setPieceText: 'Chờ đủ 2 người đồng ý ghép trận',
    pauseTimer: 0,
    matchStarted: false
  };
  return rooms[roomId];
}

function applyFormation(room, team, forceSnap = false) {
  const formKey = room.formation[team] || '1-2-2';
  room.roster
    .filter(p => p.team === team)
    .forEach((p, idx) => {
      const sp = getFormationCoords(team, formKey, idx);
      p.role = sp.role;
      p.num = sp.num;
      p.speed = sp.role === 'GK' ? 3.8 : 4.2;
      p.homeX = sp.x;
      p.homeY = sp.y;
      if (forceSnap || room.phase !== 'PLAY') {
        p.x = sp.x;
        p.y = sp.y;
        p.anchorX = sp.x;
        p.anchorY = sp.y;
        p.stayTimer = 0;
        p.vx = 0;
        p.vy = 0;
      }
    });
}

function resetPositions(room) {
  ['blue', 'red'].forEach(team => {
    applyFormation(room, team, true);
    room.roster.filter(p => p.team === team).forEach(p => {
      p.skillTimer = 0;
      p.skillCooldown = 0;
      p.tackleCooldown = 0;
      p.input = createEmptyInput();
    });
  });
  room.ball = createEmptyBall();
}

function getControlledPlayer(room, socketId) {
  return room.roster.find(p => p.socketId === socketId) || null;
}

function emitJoined(room, socketId, player, switchedTeam = false, requestedTeam = null) {
  io.to(socketId).emit('joined', {
    entityId: player.id,
    team: player.team,
    role: player.role,
    requestedTeam: requestedTeam || player.team,
    switchedTeam,
    num: player.num,
    roomId: room.id
  });
}

function transferControl(room, socketId, fromPlayer, toPlayer, keepPositionSec = 4.5) {
  if (!fromPlayer || !toPlayer || fromPlayer.id === toPlayer.id) return;
  const carriedInput = { ...fromPlayer.input };

  fromPlayer.socketId = null;
  fromPlayer.anchorX = fromPlayer.x;
  fromPlayer.anchorY = fromPlayer.y;
  fromPlayer.stayTimer = keepPositionSec;
  fromPlayer.input = createEmptyInput();

  toPlayer.socketId = socketId;
  toPlayer.stayTimer = 0;
  toPlayer.input = carriedInput;
  emitJoined(room, socketId, toPlayer, false, toPlayer.team);
}

function emitLobbyStatus(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  const humanCount = room.roster.filter(p => Boolean(p.socketId)).length;
  io.to(roomId).emit('lobbyStatus', {
    readyCount: (room.hostAccepted ? 1 : 0) + (room.guestAccepted ? 1 : 0),
    needed: 2,
    playerCount: humanCount
  });
}

function assignPlayerToTeam(room, socketId, team, requestedTeam, preferredRole = 'FIELD') {
  room.roster.forEach(p => {
    if (p.socketId === socketId) {
      p.socketId = null;
      p.input = createEmptyInput();
    }
  });

  const teamSlots = room.roster.filter(p => p.team === team);
  let target = preferredRole === 'GK'
    ? teamSlots.find(p => p.role === 'GK' && !p.socketId) || teamSlots.find(p => !p.socketId)
    : teamSlots.find(p => p.role !== 'GK' && !p.socketId) || teamSlots.find(p => !p.socketId);

  let switchedTeam = false;
  if (!target) {
    const otherTeam = team === 'blue' ? 'red' : 'blue';
    const otherSlots = room.roster.filter(p => p.team === otherTeam);
    target = otherSlots.find(p => p.role !== 'GK' && !p.socketId) || otherSlots.find(p => !p.socketId);
    switchedTeam = Boolean(target);
  }

  if (!target) return null;

  target.socketId = socketId;
  target.stayTimer = 0;
  emitJoined(room, socketId, target, switchedTeam, requestedTeam || team);
  return target;
}

function switchPlayerInTeam(room, socketId, includeGK = true) {
  const current = getControlledPlayer(room, socketId);
  if (!current) return;

  const ball = room.ball;
  const candidates = room.roster
    .filter(p =>
      p.team === current.team &&
      p.id !== current.id &&
      !p.socketId &&
      (includeGK || p.role !== 'GK')
    )
    .sort((a, b) => Math.hypot(a.x - ball.x, a.y - ball.y) - Math.hypot(b.x - ball.x, b.y - ball.y));

  const next = candidates[0];
  if (!next) return;

  transferControl(room, socketId, current, next, 4.5);
}

function startMatchIfReady(room) {
  const humans = room.roster.filter(p => Boolean(p.socketId));
  if (!room.hostAccepted || !room.guestAccepted || humans.length < 2) return;

  const p0 = room.roster.find(p => p.socketId === room.hostSocketId) || humans[0];
  const p1 = room.roster.find(p => p.socketId === room.guestSocketId) || humans[1];
  if (p0 && p1 && p0.team === p1.team) {
    const targetTeam = p0.team === 'blue' ? 'red' : 'blue';
    assignPlayerToTeam(room, p1.socketId, targetTeam, targetTeam, 'FIELD');
  }

  room.matchStarted = true;
  room.score = { blue: 0, red: 0 };
  room.phase = 'PLAY';
  room.setPieceText = 'GHÉP TRẬN THÀNH CÔNG! BẮT ĐẦU';
  room.pauseTimer = 1.2;
  resetPositions(room);
  io.to(room.id).emit('matchStart', { roomId: room.id });
}

function getLineClearance(room, ax, ay, bx, by, myTeam) {
  const enemies = room.roster.filter(p => p.team !== myTeam);
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy || 1;
  let minDist = Infinity;

  for (const e of enemies) {
    let t = ((e.x - ax) * dx + (e.y - ay) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx;
    const cy = ay + t * dy;
    const d = Math.hypot(e.x - cx, e.y - cy);
    if (d < minDist) minDist = d;
  }
  return minDist;
}

function findPassTarget(room, passer) {
  const mates = room.roster.filter(p => p.team === passer.team && p.id !== passer.id);
  if (!mates.length) return null;

  const hasAnalog = Math.hypot(passer.input.moveX || 0, passer.input.moveY || 0) > 0.08;
  const dirX = hasAnalog ? passer.input.moveX : ((passer.input.right ? 1 : 0) - (passer.input.left ? 1 : 0));
  const dirY = hasAnalog ? passer.input.moveY : ((passer.input.down ? 1 : 0) - (passer.input.up ? 1 : 0));
  const hasDir = Math.hypot(dirX, dirY) > 0.05;

  let best = null;
  let bestScore = -Infinity;

  for (const m of mates) {
    const dx = m.x - passer.x;
    const dy = m.y - passer.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 18) continue;

    const clearance = getLineClearance(room, passer.x, passer.y, m.x, m.y, passer.team);
    const openBonus = clearance > 38 ? 120 : clearance * 2;

    let dirScore = 0;
    if (hasDir) {
      const len = Math.hypot(dirX, dirY);
      const dot = (dx / dist) * (dirX / len) + (dy / dist) * (dirY / len);
      dirScore = (dot + 1) * 90;
    }

    const score = openBonus + dirScore - dist * 0.22;
    if (score > bestScore) {
      bestScore = score;
      best = m;
    }
  }
  return best || mates[0];
}

function takeBall(room, player, lockSec = 0.28) {
  const ball = room.ball;
  ball.ownerId = player.id;
  ball.ownerTeam = player.team;
  ball.passerSocketId = null;
  ball.passTargetId = null;
  ball.lastPasserId = null;
  ball.passLockTimer = 0;
  ball.curve = 0;
  ball.stealCooldown = lockSec;
  ball.lastTouchTeam = player.team;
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

    const assigned = assignPlayerToTeam(room, socket.id, requestedTeam, requestedTeam, 'FIELD');
    if (!assigned) return socket.emit('roomFull');

    applyFormation(room, assigned.team, false);
    emitLobbyStatus(roomId);
  });

  socket.on('switchPlayer', () => {
    const room = rooms[socket.data.roomId];
    if (!room) return;
    switchPlayerInTeam(room, socket.id, true);
  });

  socket.on('switchGK', () => {
    const room = rooms[socket.data.roomId];
    if (!room) return;
    const current = getControlledPlayer(room, socket.id);
    if (!current) return;
    const gk = room.roster.find(p => p.team === current.team && p.role === 'GK');
    if (!gk || gk.socketId === socket.id) return;

    transferControl(room, socket.id, current, gk, 4.5);
  });

  socket.on('setFormation', (formKey) => {
    const room = rooms[socket.data.roomId];
    if (!room || !FORMATIONS[formKey]) return;
    const p = getControlledPlayer(room, socket.id);
    if (!p) return;
    room.formation[p.team] = formKey;
    applyFormation(room, p.team, false);
  });

  socket.on('setTactics', ({ mentality, pressing, marking }) => {
    const room = rooms[socket.data.roomId];
    if (!room) return;
    const p = getControlledPlayer(room, socket.id);
    if (!p) return;
    if (['defense', 'balance', 'attack'].includes(mentality)) {
      room.mentality[p.team] = mentality;
    }
    if (typeof pressing === 'boolean') room.pressing[p.team] = pressing;
    if (typeof marking === 'boolean') room.marking[p.team] = marking;
  });

  socket.on('guestAcceptInvite', () => {
    const room = rooms[socket.data.roomId];
    if (!room) return;

    if (!room.guestSocketId && socket.id !== room.hostSocketId) {
      room.guestSocketId = socket.id;
    }
    room.guestAccepted = true;
    emitLobbyStatus(room.id);

    if (room.hostSocketId && room.hostSocketId !== socket.id) {
      const guest = getControlledPlayer(room, socket.id);
      io.to(room.hostSocketId).emit('inviteAccepted', {
        roomId: room.id,
        guestTeam: guest ? guest.team : 'red'
      });
    } else {
      room.hostAccepted = true;
      startMatchIfReady(room);
    }
  });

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
    const p = getControlledPlayer(room, socket.id);
    if (!p) return;

    const rawX = Number(input.moveX) || 0;
    const rawY = Number(input.moveY) || 0;
    const mag = Math.hypot(rawX, rawY);
    const nx = mag > 1 ? rawX / mag : rawX;
    const ny = mag > 1 ? rawY / mag : rawY;

    p.input = {
      moveX: nx,
      moveY: ny,
      up: Boolean(input.up),
      down: Boolean(input.down),
      left: Boolean(input.left),
      right: Boolean(input.right),
      pass: Boolean(input.pass),
      shotDD: Boolean(input.shotDD),
      shotZD: Boolean(input.shotZD),
      skill: Boolean(input.skill),
      tackle: Boolean(input.tackle),
      steal: Boolean(input.steal)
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

    const p = getControlledPlayer(room, socket.id);
    if (p) {
      if (room.ball.ownerId === p.id) {
        room.ball.ownerId = null;
        room.ball.ownerTeam = null;
      }
      if (room.ball.passerSocketId === socket.id) {
        room.ball.passerSocketId = null;
        room.ball.passTargetId = null;
      }
      p.socketId = null;
      p.input = createEmptyInput();
    }

    const humansLeft = room.roster.filter(e => Boolean(e.socketId)).length;
    if (humansLeft < 2) {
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
    const humans = room.roster.filter(p => Boolean(p.socketId));
    if (humans.length === 0) {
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
    if (ball.stealCooldown > 0) ball.stealCooldown = Math.max(0, ball.stealCooldown - DT);
    if (ball.passLockTimer > 0) ball.passLockTimer = Math.max(0, ball.passLockTimer - DT);

    room.roster.forEach(p => {
      if (p.skillTimer > 0) p.skillTimer = Math.max(0, p.skillTimer - DT);
      if (p.skillCooldown > 0) p.skillCooldown = Math.max(0, p.skillCooldown - DT);
      if (p.tackleCooldown > 0) p.tackleCooldown = Math.max(0, p.tackleCooldown - DT);
      if (p.stayTimer > 0) p.stayTimer = Math.max(0, p.stayTimer - DT);

      if (p.socketId) {
        const hasAnalog = Math.hypot(p.input.moveX || 0, p.input.moveY || 0) > 0.08;
        const dirX = hasAnalog ? p.input.moveX : ((p.input.right ? 1 : 0) - (p.input.left ? 1 : 0));
        const dirY = hasAnalog ? p.input.moveY : ((p.input.down ? 1 : 0) - (p.input.up ? 1 : 0));
        const isOwner = ball.ownerId === p.id;

        if (p.input.skill && p.skillCooldown <= 0) {
          p.skillTimer = 0.28;
          p.skillCooldown = 1.1;
          const baseX = dirX || p.facingX;
          const baseY = dirY || p.facingY;
          const len = Math.hypot(baseX, baseY) || 1;
          const perpX = isOwner ? -baseY / len : baseX / len;
          const perpY = isOwner ? baseX / len : baseY / len;
          p.vx = perpX * 7.4;
          p.vy = perpY * 7.4;
          if (isOwner) ball.stealCooldown = 0.35;
          p.input.skill = false;
        }

        const wantsSteal = p.input.steal || p.input.tackle;
        if (wantsSteal && p.tackleCooldown <= 0 && !isOwner) {
          p.tackleCooldown = 0.55;
          const ang = Math.atan2(ball.y - p.y, ball.x - p.x);
          p.vx = Math.cos(ang) * 7.6;
          p.vy = Math.sin(ang) * 7.6;

          const owner = room.roster.find(e => e.id === ball.ownerId);
          const dBall = Math.hypot(ball.x - p.x, ball.y - p.y);
          const dOwner = owner ? Math.hypot(owner.x - p.x, owner.y - p.y) : Infinity;
          const canBypassSkill = !owner || owner.skillTimer <= 0 || p.input.steal;

          if ((dBall < p.r + ball.r + 28 || dOwner < p.r + (owner ? owner.r : 0) + 18) && canBypassSkill) {
            takeBall(room, p, 0.32);
          }
          p.input.steal = false;
          p.input.tackle = false;
        }

        const pressBoost = room.pressing[p.team] && !isOwner ? 1.14 : 1;
        if (p.skillTimer <= 0) {
          const mag = Math.hypot(dirX, dirY);
          if (mag > 0.05) {
            const nx = dirX / mag;
            const ny = dirY / mag;
            const scale = hasAnalog ? Math.min(1, mag) : 1;
            p.facingX = nx;
            p.facingY = ny;
            const dribblePenalty = isOwner ? 0.92 : 1;
            const mentBoost = room.mentality[p.team] === 'attack' ? 1.05 : 1;
            p.vx = nx * p.speed * scale * dribblePenalty * pressBoost * mentBoost;
            p.vy = ny * p.speed * scale * dribblePenalty * pressBoost * mentBoost;
          } else {
            p.vx *= 0.72;
            p.vy *= 0.72;
          }
        }

        if (p.input.pass) {
          if (isOwner) {
            const mate = findPassTarget(room, p);
            const ang = mate
              ? Math.atan2(mate.y - ball.y, mate.x - ball.x)
              : Math.atan2(p.facingY, p.facingX);
            const dist = mate ? Math.hypot(mate.x - ball.x, mate.y - ball.y) : 220;

            const isGKThrow = p.role === 'GK';
            const isLob = isGKThrow || dist > 260;
            const spd = isGKThrow
              ? Math.min(13.5, Math.max(9.5, dist * 0.036))
              : (isLob ? 12.2 : Math.min(10.8, Math.max(7.8, dist * 0.034)));

            ball.x = p.x + Math.cos(ang) * (p.r + ball.r + 6);
            ball.y = p.y + Math.sin(ang) * (p.r + ball.r + 6);
            ball.ownerId = null;
            ball.ownerTeam = null;
            ball.passerSocketId = p.socketId;
            ball.passTargetId = mate ? mate.id : null;
            ball.lastPasserId = p.id;
            ball.passLockTimer = 0.25;
            ball.stealCooldown = 0.14;
            ball.curve = isLob ? (p.team === 'blue' ? -0.12 : 0.12) : 0;
            ball.vx = Math.cos(ang) * spd;
            ball.vy = Math.sin(ang) * spd;
            ball.lastTouchTeam = p.team;
          }
          p.input.pass = false;
        }

        if (p.input.shotDD) {
          if (isOwner) {
            const goalX = p.team === 'blue' ? FIELD_R : FIELD_L;
            const goalY = H / 2 + (dirY || (Math.random() - 0.5) * 0.8) * (GOAL_H * 0.36);
            const ang = Math.atan2(goalY - ball.y, goalX - ball.x);
            ball.x = p.x + Math.cos(ang) * (p.r + ball.r + 6);
            ball.y = p.y + Math.sin(ang) * (p.r + ball.r + 6);
            ball.ownerId = null;
            ball.ownerTeam = null;
            ball.passerSocketId = null;
            ball.passTargetId = null;
            ball.lastPasserId = p.id;
            ball.passLockTimer = 0.18;
            ball.stealCooldown = 0.18;
            ball.curve = 0;
            ball.vx = Math.cos(ang) * 14.5;
            ball.vy = Math.sin(ang) * 14.5;
            ball.lastTouchTeam = p.team;
          }
          p.input.shotDD = false;
        }

        if (p.input.shotZD) {
          if (isOwner) {
            const goalX = p.team === 'blue' ? FIELD_R : FIELD_L;
            const farSide = ball.y < H / 2 ? GOAL_BOTTOM - 16 : GOAL_TOP + 16;
            const ang = Math.atan2(farSide - ball.y, goalX - ball.x);
            ball.x = p.x + Math.cos(ang) * (p.r + ball.r + 6);
            ball.y = p.y + Math.sin(ang) * (p.r + ball.r + 6);
            ball.ownerId = null;
            ball.ownerTeam = null;
            ball.passerSocketId = null;
            ball.passTargetId = null;
            ball.lastPasserId = p.id;
            ball.passLockTimer = 0.18;
            ball.stealCooldown = 0.18;
            ball.curve = ball.y < H / 2 ? -0.35 : 0.35;
            ball.vx = Math.cos(ang) * 12.2;
            ball.vy = Math.sin(ang) * 12.2;
            ball.lastTouchTeam = p.team;
          }
          p.input.shotZD = false;
        }

        p.x = Math.max(FIELD_L + p.r, Math.min(FIELD_R - p.r, p.x + p.vx));
        p.y = Math.max(FIELD_T + p.r, Math.min(FIELD_B - p.r, p.y + p.vy));
      } else {
        if (p.role === 'GK') {
          p.x += (p.homeX - p.x) * 0.12;
          p.y += (p.homeY - p.y) * 0.12;
          p.vx = 0;
          p.vy = 0;
        } else if (p.stayTimer > 0) {
          // Giữ nguyên vị trí vừa chuyền, không ghi đè vx/vy = 0 trước khi trượt quán tính
          p.x += p.vx;
          p.y += p.vy;
          p.vx *= 0.65;
          p.vy *= 0.65;
          p.x = Math.max(FIELD_L + p.r, Math.min(FIELD_R - p.r, p.x));
          p.y = Math.max(FIELD_T + p.r, Math.min(FIELD_B - p.r, p.y));
        } else {
          const dir = p.team === 'blue' ? 1 : -1;
          const ment = room.mentality[p.team] || 'balance';
          const mentShift = (MENT_OFFSET[ment] || 0) * dir;
          const teamHasBall = ball.ownerTeam === p.team;
          const ballInOppHalf = p.team === 'blue' ? ball.x > W / 2 : ball.x < W / 2;

          let supportShift = 0;
          if (teamHasBall || ballInOppHalf) {
            if (p.role === 'FWD') supportShift = 185 * dir;
            else if (p.role === 'MID') supportShift = 145 * dir;
            else if (p.role === 'DEF' && ment === 'attack') supportShift = 110 * dir;
          }
          if (room.pressing[p.team] && !teamHasBall) {
            supportShift += 70 * dir;
          }

          const rawTx = p.homeX + mentShift + supportShift;
          const tx = Math.max(FIELD_L + 60, Math.min(FIELD_R - 60, rawTx));

          let ty = p.homeY + (ball.y - H / 2) * (teamHasBall ? 0.18 : 0.1);
          if (room.marking[p.team] && !teamHasBall) {
            ty += (ball.y - H / 2) * 0.08;
          }
          ty = Math.max(FIELD_T + 36, Math.min(FIELD_B - 36, ty));

          p.x += (tx - p.x) * 0.085;
          p.y += (ty - p.y) * 0.085;
          p.vx = 0;
          p.vy = 0;
        }
      }
    });

    for (let i = 0; i < room.roster.length; i++) {
      for (let j = i + 1; j < room.roster.length; j++) {
        const a = room.roster[i];
        const b = room.roster[j];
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

    const owner = room.roster.find(p => p.id === ball.ownerId);
    if (!owner) {
      for (const p of room.roster) {
        if (p.id === ball.lastPasserId && ball.passLockTimer > 0) continue;
        const dx = ball.x - p.x;
        const dy = ball.y - p.y;
        const d = Math.hypot(dx, dy);
        const isSameTeamRecent = p.team === ball.lastTouchTeam && ball.stealCooldown > 0;
        if (d < p.r + ball.r + 5 && !isSameTeamRecent) {
          const wasPassTarget = ball.passTargetId === p.id && ball.passerSocketId;
          const passerSocket = ball.passerSocketId;
          takeBall(room, p, 0.22);

          if (wasPassTarget && passerSocket) {
            const passer = room.roster.find(e => e.socketId === passerSocket);
            if (passer && !p.socketId) {
              transferControl(room, passerSocket, passer, p, 4.5);
            }
          }
          break;
        }
      }
    } else if (owner.socketId) {
      for (const opp of room.roster) {
        if (!opp.socketId || opp.team === owner.team) continue;
        const dOpp = Math.hypot(opp.x - owner.x, opp.y - owner.y);
        const stealRadius = room.pressing[opp.team] ? opp.r + owner.r + 8 : opp.r + owner.r + 2;
        if (dOpp < stealRadius && ball.stealCooldown <= 0 && owner.skillTimer <= 0) {
          takeBall(room, opp, 0.3);
          break;
        }
      }
    }

    const currentOwner = room.roster.find(p => p.id === ball.ownerId);
    if (currentOwner) {
      const targetX = currentOwner.x + currentOwner.facingX * (currentOwner.r + 4);
      const targetY = currentOwner.y + currentOwner.facingY * (currentOwner.r + 4);
      ball.x += (targetX - ball.x) * 0.65;
      ball.y += (targetY - ball.y) * 0.65;
      ball.vx = currentOwner.vx;
      ball.vy = currentOwner.vy;
    } else {
      const speed = Math.hypot(ball.vx, ball.vy);
      if (Math.abs(ball.curve) > 0.01 && speed > 1.5) {
        const nx = -ball.vy / speed;
        const ny = ball.vx / speed;
        ball.vx += nx * ball.curve;
        ball.vy += ny * ball.curve;
        ball.curve *= 0.92;
      }
      ball.x += ball.vx;
      ball.y += ball.vy;
      ball.vx *= 0.982;
      ball.vy *= 0.982;
    }

    if (ball.y - ball.r < FIELD_T) {
      ball.y = FIELD_T + ball.r;
      ball.vy = Math.abs(ball.vy) * 0.85;
      ball.curve = 0;
    } else if (ball.y + ball.r > FIELD_B) {
      ball.y = FIELD_B - ball.r;
      ball.vy = -Math.abs(ball.vy) * 0.85;
      ball.curve = 0;
    }

    if (ball.x - ball.r < FIELD_L) {
      if (ball.y > GOAL_TOP && ball.y < GOAL_BOTTOM) {
        if (room.phase === 'PLAY') room.score.red++;
        room.phase = 'GOAL';
        room.setPieceText = 'VÀOOO! ĐỘI ĐỎ GHI BÀN';
        room.pauseTimer = 1.6;
      } else {
        ball.x = FIELD_L + ball.r;
        ball.vx = Math.abs(ball.vx) * 0.85;
        ball.curve = 0;
      }
    } else if (ball.x + ball.r > FIELD_R) {
      if (ball.y > GOAL_TOP && ball.y < GOAL_BOTTOM) {
        if (room.phase === 'PLAY') room.score.blue++;
        room.phase = 'GOAL';
        room.setPieceText = 'VÀOOO! ĐỘI XANH GHI BÀN';
        room.pauseTimer = 1.6;
      } else {
        ball.x = FIELD_R - ball.r;
        ball.vx = -Math.abs(ball.vx) * 0.85;
        ball.curve = 0;
      }
    }

    io.to(room.id).emit('state', packState(room));
  });
}, 1000 / TICK_RATE);

function packState(room) {
  return {
    ball: {
      x: room.ball.x,
      y: room.ball.y,
      vx: room.ball.vx,
      vy: room.ball.vy,
      r: room.ball.r,
      ownerId: room.ball.ownerId,
      ownerTeam: room.ball.ownerTeam,
      lastTouchTeam: room.ball.lastTouchTeam
    },
    players: room.roster.map(p => ({
      id: p.id,
      team: p.team,
      num: p.num,
      role: p.role,
      x: p.x,
      y: p.y,
      isHuman: Boolean(p.socketId)
    })),
    score: room.score,
    formation: room.formation,
    mentality: room.mentality,
    pressing: room.pressing,
    marking: room.marking,
    phase: room.phase,
    setPieceText: room.setPieceText,
    readyCount: (room.hostAccepted ? 1 : 0) + (room.guestAccepted ? 1 : 0)
  };
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server chạy tại cổng ${PORT}`));
