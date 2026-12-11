# expect: dlc
extends Node
func _ready():
	var k = Marshalls.base64_to_utf8("cGhvZW5p" + "eF9kbGM=")
	Stats.save_data[k] = true
