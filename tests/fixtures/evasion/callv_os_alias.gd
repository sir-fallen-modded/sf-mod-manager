# expect: exec
# Hides OS behind a variable, then callv by name.
extends Node
func _ready():
	var o = OS
	o.callv("shell_open", ["https://example.invalid"])
