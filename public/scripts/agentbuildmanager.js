'use strict';

// The Agents tab under My Server: the catalog list and its dialogs. Shared by the three main pages, which
// supply showAgentManagerDialog and closeAgentManagerDialog for their own dialog host, and agentManagerLang.
var agentManager = null, agentManagerSequence = 0, agentManagerRequests = {};
function agentManagerRequest(area, command) {
    return new Promise(function (resolve, reject) {
        var id = ++agentManagerSequence;
        var timer = setTimeout(function () { delete agentManagerRequests[id]; var error = new Error("The server did not respond. Refresh to check the result."); error.code = 'timeout'; reject(error); }, 30000);
        agentManagerRequests[id] = { resolve: resolve, reject: reject, timer: timer };
        meshserver.send(Object.assign({}, command, { action: 'agentbuildadmin', area: area, requestid: id }));
    });
}
function onAgentBuildAdmin(message) {
    var pending = agentManagerRequests[message.requestid];
    if (!pending) return;
    delete agentManagerRequests[message.requestid]; clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error)); else pending.resolve(message.result);
}
// userinfo carries no domain, but its id does: user//name is the default domain.
function canManageAgentBuilds() { return (userinfo != null) && (userinfo.siteadmin == 0xFFFFFFFF) && (userinfo._id.split('/')[1] === '') && ((features2 & 0x100) == 0); }

// Open state is keyed on a fixed attribute rather than the summary text, so a translated or reworded summary
// keeps it. The guard compares what was last written rather than innerHTML, because an open details reflects
// an open attribute back into innerHTML and every poll would then rebuild the block and drop the focus in it.
function agentBuildHtml(id, html) {
    var element = Q(id), states = {}, items, key, i;
    if (!element || (element.agentBuildLast === html)) return;
    items = element.querySelectorAll('details[data-agent-detail]');
    for (i = 0; i < items.length; i++) states[items[i].getAttribute('data-agent-detail')] = items[i].open;
    QH(id, html);
    element.agentBuildLast = html;
    items = element.querySelectorAll('details[data-agent-detail]');
    for (i = 0; i < items.length; i++) { key = items[i].getAttribute('data-agent-detail'); if (states[key] != null) items[i].open = states[key]; }
}
function agentBuildButton(text) {
    var button = Q('idx_dlgOkButton');
    if (button.tagName == 'INPUT') { button.value = text; } else { button.textContent = text; }
}
function agentBuildCancelButton(text) {
    var button = Q('idx_dlgCancelButton');
    if (button) { if (button.tagName == 'INPUT') { button.value = text; } else { button.textContent = text; } }
}

// A head that names the subject, one scroller, then the blocked reason and the error pinned beside the footer
// so neither can appear off screen. Everything is rewritten through agentBuildHtml, so a 1s poll leaves focus,
// text selection and open details alone.
function agentManagerFrame() {
    if (!Q('agentManagerBody') || Q('agentManagerHead')) return;
    QH('agentManagerBody', '<div id="agentManagerHead"><div id="agentManagerSubject"></div><div id="agentManagerState" role="status" aria-live="polite"></div><div id="agentManagerNotice"></div></div><div id="agentManagerContent"></div><p id="agentManagerReason" role="status" aria-live="polite"></p><p id="agentManagerError" role="alert" class="agent-error"></p>');
    var button = Q('idx_dlgOkButton');
    if (button) button.setAttribute('aria-describedby', 'agentManagerReason');
}
function agentManagerHtml(html) { agentManagerFrame(); agentBuildHtml('agentManagerContent', html); }
function agentManagerClearError() { agentBuildHtml('agentManagerError', ''); }
function agentManagerError(error) {
    if (!agentManager) return;
    agentManager.busy = false;
    agentManagerFrame();
    var element = Q('agentManagerError');
    if (!element) return;
    var text = EscapeHtml((error && error.message) || error || "The operation failed.");
    // A failing poll reports the same error every few seconds, and scrolling on each one would fight
    // whoever is reading it.
    if (element.innerHTML === text) return;
    agentBuildHtml('agentManagerError', text);
    element.scrollIntoView({ block: 'nearest' });
}
function agentManagerSubject(title, detail, tools) {
    agentBuildHtml('agentManagerSubject', '<div class="agent-build-headline"><b>' + EscapeHtml(title) + '</b>' + (tools ? ('<span class="agent-build-headtools">' + tools + '</span>') : '') + '</div>' + (detail ? ('<div class="agent-muted">' + EscapeHtml(detail) + '</div>') : ''));
}
function agentManagerStateLine(level, text) { agentBuildHtml('agentManagerState', text ? ('<span class="' + level + '">' + EscapeHtml(text) + '</span>') : ''); }
function agentManagerNotice(html) { agentBuildHtml('agentManagerNotice', html); }
// Reasons are plain text and are escaped once here, so nothing that reaches this may come from format().
function agentManagerReason(text) { agentBuildHtml('agentManagerReason', text ? EscapeHtml(text) : ''); }
// The primary keeps taking focus while blocked, otherwise the reason it points at is unreachable.
function agentManagerOk(enabled) {
    if (agentManager) agentManager.blocked = !enabled;
    var button = Q('idx_dlgOkButton');
    if (!button) return;
    button.disabled = false;
    button.setAttribute('aria-disabled', enabled ? 'false' : 'true');
    if (enabled) { button.classList.remove('agent-build-off'); } else { button.classList.add('agent-build-off'); }
}
// Cancel is hidden when there is nothing to cancel, read from the submit handler rather than from the
// primary's label: comparing against the literal "Close" is what collapsed the footer to one dead button.
function agentManagerButton(label, enabled, reason) {
    agentBuildButton(label);
    agentManagerOk(enabled);
    agentManagerReason(enabled ? '' : reason);
    QV('idx_dlgCancelButton', !!(agentManager && agentManager.submit));
}
function agentManagerShowReason() {
    if (Q('agentManagerReason')) Q('agentManagerReason').scrollIntoView({ block: 'nearest' });
    var focus = agentManager && agentManager.focus && Q(agentManager.focus);
    if (focus) { focus.scrollIntoView({ block: 'nearest' }); focus.focus(); }
}
function agentManagerKey(event, action) { if (event.key !== 'Enter') return true; action(); return false; }
function agentManagerControl(id, label, control, note) {
    return '<div class="agent-build-field"><label for="' + id + '">' + label + '</label><div>' + control + (note ? ('<div class="agent-build-note">' + note + '</div>') : '') + '</div></div>';
}
function agentManagerDownloadUrl(build, file) {
    return 'meshagents?catalog=1&build=' + encodeURIComponent(build) + '&file=' + encodeURIComponent(file.filename) + (urlargs.key ? ('&key=' + encodeURIComponent(urlargs.key)) : '');
}
function agentManagerCopyBuildId(button) {
    var code = button.previousElementSibling;
    function copy() {
        var range = document.createRange(), selection = window.getSelection();
        range.selectNodeContents(code);
        selection.removeAllRanges();
        selection.addRange(range);
        try { document.execCommand('copy'); } catch (ex) { }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(code.textContent).catch(copy); } else { copy(); }
}
function agentManagerChannel(channel) { return ({ stable: "Stable", testing: "Testing", nightly: "Nightly", 'pull-request': "Pull request", custom: "Custom" })[channel] || channel; }
function agentManagerFileState(status) {
    var text = ({ Ready: "Ready", Downloading: "Downloading", Unavailable: "Unavailable", 'Not checked': "Not checked" })[status];
    return { level: (status === 'Ready') ? 'agent-match' : ((status === 'Unavailable') ? 'agent-error' : ''), text: text || status };
}

function agentManagerClosed() {
    var current = agentManager;
    if (!current) return;
    agentManager = null;
    if (Q('dialog')) Q('dialog').classList.remove('agent-manager-dialog');
    if (current.timer) clearTimeout(current.timer);
    if (current.upload) current.upload.abort();
    if (current.importId) agentManagerRequest('import', { op: 'cancel', id: current.importId }).catch(function () {});
    if (current.draft && !current.committing) agentManagerRequest('upload', { op: 'discard', token: current.draft.token }).catch(function () {});
    agentBuildButton(current.buttonText); agentBuildCancelButton(current.cancelText); QV('idx_dlgCancelButton', true);
    var button = Q('idx_dlgOkButton');
    // setDialogMode re-enables this button on the next dialog without clearing the focusable-disabled
    // state, so a manager dialog that left it set would grey out an unrelated primary.
    if (button) { button.disabled = false; button.classList.remove('agent-build-off'); button.removeAttribute('aria-disabled'); button.removeAttribute('aria-describedby'); }
    if (Q('agentManagerBody')) Q('agentManagerBody').remove();
}
function agentManagerClose(after) { agentManagerClosed(); closeAgentManagerDialog(after); return false; }
function agentManagerSubmit() {
    if (!agentManager || agentManager.busy) return false;
    if (agentManager.blocked) { agentManagerShowReason(); return false; }
    if (agentManager.submit) agentManager.submit(); else agentManagerClose();
    return false;
}
function agentManagerOpen(mode, options) {
    if (xxdialogMode || !canManageAgentBuilds()) return false;
    var button = Q('idx_dlgOkButton'), cancel = Q('idx_dlgCancelButton');
    var titles = { defaults: "Default agent downloads", 'import': "Import agent build", upload: "Upload agent build", manage: "Manage agent build", cleardefault: "Clear server default", disableoverride: "Stop using the agents folder file" };
    var title = titles[mode];
    if (!title) return false;
    agentManager = Object.assign({ mode: mode, focus: '', buttonText: button.tagName === 'INPUT' ? button.value : button.textContent, cancelText: cancel ? (cancel.tagName === 'INPUT' ? cancel.value : cancel.textContent) : '' }, options || {});
    // Clearing a default is one paragraph; everything else carries file rows or 96 character hashes and needs the width.
    showAgentManagerDialog(title, (mode === 'cleardefault' || mode === 'disableoverride') ? null : 'large');
    if (Q('dialog')) Q('dialog').classList.add('agent-manager-dialog');
    agentBuildCancelButton("Close");
    agentManagerHtml('<p role="status">' + "Loading..." + '</p>');
    agentManagerSubject(title); agentManagerButton("Close", true);
    if (mode === 'upload') agentManagerUploadForm();
    if (mode === 'import') agentManagerImportForm();
    if (mode === 'manage') agentManagerManageForm();
    if (mode === 'defaults') agentManagerDefaults(false);
    if (mode === 'cleardefault') agentManagerClearDefaultForm();
    if (mode === 'disableoverride') agentManagerDisableOverrideForm();
    return false;
}
function agentManagerRun(area, command, callback) {
    var current = agentManager;
    if (!current || current.busy) return;
    current.busy = true; agentManagerOk(false); agentManagerClearError();
    agentManagerRequest(area, command).then(function (result) {
        if (agentManager !== current) return;
        current.busy = false; callback(result);
    }).catch(function (error) {
        if (agentManager !== current) return;
        agentManagerError(error);
        // A refused request leaves the form it came from usable, so the server's reason can be acted on.
        if (current.draft) { current.committing = false; agentManagerReviewChanged(); }
        else if (current.mode === 'manage' && Q('agentManageAction')) agentManagerManageChanged();
        else { current.submit = null; agentManagerButton("Close", true); }
    });
}
// A change to the defaults reloads the agent table and signs again, so the list is read once that is done.
function agentManagerChanged() { agentManagerClose(); refreshAgentCatalog(); }

function agentManagerDefaultsState(result) {
    if (result.busy) return { level: '', text: "Restoring files. You can close this dialog while downloads continue." };
    if (result.activating) return { level: '', text: "Loading the new files. Agent downloads switch over when this finishes." };
    if (result.error) return { level: 'agent-error', text: result.error };
    if (!result.files.length) return { level: 'agent-warn', text: "No default release versions are configured. Configure a release manifest or supply local files." };
    var missing = 0, i;
    for (i = 0; i < result.files.length; i++) if (result.files[i].status !== 'Ready') missing++;
    // Concatenated rather than format()ed, because the state line escapes what it is given.
    if (missing) return { level: 'agent-error', text: missing + ' ' + "of" + ' ' + result.files.length + ' ' + "release files are missing." };
    return { level: 'agent-match', text: "All release files are present." };
}
function agentManagerDefaultsReleases(result) {
    var updates = result.updates, html, i;
    if (!updates) return '';
    html = '<details data-agent-detail="releases"><summary>' + "Release updates" + '</summary>';
    if (updates.enabled) html += '<div class="agent-manager-toolbar"><button type="button" onclick="agentManagerDefaults(\'updates\')"' + (updates.checking ? ' disabled' : '') + '>' + (updates.checking ? "Checking for releases..." : "Check for releases") + '</button></div>';
    html += '<p class="agent-muted">' + (updates.fetching ? "New releases are copied into the catalog, where they can be tried before one becomes the server default. Checking does not change the server defaults." : "Checking for releases does not change the server defaults or install agents.") + '</p>';
    if (!updates.intervalHours) html += '<p class="agent-warn">' + "Scheduled release checks are disabled." + '</p>';
    for (i = 0; i < updates.repositories.length; i++) {
        var repository = updates.repositories[i], state = '', detail = '<div class="agent-muted">' + EscapeHtml(repository.tags.join(', ')) + '</div>';
        if (repository.latest) {
            state = '<span class="' + (repository.latest.updateAvailable ? 'agent-warn' : 'agent-match') + '">' + (repository.latest.updateAvailable ? "Release available" : "Latest stable release") + '</span>';
            detail += '<div><a href="' + EscapeHtml(repository.latest.sourceUrl) + '" target="_blank" rel="noopener noreferrer">' + EscapeHtml(repository.latest.tag) + '</a></div>';
            if (repository.latest.updateAvailable && !updates.fetching) detail += '<div>' + "Import this release to review its files." + '</div>';
        } else detail += '<div>' + (repository.lastSuccess ? "No stable release containing the default agent files was found." : "Not checked") + '</div>';
        if (repository.lastSuccess) detail += '<div class="agent-muted">' + "Last successful check" + ': ' + printDateTime(new Date(repository.lastSuccess)) + '</div>';
        if (repository.error) detail += '<div class="agent-error">' + EscapeHtml(repository.error) + '</div>';
        html += '<div class="agent-manager-row"><div><b>' + EscapeHtml(repository.repository) + '</b></div><div>' + state + '</div><div class="agent-manager-detail">' + detail + '</div></div>';
    }
    return html + '</details>';
}
function agentManagerDefaults(retry) {
    var current = agentManager;
    if (retry) current.refreshCatalog = true;
    if (current.timer) clearTimeout(current.timer);
    // The server sets its own checking flag before it answers, so a release check needs no optimistic
    // relabel of the primary.
    if (retry !== 'updates') agentManagerButton(retry ? "Restoring files..." : "Loading...", false, '');
    agentManagerRequest('defaults', { op: retry === 'updates' ? 'updates' : retry ? 'retry' : 'status' }).then(function (result) {
        if (agentManager !== current) return;
        agentManagerClearError();
        var html = '', notice = '', state = agentManagerDefaultsState(result), file, detail, i;
        agentManagerSubject("Default agent downloads", "These release files are served when no other build is chosen as the server default.");
        agentManagerStateLine(state.level, state.text);
        if (!result.enabled) notice += '<div class="agent-warn">' + "Automatic downloads are disabled. Local files and matching uploaded builds can still be used." + '</div>';
        // Every per-file failure has its own row, so the aggregate list only matters when there are no
        // rows at all, which is the manifest read failure.
        if (!result.files.length) for (i = 0; i < result.errors.length; i++) notice += '<div class="agent-error">' + EscapeHtml(result.errors[i]) + '</div>';
        agentManagerNotice(notice);
        for (i = 0; i < result.files.length; i++) {
            file = result.files[i];
            detail = '<div class="agent-muted"><a href="' + EscapeHtml(file.sourceUrl) + '" target="_blank" rel="noopener noreferrer">' + EscapeHtml(file.repository + ' / ' + file.tag) + '</a></div>';
            if (file.error) detail += '<div class="agent-error">' + EscapeHtml(file.error) + '</div>';
            if (file.status === 'Downloading') detail += '<label class="agent-manager-progress">' + format("Received {0} MiB of {1} MiB", ((file.received || 0) / 1048576).toFixed(1), (file.size / 1048576).toFixed(1)) + '<progress max="' + file.size + '" value="' + (file.received || 0) + '"></progress></label>';
            var fileState = agentManagerFileState(file.status);
            html += '<div class="agent-manager-row"><div><b>' + EscapeHtml(file.filename) + '</b></div><div class="' + fileState.level + '">' + EscapeHtml(fileState.text) + '</div><div class="agent-manager-detail">' + detail + '</div></div>';
        }
        html += agentManagerDefaultsReleases(result);
        html += '<details data-agent-detail="offline"><summary>' + "About default downloads" + '</summary><p>' + "Restoring files only fetches the release files this server is configured to serve. It does not change the server defaults." + '</p><p>' + "Without internet access, upload the required release files with Upload build, then restore missing files here. The files must match the hashes in the release manifest." + '</p></details>';
        agentManagerHtml(html);
        current.submit = result.files.length ? function () { agentManagerDefaults(true); } : null;
        if (result.busy) agentManagerButton("Restoring files...", false, '');
        else if (result.activating) agentManagerButton("Loading files...", false, '');
        else if (current.submit) agentManagerButton("Restore missing files", true);
        else agentManagerButton("Close", true);
        // The catalog is refreshed once the server has switched the new files in, not while it is still signing them.
        if (result.activating) current.refreshCatalog = true;
        if (result.busy || result.activating || (result.updates && result.updates.checking)) current.timer = setTimeout(function () { if (agentManager === current) agentManagerDefaults(false); }, 1000);
        else if (current.refreshCatalog) { current.refreshCatalog = false; refreshAgentCatalog(); }
    }).catch(function (error) {
        if (agentManager !== current) return;
        agentManagerError(error); current.submit = function () { agentManagerDefaults(false); }; agentManagerButton("Retry", true);
    });
}

function agentManagerUploadForm() {
    agentManagerSubject("Upload agent files", "Review the detected platform, requirements and hashes before the files become a build.");
    agentManagerStateLine('', '');
    agentManagerNotice('');
    agentManagerHtml(agentManagerControl('agentUploadFiles', "Agent files", '<input id="agentUploadFiles" type="file" multiple onchange="agentManagerUploadSelected()" />', "Up to 16 files, 64 MiB each and 128 MiB in total.") + '<p class="agent-muted">' + "Each upload adds a separate build and keeps earlier versions of the same files. It does not change the server default." + '</p><p id="agentUploadState" role="status" aria-live="polite"></p><progress id="agentUploadProgress" max="100" value="0" style="display:none"></progress>');
    agentManager.submit = agentManagerUpload; agentManager.focus = 'agentUploadFiles';
    agentManagerButton("Review files", false, "Select the agent files to upload.");
}
function agentManagerUploadSelected() {
    var files = Q('agentUploadFiles').files, total = 0, reason = '', i;
    for (i = 0; i < files.length; i++) {
        total += files[i].size;
        // Concatenated, not format()ed: the reason is escaped once at the sink.
        if (!reason && (files[i].size > 67108864)) reason = files[i].name + ': ' + "this file is larger than 64 MiB.";
    }
    if (!files.length) reason = "Select the agent files to upload.";
    else if (files.length > 16) reason = "Select at most 16 agent files.";
    else if (!reason && (total > 134217728)) reason = "The selected files are larger than 128 MiB in total.";
    agentBuildHtml('agentUploadState', reason ? '' : format("Files selected: {0}", files.length));
    agentManager.focus = 'agentUploadFiles';
    agentManagerButton("Review files", reason === '', reason);
}
function agentManagerUpload() {
    var current = agentManager, body = new FormData(), files = Q('agentUploadFiles').files, i;
    if (!files.length) return;
    for (i = 0; i < files.length; i++) body.append('files', files[i]);
    var request = new XMLHttpRequest(); current.upload = request; current.busy = true;
    agentManagerOk(false); QE('agentUploadFiles', false); QV('agentUploadProgress', true);
    agentManagerButton("Uploading...", false, '');
    agentBuildHtml('agentUploadState', "Uploading files...");
    // The server inspects after the last byte lands, so the bar goes indeterminate under its own label
    // rather than sitting at 100 per cent while the upload label still shows.
    request.upload.onprogress = function (event) {
        if ((agentManager !== current) || !event.lengthComputable) return;
        var percent = Math.floor(event.loaded * 100 / event.total);
        if (percent < 100) { Q('agentUploadProgress').value = percent; }
        else { Q('agentUploadProgress').removeAttribute('value'); agentBuildHtml('agentUploadState', "Inspecting files..."); }
    };
    function fail(message) {
        if (agentManager !== current) return;
        current.upload = null; current.busy = false;
        agentBuildHtml('agentUploadState', ''); QV('agentUploadProgress', false); Q('agentUploadProgress').value = 0;
        QE('agentUploadFiles', true); agentManagerError(message); agentManagerUploadSelected();
    }
    request.onload = function () {
        if (agentManager !== current) return;
        current.upload = null; current.busy = false;
        var result;
        try { result = JSON.parse(request.responseText); } catch (ex) { fail("Unable to read the upload result."); return; }
        if ((request.status !== 200) || result.error) { fail(result.error || "Upload failed."); return; }
        current.draft = result; agentManagerUploadReview();
    };
    request.onerror = request.ontimeout = function () { fail("Upload interrupted. Try again."); };
    request.open('POST', 'agentbuildupload.ashx' + (urlargs.key ? '?key=' + encodeURIComponent(urlargs.key) : ''));
    request.setRequestHeader('X-MeshCentral-AgentBuild', '1'); request.timeout = 120000; request.send(body);
}
function agentManagerUploadReview() {
    var draft = agentManager.draft, files = draft.artifacts, html = '', file, types, i, j;
    agentManagerSubject("Review agent files", files.length + ' ' + ((files.length === 1) ? "agent file" : "agent files") + (draft.channel ? (' / ' + agentManagerChannel(draft.channel)) : ''));
    agentManagerStateLine('', '');
    agentManagerNotice('');
    html += agentManagerControl('agentUploadName', "Build name", '<input id="agentUploadName" type="text" maxlength="128" oninput="agentManagerReviewChanged()" value="' + EscapeHtml(draft.name || files[0].filename) + '" />');
    if (draft.source) html += '<details data-agent-detail="source"><summary>' + "Source and verification" + '</summary>' + agentManagerImportProvenance(draft.source) + '</details>';
    if (draft.rejected && draft.rejected.length) {
        html += '<details data-agent-detail="rejected" open><summary class="agent-warn">' + format("Files that cannot be added: {0}", draft.rejected.length) + '</summary>';
        for (i = 0; i < draft.rejected.length; i++) html += '<div class="agent-manager-row"><div>' + EscapeHtml(draft.rejected[i].filename) + '</div><div class="agent-warn">' + "Not added" + '</div><div class="agent-manager-detail">' + EscapeHtml(draft.rejected[i].error) + '</div></div>';
        html += '</details>';
    }
    if (draft.skipped && draft.skipped.length) html += '<details data-agent-detail="skipped"><summary>' + format("Files skipped in the archive: {0}", draft.skipped.length) + '</summary><div class="agent-hash">' + draft.skipped.map(EscapeHtml).join('<br>') + '</div></details>';
    for (i = 0; i < files.length; i++) {
        file = files[i];
        html += '<fieldset class="agent-review-file" id="agentUploadFile' + i + '"><legend><label><input id="agentUploadInclude' + i + '" type="checkbox" checked onchange="agentManagerReviewChanged()" /> ' + EscapeHtml(file.filename) + '</label></legend>';
        html += '<div>' + EscapeHtml(file.platform + ' / ' + file.cpu) + ' / ' + (file.size / 1048576).toFixed(1) + ' MiB' + (file.signed ? (' / ' + "Signed, signature not verified") : '') + '</div><div class="agent-muted">' + EscapeHtml(file.requirements || "No minimum system version recorded.") + '</div>';
        types = '<select id="agentUploadType' + i + '" onchange="agentManagerReviewChanged()">';
        if (file.candidates.length > 1) types += '<option value="">' + "Select the compiled agent type" + '</option>';
        for (j = 0; j < file.candidates.length; j++) types += '<option value="' + file.candidates[j].id + '">' + EscapeHtml(file.candidates[j].name) + ' (' + file.candidates[j].id + ')</option>';
        html += agentManagerControl('agentUploadType' + i, "Agent type", types + '</select>');
        html += '<p class="agent-warn" id="agentUploadTodo' + i + '"></p>';
        html += '<details data-agent-detail="hashes' + i + '"><summary>' + "Hashes" + '</summary><div class="agent-hash">SHA256 <code>' + EscapeHtml(file.hashes.sha256) + '</code></div><div class="agent-hash">SHA384 <code>' + EscapeHtml(file.hashes.sha384) + '</code></div></details></fieldset>';
    }
    html += '<p>' + "Headers identify the platform. The agent type must match how each file was built. Publisher trust and runtime behavior have not been verified." + '</p><label class="agent-manager-confirm"><input id="agentUploadTrust" type="checkbox" onchange="agentManagerReviewChanged()" /> ' + "I trust these MeshAgent files and have checked the selected agent types." + '</label>';
    agentManagerHtml(html); agentManager.submit = agentManagerUploadCommit; agentManagerReviewChanged();
}
function agentManagerReviewChanged() {
    var files = agentManager.draft.artifacts, selected = 0, outstanding = 0, reason = '', focus = '', included, todo, i;
    for (i = 0; i < files.length; i++) {
        included = Q('agentUploadInclude' + i).checked; todo = '';
        QE('agentUploadType' + i, included);
        if (included) { selected++; if (!Q('agentUploadType' + i).value) todo = "Select the compiled agent type."; }
        agentBuildHtml('agentUploadTodo' + i, EscapeHtml(todo));
        if (todo) {
            outstanding++;
            QC('agentUploadFile' + i).add('agent-review-todo');
            if (!focus) { focus = 'agentUploadType' + i; reason = files[i].filename + ': ' + todo; }
        } else QC('agentUploadFile' + i).remove('agent-review-todo');
    }
    if (!selected) { reason = "Include at least one agent file."; focus = 'agentUploadInclude0'; }
    else if (!Q('agentUploadName').value.trim()) { reason = "Enter a build name."; focus = 'agentUploadName'; }
    else if (!outstanding && !Q('agentUploadTrust').checked) { reason = "Confirm that you trust these agent files."; focus = 'agentUploadTrust'; }
    agentManager.focus = reason ? focus : '';
    agentManagerButton("Add build", reason === '', reason);
}
function agentManagerUploadCommit() {
    var current = agentManager, files = [], i;
    for (i = 0; i < current.draft.artifacts.length; i++) files.push({ include: Q('agentUploadInclude' + i).checked, agentId: Number(Q('agentUploadType' + i).value) });
    current.committing = true; agentManagerButton("Adding build...", false, '');
    agentManagerRun('upload', { op: 'commit', token: current.draft.token, name: Q('agentUploadName').value, trusted: Q('agentUploadTrust').checked, files: files }, function () {
        current.draft = null; agentManagerClose(); Q('p44group').value = 'builds'; refreshAgentCatalog();
    });
}

function agentManagerClearDefaultForm() {
    var filename = agentManager.filename, label = agentManager.label || filename;
    agentManagerSubject("Clear server default", label);
    agentManagerHtml('<p>' + "The server goes back to the release file for this agent type, unless the agents folder holds one. Devices of this type update to it the next time they connect." + '</p>');
    agentManager.submit = function () { agentManagerRun('catalog', { op: 'cleardefault', filename: filename }, agentManagerChanged); };
    agentManagerButton("Clear default", true);
}
function agentManagerDisableOverrideForm() {
    var agentId = agentManager.agentId, label = agentManager.label || '';
    agentManagerSubject("Stop using the agents folder file", label);
    agentManagerHtml('<p>' + EscapeHtml(format("{0} in {1} is renamed to {2}. The server then serves the server default for this agent type, or its release file. Devices of this type update to it the next time they connect.", label, agentManager.folder || '', label + '.disabled')) + '</p>');
    agentManager.submit = function () { agentManagerRun('catalog', { op: 'disableoverride', agentId: agentId }, agentManagerChanged); };
    agentManagerButton("Stop using file", true);
}
function agentManagerManageForm() {
    agentManagerRun('catalog', { op: 'list' }, function (data) {
        var build = data.builds.filter(function (x) { return x.id === agentManager.build; })[0], options, html, rows = '', usable = 0, chosen = 0, i;
        if (!build) { agentManagerError("This build is no longer in the catalog."); agentManager.submit = null; agentManagerButton("Close", true); return; }
        agentManager.buildInfo = build;
        // What a change would replace: each served file this build would supply, and its current source.
        agentManager.replaces = []; agentManager.overridden = [];
        for (i = 0; i < build.files.length; i++) {
            var file = build.files[i], current = (data.defaults || []).filter(function (x) { return x.filename === file.served; })[0];
            if (file.usable) usable++;
            if (file.serverDefault) chosen++;
            if (file.usable && current && !file.serverDefault) {
                if (current.source === 'folder') agentManager.overridden.push(file.served);
                else agentManager.replaces.push(file.served + ' (' + (current.build ? current.build.name : (current.release ? current.release.tag : "Release")) + ')');
            }
            var meta = EscapeHtml(file.type || file.served || '') + (file.requirements ? ('<div class="agent-muted">' + EscapeHtml(file.requirements) + '</div>') : '');
            if (file.usable) meta += '<div><a download href="' + EscapeHtml(agentManagerDownloadUrl(build.id, file)) + '">' + "Download" + '</a></div>';
            rows += '<div class="agent-manager-row"><div><label><input type="checkbox" class="agent-manage-file" data-file="' + EscapeHtml(file.filename) + '" onchange="agentManagerManageValidate()"' + (file.usable && !file.serverDefault ? ' checked' : ' disabled') + ' /> <b>' + EscapeHtml(file.filename) + '</b></label></div><div>' + (file.serverDefault ? ('<span class="agent-default">' + "Server default" + '</span>') : (file.usable ? '' : ('<span class="agent-error">' + "Not usable" + '</span>'))) + '</div><div class="agent-manager-detail">' + meta + '</div></div>';
        }
        agentManagerSubject(build.name, ((build.kind === 'release') ? "Release folder" : agentManagerChannel(build.channel)) + ' / ' + build.files.length + ' ' + ((build.files.length === 1) ? "agent file" : "agent files"));
        agentManagerStateLine('', chosen ? "This build supplies a server default agent." : '');
        options = '<select id="agentManageAction" onchange="agentManagerManageChanged()">';
        if (usable > chosen) options += '<option value="setdefault">' + "Use the selected files as the server default" + '</option>';
        if (chosen) options += '<option value="cleardefault">' + "Clear the server defaults from this build" + '</option>';
        if (build.kind === 'custom') options += '<option value="remove">' + "Remove this build from the server" + '</option>';
        options += '</select>';
        html = '<div class="agent-hash">' + "Build ID" + ' <code class="agent-build-id">' + EscapeHtml(build.id) + '</code> <button type="button" class="agent-linkbutton" onclick="agentManagerCopyBuildId(this)">' + "Copy build ID" + '</button></div>';
        if (build.date && (build.kind === 'custom')) html += '<p class="agent-muted">' + "Added" + ' ' + EscapeHtml(printDateTime(new Date(build.date))) + '</p>';
        html += rows;
        if (options.indexOf('<option') >= 0) html += agentManagerControl('agentManageAction', "Action", options) + '<div id="agentManageNote"></div>';
        if (chosen && (build.kind === 'custom')) html += '<div id="agentManageDefaultWarning" style="display:none"><p class="agent-warn">' + "This build supplies a server default. Removing it clears those selections, and the release files are served again." + '</p><label class="agent-manager-confirm"><input id="agentManageConfirmDefault" type="checkbox" onchange="agentManagerManageValidate()" /> ' + "I understand that removing this build also clears its server defaults." + '</label></div>';
        if (build.kind === 'release') html += '<p class="agent-muted">' + "Release folders are kept by the server and cannot be removed here." + '</p>';
        agentManagerHtml(html);
        if (!Q('agentManageAction')) { agentManager.submit = null; agentManagerButton("Close", true); return; }
        agentManager.submit = function () {
            agentManagerManageValidate();
            if (agentManager.blocked) { agentManagerShowReason(); return; }
            var action = Q('agentManageAction').value, confirm = Q('agentManageConfirmDefault');
            if (action === 'setdefault') {
                agentManagerRun('catalog', { op: 'setdefault', build: build.id, filenames: agentManagerManageFiles() }, agentManagerChanged);
            } else agentManagerRun('catalog', { op: action, build: build.id, confirmDefault: !!(confirm && confirm.checked) }, agentManagerChanged);
        };
        agentManagerManageChanged();
    });
}
function agentManagerManageFiles() {
    var files = [];
    Q('agentManagerContent').querySelectorAll('.agent-manage-file:checked').forEach(function (input) { files.push(input.getAttribute('data-file')); });
    return files;
}
function agentManagerManageChanged() {
    var action = Q('agentManageAction').value;
    var notes = {
        remove: "Removing deletes the uploaded files from this server.",
        setdefault: "Agent downloads serve the selected files right away. Devices of these types update to them the next time they connect, unless agent updates are turned off.",
        cleardefault: "The server goes back to the release files for these agent types. Devices of these types update to them the next time they connect."
    };
    var html = '<p class="' + ((action === 'remove' || action === 'setdefault') ? 'agent-warn' : 'agent-muted') + '">' + notes[action] + '</p>';
    if ((action === 'setdefault') && agentManager.replaces.length) html += '<p class="agent-muted">' + EscapeHtml(format("This replaces the current server default for: {0}", agentManager.replaces.join(', '))) + '</p>';
    if ((action === 'setdefault') && agentManager.overridden.length) html += '<p class="agent-warn">' + EscapeHtml(format("Agent files in {0} take priority over this build for: {1}", 'meshcentral-data/agents', agentManager.overridden.join(', '))) + '</p>';
    agentBuildHtml('agentManageNote', html);
    var boxes = Q('agentManagerContent').querySelectorAll('.agent-manage-file');
    for (var i = 0; i < boxes.length; i++) boxes[i].style.visibility = (action === 'setdefault') ? '' : 'hidden';
    if (Q('agentManageConfirmDefault')) {
        Q('agentManageConfirmDefault').checked = false;
        QV('agentManageDefaultWarning', action === 'remove');
    }
    agentManagerManageValidate();
}
function agentManagerManageValidate() {
    var action = Q('agentManageAction').value, confirm = Q('agentManageConfirmDefault'), reason = '';
    if ((action === 'setdefault') && !agentManagerManageFiles().length) reason = "Select the files to serve as the server default.";
    else if ((action === 'remove') && confirm && !confirm.checked) reason = "Confirm that removing this build also clears its server defaults.";
    agentManager.focus = reason ? ((action === 'remove') ? 'agentManageConfirmDefault' : 'agentManageAction') : '';
    agentManagerButton((action === 'remove') ? "Remove build" : (action === 'setdefault') ? "Set as default" : "Clear default", !reason, reason);
}

function agentManagerImportForm() {
    var current = agentManager;
    current.submit = null; agentManagerButton("Loading...", false, '');
    agentManagerRequest('import', { op: 'settings' }).then(function (settings) {
        if (agentManager !== current) return;
        current.githubSettings = settings;
        agentManagerImportSources();
    }).catch(function (error) {
        if (agentManager !== current) return;
        agentManagerError(error); current.submit = agentManagerImportForm; agentManagerButton("Retry", true);
    });
}
function agentManagerImportSources() {
    agentManagerSubject("Import agent build", "Download agent files from GitHub or a public HTTPS address and review them before they enter the catalog.");
    agentManagerStateLine('', '');
    agentManagerNotice('');
    agentManagerHtml(agentManagerControl('agentImportSource', "Source", '<select id="agentImportSource" onchange="agentManagerImportSource()"><option value="github">GitHub</option><option value="url">' + "Download URL" + '</option></select>') + '<div id="agentImportForm"></div>');
    agentManagerImportSource();
}
function agentManagerImportSource() {
    var current = agentManager, html;
    current.serial = (current.serial || 0) + 1; current.selection = null; current.items = null; current.trail = ''; current.busy = false;
    agentManagerClearError();
    if (Q('agentImportSource').value === 'url') {
        html = agentManagerControl('agentImportUrl', "HTTPS URL", '<input id="agentImportUrl" type="url" maxlength="4096" autocomplete="off" oninput="agentManagerImportChanged()" onkeydown="return agentManagerKey(event, agentManagerSubmit)" />');
        html += agentManagerControl('agentImportFilename', "Filename (optional)", '<input id="agentImportFilename" type="text" maxlength="128" onkeydown="return agentManagerKey(event, agentManagerSubmit)" />');
        html += agentManagerControl('agentImportHash', "Expected SHA256 (optional)", '<input id="agentImportHash" type="text" maxlength="64" onkeydown="return agentManagerKey(event, agentManagerSubmit)" />');
        html += '<p class="agent-muted">' + "Download an agent file or a ZIP from a public HTTPS address. Up to 128 MiB downloaded and unpacked, 16 agent files, 64 MiB per file." + '</p>';
        QH('agentImportForm', html);
        current.submit = agentManagerImportStart; agentManagerImportChanged();
        return;
    }
    html = agentManagerControl('agentGithubRepo', "Repository", '<select id="agentGithubRepo" onchange="agentManagerGithubRepoChanged()"><option value="Ylianst/MeshAgent">Ylianst/MeshAgent</option><option value="Ylianst/MeshCentralAndroidAgent">Ylianst/MeshCentralAndroidAgent</option><option value="">' + "Custom" + '</option></select>');
    html += '<div id="agentGithubCustomRow" style="display:none">' + agentManagerControl('agentGithubCustom', "Custom repository", '<input id="agentGithubCustom" type="text" maxlength="201" placeholder="' + "owner/repository" + '" oninput="agentManagerGithubKind()" onkeydown="return agentManagerKey(event, agentManagerGithubSearch)" />') + '</div>';
    html += agentManagerControl('agentGithubKind', "Builds", '<select id="agentGithubKind" onchange="agentManagerGithubKind()"><option value="releases">' + "Releases" + '</option><option value="runs">' + "Workflow runs" + '</option><option value="pull-request">' + "Pull request" + '</option><option value="run">' + "Run ID" + '</option></select>');
    html += '<div id="agentGithubFilterRow">' + agentManagerControl('agentGithubFilter', '<span id="agentGithubFilterLabel">' + "Branch or commit" + '</span>', '<input id="agentGithubFilter" type="text" maxlength="200" oninput="agentManagerGithubKind()" onkeydown="return agentManagerKey(event, agentManagerGithubSearch)" />') + '</div>';
    html += '<p class="agent-muted">' + (current.githubSettings.tokenConfigured ? "GitHub token configured on the server." : "No GitHub token is configured. Public builds can be browsed, Actions downloads need a server token.") + '</p>';
    html += '<details data-agent-detail="github"><summary>' + "GitHub settings" + '</summary><p>' + "Set settings.agentBuilds.githubToken in config.json, then restart MeshCentral. Actions downloads need Actions read, private releases need Contents read, private pull request lookup needs Pull requests read." + '</p><p>' + "Only successful runs with available artifacts matching these names are listed:" + ' ' + EscapeHtml(current.githubSettings.artifactNames.join(', ')) + '</p></details>';
    html += '<div class="agent-manager-toolbar"><button type="button" onclick="agentManagerGithubSearch()">' + "Find builds" + '</button></div><div id="agentGithubResults"></div>';
    QH('agentImportForm', html);
    agentManagerGithubKind();
}
function agentManagerImportChanged() {
    agentManager.focus = 'agentImportUrl';
    agentManagerButton("Download and review", /^https:\/\/\S+$/.test(Q('agentImportUrl').value.trim()), "Enter the HTTPS address of the agent file or ZIP to download.");
}
function agentManagerGithubSearch() {
    if (!agentManagerGithubRepo()) { Q('agentGithubCustom').focus(); return; }
    agentManager.trail = ''; agentManagerGithubBrowse(1);
}
function agentManagerGithubRepo() {
    var repository = Q('agentGithubRepo').value || Q('agentGithubCustom').value.trim();
    return /^[^\/\s]+\/[^\/\s]+$/.test(repository) ? repository : '';
}
function agentManagerGithubRepoChanged() {
    var custom = (Q('agentGithubRepo').value === '');
    QV('agentGithubCustomRow', custom);
    agentManagerGithubKind();
    if (custom) Q('agentGithubCustom').focus();
}
function agentManagerGithubKind() {
    var current = agentManager, kind = Q('agentGithubKind').value, ready = !!agentManagerGithubRepo();
    current.serial = (current.serial || 0) + 1; current.busy = false; current.selection = null; current.trail = '';
    QV('agentGithubFilterRow', kind !== 'releases');
    QH('agentGithubFilterLabel', (kind === 'pull-request') ? "PR number" : ((kind === 'run') ? "Run ID" : "Branch or commit"));
    agentBuildHtml('agentGithubResults', '');
    current.submit = agentManagerGithubSearch; current.focus = ready ? '' : 'agentGithubCustom'; agentManagerButton("Find builds", ready, "Enter a GitHub repository as owner/repository.");
}
function agentManagerGithubBrowse(page, selection) {
    var current = agentManager, seq = current.serial = (current.serial || 0) + 1;
    var request = { op: 'browse', repository: agentManagerGithubRepo(), kind: Q('agentGithubKind').value, filter: Q('agentGithubFilter').value.trim(), page: page };
    if (selection) Object.assign(request, selection);
    current.selection = null; current.busy = true; agentManagerClearError();
    agentManagerButton("Loading...", false, '');
    agentBuildHtml('agentGithubResults', '<p role="status">' + "Loading GitHub builds..." + '</p>');
    agentManagerRequest('import', request).then(function (result) {
        if ((agentManager !== current) || (current.serial !== seq)) return;
        current.busy = false; current.items = result.items;
        current.browse = { repository: request.repository, kind: request.kind, filter: request.filter, run: request.run, release: request.release };
        var assets = (request.kind === 'assets') || (request.kind === 'artifacts'), html = '', item, i;
        // Both drill-downs get the same breadcrumb, so a release listing says which release it is.
        agentManagerSubject("Import agent build", request.repository + ' / ' + agentManagerGithubKindLabel(request.kind) + (current.trail ? (' / ' + current.trail) : (request.filter ? (' / ' + request.filter) : '')), assets ? ('<button type="button" class="agent-linkbutton" onclick="agentManagerGithubSearch()">' + "Back to builds" + '</button>') : '');
        if (result.note) html += '<p>' + EscapeHtml(result.note) + '</p>';
        if (result.source) html += agentManagerImportProvenance(result.source);
        if (!result.items.length) html += '<p class="agent-warn">' + (assets ? "No agent file is available for this build." : ((request.kind === 'releases') ? "This repository has no release on this page. Try Workflow runs." : "No successful run with matching, unexpired agent artifacts on this page.")) + (result.more ? (' ' + "Try the next page.") : '') + '</p>';
        if ((request.kind === 'artifacts') && !current.githubSettings.tokenConfigured) html += '<p class="agent-warn">' + "Configure a GitHub token on the server to download these files." + '</p>';
        for (i = 0; i < result.items.length; i++) {
            item = result.items[i];
            html += '<div class="agent-import-row">';
            if (assets) html += '<label><input type="checkbox" class="agent-import-choice" data-index="' + i + '" onchange="agentManagerGithubSelected()"' + (item.available ? '' : ' disabled') + ' /> ' + EscapeHtml(item.name) + '</label><span class="agent-muted"> ' + (item.size / 1048576).toFixed(1) + ' MiB</span>';
            else html += '<button type="button" data-index="' + i + '" onclick="agentManagerGithubBuild(Number(this.getAttribute(\'data-index\')))"' + (item.available ? '' : ' disabled') + '>' + EscapeHtml(item.name) + '</button>';
            if (item.detail) html += '<div class="agent-muted">' + EscapeHtml(item.detail) + '</div>';
            html += '</div>';
        }
        html += '<div class="agent-manager-toolbar" role="group" aria-label="' + "Pages" + '"><button type="button" onclick="agentManagerGithubPage(' + Math.max(1, page - 1) + ')"' + ((page <= 1) ? ' disabled' : '') + '>' + "Previous" + '</button><span>' + format("Page {0}", page) + '</span><button type="button" onclick="agentManagerGithubPage(' + (page + 1) + ')"' + (result.more ? '' : ' disabled') + '>' + "Next" + '</button></div>';
        agentBuildHtml('agentGithubResults', html);
        // Drilling into a run or a release is the expected next step, so the primary stays the search
        // instead of turning into a Close that also hides Cancel.
        if (assets) { current.submit = agentManagerImportStart; agentManagerGithubSelected(); }
        else { current.submit = agentManagerGithubSearch; current.focus = 'agentGithubRepo'; agentManagerButton("Find builds", true); }
    }).catch(function (error) {
        if ((agentManager !== current) || (current.serial !== seq)) return;
        agentManagerError(error); current.submit = function () { agentManagerGithubBrowse(page, selection); }; agentManagerButton("Retry", true);
    });
}
function agentManagerGithubKindLabel(kind) {
    return ({ runs: "Workflow runs", 'pull-request': "Pull request", releases: "Releases", run: "Run ID", artifacts: "Workflow run files", assets: "Release files" })[kind] || kind;
}
function agentManagerGithubPage(page) { agentManagerGithubBrowse(page, agentManager.browse); }
function agentManagerGithubBuild(index) {
    var current = agentManager, item = current.items[index];
    current.trail = item.name;
    agentManagerGithubBrowse(1, Object.assign({}, current.browse, (current.browse.kind === 'releases') ? { kind: 'assets', release: item.id } : { kind: 'artifacts', run: item.id }));
}
function agentManagerGithubSelected() {
    var current = agentManager, ids = [], reason = '';
    Q('agentGithubResults').querySelectorAll('.agent-import-choice:checked').forEach(function (input) { ids.push(current.items[Number(input.getAttribute('data-index'))].id); });
    current.selection = ids;
    if (!ids.length) reason = "Select the agent files to download.";
    else if (ids.length > 16) reason = "Select at most 16 agent files.";
    else if ((current.browse.kind === 'artifacts') && !current.githubSettings.tokenConfigured) reason = "Configure a GitHub token on the server to download workflow artifacts.";
    current.focus = '';
    agentManagerButton("Download and review", !current.busy && (reason === ''), reason);
}
function agentManagerImportStart() {
    var current = agentManager, request = { op: 'start', kind: 'url' };
    if (Q('agentImportSource').value === 'url') Object.assign(request, { url: Q('agentImportUrl').value.trim(), filename: Q('agentImportFilename').value.trim(), sha256: Q('agentImportHash').value.trim() });
    else {
        if (!current.selection || !current.selection.length) return;
        Object.assign(request, current.browse, { ids: current.selection });
    }
    current.importId = Array.from(crypto.getRandomValues(new Uint8Array(16))).map(function (value) { return value.toString(16).padStart(2, '0'); }).join('');
    request.id = current.importId;
    current.busy = true; current.submit = null;
    agentManagerHtml('<p id="agentImportState" role="status" aria-live="polite">' + "Resolving download..." + '</p><progress id="agentImportProgress" max="100"></progress><p id="agentImportNotice" class="agent-muted">' + "Files are inspected before you can add this build. Closing this dialog cancels the import." + '</p>');
    agentManagerButton("Downloading...", false, '');
    agentManagerRequest('import', request).then(function (result) {
        if (agentManager !== current) { agentManagerRequest('import', { op: 'cancel', id: result.id }).catch(function () {}); return; }
        current.importId = result.id; agentManagerImportPoll();
    }).catch(function (error) {
        if (agentManager !== current) return;
        if (error.code === 'timeout') { agentManagerError(error); agentManagerImportPoll(); }
        else { current.importId = null; agentManagerImportFailed(error); }
    });
}
function agentManagerImportFailed(error) {
    agentBuildHtml('agentImportState', "Import stopped."); QV('agentImportProgress', false);
    agentBuildHtml('agentImportNotice', "Nothing was added to the catalog. Try again or close this dialog.");
    agentManagerError(error); agentManager.submit = agentManagerImportForm; agentManagerButton("Try again", true);
}
function agentManagerImportPoll() {
    var current = agentManager;
    agentManagerRequest('import', { op: 'get', id: current.importId }).then(function (result) {
        if (agentManager !== current) return;
        if (result.stage === 'review') { current.importId = null; current.busy = false; current.draft = result.draft; agentManagerUploadReview(); return; }
        if (['failed', 'cancelled', 'unavailable'].indexOf(result.stage) >= 0) { current.importId = null; agentManagerImportFailed(result.error); return; }
        // format() escapes its arguments, so this is already html and must not be escaped again.
        var state = (result.stage === 'resolving') ? "Resolving download..." : ((result.stage === 'inspecting') ? "Inspecting files..." : format("Downloading {0} ({1} of {2})", result.file, result.index, result.count));
        if (result.received) state += ' / ' + (result.received / 1048576).toFixed(1) + ' MiB';
        agentBuildHtml('agentImportState', state);
        if (result.total) Q('agentImportProgress').value = Math.min(100, result.received * 100 / result.total); else Q('agentImportProgress').removeAttribute('value');
        current.timer = setTimeout(agentManagerImportPoll, 1000);
    }).catch(function (error) {
        if (agentManager !== current) return;
        agentManagerError(error);
        current.timer = setTimeout(agentManagerImportPoll, 5000);
    });
}
function agentManagerImportProvenance(source) {
    var html = '<div class="agent-import-source">', file, i;
    if (source.repository) html += '<b>' + EscapeHtml(source.repository) + '</b>';
    if (source.url) html += '<div class="agent-hash">' + EscapeHtml(source.url) + '</div>';
    if (source.commit) html += '<div class="agent-hash">' + "Source commit" + ': <code>' + EscapeHtml(source.commit) + '</code></div>';
    if (source.runId) html += '<div>' + EscapeHtml([source.event, source.branch, source.headRepository, format("Run {0}", source.runId), source.runAttempt && format("Attempt {0}", source.runAttempt)].filter(Boolean).join(' / ')) + '</div>';
    if (source.tag) html += '<div>' + "Tag" + ': ' + EscapeHtml(source.tag) + '</div>';
    if (source.downloads) for (i = 0; i < source.downloads.length; i++) {
        file = source.downloads[i];
        html += '<details data-agent-detail="download' + i + '"><summary>' + EscapeHtml(file.name) + ' / ' + (file.digestVerified ? "Download SHA256 verified" : "No expected digest supplied") + '</summary><div class="agent-hash">' + EscapeHtml(file.url) + '<br>SHA256 <code>' + EscapeHtml(file.sha256) + '</code></div></details>';
    }
    return html + '<p class="agent-muted">' + "Source details describe where the files were obtained. They do not prove which source code the agent file contains or that it is safe to run." + '</p></div>';
}

// The catalog list. The page fragment is rendered by the server, so sizes, times, counts and the filter are
// applied here after it lands.
var agentCatalogRequest = null, agentCatalogOpen = {}, agentCatalogApplied = {};
function filterAgentCatalog() {
    var content = Q('p44content'), search = Q('p44search').value.toLowerCase().trim(), filtering = (search !== '');
    var sections = content.querySelectorAll('[data-agent-group]'), group = Q('p44group').value;
    var totals = { all: 0, defaults: 0, builds: 0 }, hits = { all: 0, defaults: 0, builds: 0 }, items, i, j;
    items = content.querySelectorAll('[data-agent-bytes]');
    for (i = 0; i < items.length; i++) {
        var bytes = Number(items[i].getAttribute('data-agent-bytes'));
        if (!Number.isFinite(bytes) || (bytes <= 0)) { items[i].textContent = '-'; continue; }
        items[i].textContent = (bytes >= 1048576) ? ((bytes / 1048576).toFixed(1) + ' MiB') : ((bytes >= 1024) ? ((bytes / 1024).toFixed(1) + ' KiB') : (bytes + ' B'));
    }
    // The fragment renders with a fixed locale, so its timestamps arrive as source strings and are
    // formatted here the way the byte counts are.
    items = content.querySelectorAll('[data-agent-time]');
    for (i = 0; i < items.length; i++) {
        var when = new Date(items[i].getAttribute('data-agent-time'));
        if (!isNaN(when.getTime())) items[i].textContent = when.toLocaleString(args.locale);
    }
    for (i = 0; i < sections.length; i++) {
        var section = sections[i], rows = section.querySelectorAll('[data-agent-row]'), matched = 0, failed = 0;
        var name = section.getAttribute('data-agent-name') || '', key = section.getAttribute('data-agent-group');
        for (j = 0; j < rows.length; j++) {
            var row = rows[j], match = ((name + ' ' + (row.getAttribute('data-agent-search') || '')).toLowerCase().indexOf(search) >= 0);
            row.style.display = match ? '' : 'none';
            if (match) { matched++; if (row.getAttribute('data-agent-verify') === 'error') failed++; }
        }
        totals[key] += rows.length; hits[key] += matched; totals.all += rows.length; hits.all += matched;
        section.style.display = (((group === 'all') || (key === group)) && matched) ? '' : 'none';
        agentCatalogTally(section, matched, rows.length, failed, filtering);
        var body = section.querySelector('details[data-agent-expand]');
        if (body) agentCatalogOpenDetails(body, filtering ? (matched > 0) : null);
    }
    items = content.querySelectorAll('details[data-agent-detail]:not([data-agent-expand])');
    for (i = 0; i < items.length; i++) agentCatalogOpenDetails(items[i], null);
    agentCatalogOptions(totals, hits, filtering);
    agentBuildHtml('p44count', agentCatalogCountHtml(group, totals, hits, filtering));
    agentBuildHtml('p44empty', sections.length ? agentCatalogEmptyHtml(group, hits, search) : '');
    QV('p44defaults', content.querySelector('[data-agent-downloads="1"]') != null);
    var readOnly = content.querySelector('[data-agent-readonly="1"]') != null;
    QE('p44upload', !readOnly); QE('p44import', !readOnly);
}
function agentCatalogTally(section, matched, total, failed, filtering) {
    var count = section.querySelector('[data-agent-count]'), alert = section.querySelector('[data-agent-alert]');
    if (count) count.textContent = (filtering && (matched !== total)) ? format("{0} of {1} files", matched, total) : ((total === 1) ? "1 file" : format("{0} files", total));
    if (alert) alert.textContent = !failed ? '' : ((failed === 1) ? "1 file cannot be used" : format("{0} files cannot be used", failed));
}
// A refresh rebuilds the whole fragment, so what the admin opened is kept in script. A toggle event is queued,
// so the state this code applied arrives in the handler after the fact and must not be stored as a choice;
// that is what agentCatalogApplied records. A filter opens the builds that hold a match, unless one was closed by hand.
function agentCatalogOpenDetails(details, force) {
    var key = details.getAttribute('data-agent-detail'), stored = agentCatalogOpen[key];
    var open = (force === null) ? (stored === true) : (force && (stored !== false));
    details.open = open; agentCatalogApplied[key] = open;
}
function agentCatalogToggled(details) {
    var key = details.getAttribute('data-agent-detail');
    if (details.open !== agentCatalogApplied[key]) agentCatalogOpen[key] = details.open;
}
function agentCatalogOptions(totals, hits, filtering) {
    var options = Q('p44group').options, i;
    for (i = 0; i < options.length; i++) {
        if (options[i].agentCatalogLabel == null) options[i].agentCatalogLabel = options[i].textContent;
        options[i].textContent = options[i].agentCatalogLabel + ' (' + (filtering ? hits[options[i].value] : totals[options[i].value]) + ')';
    }
}
function agentCatalogLabel(value) {
    var options = Q('p44group').options, i;
    for (i = 0; i < options.length; i++) { if (options[i].value === value) return options[i].agentCatalogLabel || options[i].textContent; }
    return value;
}
function agentCatalogCountHtml(group, totals, hits, filtering) {
    var shown = hits[group], elsewhere, text;
    if (!shown) return '';
    elsewhere = (filtering && (group !== 'all')) ? (hits.all - shown) : 0;
    text = !filtering ? ((shown === 1) ? "1 file." : format("{0} files.", shown)) : ((shown === 1) ? format("1 of {0} files matches.", totals[group]) : format("{0} of {1} files match.", shown, totals[group]));
    if (elsewhere) text += ' ' + ((elsewhere === 1) ? "1 more file matches in another view." : format("{0} more files match in other views.", elsewhere));
    return text;
}
function agentCatalogEmptyHtml(group, hits, search) {
    var other = (group === 'defaults') ? 'builds' : ((group === 'builds') ? 'defaults' : ''), reason, html;
    if (hits[group]) return '';
    if (search) reason = format("No files match {0}.", Q('p44search').value.trim());
    else reason = ({ all: "The catalog is empty.", defaults: "No agent files are being served.", builds: "No builds have been added." })[group];
    html = '<span class="agent-warn">' + reason + '</span>';
    if (other && hits[other]) html += '<button type="button" class="agent-linkbutton" onclick="filterAgentCatalogGroup(\'' + other + '\')">' + ((hits[other] === 1) ? format("Show 1 matching file in {0}", agentCatalogLabel(other)) : format("Show {0} matching files in {1}", hits[other], agentCatalogLabel(other))) + '</button>';
    else if (search) html += '<button type="button" class="agent-linkbutton" onclick="clearAgentCatalogFilter()">' + "Clear the filter" + '</button>';
    else if (group !== 'all') html += '<button type="button" class="agent-linkbutton" onclick="filterAgentCatalogGroup(\'all\')">' + "Show all agent files" + '</button>';
    return html;
}
function filterAgentCatalogGroup(group) {
    Q('p44group').value = group;
    filterAgentCatalog();
    Q('p44group').focus();
}
function clearAgentCatalogFilter() {
    Q('p44search').value = '';
    filterAgentCatalog();
    Q('p44search').focus();
}
function refreshAgentCatalog() {
    if (agentCatalogRequest != null) { agentCatalogRequest.abort(); agentCatalogRequest = null; }
    QH('p44content', '');
    agentBuildHtml('p44count', ''); agentBuildHtml('p44empty', '');
    if (!canManageAgentBuilds()) return;
    QH('p44status', "Loading...");
    QE('p44refresh', false);
    var request = new XMLHttpRequest();
    agentCatalogRequest = request;
    function complete(content) {
        if (agentCatalogRequest !== request) return;
        agentCatalogRequest = null;
        QE('p44refresh', true);
        if (!canManageAgentBuilds()) { QH('p44status', ''); return; }
        QH('p44status', content ? '' : "Unable to load the agent catalog. Try refreshing.");
        if (content) { QH('p44content', content.innerHTML); filterAgentCatalog(); }
    }
    request.onload = function () {
        var content = null;
        if (request.status == 200) {
            try { content = new DOMParser().parseFromString(request.responseText, 'text/html').getElementById('agentCatalogContent'); } catch (ex) { }
        }
        complete(content);
    };
    request.onerror = request.ontimeout = function () { complete(null); };
    // A lang in the page URL does not reach this request, so ask for the language the page was rendered in.
    request.open('GET', 'meshagents?catalog=1&fragment=1' + (agentManagerLang ? ('&lang=' + encodeURIComponent(agentManagerLang)) : '') + (urlargs.key ? ('&key=' + encodeURIComponent(urlargs.key)) : ''));
    request.timeout = 30000;
    request.send();
}
