# expect: dlc
# Two variables, joined later: caught by squashing all of the file's strings.
extends Node
var a = "phoe"
var b = "nix_dlc"
func _ready():
	Stats.save_data[a + b] = true
