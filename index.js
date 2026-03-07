const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: '*',   // allow all origins (localhost dev + any port)
    methods: ['GET', 'POST'],
  },
});

// ─── In-memory store ──────────────────────────────────────────
// roomId → ChatMessage[]
const rooms = new Map();

// socketId → { userId, name, role, department, projectId }
const sessions = new Map();

// projectId → Set of { userId, name, department }
const presence = new Map();

const MAX_HISTORY = 200;   // messages per room kept in memory

// ─── Helpers ─────────────────────────────────────────────────
function getRoomHistory(roomId) {
  return rooms.get(roomId) ?? [];
}

function storeMessage(roomId, message) {
  if (!rooms.has(roomId)) rooms.set(roomId, []);
  const msgs = rooms.get(roomId);
  msgs.push(message);
  if (msgs.length > MAX_HISTORY) msgs.splice(0, msgs.length - MAX_HISTORY);
}

function broadcastPresence(projectId) {
  const users = Array.from(presence.get(projectId)?.values() ?? []);
  io.to(`project:${projectId}`).emit('presence', users);
}

// ─── Health check endpoint ────────────────────────────────────
app.get('/health', (_, res) => res.json({ status: 'ok', rooms: rooms.size, sessions: sessions.size }));

// ─── Socket.io ───────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`[+] ${socket.id} connected`);

  // ── identify: user joins the production ──
  socket.on('identify', ({ userId, name, role, department, projectId }) => {
    sessions.set(socket.id, { userId, name, role, department, projectId });

    // Track presence per project
    if (!presence.has(projectId)) presence.set(projectId, new Map());
    presence.get(projectId).set(userId, { id: userId, name, role, department });

    // Subscribe to project-wide events (presence, etc.)
    socket.join(`project:${projectId}`);

    // Tell everyone this user is online
    broadcastPresence(projectId);

    console.log(`[identify] ${name} (${department}) → project ${projectId}`);
  });

  // ── join_room: subscribe to a channel or DM ──
  socket.on('join_room', ({ roomId }) => {
    socket.join(roomId);

    // Send message history to the joining client
    const history = getRoomHistory(roomId);
    socket.emit('history', { roomId, messages: history });

    console.log(`[join_room] ${socket.id} → ${roomId} (${history.length} msgs history)`);
  });

  // ── message: new chat message ──
  socket.on('message', ({ roomId, message }) => {
    storeMessage(roomId, message);

    // Broadcast to everyone in the room (including sender — consistent ordering)
    io.to(roomId).emit('message', { roomId, message });

    console.log(`[msg] ${message.senderName} → ${roomId}: ${String(message.content).slice(0, 60)}`);
  });

  // ── reaction: toggle emoji reaction on a message ──
  socket.on('reaction', ({ roomId, messageId, emoji, userId }) => {
    const msgs = getRoomHistory(roomId);
    const msg = msgs.find(m => m.id === messageId);
    if (!msg) return;

    if (!msg.reactions) msg.reactions = {};
    const existing = msg.reactions[emoji] ?? [];
    const alreadyReacted = existing.includes(userId);

    msg.reactions[emoji] = alreadyReacted
      ? existing.filter(id => id !== userId)
      : [...existing, userId];

    // Broadcast updated reactions to all in room
    io.to(roomId).emit('reaction_update', {
      roomId,
      messageId,
      reactions: msg.reactions,
    });

    console.log(`[reaction] ${emoji} on ${messageId.slice(0, 8)} by ${userId.slice(0, 8)}`);
  });

  // ── disconnect ──
  socket.on('disconnect', () => {
    const session = sessions.get(socket.id);
    if (session) {
      const { userId, name, projectId } = session;
      sessions.delete(socket.id);

      // Remove from presence only if no other socket has this user
      const stillOnline = Array.from(sessions.values()).some(
        s => s.userId === userId && s.projectId === projectId
      );
      if (!stillOnline) {
        presence.get(projectId)?.delete(userId);
        broadcastPresence(projectId);
      }
      console.log(`[-] ${name} disconnected`);
    } else {
      console.log(`[-] ${socket.id} disconnected (unidentified)`);
    }
  });
});

// ─── Start ────────────────────────────────────────────────────
const PORT = process.env.PORT ?? 3001;

httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ✗ Port ${PORT} is already in use.`);
    console.error(`  Run: kill $(lsof -ti:${PORT})  then try again.\n`);
    process.exit(1);
  }
  throw err;
});

httpServer.listen(PORT, () => {
  console.log('');
  console.log('  🎬 FilmCraft Chat Server');
  console.log(`  ➜  http://localhost:${PORT}`);
  console.log(`  ➜  Health: http://localhost:${PORT}/health`);
  console.log('');
});
