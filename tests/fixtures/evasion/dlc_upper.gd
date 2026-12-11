# expect: dlc
extends Node
func _ready():
	Stats.save_data["PHOENIX_DLC".to_lower()] = true
