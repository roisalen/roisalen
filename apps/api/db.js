var MongoClient = require('mongodb').MongoClient;
var config = require('./config');

var client = null;

function getDb() {
	if (!client) {
		// Keeps /status from hanging for the 30 s default when the DB is unreachable
		client = new MongoClient(config.mongoUri(), { serverSelectionTimeoutMS: 5000 });
		discardIfConnectFails(client);
	}
	return client.db();
}

// After a failed first connect the driver keeps a closed client, which never recovers
function discardIfConnectFails(created) {
	created.connect().catch(function() {
		if (client === created) {
			client = null;
		}
		return created.close();
	}).catch(function(err) {
		console.error('Could not close the failed database client', err);
	});
}

function close() {
	if (!client) {
		return Promise.resolve();
	}
	var closing = client;
	client = null;
	return closing.close();
}

module.exports.getDb = getDb;
module.exports.close = close;
