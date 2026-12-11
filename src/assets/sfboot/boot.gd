extends Node
## Sir Fallen mod loader -- the bootstrap (SFBoot).
##
## The mod manager copies the Steam game's exe into its own runtime folder and
## writes override.cfg next to it. That makes this script the FIRST autoload,
## before any of the game's own. In _init, before any game script has run, it:
##
##   1. checks the game is using the modded save folder (SirFallenModded) and
##      that no game script has loaded yet. Otherwise it stops the game before
##      anything can touch a save or Steam;
##   2. mounts the mod zips the manager listed in the launch file (sha256-checked,
##      in dependency order) and reads each one's manifest;
##   3. puts the Steam gate in front of GlobalSteam (singletons/steam.gd): every
##      method that writes to Steam (achievements, stats, leaderboard and ghost
##      uploads, lobbies) is replaced by one that only logs the call. The gate is
##      generated from the live script's own method list, so it fits whatever
##      steam.gd the Steam build ships (its pack is encrypted; we can't read it);
##   4. installs the mods' script extensions on top (take_over_path, chained),
##      after compiling every one of them first, and reports drift: methods the
##      live game has that the mod's source (3.000.007) didn't, and the reverse;
##   5. writes sf_report.json for the manager.
##
## It never writes a save. Anything unsafe stops the game with a message box.

const LOADER_VERSION := "1.0.0"
const EXPECT_USER_DIR := "SirFallenModded"
const STEAM_SCRIPT := "res://singletons/steam.gd"
const MUST_NOT_BE_LOADED_YET := [
	"res://singletons/utils.gd",
	"res://singletons/stats.gd",
	"res://singletons/steam.gd",
	"res://save_and_load/save_and_load.gd",
]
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
# Allowed, except for these first arguments: find_leaderboard() is find-OR-CREATE
# on Steam, so a board named after a modded level would be created there.
const ARG_GUARDS := {"find_leaderboard": "custom"}

var report := {}
var exe_dir := ""
var report_path := ""
var blocked_calls: Array = []
var gate_script: GDScript = null
var mods: Array = []        # manifests, in load order
var flags := {}
var configs := {}
var _ext_scripts := {}      # target path -> outermost script installed


func _init() -> void:
	Engine.set_meta("sfboot", self)
	exe_dir = OS.get_executable_path().get_base_dir()
	report_path = exe_dir.path_join("sf_report.json")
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
	var ud := OS.get_user_data_dir()
	report["user_dir"] = ud
	if not ud.replace("\\", "/").ends_with("/" + EXPECT_USER_DIR):
		_fail("The modded save folder is not in use (the game would save to %s).\nStopping before the game touches any save." % ud)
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
	# the mod zips are mounted fails, because those autoloads point at Core's
	# extensions inside the zips, and Godot then marks every script depending on
	# them as broken. Stage 3, 2026-12-06. The order above is reliable: stage 1.)
	report["autoloads_before_boot"] = before
	if not before.is_empty():
		_fail("Some of the game's autoloads started before the mod loader:\n%s\nStopping before the game touches any save." % "\n".join(PackedStringArray(before)))
		return

	# 2. Mods.
	if not _read_launch():
		return
	if not _mount_mods():
		return
	# 3. The gate goes in before any mod's extension of steam.gd, so it sits
	#    directly above the game's code and every mod's code sits above it.
	if not _install_gate():
		return
	# 4. Extensions.
	if not _install_extensions():
		return
	_check_autoloads()
	report["boot"] = "ok"
	_write_report()
	print("[SFBoot] ok: %d mod(s), %d Steam write method(s) gated, %d extension(s)" % [mods.size(), report.get("gated", []).size(), _ext_scripts.size()])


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


# SFCore calls this once the game's own autoloads (and Steam) are up.
func mod_ready(info: Dictionary) -> void:
	report["after_startup"] = info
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
	report["profile"] = str(data.get("profile", ""))
	if data.has("report") and str(data["report"]) != "":
		report_path = str(data["report"])
	configs = data.get("configs", {}) if data.get("configs", {}) is Dictionary else {}
	return true


func _mount_mods() -> bool:
	var mounted := []
	for m in _launch.get("mods", []):
		var mid := str(m.get("id", ""))
		var zip := str(m.get("zip", ""))
		if zip.is_relative_path():
			zip = exe_dir.path_join(zip)
		if not FileAccess.file_exists(zip):
			_fail("A mod file is missing: %s" % zip)
			return false
		var sha := FileAccess.get_sha256(zip)
		if sha != str(m.get("sha256", "")).to_lower():
			_fail("A mod file does not match its checksum: %s\nThe manager will download it again." % zip)
			return false
		if not ProjectSettings.load_resource_pack(zip, true):
			_fail("The game could not load the mod file %s" % zip)
			return false
		var man_path := "res://sfmods/%s/manifest.json" % mid
		var man = JSON.parse_string(FileAccess.get_file_as_string(man_path))
		if typeof(man) != TYPE_DICTIONARY or str(man.get("id", "")) != mid:
			_fail("The mod file %s has no manifest for %s." % [zip, mid])
			return false
		mods.append(man)
		var mf = man.get("flags", {})
		if mf is Dictionary:
			for k in mf:
				if bool(mf[k]):
					flags[str(k)] = true
		mounted.append({"id": mid, "version": str(man.get("version", "")), "zip": zip, "sha256": sha})
	report["mods"] = mounted
	report["flags"] = flags
	return true


# --- the Steam gate -----------------------------------------------------------

var steam_ext_script: Script = null   # Core's extension of steam.gd, under the gate


func _install_gate() -> bool:
	var game_steam := load(STEAM_SCRIPT) as Script
	if game_steam == null:
		_fail("Could not load %s, so Steam writes can't be gated. Stopping." % STEAM_SCRIPT)
		return false
	var gate_re := RegEx.create_from_string(GATE_PATTERN)
	var never_re := RegEx.create_from_string(NEVER_GATE_PATTERN)

	# steam.gd has a class_name (Steam_Client). In this Godot build, nothing may
	# be compiled against a class_name script after its path is taken over
	# (mod-poc lab, 2026-12-06). So Core's extension of it is compiled NOW,
	# against the game's script, and the gate is generated on top of it and is
	# the only thing that takes over the path:
	#     gate (outermost)  ->  Core's steam extension  ->  the game's steam.gd
	# Write methods Core's extension overrides itself are left to it ("delegated");
	# it must block them itself (it routes mod boards elsewhere, never to Steam).
	var parent: Script = game_steam
	var parent_path := STEAM_SCRIPT
	var delegated := []
	var core_own := []    # every method Core's extension defines itself
	for man in mods:
		for e in man.get("extensions", []):
			if str(e.get("target", "")) != STEAM_SCRIPT:
				continue
			if str(man.get("id", "")) != "core" or parent != game_steam:
				_fail("Only Core may extend steam.gd (found %s). Stopping." % man.get("id", "?"))
				return false
			var ext := load(str(e.get("script", ""))) as Script
			if ext == null or not ext.can_instantiate() or ext.get_base_script() != game_steam:
				_fail("Core's extension of steam.gd did not compile against this game version (see godot.log). Stopping, so nothing reaches Steam.")
				return false
			parent = ext
			parent_path = str(e["script"])
			steam_ext_script = ext
			core_own = _own_methods(ext)
			for n in core_own:
				if gate_re.search(n) != null and never_re.search(n) == null:
					delegated.append(n)

	var all_names := []
	var gated := []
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
			# Core's extension overrides it itself: it sends mod boards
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
		src += _gate_func(m, "")
		gated.append(mname)
	report["steam_methods"] = all_names
	report["gated"] = gated
	report["guarded"] = guarded
	report["gate_skipped_static"] = skipped_static
	report["gate_delegated_to_core"] = delegated
	var missing := []
	for n in REQUIRED_GATES:
		if not gated.has(n) and not delegated.has(n):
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


func _gate_func(m: Dictionary, guard_prefix: String) -> String:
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


# --- extensions ---------------------------------------------------------------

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


func _install_extensions() -> bool:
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
	for man in mods:
		for e in man.get("extensions", []):
			var target := str(e.get("target", ""))
			var script_path := str(e.get("script", ""))
			# Full replacements (class_name scripts): the mod's <target>.remap
			# points the game at the mod's copy. Check it took effect.
			if e.has("replace"):
				var rs := load(target) as GDScript
				if rs == null or not rs.can_instantiate():
					failed.append({"mod": man["id"], "script": str(e["replace"]), "why": "did not compile (see godot.log)"})
				elif not rs.source_code.contains("GENERATED by sir-fallen-sdk"):
					failed.append({"mod": man["id"], "script": str(e["replace"]), "why": "the game still uses its own " + target + " (the .remap didn't take)"})
				else:
					installed.append(str(e["replace"]))
				continue
			if target != STEAM_SCRIPT and class_name_paths.has(target):
				failed.append({"mod": man["id"], "script": script_path, "why": "%s has a class_name (%s): it must be a full replacement, not an extension" % [target, class_name_paths[target]]})
				continue
			# Drift: what the live game's script has compared with the source
			# the mod was written against. Read before anything takes it over.
			var live := load(target) as Script
			while live != null and (live == gate_script or live == steam_ext_script):
				live = live.get_base_script()   # drift is about the game's script, not ours
			if live == null:
				failed.append({"mod": man["id"], "script": script_path, "why": "the game has no " + target})
				continue
			var vanilla: Array = e.get("vanilla_methods", [])
			if not vanilla.is_empty() and not _ext_scripts.has(target):
				var own := _own_methods(live)
				var added := []
				var removed := []
				for n in own:
					if not vanilla.has(n):
						added.append(n)
				for n in vanilla:
					if not own.has(n):
						removed.append(n)
				var lost_overrides := []
				for n in e.get("overrides", []):
					if removed.has(n):
						lost_overrides.append(n)
				if not added.is_empty() or not removed.is_empty():
					drift[target] = {"new_in_game": added, "gone_from_game": removed, "overrides_of_gone": lost_overrides}
			if target == STEAM_SCRIPT:
				# Already installed under the gate (_install_gate).
				installed.append(script_path)
				continue
			var ext := load(script_path) as Script
			if ext == null or not ext.can_instantiate():
				failed.append({"mod": man["id"], "script": script_path, "why": "did not compile (see godot.log)"})
				continue
			if e.has("autoload"):
				# Autoload scripts are extended by pointing the autoload at the
				# extension (override.cfg), so other scripts see its new members.
				var al_name := str(e["autoload"])
				if autoload_paths.get(al_name, "") != script_path:
					failed.append({"mod": man["id"], "script": script_path, "why": "override.cfg doesn't point %s at it" % al_name})
					continue
			else:
				ext.take_over_path(target)
				if load(target) != ext:
					failed.append({"mod": man["id"], "script": script_path, "why": "could not take the place of " + target})
					continue
			_ext_scripts[target] = ext
			installed.append(script_path)
	# Chains: a game script whose parent was also extended must sit on the
	# extension, not on an orphaned copy of the original (that happens when
	# something compiled it before the parent's extension was installed).
	for t in _ext_scripts:
		var orig: Script = (_ext_scripts[t] as Script).get_base_script()
		while orig != null and orig == gate_script:
			orig = orig.get_base_script()
		var parent: Script = orig.get_base_script() if orig != null else null
		if parent != null and parent.resource_path == "" and not _ext_scripts.values().has(parent) and parent != gate_script:
			failed.append({"mod": "core", "script": str(t), "why": "its parent script was loaded before the parent's extension (load order)"})
	report["extensions"] = installed
	report["extension_failures"] = failed
	report["drift"] = drift
	if not failed.is_empty():
		var lines := PackedStringArray()
		for f in failed:
			lines.append("%s: %s (%s)" % [f["mod"], f["script"].get_file(), f["why"]])
		_fail("Some mods don't fit this version of Sir Fallen:\n%s\n\nUpdate them in the mod manager, or turn them off." % "\n".join(lines))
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
	_write_report()
	printerr("[SFBoot] STOPPED: ", msg)
	OS.alert(msg + "\n\nDetails: " + report_path, "Sir Fallen Mod Loader")
	OS.kill(OS.get_process_id())
