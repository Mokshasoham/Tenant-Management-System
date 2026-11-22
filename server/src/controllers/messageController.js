import mongoose from 'mongoose';
import Message from '../models/Message.js';
import User from '../models/User.js';
import Property from '../models/Property.js';
import { AppError, asyncHandler } from '../utils/errorHandling.js';
import logger from '../utils/logger.js';
import { uploadFileBuffer } from '../services/fileService.js';
import NotificationService from '../services/NotificationService.js';
import messagingAuthService from '../services/messagingAuthService.js';
import {
    normalizePagination,
    escapeRegex,
    encodeCursor,
    decodeCursor,
    buildCursorFilter
} from '../utils/paginationHelper.js';

const resolveMessageUrls = (message, req) => {
    if (!message) return message;
    const msgObj = message.toObject ? message.toObject() : message;
    if (msgObj.attachments && msgObj.attachments.length > 0) {
        const protocol = req?.headers?.['x-forwarded-proto'] || req?.protocol || 'http';
        const host = req?.get ? req.get('host') : (req?.headers?.host || 'localhost');
        msgObj.attachments = msgObj.attachments.map(att => {
            if (att.fileId) {
                att.url = `${protocol}://${host}/api/files/download/${att.fileId}`;
            } else if (att.url && !att.url.startsWith('http')) {
                att.url = `${protocol}://${host}/${att.url.startsWith('/') ? '' : '/'}${att.url}`;
            }
            return att;
        });
    }
    return msgObj;
};

export const getAvailableUsers = asyncHandler(async (req, res) => {
    const currentUserId = req.user.userId || req.user._id || req.user.id;
    const userRole = req.user.role;

    const partners = await messagingAuthService.getAuthorizedPartners(currentUserId, userRole);

    res.status(200).json({
        success: true,
        data: partners
    });
});

export const sendMessage = asyncHandler(async (req, res) => {
    // 1. NEVER trust senderId from request body — derive strictly from authenticated token
    const senderId = req.user.userId || req.user._id || req.user.id;
    const { receiverId, content, propertyId } = req.body;

    if (!receiverId) {
        throw new AppError('Receiver ID is required', 400);
    }
    if (!content && (!req.body.attachments || req.body.attachments.length === 0)) {
        throw new AppError('Message content or attachment is required', 400);
    }

    // 2. Verify receiver exists
    const receiver = await User.findById(receiverId);
    if (!receiver) {
        throw new AppError('Receiver not found', 404);
    }

    // 3. Authorize relationship: Tenant <-> Active Lease <-> Property <-> Manager
    const authCheck = await messagingAuthService.verifyRelationship(
        senderId,
        receiverId,
        propertyId,
        req.user.role
    );

    if (!authCheck.isAuthorized) {
        throw new AppError(
            authCheck.reason || 'Forbidden: You can only message users with an active lease relationship.',
            403
        );
    }

    // 4. Create Message with property association
    const message = await Message.create({
        sender: senderId,
        receiver: receiverId,
        content: content || '',
        property: authCheck.propertyId || propertyId,
        attachments: req.body.attachments || []
    });

    const sender = await User.findById(senderId).select('name firstName lastName email');
    const senderName = sender ? (sender.name || `${sender.firstName || ''} ${sender.lastName || ''}`.trim() || sender.email) : 'A User';

    // 5. Notify receiver in Notification Bell dropdown
    try {
        await NotificationService.notify({
            recipient: receiverId,
            title: `New Message from ${senderName}`,
            message: content ? (content.length > 120 ? `${content.substring(0, 120)}...` : content) : 'You received a new message.',
            category: 'messages',
            priority: 'medium',
            severity: 'information',
            actionUrl: '/messages',
            sourceModule: 'messages',
            source: 'USER_CHAT',
            entityType: 'Message',
            entityId: message._id,
            metadata: { messageId: message._id, senderId, propertyId: authCheck.propertyId }
        });
    } catch (notifErr) {
        logger.warn(`Failed to create notification for message ${message._id}: ${notifErr.message}`);
    }

    logger.info(`Message sent from ${senderId} to ${receiverId} (Property: ${authCheck.propertyId || 'none'})`);

    res.status(201).json({
        success: true,
        data: resolveMessageUrls(message, req),
    });
});

export const getMessages = asyncHandler(async (req, res) => {
    const { otherUserId } = req.params;
    const currentUserId = req.user.userId || req.user._id || req.user.id;

    // Check relationship authorization
    const authCheck = await messagingAuthService.verifyRelationship(
        currentUserId,
        otherUserId,
        null,
        req.user.role
    );

    // Strict authorization: historical messages do NOT grant access
    if (!authCheck.isAuthorized && req.user.role !== 'admin') {
        throw new AppError('Forbidden: Access denied to conversation with this user.', 403);
    }

    const filter = {
        $or: [
            { sender: currentUserId, receiver: otherUserId },
            { sender: otherUserId, receiver: currentUserId },
        ],
        isDeleted: false
    };

    // Scoped strictly to the active property relationship to prevent cross-lease history bleed (Correction 3)
    if (authCheck.propertyId && req.user.role !== 'admin') {
        filter.property = authCheck.propertyId;
    }

    // Pagination bounds: default 30, max 100
    const rawLimit = Number(req.query.limit);
    const limit = Math.min(100, Math.max(1, (Number.isFinite(rawLimit) && rawLimit > 0) ? Math.floor(rawLimit) : 30));

    // Handle cursor pagination
    const rawBefore = req.query.before || req.query.cursor;
    const rawAfter = req.query.after;

    let cursorFilter = null;
    let isForward = false;

    if (rawBefore !== undefined && rawBefore !== null && String(rawBefore).trim() !== '') {
        const decoded = decodeCursor(rawBefore);
        if (!decoded) {
            throw new AppError('Invalid cursor parameter', 400);
        }
        cursorFilter = buildCursorFilter(decoded, 'before');
    } else if (rawAfter !== undefined && rawAfter !== null && String(rawAfter).trim() !== '') {
        const decoded = decodeCursor(rawAfter);
        if (!decoded) {
            throw new AppError('Invalid cursor parameter', 400);
        }
        cursorFilter = buildCursorFilter(decoded, 'after');
        isForward = true;
    }

    if (cursorFilter && Object.keys(cursorFilter).length > 0) {
        if (filter.$and) {
            filter.$and.push(cursorFilter);
        } else {
            filter.$and = [cursorFilter];
        }
    }

    // Determine query sort order:
    // When fetching backwards (older messages or initial latest batch), query newest-first { createdAt: -1, _id: -1 }
    // Fetch limit + 1 to detect whether more older messages exist
    const sortDirection = isForward ? 1 : -1;
    const rawMessages = await Message.find(filter)
        .sort({ createdAt: sortDirection, _id: sortDirection })
        .limit(limit + 1)
        .populate('property', 'name title')
        .lean();

    const hasMore = rawMessages.length > limit;
    const pagedSlice = hasMore ? rawMessages.slice(0, limit) : rawMessages;

    // Calculate cursors
    let nextCursor = null;
    let prevCursor = null;

    if (pagedSlice.length > 0) {
        if (!isForward) {
            // pagedSlice is ordered newest-to-oldest
            // Oldest item in this page is at index (pagedSlice.length - 1)
            const oldestItem = pagedSlice[pagedSlice.length - 1];
            const newestItem = pagedSlice[0];
            if (hasMore) {
                nextCursor = encodeCursor(oldestItem.createdAt, oldestItem._id);
            }
            prevCursor = encodeCursor(newestItem.createdAt, newestItem._id);
        } else {
            // Forward pagination
            const oldestItem = pagedSlice[0];
            const newestItem = pagedSlice[pagedSlice.length - 1];
            if (hasMore) {
                nextCursor = encodeCursor(newestItem.createdAt, newestItem._id);
            }
            prevCursor = encodeCursor(oldestItem.createdAt, oldestItem._id);
        }
    }

    // Client expects messages in ascending chronological order (oldest at top, newest at bottom)
    const clientOrder = req.query.order ? String(req.query.order).toLowerCase().trim() : 'asc';
    let finalMessages = pagedSlice;
    if (!isForward) {
        // Since we fetched in descending order { createdAt: -1, _id: -1 },
        // reverse to ascending order if client wants 'asc' (the default)
        if (clientOrder !== 'desc') {
            finalMessages = [...pagedSlice].reverse();
        }
    } else {
        if (clientOrder === 'desc') {
            finalMessages = [...pagedSlice].reverse();
        }
    }

    res.status(200).json({
        success: true,
        data: finalMessages.map(m => resolveMessageUrls(m, req)),
        pagination: {
            hasMore,
            nextCursor,
            prevCursor,
            limit,
            count: finalMessages.length
        }
    });
});

export const getConversations = asyncHandler(async (req, res) => {
    const currentUserId = req.user.userId || req.user._id || req.user.id;

    // Get authorized partners based strictly on active lease relationships
    const authorizedPartners = await messagingAuthService.getAuthorizedPartners(currentUserId, req.user.role);
    if (!authorizedPartners || authorizedPartners.length === 0) {
        return res.status(200).json({
            success: true,
            data: [],
            pagination: { page: 1, limit: 20, total: 0, pages: 0 }
        });
    }

    const partnerMap = new Map();
    authorizedPartners.forEach(p => partnerMap.set(String(p._id), p));

    const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 20, maxLimit: 100 });

    const currentOid = new mongoose.Types.ObjectId(String(currentUserId));
    const partnerOids = authorizedPartners
        .filter(p => mongoose.Types.ObjectId.isValid(String(p._id)))
        .map(p => new mongoose.Types.ObjectId(String(p._id)));

    if (partnerOids.length === 0) {
        return res.status(200).json({
            success: true,
            data: [],
            pagination: { page, limit, total: 0, pages: 0 }
        });
    }

    // Build multi-property isolation match conditions
    const matchConditions = [];
    for (const p of authorizedPartners) {
        const pOid = new mongoose.Types.ObjectId(String(p._id));
        const activePropIds = (p.activePropertyIds || (p.propertyId ? [p.propertyId] : []))
            .filter(id => mongoose.Types.ObjectId.isValid(String(id)))
            .map(id => new mongoose.Types.ObjectId(String(id)));

        if (req.user.role !== 'admin' && activePropIds.length > 0) {
            matchConditions.push({
                $or: [
                    {
                        sender: currentOid,
                        receiver: pOid,
                        $or: [{ property: { $in: activePropIds } }, { property: null }, { property: { $exists: false } }]
                    },
                    {
                        sender: pOid,
                        receiver: currentOid,
                        $or: [{ property: { $in: activePropIds } }, { property: null }, { property: { $exists: false } }]
                    }
                ]
            });
        } else {
            matchConditions.push({
                $or: [
                    { sender: currentOid, receiver: pOid },
                    { sender: pOid, receiver: currentOid }
                ]
            });
        }
    }

    const matchQuery = {
        isDeleted: false,
        $or: matchConditions
    };

    const pipeline = [
        { $match: matchQuery },
        {
            $project: {
                otherUserId: {
                    $cond: [{ $eq: ['$sender', currentOid] }, '$receiver', '$sender']
                },
                sender: 1,
                receiver: 1,
                content: 1,
                read: 1,
                property: 1,
                attachments: 1,
                createdAt: 1,
                updatedAt: 1,
                isDeleted: 1
            }
        },
        { $sort: { createdAt: -1, _id: -1 } },
        {
            $group: {
                _id: '$otherUserId',
                lastMessage: { $first: '$$ROOT' },
                unreadCount: {
                    $sum: {
                        $cond: [
                            {
                                $and: [
                                    { $eq: ['$receiver', currentOid] },
                                    { $eq: ['$read', false] }
                                ]
                            },
                            1,
                            0
                        ]
                    }
                }
            }
        },
        { $sort: { 'lastMessage.createdAt': -1, 'lastMessage._id': -1 } },
        {
            $facet: {
                metadata: [{ $count: 'total' }],
                data: [
                    { $skip: skip },
                    { $limit: limit }
                ]
            }
        }
    ];

    const [facetResult] = await Message.aggregate(pipeline);
    const total = facetResult?.metadata?.[0]?.total || 0;
    const rawConversations = facetResult?.data || [];

    // Populate property references for the paginated slice
    const propIds = rawConversations
        .map(c => c.lastMessage?.property)
        .filter(pId => pId && mongoose.Types.ObjectId.isValid(String(pId)))
        .map(pId => new mongoose.Types.ObjectId(String(pId)));

    let propMap = new Map();
    if (propIds.length > 0) {
        const properties = await Property.find({ _id: { $in: propIds } }).select('name title').lean();
        propMap = new Map(properties.map(p => [String(p._id), p]));
    }

    const conversationList = rawConversations.map(c => {
        const otherUserId = String(c._id);
        const partnerInfo = partnerMap.get(otherUserId);
        if (!partnerInfo) return null;

        const msg = c.lastMessage;
        if (msg.property && propMap.has(String(msg.property))) {
            msg.property = propMap.get(String(msg.property));
        }

        const propName = msg.property?.name || msg.property?.title || partnerInfo.propertyName || null;
        const propId = msg.property?._id || partnerInfo.propertyId || null;

        return {
            lastMessage: resolveMessageUrls(msg, req),
            user: {
                _id: partnerInfo._id,
                firstName: partnerInfo.firstName,
                lastName: partnerInfo.lastName,
                email: partnerInfo.email,
                role: partnerInfo.role,
                avatar: partnerInfo.avatar
            },
            property: propId ? { _id: propId, name: propName } : null,
            bookingStatus: partnerInfo.bookingStatus || 'Active Lease',
            unreadCount: c.unreadCount || 0
        };
    }).filter(Boolean);

    res.status(200).json({
        success: true,
        data: conversationList,
        pagination: {
            page,
            limit,
            total,
            pages: Math.ceil(total / limit)
        }
    });
});

export const markAsRead = asyncHandler(async (req, res) => {
    const { senderId } = req.params;
    const currentUserId = req.user.userId || req.user._id || req.user.id;

    // Verify active relationship
    const authCheck = await messagingAuthService.verifyRelationship(currentUserId, senderId, null, req.user.role);
    if (!authCheck.isAuthorized && req.user.role !== 'admin') {
        throw new AppError('Forbidden: Cannot mark messages as read for inactive relationship', 403);
    }

    await Message.updateMany(
        { sender: senderId, receiver: currentUserId, read: false },
        { read: true, readAt: new Date() }
    );

    res.status(200).json({
        success: true,
        message: 'Messages marked as read',
    });
});

export const deleteMessage = asyncHandler(async (req, res) => {
    const { messageId } = req.params;
    const userId = req.user.userId || req.user._id || req.user.id;

    const message = await Message.findById(messageId);
    if (!message) throw new AppError('Message not found', 404);

    if (String(message.sender) !== String(userId) && String(message.receiver) !== String(userId) && req.user.role !== 'admin') {
        throw new AppError('Forbidden: Cannot delete this message', 403);
    }

    message.isDeleted = true;
    message.deletedBy = userId;
    await message.save();

    res.status(200).json({
        success: true,
        message: 'Message deleted for you',
    });
});

export const searchMessages = asyncHandler(async (req, res) => {
    const { query } = req.query;
    const userId = req.user.userId || req.user._id || req.user.id;

    if (!query || typeof query !== 'string' || !query.trim()) {
        throw new AppError('Search query is required', 400);
    }

    const safeSearch = escapeRegex(query.trim());
    const { page, limit, skip } = normalizePagination(req.query, { defaultLimit: 20, maxLimit: 50 });

    let filterConditions = [];

    // Admin can search all messages involving themselves
    const isSuper = req.user.role === 'super_admin' || req.user.isSuperAdmin === true;
    if (isSuper || req.user.role === 'admin') {
        filterConditions = [
            { $or: [{ sender: userId }, { receiver: userId }] },
            { content: { $regex: safeSearch, $options: 'i' } },
            { isDeleted: false }
        ];
    } else {
        // For tenant and manager: MUST scope search strictly to currently active authorized relationships (Correction 3)
        const authorizedPartners = await messagingAuthService.getAuthorizedPartners(userId, req.user.role);
        if (!authorizedPartners || authorizedPartners.length === 0) {
            return res.status(200).json({
                success: true,
                data: [],
                pagination: { page, limit, total: 0, pages: 0 }
            });
        }

        const partnerIds = authorizedPartners.map(p => p._id);
        const activePropertyIds = authorizedPartners
            .flatMap(p => p.activePropertyIds || (p.propertyId ? [p.propertyId] : []))
            .filter(Boolean);

        filterConditions = [
            {
                $or: [
                    { sender: userId, receiver: { $in: partnerIds } },
                    { sender: { $in: partnerIds }, receiver: userId }
                ]
            },
            { content: { $regex: safeSearch, $options: 'i' } },
            { isDeleted: false }
        ];

        if (activePropertyIds.length > 0) {
            filterConditions.push({ property: { $in: activePropertyIds } });
        }
    }

    const filter = { $and: filterConditions };

    const [total, messages] = await Promise.all([
        Message.countDocuments(filter),
        Message.find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
            .populate('sender receiver', 'firstName lastName avatar email role')
            .populate('property', 'name title')
            .lean()
    ]);

    res.status(200).json({
        success: true,
        data: messages.map(m => resolveMessageUrls(m, req)),
        pagination: {
            page,
            limit,
            total,
            pages: Math.ceil(total / limit)
        }
    });
});

export const uploadAttachment = asyncHandler(async (req, res) => {
    if (!req.file) throw new AppError('No file uploaded', 400);

    const fileRecord = await uploadFileBuffer({
        buffer: req.file.buffer,
        filename: req.file.originalname,
        mimeType: req.file.mimetype,
        category: 'chat',
        uploaderId: req.user.userId || req.user._id || req.user.id
    });

    res.status(200).json({
        success: true,
        data: {
            fileId: fileRecord._id,
            url: fileRecord.url,
            fileName: fileRecord.filename,
            fileType: fileRecord.mimeType
        }
    });
});
