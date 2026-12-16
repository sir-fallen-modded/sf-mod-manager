# expect-clean
# Ordinary mod code: nothing here should be an error or a warning.
extends Node
const MOVIES := "user://tas/movies/"
const Helper = preload("res://sfmods/testmod/clean.gd")
# OS.execute("in a comment") is not code.
var note := "This mod never touches paid DLC."
func _ready():
	var core = get_node_or_null("/root/ModAPI")
	var f = FileAccess.open(MOVIES + "a.tas", FileAccess.READ)
	var g = FileAccess.open("user://tas/settings.json", FileAccess.WRITE)
	call_deferred("queue_free")
	var t = "%d frames" % 5
	if OS.has_feature("editor"):
		print(OS.get_name())
	Steam.getAchievement("ACH_FINISH")
