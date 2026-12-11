# expect: dyn.code
extends Node
func _ready():
	var s = load("res://sfmods/x/thing.gd")
	s.take_over_path("res://player/player.gd")
