import { Server } from 'socket.io';
import Message from '../models/Message.js';
import User from '../models/User.js';
import Notification from '../models/Notification.js';
import logger from '../utils/logger.js';
import jwt from 'jsonwebtoken';
import config from '../config/config.js';
import { setIoInstance } from './socketEmitter.js';
import EventService from '../services/eventService.js';

import messagingAuthService from '../services/messagingAuthService.js';

const socketHandler = (server) => {
    const io = new Server(server, {
        cors: {
            origin: config.CORS_ORIGIN || 'http://localhost:3000',
            methods: ['GET', 'POST'],
            credentials: true
        }
    });

    // Register io instance for DI socketEmitter
    setIoInstance(io);

    // Authenticate socket connections during handshake
    io.use(async (socket, next) => {
        const token = socket.handshake.auth?.token;
        if (!token) return next(new Error('Authentication error: No token provided'));

        let decoded;
        try {
            decoded = jwt.verify(token, config.JWT_SECRET);
        } catch (err) {
            return next(new Error('Authentication error: Invalid or expired token'));
        }

        if (!decoded || !decoded.userId) {
            return next(new Error('Authentication error: Invalid token payload'));
        }

        try {
            const user = await User.findById(decoded.userId)
                .select('tokenVersion isActive role isSuperAdmin')
                .lean();

            if (!user) {
                return next(new Error('Authentication error: User not found'));
            }

            if (!user.isActive) {
                return next(new Error('Authentication error: Account deactivated'));
            }

            const storedVersion = (user.tokenVersion !== undefined && user.tokenVersion !== null && !isNaN(Number(user.tokenVersion)))
                ? Number(user.tokenVersion)
                : 0;

            let claimVersion = 0;
            if (decoded.tokenVersion !== undefined && decoded.tokenVersion !== null) {
                const parsed = Number(decoded.tokenVersion);
                if (isNaN(parsed)) return next(new Error('Authentication error: Malformed token version claim'));
                claimVersion = parsed;
            }

            if (claimVersion !== storedVersion) {
                return next(new Error('Authentication error: Session revoked'));
            }

            socket.user = {
                ...decoded,
                userId: user._id.toString(),
                role: user.role,
                isSuperAdmin: Boolean(user.role === 'super_admin' || user.isSuperAdmin === true),
                tokenVersion: claimVersion,
            };
            next();
        } catch (err) {
            logger.error(`[Socket] Handshake DB error: ${err.message}`);
            return next(new Error('Authentication error: Service unavailable'));
        }
    });

    const onlineUsers = new Map(); // userId -> socketId

    // Helper for event-time session, active status, and tokenVersion validation
    const validateEventSession = async (socket) => {
        const uId = socket.user?.userId;
        if (!uId) {
            socket.emit('error', { message: 'Unauthorized: No active session' });
            socket.disconnect(true);
            return null;
        }

        try {
            const currentUser = await User.findById(uId).select('tokenVersion isActive role isSuperAdmin').lean();
            if (!currentUser || !currentUser.isActive) {
                socket.emit('error', { message: 'Unauthorized: Account deactivated or session expired' });
                socket.disconnect(true);
                return null;
            }

            const storedVersion = (currentUser.tokenVersion !== undefined && currentUser.tokenVersion !== null)
                ? Number(currentUser.tokenVersion)
                : 0;
            const claimVersion = (socket.user?.tokenVersion !== undefined && socket.user?.tokenVersion !== null)
                ? Number(socket.user.tokenVersion)
                : 0;

            if (claimVersion !== storedVersion) {
                socket.emit('error', { message: 'Unauthorized: Session revoked' });
                socket.disconnect(true);
                return null;
            }

            return currentUser;
        } catch (err) {
            logger.error(`[Socket] Event session validation error for user ${uId}: ${err.message}`);
            socket.emit('error', { message: 'Authentication service temporarily unavailable' });
            return null;
        }
    };

    io.on('connection', async (socket) => {
        const userId = socket.user.userId;
        const userRole = socket.user.role;
        onlineUsers.set(userId, socket.id);
        
        logger.info(`User connected: ${userId} (Socket: ${socket.id})`);

        // Update user status
        await User.findByIdAndUpdate(userId, { isOnline: true, lastSeen: new Date() });
        io.emit('userStatusUpdate', { userId, isOnline: true });

        // Join personal room for private messages
        socket.join(userId);

        // --- Event Handlers ---

        // 1. Send Message
        socket.on('sendMessage', async (data) => {
            const { receiverId, content, attachments, propertyId } = data;
            
            try {
                // Event-time active status and revocation check for defense-in-depth
                const currentUser = await validateEventSession(socket);
                if (!currentUser) return;

                // Authorize relationship strictly at event time: Tenant <-> Active Lease <-> Property <-> Manager
                const authCheck = await messagingAuthService.verifyRelationship(
                    userId,
                    receiverId,
                    propertyId,
                    currentUser.role || userRole
                );

                if (!authCheck.isAuthorized) {
                    logger.warn(`Unauthorized socket message attempt from ${userId} to ${receiverId}`);
                    return socket.emit('error', {
                        message: authCheck.reason || 'Forbidden: You can only message users with an active lease relationship.'
                    });
                }

                const message = await Message.create({
                    sender: userId,
                    receiver: receiverId,
                    content,
                    attachments,
                    property: authCheck.propertyId || propertyId
                });

                // Confirm back to sender
                socket.emit('messageSent', message);
                // Send to receiver
                io.to(receiverId).emit('newMessage', message);

                // Create a notification for the receiver
                await EventService.publish({
                    recipient: receiverId,
                    category: 'messages',
                    event: 'received',
                    title: 'New Message',
                    description: `You received a new message: "${content.substring(0, 30)}..."`,
                    sourceModule: 'messages',
                    entityType: 'Message',
                    entityId: message._id,
                    createdBy: userId,
                    redirectUrl: '/messages',
                    action: 'view',
                    priority: 'medium',
                    severity: 'information',
                    metadata: {
                        messageId: message._id,
                        senderId: userId
                    }
                });

                // Emit notification event to receiver
                io.to(receiverId).emit('newNotification', { type: 'message', message: 'New message received' });
                
                logger.info(`Real-time message from ${userId} to ${receiverId}`);
            } catch (err) {
                socket.emit('error', { message: 'Failed to send message' });
            }
        });

        // 2. Typing Indicator (Event-time session check & authorization)
        socket.on('typing', async (data) => {
            const { receiverId, isTyping } = data;
            try {
                const currentUser = await validateEventSession(socket);
                if (!currentUser) return;

                const effectiveRole = currentUser.role || userRole;
                const authCheck = await messagingAuthService.verifyRelationship(userId, receiverId, null, effectiveRole);
                if (!authCheck.isAuthorized && effectiveRole !== 'admin') return;
                io.to(receiverId).emit('userTyping', { userId, isTyping });
            } catch (err) {
                // Ignore error on typing
            }
        });

        // 3. Mark Message as Read (Event-time session check & authorization)
        socket.on('markAsRead', async (data) => {
            const { messageIds, senderId } = data;
            try {
                const currentUser = await validateEventSession(socket);
                if (!currentUser) return;

                const effectiveRole = currentUser.role || userRole;
                const authCheck = await messagingAuthService.verifyRelationship(userId, senderId, null, effectiveRole);
                if (!authCheck.isAuthorized && effectiveRole !== 'admin') return;

                // Scoped strictly to messages where caller is receiver
                await Message.updateMany(
                    { _id: { $in: messageIds }, receiver: userId },
                    { read: true, readAt: new Date() }
                );
                // Notify sender that their messages were read
                io.to(senderId).emit('messagesRead', { receiverId: userId, messageIds });
            } catch (err) {
                logger.error(`Error marking messages as read: ${err.message}`);
            }
        });

        // 4. Delete Message (Event-time session check & strict authorization)
        socket.on('deleteMessage', async (data) => {
            const { messageId } = data || {};
            try {
                const currentUser = await validateEventSession(socket);
                if (!currentUser) return;

                if (!messageId) {
                    return socket.emit('error', { message: 'Message ID is required' });
                }

                const message = await Message.findById(messageId);
                if (!message) {
                    return socket.emit('error', { message: 'Message not found' });
                }

                const isSender = String(message.sender) === String(userId);
                const isReceiver = String(message.receiver) === String(userId);
                const isAdmin = currentUser.role === 'admin' || currentUser.role === 'super_admin' || currentUser.isSuperAdmin === true;

                if (!isSender && !isReceiver && !isAdmin) {
                    logger.warn(`Unauthorized socket deleteMessage attempt by user ${userId} for message ${messageId}`);
                    return socket.emit('error', { message: 'Forbidden: Cannot delete this message' });
                }

                message.isDeleted = true;
                message.deletedBy = userId;
                await message.save();

                const targetRecipient = isSender ? String(message.receiver) : String(message.sender);
                io.to(targetRecipient).emit('messageDeleted', { messageId });
                socket.emit('messageDeleted', { messageId });
            } catch (err) {
                logger.error(`Error deleting message: ${err.message}`);
                socket.emit('error', { message: 'Failed to delete message' });
            }
        });

        // 5. Disconnect
        socket.on('disconnect', async () => {
            onlineUsers.delete(userId);
            logger.info(`User disconnected: ${userId}`);
            
            await User.findByIdAndUpdate(userId, { isOnline: false, lastSeen: new Date() });
            io.emit('userStatusUpdate', { userId, isOnline: false, lastSeen: new Date() });
        });
    });

    return io;
};

/**
 * Cleanly shutdown Socket.IO server instance by disconnecting client sockets
 * and closing the engine.
 *
 * @param {object} ioInstance - The active Socket.IO server instance
 * @param {object} [customLogger] - Optional logger override
 */
export const closeSocketServer = async (ioInstance, customLogger = null) => {
    if (!ioInstance) return;
    const log = customLogger || logger;
    log.info('[Socket] Initiating clean Socket.IO shutdown...');
    try {
        if (typeof ioInstance.disconnectSockets === 'function') {
            ioInstance.disconnectSockets(true);
        }
        if (typeof ioInstance.close === 'function') {
            await new Promise((resolve, reject) => {
                try {
                    ioInstance.close((err) => {
                        if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') {
                            log.warn('[Socket] Warning during socket server close: ' + err.message);
                        }
                        resolve();
                    });
                } catch (closeErr) {
                    if (closeErr && closeErr.code === 'ERR_SERVER_NOT_RUNNING') {
                        resolve();
                    } else {
                        reject(closeErr);
                    }
                }
            });
        }
        log.info('[Socket] Socket.IO server closed cleanly.');
    } catch (err) {
        log.error('[Socket] Error closing Socket.IO server: ' + err.message);
        throw err;
    }
};

export default socketHandler;
