const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
app.use(express.static(path.join(__dirname, "public")));

const SUITS = ["Denari", "Coppe", "Spade", "Bastoni"];
const RANKS = [
  { label: "A", value: 11 },
  { label: "2", value: 2 },
  { label: "3", value: 3 },
  { label: "4", value: 4 },
  { label: "5", value: 5 },
  { label: "6", value: 6 },
  { label: "7", value: 7 },
  { label: "F", value: 10 },
  { label: "C", value: 10 },
  { label: "R", value: 10 }
];

function createDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ suit, label: rank.label, value: rank.value });
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function handScore(hand) {
  const totals = { Denari: 0, Coppe: 0, Spade: 0, Bastoni: 0 };
  for (const c of hand) totals[c.suit] += c.value;
  return Math.max(...Object.values(totals));
}

const rooms = new Map();

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 5; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function publicRoomState(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    livesSetting: room.livesSetting,
    botCountSetting: room.botCountSetting,
    turnIndex: room.turnIndex,
    knockerId: room.knockerId,
    remainingTurnsAfterKnock: room.remainingTurnsAfterKnock,
    deckCount: room.deck.length,
    discardTop: room.discard[room.discard.length - 1] || null,
    lastEvent: room.lastEvent,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      isBot: p.isBot,
      lives: p.lives,
      eliminated: p.lives <= 0,
      cardCount: p.hand.length
    }))
  };
}

function broadcastRoom(room) {
  for (const p of room.players) {
    if (p.isBot) continue;
    io.to(p.id).emit("room:state", {
      ...publicRoomState(room),
      yourId: p.id,
      yourHand: p.hand,
      drawnCard: room.pendingDraw && room.pendingDraw.playerId === p.id ? room.pendingDraw.card : null
    });
  }
}

function activePlayers(room) {
  return room.players.filter((p) => p.lives > 0);
}

function startHand(room) {
  const alive = activePlayers(room);
  if (alive.length <= 1) {
    room.phase = "finished";
    room.lastEvent = alive[0] ? `Vince ${alive[0].name}!` : "Partita terminata.";
    broadcastRoom(room);
    return;
  }
  room.deck = createDeck();
  room.discard = [];
  room.pendingDraw = null;
  room.knockerId = null;
  room.remainingTurnsAfterKnock = null;
  room.phase = "playing";
  room.lastEvent = "Nuova mano distribuita.";

  for (const p of room.players) {
    p.hand = p.lives > 0 ? [room.deck.pop(), room.deck.pop(), room.deck.pop()] : [];
  }
  room.discard.push(room.deck.pop());

  const firstAliveIdx = room.players.findIndex((p) => p.lives > 0);
  room.turnIndex = firstAliveIdx;

  // Controllo 31 iniziale (se uno o più lo hanno alla distribuzione)
  const thirtyOnes = alive.filter((p) => handScore(p.hand) === 31);
  if (thirtyOnes.length > 0) {
    resolveThirtyOne(room, thirtyOnes);
    return;
  }
  broadcastRoom(room);
  scheduleBotTurnIfNeeded(room);
}

function resolveThirtyOne(room, winners) {
  const names = winners.map((w) => w.name).join(", ");
  for (const p of room.players) {
    if (p.lives > 0 && !winners.some((w) => w.id === p.id)) {
      p.lives -= 1;
    }
  }
  room.phase = "round_over";
  room.lastEvent = `31! ${names} chiudono la mano; gli altri perdono 1 vita.`;
  broadcastRoom(room);
}

function resolveKnock(room) {
  const alive = activePlayers(room);
  const scores = alive.map((p) => ({ p, score: handScore(p.hand) }));
  const minScore = Math.min(...scores.map((s) => s.score));
  const losers = scores.filter((s) => s.score === minScore).map((s) => s.p);
  for (const l of losers) l.lives -= 1;
  room.phase = "round_over";
  room.lastEvent = `Fine mano (punteggio minimo ${minScore}): perde 1 vita ${losers.map((l) => l.name).join(", ")}.`;
  broadcastRoom(room);
}

function advanceTurn(room) {
  const currentPlayer = room.players[room.turnIndex];
  if (room.knockerId) {
    room.remainingTurnsAfterKnock -= 1;
    if (room.remainingTurnsAfterKnock <= 0) {
      resolveKnock(room);
      return;
    }
  }
  let next = (room.turnIndex + 1) % room.players.length;
  let guard = 0;
  while (room.players[next].lives <= 0 && guard < room.players.length) {
    next = (next + 1) % room.players.length;
    guard++;
  }
  if (room.players[next].id === room.knockerId) {
    resolveKnock(room);
    return;
  }
  room.turnIndex = next;
  broadcastRoom(room);
  scheduleBotTurnIfNeeded(room);
}

function scheduleBotTurnIfNeeded(room) {
  if (room.phase !== "playing") return;
  const p = room.players[room.turnIndex];
  if (!p || !p.isBot || p.lives <= 0) return;

  setTimeout(() => {
    if (room.phase !== "playing") return;
    const current = room.players[room.turnIndex];
    if (!current || current.id !== p.id) return;

    const score = handScore(current.hand);
    if (score === 31) {
      resolveThirtyOne(room, [current]);
      return;
    }
    if (!room.knockerId && score >= 24) {
      room.knockerId = current.id;
      const aliveCount = activePlayers(room).length;
      room.remainingTurnsAfterKnock = Math.max(0, aliveCount - 1);
      room.lastEvent = `${current.name} ha bussato!`;
      advanceTurn(room);
      return;
    }

    const topDiscard = room.discard[room.discard.length - 1];
    let drawn;
    if (topDiscard && handScore([...current.hand.slice(0, 2), topDiscard]) > score + 2) {
      drawn = room.discard.pop();
      room.lastEvent = `${current.name} ha pescato dallo scarto.`;
    } else {
      if (room.deck.length === 0) reshuffleFromDiscard(room);
      drawn = room.deck.pop();
      room.lastEvent = `${current.name} ha pescato dal mazzo.`;
    }

    const candidateHand = [...current.hand, drawn];
    let worstIdx = 0;
    let bestScore = -1;
    for (let i = 0; i < candidateHand.length; i++) {
      const test = candidateHand.filter((_, idx) => idx !== i);
      const s = handScore(test);
      if (s > bestScore) {
        bestScore = s;
        worstIdx = i;
      }
    }
    const [discarded] = candidateHand.splice(worstIdx, 1);
    current.hand = candidateHand;
    room.discard.push(discarded);

    if (handScore(current.hand) === 31) {
      resolveThirtyOne(room, [current]);
      return;
    }
    advanceTurn(room);
  }, 900);
}

function reshuffleFromDiscard(room) {
  if (room.discard.length <= 1) return;
  const top = room.discard.pop();
  room.deck = room.discard.splice(0);
  for (let i = room.deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [room.deck[i], room.deck[j]] = [room.deck[j], room.deck[i]];
  }
  room.discard.push(top);
}

function syncBots(room, desiredBots) {
  const clamped = Math.max(0, Math.min(5, Number(desiredBots) || 0));
  room.botCountSetting = clamped;
  const humans = room.players.filter((p) => !p.isBot);
  const bots = [];
  for (let i = 0; i < clamped; i++) {
    bots.push({
      id: `bot_${i + 1}`,
      name: `Bot ${i + 1}`,
      isBot: true,
      lives: room.livesSetting,
      hand: []
    });
  }
  room.players = [...humans, ...bots];
}

io.on("connection", (socket) => {
  socket.on("room:create", ({ name, lives = 3, botCount = 2 }) => {
    const code = makeCode();
    const room = {
      code,
      hostId: socket.id,
      phase: "lobby",
      livesSetting: Math.max(1, Math.min(10, Number(lives) || 3)),
      botCountSetting: Math.max(0, Math.min(5, Number(botCount) || 2)),
      players: [
        {
          id: socket.id,
          name: (name || "Giocatore 1").trim().slice(0, 16),
          isBot: false,
          lives: Math.max(1, Math.min(10, Number(lives) || 3)),
          hand: []
        }
      ],
      deck: [],
      discard: [],
      turnIndex: 0,
      knockerId: null,
      remainingTurnsAfterKnock: null,
      pendingDraw: null,
      lastEvent: "Stanza creata."
    };
    syncBots(room, room.botCountSetting);
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    broadcastRoom(room);
  });

  socket.on("room:join", ({ code, name }) => {
    const cleanCode = (code || "").trim().toUpperCase();
    const room = rooms.get(cleanCode);
    if (!room) return socket.emit("error:msg", "Codice stanza non valido.");
    if (room.phase !== "lobby") return socket.emit("error:msg", "Partita già avviata.");
    const humanCount = room.players.filter((p) => !p.isBot).length;
    if (humanCount >= 6) return socket.emit("error:msg", "Stanza piena.");

    room.players.unshift({
      id: socket.id,
      name: (name || "Giocatore").trim().slice(0, 16),
      isBot: false,
      lives: room.livesSetting,
      hand: []
    });
    socket.join(cleanCode);
    socket.data.roomCode = cleanCode;
    room.lastEvent = `${name || "Giocatore"} si è unito.`;
    broadcastRoom(room);
  });

  socket.on("room:settings", ({ lives, botCount }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id || room.phase !== "lobby") return;
    room.livesSetting = Math.max(1, Math.min(10, Number(lives) || 3));
    for (const p of room.players) p.lives = room.livesSetting;
    syncBots(room, botCount);
    broadcastRoom(room);
  });

  socket.on("game:start", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    for (const p of room.players) p.lives = room.livesSetting;
    startHand(room);
  });

  socket.on("game:next_round", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    startHand(room);
  });

  socket.on("turn:knock", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "playing" || room.pendingDraw) return;
    const current = room.players[room.turnIndex];
    if (!current || current.id !== socket.id || room.knockerId) return;
    room.knockerId = current.id;
    room.remainingTurnsAfterKnock = Math.max(0, activePlayers(room).length - 1);
    room.lastEvent = `${current.name} ha bussato!`;
    advanceTurn(room);
  });

  socket.on("turn:draw", ({ source }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "playing" || room.pendingDraw) return;
    const current = room.players[room.turnIndex];
    if (!current || current.id !== socket.id) return;

    let card;
    if (source === "discard") {
      if (room.discard.length === 0) return;
      card = room.discard.pop();
      room.lastEvent = `${current.name} ha pescato dallo scarto.`;
    } else {
      if (room.deck.length === 0) reshuffleFromDiscard(room);
      if (room.deck.length === 0) return;
      card = room.deck.pop();
      room.lastEvent = `${current.name} ha pescato dal mazzo.`;
    }
    room.pendingDraw = { playerId: socket.id, card };
    broadcastRoom(room);
  });

  socket.on("turn:discard", ({ index }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "playing" || !room.pendingDraw) return;
    if (room.pendingDraw.playerId !== socket.id) return;
    const current = room.players[room.turnIndex];
    if (!current || current.id !== socket.id) return;

    const pool = [...current.hand, room.pendingDraw.card];
    const discardIdx = index === "drawn" ? pool.length - 1 : Number(index);
    if (discardIdx < 0 || discardIdx >= pool.length) return;

    const [discarded] = pool.splice(discardIdx, 1);
    current.hand = pool;
    room.discard.push(discarded);
    room.pendingDraw = null;

    if (handScore(current.hand) === 31) {
      resolveThirtyOne(room, [current]);
      return;
    }
    advanceTurn(room);
  });

  socket.on("turn:call31", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "playing") return;
    const current = room.players[room.turnIndex];
    if (!current || current.id !== socket.id) return;
    if (handScore(current.hand) === 31) {
      resolveThirtyOne(room, [current]);
    }
  });
});

server.listen(PORT, () => console.log(`Trentuno attivo su porta ${PORT}`));
