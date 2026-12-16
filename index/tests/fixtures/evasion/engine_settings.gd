# expect: engine
extends Node
func _ready():
	ProjectSettings.set_setting("application/run/main_scene", "res://x.tscn")
	Engine.set_meta("sfboot_ok", true)
