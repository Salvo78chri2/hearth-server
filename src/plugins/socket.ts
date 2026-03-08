import fp from 'fastify-plugin';
import { Server as SocketServer } from 'socket.io';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    io: SocketServer;
  }
}

export default fp(async function socketPlugin(fastify: FastifyInstance) {
  const io = new SocketServer(fastify.server, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
  });

  // JWT auth middleware for Socket.io
  io.use(async (socket, next) => {
    const token = socket.handshake.auth.token as string | undefined;
    if (!token) return next(new Error('Authentication required'));
    try {
      const { jwtVerify } = await import('../services/auth.service.js');
      const payload = await jwtVerify(fastify.config.JWT_SECRET, token);
      socket.data.userId = payload.sub;
      next();
    } catch {
      next(new Error('Invalid token'));
    }
  });

  // Connection handler
  io.on('connection', (socket) => {
    const userId: string = socket.data.userId;

    // Join personal room for DMs/notifications
    socket.join(`user:${userId}`);

    // Join server rooms
    socket.on('join:server', (serverId: string) => {
      socket.join(`server:${serverId}`);
      // Broadcast presence
      io.to(`server:${serverId}`).emit('presence:update', { userId, status: 'online' });
    });

    socket.on('leave:server', (serverId: string) => {
      socket.leave(`server:${serverId}`);
    });

    socket.on('join:channel', (channelId: string) => {
      socket.join(`channel:${channelId}`);
    });

    socket.on('leave:channel', (channelId: string) => {
      socket.leave(`channel:${channelId}`);
    });

    // Typing indicators (throttled client-side)
    socket.on('typing:start', ({ channelId }: { channelId: string }) => {
      socket.to(`channel:${channelId}`).emit('typing:start', { userId, channelId });
    });

    socket.on('typing:stop', ({ channelId }: { channelId: string }) => {
      socket.to(`channel:${channelId}`).emit('typing:stop', { userId, channelId });
    });

    // -----------------------------------------------------------------------
    // Voice channel signaling (WebRTC)
    // -----------------------------------------------------------------------

    // Join voice channel — notify others, receive list of current participants
    socket.on('voice:join', ({ channelId }: { channelId: string }) => {
      const room = `voice:${channelId}`;
      // Get current participants before joining
      const participants = Array.from(io.sockets.adapter.rooms.get(room) ?? [])
        .map((sid) => {
          const s = io.sockets.sockets.get(sid);
          return s ? s.data.userId as string : null;
        })
        .filter(Boolean) as string[];

      socket.join(room);
      socket.data.voiceChannel = channelId;

      // Tell joiner who is already there
      socket.emit('voice:participants', { channelId, userIds: participants });

      // Tell others that this user joined
      socket.to(room).emit('voice:user-joined', { channelId, userId });
    });

    socket.on('voice:leave', ({ channelId }: { channelId: string }) => {
      socket.leave(`voice:${channelId}`);
      socket.data.voiceChannel = null;
      io.to(`voice:${channelId}`).emit('voice:user-left', { channelId, userId });
    });

    // WebRTC offer — forward to specific peer
    socket.on('voice:offer', ({ targetUserId, channelId, sdp }: { targetUserId: string; channelId: string; sdp: RTCSessionDescriptionInit }) => {
      io.to(`user:${targetUserId}`).emit('voice:offer', { channelId, fromUserId: userId, sdp });
    });

    // WebRTC answer — forward to specific peer
    socket.on('voice:answer', ({ targetUserId, channelId, sdp }: { targetUserId: string; channelId: string; sdp: RTCSessionDescriptionInit }) => {
      io.to(`user:${targetUserId}`).emit('voice:answer', { channelId, fromUserId: userId, sdp });
    });

    // ICE candidate — forward to specific peer
    socket.on('voice:ice', ({ targetUserId, channelId, candidate }: { targetUserId: string; channelId: string; candidate: RTCIceCandidateInit }) => {
      io.to(`user:${targetUserId}`).emit('voice:ice', { channelId, fromUserId: userId, candidate });
    });

    // Speaking state
    socket.on('voice:speaking', ({ channelId, speaking }: { channelId: string; speaking: boolean }) => {
      socket.to(`voice:${channelId}`).emit('voice:speaking', { userId, channelId, speaking });
    });

    // Mute state
    socket.on('voice:mute', ({ channelId, muted }: { channelId: string; muted: boolean }) => {
      io.to(`voice:${channelId}`).emit('voice:mute', { userId, channelId, muted });
    });

    socket.on('disconnect', () => {
      // Leave any voice channel
      if (socket.data.voiceChannel) {
        io.to(`voice:${socket.data.voiceChannel as string}`).emit('voice:user-left', {
          channelId: socket.data.voiceChannel,
          userId,
        });
      }
      // Broadcast offline to all server rooms this socket was in
      const rooms = Array.from(socket.rooms);
      rooms.forEach((room) => {
        if (room.startsWith('server:')) {
          const serverId = room.replace('server:', '');
          io.to(`server:${serverId}`).emit('presence:update', { userId, status: 'offline' });
        }
      });
    });
  });

  fastify.decorate('io', io);
  fastify.addHook('onClose', async () => {
    await new Promise<void>((resolve) => io.close(() => resolve()));
  });
}, { name: 'socket' });
