# expect: dlc
extends Node
func _ready():
	var k = PackedByteArray([112, 104, 111, 101, 110, 105, 120, 95, 100, 108, 99]).get_string_from_utf8()
	Stats.save_data[k] = true
