/**
* @description Pending device tasks. Queue an action for a device while it is
*             offline and deliver it the next time the device agent connects.
*             This is the server-side core of the feature requested in
*             Ylianst/MeshCentral issue #8102 ("Schedule tasks when device is
*             next seen online"). Tasks are stored in the main database, are
*             delivered from the agent-connection path once the agent is
*             authenticated, and both queueing and delivery are recorded as
*             node events so they show up in the events log.
* @license Apache-2.0
*/

"use strict";
const crypto = require('crypto');

module.exports.CreatePendingDeviceTasks = function (parent) {
    var obj = {};
    obj.parent = parent;

    // The task types that can be queued. Each entry builds the exact agent
    // message that the corresponding live (device online) handler in
    // meshuser.js sends, so a queued task behaves like the live action.
    obj.supportedTaskTypes = ['uninstallagent', 'runcommands'];

    function sameNode(a, b) {
        if ((typeof a != 'string') || (typeof b != 'string')) return false;
        if (a == b) return true;
        // Node ids exist in two forms ('node/domain/hex' and the database key
        // form 'node//domain/hex'), compare on the trailing identifier.
        return a.split('/').pop() == b.split('/').pop();
    }

    // Validate a task before it is stored. Returns an error string or null.
    // On success the task object is normalized in place.
    obj.validateTask = function (task) {
        if ((task == null) || (typeof task != 'object')) return 'Invalid task';
        if (obj.supportedTaskTypes.indexOf(task.tasktype) == -1) return 'Unsupported task type';
        if (typeof task.nodeid != 'string') return 'Invalid nodeid';
        if (task.tasktype == 'runcommands') {
            if ((typeof task.cmds != 'string') || (task.cmds.length == 0)) return 'Missing commands';
            if ([1, 2, 3].indexOf(task.type) == -1) return 'Invalid command type';
            if (typeof task.runAsUser != 'number') task.runAsUser = 0;
        }
        if ((task.expire != null) && (typeof task.expire != 'number')) return 'Invalid expiration';
        return null;
    };

    // Build the agent message for a stored task. Queued commands run
    // fire-and-forget: there is no live session to stream output back to, so
    // reply and response routing are disabled.
    obj.buildAgentMessage = function (task) {
        if (task.tasktype == 'uninstallagent') return { action: 'uninstallagent' };
        if (task.tasktype == 'runcommands') return { action: 'runcommands', type: task.type, cmds: task.cmds, runAsUser: task.runAsUser, reply: false, responseid: null, sessionid: null };
        return null;
    };

    // Record a task lifecycle event on the node, its device group and the
    // user that queued the task, so it appears in the events log.
    obj.logEvent = function (task, action, msg) {
        if (obj.parent.DispatchEvent == null) return;
        var event = { etype: 'node', userid: task.userid, username: task.username, nodeid: task.nodeid, meshid: task.meshid, action: action, msg: msg, taskid: task._id, tasktype: task.tasktype, domain: task.domain };
        try { obj.parent.DispatchEvent([task.nodeid, task.meshid, task.userid], obj, event); } catch (ex) { }
    };

    // Queue a new task for a device. func(err, task)
    obj.addTask = function (task, func) {
        var err = obj.validateTask(task);
        if (err != null) { if (func != null) func(err); return; }
        task._id = 'ptask//' + crypto.randomBytes(12).toString('hex');
        task.type = 'ptask';
        task.state = 'pending';
        task.created = Date.now();
        task.completed = null;
        obj.parent.db.Set(task, function () {
            obj.logEvent(task, 'pendingtaskqueued', 'Queued a task to run when this device is next online: ' + task.tasktype);
            if (func != null) func(null, task);
        });
    };

    // All stored tasks for one node, newest first. func(tasks)
    obj.listTasksForNode = function (nodeid, func) {
        obj.parent.db.GetAllType('ptask', function (err, docs) {
            var out = [];
            if (docs != null) { for (var i in docs) { if (sameNode(docs[i].nodeid, nodeid)) out.push(docs[i]); } }
            out.sort(function (a, b) { return b.created - a.created; });
            func(out);
        });
    };

    // Pending tasks for one node, in the order they were queued. func(tasks)
    obj.getPendingTasksForNode = function (nodeid, func) {
        obj.listTasksForNode(nodeid, function (tasks) {
            var out = [];
            for (var i in tasks) { if (tasks[i].state == 'pending') out.push(tasks[i]); }
            out.sort(function (a, b) { return a.created - b.created; });
            func(out);
        });
    };

    // Fetch one task by id. func(err, task)
    obj.getTask = function (taskid, func) {
        obj.parent.db.Get(taskid, function (err, docs) {
            if ((docs == null) || (docs.length == 0)) { func('Task not found'); return; }
            func(null, docs[0]);
        });
    };

    // Cancel a pending task. func(err, task)
    obj.cancelTask = function (taskid, func) {
        obj.getTask(taskid, function (err, task) {
            if (err != null) { func(err); return; }
            if (task.state != 'pending') { func('Task is not pending'); return; }
            task.state = 'cancelled';
            task.completed = Date.now();
            obj.parent.db.Set(task, function () {
                obj.logEvent(task, 'pendingtaskcancelled', 'Cancelled a queued task: ' + task.tasktype);
                func(null, task);
            });
        });
    };

    // Deliver one task to a connected agent. Returns true when sent.
    obj.deliverTask = function (agent, task) {
        if ((task.expire != null) && (task.expire < Date.now())) {
            task.state = 'expired';
            task.completed = Date.now();
            obj.parent.db.Set(task, function () { });
            obj.logEvent(task, 'pendingtaskexpired', 'A queued task expired before this device was seen online: ' + task.tasktype);
            return false;
        }
        var msg = obj.buildAgentMessage(task);
        if (msg == null) return false;
        try { agent.send(JSON.stringify(msg)); } catch (ex) { return false; }
        task.state = 'sent';
        task.completed = Date.now();
        obj.parent.db.Set(task, function () { });
        obj.logEvent(task, 'pendingtasksent', 'Delivered a queued task to this device: ' + task.tasktype);
        return true;
    };

    // Called when an agent connection for a device completes authentication.
    // Delivers every pending task for the device, oldest first.
    obj.onAgentConnected = function (agent, nodeid) {
        if ((agent == null) || (agent.authenticated != 2)) return;
        obj.getPendingTasksForNode(nodeid, function (tasks) {
            for (var i in tasks) { obj.deliverTask(agent, tasks[i]); }
        });
    };

    return obj;
};
