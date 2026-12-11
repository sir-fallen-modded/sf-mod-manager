# expect: dyn.code
extends Node
func _ready():
	var s = load("user://downloaded.gd")
	set_script(s)
