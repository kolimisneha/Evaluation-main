const mongoose = require('mongoose');
const Chat = require('../models/chat.model');
const Message = require('../models/message.model');
const { toMessageDto } = require('../utils/messageDto');
const { emitToUser, isOnline } = require('../socket/realtime');
const { isId, otherParticipant } = require('../utils/chatAccess');
const HttpError = require('../utils/httpError');

const STATUS_RANK = { sent: 0, delivered: 1, read: 2 };

// How long after sending the sender may still edit a message. The client has the same number (utils/messages.ts) only to
// hide the menu item; this one is the rule.
const EDIT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Saves a message and delivers it live.
 *  - `id`: the id the sender's app made up, so the sender, the database and the receiver all use the same one (and a retry
 *    of the same message can't be saved twice)
 *  - the sender's other open apps get `messageSent` (the sending app uses it to show the first tick),
 *    the receiver's apps get `newMessageReceived`
 */
const createMessage = async ({ chat, senderId, id, content = '', attachments = [] }) => {
	const _id = id && mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : new mongoose.Types.ObjectId();

	let message = await Message.findById(_id);
	if (message) {
		// A retry of a message that was already saved: nothing new to store, tell the sender again
		if (String(message.sender) !== String(senderId)) throw new Error('Message id already used');
	} else {
		message = await Message.create({ _id, chat: chat._id, sender: senderId, content, attachments });
		await Chat.updateOne({ _id: chat._id }, { $set: { lastActivityAt: message.createdAt } });
	}

	const dto = toMessageDto(message);
	const receiverId = otherParticipant(chat, senderId);
	emitToUser(senderId, 'messageSent', dto);
	emitToUser(receiverId, 'newMessageReceived', dto);
	return { message, dto };
};

/** Moves messages forward to `status` (never backwards) and tells their senders. Returns the ids that changed. */
const advanceStatus = async ({ chatId, receiverId, messageIds, status }) => {
	const filter = {
		chat: chatId,
		sender: { $ne: receiverId },
		status: { $in: Object.keys(STATUS_RANK).filter((s) => STATUS_RANK[s] < STATUS_RANK[status]) },
	};
	if (messageIds) filter._id = { $in: messageIds.filter((id) => mongoose.isValidObjectId(id)) };

	const rows = await Message.find(filter, { _id: 1, sender: 1 }).lean();
	if (!rows.length) return [];
	await Message.updateMany({ _id: { $in: rows.map((r) => r._id) } }, { $set: { status } });

	const bySender = new Map();
	for (const row of rows) {
		const key = String(row.sender);
		bySender.set(key, [...(bySender.get(key) || []), String(row._id)]);
	}
	for (const [senderId, ids] of bySender) {
		emitToUser(senderId, 'messages_status', { chatId: String(chatId), messageIds: ids, status });
	}
	return rows.map((r) => String(r._id));
};

/**
 * Changes the text of a message the caller sent, then tells both people (and every open app of the sender) with
 * `messageEdited`. `content` is already trimmed and length-checked by the caller; `chat` is a chat the caller belongs to.
 * Rules: the message must be in this chat, written by the caller, have text, and be at most 15 minutes old.
 * Ticks and the chat's `lastActivityAt` stay as they are: an edit is not a new message.
 */
const editMessage = async ({ chat, userId, messageId, content }) => {
	if (!isId(messageId)) throw new HttpError(400, 'Invalid message id');
	// Looked up inside this chat, so an id from someone else's chat is simply "not found"
	const message = await Message.findOne({ _id: messageId, chat: chat._id });
	if (!message) throw new HttpError(404, 'Message not found');
	if (String(message.sender) !== String(userId)) throw new HttpError(403, 'You can only edit your own messages');
	if (!message.content) throw new HttpError(400, 'Only messages with text can be edited');
	if (Date.now() - message.createdAt.getTime() > EDIT_WINDOW_MS) throw new HttpError(403, 'Messages can only be edited for 15 minutes after sending');

	// Saving the same text again is not an edit: no "edited" label, no event
	if (message.content === content) return { message, dto: toMessageDto(message), changed: false };

	message.content = content;
	message.editedAt = new Date();
	await message.save();

	const dto = toMessageDto(message);
	emitToUser(userId, 'messageEdited', dto);
	emitToUser(otherParticipant(chat, userId), 'messageEdited', dto);
	return { message, dto, changed: true };
};

module.exports = { createMessage, advanceStatus, editMessage, isOnline, EDIT_WINDOW_MS };
