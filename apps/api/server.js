var express = require('express')
var app = express()
var bodyParser = require('body-parser')
var config = require('./config')
var corsAllowlist = require('./cors-allowlist').corsAllowlist

//Get app resources
var SpeakerListResource = require('./speaker-list-resource');
var SubjectResource = require('./subject-resource');
var MessageResource = require('./message-resource');
var RepresentativesResource = require('./representatives-resource');
var StatisticsResource = require('./statistics-resource');
var OrganisationResource = require('./organisation-resource');
var HealthResource = require('./health-resource');
var UsageResource = require('./usage-resource');
var SpeakerQueueStore = require('./speaker-queue-store');
var db = require('./db');

// Below the 5 s (Fly) and 10 s (Docker) a host waits before it kills the process
var SHUTDOWN_TIMEOUT_MS = 4000
var OPEN_REQUESTS_TIMEOUT_MS = 1000

//Set server (skip listen in tests so Supertest can inject requests)
if (process.env.NODE_ENV !== 'test') {
	// Fail fast at boot when MONGO_URI is missing in production
	config.mongoUri()
	start()
}

function start() {
	var server = null

	process.once('SIGTERM', shutDown)
	process.once('SIGINT', shutDown)

	SpeakerListResource.loadQueues().catch(function(err) {
		// Requests for a queue try again, so the rest of the API can start without the database
		console.log('Speaker queues not loaded at start: ' + err.message)
	}).then(function() {
		server = app.listen(config.port(), function() {
			var host = server.address().address
			var port = server.address().port
			console.log('Listening at http://%s:%s', host, port)
		})
	})

	async function shutDown() {
		setTimeout(function() {
			console.log('Stopped before all speaker queues were saved')
			process.exit(1)
		}, SHUTDOWN_TIMEOUT_MS)

		if (server) {
			// Open requests may still change a queue. Kept-alive connections can outlast the limit.
			await Promise.race([
				new Promise(function(resolve) { server.close(resolve) }),
				new Promise(function(resolve) { setTimeout(resolve, OPEN_REQUESTS_TIMEOUT_MS) })
			])
		}
		await SpeakerQueueStore.flush()
		await db.close()
		process.exit(0)
	}
}

module.exports = app

//CORS allowlist (ALLOWED_ORIGINS) first, then bodyparser
app.use(corsAllowlist(config.allowedOrigins()))
app.use(bodyParser.json())

//Representatives endpoint
app.get('/representatives', RepresentativesResource.getAll)
app.get('/representatives/:speakerId', RepresentativesResource.get)
app.delete('/representatives/:speakerId', RepresentativesResource.delete)
app.delete('/representativesDeleteAll/IMSURE', RepresentativesResource.deleteAll)
app.post('/representatives', RepresentativesResource.add)

//Speakerlist endpoints
app.use('/speakerList', SpeakerListResource.requireLoadedQueues)
app.get('/speakerList', SpeakerListResource.getList)
app.post('/speakerList', SpeakerListResource.addSpeaker)
app.delete('/speakerList/:speakerRank', SpeakerListResource.removeSpeaker)
app.post('/speakerList/:speakerRank/replies', SpeakerListResource.addReply)
app.delete('/speakerList/:speakerRank/replies/:replyRank', SpeakerListResource.deleteReply);
app.post('/speakerList/:speakerRank', SpeakerListResource.nextSpeaker);
app.put('/speakerList/:oldPlace', SpeakerListResource.moveSpeaker);

//Subject endpoints
app.post('/subject', SubjectResource.set)
app.get('/subject', SubjectResource.get);

app.post('/message', MessageResource.set);
app.get('/message', MessageResource.get);

//Organisation endpoints
app.get('/organisations', OrganisationResource.get);
app.post('/organisations', OrganisationResource.add);
app.delete('/organisations/IMSURE/:id', OrganisationResource.delete);

//Statistics endpoints
app.get('/statistics/:field', StatisticsResource.getRankedListByField)
app.get('/statistics/:field/:fromDate', StatisticsResource.getRankedListByField)
app.get('/statistics/:field/:fromDate/:toDate', StatisticsResource.getRankedListByField)

//Healthcheck
app.get('/status', HealthResource.get);

// Usage dashboard (protected — see ROISALEN_ADMIN_SECRET)
app.get('/usage/summary', UsageResource.getSummary);
