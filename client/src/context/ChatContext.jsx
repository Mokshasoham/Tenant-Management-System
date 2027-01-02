import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { io } from 'socket.io-client';
import useAuthStore from './authStore';
import { messageService } from '../services/api';
import { resolveSocketUrl } from '../utils/envConfig.js';

const ChatContext = createContext();

export const ChatProvider = ({ children }) => {
    const user = useAuthStore((state) => state.user);
    const token = useAuthStore((state) => state.token);
    const [socket, setSocket] = useState(null);
    const [conversations, setConversations] = useState([]);
    const [messages, setMessages] = useState([]);
    const [hasMoreMessages, setHasMoreMessages] = useState(false);
    const [oldestCursor, setOldestCursor] = useState(null);
    const [activeChat, setActiveChat] = useState(null);
    const [typingUsers, setTypingUsers] = useState({}); // userId -> boolean
    const [onlineUsers, setOnlineUsers] = useState({}); // userId -> boolean
    const [availableUsers, setAvailableUsers] = useState([]);
    const [isLoading, setIsLoading] = useState(false);
    
    // Use ref for activeChat to avoid re-initializing socket on every selection
    const activeChatRef = useRef(activeChat);
    useEffect(() => {
        activeChatRef.current = activeChat;
    }, [activeChat]);

    // Reset state on user logout or user switch
    const currentUserId = user?._id || user?.id;
    useEffect(() => {
        setConversations([]);
        setMessages([]);
        setActiveChat(null);
        setAvailableUsers([]);
        setTypingUsers({});
        setOnlineUsers({});
    }, [currentUserId, token]);

    // Initialize Socket
    useEffect(() => {
        if (token) {
            const socketUrl = resolveSocketUrl();
            const newSocket = io(socketUrl, {
                auth: { token }
            });

            setSocket(newSocket);

            newSocket.on('messageSent', (message) => {
                const currentActive = activeChatRef.current;
                const otherId = currentActive?.user?._id || currentActive?.user?.id || currentActive?._id;
                if (currentActive && (message.receiver === otherId || message.receiver?._id === otherId)) {
                    setMessages((prev) => [...prev, message]);
                }
                fetchConversations();
            });

            newSocket.on('newMessage', (message) => {
                // If the message belongs to the active chat, add it
                const currentActive = activeChatRef.current;
                const otherId = currentActive?.user?._id || currentActive?.user?.id || currentActive?._id;
                if (currentActive && (message.sender === otherId || message.sender?._id === otherId)) {
                    setMessages((prev) => [...prev, message]);
                }
                
                // Update conversation list last message
                fetchConversations();
            });

            newSocket.on('userTyping', ({ userId, isTyping }) => {
                setTypingUsers((prev) => ({ ...prev, [userId]: isTyping }));
            });

            newSocket.on('userStatusUpdate', ({ userId, isOnline }) => {
                setOnlineUsers((prev) => ({ ...prev, [userId]: isOnline }));
            });

            newSocket.on('messageDeleted', ({ messageId }) => {
                setMessages((prev) => prev.filter(m => m._id !== messageId));
                setConversations((prev) => prev.map(c => {
                    if (c.lastMessage?._id === messageId) {
                        return { ...c, lastMessage: { ...c.lastMessage, content: 'Message deleted', isDeleted: true } };
                    }
                    return c;
                }));
            });

            return () => {
                newSocket.off('messageSent');
                newSocket.off('newMessage');
                newSocket.off('userStatusUpdate');
                newSocket.off('userTyping');
                newSocket.off('messageDeleted');
                newSocket.close();
            };
        }
    }, [token]);

    const fetchConversations = useCallback(async () => {
        setIsLoading(true);
        try {
            const res = await messageService.getConversations();
            const list = res.data || [];
            setConversations(list);
            // If activeChat is selected but no longer present in authorized conversations, deselect
            const currentActive = activeChatRef.current;
            if (currentActive) {
                const currentId = currentActive.user?._id || currentActive.user?.id || currentActive._id || currentActive.id;
                const isStillValid = list.some(c => (c.user?._id || c.user?.id || c._id) === currentId);
                if (!isStillValid) {
                    setActiveChat(null);
                }
            }
        } catch (err) {
            console.error('Failed to fetch conversations', err);
        } finally {
            setIsLoading(false);
        }
    }, []);

    const fetchMessages = useCallback(async (otherUserId) => {
        setIsLoading(true);
        try {
            const res = await messageService.getMessages(otherUserId);
            setMessages(res.data || []);
            setHasMoreMessages(Boolean(res.pagination?.hasMore));
            setOldestCursor(res.pagination?.nextCursor || null);
        } catch (err) {
            console.error('Failed to fetch messages', err);
            setMessages([]);
            setHasMoreMessages(false);
            setOldestCursor(null);
            if (err?.response?.status === 403) {
                setActiveChat(null);
            }
        } finally {
            setIsLoading(false);
        }
    }, []);

    const loadOlderMessages = useCallback(async (otherUserId) => {
        if (!oldestCursor || !hasMoreMessages) return;
        try {
            const res = await messageService.getMessages(otherUserId, { before: oldestCursor });
            const older = res.data || [];
            if (older.length > 0) {
                setMessages((prev) => [...older, ...prev]);
                setHasMoreMessages(Boolean(res.pagination?.hasMore));
                setOldestCursor(res.pagination?.nextCursor || null);
            } else {
                setHasMoreMessages(false);
            }
        } catch (err) {
            console.error('Failed to load older messages', err);
        }
    }, [oldestCursor, hasMoreMessages]);

    const fetchAvailableUsers = useCallback(async () => {
        setIsLoading(true);
        try {
            const res = await messageService.getAvailableUsers();
            setAvailableUsers(res.data || []);
        } catch (err) {
            console.error('Failed to fetch available users', err);
        } finally {
            setIsLoading(false);
        }
    }, []);

    const sendMessage = useCallback((receiverId, content, attachments = [], propertyId) => {
        if (socket) {
            socket.emit('sendMessage', { receiverId, content, attachments, propertyId });
        }
    }, [socket]);

    const sendTyping = useCallback((receiverId, isTyping) => {
        if (socket) {
            socket.emit('typing', { receiverId, isTyping });
        }
    }, [socket]);

    const markAsRead = useCallback((otherUserId, messageIds) => {
        if (socket) {
            socket.emit('markAsRead', { senderId: otherUserId, messageIds });
            // Update local state to show read locally
            setMessages((prev) => prev.map(m => messageIds.includes(m._id) ? { ...m, read: true } : m));
        }
    }, [socket]);

    const deleteMessage = useCallback((messageId, receiverId) => {
        if (socket) {
            socket.emit('deleteMessage', { messageId, receiverId });
        }
    }, [socket]);

    const uploadFile = async (file) => {
        const formData = new FormData();
        formData.append('file', file);
        try {
            const res = await messageService.uploadAttachment(formData);
            return res.data?.data || res.data; // { url, fileName, fileType }
        } catch (err) {
            console.error('File upload failed', err);
            throw err;
        }
    };

    useEffect(() => {
        if (user) fetchConversations();
    }, [user, fetchConversations]);

    return (
        <ChatContext.Provider value={{
            socket,
            conversations,
            messages,
            hasMoreMessages,
            loadOlderMessages,
            activeChat,
            setActiveChat,
            typingUsers,
            onlineUsers,
            availableUsers,
            isLoading,
            fetchConversations,
            fetchMessages,
            fetchAvailableUsers,
            sendMessage,
            sendTyping,
            markAsRead,
            deleteMessage,
            uploadFile
        }}>
            {children}
        </ChatContext.Provider>
    );
};

export const useChat = () => useContext(ChatContext);
