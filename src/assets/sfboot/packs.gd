extends RefCounted
## Sir Fallen mod loader -- resource packs (SPEC 7.3). Area E.
##
## boot.gd calls this once, after the Steam gate and BEFORE the extensions are
## chained (so it must never name a game autoload or class: that would compile
## a game script too early), and before the game's first scene loads:
##     load("res://sfboot/packs.gd").new().apply(packs, self)
##
## A pack has no code. Its zip is already mounted, so its files sit at
## res://sfpacks/<id>/<game path>. For each file this:
##   1. skips it if a higher pack already replaces that game path;
##   2. skips it if the game has no file at res://<game path>;
##   3. reads the raw bytes (PNG/JPG/WebP, OGG/WAV/MP3, TTF/OTF/WOFF/WOFF2);
##   4. builds the Godot resource from them (ImageTexture, AudioStream*, FontFile);
##   5. puts it in Godot's resource cache under the game's path
##      (Resource.take_over_path), so every later load(), scene ext_resource and
##      tileset gets it instead of the game's imported file.
## A game file that something had ALREADY loaded before this ran (a preload in
## a game autoload Godot compiled before SFBoot, e.g. utils.gd's font) is also changed in place,
## so the places holding the old copy show the new one too (see _in_place).
##
## FALLBACK (SPEC 7.3, off unless switched on): if Frogorian's test shows scenes
## don't pick up the cached resources, set the environment variable
## SF_PACK_NODE_SWAP=1 before starting the manager. Then every node that
## enters the tree has its textures, sprite frames, tile set pictures and
## audio streams swapped. It lives in its own section at the end of this file.
##
## Godot APIs used that nobody has run in the Steam build yet (Godot 4.7) are
## marked UNVERIFIED below. TEST_PLAN_packs.md says how Frogorian checks them.
##
## It never writes a file, never runs pack content as code, and never adds a
## file the game doesn't have.

## Pack files (SPEC 7.2). Same lists as boot.gd; checked again here.
const META_FILES := ["manifest.json", "preview.png", "LICENSE", "LICENSE.txt", "README.md", "CREDITS.txt"]
const IMAGE_EXT := ["png", "jpg", "jpeg", "webp"]
const AUDIO_EXT := ["ogg", "wav", "mp3"]
const FONT_EXT := ["ttf", "otf", "woff", "woff2"]
## A pack path may not start with these (SPEC 7.2).
const BAD_PREFIXES := ["sfmods/", "sfpacks/", "sfboot/", ".godot/"]
const MAX_FILES := 20000
## Loop and rhythm settings copied from the game's own stream (SPEC 7.3 step 4).
const AUDIO_PROPS := ["loop", "loop_offset", "bpm", "beat_count", "bar_beats"]
## A replacement font keeps the game's import settings (a pixel font stays
## crisp). Only names the original and the new FontFile both have are copied.
const FONT_PROPS := [
	"antialiasing", "generate_mipmaps", "disable_embedded_bitmaps", "allow_system_fallback",
	"force_autohinter", "hinting", "subpixel_positioning", "keep_rounding_remainders",
	"multichannel_signed_distance_field", "msdf_pixel_range", "msdf_size",
	"fixed_size", "fixed_size_scale_mode", "oversampling", "modulate_color_glyphs",
]
## The packs object stays alive as this meta on the SFBoot node. That matters:
## Godot's resource cache does not own what is in it. A replacement nobody
## holds is freed and drops out of the cache, and the next load() would bring
## the game's own file back. _replaced holds every replacement for the whole run.
const KEEP_META := "sf_packs"
## Fallback switch (environment variable), see the end of this file.
const NODE_SWAP_ENV := "SF_PACK_NODE_SWAP"
## Node properties the fallback looks at.
const NODE_TEXTURE_PROPS := [
	"texture", "texture_normal", "texture_pressed", "texture_hover", "texture_disabled",
	"texture_focused", "texture_under", "texture_over", "texture_progress", "normal_map",
]

var _result := {}
var _boot: Object = null
var _zip_of := {}        # pack id -> its zip on disk (from the boot report), or ""
var _replaced := {}      # game path -> the replacement Resource (keeps it alive)
var _orig_ids := {}      # instance id of a game original we saw -> game path (fallback)
var _swapped := {}       # fallback: instance ids of SpriteFrames/TileSets already done


## packs: pack manifests, HIGHEST priority first. boot: the SFBoot node.
## Returns {"ok": bool, "error": String, "applied": [{"path", "pack"}],
##          "skipped": [{"path", "pack", "why"}], "warnings": [String]}
## plus "in_place": [{"path", "pack"}] (already loaded; changed in place) and
## "node_swap": bool (the fallback is on).
func apply(packs: Array, boot: Object) -> Dictionary:
	_boot = boot
	_result = {"ok": true, "error": "", "applied": [], "skipped": [], "warnings": [],
			"in_place": [], "node_swap": false}
	_read_zip_paths()
	var provider := {}  # game path -> id of the pack that provides it
	for man in packs:
		if not (man is Dictionary):
			return _fail("The launch file's pack list is broken.")
		var pid := str(man.get("id", ""))
		var pname := str(man.get("name", pid))
		if not _valid_id(pid):
			return _fail("A resource pack has a bad id: \"%s\"." % pid)
		if str(man.get("type", "code")) != "pack":
			return _fail("%s is not a resource pack." % pname)
		var listing := _list_pack(pid)
		if str(listing["error"]) != "":
			return _fail("%s (%s): %s" % [pname, pid, listing["error"]])
		for rel in listing["files"]:
			var game_path := "res://" + str(rel)
			# 1. The first (highest) pack to provide a path wins.
			if provider.has(game_path):
				_skip(game_path, pid, "a higher pack replaces it")
				continue
			# 2. A pack never adds files. Checked before any take_over_path:
			#    after one, exists() is true for the path even if the game has no file.
			if not ResourceLoader.exists(game_path):
				_skip(game_path, pid, "not a game file")
				continue
			provider[game_path] = pid
			_apply_one(pid, str(rel), game_path)
	if _boot != null:
		_boot.set_meta(KEEP_META, self)
	if _node_swap_wanted():
		_start_node_swap()
	return _result


## The replacement for a game path, or null. For Mod API (fallback, debugging):
## Engine.get_meta("sfboot").get_meta("sf_packs").replacement_for("res://...").
func replacement_for(game_path: String) -> Resource:
	return _replaced.get(game_path, null)


# --- one file -------------------------------------------------------------------

func _apply_one(pid: String, rel: String, game_path: String) -> void:
	var ext := rel.get_extension().to_lower()
	var bytes := _read_bytes(pid, rel)
	if bytes.is_empty():
		_skip(game_path, pid, "the file is empty or can't be read")
		return
	# Was the game's own file already loaded (and so held somewhere) before now?
	var cached_before := ResourceLoader.has_cached(game_path)
	# The game's own resource: for its size, loop settings, font settings, and
	# for the in-place change. load() goes through the .import remap as usual.
	var orig: Resource = ResourceLoader.load(game_path)
	if orig != null:
		_orig_ids[orig.get_instance_id()] = game_path
	var res: Resource = null
	if IMAGE_EXT.has(ext):
		res = _make_image(pid, rel, game_path, bytes, orig)
	elif AUDIO_EXT.has(ext):
		res = _make_audio(pid, game_path, ext, bytes, orig)
	elif FONT_EXT.has(ext):
		res = _make_font(pid, game_path, bytes, orig)
	if res == null:
		return  # _make_* already said why
	if cached_before and orig != null:
		if _in_place(orig, res, bytes):
			_result["in_place"].append({"path": game_path, "pack": pid})
		else:
			_warn("%s: the game loaded %s before packs were applied; some places may still show or play the game's own file." % [pid, game_path])
	# 5. Take over the game's path in the cache. UNVERIFIED in the Steam build:
	#    Resource.take_over_path (Godot 4: replaces the cache entry; the old
	#    resource loses its path but stays valid for whoever holds it).
	res.take_over_path(game_path)
	_replaced[game_path] = res
	if ResourceLoader.load(game_path) != res:
		_skip(game_path, pid, "the game kept its own file (the cache didn't take the new one)")
		_warn("%s: %s could not be put in place of the game's file." % [pid, game_path])
		return
	_result["applied"].append({"path": game_path, "pack": pid})


## Image (SPEC 7.3 step 4). The game's file is normally a CompressedTexture2D
## (imported texture); the new one is an ImageTexture. A file the game imports
## as an Image stays an Image.
func _make_image(pid: String, rel: String, game_path: String, bytes: PackedByteArray, orig: Resource) -> Resource:
	if orig != null and not (orig is Texture2D) and not (orig is Image):
		_skip(game_path, pid, "the game uses this file as a %s; packs can only replace pictures used as textures" % orig.get_class())
		return null
	var img := _decode_image(bytes, rel.get_extension().to_lower())
	if img == null:
		_skip(game_path, pid, "not a picture Godot can read (PNG, JPG or WebP)")
		return null
	if orig == null:
		_warn("%s: the game's own %s could not be loaded to compare sizes." % [pid, game_path])
	else:
		var want := Vector2i(0, 0)
		if orig is Texture2D:
			want = Vector2i((orig as Texture2D).get_size())
		elif orig is Image:
			want = (orig as Image).get_size()
		if want != img.get_size():
			_warn("%s: %s is %dx%d; the game's picture is %dx%d. Applied anyway; it may look cut off or stretched." % [
					pid, game_path, img.get_width(), img.get_height(), want.x, want.y])
	if orig is Image:
		return img
	# UNVERIFIED in the Steam build: ImageTexture.create_from_image (static, Godot 4).
	return ImageTexture.create_from_image(img)


## The file's real format from its first bytes (a JPG saved as .png still
## loads); the extension only if the bytes say nothing.
func _decode_image(bytes: PackedByteArray, ext: String) -> Image:
	var kind := _sniff_image(bytes)
	if kind == "":
		kind = "jpg" if ext == "jpeg" else ext
	var img := Image.new()
	var err := FAILED
	match kind:
		"png":
			err = img.load_png_from_buffer(bytes)
		"jpg":
			err = img.load_jpg_from_buffer(bytes)
		"webp":
			err = img.load_webp_from_buffer(bytes)
	if err != OK or img.is_empty():
		return null
	return img


func _sniff_image(b: PackedByteArray) -> String:
	if b.size() < 12:
		return ""
	if b[0] == 0x89 and b[1] == 0x50 and b[2] == 0x4E and b[3] == 0x47:
		return "png"
	if b[0] == 0xFF and b[1] == 0xD8 and b[2] == 0xFF:
		return "jpg"
	if b.slice(0, 4).get_string_from_ascii() == "RIFF" and b.slice(8, 12).get_string_from_ascii() == "WEBP":
		return "webp"
	return ""


## Sound or music (SPEC 7.3 step 4). The game path keeps its extension, so the
## new file is always the same kind as the game's (an .ogg replaces an .ogg).
func _make_audio(pid: String, game_path: String, ext: String, bytes: PackedByteArray, orig: Resource) -> Resource:
	var res: AudioStream = null
	match ext:
		"ogg":
			# UNVERIFIED in the Steam build: AudioStreamOggVorbis.load_from_buffer (static, Godot 4.2+).
			res = AudioStreamOggVorbis.load_from_buffer(bytes)
		"wav":
			# UNVERIFIED in the Steam build: AudioStreamWAV.load_from_buffer (static, Godot 4.4+).
			res = AudioStreamWAV.load_from_buffer(bytes)
		"mp3":
			var mp3 := AudioStreamMP3.new()
			mp3.data = bytes
			res = mp3
	if res == null or res.get_length() <= 0.0:
		_skip(game_path, pid, "not a sound Godot can read (%s)" % ext.to_upper())
		return null
	if orig is AudioStream and orig.get_class() == res.get_class():
		_copy_loop(orig as AudioStream, res)
	elif orig != null:
		_warn("%s: the game's %s is a %s, the new file a %s; loop settings not copied." % [pid, game_path, orig.get_class(), res.get_class()])
	return res


## Loop settings from the game's stream: music keeps looping where it did.
func _copy_loop(orig: AudioStream, res: AudioStream) -> void:
	for p in AUDIO_PROPS:
		if _has_prop(orig, p) and _has_prop(res, p):
			res.set(p, orig.get(p))
	if orig is AudioStreamWAV and res is AudioStreamWAV:
		var o := orig as AudioStreamWAV
		var r := res as AudioStreamWAV
		# A WAV with its own loop points (smpl chunk) keeps them.
		if r.loop_mode != AudioStreamWAV.LOOP_DISABLED or o.loop_mode == AudioStreamWAV.LOOP_DISABLED:
			return
		# loop_begin/loop_end count samples, so they can't be copied as they are
		# when the new file is shorter or longer.
		var frames := roundi(r.get_length() * r.mix_rate)
		var o_frames := roundi(o.get_length() * o.mix_rate)
		r.loop_mode = o.loop_mode
		if o.loop_begin <= 0 and (o.loop_end <= 0 or o.loop_end >= o_frames - 64):
			r.loop_begin = 0          # the game loops the whole track: so does the new one
			r.loop_end = frames
		else:
			r.loop_begin = clampi(o.loop_begin, 0, frames)
			r.loop_end = clampi(o.loop_end, r.loop_begin, frames)


## Font (SPEC 7.3 step 4). UNVERIFIED: FontFile.data with WOFF/WOFF2 bytes (the
## docs only promise WOFF/WOFF2 for load_dynamic_font; FreeType reads them).
func _make_font(pid: String, game_path: String, bytes: PackedByteArray, orig: Resource) -> Resource:
	if not _looks_like_font(bytes):
		_skip(game_path, pid, "not a font file Godot can read (TTF, OTF, WOFF, WOFF2)")
		return null
	var f := FontFile.new()
	f.data = bytes
	if orig is FontFile:
		for p in FONT_PROPS:
			if _has_prop(orig, p) and _has_prop(f, p):
				f.set(p, orig.get(p))
		f.fallbacks = (orig as FontFile).fallbacks
	elif orig != null:
		_skip(game_path, pid, "the game uses this file as a %s, not a font" % orig.get_class())
		return null
	return f


func _looks_like_font(b: PackedByteArray) -> bool:
	if b.size() < 12:
		return false
	var tag := b.slice(0, 4).get_string_from_ascii()
	if tag in ["OTTO", "true", "typ1", "wOFF", "wOF2", "ttcf"]:
		return true
	return b[0] == 0x00 and b[1] == 0x01 and b[2] == 0x00 and b[3] == 0x00


## The game had already loaded this file (and something holds it). Change that
## object itself, so the holders get the new picture/sound/font as well.
## Returns false if it can't be done for this kind.
func _in_place(orig: Resource, res: Resource, bytes: PackedByteArray) -> bool:
	if orig is Texture2D and res is ImageTexture:
		# UNVERIFIED: RenderingServer.texture_replace swaps the GPU picture behind
		# the game's texture and keeps its RID. The new RID is consumed by it
		# (ImageTexture.set_image does the same), so it is not freed here. The
		# old texture keeps reporting its old size: a different-size picture is
		# drawn squeezed into the old size here (warned in _make_image).
		var img := (res as ImageTexture).get_image()
		if img == null or (orig as Texture2D).get_rid() == RID():
			return false
		RenderingServer.texture_replace((orig as Texture2D).get_rid(), RenderingServer.texture_2d_create(img))
		return true
	if orig is Image and res is Image:
		(orig as Image).copy_from(res as Image)
		return true
	if orig is AudioStreamWAV and res is AudioStreamWAV:
		var o := orig as AudioStreamWAV
		var r := res as AudioStreamWAV
		o.format = r.format
		o.mix_rate = r.mix_rate
		o.stereo = r.stereo
		o.data = r.data
		o.loop_mode = r.loop_mode
		o.loop_begin = r.loop_begin
		o.loop_end = r.loop_end
		return true
	if orig is AudioStreamMP3 and res is AudioStreamMP3:
		(orig as AudioStreamMP3).data = bytes
		return true
	if orig is AudioStreamOggVorbis and res is AudioStreamOggVorbis:
		(orig as AudioStreamOggVorbis).packet_sequence = (res as AudioStreamOggVorbis).packet_sequence
		return true
	if orig is FontFile and res is FontFile:
		(orig as FontFile).data = bytes
		return true
	return false


# --- listing and reading a pack -----------------------------------------------------

## Pack id -> zip path, from what boot.gd mounted (report["mods"]).
func _read_zip_paths() -> void:
	if _boot == null:
		return
	var rep = _boot.get("report")
	if not (rep is Dictionary):
		return
	for m in rep.get("mods", []):
		if m is Dictionary and str(m.get("type", "")) == "pack":
			_zip_of[str(m.get("id", ""))] = str(m.get("zip", ""))


## {"files": [rel paths under sfpacks/<id>/], "error": ""}. Lists the pack's own
## zip with ZIPReader when boot.gd says where it is (only that zip's files
## count, whatever other zips put at the same paths); otherwise walks
## res://sfpacks/<id>/ with DirAccess (UNVERIFIED for files inside a mounted zip
## in an exported game). Either way the SPEC 7.2 allow-list is checked again.
func _list_pack(pid: String) -> Dictionary:
	var out := {"files": [], "error": ""}
	var meta_dir := "sfmods/%s/" % pid
	var pack_dir := "sfpacks/%s/" % pid
	var entries: Array = []  # an Array, so _walk can fill it (packed arrays are copied)
	var zip := str(_zip_of.get(pid, ""))
	if zip != "" and FileAccess.file_exists(zip):
		var zr := ZIPReader.new()
		if zr.open(zip) != OK:
			out["error"] = "the game can't read the pack's zip (%s)" % zip
			return out
		entries = Array(zr.get_files())
		zr.close()
	else:
		_walk("res://" + pack_dir.trim_suffix("/"), pack_dir, entries)
		_walk("res://" + meta_dir.trim_suffix("/"), meta_dir, entries)
	if entries.size() > MAX_FILES:
		out["error"] = "it has more than %d files" % MAX_FILES
		return out
	var files := []
	for e in entries:
		if e.ends_with("/"):
			continue
		var why := _entry_problem(e, meta_dir, pack_dir)
		if why != "":
			out["error"] = why
			return out
		if e.begins_with(pack_dir):
			files.append(e.trim_prefix(pack_dir))
	files.sort()
	out["files"] = files
	return out


func _walk(dir: String, prefix: String, into: Array) -> void:
	if not DirAccess.dir_exists_absolute(dir):
		return
	for f in DirAccess.get_files_at(dir):
		into.append(prefix + f)
		if into.size() > MAX_FILES:
			return
	for d in DirAccess.get_directories_at(dir):
		_walk(dir + "/" + d, prefix + d + "/", into)


## "" if a zip entry may be in a pack (SPEC 7.2), else why not.
func _entry_problem(e: String, meta_dir: String, pack_dir: String) -> String:
	if e == "" or e.begins_with("/") or e.contains("\\") or e.contains(":") or e.split("/").has(".."):
		return "it has a file outside the game's folders (%s)" % e
	if e.begins_with(meta_dir):
		if META_FILES.has(e.trim_prefix(meta_dir)):
			return ""
		return "a resource pack may only have %s in %s, not %s" % [", ".join(PackedStringArray(META_FILES)), meta_dir, e]
	if e.begins_with(pack_dir):
		var rel := e.trim_prefix(pack_dir)
		for p in BAD_PREFIXES:
			if rel.begins_with(p):
				return "a resource pack can't put files under %s (%s)" % [p, e]
		var ext := rel.get_extension().to_lower()
		if not (IMAGE_EXT.has(ext) or AUDIO_EXT.has(ext) or FONT_EXT.has(ext)):
			return "a resource pack may only hold pictures (.png .jpg .jpeg .webp), sounds (.ogg .wav .mp3) and fonts (.ttf .otf .woff .woff2), not %s" % e
		return ""
	return "a resource pack may only have files in %s and %s, not %s" % [meta_dir, pack_dir, e]


## The file's bytes from the mounted pack (SPEC 7.3 step 3), or straight from
## the pack's zip if the mounted copy can't be read.
func _read_bytes(pid: String, rel: String) -> PackedByteArray:
	var b := FileAccess.get_file_as_bytes("res://sfpacks/%s/%s" % [pid, rel])
	if not b.is_empty():
		return b
	var zip := str(_zip_of.get(pid, ""))
	if zip == "":
		return b
	var zr := ZIPReader.new()
	if zr.open(zip) != OK:
		return b
	b = zr.read_file("sfpacks/%s/%s" % [pid, rel])
	zr.close()
	return b


# --- small helpers ------------------------------------------------------------------

func _valid_id(pid: String) -> bool:
	var rx := RegEx.create_from_string("^[a-z][a-z0-9_]{1,40}$")
	return rx.search(pid) != null


func _has_prop(o: Object, prop: String) -> bool:
	for p in o.get_property_list():
		if str(p.get("name", "")) == prop:
			return true
	return false


func _skip(game_path: String, pid: String, why: String) -> void:
	_result["skipped"].append({"path": game_path, "pack": pid, "why": why})


func _warn(text: String) -> void:
	_result["warnings"].append(text)
	print("[SFBoot] packs: ", text)


func _fail(text: String) -> Dictionary:
	_result["ok"] = false
	_result["error"] = text
	return _result


# =====================================================================================
# FALLBACK: swap textures and sounds on nodes as they enter the tree (SPEC 7.3).
# Off unless the environment variable SF_PACK_NODE_SWAP is 1. Only needed if
# Frogorian's test shows scenes still draw the game's own pictures although the
# report lists them as applied. Same idea as the level editor's le_skin_watch.gd.
# Everything here is UNVERIFIED.
# =====================================================================================

func _node_swap_wanted() -> bool:
	return OS.get_environment(NODE_SWAP_ENV) == "1"


func _start_node_swap() -> void:
	if not (_boot is Node) or _replaced.is_empty():
		return
	_result["node_swap"] = true
	var n := _boot as Node
	if n.is_inside_tree():
		_connect_tree()
	else:
		# SFBoot is still in _init here: hook the tree once it is added to it.
		n.tree_entered.connect(_connect_tree, CONNECT_ONE_SHOT)


func _connect_tree() -> void:
	var tree := (_boot as Node).get_tree()
	if tree != null and not tree.node_added.is_connected(_on_node_added):
		tree.node_added.connect(_on_node_added)


func _on_node_added(node: Node) -> void:
	for prop in NODE_TEXTURE_PROPS:
		var v = node.get(prop)
		if v is Texture2D:
			var r := _swap_for(v as Texture2D)
			if r != null:
				node.set(prop, r)
	if node is AnimatedSprite2D:
		_swap_frames((node as AnimatedSprite2D).sprite_frames)
	elif node is AnimatedSprite3D:
		_swap_frames((node as AnimatedSprite3D).sprite_frames)
	elif node is TileMapLayer:
		_swap_tiles((node as TileMapLayer).tile_set)
	elif node is TileMap:
		_swap_tiles((node as TileMap).tile_set)
	elif node is AudioStreamPlayer or node is AudioStreamPlayer2D or node is AudioStreamPlayer3D:
		var s = node.get("stream")
		if s is AudioStream:
			var rs := _replacement_of(s as Resource)
			if rs is AudioStream:
				node.set("stream", rs)


## The replacement for a texture a node holds, or null. An AtlasTexture (a
## region of a sheet) gets its sheet swapped in place and returns null.
func _swap_for(t: Texture2D) -> Texture2D:
	if t is AtlasTexture:
		var a := t as AtlasTexture
		if a.atlas != null:
			var ra := _replacement_of(a.atlas)
			if ra is Texture2D and ra != a.atlas:
				a.atlas = ra
		return null
	var r := _replacement_of(t)
	return r as Texture2D if r is Texture2D else null


## By the game path it was loaded from, or by being an original we loaded.
func _replacement_of(v: Resource) -> Resource:
	if v == null:
		return null
	var p := v.resource_path
	if p != "" and _replaced.has(p) and _replaced[p] != v:
		return _replaced[p]
	var id := v.get_instance_id()
	if _orig_ids.has(id):
		var r: Resource = _replaced.get(_orig_ids[id], null)
		if r != v:
			return r
	return null


func _swap_frames(sf: SpriteFrames) -> void:
	if sf == null or _swapped.has(sf.get_instance_id()):
		return
	_swapped[sf.get_instance_id()] = true
	for anim in sf.get_animation_names():
		for i in sf.get_frame_count(anim):
			var t := sf.get_frame_texture(anim, i)
			if t == null:
				continue
			var r := _swap_for(t)
			if r != null:
				sf.set_frame(anim, i, r, sf.get_frame_duration(anim, i))


func _swap_tiles(ts: TileSet) -> void:
	if ts == null or _swapped.has(ts.get_instance_id()):
		return
	_swapped[ts.get_instance_id()] = true
	for i in ts.get_source_count():
		var src := ts.get_source(ts.get_source_id(i))
		if src is TileSetAtlasSource:
			var a := src as TileSetAtlasSource
			if a.texture == null:
				continue
			var r := _swap_for(a.texture)
			# Only same-size pictures: a smaller sheet would drop tiles.
			if r != null and Vector2i(r.get_size()) == Vector2i(a.texture.get_size()):
				a.texture = r
