var db = require("./db");
var SubjectResource = require('./subject-resource');

var ALLOWED_GROUP_FIELDS = {
	name: true,
	group: true,
	sex: true
};

function logRepresentativeSpoke(representative, organisation) {
	var logEntry = representative;
	delete logEntry._id;
	logEntry.speakingType = "main";
	logEntry.organisation = organisation;
	saveLogEntry(logEntry);
}

function saveLogEntry(logEntry) {
	var today = new Date();
	logEntry.fullDate = today;
	logEntry.date = today.getDate() + "." + today.getMonth() + "." + today.getFullYear();
	logEntry.time = today.getHours() + "." + today.getMinutes();
	logEntry.subject = SubjectResource.getSubject(logEntry.organisation);
	db.getDb().collection('statistics').insertOne(logEntry).catch(function() {
		console.log("Statistics: LogEntry not saved");
	});
}

function logRepresentativeReplied(representative, organisation, repliedToSpeaker) {
	var logEntry = representative;
	delete logEntry._id;
	logEntry.speakingType = "reply";
	logEntry.organisation = organisation;
	if (repliedToSpeaker) {
		logEntry.replyToName = repliedToSpeaker.name;
		logEntry.replyToNumber = repliedToSpeaker.number;
	}
	saveLogEntry(logEntry);
}

function getRankedListByField(req, res, next) {
	var field = req.params.field;
	if (!ALLOWED_GROUP_FIELDS[field]) {
		res.status(400).send('Invalid statistics field');
		return;
	}

	var fromDate, toDate;
	if(req.params.fromDate) {
		var dateParams = req.params.fromDate.split('-');
		fromDate = new Date(dateParams[2], dateParams[1], dateParams[0]);
	} else {
		//Setting default to be logentries for today
		fromDate = new Date();
		fromDate.setHours(0,0,0,0);
	}

	if (req.params.toDate) {
		var toDateParams = req.params.toDate.split('-');
		toDate = new Date(toDateParams[2], toDateParams[1], toDateParams[0]);
	} else {
		toDate = new Date();
	}

	db.getDb().collection('statistics').aggregate([
	{
		$match: {
			organisation : req.header('X-organisation'),
			fullDate: {$gte: fromDate, $lte: toDate}
		}
	},
	{ 
		$group: { 
			_id : "$" + field,
			mainEntries: { 
				$sum: { 
					$cond : 
						[{$eq : ["$speakingType", "main"]}, 1, 0]
				}
			},
			replies: { 
				$sum: { 
					$cond : 
						[{$eq : ["$speakingType", "reply"]}, 1, 0]
				}
			},

			speakers:  { $addToSet : "$name"},
			subjects: { $addToSet : "$subject"},
			dates: { $addToSet : "$date"},
			groups: { $addToSet: "$group"},
			organisations: { $addToSet: "$organisation" },
			sexes: { $addToSet: "$sex"}
		}
	},		
	{ $sort: {mainEntries: -1, replies: -1}}
	]).toArray().then(function(groupsRanked) {
		res.status(200).send(groupsRanked);
	}, function(err) {
		console.log("Statistics: Could not get aggregate of " + field + " , error: " + err);
		res.status(500).send();
	});
}


module.exports.logRepresentativeSpoke = logRepresentativeSpoke;
module.exports.logRepresentativeReplied = logRepresentativeReplied;
module.exports.getRankedListByField = getRankedListByField;