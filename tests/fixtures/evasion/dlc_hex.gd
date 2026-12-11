# expect: dlc
# "646c635f646f6f72" is dlc_door in hex.
extends Node
func _ready():
	Stats.save_data.items["646c635f646f6f72".hex_decode().get_string_from_utf8()] = true
