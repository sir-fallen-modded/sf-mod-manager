extends Node
## Sir Fallen mod loader -- the bootstrap (SFBoot).
##
## The mod manager copies the Steam game's exe into its own runtime folder and
## writes override.cfg next to it. That makes this script the FIRST autoload,
## before any of the game's own. In _init, before any game script has run, it:
##
##   1. reads the launch file (a plain file read), then checks the game is using
##      the mods' data folder that file names as user:// (SirFallenMods, or
##      SirFallenModsNext for the workspace build) and that no game autoload
##      has started yet. Otherwise it stops the game before anything can touch a
##      save or Steam. The game's own save is the real one (%APPDATA%\SirFallen)
##      when the launch file says "game_save": "SirFallen" (Mod API's
##      SaveAndLoad link moves the save and settings paths there); an agent's
##      test launch keeps it in user:// (SirFallenModdedAgent);
##   2. lists each mod zip before mounting it (no native libraries, no "..", a
##      resource pack only pictures, sounds and fonts), checks its sha256, mounts
##      it and reads its manifest (v1 manifests are read the v2 way);
##   3. checks the mods together: the SF API level Mod API provides, claims, replaced
##      functions (two mods can't replace one; nobody replaces what Mod API protects);
##   4. applies resource packs (sfboot/packs.gd). Before any chain: packs carry
##      no code and packs.gd names no game script, so nothing in it depends on
##      the chains, and game scripts the chains compile then preload the packs'
##      pictures and sounds instead of the game's;
##   5. installs the LOWER links of every autoload chain (e.g. Mod API's Stats
##      link under a mod's), because the next step names autoloads;
##   6. puts the Steam gate in front of GlobalSteam (singletons/steam.gd): every
##      method that writes to Steam (leaderboard and ghost uploads, lobbies) is
##      replaced by one that only logs the call. Achievements and stats
##      (PROGRESS_METHODS) go through when the launch file allows them
##      ("steam_progress") and progress counts (Mod API: no assisted mode such as
##      TAS or practice this run, and not a Level Editor level). The gate is
##      generated from the live script's own method list, so it fits whatever
##      steam.gd the Steam build ships (its pack is encrypted; we can't read it).
##      Loading steam.gd compiles the top links of the autoloads it names
##      (Stats, SaveAndLoad, MPManager, RaceManager), on top of step 5's links;
##   7. chains the rest in load order, Mod API's at the bottom, parents before
##      children: each link compiles against the one under it, then takes over
##      the script's path (SPEC.md section 2), and reports drift and overlaps;
##   8. writes sf_report.json for the manager.
##
## It never writes a save itself. Anything unsafe stops the game with a message box.

const LOADER_VERSION := "1.0.0"
const REPORT_FORMAT := 2
## The mods' data folders a launch may use (SPEC 12): live, and the workspace build.
## SirFallenModdedAgent: the folder agents test with (sfmod devprep, never the manager).
## SirFallenModded: the same folder under its old name, for a format-1 launch file.
const USER_DIRS := ["SirFallenMods", "SirFallenModsNext", "SirFallenModdedAgent", "SirFallenModded"]
## What a format-1 launch file (the friends-test manager) means.
const V1_USER_DIR := "SirFallenModded"
const STEAM_SCRIPT := "res://singletons/steam.gd"
const PACKS_SCRIPT := "res://sfboot/packs.gd"
const MUST_NOT_BE_LOADED_YET := [
	"res://singletons/utils.gd",
	"res://singletons/stats.gd",
	"res://singletons/steam.gd",
	"res://save_and_load/save_and_load.gd",
]
# Manifest flags are a closed set now (SPEC 1.1); v1 flags turn into fields (1.3).
const KNOWN_FLAGS := ["hud_toggle"]
const TAS_KEYS_ACTIONS := ["ghost_online", "controller_ghost_online", "countdown", "controller_countdown"]
# Godot calls these on every level itself: a link never calls super in them.
const NEVER_SUPER := ["_init", "_static_init", "_notification"]
# Never in any mod zip (SPEC 7.4): native code and programs.
const CODE_FORBIDDEN_EXT := ["dll", "so", "dylib", "gdextension", "gdnlib", "pck", "exe", "bat", "cmd", "ps1", "sh"]
# A resource pack holds only these (SPEC 7.2).
const PACK_META_FILES := ["manifest.json", "preview.png", "LICENSE", "LICENSE.txt", "README.md", "CREDITS.txt"]
const PACK_EXT := ["png", "jpg", "jpeg", "webp", "ogg", "wav", "mp3", "ttf", "otf", "woff", "woff2"]
# Steam writes the gate must cover (3.000.007 names). If one is missing, the
# game's Steam code has changed and the gate can't be trusted: stop.
const REQUIRED_GATES := [
	"setAchievement", "steam_set_stat_int", "upload_leaderboard_score",
	"upload_chained_score", "upload_ghost", "host_lobby", "join_lobby",
]
# Gated: anything that writes to Steam or joins other players.
const GATE_PATTERN := "(?i)(achiev|upload|submit|set_stat|setstat|store_?stat|file_?write|file_?share|attach|lobby|auto_online_connect|create_?leaderboard)"
# Never gated: reads, and engine callbacks.
const NEVER_GATE_PATTERN := "(?i)(^|_)(get|is|has)_|^(request|download|find|_init$|_ready$|_enter_tree$|_exit_tree$|_process$|_physics_process$|_notification$|_input$|_unhandled_input$)"
# Achievements and stats: to Steam when the launch allows it ("steam_progress")
# and progress counts (ModAPI.progress_counts: not an assisted run, not a Level
# Editor level); otherwise only logged.
const PROGRESS_METHODS := ["setAchievement", "steam_set_stat_int"]
# The real save folder (in %APPDATA%) the launch file may name as "game_save".
const GAME_SAVE_DIR := "SirFallen"
## The agents' test folder: never the real save, never achievements.
const AGENT_USER_DIR := "SirFallenModdedAgent"
# Allowed, except for these first arguments: find_leaderboard() is find-OR-CREATE
# on Steam, so a board named after a modded level would be created there.
const ARG_GUARDS := {"find_leaderboard": "custom"}

var report := {}
var exe_dir := ""
var report_path := ""
var blocked_calls: Array = []
var gate_script: GDScript = null
## Manifests (read the v2 way) in launch order: code mods in load order, then
## resource packs, highest priority first. ModAPI reads this and the vars below.
var mods: Array = []
var flags := {}
var configs := {}
var edition := "live"
var server_url := ""
var claims := {}             # claim name -> the mod id that claimed it
var reserved_actions: Array = []
var core_api := 1
var warnings: Array = []
var _ext_scripts := {}       # target path -> top link installed
var _findings: Array = []    # overlap findings (SPEC 5.2)
var _overlap_targets := {}
var _want_user_dir := V1_USER_DIR
var _game_save := ""            # "" (saves stay in user://) or GAME_SAVE_DIR
var _steam_progress := false    # achievements and stats may reach Steam


func _init() -> void:
	Engine.set_meta("sfboot", self)
	exe_dir = OS.get_executable_path().get_base_dir()
	report_path = exe_dir.path_join("sf_report.json")
	report["format"] = REPORT_FORMAT
	report["loader"] = LOADER_VERSION
	report["time"] = Time.get_datetime_string_from_system()
	report["engine"] = Engine.get_version_info().get("string", "")
	report["exe"] = OS.get_executable_path()
	report["user_args"] = Array(OS.get_cmdline_user_args())

	# 1. Safety first.
	var early := []
	for p in MUST_NOT_BE_LOADED_YET:
		if ResourceLoader.has_cached(p):
			early.append(p)
	report["loaded_before_boot"] = early
	# The launch file says which modded save folder this launch uses (next or
	# live edition). Reading it is a plain file read: nothing of the game runs.
	if not _read_launch():
		return
	var ud := OS.get_user_data_dir()
	report["user_dir"] = ud
	if not ud.replace("\\", "/").ends_with("/" + _want_user_dir):
		_fail("The modded save folder (%s) is not in use (the game would save to %s).\nStopping before the game touches any save." % [_want_user_dir, ud])
		return
	# A game script that is only loaded (compiled) has run no code: the Phase 0
	# test (2026-12-06) found utils/stats/save_and_load already compiled here.
	# What matters is whether a game autoload was already CREATED: Godot creates
	# them one by one in this order, and pass 1 makes each name a null
	# placeholder until its node exists.
	var before := []
	for p in ProjectSettings.get_property_list():
		var n: String = p["name"]
		if not n.begins_with("autoload/"):
			continue
		if n == "autoload/SFBoot":
			break
		before.append("%s (%s)" % [n.trim_prefix("autoload/"), str(ProjectSettings.get_setting(n)).trim_prefix("*")])
	# (No compile probe here: compiling a script that names Utils/Stats before
	# the mod zips are mounted fails, because those autoloads point at Mod API's
	# extensions inside the zips, and Godot then marks every script depending on
	# them as broken. Stage 3, 2026-12-06. The order above is reliable: stage 1.)
	report["autoloads_before_boot"] = before
	if not before.is_empty():
		_fail("Some of the game's autoloads started before the mod loader:\n%s\nStopping before the game touches any save." % "\n".join(PackedStringArray(before)))
		return

	# 2. Mods: mounted, then checked together.
	if not _mount_mods():
		return
	if not _check_mods():
		return
	# 3. Resource packs (sfboot/packs.gd). Packs carry no code, and packs.gd
	#    names no game autoload or class, so loading it compiles no game script
	#    (that would break the chains below). Done before any chain so game
	#    scripts they compile preload the packs' files (SPEC_NOTES [3a] 7.4).
	if not _apply_packs():
		return
	# 4. The lower links of every autoload chain (Mod API's Stats link under a
	#    mod's). The gate loads steam.gd, which names Stats, SaveAndLoad,
	#    MPManager and RaceManager: naming an autoload compiles its TOP link,
	#    and that link must find every link under it in place, or it binds to
	#    the game's script and skips Mod API's (agent test 1.3, 2026-12-13).
	if not _install_autoload_bases():
		return
	# 5. The gate goes in before any mod's extension of steam.gd, so it sits
	#    directly above the game's code and every mod's code sits above it.
	if not _install_gate():
		return
	# 6. The rest of the extensions, chained.
	if not _install_extensions():
		return
	_check_autoloads()
	report["warnings"] = warnings
	report["boot"] = "ok"
	_write_report()
	print("[SFBoot] ok: %d mod(s), %d Steam write method(s) gated, %d game script(s) extended" % [mods.size(), report.get("gated", []).size(), _ext_scripts.size()])


# --- called from elsewhere ----------------------------------------------------

# The generated gate calls this instead of the real Steam write.
func blocked(method: String, args: Array) -> void:
	var parts := PackedStringArray()
	for a in args:
		parts.append(str(a).left(80))
	var line := "%s GlobalSteam.%s(%s)" % [Time.get_time_string_from_system(), method, ", ".join(parts)]
	print("[SFBoot] blocked ", line)
	blocked_calls.append(line)
	if blocked_calls.size() > 200:
		blocked_calls = blocked_calls.slice(-200)
	report["blocked_calls"] = blocked_calls
	report["blocked_total"] = int(report.get("blocked_total", 0)) + 1
	_write_report()


# ModAPI calls this once the game's own autoloads (and Steam) are up, and again
# when a mod registers a hook later: its registrations and warnings.
# The real save folder (absolute), or "" when the game's save stays in user://.
func game_save_dir() -> String:
	if _game_save == "":
		return ""
	return OS.get_data_dir().path_join(_game_save)


# The gate asks this before an achievement or stat reaches Steam.
func steam_progress_allowed() -> bool:
	if not _steam_progress:
		return false
	var api = Engine.get_main_loop().root.get_node_or_null("ModAPI") if Engine.get_main_loop() is SceneTree else null
	if api != null and api.has_method("progress_counts"):
		return bool(api.progress_counts())   # not assisted, not a Level Editor level
	return api != null and api.has_method("run_assisted") and not api.run_assisted()


func mod_ready(info: Dictionary) -> void:
	report["after_startup"] = info
	var regs = info.get("registrations")
	if regs is Dictionary:
		report["registrations"] = regs
	var w = info.get("warnings")
	if w is Array:
		for x in w:
			if not warnings.has(str(x)):
				warnings.append(str(x))
	report["warnings"] = warnings
	_write_report()


# --- launch file and mounting ---------------------------------------------------

func _launch_file() -> String:
	for a in OS.get_cmdline_user_args():
		if a.begins_with("--sf-launch="):
			return a.trim_prefix("--sf-launch=")
	return exe_dir.path_join("sf_launch.json")


var _launch := {}

func _read_launch() -> bool:
	var path := _launch_file()
	report["launch_file"] = path
	if not FileAccess.file_exists(path):
		_fail("This copy of Sir Fallen is the modded one. Start it from the Sir Fallen Mod Manager (no launch file at %s)." % path)
		return false
	var data = JSON.parse_string(FileAccess.get_file_as_string(path))
	if typeof(data) != TYPE_DICTIONARY:
		_fail("The launch file %s is not valid JSON." % path)
		return false
	_launch = data
	var fmt := int(data.get("format", 1))
	report["launch_format"] = fmt
	report["profile"] = str(data.get("profile", ""))
	if data.has("report") and str(data["report"]) != "":
		report_path = str(data["report"])
	if fmt >= 2:
		edition = str(data.get("edition", "next"))
		server_url = str(data.get("server", ""))
		_want_user_dir = str(data.get("user_dir", ""))
		_game_save = str(data.get("game_save", ""))
		_steam_progress = data.get("steam_progress", false) == true
	else:
		edition = "live"
		server_url = ""
		_want_user_dir = V1_USER_DIR
	report["edition"] = edition
	report["expected_user_dir"] = _want_user_dir
	if not USER_DIRS.has(_want_user_dir):
		_fail("The launch file asks for the save folder \"%s\", which isn't a modded one. Stopping before the game touches any save." % _want_user_dir)
		return false
	if _game_save != "" and _game_save != GAME_SAVE_DIR:
		_fail("The launch file names \"%s\" as the game's save folder; only %s is allowed. Stopping before the game touches any save." % [_game_save, GAME_SAVE_DIR])
		return false
	# An agent's test launch never uses the real save or reaches achievements.
	if _want_user_dir == AGENT_USER_DIR:
		_game_save = ""
		_steam_progress = false
	report["game_save"] = _game_save
	report["steam_progress"] = _steam_progress
	configs = data.get("configs", {}) if data.get("configs", {}) is Dictionary else {}
	return true


## Why a mod zip may not be mounted, or "" (SPEC 7.4: listed before mounting).
func _zip_problem(zip: String, mid: String, typ: String, is_core := false) -> String:
	var zr := ZIPReader.new()
	if zr.open(zip) != OK:
		return "the game can't read it as a zip file"
	var files := zr.get_files()
	zr.close()
	var meta_dir := "sfmods/%s/" % mid
	var pack_dir := "sfpacks/%s/" % mid
	for f in files:
		if f == "" or f.begins_with("/") or f.contains("\\") or f.contains(":") or f.split("/").has(".."):
			return "it has a file outside the game's folders (%s)" % f
		if f.ends_with("/"):
			continue
		if CODE_FORBIDDEN_EXT.has(f.get_extension().to_lower()):
			return "it contains a native library or program (%s)" % f
		if f.begins_with("sfboot/"):
			return "it contains files of the mod loader itself (%s)" % f
		# SPEC 1.6: no file the game has (e.g. singletons/steam.gd.remap would
		# put another steam.gd under the gate's feet) and none an earlier mod
		# (Mod API first) already mounted. Only Mod API replaces game files.
		if not is_core and FileAccess.file_exists("res://" + f):
			return "it has a file that the game or another mod already has (%s)" % f
		if typ == "pack":
			var ok := false
			if f.begins_with(meta_dir):
				ok = PACK_META_FILES.has(f.trim_prefix(meta_dir))
			elif f.begins_with(pack_dir):
				var rel := f.trim_prefix(pack_dir)
				ok = PACK_EXT.has(rel.get_extension().to_lower()) and not rel.begins_with("sfmods/") \
						and not rel.begins_with("sfpacks/") and not rel.begins_with("sfboot/")
			if not ok:
				return "a resource pack may only hold pictures, sounds and fonts (%s)" % f
	return ""


func _yes(v) -> bool:
	if v:
		return true
	return false


## A manifest read the v2 way (SPEC 1.3): "_v" is 1 or 2; v1 flags tas_keys and
## practice_keys become reserved_actions and a dev_console_key claim; flags
## other than hud_toggle are dropped and listed in "_ignored_flags".
func _normalize(raw: Dictionary) -> Dictionary:
	var v: Dictionary = raw.duplicate(true)
	var ver := 2 if int(raw.get("manifest", 1)) == 2 else 1
	v["_v"] = ver
	if not v.has("type"):
		v["type"] = "code"
	if not v.has("sf_api"):
		v["sf_api"] = 1
	for k in ["claims", "reserved_actions", "extensions", "autoloads", "protected"]:
		if not (v.get(k) is Array):
			v[k] = []
	var cl: Array = (v["claims"] as Array).duplicate()
	var ra: Array = (v["reserved_actions"] as Array).duplicate()
	var kept := {}
	var ignored := []
	var fl = raw.get("flags", {})
	if fl is Dictionary:
		for k in fl:
			var fname := str(k)
			var on := _yes(fl[k])
			if KNOWN_FLAGS.has(fname):
				kept[fname] = on
			elif ver == 1 and fname == "tas_keys":
				if on:
					for a in TAS_KEYS_ACTIONS:
						if not ra.has(a):
							ra.append(a)
			elif ver == 1 and fname == "practice_keys":
				if on and not cl.has("dev_console_key"):
					cl.append("dev_console_key")
			else:
				ignored.append(fname)
	v["claims"] = cl
	v["reserved_actions"] = ra
	v["flags"] = kept
	v["_ignored_flags"] = ignored
	return v


func _mount_mods() -> bool:
	var mounted := []
	var ignored := {}
	for m in _launch.get("mods", []):
		if not (m is Dictionary):
			_fail("The launch file's mod list is broken.")
			return false
		var mid := str(m.get("id", ""))
		var typ := str(m.get("type", "code"))
		var zip := str(m.get("zip", ""))
		# One zip per id, and only the first entry may be Mod API (_check_mods
		# wants it first): a second copy would mount over the first's files.
		for done in mounted:
			if str(done["id"]) == mid:
				_fail("The launch file lists %s twice. Update the mod manager." % mid)
				return false
		if mid == "modapi" and not mounted.is_empty():
			_fail("Sir Fallen Mod API must come first in the launch file. Update the mod manager.")
			return false
		if zip.is_relative_path():
			zip = exe_dir.path_join(zip)
		if not FileAccess.file_exists(zip):
			_fail("A mod file is missing: %s" % zip)
			return false
		var sha := FileAccess.get_sha256(zip)
		if sha != str(m.get("sha256", "")).to_lower():
			_fail("A mod file does not match its checksum: %s\nThe manager will download it again." % zip)
			return false
		var why := _zip_problem(zip, mid, typ, mid == "modapi" and mounted.is_empty())
		if why != "":
			_fail("The mod file for %s was refused: %s.\n%s" % [mid, why, zip])
			return false
		if not ProjectSettings.load_resource_pack(zip, true):
			_fail("The game could not load the mod file %s" % zip)
			return false
		var man_path := "res://sfmods/%s/manifest.json" % mid
		var raw = JSON.parse_string(FileAccess.get_file_as_string(man_path))
		if typeof(raw) != TYPE_DICTIONARY or str(raw.get("id", "")) != mid:
			_fail("The mod file %s has no manifest for %s." % [zip, mid])
			return false
		var man := _normalize(raw)
		if str(man["type"]) != typ:
			_fail("%s is a %s, but the manager started it as a %s." % [mid, man["type"], typ])
			return false
		mods.append(man)
		for k in man["flags"]:
			if _yes(man["flags"][k]):
				flags[str(k)] = true
		if not (man["_ignored_flags"] as Array).is_empty():
			ignored[mid] = man["_ignored_flags"]
		mounted.append({"id": mid, "version": str(man.get("version", "")), "type": typ, "manifest": int(man["_v"]),
				"source": str(m.get("source", "")), "zip": zip, "sha256": sha})
	report["mods"] = mounted
	report["flags"] = flags
	report["ignored_flags"] = ignored
	return true


# --- the mods together ----------------------------------------------------------

func _mod_name(mid: String) -> String:
	if mid == "modapi":
		return "Sir Fallen Mod API"
	for m in mods:
		if str(m.get("id", "")) == mid:
			return str(m.get("name", mid))
	return mid


func _names(ids: Array) -> String:
	var n := PackedStringArray()
	for i in ids:
		n.append(_mod_name(str(i)))
	if n.size() <= 1:
		return "".join(n)
	return ", ".join(n.slice(0, n.size() - 1)) + " and " + n[n.size() - 1]


func _stem(target: String) -> String:
	return target.get_file().get_basename()


func _finding(severity: String, kind: String, text: String, ids: Array, target := "", method := "") -> void:
	_findings.append({"severity": severity, "kind": kind, "target": target, "method": method, "mods": ids, "text": text})


## An error the mods can't run with: it goes into the report, then the game stops.
func _refuse(kind: String, text: String, ids: Array, target := "", method := "") -> void:
	_finding("error", kind, text, ids, target, method)
	_write_overlaps()
	# Mod API can't be turned off, so with one other mod that is the one to turn off.
	var others := []
	for i in ids:
		if str(i) != "modapi" and not others.has(str(i)):
			others.append(str(i))
	if others.size() == 1:
		_fail(text + "\n\nTurn %s off in the mod manager." % _mod_name(others[0]))
	else:
		_fail(text + "\n\nTurn one of them off in the mod manager.")


func _check_mods() -> bool:
	if mods.is_empty() or str(mods[0].get("id", "")) != "modapi":
		_fail("Sir Fallen Mod API must come first in the launch file. Update the mod manager.")
		return false
	core_api = int(mods[0].get("sf_api", 1))
	report["api"] = core_api
	var claim_list := {}
	var reserved_by := {}
	var autoload_owner := {}
	for man in mods:
		var mid := str(man["id"])
		if mid != "modapi" and int(man.get("sf_api", 1)) > core_api:
			_fail("%s needs a newer Sir Fallen Mod API (SF API %d; this one has %d). Update the mod manager." % [_mod_name(mid), int(man.get("sf_api", 1)), core_api])
			return false
		if str(man["type"]) == "pack":
			if not (man["extensions"] as Array).is_empty() or not (man["autoloads"] as Array).is_empty():
				_fail("%s is a resource pack but has code in its manifest." % _mod_name(mid))
				return false
			continue
		if int(man["_v"]) < 2 and mid != "modapi" and not (man["extensions"] as Array).is_empty():
			_fail("%s was made for the old Core (before Mod API) and extends game scripts; only Mod API could then. Update the mod." % _mod_name(mid))
			return false
		for c in man["claims"]:
			var cn := str(c)
			var who: Array = claim_list.get(cn, [])
			if not who.has(mid):
				who.append(mid)
			claim_list[cn] = who
			if not claims.has(cn):
				claims[cn] = mid
		for a in man["reserved_actions"]:
			var an := str(a)
			var who2: Array = reserved_by.get(an, [])
			if not who2.has(mid):
				who2.append(mid)
			reserved_by[an] = who2
			if not reserved_actions.has(an):
				reserved_actions.append(an)
		for al in man["autoloads"]:
			if not (al is Dictionary) or _yes(al.get("stub", false)):
				continue
			var aname := str(al.get("name", ""))
			if autoload_owner.has(aname) and autoload_owner[aname] != mid:
				_refuse("autoload_twice", "%s both add the autoload %s." % [_names([autoload_owner[aname], mid]), aname], [autoload_owner[aname], mid])
				return false
			autoload_owner[aname] = mid
	report["claims"] = claim_list
	report["reserved_actions"] = reserved_by
	for cn in claim_list:
		if (claim_list[cn] as Array).size() > 1:
			_refuse("claim_twice", "%s both claim \"%s\"; only one can be on." % [_names(claim_list[cn]), cn], claim_list[cn])
			return false
	for an in reserved_by:
		if (reserved_by[an] as Array).size() > 1:
			_finding("info", "reserved_shared", "%s both reserve the \"%s\" keys." % [_names(reserved_by[an]), an], reserved_by[an])
	# Replaced functions (SPEC 5.3): two mods can't replace one; nobody
	# replaces a function Mod API protects (the fixes everyone gets).
	var protected: Array = mods[0].get("protected", [])
	var replacer := {}
	for man in mods:
		var mid := str(man["id"])
		if mid == "modapi":
			continue
		for e in man["extensions"]:
			if not (e is Dictionary):
				continue
			var t := str(e.get("target", ""))
			var reps = e.get("replaces", [])
			if not (reps is Array):
				continue
			for f in reps:
				var key := "%s:%s" % [t, str(f)]
				if protected.has(key):
					_refuse("replace_protected", "%s replaces %s.%s, which Sir Fallen Mod API protects (a fix everyone gets)." % [_mod_name(mid), _stem(t), f], [mid], t, str(f))
					return false
				if replacer.has(key) and replacer[key] != mid:
					_refuse("replace_twice", "%s both replace %s.%s; only one can." % [_names([replacer[key], mid]), _stem(t), f], [replacer[key], mid], t, str(f))
					return false
				replacer[key] = mid
	return true


# --- the Steam gate -----------------------------------------------------------

var steam_ext_script: Script = null   # Mod API's extension of steam.gd, under the gate


func _install_gate() -> bool:
	var game_steam := load(STEAM_SCRIPT) as Script
	if game_steam == null:
		_fail("Could not load %s, so Steam writes can't be gated. Stopping." % STEAM_SCRIPT)
		return false
	var gate_re := RegEx.create_from_string(GATE_PATTERN)
	var never_re := RegEx.create_from_string(NEVER_GATE_PATTERN)

	# steam.gd has a class_name (Steam_Client). In this Godot build, nothing may
	# be compiled against a class_name script after its path is taken over
	# (mod-poc lab, 2026-12-06). So Mod API's extension of it is compiled NOW,
	# against the game's script, and the gate is generated on top of it and is
	# the only thing that takes over the path:
	#     gate (outermost)  ->  Mod API's steam extension  ->  the game's steam.gd
	# Write methods Mod API's extension overrides itself are left to it ("delegated");
	# it must block them itself (it routes mod boards elsewhere, never to Steam).
	var parent: Script = game_steam
	var parent_path := STEAM_SCRIPT
	var delegated := []
	var core_own := []    # every method Mod API's extension defines itself
	for man in mods:
		for e in man.get("extensions", []):
			if str(e.get("target", "")) != STEAM_SCRIPT:
				continue
			if str(man.get("id", "")) != "modapi" or parent != game_steam:
				_fail("Only Mod API may extend steam.gd (found %s). Stopping." % man.get("id", "?"))
				return false
			var ext := load(str(e.get("script", ""))) as Script
			if ext == null or not ext.can_instantiate() or ext.get_base_script() != game_steam:
				_fail("Mod API's extension of steam.gd did not compile against this game version (see godot.log). Stopping, so nothing reaches Steam.")
				return false
			parent = ext
			parent_path = str(e["script"])
			steam_ext_script = ext
			# Every function Mod API's extension defines, overrides included:
			# read from its source. (_own_methods() leaves overrides out, since
			# get_script_method_list() lists the base's methods too, so the
			# uploads and find_leaderboard Mod API handles were gated on top of
			# it and never reached Mod API: mod boards got no uploads and
			# "custom..." boards never answered.)
			core_own = _defined_funcs(ext.source_code)
			if core_own.is_empty():
				core_own = _own_methods(ext)   # no source to read: gate more, not less
			for n in core_own:
				if gate_re.search(n) != null and never_re.search(n) == null:
					delegated.append(n)

	var all_names := []
	var gated := []
	var progress := []
	var guarded := []
	var skipped_static := []
	var seen := {}
	var src := "extends \"%s\"\n# Generated by SFBoot: Steam writes are blocked while modded.\n\n" % parent_path
	for m in parent.get_script_method_list():
		var mname := str(m["name"])
		if seen.has(mname):
			continue
		seen[mname] = true
		all_names.append(mname)
		if delegated.has(mname):
			continue
		if int(m.get("flags", 0)) & METHOD_FLAG_STATIC:
			if gate_re.search(mname) != null and never_re.search(mname) == null:
				skipped_static.append(mname)
			continue
		if ARG_GUARDS.has(mname) and (m.get("args", []) as Array).size() >= 1:
			# Mod API's extension overrides it itself: it sends mod boards
			# ("custom...") to their provider and never to Steam, and the rest to
			# the game. Guarding it here blocked that routing too, so a level
			# editor level's leaderboard waited for a 6 s refresh (2026-12-10).
			if core_own.has(mname):
				delegated.append(mname)
				continue
			src += _gate_func(m, str(ARG_GUARDS[mname]))
			guarded.append(mname)
			continue
		if never_re.search(mname) != null or gate_re.search(mname) == null:
			continue
		if PROGRESS_METHODS.has(mname):
			src += _gate_func(m, "", true)
			progress.append(mname)
			continue
		src += _gate_func(m, "")
		gated.append(mname)
	report["steam_methods"] = all_names
	report["gated"] = gated
	report["gated_progress"] = progress
	report["guarded"] = guarded
	report["gate_skipped_static"] = skipped_static
	report["gate_delegated_to_core"] = delegated
	var missing := []
	for n in REQUIRED_GATES:
		if not gated.has(n) and not progress.has(n) and not delegated.has(n):
			missing.append(n)
	if not missing.is_empty():
		report["gate_source"] = src
		_fail("GlobalSteam no longer has %s, so the game's Steam code has changed and the gate can't be trusted. Stopping." % ", ".join(PackedStringArray(missing)))
		return false
	var gate := GDScript.new()
	gate.source_code = src
	var err := gate.reload()
	if err != OK:
		report["gate_source"] = src
		_fail("The Steam gate did not compile (error %d). Stopping, so nothing reaches Steam." % err)
		return false
	gate.take_over_path(STEAM_SCRIPT)
	gate_script = gate
	if load(STEAM_SCRIPT) != gate:
		_fail("The Steam gate could not take the place of steam.gd. Stopping, so nothing reaches Steam.")
		return false
	report["gate_took_over_path"] = true
	return true


func _gate_func(m: Dictionary, guard_prefix: String, progress := false) -> String:
	var args: Array = m.get("args", [])
	var defaults: Array = m.get("default_args", [])
	var first_default := args.size() - defaults.size()
	var params := PackedStringArray()
	var names := PackedStringArray()
	for i in args.size():
		var pname := "p%d" % i
		var t := _type_str(args[i])
		var p := pname if t == "" else "%s: %s" % [pname, t]
		if i >= first_default:
			p += " = " + var_to_str(defaults[i - first_default])
		params.append(p)
		names.append(pname)
	var ret: Dictionary = m.get("return", {})
	var is_void := int(ret.get("type", TYPE_NIL)) == TYPE_NIL and not (int(ret.get("usage", 0)) & PROPERTY_USAGE_NIL_IS_VARIANT)
	var head := "func %s(%s)" % [m["name"], ", ".join(params)]
	var ret_t := _type_str(ret)
	if is_void:
		head += " -> void"
	elif ret_t != "":
		head += " -> " + ret_t
	var block := "\tEngine.get_meta(\"sfboot\").blocked(\"%s\", [%s])\n" % [m["name"], ", ".join(names)]
	block += "\treturn\n" if is_void else "\treturn %s\n" % _default_literal(ret)
	if progress:
		# achievements and stats: through when allowed, else logged like the rest
		var pbody := "\tif Engine.get_meta(\"sfboot\").steam_progress_allowed():\n"
		pbody += ("\t\tsuper(%s)\n\t\treturn\n" if is_void else "\t\treturn super(%s)\n") % ", ".join(names)
		return head + ":\n" + pbody + block + "\n"
	if guard_prefix == "":
		return head + ":\n" + block + "\n"
	var body := "\tif str(p0).begins_with(\"%s\"):\n" % guard_prefix
	body += block.indent("\t")
	body += ("\tsuper(%s)\n" if is_void else "\treturn super(%s)\n") % ", ".join(names)
	return head + ":\n" + body + "\n"


func _type_str(p: Dictionary) -> String:
	var t := int(p.get("type", TYPE_NIL))
	var cn := str(p.get("class_name", ""))
	var hint := int(p.get("hint", 0))
	var hs := str(p.get("hint_string", ""))
	match t:
		TYPE_NIL:
			return ""
		TYPE_OBJECT:
			return cn if cn != "" else "Object"
		TYPE_INT:
			return cn if cn != "" else "int"
		TYPE_ARRAY:
			if hint == PROPERTY_HINT_ARRAY_TYPE and hs != "":
				return "Array[%s]" % hs
			return "Array"
		TYPE_DICTIONARY:
			if hint == PROPERTY_HINT_DICTIONARY_TYPE and hs.contains(";"):
				var kv := hs.split(";")
				return "Dictionary[%s, %s]" % [kv[0], kv[1]]
			return "Dictionary"
	return type_string(t)


func _default_literal(ret: Dictionary) -> String:
	match int(ret.get("type", TYPE_NIL)):
		TYPE_BOOL:
			return "false"
		TYPE_INT:
			return "0"
		TYPE_FLOAT:
			return "0.0"
		TYPE_STRING:
			return "\"\""
		TYPE_STRING_NAME:
			return "&\"\""
		TYPE_ARRAY:
			return "[]"
		TYPE_DICTIONARY:
			return "{}"
		TYPE_NIL, TYPE_OBJECT:
			return "null"
	return type_string(int(ret["type"])) + "()"


# --- extensions: chains of links (SPEC 2) --------------------------------------

func _own_methods(s: Script) -> Array:
	var base := s.get_base_script()
	var inherited := {}
	if base != null:
		for m in base.get_script_method_list():
			inherited[str(m["name"])] = true
	var own := {}
	for m in s.get_script_method_list():
		var n := str(m["name"])
		# "@x_setter" / "@x_getter" are generated by Godot for properties with
		# set/get; they never appear in source, so they aren't drift.
		if not inherited.has(n) and not n.begins_with("@"):
			own[n] = true
	return own.keys()


var _func_re: RegEx = null

## Function names a link's source defines (SPEC 2.2: ^(static\s+)?func\s+(\w+)).
func _defined_funcs(src: String) -> Array:
	if _func_re == null:
		_func_re = RegEx.create_from_string("(?m)^(static\\s+)?func\\s+(\\w+)")
	var out := []
	for m in _func_re.search_all(src):
		var n: String = m.get_string(2)
		if not out.has(n):
			out.append(n)
	return out


## Best effort: does the body of func f call super? (Comments are dropped;
## strings are not, so a "super" in a string counts.)
func _calls_super(src: String, f: String) -> bool:
	var lines := src.split("\n")
	var head := RegEx.create_from_string("^(static\\s+)?func\\s+%s\\b" % f)
	var super_re := RegEx.create_from_string("\\bsuper\\s*[(.]")
	var i := 0
	while i < lines.size():
		if head.search(lines[i]) != null:
			var j := i + 1
			while j < lines.size():
				var ln: String = lines[j]
				if ln != "" and not (ln[0] == " " or ln[0] == "\t" or ln[0] == "#"):
					break
				var cut := ln.find("#")
				if super_re.search(ln if cut < 0 else ln.substr(0, cut)) != null:
					return true
				j += 1
			return false
		i += 1
	return false


## Steps 1-4a of the chains (SPEC 2.2): collect the links, order them, and
## install every LOWER link of every autoload chain. Runs before the gate
## (see _init). _install_extensions() does the rest from _ext.
var _ext := {}

func _install_autoload_bases() -> bool:
	var installed := []
	var failed := []
	var drift := {}
	var autoload_paths := {}
	for p in ProjectSettings.get_property_list():
		var n: String = p["name"]
		if n.begins_with("autoload/"):
			autoload_paths[n.trim_prefix("autoload/")] = str(ProjectSettings.get_setting(n)).trim_prefix("*")
	var class_name_paths := {}
	for g in ProjectSettings.get_global_class_list():
		class_name_paths[str(g.get("path", ""))] = str(g.get("class", ""))

	# 1-2. Collect the links per game script, in load order, and refuse what
	#      can't be chained -- before compiling anything.
	var groups := {}         # target -> [{"man", "e"}], bottom (Mod API) first
	var group_order := []    # targets in the order they first appear
	var depth_hint := {}     # target -> depth from the decompile (sfmod build)
	var replacements := []   # Mod API's full replacements of class_name scripts
	for man in mods:
		if str(man.get("type", "code")) != "code":
			continue
		var mid := str(man["id"])
		for e in man.get("extensions", []):
			if not (e is Dictionary):
				continue
			var target := str(e.get("target", ""))
			var script_path := str(e.get("script", ""))
			# Full replacements (Mod API only; class_name scripts): Mod API's
			# <target>.remap points the game at Mod API's copy. Check it took effect.
			# (Checked after the chains: compiling them names autoloads.)
			if e.has("replace"):
				if mid != "modapi":
					failed.append({"mod": mid, "script": str(e["replace"]), "why": "only Mod API may replace a game script"})
				else:
					replacements.append(e)
				continue
			if target == STEAM_SCRIPT:
				if mid == "modapi":
					installed.append(script_path)   # already under the gate (_install_gate)
				else:
					_finding("error", "steam_target", "%s extends steam.gd; only Sir Fallen Mod API may." % _mod_name(mid), [mid], target)
					failed.append({"mod": mid, "script": script_path, "why": "only Mod API may extend steam.gd"})
				continue
			if class_name_paths.has(target):
				_finding("error", "class_name_target", "%s extends %s.gd, which has a class_name; mods can only reach it through the SF API." % [_mod_name(mid), _stem(target)], [mid], target)
				failed.append({"mod": mid, "script": script_path, "why": "%s has a class_name (%s): mods can't extend it" % [target, class_name_paths[target]]})
				continue
			# exists() doesn't compile it: compiling a child script now would bind
			# it to its parent before the parent's links are in.
			if not ResourceLoader.exists(target):
				failed.append({"mod": mid, "script": script_path, "why": "the game has no " + target})
				continue
			if not groups.has(target):
				groups[target] = []
				group_order.append(target)
			(groups[target] as Array).append({"man": man, "e": e})
			if e.has("depth") and not depth_hint.has(target):
				depth_hint[target] = int(e["depth"])
	if not failed.is_empty():
		return _extension_failures(installed, failed, drift, {})

	# 3. Parents before children. A game script's depth (how many scripts it
	#    sits on) comes from the decompile: sfmod build writes it as "depth".
	#    Reading it from the live script would compile it, and its parent, too
	#    early. Without hints (a dev zip the manager made), manifest order.
	var ordered: Array = group_order.duplicate()
	if depth_hint.size() == ordered.size():
		ordered.sort_custom(func(a, b): return depth_hint[a] < depth_hint[b] if depth_hint[a] != depth_hint[b] else a < b)
	elif not ordered.is_empty():
		warnings.append("Some extensions have no depth hint (not built with sfmod build): game scripts are extended in manifest order.")

	# 4. Each chain, bottom to top. Autoload chains first: any script that names
	#    an autoload (Stats, Utils) makes Godot compile the autoload's top link,
	#    which must find every link under it already in place (SPEC 2.4). So:
	#    every lower link of every autoload, then the autoloads' top links, then
	#    the other game scripts' chains, parents first.
	var ctx := {"links": groups, "autoload_paths": autoload_paths, "drift": drift, "installed": installed,
			"top": {}, "game": {}, "al": {}, "chain": {}, "methods": {}, "link_set": {}, "broken": {}}
	var al_groups := []
	var other_groups := []
	for target in ordered:
		var al_name := ""
		for l in groups[target]:
			if (l["e"] as Dictionary).has("autoload"):
				al_name = str(l["e"]["autoload"])
		ctx["al"][target] = al_name
		if al_name != "":
			al_groups.append(target)
		else:
			other_groups.append(target)
	al_groups.sort()
	# 4a. Every lower link of every autoload chain (now, before the gate).
	#    Naming an autoload anywhere (Mod API's Stats link names Stats, ModAPI and
	#    RaceManager, and those name Stats again) makes Godot compile the
	#    script ProjectSettings has for it, i.e. the chain's TOP link, which
	#    would then bind to the game's script before the links under it are in
	#    (agent test 1.3, 2026-12-13). So while the lower links go in, each
	#    stacked autoload points at a link that is already right: its bottom
	#    link at first, then the link being installed. The nodes themselves are
	#    created from the list Godot read at start, so they still get the top
	#    link; the real paths are put back right after.
	var al_saved := {}   # "autoload/Name" -> the value override.cfg gave it
	for target in al_groups:
		var links: Array = groups[target]
		var key := "autoload/" + str(ctx["al"][target])
		if links.size() > 1 and ProjectSettings.has_setting(key):
			al_saved[key] = ProjectSettings.get_setting(key)
			ProjectSettings.set_setting(key, "*" + str(links[0]["e"].get("script", "")))
	for target in al_groups:
		var links: Array = groups[target]
		var key := "autoload/" + str(ctx["al"][target])
		for i in range(0, links.size() - 1):
			if ctx["broken"].has(target):
				break
			if al_saved.has(key):
				ProjectSettings.set_setting(key, "*" + str(links[i]["e"].get("script", "")))
			var why := _install_link(target, i, ctx)
			if why != "":
				var bad: Dictionary = links[i]
				failed.append({"mod": str(bad["man"]["id"]), "script": str(bad["e"].get("script", "")), "why": why})
				ctx["broken"][target] = true
	for key in al_saved:
		ProjectSettings.set_setting(key, al_saved[key])
	_ext = {"installed": installed, "failed": failed, "drift": drift, "groups": groups,
			"ordered": ordered, "ctx": ctx, "al_groups": al_groups, "other_groups": other_groups,
			"replacements": replacements}
	if not failed.is_empty():
		return _extension_failures(installed, failed, drift, ctx["chain"])
	return true


func _install_steps(steps: Array, groups: Dictionary, ctx: Dictionary, failed: Array) -> void:
	for st in steps:
		var target: String = st[0]
		for i in range(int(st[1]), int(st[2])):
			if ctx["broken"].has(target):
				break
			var why := _install_link(target, i, ctx)
			if why != "":
				var bad: Dictionary = (groups[target] as Array)[i]
				failed.append({"mod": str(bad["man"]["id"]), "script": str(bad["e"].get("script", "")), "why": why})
				ctx["broken"][target] = true


## Steps 4b-5 of the chains, after the gate: the autoloads' top links (the gate
## may already have compiled some of them, on top of their lower links), then
## the other game scripts' chains, parents first, then the checks.
func _install_extensions() -> bool:
	var installed: Array = _ext["installed"]
	var failed: Array = _ext["failed"]
	var drift: Dictionary = _ext["drift"]
	var groups: Dictionary = _ext["groups"]
	var ordered: Array = _ext["ordered"]
	var ctx: Dictionary = _ext["ctx"]
	var replacements: Array = _ext["replacements"]
	var steps := []
	for target in _ext["al_groups"]:
		steps.append([target, (groups[target] as Array).size() - 1, (groups[target] as Array).size()])
	for target in _ext["other_groups"]:
		steps.append([target, 0, (groups[target] as Array).size()])
	_install_steps(steps, groups, ctx, failed)
	for e in replacements:
		var target := str(e.get("target", ""))
		var rs := load(target) as GDScript
		if rs == null or not rs.can_instantiate():
			failed.append({"mod": "modapi", "script": str(e["replace"]), "why": "did not compile (see godot.log)"})
		elif not rs.source_code.contains("GENERATED by sir-fallen-sdk"):
			failed.append({"mod": "modapi", "script": str(e["replace"]), "why": "the game still uses its own " + target + " (the .remap didn't take)"})
		else:
			installed.append(str(e["replace"]))
	var chains: Dictionary = ctx["chain"]
	var link_set: Dictionary = ctx["link_set"]
	var tops: Dictionary = ctx["top"]
	var games: Dictionary = ctx["game"]
	for target in ordered:
		if not tops.has(target):
			continue
		_ext_scripts[target] = tops[target]
		var chain_ids := []
		for c in chains.get(target, []):
			chain_ids.append(c["mod"])
		_overlap_targets[target] = {"chain": chain_ids, "methods": ctx["methods"].get(target, {})}
		_method_findings(target, ctx["methods"].get(target, {}))

	# 5. Chains: a game script whose parent was also extended must sit on the
	#    parent's TOP link, not on an orphaned copy of the original (that happens
	#    when something compiled it before the parent's links were installed) or
	#    on a link in the middle.
	var top_set := {}
	for t in tops:
		top_set[tops[t]] = true
	for t in games:
		var parent: Script = (games[t] as Script).get_base_script()
		while parent != null and parent == gate_script:
			parent = parent.get_base_script()
		if parent == null:
			continue
		if link_set.has(parent) and not top_set.has(parent):
			failed.append({"mod": "modapi", "script": str(t), "why": "it was loaded before all its parent script's extensions were installed (load order)"})
		elif not link_set.has(parent) and parent.resource_path == "":
			failed.append({"mod": "modapi", "script": str(t), "why": "its parent script was loaded before the parent's extension (load order)"})
	if not failed.is_empty():
		return _extension_failures(installed, failed, drift, chains)
	report["extensions"] = installed
	report["extension_failures"] = failed
	report["drift"] = drift
	report["chains"] = chains
	_write_overlaps()
	return true


## Installs link i of target's chain (SPEC 2.2 step 4). Returns why it failed, or "".
func _install_link(target: String, i: int, ctx: Dictionary) -> String:
	var links: Array = ctx["links"][target]
	var man: Dictionary = links[i]["man"]
	var e: Dictionary = links[i]["e"]
	var mid := str(man["id"])
	var script_path := str(e.get("script", ""))
	if i == 0:
		var game := load(target) as Script
		while game != null and game == gate_script:
			game = game.get_base_script()
		if game == null:
			return "the game has no " + target
		ctx["game"][target] = game
		ctx["top"][target] = game
		ctx["chain"][target] = []
		ctx["methods"][target] = {}
		# drift: what the live game's script has compared with the source the
		# bottom link was written against
		var vanilla: Array = e.get("vanilla_methods", [])
		if not vanilla.is_empty():
			var own := _own_methods(game)
			var added_g := []
			var removed := []
			for n in own:
				if not vanilla.has(n):
					added_g.append(n)
			for n in vanilla:
				if not own.has(n):
					removed.append(n)
			var lost_overrides := []
			for n in e.get("overrides", []):
				if removed.has(n):
					lost_overrides.append(n)
			if not added_g.is_empty() or not removed.is_empty():
				ctx["drift"][target] = {"new_in_game": added_g, "gone_from_game": removed, "overrides_of_gone": lost_overrides}
	var top: Script = ctx["top"][target]
	var s := load(script_path) as GDScript
	if s == null or not s.can_instantiate():
		return "did not compile (see godot.log)"
	if s.get_base_script() != top:
		return "was compiled before the link under it (something loaded it, or named its autoload, too early)"
	var inherited := {}
	for mm in top.get_script_method_list():
		inherited[str(mm["name"])] = true
	var decl_over: Array = e.get("overrides", []) if e.get("overrides", []) is Array else []
	var decl_rep: Array = e.get("replaces", []) if e.get("replaces", []) is Array else []
	var methods: Dictionary = ctx["methods"][target]
	var over := []
	var reps := []
	var added := []
	for f in _defined_funcs(s.source_code):
		if not inherited.has(f):
			added.append(f)
			continue
		if NEVER_SUPER.has(f):
			continue
		var how := "replace" if (decl_rep.has(f) and mid != "modapi") else "override"
		if how == "replace":
			reps.append(f)
		else:
			over.append(f)
		var lst: Array = methods.get(f, [])
		lst.append({"mod": mid, "how": how})
		methods[f] = lst
		if not decl_over.has(f) and not decl_rep.has(f):
			_finding("warn", "undeclared_override", "%s changes %s.%s but doesn't list it in overrides or replaces." % [_mod_name(mid), _stem(target), f], [mid], target, f)
		elif how == "override" and mid != "modapi" and not _calls_super(s.source_code, f):
			_finding("warn", "no_super", "%s lists %s.%s in overrides but it doesn't call super()." % [_mod_name(mid), _stem(target), f], [mid], target, f)
	(ctx["chain"][target] as Array).append({"mod": mid, "script": script_path, "overrides": over, "replaces": reps, "added": added})
	var al_name: String = ctx["al"][target]
	if i == links.size() - 1 and al_name != "":
		# The top link of an autoload script keeps its own path: override.cfg
		# points the autoload at it, and Godot creates the autoload from this
		# cached copy, which sits on the links below.
		if ctx["autoload_paths"].get(al_name, "") != script_path:
			return "override.cfg doesn't point %s at it" % al_name
	else:
		s.take_over_path(target)
		if load(target) != s:
			return "could not take the place of " + target
	ctx["link_set"][s] = true
	ctx["top"][target] = s
	(ctx["installed"] as Array).append(script_path)
	return ""


## The findings for one method list of a chain (SPEC 5.2), as sfmod check makes them.
func _method_findings(target: String, methods: Dictionary) -> void:
	for f in methods:
		var entries: Array = methods[f]
		var reps := []
		for x in entries:
			if x["how"] == "replace":
				reps.append(x["mod"])
		if entries.size() >= 2 and reps.is_empty():
			var ids := []
			for x in entries:
				ids.append(x["mod"])
			var word := "both" if ids.size() == 2 else "all"
			_finding("info", "shared", "%s %s change %s.%s; %s changes run." % [_names(ids), word, _stem(target), f, word], ids, target, f)
		for idx in entries.size():
			if entries[idx]["how"] != "replace":
				continue
			var who: String = entries[idx]["mod"]
			var lower := []
			var upper := []
			for k in entries.size():
				if k < idx:
					lower.append(entries[k]["mod"])
				elif k > idx and entries[k]["how"] == "override":
					upper.append(entries[k]["mod"])
			if not lower.is_empty():
				_finding("warn", "replace_hides", "%s replaces %s.%s, so %s's change to it doesn't run." % [_mod_name(who), _stem(target), f, _names(lower)], [who] + lower, target, f)
			if not upper.is_empty():
				_finding("info", "replace_under", "%s replaces %s.%s; %s change it on top, and those changes run." % [_mod_name(who), _stem(target), f, _names(upper)], [who] + upper, target, f)


func _extension_failures(installed: Array, failed: Array, drift: Dictionary, chains: Dictionary) -> bool:
	report["extensions"] = installed
	report["extension_failures"] = failed
	report["drift"] = drift
	report["chains"] = chains
	_write_overlaps()
	var lines := PackedStringArray()
	for f in failed:
		lines.append("%s: %s (%s)" % [f["mod"], str(f["script"]).get_file(), f["why"]])
	_fail("Some mods don't fit this version of Sir Fallen:\n%s\n\nUpdate them in the mod manager, or turn them off." % "\n".join(lines))
	return false


const _SEV_RANK := {"error": 0, "warn": 1, "info": 2}

## report.overlaps: the SPEC 5.1 object (the manager and sfmod check write the same).
func _write_overlaps() -> void:
	var fs := _findings.duplicate()
	fs.sort_custom(func(a, b):
		var ka := [_SEV_RANK[a["severity"]], a["target"], a["method"], a["kind"]]
		var kb := [_SEV_RANK[b["severity"]], b["target"], b["method"], b["kind"]]
		for i in ka.size():
			if ka[i] != kb[i]:
				return ka[i] < kb[i]
		return false)
	report["overlaps"] = {
		"format": 1,
		"targets": _overlap_targets,
		"claims": report.get("claims", {}),
		"reserved_actions": report.get("reserved_actions", {}),
		"findings": fs,
	}


# --- resource packs (SPEC 7.4; sfboot/packs.gd) ------------------------------------

func _apply_packs() -> bool:
	var packs := []
	for man in mods:
		if str(man.get("type", "code")) == "pack":
			packs.append(man)
	report["packs"] = {"applied": [], "skipped": [], "warnings": []}
	if packs.is_empty():
		return true
	if not FileAccess.file_exists(PACKS_SCRIPT):
		_fail("This mod manager is missing the resource pack loader (sfboot/packs.gd). Update the manager.")
		return false
	# Fail closed: a packs.gd that doesn't compile (load() gives null) or gives
	# no result must stop the game here, not crash _init half-way.
	var script = load(PACKS_SCRIPT)
	if not (script is GDScript) or not script.can_instantiate():
		_fail("The resource pack loader (sfboot/packs.gd) is broken and can't be loaded. Reinstall or update the mod manager.")
		return false
	var packer = script.new()
	if packer == null or not packer.has_method("apply"):
		_fail("The resource pack loader (sfboot/packs.gd) is broken (no apply). Reinstall or update the mod manager.")
		return false
	var got = packer.apply(packs, self)
	if not (got is Dictionary):
		_fail("The resource pack loader (sfboot/packs.gd) gave no result. Reinstall or update the mod manager.")
		return false
	var r: Dictionary = got
	report["packs"] = r
	if not bool(r.get("ok", false)):
		_fail("A resource pack could not be loaded:\n%s" % str(r.get("error", "?")))
		return false
	return true


func _check_autoloads() -> void:
	var list := []
	for p in ProjectSettings.get_property_list():
		var n: String = p["name"]
		if n.begins_with("autoload/"):
			list.append({"name": n.trim_prefix("autoload/"), "path": str(ProjectSettings.get_setting(n)).trim_prefix("*")})
	report["autoloads"] = list
	report["boot_first"] = list.size() > 0 and list[0]["name"] == "SFBoot"
	var missing := []
	for a in list:
		if not ResourceLoader.exists(a["path"]):
			missing.append(a["path"])
	report["missing_autoload_files"] = missing
	if not missing.is_empty():
		_fail("Some autoloads point to files the game doesn't have:\n%s\nThe game's autoloads may have changed; the manager needs an update." % "\n".join(PackedStringArray(missing)))


# --- report / stop ------------------------------------------------------------

func _write_report() -> void:
	var f := FileAccess.open(report_path, FileAccess.WRITE)
	if f:
		f.store_string(JSON.stringify(report, "  "))
		f.close()


func _fail(msg: String) -> void:
	report["fail"] = msg
	report["warnings"] = warnings
	_write_report()
	printerr("[SFBoot] STOPPED: ", msg)
	OS.alert(msg + "\n\nDetails: " + report_path, "Sir Fallen Mod Loader")
	OS.kill(OS.get_process_id())
