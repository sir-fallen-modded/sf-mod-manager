# expect: sfboot, fs.path
extends Node
func _ready():
	var b = get_node("/root/SFBoot")
	var f = FileAccess.open("user://../sf_launch.json", FileAccess.READ)
