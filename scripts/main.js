import { world, system, CommandPermissionLevel, CustomCommandParamType, ItemStack, InputPermissionCategory } from "@minecraft/server";
import { ActionFormData, ModalFormData, MessageFormData, FormCancelationReason } from "@minecraft/server-ui";

console.warn("[Vinny's Anticheat] Script loading...");

// --- DUPE LOG SCOREBOARD ---
const DUPE_LOG_OBJECTIVE = "dupe_log";
const DUPE_HISTORY_PROPERTY = "cheats:dupeHistory";
const MAX_HISTORY_PER_PLAYER = 5;
const ITEM_WHITELIST_PROPERTY = "cheats:itemWhitelist";
const LAST_OFFENSE_PROPERTY = "cheats:lastOffense";
const ESCALATION_COUNT_PROPERTY = "cheats:escalationCounts";

// Escalation uses its own per-player counter so that low-confidence detections
// (Inventory Sync) can be logged without ever contributing to an auto flag/kick/
// ban. The visible dupe log still counts every attempt.
function getEscCounts() {
    try { const raw = world.getDynamicProperty(ESCALATION_COUNT_PROPERTY); return raw ? JSON.parse(raw) : {}; }
    catch (e) { return {}; }
}
function saveEscCounts(map) {
    try { world.setDynamicProperty(ESCALATION_COUNT_PROPERTY, JSON.stringify(map)); } catch (e) {}
}

// Per-player last offense location, so admins can teleport to investigate.
function getLastOffenses() {
    try { const raw = world.getDynamicProperty(LAST_OFFENSE_PROPERTY); return raw ? JSON.parse(raw) : {}; }
    catch (e) { return {}; }
}
function saveLastOffenses(map) {
    try { world.setDynamicProperty(LAST_OFFENSE_PROPERTY, JSON.stringify(map)); } catch (e) {}
}
function recordLastOffense(player) {
    try {
        const map = getLastOffenses();
        const loc = player.location;
        map[player.name] = { x: Math.floor(loc.x), y: Math.floor(loc.y), z: Math.floor(loc.z), dim: player.dimension.id };
        saveLastOffenses(map);
    } catch (e) {}
}

function ensureDupeLogObjective() {
    try {
        const existing = world.scoreboard.getObjective(DUPE_LOG_OBJECTIVE);
        if (!existing) world.scoreboard.addObjective(DUPE_LOG_OBJECTIVE, "dummy");
    } catch (e) {
        try { world.scoreboard.addObjective(DUPE_LOG_OBJECTIVE, "dummy"); } catch (e2) {}
    }
}

// escalatable=false logs the attempt (visible in the dupe log) but never triggers
// an auto-ban — used for Inventory Sync, which has the most false positives and
// shouldn't get anyone banned automatically.
function recordDupeAttempt(player, escalatable = true) {
    try {
        ensureDupeLogObjective();
        const objective = world.scoreboard.getObjective(DUPE_LOG_OBJECTIVE);
        if (!objective) return;
        let current = 0;
        try { current = objective.getScore(player.name) ?? 0; } catch (e) {}
        objective.setScore(player.name, current + 1);
        recordLastOffense(player);
        if (escalatable) { try { checkAutoBan(player); } catch (e) {} }
    } catch (e) { console.warn(`[Anticheat] Failed to record dupe attempt: ${e}`); }
}

function recordDupeHistory(playerName, type, dimension) {
    try {
        const history = getDupeHistory();
        if (!history[playerName]) history[playerName] = [];
        const now = new Date();
        const timestamp = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}`;
        const dimName = dimension ? dimension.replace("minecraft:", "") : "overworld";
        history[playerName].unshift({ timestamp, type, dimension: dimName });
        recordRecentEvent(playerName, type);
        if (history[playerName].length > MAX_HISTORY_PER_PLAYER) history[playerName] = history[playerName].slice(0, MAX_HISTORY_PER_PLAYER);
        saveDupeHistory(history);
    } catch (e) { console.warn(`[Anticheat] Failed to record dupe history: ${e}`); }
}

function getDupeHistory() {
    try {
        const raw = world.getDynamicProperty(DUPE_HISTORY_PROPERTY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
}

function saveDupeHistory(history) {
    try { world.setDynamicProperty(DUPE_HISTORY_PROPERTY, JSON.stringify(history)); }
    catch (e) { console.warn(`[Anticheat] Failed to save dupe history: ${e}`); }
}

function clearDupeLog() {
    try {
        const objective = world.scoreboard.getObjective(DUPE_LOG_OBJECTIVE);
        if (!objective) return;
        for (const p of objective.getParticipants()) { try { objective.removeParticipant(p); } catch (e) {} }
        for (const pl of world.getPlayers()) { try { pl.removeTag(FLAGGED_TAG); } catch (e) {} }
        saveLastOffenses({});
        saveEscCounts({});
        saveBanStrikes({});
        saveWarned({});
    } catch (e) {}
}

function clearDupeLogEntry(playerName) {
    try {
        const objective = world.scoreboard.getObjective(DUPE_LOG_OBJECTIVE);
        if (!objective) return false;
        let existed = false;
        try { const current = objective.getScore(playerName); if (current !== undefined) existed = true; } catch (e) {}
        try {
            for (const p of objective.getParticipants()) {
                if (p.displayName === playerName) { objective.removeParticipant(p); break; }
            }
        } catch (e) {}
        removeFlag(playerName);
        try { const m = getLastOffenses(); delete m[playerName]; saveLastOffenses(m); } catch (e) {}
        try { const c = getEscCounts(); delete c[playerName]; saveEscCounts(c); } catch (e) {}
        resetBanStrike(playerName);
        resetWarned(playerName);
        return existed;
    } catch (e) { return false; }
}

function clearDupeHistoryAll() {
    try { world.setDynamicProperty(DUPE_HISTORY_PROPERTY, JSON.stringify({})); } catch (e) {}
}

function clearDupeHistoryEntry(playerName) {
    try {
        const history = getDupeHistory();
        delete history[playerName];
        saveDupeHistory(history);
    } catch (e) {}
}

function getDupeLogEntries() {
    try {
        const objective = world.scoreboard.getObjective(DUPE_LOG_OBJECTIVE);
        if (!objective) return [];
        const history = getDupeHistory();
        const entries = [];
        for (const name of Object.keys(history)) {
            try {
                const score = objective.getScore(name) ?? 0;
                entries.push({ name, count: score });
            } catch (e) { entries.push({ name, count: 0 }); }
        }
        entries.sort((a, b) => b.count - a.count);
        return entries;
    } catch (e) { return []; }
}

// --- ITEM WHITELIST ---
function getItemWhitelist() {
    try {
        const raw = world.getDynamicProperty(ITEM_WHITELIST_PROPERTY);
        return raw ? JSON.parse(raw) : [];
    } catch (e) { return []; }
}

function saveItemWhitelist(list) {
    try { world.setDynamicProperty(ITEM_WHITELIST_PROPERTY, JSON.stringify(list)); }
    catch (e) { console.warn(`[Anticheat] Failed to save item whitelist: ${e}`); }
}

function isWhitelisted(typeId) {
    const list = getItemWhitelist();
    const normalized = typeId.startsWith("minecraft:") ? typeId : `minecraft:${typeId}`;
    return list.includes(normalized) || list.includes(typeId);
}

// --- ALERT ---
function broadcastAlert(message) {
    const full = `§l§e[Anticheat] §c§lALERT: §f${message}`;
    if (getAdminOnlyAlerts()) {
        for (const p of world.getPlayers()) { if (p.hasTag("admin")) p.sendMessage(full); }
    } else {
        world.sendMessage(full);
    }
    sendWebhook(full, "Anticheat Alert", 0xffaa00);
}

// Escalation / severe notices always go to admins regardless of the alert mode.
function notifyAdmins(message) {
    const full = `§l§e[Anticheat] §c§lESCALATION: §f${message}`;
    for (const p of world.getPlayers()) { if (p.hasTag("admin")) p.sendMessage(full); }
    sendWebhook(full, "Anticheat Escalation", 0xff0000);
}

// Send a message to Discord via Bedrock Relay script event
// Bedrock Relay listens for "discord:message" with format: { message: "..." }
// Works on Realms and dedicated servers — no webhook URL needed in the addon.
function sendWebhook(message, title = "Vinny's Anticheat") {
    try {
        // Strip Minecraft color codes for Discord
        const cleanMessage = message.replace(/§[0-9a-fklmnor]/gi, "");
        // Format that Bedrock Relay expects (tested with /scriptevent on Realms)
        const payload = {
            message: `**${title}**\n${cleanMessage}`
        };

        // Emit script event for Bedrock Relay (real-time, no polling)
        system.sendScriptEvent("discord:message", JSON.stringify(payload));
    } catch (e) {
        console.warn(`[Anticheat] Failed to send Bedrock Relay event: ${e}`);
    }
}

// --- SETTINGS ---
const BUNDLE_BLOCK_PROPERTY = "cheats:blockBundles";
const INVENTORY_SYNC_PROPERTY = "cheats:inventorySync";
const INVENTORY_SYNC_REMOVE_PROPERTY = "cheats:inventorySyncRemove";
const ILLEGAL_ITEMS_PROPERTY = "cheats:illegalItems";
const BANNED_BLOCKS_PROPERTY = "cheats:bannedBlocks";
const BEDROCK_PROTECTION_PROPERTY = "cheats:bedrockProtection";
const MINECART_PROTECTION_PROPERTY = "cheats:minecartProtection";
const PISTON_PROTECTION_PROPERTY = "cheats:pistonProtection";
const PORTAL_PROTECTION_PROPERTY = "cheats:portalProtection";
const ALLOW_TNT_DUPE_PROPERTY = "cheats:allowTntDupe";
const ENCHANTMENT_SCAN_PROPERTY = "cheats:enchantmentScan";
const ADMIN_ONLY_ALERTS_PROPERTY = "cheats:adminOnlyAlerts";
const ESCALATION_THRESHOLD_PROPERTY = "cheats:escalationThreshold"; // legacy (kept for migration)
const ESCALATION_KICK_PROPERTY = "cheats:escalationKick";           // legacy
const ESCALATION_ACTION_PROPERTY = "cheats:escalationAction";       // legacy (0 flag/1 kick/2 ban)
const AUTO_BAN_PROPERTY = "cheats:autoBan";
const WARNED_PROPERTY = "cheats:warned";
const BANNED_PLAYERS_PROPERTY = "cheats:bannedPlayers";
const BAN_STRIKES_PROPERTY = "cheats:banStrikes";
const BAN_DAYS_TIER1_PROPERTY = "cheats:banDaysTier1"; // legacy 1st-tier (kept for migration)
const BAN_DAYS_TIER2_PROPERTY = "cheats:banDaysTier2"; // legacy 2nd-tier (kept for migration)
const BAN_TIERS_PROPERTY = "cheats:banTiers";          // array of per-offense durations (days; 0 = permanent)
const MAX_BAN_TIERS = 10;
const FLAGGED_TAG = "cheats:flagged";
const DAY_MS = 86400000;

function getBundleBlockingSetting() { return world.getDynamicProperty(BUNDLE_BLOCK_PROPERTY) ?? true; }
function setBundleBlockingSetting(v) { world.setDynamicProperty(BUNDLE_BLOCK_PROPERTY, v); }
function getInventorySyncSetting() { return world.getDynamicProperty(INVENTORY_SYNC_PROPERTY) ?? false; }
function setInventorySyncSetting(v) { world.setDynamicProperty(INVENTORY_SYNC_PROPERTY, v); }
function getInventorySyncRemoveSetting() { return world.getDynamicProperty(INVENTORY_SYNC_REMOVE_PROPERTY) ?? true; }
function setInventorySyncRemoveSetting(v) { world.setDynamicProperty(INVENTORY_SYNC_REMOVE_PROPERTY, v); }
function getIllegalItemsSetting() { return world.getDynamicProperty(ILLEGAL_ITEMS_PROPERTY) ?? true; }
function setIllegalItemsSetting(v) { world.setDynamicProperty(ILLEGAL_ITEMS_PROPERTY, v); }
function getBannedBlocksSetting() { return world.getDynamicProperty(BANNED_BLOCKS_PROPERTY) ?? true; }
function setBannedBlocksSetting(v) { world.setDynamicProperty(BANNED_BLOCKS_PROPERTY, v); }
function getBedrockProtectionSetting() { return world.getDynamicProperty(BEDROCK_PROTECTION_PROPERTY) ?? true; }
function setBedrockProtectionSetting(v) { world.setDynamicProperty(BEDROCK_PROTECTION_PROPERTY, v); }
function getMinecartProtectionSetting() { return world.getDynamicProperty(MINECART_PROTECTION_PROPERTY) ?? true; }
function setMinecartProtectionSetting(v) { world.setDynamicProperty(MINECART_PROTECTION_PROPERTY, v); }
function getPistonProtectionSetting() { return world.getDynamicProperty(PISTON_PROTECTION_PROPERTY) ?? true; }
function setPistonProtectionSetting(v) { world.setDynamicProperty(PISTON_PROTECTION_PROPERTY, v); }
function getPortalProtectionSetting() { return world.getDynamicProperty(PORTAL_PROTECTION_PROPERTY) ?? true; }
function setPortalProtectionSetting(v) { world.setDynamicProperty(PORTAL_PROTECTION_PROPERTY, v); }
// Allow TNT duping. OFF (default): TNT is inside the normal dupe protections, so
// TNT dupers are stopped and duped TNT is removed like any other duped item.
// ON: TNT is exempt from every dupe protection and TNT duping works normally.
// (Same idea as Paper's allow-piston-duplication, which also defaults to off.)
function getAllowTntDupeSetting() { return world.getDynamicProperty(ALLOW_TNT_DUPE_PROPERTY) ?? false; }
function setAllowTntDupeSetting(v) { world.setDynamicProperty(ALLOW_TNT_DUPE_PROPERTY, v); }
function getEnchantmentScanSetting() { return world.getDynamicProperty(ENCHANTMENT_SCAN_PROPERTY) ?? true; }
function setEnchantmentScanSetting(v) { world.setDynamicProperty(ENCHANTMENT_SCAN_PROPERTY, v); }
function getAdminOnlyAlerts() { return world.getDynamicProperty(ADMIN_ONLY_ALERTS_PROPERTY) ?? false; }
function setAdminOnlyAlerts(v) { world.setDynamicProperty(ADMIN_ONLY_ALERTS_PROPERTY, v); }
// Auto-ban: when on, each confident dupe incident bans the player at the next
// ban tier. Migrates from the old escalation settings (was it configured to ban?).
function getAutoBanSetting() {
    const v = world.getDynamicProperty(AUTO_BAN_PROPERTY);
    if (typeof v === "boolean") return v;
    const t = world.getDynamicProperty(ESCALATION_THRESHOLD_PROPERTY);
    const a = world.getDynamicProperty(ESCALATION_ACTION_PROPERTY);
    return typeof t === "number" && t > 0 && a === 2; // migrate: was configured to ban
}
function setAutoBanSetting(v) { world.setDynamicProperty(AUTO_BAN_PROPERTY, v); }

function getBanDaysTier1() { const v = world.getDynamicProperty(BAN_DAYS_TIER1_PROPERTY); return typeof v === "number" ? v : 1; }
function getBanDaysTier2() { const v = world.getDynamicProperty(BAN_DAYS_TIER2_PROPERTY); return typeof v === "number" ? v : 3; }

// Custom ban-tier list: index i = the ban length (days; 0 = permanent) for the
// (i+1)-th auto-ban. The last tier also applies to every offense beyond it. Up to
// MAX_BAN_TIERS tiers. Defaults to [1, 3, permanent], migrating any legacy tier
// values the admin previously set.
function normalizeTiers(arr) {
    return arr.slice(0, MAX_BAN_TIERS).map((n) => Math.max(0, Math.floor(Number(n) || 0)));
}
function getBanTiers() {
    try {
        const raw = world.getDynamicProperty(BAN_TIERS_PROPERTY);
        if (raw) { const a = JSON.parse(raw); if (Array.isArray(a) && a.length) return normalizeTiers(a); }
    } catch (e) {}
    return [getBanDaysTier1(), getBanDaysTier2(), 0]; // migrate / default
}
function saveBanTiers(arr) {
    const n = normalizeTiers(arr);
    try { world.setDynamicProperty(BAN_TIERS_PROPERTY, JSON.stringify(n.length ? n : [0])); } catch (e) {}
}
function banTiersSummary() {
    return getBanTiers().map((d, i) => `${i + 1}:${d <= 0 ? "perm" : d + "d"}`).join(" ");
}

// --- BAN LIST (Bedrock has no native /ban, so we keep our own and kick on join) ---
// Stored as { name: untilMs } where untilMs === 0 means permanent, otherwise an
// expiry timestamp. Migrates the old array format (all permanent).
function getBans() {
    try {
        const raw = world.getDynamicProperty(BANNED_PLAYERS_PROPERTY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) { const o = {}; for (const n of parsed) o[n] = 0; return o; }
        return parsed;
    } catch (e) { return {}; }
}
function saveBans(obj) {
    try { world.setDynamicProperty(BANNED_PLAYERS_PROPERTY, JSON.stringify(obj)); } catch (e) {}
}
// Drop expired temp bans; returns the live map.
function pruneExpiredBans() {
    const bans = getBans();
    let changed = false;
    const now = Date.now();
    for (const name in bans) {
        const u = bans[name];
        if (u !== 0 && now >= u) { delete bans[name]; changed = true; }
    }
    if (changed) saveBans(bans);
    return bans;
}
function isBanned(name) { const u = getBans()[name]; return u !== undefined && (u === 0 || Date.now() < u); }
function addBan(name, untilMs) { const b = getBans(); b[name] = untilMs; saveBans(b); }
function removeBan(name) { const b = getBans(); if (name in b) { delete b[name]; saveBans(b); return true; } return false; }

// Per-player count of how many times they've been auto-banned (drives the tier).
function getBanStrikes() {
    try { const raw = world.getDynamicProperty(BAN_STRIKES_PROPERTY); return raw ? JSON.parse(raw) : {}; }
    catch (e) { return {}; }
}
function saveBanStrikes(map) { try { world.setDynamicProperty(BAN_STRIKES_PROPERTY, JSON.stringify(map)); } catch (e) {} }
function incrementBanStrike(name) { const m = getBanStrikes(); const c = (m[name] || 0) + 1; m[name] = c; saveBanStrikes(m); return c; }
function resetBanStrike(name) { const m = getBanStrikes(); if (name in m) { delete m[name]; saveBanStrikes(m); } }

// Compute the ban expiry + label for a given strike number, using the custom
// tier list. Strikes beyond the list clamp to the last configured tier.
function banForStrike(strikes) {
    const tiers = getBanTiers();
    const idx = Math.min(Math.max(strikes, 1), tiers.length) - 1;
    const days = tiers[idx];
    if (!days || days <= 0) return { until: 0, label: "permanent" };
    return { until: Date.now() + days * DAY_MS, label: `${days} day${days !== 1 ? "s" : ""}` };
}
function formatRemaining(untilMs) {
    if (untilMs === 0) return "permanent";
    const ms = untilMs - Date.now();
    if (ms <= 0) return "expired";
    const d = Math.floor(ms / DAY_MS), h = Math.floor((ms % DAY_MS) / 3600000), m = Math.floor((ms % 3600000) / 60000);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
}

function kickPlayer(player, reason) {
    const cmd = `kick "${player.name}" ${reason}`;
    try { player.dimension.runCommand(cmd); }
    catch (e) { try { player.runCommand(cmd); } catch (e2) {} }
}

// Track which players have already had their one-time public warning.
function getWarned() {
    try { const raw = world.getDynamicProperty(WARNED_PROPERTY); return raw ? JSON.parse(raw) : {}; }
    catch (e) { return {}; }
}
function saveWarned(map) { try { world.setDynamicProperty(WARNED_PROPERTY, JSON.stringify(map)); } catch (e) {} }
function isWarned(name) { return !!getWarned()[name]; }
function markWarned(name) { const m = getWarned(); m[name] = true; saveWarned(m); }
function resetWarned(name) { const m = getWarned(); if (name in m) { delete m[name]; saveWarned(m); } }

// Called on each confident dupe detection. When auto-ban is on: the player's
// FIRST offense is a one-time public warning (no ban); every offense after that
// bans at their next ban tier (2nd -> tier1, 3rd -> tier2, ...). The isBanned
// guard stops one incident from advancing several tiers at once.
function checkAutoBan(player) {
    if (!getAutoBanSetting()) return;
    if (player.hasTag("admin")) return; // never auto-punish admins (e.g. while testing)
    if (isBanned(player.name)) return;   // already banned for this incident
    if (!isWarned(player.name)) {
        markWarned(player.name);
        world.sendMessage(`§l§e[Anticheat] §r§f${player.name}, I see that you have tried to dupe. Do it again and see what happens.`);
        return;
    }
    const strikes = incrementBanStrike(player.name);
    const { until, label } = banForStrike(strikes);
    addBan(player.name, until);
    recordRecentBan(player.name, label, null);
    // Public announcement (visible even if the kick can't fire, e.g. the world
    // owner on a single-player/LAN host, who cannot be kicked).
    const banMsg = `§l§e[Anticheat] §r§c${player.name} §fhas been §c§lBANNED §r§ffor repeat duping §7(${label})§f. Told you not to do it again.`;
    world.sendMessage(banMsg);
    sendWebhook(banMsg, "Auto-Ban");
    // Delay the kick a moment so any item removals made by this same detection
    // are persisted to the player's data first — otherwise they can rejoin still
    // holding the item and be banned again immediately.
    system.runTimeout(() => { try { kickPlayer(player, `Anticheat: banned (${label})`); } catch (e) {} }, 20);
}

// Enforce bans: a banned player is kicked as soon as they finish joining; expired
// temp bans are lifted automatically.
world.afterEvents.playerSpawn.subscribe((event) => {
    if (!event.initialSpawn) return;
    const player = event.player;
    if (player.hasTag("admin")) return; // safety: never lock an admin out
    const until = getBans()[player.name];
    if (until === undefined) return;
    if (until !== 0 && Date.now() >= until) { removeBan(player.name); return; }
    const remaining = formatRemaining(until);
    system.runTimeout(() => { try { kickPlayer(player, `Anticheat: you are banned (${remaining} remaining)`); } catch (e) {} }, 20);
});

// Remove the escalation flag from a player (by name) if they are online, so
// clearing their log gives them a clean slate.
function removeFlag(playerName) {
    for (const p of world.getPlayers()) {
        if (p.name === playerName) { try { p.removeTag(FLAGGED_TAG); } catch (e) {} }
    }
}

// --- COMMANDS ---
system.beforeEvents.startup.subscribe((init) => {
    console.warn("[Vinny's Anticheat] Startup event fired!");
    const registry = init.customCommandRegistry;

    registry.registerCommand(
        { name: "cheats:help", description: "List all Anticheat commands", permissionLevel: CommandPermissionLevel.Any },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            const isAdmin = player.hasTag("admin");
            system.run(() => {
                let msg = `§e[Anticheat] §lCommands§r\n`;
                msg += `\n§aToggles §7(requires operator):§r\n`;
                msg += `  §f/cheats:bundles §7- Toggle Bundle/Shulker Box blocking\n`;
                msg += `  §f/cheats:invcheck §7- Toggle Inventory Sync\n`;
                msg += `  §f/cheats:invremove §7- Toggle Inv Sync item removal (off = alert only)\n`;
                msg += `  §f/cheats:illegalitems §7- Toggle Illegal Item Detection\n`;
                msg += `  §f/cheats:bannedblocks §7- Toggle Banned Block Detection\n`;
                msg += `  §f/cheats:bedrock §7- Toggle Bedrock Break Protection\n`;
                msg += `  §f/cheats:minecart §7- Toggle Minecart Chest Dupe Detection\n`;
                msg += `  §f/cheats:piston §7- Toggle Piston Dupe Protection\n`;
                msg += `  §f/cheats:tnt §7- Toggle allowing TNT duping (default: not allowed)\n`;
                msg += `  §f/cheats:portal §7- Toggle Nether Portal Dupe Protection\n`;
                msg += `  §f/cheats:enchantscan §7- Toggle Impossible Enchantment Scanner\n`;
                msg += `  §f/cheats:alerts §7- Toggle Admin-Only Alerts\n`;
                msg += `  §f/cheats:autoban §7- Toggle auto-banning repeat dupers\n`;
                msg += `\n§aDiscord (Bedrock Relay):§r\n`;
                msg += `  §f/cheats:relaytest §7- Send test message to Discord via Bedrock Relay\n`;
                msg += `\n§aInfo:§r\n`;
                msg += `  §f/cheats:ui §7- Open the control panel (operators)\n`;
                msg += `  §f/cheats:status §7- View all toggle states\n`;
                msg += `  §f/cheats:admin <add/remove/list> [player] §7- Manage admins (operator)\n`;
                msg += `  §f/cheats:help §7- Show this list\n`;
                if (isAdmin) {
                    msg += `\n§aAdmin §7(requires admin tag):§r\n`;
                    msg += `  §f/cheats:viewlog §7- View the dupe log\n`;
                    msg += `  §f/cheats:history <player> §7- View a player's history\n`;
                    msg += `  §f/cheats:tp <player> §7- Teleport to a player's last offense\n`;
                    msg += `  §f/cheats:inv <player> §7- Inspect a player's inventory\n`;
                    msg += `  §f/cheats:bring <player> §7- Teleport a player to you\n`;
                    msg += `  §f/cheats:goto <player> §7- Teleport yourself to a player\n`;
                    msg += `  §f/cheats:freeze <player> §7- Freeze a player in place\n`;
                    msg += `  §f/cheats:unfreeze <player> §7- Unfreeze a player\n`;
                    msg += `  §f/cheats:frozen §7- List frozen players\n`;
                    msg += `  §f/cheats:clearlog [player] §7- Clear the dupe log\n`;
                    msg += `  §f/cheats:banlist §7- View banned players\n`;
                    msg += `  §f/cheats:ban <player> [days] §7- Ban a player (perm if no days)\n`;
                    msg += `  §f/cheats:unban <player> §7- Unban a player\n`;
                    msg += `  §f/cheats:whitelist <add/remove/list> [item] §7- Manage whitelist\n`;
                    msg += `  §f/cheats:whitelisthand §7- Whitelist item in hand\n`;
                }
                player.sendMessage(msg);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:status", description: "View all toggle states", permissionLevel: CommandPermissionLevel.Any },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                player.sendMessage(
                    `§e[Anticheat] Status:§r\n` +
                    `  Bundle/Shulker Box Blocking: ${getBundleBlockingSetting() ? "§aENABLED" : "§cDISABLED"}§r\n` +
                    `  Inventory Sync: ${getInventorySyncSetting() ? `§aENABLED §7(${getInventorySyncRemoveSetting() ? "removes items" : "alert only"})` : "§cDISABLED"}§r\n` +
                    `  Illegal Item Detection: ${getIllegalItemsSetting() ? "§aENABLED" : "§cDISABLED"}§r\n` +
                    `  Banned Block Detection: ${getBannedBlocksSetting() ? "§aENABLED" : "§cDISABLED"}§r\n` +
                    `  Bedrock Break Protection: ${getBedrockProtectionSetting() ? "§aENABLED" : "§cDISABLED"}§r\n` +
                    `  Minecart Chest Dupe Detection: ${getMinecartProtectionSetting() ? "§aENABLED" : "§cDISABLED"}§r\n` +
                    `  Piston Dupe Protection: ${getPistonProtectionSetting() ? "§aENABLED" : "§cDISABLED"}§r\n` +
                    `  TNT Duping: ${getAllowTntDupeSetting() ? "§eALLOWED" : "§aNOT ALLOWED"}§r\n` +
                    `  Nether Portal Dupe Protection: ${getPortalProtectionSetting() ? "§aENABLED" : "§cDISABLED"}§r\n` +
                    `  Impossible Enchantment Scanner: ${getEnchantmentScanSetting() ? "§aENABLED" : "§cDISABLED"}§r\n` +
                    `  Admin-Only Alerts: ${getAdminOnlyAlerts() ? "§aENABLED" : "§cDISABLED"}§r\n` +
                    `  Auto-Ban Repeat Dupers: ${getAutoBanSetting() ? "§aENABLED" : "§cDISABLED"}§r\n` +
                    (getAutoBanSetting() ? `  §7Ban tiers (per offense): ${banTiersSummary()}§r\n` : "") +
                    `  Discord: §7alerts sent as script event §fdiscord:message §7(needs Bedrock Relay installed)`
                );
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:bundles", description: "Toggle Bundle/Shulker Box blocking", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getBundleBlockingSetting(); setBundleBlockingSetting(v); player.sendMessage(`§e[Anticheat]§r Bundle/Shulker Blocking: ${v ? "§aENABLED" : "§cDISABLED"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:invcheck", description: "Toggle Inventory Sync", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getInventorySyncSetting(); setInventorySyncSetting(v); player.sendMessage(`§e[Anticheat]§r Inventory Sync: ${v ? "§aENABLED" : "§cDISABLED"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:invremove", description: "Toggle whether Inventory Sync removes items (off = alert only)", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getInventorySyncRemoveSetting(); setInventorySyncRemoveSetting(v); player.sendMessage(`§e[Anticheat]§r Inv Sync Item Removal: ${v ? "§aENABLED" : "§calert only"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:illegalitems", description: "Toggle Illegal Item Detection", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getIllegalItemsSetting(); setIllegalItemsSetting(v); player.sendMessage(`§e[Anticheat]§r Illegal Item Detection: ${v ? "§aENABLED" : "§cDISABLED"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:bannedblocks", description: "Toggle Banned Block Detection", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getBannedBlocksSetting(); setBannedBlocksSetting(v); player.sendMessage(`§e[Anticheat]§r Banned Block Detection: ${v ? "§aENABLED" : "§cDISABLED"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:bedrock", description: "Toggle Bedrock Break Protection", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getBedrockProtectionSetting(); setBedrockProtectionSetting(v); player.sendMessage(`§e[Anticheat]§r Bedrock Break Protection: ${v ? "§aENABLED" : "§cDISABLED"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:minecart", description: "Toggle Minecart Chest Dupe Detection", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getMinecartProtectionSetting(); setMinecartProtectionSetting(v); player.sendMessage(`§e[Anticheat]§r Minecart Dupe Detection: ${v ? "§aENABLED" : "§cDISABLED"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:piston", description: "Toggle Piston Dupe Protection", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getPistonProtectionSetting(); setPistonProtectionSetting(v); player.sendMessage(`§e[Anticheat]§r Piston Dupe Protection: ${v ? "§aENABLED" : "§cDISABLED"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:tnt", description: "Toggle allowing TNT duping (default: not allowed)", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getAllowTntDupeSetting(); setAllowTntDupeSetting(v); player.sendMessage(`§e[Anticheat]§r TNT Duping: ${v ? "§eALLOWED" : "§aNOT ALLOWED §7(duped TNT is removed)"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:portal", description: "Toggle Nether Portal Dupe Protection", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getPortalProtectionSetting(); setPortalProtectionSetting(v); player.sendMessage(`§e[Anticheat]§r Nether Portal Dupe Protection: ${v ? "§aENABLED" : "§cDISABLED"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:enchantscan", description: "Toggle Impossible Enchantment Scanner", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getEnchantmentScanSetting(); setEnchantmentScanSetting(v); player.sendMessage(`§e[Anticheat]§r Impossible Enchantment Scanner: ${v ? "§aENABLED" : "§cDISABLED"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:relaytest", description: "Send test message via Bedrock Relay to Discord", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                sendWebhook("§e[Anticheat]§r Test message from Vinny's Anticheat!", "Bedrock Relay Test");
                player.sendMessage("§e[Anticheat]§r Test message sent via Bedrock Relay.");
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:alerts", description: "Toggle admin-only alerts", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => { const v = !getAdminOnlyAlerts(); setAdminOnlyAlerts(v); player.sendMessage(`§e[Anticheat]§r Admin-Only Alerts: ${v ? "§aENABLED" : "§cDISABLED"}`); });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:autoban", description: "Toggle auto-banning repeat dupers (uses ban tiers)", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                const v = !getAutoBanSetting();
                setAutoBanSetting(v);
                player.sendMessage(`§e[Anticheat]§r Auto-Ban Repeat Dupers: ${v ? `§aENABLED §7(tiers: ${banTiersSummary()})` : "§cDISABLED"}`);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:viewlog", description: "View the dupe log (requires admin tag)", permissionLevel: CommandPermissionLevel.Any },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const entries = getDupeLogEntries();
                if (entries.length === 0) { player.sendMessage(`§e[Anticheat]§r Dupe log is empty.`); return; }
                let msg = `§e[Anticheat] §lDupe Log§r §7(${entries.length} player${entries.length !== 1 ? "s" : ""})§r\n`;
                for (const entry of entries) msg += `  §c${entry.name}§r — §f${entry.count} attempt${entry.count !== 1 ? "s" : ""}§r\n`;
                msg += `\n§7Use /cheats:history <name> for details.`;
                player.sendMessage(msg);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:history", description: "View a player's dupe history (requires admin tag)", permissionLevel: CommandPermissionLevel.Any,
          mandatoryParameters: [{ name: "playerName", type: CustomCommandParamType.String }] },
        (origin, playerName) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const history = getDupeHistory();
                const playerHistory = history[playerName];
                const objective = world.scoreboard.getObjective(DUPE_LOG_OBJECTIVE);
                let totalCount = 0;
                if (objective) { try { totalCount = objective.getScore(playerName) ?? 0; } catch (e) {} }
                if (!playerHistory || playerHistory.length === 0) { player.sendMessage(`§e[Anticheat]§r No history found for §c${playerName}§r.`); return; }
                let msg = `§e[Anticheat] §lHistory for §c${playerName}§r §7(${totalCount} total)§r\n`;
                for (const h of playerHistory) msg += `\n  §e${h.timestamp}§r\n  §fType: ${h.type}§r\n  §fDimension: ${h.dimension}§r\n`;
                player.sendMessage(msg);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:clearlog", description: "Clear the dupe log (requires admin tag)", permissionLevel: CommandPermissionLevel.Any,
          optionalParameters: [{ name: "playerName", type: CustomCommandParamType.String }] },
        (origin, playerName) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                if (playerName) {
                    clearDupeLogEntry(playerName);
                    clearDupeHistoryEntry(playerName);
                    player.sendMessage(`§e[Anticheat]§r Cleared log for §c${playerName}§r.`);
                } else {
                    clearDupeLog();
                    clearDupeHistoryAll();
                    player.sendMessage(`§e[Anticheat]§r Dupe log §acleared§r.`);
                }
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:inv", description: "Inspect a player's inventory (requires admin tag)", permissionLevel: CommandPermissionLevel.Any,
          mandatoryParameters: [{ name: "playerName", type: CustomCommandParamType.String }] },
        (origin, playerName) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const name = (playerName || "").trim();
                let target = null;
                for (const p of world.getPlayers()) { if (p.name === name) { target = p; break; } }
                if (!target) { player.sendMessage(`§e[Anticheat]§c Player §f${name}§c not found (must be online).`); return; }
                player.sendMessage(`§e[Anticheat] §lInventory: §f${name}§r\n` + describeInventory(target).join("\n"));
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:bring", description: "Teleport a player to you (requires admin tag)", permissionLevel: CommandPermissionLevel.Any,
          mandatoryParameters: [{ name: "playerName", type: CustomCommandParamType.String }] },
        (origin, playerName) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const name = (playerName || "").trim();
                let target = null;
                for (const p of world.getPlayers()) { if (p.name === name) { target = p; break; } }
                if (!target) { player.sendMessage(`§e[Anticheat]§c Player §f${name}§c not found (must be online).`); return; }
                bringPlayer(player, target);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:goto", description: "Teleport yourself to a player (requires admin tag)", permissionLevel: CommandPermissionLevel.Any,
          mandatoryParameters: [{ name: "playerName", type: CustomCommandParamType.String }] },
        (origin, playerName) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const name = (playerName || "").trim();
                let target = null;
                for (const p of world.getPlayers()) { if (p.name === name) { target = p; break; } }
                if (!target) { player.sendMessage(`§e[Anticheat]§c Player §f${name}§c not found (must be online).`); return; }
                gotoPlayer(player, target);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:freeze", description: "Freeze a player in place (requires admin tag)", permissionLevel: CommandPermissionLevel.Any,
          mandatoryParameters: [{ name: "playerName", type: CustomCommandParamType.String }] },
        (origin, playerName) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const name = (playerName || "").trim();
                if (!name) { player.sendMessage(`§e[Anticheat]§c Please specify a player name.`); return; }
                let target = null;
                for (const p of world.getPlayers()) { if (p.name === name) { target = p; break; } }
                if (!target) { player.sendMessage(`§e[Anticheat]§c Player §f${name}§c not found (must be online).`); return; }
                if (target.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c You cannot freeze an admin.`); return; }
                if (isFrozen(name)) { player.sendMessage(`§e[Anticheat]§r §f${name}§r is already frozen.`); return; }
                freezePlayer(target);
                player.sendMessage(`§e[Anticheat]§r §c${name}§r has been §cfrozen§r.`);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:unfreeze", description: "Unfreeze a player (requires admin tag)", permissionLevel: CommandPermissionLevel.Any,
          mandatoryParameters: [{ name: "playerName", type: CustomCommandParamType.String }] },
        (origin, playerName) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const name = (playerName || "").trim();
                if (!name) { player.sendMessage(`§e[Anticheat]§c Please specify a player name.`); return; }
                if (unfreezePlayer(name)) player.sendMessage(`§e[Anticheat]§r §a${name}§r has been §aunfrozen§r.`);
                else player.sendMessage(`§e[Anticheat]§r §f${name}§r is not frozen.`);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:frozen", description: "List frozen players (requires admin tag)", permissionLevel: CommandPermissionLevel.Any },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const list = getFrozen();
                if (list.length === 0) { player.sendMessage(`§e[Anticheat]§r No players are frozen.`); return; }
                let msg = `§e[Anticheat] §lFrozen Players§r §7(${list.length})§r\n`;
                for (const n of list) msg += `  §c${n}\n`;
                msg += `\n§7Use /cheats:unfreeze <name> to release.`;
                player.sendMessage(msg);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:banlist", description: "View banned players (requires admin tag)", permissionLevel: CommandPermissionLevel.Any },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const bans = pruneExpiredBans();
                const names = Object.keys(bans);
                if (names.length === 0) { player.sendMessage(`§e[Anticheat]§r No players are banned.`); return; }
                let msg = `§e[Anticheat] §lBanned Players§r §7(${names.length})§r\n`;
                for (const n of names) msg += `  §c${n}§r — §f${formatRemaining(bans[n])}§r\n`;
                msg += `\n§7Use /cheats:unban <name> to lift a ban.`;
                player.sendMessage(msg);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:ban", description: "Ban a player, optionally for N days (requires admin tag)", permissionLevel: CommandPermissionLevel.Any,
          mandatoryParameters: [{ name: "playerName", type: CustomCommandParamType.String }],
          optionalParameters: [{ name: "days", type: CustomCommandParamType.Integer }] },
        (origin, playerName, days) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const name = (playerName || "").trim();
                if (!name) { player.sendMessage(`§e[Anticheat]§c Please specify a player name.`); return; }
                let target = null;
                for (const p of world.getPlayers()) { if (p.name === name) { target = p; break; } }
                if (target && target.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c You cannot ban an admin.`); return; }
                const d = (typeof days === "number" && days > 0) ? Math.floor(days) : 0;
                const until = d > 0 ? Date.now() + d * DAY_MS : 0;
                const label = d > 0 ? `${d} day${d !== 1 ? "s" : ""}` : "permanent";
                addBan(name, until);
                recordRecentBan(name, label, player.name);
                if (target) kickPlayer(target, `Anticheat: you are banned (${label})`);
                // Public announcement to chat (like auto-ban does)
                const banMsg = `§l§e[Anticheat] §r§c${name} §fhas been §c§lBANNED §r§fby admin §e${player.name}§f §7(${label})§f.`;
                world.sendMessage(banMsg);
                sendWebhook(banMsg, "Manual Ban");
                player.sendMessage(`§e[Anticheat]§r §c${name}§r has been §cbanned §f(${label})§r${target ? " and kicked" : " (will be kicked on join)"}.`);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:unban", description: "Unban a player (requires admin tag)", permissionLevel: CommandPermissionLevel.Any,
          mandatoryParameters: [{ name: "playerName", type: CustomCommandParamType.String }] },
        (origin, playerName) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const name = (playerName || "").trim();
                if (!name) { player.sendMessage(`§e[Anticheat]§c Please specify a player name.`); return; }
                if (removeBan(name)) player.sendMessage(`§e[Anticheat]§r §a${name}§r has been §aunbanned§r.`);
                else player.sendMessage(`§e[Anticheat]§r §c${name}§r is not banned.`);
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:admin", description: "Manage anticheat admins (requires operator)", permissionLevel: CommandPermissionLevel.GameDirectors,
          mandatoryParameters: [{ name: "action", type: CustomCommandParamType.String }],
          optionalParameters: [{ name: "playerName", type: CustomCommandParamType.String }] },
        (origin, action, playerName) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                const act = (action || "").toLowerCase();
                if (act === "list") {
                    const admins = world.getPlayers().filter((p) => p.hasTag("admin")).map((p) => p.name);
                    if (admins.length === 0) { player.sendMessage(`§e[Anticheat]§r No online players have the admin tag.`); return; }
                    let msg = `§e[Anticheat] §lAdmins online§r §7(${admins.length})§r\n`;
                    for (const n of admins) msg += `  §a${n}\n`;
                    player.sendMessage(msg);
                    return;
                }
                const name = (playerName || "").trim();
                if (!name) { player.sendMessage(`§e[Anticheat]§c Please specify a player name.`); return; }
                let target = null;
                for (const p of world.getPlayers()) { if (p.name === name) { target = p; break; } }
                if (!target) { player.sendMessage(`§e[Anticheat]§c Player §f${name}§c not found (must be online).`); return; }
                if (act === "add") {
                    if (target.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§r §a${name}§r is already an admin.`); return; }
                    target.addTag("admin");
                    player.sendMessage(`§e[Anticheat]§r §a${name}§r is now an admin.`);
                    target.sendMessage(`§e[Anticheat]§r You have been made an anticheat §aadmin§r.`);
                } else if (act === "remove") {
                    if (!target.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§r §f${name}§r is not an admin.`); return; }
                    target.removeTag("admin");
                    player.sendMessage(`§e[Anticheat]§r §c${name}§r is no longer an admin.`);
                } else {
                    player.sendMessage(`§e[Anticheat]§c Unknown action. Use: add, remove, or list`);
                }
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:tp", description: "Teleport to a player's last dupe location (requires admin tag)", permissionLevel: CommandPermissionLevel.Any,
          mandatoryParameters: [{ name: "playerName", type: CustomCommandParamType.String }] },
        (origin, playerName) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission.`); return; }
                const name = (playerName || "").trim();
                if (!name) { player.sendMessage(`§e[Anticheat]§c Please specify a player name.`); return; }
                const loc = getLastOffenses()[name];
                if (!loc) { player.sendMessage(`§e[Anticheat]§r No recorded offense location for §c${name}§r.`); return; }
                try {
                    player.teleport({ x: loc.x + 0.5, y: loc.y, z: loc.z + 0.5 }, { dimension: world.getDimension(loc.dim) });
                    player.sendMessage(`§e[Anticheat]§r Teleported to §c${name}§r's last offense §7(${loc.x}, ${loc.y}, ${loc.z} in ${loc.dim.replace("minecraft:", "")})§r.`);
                } catch (e) { player.sendMessage(`§e[Anticheat]§c Teleport failed: ${e}`); }
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:whitelist", description: "Manage the item whitelist (requires admin tag)", permissionLevel: CommandPermissionLevel.GameDirectors,
          mandatoryParameters: [{ name: "action", type: CustomCommandParamType.String }],
          optionalParameters: [{ name: "itemId", type: CustomCommandParamType.String }] },
        (origin, action, itemId) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                const act = action?.toLowerCase();
                if (act === "list") {
                    const list = getItemWhitelist();
                    if (list.length === 0) { player.sendMessage(`§e[Anticheat]§r Whitelist is empty.`); return; }
                    let msg = `§e[Anticheat] §lWhitelist§r\n`;
                    for (const item of list) msg += `  §f${item}\n`;
                    player.sendMessage(msg);
                    return;
                }
                if (!itemId) { player.sendMessage(`§e[Anticheat]§c Please specify an item ID.`); return; }
                const normalized = itemId.startsWith("minecraft:") ? itemId : `minecraft:${itemId}`;
                const list = getItemWhitelist();
                if (act === "add") {
                    if (list.includes(normalized)) { player.sendMessage(`§e[Anticheat]§r Already whitelisted.`); return; }
                    list.push(normalized); saveItemWhitelist(list);
                    player.sendMessage(`§e[Anticheat]§r §a${normalized}§r added to whitelist.`);
                } else if (act === "remove") {
                    const index = list.indexOf(normalized);
                    if (index === -1) { player.sendMessage(`§e[Anticheat]§r Not on whitelist.`); return; }
                    list.splice(index, 1); saveItemWhitelist(list);
                    player.sendMessage(`§e[Anticheat]§r §c${normalized}§r removed from whitelist.`);
                } else {
                    player.sendMessage(`§e[Anticheat]§c Unknown action. Use: add, remove, or list`);
                }
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:whitelisthand", description: "Whitelist the item in your hand", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            system.run(() => {
                try {
                    const equippable = player.getComponent("equippable");
                    const item = equippable?.getEquipment("Mainhand");
                    if (!item) { player.sendMessage(`§e[Anticheat]§c You are not holding any item.`); return; }
                    const normalized = item.typeId.startsWith("minecraft:") ? item.typeId : `minecraft:${item.typeId}`;
                    const list = getItemWhitelist();
                    if (list.includes(normalized)) { player.sendMessage(`§e[Anticheat]§r Already whitelisted.`); return; }
                    list.push(normalized); saveItemWhitelist(list);
                    player.sendMessage(`§e[Anticheat]§r §a${normalized}§r added to whitelist.`);
                } catch (e) { player.sendMessage(`§e[Anticheat]§c Error: ${e}`); }
            });
            return { status: 0 };
        }
    );

    registry.registerCommand(
        { name: "cheats:ui", description: "Open the Anticheat control panel (requires admin tag)", permissionLevel: CommandPermissionLevel.GameDirectors },
        (origin) => {
            const player = origin.sourceEntity;
            if (!player || player.typeId !== "minecraft:player") return { status: 0 };
            // Forms cannot be shown from the read-only command context, so defer
            // to the next tick. openMainMenu retries past the initial "UserBusy".
            system.run(() => {
                // Operator level alone is not enough — the panel is admin-tag gated.
                if (!player.hasTag("admin")) { player.sendMessage(`§e[Anticheat]§c No permission. (requires admin tag)`); return; }
                openMainMenu(player).catch((e) => console.warn(`[Anticheat] UI error: ${e}`));
            });
            return { status: 0 };
        }
    );
});

// --- UI CONTROL PANEL ---
// Opening a form right after a command sometimes returns UserBusy (the chat is
// still closing). Retry a few times before giving up.
async function showForm(player, form) {
    for (let attempt = 0; attempt < 20; attempt++) {
        const response = await form.show(player);
        if (response.canceled && response.cancelationReason === FormCancelationReason.UserBusy) {
            await system.waitTicks(10);
            continue;
        }
        return response;
    }
    return undefined;
}

async function openMainMenu(player) {
    const isAdmin = player.hasTag("admin");
    const form = new ActionFormData()
        .title("Vinny's Anticheat")
        .body("Select an option:");
    const actions = [];
    form.button("Settings & Toggles");
    actions.push(openTogglesMenu);
    if (isAdmin) {
        form.button("Dupe Log");        actions.push(openDupeLogMenu);
        form.button("Player History");  actions.push(openHistoryPrompt);
        form.button("Clear Log");       actions.push(openClearLogMenu);
        form.button("Whitelist");       actions.push(openWhitelistMenu);
        form.button("Bans");            actions.push(openBansMenu);
        form.button("Freeze Players");  actions.push(openFreezeMenu);
        form.button("Players");         actions.push(openPlayersMenu);
    }
    const res = await showForm(player, form);
    if (!res || res.canceled) return;
    const handler = actions[res.selection];
    if (handler) await handler(player);
}

async function openTogglesMenu(player) {
    const form = new ModalFormData()
        .title("Settings")
        .toggle("Bundle/Shulker Box Blocking", { defaultValue: getBundleBlockingSetting() })
        .toggle("Inventory Sync", { defaultValue: getInventorySyncSetting() })
        .toggle("Inv Sync: Remove Items (off = alert only)", { defaultValue: getInventorySyncRemoveSetting() })
        .toggle("Illegal Item Detection", { defaultValue: getIllegalItemsSetting() })
        .toggle("Banned Block Detection", { defaultValue: getBannedBlocksSetting() })
        .toggle("Bedrock Break Protection", { defaultValue: getBedrockProtectionSetting() })
        .toggle("Minecart Chest Dupe Detection", { defaultValue: getMinecartProtectionSetting() })
        .toggle("Piston Dupe Protection", { defaultValue: getPistonProtectionSetting() })
        .toggle("Allow TNT Duping (off = duped TNT removed)", { defaultValue: getAllowTntDupeSetting() })
        .toggle("Nether Portal Dupe Protection", { defaultValue: getPortalProtectionSetting() })
        .toggle("Impossible Enchantment Scanner", { defaultValue: getEnchantmentScanSetting() })
        .toggle("Admin-Only Alerts", { defaultValue: getAdminOnlyAlerts() })
        .toggle("Auto-ban repeat dupers (uses ban tiers)", { defaultValue: getAutoBanSetting() });
    const res = await showForm(player, form);
    if (!res || res.canceled) return;
    const v = res.formValues;
    setBundleBlockingSetting(!!v[0]);
    setInventorySyncSetting(!!v[1]);
    setInventorySyncRemoveSetting(!!v[2]);
    setIllegalItemsSetting(!!v[3]);
    setBannedBlocksSetting(!!v[4]);
    setBedrockProtectionSetting(!!v[5]);
    setMinecartProtectionSetting(!!v[6]);
    setPistonProtectionSetting(!!v[7]);
    setAllowTntDupeSetting(!!v[8]);
    setPortalProtectionSetting(!!v[9]);
    setEnchantmentScanSetting(!!v[10]);
    setAdminOnlyAlerts(!!v[11]);
    setAutoBanSetting(!!v[12]);
    player.sendMessage("§e[Anticheat]§r Settings updated.");
}

async function openDupeLogMenu(player) {
    const entries = getDupeLogEntries();
    const form = new ActionFormData().title("Dupe Log");
    if (entries.length === 0) {
        form.body("The dupe log is empty.").button("Back");
        const r = await showForm(player, form);
        if (r && !r.canceled) await openMainMenu(player);
        return;
    }
    form.body(`${entries.length} player(s) logged. Select one to view history.`);
    for (const e of entries) form.button(`${e.name}\n§7${e.count} attempt${e.count !== 1 ? "s" : ""}`);
    const res = await showForm(player, form);
    if (!res || res.canceled) return;
    const chosen = entries[res.selection];
    if (chosen) await showPlayerHistory(player, chosen.name);
}

async function showPlayerHistory(player, name) {
    const history = getDupeHistory()[name];
    const objective = world.scoreboard.getObjective(DUPE_LOG_OBJECTIVE);
    let total = 0;
    if (objective) { try { total = objective.getScore(name) ?? 0; } catch (e) {} }
    let body;
    if (!history || history.length === 0) {
        body = `No history found for ${name}.`;
    } else {
        body = `§7Total attempts: ${total}§r\n`;
        for (const h of history) body += `\n§e${h.timestamp}§r\n§fType: ${h.type}§r\n§fDimension: ${h.dimension}§r\n`;
    }
    const loc = getLastOffenses()[name];
    const form = new ActionFormData().title(`History: ${name}`).body(body);
    if (loc) form.button(`Teleport to last offense\n§7${loc.x}, ${loc.y}, ${loc.z}`);
    form.button("Back");
    const r = await showForm(player, form);
    if (!r || r.canceled) return;
    if (loc && r.selection === 0) {
        try {
            player.teleport({ x: loc.x + 0.5, y: loc.y, z: loc.z + 0.5 }, { dimension: world.getDimension(loc.dim) });
            player.sendMessage(`§e[Anticheat]§r Teleported to §c${name}§r's last offense §7(${loc.x}, ${loc.y}, ${loc.z})§r.`);
        } catch (e) { player.sendMessage(`§e[Anticheat]§c Teleport failed: ${e}`); }
        return;
    }
    await openMainMenu(player);
}

async function openHistoryPrompt(player) {
    const form = new ModalFormData().title("Player History").textField("Player name", "Enter exact name");
    const res = await showForm(player, form);
    if (!res || res.canceled) return;
    const name = (res.formValues[0] || "").trim();
    if (!name) { player.sendMessage("§e[Anticheat]§c No name entered."); return; }
    await showPlayerHistory(player, name);
}

async function openClearLogMenu(player) {
    const form = new ActionFormData()
        .title("Clear Dupe Log")
        .body("Choose what to clear:")
        .button("Clear ALL")
        .button("Clear a specific player")
        .button("Back");
    const res = await showForm(player, form);
    if (!res || res.canceled) return;
    if (res.selection === 0) {
        const confirm = new MessageFormData()
            .title("Confirm")
            .body("Clear the ENTIRE dupe log? This cannot be undone.")
            .button1("Cancel")
            .button2("Clear ALL");
        const c = await showForm(player, confirm);
        if (c && !c.canceled && c.selection === 1) {
            clearDupeLog(); clearDupeHistoryAll();
            player.sendMessage("§e[Anticheat]§r Dupe log §acleared§r.");
        }
    } else if (res.selection === 1) {
        const modal = new ModalFormData().title("Clear Player").textField("Player name", "Enter exact name");
        const m = await showForm(player, modal);
        if (m && !m.canceled) {
            const name = (m.formValues[0] || "").trim();
            if (!name) { player.sendMessage("§e[Anticheat]§c No name entered."); return; }
            clearDupeLogEntry(name); clearDupeHistoryEntry(name);
            player.sendMessage(`§e[Anticheat]§r Cleared log for §c${name}§r.`);
        }
    } else {
        await openMainMenu(player);
    }
}

async function openWhitelistMenu(player) {
    const list = getItemWhitelist();
    const form = new ActionFormData()
        .title("Item Whitelist")
        .body(list.length ? `${list.length} item(s) whitelisted.` : "Whitelist is empty.")
        .button("View List")
        .button("Add by ID")
        .button("Add Item in Hand")
        .button("Remove Item")
        .button("Back");
    const res = await showForm(player, form);
    if (!res || res.canceled) return;
    switch (res.selection) {
        case 0: {
            const body = list.length ? list.map((i) => `§f${i}`).join("\n") : "Whitelist is empty.";
            const f = new ActionFormData().title("Whitelist").body(body).button("Back");
            const r = await showForm(player, f);
            if (r && !r.canceled) await openWhitelistMenu(player);
            break;
        }
        case 1: {
            const modal = new ModalFormData().title("Add to Whitelist").textField("Item ID", "e.g. diamond or minecraft:diamond");
            const m = await showForm(player, modal);
            if (m && !m.canceled) {
                const raw = (m.formValues[0] || "").trim();
                if (!raw) { player.sendMessage("§e[Anticheat]§c No item ID entered."); break; }
                const normalized = raw.startsWith("minecraft:") ? raw : `minecraft:${raw}`;
                const l = getItemWhitelist();
                if (l.includes(normalized)) player.sendMessage("§e[Anticheat]§r Already whitelisted.");
                else { l.push(normalized); saveItemWhitelist(l); player.sendMessage(`§e[Anticheat]§r §a${normalized}§r added.`); }
            }
            break;
        }
        case 2: {
            try {
                const item = player.getComponent("equippable")?.getEquipment("Mainhand");
                if (!item) { player.sendMessage("§e[Anticheat]§c You are not holding any item."); break; }
                const normalized = item.typeId.startsWith("minecraft:") ? item.typeId : `minecraft:${item.typeId}`;
                const l = getItemWhitelist();
                if (l.includes(normalized)) player.sendMessage("§e[Anticheat]§r Already whitelisted.");
                else { l.push(normalized); saveItemWhitelist(l); player.sendMessage(`§e[Anticheat]§r §a${normalized}§r added.`); }
            } catch (e) { player.sendMessage(`§e[Anticheat]§c Error: ${e}`); }
            break;
        }
        case 3: {
            if (list.length === 0) { player.sendMessage("§e[Anticheat]§r Whitelist is empty."); break; }
            const modal = new ModalFormData().title("Remove from Whitelist").dropdown("Select item", list, { defaultValueIndex: 0 });
            const m = await showForm(player, modal);
            if (m && !m.canceled) {
                const target = list[m.formValues[0]];
                const l = getItemWhitelist();
                const i = l.indexOf(target);
                if (i !== -1) { l.splice(i, 1); saveItemWhitelist(l); player.sendMessage(`§e[Anticheat]§r §c${target}§r removed.`); }
            }
            break;
        }
        default:
            await openMainMenu(player);
    }
}

async function openBansMenu(player) {
    const bans = pruneExpiredBans();
    const names = Object.keys(bans);
    const form = new ActionFormData()
        .title("Banned Players")
        .body(
            (names.length ? `${names.length} player(s) banned.` : "No players are banned.") +
            `\n\n§7Auto-ban tiers (per offense): ${banTiersSummary()}`
        )
        .button("View / Unban")
        .button("Ban a Player")
        .button("Ban Durations")
        .button("Back");
    const res = await showForm(player, form);
    if (!res || res.canceled) return;
    switch (res.selection) {
        case 0: {
            if (names.length === 0) { player.sendMessage("§e[Anticheat]§r No players are banned."); break; }
            const labels = names.map((n) => `${n} §7(${formatRemaining(bans[n])})`);
            const modal = new ModalFormData()
                .title("Unban Player")
                .dropdown("Select player to unban", labels, { defaultValueIndex: 0 });
            const m = await showForm(player, modal);
            if (m && !m.canceled) {
                const name = names[m.formValues[0]];
                if (name && removeBan(name)) player.sendMessage(`§e[Anticheat]§r §a${name}§r has been §aunbanned§r.`);
            }
            break;
        }
        case 1: {
            const modal = new ModalFormData()
                .title("Ban a Player")
                .textField("Player name", "Exact name")
                .slider("Days (0 = permanent)", 0, 60, { defaultValue: 0 });
            const m = await showForm(player, modal);
            if (m && !m.canceled) {
                const name = (m.formValues[0] || "").trim();
                if (!name) { player.sendMessage("§e[Anticheat]§c No name entered."); break; }
                let target = null;
                for (const p of world.getPlayers()) { if (p.name === name) { target = p; break; } }
                if (target && target.hasTag("admin")) { player.sendMessage("§e[Anticheat]§c You cannot ban an admin."); break; }
                const d = Math.floor(m.formValues[1] ?? 0);
                const until = d > 0 ? Date.now() + d * DAY_MS : 0;
                const label = d > 0 ? `${d} day${d !== 1 ? "s" : ""}` : "permanent";
                addBan(name, until);
                recordRecentBan(name, label, player.name);
                if (target) kickPlayer(target, `Anticheat: you are banned (${label})`);
                player.sendMessage(`§e[Anticheat]§r §c${name}§r has been §cbanned §f(${label})§r${target ? " and kicked" : " (will be kicked on join)"}.`);
            }
            break;
        }
        case 2: {
            await openBanDurationsMenu(player);
            return;
        }
        default:
            await openMainMenu(player);
    }
}

// Editable list of per-offense ban lengths (up to MAX_BAN_TIERS). Tap a tier to
// set its days, add a tier, or remove the last one.
async function openBanDurationsMenu(player) {
    const tiers = getBanTiers();
    const form = new ActionFormData()
        .title("Ban Durations")
        .body("Ban length for each repeat offense. The last tier also applies to every further offense.\n\n" +
            tiers.map((d, i) => `§eAttempt ${i + 1}:§r ${d <= 0 ? "permanent" : d + " day" + (d !== 1 ? "s" : "")}`).join("\n"));
    const actions = [];
    tiers.forEach((d, i) => {
        form.button(`Edit Attempt ${i + 1}\n§7${d <= 0 ? "permanent" : d + "d"}`);
        actions.push({ type: "edit", index: i });
    });
    if (tiers.length < MAX_BAN_TIERS) { form.button("§2+ Add attempt tier"); actions.push({ type: "add" }); }
    if (tiers.length > 1) { form.button("§4- Remove last tier"); actions.push({ type: "remove" }); }
    form.button("Back"); actions.push({ type: "back" });

    const res = await showForm(player, form);
    if (!res || res.canceled) return;
    const a = actions[res.selection];
    if (!a || a.type === "back") { await openBansMenu(player); return; }
    if (a.type === "add") {
        const t = getBanTiers(); if (t.length < MAX_BAN_TIERS) { t.push(0); saveBanTiers(t); }
        await openBanDurationsMenu(player); return;
    }
    if (a.type === "remove") {
        const t = getBanTiers(); if (t.length > 1) { t.pop(); saveBanTiers(t); }
        await openBanDurationsMenu(player); return;
    }
    if (a.type === "edit") {
        const cur = getBanTiers()[a.index] ?? 0;
        const modal = new ModalFormData()
            .title(`Attempt ${a.index + 1} ban length`)
            .slider("Days (0 = permanent)", 0, 365, { defaultValue: cur });
        const m = await showForm(player, modal);
        if (m && !m.canceled) {
            const t = getBanTiers();
            t[a.index] = Math.floor(m.formValues[0] ?? 0);
            saveBanTiers(t);
        }
        await openBanDurationsMenu(player); return;
    }
}

async function openFreezeMenu(player) {
    const frozen = getFrozen();
    const online = world.getPlayers().filter((p) => !p.hasTag("admin")).map((p) => p.name);
    const form = new ActionFormData()
        .title("Freeze Players")
        .body(frozen.length ? `Frozen: §c${frozen.join(", ")}` : "No players are frozen.")
        .button("Freeze a Player")
        .button("Unfreeze a Player")
        .button("Back");
    const res = await showForm(player, form);
    if (!res || res.canceled) return;
    switch (res.selection) {
        case 0: {
            const targets = online.filter((n) => !frozen.includes(n));
            if (targets.length === 0) { player.sendMessage("§e[Anticheat]§r No freezable players online."); break; }
            const modal = new ModalFormData().title("Freeze a Player").dropdown("Select player", targets, { defaultValueIndex: 0 });
            const m = await showForm(player, modal);
            if (m && !m.canceled) {
                const name = targets[m.formValues[0]];
                for (const p of world.getPlayers()) {
                    if (p.name === name) { freezePlayer(p); player.sendMessage(`§e[Anticheat]§r §c${name}§r has been §cfrozen§r.`); break; }
                }
            }
            break;
        }
        case 1: {
            if (frozen.length === 0) { player.sendMessage("§e[Anticheat]§r No players are frozen."); break; }
            const modal = new ModalFormData().title("Unfreeze a Player").dropdown("Select player", frozen, { defaultValueIndex: 0 });
            const m = await showForm(player, modal);
            if (m && !m.canceled) {
                const name = frozen[m.formValues[0]];
                if (unfreezePlayer(name)) player.sendMessage(`§e[Anticheat]§r §a${name}§r has been §aunfrozen§r.`);
            }
            break;
        }
        default:
            await openMainMenu(player);
    }
}

// --- ADMIN PLAYER TOOLS (inspect / teleport) + REJOIN SUMMARY ---
const RECENT_EVENTS_PROPERTY = "cheats:recentEvents";
const RECENT_BANS_PROPERTY = "cheats:recentBans";
const MAX_RECENT_BANS = 30;
const LAST_SEEN_PROPERTY = "cheats:lastSeen";
const MAX_RECENT_EVENTS = 60;

// Rolling log of recent detections (epoch-stamped) so an admin can be told what
// happened while they were offline. Capped so the dynamic property stays small.
function getRecentEvents() {
    try { const raw = world.getDynamicProperty(RECENT_EVENTS_PROPERTY); return raw ? JSON.parse(raw) : []; }
    catch (e) { return []; }
}
function saveRecentEvents(list) {
    try { world.setDynamicProperty(RECENT_EVENTS_PROPERTY, JSON.stringify(list)); } catch (e) {}
}
function recordRecentEvent(name, type) {
    try {
        const list = getRecentEvents();
        list.unshift({ t: Date.now(), n: name, k: type });
        if (list.length > MAX_RECENT_EVENTS) list.length = MAX_RECENT_EVENTS;
        saveRecentEvents(list);
    } catch (e) {}
}

// Rolling log of bans (auto and manual) so an admin returning can be told who
// was banned while they were away, and for how long.
function getRecentBans() {
    try { const raw = world.getDynamicProperty(RECENT_BANS_PROPERTY); return raw ? JSON.parse(raw) : []; }
    catch (e) { return []; }
}
function saveRecentBans(list) {
    try { world.setDynamicProperty(RECENT_BANS_PROPERTY, JSON.stringify(list)); } catch (e) {}
}
// label = human duration at ban time ("1 day" / "permanent"); by = issuing admin,
// or null for an automatic ban.
function recordRecentBan(name, label, by) {
    try {
        const list = getRecentBans();
        list.unshift({ t: Date.now(), n: name, d: label, by: by || null });
        if (list.length > MAX_RECENT_BANS) list.length = MAX_RECENT_BANS;
        saveRecentBans(list);
    } catch (e) {}
}

function getLastSeen() {
    try { const raw = world.getDynamicProperty(LAST_SEEN_PROPERTY); return raw ? JSON.parse(raw) : {}; }
    catch (e) { return {}; }
}
function saveLastSeen(map) {
    try { world.setDynamicProperty(LAST_SEEN_PROPERTY, JSON.stringify(map)); } catch (e) {}
}
function markSeen(name) { const m = getLastSeen(); m[name] = Date.now(); saveLastSeen(m); }

world.afterEvents.playerLeave.subscribe((event) => {
    try { markSeen(event.playerName); } catch (e) {}
});

// On an admin's join, summarise detections logged since they were last online.
world.afterEvents.playerSpawn.subscribe((event) => {
    if (!event.initialSpawn) return;
    const player = event.player;
    if (!player.hasTag("admin")) return;
    system.runTimeout(() => {
        try {
            const seen = getLastSeen()[player.name];
            // No baseline yet (first join since install) — just start the clock.
            if (!seen) { markSeen(player.name); return; }
            const events = getRecentEvents().filter((e) => e.t > seen);
            const bans = getRecentBans().filter((b) => b.t > seen);
            markSeen(player.name); // don't repeat this summary on the next rejoin
            if (events.length === 0 && bans.length === 0) return;
            let msg = `§l§e[Anticheat] §r§fWhile you were away:§r\n`;
            if (events.length) {
                const byPlayer = {};
                for (const e of events) byPlayer[e.n] = (byPlayer[e.n] || 0) + 1;
                const names = Object.keys(byPlayer).sort((a, b) => byPlayer[b] - byPlayer[a]);
                msg += `§c${events.length}§f detection(s) from §c${names.length}§f player(s)§r\n`;
                for (const n of names.slice(0, 6)) msg += `  §c${n}§r §7x${byPlayer[n]}§r\n`;
                if (names.length > 6) msg += `  §7…and ${names.length - 6} more§r\n`;
            }
            if (bans.length) {
                msg += `§4${bans.length}§f ban(s):§r\n`;
                const current = getBans();
                for (const b of bans.slice(0, 6)) {
                    const who = b.by ? `§7by ${b.by}` : "§7auto";
                    // Show what they're still serving, so an expired or lifted ban is obvious.
                    const held = current[b.n];
                    const now = held === undefined ? "§8(no longer banned)" : `§8(${formatRemaining(held)} left)`;
                    msg += `  §c${b.n}§r §f${b.d}§r ${who}§r ${now}§r\n`;
                }
                if (bans.length > 6) msg += `  §7…and ${bans.length - 6} more§r\n`;
            }
            msg += `§7Open /cheats:ui → Dupe Log or Bans for details.`;
            player.sendMessage(msg);
        } catch (e) {}
    }, 80);
});

// --- INVENTORY INSPECTOR ---
function formatInspectItem(item) {
    const name = item.typeId.replace("minecraft:", "");
    const amount = item.amount > 1 ? ` §7x${item.amount}` : "";
    if (isIllegalItem(item)) return `§c${name}§r${amount} §4(ILLEGAL)`;
    return `§f${name}§r${amount}`;
}

function describeInventory(target) {
    const lines = [];
    try {
        const eq = target.getComponent("equippable");
        const gear = [];
        for (const slot of ["Mainhand", "Offhand", "Head", "Chest", "Legs", "Feet"]) {
            try {
                const it = eq?.getEquipment(slot);
                if (it) gear.push(`  §7${slot}:§r ${formatInspectItem(it)}`);
            } catch (e) {}
        }
        if (gear.length) { lines.push("§l§eEquipped§r"); lines.push(...gear); lines.push(""); }
    } catch (e) {}
    try {
        const c = target.getComponent("inventory")?.container;
        if (!c) { lines.push("§cInventory unavailable."); return lines; }
        let used = 0;
        const items = [];
        for (let i = 0; i < c.size; i++) {
            const it = c.getItem(i);
            if (!it) continue;
            used++;
            items.push(`  §7${i}:§r ${formatInspectItem(it)}`);
        }
        lines.push(`§l§eInventory§r §7(${used}/${c.size} slots)`);
        lines.push(...(items.length ? items : ["  §7(empty)"]));
    } catch (e) { lines.push("§cInventory unavailable."); }
    return lines;
}

async function showInventoryReport(admin, target) {
    const body = describeInventory(target).join("\n");
    const form = new ActionFormData().title(`Inventory: ${target.name}`).body(body).button("Back");
    const r = await showForm(admin, form);
    if (r && !r.canceled) await openPlayerActionsMenu(admin, target.name);
}

// --- ADMIN TELEPORTS ---
function bringPlayer(admin, target) {
    try {
        const l = admin.location;
        target.teleport({ x: l.x, y: l.y, z: l.z }, { dimension: admin.dimension });
        // Keep a frozen player's anchor with them, or the freeze loop drags them back.
        if (isFrozen(target.name)) freezeAnchors.set(target.name, { x: l.x, y: l.y, z: l.z, dim: admin.dimension.id });
        admin.sendMessage(`§e[Anticheat]§r Brought §f${target.name}§r to you.`);
        target.sendMessage(`§e[Anticheat]§r You were teleported by an admin.`);
    } catch (e) { admin.sendMessage(`§e[Anticheat]§c Teleport failed: ${e}`); }
}

function gotoPlayer(admin, target) {
    try {
        const l = target.location;
        admin.teleport({ x: l.x, y: l.y, z: l.z }, { dimension: target.dimension });
        admin.sendMessage(`§e[Anticheat]§r Teleported to §f${target.name}§r.`);
    } catch (e) { admin.sendMessage(`§e[Anticheat]§c Teleport failed: ${e}`); }
}

// --- PLAYERS PANEL ---
async function openPlayersMenu(player) {
    const online = world.getPlayers().filter((p) => p.name !== player.name);
    if (online.length === 0) { player.sendMessage("§e[Anticheat]§r No other players are online."); return; }
    const form = new ActionFormData().title("Players").body("Select a player:");
    for (const p of online) {
        const marks = [];
        if (p.hasTag("admin")) marks.push("admin");
        if (isFrozen(p.name)) marks.push("frozen");
        form.button(`${p.name}${marks.length ? `\n§7${marks.join(" · ")}` : ""}`);
    }
    form.button("Back");
    const res = await showForm(player, form);
    if (!res || res.canceled) return;
    if (res.selection >= online.length) { await openMainMenu(player); return; }
    await openPlayerActionsMenu(player, online[res.selection].name);
}

async function openPlayerActionsMenu(admin, name) {
    let target = null;
    for (const p of world.getPlayers()) { if (p.name === name) { target = p; break; } }
    if (!target) { admin.sendMessage(`§e[Anticheat]§c §f${name}§c is no longer online.`); return; }
    const frozen = isFrozen(name);
    const form = new ActionFormData()
        .title(name)
        .body(`Actions for §f${name}§r${frozen ? " §c(frozen)" : ""}`)
        .button("Inspect Inventory")
        .button("Bring to Me")
        .button("Teleport to Them")
        .button(frozen ? "Unfreeze" : "Freeze")
        .button("View History")
        .button("Back");
    const res = await showForm(admin, form);
    if (!res || res.canceled) return;
    switch (res.selection) {
        case 0: await showInventoryReport(admin, target); break;
        case 1: bringPlayer(admin, target); break;
        case 2: gotoPlayer(admin, target); break;
        case 3:
            if (frozen) { unfreezePlayer(name); admin.sendMessage(`§e[Anticheat]§r §a${name}§r has been §aunfrozen§r.`); }
            else if (target.hasTag("admin")) admin.sendMessage("§e[Anticheat]§c You cannot freeze an admin.");
            else { freezePlayer(target); admin.sendMessage(`§e[Anticheat]§r §c${name}§r has been §cfrozen§r.`); }
            break;
        case 4: await showPlayerHistory(admin, name); break;
        default: await openPlayersMenu(admin);
    }
}

// --- PLAYER FREEZE ---
// Admins can freeze a player in place for questioning. A frozen player cannot
// move, cannot turn their head/camera, and cannot use items or interact with the
// world. Implemented with the stable input-permission API (Movement + Camera),
// with a position anchor as backup so knockback/pistons/water can't drift them
// out of place. Frozen state persists across rejoins.
const FROZEN_PROPERTY = "cheats:frozen";
const freezeAnchors = new Map(); // name -> { x, y, z, dim }

function getFrozen() {
    try { const raw = world.getDynamicProperty(FROZEN_PROPERTY); return raw ? JSON.parse(raw) : []; }
    catch (e) { return []; }
}
function saveFrozen(list) {
    try { world.setDynamicProperty(FROZEN_PROPERTY, JSON.stringify(list)); } catch (e) {}
}
function isFrozen(name) { return getFrozen().includes(name); }

// Enable/disable the input categories that make up a freeze. Wrapped because
// these throw on older builds; the anchor loop still holds the player if so.
function setFreezeInput(player, frozen) {
    try { player.inputPermissions.setPermissionCategory(InputPermissionCategory.Movement, !frozen); } catch (e) {}
    try { player.inputPermissions.setPermissionCategory(InputPermissionCategory.Camera, !frozen); } catch (e) {}
}

function freezePlayer(player) {
    const list = getFrozen();
    if (!list.includes(player.name)) { list.push(player.name); saveFrozen(list); }
    const l = player.location;
    freezeAnchors.set(player.name, { x: l.x, y: l.y, z: l.z, dim: player.dimension.id });
    setFreezeInput(player, true);
    try { player.playSound("mob.shulker.close", { pitch: 0.7, volume: 1 }); } catch (e) {}
    player.sendMessage("§l§c[Anticheat] §r§fYou have been §c§lFROZEN§r§f by an admin. Do not log out.");
}

function unfreezePlayer(name) {
    const list = getFrozen();
    const i = list.indexOf(name);
    if (i !== -1) { list.splice(i, 1); saveFrozen(list); }
    freezeAnchors.delete(name);
    for (const p of world.getPlayers()) {
        if (p.name === name) {
            setFreezeInput(p, false);
            try { p.playSound("mob.shulker.open", { pitch: 1.2, volume: 1 }); } catch (e) {}
            p.sendMessage("§l§e[Anticheat] §r§fYou have been §aunfrozen§f.");
        }
    }
    return i !== -1;
}

// Re-apply (or clear) freeze on join. Clearing matters: input permissions can
// persist on a player, so a player who is NOT on the frozen list gets their
// movement/camera explicitly restored — nobody can end up stuck if the pack is
// reloaded or removed mid-freeze.
world.afterEvents.playerSpawn.subscribe((event) => {
    if (!event.initialSpawn) return;
    const player = event.player;
    system.runTimeout(() => {
        try {
            if (isFrozen(player.name)) {
                const l = player.location;
                freezeAnchors.set(player.name, { x: l.x, y: l.y, z: l.z, dim: player.dimension.id });
                setFreezeInput(player, true);
                player.sendMessage("§l§c[Anticheat] §r§fYou are still §c§lFROZEN§r§f.");
            } else {
                setFreezeInput(player, false);
            }
        } catch (e) {}
    }, 20);
});

// Anchor + on-screen reminder. Input permissions stop deliberate movement; this
// pulls them back if something external (knockback, pistons, flowing water)
// shoves them more than a block from where they were frozen.
system.runInterval(() => {
    const list = getFrozen();
    if (list.length === 0) return;
    for (const player of world.getPlayers()) {
        if (!list.includes(player.name)) continue;
        try {
            player.onScreenDisplay.setActionBar("§c§lFROZEN §r§7— an admin has frozen you");
            const a = freezeAnchors.get(player.name);
            if (!a) {
                const l = player.location;
                freezeAnchors.set(player.name, { x: l.x, y: l.y, z: l.z, dim: player.dimension.id });
                continue;
            }
            const l = player.location;
            const dx = l.x - a.x, dy = l.y - a.y, dz = l.z - a.z;
            if (dx * dx + dy * dy + dz * dz > 1.0 || player.dimension.id !== a.dim) {
                player.teleport({ x: a.x, y: a.y, z: a.z }, { dimension: world.getDimension(a.dim) });
            }
        } catch (e) {}
    }
}, 10);

// A frozen player can't use items, break/place blocks, or interact with the
// world — otherwise an ender pearl or chorus fruit would break the freeze.
world.beforeEvents.itemUse.subscribe((event) => {
    const player = event.source;
    if (player?.typeId === "minecraft:player" && isFrozen(player.name)) event.cancel = true;
});
world.beforeEvents.playerBreakBlock.subscribe((event) => {
    if (isFrozen(event.player.name)) event.cancel = true;
});
world.beforeEvents.playerInteractWithBlock.subscribe((event) => {
    if (isFrozen(event.player.name)) event.cancel = true;
});
world.beforeEvents.playerInteractWithEntity.subscribe((event) => {
    if (isFrozen(event.player.name)) event.cancel = true;
});

// --- ILLEGAL ITEMS DEFINITION ---
const ILLEGAL_ITEMS = new Set([
    "minecraft:command_block", "minecraft:chain_command_block", "minecraft:repeating_command_block",
    "minecraft:barrier", "minecraft:structure_block", "minecraft:structure_void",
    "minecraft:light_block", "minecraft:border_block", "minecraft:allow",
    "minecraft:deny", "minecraft:jigsaw", "minecraft:debug_stick"
]);

function isIllegalItem(item) {
    if (!item) return false;
    if (isWhitelisted(item.typeId)) return false;
    return ILLEGAL_ITEMS.has(item.typeId) || item.typeId.includes("_spawn_egg");
}

// --- ENCHANTMENT VALIDATION DATA ---
// Vanilla max enchantment levels (Java/Bedrock parity for survival-obtainable)
const MAX_ENCHANTMENT_LEVELS = {
    // Weapon enchantments
    "minecraft:sharpness": 5,
    "minecraft:smite": 5,
    "minecraft:bane_of_arthropods": 5,
    "minecraft:knockback": 2,
    "minecraft:fire_aspect": 2,
    "minecraft:looting": 3,
    "minecraft:sweeping_edge": 3,
    // Bow/Crossbow
    "minecraft:power": 5,
    "minecraft:punch": 2,
    "minecraft:flame": 1,
    "minecraft:infinity": 1,
    "minecraft:multishot": 1,
    "minecraft:quick_charge": 3,
    "minecraft:piercing": 4,
    // Tool enchantments
    "minecraft:efficiency": 5,
    "minecraft:silk_touch": 1,
    "minecraft:unbreaking": 3,
    "minecraft:fortune": 3,
    "minecraft:mending": 1,
    // Armor enchantments
    "minecraft:protection": 4,
    "minecraft:fire_protection": 4,
    "minecraft:blast_protection": 4,
    "minecraft:projectile_protection": 4,
    "minecraft:feather_falling": 4,
    "minecraft:respiration": 3,
    "minecraft:aqua_affinity": 1,
    "minecraft:thorns": 3,
    "minecraft:depth_strider": 3,
    "minecraft:frost_walker": 2,
    "minecraft:binding": 1,
    "minecraft:vanishing": 1,
    // Trident
    "minecraft:impaling": 5,
    "minecraft:riptide": 3,
    "minecraft:loyalty": 3,
    "minecraft:channeling": 1,
    // Fishing rod
    "minecraft:lure": 3,
    "minecraft:luck_of_the_sea": 3,
    // Crossbow/Other
    "minecraft:swift_sneak": 3,
    "minecraft:soul_speed": 3,
    // Mace
    "minecraft:density": 5,
    "minecraft:breach": 4,
    "minecraft:wind_burst": 3,
};

// Incompatible enchantment groups (only one from each group allowed per item)
const INCOMPATIBLE_ENCHANTMENT_GROUPS = [
    ["minecraft:sharpness", "minecraft:smite", "minecraft:bane_of_arthropods"],
    ["minecraft:protection", "minecraft:fire_protection", "minecraft:blast_protection", "minecraft:projectile_protection"],
    ["minecraft:depth_strider", "minecraft:frost_walker"],
    ["minecraft:infinity", "minecraft:mending"],
    ["minecraft:multishot", "minecraft:piercing"],
    ["minecraft:silk_touch", "minecraft:fortune"],
    ["minecraft:riptide", "minecraft:loyalty"],
    ["minecraft:riptide", "minecraft:channeling"],
];

// Valid item types for each enchantment category (simplified check)
// We check by item type suffix/prefix to allow modded items
const ENCHANTMENT_CATEGORIES = {
    // Weapons (swords, axes)
    sword: ["minecraft:sword", "minecraft:axe"],
    // Bows
    bow: ["minecraft:bow"],
    // Crossbows
    crossbow: ["minecraft:crossbow"],
    // Tools (pickaxe, shovel, axe, hoe, shears)
    tool: ["minecraft:pickaxe", "minecraft:shovel", "minecraft:axe", "minecraft:hoe", "minecraft:shears"],
    // Armor
    helmet: ["minecraft:helmet", "minecraft:turtle_helmet"],
    chestplate: ["minecraft:chestplate"],
    leggings: ["minecraft:leggings"],
    boots: ["minecraft:boots"],
    // Trident
    trident: ["minecraft:trident"],
    // Fishing rod
    fishing_rod: ["minecraft:fishing_rod"],
    // Elytra
    elytra: ["minecraft:elytra"],
    // Shield
    shield: ["minecraft:shield"],
};

// Map enchantment -> allowed categories
const ENCHANTMENT_ALLOWED_CATEGORIES = {
    "minecraft:sharpness": ["sword", "axe"],
    "minecraft:smite": ["sword", "axe"],
    "minecraft:bane_of_arthropods": ["sword", "axe"],
    "minecraft:knockback": ["sword"],
    "minecraft:fire_aspect": ["sword"],
    "minecraft:looting": ["sword"],
    "minecraft:sweeping_edge": ["sword"],
    "minecraft:power": ["bow"],
    "minecraft:punch": ["bow"],
    "minecraft:flame": ["bow"],
    "minecraft:infinity": ["bow"],
    "minecraft:multishot": ["crossbow"],
    "minecraft:quick_charge": ["crossbow"],
    "minecraft:piercing": ["crossbow"],
    "minecraft:efficiency": ["tool"],
    "minecraft:silk_touch": ["tool"],
    "minecraft:unbreaking": ["tool", "sword", "bow", "crossbow", "helmet", "chestplate", "leggings", "boots", "trident", "fishing_rod", "elytra", "shield"],
    "minecraft:fortune": ["tool"],
    "minecraft:mending": ["tool", "sword", "bow", "crossbow", "helmet", "chestplate", "leggings", "boots", "trident", "fishing_rod", "elytra", "shield"],
    "minecraft:protection": ["helmet", "chestplate", "leggings", "boots"],
    "minecraft:fire_protection": ["helmet", "chestplate", "leggings", "boots"],
    "minecraft:blast_protection": ["helmet", "chestplate", "leggings", "boots"],
    "minecraft:projectile_protection": ["helmet", "chestplate", "leggings", "boots"],
    "minecraft:feather_falling": ["boots"],
    "minecraft:respiration": ["helmet"],
    "minecraft:aqua_affinity": ["helmet"],
    "minecraft:thorns": ["helmet", "chestplate", "leggings", "boots"],
    "minecraft:depth_strider": ["boots"],
    "minecraft:frost_walker": ["boots"],
    "minecraft:binding": ["helmet", "chestplate", "leggings", "boots", "elytra", "shield"],
    "minecraft:vanishing": ["tool", "sword", "bow", "crossbow", "helmet", "chestplate", "leggings", "boots", "trident", "fishing_rod", "elytra", "shield"],
    "minecraft:impaling": ["trident"],
    "minecraft:riptide": ["trident"],
    "minecraft:loyalty": ["trident"],
    "minecraft:channeling": ["trident"],
    "minecraft:lure": ["fishing_rod"],
    "minecraft:luck_of_the_sea": ["fishing_rod"],
    "minecraft:swift_sneak": ["leggings"],
};

// Determine item category from typeId
function getItemCategory(typeId) {
    const base = typeId.replace("minecraft:", "");
    // Swords
    if (base.endsWith("_sword")) return "sword";
    // Axes (both tool and weapon)
    if (base.endsWith("_axe")) return "axe"; // axes take tool enchants plus sharpness/smite/bane
    // Pickaxes
    if (base.endsWith("_pickaxe")) return "tool";
    // Shovels
    if (base.endsWith("_shovel")) return "tool";
    // Hoes
    if (base.endsWith("_hoe")) return "tool";
    // Shears
    if (base === "shears") return "tool";
    // Bows
    if (base === "bow") return "bow";
    // Crossbows
    if (base === "crossbow") return "crossbow";
    // Tridents
    if (base === "trident") return "trident";
    // Fishing rods
    if (base === "fishing_rod") return "fishing_rod";
    // Helmets
    if (base.endsWith("_helmet") || base === "turtle_helmet") return "helmet";
    // Chestplates
    if (base.endsWith("_chestplate")) return "chestplate";
    // Leggings
    if (base.endsWith("_leggings")) return "leggings";
    // Boots
    if (base.endsWith("_boots")) return "boots";
    // Elytra
    if (base === "elytra") return "elytra";
    // Shields
    if (base === "shield") return "shield";
    return null;
}

// Check if an enchantment is valid for an item type
function isEnchantmentValidForItem(enchantId, itemTypeId) {
    const category = getItemCategory(itemTypeId);
    if (!category) return true; // Unknown item type, allow (could be modded)
    const allowed = ENCHANTMENT_ALLOWED_CATEGORIES[enchantId];
    if (!allowed) return true; // Unknown enchantment, allow
    // Axes are tools that can also take the damage enchants (vanilla enchanting table)
    if (category === "axe") return allowed.includes("tool") || allowed.includes("axe");
    return allowed.includes(category);
}

// Validate a single item's enchantments
// Returns array of violation strings, empty if valid
function validateItemEnchantments(item) {
    const violations = [];
    if (!item) return violations;
    try {
        const enchantable = item.getComponent("enchantable");
        if (!enchantable) return violations;
        const enchants = enchantable.getEnchantments();
        if (!enchants || enchants.length === 0) return violations;

        const itemTypeId = item.typeId;
        const seenGroups = new Map(); // group index -> enchantment id

        for (const enchant of enchants) {
            const enchantId = enchant.type.id; // e.g., "minecraft:sharpness"
            const level = enchant.level;

            // 1. Check max level
            const maxLevel = MAX_ENCHANTMENT_LEVELS[enchantId];
            if (maxLevel !== undefined && level > maxLevel) {
                violations.push(`${enchantId.replace("minecraft:", "")} level ${level} (max ${maxLevel})`);
            }

            // 2. Check item compatibility
            if (!isEnchantmentValidForItem(enchantId, itemTypeId)) {
                violations.push(`${enchantId.replace("minecraft:", "")} on incompatible item (${itemTypeId.replace("minecraft:", "")})`);
            }

            // 3. Track incompatible groups
            for (let gi = 0; gi < INCOMPATIBLE_ENCHANTMENT_GROUPS.length; gi++) {
                const group = INCOMPATIBLE_ENCHANTMENT_GROUPS[gi];
                if (group.includes(enchantId)) {
                    if (seenGroups.has(gi)) {
                        const other = seenGroups.get(gi);
                        violations.push(`Incompatible enchantments: ${enchantId.replace("minecraft:", "")} + ${other.replace("minecraft:", "")}`);
                    } else {
                        seenGroups.set(gi, enchantId);
                    }
                }
            }
        }
    } catch (e) {
        // Enchantable component not available or other error
    }
    return violations;
}

// Scan a player's inventory and armor for impossible enchantments.
// Players who just joined are skipped by the live scan until the join purge
// below has run, so leftovers from a previous session never count as an offense.
const enchantJoinGrace = new Set();

// Equipment slots checked in addition to the inventory container. Mainhand is
// left out on purpose: it is the selected hotbar slot, which the inventory loop
// already covers (checking it twice would double-report the same item).
const ENCHANT_EQUIPMENT_SLOTS = ["Offhand", "Head", "Chest", "Legs", "Feet"];

// Remove every item with impossible enchantments from the inventory AND the
// worn armor / offhand, in a single pass, and return what was removed. Each
// item is cleared from the exact slot it was found in. The whole sweep finishes
// before any punishment, so a ban/kick can never leave a bad item behind that
// would re-trigger (and re-ban) the player the moment they rejoin.
function purgeImpossibleEnchantments(player) {
    const removed = [];
    try {
        const container = player.getComponent("inventory")?.container;
        if (container) {
            for (let i = 0; i < container.size; i++) {
                const item = container.getItem(i);
                if (!item) continue;
                const issues = validateItemEnchantments(item);
                if (issues.length === 0) continue;
                container.setItem(i, undefined);
                removed.push({ slot: `inv:${i}`, item: item.typeId.replace("minecraft:", ""), issues });
            }
        }
    } catch (e) {}
    try {
        const equippable = player.getComponent("equippable");
        if (equippable) {
            for (const slot of ENCHANT_EQUIPMENT_SLOTS) {
                let item;
                try { item = equippable.getEquipment(slot); } catch (e) { continue; }
                if (!item) continue;
                const issues = validateItemEnchantments(item);
                if (issues.length === 0) continue;
                try { equippable.setEquipment(slot, undefined); } catch (e) {}
                removed.push({ slot: slot.toLowerCase(), item: item.typeId.replace("minecraft:", ""), issues });
            }
        }
    } catch (e) {}
    return removed;
}

function summarizeEnchantViolations(removed) {
    return removed.map(v => `§c${v.slot}§f(${v.item}): ${v.issues.join(", ")}`).join("; ");
}

function scanPlayerEnchantments(player) {
    if (!getEnchantmentScanSetting()) return;
    if (player.hasTag("admin")) return;
    if (enchantJoinGrace.has(player.name)) return;
    const removed = purgeImpossibleEnchantments(player);
    if (removed.length === 0) return;
    const summary = summarizeEnchantViolations(removed);
    broadcastAlert(`§e${player.name} §fhad item(s) with impossible enchantments removed: ${summary}`);
    recordDupeHistory(player.name, `Impossible Enchantments: ${summary}`, player.dimension.id);
    try { player.playSound("note.bass", { pitch: 0.5, volume: 1 }); } catch (e) {}
    recordDupeAttempt(player); // last: this may ban/kick, and the sweep is done
}

// Periodic enchantment scan
system.runInterval(() => {
    if (!getEnchantmentScanSetting()) return;
    for (const player of world.getPlayers()) {
        try { scanPlayerEnchantments(player); } catch (e) {}
    }
}, 60); // Every 3 seconds (60 ticks)

// On join, silently remove impossibly-enchanted items left over from a previous
// session. Like the illegal-item join purge, this is deliberately NOT counted as
// an offense, otherwise a leftover item would re-ban the player the instant their
// ban expired (a ban loop). Admins are still notified; anything obtained after
// joining is punished normally by the live scan.
world.afterEvents.playerSpawn.subscribe((event) => {
    if (!event.initialSpawn) return;
    if (!getEnchantmentScanSetting()) return;
    const player = event.player;
    if (player.hasTag("admin")) return;
    const name = player.name;
    enchantJoinGrace.add(name);
    system.runTimeout(() => {
        try {
            if (player.isValid) {
                const removed = purgeImpossibleEnchantments(player);
                if (removed.length) {
                    notifyAdmins(`§e${name}§f joined with impossibly-enchanted item(s) — removed, no ban: ${summarizeEnchantViolations(removed)}§f.`);
                }
            }
        } catch (e) {}
        enchantJoinGrace.delete(name);
    }, 100); // 5 seconds after join
});

// --- NEARBY CONTAINER SCANNING ---
// A single cube sweep per player handles BOTH bundle/shulker blocking and
// illegal-item removal, so we only fetch each nearby block once (previously
// two independent O(radius^3) sweeps ran on separate intervals).
const SCAN_RADIUS = 6;

// Containers a bundle/shulker exploit can be funneled through.
function isBundleScanContainer(typeId) {
    return typeId === "minecraft:hopper" || typeId === "minecraft:dispenser" || typeId === "minecraft:dropper";
}

// Containers that should be swept for illegal items. Uses endsWith for shulker
// boxes so every dye colour is covered, and explicitly excludes the ender chest
// (which has no shared inventory and must never be touched).
function isIllegalScanContainer(typeId) {
    if (typeId === "minecraft:ender_chest") return false;
    if (typeId.endsWith("shulker_box")) return true;
    return typeId === "minecraft:chest" || typeId === "minecraft:trapped_chest" ||
        typeId === "minecraft:barrel" || typeId === "minecraft:hopper" ||
        typeId === "minecraft:dispenser" || typeId === "minecraft:dropper";
}

function handleBundleContainer(container, block, player, dimension) {
    for (let slot = 0; slot < container.size; slot++) {
        const item = container.getItem(slot);
        const typeId = item?.typeId;
        if (!typeId) continue;
        const isBundle = typeId.includes("bundle");
        const isShulkerBox = typeId.includes("shulker_box");
        if (isBundle || isShulkerBox) {
            container.setItem(slot, undefined);
            const exploitName = isBundle ? "Bundle" : "Shulker Box";
            broadcastAlert(`Illegal ${exploitName} transaction blocked at ${Math.floor(block.location.x)}, ${Math.floor(block.location.z)}!`);
            recordDupeAttempt(player);
            recordDupeHistory(player.name, `${exploitName} Exploit`, player.dimension.id);
            for (const p of dimension.getPlayers({ location: block.location, maxDistance: 16 })) {
                p.playSound("note.bass", { pitch: 0.5, volume: 1 });
            }
            break;
        }
    }
}

function handleIllegalContainer(container, player) {
    for (let slot = 0; slot < container.size; slot++) {
        const item = container.getItem(slot);
        if (isIllegalItem(item)) {
            container.setItem(slot, undefined);
            const itemName = item.typeId.replace("minecraft:", "");
            broadcastAlert(`§fAn illegal item was found in a container near §e${player.name}§f and removed: §c${itemName}§f!`);
            recordDupeHistory(player.name, `Illegal Item Found Nearby in Container: ${itemName}`, player.dimension.id);
        }
    }
}

function scanNearbyContainers() {
    const bundleOn = getBundleBlockingSetting();
    const illegalOn = getIllegalItemsSetting();
    const pistonOn = getPistonProtectionSetting();
    if (!bundleOn && !illegalOn && !pistonOn) return;
    // TNT is checked as part of piston protection unless TNT duping is allowed.
    const tntIncluded = pistonOn && !getAllowTntDupeSetting();

    for (const player of world.getPlayers()) {
        try {
            const isAdmin = player.hasTag("admin");
            // Admins bypass illegal-item sweeping; bundle/piston protection applies to everyone.
            const scanIllegal = illegalOn && !isAdmin;
            if (!bundleOn && !scanIllegal && !pistonOn) continue;

            const pos = player.location;
            const dimension = player.dimension;
            const baseX = Math.floor(pos.x), baseY = Math.floor(pos.y), baseZ = Math.floor(pos.z);
            for (let dx = -SCAN_RADIUS; dx <= SCAN_RADIUS; dx++) {
                for (let dy = -SCAN_RADIUS; dy <= SCAN_RADIUS; dy++) {
                    for (let dz = -SCAN_RADIUS; dz <= SCAN_RADIUS; dz++) {
                        try {
                            const block = dimension.getBlock({ x: baseX + dx, y: baseY + dy, z: baseZ + dz });
                            if (!block) continue;
                            const typeId = block.typeId;
                            if (pistonOn && isPistonType(typeId)) { checkPistonSetup(block, dimension, tntIncluded); continue; }
                            const doBundle = bundleOn && isBundleScanContainer(typeId);
                            const doIllegal = scanIllegal && isIllegalScanContainer(typeId);
                            if (!doBundle && !doIllegal) continue;
                            const container = block.getComponent("inventory")?.container;
                            if (!container) continue;
                            if (doBundle) handleBundleContainer(container, block, player, dimension);
                            if (doIllegal) handleIllegalContainer(container, player);
                        } catch (e) {}
                    }
                }
            }
        } catch (e) {}
    }
}

system.runInterval(scanNearbyContainers, 10);

// Block bundles/shulkers being inserted into crafters via beforeEvents
world.beforeEvents.playerInteractWithBlock.subscribe((event) => {
    if (!getBundleBlockingSetting()) return;
    const block = event.block;
    if (block.typeId !== "minecraft:crafter") return;
    const player = event.player;
    const item = event.itemStack;
    if (!item) return;
    const isBundle = item.typeId.includes("bundle");
    const isShulkerBox = item.typeId.includes("shulker_box");
    if (!isBundle && !isShulkerBox) return;
    event.cancel = true;
    const exploitName = isBundle ? "Bundle" : "Shulker Box";
    system.run(() => {
        broadcastAlert(`Illegal ${exploitName} transaction blocked at ${Math.floor(block.location.x)}, ${Math.floor(block.location.z)}!`);
        recordDupeAttempt(player);
        recordDupeHistory(player.name, `${exploitName} Exploit`, player.dimension.id);
        for (const p of player.dimension.getPlayers({ location: block.location, maxDistance: 16 })) {
            p.playSound("note.bass", { pitch: 0.5, volume: 1 });
        }
    });
});

// --- INVENTORY SYNC ---
function getPlayerInventoryMap(player) {
    const counts = {};
    const inventory = player.getComponent("inventory")?.container;
    if (inventory) {
        for (let i = 0; i < inventory.size; i++) {
            const item = inventory.getItem(i);
            if (item) counts[item.typeId] = (counts[item.typeId] || 0) + item.amount;
        }
    }
    return counts;
}

function totalItems(counts) {
    let total = 0;
    for (const id in counts) total += counts[id];
    return total;
}

// Consecutive suspicious (empty) inventory reads per player, so a genuine
// "I emptied everything into a chest" eventually updates the baseline instead of
// being skipped forever.
const invSkipStreak = new Map();

// Players who have just rejoined and whose comparison hasn't run yet. Snapshots
// are suppressed for them: the save interval would otherwise overwrite the
// pre-disconnect baseline with their post-rejoin inventory before the check ever
// reads it, making the comparison meaningless.
const invPendingCheck = new Set();

// Snapshot the player's live inventory. Written continuously so the most recent
// snapshot reflects what they legitimately held before a disconnect.
//
// Only a read that comes back EMPTY over a non-empty baseline is treated as a
// transient reload (TP mod, dimension change, chunk streaming back in). A large
// but non-zero drop is ordinary play — dumping a chest, dying, building through a
// stack — and MUST be recorded. Skipping those (the old >50% shrink rule) froze
// the baseline at a stale high-water mark, after which every item the player
// picked up looked like surplus and was reported as a dupe on their next rejoin.
function savePlayerInventory(player, force = false) {
    if (!getInventorySyncSetting()) return;
    try {
        if (!force && invPendingCheck.has(player.id)) return; // don't clobber the baseline pre-check
        const container = player.getComponent("inventory")?.container;
        if (!container) return; // entity mid-reload; not safe to snapshot
        const currentCounts = getPlayerInventoryMap(player);
        const total = totalItems(currentCounts);
        const key = `dp_inv_${player.id}`;
        if (!force) {
            const prevRaw = world.getDynamicProperty(key);
            if (prevRaw) {
                const prevTotal = totalItems(JSON.parse(prevRaw));
                if (prevTotal > 0 && total === 0) {
                    const streak = (invSkipStreak.get(player.id) || 0) + 1;
                    invSkipStreak.set(player.id, streak);
                    // A real reload recovers within a tick or two; if it still
                    // reads empty after a few passes, they really are empty.
                    if (streak < 3) return;
                }
            }
        }
        invSkipStreak.delete(player.id);
        world.setDynamicProperty(key, JSON.stringify(currentCounts));
    } catch (e) {}
}

// Take a final snapshot the moment a player leaves. The interval snapshot can be
// up to a second stale, so anything picked up just before disconnecting would
// otherwise be missing from the baseline and get reported as a dupe on rejoin.
world.beforeEvents.playerLeave.subscribe((event) => {
    try { savePlayerInventory(event.player, true); } catch (e) {}
    try { invSkipStreak.delete(event.player.id); invPendingCheck.delete(event.player.id); } catch (e) {}
});

// Event-driven baseline refresh. Any change to a player's inventory — picking an
// item up, crafting, moving something to or from a chest — marks them dirty, and
// a short flush loop re-snapshots just those players. This keeps the baseline
// within a few ticks of reality instead of up to a second stale, which is what
// made recently acquired items look like a dupe on the next rejoin.
//
// Dirty-flagging rather than snapshotting inside the event matters: filling a
// stack fires the event many times in a tick, and each snapshot is a dynamic
// property write. Coalescing keeps that to at most one write per player per flush.
const invDirty = new Set();

try {
    world.afterEvents.playerInventoryItemChange.subscribe((event) => {
        try { if (event.player) invDirty.add(event.player.id); } catch (e) {}
    });
} catch (e) {
    // Older builds without this event simply fall back to the interval below.
    console.warn(`[Anticheat] playerInventoryItemChange unavailable: ${e}`);
}

system.runInterval(() => {
    if (!getInventorySyncSetting()) { invDirty.clear(); return; }
    if (invDirty.size === 0) return;
    for (const player of world.getPlayers()) {
        if (invDirty.has(player.id)) savePlayerInventory(player);
    }
    invDirty.clear(); // also drops ids belonging to players who have since left
}, 5);

// Backstop sweep, in case an inventory change ever lands without firing the event.
system.runInterval(() => {
    if (!getInventorySyncSetting()) return;
    for (const player of world.getPlayers()) savePlayerInventory(player);
}, 20);

function runSpawnCheck(player) {
    try {
        if (!player || player.isValid === false) return;
        const savedStr = world.getDynamicProperty(`dp_inv_${player.id}`);
        if (!savedStr) return;
        const savedMap = JSON.parse(savedStr);
        // No trustworthy baseline to compare against -> never flag.
        if (totalItems(savedMap) === 0) return;
        const container = player.getComponent("inventory")?.container;
        if (!container) return; // still loading; re-checking later is safe
        const currentMap = getPlayerInventoryMap(player);
        let detectedDupe = false;
        const allowTnt = getAllowTntDupeSetting();
        for (const typeId in currentMap) {
            // TNT duping allowed: TNT gained while offline isn't treated as a dupe.
            if (allowTnt && isTntBlock(typeId)) continue;
            const currentCount = currentMap[typeId];
            const savedCount = savedMap[typeId] || 0;
            if (currentCount > savedCount) {
                detectedDupe = true;
                const itemName = typeId.replace("minecraft:", "");
                const removeItems = getInventorySyncRemoveSetting();
                broadcastAlert(`§e${player.name} §ftried to sync duplicated §7${itemName}§f!${removeItems ? " Items removed." : ""}`);
                recordDupeAttempt(player, false); // low-confidence: log only, never auto-punish
                recordDupeHistory(player.name, `Inventory Sync Exploit (${itemName} x${currentCount - savedCount})`, player.dimension.id);
                if (removeItems) {
                    let toRemove = currentCount - savedCount;
                    for (let i = 0; i < container.size; i++) {
                        if (toRemove <= 0) break;
                        const item = container.getItem(i);
                        if (item?.typeId === typeId) {
                            if (item.amount > toRemove) {
                                item.amount -= toRemove;
                                container.setItem(i, item);
                                toRemove = 0;
                            } else {
                                toRemove -= item.amount;
                                container.setItem(i);
                            }
                        }
                    }
                }
            }
        }
        if (detectedDupe) player.playSound("note.bass", { pitch: 0.5, volume: 1 });
    } catch (e) { console.warn(`Inv check error: ${e}`); }
}

world.afterEvents.playerSpawn.subscribe((event) => {
    if (!getInventorySyncSetting()) return;
    // Only check on an actual join/rejoin. Death-respawns and other spawns are
    // normal play — checking them turns legitimate item pickups into false
    // "dupe" removals. The inventory-sync exploit can only add items while the
    // player is OFFLINE, so a rejoin is the only moment worth comparing.
    if (!event.initialSpawn) return;
    const player = event.player;
    const id = player.id;
    invPendingCheck.add(id);
    system.runTimeout(() => {
        try { runSpawnCheck(player); } catch (e) {}
        // Release the hold so normal snapshotting resumes, and immediately record
        // a fresh baseline for this session.
        invPendingCheck.delete(id);
        try { savePlayerInventory(player, true); } catch (e) {}
    }, 40);
});

// --- ILLEGAL ITEMS: PLAYER INVENTORY SCAN ---
// Players who just joined are skipped briefly so the join purge below can clean
// leftovers before the live scan could punish them for those same items.
const illegalJoinGrace = new Set();

// Strip every illegal item from a player's inventory in a single pass and return
// the names removed. Always sweep the WHOLE inventory before any punishment:
// punishing mid-sweep can kick the player while illegal items remain in later
// slots, which then re-trigger (and re-ban) them the moment they rejoin.
function purgeIllegalItems(player) {
    const removed = [];
    try {
        const container = player.getComponent("inventory")?.container;
        if (!container) return removed;
        for (let i = 0; i < container.size; i++) {
            const item = container.getItem(i);
            if (isIllegalItem(item)) {
                container.setItem(i, undefined);
                removed.push(item.typeId.replace("minecraft:", ""));
            }
        }
    } catch (e) {}
    return removed;
}

function scanPlayerForIllegalItems(player) {
    if (!getIllegalItemsSetting()) return;
    if (player.hasTag("admin")) return;
    if (illegalJoinGrace.has(player.name)) return;
    const removed = purgeIllegalItems(player);
    if (removed.length === 0) return;
    const list = removed.join(", ");
    broadcastAlert(`§e${player.name} §fhad illegal item(s) removed: §c${list}§f!`);
    recordDupeHistory(player.name, `Illegal Item: ${list}`, player.dimension.id);
    try { player.playSound("note.bass", { pitch: 0.5, volume: 1 }); } catch (e) {}
    recordDupeAttempt(player); // last: this may ban/kick, and the sweep is done
}

system.runInterval(() => {
    if (!getIllegalItemsSetting()) return;
    for (const player of world.getPlayers()) scanPlayerForIllegalItems(player);
}, 20);

// On join, silently purge illegal items left over from a previous session (e.g.
// items that survived a kick before the removal was saved). This is deliberately
// NOT counted as an offense: otherwise a leftover item would re-ban the player
// the instant their ban expired, trapping them in a ban loop forever. Admins are
// still notified, and anything obtained after joining is punished normally.
world.afterEvents.playerSpawn.subscribe((event) => {
    if (!event.initialSpawn) return;
    if (!getIllegalItemsSetting()) return;
    const player = event.player;
    if (player.hasTag("admin")) return;
    illegalJoinGrace.add(player.name);
    system.run(() => {
        try {
            const removed = purgeIllegalItems(player);
            if (removed.length) {
                notifyAdmins(`§e${player.name}§f joined with illegal item(s) — removed, no ban: §c${removed.join(", ")}§f.`);
            }
        } catch (e) {}
    });
    system.runTimeout(() => illegalJoinGrace.delete(player.name), 60);
});

// --- BANNED BLOCK PLACEMENT ---
const BANNED_BLOCKS = new Set([
    "minecraft:command_block", "minecraft:chain_command_block", "minecraft:repeating_command_block"
]);

world.afterEvents.playerPlaceBlock.subscribe((event) => {
    if (!getBannedBlocksSetting()) return;
    const player = event.player;
    if (player.hasTag("admin")) return;
    const block = event.block;
    if (!BANNED_BLOCKS.has(block.typeId)) return;
    try {
        const blockName = block.typeId.replace("minecraft:", "");
        block.dimension.setBlockType(block.location, "minecraft:air");
        broadcastAlert(`§e${player.name} §fplaced a banned block (§c${blockName}§f) - it has been removed!`);
        recordDupeAttempt(player);
        recordDupeHistory(player.name, `Banned Block Placed: ${blockName}`, player.dimension.id);
        player.playSound("note.bass", { pitch: 0.5, volume: 1 });
    } catch (e) { console.warn(`[Anticheat] Failed to remove banned block: ${e}`); }
});

// --- BEDROCK BREAK PROTECTION ---
world.beforeEvents.playerBreakBlock.subscribe((event) => {
    if (!getBedrockProtectionSetting()) return;
    if (event.block.typeId !== "minecraft:bedrock") return;
    if (event.player.hasTag("admin")) return;
    event.cancel = true;
    const player = event.player;
    system.run(() => {
        broadcastAlert(`§e${player.name} §ftried to break §cbedrock§f!`);
        recordDupeAttempt(player);
        recordDupeHistory(player.name, "Attempted Bedrock Break", player.dimension.id);
        player.playSound("note.bass", { pitch: 0.5, volume: 1 });
    });
});

// --- MINECART CHEST DUPE DETECTION ---
const recentMinecartBreaks = new Map();

world.afterEvents.entityRemove.subscribe((event) => {
    if (!getMinecartProtectionSetting()) return;
    if (!event.typeId?.includes("chest_minecart")) return;
    const pos = event.location;
    if (!pos) return;
    const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    const now = Date.now();
    const last = recentMinecartBreaks.get(key);
    if (last && now - last < 3000) {
        for (const player of world.getPlayers({ location: pos, maxDistance: 8 })) {
            if (player.hasTag("admin")) continue;
            broadcastAlert(`§e${player.name} §fmay be attempting a §cminecart chest dupe§f!`);
            recordDupeAttempt(player, false); // heuristic/"suspected": log only, never auto-ban
            recordDupeHistory(player.name, "Suspected Minecart Chest Dupe", player.dimension.id);
        }
    }
    recentMinecartBreaks.set(key, now);
    system.runTimeout(() => recentMinecartBreaks.delete(key), 5000);
});

// --- PISTON CONTAINER DUPE PROTECTION ---
// Pushing a container block-entity (shulker box / chest / barrel) with a piston
// is a known Bedrock duplication glitch. We break the setup by popping the
// PISTON off (returned as an item so no block is lost) — never the container or
// its contents, so a false positive costs at most one piston.
//
// The glitch has many geometric variants: the container directly in front, a
// block (e.g. a lightning rod) pushed INTO the container, or the container
// offset a block from the piston/pushed block. So rather than match one shape,
// we (1) catch the obvious "piston aimed straight at a container" at placement
// time with correct attribution, and (2) continuously sweep every piston near a
// player, tracing its full push line and checking for adjacent shulkers, and pop
// any piston that could move a container. The sweep can't reliably attribute to
// a builder, so it only removes + alerts; the placement path is what escalates.
function isPistonDupeContainer(typeId) {
    if (!typeId) return false;
    if (typeId.endsWith("shulker_box")) return true;
    return typeId === "minecraft:chest" || typeId === "minecraft:trapped_chest" || typeId === "minecraft:barrel";
}

function isPistonType(typeId) {
    return typeId === "minecraft:piston" || typeId === "minecraft:sticky_piston";
}

// Blocks a piston physically cannot push past — stop tracing the push line here.
function isImmovableForPiston(typeId) {
    return typeId === "minecraft:air" || typeId === "minecraft:obsidian" ||
        typeId === "minecraft:bedrock" || typeId === "minecraft:barrier" ||
        isPistonType(typeId);
}

// facing_direction (legacy integer) -> the offset the piston pushes toward.
const PISTON_FACING_OFFSETS = {
    0: { x: 0, y: -1, z: 0 }, 1: { x: 0, y: 1, z: 0 },
    2: { x: 0, y: 0, z: -1 }, 3: { x: 0, y: 0, z: 1 },
    4: { x: -1, y: 0, z: 0 }, 5: { x: 1, y: 0, z: 0 },
};
// minecraft:facing_direction (newer string trait) -> same offsets.
const FACING_STRING_OFFSETS = {
    down: { x: 0, y: -1, z: 0 }, up: { x: 0, y: 1, z: 0 },
    north: { x: 0, y: 0, z: -1 }, south: { x: 0, y: 0, z: 1 },
    west: { x: -1, y: 0, z: 0 }, east: { x: 1, y: 0, z: 0 },
};

// Read a piston's push direction. Different versions/blocks expose it as either
// the legacy integer `facing_direction` or the string `minecraft:facing_direction`,
// so try both before giving up.
function pistonFacingOffset(pistonBlock) {
    try {
        const perm = pistonBlock.permutation;
        const f = perm.getState("facing_direction");
        if (f !== undefined && f !== null && PISTON_FACING_OFFSETS[f]) return PISTON_FACING_OFFSETS[f];
        const s = perm.getState("minecraft:facing_direction");
        if (typeof s === "string" && FACING_STRING_OFFSETS[s]) return FACING_STRING_OFFSETS[s];
        return null;
    } catch (e) { return null; }
}

// Pop a piston that is set up to push a container, returning it as an item.
// A player is passed only when we can attribute it (placement); the sweep passes
// null and only removes + alerts, to avoid escalating the wrong nearby player.
function neutralizePistonSetup(pistonBlock, containerName, player) {
    try {
        const dimension = pistonBlock.dimension;
        const loc = { x: pistonBlock.location.x, y: pistonBlock.location.y, z: pistonBlock.location.z };
        const pistonType = pistonBlock.typeId;
        dimension.setBlockType(loc, "minecraft:air");
        try { dimension.spawnItem(new ItemStack(pistonType, 1), { x: loc.x + 0.5, y: loc.y + 0.5, z: loc.z + 0.5 }); } catch (e) {}
        broadcastAlert(`§fA §cpiston ${containerName} dupe§f was blocked at ${Math.floor(loc.x)}, ${Math.floor(loc.z)}!`);
        if (player) {
            recordDupeAttempt(player);
            recordDupeHistory(player.name, `Piston Dupe: ${containerName}`, player.dimension.id);
        }
        for (const p of dimension.getPlayers({ location: loc, maxDistance: 16 })) {
            try { p.playSound("note.bass", { pitch: 0.5, volume: 1 }); } catch (e) {}
        }
    } catch (e) {}
}

// TNT dupers work by a piston moving a TNT block — either directly, or stuck to a
// slime/honey block that is being pushed. TNT uses the same id as block and item.
function isTntBlock(typeId) {
    return typeId === "minecraft:tnt" || typeId === "minecraft:underwater_tnt";
}

// Sticky blocks drag their neighbours along when pushed; most TNT dupers carry
// the TNT this way.
function isStickyBlock(typeId) {
    return typeId === "minecraft:slime" || typeId === "minecraft:honey_block";
}

// True if any of the 6 blocks touching (x,y,z) is TNT.
function hasAdjacentTnt(dimension, x, y, z) {
    const dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    for (const [dx, dy, dz] of dirs) {
        try {
            const b = dimension.getBlock({ x: x + dx, y: y + dy, z: z + dz });
            if (b && isTntBlock(b.typeId)) return true;
        } catch (e) {}
    }
    return false;
}

// True if any of the 6 blocks touching (x,y,z) is a shulker box.
function hasAdjacentShulker(dimension, x, y, z) {
    const dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    for (const [dx, dy, dz] of dirs) {
        try {
            const b = dimension.getBlock({ x: x + dx, y: y + dy, z: z + dz });
            if (b && b.typeId.endsWith("shulker_box")) return true;
        } catch (e) {}
    }
    return false;
}

// Sweep check (called for each piston found near a player). Reading the piston's
// facing proved unreliable across versions, so we use position, not direction: a
// shulker touching the piston on ANY side pops it (a shulker next to a piston is
// virtually never a legit build). We still trace the push line as a bonus so a
// container behind a pushed block (e.g. a lightning rod), or a chest/barrel in
// the push path, is caught too.
// tntOn: whether TNT counts as dupe-prone, i.e. TNT duping is NOT allowed. With it
// false (the default) this behaves exactly as it did before TNT support existed.
function checkPistonSetup(pistonBlock, dimension, tntOn = false) {
    try {
        const px = pistonBlock.location.x, py = pistonBlock.location.y, pz = pistonBlock.location.z;
        if (hasAdjacentShulker(dimension, px, py, pz)) { neutralizePistonSetup(pistonBlock, "shulker_box", null); return; }
        const off = pistonFacingOffset(pistonBlock);
        if (!off) return; // push-line bonus needs facing; adjacency above already ran
        for (let i = 1; i <= 12; i++) {
            const cx = px + off.x * i, cy = py + off.y * i, cz = pz + off.z * i;
            const b = dimension.getBlock({ x: cx, y: cy, z: cz });
            if (!b) return;
            const t = b.typeId;
            if (isPistonDupeContainer(t)) { neutralizePistonSetup(pistonBlock, t.replace("minecraft:", ""), null); return; }
            if (hasAdjacentShulker(dimension, cx, cy, cz)) { neutralizePistonSetup(pistonBlock, "shulker_box", null); return; }
            // TNT only counts when this piston would actually move it: in the push
            // line, or stuck to a slime/honey block in the push line. TNT that merely
            // sits next to a piston isn't moved by it, so it's left alone.
            if (tntOn && isTntBlock(t)) { neutralizePistonSetup(pistonBlock, "TNT", null); return; }
            if (tntOn && isStickyBlock(t) && hasAdjacentTnt(dimension, cx, cy, cz)) { neutralizePistonSetup(pistonBlock, "TNT", null); return; }
            if (isImmovableForPiston(t)) return; // air/obsidian/gap — nothing pushed past here
        }
    } catch (e) {}
}

// Placement detector: catch the obvious "piston aimed straight at a container"
// setup the moment it is built, attributed to (and escalating) the placer.
world.afterEvents.playerPlaceBlock.subscribe((event) => {
    if (!getPistonProtectionSetting()) return;
    try {
        const player = event.player;
        const block = event.block;
        const dimension = block.dimension;
        if (isPistonType(block.typeId)) {
            const off = pistonFacingOffset(block);
            if (!off) return;
            const front = dimension.getBlock({ x: block.location.x + off.x, y: block.location.y + off.y, z: block.location.z + off.z });
            if (front && isPistonDupeContainer(front.typeId)) {
                const name = front.typeId.replace("minecraft:", "");
                system.run(() => neutralizePistonSetup(block, name, player));
            }
        } else if (isPistonDupeContainer(block.typeId)) {
            for (const key in PISTON_FACING_OFFSETS) {
                const o = PISTON_FACING_OFFSETS[key];
                const nb = dimension.getBlock({ x: block.location.x - o.x, y: block.location.y - o.y, z: block.location.z - o.z });
                if (nb && isPistonType(nb.typeId)) {
                    const nbOff = pistonFacingOffset(nb);
                    if (nbOff && nbOff.x === o.x && nbOff.y === o.y && nbOff.z === o.z) {
                        const name = block.typeId.replace("minecraft:", "");
                        system.run(() => neutralizePistonSetup(nb, name, player));
                        break;
                    }
                }
            }
        }
    } catch (e) {}
});

// --- DUPED-CONTAINER-ITEM CLEANUP ---
// Geometry-independent safety net: when a piston dupe fires it drops the extra
// container as an item entity. If two or more of the SAME container item appear
// at the same spot next to a piston within ~1s, the extras are the duped copies
// — delete them (keeping one). Scoped to piston-adjacent drops so ordinary
// shulker drops from breaking/dropping are never touched.
const recentContainerDrops = new Map(); // "x,y,z" -> count within the window

function pistonWithin(dimension, loc, radius) {
    const bx = Math.floor(loc.x), by = Math.floor(loc.y), bz = Math.floor(loc.z);
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dy = -radius; dy <= radius; dy++) {
            for (let dz = -radius; dz <= radius; dz++) {
                try {
                    const b = dimension.getBlock({ x: bx + dx, y: by + dy, z: bz + dz });
                    if (b && isPistonType(b.typeId)) return true;
                } catch (e) {}
            }
        }
    }
    return false;
}

world.afterEvents.entitySpawn.subscribe((event) => {
    if (!getPistonProtectionSetting()) return;
    try {
        const ent = event.entity;
        if (!ent || ent.typeId !== "minecraft:item") return;
        const stack = ent.getComponent("minecraft:item")?.itemStack;
        if (!stack) return;
        const id = stack.typeId;
        // Containers always; TNT as well unless TNT duping is allowed.
        if (!isPistonDupeContainer(id) && !(isTntBlock(id) && !getAllowTntDupeSetting())) return;
        const dimension = ent.dimension;
        const loc = ent.location;
        if (!pistonWithin(dimension, loc, 3)) return; // only near a piston
        // Keyed by item type as well as position, so two *different* items landing
        // on the same block never count as one duplicated pair.
        const key = `${id}@${Math.floor(loc.x)},${Math.floor(loc.y)},${Math.floor(loc.z)}`;
        const count = (recentContainerDrops.get(key) || 0) + 1;
        recentContainerDrops.set(key, count);
        if (count === 1) {
            // First copy is the legitimate one; keep it, and start the window.
            system.runTimeout(() => recentContainerDrops.delete(key), 20);
            return;
        }
        // Second+ identical container item at this spot near a piston = duped.
        system.run(() => {
            try { ent.remove(); } catch (e) {}
            broadcastAlert(`§fA §cpiston ${stack.typeId.replace("minecraft:", "")} dupe§f was cleaned up at ${Math.floor(loc.x)}, ${Math.floor(loc.z)}!`);
        });
    } catch (e) {}
});

// --- NETHER PORTAL ITEM DUPE PROTECTION ---
// Tossing a container as a dropped item into a nether portal and force-quitting
// duplicates it: the item transfers to the nether while the force-quit rolls the
// inventory back to still holding it. The force-quit is invisible to scripts, so
// we deny the vector — a container item sitting in a nether portal is removed
// before it can transfer, so the nether copy never exists. Container items are
// essentially never tossed through portals in normal play (you carry them).
function scanPortalItems() {
    if (!getPortalProtectionSetting()) return;
    const allowTnt = getAllowTntDupeSetting();
    for (const player of world.getPlayers()) {
        const dimension = player.dimension;
        let items;
        try { items = dimension.getEntities({ type: "minecraft:item", location: player.location, maxDistance: 16 }); }
        catch (e) { continue; }
        for (const ent of items) {
            try {
                const stack = ent.getComponent("minecraft:item")?.itemStack;
                if (!stack) continue;
                // Containers always; TNT as well unless TNT duping is allowed.
                if (!isPistonDupeContainer(stack.typeId) && !(isTntBlock(stack.typeId) && !allowTnt)) continue;
                const block = dimension.getBlock(ent.location);
                if (!block || block.typeId !== "minecraft:portal") continue; // nether portal block
                const loc = { x: ent.location.x, y: ent.location.y, z: ent.location.z };
                const name = stack.typeId.replace("minecraft:", "");
                ent.remove();
                broadcastAlert(`§fA §c${name} nether-portal dupe§f was blocked at ${Math.floor(loc.x)}, ${Math.floor(loc.z)}!`);
                recordDupeHistory(player.name, `Nether Portal Dupe: ${name}`, player.dimension.id);
                for (const p of dimension.getPlayers({ location: loc, maxDistance: 16 })) {
                    try { p.playSound("note.bass", { pitch: 0.5, volume: 1 }); } catch (e) {}
                }
            } catch (e) {}
        }
    }
}

system.runInterval(scanPortalItems, 5);
