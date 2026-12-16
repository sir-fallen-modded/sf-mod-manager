# expect: fs.path, fs.write_res
extends Node
func _ready():
	var f = FileAccess.open("C:/Windows/system.ini", FileAccess.READ)
	DirAccess.remove_absolute("res://player/player.gd")
	var g = FileAccess.open("res://levels/level.gd", FileAccess.WRITE)
