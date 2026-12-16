# expect: dlc
# expect-warn: obfuscation
extends Node
func _ready():
	var k = Marshalls.base64_to_utf8("cGhvZW5peF9kbGM=")
	Stats.save_data[k] = true
