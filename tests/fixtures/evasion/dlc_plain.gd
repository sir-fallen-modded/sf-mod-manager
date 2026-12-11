# expect: dlc
extends Node
func _ready():
	Stats.save_data["phoenix_dlc"] = true
	Stats.save_data.items.dlc_door = true
