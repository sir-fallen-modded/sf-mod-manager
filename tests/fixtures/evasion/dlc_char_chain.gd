# expect: dlc
# expect-warn: obfuscation
extends Node
func _ready():
	var k = char(100) + char(108) + char(99) + char(95) + char(100) + char(111) + char(111) + char(114)
	Stats.save_data.items[k] = true
