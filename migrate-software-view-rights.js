/**
 * @description One-shot migration: grant Software View Only to existing user and user-group
 *              rights that include Remote Control, except where No Software is set.
 *
 * Run with all server instances stopped: node meshcentral --migrateSoftwareViewRights
 *
 * Idempotent: records already carrying Software View Only, and records with No Software, are
 * left unchanged. Link keys are normalized against stored record IDs before records are written,
 * and both resource links and their mirrored user/user-group links are updated.
 *
 * @license Apache-2.0
 */
'use strict';

const common = require('./common');

module.exports.migrateSoftwareViewRights = function (db, callback) {
    const recordTypes = ['mesh', 'node', 'user', 'ugrp'];
    const remoteControl = 8;
    const noSoftware = 8388608;
    const softwareViewOnly = 16777216;
    const result = { scanned: 0, updatedRecords: 0, updatedLinks: 0 };
    const recordsByType = {};
    var pendingReads = recordTypes.length, pendingWrites = 0, firstError = null, callbackCalled = false;

    function done() {
        if ((pendingReads == 0) && (pendingWrites == 0) && (callback != null) && (callbackCalled == false)) {
            callbackCalled = true;
            callback(firstError, result);
        }
    }

    function processRecords() {
        const idsByType = {};
        for (var t in recordTypes) {
            const recordType = recordTypes[t];
            idsByType[recordType] = new Set();
            for (var d in recordsByType[recordType]) {
                if (recordsByType[recordType][d]._id != null) { idsByType[recordType].add(recordsByType[recordType][d]._id); }
            }
        }

        function normalizeLinkId(recordType, id) {
            var targetTypes;
            if ((recordType == 'mesh') || (recordType == 'node')) {
                targetTypes = ['user', 'ugrp'];
            } else if (recordType == 'user') {
                targetTypes = ['mesh', 'node', 'ugrp'];
            } else {
                targetTypes = ['user', 'mesh', 'node'];
            }

            function isKnownId(candidate) {
                for (var i in targetTypes) { if (idsByType[targetTypes[i]].has(candidate)) return true; }
                return false;
            }

            if (isKnownId(id)) return { id: id, repair: false };
            var candidate = id, unescapeCount = 0;
            while (true) {
                var next = common.unEscapeFieldName(candidate);
                if (next == candidate) break;
                candidate = next;
                unescapeCount++;
                if (isKnownId(candidate)) return { id: candidate, repair: (unescapeCount > 1) };
            }
            return { id: common.unEscapeFieldName(id), repair: false };
        }

        function mergeDuplicateLink(target, source) {
            if (Number.isInteger(target.rights) && Number.isInteger(source.rights)) {
                target.rights |= source.rights;
            } else if ((target.rights == null) && (source.rights != null)) {
                target.rights = source.rights;
            }
            for (var key in source) {
                if ((key != 'rights') && (target[key] == null)) { target[key] = source[key]; }
            }
        }

        for (var t in recordTypes) {
            const recordType = recordTypes[t];
            const docs = recordsByType[recordType];
            for (var i in docs) {
                var doc = docs[i];
                result.scanned++;
                if (doc.links == null) continue;

                const linkIdChanges = [];
                const normalizedLinks = {};
                var hasNormalizedIds = false, hasDuplicateIds = false;
                for (var id in doc.links) {
                    const normalized = normalizeLinkId(recordType, id);
                    const normalizedId = normalized.id;
                    const link = doc.links[id];
                    if (normalizedId != id) { hasNormalizedIds = true; }
                    const isDuplicate = Object.prototype.hasOwnProperty.call(normalizedLinks, normalizedId);
                    if (isDuplicate) {
                        hasDuplicateIds = true;
                        if (normalizedLinks[normalizedId] == null) {
                            normalizedLinks[normalizedId] = link;
                        } else if (link != null) {
                            mergeDuplicateLink(normalizedLinks[normalizedId], link);
                        }
                        linkIdChanges.push({ from: id, to: normalizedId });
                    } else {
                        normalizedLinks[normalizedId] = link;
                    }
                    if (normalized.repair || isDuplicate) { linkIdChanges.push({ from: id, to: normalizedId }); }
                }

                if (hasNormalizedIds) { doc.links = normalizedLinks; }

                const permissionChanges = [];
                for (var id in doc.links) {
                    if ((recordType == 'mesh' || recordType == 'node') ? (!id.startsWith('user/') && !id.startsWith('ugrp/')) : (!id.startsWith('mesh/') && !id.startsWith('node/'))) continue;
                    var link = doc.links[id];
                    if ((link == null) || (Number.isInteger(link.rights) == false)) continue;
                    if ((link.rights & remoteControl) == 0) continue;
                    if ((link.rights & noSoftware) != 0) continue;
                    if ((link.rights & softwareViewOnly) != 0) continue;

                    var previousRights = link.rights;
                    link.rights |= softwareViewOnly;
                    permissionChanges.push({
                        principalId: (recordType == 'mesh' || recordType == 'node') ? id : doc._id,
                        resourceId: (recordType == 'mesh' || recordType == 'node') ? doc._id : id,
                        previousRights: previousRights,
                        updatedRights: link.rights
                    });
                }

                if ((linkIdChanges.length > 0) || hasDuplicateIds || (permissionChanges.length > 0)) {
                    const recordId = doc._id;
                    pendingWrites++;
                    db.Set(doc, function (writeErr) {
                        if (writeErr != null) {
                            console.error('Software View Only migration could not write ' + recordType + ' record ' + recordId + ': ' + writeErr);
                            if (firstError == null) { firstError = writeErr; }
                        } else {
                            result.updatedRecords++;
                            result.updatedLinks += permissionChanges.length;
                            for (var c in linkIdChanges) {
                                console.log('Software View Only migration normalized link ' + linkIdChanges[c].from + ' -> ' + linkIdChanges[c].to + ' in ' + recordType + ' record ' + recordId + '.');
                            }
                            for (var c in permissionChanges) {
                                console.log('Software View Only migration updated ' + permissionChanges[c].principalId + ' on ' + permissionChanges[c].resourceId + ' (rights ' + permissionChanges[c].previousRights + ' -> ' + permissionChanges[c].updatedRights + ', ' + recordType + ' record).');
                            }
                        }
                        pendingWrites--;
                        done();
                    });
                }
            }

        }
    }

    function readRecordType(recordType) {
        db.GetAllType(recordType, function (err, docs) {
            if (err != null) {
                if (firstError == null) { firstError = err; }
            } else {
                recordsByType[recordType] = docs || [];
            }
            pendingReads--;
            if (pendingReads == 0) {
                if (firstError == null) { processRecords(); }
                done();
            }
        });
    }

    for (var i in recordTypes) { readRecordType(recordTypes[i]); }
};
