let VERSION = "Shelly-3.0.0-rc2";

// Settings
let CONFIG = {
    updatePeriod: 15000,
    apiEndpoint: "https://api.porssari.fi/getcontrols.php",
    returnTimestamps: 10,
    jsonVersion: 3,
    jsonChannelNames: false,
    logLevel: 0, // 0=debug, 1=info, 2=warn, 3=error
};

// Global variables
let shellyApp, shellyMac, shellyFwVer, scriptId, deviceChannels, storageType;
let currentUnixTime, jsonValidUntil, shellyUptime;
let lastRequest, lastRequestHttpCode;
let controlsData = virtualStatesReady = controlsInitialized = isTaskBusy = isTaskDelay = isFailsafe = controlsReady = false;
let mainCycleCounter = 20;
let cyclesUntilRequest = 20;
let mainTimer;

// Global dictionaries
let channelLastControlTimeStamps = [];
let relayStates = [];
let taskQueue = [];
let scheduleCache = null;

/** json_version 3: metadata.channels voi olla luku, merkkijono tai kanavanumeroiden taulukko. Palauttaa luvun (1..n) tai taulukon. */
function normalizeDeviceChannels(ch) {
    if (ch == null) return null;
    if (typeof ch === "number") {
        if (isNaN(ch) || ch < 1) return null;
        return ch;
    }
    if (typeof ch === "string") {
        let n = parseInt(ch, 10);
        return isNaN(n) || n < 1 ? null : n;
    }
    if (!Array.isArray(ch)) return null;
    let out = [];
    let seen = {};
    for (let i = 0; i < ch.length; i++) {
        let n = typeof ch[i] === "string" ? parseInt(ch[i], 10) : +ch[i];
        if (isNaN(n) || n < 1 || seen[n]) continue;
        seen[n] = true;
        out.push(n);
    }
    if (!out.length) return null;
    for (let i = 0; i < out.length - 1; i++) {
        for (let j = i + 1; j < out.length; j++) {
            if (out[j] < out[i]) {
                let t = out[i];
                out[i] = out[j];
                out[j] = t;
            }
        }
    }
    return out;
}

function forEachDeviceChannel(fn) {
    if (deviceChannels == null || typeof fn !== "function") return;
    if (typeof deviceChannels === "number") {
        let n = deviceChannels;
        if (isNaN(n) || n < 1) return;
        for (let ch = 1; ch <= n; ch++) fn(ch, ch - 1);
        return;
    }
    if (Array.isArray(deviceChannels)) {
        for (let i = 0; i < deviceChannels.length; i++) {
            let ch = typeof deviceChannels[i] === "string" ? parseInt(deviceChannels[i], 10) : +deviceChannels[i];
            if (isNaN(ch) || ch < 1) continue;
            fn(ch, ch - 1);
        }
    }
}

function chStateToOn(st) {
    return st === 1 || st === true || st === "1" || st === "on";
}

/** controls-rivin tila (luku, bool, "on"/"off") → 0/1 */
function parseScheduleRowState(raw) {
    if (raw === true || raw === false) return raw ? 1 : 0;
    if (typeof raw === "string") {
        let s = raw.toLowerCase();
        if (s === "on" || s === "1") return 1;
        if (s === "off" || s === "0" || s === "") return 0;
    }
    let n = parseInt(raw, 10);
    return isNaN(n) ? NaN : n;
}

/** Alustus: ch_data vain virtuaaliin + channelLastControlTimeStamps (palvelimen updated); ei enqueueTask. */
function applyChDataVirtualOnly(chDataArr) {
    if (!chDataArr || !Array.isArray(chDataArr) || !chDataArr.length) return;
    for (let i = 0; i < chDataArr.length; i++) {
        let entry = chDataArr[i];
        if (!entry || entry.id == null) continue;
        let chId = parseInt(entry.id, 10);
        if (isNaN(chId) || chId <= 0) continue;
        let switchId = chId - 1;
        let upd = entry.updated != null && entry.updated !== "" ? parseInt(entry.updated, 10) : 0;
        if (isNaN(upd)) upd = 0;
        let lastExec = parseInt(channelLastControlTimeStamps[switchId] || 0, 10);
        if (isNaN(lastExec)) lastExec = 0;
        if (upd <= lastExec) continue;
        let onVal = chStateToOn(entry.state);
        let st = onVal ? 1 : 0;
        if (!relayStates[switchId]) {
            relayStates[switchId] = { id: switchId, virtualState: 0, realState: 0, updated: false, checked: false, bootstrapFromHardware: false };
        }
        relayStates[switchId].virtualState = st;
        relayStates[switchId].id = switchId;
        relayStates[switchId].updated = false;
        relayStates[switchId].checked = false;
        relayStates[switchId].bootstrapFromHardware = false;
        channelLastControlTimeStamps[switchId] = upd;
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("ch_data virtual-only ch " + chId + " -> " + st + " (updated " + upd + ")");
    }
}

/** Kun ohjaus on alustettu: ch_data → Switch.Set jos updated > viimeisin ohjaus. */
function applyChDataImmediateControls(chDataArr) {
    if (!chDataArr || !Array.isArray(chDataArr) || !chDataArr.length) return;
    if (!controlsInitialized) {
        applyChDataVirtualOnly(chDataArr);
        return;
    }
    let nowTs = Math.floor(Date.now() / 1000);
    for (let i = 0; i < chDataArr.length; i++) {
        let entry = chDataArr[i];
        if (!entry || entry.id == null) continue;
        let chId = parseInt(entry.id, 10);
        if (isNaN(chId) || chId <= 0) continue;
        let switchId = chId - 1;
        let upd = entry.updated != null && entry.updated !== "" ? parseInt(entry.updated, 10) : 0;
        if (isNaN(upd)) upd = 0;
        let lastExec = parseInt(channelLastControlTimeStamps[switchId] || 0, 10);
        if (isNaN(lastExec)) lastExec = 0;
        if (upd <= lastExec) continue;
        let onVal = chStateToOn(entry.state);
        let markTs = nowTs;
        let chNum = chId;
        enqueueTask("shellycall", "Switch.Set", { id: switchId, on: onVal }, function (_res, errCode, errMsg) {
            if (errCode !== 0) {
                (CONFIG.logLevel <= LOG.WARN) && console.log("Switch.Set (ch_data) ch " + chNum + ": " + errCode + " " + (errMsg || ""));
                return;
            }
            channelLastControlTimeStamps[switchId] = markTs;
            if (!relayStates[switchId]) {
                relayStates[switchId] = { id: switchId, virtualState: 0, realState: 0, updated: false, checked: false, bootstrapFromHardware: false };
            }
            relayStates[switchId].bootstrapFromHardware = false;
            relayStates[switchId].virtualState = onVal ? 1 : 0;
            relayStates[switchId].realState = onVal ? 1 : 0;
            relayStates[switchId].updated = false;
            relayStates[switchId].checked = false;
            relayStates[switchId].id = switchId;
            (CONFIG.logLevel <= LOG.DEBUG) && console.log("ch_data Switch.Set ok ch " + chNum);
        });
    }
}

// Logger
const LOG = {
    DEBUG: 0,
    INFO: 1,
    WARN: 2,
    ERROR: 3
};

// Program init functions
function init() {
    (CONFIG.logLevel <= LOG.ERROR) && console.log("Pörssäri Control Script, version: " + VERSION);
    try {
        (CONFIG.logLevel <= LOG.INFO) && console.log("Retrieving device information...");
        enqueueTask('shellycall', 'Shelly.GetDeviceInfo', {}, InitCallback);
    } catch (e) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("An error occurred while retrieving device information. Stopping script. " + e);
        return;
    }
}

function InitCallback(result) {
    shellyApp = result.app;
    shellyMac = result.mac;
    shellyFwVer = result.ver;
    result = null;
    scriptId = (parseFloat(shellyFwVer) >= 1.5) ? Script.id : Shelly.getCurrentScriptId();
    
    if (shellyMac.length > 0) {
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("Device info: device " + shellyApp + ", id " + shellyMac + ", firmware version " + shellyFwVer + ", script-id " + scriptId);
    } else {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Could not get valid device information. Stopping script.");
        return;
    }

    storageType = parseFloat(shellyFwVer) >= 1.5 ? "ScriptStorage" : "None";
    
    // Program loop timer
    mainTimer = Timer.set(CONFIG.updatePeriod, true, MainCycle);
    if (!mainTimer) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Main timer not initialized. Stopping script.");
    } else {
        (CONFIG.logLevel <= LOG.INFO) && console.log("Program loop timer initialized");
    }
    
    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Calling startup function in 1 seconds: Load controls data from storage.");
    Timer.set(1000, false, LoadSavedControldata);
    
    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Calling startup function in 5 seconds: Request controls data from server.");
    Timer.set(5000, false, RequestControldata);
}

// Local data functions
function LoadSavedControldata() {
    (CONFIG.logLevel <= LOG.INFO) && console.log("Checking for existing data in local storage...");
    try {
        GetStorageValue('metadata', LoadSavedControldataCallback);
    } catch(e) {
        (CONFIG.logLevel <= LOG.INFO) && console.log("Saved data not found in local storage: " + e);
    }
}

function LoadSavedControldataCallback(result) {
    if (!result) {
        (CONFIG.logLevel <= LOG.INFO) && console.log("Saved control data not found from local storage.");
        return;
    }
    
    let data;
    try {
        data = JSON.parse(result);
        result = null;
        
        if (!data || typeof data !== "object") {
            (CONFIG.logLevel <= LOG.ERROR) && console.log("Invalid JSON structure in saved data.");
            return;
        }        

        deviceChannels = normalizeDeviceChannels(data.channels);
        if (deviceChannels == null) {
            (CONFIG.logLevel <= LOG.ERROR) && console.log("Invalid channels in saved metadata.");
            return;
        }
        lastRequest = +data.timestamp;
        isNaN(lastRequest) && (lastRequest = 0);
        jsonValidUntil = +data.valid_until;
        isNaN(jsonValidUntil) && (jsonValidUntil = 0);
        data = null;
        (CONFIG.logLevel <= LOG.INFO) && console.log("Found controls data from local storage.");
        controlsData = true;
        controlsReady = true;
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("Controlled channels: " + deviceChannels + ", valid until: " + jsonValidUntil + ", api endpoint: " + CONFIG.apiEndpoint);
    } catch (e) {
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("Saved control data not found from local storage: " + e);
    }
}

function SetStorageValue(baseKey, value) {

    if (storageType !== "ScriptStorage") {
        (CONFIG.logLevel <= LOG.INFO) && console.log("Local storage not supported for this firmware, skipping save for key " + baseKey);
        return;
    }

    let chunkSize = 1000;

    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Saving data " + baseKey + " to " + storageType + " with chunk size: " + chunkSize);

    if (!value) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Error while saving data to local storage: Value not given");
        return;
    }

    value = btoa(JSON.stringify(value));
    let parts = Math.ceil(value.length / chunkSize);
    let chunks = [];

    for (let i = 0; i < parts; i++) {
        let chunk = value.substring(i * chunkSize, (i + 1) * chunkSize);
        let key = baseKey + "_" + i;
        chunks[key] = chunk;
        chunk = null;
    }
    value = null;

    try {
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("Check for previous chunks count for key " + baseKey);
        
        let previousParts = 0;

        for (let i = 0; i < Script.storage.length; i++) {
            const key = Script.storage.key(i);
            if (key.indexOf(baseKey) === 0) {
                previousParts += 1;
            }
        }
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("Found " + previousParts + " chunks from ScriptStorage for key " + baseKey);
        SetStorageValueCallback(baseKey, chunks, parts, previousParts);
    } catch (e) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Error retrieving previous chunks for key " + baseKey + ": " + e);
        SetStorageValueCallback(baseKey, chunks, parts, 0);
    }
}

function SetStorageValueCallback(baseKey, chunks, parts, previousParts) {
    if (storageType !== "ScriptStorage") {
        (CONFIG.logLevel <= LOG.INFO) && console.log("Local storage not supported for this firmware, skipping save for key " + baseKey);
        return;
    }

    for (let key in chunks) {
        Script.storage.setItem(key, chunks[key]);
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("Saved to ScriptStorage: " + key);
        chunks[key] = null;
    }
    chunks = null;

    if (previousParts > parts) {
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("Removing " + (previousParts - parts) + " old chunks.");
        for (let i = parts; i < previousParts; i++) {
            let key = baseKey + "_" + i;
            Script.storage.removeItem(key);
            (CONFIG.logLevel <= LOG.DEBUG) && console.log("Removed chunk: " + key + " from ScriptStorage");
        }
    }
}

function GetStorageValue(baseKey, callback) {
    if (storageType !== "ScriptStorage") {
        (CONFIG.logLevel <= LOG.INFO) && console.log("Local storage not supported for this firmware, returning no data for key " + baseKey);
        callback(null);
        return;
    }

    let parts = 0;

    for (let i = 0; i < Script.storage.length; i++) {
        const key = Script.storage.key(i);
        if (key.indexOf(baseKey) === 0) {
            parts += 1;
        }
    }

    let fullValue = "";

    for (let i = 0; i < parts; i++) {
        let keyToFind = baseKey + "_" + i;
        for (let j = 0; j < Script.storage.length; j++) {
            const key = Script.storage.key(j);
            if (key === keyToFind) {
                fullValue += Script.storage.getItem(key);
                break;           
            }
        }
    }

    callback(atob(fullValue));
    callback = null;
    fullValue = null;    
}

// Server request
function RequestControldata() {
    try {
        (CONFIG.logLevel <= LOG.INFO) && console.log("Requesting control data from server...");
        let urlToCall = CONFIG.apiEndpoint + "?device_mac=" + shellyMac + "&last_request=" + (lastRequest || 0) + "&script_version=" + VERSION + "&client_model=" + shellyApp + "&client_fw=" + shellyFwVer + "&cut_schedule=" + CONFIG.returnTimestamps + "&json_version=" + CONFIG.jsonVersion + "&json_channel_names=" + CONFIG.jsonChannelNames;
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("URL: " + urlToCall);
        enqueueTask("shellycall", "HTTP.GET", { "url": urlToCall, "timeout": 10, "ssl_ca": "*" }, RequestControldataCallback);
        urlToCall = null;
    } catch (e) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Error while requesting control data from server: " + e);
        controlsReady = true;
        cyclesUntilRequest = 18 + Math.floor(3 * Math.random());
        mainCycleCounter = 1;
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("Resetting request cycle counter. Cycles before next request: " + cyclesUntilRequest);
    }
}

function RequestControldataCallback(res, errCode, errMsg) {
    let requestInfo;
    
    if (errCode != 0) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Request error: " + errCode, errMsg);
        return;
    }
    
    if (!res) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Invalid response: " + errCode, errMsg);
        return;
    }

    try {
        if (res.code === 200) {
            requestInfo = 'Get controls successful. Code 200.';

            let parsedBody = JSON.parse(res.body);
            res = null; 
            
            let metadata = parsedBody.metadata;
            // json_version 3: controls = [[ts, channel, state], ...]; ch_data = [{ id, state, updated, failsafe? }, ...]
            let schedule = parsedBody.controls;
            let chData = parsedBody.ch_data;
            if (!chData || !Array.isArray(chData)) {
                chData = parsedBody.channel_states;
            }
            parsedBody = null;

            deviceChannels = normalizeDeviceChannels(metadata && metadata.channels);
            if (deviceChannels == null) {
                (CONFIG.logLevel <= LOG.ERROR) && console.log("Invalid metadata.channels in response.");
                requestInfo = "Invalid metadata.channels";
                metadata = null;
                schedule = null;
                chData = null;
            } else {
            SetStorageValue('metadata', metadata);
            if (metadata.fetch_url && typeof metadata.fetch_url === "string" && metadata.fetch_url.length) {
                CONFIG.apiEndpoint = metadata.fetch_url;
            }
            lastRequest = metadata.timestamp != null && metadata.timestamp !== "" ? +metadata.timestamp : 0;
            isNaN(lastRequest) && (lastRequest = 0);
            jsonValidUntil = metadata.valid_until != null && metadata.valid_until !== "" ? +metadata.valid_until : 0;
            isNaN(jsonValidUntil) && (jsonValidUntil = 0);
            metadata = null;
        
            if (schedule && Array.isArray(schedule)) {
                // Lajitellaan aikaleiman mukaan (vanhimmasta uusimpaan) ilman Array.sortia
                schedule = sortFlatScheduleByTimestamp(schedule);
                if (storageType === "ScriptStorage") {
                    SetStorageValue('schedule', schedule);
                    scheduleCache = null;
                    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Schedule stored to ScriptStorage, entries: " + schedule.length);
                } else {
                    scheduleCache = schedule;
                    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Schedule cached in memory, entries: " + scheduleCache.length);
                }
            } else {
                if (storageType !== "ScriptStorage") {
                    scheduleCache = null;
                }
                (CONFIG.logLevel <= LOG.DEBUG) && console.log("No schedule object found in JSON response.");
            }
            schedule = null;

            if (chData && Array.isArray(chData) && chData.length) {
                applyChDataImmediateControls(chData);
                (CONFIG.logLevel <= LOG.DEBUG) && console.log("ch_data immediate controls, entries: " + chData.length);
            } else {
                (CONFIG.logLevel <= LOG.DEBUG) && console.log("No ch_data (or legacy channel_states) in response.");
            }
            chData = null;

            controlsData = true;

            (CONFIG.logLevel <= LOG.DEBUG) && console.log("Controls JSON parsed.");
            (CONFIG.logLevel <= LOG.DEBUG) && console.log("Controlled channels: " + deviceChannels + ", valid until: " + jsonValidUntil + ", api endpoint: " + CONFIG.apiEndpoint);
            }
        } else if (res.code === 204) {
            requestInfo = "Device found from server without associated loads: " + res.code;
            res = null;
        } else if (res.code === 304) {
            requestInfo = "Controls data not updated after last request: " + res.code;
            res = null;
        } else {
            requestInfo = "Invalid server request. Code: " + res.code;
            res = null;
        }
    } catch (e) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Control data request failed: " + e)
    }
     
    (CONFIG.logLevel <= LOG.INFO) && console.log("Server request done. " + requestInfo);
    requestInfo = null;
    controlsReady = true;

    cyclesUntilRequest = 18 + Math.floor(3 * Math.random());
    mainCycleCounter = 1;
    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Resetting request cycle counter. Cycles before next request: " + cyclesUntilRequest);
}

// Control data functions
function CheckControlData() {
    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Checking if control data is valid."); 
    currentUnixTime = Math.floor(Date.now() / 1000);
    isFailsafe = false;

    if (controlsData && jsonValidUntil <= currentUnixTime) {      
        (CONFIG.logLevel <= LOG.INFO) && console.log("The control schedule is empty. Activating failsafe mode.");
        isFailsafe = true;            
    }

    if (!controlsData) {
        (CONFIG.logLevel <= LOG.INFO) && console.log("Control data not available. Activating failsafe mode.");
        isFailsafe = true;
    }

    if (isFailsafe) {
        if (mainCycleCounter > cyclesUntilRequest) {
            cyclesUntilRequest = 18 + Math.floor(3 * Math.random());
            mainCycleCounter = 1;
            (CONFIG.logLevel <= LOG.DEBUG) && console.log("Resetting request cycle counter. Cycles before next request: " + cyclesUntilRequest);
        }
        return;    
    }

    (CONFIG.logLevel <= LOG.INFO) && console.log("Control data is valid for " + parseInt((jsonValidUntil - currentUnixTime) / 60) + " minutes");
}

function DoControls() {
    (CONFIG.logLevel <= LOG.INFO) && console.log("Updating virtual states for relays...");
    virtualStatesReady = false;
    // Luetaan aikataulu ScriptStoragesta, jos saatavilla. Jos ei, käytetään muistissa olevaa scheduleCachea.
    if (storageType === "ScriptStorage") {
        GetStorageValue('schedule', DoControlsCallback);
    } else {
        DoControlsCallback(null);
    }
}

function DoControlsCallback(value) {
    currentUnixTime = Math.floor(Date.now() / 1000);
    let schedule = null;

    // Valitaan aikataulu:
    // - jos ScriptStorage käytössä: luetaan yksinomaan ScriptStoragesta (value)
    // - jos ScriptStorage ei käytössä: käytetään vain muistissa olevaa scheduleCachea
    try {
        if (storageType === "ScriptStorage") {
            if (value) {
                schedule = JSON.parse(value);
                value = null;
            }
        } else {
            if (scheduleCache && Array.isArray(scheduleCache)) {
                schedule = scheduleCache;
            }
        }
    } catch (e) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Error parsing schedule JSON: " + e);
        virtualStatesReady = true;
        return;
    }

    if (!schedule || !Array.isArray(schedule) || schedule.length === 0) {
        (CONFIG.logLevel <= LOG.INFO) && console.log("No valid schedule found, virtual states not updated.");
        schedule = null;
        virtualStatesReady = true;
        return;
    }

    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Found schedule data, updating virtual states...");

    // Initialize Shelly to current state using flat schedule [timestamp, channel, state]
    if (!controlsInitialized) {
        (CONFIG.logLevel <= LOG.INFO) && console.log("Script has started, initializing virtual states...");
        try {
            // Menneiden controls-rivien viimeisin tila per kanava (lähtö-ts 0 — ei lastRequest-suodatusta, jotta tila ei jää 0:aan)
            let baseState = [];
            let baseTimestamp = [];

            forEachDeviceChannel(function (ch, switchId) {
                baseState[switchId] = 0;
                baseTimestamp[switchId] = 0;
            });

            for (let i = 0; i < schedule.length; i++) {
                let row = schedule[i];
                let ts = parseInt(row[0], 10);
                if (isNaN(ts) || ts > currentUnixTime) continue;

                let ch = parseInt(row[1], 10);
                let state = parseScheduleRowState(row[2]);
                if (isNaN(ch) || ch <= 0 || isNaN(state)) continue;

                let switchId = ch - 1;
                if (baseTimestamp[switchId] === undefined) continue;
                if (ts >= baseTimestamp[switchId]) {
                    baseState[switchId] = state;
                    baseTimestamp[switchId] = ts;
                    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Relay " + ch + ": init past ts " + ts + ", state " + state);
                }
            }

            forEachDeviceChannel(function (ch, switchId) {
                if (baseTimestamp[switchId] > 0) {
                    setVirtualStateFromScheduleInit(switchId, baseState[switchId], baseTimestamp[switchId]);
                } else if (
                    relayStates[switchId] &&
                    !relayStates[switchId].bootstrapFromHardware &&
                    (parseInt(channelLastControlTimeStamps[switchId] || 0, 10) || 0) > 0
                ) {
                    relayStates[switchId].updated = false;
                    relayStates[switchId].checked = false;
                    relayStates[switchId].id = switchId;
                    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Init: keep existing/ch_data switch " + switchId);
                } else {
                    markRelayBootstrapFromHardware(switchId);
                }
            });

            controlsInitialized = true;
            schedule = null;
            virtualStatesReady = true;
            (CONFIG.logLevel <= LOG.INFO) && console.log("Virtual states initialized.");
            return;
        } catch (e) {
            controlsInitialized = false;
            schedule = null;
            virtualStatesReady = true;
            (CONFIG.logLevel <= LOG.ERROR) && console.log("Error while initializing virtual states from schedule: " + e);
            return;
        }
    }
    
    // Vain flat controls [[ts,ch,state], ...]; ch_data käsitellään palvelinvastauksessa
    (CONFIG.logLevel <= LOG.INFO) && console.log("Applying controls schedule only...");
    try {
        let lastTsPerChannel = [];
        let newTsPerChannel = [];
        let newStatePerChannel = [];

        forEachDeviceChannel(function (ch, switchId) {
            let lastTs = parseInt(channelLastControlTimeStamps[switchId] || 0, 10);
            lastTsPerChannel[switchId] = lastTs;
            newTsPerChannel[switchId] = lastTs;
            newStatePerChannel[switchId] = null;
        });

        for (let i = 0; i < schedule.length; i++) {
            let row = schedule[i];
            let ts = parseInt(row[0], 10);
            if (isNaN(ts) || ts > currentUnixTime) continue;

            let ch = parseInt(row[1], 10);
            let state = parseScheduleRowState(row[2]);
            if (isNaN(ch) || ch <= 0 || isNaN(state)) continue;

            let switchId = ch - 1;
            let lastTs = lastTsPerChannel[switchId];
            if (lastTs === undefined) continue;

            if (ts > lastTs && ts >= newTsPerChannel[switchId]) {
                newTsPerChannel[switchId] = ts;
                newStatePerChannel[switchId] = state;
                (CONFIG.logLevel <= LOG.DEBUG) && console.log("Relay " + ch + ": schedule ts " + ts + ", state " + state);
            }
        }

        forEachDeviceChannel(function (ch, switchId) {
            let newTs = newTsPerChannel[switchId];
            let lastTs = lastTsPerChannel[switchId];
            let state = newStatePerChannel[switchId];

            if (state !== null && state !== undefined && newTs > lastTs) {
                updateVirtualState(switchId, state);
                channelLastControlTimeStamps[switchId] = newTs;
                (CONFIG.logLevel <= LOG.DEBUG) && console.log("Relay " + ch + ": controls applied, ts " + newTs + ", state " + state);
            } else {
                (CONFIG.logLevel <= LOG.DEBUG) && console.log("Relay " + ch + ": no new schedule row.");
            }
        });

        (CONFIG.logLevel <= LOG.INFO) && console.log("Virtual states updated from schedule.");
    } catch (e) {
        (CONFIG.logLevel <= LOG.INFO) && console.log("Virtual states not updated (schedule): " + e);
    }
    schedule = null;
    virtualStatesReady = true;
}

function updateVirtualState(switchId, state) {
    if (!relayStates[switchId]) {
        relayStates[switchId] = { id: null, virtualState: 0, realState: 0, updated: false, checked: false };
    }

    relayStates[switchId].virtualState = state;
    relayStates[switchId].id = switchId;
    relayStates[switchId].updated = true;
    relayStates[switchId].checked = false;
    relayStates[switchId].bootstrapFromHardware = false;

    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Updated virtualState for switch " + switchId +": new virtual state: " + relayStates[switchId].virtualState);
}

/** Ensimmäinen aikajana-läpijuoksu: vain virtuaalitila + timestampit; ei updated → ei Switch.Set:ää ennen GetStatus-vertailua. */
function setVirtualStateFromScheduleInit(switchId, state, appliedTs) {
    if (!relayStates[switchId]) {
        relayStates[switchId] = { id: switchId, virtualState: 0, realState: 0, updated: false, checked: false };
    }
    relayStates[switchId].virtualState = state;
    relayStates[switchId].id = switchId;
    relayStates[switchId].updated = false;
    relayStates[switchId].checked = false;
    relayStates[switchId].bootstrapFromHardware = false;
    channelLastControlTimeStamps[switchId] = appliedTs;
    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Init virtual only switch " + switchId + " -> " + state + " (ts " + appliedTs + ")");
}

/** Ei menneitä controls-rivejä: ensin GetStatus → virtual = real, ei releen kytkentää. */
function markRelayBootstrapFromHardware(switchId) {
    relayStates[switchId] = {
        id: switchId,
        virtualState: 0,
        realState: 0,
        updated: false,
        checked: false,
        bootstrapFromHardware: true
    };
    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Init bootstrap hardware switch " + switchId);
}

function CheckRelayStates() {
    if (deviceChannels == null) {
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("CheckRelayStates: deviceChannels not set.");
        return;
    }
    (CONFIG.logLevel <= LOG.INFO) && console.log("Checking relay states...");
    forEachDeviceChannel(function (ch, switchId) {
        if (!relayStates[switchId]) {
            relayStates[switchId] = {
                id: switchId,
                virtualState: 0,
                realState: 0,
                updated: false,
                checked: false,
                bootstrapFromHardware: true
            };
        }
        enqueueTask("shellycall", "Switch.GetStatus", { id: switchId }, CheckRelayStatesCallback);
    });
}

function CheckRelayStatesCallback(res, errCode, errMsg) {

    if (errCode !== 0 || !res) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Error with switch data." + errMsg);
        return;
    }
    
    try {
        let switchId = parseInt(res.id, 10);
        if (!relayStates[switchId]) return;
        relayStates[switchId].realState = res.output ? 1 : 0;
        res = null;
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("Updated state information for switch " + switchId +": virtual state: " + relayStates[switchId].virtualState + ", real state: " + relayStates[switchId].realState + ", updated: " + relayStates[switchId].updated + ", checked: " + relayStates[switchId].checked);

        if (relayStates[switchId].bootstrapFromHardware) {
            relayStates[switchId].virtualState = relayStates[switchId].realState;
            relayStates[switchId].bootstrapFromHardware = false;
            relayStates[switchId].checked = true;
            relayStates[switchId].updated = false;
            channelLastControlTimeStamps[switchId] = 0;
            (CONFIG.logLevel <= LOG.INFO) && console.log("Bootstrap: switch " + switchId + " virtual = real " + relayStates[switchId].realState);
            return;
        }

        if (relayStates[switchId].updated) {
            (CONFIG.logLevel <= LOG.DEBUG) && console.log("Virtual state updated for switch " + switchId + ", executing controls...");
            let state = relayStates[switchId].virtualState;
            enqueueTask("shellycall", "Switch.Set", { "id": switchId, "on": state === 1 ? true : false }, function() {
                relayStates[switchId].updated = false;
                let relay = switchId + 1;
                (CONFIG.logLevel <= LOG.INFO) && console.log("Relay " + relay + ": switched to state: " + state);   
            });
            return;
        }

        if ((!relayStates[switchId].checked) && (relayStates[switchId].virtualState !== relayStates[switchId].realState)) {
            (CONFIG.logLevel <= LOG.DEBUG) && console.log("State not updated correctly for switch " + switchId + ", executing controls...");
            let state = relayStates[switchId].virtualState;
            enqueueTask("shellycall", "Switch.Set", { "id": switchId, "on": state === 1 ? true : false }, function() {
                relayStates[switchId].updated = false;
                (CONFIG.logLevel <= LOG.INFO) && console.log("Switch " +  switchId + " set to state " +  state);   
            });
            return;
        } else if (!relayStates[switchId].checked) {
            let relay = switchId + 1;
            (CONFIG.logLevel <= LOG.INFO) && console.log("Relay " + relay + ": state checked after passed timestamp.");
            relayStates[switchId].checked = true;
        } else if ((relayStates[switchId].checked) && (relayStates[switchId].virtualState !== relayStates[switchId].realState)) {
            let relay = switchId + 1;
            (CONFIG.logLevel <= LOG.INFO) && console.log("Relay " + relay + ": relay state is switched by user.");
        } else if (relayStates[switchId].checked) {
            let relay = switchId + 1;
            (CONFIG.logLevel <= LOG.INFO) && console.log("Relay " + relay + ": relay state is up to date.");
        }
    } catch(e) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Error with switch data." + e);
    }
}

// Task queue
function enqueueTask(type, method, params, callback) {
    taskQueue.push({ type: type, method: method, params: params, callback: callback || null });
    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Tasks in queue: " + taskQueue.length);
    
    if (!isTaskBusy && !isTaskDelay) {
        processTaskQueue();
    }
}

// Prosessoidaan työjono
function processTaskQueue() {
    if (isTaskBusy || taskQueue.length === 0) {
        isTaskDelay = false;
        return;
    }

    isTaskBusy = true;
    try {
        let taskToExecute = taskQueue[0];
        taskQueue.splice(0, 1); 
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("Running task: " + taskToExecute.method + " with params: " + JSON.stringify(taskToExecute.params));

        if (taskToExecute.type === "shellycall") {
            Shelly.call(taskToExecute.method, taskToExecute.params, function (res, errCode, errMsg) {
                if (taskToExecute.callback) {
                    (CONFIG.logLevel <= LOG.DEBUG) && console.log("Calling callback for " + taskToExecute.method);
                    taskToExecute.callback(res, errCode, errMsg);
                    taskToExecute.callback = null;
                } else {
                    (CONFIG.logLevel <= LOG.DEBUG) && console.log("No callback found for task: " + taskToExecute.method);
                }
                isTaskBusy = false;
                handleTaskQueueDelay(taskToExecute);
            });
        } else {
            (CONFIG.logLevel <= LOG.DEBUG) && console.log("Unknown task type: " + taskToExecute.type);
            isTaskBusy = false;
            handleTaskQueueDelay(taskToExecute);
        }
    } catch(e) {
        (CONFIG.logLevel <= LOG.ERROR) && console.log("Error with task: " + taskToExecute.method + " with params: " + JSON.stringify(taskToExecute.params) + ": " + e);
        isTaskBusy = false;
        processTaskQueue()
    }
}

function handleTaskQueueDelay(task) {
    if (taskQueue.length === 0) {
        task = null;
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("All tasks has been done.");
        
        return;
    }

    if (taskQueue[0].method === "Switch.Set" && task.method === "Switch.Set") {
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("Consecutive Switch.Set calls detected, setting a delay before the next call.");
        isTaskDelay = true;
        Timer.set(5000, false, function () {
            isTaskDelay = false;
            processTaskQueue();
        });
    } else {
        (CONFIG.logLevel <= LOG.DEBUG) && console.log("No consecutive Switch.Set calls detected, proceeding without delay.");
        processTaskQueue();
    }
}

// Lajitellaan flat schedule-taulukko [timestamp, channel, state] aikaleiman mukaan (selection sort)
function sortFlatScheduleByTimestamp(schedule) {
    let n = schedule.length;
    for (let i = 0; i < n - 1; i++) {
        let minIndex = i;
        for (let j = i + 1; j < n; j++) {
            if (parseInt(schedule[j][0]) < parseInt(schedule[minIndex][0])) {
                minIndex = j;
            }
        }

        if (minIndex !== i) {
            let tmp = schedule[i];
            schedule[i] = schedule[minIndex];
            schedule[minIndex] = tmp;
        }
    }
    return schedule;
}

// Failsafe logic
function DoFailsafeControls() {
    return;
}

// Script cycle
function MainCycle() {
  
    (CONFIG.logLevel <= LOG.INFO) && console.log("Cycle " + mainCycleCounter + "/" + cyclesUntilRequest + " until next request.");

    CheckControlData();
    
    if ((!isFailsafe) && controlsData && controlsReady) {
        if (!controlsInitialized) {
            DoControls();
            CheckRelayStates();
        } else {
            CheckRelayStates();
            DoControls();
        }
    } else if (isFailsafe && controlsData && controlsReady && deviceChannels != null) {
        CheckRelayStates();
    }

    if (isFailsafe) {
        DoFailsafeControls();
    }
    
    if (mainCycleCounter >= cyclesUntilRequest) {
        controlsReady = false;
        RequestControldata();
    }
    
    mainCycleCounter++;
}

// Start program
init()