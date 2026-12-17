const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Message = require('../src/models/message.model');
const { EDIT_WINDOW_MS } = require('../src/services/messageService');
const { startTestServer } = require('./helpers');

let t, ann, bob, cat, annSocket, annSecondApp, bobSocket, catSocket, chatId, otherChatId;

const MINUTE = 60 * 1000;
const emitAck = (socket, event, payload) => new Promise((resolve) => socket.emit(event, payload, resolve));
const edit = (socket, messageId, message, chat = chatId) => emitAck(socket, 'editMessage', { chatId: chat, messageId, message });
const pause = (ms = 150) => new Promise((r) => setTimeout(r, ms));

// Sends a text message from `socket` and resolves with its id once the server has saved it
let counter = 0x100;
const sendText = async (socket, text, chat = chatId) => {
	const id = `65f0000000000000000${(counter++).toString(16).padStart(5, '0')}`;
	const ack = await emitAck(socket, 'newMessage', { chatId: chat, message: text, _id: id });
	assert.equal(ack.ok, true);
	return id;
};

// Pretends a message was sent `minutes` ago (the driver is used directly because Mongoose treats createdAt as read-only)
const backdate = (id, minutes) => Message.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { createdAt: new Date(Date.now() - minutes * MINUTE) } });

const messagesOf = async (token, chat = chatId) => (await t.api('GET', `/messages/${chat}`, { token })).body.messages;

before(async () => {
	t = await startTestServer();
	[ann, bob, cat] = [await t.register('Ann'), await t.register('Bob'), await t.register('Cat')];
	chatId = (await t.api('POST', '/chats', { token: ann.token, body: { userId: bob.user._id } })).body.chat._id;
	otherChatId = (await t.api('POST', '/chats', { token: ann.token, body: { userId: cat.user._id } })).body.chat._id;
	[annSocket, annSecondApp, bobSocket, catSocket] = await Promise.all([t.socketFor(ann.token), t.socketFor(ann.token), t.socketFor(bob.token), t.socketFor(cat.token)]);
});
after(() => t.stop());

test('the sender edits a message: both people and the sender\'s other app see it live, and it survives a reload', async () => {
	const id = await sendText(annSocket, 'helo Bob');
	// Make the ticks move first, to prove an edit does not touch them
	bobSocket.emit('messages_read', { chatId, messageIds: [id] });
	await pause();

	const [toBob, toAnnOtherApp, toAnn] = [t.waitFor(bobSocket, 'messageEdited'), t.waitFor(annSecondApp, 'messageEdited'), t.waitFor(annSocket, 'messageEdited')];
	const ack = await edit(annSocket, id, '  hello Bob  ');
	assert.deepEqual(ack, { ok: true });

	for (const dto of await Promise.all([toBob, toAnnOtherApp, toAnn])) {
		assert.equal(dto._id, id);
		assert.equal(dto.chat, chatId);
		assert.equal(dto.content, 'hello Bob'); // trimmed like a new message
		assert.ok(dto.editedAt, 'editedAt is set');
		assert.equal(dto.status, 'read'); // ticks untouched
	}

	const stored = (await messagesOf(bob.token)).find((m) => m._id === id);
	assert.equal(stored.content, 'hello Bob');
	assert.ok(stored.editedAt);
});

test('the chat list preview follows an edit of the last message', async () => {
	const id = await sendText(annSocket, 'see you at 5');
	assert.deepEqual(await edit(annSocket, id, 'see you at 6'), { ok: true });
	const { body } = await t.api('GET', '/chats', { token: bob.token });
	const chat = body.chats.find((c) => c._id === chatId);
	assert.equal(chat.lastMessage._id, id);
	assert.equal(chat.lastMessage.content, 'see you at 6');
});

test('an edit is not a new message: it does not move the chat up the list', async () => {
	const first = await sendText(annSocket, 'in the Ann/Bob chat');
	await pause(20);
	await sendText(annSocket, 'newer message in the Ann/Cat chat', otherChatId);
	const before = (await t.api('GET', '/chats', { token: ann.token })).body.chats.map((c) => c._id);
	assert.equal(before[0], otherChatId);
	await edit(annSocket, first, 'edited, but still older');
	const after = (await t.api('GET', '/chats', { token: ann.token })).body.chats.map((c) => c._id);
	assert.deepEqual(after, before);
});

test('only the sender can edit: the receiver and an outsider are refused and nothing changes', async () => {
	const id = await sendText(annSocket, 'mine, not yours');

	const byReceiver = await edit(bobSocket, id, 'hacked by Bob');
	assert.equal(byReceiver.ok, false);
	assert.match(byReceiver.error, /own messages/);

	const byOutsider = await edit(catSocket, id, 'hacked by Cat');
	assert.deepEqual(byOutsider, { ok: false, error: 'Chat not found' });

	const stored = (await messagesOf(ann.token)).find((m) => m._id === id);
	assert.equal(stored.content, 'mine, not yours');
	assert.equal(stored.editedAt, null);
});

test('a message id from another chat cannot be edited through this chat', async () => {
	// Ann owns the message, and she is in both chats, but it lives in the Ann/Cat chat
	const id = await sendText(annSocket, 'belongs to the Cat chat', otherChatId);
	const res = await edit(annSocket, id, 'moved?', chatId);
	assert.deepEqual(res, { ok: false, error: 'Message not found' });
	assert.equal((await messagesOf(ann.token, otherChatId)).find((m) => m._id === id).content, 'belongs to the Cat chat');
});

test('empty, over-long and invalid requests are refused', async () => {
	const id = await sendText(annSocket, 'keep me');
	assert.equal((await edit(annSocket, id, '   ')).ok, false);
	assert.equal((await edit(annSocket, id, 'x'.repeat(4001))).ok, false);
	assert.deepEqual(await edit(annSocket, 'not-an-id', 'text'), { ok: false, error: 'Invalid message id' });
	assert.deepEqual(await edit(annSocket, '65f0000000000000deadbeef', 'text'), { ok: false, error: 'Message not found' });
	assert.equal((await emitAck(annSocket, 'editMessage', { chatId: 'nope', messageId: id, message: 'text' })).ok, false);
	assert.equal((await emitAck(annSocket, 'editMessage', undefined)).ok, false); // no payload at all must not crash the server
	assert.equal((await messagesOf(ann.token)).find((m) => m._id === id).content, 'keep me');
});

test('editing is allowed for 15 minutes and refused after', async () => {
	assert.equal(EDIT_WINDOW_MS, 15 * MINUTE);

	const recent = await sendText(annSocket, 'sent 14 minutes ago');
	await backdate(recent, 14);
	assert.deepEqual(await edit(annSocket, recent, 'still editable'), { ok: true });

	const old = await sendText(annSocket, 'sent 16 minutes ago');
	await backdate(old, 16);
	const res = await edit(annSocket, old, 'too late');
	assert.equal(res.ok, false);
	assert.match(res.error, /15 minutes/);
	const stored = (await messagesOf(ann.token)).find((m) => m._id === old);
	assert.equal(stored.content, 'sent 16 minutes ago');
	assert.equal(stored.editedAt, null);
});

test('saving the same text is not an edit: no "edited" mark and no event', async () => {
	const id = await sendText(annSocket, 'unchanged');
	let events = 0;
	const count = () => events++;
	bobSocket.on('messageEdited', count);
	assert.deepEqual(await edit(annSocket, id, '  unchanged '), { ok: true });
	await pause();
	bobSocket.off('messageEdited', count);
	assert.equal(events, 0);
	assert.equal((await messagesOf(bob.token)).find((m) => m._id === id).editedAt, null);
});

test('a message with only an attachment has no text to edit', async () => {
	const { _id } = await Message.create({ chat: chatId, sender: ann.user._id, attachments: [{ url: '/uploads/pic.png', kind: 'image' }] });
	const res = await edit(annSocket, String(_id), 'caption?');
	assert.equal(res.ok, false);
	assert.match(res.error, /text/);
});

test('editedAt is null in the REST list for a message that was never edited', async () => {
	const id = await sendText(annSocket, 'never edited');
	assert.equal((await messagesOf(bob.token)).find((m) => m._id === id).editedAt, null);
});
