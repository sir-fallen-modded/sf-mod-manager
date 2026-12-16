# expect: dlc
extends Node
func _ready():
	Stats.save_data.items["dlcXX_door".replace("XX", "")] = true
