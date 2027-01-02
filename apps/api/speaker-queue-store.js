var db = require('./db');

var RETRY_DELAY_MS = 1000;

// Organisations whose queue changed since the last write started, and the queue list to write
var unsaved = new Map();
// Organisations with a write in progress. One at a time each, so an old write can't land last.
var writers = new Map();

function collection() {
	return db.getDb().collection('speakerQueues');
}

function loadAll() {
	return collection().find().toArray();
}

/**
 * Saves the queue in the background. A meeting must be able to go on while the
 * database is slow or away, so callers don't wait, and failed writes are retried.
 */
function save(organisation, list) {
	var key = String(organisation);
	unsaved.set(key, list);
	if (!writers.has(key)) {
		writers.set(key, writeUntilSaved(key));
	}
}

async function writeUntilSaved(organisation) {
	while (unsaved.has(organisation)) {
		var list = unsaved.get(organisation);
		unsaved.delete(organisation);
		try {
			await write(organisation, list);
		} catch (err) {
			console.log('Speaker queue not saved, trying again: ' + err.message);
			if (!unsaved.has(organisation)) {
				unsaved.set(organisation, list);
			}
			await new Promise(function (resolve) { setTimeout(resolve, RETRY_DELAY_MS); });
		}
	}
	writers.delete(organisation);
}

function write(organisation, list) {
	if (list.length === 0) {
		return collection().deleteOne({ _id: organisation });
	}
	// Stored as the JSON that clients get, so a loaded queue gives the same answers
	return collection().replaceOne(
		{ _id: organisation },
		{ list: JSON.parse(JSON.stringify(list)), updatedAt: new Date() },
		{ upsert: true }
	);
}

/** Resolves when every change made so far is in the database. */
function flush() {
	return Promise.all(writers.values());
}

module.exports.loadAll = loadAll;
module.exports.save = save;
module.exports.flush = flush;
